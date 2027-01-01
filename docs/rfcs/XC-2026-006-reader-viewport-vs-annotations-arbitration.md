---
rfc_id: XC-2026-006-reader-viewport-vs-annotations-arbitration
title: "双模阅读器（PDF/并排译文/重构 iframe）视口手势 vs 批注高亮与撤销栈控制权仲裁"
type: xc
tier: T3
status: verifying
owner: "PaperForge Architecture"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "22bea4ea"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - XC-2026-003-storage-locks-atomic-io-recovery
  - FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar
  - FE-2026-003B-live-translation-overlay-and-side-by-side
  - FE-2026-003C-reconstruct-reflowable-reader
  - FS-2026-007A-lossless-sidecar-annotations-and-margin-rail
contracts:
  - "PBC-PDF-READER-VIEWPORT"
  - "PBC-LIVE-TRANSLATION"
  - "PBC-RECONSTRUCT-READER"
  - "PDF-004"
  - "PDF-005"
  - "PDF-014"
  - "PDF-017"
  - "PDF-018"
---

# [XC] 双模阅读器（PDF/并排译文/重构 iframe）视口手势 vs 批注高亮与撤销栈控制权仲裁

```yaml rfc-status
module: "跨模块共享契约"
ceo_summary: "双模阅读器视口手势与批注撤销仲裁已闭环（Loop 2 加跨篇竞态守卫与译文缓存 LRU）；待 Windows 三模快切手感验。"
stage: ci_green
owned_paths:
  - "paperforge/plugin/src/views/pdf-annotator.ts"
  - "paperforge/plugin/src/views/reconstruct-reader.ts"
  - "paperforge/plugin/src/views/pdf-live-translation.ts"
release_gates:
  cuj_e2e: ["CUJ-07", "CUJ-08"]
  perf_budget: "滚轮/双栏同步 60fps（LRU 缓存上限 4 文档）"
  upgrade_compat: "保留既有 sidecar 锚点与旧模式映射"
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
  - PDF 视口 `inPdfSurface` / `surfaceMode === "pdf"` 手势前置守卫与 150ms 滚轮惯性护栏；并排译文 RAF+120ms 异步回声锁与右栏独立锚点；暖 iframe 空数组清高亮与 `D`/`Ctrl+Z`/`T`/`Esc` 转发；无 `this._doc` 仍收敛 `state-changed` 与批注重载 `paperKey`/`_loadVersion` 双检；保真撤销栈（`_undoInFlight` 防重入 + `_cloneAnnotationSnapshot` + `_remapUndoAnnId` + 失败留栈重试 + 推 Companion + 持久 `ToastQueue`）；旁注栏并排/窄分栏避让与 `_marginMdComponents` 重绘/卸载清理；高倍瓦片 4 槽 / 12M px LRU + `ImageBitmap.close()`。
  - 自动化验证：`check_closed_loop_hygiene.py` PASS、Preflight **12/12 PASS**、Vitest **112 文件 / 1,471**（含 `spec3-pdf-reader-closed-loop.test.ts`、`wave2-annotations-modals-closed-loop.test.ts` 与 `tests/loop2-ts-closer.test.ts`）、Rust Daemon **336/336** + Reconstruct **18/18**、Chromium Chaos `4/4` 套件全绿。
- **✅ Loop 2 源码深审发现与修复闭环（2 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · 跨篇异步高亮串写)** `paperforge/plugin/src/views/reconstruct-reader.ts:1361-1368`：`_commitSelection` 异步等待 `onCreateAnnotation` 前已快照 `_mountSeq` / `_paperKey`，切篇竞态下彻底拦截旧论文高亮串写进新论文暖 iframe（与 `FE-2026-003C` 共址）。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · 长会话双模译文缓存内存累积)** `paperforge/plugin/src/views/pdf-live-translation.ts:24, 1111, 1133, 1218, 1276, 1289, 1332-1371`：`_dc` 已实施 `MAX_CACHED_DOCS = 4` LRU 淘汰、`old.doc.destroy?.()` 与 `_trImgRects` 前缀清理（与 `FE-2026-003B` 共址）。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ]` **真机物理验收项**：在真实 Windows Obsidian Electron 下核验 PDF 原文 ↔ 并排译文 ↔ 重构流式视图三模快切 + 划词批注 + `Ctrl+Z` 连续撤销 + 旁注栏避让体感。
  - **有意不做（Non-Goals / 延后边界）**：全局 `LayerStack` 5 档优先级与灯箱契约归 `XC-2026-001`；`annotations.jsonl` 磁盘锁与损坏恢复归 `XC-2026-003`。

