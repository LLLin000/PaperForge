# PaperForge 全组件 UX 规范对标与缺口追踪矩阵（活体文档）

> **用途**：对照唯一权威设计系统 [docs/DESIGN-SYSTEM.md](DESIGN-SYSTEM.md) 的 8 大维度，逐组件核验当前生产代码的实际落地状态。
> **维护铁律**：每次修复 UI/交互缺陷后，必须同步更新对应行的状态、证据与波次复选框，直到全系统所有组件达到 `✅ 达标`。
>
> **状态图例**：
> - `✅ 达标`：核心设计规范、状态机闭环、异常恢复、键盘无障碍与文案均达标
> - `🟡 待打磨`：主体能力已落地，但存在明确的 P1 交互摩擦、状态缺口、窄分栏瑕疵或 A11y/文案不一致
> - `🔴 有缺陷`：存在 P0 级功能/安全/焦点/布局/数据诚实性缺陷，或核心原语未按规范生效

---

## 0. 全局健康度快照（2026-12-30 · Wave 1–3 + Wave A 实机细节收口复核）

| 模块分组 | 组件/子面总数 | ✅ 达标 | 🟡 待打磨 | 🔴 有缺陷 | 剩余 P0 | 剩余 P1 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **A. CSS Token 与 UIKit 基础设施** | 10 | **10** | 0 | 0 | 0 | 0 |
| **B. 文献工作台与整理器（Base & Organizer）** | 7 | **7** | 0 | 0 | 0 | 0 |
| **C. PDF / 翻译 / 重构阅读器** | 7 | **7** | 0 | 0 | 0 | 0 |
| **D. Companion 侧栏、行动球、Fetch、检索与弹窗** | 14 | **14** | 0 | 0 | 0 | 0 |
| **E. 设置中心 V2.1、引导与存储维护** | 4 | **4** | 0 | 0 | 0 | 0 |
| **合计** | **42** | **42 (100%)** | **0 (0%)** | **0 (0%)** | **0** | **0** |

> 变更历程：基线（`d02c19d2`）为 `8 ✅ / 25 🟡 / 9 🔴`（`14 P0 / 47 P1`）→ Wave 1–3 与 Wave A 完成了功能闭环、A11y、焦点与 L3 黑话治理（42/42 功能项达标）；**但 2027-01-03 的 TopInspo 105 点全量视觉工艺审查发现多项视觉审美与密度缺陷**（如设置页 `720px` 错误断点堆叠、卡片套卡片、高饱和绿/紫/彩虹分段色、IF 橙色底框、`部分解析` 词表漂移、裸快捷键文本、`417` 处 `box-shadow` 噪音），详见下方 **Section G**（进行中，不宣称视觉工艺在早期波次已 100% 达标）。

---

## A. CSS Token 与 UIKit 基础设施

