---
rfc_id: FE-2026-003B-live-translation-overlay-and-side-by-side
title: "PDF 实时翻译覆盖层、并排对照滚动同步与翻译重试闭环"
type: frontend
tier: T2
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "229b67f9"
related_rfcs:
  - XC-2026-005-error-erp-honest-degradation
  - XC-2026-006-reader-viewport-vs-annotations-arbitration
  - FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar
  - FE-2026-003C-reconstruct-reflowable-reader
  - BE-2026-003D-reconstruct-and-trans-daemon-bridges
contracts:
  - "PBC-LIVE-TRANSLATION"
---

# [FE] PDF 实时翻译覆盖层、并排对照滚动同步与翻译重试闭环 活 RFC 与闭环设计文档

```yaml rfc-status
module: "阅读与翻译"
ceo_summary: "并排滚动同步、译文缓存 LRU 与 SCH-001 学术保真（按住 Alt 秒看原 PDF、缺段/过期译文诚实提示、失败回滚原文）已闭环；待双栏真机验。"
stage: ci_green
owned_paths:
  - "paperforge/plugin/src/views/pdf-live-translation.ts"
  - "paperforge/plugin/src/views/pdf-keymap.ts"
release_gates:
  cuj_e2e: ["CUJ-07"]
  perf_budget: "双栏同步 120ms 回声锁；译文文档 LRU 上限 4 篇"
  upgrade_compat: "兼容无译文 PDF 时优雅降级显示状态胶囊"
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

> **使用说明**：本 RFC 聚焦 PDF 阅读器三模族中的**实时翻译覆盖层、并排对照滚动同步、独立右栏缩放锚点与强制重译/重试胶囊**单一前端子系统（T2），派生自 2026-12-29 Wave 1 审计归档快照。
> 跨表面错误降级（ERP）与双模阅读器视口手势/批注控制权仲裁直接引用 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md) 与 [XC-2026-006-reader-viewport-vs-annotations-arbitration.md](XC-2026-006-reader-viewport-vs-annotations-arbitration.md)，本文不重复定义共享机制。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，设计系统见 [docs/DESIGN-SYSTEM.md](../DESIGN-SYSTEM.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 并排对照双向滚动同步（RAF + 120ms 时间戳源锁与位移校验，零反向回声）；右栏独立 GPU 缩放预览锚点；`setScale` 已渲染槽位真实比例校验；强制重译 RPC 确认成功后再清旧缓存；悬浮错误胶囊入 `LayerStack (inline: 10)` 并按实时页码/缩放重试；`Alt` 透视原文与动态多语文案。
  - 自动化验证：`preflight.py` **12/12 PASS**、Vitest **112 文件 / 1,471**（含 `spec3-pdf-reader-closed-loop.test.ts` 与 `tests/loop2-ts-closer.test.ts`）、Rust Daemon **336/336** + Reconstruct **18/18**、Chromium Chaos 4/4 套件全绿。
- **✅ Loop 2 源码深审发现与修复闭环（1 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · 规模与内存泄漏)** `paperforge/plugin/src/views/pdf-live-translation.ts:24, 1111, 1133, 1218, 1276, 1289, 1332-1371`：译文 PDF 文档缓存 `this._dc` 已实施 `MAX_CACHED_DOCS = 4` LRU 淘汰策略（命中刷新顺序、淘汰最旧非活跃文档并调用 `old.doc.destroy?.()` 及按前缀清理 `_trImgRects`），根除长会话连续切篇的内存累积。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ]` **真机物理验收项**：在真实 Windows 笔记本（物理滚轮 + 精密触控板）上验证并排对照双栏快速双向滚动零抖动、右栏捏合缩放跟手、强制重译失败保旧缓存且重试取实时页码/缩放。
  - **有意不做（Non-Goals / 延后边界）**：PDF 原文主视口/瓦片/工具栏归 `FE-2026-003A`；重构阅读器归 `FE-2026-003C`；Rust `native.trans.*` 伴随翻译桥接归 `BE-2026-003D`。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 用户痛点与业务价值
- **真实场景**：研究者在并排对照或译文覆盖模式下长时间精读论文，执行滚轮/捏合缩放、双栏滚动联动、按住 `Alt` 透视原文、切换目标语言与触发强制重译时，曾遇到以下卡点：
  1. 并排滚动同步在 `finally` 中同步复位锁变量，异步 `scroll` 事件触发反向回声抖动；
  2. 右栏缩放预览错用左栏像素锚点，引发并排左右跳位；
  3. `syncPageRender` / `ensureLoadedAndRender` 抢先覆写 `_scale` 导致 `setScale` 短路跳过重绘；
  4. 强制重译在 RPC 确认启动前提前清空旧缓存，失败时丢失已有译文；错误胶囊未入 `LayerStack` 且重试沿用过期页码/缩放；
  5. 译文标签硬编码「中文译文」，切换目标语言或界面语言后文不对题。
