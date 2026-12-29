---
spec_id: PF-20261229-fe-pdf-reader-translation-viewport
title: "PDF 原文 / 实时并排翻译 / 重构阅读器视口缩放、工具栏与暗色护图闭环"
type: frontend
tier: T2
status: in_progress
owner: "PaperForge Frontend"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_specs:
  - PF-20261229-fs-ocr-embed-status-convergence
contracts:
  - "PBC-PDF-READER-VIEWPORT"
  - "PBC-LIVE-TRANSLATION"
  - "PBC-RECONSTRUCT-READER"
---

# [FE] PDF 原文 / 实时并排翻译 / 重构阅读器视口缩放、工具栏与暗色护图闭环 需求与闭环设计文档

> **文档角色**：PaperForge 精读三模视图（原文 PDF / 实时译文与并排对照 / 重构流式阅读）以及 3 套灯箱（Reconstruct / Companion / PDF Visual）的权威活体需求文档。
> 本版基于 `b6cc5188` 生产源码逐行对账编写：外环已冻结为完整交互与渲染闭环，中环如实标出已验证能力（`✅`）与审计挖出的 19 项真实开环缺陷（`GAP-PDF-01` ～ `GAP-PDF-19`）。

---

## 一、背景、目标与边界（Stage 0）

### 1.1 用户痛点与业务价值
- **真实场景**：研究者在多栏分屏（`1280 / 950 / 850 / 680 / 520px`）中长时间使用 PDF 原文、并排译文和重构视图精读论文，频繁执行 `Ctrl+滚轮` 缩放、触控板双指捏合、中英对照滚动、点击图表放大灯箱、切换深浅/护眼主题与跨论文切换。
- **预期体验效果**：
  - 缩放像 Mozilla PDF.js / macOS Preview 一样跟手、零惯性误飞、左右并排零回弹漂移；
  - 工具栏在所有分屏宽度保持严谨单行 `40px`、不挤掉溢出菜单、`<=520px` 搜索依然可用；
  - 切换论文零状态/监听泄漏；重构视图异常可重试不死等；三套灯箱体验与 `LayerStack` 层级完全一致；Sepia/暗色模式在高倍瓦片下零白块与隐形黑字。

### 1.2 范围与明确的非目标（Non-Goals）
- **本次包含（In Scope）**：`pdf-annotator.ts`、`pdf-live-translation.ts`、`reconstruct-reader.ts`、`pdf-keymap.ts`、`pdf-dark-mode.ts`、`pdf-selection-engine.ts`、`pdf-rich-render.ts`、`styles.css`、以及横向兄弟 `dashboard.ts` 灯箱。
- **Non-Goals**：不改动 Rust 侧 `paperforge-trans` 翻译模型管线或 `paperforge-reconstruct` HTML 生成引擎算法。

---

## 二、外环：业务流与交互闭环设计（Stage 1 · 冻结）

### 2.1 面包板连线（Places → Affordances → Connections）

