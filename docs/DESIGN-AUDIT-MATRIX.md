# PaperForge 全组件 UX 规范对标与缺口追踪矩阵（活体文档）

> **用途**：对照唯一权威设计系统 [docs/DESIGN-SYSTEM.md](DESIGN-SYSTEM.md) 的 8 大维度，逐组件核验当前生产代码（基线提交 `d02c19d2` / `2.1.14-beta.8`）的实际落地状态。
> **维护铁律**：每次修复 UI/交互缺陷后，必须同步更新对应行的状态、证据与波次复选框，直到全系统所有组件达到 `✅ 达标`。
>
> **状态图例**：
> - `✅ 达标`：核心设计规范、状态机闭环、异常恢复、键盘无障碍与文案均达标（最多仅有低优 P2 锦上添花项）
> - `🟡 待打磨`：主体能力已落地，但存在明确的 P1 交互摩擦、状态缺口、窄分栏瑕疵或 A11y/文案不一致
> - `🔴 有缺陷`：存在 P0 级功能/安全/焦点/布局/数据诚实性缺陷，或核心原语未按规范生效

---

## 0. 全局健康度快照（2026-12-29 基线）

| 模块分组 | 组件/子面总数 | ✅ 达标 | 🟡 待打磨 | 🔴 有缺陷 | P0 项数 | P1 项数 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **A. CSS Token 与 UIKit 基础设施** | 10 | 3 | 3 | 4 | 3 | 6 |
| **B. 文献工作台与整理器（Base & Organizer）** | 7 | 0 | 4 | 3 | 5 | 9 |
| **C. PDF / 翻译 / 重构阅读器** | 7 | 2 | 4 | 1 | 3 | 10 |
| **D. Companion 侧栏、行动球、Fetch、检索与弹窗** | 14 | 3 | 10 | 1 | 3 | 12 |
| **E. 设置中心 V2.1、引导与存储维护** | 4 | 0 | 4 | 0 | 0 | 10 |
| **合计** | **42** | **8 (19%)** | **25 (60%)** | **9 (21%)** | **14** | **47** |

---

## A. CSS Token 与 UIKit 基础设施

| 组件 / 规范项 | 源码位置 | 状态 | 目前做到什么程度 | 缺失 / 存在缺陷（精确行号） | 优先级 |
| :--- | :--- | :---: | :--- | :--- | :---: |
| **全局 CSS Token 与主题预设** | `paperforge/plugin/styles.css`<br>`src/uikit/theme.ts` | 🔴 有缺陷 | `0 !important`、`0 transition: all`、`0` UI Emoji；原生圆角继承与 `.pf-no-glass` 开关已到位 | ① `--pf-accent` 三方漂移：`styles.css` AsterLab 用 `#18181b/#f4f4f5`（与 Zinc 雷同），`uikit/theme.ts` 用 `#6c5ce7/#a596ff`；<br>② `styles.css` 存在两套重复主题声明块（`L8-251` 与 `L12905-13192`）互相覆盖；<br>③ 93 处非三档散落圆角（`4px` 62 处、`2px` 15 处等） | **P0/P1** |
| **中文字号底线 & 焦点环 & 动效降级** | `paperforge/plugin/styles.css` | 🔴 有缺陷 | 标题/正文层级与 `.pf-tnum` 等宽数字到位；68 条 `:focus-visible` 规则覆盖部分主视图 | ① **293 处 `<12px` 字号规则**命中中文文案/徽章/说明（`11px` 129 处、`11.5px` 122 处、`10.5px` 24 处、`10px` 14 处）；<br>② `.pf-set-tab`、`.pf-switch`、`.pf-storage-*`、`.pf-kit-btn`、`.pf-org-*` 缺少 `:focus-visible`；<br>③ `body.pf-reduce-motion` 与 `@media (prefers-reduced-motion)` 漏掉 Settings Tabs 2–6、Setup Wizard、Storage、Asset Upgrade、UIKit Toast/SidePeek/Popover | **P1** |
| **ToastQueue 通知引擎** | `src/uikit/toast.ts` | 🔴 有缺陷 | Sonner 堆叠景深（最多 3 条）、keyed DOM 局部更新、手势左滑 `>=72px` 关闭 | ① **带 `onUndo` 撤销按钮与 `danger` 级通知仍硬编码 5s 自动消失**（`L58-59, L90-93`），且无悬停/聚焦暂停计时（违背 Carbon / Atlassian / WCAG 2.2.1）；<br>② `danger` 提示共用 `aria-live="polite"` 而非 `role="alert"`；<br>③ `styles.css:14083` 存在死类 `.pf-kit-toast--ok` | **P0** |
| **LayerStack 层级退栈** | `src/uikit/layer-stack.ts`<br>`src/main.ts` | 🔴 有缺陷 | 单一捕获阶段 `Esc` 监听，覆盖多窗口 popout，基础 LIFO 退栈可用 | ① 无 `modal / drawer / popover / inline` 层级优先级；`main.ts:2585-2590` 捕获阶段 `Esc` 会在前景打开未注册的 Obsidian `Modal` 时**劫持按键并关闭底层浮层**；<br>② 同样会劫持底部操作坞 `.pf-dock-pop-search` 的首次 `Esc` 清空输入 | **P0** |
| **Elevation & FocusRing 工具** | `src/uikit/elevation.ts` | 🟡 待打磨 | 定义五层海拔与 `applyFocusRing` 辅助函数 | `applyFocusRing`（`L34-37`）写入的 `.pf-focus-ring` 在 `styles.css` 中 **0 条 CSS 规则**（静默空操作）；视图层多处绕过直接硬写类名 | **P1** |
| **UIKit Primitives** | `src/uikit/primitives.ts`<br>`src/primitives.ts` | 🟡 待打磨 | `renderListItem` 防嵌套按钮；`renderHoldToConfirm` 900ms 长按平滑进度 + 键盘支持；`InlineBanner`/`EmptyState`/`Badge` 齐全 | ① 实际采纳率极低：`renderInlineBanner` 仅 `settings.ts` 调用 2 次（Settings V2.1 / Storage / Asset Upgrade 均手写 DOM），`renderSectionHeader` 外部 0 调用；<br>② `HoldToConfirm` 缺长按提示 `aria-description` 与 `:focus-visible`；<br>③ `src/primitives.ts:200,216` 折叠箭头仍用字符 `▶`/`▼` 而非 Lucide `chevron-right` | **P1/P2** |
| **UIKit ContextMenu** | `src/uikit/context-menu.ts` | 🟡 待打磨 | 视口边界自动翻转、方向键/Home/End/Esc 导航、焦点归还 | ① Base 工作台未使用（仅 `gallery.ts` 使用，生产视图全部走 Obsidian 原生 `Menu`）；<br>② `checked` 项未设 `role="menuitemcheckbox"` + `aria-checked`；`Tab` 未关闭菜单；分组头 `11px` | **P2** |
| **Icons 图标库** | `src/views/icons.ts` | ✅ 达标 | 63 枚 `1.65px` Lucide SVG，按 Document `WeakMap` 缓存，全仓 `src/` 已清零 UI Emoji | 1 枚未用图标（`activity`），无阻断问题 | — |
| **CommandRegistry 命令注册表** | `src/uikit/commands.ts` | ✅ 达标 | `when` 情境门控、快捷键覆盖、与 Obsidian Command Palette 和 `>` 命令面板同源 | 无明显缺陷 | — |
| **ScrubNumber 拖曳微调器** | `src/uikit/scrub-number.ts` | ✅ 达标 | 横向拖曳 + `Shift` `0.1×` 精调 + `Ctrl` `5×` 加速 + 键盘步进 | 外部视图 0 调用；编辑态 `editInput`（`L90-93`）补 `aria-label` 即可 | P2 |

