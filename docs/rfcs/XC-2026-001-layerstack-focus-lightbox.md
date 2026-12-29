---
rfc_id: XC-2026-001-layerstack-focus-lightbox
title: "全局 LayerStack Esc 退栈 × 快捷键/IME × 焦点归位 × 三套灯箱统一契约"
type: xc
tier: T3
status: verifying
owner: "PaperForge Architecture"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar
  - FE-2026-003C-reconstruct-reflowable-reader
  - FE-2026-004A-paperforge-hub-table-cards-and-trees
  - FE-2026-005B-express-onboarding-and-welcome
  - FS-2026-006B-spotlight-quick-switcher-and-citations
  - FS-2026-007A-lossless-sidecar-annotations-and-margin-rail
  - FS-2026-007B-living-memory-card-and-research-records
  - FS-2026-007C-ocr-version-history-and-restore
  - XC-2026-006-reader-viewport-vs-annotations-arbitration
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

> **文档类型**：跨切面共享机制 / 多域控制权仲裁契约（Cross-Cutting & Arbitration Contract）。
> **触发条件**：跨 ≥2 个产品域/表面的共享机制，或两份及以上 RFC 对同一状态/手势/数据存在控制权冲突时，**严禁在各功能 RFC 中重复定义**，必须在此建立唯一权威裁决。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 一、适用边界与冲突背景（Stage 0）