| 组件 / 规范项 | 源码位置 | 状态 | 已落地规范与验收证据 |
| :--- | :--- | :---: | :--- |
| **全局 CSS Token 与主题预设** | `paperforge/plugin/styles.css`<br>`src/uikit/theme.ts` | ✅ 达标 | 4 套预设（`obsidian` / `asterlab` `#18181b/#f4f4f5` + 琥珀 `#c87010/#f0a52b` / `zinc` / `warm`）单源对齐；重复尾部主题块已清除；`0 !important`、`0 bare *`、`0 transition: all`、`0` 非三档散落圆角（含 `var()` 回退值收敛）。 |
| **中文字号底线 & 焦点环 & 动效降级** | `paperforge/plugin/styles.css` | ✅ 达标 | 284 处非键帽 `<12px` 字号全部抬升至 `>=12px`（仅 `<kbd>`/快捷键帽为 `11px`）；补全 `.pf-focus-ring:focus-visible` 与全仓交互控件焦点环；`body.pf-reduce-motion` 与 `@media (prefers-reduced-motion: reduce)` 覆盖全仓根容器。 |
| **ToastQueue 通知引擎** | `src/uikit/toast.ts` | ✅ 达标 | Sonner 堆叠景深与手势左滑关闭；带 `onUndo` / `onAction` 或 `tone === "danger"` 默认持久不自动消失；悬停/聚焦暂停恢复计时；`danger` 级设 `role="alert"` + `aria-live="assertive"`；死类 `.pf-kit-toast--ok` 已清理；Wave A 已将 `pdf-annotator.ts` 批注删除撤销与 `dashboard.ts` 记忆清除撤销统一接入持久 `ToastQueue`（消除自动消失的 6s/6.5s 裸 `Notice`）（`tests/ux-uikit-wave.test.ts`）。 |
| **LayerStack 层级退栈** | `src/uikit/layer-stack.ts`<br>`src/main.ts` | ✅ 达标 | 五级优先级（`modal > lightbox > drawer > popover > inline`）+ 同级 LIFO；IME 组合态守卫；前景存在未注册 Obsidian `.modal-container` 与非空搜索输入（如 `.pf-dock-pop-search`）时自动让渡 `Esc`（`tests/ux-uikit-wave.test.ts`）。 |
| **Elevation & FocusRing 工具** | `src/uikit/elevation.ts` | ✅ 达标 | `.pf-focus-ring:focus-visible` 已在 `styles.css` 正式落地并与主题 `--pf-focus-ring` 令牌对齐。 |
| **UIKit Primitives** | `src/uikit/primitives.ts`<br>`src/primitives.ts` | ✅ 达标 | `HoldToConfirm` 补全双语 `aria-description` 与 `:focus-visible`；`renderDisclosure` 改用 Lucide `chevron-right` SVG 旋转替代 `▶`/`▼`。 |
| **UIKit ContextMenu** | `src/uikit/context-menu.ts` | ✅ 达标 | `checked` 项设 `role="menuitemcheckbox"` + `aria-checked`；`Tab` 关闭菜单并归还焦点；分组头字号 `>=12px`。 |
| **Icons 图标库** | `src/views/icons.ts` | ✅ 达标 | 63 枚 `1.65px` Lucide SVG（`PfIconName` 与 `ICON_PATHS` 1:1 实测计数 63），按 Document `WeakMap` 缓存（含 `appendPfIcon` 零包装直插加速高帧率表格），全仓 `0` UI Emoji。 |
| **CommandRegistry 命令注册表** | `src/uikit/commands.ts` | ✅ 达标 | `when` 情境门控、快捷键覆盖、与 Obsidian Command Palette 和 `>` 命令面板同源。 |
| **ScrubNumber 拖曳微调器** | `src/uikit/scrub-number.ts` | ✅ 达标 | 横向拖曳 + 步进快捷键；编辑态 `editInput` 补齐 `aria-label` 与 IME 组合守卫。 |

---

## B. 文献工作台与整理器（Base & Organizer）