---

## 一、适用边界与冲突背景（Stage 0）

### 1.1 为什么必须独立成 XC 契约
- **覆盖产品域 / 表面**：PDF 原文视口与高倍瓦片（`paperforge/plugin/src/views/pdf-annotator.ts`、`paperforge/plugin/src/views/pdf-dark-mode.ts`）、实时翻译覆盖与并排对照（`paperforge/plugin/src/views/pdf-live-translation.ts`）、重构流式阅读器同源 iframe（`paperforge/plugin/src/views/reconstruct-reader.ts`）、以及无损 Sidecar 批注/旁注栏/共享撤销栈（`paperforge/plugin/src/views/pdf-annotator.ts`、`pdf-selection-engine.ts`、`paperforge/plugin/src/views/dashboard.ts`）。
- **历史分散定义导致的真实事故**：
  1. **视口缩放手势误劫持外围与重构模式**：`Ctrl+Wheel` 监听曾未前置检查 `surfaceMode === "pdf"` 与指针是否落在 PDF/译文滚动区内，导致在重构模式、工具栏、侧栏或灯箱上滚轮缩放误动底层 PDF 视口（`GAP-PDF-03`）。
  2. **并排译文滚动回声与 `setScale` 抢跑短路**：`finally` 同步复位 `_sync = false` 无法跨越浏览器异步 `scroll` 事件导致左右栏回声抖动；`syncPageRender` 抢先覆写 `_scale` 导致 `setScale` 短路跳过高清重绘（`GAP-PDF-01/02/04`）。
  3. **暖复用 iframe 高亮残留与批注失步**：切换至 0 条批注论文或删空批注时，暖复用 iframe 若未显式推送空数组 `applyHighlights([])` 会残留旧高亮（`GAP-PDF-09`）；`_reloadAnnotationsOnly` 与弹层编辑后从未回推 Reconstruct，且 `if (!key || !this._doc)` 在仅开重构无 PDF 视图时直接丢弃 `state-changed` 事件（`GAP-ANNO-08`）。
  4. **撤销栈在双模与 AI 批注间失真断链**：`paperforge/plugin/src/views/pdf-annotator.ts` 撤销删除 AI 批注走 `addAnnotation` 丢失 `author="agent"`/`lens`/`grounding_tier`/`visual_rect`/`linked_anchors` 并生成新 `ann_id`，导致栈内更早的 `create` 记录二次撤销报 `Annotation not found`；缺 `_undoInFlight` 防重入锁且不支持 `update`/`adopt`/`clear-agent` 撤销；撤销后未通知 Companion（`GAP-ANNO-10`）。
  5. **旁注栏与并排译文/窄分栏空间碰撞**：`.pf-pdf-margin-rail` 使用绝对定位 `left: calc(100% + 14px); width: 264px`，缺少并排翻译与窄分栏避让规则，直接引发裁切或横向溢出（`GAP-ANNO-15b`）。

### 1.2 唯一权威裁决范围与非目标
- **本契约唯一裁决（Authoritative Scope）**：
  1. 双模阅读器（`surfaceMode: "pdf" | "reconstruct"`）内手势与键盘控制权归属（`Ctrl+Wheel` / 捏合 / `Shift+Wheel` / `Space` 拖拽 / 划词选区 / `Alt` 原文透视 / `D` / `T` / `Ctrl+Z` / `Esc`）；
  2. 双模共享批注数组（`this._annotations`）与单轨保真撤销栈（`_undoStack`）的同步及并发防重入裁决；
  3. 暖复用重构 iframe 的高亮刷新与 `state-changed` 接收义务（不以 `this._doc` 为前提）；
  4. 旁注栏（Margin Rail）与并排译文、高倍瓦片、窄分栏之间的几何避让优先级；
  5. 切换论文 `_teardownDocument()` 的统一清理边界。
- **明确不裁决（Non-Goals）**：
  - 全局 `LayerStack` 5 档优先级、IME 基础守卫与三套灯箱统一契约归 [XC-2026-001](XC-2026-001-layerstack-focus-lightbox.md)；
  - `annotations.jsonl` 磁盘锁与损坏保护归 [XC-2026-003](XC-2026-003-storage-locks-atomic-io-recovery.md)。

---

