---
rfc_id: FS-2026-007C-ocr-version-history-and-restore
title: "OCR 展示层版本历史与恢复（L4b Display-Only）"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - XC-2026-003-storage-locks-atomic-io-recovery
  - FS-2026-007B-living-memory-card-and-research-records
contracts:
  - "UI-003"
  - "UI-004"
  - "UI-016"
---

# [FS] OCR 展示层版本历史与恢复（L4b Display-Only）活 RFC 与闭环设计文档

> **文档角色**：PaperForge 单篇 OCR 展示层全文版本时间轴、段落 Diff 对比、安全恢复（`L4b` `restore.display_only`）、重置为最新规范版本及旧 `backups/` 兼容可见性的唯一权威原子 RFC。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)；源审计快照见 `PF-20261229-fs-annotations-living-memory-versions.md`（基线 `8dc0a378`）。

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
  - 后端（`crates/paperforge-daemon/src/`）：`versions_ops.rs`（`versions list/show/backups/paths/restore/reset-live`）、`kernel_router.rs`。
  - 前端（`paperforge/plugin/src/`）：`views/version-restore-modal.ts`、`views/dashboard.ts`（Companion `versions` 模式与弹窗入口）、`main.ts`（命令面板打开 `VersionRestoreModal` 入口）、`services/feedback.ts`（版本/锁超时错误映射）、`styles.css`（`.pf-vr-layout`、`.pf-vr-sidebar`）。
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
  - **横向兄弟约束**：`VersionRestoreModal` 与 `modals.ts`（`PaperForgeModal`）保持统一 A11y、`LayerStack` 与焦点归位规范。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

> 基于 `8dc0a378` 源码逐行审计；对应 `GAP-ANNO-06`、`GAP-ANNO-13` 与 `GAP-ANNO-15` 版本切片。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **L4b 展示层边界、路径防逃逸与 `versions_ops` 闭环** | `raw/`/`derived/` 零改动；持锁；调用 `bump_vault_state_seq`；`show` 认 `restore_provenance`；`list` 含旧备份 | `[ ]` | **已落地**：`versions_ops.rs:68-96, 581-591` 严格路径包含与防符号链接逃逸，且 `raw/`/`derived/` 零触碰（`L4b`）。<br>**GAP-ANNO-06 (P1·版本恢复闭环残缺)**：`versions_ops.rs:407-469, 615-635, 674-688` 中 `restore`/`reset-live` 无文件锁且**从未调用 `bump_vault_state_seq`**；`restore` 仅写 `meta.json.restore_provenance` 不改 `manifest.json.current`，且 `versions show` (`465-469`) 不读 `restore_provenance.label`，重开弹窗仍把旧版本标为 `current`；`versions list` (`407-426`) 遗漏仅有 `backups/` 的论文；`dashboard.ts:7065-7068` 宣称「现有版本将自动备份」，实际 `versions_ops.rs:615` 直接覆写无备份。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **入口能力对等、空态分治与异步预览** | Companion/命令面板参数对等；空备份回退；异步读文件；不显示 `"Invalid Date"`；区分恢复态 | `[ ]` | **GAP-ANNO-13 (P1·版本恢复入口割裂与空态混淆)**：`dashboard.ts:3217-3236` 从 Companion 打开 `VersionRestoreModal` 漏传 `onRestored` 与 `resetLive`（对比 `main.ts:7754-7755`）；`main.ts:7746` 未在 `versions.length === 0` 时回退查询 `versionsBackups`；`version-restore-modal.ts:74-108`（同步读 `74-75, 95-99`）主线程同步 `fs.readFileSync`；`167, 233` 空时间戳渲染 `"Invalid Date"`；`427-442` 未区分是否处于恢复态常驻显示重置按钮；`dashboard.ts:6889-6899`（及 `7036`）版本筛选 0 命中误显示「暂无备份」且无重置筛选按钮。<br>**GAP-ANNO-14b (P1·错误码未映射)**：`services/feedback.ts:60-184` 未映射版本/锁超时错误码。 |
| **F2** | **A11y/焦点、窄屏弹窗布局与子组件清理** | 接 `LayerStack`；解除 `300px` 限高；`<=680px` 垂直堆叠；切换版本卸载旧 Markdown 子组件 | `[ ]` | **已落地**：`version-restore-modal.ts:190-222` 列表支持方向键、`Home`、`End`。<br>**GAP-ANNO-15a (P1·焦点与 `LayerStack`)**：`version-restore-modal.ts:104-108, 254-349` 未接 `LayerStack` 且展开行内确认条后焦点掉回 `document.body`。<br>**GAP-ANNO-15b (P1·弹窗截断与窄屏溢出)**：`styles.css:8924-8928` `.pf-vr-layout.pf-vr-layout.pf-vr-layout` 全局将 `VersionRestoreModal` 限死在 `max-height: 300px`，且 `.pf-vr-sidebar`（`styles.css:5296` 起，`5307-5314`）固定 `210px` 宽在 `<=680px` 下无垂直堆叠。<br>**GAP-ANNO-15c (P1·子组件内存泄漏)**：`version-restore-modal.ts:353-359` 每次切换版本均向同一 `this.mdComponent` 累积子组件直至弹窗关闭。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待 `GAP-ANNO-06/13/14b/15` 版本切片收口后执行 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 待验证 `versions list/show/backups/paths/restore/reset-live` 全绿 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 需补版本锁、`bump_vault_state_seq`、`show` 认 `restore_provenance`、`list` 含旧备份回归 |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 待补入口参数对等、异步文件读取、`"Invalid Date"` 防护、筛选 0 命中空态与子组件清理单测 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待核验 `VersionRestoreModal` `1060 / 680px` Dark/Light（解除 `300px` 截断、窄屏堆叠）与 Companion `versions` 模式 `360 / 300 / 280px` |

- **真机待确认项**：在 Zero-Python 真机包下打开「版本历史」恢复旧版再重置为最新解析版本，确认无 Python 报错、重开弹窗 `current_label` 准确且 Companion/预览同步刷新。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建活 RFC（拆自 `PF-20261229-fs-annotations-living-memory-versions`） | 按单一原子职责将 OCR 展示层版本历史与恢复（`L4b`）拆出为独立 `FS-2026-007C` | 完整继承 `8dc0a378` 审计中的版本切片（`GAP-ANNO-06/13/14b/15`）及全部 `file:line` 锚点 | 待实现切片认领并补齐 Rust / Vitest / Chromium 回归 | `pending-closure` |