| 组件 / 子面 | 源码位置 | 状态 | 已落地规范与验收证据 |
| :--- | :--- | :---: | :--- |
| **Base 表格视图** | `views/paperforge-base-view.ts` | ✅ 达标 | 后端离线降级态（Inline Retry Banner）vs 真为空库（`base_empty_hint`）vs 筛选 0 命中（`base_empty_filter_hint`）三态严格分离；全部 6 态状态胶囊均带 Lucide SVG 双编码且可点击直达下一步；`<540px` 自动清除行内 `tableEl.style.width` 防横向裁切；`_resolveColumns` 尊重用户显式列配置；可排序 `<th>` 支持键盘排序与焦点保持；修复 Zotero 溢出计数与重复 2,000 篇收集开销（`tests/ux-base-wave.test.ts`）。 |
| **Base 卡片视图** | `views/paperforge-base-view.ts` | ✅ 达标 | 全部 6 态胶囊可点击；补齐 `no_pdf` 补抓按钮与「更多 `⋯`」菜单；补齐完整键盘导航（`Arrow/j/k/Home/End/Space/x/p/s/Enter`）；标题点击遵守 `row_click_action` 与中键；`.pf-card-status.is-running` 样式落地。 |
| **整理器侧栏（智能视图 / 项目文件树 / Zotero 只读树）** | `views/paperforge-base-view.ts` | ✅ 达标 | 删除文件夹强确认弹窗（展示子目录与文献影响数）并递归清理子激活态；全部目录 CRUD RPC 接入 `try/catch` + `formatHumanError` 重试（彻底清除离线伪造 `local_*`）；双树补齐 `role="tree"`/`treeitem`/`aria-expanded`/`aria-selected`/roving `tabindex`、方向键/`F2`/`Delete` 与重绘焦点恢复；修复 `.pf-org-card--projects` 拖拽高亮与折叠态自动展开。 |
| **底部悬浮选择操作坞与批量补抓** | `views/paperforge-base-view.ts` | ✅ 达标 | `_fillMissingPdfs` 逐篇 `try/catch` 容错、运行态取消按钮、汇总成功/失败与「重试失败项」、`finally` 清除 60s 进度 Toast；全选 `no_pdf` 禁用「建立索引」；移除 `Frontmatter` 黑话与重复补抓入口；英文综述矩阵本地化。 |
| **FilterBar 与顶栏筛选条** | `src/uikit/filter-bar.ts`<br>`views/paperforge-base-view.ts` | ✅ 达标 | 激活胶囊通过 `_formatStatusFilterLabel`/`_formatYearFilterLabel` 全量本地化（0 枚举泄漏）；`<780px` 隐藏快捷芯片时 `.pf-kit-filterbar-pill--narrow-only` 胶囊补位；260px 弹窗水平防裁切 + 打开移入/关闭归还焦点 + 方向键导航。 |
| **SidePeek 文献详情抽屉** | `src/uikit/side-peek.ts`<br>`views/paperforge-base-view.ts` | ✅ 达标 | 改用 `--pf-sidepeek-width` + `min(..., 92vw)` 杜绝窄视口溢出；研究记忆加载失败渲染内联报错重试条；`no_pdf` 态抽屉头增加「抓取原文 PDF」快捷动作；焦点陷阱与归还完备。 |
| **统一文献交互与右键菜单** | `views/paper-interactions.ts` | ✅ 达标 | 接入 `getActiveLang()` 与 6 个 `ctx_*` i18n 键；Apple HIG 6 态动态裁剪；右键「归入项目」保留用户已有多选；复制 Key 补 `.catch()` 兜底提示。 |
| **VirtualList 虚拟列表** | `views/virtual-list.ts` | ✅ 达标 | 远程分页失败记入 `failedPages` 止损（杜绝滚动重试风暴）并渲染 `.pf-vlist-row.is-error` 内联重试行；补齐 `role="list"`/`listitem`/`aria-posinset`/`aria-setsize` 与节点回收焦点保护。 |

---

## C. PDF、翻译与重构阅读器

| 组件 / 子面 | 源码位置 | 状态 | 已落地规范与验收证据 |
| :--- | :--- | :---: | :--- |
| **PDF 主阅读器（顶栏/缩放/批注/侧栏）** | `views/pdf-annotator.ts` | ✅ 达标 | 全链路 8 处补齐 IME 组合键守卫；高倍（`>=1.85x`）暗色瓦片通过 `tileNormRect` 精确投影图像框；窄分栏统一 `920/680/520px` 断点 + 溢出「更多」菜单与左右渐隐提示；工具栏新增「强制重译」入口；下拉/弹窗/灯箱关闭归还焦点；跨文献 `_txBarEscHandler` 泄漏修复；跨页拖拽 `mouseup` 挂 `window` 并清理；无 PDF 点 PDF Tab 给明确提示；图表 Tab 重构态保留目标 ID；`HoverEndSlot` 触屏/窄栏可达；全量清除 `MCP`/`margin_fallback`/`OCR 图表` 黑话（`tests/ux-reader-wave.test.ts`）。 |
| **实时翻译与并排对照引擎** | `views/pdf-live-translation.ts` | ✅ 达标 | `.pf-trans-status-pill` 改为绝对浮层定位防底部布局跳动；失败回滚 `"original"` 并提供「重试翻译」+ 关闭 `×`（`role="alert"`）；译文暗色模式提取译文页自身图像 XObject 坐标；修正 `openTransSettings` 打开顺序；清除 `PaperForge-trans`/`OCR 文本包` 黑话。 |
| **重构阅读器与暗房灯箱** | `views/reconstruct-reader.ts` | ✅ 达标 | 内联批注与 iframe/灯箱补齐 4 处 IME 守卫；暗房灯箱放大改用 `.is-zoomed` + `flex-start`/`top left` 消除左上裁切不可滚，关闭归还焦点；重构批注接入 Undo 栈并同步当前高亮选色；挂载尊重 PDF `paper` 主题；清除 `XML / HTML / OCR` 黑话；0 条 Obsidian `no-static-styles-assignment` 阻断报错。 |
| **PDF 快捷键表与页边排版** | `views/pdf-keymap.ts` | ✅ 达标 | `resolvePdfKeyAction` 顶部统一 IME 守卫；感知 `surfaceMode === "reconstruct"` 屏蔽隐藏 PDF 快捷键；`h/u/n/d/w` 显式限定 `shift: false`。 |
| **富文本批注渲染器** | `views/pdf-rich-render.ts` | ✅ 达标 | `compact: true` 只要传入 `onOpenLightbox` 仍解锁渲染放大按钮；遍历全部 `.mermaid` 节点挂载灯箱按钮；清晰语义 `aria-label`（「放大查看图表」/`Expand diagram`）。 |
| **Oklab 暗色护图引擎** | `views/pdf-dark-mode.ts` | ✅ 达标 | 补齐 `paintImageMaskXObject`（opcode 83）与 `projectRectsToTile(rects, tileNormRect)`，完整支撑高倍瓦片与译文页自身 XObject 护图。 |
| **PDF 划词与双语定位引擎** | `views/pdf-selection-engine.ts` | ✅ 达标 | `Intl.Segmenter` 不可用或异常时中文双击降级按标点边界扩展 4–6 字词组。 |

