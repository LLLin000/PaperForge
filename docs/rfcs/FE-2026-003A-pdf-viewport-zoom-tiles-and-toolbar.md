---
rfc_id: FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar
title: "PDF 原文视口缩放、高倍瓦片、响应式工具栏与暗色护图闭环"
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
  - XC-2026-006-reader-viewport-vs-annotations-arbitration
  - FE-2026-003B-live-translation-overlay-and-side-by-side
  - FE-2026-003C-reconstruct-reflowable-reader
  - BE-2026-003D-reconstruct-and-trans-daemon-bridges
  - BE-2026-009B-rust-mcp-server-and-probe
contracts:
  - "PBC-PDF-READER-VIEWPORT"
  - "PDF-001"
  - "PDF-002"
  - "PDF-003"
  - "PDF-013"
  - "PDF-015"
  - "PERF-005"
---

# [FE] PDF 原文视口缩放、高倍瓦片、响应式工具栏与暗色护图闭环 活 RFC 与闭环设计文档

```yaml rfc-status
module: "阅读与翻译"
ceo_summary: "PDF 视口缩放、瓦片上限、40px 工具栏与暗色护图已闭环；待 Windows 物理滚轮、触控板与高分屏真机抽检。"
stage: ci_green
owned_paths:
  - "paperforge/plugin/src/views/pdf-annotator.ts"
  - "paperforge/plugin/src/views/pdf-dark-mode.ts"
  - "crates/paperforge-daemon/src/pdf_render_ops.rs"
release_gates:
  cuj_e2e: ["CUJ-07"]
  perf_budget: "渲染硬顶 max_edge_px <= 8192；40px 单行顶栏无换行"
  upgrade_compat: "兼容 HiDPI 与独立 popout 窗口 canvas 隔离"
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

> **文档角色**：PaperForge PDF 原文主视口缩放手势守卫、高倍视口瓦片、40px 单行响应式工具栏、跨论文对称清理、PDF 视觉灯箱以及 Sepia/Dark 暗色护图竞态保护的原子活 RFC（拆分自 2026-12-29 Wave 1 审计归档快照）。
> **分工边界**：实时译文叠加/并排同步归属 [FE-2026-003B-live-translation-overlay-and-side-by-side.md](FE-2026-003B-live-translation-overlay-and-side-by-side.md)；重构流式阅读器归属 [FE-2026-003C-reconstruct-reflowable-reader.md](FE-2026-003C-reconstruct-reflowable-reader.md)；灯箱与手势仲裁分别引用 `XC-2026-001` 与 `XC-2026-006`。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - PDF 视口 `Ctrl+Wheel` / 触控板捏合 / `Shift+Wheel` / `Space` 拖拽前置守卫（`surfaceMode === "pdf"` + `inPdfSurface` + `[0.25, 4.0]` 钳位 + 150ms 滚动惯性保护）；40px 单行响应式工具栏与粘性 `…` / `<=520px` 浮层搜索；高倍瓦片（`>=1.85x`，4 槽 / 12M px LRU + `ImageBitmap.close()`）与 Sepia/Dark 护图（排除 stencil mask + 白底图表判断）；`_teardownDocument()` 对称释放；PDF 视觉灯箱（`lightbox(40)` + 断图占位错误提示）；Rust PDFium 区域光栅化与裁剪（`pdf_render_ops.rs`）。
  - 自动化验证：`preflight.py` **12/12 PASS**、Vitest **112 文件 / 1,471**（含 `spec3-pdf-reader-closed-loop.test.ts` 19 用例）、Rust Daemon **336/336** + Reconstruct **18/18**、Chromium Chaos 4/4 套件（含 PDF 6 套件）全绿。
- **✅ Loop 2 源码深审发现与修复闭环（1 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P2 · 规模与内存边界)** `crates/paperforge-daemon/src/pdf_render_ops.rs:348-358, 452-463`：`render_pdf_region_rgba` 已在入口对有效最大边长强制施加硬性天花板 `HARD_MAX_EDGE_PX = 8192`（即使调用方传 `max_edge_px == 0`），彻底杜绝畸形超大页面的 `i32` 截断与数 GB 位图 OOM 风险。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ]` **真机物理验收项**：在真实 Windows 笔记本（物理滚轮 + 精密触控板 + HiDPI 125%/150%/200%）上连续快切 5 篇论文并反复缩放与切换 Dark/Sepia/Paper，核验零监听泄漏、零白块与零滚动卡死。
  - **有意不做（Non-Goals / 延后边界）**：实时译文叠加/并排同步归 `FE-2026-003B`；重构阅读器 iframe 归 `FE-2026-003C`；伴随翻译与重构后端桥接归 `BE-2026-003D`。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 用户痛点与业务价值