| 所在表面（Place） | 交互触点（Affordance） | 触发条件 / 禁用条件 | 执行中反馈 | 终态去向（Connection） | 异常出口（ERP） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PDF 主视口 / 并排译文视口 | `Ctrl+Wheel` / 触控板捏合 / `Shift+Wheel` / `Space` 拖拽 | 仅 `surfaceMode === "pdf"` 且指针在 PDF/译文滚动区内生效（绝不劫持工具栏、侧栏、灯箱或重构模式） | 140ms GPU 瞬时预览（左右各以自身中心/锚点缩放）+ 150ms 滚动惯性保护 | 左右同步精准锚定提交高清重绘（`>=1.85x` 启用视口瓦片），零滚动回声抖动 | 缩放越界钳位 `[0.25, 4.0]` |
| PDF 顶栏 (`40px` 单行) | 视图切换 / 缩放 / 翻译 / 强制重译 / 搜索 / 主题 / 批注 / 溢出 `…` | `…` 按钮必须固定在右侧可见，不被横向滚动淡出遮罩推走；`<=520px` 点「搜索 PDF」或 `Ctrl+F` 展开浮层搜索条 | 工具栏零折行、零重叠 | 所有被折叠功能在溢出菜单中 100% 可达（含缩放复位） | 无 PDF 时切 PDF Tab 给出明确提示与去抓原文入口 |
| 实时翻译引擎 | 原文 / 译文覆盖（`Alt` 透视）/ 并排对照 / 强制重译 | 强制重译必须在 RPC 确认启动成功后再失效旧缓存 | 顶部悬浮状态胶囊（不撑动底部页面），注册 `LayerStack` | 成功平滑渲染并对齐暗色 XObject 护图；支持双语实时切换语言 | 失败回滚 `"original"` 并提供使用当前页/当前缩放的重试按钮 + 关闭 `×` |
| 重构阅读器 | 禅意/期刊排版、中/双语/英、字号缩放、正文划词批注、图表灯箱 | 需 OCR 结构化正文；iframe 获焦后 `D`/`Ctrl+Z`/`T`/`Esc` 快捷键持续可用 | 加载骨架 + 暖复用 iframe（空高亮数组必须清空旧高亮） | 无缝渲染并双向同步高亮与撤销栈 | `reconstructRender` 抛错或空 HTML 时展示 ERP 报错态 +「重试」+「返回 PDF」 |
| 三套图表灯箱（Reconstruct / Companion / PDF Visual） | 点击正文/侧栏/批注图表放大 | 全部以 `LayerStack` `lightbox (40)` 优先级注册，不劫持前景 Obsidian 模态框 | 预加载防黑闪（`decode()`）+ `0.5x–3x` 真实尺寸可滚放大 | 关闭后精准归还焦点至触发元素（若已卸载则回退至宿主容器） | 图片加载失败显示明确占位提示与关闭按钮 |

### 2.2 全状态 × 事件矩阵（UI Stack 5+N 态）

- **表面状态枚举**：`surfaceMode: "pdf" | "reconstruct"`；`liveTransMode: "original" | "translated" | "side_by_side"`；`transStatus: "none" | "queued" | "translating" | "done" | "failed" | "stale"`；`readingTheme: "paper" | "sepia" | "dark"`。

| 状态 / 事件 | 目标状态 | 行为与清理硬性约束 |
| :--- | :--- | :--- |
| 切换论文（`_teardownDocument`） | 新论文 `loading` | **必须 100% 清理**：`_zoomBurstAnchor`、`_resizeFitTimer`、`_clearTocJumpFlash`、`_stopTxPoll` + `trans-bar` LayerStack、`_handPanCleanup`、`_wheelContentHandler`、`_altRevealCleanup`、`_liveTrans` 取消与解绑，绝不把清理延迟到 `_loadAndRender` 后半段 |
| 译文/并排 `setScale` | `rendering` → `done` | `syncPageRender`/`ensureLoadedAndRender` 不得抢先覆写 `_scale` 导致 `setScale` 短路静默跳过重绘 |
| 并排滚动同步（`_sRat`） | `synced` | 屏蔽反向回声必须跨越浏览器异步 `scroll` 事件周期（使用 `requestAnimationFrame` / 时间戳源锁定，严禁 `finally` 同步复位 `_sync = false`） |
| 切换主题（Dark ↔ Paper ↔ Sepia） | `rendered` | `await imageRectsPromise` 返回后必须重检 `this._readingTheme === "dark"` 与 `this._scale === renderScale` 防异步竞态；高倍瓦片 `.pf-pdf-hi-tile` 必须同步支持 Sepia 滤镜与 Dark `preserved`/`fallback` 样式 |
| 重构渲染异常 / 抛错 | `error` | `try/catch` 捕获一切 RPC 异常，渲染可重试 + 返回 PDF 按钮，绝不永久停在「正在加载重构阅读视图…」 |

### 2.3 4 档容器宽度与防御式布局预算（`@container pf-pdf`）
- 容器严格声明在外层 `.pf-pdf-view`（`container-name: pf-pdf`），`@container pf-pdf` 仅查询内部子元素（受 `check_closed_loop_hygiene.py` 强制锁死）。
- 断点递进必须**严格单调收紧**（`1080 → 920 → 880 → 740 → 700 → 680 → 520px`），禁止窄断点比宽断点更宽（如 `740px: 88px` → `680px: 96px` 冲突）。
- 溢出 `…` 按钮在右侧粘性固定，绝不随工具栏横向滚动被裁切。

### 2.4 横向兄弟组件影响清单（Sibling Parity List）

