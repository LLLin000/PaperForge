---
rfc_id: XC-2026-008-uikit-primitives-theme-and-vault-store
title: "UIKit 基础原语、主题/外观系统、全局命令表与 VaultStateStore 契约"
type: xc
tier: T3
status: verifying
owner: "PaperForge Architecture"
created: 2026-12-30
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "22bea4ea"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-005-error-erp-honest-degradation
  - FE-2026-004A-paperforge-hub-table-cards-and-trees
  - FE-2026-005B-express-onboarding-and-welcome
  - FS-2026-005A-settings-v21-tabs-and-config-mirror
  - FS-2026-007A-lossless-sidecar-annotations-and-margin-rail
  - FS-2026-007B-living-memory-card-and-research-records
contracts:
  - "RT-011"
  - "RT-015"
  - "CFG-009"
  - "CFG-011"
  - "UI-001"
  - "UI-002"
  - "UI-005"
  - "UI-006"
  - "UI-015"
  - "A11Y-001"
  - "A11Y-002"
  - "A11Y-003"
  - "A11Y-004"
  - "A11Y-005"
  - "A11Y-006"
  - "A11Y-007"
  - "A11Y-008"
  - "A11Y-009"
  - "A11Y-010"
  - "A11Y-011"
  - "A11Y-012"
  - "A11Y-013"
  - "A11Y-014"
  - "A11Y-015"
  - "PERF-001"
  - "PERF-002"
  - "PERF-003"
  - "REL-007"
---

# [XC] UIKit 基础原语、主题/外观系统、全局命令表与 `VaultStateStore` 契约

```yaml rfc-status
module: "跨模块共享契约"
ceo_summary: "UIKit 原语、主题系统与 VaultStateStore 已闭环（Loop 2 修 Toast 淘汰、Esc 冒泡与焦点归还）；待多主题真机验。"
stage: ci_green
owned_paths:
  - "paperforge/plugin/src/uikit/theme.ts"
  - "paperforge/plugin/src/uikit/toast.ts"
  - "paperforge/plugin/src/uikit/commands.ts"
  - "paperforge/plugin/styles.css"
release_gates:
  cuj_e2e: ["CUJ-09"]
  perf_budget: "4 档宽度零溢出，CSS 零 !important 与零嵌套框"
  upgrade_compat: "兼容 Obsidian 浅/深双主题与自定义 CSS 变量"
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

> **文档类型**：跨切面共享机制 / 前端基础设施权威契约（Cross-Cutting Infrastructure Contract）。
> **触发条件**：被全仓所有表面共同消费的基础 UIKit 原语（`ToastQueue`、`ContextMenu`、`CommandRegistry`、`ThemeEngine`、`ScrubNumber`、`Primitives`、`Elevation`、`Icons`）、前端状态商店（`VaultStateStore`）、全仓 `PaperForgeModal` A11y 底座（含 `ConfirmMigrationModal` 与 `ReleaseNotesModal`）、开发隔离画廊（`ui-gallery.ts`）以及全局 Obsidian `addCommand` 与外观设置字段，统一在此建立唯一规范与验收边界。
> 视觉令牌与交互宪法见 [docs/DESIGN-SYSTEM.md](../DESIGN-SYSTEM.md)，流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 全仓 UIKit 基础原语（`ToastQueue`、`ContextMenu`、`CommandRegistry`、`ThemeEngine`、`ScrubNumber`、`Primitives`、`Elevation`、`Icons` 63 枚 Lucide SVG `WeakMap` 缓存）；`VaultStateStore` 活动聚合与 `settledIds`（上限 200 条）去重通知；全仓零裸生产 `Modal`（`ConfirmMigrationModal`、`ReleaseNotesModal`、`MemoryFacetHistoryModal` 全量接入 `PaperForgeModal` / `installModalA11y`）；`esbuild.config.mjs` 生产构建 `stripDevGalleryPlugin` + `PF_INCLUDE_GALLERY="0"` 100% 剥离 `ui-gallery.ts`；`styles.css` 持续保持 0 `!important` / 0 `transition: all` / 三档圆角 / 尾部 `.pf-is-hidden`。
  - 自动化验证：`check_closed_loop_hygiene.py` PASS、Preflight **12/12 PASS**、Vitest **112 文件 / 1,471**（含 `ux-uikit-wave.test.ts` / `ux-companion-modals-wave.test.ts` / `tests/loop2-ts-closer.test.ts` 回归）、Rust Daemon **336/336** + Reconstruct **18/18**、Chromium Chaos `4/4` 套件全绿。
- **✅ Loop 2 源码深审发现与修复闭环（3 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · 持久 Undo/Danger 通知免被误驱逐)** `paperforge/plugin/src/uikit/toast.ts:132-135`：`ToastQueue.push()` 超 6 条时已优先淘汰最旧的非持久通知（`!it.persistent`），保障 `onUndo`/`danger` 持久通知不被静默挤掉。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · ContextMenu Esc 双层误关)** `paperforge/plugin/src/uikit/context-menu.ts:8, 181, 236-239`：`Escape` 分支已补 `ev.stopPropagation()` 并显式注册 `{ priority: LAYER_PRIORITY.modal + 5, element: menu }`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · Modal `element` 补齐 & SidePeek 宿主焦点回退)** `paperforge/plugin/src/views/modals.ts:141-150` 已向 `LayerStack` 传入 `{ priority: prio, element: modalContainer ?? contentEl }`；`paperforge/plugin/src/uikit/side-peek.ts:184-199` 触发节点脱离 DOM 时已自动回退聚焦至 `this._hostEl`（必要时置 `tabIndex = -1`）。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ]` **真机物理验收项**：在真实 Windows Obsidian Electron（含 Popout 独立窗口、Light/Dark + 4 预设主题 + 3 档密度 + 减弱动效）下核验 `ToastQueue` 悬停暂停、右键菜单视口翻转与生产包无 `open-ui-gallery` 命令残留。
  - **有意不做（Non-Goals / 延后边界）**：`LayerStack` 仲裁裁决归 `XC-2026-001`；`paperforge:state-changed` 与 6 态文献索引枚举归 `XC-2026-002`；错误码映射与 5 类空态分治归 `XC-2026-005`。