- **真实场景**（源自 `b6cc5188` 源码审计 `GAP-PDF-03, 05..08, 13..16`）：
  1. `Ctrl+滚轮` 在重构模式或工具栏/侧栏等非 PDF 区域仍被误吞缩放（`GAP-PDF-03`）。
  2. 窄屏（`<=520px`）搜索不可用，工具栏右侧 `…` 溢出按钮被滚动裁切、溢出菜单缺 `100%` 缩放复位，`@container pf-pdf` 断点非单调（`GAP-PDF-05, 06, 07`）。
  3. 切换论文 `_teardownDocument()` 清理不对称，残留缩放锚点、定时器、拖曳/滚轮/Alt 透视与翻译轮询监听（`GAP-PDF-08`）。
  4. PDF 批注/图表灯箱层级与暗房缩放体验落后于兄弟灯箱，关闭按钮误写「取消」，侧栏图表 Tab 无法点击放大（`GAP-PDF-13`）。
  5. 高倍瓦片 `.pf-pdf-hi-tile` 在 Sepia/Dark 模式缺少同步滤镜；暗色 XObject 护图异步返回后缺少主题与缩放重检，且把 stencil mask 误当彩色图保护（`GAP-PDF-14, 15, 16`）。
- **预期体验效果**：
  - 缩放仅在 PDF 视口内响应且钳位 `[0.25, 4.0]`；顶栏全宽度单行 `40px`、粘性 `…` 常驻、`<=520px` 可浮层搜索；跨论文切换零泄漏；灯箱与兄弟对齐；Sepia/Dark 高倍瓦片零白块与隐形黑字。

### 1.2 范围、非目标与引用的 XC 契约
- **本次包含（In Scope）**：
  - 前端：`paperforge/plugin/src/views/pdf-annotator.ts`、`paperforge/plugin/src/views/pdf-dark-mode.ts`、`paperforge/plugin/styles.css`（`.pf-pdf-view` / `@container pf-pdf` / `.pf-pdf-toolbar-more` / `.is-search-open` / `.pf-pdf-hi-tile` / PDF 视觉灯箱样式）。
  - 后端 PDF 区域/整页光栅化支撑：`crates/paperforge-daemon/src/pdf_render_ops.rs`（`probe_pdfium_path`、`render_pdf_region_rgba`、`encode_rgba_to_png`、`crop_area_jpeg_native`、`handle_view_pdf_native`、`try_handle_view_pdf_cli`，与 [BE-2026-009B](BE-2026-009B-rust-mcp-server-and-probe.md) 的 `paperforge_view_pdf` 工具共享）。
- **明确不做（Non-Goals）**：
  - 后端重构引擎与 `paperforge-trans` 伴随翻译桥接归属 [BE-2026-003D-reconstruct-and-trans-daemon-bridges.md](BE-2026-003D-reconstruct-and-trans-daemon-bridges.md)。
  - 并排译文滚动同步与 `setScale` / 错误胶囊重试归属 [FE-2026-003B-live-translation-overlay-and-side-by-side.md](FE-2026-003B-live-translation-overlay-and-side-by-side.md)；重构阅读器暖 iframe 与快捷键转发归属 [FE-2026-003C-reconstruct-reflowable-reader.md](FE-2026-003C-reconstruct-reflowable-reader.md)。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-001-layerstack-focus-lightbox](XC-2026-001-layerstack-focus-lightbox.md)：`LayerStack` `lightbox (40)` 优先级、预加载防黑闪与焦点归位契约。
  - [XC-2026-006-reader-viewport-vs-annotations-arbitration](XC-2026-006-reader-viewport-vs-annotations-arbitration.md)：视口手势（`Ctrl+Wheel` / 捏合 / `Space` 拖拽）与批注/选中/撤销栈的控制权仲裁边界。

---

## 二、外环：业务流与交互闭环设计（Stage 1 · 开工前冻结）

### 2.1 面包板连线（Breadboarding: Places → Affordances → Connections）