| 兄弟组件 / 文件 | 共享模式 | 预期对齐目标 |
| :--- | :--- | :--- |
| `reconstruct-reader.ts:598-843` | 暗房灯箱 + `LayerStack` + 焦点归位 | 改为 `LayerStack` `lightbox(40)`，移除劫持 Obsidian 模态框的 `window` capture Esc |
| `dashboard.ts:3782-3976` | Companion 图表灯箱 | 补齐 `lightbox(40)` 优先级、预加载防黑闪与脱离 DOM 焦点回退 |
| `pdf-annotator.ts:8178-8243` | PDF 批注/图表灯箱 + 侧栏图表 Tab | 升级 `z-index`、接入 `lightbox(40)` 与暗房缩放能力、修复关闭按钮文案（非「取消」）、侧栏图表 Tab 支持点开灯箱 |

---

## 三、中环：组件七维完备契约与实时落地台账（Stage 2 · 源码审计对账）

> 以下为 `b6cc5188` 真实源码逐行对账结果；所有 `[ ]` 均为已定位到精确行号的真实开环缺陷。

| # | 闭环维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **视口缩放与并排同步闭环** | 滚轮物理惯性保护、并排零回声抖动、右栏锚点准确、不误吞外围 `Ctrl+Wheel`、`setScale` 不短路 | `[ ]` | PDF.js 滚轮物理与惯性保护 `✅` (`pdf-annotator.ts:3588-3620`)；**GAP-PDF-01** (`pdf-live-translation.ts:1838-1843,1921-1927` `_sRat` 同步清 `_sync` 致异步 `scroll` 回声抖动)；**GAP-PDF-02** (`pdf-annotator.ts:3811-3818` 右栏预览错用左栏像素锚点)；**GAP-PDF-03** (`pdf-annotator.ts:3530-3584` 缺重构模式守卫且在 `inPdfSurface` 检查前 `preventDefault`)；**GAP-PDF-04** (`pdf-live-translation.ts:718-721,896,1052` `setScale` 静默短路竞态) |
| **2** | **交互、键盘与 `LayerStack` 闭环** | 全链路 IME 守卫；所有灯箱/浮层传正确 `LayerStack` 优先级；重构 iframe 内快捷键不断链；Esc 不劫持宿主弹窗 | `[ ]` | IME 守卫全覆盖 `✅` (`pdf-keymap.ts:351` 等)；**GAP-PDF-10** (`pdf-annotator.ts:8218`, `reconstruct-reader.ts:778`, `dashboard.ts:3943` 等漏传优先级，灯箱全落到 `popover(20)`)；**GAP-PDF-11** (`reconstruct-reader.ts:784-796` capture Esc 劫持前景 Obsidian 模态框)；**GAP-PDF-12** (`reconstruct-reader.ts:551-569` iframe 获焦后屏蔽 `D`/`Ctrl+Z`/`T`)；**GAP-PDF-09** (`reconstruct-reader.ts:902` 暖复用空高亮数组未清空旧高亮) |
| **3** | **防御式布局与工具栏响应式闭环** | 40px 单行工具栏、溢出按钮常驻可见、`<=520px` 可搜索、断点单调收紧、高倍瓦片兼容 Sepia/Dark | `[ ]` | 40px 单行与外层 `@container pf-pdf` `✅` (`styles.css:25985,26129-26197`)；**GAP-PDF-05** (`styles.css:26188` + `pdf-annotator.ts:1836,6254` `<=520px` 搜索为死按钮)；**GAP-PDF-06** (`pdf-annotator.ts:3403` `…` 按钮随横向滚动被遮罩推走)；**GAP-PDF-07** (`styles.css:26169` vs `26184` 宽度反转，680px 隐藏 `100%` 按钮后溢出菜单无补位，`_retransBtn` 缺响应式类)；**GAP-PDF-14** (`styles.css:19480,24811` `.pf-pdf-hi-tile` 缺 Sepia 滤镜与 Dark `preserved`/`fallback` 样式) |
| **4** | **暗色护图与错误恢复闭环** | 无异步主题竞态；XObject 护图精准；重构加载抛错与翻译重试闭环完整 | `[ ]` | **GAP-PDF-15** (`pdf-annotator.ts:6853-6861` `await imageRectsPromise` 后未重检 `_readingTheme`/`_scale`)；**GAP-PDF-16** (`pdf-dark-mode.ts:455,653,795` stencil mask 护图致黑字隐形、白底图表未过摄影分类、跨窗口 `_probeCanvas64`)；**GAP-PDF-17** (`reconstruct-reader.ts:328-342` & `pdf-annotator.ts:1207-1258` 无 `try/catch` 抛错永久卡 loading)；**GAP-PDF-18** (`pdf-annotator.ts:4263,4274` 强制重译先清缓存后发 RPC 且缺方法静默 return；`pdf-live-translation.ts:942-947` 错误胶囊重试沿用过期页码/缩放且未入 `LayerStack`) |
| **5** | **文案与多语言认知闭环** | 运行时切换语言同步更新；目标语言动态化；零中英混杂 | `[ ]` | **GAP-PDF-19** (`pdf-annotator.ts:502` `_isZh` 构造冻结；`pdf-live-translation.ts:367` 硬编码「中文译文」；`pdf-annotator.ts:9086,9134,9143` 侧栏硬编码 `Table`/`Fig`；`pdf-keymap.ts:288` 忽略 `labelZh`；`reconstruct-reader.ts:655` 硬编码 `alt="Figure"`) |
| **6** | **跨论文切换与生命周期清理闭环** | `_teardownDocument()` 与 `onClose()` 清理范围完全对称，零泄漏 | `[ ]` | **GAP-PDF-08** (`pdf-annotator.ts:2410-2543` 漏清 `_zoomBurstAnchor`（可永久卡死新论文滚动）、`_resizeFitTimer`、`_clearTocJumpFlash`、`_stopTxPoll`、`_handPanCleanup`、`_wheelContentHandler`、`_altRevealCleanup`、`_liveTrans`) |
| **7** | **横向兄弟灯箱对齐闭环** | 三套灯箱体验、z-index、防黑闪、优先级与焦点归位完全一致 | `[ ]` | **GAP-PDF-13** (`pdf-annotator.ts:8190-8243` `z-index: 90` 低于溢出菜单 `120`、无缩放、关闭按钮错标「取消」、侧栏图表 Tab 缺灯箱；Companion 灯箱缺预加载防黑闪与脱离 DOM 焦点回退) |