---

## B. 文献工作台与整理器（Base & Organizer）

| 组件 / 子面 | 源码位置 | 状态 | 目前做到什么程度 | 缺失 / 存在缺陷（精确行号） | 优先级 |
| :--- | :--- | :---: | :--- | :--- | :---: |
| **Base 表格视图** | `views/paperforge-base-view.ts` | 🟡 待打磨 | `<540px` 紧缩 2 行模式、行级增量打补丁无闪烁、拖拽改列宽写回 YAML、悬停快捷操作、行内编辑 Frontmatter、键盘快捷键（`/`, `j/k`, `Space`, `x`, `p`, `s`, `Enter`） | ① **无后端离线/降级态**（`L1521, L1794` 吞错后掉进通用空态），且 `base_empty_hint`（`i18n.ts:776`）把空库误报为「当前筛选条件下暂无文献」；<br>② 6 态中仅 `needs_repair` 胶囊可点（`L2047`），`no_pdf`/`pdf_only`/`indexed_text_only` 胶囊不可点；<br>③ 改列宽写入行内 `tableEl.style.width`（`L7465`）压过 `<540px` 响应式 CSS 导致横向裁切；<br>④ `_resolveColumns`（`L1923-1963`）无条件强插 `projects`/`annotations` 覆盖用户列配置；<br>⑤ 缺 `:focus-visible`、可排序 `<th>` 不可键盘聚焦、Zotero 3 色胶囊缺非色彩图标、溢出数计算 bug（`L4795`） | **P0/P1** |
| **Base 卡片视图** | `views/paperforge-base-view.ts` | 🟡 待打磨 | `@container` `<760px` 自适应 2 列→1 列、悬停操作（PDF/分屏/项目/侧览） | ① **全部 6 态状态胶囊均不可点**（包括 `needs_repair`！`L5953-5980`）；缺「更多 `⋯`」按钮与 `no_pdf` 补抓按钮；<br>② **零键盘导航**（`_cardsWrapEl` 无 `tabindex` 和 `keydown`）；<br>③ 点击标题忽略 `row_click_action` 与中键打开；<br>④ `.pf-card-status.is-running`（`L5954`）在 `styles.css` 中无定义 | **P1** |
| **整理器侧栏（智能视图 / 项目文件树 / Zotero 只读树）** | `views/paperforge-base-view.ts` | 🔴 有缺陷 | 双独立滚动浮卡 + `rAF` 滚位保持、一键全展/全收、规范命名 `项目文件树` 与 `pf-inbox`、多选拖拽幽灵胶囊与 480ms 悬停自动展开 | ① **删除文件夹零确认零撤销**（`L3085-3091` 单击即删目录及全部子目录归属）；<br>② **零键盘导航与 `role="tree"` 语义**（`L3483-3718` 纯 `<div>`），且点击节点整栏重绘导致焦点丢失；<br>③ 目录增删改归类 RPC 无 `try/catch`（`L2709, 2784, 2810, 2851`），离线时伪造 `local_*` 文件夹却弹成功 Toast，删父目录未清除子目录激活态（`L2828`）；<br>④ 拖拽高亮 CSS 拼写死代码：`.pf-org-tree-card--projects`（`styles.css:28717`）与实际 DOM `.pf-org-card--projects`（`L3363`）不匹配；未自动展开折叠态项目卡 | **P0/P1** |
| **底部悬浮选择操作坞与批量补抓** | `views/paperforge-base-view.ts` | 🟡 待打磨 | 选中 `0→N` 持久挂载不跳动；移入项目三态复选+原地新建；导出 4 格式（含 Review Matrix）；批量补抓接 `ToastQueue` 与 Zotero 离线回退 | ① **`_fillMissingPdfs` 循环无单篇 `try/catch`**（`L3945-4044`）：任一篇报错直接中断整批并使 60 秒 Toast 卡死在屏幕，且无取消/重试失败项；<br>② 捕获阶段 `LayerStack` 劫持操作坞搜索框 `Esc` 清空；<br>③ 全选 `no_pdf` 文献时「建立索引」仍可点击；<br>④ `L4466` 暴露技术词 `Frontmatter projects，零向量重建`；`L590` 英文模式混入中文 `分区`；`补抓缺失 PDF` 在主栏与移入弹窗内重复出现 | **P0/P1** |
| **FilterBar 与顶栏筛选条** | `src/uikit/filter-bar.ts`<br>`views/paperforge-base-view.ts` | 🔴 有缺陷 | 持久化搜索框 120ms 防抖不丢焦点、Backspace 删尾胶囊、底边垂直翻转 | ① **激活筛选胶囊直接泄漏原始枚举键**：`状态: needs_repair`、`状态: ocr_only`、`年份: 3y`（`L2363-2380`）；<br>② **`<780px` 窄屏隐藏 `Q1`/`1区`/`仅 PDF` 快捷芯片后，激活态完全隐身**（`L2351-2362` 刻意跳过它们不生成胶囊）；<br>③ 260px 弹窗只做垂直翻转、**无水平防裁切**（`<540px` 掉出左边界）；<br>④ 打开/关闭弹窗无焦点移入/归还与方向键导航；复选 UI 与后端单选 `lastOf` 语义打架 | **P0/P1** |
| **SidePeek 文献详情抽屉** | `src/uikit/side-peek.ts`<br>`views/paperforge-base-view.ts` | 🟡 待打磨 | 完整 `Tab/Shift+Tab` 焦点陷阱、`LayerStack` `Esc`、焦点归还、多 PDF 切换、异步摘要与研究记忆防竞态 | ① 行内 `panel.style.width = "440px"`（`side-peek.ts:135`）覆盖 CSS `min(460px, 92vw)` 导致窄视口横向溢出；<br>② 研究记忆加载失败 `.catch` 直接清空 DOM（`L7079-7082`），无报错与重试；<br>③ 缺 PDF 态抽屉头无「抓取原文 PDF」快捷动作；副标题/维度标签 `11–11.5px` | **P1** |
| **统一文献交互与右键菜单** | `views/paper-interactions.ts` | 🟡 待打磨 | 防 0 字节幽灵笔记安全打开、Obsidian `hover-link`、Apple HIG 6 态动态裁剪（隐藏不可用项、`<=3` 分组） | ① `L213` 用 `t("nav_close") === "关闭"` 判断语种且硬编码 5 条中英文文案未入 `i18n.ts`；<br>② 右键「归入项目」清空用户已有多选（`paperforge-base-view.ts:5696`）；<br>③ 复制 Key 缺 `.catch()` 兜底 | **P1/P2** |
| **VirtualList 虚拟列表** | `views/virtual-list.ts` | 🔴 有缺陷 | O(1) DOM 节点池复用、rAF 节流、`ResizeObserver`、异步代际守卫 | ① **远程分页拉取失败 `.catch(() => undefined)`（`L300-314`）导致卡在 `"…"` 且每次滚动触发无限重试风暴**，无报错与手动重试；<br>② 零 ARIA 列表语义，节点复用静默丢失键盘焦点；<br>③ Base 表格未复用它而另写了一套固定行高虚拟滚动 | **P1** |

