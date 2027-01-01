---
rfc_id: FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm
title: "SQLite 统一整理真源（org_*）、0 向量投影与 PF-INBOX 状态机闭环"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "229b67f9"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - FE-2026-004A-paperforge-hub-table-cards-and-trees
  - BE-2026-004C-zotero-readonly-sync-and-easyscholar
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
contracts:
  - "PBC-BASE-ORGANIZER-SSOT"
  - "PBC-ZOTERO-SYNC-INBOX"
  - "LIB-006"
  - "LIB-016"
---

# [FS] SQLite 统一整理真源（org_*）、0 向量投影与 PF-INBOX 状态机闭环 活 RFC 与闭环设计文档

```yaml rfc-status
module: "文献库与整理"
ceo_summary: "SQLite 统一整理真源与 PF-INBOX 状态机已切全原子写盘；待 600+ 篇真实库并发编辑 .md 实机验。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/org_ops.rs"
  - "crates/paperforge-daemon/src/sync_ops.rs"
release_gates:
  cuj_e2e: ["CUJ-02", "CUJ-09"]
  perf_budget: "SQLite 树读取 < 50ms（0 向量加载）；原子写盘"
  upgrade_compat: "兼容既有 pf-inbox 标签与 .base 视图修复"
  rollback_safe: true
rings:
  outer: done
  middle: done
  l1: done
  l2: pending
rigor:
  six_dim: done
  domain: na
open_gaps: 0
ceo_decisions: []
verified_commit: "e970df98"
```

> **使用说明**：本 RFC 聚焦 **SQLite `org_*` 整理真源、`base-snapshot` / `org.tree` 锁与缓存一致性、Frontmatter `projects:` 0 向量投影以及 `PF-INBOX` 统一防冲突状态机**（T3），派生自 2026-12-29 Wave 1 审计归档快照。
> 跨表面真源总线、存储锁与原子 IO、以及用户 `.md` 笔记主权/Zotero 只读边界直接引用 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)、[XC-2026-003-storage-locks-atomic-io-recovery.md](XC-2026-003-storage-locks-atomic-io-recovery.md) 与 [XC-2026-007-human-sovereign-notes-and-zotero-boundary.md](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md)，本文不重复定义共享机制。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - SQLite `org_folders` / `org_memberships` / `org_engine_state` 事务真源（0 向量重建 + 删除文件夹永不删笔记/PDF）；只读 `org.tree` 与 `base-snapshot` 不抢 10s 写锁、单次读 Zotero、缓存 SHA-256 指纹纳入 `paperforge.json`；文献删除自动清理孤儿 `org_memberships`；`PF-INBOX` 6 态防冲突状态机（仅顶层判定、豁免 `PF-INBOX-2..99`、不可变 `zotero_key` 跟随改名）；选择性 Frontmatter `projects:` 投影与 `projection_warnings` 透传；大库 Zotero 导入范围门控（`zotero-import-scope.ts`）。
  - 自动化验证：`preflight.py` **12/12 PASS**、Rust Daemon **336/336** + Reconstruct **18/18**（含 `org_ops` / `query_ops` / `index_ops` 全绿）、Vitest **112 文件 / 1,471**（含 `spec4-base-organizer-closed-loop.test.ts` 10 用例）、Chromium Chaos 4/4 全绿。