---

## 一、适用边界与冲突背景（Stage 0）

### 1.1 为什么必须独立成 XC 契约
- **覆盖产品域 / 表面**：PaperForge Hub（Base）、Companion 伴读侧栏、PDF/译文/重构阅读器、Floating Orb 悬浮球、Settings V2.1 六标签设置中心、Express Setup 引导及全部 12+ 弹窗。
- **历史分散定义导致的真实事故**：
  1. **撤销提示绕过 `ToastQueue`**：`DESIGN-SYSTEM.md` 规定带 `onUndo` / `onAction` 或 `danger` 的通知严禁自动消失，但 `paperforge/plugin/src/views/pdf-annotator.ts` 与 `paperforge/plugin/src/views/dashboard.ts` 曾使用 6s/6.5s 自动消失的裸 `new Notice(...)`，导致用户来不及撤销误删批注或记忆（Wave A 已全部迁入持久 `ToastQueue`）。
  2. **裸 Obsidian `Modal` 脱离 A11y 底座**：`paperforge/plugin/src/main.ts` 中的 `ConfirmMigrationModal` 与 `ReleaseNotesModal` 曾直接继承 Obsidian `Modal` 而绕过 `PaperForgeModal` / `installModalA11y` 与 `LayerStack`（Wave A 已统一迁移收口）。
  3. **主题 Token 双源冲突与生产包调试入口泄漏风险**：`paperforge/plugin/styles.css` 与 `uikit/theme.ts` 曾存在冲突主题声明；`ui-gallery.ts` 必须通过 `PF_INCLUDE_GALLERY="0"` 在生产构建中被 100% 树摇剥离（`RT-015`、`A11Y-013`、`PERF-001`）。
  4. **全局命令与外观偏好分散无主**：`paperforge/plugin/src/main.ts` 注册的 22 条 Obsidian `addCommand`（含外观循环/切换命令）与 `paperforge/plugin/src/constants.ts` 中 59 个 `PaperForgeSettings` 字段（含 `ui_theme_mode` / `ui_density` / `ui_liquid_glass` / `reduce_motion` / `last_seen_version`）缺乏统一的跨切面所有权与兼容约束。