- **预期体验效果**：双栏滚动如单轴滑轨般平滑零回声、右栏缩放独立锚定、缩放比例切换 100% 重绘、强制重译确认启动后再失效旧缓存、重试严格取当前页与当前缩放，所有译文标签按目标语言动态双语化。

### 1.2 范围、非目标与引用的 XC 契约
- **本次包含（In Scope）**：
  - `paperforge/plugin/src/views/pdf-live-translation.ts` 全生命周期（模式切换、`_sRat` 异步回声锁、`setScale` 槽位比例校验、状态/错误胶囊、`Alt` 透视协同、动态语言标签）；
  - `paperforge/plugin/src/views/pdf-annotator.ts` 中与实时翻译直接耦合的右栏缩放锚点（`GAP-PDF-02`）与强制重译 RPC 守卫（`GAP-PDF-18`）。
- **明确不做（Non-Goals）**：
  - PDF 视口物理惯性、工具栏响应式折叠、高倍瓦片 Sepia/Dark 护图与 `_teardownDocument` 总清理归属 [FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar.md](FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar.md)；
  - 重构流式阅读器 iframe、快捷键转发与三套灯箱优先级归属 [FE-2026-003C-reconstruct-reflowable-reader.md](FE-2026-003C-reconstruct-reflowable-reader.md)；
  - Rust 侧 `native.trans.*` 伴随翻译桥接与 `paperforge-reconstruct` 后端流水线归属 [BE-2026-003D-reconstruct-and-trans-daemon-bridges.md](BE-2026-003D-reconstruct-and-trans-daemon-bridges.md)。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)：翻译失败/空响应的 ERP 三段式恢复与重试规范；
  - [XC-2026-006-reader-viewport-vs-annotations-arbitration.md](XC-2026-006-reader-viewport-vs-annotations-arbitration.md)：并排视口缩放/滚动与批注划词、撤销栈的控制权仲裁。

---

## 二、外环：业务流与交互闭环设计（Stage 1 · 开工前冻结）

### 2.1 面包板连线（Breadboarding: Places → Affordances → Connections）

| 所在表面（Place） | 交互触点（Affordance） | 触发 / 禁用条件 | 执行中反馈 | 终态去向（Connection） | 异常出口（ERP） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PDF 主视口 / 并排译文视口 | 模式切换（原文 / 译文覆盖 / 并排对照） | `surfaceMode === "pdf"`；需存在已关联 PDF | 顶部悬浮状态胶囊（不撑动页面布局），注册 `LayerStack` | 平滑渲染目标模式；并排双栏建立双向 `_sRat` 异步回声锁 | RPC 失败或无译文回滚至 `"original"`，显示 ERP 胶囊 + 重试 + 关闭 `×` |
| 并排对照双栏滚动区 | 任一栏垂直/水平滚动 | `liveTransMode === "side_by_side"` | `requestAnimationFrame` + `120ms` 时间戳源锁定屏蔽反向回声 | 另一栏严格对齐比例位置，零反向震荡 | 若任一栏未挂载或已卸载则安全短路 |
| 并排对照右栏（译文栏） | `Ctrl+Wheel` / 触控板捏合 / 缩放档位变更 | `surfaceMode === "pdf"` 且指针在 PDF 或译文滚动区内（手势归属遵守 `XC-2026-006`） | 左右两栏各以自身视口中心/指针锚点做 GPU 瞬时预览 | `setScale` 校验已渲染槽位比例，同步重绘高清译文页 | 缩放越界钳位 `[0.25, 4.0]`；未重绘槽位绝不短路跳过 |
| 译文覆盖模式 | 按住 `Alt` 透视原文 | `liveTransMode === "translated"` | 临时降低译文覆盖不透明度展示原文 | 松开 `Alt` 或切篇/失焦时清理 `_altRevealCleanup` 恢复译文 | — |
| 强制重译按钮 | 点击「强制重译」 | PDF 已加载且无进行中强制重译锁 | 发起重译 RPC；**确认启动成功前保留旧缓存** | 启动成功后失效旧缓存并进入 `queued/translating` 状态胶囊轮询 | 方法缺失或 RPC 启动失败时保留旧译文并弹出可关闭 ERP 提示 |
| 翻译错误/状态悬浮胶囊 | 点击「重试」/ 关闭 `×` / `Esc` | 胶囊已入 `LayerStack` | 以**当前实时页码与实时缩放**重新发起翻译请求 | 成功后收敛为译文覆盖/并排态并注销胶囊 | 连续失败保留上下文与关闭入口，遵守 `XC-2026-005` |

