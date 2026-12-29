---
rfc_id: FE-2026-003C-reconstruct-reflowable-reader
title: "重构流式阅读器（iframe 复用、快捷键转发、灯箱优先级与加载 ERP 闭环）"
type: frontend
tier: T2
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "229b67f9"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - XC-2026-005-error-erp-honest-degradation
  - XC-2026-006-reader-viewport-vs-annotations-arbitration
  - FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar
  - FE-2026-003B-live-translation-overlay-and-side-by-side
contracts:
  - "PBC-RECONSTRUCT-READER"
---

# [FE] 重构流式阅读器（iframe 复用、快捷键转发、灯箱优先级与加载 ERP 闭环） 活 RFC 与闭环设计文档

> **使用说明**：本 RFC 聚焦精读三模中的**重构流式阅读器（Reconstruct iframe）**单一前端子系统（T2），派生自 `PF-20261229-fe-pdf-reader-translation-viewport.md`。
> 全局 `LayerStack` Esc 退栈/三套灯箱统一契约、错误降级 ERP、以及双模阅读器视口手势 vs 批注控制权仲裁直接引用 [XC-2026-001-layerstack-focus-lightbox.md](XC-2026-001-layerstack-focus-lightbox.md)、[XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md) 与 [XC-2026-006-reader-viewport-vs-annotations-arbitration.md](XC-2026-006-reader-viewport-vs-annotations-arbitration.md)，本文不重复定义共享基础设施。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，设计系统见 [docs/DESIGN-SYSTEM.md](../DESIGN-SYSTEM.md)。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 用户痛点与业务价值
- **真实场景**：研究者在禅意/期刊重构流式阅读视图中切换论文、使用中/双语/英排版、在 iframe 正文中划词批注、使用 `D` / `Ctrl+Z` / `T` / `Esc` 快捷键以及点击图表打开暗房灯箱时，曾遭遇以下断链：
  1. 暖复用 iframe 收到空高亮数组时未清空上一篇遗留的旧高亮；
  2. 全仓三套灯箱（Reconstruct / Companion / PDF Visual）漏传 `LayerStack` 优先级，全部跌落到 `popover(20)`；
  3. 重构灯箱使用 `window` capture 监听 `Esc`，劫持前景 Obsidian `.modal-container` 模态框；
  4. iframe 获焦后屏蔽宿主快捷键 `D` / `Ctrl+Z` / `T`，键盘操作断链；
  5. `reconstructRender` RPC 抛错或返回空 HTML 时缺少 `try/catch`，永久卡死在「正在加载重构阅读视图…」；
  6. 图片 `alt="Figure"` 等文案硬编码英文，未随界面语言动态切换。
- **预期体验效果**：暖复用 iframe 零残留旧高亮；所有灯箱显式注册 `lightbox(40)` 且不劫持宿主模态框；iframe 获焦下快捷键无缝转发至宿主；渲染异常可一键重试或返回 PDF；动态双语文案一致。

### 1.2 范围、非目标与引用的 XC 契约
- **本次包含（In Scope）**：
  - `paperforge/plugin/src/views/reconstruct-reader.ts`（暖复用高亮清空、加载 `try/catch` ERP 状态机、iframe 快捷键转发、Reconstruct 灯箱 `LayerStack` 优先级与去 capture Esc 劫持、双语标签与 `alt` 文案）；
  - 与 `GAP-PDF-10` 优先级缺漏直接关联的全仓三套灯箱调用点核验（`reconstruct-reader.ts`、`pdf-annotator.ts`、`dashboard.ts`）。
- **明确不做（Non-Goals）**：
  - PDF 视口缩放/瓦片/工具栏与 `GAP-PDF-13` PDF Visual 灯箱视觉/侧栏图表 Tab 改造归属 [FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar.md](FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar.md)；
  - 实时翻译覆盖层与并排对照同步归属 [FE-2026-003B-live-translation-overlay-and-side-by-side.md](FE-2026-003B-live-translation-overlay-and-side-by-side.md)；
  - 不改动 Rust 侧 `paperforge-reconstruct` HTML 生成引擎算法。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-001-layerstack-focus-lightbox.md](XC-2026-001-layerstack-focus-lightbox.md)：`LAYER_PRIORITY`（`lightbox: 40` / `popover: 20` / `inline: 10`）、`Esc` 退栈顺序、`.modal-container` 前景守卫与焦点归位；
  - [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)：渲染抛错与空 HTML 的 ERP 三段式恢复；
  - [XC-2026-006-reader-viewport-vs-annotations-arbitration.md](XC-2026-006-reader-viewport-vs-annotations-arbitration.md)：重构 iframe 正文划词高亮同步与宿主撤销栈控制权仲裁。

---

## 二、外环：业务流与交互闭环设计（Stage 1 · 开工前冻结）

### 2.1 面包板连线（Breadboarding: Places → Affordances → Connections）