---

## 四、内环：双层验收报告（Stage 3 · 持续更新）

### 4.1 L1 机器下限（Automated Floor）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 本地综合预检（含 `@container` 自查守卫） | `python3 -I scripts/preflight.py` | `✅` | 基线 `9/9 passed` |
| 插件构建 + Typecheck + Vitest | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[ ]` | 基线全绿；待补 `_teardownDocument` 清理、`_sRat` 防回声、Reconstruct 抛错恢复、`LayerStack` 优先级单测 |
| 真实 Chromium PDF & Reconstruct 混沌测试 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 基线 `4/4 passed`；待补 `<=520px` 搜索可达性、Sepia `>=1.85x` 高倍瓦片像素检查、并排 `Shift+Wheel` 零回弹断言 |

### 4.2 L2 真实 Chromium 像素与体感上限

| 核验场景 | 证据标识 | 核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| PDF 顶栏 `1280 / 850 / 680 / 520px`（Dark + Light） | `audit_b10_pdf_850_dark`, `audit_b10_pdf_680_narrow`, `audit2_pdf_850_light` | 850/680px 单行 40px 已验绿；待补 520px 搜索浮层与粘性 `…` 按钮像素核验 | `[ ]` |
| Sepia + Dark `>=1.85x` 高倍瓦片 & 并排翻译视口 | 待修复后实截 | 待验证瓦片无白块、暗色黑字不消失、灯箱缩放无裁切 | `[ ]` |

### 4.3 真机待确认项
- 在真实 Windows 笔记本（物理滚轮 + 精密触控板）上核验：并排翻译下滚动无回弹抖动、右栏缩放跟手、快速切换 5 篇论文无滚动卡死或监听泄漏。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 全量源码审计 | 以新闭环规范反向审计 PDF/翻译/重构阅读器及三套兄弟灯箱 | 定位 19 项真实开环缺陷（`GAP-PDF-01`～`GAP-PDF-19`，核心包括 `_sRat` 异步滚动回声、`_teardownDocument` 多项监听与 `_zoomBurstAnchor` 泄漏、重构 RPC 无 `try/catch` 卡死、`<=520px` 搜索死按钮、三套灯箱优先级与功能断层、Sepia 高倍瓦片白块） | 已登记为本 Spec 阻断项，作为下一轮修复闭环清单 | `pending-closure` |