### 1.1 为什么必须独立成 XC 契约
- **覆盖产品域 / 表面**：PDF 原文阅读器（`pdf-annotator.ts`）、重构流式阅读器及暗房灯箱（`reconstruct-reader.ts`）、Companion 伴读侧栏与图表灯箱（`dashboard.ts`）、PaperForge Hub 筛选弹窗（`filter-bar.ts` / `paperforge-base-view.ts`）、悬浮球 Spotlight 与插入引用弹窗（`floating-orb.ts`）、Quick Switcher 与 `[@` 引用补全（`quick-switcher.ts` / `citation-suggest.ts`）、Welcome/Express/SetupWizard/MemoryFacetHistory/ResearchRecord/VersionRestore 模态框集群（`modals.ts` / `welcome-modal.ts` / `research-record.ts` / `version-restore-modal.ts`）。
- **历史分散定义导致的真实事故**：
  1. **Esc 劫持与层序错位**：`reconstruct-reader.ts` 曾使用 `window` capture 阶段监听 Esc 直接关灯箱，穿透并误关前景 Obsidian 模态框；多个浮层省略优先级参数退化为默认 `popover (20)`，导致 Esc 关掉底层面板而非顶层灯箱或翻译提示胶囊（`GAP-PDF-10`、`GAP-PDF-11`）。
  2. **三套图表灯箱体验与焦点归位撕裂**：Reconstruct 暗房灯箱、Companion 灯箱（`dashboard.ts`）与 PDF 批注/图表灯箱（`pdf-annotator.ts`）各自实现 `z-index`、预加载与关闭逻辑，出现切图黑闪、`z-index` 被工具栏遮挡、关闭文案误标「取消」、以及触发按钮卸载后焦点掉回 `document.body`（`GAP-PDF-13`）。
  3. **中文 IME 组合态与非空输入框抢键**：`floating-orb.ts`（Spotlight 与插入引用）、`citation-suggest.ts`（漏 `compositioncancel`）与 Companion Living Memory 内联编辑器（`dashboard.ts`）缺失 `ev.isComposing || ev.keyCode === 229` 守卫，导致拼音候选期间按 `Enter`/`Esc` 触发 RPC、提交草稿或直接关窗（`GAP-SEARCH-09`、`GAP-SEARCH-10`、`GAP-ANNO-09b`）。
  4. **模态框忙态绕过与重绘丢焦**：`PaperForgeSetupWizardModal` 缺 `canClose` 忙态守卫且重绘强抢焦点；`MemoryFacetHistoryModal` 裸继承 `Modal` 无焦点陷阱与 `LayerStack`；`VersionRestoreModal` 与 `ResearchRecordModal` 展开确认条/重绘后焦点丢失；`pdf-annotator.ts` 批注编辑弹层保存中未阻断关闭且旁注卡仅支持鼠标（`GAP-SET-10`、`GAP-ANNO-12`、`GAP-ANNO-15a`、`GAP-UPG-12`）。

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
| **Esc 退栈层级裁决** | `LayerStack` 高优先级层（`modal: 50` / `lightbox: 40`） | 低优先级层（`drawer: 30` / `popover: 20` / `inline: 10`） | **严格按 `LAYER_PRIORITY` 数值降序，同级按单调递增 `seq` 后进先出（LIFO）**；单次 Esc 仅 `dismissTop()` 退出最顶层，严禁省略 `priority` 隐式落入 `20` | `layer-stack.ts:128-155` 唯一仲裁入口；禁止新增绕过 `LayerStack` 的 `window` capture Esc 监听器 |
| **未注册前景 Obsidian Modal 让渡** | 宿主 `.modal-container` 可见弹窗 | 插件内注册层（`< modal: 50` 或非当前 `topModal` 子树） | `LayerStack.handleKeyDown` 先扫描可见 `.modal-container`：若顶层优先级 `< 50` 或不在最前 `topModal` 内，立即返回 `false` 让渡宿主模态框处理 | `layer-stack.ts:175-192`；防止灯箱/浮层穿透关闭宿主设置窗或确认框 |
| **中文 IME 组合态 vs 快捷键** | 系统输入法（`compositionstart` ~ `compositionend`/`cancel`） | `Esc` / `Enter` / `Tab` / 方向键 / 搜索防抖 | **`ev.isComposing \|\| ev.keyCode === 229` 或组件 `_composing === true` 时 100% 放行 IME**，禁发检索 RPC、禁提交表单、禁关闭弹层或退栈；必须同时监听 `compositioncancel` | `layer-stack.ts:158` 入口硬拦截；所有文本输入组件与快捷键监听统一复核 |
| **非空输入栏 Esc 清空 vs 关层** | 聚焦中的可编辑非空 `<input>` / `<textarea>` | 当前 `LayerStack` 顶层浮层/抽屉 | 首次 `Escape` 在 `isNonEmptyEditableInput(focusedTarget)` 为真时返回 `false`，优先清空输入词；输入已空后的第二次 `Escape` 才退栈关层 | `layer-stack.ts:195-204`；文本类型限定 `""`/`search`/`text`/`url`/`email`/`tel`/`number`/`password` 及 `textarea` |
| **三套图表灯箱统一契约** | Reconstruct 暗房灯箱 / Companion 灯箱 / PDF 批注图表灯箱 | 工具栏 / 侧栏 / 宿主模态框 | 三套灯箱**必须**统一以 `LAYER_PRIORITY.lightbox (40)` 注册 `LayerStack`；渲染前执行 `is-preloading` + `img.decode()` 防黑闪；支持 `0.5x–3x` 放大与滚动；关闭按钮文案统一为「关闭 / Close」（严禁「取消」）；`z-index` 高于工具栏与侧栏（PDF 灯箱 `2600`） | 图片加载失败渲染明确占位提示与关闭按钮，不留空白黑屏 |
| **关闭后焦点归位（Focus Return）** | 关闭的灯箱 / 模态框 / 弹层 | 触发元素 `returnFocusEl` 或宿主容器 | 打开时记录触发元素；关闭时先检验 `returnFocusEl?.isConnected`，若仍在 DOM 则精确 `focus()`，若因异步重绘已卸载则回退至稳定宿主容器（如 `containerEl`）或最近可聚焦锚点，**严禁落回 `document.body`** | 全部继承 `PaperForgeModal`（`modals.ts:64-246`）；独立弹窗/弹层须显式实现焦点陷阱与归位 |
| **忙态 / 保存中关闭阻断** | 正在写盘/迁移/剪枝/保存的弹窗或弹层 | 用户按 `Esc`、点遮罩或辅助「取消/保留全部」按钮 | `canClose()` 返回 `false` 时，**所有关闭出口（Esc / 遮罩 / 右上角 × / 次要按钮）必须同步禁用或拦截**，防止半途卸载导致状态分裂；同时为不可取消操作（如 `db_compact`）隐藏取消按钮 | 拦截时保持焦点在弹窗内并给出简短提示或轻抖反馈 |
| **iframe 内部热键穿透与转发** | 重构阅读器同源 `<iframe>`（`reconstruct-reader.ts`） | 宿主视图（`pdf-annotator.ts`）`LayerStack` 与热键 | iframe 内部 `keydown` 必须过滤 IME 后，将 `Escape`（无内部选区工具栏时）、`D`（切换视图）、`Ctrl/Cmd+Z`（撤销批注）、`T`（翻译模式）结构化转发至宿主统一裁决（细则见 [XC-2026-006](XC-2026-006-reader-viewport-vs-annotations-arbitration.md)） | `reconstruct-reader.ts:663-707`；禁止 iframe 私自消费宿主全局热键 |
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
| **X3** | **PDF / Reconstruct / Companion 三套灯箱对齐** | 均使用 `LAYER_PRIORITY.lightbox (40)`、`img.decode()` 预加载防黑闪、脱离 DOM 焦点回退、`z-index: 2600`、移除 capture Esc 劫持 | `✅` | **GAP-PDF-10/11/13 已清零**：`pdf-annotator.ts:8459`、`reconstruct-reader.ts:663-707, 923`、`dashboard.ts:4044`、`pdf-live-translation.ts:1427`、`styles.css:15773-15905` |
| **X4** | **Hub `FilterBar` / 悬浮球模糊候选 ARIA** | 筛选重置同步释放 `LayerStack`；模糊候选框具备 `combobox` ARIA 与 `aria-live="polite"` | `✅` | **GAP-BASE-15 / GAP-FETCH-15 已清零**：`uikit/filter-bar.ts:41-66, 299-384, 454-460`、`views/floating-orb.ts`（`closePopover` 清理类名与 ARIA 属性） |
| **X5** | **Spotlight / 插入引用 / `[@` / Quick Switcher IME 与焦点收口** | 补齐 IME 组合守卫与 `compositioncancel`、插入引用打开自动聚焦、Quick Switcher `onClose` 守卫、星图节点选中保焦 | `[ ]` | **待收口**：`GAP-SEARCH-09`（`floating-orb.ts:4447-4469, 5616-5719`）、`GAP-SEARCH-10`（`citation-suggest.ts:283-306`）、`GAP-SEARCH-11b`（`quick-switcher.ts:415-435`）、`GAP-SEARCH-14b`（`related-papers.ts:692, 750`） |
| **X6** | **批注弹层 / 旁注卡 / Living Memory / 历史与版本弹窗收口** | Living Memory 编辑器补 IME 与 `LayerStack`；`MemoryFacetHistoryModal` 迁 `PaperForgeModal`；批注弹层焦点陷阱与忙态锁；旁注卡键盘可达；`ResearchRecordModal` 与 `VersionRestoreModal` 保焦及 `LayerStack` | `[ ]` | **待收口**：`GAP-ANNO-09b`（`dashboard.ts:4450-4460`）、`GAP-ANNO-12`（`research-record.ts:457`）、`GAP-ANNO-15a`（`dashboard.ts:9809-9944`、`pdf-annotator.ts:8070-8290, 8818-8857`、`version-restore-modal.ts:104-108, 254-349`） |
| **X7** | **Settings 向导与孤儿弹窗忙态守卫 & Tablist ARIA** | `SetupWizardModal` 补 `canClose` + `LayerStack` + 停止重绘抢焦；`OrphanModal` 忙态禁用「保留全部」；Settings 顶栏补齐 `id`/`aria-controls`/`tabpanel` | `[ ]` | **待收口**：`GAP-SET-10`（`modals.ts:1070-1126`）、`GAP-SET-16`（`settings-v21-layout.ts:1722-1749`）、`GAP-UPG-12`（`modals.ts:571-577`） |