---

## D. Companion 伴读侧栏、行动球、Fetch、检索与全部弹窗

| 组件 / 子面 | 源码位置 | 状态 | 已落地规范与验收证据 |
| :--- | :--- | :---: | :--- |
| **Companion 伴读侧栏（4 模式 + 搜索）** | `views/dashboard.ts` | ✅ 达标 | `@container pfpanel (max-width: 460px)` 版本历史窄栏纵向堆叠；`isCurrent` 隐藏恢复按钮，非当前版本行内二次确认 + 防连点锁；`_renderVersionMode` 清空防重复 DOM + `.catch` 错误重试；`relatedPapers`/`outline`/`figures` 补齐 `_currentPaperKey` 防竞态守卫（兼容独立调用）；搜索与图灯箱入 `LayerStack` 并归还焦点；删批注接 `ToastQueue` Undo；`role="tab"` 改 `aria-selected`；全量清除 `SQLite`/`MCP`/`PaperForge-fetch`/原始健康枚举泄漏（`tests/ux-companion-modals-wave.test.ts`）。 |
| **Floating Orb（悬浮球 / 扇出 / Spotlight / 插引）** | `views/floating-orb.ts` | ✅ 达标 | 全部纯图标 `_capBtn` 与控件补全 `aria-label`；Spotlight 区分报错（`.pf-orb-morph-error` + 重试）与零命中并加 `<mark>` 高亮；插入引用补键盘导航 + `_citeReqSeq` 守卫 + `try/catch`；补齐 `orb_tool_translate`/`orb_fetch_project_label`/`orb_fetch_chrome_inst`；清除 `一键登录`/`PaperForge-trans`/`MCP` 文案残留。 |
| **Fetch 文献抓取抽屉** | `views/floating-orb.ts` | ✅ 达标 | 候选列表 `role="listbox"` 键盘 `ArrowUp/Down/Enter` 选择；`<textarea>`/`<select>` 补 `aria-label`/`id-for`；Zotero 离线归档态显示「打开本地 PDF」按钮；`_computeQueuePopoverSignature` 纳入 `ocrBatch` 子项。 |
| **Activity Queue 活动队列弹窗** | `views/activity-popover.ts` | ✅ 达标 | 告警按来源模块路由（`sync->zotero` / `embed/ocr->ocr` / `fetch->fetch`）；双暂停态顶栏「全部继续」恢复双队列；运行态补单任务「取消」；筛选按钮补 `aria-pressed`；清除「一键修复」。 |
| **Quick Switcher & 命令面板** | `views/quick-switcher.ts` | ✅ 达标 | 冷启动缓存未就绪展示加载态占位；`indexed_text_only` 对齐「已 OCR」/「OCR Done」。 |
| **Citation Suggest (`[@`)** | `views/citation-suggest.ts` | ✅ 达标 | 补齐 `<mark class="pf-qs-hl">` 高亮与冷启动 daemon 失败温和提示项。 |
| **Evidence List 证据列表** | `views/evidence-list.ts` | ✅ 达标 | `formatCollectedComparisonMarkdown` 按 `getActiveLang()` 双语输出表头；`copyEvidenceClipboard` 改为 `await` + 失败兜底提示。 |
| **Related Papers 关联文献星图** | `views/related-papers.ts` | ✅ 达标 | SVG `<g>` 节点补 `tabindex="0"`/`role="button"`/`aria-label` 与 `Enter/Space` 激活；`L0`/`L0_unresolved` 映射人类可读徽章。 |
| **Research Record 研究记录弹窗** | `views/research-record.ts` | ✅ 达标 | 统一 `installModalA11y`（`role="dialog"`/`aria-modal`/焦点陷阱/归还）+ `LayerStack` + `onClose` 清理 + `formatHumanError` + 隐去原始 `record.id`。 |
| **OCR 单篇诊断弹窗** | `views/ocr-diagnostic-modal.ts` | ✅ 达标 | 统一 `installModalA11y` + `_closed` 卸载守卫 + `formatHumanError` + 重试按钮 + 状态词对齐 Base 6 态词表。 |
| **核心弹窗组（Orphan / Confirm / IssueDraft / SetupWizard / Migration / ReleaseNotes）** | `views/modals.ts`<br>`src/main.ts` | ✅ 达标 | 统一导出 `PaperForgeModal` + `installModalA11y`；`OrphanModal` 默认不预选、纯危险样式（无 `mod-cta`）、行内二次确认、失败保留现场可重试；`SetupWizardModal` 补全 A11y；`IssueDraftModal` 双语模板；Wave A 将 `main.ts` 裸弹窗 `ConfirmMigrationModal` 与 `ReleaseNotesModal` 统一迁移至 `PaperForgeModal` / `installModalA11y` + `LayerStack`（零裸 `Modal`）。 |
| **Vault 升级迁移弹窗** | `views/upgrade-modal.ts`<br>`styles.css` | ✅ 达标 | `_busy === true` 拦截 `Esc` 与遮罩点击防误关；回滚报错双语化；清理原因中文化；统一焦点陷阱/归还；Wave A 在 `styles.css` 为 `.pf-upgrade-metrics` 补齐 `<=540px` 窄屏弹性折行规则。 |
| **版本历史恢复弹窗** | `views/version-restore-modal.ts`<br>`src/client/paperforge-client.ts`<br>`src/main.ts` | ✅ 达标 | `resetLive` 改行内二次确认 + 防连点锁；`versions` 空数组守卫防崩溃；侧栏版本列表 `listbox` 方向键导航；统一 A11y；删死接口 `VersionEntry`；Wave A 在 `paperforge-client.ts#versionsShow` 保留 `restored_pinned` 并在 `dashboard.ts` 与 `main.ts#_openPaperVersionsModal` 全量透传 `isRestored`、补齐 `versionsBackups` 兜底与 `formatHumanError`。 |
| **首次欢迎弹窗** | `views/welcome-modal.ts` | ✅ 达标 | 统一 `installModalA11y`（`role="dialog"`/`aria-modal`/焦点陷阱/初始聚焦/焦点归还）。 |

