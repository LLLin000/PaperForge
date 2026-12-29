---
rfc_id: FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm
title: "SQLite 统一整理真源（org_*）、0 向量投影与 PF-INBOX 状态机闭环"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "229b67f9"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - FE-2026-004A-paperforge-hub-table-cards-and-trees
  - BE-2026-004C-zotero-readonly-sync-and-easyscholar
contracts:
  - "PBC-BASE-ORGANIZER-SSOT"
  - "PBC-ZOTERO-SYNC-INBOX"
---

# [FS] SQLite 统一整理真源（org_*）、0 向量投影与 PF-INBOX 状态机闭环 活 RFC 与闭环设计文档

> **使用说明**：本 RFC 聚焦 **SQLite `org_*` 整理真源、`base-snapshot` / `org.tree` 锁与缓存一致性、Frontmatter `projects:` 0 向量投影以及 `PF-INBOX` 统一防冲突状态机**（T3），派生自 `PF-20261229-fs-base-organizer-zotero-sync.md`。
> 跨表面真源总线、存储锁与原子 IO、以及用户 `.md` 笔记主权/Zotero 只读边界直接引用 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)、[XC-2026-003-storage-locks-atomic-io-recovery.md](XC-2026-003-storage-locks-atomic-io-recovery.md) 与 [XC-2026-007-human-sovereign-notes-and-zotero-boundary.md](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md)，本文不重复定义共享机制。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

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

### 2.2 前后端唯一共享状态机（SSOT · `PF-INBOX` `org_ops.rs:73-94`）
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
| **B3** | **`base-snapshot` & `org.tree` 锁/缓存性能与容错** | 配置指纹含 `paperforge.json` SHA-256；单次读 Zotero；只读不抢 10s 写锁；返回 `projection_warnings` 且快照写失败不跳过投影/`state_seq` | `[x]` | **GAP-BASE-04d/08/09 已清零**：`crates/paperforge-daemon/src/query_ops.rs:121-177,213-280`（修复原 `124-146,249-253`）；`crates/paperforge-daemon/src/org_ops.rs:570-615,755-775,1753-1790`（修复原 `1627` 抢写锁）；`org_ops.rs:1534-1615,1910-2335`（修复原 `1486-1511,1905-2132`） |
| **B4** | **`PF-INBOX` 统一防冲突状态机** | 仅检查顶层集合防误判 `Work/pf-inbox`；`is_escalated_inbox_name` 豁免 `PF-INBOX-2..99`；`collection_key != zotero_key` 返回 `false` | `[x]` | **GAP-BASE-10 已清零**：`crates/paperforge-daemon/src/org_ops.rs:97-102,531-568,777-801,1143-1179`（修复原 `530-545,701-708,1071-1092`） |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **跨表面真源消费与投影告警** | 前端以 `_orgTree` 为权威真源并响应 `projection_warnings` 与 `state_seq` 刷新 | `[x]` | 与 [FE-2026-004A-paperforge-hub-table-cards-and-trees.md](FE-2026-004A-paperforge-hub-table-cards-and-trees.md) 对齐（`paperforge-base-view.ts`、`main.ts`、`side-peek.ts` 消费契约） |
| **F2** | **笔记主权与删除安全** | 删除文件夹强确认声明不删笔记/PDF，遵守 `XC-2026-007` | `[x]` | `paperforge/plugin/src/views/paperforge-base-view.ts` + `tests/spec4-base-organizer-closed-loop.test.ts` |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | `9/9 passed`（Wave 1 `229b67f9`） |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | **312/312 passed**（含 `org_ops` 11、`query_ops` 16、`index_ops` 6、`sync_ops` 13、`journal_metrics` 14 全绿） |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[x]` | **107/107 文件，1,427/1,427 用例通过**（含 `spec4-base-organizer-closed-loop.test.ts` 10 用例） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | **4/4 Chromium Chaos 套件通过**（Base / Settings / Sidebar 3 套件 100% passed） |

- **真机待确认项**：在真实 Windows + 600+ 篇 Zotero 真实库上验证既有顶层 `pf-inbox` 自动升级 `PF-INBOX` 与嵌套 `Work/pf-inbox` 不误冲突。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建审计基线 | 反向审计 `org_ops.rs` / `query_ops.rs` / `index_ops.rs` 与 `PF-INBOX` FSM | 定位 `GAP-BASE-04d`（缓存漏 `paperforge.json`）、`GAP-BASE-07`（孤儿成员）、`GAP-BASE-08`（双开 Zotero 与抢 10s 排他锁）、`GAP-BASE-09`（静默吞投影失败）、`GAP-BASE-10`（`PF-INBOX` 顶层/升级/键匹配缺陷） | 登记至 `PF-20261229-fs-base-organizer-zotero-sync.md` | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | 原子化拆分 & 闭环清零 | 从 Base 整理 Spec 拆出全栈整理真源 RFC 并完成 Wave 1 闭环修复 | 修复 `org_ops.rs`、`query_ops.rs`、`index_ops.rs` 与前端契约联动 | Rust 312/312 + Vitest 1,427/1,427 + Chromium Chaos 4/4 | `229b67f9` |