- **✅ Loop 2 源码深审发现与修复闭环（1 项 P0 已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P0 · Windows 原子落盘/用户笔记主权保护)** `crates/paperforge-daemon/src/org_ops.rs:150-156, 477-478, 1229-1230, 1567`：已删除 `org_ops.rs` 内 Windows 遇锁先删原文件的私有 `atomic_write_bytes`，全部 3 处写入（`org-snapshot.json`、`PF-INBOX` base 文件、用户主笔记 `.md` `projects:` Frontmatter 投影）统一委托至 `crate::platform::atomic_write_bytes`（支持 `\\?\` MAX_PATH、fsync 与 4× 重试退避），彻底消除笔记丢失风险。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ]` **真机物理验收项**：在真实 Windows + 600+ 篇 Zotero 真实库上验证既有顶层 `pf-inbox` 自动升级 `PF-INBOX` 与嵌套 `Work/pf-inbox` 不误冲突，以及 Obsidian 打开 `.md` 笔记并发执行 `org.assign` 时的文件零丢失。
  - **有意不做（Non-Goals / 延后边界）**：Hub 前端表格/卡片/双树 UI 归 `FE-2026-004A`；Zotero 只读同步可取消流水线与 EasyScholar 4 层防封禁归 `BE-2026-004C`。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. 若用户已有顶层 Zotero 集合 `pf-inbox`，或存在嵌套子分类 `Work/pf-inbox` 时，整理引擎曾将嵌套子分类误判为顶层冲突，把自动升级名 `PF-INBOX-2..99` 误判为用户自定义，并在 `collection_key` 不等于 `zotero_key` 时错误回退到同名兄弟集合；
  2. 只读 `org.tree` 与 `base-snapshot` 曾争抢 10s 排他写锁，`base-snapshot` 单次重复开 Zotero SQLite 2 次（最慢 16s），且缓存指纹漏掉 `paperforge.json` 配置变更；
  3. 文献删除时未清理孤儿 `org_memberships` 导致文件夹计数虚高；
  4. `org.assign` 静默吞掉 Frontmatter 投影失败，且快照写失败后跳过笔记投影与 `state_seq` 递增，造成跨表面状态撕裂。
- **端到端闭环体验目标**：以 `paperforge.db` 的 `org_folders` / `org_memberships` / `org_engine_state` 为唯一整理真源（0 向量重建 + 原子镜像 `org-snapshot.json` + 选择性 `projects:` 投影），只读不抢写锁、单次读 Zotero、配置变更精准刷缓存、`PF-INBOX` 仅凭不可变 `zotero_key` 追踪改名与冲突升级。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（后端 / 跨端契约）**：
  - `crates/paperforge-daemon/src/org_ops.rs`（`org_*` 表事务、`org.tree`/`org.folder.*`/`org.assign`、`PF-INBOX` 状态机、Frontmatter 投影与 `projection_warnings`）；
  - `crates/paperforge-daemon/src/query_ops.rs`（`base-snapshot` 缓存 SHA-256 指纹纳入 `paperforge.json`、单次读 Zotero 集合、只读不抢排他锁）；
  - `crates/paperforge-daemon/src/index_ops.rs`（删除文献时清理孤儿 `org_memberships`）；
  - `paperforge/plugin/src/services/zotero-import-scope.ts`（`LARGE_LIBRARY_FOLDER_GUARD_THRESHOLD`、`evaluateZoteroImportScope`、`normalizeZoteroScopeSelection`、`evaluateZoteroConfigReadback`、`computeVeteranZoteroPreselection` — 大库集合导入范围门控与老库预选收敛）；
  - 与 [FE-2026-004A-paperforge-hub-table-cards-and-trees.md](FE-2026-004A-paperforge-hub-table-cards-and-trees.md) 共享 `org.tree` / `org.assign` / `base-snapshot` 跨端契约。
- **Non-Goals**：
  - Base 表格/卡片视图、双树滚动与 5 类空态 UI 细节归属 [FE-2026-004A-paperforge-hub-table-cards-and-trees.md](FE-2026-004A-paperforge-hub-table-cards-and-trees.md)；
  - Zotero 只读同步可取消流水线与 EasyScholar 4 层防封禁归属 [BE-2026-004C-zotero-readonly-sync-and-easyscholar.md](BE-2026-004C-zotero-readonly-sync-and-easyscholar.md)。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)：`vault_state_seq` 递增与跨表面广播；
  - [XC-2026-003-storage-locks-atomic-io-recovery.md](XC-2026-003-storage-locks-atomic-io-recovery.md)：SQLite 读写锁隔离与 `org-snapshot.json` 原子镜像；
  - [XC-2026-007-human-sovereign-notes-and-zotero-boundary.md](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md)：选择性 Frontmatter `projects:` 投影与删除文件夹永不删笔记/PDF 红线。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- `项目树/Base 操作 (org.folder.* / org.assign)` → `Rust Daemon (org_ops.rs)` → `SQLite 事务提交 (0 向量重建)` → `原子镜像 org-snapshot.json（即使写失败也不跳过后续步骤）` → `仅投影受影响 .md 的 projects:（采集 projection_warnings）` → `bump vault_state_seq` → `前端更新 _orgTree 与打开中 Hub/SidePeek`。