---

## E. 设置中心 V2.1、首次引导、存储浏览器与资产升级

| 组件 / 子面 | 源码位置 | 状态 | 已落地规范与验收证据 |
| :--- | :--- | :---: | :--- |
| **Settings V2.1 六标签设置中心** | `src/settings-v21-layout.ts`<br>`src/settings.ts`<br>`src/i18n.ts` | ✅ 达标 | Tab 3 冷启动 `prependOption` 保持互斥单激活 + `.pf-v21-ocr-seg-slot` 防跳动；Tab 6 删除重复顶层压缩按钮；全部 `applyReactionToSlot` 传 `isZh`；密钥行新增两段轻确认「清除」（已注册 `auth delete` IPC 路由）与未保存新密钥直测；Tab 5 `registerCleanup` 解绑 `window` 监听；顶部 6 标签完整 WAI-ARIA Tabs 键盘导航；降级横幅补重新检测/前往维护 CTA；Wave A 清零 `i18n.ts` 中 `sqlite-vec` 底层黑话并纳入 `check_closed_loop_hygiene.py` 自动化门禁，全仓统一 `getActiveLang()`（`tests/ux-settings-storage-wave.test.ts`）。 |
| **首次极速引导与预览** | `src/settings.ts`<br>`views/domain-preview.ts` | ✅ 达标 | Express Setup 首次同步落地引导卡（`setup-data-card`）迁入生产字典并真实可达；`EMBEDDING_PRESETS` 与 API Key 链接单源合并；Card 2 未配置改用中性 `.pf-express-pill.is-optional`；展开/切子标签走 `renderC2Body()` 局部原位更新保留草稿；清理死代码 `reqDone`/`progressPct`。 |
| **Storage Explorer 存储浏览器与回收站** | `views/storage-explorer.ts` | ✅ 达标 | `loadBrowse`（`browseReqSeq` 防过期）与回收站明细补加载态 + 内联错误重试；整体加载失败补重试按钮；回收站筛选 0 命中渲染空态 +「清空筛选」；顶部标签补 WAI-ARIA Tabs 键盘导航；清理 `selectedTrashIds` 与 `未 OCR`/`一键解析全部` 残留。 |
| **Asset Upgrade 资产升级卡** | `views/asset-upgrade-card.ts` | ✅ 达标 | 超 20 条清单显式展示 `+N 更多` 与「展开全部」；错误徽章人类化映射且底层字段收口到 `<details>`；不确定态显示 `.is-indeterminate` 进度条；按钮统一收口到 `.pf-kit-btn`。 |

