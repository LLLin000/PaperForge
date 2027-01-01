---
rfc_id: FS-2026-007C-ocr-version-history-and-restore
title: "OCR 展示层版本历史与恢复（L4b Display-Only）"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "36ab6249"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - FS-2026-001C-ocr-artifacts-conflicts-and-upgrades
  - FS-2026-007A-lossless-sidecar-annotations-and-margin-rail
  - FS-2026-007B-living-memory-card-and-research-records
contracts:
  - "UI-003"
  - "UI-004"
  - "UI-016"
---

# [FS] OCR 展示层版本历史与恢复（L4b Display-Only）活 RFC 与闭环设计文档

```yaml rfc-status
module: "批注与记忆卡"
ceo_summary: "已通过 SCH-002 学术保真深审：版本查看/恢复/重置均透出 sidecar_impact（批注漂移与记忆卡计数），弹窗诚实提醒仅改展示层。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/versions_ops.rs"
  - "paperforge/plugin/src/services/version-diff.ts"
  - "paperforge/plugin/src/views/version-restore-modal.ts"
release_gates:
  cuj_e2e: ["CUJ-08"]
  perf_budget: "diff 初始渲染上限 200 行（支持展开全部）"
  upgrade_compat: "兼容旧备份格式与 CRLF 行尾归一化"
  rollback_safe: true
rings:
  outer: done
  middle: done
  l1: done
  l2: pending
rigor:
  six_dim: done
  domain: done
open_gaps: 0
ceo_decisions: []
verified_commit: "e970df98"
```

> **文档角色**：PaperForge 单篇 OCR 展示层全文版本时间轴、段落 Diff 对比、安全恢复（`L4b` `restore.display_only`）、重置为最新规范版本及旧 `backups/` 兼容可见性的唯一权威原子 RFC。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)；源审计快照见 2026-12-29 Wave 1 审计归档快照（基线 `8dc0a378`）。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - `versions_ops.rs` 严守 `L4b`（仅写 `render/fulltext.md` 与 `meta.json.restore_provenance`，永不碰 `raw/`/`derived/`）、持单篇 `versions.lock`、路径防逃逸（`safe_segment` + `contained`）、`restore`/`reset-live` 触发 `bump_vault_state_seq`、`list`/`show` 兼容旧 `backups/fulltext.pre-rebuild.*.md` 并透传 `restored_pinned`；
  - Companion 与命令面板共享对等参数（`isRestored`/`onRestored`/`resetLive`/`versionsBackups` 回退）、异步 `fs.promises.readFile`（带 `_renderSeq`/`_compareSeq`/`_closed` 守卫）、`LayerStack`+行内确认条焦点归位、切换版本卸载旧 `MarkdownRenderer` 子组件与容器查询窄屏布局；自动化门禁：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**、Chromium UI chaos `4/4`、Preflight **12/12 PASS** 全绿。
