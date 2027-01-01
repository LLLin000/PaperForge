---
rfc_id: FE-2026-004A-paperforge-hub-table-cards-and-trees
title: "PaperForge Hub 工作台（表格/卡片双模、双树与 5 类空态闭环）"
type: frontend
tier: T2
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "229b67f9"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-005-error-erp-honest-degradation
  - XC-2026-008-uikit-primitives-theme-and-vault-store
  - FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm
contracts:
  - "PBC-BASE-ORGANIZER-SSOT"
  - "LIB-007"
  - "LIB-008"
  - "LIB-012"
  - "LIB-018"
  - "PERF-004"
  - "PERF-013"
---

# [FE] PaperForge Hub 工作台（表格/卡片双模、双树与 5 类空态闭环） 活 RFC 与闭环设计文档

```yaml rfc-status
module: "文献库与整理"
ceo_summary: "Hub 表格/卡片双模、双树保位与弹窗焦点陷阱已闭环；待 600+ 篇真实库滚动与拖拽撤回体验实机验。"
stage: ci_green
owned_paths:
  - "paperforge/plugin/src/views/paperforge-base-view.ts"
  - "paperforge/plugin/src/uikit/filter-bar.ts"
  - "paperforge/plugin/src/uikit/side-peek.ts"
release_gates:
  cuj_e2e: ["CUJ-09"]
  perf_budget: "2,000+ 行虚拟滚动流畅，切视图零跳顶"
  upgrade_compat: "兼容表格/卡片双模偏好与旧筛选状态"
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

> **使用说明**：本 RFC 聚焦 **PaperForge Hub 主工作台前端**（`Bases/PaperForge Hub.base` 表格/卡片双模、左侧项目文件树 + 只读 Zotero 树、FilterBar、选择坞、SidePeek 与 5 类空态/降级分治），派生自 2026-12-29 Wave 1 审计归档快照。
> 全局 `LayerStack`、跨表面单一真源总线（`paperforge:state-changed`）与统一错误降级/5 类空态规范直接引用 [XC-2026-001-layerstack-focus-lightbox.md](XC-2026-001-layerstack-focus-lightbox.md)、[XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) 与 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)，本文不重复定义共享机制。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，设计系统见 [docs/DESIGN-SYSTEM.md](../DESIGN-SYSTEM.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - Hub 表格/卡片双模（2,000+ 篇定高虚拟滚动 + 12 行迟滞 + 30 行缓冲 + 原地增量 DOM 复用、`<=540px` 自动退化为变高分块零溢出）；左侧项目文件树 + 只读 Zotero 树（滚动保位取消旧 rAF 防跳顶、`F2`/`Delete` 键盘支持）；拖拽归类 Copy 语义 + `res.added` 计数 + Undo；`lastBaseSnapshotError` 诚实离线横幅与 5 类空态分治；FilterBar 保焦与 Reset 退栈；SidePeek 实时热更新；`addZoteroCollectionToSyncScope` 合法 Key 与失败回滚。
  - 自动化验证：`preflight.py` **12/12 PASS**、Vitest **112 文件 / 1,471**（含 `spec4-base-organizer-closed-loop.test.ts` 与 `tests/loop2-ts-closer.test.ts`）、Rust Daemon **336/336** + Reconstruct **18/18**、Chromium Chaos 4/4 套件（含 Base 2,000 篇滚动与 `540px` 零溢出 3 套件）全绿。
- **✅ Loop 2 源码深审发现与修复闭环（2 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · Esc 层级错位、缺焦点陷阱与卸载泄漏)** `paperforge/plugin/src/uikit/focus-trap.ts` & `paperforge/plugin/src/views/paperforge-base-view.ts:19-20, 2105-2106, 3608-3614, 4102-4105, 5241-5250, 6376-6417, 6630-6639, 7464-7473, 7826-7835`：`_openOrgConfirmModal` 已接入 `LAYER_PRIORITY.modal`、`trapModalFocus` 与 `onunload()` 清理，且全视图 8 处 `layerStack.register` 均已补齐显式 `LAYER_PRIORITY.*` 与 `element`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · 焦点悬空)** `paperforge/plugin/src/uikit/side-peek.ts:184-199`：`SidePeekController.close()` 在触发元素脱离 DOM 时已自动回退聚焦至 `this._hostEl`（必要时补 `tabIndex = -1`），消除焦点掉回 `document.body`。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ]` **真机物理验收项**：在真实 Windows + 600+ 篇 Zotero 真实库上抽检项目树深层滚动零跳顶、多选拖拽进项目并撤回、断连 Daemon 显示诚实离线重试条、超范围文献「加回同步范围」端到端闭环。
  - **有意不做（Non-Goals / 延后边界）**：SQLite `org_*` 持久化与 `PF-INBOX` 后端状态机归 `FS-2026-004B`；Zotero 树始终只读，不在 Obsidian 侧反向修改 Zotero 集合。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 用户痛点与业务价值