---

## C. PDF、翻译与重构阅读器

| 组件 / 子面 | 源码位置 | 状态 | 目前做到什么程度 | 缺失 / 存在缺陷（精确行号） | 优先级 |
| :--- | :--- | :---: | :--- | :--- | :---: |
| **PDF 主阅读器（顶栏/缩放/批注/侧栏）** | `views/pdf-annotator.ts` | 🟡 待打磨 | 4 模式变形顶栏、双缓冲零闪烁缩放 + 左右并排双栏 `Ctrl+Wheel` 锚点联动、高倍瓦片 LRU、Apple Preview 分体高亮 + 二级标记栏、30 步撤销栈 + 6s 删批注 Undo、4 标签侧栏 | ① **全链路无 IME 组合键保护**（`L1737, 3217, 4961, 7140`），中文输入法回车误提交文本框/提前跳搜索；<br>② **高倍（`>=1.85x`）暗色瓦片直接传整页 XObject 归一化坐标到局部裁剪瓦片**（`L5509-5514`），导致图片区错位反色；<br>③ 窄分栏（`<=680/520px`）工具栏隐藏滚动条且无渐隐/溢出菜单，右侧按钮静默消失；JS/CSS 断点不一致；<br>④ 弹窗/下拉/灯箱关闭后未归还焦点，单键快捷键失效；`contentEl` 匿名 `keydown` 跨文献泄漏（`L3256`）；跨页边拖拽丢失 `mouseup`；<br>⑤ 暴露 `MCP`、`margin_fallback`、`OCR 图表` 等工程黑话；图表 Tab 在重构模式丢目标 ID；仅重构文献点 PDF Tab 无提示；`HoverEndSlot` 窄栏 5 按钮挤压且触屏不可见 | **P0/P1** |
| **实时翻译与并排对照引擎** | `views/pdf-live-translation.ts` | 🟡 待打磨 | Scheme A 纯内存直渲、`Alt` 透视原文、页锚定双向滚动同步、7 种翻译业务态确认条（含缓存不完整补全 Resume） | ① `.pf-trans-status-pill`（`L1096`）未绝对定位，在弹性容器底部撑开布局跳动，且报错时无关闭/重试按钮、失败后未回滚 `"translated"` 模式态；<br>② 译文 PDF 暗色模式未提取译文自身图像 XObject（直接借用英文原页坐标）；<br>③ PDF 工具栏内无「强制重译」触发入口；`openTransSettings` 顺序倒置；暴露 `PaperForge-trans 伴生组件` / `OCR 文本包` 术语 | **P1/P2** |
| **重构阅读器与暗房灯箱** | `views/reconstruct-reader.ts` | 🟡 待打磨 | 热 iframe 0ms 复用、首屏状态预注入防闪、暗色插图 `0.86` 柔化、`#0b0c0e` 暗房灯箱 60ms 预解码 + `LayerStack`/三重 `Esc` | ① **内联批注输入框 `Enter` 缺 IME 组合保护**（`L1069-1075`）；<br>② **暗房灯箱放大后因 flex center + `scale(2)` 导致左上角裁切不可滚动**（`styles.css:26381-26402`）；<br>③ 重构模式新建批注未入 Undo 栈且颜色硬编码黄色（`L1019, 1060`）；暗色系统主题下挂载忽略 PDF `paper` 选择（`pdf-annotator.ts:1177`）；关闭灯箱未归还焦点；空态暴露 `XML / HTML / OCR` | **P0/P1** |
| **PDF 快捷键表与页边排版** | `views/pdf-keymap.ts` | 🟡 待打磨 | 声明式单源 `PDF_KEYMAP_ENTRIES`，tooltip 与按键零漂移；页边卡片真实高度防重叠 | ① **`resolvePdfKeyAction`（`L326-383`）缺 IME 组合态守卫**；<br>② 未感知 `surfaceMode === "reconstruct"`，重构模式下 `Ctrl+F` / `j/k` 仍驱动隐藏 PDF 控件；<br>③ `h/u/n/d/w` 未限定 `shift: false` | **P0/P1** |
| **富文本批注渲染器** | `views/pdf-rich-render.ts` | 🔴 有缺陷 | SVG 危险标签/URI 消毒、Markdown/Mermaid/LaTeX 渲染与 JSDOM 降级 | ① **`compact: true` 屏蔽 `onOpenLightbox` 按钮（`L165, L205`）**，而侧栏批注卡和悬浮卡恰恰传了 `compact: true` + `onOpenLightbox`（导致 160px 截断后完全无法放大看全图）；<br>② 仅给首个 `.mermaid` 挂放大按钮；ARIA 标签仅写 `"SVG"`/`"Mermaid"` | **P1** |
| **Oklab 暗色护图引擎** | `views/pdf-dark-mode.ts` | ✅ 达标 | Oklab 色相保真反射 + 1D/32³ LUT + 整页摄影分类 + PDF.js CTM XObject 精确保真 | 未覆盖 `paintImageMaskXObject` (opcode 83)；建议加可选 `tileNormRect` 参数支撑高倍瓦片投影 | P2 |
| **PDF 划词与双语定位引擎** | `views/pdf-selection-engine.ts` | ✅ 达标 | 流式优先+去交错双栏、Zotero 距离命中、`Intl.Segmenter` 中文分词、引用归一化、中英双语标题弹性重定位 | `Intl.Segmenter` 不可用时中文双击仅选单字（可降级扩展至 4–6 字或标点边界） | P2 |

