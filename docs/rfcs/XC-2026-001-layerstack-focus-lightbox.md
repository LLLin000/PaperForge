---
rfc_id: XC-2026-001-layerstack-focus-lightbox
title: "全局 LayerStack Esc 退栈 × 快捷键/IME × 焦点归位 × 三套灯箱统一契约"
type: xc
tier: T3
status: verifying
owner: "PaperForge Architecture"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "22bea4ea"
related_rfcs:
  - XC-2026-006-reader-viewport-vs-annotations-arbitration
  - XC-2026-008-uikit-primitives-theme-and-vault-store
  - FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar
  - FE-2026-003C-reconstruct-reflowable-reader
  - FE-2026-004A-paperforge-hub-table-cards-and-trees
  - FE-2026-005B-express-onboarding-and-welcome
  - FS-2026-006B-spotlight-quick-switcher-and-citations
  - FS-2026-007A-lossless-sidecar-annotations-and-margin-rail
  - FS-2026-007B-living-memory-card-and-research-records
  - FS-2026-007C-ocr-version-history-and-restore
contracts:
  - "UI-003"
  - "UI-004"
  - "UI-014"
  - "CITE-006"
  - "PDF-018"
  - "PBC-PDF-READER-VIEWPORT"
  - "PBC-RECONSTRUCT-READER"
---

# [XC] 全局 `LayerStack` Esc 退栈 × 快捷键/IME × 焦点归位 × 三套灯箱统一契约