- **真实场景**：研究者在 PaperForge Hub 主工作台高频切换表格/卡片视图、滚动项目文件树与 Zotero 只读树、拖拽文献归类、筛选/批量操作与在 `540px` 极窄分屏下浏览时，曾遇到以下核心问题：
  1. 后端离线错误被 `catch` 吞为 `null`，界面误报「文献库为空」，离线横幅完全不可达；
  2. 将文献移出最后一个项目后仍回退旧 `row.org_folder_ids`，残留幽灵项目胶囊；
  3. 卡片视图被隐藏 `tbody` 截胡提前 `return`，永不响应 `changedKeys` 热更新；
  4. `_sameSnapshotRow` 漏 diff 项目与同步范围字段、`_orgTree` 加载后不刷新、`SidePeek` 不跟进更新；
  5. 「加回同步范围」写入展示路径而非合法 Zotero Key，失败无回滚且可能覆写后端范围；
  6. 拖拽文案与 copy 语义不符、Toast 错报总数而非 `res.added`、缺 Undo、取消拖拽未恢复侧栏且漏清 `_dragExpandTimer`；
  7. 项目树滚动保存未取消旧 rAF 导致 `_projectsScrollTop` 被 `0` 覆写跳顶；
  8. 0 个项目文件夹仍强插 `114px` `projects` 列；`<=540px` 变高行与定高虚拟滚动冲突且缺少紧凑项目/超范围徽标；
  9. 卡片视图、FilterBar、选择坞与 5 类空态交互不对等（筛选 Reset 留弹窗与 `LayerStack` 泄漏、零项智能视图误落筛选空态）。
- **预期体验效果**：表格与卡片双模实时同源、离线诚实降级、项目树与 Zotero 树滚动零跳顶、拖拽语义/计数/Undo 清晰、极窄 `540px` 零横向溢出、空态 5 分治精准清晰。

### 1.2 范围、非目标与引用的 XC 契约
- **本次包含（In Scope）**：
  - `paperforge/plugin/src/views/paperforge-base-view.ts`（表格/卡片双模、双树、拖拽归类、滚动保位、选择坞、虚拟滚动、5 类空态）；
  - `paperforge/plugin/src/uikit/filter-bar.ts`（焦点保持、Reset 退栈释放 `LayerStack`）；
  - `paperforge/plugin/src/uikit/side-peek.ts`（实时同步最新项目标签与状态）；
  - `paperforge/plugin/src/main.ts`（`lastBaseSnapshotError`、`_sameSnapshotRow` diff 扩展、`addZoteroCollectionToSyncScope`）；
  - `paperforge/plugin/styles.css`（`<=540px` 极窄响应式布局与紧凑徽标）。
- **明确不做（Non-Goals）**：
  - SQLite `org_*` 存储、`org.tree`/`org.assign`/`base-snapshot` 锁缓存与 `PF-INBOX` 后端状态机归属 [FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm.md](FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm.md)；
  - 不在 Obsidian 侧反向修改 Zotero 集合（Zotero 树始终只读）。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-001-layerstack-focus-lightbox.md](XC-2026-001-layerstack-focus-lightbox.md)：FilterBar 弹窗与选择坞退栈、键盘无障碍与焦点保持；
  - [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)：`paperforge:state-changed` 与 `_orgTree` 跨表面同步；
  - [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)：离线降级横幅与 5 类空态分治（真首次空库 / 筛选 0 命中 / 正向已清空 / 空项目文件夹 / 后端离线）。

---

## 二、外环：业务流与交互闭环设计（Stage 1 · 开工前冻结）

### 2.1 面包板连线（Breadboarding: Places → Affordances → Connections）