---

## D. Companion 伴读侧栏、行动球、Fetch、检索与全部弹窗

| 组件 / 子面 | 源码位置 | 状态 | 目前做到什么程度 | 缺失 / 存在缺陷（精确行号） | 优先级 |
| :--- | :--- | :---: | :--- | :--- | :---: |
| **Companion 伴读侧栏（4 模式 + 搜索）** | `views/dashboard.ts` | 🟡 待打磨 | 6 维研究记忆 + PDF 页码/图表 DeepLink、`HoverEndSlot`、`.pf-recovery-banner`、11 态深检状态机与 `AbortController`、与 Base 完全对齐的 6 态索引词表 | ① **版本历史模式在 260px 窄栏直接崩坏**（`styles.css:2981-3001` 强行 `flex-direction: row; width: 240px`）；<br>② **版本历史模式单击直接覆盖恢复零确认**（且 `isCurrent` 行仍显示恢复按钮，`L6602`）；<br>③ 异步竞态与重复 DOM：`_renderVersionMode`（`L6412`）回调重绘未清空容器会追加双份面板、`.catch` 不重绘；`relatedPapers`/`outline`/`figures` 缺 `_currentPaperKey` 守卫；<br>④ 浮动搜索抽屉未接入 `LayerStack`；图灯箱捕获 `Esc` 绕过 `LayerStack`；删批注无撤销；技术细节泄漏原始 `health.pdf_health` / `ver.source`；`role="tab"` 误用 `aria-pressed` | **P0/P1** |
| **Floating Orb（悬浮球 / 扇出 / Spotlight / 插引）** | `views/floating-orb.ts` | 🟡 待打磨 | 零静息动画单色光环、4 情境扇出、`Alt+K` Spotlight 检索 + `LayerStack` + 焦点归还 + 4 组快捷键 | ① **所有纯图标胶囊按钮（`_capBtn`, `L4327-4359`）缺失 `aria-label`**（翻译/库维护/阅读外观全部屏幕阅读器无名）；<br>② Spotlight 深检把 RPC 异常静默吞成「未找到匹配」（`L4042`）且结果缺 `<mark>` 高亮；<br>③ 「插入引用」弹窗（`L5007-5133`）无键盘上下选择、无 stale-RPC 守卫、无 `try/catch`；<br>④ 缺失 2 个 `i18n.ts` 键（`orb_tool_translate`、`orb_fetch_project_label`），英文模式硬编码 `"Chrome 机构"`（`L519`） | **P0/P1** |
| **Fetch 文献抓取抽屉** | `views/floating-orb.ts` | 🟡 待打磨 | 6 源模糊候选单点抓取、`.bib` 拖入、`遇拦截自动弹 Chrome` 开关、显式 `打开 Chrome` + `刷新`、置顶待解锁横幅、阻塞解锁后自动续抓、单篇 `重试`、`改词重搜`、可展开诊断、`打开 PDF` | ① 候选列表（`role="listbox"`）缺键盘上下/回车选择；<br>② `<textarea>` 与项目 `<select>` 缺 `aria-label`/`id-for` 关联；<br>③ Zotero 离线归档态（`localPdfPath` 存在但无 `resolvedKey`）未显示「打开本地 PDF」按钮；<br>④ `_computeQueuePopoverSignature` 漏掉 `ocrBatch` 子项 | **P1/P2** |
| **Activity Queue 活动队列弹窗** | `views/activity-popover.ts` | 🟡 待打磨 | 3 服务状态矩阵（同步/OCR/向量）、确定/不确定进度条、OCR 批次文献钻取、All/Alerts 活动日志 | ① **点击任意告警日志一律跳 `"ocr"` 设置页**（`L657-666`），即使源自同步或向量；<br>② 向量与 OCR 同时暂停时顶栏「继续」按钮（`L377-397`）用 `else if` 漏掉 OCR；<br>③ 缺单任务取消（Cancel）按钮；筛选按钮缺 `aria-pressed` | **P1/P2** |
| **Quick Switcher & 命令面板** | `views/quick-switcher.ts` | ✅ 达标 | 亚毫秒模糊+容错打分、`<mark>` 高亮、`>` 统一命令面板、本地化状态徽章、4 组打开快捷键 | 冷启动缓存未就绪时返回空列表显示 "No match found" 无加载态；`indexed_text_only` 文案用 `已解析`（与 Base `已 OCR` 略有差异） | P2 |
| **Citation Suggest (`[@`)** | `views/citation-suggest.ts` | ✅ 达标 | 严格非正文守卫（YAML/代码块/数学）、IME 保护、`Tab` 确认、500ms 首用加载态、自动吞右括号 | 匹配词无 `<mark>` 高亮；冷启动 daemon 失败静默关闭无降级提示 | P2 |
| **Evidence List 证据列表** | `views/evidence-list.ts` | ✅ 达标 | 关键词居中摘录窗口、`<mark>` 高亮、定位层级徽章、展开收起、键盘导航 + `Shift+Enter` 分屏 | `formatCollectedComparisonMarkdown`（`L389-392`）在英文模式硬编码中文表头；复制反馈未 `await clipboard.writeText` | P1/P2 |
| **Related Papers 关联文献星图** | `views/related-papers.ts` | 🟡 待打磨 | 放射状时间轴 SVG 星图防重叠、加载/报错重试/空态完整、桥接证据展开与分屏 | ① SVG 节点（`<g>`, `L557-568`）仅支持鼠标点击，**不可键盘聚焦/回车激活**；<br>② `L0`/`L0_unresolved` 原始枚举直接泄漏到徽章（`L812`）；<br>③ `dashboard.ts` 调用方缺 stale-RPC 守卫 | **P1** |
| **Research Record 研究记录弹窗** | `views/research-record.ts` | 🟡 待打磨 | 聚焦 2 必填项 + 折叠溯源、结构化 `<dl>` 替代 JSON、`Ctrl+Enter` 提交、`aria-live` | ① 无 `role="dialog"`/`aria-modal`、无焦点陷阱/归还、未接入 `LayerStack`、无 `onClose` 清理；<br>② 直吐原始 `error.message`（未过 `formatHumanError`）；标题显示原始 `record.id` | **P1** |
| **OCR 单篇诊断弹窗** | `views/ocr-diagnostic-modal.ts` | 🟡 待打磨 | 与 Base 磁盘校验 100% 同步、明确缺失产物原因、零费用本地修复主按钮 + 重新解析 OCR 兜底 | ① 加载失败直吐原始 `err.message`（`L217-225`）且无重试按钮；<br>② 缺 `_closed` 异步卸载守卫、缺焦点陷阱/归还；状态词 `解析完成/待解析` 与 Base 6 态词表略有出入 | **P1** |
| **核心弹窗组（Orphan / Confirm / IssueDraft / SetupWizard）** | `views/modals.ts` | 🟡 待打磨 | `Orphan`/`Confirm`/`IssueDraft` 具备完整 A11y（`aria-modal`、背景 `inert`、焦点陷阱/归还）；`IssueDraft` 纵深脱敏 | ① **`OrphanModal` 默认全选所有孤儿文献（`L54`）且单击直接执行 `library.prune` 无二次确认**；删除失败直接关闭弹窗不留原地重试；危险按钮误叠 `mod-cta`；<br>② `SetupWizardModal` 缺 `aria-modal`/焦点陷阱；`IssueDraft` 模板与脱敏标签含英文硬编码 | **P1** |
| **Vault 升级迁移弹窗** | `views/upgrade-modal.ts` | 🟡 待打磨 | 冰山渐进披露、代际防竞态、超时有界、大库安全退出移交、`ConfirmModal` 保护回滚 | ① **`_busy === true` 迁移进行中按 `Esc` 或点遮罩仍可关闭弹窗中断进度反馈**；<br>② `L1616` 回滚报错硬编码中文无英文分支；缺焦点陷阱/归还；部分后端清理原因未中文化 | **P1** |
| **版本历史恢复弹窗** | `views/version-restore-modal.ts` | 🟡 待打磨 | 行内二次确认条（免弹窗叠弹窗）、段落 Diff 视图、`formatHumanError` 翻译 | ① **「恢复最新解析版本」（`resetLive`, `L298-308`）破坏性覆写零确认**且无防连点禁用态；<br>② `versions` 空数组会抛出 `TypeError` 崩溃（`L157`）；<br>③ 侧栏版本列表是纯 `<div>` 不可键盘导航；缺焦点陷阱/归还 | **P1** |
| **首次欢迎弹窗** | `views/welcome-modal.ts` | 🟡 待打磨 | 克制首屏、显式隐私勾选门控主按钮、中英双语完整 | 无 `role="dialog"`/`aria-modal`、无焦点陷阱/初始聚焦/焦点归还；文案全硬编码未入 `i18n.ts` | **P1/P2** |