### 2.2 全状态 × 事件矩阵（UI Stack 5+N 态 + 空态分治）
- **显式状态枚举**：
  - `liveTransMode: "original" | "translated" | "side_by_side"`
  - `transStatus: "none" | "queued" | "translating" | "done" | "failed" | "stale"`
- **关键状态迁移与竞态约束**：
  - `setScale(nextScale)`：仅当当前已渲染译文槽位的实际比例与目标比例一致时才允许跳过，严禁被 `syncPageRender` / `ensureLoadedAndRender` 抢先覆写 `_scale` 后静默短路（`GAP-PDF-04`）。
  - 并排 `_sRat` 回声锁：滚动源写入锁定标记并跨浏览器异步 `scroll` 周期（RAF + `120ms` 时间窗口）释放，严禁在 `finally` 块同步复位（`GAP-PDF-01`）。
  - 强制重译原子序：RPC 确认启动成功 → 失效旧缓存 → 启动状态轮询；缺失方法或抛错时绝不提前清空缓存（`GAP-PDF-18`）。
  - 错误胶囊重试：点击重试时实时读取当前页码与当前缩放值，绝不捕获挂载时的陈旧闭包值（`GAP-PDF-18`）。
- **异步竞态与卸载清理**：切换论文/关闭视图时由宿主 `_teardownDocument()`（见 `FE-2026-003A`）对称调用 `_liveTrans` 取消与解绑、`_stopTxPoll`、注销 `trans-bar` `LayerStack` 与 `_altRevealCleanup`，确保旧请求回调不回写新文档。

### 2.3 4 档容器宽度与防御式布局预算
- 遵循外层 `.pf-pdf-view`（`container-name: pf-pdf`）统一断点体系（`>=1280px` / `850–1060px` / `680px` / `540–520px`）：
  - 并排对照在宽屏/标准屏维持双栏同步滚动，窄栏/极窄屏保持译文栏可独立滚动且不撑破单行 `40px` 顶栏；
  - 状态与错误胶囊采用顶部悬浮定位，不挤压下方页面垂直高度；
  - 深浅及护眼三主题下（`paper` / `sepia` / `dark`），译文覆盖层与暗色 XObject 护图保持一致可读性，零隐形字或白块闪变。

### 2.4 横向兄弟组件影响清单
- [FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar.md](FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar.md)：共享 PDF 滚动物理、顶栏响应式溢出菜单、`readingTheme` 与 `_teardownDocument` 清理契约；
- [FE-2026-003C-reconstruct-reflowable-reader.md](FE-2026-003C-reconstruct-reflowable-reader.md)：共享动态双语切换规范（`GAP-PDF-19`）与 `LayerStack` 层级规范（错误胶囊使用 `popover(20)` / `inline(10)`，不覆盖灯箱 `lightbox(40)`）。

---

## 三、中环：组件七维完备契约与实时落地台账（Stage 2 · 实时同步）