| 所在表面（Place） | 交互触点（Affordance） | 触发 / 禁用条件 | 执行中反馈 | 终态去向（Connection） | 异常出口（ERP） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Hub 主列表（表格 / 卡片） | 初次加载 / 刷新快照 | Daemon 在线或断连 | 骨架加载或保留上次渲染内容 | 表格行 / `.pf-paper-card` 同步渲染，并按 `changedKeys` 原地热更新 | `lastBaseSnapshotError` 非空时展示 `base-offline-banner` +「重试连接」CTA（绝不伪装空库） |
| 左侧项目文件树 / Zotero 树 | 滚动 / 点选节点 / `F2` / `Delete` | 双树独立滚动容器 | 取消旧 rAF 后记录真实 `_projectsScrollTop` | 节点激活零跳顶；删除强确认列出子目录与篇数且声明不删笔记/PDF | 操作失败保留树状态与提示 |
| 表格行 / 卡片 → 项目文件夹 | 拖拽归类 | 明确标示「加入项目（Copy）」语义 | 高亮目标文件夹；边缘悬停定时自动展开 | Toast 报真实新增篇数 `res.added` + 提供 Undo；取消拖拽恢复自动展开侧栏 | 失败弹出错误提示并回滚视觉计数 |
| 收件箱超范围徽标 | 点击「加回同步范围」 | 文献 `zotero_out_of_scope === true` | 解析合法 Zotero Collection Key 并合并后端同步范围 | 同步状态刷新并清除超范围提示 | 失败自动回滚配置并提示原因 |
| FilterBar / 选择坞 | 筛选切换 / 重置筛选 / Move 搜索与勾选 | 多选激活或筛选弹窗打开 | FilterBar 点选保持焦点；选择坞搜索不被勾选清空 | Reset 关闭筛选弹窗并注销 `LayerStack`；子树计数与左侧树共用 `_computeFolderSubtreeCount` | — |

### 2.2 全状态 × 事件矩阵（UI Stack 5+N 态 + 空态分治）
- **Hub 5 类空态/降级枚举**（遵守 `XC-2026-005`）：
  1. **后端离线 / 快照错误态**：`lastBaseSnapshotError` 非空 → `base-offline-banner` +「重试连接」；
  2. **真首次空库态**：后端健康且总篇数 `=== 0` → 引导 +「同步 Zotero 文献库」；
  3. **筛选 / 搜索 0 命中态**：全库非空但当前筛选 0 命中 →「当前筛选无匹配文献」+「重置筛选」（同步关闭弹窗并释放 `LayerStack`）；
  4. **正向已清空态**：`inbox` / `uncategorized` / `missing_pdf` 智能视图为 0 → 正向完成提示 +「查看全部文献」/「抓取新文献」；
  5. **空项目文件夹态**：自建项目下 0 篇 →「该项目暂无文献」+「+ 抓取文献到此项目」。
- **异步竞态与卸载清理**：`_projectsScrollTop` 写入前取消旧 rAF 防 `0` 覆写；`onunload` 必清 `_dragExpandTimer`；`_orgTree` 作为权威真源覆盖已移出最后项目的行记录防幽灵胶囊。

### 2.3 4 档容器宽度与防御式布局预算
- 宽屏（`>=1280px`）/ 标准（`850–1060px`）/ 窄栏（`680px`）/ 极窄（`540px`）：
  - 纯 `px` 元数据列 + 唯一 `auto` 标题列；0 个项目文件夹时不强插 `114px` `projects` 列；
  - `<=540px` 隐藏非核心列，关闭定高虚拟化以兼容变高行，并在紧凑副标题展示项目与超范围徽标，确保 `scrollWidth <= clientWidth` 零横向溢出。

### 2.4 横向兄弟组件影响清单
- [FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm.md](FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm.md)：消费 `org.tree` / `org.assign` / `base-snapshot` 契约与 `projection_warnings`；
- 表格视图、卡片视图、左侧项目树、选择坞 Move 弹窗与 `SidePeek` 统一使用 `_orgTree` 与 `_computeFolderSubtreeCount`。

---

## 三、中环：组件七维完备契约与实时落地台账（Stage 2 · 实时同步）