- `Hub 快照查询 (memory-card base-snapshot)` → `SHA-256 指纹校验（含 paperforge.json）` → `只读开库（不抢 10s 排他写锁）` → `单次读取 Zotero 集合` → `返回权威快照与过滤孤儿后的计数`。

### 2.2 前后端唯一共享状态机（SSOT · `PF-INBOX` `crates/paperforge-daemon/src/org_ops.rs:73-94`）
| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `uninitialized` | 尚未绑定 | 未初始化 / Uninitialized | 首次同步或抓取时仅扫描**顶层**集合自动绑定 | `bound_default` / `bound_escalated` |
| `bound_default` | 绑定顶层托管 `pf-inbox` | 已绑定默认收件箱 / Default Inbox | 捕获不可变 `zotero_key` 写入 `org_engine_state` | `rebound_by_key` / `missing_in_zotero` |
| `bound_escalated` | 顶层存在用户非托管 `pf-inbox` | 已自动升级 `PF-INBOX` / Escalated | 自动升级为 `PF-INBOX`（或 `PF-INBOX-2..99`），记 `collision_from = "pf-inbox"` 且不误判 `user_override` | `rebound_by_key` / `missing_in_zotero` |
| `bound_custom` | 设置中显式指定自定义集合 | 自定义收件箱 / Custom Inbox | 保留 `user_override = 1`（即使显式选 `pf-inbox`/`PF-INBOX`） | `rebound_by_key` / `missing_in_zotero` |
| `rebound_by_key` | 托管集合在 Zotero 中改名 | 已按 Key 跟随改名 / Rebound | 严格凭 `zotero_key` 跟随；`collection_key != zotero_key` 时严禁退回同名兄弟 | `rebound_by_key` / `missing_in_zotero` |
| `missing_in_zotero` | 托管集合在 Zotero 中被删除 | 集合缺失待重建 / Missing | 保留记录与提示，下次抓取安全重建并重绑 | `bound_default` / `bound_escalated` |

### 2.3 跨端 IPC / RPC 路由与错误码契约
| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `org.tree` | `Immediate`（只读，不抢 10s 写锁） | `{ vault }` → `{ folders[], memberships, inbox_state }`（过滤孤儿 `paper_key`） | `[x]` |
| `org.folder.create` / `rename` / `delete` | `Immediate`（SQLite 事务） | `{ vault, ... }` → 更新 SQLite + 原子镜像 + 投影受影响 `.md` + 递增 `state_seq`；`delete` 永不删笔记/PDF；**0 向量重建** | `[x]` |
| `org.assign` | `Immediate`（SQLite 事务） | `{ vault, folder_id, add_keys[], remove_keys[] }` → `{ added, removed, updated_notes, projection_warnings? }` | `[x]` |
| `memory-card base-snapshot` | `Immediate`（只读，不抢写锁） | `{ vault, keys? }` → 缓存指纹纳入 `paperforge.json` SHA-256；单次读 Zotero 集合 | `[x]` |