| 所在表面（Place） | 交互触点（Affordance） | 触发 / 禁用条件 | 执行中反馈 | 终态去向（Connection） | 异常出口（ERP） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PDF 主视口 | `Ctrl+Wheel` / 双指捏合 / `Shift+Wheel` / `Space` 拖拽 | 仅 `surfaceMode === "pdf"` 且 `inPdfSurface` 为真 | 140ms GPU 瞬时预览 + 150ms 滚动惯性保护 | `>=1.85x` 提交 `.pf-pdf-hi-tile` 高倍瓦片重绘 | 越界钳位 `[0.25, 4.0]` |
| PDF 顶栏 (`40px` 单行) | 视图切换 / 缩放 / 搜索 / 主题 / 溢出 `…` | `…` 粘性常驻右侧；`<=520px` 点搜索或 `Ctrl+F` | 展开 `.is-search-open` 浮层搜索条，零折行 | 溢出菜单含 `100%` 复位，折叠项 100% 可达 | 无 PDF 时给明确提示与去抓原文入口 |
| 暗色 / Sepia 主题引擎 | 切换 `paper` / `sepia` / `dark` | 异步 `imageRectsPromise` 返回后重检主题与缩放 | 过滤 stencil mask + 白底图表保护（`WeakMap` 探针） | 主画布与 `.pf-pdf-hi-tile` 同步应用对应滤镜 | 主题/缩放已变则丢弃过期结果 |
| PDF 视觉灯箱 & 侧栏图表 Tab | 点击图表放大 | 遵守 [XC-2026-001](XC-2026-001-layerstack-focus-lightbox.md) 三灯箱统一契约（不在本文重复定义层级/缩放/焦点细节） | 侧栏图表 Tab 复用同一灯箱入口 | 关闭按 `XC-2026-001` 归还焦点 | 失败占位与关闭按钮遵循 `XC-2026-001` |

### 2.2 全状态 × 事件矩阵（UI Stack 5+N 态 + 空态分治）
- **显式状态枚举**：`surfaceMode: "pdf" | "reconstruct"`；`readingTheme: "paper" | "sepia" | "dark"`；`scale ∈ [0.25, 4.0]`（`>=1.85x` 启用 `.pf-pdf-hi-tile`）；工具栏搜索浮层 `.is-search-open`。
- **异步竞态与卸载清理**：
  - `await imageRectsPromise` 返回后必须重检 `this._readingTheme === "dark"` 与 `this._scale === renderScale`。
  - `_teardownDocument()` 与 `onClose()` 对称清理：`_zoomBurstAnchor`、`_resizeFitTimer`、`_clearTocJumpFlash`、`_stopTxPoll` + `trans-bar` LayerStack、`_handPanCleanup`、`_wheelContentHandler`、`_altRevealCleanup` 与 `_liveTrans`。

### 2.3 4 档容器宽度与防御式布局预算
- 外层 `.pf-pdf-view` 声明 `container-name: pf-pdf`，`@container pf-pdf` 仅查询子元素（零自查 bug）。
- 断点递进严格单调收紧：`1080 → 920 → 880 → 740 → 700 → 680 → 520px`；杜绝窄断点比宽断点更宽的回弹冲突。
- 宽屏（`>=1280px`）/ 标准（`850–1060px`）/ 窄栏（`680px`）/ 极窄（`520px`）下保持单行 `40px`、粘性 `…` 不裁切、`<=520px` 可浮层搜索，深浅/Sepia 三主题高倍瓦片一致。

### 2.4 横向兄弟组件影响清单
- 与 [FE-2026-003C-reconstruct-reflowable-reader.md](FE-2026-003C-reconstruct-reflowable-reader.md)（Reconstruct 灯箱）及 `paperforge/plugin/src/views/dashboard.ts`（Companion 灯箱）严格对齐 `lightbox(40)`、预加载防黑闪与脱离 DOM 焦点回退（细则见 `XC-2026-001`）。

---

## 三、中环：组件七维完备契约与实时落地台账（Stage 2 · Wave 1 清零同步）