| # | 闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **数据与状态闭环** | 离线横幅可达不伪装空库；移出最后项目清幽灵胶囊；卡片热更新不被隐藏 `tbody` 截胡；diff 完整并刷新 `_orgTree`/`SidePeek` | `[x]` | **GAP-BASE-01 / GAP-BASE-02 / GAP-BASE-03 / GAP-BASE-04（前端）已清零**：`paperforge/plugin/src/main.ts` 暴露 `lastBaseSnapshotError` + 扩充 `_sameSnapshotRow`（修复原 `6914-6923,7012-7055`）；`paperforge/plugin/src/views/paperforge-base-view.ts:103,1103-1328,1705-2055,7486-7810,9421-9668`（修复原 `1086-1166,1538-1547,1567-1573,3312-3450`）实现 `_orgTree` 权威清幽灵与 `_patchChangedCards`；`paperforge/plugin/src/uikit/side-peek.ts:64-144` 实时同步打开中 SidePeek |
| **2** | **交互与焦点闭环** | 双树 `role="tree"`/方向键/`F2`/`Delete`；FilterBar 点选保焦与 Reset 退栈；选择坞搜索保值保焦；卡片顶栏全选/排序与网格方向键 | `[x]` | **GAP-BASE-15（含 `15c`）已清零**：`paperforge/plugin/src/uikit/filter-bar.ts:41-66,299-384,454-460`（修复原 `302` 丢焦与 Reset 泄漏）；`paperforge/plugin/src/views/paperforge-base-view.ts` 共享 `_computeFolderSubtreeCount`、正向已清空三态 + CTA、清空选区注销 `LayerStack`（修复原 `8660-8782`） |
| **3** | **防御式布局闭环** | 0 文件夹不强插 `114px` `projects` 列；`<=540px` 关闭定高虚拟化并展示紧凑徽标，零横向溢出 | `[x]` | **GAP-BASE-14 已清零**：`paperforge/plugin/src/views/paperforge-base-view.ts:2285-2291,6618-6655,8206-8225,9958-9967` + `paperforge/plugin/styles.css`（修复原 `1919-1929,6470-6477` 与 `paperforge/plugin/styles.css`） |
| **4** | **错误与恢复闭环** | 加回同步范围写合法 Zotero Key 并支持失败回滚；拖拽 copy 语义 + 真实 `res.added` Toast + Undo | `[x]` | **GAP-BASE-05 / GAP-BASE-12 已清零**：`paperforge/plugin/src/main.ts` `addZoteroCollectionToSyncScope`（修复原 `6133-6179` 错写展示路径无回滚）；`paperforge/plugin/src/views/paperforge-base-view.ts:2059-2085,3686-4001,4127-4161,5128-5190`（修复原 `3434,3510,3599`） |
| **5** | **文案与认知闭环** | 统一「项目文件树」词表、明确「加入项目（Copy）」、删除文件夹强确认不删笔记/PDF | `[x]` | `paperforge/plugin/src/views/paperforge-base-view.ts` 强确认对话框与双语词表 |
| **6** | **生命周期清理** | 滚动保存取消旧 rAF 防 `0` 覆写跳顶；取消拖拽恢复侧栏；`onunload` 清理 `_dragExpandTimer` | `[x]` | **GAP-BASE-12 / GAP-BASE-13 已清零**：`paperforge/plugin/src/views/paperforge-base-view.ts:4713-4734` 取消旧 rAF 防 `_projectsScrollTop = 0`；`onunload` 清理 `_dragExpandTimer`（修复原 `1767`） |
| **7** | **横向兄弟对齐** | 表格/卡片/侧栏/选择坞/SidePeek 全链路一致并补齐专项回归测试 | `[x]` | `paperforge/plugin/tests/spec4-base-organizer-closed-loop.test.ts`（10 用例全绿） |

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