| 所在表面（Place） | 交互触点（Affordance） | 触发 / 禁用条件 | 执行中反馈 | 终态去向（Connection） | 异常出口（ERP） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 重构阅读器加载区 | 进入 `surfaceMode === "reconstruct"` 或切篇 | 需存在 OCR 结构化正文 | 加载骨架屏 + 暖复用 iframe（同步清空旧高亮） | 成功渲染禅意/期刊流式排版并同步当前高亮集合 | `reconstructRender` 抛错或空 HTML → `error` 态，展示「重试」+「返回 PDF」按钮（绝不死等） |
| 重构 iframe 正文 | 按下 `D` / `Ctrl+Z` / `T` / `Esc` | iframe 已获焦；非 IME 组合态、非可编辑输入域 | 快捷键安全转发至宿主阅读器/撤销栈 | 主题切换/撤销/翻译/退栈行为与 PDF 主视图完全一致 | 若宿主存在前景 Obsidian `.modal-container` 则放行不劫持 |
| 重构图表灯箱 | 点击正文图表放大 / `0.5x–3x` 缩放 / 关闭 | 注册 `LayerStack` `lightbox(40)` 优先级 | 预加载防黑闪（`decode()`）+ 真实尺寸可滚放大 | 关闭后精准归还焦点至触发元素（已卸载则回退宿主容器） | 图片加载失败显示明确占位提示与关闭按钮 |

### 2.2 全状态 × 事件矩阵（UI Stack 5+N 态 + 空态分治）
- **显式状态枚举**：`reconstructState: "idle" | "loading" | "ready" | "error"`；`readingTheme: "paper" | "sepia" | "dark"`；`lightboxState: "closed" | "preloading" | "open" | "failed"`。
- **核心不变量与竞态约束**：
  - 暖复用 iframe 接收 `highlights = []` 时**必须**显式清空旧高亮图层，严禁因空数组提前 return 导致跨篇残影（`GAP-PDF-09`）。
  - 任何 `reconstructRender` 异常或空 HTML 必须被 `try/catch` 捕获并收敛到 `error` 态，提供「重试」与「返回 PDF」（`GAP-PDF-17`）。
  - 三套灯箱全部显式传入 `LAYER_PRIORITY.lightbox (40)`，浮层/胶囊分别传入 `popover(20)` / `inline(10)`（`GAP-PDF-10`）。
  - 移除 `reconstruct-reader.ts` 中 `window` capture `Esc` 监听器，并加 `.modal-container` 前景守卫（`GAP-PDF-11`）。
- **异步竞态与卸载清理**：切篇或卸载时递增渲染代际 token（抛弃过期 RPC 返回），注销 iframe 键盘转发监听、灯箱 `LayerStack` 注册与焦点回退引用。

### 2.3 4 档容器宽度与防御式布局预算
- 宽屏（`>=1280px`）/ 标准（`850–1060px`）/ 窄栏（`680px`）/ 极窄（`540px`/`520px`）下，iframe 采用流式自适应排版与安全内边距；ERP 报错卡片在极窄屏下自动纵向堆叠「重试」与「返回 PDF」双按钮零溢出。
- 深浅及 Sepia 三主题实时同步至 iframe CSS 变量，灯箱在所有主题下维持暗房高对比与 `z-index` 层级正确（遵守 `XC-2026-001`）。

### 2.4 横向兄弟组件影响清单
- [FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar.md](FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar.md)：PDF Visual 灯箱对齐（`GAP-PDF-13`）与 `reconstructRender` 宿主入口联动；
- `paperforge/plugin/src/views/dashboard.ts:3782-3976`：Companion 图表灯箱对齐 `lightbox(40)` 优先级（`GAP-PDF-10`）与预加载防黑闪；
- [FE-2026-003B-live-translation-overlay-and-side-by-side.md](FE-2026-003B-live-translation-overlay-and-side-by-side.md)：共享动态双语文案标准（`GAP-PDF-19`）与 `LayerStack` 优先级协同。

---

## 三、中环：组件七维完备契约与实时落地台账（Stage 2 · 实时同步）