| # | 闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **视口缩放手势守卫（`GAP-PDF-03`）** | 重构模式及非 PDF 区域绝不误吞 `Ctrl+Wheel` | `✅` | `paperforge/plugin/src/views/pdf-annotator.ts`：重构模式与 `inPdfSurface` 前置守卫 |
| **2** | **交互、灯箱接入与兄弟对齐（`GAP-PDF-13`）** | 侧栏图表 Tab 接入统一 PDF 灯箱入口，遵守 [XC-2026-001](XC-2026-001-layerstack-focus-lightbox.md) 三灯箱唯一契约 | `✅` | `paperforge/plugin/src/views/pdf-annotator.ts` + `paperforge/plugin/styles.css`；底层区域裁剪/光栅化由 `crates/paperforge-daemon/src/pdf_render_ops.rs#crop_area_jpeg_native` / `#render_pdf_region_rgba` 支撑 |
| **3** | **防御式布局与响应式工具栏（`GAP-PDF-05` / `GAP-PDF-06` / `GAP-PDF-07`）** | `<=520px` `.is-search-open` 搜索浮层、粘性 `.pf-pdf-toolbar-more`、溢出菜单 `100%` 复位、单调断点 | `✅` | `paperforge/plugin/src/views/pdf-annotator.ts` + `paperforge/plugin/styles.css` |
| **4** | **高倍瓦片主题滤镜 & 暗色护图（`GAP-PDF-14` / `GAP-PDF-15` / `GAP-PDF-16`）** | `.pf-pdf-hi-tile` 支持 Sepia/Dark 滤镜；异步返回重检主题与缩放；排除 stencil mask + 白底图表检测 + `WeakMap` 探针 | `✅` | `paperforge/plugin/src/views/pdf-annotator.ts`、`paperforge/plugin/src/views/pdf-dark-mode.ts:411-668, 809-830`、`paperforge/plugin/styles.css` |
| **5** | **文案与认知闭环** | 灯箱关闭按钮及工具栏动态双语文案准确，无误标「取消」 | `✅` | `paperforge/plugin/src/views/pdf-annotator.ts` |
| **6** | **跨论文切换对称清理（`GAP-PDF-08`）** | `_teardownDocument()` 与 `onClose()` 100% 对称释放定时器、监听与 LayerStack | `✅` | `paperforge/plugin/src/views/pdf-annotator.ts`（清理 `_zoomBurstAnchor`/`_resizeFitTimer`/`_clearTocJumpFlash`/`_stopTxPoll`/`_handPanCleanup`/`_wheelContentHandler`/`_altRevealCleanup`/`_liveTrans`） |
| **7** | **横向兄弟对齐** | 三套灯箱与 PDF 阅读器断点/手势全部纳入回归测试 | `✅` | `paperforge/plugin/tests/spec3-pdf-reader-closed-loop.test.ts`（19 用例全绿） |

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

### 4.1 L1 机器下限
| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含 `@container` 自查与闭环卫生） | `python3 -I scripts/preflight.py` | `✅` | `9/9 passed` |
| Rust Clippy & 全量测试（基线门禁） | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | **312/312 passed**（Wave 1 基线；Wave 2 收口 325/325） |
| 插件构建 + Typecheck + Vitest + Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `✅` | **107/107 文件，1,427/1,427 passed**（Wave 1 基线；Wave 2 收口 1,467/1,467）（含 `spec3-pdf-reader-closed-loop.test.ts` 19 用例） |
| 真实 Chromium 混沌交互套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `✅` | **4/4 套件（17/17 子套件）100% passed**（含 PDF Editor 6 套件） |

### 4.2 L2 真实 Chromium 像素与体感上限
| 核验场景（表面 × 宽度 × 主题 × 状态） | 证据标识 | 人工核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| PDF 顶栏 `1280 / 850 / 680 / 520px` + Dark/Sepia/Paper 亮度 & 高倍瓦片 | `run_all_ui_chaos.py`（PDF 6 套件实引擎通过） | 单行 `40px`、粘性 `…`、暗色/Sepia 瓦片亮度真引擎达标 | `✅` |
| 真机物理滚轮 + 触控板快速切换 5 篇论文 | 待 `2.1.14-beta.10` 真机抽检 | 见 §4.3 | `[ ]` |

### 4.3 真机待确认项
- 在真实 Windows 笔记本（物理滚轮 + 精密触控板）上快速切换 5 篇论文并反复缩放与切换 Dark/Sepia/Paper，确认零监听泄漏、零白块与零滚动卡死。