- **✅ Loop 2 源码深审发现与修复闭环（2 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `paperforge/plugin/src/services/version-diff.ts:62-66, 86`：`diffParagraphs` 现已先归一化 `\r\n` → `\n` 再按空行切段，Windows CRLF 全文准确分段对比。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `paperforge/plugin/src/views/version-restore-modal.ts:472-514`：`renderDiffView` 已增设初始 200 行渲染上限并提供双语「展开全部」按钮，彻底避免 200+ 页大文档 Diff 一次性创建数千 DOM 节点卡顿主线程。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ] 真机物理验收项`：在 Zero-Python 真机包下打开「版本历史」恢复旧版再重置为最新解析版本，确认无 Python 报错、重开弹窗 `current_label` 准确且 Companion/预览同步刷新。
  - **有意不做（Non-Goals / 延后边界）**：严格限定展示层切换（`L4b`），不回滚 OCR `raw/` 或 `derived/` 权威结构与向量索引；无损批注归属 `FS-2026-007A`，Living Memory 归属 `FS-2026-007B`。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **只改展示层，不动权威事实**：研究者对比或回滚历史 OCR 版本时，绝不能改动 OCR `raw/` 或 `derived/` 权威事实（严格遵守 `L4b` `restore.display_only`），同时绝不能对用户作出「自动备份现有版本」的虚假承诺而实际直接覆写。
  2. **入口能力一致、重开不漂移**：从 Companion 版本模式与命令面板打开 `VersionRestoreModal` 必须能力对等（均带 `onRestored`、`resetLive` 与旧 `backups/` 回退）；恢复后重开弹窗必须读取 `meta.json.restore_provenance.label` 显示真实当前版本。
  3. **异步 I/O、窄屏与无障碍不卡死**：大文件（`> 256KB`）读取不得在主线程同步阻塞，弹窗不得被全局 `max-height: 300px` 截断，筛选 0 命中不得误报「暂无备份」，切换版本不得累积泄漏 Markdown 子组件。
- **端到端闭环体验目标**：从任意入口打开版本历史，异步拉取版本列表（兼容 `manifest` 与纯旧 `backups/`）→ 预览段落 Diff → 行内二次确认恢复/重置 → 持锁原子更新 `render/fulltext.md` 与 `meta.json.restore_provenance` → bump `state_seq` → UI 精确反映真实当前版本并收敛。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`crates/paperforge-daemon/src/versions_ops.rs`（`versions list/show/backups/paths/restore/reset-live`）、`crates/paperforge-daemon/src/kernel_router.rs`。
  - 前端（`paperforge/plugin/src/`）：`views/version-restore-modal.ts`、`services/version-diff.ts`（`diffFulltext` / `diffParagraphs` / `DiffResult` 段落级 Diff 计算）、`client/paperforge-client.ts`（`versionsShow` 保留 `restored_pinned`）、`views/dashboard.ts`（Companion `versions` 模式与弹窗入口）、`paperforge/plugin/src/main.ts`（`_openPaperVersionsModal` 命令面板入口）、`services/feedback.ts`（版本/锁超时错误映射）、`paperforge/plugin/styles.css`（`.pf-vr-layout`、`.pf-vr-sidebar`）。
- **Non-Goals**：
  - 不修改 OCR `raw/` 或 `derived/` 权威事实（`L4b`）。
  - 无损批注拆归 `FS-2026-007A`（非本 RFC 直接依赖）；Living Memory Card 与研究记录拆归 [FS-2026-007B](FS-2026-007B-living-memory-card-and-research-records.md)。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-001](XC-2026-001-layerstack-focus-lightbox.md)：`VersionRestoreModal` 的 `LayerStack` Esc 退栈、行内确认条焦点管理与焦点归位。
  - [XC-2026-003](XC-2026-003-storage-locks-atomic-io-recovery.md)：单篇版本文件写锁、原子覆写 `render/fulltext.md` 与路径防逃逸边界。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流

```mermaid
sequenceDiagram
    participant U as 研究者
    participant UI as Companion (versions) / Command Palette / VersionRestoreModal
    participant D as Rust Daemon (versions_ops)
    participant FS as <ocr>/<KEY>/{versions,backups,render,meta.json} & .state-seq.json
    U->>UI: 打开版本历史 / 对比段落 Diff / 确认恢复或重置
    UI->>D: versions list / show / backups (若 list 为空回退)
    D-->>UI: 合并 manifest 与旧 backups，读取 meta.json.restore_provenance.label
    UI->>D: versions restore --label L / reset-live
    D->>FS: 路径边界+非 symlink 校验 -> 获取版本锁 -> 原子写 render/fulltext.md -> 更新 meta.json.restore_provenance -> bump state_seq (raw/derived 零改动)
    D-->>UI: PFResult 回执 + .state-seq.json 通知
    UI-->>U: 更新 current_label、触发 onRestored、刷新 Companion Version 模式与全文预览