---

## 四、内环：自动化门禁与回归验收（Stage 3 · 实测回填）

| 门禁 / 回归测试 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生与双向互链校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `[ ]` | 待全量 RFC 建齐后统一复跑校验双向互链对称性 |
| 既有 Reading & Fetch `LayerStack`/灯箱回归 | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test -- tests/spec3-pdf-reader-closed-loop.test.ts tests/spec2-fetch-webvpn-closed-loop.test.ts` | `✅` | Wave 1 已验证通过（含 `GAP-PDF-10/11/13` 与 `GAP-FETCH-15`；待补 `X5`/`X6`/`X7` 回归） |
| 全仓插件构建、Typecheck 与 Vitest | `npm --prefix paperforge/plugin run build && npm --prefix paperforge/plugin run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test` | `[ ]` | 待 `X5`～`X7`（IME、`MemoryFacetHistoryModal`、`VersionRestoreModal`、`SetupWizardModal`、`OrphanModal`）补全用例后全量复跑 |
| 真实 Chromium UI 混沌套件（Esc 退栈 / IME / 焦点链路） | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | Wave 1 已过 4/4（17/17）；待追加 Spotlight/`[@`/Living Memory IME 组合键与星图键盘保焦断言后复跑 |

---

## 五、迭代与仲裁演进日志（Stage 4 · Living Revision Log）

| 日期 | Revision | 类型 | 变更或裁决原因 | 受影响 RFC 范围 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建契约 | 从 `spec1`～`spec9`（基线 `8dc0a378` 及 Wave 1 `b6cc5188` 修复）抽离全局 `LayerStack`、IME、焦点归位与三套灯箱统一仲裁契约，消灭各模块各自监听 `Escape` 与焦点悬空问题 | `FE-2026-003A`, `FE-2026-003C`, `FE-2026-004A`, `FE-2026-005B`, `FS-2026-006B`, `FS-2026-007A`, `FS-2026-007B`, `FS-2026-007C`, `XC-2026-006` | `pending-closure` |