## 二、外环：跨切面唯一契约与控制权仲裁矩阵（Stage 1 · 冻结）

### 2.1 共享机制 / 优先级 / 仲裁总表

| 冲突场景 / 共享触点 | 参与方 A | 参与方 B | 唯一裁决规则（优先级 / 归属权） | 违规兜底与可观测信号 |
| :--- | :--- | :--- | :--- | :--- |
| **`Ctrl+Wheel` / 捏合 / `Space` 拖拽手势归属** | PDF / 并排译文滚动视口 | 重构模式 iframe / 工具栏 / 侧栏 / 灯箱 | **前置守卫**：仅当 `surfaceMode === "pdf"` 且指针命中 PDF 或并排译文主滚动区且无 `lightbox`/`modal` 覆盖时由 PDF 视口消费；其余区域一律放行默认滚动/字号缩放 | 缩放范围钳位 `[0.25, 4.0]`；140ms GPU 瞬时预览 + 150ms 滚动惯性保护 |
| **左右并排滚轮与锚点同步** | 原文 PDF 滚动容器 | 译文滚动容器 (`paperforge/plugin/src/views/pdf-live-translation.ts`) | 使用 **RAF + 时间戳源锁（120ms）** 屏蔽反向回声（严禁 `finally` 同步复位 `_sync = false`）；左右栏各自维护独立缩放锚点；`setScale` 以已渲染槽位真实比例判定是否重绘，不被 `syncPageRender` 短路 | 杜绝左右回弹抖动与清晰度停留在低倍缩略图 |
| **划词选区工具栏 vs `Alt` 透视 / 拖拽** | `pdf-selection-engine.ts` / iframe 划词选区 | `Space` 手掌拖拽 / `Alt` 透视原文 | **`Space` 按住期间切换平移光标并屏蔽划词**；非平移态划词完成弹出选区浮条（注册 `LayerStack popover: 20`）；`Alt` 透视仅在译文覆盖模式下临时显现原文，不清空已有选区 | 工具栏与选区浮条按 `LayerStack` `popover(20)` 先退浮条再退视图 |
| **iframe 内 `D` / `T` / `Ctrl+Z` / `Esc` 控制权** | 重构阅读器同源 `<iframe>` | 宿主 `PaperForgePdfView` | iframe 内部先过 IME 守卫；若存在内部选区工具栏，首次 `Esc` 关闭该工具栏；否则将 `D`（切模）、`T`（翻译模式）、`Ctrl/Cmd+Z`（撤销批注）、`Esc`（交给 `LayerStack`）转发至宿主统一裁决 | `paperforge/plugin/src/views/reconstruct-reader.ts:663-707`；遵循 [XC-2026-001](XC-2026-001-layerstack-focus-lightbox.md) |
| **双模共享批注真源与暖 iframe 高亮同步** | 宿主 `this._annotations` | 暖复用重构 iframe / PDF 覆盖层 / Companion 批注镜头 | **单一内存真源 `this._annotations`**：任意增改删/采纳/撤销/外部重载（含仅开 Reconstruct 无 `this._doc` 场景）完成后，**必须**同步刷新 PDF 覆盖层 + 旁注栏 + `reconstructReader.applyHighlights(list)`（**即使 `list.length === 0` 也必须推送空数组清空暖 iframe 旧高亮**） + `_emitReaderStateToCompanion()` | 异步重载必须核验 `this._state.paperKey === key` 防快切论文串台 |
| **共享撤销栈保真与并发防重入** | PDF `Ctrl/Cmd+Z` | Reconstruct `Ctrl/Cmd+Z` / Companion 删除撤销 | **单轨 `_undoStack` + `_undoInFlight` 防重入锁**：撤销删除 AI/复杂批注必须完整保真 `author`、`lens`、`grounding_tier`、`kind`、`style`、`rects`、`visual_rect`、`linked_anchors` 并尽量保留/重映射 `ann_id` 避免断链；覆盖 `create`/`delete`/`update`/`adopt`/`clear-agent`；撤销失败时**保留栈项不丢弃**并提示重试 | 杜绝「撤销成功但变普通黄高亮」与「二次撤销报 `Annotation not found`」 |
| **旁注栏（Margin Rail）vs 并排译文 & 窄分栏** | `.pf-pdf-margin-rail`（右侧 `264px`） | 并排译文右栏 / `<= 920px` 窄分栏 | **内容与并排译文优先**：在 `side_by_side` 模式或容器可用余宽不足时，旁注栏自动折叠为页边锚点气泡或切换至侧栏「批注」Tab，**严禁固定 `left: calc(100% + 14px)` 溢出或遮盖译文** | 伴随每次重绘卸载上一批旁注子 `MarkdownRenderer` `Component`，防 80 页/240 批注内存泄漏 |
| **高倍瓦片 & 主题切换竞态** | `paperforge/plugin/src/views/pdf-dark-mode.ts` / `.pf-pdf-hi-tile` | 异步 `imageRectsPromise` / Sepia/Dark 切换 | `await imageRectsPromise` 返回后必须**双检 `this._readingTheme === "dark"` 与 `this._scale === renderScale`**；高倍瓦片同步适配 Sepia 滤镜与 Dark 护图（排除 stencil mask） | 杜绝主题快切出现白块/反色残影 |
| **切换论文清理（`_teardownDocument`）** | 切入新论文 B | 论文 A 的定时器 / 监听 / 翻译轮询 / `LayerStack` | `_teardownDocument()` 与 `onClose()` 清理范围必须 100% 对称：立即清理 `_zoomBurstAnchor`、`_resizeFitTimer`、`_clearTocJumpFlash`、`_stopTxPoll` + `trans-bar`、`handPan`、`wheelContentHandler`、`altReveal`、`_liveTrans` 取消与解绑 | 严禁把清理延迟到 `_loadAndRender` 后半段 |