| # | 闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **数据与状态闭环** | 并排 `_sRat` 零异步回声抖动；右栏独立缩放锚点；`setScale` 校验已渲染槽位比例不短路 | `[x]` | **GAP-PDF-01/02/04 已清零**：`paperforge/plugin/src/views/pdf-live-translation.ts:2060-2315`（RAF + 120ms 异步回声锁，修复原 `1838-1843,1921-1927` 同步复位）；`paperforge/plugin/src/views/pdf-annotator.ts` + `paperforge/plugin/src/views/pdf-live-translation.ts:660-805`（右栏独立锚点，修复原 `3811-3818` 错用左栏像素锚点）；`paperforge/plugin/src/views/pdf-live-translation.ts:815-885`（`setScale` 校验槽位比例，修复原 `718-721,896,1052` 竞态短路） |
| **2** | **交互与焦点闭环** | 状态/错误胶囊注册 `LayerStack` 正确优先级；`Alt` 透视清理对称；手势仲裁符合 `XC-2026-006` | `[x]` | **GAP-PDF-18（LayerStack 子项）已清零**：`paperforge/plugin/src/views/pdf-live-translation.ts:1150-1438` 胶囊显式接入 `LayerStack`（支持 `Esc` 退栈不越权劫持灯箱） |
| **3** | **防御式布局闭环** | 悬浮胶囊不撑动正文布局；遵循外层 `@container pf-pdf`；尾部 `.pf-is-hidden`（0 `!important`） | `[x]` | `paperforge/plugin/src/views/pdf-live-translation.ts:1150-1438` 与 `paperforge/plugin/styles.css` 统一 `@container pf-pdf`（细节与断点见 `FE-2026-003A`） |
| **4** | **错误与恢复闭环** | 强制重译确认启动成功后再清旧缓存（缺方法不静默 return）；错误胶囊实时读取当前页/缩放重试 | `[x]` | **GAP-PDF-18 已清零**：`paperforge/plugin/src/views/pdf-annotator.ts`（修复原 `4263,4274` 先清缓存后发 RPC 与缺方法静默 return）；`paperforge/plugin/src/views/pdf-live-translation.ts:1150-1438`（修复原 `942-947` 过期页码/缩放闭包与未入 `LayerStack`） |
| **5** | **文案与认知闭环** | 目标语言与界面语言全动态双语化；消除硬编码「中文译文」；L3 零黑话 | `[x]` | **GAP-PDF-19（翻译子切片）已清零**：`paperforge/plugin/src/views/pdf-live-translation.ts:373-395,575-583`（修复原 `367` 硬编码「中文译文」，协同 `FE-2026-003A` `paperforge/plugin/src/views/pdf-annotator.ts` / `paperforge/plugin/src/views/pdf-keymap.ts:290-310` 与 `FE-2026-003C` `paperforge/plugin/src/views/reconstruct-reader.ts:241-249,795`） |
| **6** | **生命周期清理** | 切篇/关闭视图 100% 释放 `_liveTrans`、`_stopTxPoll`、`trans-bar` LayerStack 与 `_altRevealCleanup` | `[x]` | 宿主协同点：`paperforge/plugin/src/views/pdf-annotator.ts` `_teardownDocument()`（完整清理项见 `FE-2026-003A` `GAP-PDF-08`） |
| **7** | **横向兄弟对齐** | 与 PDF 原文视口、重构流式阅读器语言切换与 `LayerStack` 行为对齐 | `[x]` | `paperforge/plugin/tests/spec3-pdf-reader-closed-loop.test.ts`（19 用例全覆盖阅读器族回归） |

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

### 4.1 L1 机器下限
| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | `9/9 passed`（含 `@container` 自查守卫，Wave 1 `229b67f9`） |
| Rust 核心门禁（Wave 1 全量基线） | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | **312/312 passed**（Wave 1 基线；Wave 2 收口 325/325）（Wave 1 `229b67f9` 全仓基准） |
| 插件构建 + Typecheck + Vitest | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[x]` | **107/107 文件，1,427/1,427 用例通过**（Wave 1 基线；Wave 2 收口 1,467/1,467）（含 `spec3-pdf-reader-closed-loop.test.ts` 19 用例） |
| 真实 Chromium 混沌交互套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | **4/4 Chromium Chaos 套件通过**（PDF Editor 6 套件 + Reconstruct 4 套件 100% passed） |

### 4.2 L2 真实 Chromium 像素与体感上限
| 核验场景（表面 × 宽度 × 主题 × 状态） | 证据标识 | 人工核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| PDF 并排翻译 × `1280 / 850 / 680 / 520px` × Dark/Sepia/Paper | `run_all_ui_chaos.py`（PDF 6 套件实引擎通过） | 并排滚动同步、暗色亮度、单行 40px 工具栏与译文胶囊全绿 | `[x]` |
| 真机物理滚轮 + 触控板双栏同步抽检 | 待 `2.1.14-beta.10` 真机核验 | 见 §4.3 | `[ ]` |

### 4.3 真机待确认项
- 在真实 Windows 笔记本（物理滚轮 + 精密触控板）上核验：并排翻译下双向快速滚动无回弹抖动、右栏单独捏合缩放跟手、强制重译失败时保留旧译文且重试使用当前页/缩放。

### 4.4 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证代码锚点 / 发现说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环` | `pdf-live-translation.ts:2060-2315` RAF + 120ms 源锁与 2px 位移判定防双栏滚动回声；`pdf-live-translation.ts:1107-1138` `_df` 去重并发加载 + `_ep` epoch 守卫丢弃切篇过期结果；`pdf-live-translation.ts:815-885` `setScale` 校验已渲染槽位比例防短路 |
| **2. 异常 / 损坏数据 / 缺失资源 / 崩溃恢复** | `✅ 已闭环` | `pdf-live-translation.ts:1141-1169` 加载失败自动回滚 `"original"` 并弹出带实时页码/缩放回调的 ERP 重试胶囊；强制重译确认 RPC 成功后再失效旧缓存（`GAP-PDF-18`） |
| **3. Windows 平台陷阱** | `🧪 待真机验` | 依托宿主 `pdf-annotator.ts:3805-3865` 将右栏光标比例映射至左栏并统一处理平滑滚轮与触控板捏合；双栏实机手感待真机抽检 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 切模式/主题失效清理离屏 canvas（`c.width = c.height = 0`）；`pdf-live-translation.ts:24, 1111, 1133, 1218, 1276, 1289, 1332-1371` 已落地 `MAX_CACHED_DOCS = 4` LRU 淘汰（含 `doc.destroy?.()` 与 `_trImgRects` 前缀清理） |
| **5. UX / CJK / IME / 窄屏 / 焦点 / A11y** | `✅ 已闭环` | 错误胶囊设 `role="alert"`、关闭按钮配 `aria-label` 并注册 `LAYER_PRIORITY.inline (10)`（`pdf-live-translation.ts:1422-1435`）；目标语言全动态双语化，消除硬编码「中文译文」；`Alt` 透视在 `blur`/切篇时复位 |
| **6. 安全 / XSS / 净化 / 笔记主权** | `✅ 已闭环` | 译文胶囊与并排页槽全部经 `createEl` + `textContent` 构建（`pdf-live-translation.ts:1711, :2377` 仅用 `innerHTML = ""` 清空节点）；仅只读渲染译文 PDF 缓存，绝不触碰用户 `.md` 主笔记 |