| # | 闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **数据与状态闭环** | 暖复用 iframe 空高亮数组清空旧高亮；无渲染代际串篇 | `[x]` | **GAP-PDF-09 已清零**：`paperforge/plugin/src/views/reconstruct-reader.ts:1020-1030`（修复原 `902` 暖复用未清空旧高亮） |
| **2** | **交互与焦点闭环** | 全仓灯箱/浮层显式传 `LAYER_PRIORITY`；移除 `window` capture Esc 劫持并加 `.modal-container` 守卫；iframe 获焦转发 `D`/`Ctrl+Z`/`T` 至宿主；焦点归位遵循 `XC-2026-001` | `[x]` | **GAP-PDF-10/11/12 已清零**：全仓显式传 `LAYER_PRIORITY`（`lightbox: 40`/`popover: 20`/`inline: 10`，修复原 `reconstruct-reader.ts:778`、`pdf-annotator.ts:8218`、`dashboard.ts:3943` 跌落 `popover(20)`）；`reconstruct-reader.ts:598-843` 移除 capture Esc 劫持并加 `.modal-container` 守卫（修复原 `784-796`）；`reconstruct-reader.ts:663-707` 转发 `D`/`Ctrl+Z`/`T` 至宿主（修复原 `551-569` 屏蔽） |
| **3** | **防御式布局闭环** | iframe 与 ERP 报错态在 4 档宽度零溢出、三主题同步、尾部 `.pf-is-hidden`（0 `!important`） | `[x]` | `paperforge/plugin/src/views/reconstruct-reader.ts:266-390` 与 `paperforge/plugin/styles.css` |
| **4** | **错误与恢复闭环** | `reconstructRender` 抛错/空 HTML `try/catch` ERP 报错态 +「重试」+「返回 PDF」，绝不永久卡 loading | `[x]` | **GAP-PDF-17 已清零**：`paperforge/plugin/src/views/reconstruct-reader.ts:266-390`（修复原 `reconstruct-reader.ts:328-342` 与 `pdf-annotator.ts:1207-1258` 无 `try/catch` 永久卡死） |
| **5** | **文案与认知闭环** | 双语动态标签与图表 `alt` 文本；L3 ≤14 字、0 黑话/0 UI Emoji | `[x]` | **GAP-PDF-19（重构子切片）已清零**：`paperforge/plugin/src/views/reconstruct-reader.ts:241-249,795`（修复原 `655` 硬编码 `alt="Figure"`，协同 `FE-2026-003A`/`003B`） |
| **6** | **生命周期清理** | 切篇/卸载释放 iframe 键盘转发监听、灯箱 `LayerStack` 注册与异步请求引用 | `[x]` | `paperforge/plugin/src/views/reconstruct-reader.ts:598-843`（与宿主 `_teardownDocument` 协同） |
| **7** | **横向兄弟对齐** | 三套灯箱（Reconstruct / Companion / PDF Visual）优先级与行为统一（`GAP-PDF-13` 视觉/侧栏细节见 `FE-2026-003A`） | `[x]` | `reconstruct-reader.ts:598-843`、`dashboard.ts:3782-3976`、`pdf-annotator.ts:8405-8620,9440-9590` + `paperforge/plugin/tests/spec3-pdf-reader-closed-loop.test.ts` |

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

### 4.1 L1 机器下限
| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | `9/9 passed`（Wave 1 `229b67f9`） |
| Rust 核心门禁（Wave 1 全量基线） | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | **312/312 passed**（Wave 1 `229b67f9` 全仓基准） |
| 插件构建 + Typecheck + Vitest | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[x]` | **107/107 文件，1,427/1,427 用例通过**（含 `spec3-pdf-reader-closed-loop.test.ts` 19 用例） |
| 真实 Chromium 混沌交互套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | **4/4 Chromium Chaos 套件通过**（PDF Editor 6 套件 + Reconstruct 4 套件 100% passed） |

### 4.2 L2 真实 Chromium 像素与体感上限
| 核验场景（表面 × 宽度 × 主题 × 状态） | 证据标识 | 人工核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| 重构阅读器 + 三套灯箱 × Dark/Light × 快捷键/Esc 层级 | `run_all_ui_chaos.py`（Reconstruct 4 套件实引擎通过） | iframe 暖复用、高亮清空、快捷键转发、灯箱层级与报错重试全绿 | `[x]` |
| 真机多篇快速切换 + 前景模态框 Esc 抽检 | 待 `2.1.14-beta.10` 真机核验 | 见 §4.3 | `[ ]` |

### 4.3 真机待确认项
- 在真实 Windows 桌面端核验：连续快速切换 5 篇论文进入重构视图无旧高亮残影、在打开 Obsidian 原生弹窗时按 `Esc` 仅关闭最顶层弹窗而不误关灯箱或视图。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建审计基线 | 反向审计重构流式阅读器及三套兄弟灯箱 | 定位 `GAP-PDF-09`（暖复用未清高亮）、`GAP-PDF-10`（灯箱漏传 `LAYER_PRIORITY`）、`GAP-PDF-11`（capture Esc 劫持）、`GAP-PDF-12`（iframe 屏蔽宿主快捷键）、`GAP-PDF-17`（加载无 `try/catch` 卡死）、`GAP-PDF-19`（`alt="Figure"` 硬编码） | 登记至 `PF-20261229-fe-pdf-reader-translation-viewport.md` | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | 原子化拆分 & 闭环清零 | 从阅读器族 Spec 拆分为独立原子 RFC 并完成 Wave 1 闭环修复 | 修复 `reconstruct-reader.ts`、`pdf-annotator.ts`、`dashboard.ts`、`styles.css`、`i18n.ts` | Rust 312/312 + Vitest 1,427/1,427 + Chromium Chaos 4/4（PDF 6 + Reconstruct 4 全绿） | `229b67f9` |