### 4.4 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证代码锚点 / 发现说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环` | `pdf-annotator.ts:2570-2735` `_teardownDocument()` 对称清理；`pdf-annotator.ts:5963-6050` 高倍瓦片双检 `_zoomGen` / `_scale` / `_zoomBurstAnchor` / `isConnected`；`pdf_render_ops.rs:76` 全局 `PDFIUM_GLOBAL` 互斥串行化非线程安全 PDFium |
| **2. 异常 / 损坏数据 / 缺失 PDF / 崩溃恢复** | `✅ 已闭环` | `pdf-annotator.ts:8739-8754` PDF 视觉灯箱 `error` 回调渲染明确断图占位；`pdf_render_ops.rs:344-409` 空文件、>512MB、非法页码/尺寸与缺失 `pdfium.dll` 均返回结构化错误；`DocGuard`/`PageGuard`/`BitmapGuard` RAII 防句柄泄漏 |
| **3. Windows 平台陷阱** | `🧪 待真机验` | `pdf-annotator.ts:441-458` `resolvePdfResourceUrl` 已规范化 `\` 并保留盘符 `C:`；`pdf-annotator.ts:3805-3840` 区分物理 `Ctrl+Wheel` 与精密触控板捏合并带 150ms 惯性护栏；`pdf-annotator.ts:5974, 7050` HiDPI DPR 封顶 `2`；实机触控板/滚轮手感待真机抽检 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 前端画布限制 `MAX_RENDERED_CANVASES = 9` / `MAX_CANVAS_PIXELS = 3.6M`、`pdf-annotator.ts:5355-5424` `_hiTileLru` 上限 4 槽 / 12M px 且正确调用 `ImageBitmap.close()`；`pdf_render_ops.rs:348-358, 452-463` 已对 `max_edge_px == 0` 路径强制封顶 `HARD_MAX_EDGE_PX = 8192` |
| **5. UX / CJK / IME / 窄屏 / 焦点 / A11y** | `✅ 已闭环` | `@container pf-pdf` 严格单调断点至 `520px`（`<=520px` `.is-search-open` 浮层搜索）；灯箱 `role="dialog"`/`aria-modal="true"`、`LAYER_PRIORITY.lightbox (40)` 与关闭归焦；暗色护图 `pdf-dark-mode.ts:570-615` 排除 stencil mask 与白底图表 |
| **6. 安全 / XSS / SVG 净化 / 笔记主权** | `✅ 已闭环` | `pdf_render_ops.rs:756-790` `resolve_ocr_crop_file` 强制 `canonical_inside_root` 防路径穿越；`pdf-annotator.ts:8739` 纯 DOM 构建灯箱无 `innerHTML`；纯只读展示 PDF 与 OCR 资源，不篡改用户 `.md` 笔记 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 源码审计 | 反向审计 PDF 视口、工具栏、瓦片与暗色护图 | 定位 `GAP-PDF-03, 05..08, 13..16` 共 9 项缺陷 | 登记为阻断项 | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | Wave 1 闭环清零 | 一次性闭环上述全部 9 项缺陷 | 清扫 `paperforge/plugin/src/views/pdf-annotator.ts`、`paperforge/plugin/src/views/pdf-dark-mode.ts`、`paperforge/plugin/styles.css` | Rust 312/312 + Vitest 1,427/1,427 + Chromium 4/4 全绿 | `229b67f9` |
| 2026-12-29 | `v1.2-rfc-split` | 活 RFC 拆分升格 | 独立 PDF 原文视口/瓦片/工具栏原子模块 | 拆为 `FE-2026-003A`，共享机制链接至 `XC-2026-001` / `XC-2026-006` | 完整保留 GAP ID 与源码锚点 | `229b67f9` |
| 2026-12-30 | `v1.3-loop2-audit` | Loop 2 深度闭环审计 | 6 维实码盲区扫描（`pdf-annotator.ts` / `pdf-dark-mode.ts` / `pdf_render_ops.rs`） | 新增 §0 一眼总览与 §4.4 六维审查表；检出 `pdf_render_ops.rs:420-439` `max_edge_px == 0` 缺硬性边长上限（P2） | 已于 `v1.4-loop2-closed` 闭环修复 | `229b67f9` |
| 2026-12-30 | `v1.4-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 `render_pdf_region_rgba` `max_edge_px == 0` 硬上限 P2 盲区 | `crates/paperforge-daemon/src/pdf_render_ops.rs:348-358, 452-463` 落地 `HARD_MAX_EDGE_PX = 8192` 封顶与单测 | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** 全绿 | `working-tree` |