### 4.1 L1 机器下限
| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | `9/9 passed`（Wave 1 `229b67f9`） |
| Rust 核心门禁（Wave 1 全量基线） | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | **312/312 passed**（Wave 1 基线；Wave 2 收口 325/325）（Wave 1 `229b67f9` 全仓基准） |
| 插件构建 + Typecheck + Vitest + Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[x]` | **107/107 文件，1,427/1,427 用例通过**（Wave 1 基线；Wave 2 收口 1,467/1,467）（含 `spec4-base-organizer-closed-loop.test.ts` 10 用例） |
| 真实 Chromium 混沌交互套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | **4/4 Chromium Chaos 套件通过**（Base / Settings / Sidebar 3 套件 100% passed，含 2,000 篇滚动零漂移、项目列排序、`540px` 零溢出） |

### 4.2 L2 真实 Chromium 像素与体感上限
| 核验场景（表面 × 宽度 × 主题 × 状态） | 证据标识 | 人工核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| Base 表格 `1440 / 1060 / 540px` + 卡片视图（Dark + Light） | `run_all_ui_chaos.py`（Base 3 套件全绿） | 2,000 篇虚拟滚动零漂移、列宽拖拽、卡片与侧栏零溢出 | `[x]` |
| 真实 Windows + 600+ 篇 Zotero 真实库抽检 | 待 `2.1.14-beta.10` 真机抽检 | 见 §4.3 | `[ ]` |

### 4.3 真机待确认项
- 在真实 Windows + 600+ 篇 Zotero 真实库下核验：滚动项目树后点选深层文件夹零跳顶、拖拽多篇进项目并点撤回、断开 Daemon 弹出诚实离线重试条而非空库提示、将超范围文献「加回同步范围」端到端闭环。

### 4.4 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证代码锚点 / 发现说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环` | `paperforge-base-view.ts:4713-4734` 滚动保存取消旧 rAF 防 `0` 覆写跳顶；`_renderCoalesceTimer` 80ms 合并高频刷新；`_orgTree` 权威真源覆盖移出最后项目的幽灵胶囊；拖拽取消恢复侧栏并清 `_dragExpandTimer` |
| **2. 异常 / 损坏数据 / 缺失资源 / 崩溃恢复** | `✅ 已闭环` | `main.ts` 暴露 `lastBaseSnapshotError` 驱动离线降级横幅（绝不伪装空库）；5 类空态分治明确；`addZoteroCollectionToSyncScope` 失败回滚；`_deleteOrgFolder` 对不可用后端返回明确 `danger` Toast |
| **3. Windows 平台陷阱** | `🧪 待真机验` | 导出 CSV 使用 `URL.createObjectURL` 后 1s `revokeObjectURL`（`paperforge-base-view.ts:5338-5344`）；桌面拖拽、滚动与 600+ 篇真实 Zotero 库待 Windows 实机抽检 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环` | `paperforge-base-view.ts:7080-7250` 2,000+ 篇虚拟滚动（12 行迟滞 + 30 行缓冲 + 增量复用现存 TR）；`onunload()`（`:2057-2120`）释放全部定时器、rAF、`ResizeObserver`、滚动监听与 workspace `EventRef` |
| **5. UX / CJK / IME / 窄屏 / 焦点 / A11y** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `<=540px` 隐藏非核心列并关闭定高虚拟化零溢出；FilterBar 补齐 IME 守卫与点选保焦；`paperforge-base-view.ts:2105-2106, 3608-3614, 4102-7835` 已全量补齐 `LAYER_PRIORITY.*` / `trapModalFocus` / `onunload` 注销；`side-peek.ts:184-199` 已补齐脱离 DOM 宿主焦点回退 |
| **6. 安全 / XSS / 净化 / 笔记主权** | `✅ 已闭环` | 全视图 DOM 均通过 `mkEl` / `textContent` 构建（零 `innerHTML` 拼接用户数据）；删除文件夹强确认声明绝不删笔记/PDF，Zotero 树严格只读 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建审计基线 | 反向审计 Hub 表格/卡片、双树、FilterBar 与 SidePeek | 定位前端项 `GAP-BASE-01/02/03/04/05/12/13/14/15`（含 `15c`） | 登记至 2026-12-29 Wave 1 审计归档快照 | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | 原子化拆分 & 闭环清零 | 从 Base 整理 Spec 拆出前端原子 RFC 并完成 Wave 1 闭环修复 | 修复 `paperforge/plugin/src/views/paperforge-base-view.ts`、`paperforge/plugin/src/main.ts`、`paperforge/plugin/src/uikit/filter-bar.ts`、`paperforge/plugin/src/uikit/side-peek.ts`、`paperforge/plugin/styles.css` | Rust 312/312 + Vitest 1,427/1,427 + Chromium Chaos 4/4（Base 3 套件全绿） | `229b67f9` |
| 2026-12-30 | `v1.2-loop2-audit` | Loop 2 深度闭环审计 | 6 维实码盲区扫描（`paperforge-base-view.ts` / `filter-bar.ts` / `side-peek.ts`） | 新增 §0 一眼总览与 §4.4 六维审查表；检出 `pf-org-delete-confirm` 优先级/焦点陷阱/`onunload` 漏注销、7 处 `layerStack.register` 缺显式优先级，及 `side-peek.ts` 脱离 DOM 焦点回退缺失（P1） | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `229b67f9` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 Base 弹窗层级/焦点陷阱/卸载泄漏与 SidePeek 焦点回退 2 项 P1 盲区 | 抽离 `src/uikit/focus-trap.ts`，修复 `paperforge-base-view.ts:19-20,2105-2106,3608-3614,4102-7835` 全 8 处注册与 `side-peek.ts:184-199` 宿主回退 | Vitest **112 文件 / 1,471**（含 `tests/loop2-ts-closer.test.ts`）+ Rust Daemon **336/336** + Preflight **12/12** 全绿 | `working-tree` |