### 2.2 全生命周期不变量（Invariants）
1. **视口模式隔离不变量**：处于 `reconstruct` 模式时，PDF 专属滚轮缩放与平移手势绝不激活；处于 `pdf` 模式时，指针离开滚动区绝不劫持工具栏或侧栏滚动。
2. **暖 iframe 零残留不变量**：任何导致批注归零的动作（删光、按镜头清空、切至无批注论文）必须向暖复用 iframe 发射 `applyHighlights([])`，确保画面与 `this._annotations` 严格一致。
3. **撤销无损与防重入不变量**：撤销操作必须持有 `_undoInFlight` 锁，失败保留栈项，恢复完整元数据且不破坏后续栈项引用链。
4. **无 `_doc` 仍收敛不变量**：`state-changed` 监听器绝不得用 `if (!this._doc) return;` 屏蔽仅打开重构阅读器视图的论文。
5. **旁注栏零溢出 & 零子组件泄漏不变量**：旁注栏在并排与窄分栏下零横向溢出；每次 `_refreshOverlays()` 重建旁注栏前必卸载旧子 `Component`。

### 2.3 受约束的关联 RFC 双向互链清单

| 关联 RFC ID | 角色（生产者 / 消费者 / 仲裁方） | 必须遵守的本契约条款 |
| :--- | :--- | :--- |
| `XC-2026-001-layerstack-focus-lightbox` | 兄弟仲裁方 | 提供 `LayerStack` 5 档优先级、IME 守卫与灯箱退栈裁决；本契约在其下管理视口与批注的二级让渡 |
| `FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar` | 参与方 A | 实现 `surfaceMode === "pdf"` 前置守卫、高倍瓦片 Sepia/Dark、主题异步双检、对称 `_teardownDocument()` |
| `FE-2026-003B-live-translation-overlay-and-side-by-side` | 参与方 A | 实现 RAF+120ms 异步回声锁、右栏独立缩放锚点、`setScale` 真实槽位检查与旁注避让 |
| `FE-2026-003C-reconstruct-reflowable-reader` | 参与方 A / B | 暖 iframe 空数组清高亮、IME 守卫下转发 `D`/`T`/`Ctrl+Z`/`Esc`、划词工具栏 `popover(20)` |
| `FS-2026-007A-lossless-sidecar-annotations-and-margin-rail` | 参与方 B | 无 `_doc` 响应 `state-changed`、重载校 `paperKey` 并推 Reconstruct、保真撤销栈与防重入、旁注栏避让与子组件卸载 |

---

## 三、中环：全仓落地与横向对齐台账（Stage 2 · 实时同步）