### 1.2 唯一权威裁决范围与非目标
- **本契约唯一裁决（Authoritative Scope）**：
  1. UIKit 全部基础原语契约：`ToastQueue`、`ContextMenu`、`CommandRegistry`、`ThemeEngine`、`ScrubNumber`、`Primitives`、`Elevation/FocusRing`、`Icons`（63 枚 `1.65px` Lucide SVG）；
  2. 前端轻量状态聚合器 `VaultStateStore`（事件订阅、活动摘要与去重通知）；
  3. 全仓模态框统一基类 `PaperForgeModal` / `installModalA11y`（零裸 Obsidian `Modal`，涵盖 `ConfirmMigrationModal` 与 `ReleaseNotesModal`）；
  4. `paperforge/plugin/src/main.ts` 22 条 Obsidian 全局命令表（生产构建剥离 `open-ui-gallery`）与 `PaperForgeSettings` 外观偏好持久化契约；
  5. `ui-gallery.ts` 开发画廊的生产包零残留隔离边界与 `paperforge/plugin/styles.css` 零 `!important` / 零 `transition: all` / 三档圆角 / `>=12px` 中文字号底线。
- **明确不裁决（Non-Goals）**：
  - `LayerStack` 5 档优先级、IME 守卫与三套灯箱退栈裁决归 [XC-2026-001](XC-2026-001-layerstack-focus-lightbox.md)；
  - `paperforge:state-changed` 与 6 态文献索引枚举归 [XC-2026-002](XC-2026-002-cross-surface-state-ssot.md)；
  - 错误码 → L3 文案映射规则与 5 类空态分治归 [XC-2026-005](XC-2026-005-error-erp-honest-degradation.md)。

---

## 二、外环：跨切面唯一契约与控制权仲裁矩阵（Stage 1 · 冻结）

### 2.1 共享机制 / 优先级 / 仲裁总表

| 共享原语 / 触点 | 源码归属 | 唯一规范契约 | 违规兜底与可观测信号 |
| :--- | :--- | :--- | :--- |
| **`ToastQueue` 通知引擎** | `paperforge/plugin/src/uikit/toast.ts` | 无动作提示 `3.5–5s` 自动消失；**带 `onUndo` / `onAction` 或 `tone === "danger"` 严禁自动消失**；悬停/聚焦暂停计时；`danger` 设 `role="alert"` + `aria-live="assertive"` | 全仓任何可撤销删除（含 `paperforge/plugin/src/views/pdf-annotator.ts` 批注删除、`paperforge/plugin/src/views/dashboard.ts` 记忆清除）必须走 `ToastQueue`，严禁裸 `new Notice(..., 6000)` |
| **`ContextMenu` 右键菜单** | `paperforge/plugin/src/uikit/context-menu.ts` | 支持键盘方向键/`Enter`/`Esc`/`Tab` 关闭并归还焦点；`checked` 项设 `role="menuitemcheckbox"` + `aria-checked`；分组头 `>=12px` | `closeActiveContextMenu` 保证同屏唯一打开菜单 |
| **`CommandRegistry` 与 22 条全局 `addCommand`** | `paperforge/plugin/src/uikit/commands.ts`、`paperforge/plugin/src/main.ts` | `CommandRegistry` 统一支持 `when` 情境门控与快捷键；`paperforge/plugin/src/main.ts` 注册 21 条生产命令（面板/Hub/收件箱/搜索/分栏/迁移/升级/Quick Switcher/引文/Orb/命令面板/PDF/OCR/向量/设置/队列/孤儿 + 4 条外观命令 `cycle-theme`/`cycle-density`/`toggle-liquid-glass`/`toggle-reduce-motion`）与 1 条开发命令 `open-ui-gallery` | `PF_INCLUDE_GALLERY === "0"` 生产构建必须完全剥离 `open-ui-gallery` 与 `PaperForgeGalleryView`（`RT-015` / `A11Y-013`） |
| **`ThemeEngine` 与外观偏好** | `paperforge/plugin/src/uikit/theme.ts`、`paperforge/plugin/styles.css`、`paperforge/plugin/src/constants.ts` | 4 套预设（`obsidian` 默认 / `asterlab` / `zinc` / `warm`）、3 档密度（`compact`/`default`/`comfortable`）、`ui_liquid_glass`（`.pf-no-glass`）、`reduce_motion`（`body.pf-reduce-motion` + `@media (prefers-reduced-motion: reduce)`）与 `paperforge/plugin/styles.css` 单源一致 | 0 `!important`、0 `bare *`、0 `transition: all`、0 非三档散落圆角（`5/7/8/9px`）、非键帽中文字号 `>=12px` |
| **`PaperForgeModal` 全仓弹窗 A11y 底座** | `paperforge/plugin/src/views/modals.ts`、`paperforge/plugin/src/main.ts` | 全仓所有弹窗（含 `ConfirmMigrationModal` 与 `ReleaseNotesModal`）**必须**继承 `PaperForgeModal` 或调用 `installModalA11y` + 注册 `LayerStack (modal: 50)`，具备 `role="dialog"`、`aria-modal="true"`、焦点陷阱、背景 `inert`、关闭归还焦点与 `canClose` 忙态保护 | 严禁新增直接裸继承 Obsidian `Modal` 的生产弹窗；`ReleaseNotesModal` 同步记录 `last_seen_version`（`RT-011`） |
| **`VaultStateStore` 状态商店** | `paperforge/plugin/src/state/vault-store.ts` | 维护活动任务聚合、完成摘要（`SettledActivitySummary`）与通知去重订阅（`VaultStoreListener` / `SettledNoticeHandler`），配合 `XC-2026-002` `state_seq` 驱动多表面收敛 | 卸载时释放所有监听器防止 Popout 窗口与跨视图内存泄漏（`UI-015`） |
| **`Primitives` / `ScrubNumber` / `Elevation` / `Icons`** | `paperforge/plugin/src/uikit/{primitives,scrub-number,elevation}.ts`、`paperforge/plugin/src/views/icons.ts` | `HoldToConfirm` 配双语 `aria-description`；`ScrubNumber` 配 `aria-label` 与 IME 守卫；`.pf-focus-ring:focus-visible` 清晰 `2px` 焦点环；`icons.ts` 维护 **63 枚** `1.65px` Lucide SVG（按 `Document` `WeakMap` 缓存、`aria-hidden="true"`） | 0 UI Emoji；纯图标按钮强制 `aria-label`；Popout 窗口按 `ownerDocument` 缓存 SVG 避免跨 Document 节点异常 |