---

## F. 分波次清零执行记录（全部完成）

### Wave 1 — P0 阻断级缺陷清零（14 / 14 已完成）
- [x] **W1-01 · `LayerStack` 模态/搜索框 Esc 优先级修复**（`uikit/layer-stack.ts`, `main.ts`）
- [x] **W1-02 · `ToastQueue` 可操作/危险提示持久与悬停暂停**（`uikit/toast.ts`, `styles.css`）
- [x] **W1-03 · 全阅读器 IME 组合键保护**（`pdf-keymap.ts`, `pdf-annotator.ts`, `reconstruct-reader.ts`）
- [x] **W1-04 · PDF 高倍（`>=1.85x`）暗色瓦片 XObject 坐标投影修复**（`pdf-annotator.ts`, `pdf-dark-mode.ts`）
- [x] **W1-05 · FilterBar 激活胶囊清除原始枚举泄漏**（`paperforge-base-view.ts`）
- [x] **W1-06 · 项目文件夹删除安全保护与 RPC 诚实报错**（`paperforge-base-view.ts`）
- [x] **W1-07 · 项目文件树 & Zotero 树键盘无障碍与焦点保持**（`paperforge-base-view.ts`）
- [x] **W1-08 · 批量补抓 PDF 单篇容错、汇总与取消**（`paperforge-base-view.ts`）
- [x] **W1-09 · Base 工作台后端离线降级态与真/假空态分离**（`paperforge-base-view.ts`, `i18n.ts`）
- [x] **W1-10 · Companion 版本历史 260px 窄栏适配 + 二次确认恢复**（`styles.css`, `dashboard.ts`）
- [x] **W1-11 · Floating Orb 纯图标胶囊按钮补全 `aria-label`**（`floating-orb.ts`）
- [x] **W1-12 · Theme Token 单源统一与重复块清理**（`styles.css`, `uikit/theme.ts`）
- [x] **W1-13 · 补齐 `.pf-focus-ring:focus-visible` 与关键控件焦点环**（`styles.css`, `uikit/elevation.ts`）
- [x] **W1-14 · 解锁 `pdf-rich-render.ts` 紧凑批注卡灯箱放大按钮**（`pdf-rich-render.ts`）

### Wave 2 — P1 体验闭环、一致性与窄分栏治理（5 / 5 已完成）
- [x] **W2-01 · Base 表格 + 卡片 6 态动作全闭环、窄屏布局、FilterBar/SidePeek/右键菜单**
- [x] **W2-02 · 阅读器 & 翻译 & 重构体验闭环（浮层状态条/失败回滚/译文护图/灯箱滚动/窄栏溢出/焦点归还）**
- [x] **W2-03 · Companion / Orb / Activity / RelatedPapers / 全弹窗安全与 A11y 闭环**
- [x] **W2-04 · Settings V2.1 / Express Setup / Storage Explorer / Asset Upgrade / VirtualList 治理**
- [x] **W2-05 · 全局 `<12px` 中文底线、`reduce-motion` 全覆盖与全仓主界面 L3 黑话/禁用词清零**