| # | 契约条款 / 共享基础设施 | 关键核验点 | 状态 | 源码锚点与对齐说明 |
| :-: | :--- | :--- | :-: | :--- |
| **X1** | **视口缩放守卫、并排回声锁与 `setScale` 修复** | `inPdfSurface` 守卫、RAF+120ms 异步回声锁、右栏独立锚点、槽位比例 `setScale` | `✅` | **GAP-PDF-01/02/03/04 已清零**：`paperforge/plugin/src/views/pdf-annotator.ts`、`paperforge/plugin/src/views/pdf-live-translation.ts:660-885, 2060-2315` |
| **X2** | **暖 iframe 空高亮清空 & 热键转发** | `applyHighlights([])` 清空旧高亮；转发 `D`/`Ctrl+Z`/`T` 至宿主 | `✅` | **GAP-PDF-09/12 已清零**：`paperforge/plugin/src/views/reconstruct-reader.ts:663-707, 1020-1030` |
| **X3** | **主题异步竞态防闪 & 对称 `_teardownDocument()`** | 异步重检 `_readingTheme` 与 `_scale`；完整清理所有定时器/监听/译文轮询 | `✅` | **GAP-PDF-08/15/16 已清零**：`paperforge/plugin/src/views/pdf-annotator.ts`、`paperforge/plugin/src/views/pdf-dark-mode.ts:411-668, 809-830` |
| **X4** | **双模批注重载竞态校验 & Reconstruct/Companion 回推** | `_reloadAnnotationsOnly` 校验 `paperKey` 并调 `applyHighlights`；无 `_doc` 仍处理 `state-changed`；编辑弹层后同步 Reconstruct | `✅` | **GAP-ANNO-08/08b 已清零**：`paperforge/plugin/src/views/pdf-annotator.ts`（无 `_doc` 仍监听 `state-changed`）、`paperforge/plugin/src/views/pdf-annotator.ts`（双检 `paperKey`/`_loadVersion` + `_syncReconstructHighlights()` + `_emitReaderStateToCompanion()`）、`paperforge/plugin/src/views/pdf-annotator.ts`、`paperforge/plugin/src/views/dashboard.ts`（立即刷新 `_refreshCompanionAnnotationsLens`）；测：`wave2-annotations-modals-closed-loop.test.ts`（9/9）、`wave2-search-companion-closed-loop.test.ts`（17/17） |
| **X5** | **保真撤销栈与防重入锁** | 撤销保留 AI/复杂元数据与 `ann_id` 链；覆盖 `update`/`adopt`/`clear-agent`；加 `_undoInFlight` 锁且失败保留栈项；通知 Companion | `✅` | **GAP-ANNO-10/10b 已清零**：`paperforge/plugin/src/views/pdf-annotator.ts`（覆盖 `delete`/`create`/`update`/`adopt`、`_undoInFlight` 锁、`_cloneAnnotationSnapshot` 保真 AI 元数据、`_remapUndoAnnId` 保链、失败留栈重试并推 Companion）、`paperforge/plugin/src/views/dashboard.ts`（Companion 删除撤销保真并禁用进行中按钮）；测：`wave2-annotations-modals-closed-loop.test.ts`、`wave2-search-companion-closed-loop.test.ts` |
| **X6** | **旁注栏并排/窄分栏避让与子组件卸载** | `.pf-pdf-margin-rail` 避让并排译文与窄屏；`_refreshOverlays()` 卸载旧旁注 `MarkdownRenderer` 子 `Component` | `✅` | **GAP-ANNO-15b/15c 已清零**：`paperforge/plugin/styles.css`（`width: min(264px, 32cqi); max-width: 100%;` 并在 `@container pf-pdf (max-width: 920px)` 与 `.is-trans-side-by-side`/`[data-trans-mode="side_by_side"]` 下流式排布）、`paperforge/plugin/src/views/pdf-annotator.ts`（卡片 keyboard a11y + `_marginMdComponents` 随重绘/`_teardownDocument`/`onClose` 卸载）；测：`wave2-annotations-modals-closed-loop.test.ts`、`check_closed_loop_hygiene.py`（0 self-container）、Chromium UI chaos 4/4 |

---

## 四、内环：自动化门禁与回归验收（Stage 3 · 实测回填）

| 门禁 / 回归测试 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生与双向互链校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `✅` | 全量 34 份活 RFC 阶段闸门、双向互链、CSS 与 L3 词表门禁 PASS |
| Wave 1 阅读器视口/并排/暖 iframe 回归 | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test -- tests/spec3-pdf-reader-closed-loop.test.ts` | `✅` | Wave 1 已过 19/19 用例（覆盖 `GAP-PDF-01`～`19`） |
| 双模批注同步、保真撤销与旁注内存回归 | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test` | `✅` | Wave 2 已验证：`wave2-annotations-modals-closed-loop.test.ts` 9/9 + 全量 `1,467/1,467` Vitest PASS |
| 真实 Chromium PDF/Reconstruct 窄屏与并排混沌测试 | `python3 scripts/dev/run_all_ui_chaos.py` | `✅` | Wave 2 已验证：`4/4` Chromium UI chaos 套件 PASS（真机 Obsidian Electron 手动体感验证另行归档） |