### 2.2 全生命周期不变量（Invariants）
1. **持久可撤销通知不变量**：任何带 `onUndo`、`onAction` 或 `tone: "danger"` 的提示必须走 `ToastQueue` 且绝不自动消失。
2. **零裸 `Modal` 不变量**：全仓所有生产弹窗 100% 接入 `PaperForgeModal` / `installModalA11y` 与 `LayerStack`。
3. **生产包零开发残留不变量**：`npm run build` 产出的生产 `main.js` 不得包含 `PaperForgeGalleryView` 或 `open-ui-gallery` 命令注册。
4. **单源样式卫生不变量**：`paperforge/plugin/styles.css` 持续通过 `check_closed_loop_hygiene.py`（`0 !important`、尾部 40 行内唯一 `.pf-is-hidden`、`0 @container` 自查、`0 transition: all`、`0` 非三档圆角）。
5. **Popout 窗口与宿主清理不变量**：所有 `addCommand`、DOM 事件、定时器、SVG 模板缓存尊重 `ownerDocument`/`window` 并在 `onunload`/`onClose` 100% 释放（`UI-015`、`REL-007`）。

### 2.3 受约束的关联 RFC 双向互链清单

| 关联 RFC ID | 角色（生产者 / 消费者 / 仲裁方） | 必须遵守的本契约条款 |
| :--- | :--- | :--- |
| `XC-2026-001-layerstack-focus-lightbox` | 兄弟仲裁方 | 协同 `PaperForgeModal`、`ContextMenu` 与 `ToastQueue` 的 `LayerStack` 层级与焦点归位 |
| `XC-2026-002-cross-surface-state-ssot` | 兄弟仲裁方 | 协同 `VaultStateStore` 消费 `paperforge:state-changed` 与活动任务聚合 |
| `XC-2026-005-error-erp-honest-degradation` | 兄弟仲裁方 | 协同 `renderInlineBanner` / `renderEmptyState` / `ToastQueue` 承载 ERP 与空态 |
| `FE-2026-004A-paperforge-hub-table-cards-and-trees` | 消费者 | 消费 `Icons`、`ContextMenu`、`ThemeEngine`、`Primitives` 与 `VaultStateStore` |
| `FS-2026-005A-settings-v21-tabs-and-config-mirror` | 消费者 / 生产者 | 持久化 `PaperForgeSettings`（含 4 项外观偏好与 `last_seen_version`）并消费 `ThemeEngine` |
| `FE-2026-005B-express-onboarding-and-welcome` | 消费者 | 消费 `PaperForgeModal` A11y 底座与 `Primitives` |
| `FS-2026-007A-lossless-sidecar-annotations-and-margin-rail` | 消费者 | 批注删除撤销统一接入持久 `ToastQueue`（禁自动消失裸 `Notice`） |
| `FS-2026-007B-living-memory-card-and-research-records` | 消费者 | 记忆清除撤销统一接入持久 `ToastQueue` 并遵循 `PaperForgeModal` A11y |