### 学术保真 × UX 耦合契约（对齐 `home/standards/SCHOLARLY-FIDELITY-CORE.md` `SCH-001`）

| 签收项 | 结论 |
| :--- | :--- |
| **引用公理** | `SCH-001`（翻译保真与原文即时核对） |
| **证据 / 字段溯源矩阵** | `TransPaperStatusLike` 透传 `cache_incomplete` / `missing_units` / `tasks_hit` / `tasks_total` / `status="stale"`（`pdf-live-translation.ts:135-138, 317-365`） |
| **保真底线与不确定态表达** | 译文覆盖模式下按住 `Alt` 零延迟透视原始英文 PDF 核对数字/公式/术语；缓存不完整明确展示「命中 X/Y，缺 Z 段」；原 PDF 更新即标 `stale` 提示「原 PDF 已更新，译文缓存已过期」；加载失败自动回滚至 `original` |
| **身份归一化与禁静默覆写** | 强制重译须等 RPC 确认成功后才失效旧缓存；绝不以残缺缓存伪装为完整译文 |
| **黄金论文样本演练** | `spec3-pdf-reader-closed-loop.test.ts` 与 `loop2-ts-closer.test.ts` 覆盖回滚、重试闭包与缓存 LRU；后端数值/单位防翻译覆盖见 `BE-2026-003D` `table.rs` 黄金单测 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建审计基线 | 反向审计实时翻译与并排对照链路 | 定位 `GAP-PDF-01`（`_sRat` 同步清锁）、`GAP-PDF-02`（右栏错用左栏锚点）、`GAP-PDF-04`（`setScale` 短路）、`GAP-PDF-18`（强制重译清缓存时序与过期重试闭包）、`GAP-PDF-19`（翻译硬编码中文标签） | 登记至 2026-12-29 Wave 1 审计归档快照 | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | 原子化拆分 & 闭环清零 | 从阅读器族 Spec 拆分为独立原子 RFC 并完成 Wave 1 闭环修复 | 修复 `paperforge/plugin/src/views/pdf-live-translation.ts`、`paperforge/plugin/src/views/pdf-annotator.ts`、`paperforge/plugin/src/i18n.ts` | Rust 312/312 + Vitest 1,427/1,427 + Chromium Chaos 4/4（PDF 6 + Reconstruct 4 全绿） | `229b67f9` |
| 2026-12-30 | `v1.2-loop2-audit` | Loop 2 深度闭环审计 | 6 维实码盲区扫描（`pdf-live-translation.ts`） | 新增 §0 一眼总览与 §4.4 六维审查表；检出 `_dc`/`_trImgRects` 无 LRU 淘汰上限（P1 内存泄漏） | 已于 `v1.3-loop2-closed` 闭环修复并补单测 | `229b67f9` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭译文文档缓存 `_dc` 无界内存泄漏 P1 盲区 | `pdf-live-translation.ts:24,1111,1133,1218,1276,1289,1332-1371` 落地 `MAX_CACHED_DOCS = 4` LRU 淘汰、`doc.destroy?.()` 与 `_trImgRects` 前缀清理 | Vitest **112 文件 / 1,471**（含 `tests/loop2-ts-closer.test.ts`）+ Rust Daemon **336/336** + Preflight **12/12** 全绿 | `working-tree` |