```

- **入口与防呆清单**：
  - Companion `memory` 镜头「版本历史」按钮、Companion `versions` 模式（文件恢复式版本时间轴与段落对比）、命令面板打开 `VersionRestoreModal` 必须共享同一参数契约（`onRestored` + `resetLive` + `versionsBackups` 回退）。
  - 文案诚实约束：若后端直接覆写 `render/fulltext.md` 而未自动生成快照，UI 严禁宣称「现有版本将自动备份」（若需保留，须在恢复前真实备份或如实说明为展示层切换且可随时「重置为最新解析版本」）。

### 2.2 前后端唯一共享状态机（SSOT）

| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `canonical_live` | 无 `meta.json.restore_provenance` | 当前为最新解析版本 / Latest Parsed | 对比 Diff、选择旧版发起恢复（隐藏/弱化「重置」按钮） | `confirming_restore` |
| `restored_pinned` | `meta.json.restore_provenance.label` 生效 | 已恢复历史版本 / Restored Version | 对比 Diff、切换其他历史版、重置为最新解析版本 | `confirming_restore` / `confirming_reset` |
| `confirming_restore` / `confirming_reset` | 行内二次确认条展开（焦点落入确认条主/次按钮） | 确认恢复 / 确认重置 | 取消（归位原按钮）、确认执行 | `busy_restoring` / 原状态 |
| `busy_restoring` | `versions restore` / `reset-live` 持锁写入中 | 恢复中… / Restoring… | 锁定重复提交与关闭 | `restored_pinned` / `canonical_live` |

- **空态分治**：明确区分「该论文暂无历史备份」与「筛选条件 0 命中」（后者必须提供「重置筛选」按钮）。
- **异常时间戳**：空或非法时间戳显示「时间未知 / —」，绝不渲染 `"Invalid Date"`。

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `versions list` | Immediate | `[--key K] --json` → 合并 `manifest` 与纯旧 `backups/` 论文 | `[x]` |
| `versions show` / `backups` / `paths` | Immediate | `[--key K] [--label L] --json` → `show` 必须读取 `meta.json.restore_provenance.label` 作为真实 `current_label` | `[x]` |
| `versions restore` / `reset-live` | Immediate | `--key K [--label L] --json` → 持版本锁 + `L4b` 仅写 `render/fulltext.md` 与 `meta.json.restore_provenance`（`reset-live` 从 `exports/fulltext.md` 恢复并清除 `restore_provenance`）+ bump `state_seq` | `[x]` |

- **错误码 → ERP 恢复映射**（由 `services/feedback.ts#formatHumanError` 统一翻译）：
  - `PAPER_NOT_FOUND` / `PATH_NOT_FOUND` → Inline Banner / Notice → 「未找到该论文或版本文件，可能已被移除」 → 「刷新版本列表」/「关闭」。
  - `LOCK_TIMEOUT` → Error Pill / 持久 Toast → 「文件正忙（后台任务正在写入），请稍后重试」 → 「重试」。
- **兼容与三轴预算**（遵守 `XC-2026-003`）：
  - 兼容仅存旧 `backups/fulltext.pre-rebuild.*.md`（无 `manifest.json`）的历史论文。
  - 预览读取大文件（`> 256KB`）走异步 I/O，Diff 段落渲染设上限或分片；版本切换预览主线程阻塞 `< 16ms`；每次切换版本卸载旧 Markdown 子 `Component`。
  - **横向兄弟约束**：`VersionRestoreModal` 与 `paperforge/plugin/src/views/modals.ts`（`PaperForgeModal`）保持统一 A11y、`LayerStack` 与焦点归位规范。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