---

## E. 设置中心 V2.1、首次引导、存储浏览器与资产升级

| 组件 / 子面 | 源码位置 | 状态 | 目前做到什么程度 | 缺失 / 存在缺陷（精确行号） | 优先级 |
| :--- | :--- | :---: | :--- | :--- | :---: |
| **Settings V2.1 六标签设置中心** | `src/settings-v21-layout.ts`<br>`src/settings.ts` | 🟡 待打磨 | 扁平 6 标签 + 快捷筛选、SWR 指纹防闪烁与原位更新、OS 密钥链加密、WebVPN 3s 轮询 + 窗口聚焦自动刷新 | ① **Tab 3 冷启动 `native_pdf` 异步补入 `ocr_rs` 时出现双激活按钮 + 布局跳动**（`L2419-2467`）；<br>② **Tab 6 顶层压缩按钮与下方 Storage Explorer「优化检索数据库」重复**（且顶层无确认弹窗，`L4320-4375`）；<br>③ 主标签多处 L3 黑话与禁用词泄漏（`zotero.sqlite`、`PaperForge-ocr/embed/trans/fetch`、`pf-inbox`、`Base URL`、`一键安装/优化/配置`）；<br>④ 10 处 `applyReactionToSlot` 漏传 `isZh` 导致英文报错泄漏；密钥行无「清除/删除密钥」操作；测试连接未传输入框未保存新密钥；Tab 5 `window` 事件监听未及时解绑；顶部 `tablist` 缺方向键导航；降级横幅缺跳转/重试 CTA | **P1** |
| **首次极速引导与预览** | `src/settings.ts`<br>`views/domain-preview.ts`<br>`views/step3-gate.ts` | 🟡 待打磨 | 清晰 BYOK 边界、大库防误全导保护、实时目录/表格 A/B 预览、免费用户零阻断跳过 | ① **生产构建中首次同步完成后的落地引导卡（`setup-data-card`）不可达**（Express Setup 完结直接跳概览）；<br>② Embedding 预设与 API Key 链接在 `domain-preview.ts` 与 `settings-v21-layout.ts` 两处分叉（如 DashScope `v4` vs `v3`）；<br>③ 可选 Card 2 未配置时误用琥珀警告 `is-warn`；展开/切子标签触发整页 `display()` 冲掉未保存输入；`step3-gate.ts` 在 `src/` 为死代码 | **P1/P2** |
| **Storage Explorer 存储浏览器与回收站** | `views/storage-explorer.ts` | 🟡 待打磨 | 持久 DOM 骨架原位更新、`HoldToConfirm` + `ConfirmModal` 完善防误删、传输进度停靠栏含速度/ETA/取消、`VirtualList` 文件浏览 | ① `loadBrowse`（`L1062-1081`）与回收站展开（`L1352-1377`）**无加载态且静默吞错**（`catch {}`）；整体加载失败（`L2204`）无重试按钮；<br>② 回收站筛选 0 命中时渲染纯空白（缺空态与清除筛选）；<br>③ 顶部标签缺 `role="tablist"`/`aria-selected`；文案残留 `未 OCR`/`一键解析全部` | **P1/P2** |
| **Asset Upgrade 资产升级卡** | `views/asset-upgrade-card.ts` | 🟡 待打磨 | 零 Emoji 清晰多态卡片、按钮正确置于 `<summary>` 外、`role="progressbar"` | ① 超 20 条清单（`L329, L368`）静默截断，无 `+N 更多` 提示；<br>② 行内直曝 `error_class`/`error_code`/`error_msg`；不确定态直接隐藏进度条；混用 4 套按钮样式类 | **P1/P2** |