```yaml rfc-status
module: "跨模块共享契约"
ceo_summary: "全局 LayerStack、Esc 退栈、IME 守卫与灯箱归焦已通过 Loop 2 修复与单测；待 Windows 中文 IME 真机抽检。"
stage: ci_green
owned_paths:
  - "paperforge/plugin/src/uikit/layer-stack.ts"
  - "paperforge/plugin/src/uikit/context-menu.ts"
  - "paperforge/plugin/src/uikit/focus-trap.ts"
  - "paperforge/plugin/src/uikit/side-peek.ts"
  - "paperforge/plugin/src/views/modals.ts"
release_gates:
  cuj_e2e: ["CUJ-06", "CUJ-07"]
  perf_budget: "Esc 退栈与焦点归位 < 16ms（单帧）"
  upgrade_compat: "兼容现有 Obsidian 原生弹窗与 popout 窗口"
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

> **文档类型**：跨切面共享机制 / 多域控制权仲裁契约（Cross-Cutting & Arbitration Contract）。
> **触发条件**：跨 ≥2 个产品域/表面的共享机制，或两份及以上 RFC 对同一状态/手势/数据存在控制权冲突时，**严禁在各功能 RFC 中重复定义**，必须在此建立唯一权威裁决。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - `LayerStack` 5 档语义优先级（`modal: 50 > lightbox: 40 > drawer: 30 > popover: 20 > inline: 10`）+ 同级 LIFO + IME 守卫 + 未注册前景 `.modal-container` 让渡 + 非空输入栏首按 Esc 清空让渡；全仓弹窗统一接入 `PaperForgeModal` / `installModalA11y`（含 `MemoryFacetHistoryModal`、`ConfirmMigrationModal`、`ReleaseNotesModal`）；三套灯箱统一注册 `LAYER_PRIORITY.lightbox (40)` 与 `img.decode()` 防黑闪；Spotlight / `[@` 补全 / Living Memory 编辑器 / Quick Switcher 补齐 IME 与焦点链路。
  - 自动化验证：`check_closed_loop_hygiene.py` PASS、Preflight **12/12 PASS**、Vitest **112 文件 / 1,471**（含 `spec3` / `wave2-annotations-modals` / `wave2-search-companion` / `wave2-settings-upgrade` / `tests/loop2-ts-closer.test.ts` 回归）、Rust Daemon **336/336** + Reconstruct **18/18**、Chromium Chaos `4/4` 套件（17/17 子套件）全绿。
- **✅ Loop 2 源码深审发现与修复闭环（4 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · 单次 Esc 双层误关)** `paperforge/plugin/src/uikit/context-menu.ts:8, 181, 236-239`：`ContextMenu` 的 `Escape` 处理已补齐 `ev.stopPropagation()`，并显式注册 `{ priority: LAYER_PRIORITY.modal + 5, element: menu }`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · 前景原生 Modal 误穿透)** `paperforge/plugin/src/views/modals.ts:141-150`：`installModalA11y` 注册 `LayerStack` 已传入 `{ priority: prio, element: modalContainer ?? contentEl }`，前景原生 `.modal-container` 按 `Esc` 不再穿透关闭底层 PaperForge 弹窗。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · 删除确认弹窗优先级/焦点陷阱/卸载泄漏)** `paperforge/plugin/src/uikit/focus-trap.ts` & `paperforge/plugin/src/views/paperforge-base-view.ts:19-20, 2105-2106, 3608-3614, 4102-7835`：`_openOrgConfirmModal` 已注册 `LAYER_PRIORITY.modal`、接入 `trapModalFocus` 与 `onunload()` 清理，全视图 8 处注册均已补齐显式优先级与 `element`；且 `welcome-modal.ts:141-156` 已接入 `LayerStack`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · 灯箱断图占位与 SidePeek 焦点回退)** `paperforge/plugin/src/views/reconstruct-reader.ts:914-935`、`paperforge/plugin/src/views/dashboard.ts:3978-3986, 4110-4131` 与 `paperforge/plugin/src/uikit/side-peek.ts:184-199`：两套灯箱均已补齐断图失败占位 UI 与本地化 `alt`，`SidePeekController.close()` 脱离 DOM 时已自动回退聚焦至 `this._hostEl`。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ]` **真机物理验收项**：在真实 Windows Obsidian Electron 下用中文输入法（微软拼音/搜狗）实测全仓弹窗/搜索栏 IME 组合态 Esc/Enter，以及嵌套打开 Obsidian 设置窗 + PaperForge 弹窗/右键菜单时的单步 Esc 退栈顺序。
  - **有意不做（Non-Goals / 延后边界）**：双模阅读器视口手势与批注撤销仲裁归 `XC-2026-006`；各弹窗内部业务表单校验与持久化归各自原子 RFC。

---

## 一、适用边界与冲突背景（Stage 0）

### 1.1 为什么必须独立成 XC 契约
- **覆盖产品域 / 表面**：PDF 原文阅读器（`paperforge/plugin/src/views/pdf-annotator.ts`）、重构流式阅读器及暗房灯箱（`paperforge/plugin/src/views/reconstruct-reader.ts`）、Companion 伴读侧栏与图表灯箱（`paperforge/plugin/src/views/dashboard.ts`）、PaperForge Hub 筛选弹窗（`paperforge/plugin/src/uikit/filter-bar.ts` / `paperforge/plugin/src/views/paperforge-base-view.ts`）、悬浮球 Spotlight 与插入引用弹窗（`paperforge/plugin/src/views/floating-orb.ts`）、Quick Switcher 与 `[@` 引用补全（`paperforge/plugin/src/views/quick-switcher.ts` / `paperforge/plugin/src/views/citation-suggest.ts`）、Welcome/Express/SetupWizard/MemoryFacetHistory/ResearchRecord/VersionRestore 模态框集群（`paperforge/plugin/src/views/modals.ts` / `paperforge/plugin/src/views/welcome-modal.ts` / `paperforge/plugin/src/views/research-record.ts` / `paperforge/plugin/src/views/version-restore-modal.ts`）。
- **历史分散定义导致的真实事故**：
  1. **Esc 劫持与层序错位**：`paperforge/plugin/src/views/reconstruct-reader.ts` 曾使用 `window` capture 阶段监听 Esc 直接关灯箱，穿透并误关前景 Obsidian 模态框；多个浮层省略优先级参数退化为默认 `popover (20)`，导致 Esc 关掉底层面板而非顶层灯箱或翻译提示胶囊（`GAP-PDF-10`、`GAP-PDF-11`）。
  2. **三套图表灯箱体验与焦点归位撕裂**：Reconstruct 暗房灯箱、Companion 灯箱（`paperforge/plugin/src/views/dashboard.ts`）与 PDF 批注/图表灯箱（`paperforge/plugin/src/views/pdf-annotator.ts`）各自实现 `z-index`、预加载与关闭逻辑，出现切图黑闪、`z-index` 被工具栏遮挡、关闭文案误标「取消」、以及触发按钮卸载后焦点掉回 `document.body`（`GAP-PDF-13`）。
  3. **中文 IME 组合态与非空输入框抢键**：`paperforge/plugin/src/views/floating-orb.ts`（Spotlight 与插入引用）、`paperforge/plugin/src/views/citation-suggest.ts`（漏 `compositioncancel`）与 Companion Living Memory 内联编辑器（`paperforge/plugin/src/views/dashboard.ts`）缺失 `ev.isComposing || ev.keyCode === 229` 守卫，导致拼音候选期间按 `Enter`/`Esc` 触发 RPC、提交草稿或直接关窗（`GAP-SEARCH-09`、`GAP-SEARCH-10`、`GAP-ANNO-09b`）。
  4. **模态框忙态绕过与重绘丢焦**：`PaperForgeSetupWizardModal` 缺 `canClose` 忙态守卫且重绘强抢焦点；`MemoryFacetHistoryModal` 裸继承 `Modal` 无焦点陷阱与 `LayerStack`；`VersionRestoreModal` 与 `ResearchRecordModal` 展开确认条/重绘后焦点丢失；`paperforge/plugin/src/views/pdf-annotator.ts` 批注编辑弹层保存中未阻断关闭且旁注卡仅支持鼠标（`GAP-SET-10`、`GAP-ANNO-12`、`GAP-ANNO-15a`、`GAP-UPG-12`）。

### 1.2 唯一权威裁决范围与非目标
- **本契约唯一裁决（Authoritative Scope）**：
  1. 全局 `LayerStack` 5 档语义优先级（`modal: 50 > lightbox: 40 > drawer: 30 > popover: 20 > inline: 10`）与 Esc 单步退栈裁决规则；
  2. 全仓 IME 组合态守卫（`compositionstart` / `compositionend` / `compositioncancel` + `isComposing || keyCode === 229`）与非空输入栏首按 Esc 清空让渡规则；
  3. 模态框/弹层焦点陷阱、忙态 `canClose` 阻断与关闭后焦点精准归位（含触发节点脱离 DOM 的回退策略）；
  4. 三套图表灯箱（Reconstruct / Companion / PDF Visual）统一层级、预加载防黑闪、`z-index` 与键盘/关闭语义。
- **明确不裁决（Non-Goals）**：
  - PDF 视口 `Ctrl+Wheel` 缩放与批注选中/撤销栈之间的控制权仲裁归 [XC-2026-006](XC-2026-006-reader-viewport-vs-annotations-arbitration.md)；
  - 各弹窗内部表单校验规则、业务 RPC 调用与数据持久化归各自原子 RFC。

---

## 二、外环：跨切面唯一契约与控制权仲裁矩阵（Stage 1 · 冻结）

### 2.1 共享机制 / 优先级 / 仲裁总表

| 冲突场景 / 共享触点 | 参与方 A | 参与方 B | 唯一裁决规则（优先级 / 归属权） | 违规兜底与可观测信号 |
| :--- | :--- | :--- | :--- | :--- |
| **Esc 退栈层级裁决** | `LayerStack` 高优先级层（`modal: 50` / `lightbox: 40`） | 低优先级层（`drawer: 30` / `popover: 20` / `inline: 10`） | **严格按 `LAYER_PRIORITY` 数值降序，同级按单调递增 `seq` 后进先出（LIFO）**；单次 Esc 仅 `dismissTop()` 退出最顶层，严禁省略 `priority` 隐式落入 `20` | `paperforge/plugin/src/uikit/layer-stack.ts:128-155` 唯一仲裁入口；禁止新增绕过 `LayerStack` 的 `window` capture Esc 监听器 |
| **未注册前景 Obsidian Modal 让渡** | 宿主 `.modal-container` 可见弹窗 | 插件内注册层（`< modal: 50` 或非当前 `topModal` 子树） | `LayerStack.handleKeyDown` 先扫描可见 `.modal-container`：若顶层优先级 `< 50` 或不在最前 `topModal` 内，立即返回 `false` 让渡宿主模态框处理 | `paperforge/plugin/src/uikit/layer-stack.ts:175-192`；防止灯箱/浮层穿透关闭宿主设置窗或确认框 |
| **中文 IME 组合态 vs 快捷键** | 系统输入法（`compositionstart` ~ `compositionend`/`cancel`） | `Esc` / `Enter` / `Tab` / 方向键 / 搜索防抖 | **`ev.isComposing \|\| ev.keyCode === 229` 或组件 `_composing === true` 时 100% 放行 IME**，禁发检索 RPC、禁提交表单、禁关闭弹层或退栈；必须同时监听 `compositioncancel` | `paperforge/plugin/src/uikit/layer-stack.ts:158` 入口硬拦截；所有文本输入组件与快捷键监听统一复核 |
| **非空输入栏 Esc 清空 vs 关层** | 聚焦中的可编辑非空 `<input>` / `<textarea>` | 当前 `LayerStack` 顶层浮层/抽屉 | 首次 `Escape` 在 `isNonEmptyEditableInput(focusedTarget)` 为真时返回 `false`，优先清空输入词；输入已空后的第二次 `Escape` 才退栈关层 | `paperforge/plugin/src/uikit/layer-stack.ts:195-204`；文本类型限定 `""`/`search`/`text`/`url`/`email`/`tel`/`number`/`password` 及 `textarea` |
| **三套图表灯箱统一契约** | Reconstruct 暗房灯箱 / Companion 灯箱 / PDF 批注图表灯箱 | 工具栏 / 侧栏 / 宿主模态框 | 三套灯箱**必须**统一以 `LAYER_PRIORITY.lightbox (40)` 注册 `LayerStack`；渲染前执行 `is-preloading` + `img.decode()` 防黑闪；支持 `0.5x–3x` 放大与滚动；关闭按钮文案统一为「关闭 / Close」（严禁「取消」）；`z-index` 高于工具栏与侧栏（PDF 灯箱 `2600`） | 图片加载失败渲染明确占位提示与关闭按钮，不留空白黑屏 |
| **关闭后焦点归位（Focus Return）** | 关闭的灯箱 / 模态框 / 弹层 | 触发元素 `returnFocusEl` 或宿主容器 | 打开时记录触发元素；关闭时先检验 `returnFocusEl?.isConnected`，若仍在 DOM 则精确 `focus()`，若因异步重绘已卸载则回退至稳定宿主容器（如 `containerEl`）或最近可聚焦锚点，**严禁落回 `document.body`** | 全部继承 `PaperForgeModal`（`paperforge/plugin/src/views/modals.ts:64-246`）；独立弹窗/弹层须显式实现焦点陷阱与归位 |
| **忙态 / 保存中关闭阻断** | 正在写盘/迁移/剪枝/保存的弹窗或弹层 | 用户按 `Esc`、点遮罩或辅助「取消/保留全部」按钮 | `canClose()` 返回 `false` 时，**所有关闭出口（Esc / 遮罩 / 右上角 × / 次要按钮）必须同步禁用或拦截**，防止半途卸载导致状态分裂；同时为不可取消操作（如 `db_compact`）隐藏取消按钮 | 拦截时保持焦点在弹窗内并给出简短提示或轻抖反馈 |
| **iframe 内部热键穿透与转发** | 重构阅读器同源 `<iframe>`（`paperforge/plugin/src/views/reconstruct-reader.ts`） | 宿主视图（`paperforge/plugin/src/views/pdf-annotator.ts`）`LayerStack` 与热键 | iframe 内部 `keydown` 必须过滤 IME 后，将 `Escape`（无内部选区工具栏时）、`D`（切换视图）、`Ctrl/Cmd+Z`（撤销批注）、`T`（翻译模式）结构化转发至宿主统一裁决（细则见 [XC-2026-006](XC-2026-006-reader-viewport-vs-annotations-arbitration.md)） | `paperforge/plugin/src/views/reconstruct-reader.ts:663-707`；禁止 iframe 私自消费宿主全局热键 |
| **弹窗/列表重绘保焦与 ARIA 关联** | 异步快照到达 / 节点选中 / 表单内联确认展开 | 键盘用户当前焦点与屏幕阅读器 | 异步重绘禁止无条件调用 `focusInitial()` 抢走用户输入焦点；星图节点与 `FilterBar` 重置须保焦或移交至目标确认按钮；Tab 栏必须成对声明 `role="tablist"` / `tab`（`id`, `aria-controls`） / `tabpanel`（`aria-labelledby`）；模糊搜索须配 `role="combobox"` / `aria-expanded` / `aria-controls` / `aria-activedescendant` | 静态审查与 Chromium 混沌套件断言键盘 Tab/Enter/Esc 焦点链路不中断 |

### 2.2 全生命周期不变量（Invariants）
1. **优先级显式声明不变量**：全仓所有 `layerStack.register(...)` 调用**必须显式传入 `LAYER_PRIORITY.<tier>`**（`inline=10` / `popover=20` / `drawer=30` / `lightbox=40` / `modal=50`），严禁省略参数隐式依赖默认 `20`。
2. **单一 Esc 裁决权不变量**：同一按键事件绝不得同时触发两个关闭动作；除 `LayerStack.handleKeyDown` 与 `PaperForgeModal` 外，严禁新增裸 `window.addEventListener("keydown", ..., true)` 捕获拦截 `Escape`。
3. **IME 全生命周期保护不变量**：任何会响应 `Enter`/`Escape`/输入防抖的输入框（含 Spotlight、插入引用、`[@` 补全、Living Memory 编辑器、批注弹层、Quick Switcher）必须覆盖 `compositionstart`、`compositionend`、`compositioncancel` 与 `ev.isComposing || ev.keyCode === 229`。
4. **焦点永不悬空不变量**：灯箱、弹层、模态框关闭或内部确认条展开后，`document.activeElement` 必须落在有效的可见交互节点或宿主容器上；挂载 `onClose`/`destroy` 时必须对称调用 `layerStack.unregister(id)` 防止幽灵层阻塞后续 Esc。
5. **三套灯箱平权不变量**：Reconstruct、Companion、PDF Visual 三套灯箱共享同一套优先级（`40`）、`img.decode()` 预加载防黑闪、缩放交互、失败占位与焦点回退语义。
6. **忙态全出口一致拦截不变量**：弹窗处于提交/升级/剪枝忙态时，`Esc`、遮罩点击、关闭 `×` 与次要退出按钮（如「保留全部」）必须统一服从 `canClose()`，不存在绕过侧门。

### 2.3 受约束的关联 RFC 双向互链清单

| 关联 RFC ID | 角色（生产者 / 消费者 / 仲裁方） | 必须遵守的本契约条款 |
| :--- | :--- | :--- |
| `FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar` | 消费者 / 宿主 | 工具栏搜索浮层（`inline: 10`）、菜单（`popover: 20`）与 PDF 图表灯箱（`lightbox: 40`）显式注册 `LayerStack`；灯箱 `z-index: 2600`、暗房缩放与关闭文案统一 |
| `FE-2026-003C-reconstruct-reflowable-reader` | 消费者 / 转发方 | 移除 `window` capture Esc 劫持；暗房灯箱注册 `lightbox: 40`、选段工具栏注册 `popover: 20`；iframe 热键转发遵守 IME 守卫 |
| `FE-2026-004A-paperforge-hub-table-cards-and-trees` | 消费者 | `FilterBar` 重置筛选时释放 `LayerStack` 并保持焦点；双树键盘导航（`role="tree"` / `treeitem` / `F2` / `Delete`）与选择坞保焦 |
| `FE-2026-005B-express-onboarding-and-welcome` | 消费者 | `PaperForgeSetupWizardModal` 接入 `canClose` 忙态守卫与 `LayerStack`，禁止重绘强抢输入焦点；Settings 顶栏补齐 `tablist/tab/tabpanel` ARIA 关联 |
| `FS-2026-006B-spotlight-quick-switcher-and-citations` | 消费者 | Spotlight 与插入引用补齐 IME 守卫与打开自动聚焦；`[@` 补全监听 `compositioncancel`；Quick Switcher `onClose()` 清理异步回调；星图节点选中不销毁焦点 |
| `FS-2026-007A-lossless-sidecar-annotations-and-margin-rail` | 消费者 | 批注编辑弹层补齐焦点陷阱、归位与保存忙态锁关闭；旁注卡补齐 `tabindex`/`role`/键盘操作 |
| `FS-2026-007B-living-memory-card-and-research-records` | 消费者 | Living Memory 内联编辑器补齐 IME 守卫与 `LayerStack` 注册；`MemoryFacetHistoryModal` 接入 `PaperForgeModal` A11y；`ResearchRecordModal` 重绘后保焦 |
| `FS-2026-007C-ocr-version-history-and-restore` | 消费者 | `VersionRestoreModal` 接入 `LayerStack`；展开行内二次确认条后焦点精准移交确认/取消按钮，不掉回 `document.body` |
| `XC-2026-006-reader-viewport-vs-annotations-arbitration` | 兄弟仲裁方 | 协作裁决双模阅读器内部 Esc、选区工具栏与 iframe 热键在视口手势和批注撤销之间的二级让渡顺序 |

---

## 三、中环：全仓落地与横向对齐台账（Stage 2 · 实时同步）

| # | 契约条款 / 共享基础设施 | 关键核验点 | 状态 | 源码锚点与对齐说明 |
| :-: | :--- | :--- | :-: | :--- |
| **X1** | **核心 `LayerStack` 仲裁引擎** | 5 档语义优先级、LIFO 同级排序、IME 拦截、`.modal-container` 让渡、非空输入首按 Esc 清空 | `✅` | `paperforge/plugin/src/uikit/layer-stack.ts:11-209`（`LAYER_PRIORITY`、`LayerStack.handleKeyDown`） |
| **X2** | **统一模态框 A11y 底座** | 焦点陷阱、背景 `inert`、`canClose` 钩子与返回焦点骨架 | `✅` | `paperforge/plugin/src/views/modals.ts:64-246`（`PaperForgeModal`） |
| **X3** | **PDF / Reconstruct / Companion 三套灯箱对齐** | 均使用 `LAYER_PRIORITY.lightbox (40)`、`img.decode()` 预加载防黑闪、脱离 DOM 焦点回退、`z-index: 2600`、移除 capture Esc 劫持 | `✅` | **GAP-PDF-10/11/13 已清零**：`paperforge/plugin/src/views/pdf-annotator.ts`、`paperforge/plugin/src/views/reconstruct-reader.ts:663-707, 923`、`paperforge/plugin/src/views/dashboard.ts`、`paperforge/plugin/src/views/pdf-live-translation.ts:1427`、`paperforge/plugin/styles.css` |
| **X4** | **Hub `FilterBar` / 悬浮球模糊候选 ARIA** | 筛选重置同步释放 `LayerStack`；模糊候选框具备 `combobox` ARIA 与 `aria-live="polite"` | `✅` | **GAP-BASE-15 / GAP-FETCH-15 已清零**：`paperforge/plugin/src/uikit/filter-bar.ts:41-66, 299-384, 454-460`、`paperforge/plugin/src/views/floating-orb.ts`（`closePopover` 清理类名与 ARIA 属性） |
| **X5** | **Spotlight / 插入引用 / `[@` / Quick Switcher IME 与焦点收口** | 补齐 IME 组合守卫与 `compositioncancel`、插入引用打开自动聚焦、Quick Switcher `onClose` 守卫、星图节点选中保焦 | `✅` | **GAP-SEARCH-09/10/11b/14b 已清零**：`paperforge/plugin/src/views/floating-orb.ts`（`isComposing` 守卫与打开自动聚焦）、`paperforge/plugin/src/views/citation-suggest.ts`（`compositioncancel` + `isComposing`）、`paperforge/plugin/src/views/quick-switcher.ts`（`onClose` + `_closed` 守卫）、`paperforge/plugin/src/views/related-papers.ts`（SVG 节点 `tabindex="0"` 与选中保焦）；测：`wave2-search-companion-closed-loop.test.ts` |
| **X6** | **批注弹层 / 旁注卡 / Living Memory / 历史与版本弹窗收口** | Living Memory 编辑器补 IME 与 `LayerStack`；`MemoryFacetHistoryModal` / `ConfirmMigrationModal` / `ReleaseNotesModal` 接入 `PaperForgeModal` A11y；批注弹层焦点陷阱与忙态锁；旁注卡键盘可达；`ResearchRecordModal` 与 `VersionRestoreModal` 保焦及 `LayerStack` | `✅` | **GAP-ANNO-09b/12/15a + Wave A 裸 Modal 已清零**：`paperforge/plugin/src/views/dashboard.ts`（`_loadLivingMemoryInto` 草稿保护、`MemoryFacetHistoryModal` `installModalA11y`）、`paperforge/plugin/src/views/research-record.ts`（`record-detail-close` + `.pf-record-correction-item` 保焦）、`paperforge/plugin/src/views/pdf-annotator.ts`（批注弹层焦点陷阱/忙态锁 + 旁注卡键盘可达）、`paperforge/plugin/src/views/version-restore-modal.ts`（`LAYER_PRIORITY.modal` + 行内确认条保焦）、`paperforge/plugin/src/main.ts`（Wave A 迁移 `ConfirmMigrationModal` 与 `ReleaseNotesModal` 接入 `PaperForgeModal` A11y）；测：`wave2-annotations-modals-closed-loop.test.ts` |
| **X7** | **Settings 向导与孤儿弹窗忙态守卫 & Tablist ARIA** | `SetupWizardModal` 补 `canClose` + `LayerStack` + 停止重绘抢焦；`OrphanModal` 忙态禁用「保留全部」；Settings 顶栏补齐 `id`/`aria-controls`/`tabpanel` | `✅` | **GAP-SET-10/16 / GAP-UPG-12 已清零**：`paperforge/plugin/src/views/modals.ts`（`PaperForgeSetupWizardModal#canClose` + 孤儿弹窗忙态守卫）、`paperforge/plugin/src/settings-v21-layout.ts`（6-Tab `id`/`aria-controls` ↔ `role="tabpanel"`/`aria-labelledby`）；测：`wave2-settings-upgrade-closed-loop.test.ts` |

---

## 四、内环：自动化门禁与回归验收（Stage 3 · 实测回填）

| 门禁 / 回归测试 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生与双向互链校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `✅` | 全仓模板、RFC 阶段闸门与双向互链对称性 100% PASS |
| 既有 Reading & Fetch `LayerStack`/灯箱回归 | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test -- tests/spec3-pdf-reader-closed-loop.test.ts tests/spec2-fetch-webvpn-closed-loop.test.ts` | `✅` | Wave 1+2 已验证通过（含 `GAP-PDF-10/11/13`、`GAP-FETCH-15` 与 `X5`～`X7` 回归） |
| 全仓插件构建、Typecheck 与 Vitest | `npm --prefix paperforge/plugin run build && npm --prefix paperforge/plugin run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test` | `✅` | Wave 2 基线 `1,467/1,467` Vitest PASS + `tsc --noEmit` 0 错（含 `wave2-annotations-modals-closed-loop.test.ts`、`wave2-search-companion-closed-loop.test.ts`、`wave2-settings-upgrade-closed-loop.test.ts`） |
| 真实 Chromium UI 混沌套件（Esc 退栈 / IME / 焦点链路） | `python3 scripts/dev/run_all_ui_chaos.py` | `✅` | Wave 2 基线 `4/4` 套件（`17/17` 子套件）100% PASS |

### 4.1 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证代码锚点 / 发现说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `LayerStack` 以单调递增 `_seq` 裁决同级 LIFO；`PaperForgeModal` `canClose` 拦截忙态关闭；`context-menu.ts:8, 181, 236-239` 已补 `ev.stopPropagation()` 与 `{ priority: LAYER_PRIORITY.modal + 5, element: menu }`；`modals.ts:141-150` 已传 `element: modalContainer ?? contentEl` 防前景原生弹窗穿透 |
| **2. 异常 / 损坏数据 / 缺失资源 / 崩溃恢复** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `pdf-annotator.ts:8739-8754`、`reconstruct-reader.ts:914-935` 与 `dashboard.ts:4110-4131` 三套灯箱全部齐备断图失败占位 UI |
| **3. Windows 平台陷阱** | `🧪 待真机验` | 统一通过 `ev.isComposing \|\| ev.keyCode === 229` 与 `compositioncancel` 兼容 Windows 微软拼音/第三方 IME；实机 Electron 窗口焦点切换与多显示器 Popout 待真机抽检 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `installModalA11y` `cleanup()` 完整移除 `inert`、事件与 `LayerStack` 注册；`paperforge-base-view.ts:2105-2106` `onunload()` 已补注销 `"pf-org-delete-confirm"` 与移除遮罩防僵尸层 |
| **5. UX / CJK / IME / 窄屏 / 焦点 / A11y** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 全仓零裸生产 `extends Modal`；`paperforge-base-view.ts:3608-3614, 4102-7835` 已补 `trapModalFocus` 与全部显式 `LAYER_PRIORITY.*`；`side-peek.ts:184-199` 脱离 DOM 回退宿主聚焦；`dashboard.ts:3978-3986` `alt` 已本地化；`welcome-modal.ts:141-156` 已接入 `LayerStack` |
| **6. 安全 / XSS / 净化 / 笔记主权** | `✅ 已闭环` | 全部灯箱、右键菜单、SidePeek 与模态框标题/文案均经 `textContent` / `setText` 渲染（零 `innerHTML` 注入），不触碰用户 `.md` 笔记正文 |

---

## 五、迭代与仲裁演进日志（Stage 4 · Living Revision Log）

| 日期 | Revision | 类型 | 变更或裁决原因 | 受影响 RFC 范围 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建契约 | 从 `spec1`～`spec9`（基线 `8dc0a378` 及 Wave 1 `b6cc5188` 修复）抽离全局 `LayerStack`、IME、焦点归位与三套灯箱统一仲裁契约，消灭各模块各自监听 `Escape` 与焦点悬空问题 | `FE-2026-003A`, `FE-2026-003C`, `FE-2026-004A`, `FE-2026-005B`, `FS-2026-006B`, `FS-2026-007A`, `FS-2026-007B`, `FS-2026-007C`, `XC-2026-006` | `22bea4ea` |
| 2026-12-30 | `v1.1-wave2` | Wave 2 + Wave A 收口对齐 | 同步 `X5`～`X7` 与 Stage 3 门禁至 `✅`（回填验证锚点）；纳入 Wave A 将 `paperforge/plugin/src/main.ts` `ConfirmMigrationModal`/`ReleaseNotesModal` 迁入 `PaperForgeModal` A11y 并与 `XC-2026-008` 建立双向互链 | `FE-2026-005B`, `FS-2026-006B`, `FS-2026-007A`, `FS-2026-007B`, `FS-2026-007C`, `XC-2026-008` | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2-audit` | Loop 2 深度闭环审计 | 6 维实码盲区扫描（`layer-stack.ts` / `modals.ts` / `context-menu.ts` / `side-peek.ts` / 三套灯箱 / `paperforge-base-view.ts`） | 新增 §0 一眼总览与 §4.1 六维审查表；检出 4 类 P1 实码盲区，均已于 `v1.3-loop2-closed` 修复 | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 闭环 4 类 `LayerStack`/焦点/灯箱 P1 盲区（`context-menu.ts:8,181,236-239`、`modals.ts:141-150`、`uikit/focus-trap.ts`、`paperforge-base-view.ts:19-20,2105-7835`、`reconstruct-reader.ts:914-935`、`dashboard.ts:3978-3986,4110-4131`、`side-peek.ts:184-199`、`welcome-modal.ts:141-156`） | Vitest **112 文件 / 1,471**（含 `tests/loop2-ts-closer.test.ts`）+ Rust Daemon **336/336** + Preflight **12/12** 全绿 | `working-tree` |