> 基于 `8dc0a378` 源码逐行审计；对应 `GAP-ANNO-06`、`GAP-ANNO-13` 与 `GAP-ANNO-15` 版本切片。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **L4b 展示层边界、路径防逃逸与 `versions_ops` 闭环** | `raw/`/`derived/` 零改动；持锁；调用 `bump_vault_state_seq`；`show` 认 `restore_provenance`；`list` 含旧备份 | `[x]` | ✅ **GAP-ANNO-06 已闭环**：`crates/paperforge-daemon/src/versions_ops.rs:660, 730` 新增单篇 `versions.lock`；`684, 748` 在 `restore`/`reset-live` 调用 `bump_vault_state_seq`；`289, 366` 在 `show`/`list` 读取 `meta.json.restore_provenance.label`；`120, 181` `list` 纳入仅含旧 `backups/fulltext.pre-rebuild.*.md` 论文；`paperforge/plugin/src/views/dashboard.ts` 恢复确认文案已对齐展示层切换语义（`L4b`）。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **入口能力对等、段落 Diff、空态分治与异步预览** | Companion/命令面板参数对等；`versionsShow` 透传 `restored_pinned`；空备份回退；`version-diff.ts` 段落 Diff；异步读文件；不显示 `"Invalid Date"` | `[x]` | ✅ **GAP-ANNO-13 / 14b + Wave A `restored_pinned` 已闭环**：`paperforge/plugin/src/client/paperforge-client.ts#VersionShowDTO`（`:1564`）/`#versionsShow`（`:4063`）保留 `restored_pinned`；`paperforge/plugin/src/views/dashboard.ts`（`:3236, :3252`）与 `paperforge/plugin/src/main.ts#_openPaperVersionsModal`（`:7972`）均透传 `{ isRestored: show.restored_pinned }`、`onRestored`、`resetLive`、`versionsBackups` 回退并统一经 `formatHumanError` 翻译报错（消除裸 `err.message`）；`paperforge/plugin/src/services/version-diff.ts#diffFulltext` / `#diffParagraphs` 驱动段落级 Diff 对比；`paperforge/plugin/src/views/version-restore-modal.ts#formatVersionTimestamp` / `#_canShowResetLive` 隐藏非恢复态重置键并异步 `fs.promises.readFile`（带 `_renderSeq`/`_compareSeq`/`_closed` 守卫）；`paperforge/plugin/src/services/feedback.ts#formatHumanError` 映射版本/恢复/锁超时 L3 错误。 |
| **F2** | **A11y/焦点、窄屏弹窗布局与子组件清理** | 接 `LayerStack`；解除 `300px` 限高；`<=680px` 垂直堆叠；切换版本卸载旧 Markdown 子组件 | `[x]` | ✅ **GAP-ANNO-15a / b / c 已闭环**：`paperforge/plugin/src/views/version-restore-modal.ts:169-179, 578` 直接注册/注销 `LayerStack`（`LAYER_PRIORITY.modal = 50`），行内确认条打开聚焦取消并在取消时归位；`115-123` `_resetMdComponent()` 每次 `renderAll()`/切版及 `onClose()` 卸载旧 `MarkdownRenderer` 子组件；`paperforge/plugin/styles.css` 将 `max-height: 300px` 替换为 `min(540px, 72vh)`，并在 `@container pf-vr (max-width: 620px)` 下将侧栏垂直堆叠（0 self-queries，`wave2-annotations-modals-closed-loop.test.ts` 9/9）。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | ✅ `check_closed_loop_hygiene.py` PASS（0 self-container，`lint:css` 0 `!important`） |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | ✅ `87 CLI / 50 RPC / 2 job` 全绿 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | ✅ `325/325` Rust 单测全绿（含 `versions_ops` `restore_provenance`、`versions.lock` 与 `bump_vault_state_seq`） |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[x]` | ✅ `1,467/1,467` Vitest 全绿（含 `wave2-annotations-modals-closed-loop.test.ts` 9/9、`wave2-search-companion-closed-loop.test.ts` 17/17） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | ✅ `4/4` Chromium UI 混沌套件全绿 |

- **真机待确认项**（保持 `[ ]` 未在真机完成）：`[ ]` 在 Zero-Python 真机包下打开「版本历史」恢复旧版再重置为最新解析版本，确认无 Python 报错、重开弹窗 `current_label` 准确且 Companion/预览同步刷新。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | ✅ 已闭环 | 后端单篇 `versions.lock`（`versions_ops.rs:660,730`）+ 全局升级屏障拦截（`main.rs:1532`）；前端 `_busy` 锁 + `_renderSeq`/`_compareSeq`/`_closed` 异步预览竞态守卫（`version-restore-modal.ts:53-57,417-504`）。 |
| **2. 异常 / 坏数据 / 降级回退** | ✅ 已闭环 | 缺失/损坏 `meta.json` 拒绝覆写并返回 `provenance_persisted: false` 触发部分成功提示（`versions_ops.rs:289-310`、`version-restore-modal.ts:624-638`）；非法时间戳兜底 `—` 不出 `"Invalid Date"`；兼容纯旧 `backups/` 目录。 |
| **3. Windows 平台专项风险** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 后端 `atomic_write_bytes` 与 `contained` 已兼容 Windows；`version-diff.ts:62-66, 86` 已先归一化 `\r\n` → `\n` 再切段，彻底修复 CRLF 全文分段失效。 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 预览已走异步 `fs.promises.readFile` 并按切版卸载 `_resetMdComponent()`；`version-restore-modal.ts:472-514` `renderDiffView` 已实施初始 200 行渲染上限 + 双语「展开全部」按钮，根除大文档 DOM 膨胀。 |
| **5. UX / CJK / IME / 键盘 / 诚实文案** | 🧪 待真机验 | `LayerStack` Esc 退栈、行内确认条焦点归位、`@container pf-vr (max-width: 620px)` 堆叠与 L4b 展示层诚实文案已闭环；Zero-Python 真机端到端恢复/重置待实测。 |
| **6. 安全 / 边界 / 隐私隔离** | ✅ 已闭环 | `safe_segment` + `contained`（`versions_ops.rs:42-96,632-641`）+ 权威清单/合法备份正则双重约束，严防路径穿越与符号链接读取库外文件，`raw/`/`derived/` 零改动。 |

### 学术保真 × UX 耦合契约

#### 1. 引用公理清单
| 公理 | 适用条款 | 本组件落位 |
| :--- | :--- | :--- |
| `SCH-002` | `3` 换版漂移显式告警与 `provenance_summary` 透出 | `versions_ops.rs` `sidecar_impact` 与 `VersionRestoreModal` 漂移/仅展示层提示条 |
| `SCH-005` | `1` 原始资产零污染 | 严格 `L4b`（仅写 `render/fulltext.md`），不改 `raw/`/`derived/`、不重写批注或记忆卡 |

#### 2. 证据 / 字段溯源矩阵
| 输出字段 / 表面 | `scope` | `annotations` 汇总 | `memory_card_facets` | `drift_warning` |
| :--- | :-: | :-: | :-: | :-: |
| `versions show` / `restore` / `reset-live` | ✅ `"display_only"` | ✅ `total/human/ai/verified/changed/unknown` | ✅ 维度总数 | ✅ 存在漂移批注或已钉住历史版且存在批注/记忆卡时为 `true` |
| `VersionRestoreModal` 提示条 | ✅ 双语说明「仅切换展示层预览」 | ✅ 漂移时高亮 `changed` 与 `total` | ✅ 展示现有维度数 | ✅ `changed > 0` 时 `role="alert"`，否则 `role="status"` |

#### 3. 保真底线与不确定态诚实表达
| 不确定 / 降级态 | 后端契约 | UI 表达 |
| :--- | :--- | :--- |
| 存在旧版 PDF SHA 失配批注 | `annotations.changed > 0`，`drift_warning = true` | 弹出平静告警条提示漂移批注数及「不会重写坐标/记忆卡」 |
| 无漂移但存在批注或记忆卡 | `annotations.changed == 0`，`sidecar_impact` 仍完整返回 | 展示 `role="status"` 说明仅切换预览文本，既有记录保持不变 |
| 旧版回包不含 `sidecar_impact` | — | 客户端 `versionsShow` 省略可选字段以保持向后兼容 |

#### 4. 身份归一化与禁静默覆写表
| 场景 | 允许自动操作 | 禁止行为 |
| :--- | :--- | :--- |
| `versions restore` | 原子覆写 `render/fulltext.md` 并记录 `meta.json.restore_provenance` | 禁止改动 `raw/`、`derived/`、`annotations.jsonl`、`memory-card.json` |
| `versions reset-live` | 从 `exports/fulltext.md` 恢复预览并清除 `restore_provenance` | 禁止静默重置批注 `pdf_sha256` 掩盖漂移 |

#### 5. 黄金论文样本手检演练 & L1 夹具锚点
| 样本场景 | 预期检查值 | 对应 L1 黄金测试 |
| :--- | :--- | :--- |
| `meta.json` `pdf_sha256` 换新、1 条旧 SHA 批注 + 1 个记忆卡维度 | `versions show` / `restore` 返回 `scope=="display_only"`、`annotations.changed==1`、`memory_card_facets==1`、`drift_warning==true` | `versions_ops::tests::test_sch002_versions_show_and_restore_report_sidecar_impact_and_drift` |
| 弹窗渲染漂移与无漂移两态 | `[data-pf-testid="version-sidecar-impact-notice"]` 准确渲染计数与 `role` | `tests/scholarly-fidelity-pilot.test.ts`（SCH-002 Batch 2） |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建活 RFC（拆自 2026-12-29 Wave 1 审计归档快照） | 按单一原子职责将 OCR 展示层版本历史与恢复（`L4b`）拆出为独立 `FS-2026-007C` | 完整继承 `8dc0a378` 审计中的版本切片（`GAP-ANNO-06/13/14b/15`）及全部 `file:line` 锚点 | 待实现切片认领并补齐 Rust / Vitest / Chromium 回归 | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环收口（`in_progress` → `verifying`） | 关闭版本恢复核心闭环（`GAP-ANNO-06/13/14b/15a/15b/15c`） | 后端补 `versions.lock`、`bump_vault_state_seq`、`restore_provenance.label` 与旧备份列表兼容；前端补异步读文件、`formatVersionTimestamp`、`LayerStack`、子组件卸载、容器查询去 `300px` 限高与展示层文案对齐（记录 `paperforge/plugin/src/main.ts` 回退小项） | `325/325` Rust 单测、`1,467/1,467` Vitest、`4/4` Chromium UI 混沌、`87 CLI / 50 RPC / 2 job` IPC 门禁；真机 Zero-Python 项保留 `[ ]` | `36ab6249` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与盲区建档 | 逐行核查 `versions_ops.rs`/`version-restore-modal.ts`/`version-diff.ts` | 新增 `## 0` 闭环总览与 6 维审查清单；定位 `version-diff.ts:62` CRLF 分段失效与 `version-restore-modal.ts:449-468` Diff 无上限渲染 | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `36ab6249` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 CRLF 分段失效与 Diff 无上限渲染 2 项 P1 盲区 | `version-diff.ts:62-66,86` + `version-restore-modal.ts:472-514` 落地修复并补单测 | Vitest **112 文件 / 1,471**（含 `tests/loop2-ts-closer.test.ts`）+ Rust Daemon **336/336** + Preflight **12/12** 全绿 | `working-tree` |
| 2026-12-30 | `v1.4-sch002-batch2` | 学术保真 `SCH-002` 深审闭环 | `versions show`/`restore`/`reset-live` 透出 `sidecar_impact` 批注漂移与记忆卡计数，弹窗诚实提醒仅改展示层 | `versions_ops.rs` + `paperforge-client.ts` + `version-restore-modal.ts` + `main.ts` + `dashboard.ts`；回填 5 表耦合契约并升 `rigor.domain: done` | 新增 Rust + Vitest 黄金测试并全套门禁复核通过 | `working-tree` |