---

## F. 分波次清零执行计划（持续勾选更新）

> 目标：按 **P0 止血 → P1 体验与一致性质变 → P2 细节臻美** 三个波次逐项落地，每完成一项即在此勾选 `[x]` 并同步把上表对应组件翻绿为 `✅ 达标`。

### Wave 1 — P0 阻断级缺陷清零（14 项）
- [ ] **W1-01 · `LayerStack` 模态/搜索框 Esc 优先级修复**（`uikit/layer-stack.ts`, `main.ts:2585`）：前景 Obsidian Modal 与非空搜索框不再被捕获阶段 `Esc` 误劫持。
- [ ] **W1-02 · `ToastQueue` 可操作/危险提示持久与悬停暂停**（`uikit/toast.ts:55-96`）：带 `onUndo`/动作或 `danger` 提示严禁 5s 自动消失，增加悬停/聚焦暂停计时与 `role="alert"`。
- [ ] **W1-03 · 全阅读器 IME 组合键保护**（`pdf-keymap.ts:326`, `pdf-annotator.ts:1737/3217/4961/7140`, `reconstruct-reader.ts:1069`）：全链路补齐 `isComposing || keyCode === 229` 守卫。
- [ ] **W1-04 · PDF 高倍（`>=1.85x`）暗色瓦片 XObject 坐标投影修复**（`pdf-annotator.ts:5509`, `pdf-dark-mode.ts`）：按裁剪子视口投影归一化矩形，根治放大暗色图片错位反色。
- [ ] **W1-05 · FilterBar 激活胶囊清除原始枚举泄漏**（`paperforge-base-view.ts:2363-2380`）：`status` 与 `year`（`3y`/`5y`）走本地化词表映射。
- [ ] **W1-06 · 项目文件夹删除安全保护**（`paperforge-base-view.ts:2805, 3085`）：删除含子目录或文献的文件夹必须二次确认或提供持久 Undo，并修复父删子激活态残留（`L2828`）。
- [ ] **W1-07 · 项目文件树 & Zotero 树键盘无障碍与焦点保持**（`paperforge-base-view.ts:3483-3721`）：补齐 `role="tree"`/`treeitem`、方向键导航与重绘后焦点恢复。
- [ ] **W1-08 · 批量补抓 PDF 单篇容错、汇总与取消**（`paperforge-base-view.ts:3945-4044`）：单篇 `try/catch`、不中断整批、不遗留 60s 卡死 Toast、提供重试失败项与取消。
- [ ] **W1-09 · Base 工作台后端离线降级态与真/假空态分离**（`paperforge-base-view.ts:1521, 1794, 7310`, `i18n.ts:776`）：区分真为空库 / 筛选零命中 / 后端离线（Inline Retry Banner）。
- [ ] **W1-10 · Companion 版本历史 260px 窄栏适配 + 二次确认恢复**（`styles.css:2981`, `dashboard.ts:6602`）：窄栏改纵向堆叠、`isCurrent` 隐藏恢复、恢复操作加行内确认。
- [ ] **W1-11 · Floating Orb 纯图标胶囊按钮补全 `aria-label`**（`floating-orb.ts:4327-4359`）。
- [ ] **W1-12 · Theme Token 单源统一与重复块清理**（`styles.css:8-251 & 12905-13192`, `uikit/theme.ts`）：统一 `--pf-accent` 并删除重复主题块。
- [ ] **W1-13 · 补齐 `.pf-focus-ring:focus-visible` 与关键控件焦点环**（`styles.css`, `uikit/elevation.ts`）。
- [ ] **W1-14 · 解锁 `pdf-rich-render.ts` 紧凑批注卡灯箱放大按钮**（`pdf-rich-render.ts:165, 205`）。