---

## 三、中环：全仓落地与横向对齐台账（Stage 2 · 实时同步）

| # | 契约条款 / 共享基础设施 | 关键核验点 | 状态 | 源码锚点与对齐说明 |
| :-: | :--- | :--- | :-: | :--- |
| **X1** | **`ToastQueue` 持久化与全仓 Undo 收口** | `onUndo`/`onAction`/`danger` 永不自动消失；悬停/聚焦暂停；批注与记忆撤销迁移出裸 `Notice` | `✅` | `paperforge/plugin/src/uikit/toast.ts#ToastQueue`；Wave A 已将 `paperforge/plugin/src/views/pdf-annotator.ts#_showUndoNotice`（`:10724`）/`#_deleteAnnotationWithUndo`（`:10778`）与 `paperforge/plugin/src/views/dashboard.ts#_showMemoryUndoNotice`（`:5037`）接入持久 `ToastQueue` |
| **X2** | **`ContextMenu` / `CommandRegistry` / `Primitives` / `ScrubNumber` / `Elevation` / `Icons`** | 63 枚 Lucide SVG `WeakMap` 缓存；ARIA 角色/焦点环/IME 守卫全量达标 | `✅` | `paperforge/plugin/src/uikit/context-menu.ts#openContextMenuAt`、`commands.ts#CommandRegistry`、`primitives.ts#renderInlineBanner` / `#renderEmptyState` / `#renderHoldToConfirm`、`scrub-number.ts#renderScrubNumber`、`elevation.ts#applyFocusRing`、`paperforge/plugin/src/views/icons.ts#PfIconName`（63 枚） |
| **X3** | **`ThemeEngine` 与 CSS 防御式卫生** | 4 预设 + 3 密度 + 液态玻璃 + 减弱动效单源一致；0 `!important`、0 `transition: all`、三档圆角 | `✅` | `paperforge/plugin/src/uikit/theme.ts#applyThemeScope` / `#tokensFor`、`paperforge/plugin/styles.css`（`.pf-settings-scope` / `.pf-reduce-motion` / 尾部 `.pf-is-hidden`） |
| **X4** | **`VaultStateStore` 状态商店** | 活动任务完成摘要与通知去重订阅 | `✅` | `paperforge/plugin/src/state/vault-store.ts#VaultStateStore` |
| **X5** | **全仓 `PaperForgeModal` A11y 统一（零裸 `Modal`）** | `ConfirmMigrationModal` 与 `ReleaseNotesModal` 迁移至 `PaperForgeModal` / `installModalA11y` + `LayerStack` | `✅` | `paperforge/plugin/src/views/modals.ts#PaperForgeModal` / `#installModalA11y`；Wave A 完成 `paperforge/plugin/src/main.ts#ConfirmMigrationModal`（`:126`）与 `#ReleaseNotesModal`（`:9353`，入口 `openReleaseNotesModal` `:9342`）迁移，并在 `paperforge/plugin/styles.css`（`.pf-upgrade-metrics` `:10264`，尾部 `.pf-is-hidden` `:29811-29812`）补齐 `<=540px` 折行 |
| **X6** | **22 条 `addCommand`、59 个 `PaperForgeSettings` 与 `ui-gallery` 生产剥离** | 高频科研与外观命令可发现；未知键无损保留；`PF_INCLUDE_GALLERY="0"` 剥离画廊 | `✅` | `paperforge/plugin/src/main.ts`（22 条 `addCommand`）、`paperforge/plugin/src/constants.ts#PaperForgeSettings`（59 字段）、`paperforge/plugin/src/views/ui-gallery.ts#PaperForgeGalleryView`、`paperforge/plugin/esbuild.config.mjs` |

---

## 四、内环：自动化门禁与回归验收（Stage 3 · 实测回填）

| 门禁 / 回归测试 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生、CSS 与双向互链校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `✅` | `0 !important`、尾部 `.pf-is-hidden`、`0 @container` 自查、`i18n` 0 黑话与全量 RFC 双向互链 PASS |
| UIKit / A11y / Modals 回归测试 | `npm --prefix paperforge/plugin run build && npm --prefix paperforge/plugin run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test` | `✅` | 含 `paperforge/plugin/tests/ux-uikit-wave.test.ts`、`paperforge/plugin/tests/ux-companion-modals-wave.test.ts` 与 Wave A Undo Toast / Modal A11y 回归 PASS |
| 真实 Chromium 混沌与像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `✅` | `4/4` 套件全绿（覆盖 Light/Dark 双主题、多宽度零溢出与 `.pf-is-hidden` 隐藏不泄漏） |