### 4.1 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证代码锚点 / 发现说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `pdf-annotator.ts:10588-10715` `_undoInFlight` 防重入锁 + `_remapUndoAnnId` 保链 + 失败留栈；`pdf-live-translation.ts:2060-2315` RAF+120ms 防滚动回声；`reconstruct-reader.ts:1361-1368` `_commitSelection` 已快照 `_mountSeq`/`_paperKey` 根除跨篇高亮串写 |
| **2. 异常 / 损坏数据 / 缺失资源 / 崩溃恢复** | `✅ 已闭环` | 撤销 RPC 失败保留栈项并弹出带重试的错误胶囊（`pdf-annotator.ts:10700-10712`）；无 `_doc` 时仍处理 `state-changed`；重构渲染异常自动回退 ERP 提供「重试」+「返回 PDF」 |
| **3. Windows 平台陷阱** | `🧪 待真机验` | `pdf-annotator.ts:3805-3840` 区分物理 `Ctrl+Wheel` 与 Windows 精密触控板捏合并防平滑滚轮分片放大漂移；三模联动实机手感待 Windows Electron 抽检 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `pdf-annotator.ts:2466-2488, 2678` `_marginMdComponents` 随重绘与 `_teardownDocument` 卸载；`_hiTileLru` 4 槽/12M px + `ImageBitmap.close()`；`_undoStack` 有 `MAX_UNDO_STACK` 上限；`pdf-live-translation.ts:24, 1111, 1332-1371` `_dc` 已落 `MAX_CACHED_DOCS = 4` LRU 淘汰 |
| **5. UX / CJK / IME / 窄屏 / 焦点 / A11y** | `✅ 已闭环` | iframe 快捷键转发与行内批注输入均带 IME 守卫；旁注栏在 `<=920px` 与 `side_by_side` 下自动流式避让零溢出；旁注卡具备键盘可达性；删除批注走持久 `ToastQueue`（`pdf-annotator.ts:10735-10751`） |
| **6. 安全 / XSS / 净化 / 笔记主权** | `✅ 已闭环` | 批注全部写入 Sidecar `annotations.jsonl` 并由 `pdf-annotator.ts` / `html.rs` 纯 DOM 渲染高亮标记，绝不篡改用户 `.md` 笔记正文 |

---

## 五、迭代与仲裁演进日志（Stage 4 · Living Revision Log）

| 日期 | Revision | 类型 | 变更或裁决原因 | 受影响 RFC 范围 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建契约 | 抽离双模阅读器（PDF/并排译文/重构 iframe）视口手势 vs 批注高亮、撤销栈与旁注栏空间控制权唯一仲裁契约 | `XC-2026-001`, `FE-2026-003A`, `FE-2026-003B`, `FE-2026-003C`, `FS-2026-007A` | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 收口转 `verifying` | 闭环 `X4`～`X6`（`GAP-ANNO-08/08b/10/10b/15b/15c`），回填 `file:line` 锚点、`1,467/1,467` Vitest 及 `4/4` Chromium UI chaos 结果 | `FE-2026-003A`, `FE-2026-003B`, `FE-2026-003C`, `FS-2026-007A` | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2-audit` | Loop 2 深度闭环审计 | 6 维实码盲区扫描（`pdf-annotator.ts` / `pdf-live-translation.ts` / `reconstruct-reader.ts`） | 新增 §0 一眼总览与 §4.1 六维审查表；登记 `_commitSelection` 跨篇竞态与 `_dc` 译文缓存无界（均已于 `v1.3-loop2-closed` 修复） | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 闭环 `reconstruct-reader.ts:1361-1368` 跨篇高亮竞态守卫与 `pdf-live-translation.ts:24,1111,1332-1371` `MAX_CACHED_DOCS = 4` LRU 淘汰；Vitest **112 文件 / 1,471** + Rust **336/336** + Preflight **12/12** 全绿 | `FE-2026-003B`, `FE-2026-003C`, `FS-2026-007A` | `working-tree` |