### Wave 2 — P1 体验闭环、一致性与窄分栏治理（关键大类）
- [ ] **W2-01 · Base 表格 + 卡片 6 态动作全闭环**：补全状态胶囊点击、卡片视图键盘导航与「更多」按钮、修复 `<540px` 行内宽度裁切、修复 `_resolveColumns` 强插、修复 `.pf-org-card--projects` 拖拽高亮死选择器、`<780px` 隐藏芯片时保留激活筛选提示、弹窗水平防裁切与目录 CRUD 报错兜底。
- [ ] **W2-02 · 阅读器 & 翻译 & 重构体验闭环**：修复 `.pf-trans-status-pill` 定位与报错可关/可重试/回滚、译文自身 XObject 暗色保真、重构暗房灯箱缩放可滚动（防左上裁切）与 Undo/主题同步、窄分栏工具栏溢出菜单、`HoverEndSlot` 触屏/窄栏适配、弹窗关闭焦点恢复、重构模式屏蔽隐藏 PDF 快捷键。
- [ ] **W2-03 · Companion / Orb / Activity / Modals 闭环与安全**：修 Companion `_renderVersionMode` 重复 DOM 与 stale-RPC；Spotlight 深检区分报错与空态并加 `<mark>`；插入引用与 Fetch 候选加键盘导航；Activity 告警按来源模块路由 + 双暂停继续逻辑；OrphanModal 默认不预选+二次确认+失败保留现场；UpgradeModal `_busy` 禁 Esc；VersionRestoreModal `resetLive` 二次确认与空数组守卫；全弹窗统一 `PaperForgeModal` A11y 基类与 `formatHumanError`；RelatedPapers SVG 节点键盘可达 + 清除 `L0` 泄漏。
- [ ] **W2-04 · Settings V2.1 / Onboarding / Storage 治理**：修 Tab 3 `ocr_rs` 冷启动双激活、删 Tab 6 重复压缩按钮、补 10 处 `isZh` 传参、密钥行补清除操作、补降级横幅 CTA 与 WAI-ARIA Tabs 键盘导航、合并双份 Embedding 预设、补首次同步落地卡、补 `storage-explorer` 加载/报错重试与回收站空态、补 `VirtualList` 报错重试止损。
- [ ] **W2-05 · 全局无障碍与可读性大扫除**：统一 293 处 `<12px` 中文规则至 `>=12px`；统一 `body.pf-reduce-motion` 与 `prefers-reduced-motion` 覆盖全部根容器；全仓 L3 黑话与禁用词（`SQLite`/`MCP`/`Frontmatter`/`XML`/`PaperForge-*`/`一键...`）清零。

### Wave 3 — P2 细节臻美与代码瘦身
- [ ] **W3-01**：统一 93 处非三档散落圆角；给纯颜色状态点补形状/文字双编码；补全 `QuickSwitcher` 冷启动加载态、`CitationSuggest` `<mark>` 高亮、剪贴板失败兜底、PDF 视图内强制重译入口、离线本地 PDF 直开按钮；清理死代码（`step3-gate.ts`, `selectedTrashIds`, `progressPct`, `VersionEntry`）与统一 `getActiveLang()` 语种检测。