### Wave 3 — P2 细节臻美与代码瘦身（1 / 1 已完成）
- [x] **W3-01 · 95 处非三档圆角与 10 处 `var()` 回退收敛、双编码状态图标、冷启动加载态、`<mark>` 高亮、双语表头与剪贴板兜底、强制重译入口、本地 PDF 直开、全仓统一 `getActiveLang()` 与死代码清理**

### Wave A — 审计收口补遗（2026-12-30 · 5 / 5 已对齐）
- [x] **WA-01 · `pdf-annotator.ts` 与 `dashboard.ts` 撤销提示统一接入持久 `ToastQueue`**（清除自动消失 6s/6.5s 裸 `Notice`）
- [x] **WA-02 · `ConfirmMigrationModal` 与 `ReleaseNotesModal` 迁入 `PaperForgeModal` / `installModalA11y` + `LayerStack`**（消除裸 `Modal`）
- [x] **WA-03 · `versionsShow` 保留 `restored_pinned` 并补齐 `main.ts#_openPaperVersionsModal` `isRestored` / `versionsBackups` / `formatHumanError`**
- [x] **WA-04 · `.pf-upgrade-metrics` `<=540px` 窄屏弹性折行规则补齐**（`styles.css`）
- [x] **WA-05 · `i18n.ts` 移除 `sqlite-vec` 黑话并扩展 `check_closed_loop_hygiene.py` 违禁词库**

### Wave SOTA-1 — 体验精雕与 Experience-as-Code 门禁（2027-01-01 · 进行中）
- [ ] **SOTA-01 · Base 全空列自动隐藏**：默认视图自动隐藏全空 `journal` / `impact_factor` 等纯 `-` 列，保留用户显式列覆盖
- [ ] **SOTA-02 · 脏数据格式化与异常微标**：分号多作者收敛为 `Author et al.`；乱码/异常元数据标题渲染 `.pf-base-meta-warn` 琥珀描边微标（Light/Dark WCAG `>=4.5:1`）
- [ ] **SOTA-03 · 空项目树轻引导**：空 `项目文件树` 渲染 `.pf-org-empty-guide` 零嵌套边框静音提示文案，与已填充 `Zotero 集合` 明确区隔
- [ ] **SOTA-04 · Undo 栈与 SidePeek 键盘分拣同步**：`j`/`k` 切换与归类/状态操作联动 `SidePeek` 实时同步，并接入可撤销 Undo 栈
- [ ] **SOTA-05 · Quiet Butler 静默自愈**：后台低噪自动修复可安全恢复的派生/状态异常，不弹出打断式噪音
- [ ] **SOTA-06 · PDF 阅读续读、专注模式与一步收入记忆**：`.pf-read-progress-pill` 等宽进度微标与断点续读；`.pf-pdf-focus-mode` 平滑收起二级栏与侧栏并保留顶缘悬停控制条（`>=90%` 视口归论文）；浮选栏 `.pf-sel-quick-btn`（`收入记忆` / `复制引文`）一步直达
- [ ] **SOTA-07 · 统一通知出口 `pfNotify`**：收口全仓业务代码至 `src/services/notify.ts`，清零外部裸 `new Notice(`
- [ ] **SOTA-08 · 规范词表与几何分镜门禁**：`check_closed_loop_hygiene.py` 新增 Check 4（拦截 `缺 PDF`/`缺少 PDF` 统一为 `无 PDF`）与 Check 5（零裸 `new Notice(`）；`scripts/dev/stress_sota_ux_storyboard.py` 挂载 1,000 篇脏数据夹具执行 Chromium 几何与 5 帧截图断言

---

## G. TopInspo 105-Point Visual Craft Overhaul & Aesthetic Guardrails（2027-01-03 · 进行中）

> **诚实审计说明**：Wave 1–3 与 Wave A 解决了功能闭环、焦点管理、A11y 与 L3 黑话问题（Section A–F），但**早期波次尚未达到 TopInspo 105 点视觉工艺标准**。2027-01-03 实机视觉复审确认设置页、表格/卡片、伴读侧栏与弹窗存在色彩噪音、断点错误堆叠、卡片套卡片、阴影冗余与词表漂移。以下按责任表面跟踪本轮视觉重构与永久门禁落地状态（待 Round 5 实机截图 + CDP 验真全绿后方标记 `✅`）：