### 4.1 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证代码锚点 / 发现说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `VaultStateStore` 按单调 `revision` 丢弃乱序旧快照并隔离订阅者异常；`openContextMenuAt` 保证同屏唯一菜单；`context-menu.ts:8, 181, 236-239` 已补 `stopPropagation()` 与 `{ priority: LAYER_PRIORITY.modal + 5, element: menu }`；`modals.ts:141-150` 已传 `element` 防前景原生弹窗穿透 |
| **2. 异常 / 损坏数据 / 缺失资源 / 崩溃恢复** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `VaultStateStore._emit` 与 `applySettled` 逐个 `try/catch` 隔离订阅异常；`ReleaseNotesModal` 缺版本条目自动降级展示回退正文；`toast.ts:132-135` 满 6 条优先淘汰 `!it.persistent` 保护持久 `onUndo`/`danger` 通知 |
| **3. Windows 平台陷阱** | `🧪 待真机验` | 全部原语读取 `hostEl.ownerDocument` / `doc.defaultView`（适配 Popout 窗口）；`esbuild.config.mjs:19-33` 生产包剥离画廊；多显示器 DPI 与 Popout 窗口实机待抽检 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环` | `VaultStateStore._settledIds` 有 200 条 FIFO 上限（`vault-store.ts:198-201`）且 `reset()` 全量清理；`ToastQueue.destroy()` 清理全部计时器与 DOM；`icons.ts` 按 `Document` `WeakMap` 缓存 63 枚 SVG 零内存泄漏 |
| **5. UX / CJK / IME / 窄屏 / 焦点 / A11y** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `styles.css` 持续通过 0 `!important` / 0 `transition: all` / 三档圆角门禁；`ConfirmMigrationModal` 忙态锁关闭；`side-peek.ts:184-199` 触发节点脱离 DOM 后自动回退聚焦至 `this._hostEl` |
| **6. 安全 / XSS / 净化 / 笔记主权** | `✅ 已闭环` | UIKit 原语全部使用 `createElement` + `textContent`（零 `innerHTML`）；生产构建 `esbuild.config.mjs:19-33` 100% 剔除 `PaperForgeGalleryView` 调试代码；纯 UI 基础设施不直接写入用户 `.md` 笔记 |

---

## 五、迭代与仲裁演进日志（Stage 4 · Living Revision Log）

| 日期 | Revision | 类型 | 变更或裁决原因 | 受影响 RFC 范围 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-30 | `v1.0` | 初建契约（补齐 P1 覆盖盲区） | 全仓审计发现 `uikit/*`、`state/vault-store.ts`、`ui-gallery.ts`、`icons.ts`、22 条 `addCommand`、59 个设置字段及 2 个裸 Modal 缺乏跨切面 RFC 归属 | `XC-2026-001`, `XC-2026-002`, `XC-2026-005`, `FE-2026-004A`, `FS-2026-005A`, `FE-2026-005B`, `FS-2026-007A`, `FS-2026-007B` | `22bea4ea` |
| 2026-12-30 | `v1.1-loop2-audit` | Loop 2 深度闭环审计 | 6 维实码盲区扫描（`toast.ts` / `context-menu.ts` / `side-peek.ts` / `vault-store.ts` / `modals.ts` / `main.ts` / `esbuild.config.mjs`） | 新增 §0 一眼总览与 §4.1 六维审查表；检出 4 项 P1 盲区（均已于 `v1.2-loop2-closed` 修复并补单测） | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2-closed` | Loop 2 盲区修复闭环 | 闭环 `toast.ts:132-135` 持久通知防驱逐、`context-menu.ts:8,181,236-239` Esc 冒泡拦截、`modals.ts:141-150` `element` 透传、`side-peek.ts:184-199` 宿主回退与 `uikit/focus-trap.ts`；Vitest **112 文件 / 1,471** + Rust **336/336** + Preflight **12/12** 全绿 | `XC-2026-001`, `FE-2026-004A`, `FS-2026-005A`, `FE-2026-005B` | `working-tree` |