- **错误码 → ERP 恢复映射**（遵守 `XC-2026-005`）：快照写入失败或部分笔记 Frontmatter 投影失败时不静默吞错、不中断 `state_seq` 递增，透传 `projection_warnings` 供前端提示用户核验。
- **跨表面同步与三轴预算**（遵守 `XC-2026-002` / `XC-2026-003`）：`org.*` 操作严格 **0 向量重建**；只读 `org.tree` / `base-snapshot` 不抢 10s 排他写锁且单次开 Zotero 库。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **统一 SQLite 整理 SSOT & 0 向量重建** | `org_folders`/`org_memberships`/`org_engine_state` 事务提交 + 原子镜像 + 0 向量重建 | `[x]` | `crates/paperforge-daemon/src/org_ops.rs:37-70,150-363,2261-2265` |
| **B2** | **孤儿 `org_memberships` 清理与计数保真** | 文献删除时清理孤儿成员，`org.tree` 计数过滤孤儿 `paper_key` | `[x]` | **GAP-BASE-07 已清零**：`crates/paperforge-daemon/src/index_ops.rs:1861-1968,2163-2299`（修复原 `1888-1895`）+ `crates/paperforge-daemon/src/org_ops.rs:1617-1660` |
| **B3** | **`base-snapshot` & `org.tree` 锁/缓存性能与容错** | 配置指纹含 `paperforge.json` SHA-256；单次读 Zotero；只读不抢 10s 写锁；返回 `projection_warnings` 且快照写失败不跳过投影/`state_seq` | `[x]` | **GAP-BASE-04d/08/09 已清零**：`crates/paperforge-daemon/src/query_ops.rs:121-177,213-280`（修复原 `124-146,249-253`）；`crates/paperforge-daemon/src/org_ops.rs:570-615,755-775,1753-1790`（修复原 `1627` 抢写锁）；`crates/paperforge-daemon/src/org_ops.rs:1534-1615,1910-2335`（修复原 `1486-1511,1905-2132`） |
| **B4** | **`PF-INBOX` 统一防冲突状态机** | 仅检查顶层集合防误判 `Work/pf-inbox`；`is_escalated_inbox_name` 豁免 `PF-INBOX-2..99`；`collection_key != zotero_key` 返回 `false` | `[x]` | **GAP-BASE-10 已清零**：`crates/paperforge-daemon/src/org_ops.rs:97-102,531-568,777-801,1143-1179`（修复原 `530-545,701-708,1071-1092`） |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **跨表面真源消费、导入范围门控与投影告警** | 前端以 `_orgTree` 为权威真源并响应 `projection_warnings` 与 `state_seq` 刷新；大库 Zotero 导入范围受控 | `[x]` | `paperforge/plugin/src/services/zotero-import-scope.ts#evaluateZoteroImportScope` / `#normalizeZoteroScopeSelection` / `#evaluateZoteroConfigReadback` / `#computeVeteranZoteroPreselection`；并与 [FE-2026-004A-paperforge-hub-table-cards-and-trees.md](FE-2026-004A-paperforge-hub-table-cards-and-trees.md) 对齐（`paperforge/plugin/src/views/paperforge-base-view.ts`、`paperforge/plugin/src/main.ts`、`paperforge/plugin/src/uikit/side-peek.ts` 消费契约） |
| **F2** | **笔记主权与删除安全** | 删除文件夹强确认声明不删笔记/PDF，遵守 `XC-2026-007` | `[x]` | `paperforge/plugin/src/views/paperforge-base-view.ts` + `paperforge/plugin/tests/spec4-base-organizer-closed-loop.test.ts` |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | `9/9 passed`（Wave 1 `229b67f9`） |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | **312/312 passed**（Wave 1 基线；Wave 2 收口 325/325）（含 `org_ops` 11、`query_ops` 16、`index_ops` 6、`sync_ops` 13、`journal_metrics` 14 全绿） |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[x]` | **107/107 文件，1,427/1,427 用例通过**（Wave 1 基线；Wave 2 收口 1,467/1,467）（含 `spec4-base-organizer-closed-loop.test.ts` 10 用例） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | **4/4 Chromium Chaos 套件通过**（Base / Settings / Sidebar 3 套件 100% passed） |

- **真机待确认项**：在真实 Windows + 600+ 篇 Zotero 真实库上验证既有顶层 `pf-inbox` 自动升级 `PF-INBOX` 与嵌套 `Work/pf-inbox` 不误冲突。

### 4.1 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证代码锚点 / 发现说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环` | `org_ops.rs:219-244` 写路径持有 `paperforge.db.write.lock` 文件锁 + WAL + 5s `busy_timeout` + 事务提交；`org_ops.rs:1753-1790` 只读 `org.tree` 绕过排他写锁仅在灾备恢复时升级写锁；`query_ops.rs:154-280` 单次读 Zotero |
| **2. 异常 / 损坏数据 / 缺失资源 / 崩溃恢复** | `✅ 已闭环` | `org_ops.rs:197-212, 248-364` 损坏 `org-snapshot.json` 自动隔离归档为 `org-snapshot.corrupt.<ts>.json` 防止反复崩溃，空库灾备恢复先 `PRAGMA foreign_keys=OFF` 事务写入后无条件恢复 `ON`；快照/投影失败不阻断 `state_seq` 递增并透传 `projection_warnings` |
| **3. Windows 平台陷阱** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `org_ops.rs:150-156, 477-478, 1229-1230, 1567` 已删除私有非原子实现，全部 3 处写入统一委托 `crate::platform::atomic_write_bytes`（`\\?\` 长路径 + fsync + 4× 重试退避），消除先删原 `.md` 再 rename 隐患 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环` | `org.*` 全量 0 向量重建；`org.assign` 仅投影受影响的 `affected_keys` 笔记；`zotero-import-scope.ts:1` `LARGE_LIBRARY_FOLDER_GUARD_THRESHOLD = 200` 门控防大库整库倾倒 |
| **5. UX / CJK / IME / 窄屏 / 焦点 / A11y** | `N/A` | 后端状态机与大库范围纯函数模块；交互与 5 类空态分治归属 `FE-2026-004A` |
| **6. 安全 / XSS / 净化 / 笔记主权** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `org_ops.rs:1413-1522` `update_frontmatter_projects` 纯函数仅改写顶层 `projects:` 块并保留 BOM/CRLF/注释/正文；拒绝控制字符与 `/`；删除文件夹绝不删笔记/PDF；笔记落盘（`:1567`）已切至 `platform::atomic_write_bytes` 彻底闭环笔记主权安全 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建审计基线 | 反向审计 `crates/paperforge-daemon/src/org_ops.rs` / `crates/paperforge-daemon/src/query_ops.rs` / `crates/paperforge-daemon/src/index_ops.rs` 与 `PF-INBOX` FSM | 定位 `GAP-BASE-04d`（缓存漏 `paperforge.json`）、`GAP-BASE-07`（孤儿成员）、`GAP-BASE-08`（双开 Zotero 与抢 10s 排他锁）、`GAP-BASE-09`（静默吞投影失败）、`GAP-BASE-10`（`PF-INBOX` 顶层/升级/键匹配缺陷） | 登记至 2026-12-29 Wave 1 审计归档快照 | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | 原子化拆分 & 闭环清零 | 从 Base 整理 Spec 拆出全栈整理真源 RFC 并完成 Wave 1 闭环修复 | 修复 `crates/paperforge-daemon/src/org_ops.rs`、`crates/paperforge-daemon/src/query_ops.rs`、`crates/paperforge-daemon/src/index_ops.rs` 与前端契约联动 | Rust 312/312 + Vitest 1,427/1,427 + Chromium Chaos 4/4 | `229b67f9` |
| 2026-12-30 | `v1.2-loop2-audit` | Loop 2 深度闭环审计 | 6 维实码盲区扫描（`org_ops.rs` / `query_ops.rs` / `zotero-import-scope.ts`） | 新增 §0 一眼总览与 §4.1 六维审查表；检出 `org_ops.rs:157-195`（及 `:517, :1268, :1606`）私有 `atomic_write_bytes` 在 Windows 上先删原文件再 rename 的 P0 笔记丢失隐患 | 已于 `v1.3-loop2-closed` 统一替换并单测覆盖 | `229b67f9` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 `org_ops.rs` Windows 非原子覆写 P0 盲区 | `crates/paperforge-daemon/src/org_ops.rs:150-156, 477-478, 1229-1230, 1567` 删除私有实现并全部委托 `crate::platform::atomic_write_bytes` | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** 全绿 | `working-tree` |