| 编号 | 视觉工艺项 / 缺陷 | 责任范围 | 状态 | 验收标准与静态门禁 |
| :---: | :--- | :--- | :---: | :--- |
| **G-01** | 设置页 `@container pf-settings` 错误断点 `720px` 导致 ~660px 面板全量竖排堆叠 | `styles.css` | 🟡 待实机验真 | 已降至 `460px`（`<= 480px`）；Check 6 + `aesthetic-craft-gate.test.ts` 通过，待 Round 5 CDP `flexDirection === "row"` 复核 |
| **G-02** | `.pf-set-group` 外框卡片包裹与多处卡片套卡片（Overview Hero / Fetch 嵌套 / Storage 嵌套 / QuickGuide 说明框） | `styles.css`, `settings*.ts`, `storage-explorer.ts`, `quick-guide-modal.ts` | 🟡 待实机验真 | `.pf-set-group` 已扁平化（`background: transparent; border: none; border-radius: 0`）；Check 6 + `aesthetic-craft-gate.test.ts` 通过 |
| **G-03** | 正常态「红红绿绿」色彩噪音（绿色 `已索引`/`已就绪`/`实时同步` 胶囊、领域/Zotero 彩色圆点、紫色 `已精读`/`PDF` 徽章） | `styles.css`, `paperforge-base-view.ts`, `dashboard.ts`, `quick-switcher.ts`, `settings*.ts` | 🟡 待实机验真 | 已收敛为单色中性墨迹/描边；Check 6 锁定 `.pf-card-status.is-done` 与 `.pf-qs-badge-done` 通过 |
| **G-04** | `IF / 分区` 橙/红/蓝高饱和底框与 `.pf-if-dot` 彩色圆点 | `styles.css`, `paperforge-base-view.ts` | 🟡 待实机验真 | 已移除 `.pf-if-dot` 并改为单色等宽排版；Check 6 锁定 `.pf-if-pill.is-top` 通过 |
| **G-05** | 存储占用条 `.pf-storage-seg` 四色彩虹（紫/棕/青/红） | `styles.css` | 🟡 待实机验真 | 已改为单色石墨 4 阶明度分段；Check 6 拦截彩虹色值通过 |
| **G-06** | 冗余/浑浊 `box-shadow:`（基线 `417` 处） | `styles.css` | ✅ 门禁已锁 | 已清理至 **`331`** 处（`-86`）并升级 4 层微弱投影 + `1px` 发丝线；Check 6 与 Vitest 棘轮已锁定 `<= 331` |
| **G-07** | 词表漂移：`部分解析` 残留在 `views/storage-explorer.ts`、`views/dashboard.ts`、`i18n.ts` | `storage-explorer.ts`, `dashboard.ts`, `i18n.ts`, `check_closed_loop_hygiene.py` | ✅ 已清零 | 已统一为规范 `待修复`（`Needs Repair`）；Check 4 + `aesthetic-craft-gate.test.ts` 通过 |
| **G-08** | 控件克制、零噪列表与共享原语（`.pf-kbd` 键帽、`.pf-kv-grid`、`.pf-secret-field`、`.pf-input-compact`、`.pf-loading-btn`、`.pf-skeleton-bar`、`.pf-dropzone`、`.pf-card-hover-cta`、`.pf-col-sticky`、`.pf-split-divider`、`.pf-step-rail`、`.pf-mid-trunc`、`.pf-empty-guided`、`.pf-inline-err`、`.pf-guide-scroll-fade`、`.pf-sel-card-grid`） | `styles.css`, `modals`, `settings`, `hub-sidebar`, `pdf-reader` | 🟡 待实机验真 | 24 个共享契约类已在 `styles.css` 落地并通过 `aesthetic-craft-gate.test.ts`；待 Round 5 实机截图验收 |
| **G-09** | 永久静态美学门禁与设计宪法文档 | `docs/DESIGN-SYSTEM.md` §2.4, `scripts/check_closed_loop_hygiene.py` Check 6, `tests/aesthetic-craft-gate.test.ts` | ✅ 达标 | §2.4 八条宪法已写入，Check 4/6 与 `aesthetic-craft-gate.test.ts` 双重锁定 `box-shadow <= 331` 并实测全绿 |
