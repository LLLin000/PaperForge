# PaperForge 视觉与交互设计系统（唯一权威文档）

> **Single Source of Truth（SSOT）**：本文件取代原分散的 `paperforge/plugin/DESIGN.md`、`docs/OBSIDIAN-UI-AND-BASE-DESIGN.md` 与历史 `docs/ux-contract.md`，是 PaperForge Obsidian 插件全部视觉 Token、几何语言、组件契约、状态机闭环、异步交互、报错反馈、无障碍与自动化门禁的**唯一权威设计宪法**。
>
> **跨项目同源**：视觉哲学与工艺标准同源于 `AsterLab/docs/DESIGN_SYSTEM.md`、`AsterLab/docs/PRODUCT_AND_UX.md` 与 `PaperForge-Desktop/docs/DESIGN-SYSTEM.md`；交互状态机、加载生命周期、通知决策树、右键菜单与报错规范对标 **Apple HIG**、**GitHub Primer**、**IBM Carbon**、**Adobe Spectrum**、**Atlassian Design** 与 **Vercel Geist**。
>
> **配套活体清单**：每个组件与子界面的当前实现状态、缺口与优先级修复追踪，见 [组件级 UX 规范对标与缺口追踪矩阵](DESIGN-AUDIT-MATRIX.md)（每次 UI 改动必须同步更新该表，直至全表绿灯）。
>
> **闭环研发流程**：T2/T3 前端与融合需求开工前必须按 [完整开发流程规范](DEVELOPMENT-WORKFLOW.md) 与三条拆分红线，使用 [前端原子 RFC 模板](rfcs/templates/frontend-rfc.md)、[前后端融合模板](rfcs/templates/fullstack-rfc.md) 或 [跨切面/仲裁契约模板](rfcs/templates/xc-contract.md) 冻结外环，并在开发中实时同步中环与内环验收。

---

## 1. 设计哲学与六大不可回退宪法

1. **混合原生原则（Hybrid Native Rule）**
   - **底层拥抱宿主**：基于 Obsidian 官方 `registerBasesView`、`.base` YAML、Properties、`hover-link`、原生 `Menu` 与 `pf-theme-obsidian` 宿主主题变量构建，无缝融入用户笔记库。
   - **高频科研控件自研最优**：原生接口不足以支撑科研效率时，坚定保留并打磨自有控件——凹槽式 `[表格 | 卡片]` 切换、左侧可折叠双浮卡（`项目文件树` + 只读 `Zotero 集合`）、底部悬浮选择操作坞（Bottom Floating Selection Dock）、筛查级 `SidePeek`、macOS 预览级 PDF/重构双模阅读器、单色精密悬浮球（Floating Orb）。
2. **90/10 单色石墨 + 仪表琥珀（AsterLab C1）**
   - 90% 中性纸面表面（`Canvas / Surface / Elevated / Rail`）+ 10% 克制单色墨迹 `Accent` 与语义信号色。
   - **0% 界面装饰 Emoji、0% 装饰性紫色、0% 霓虹渐变、0% 多层大框套小框**；全部图标统一使用 `src/views/icons.ts` 的 `1.65px` Lucide 矢量线条图标。
3. **单一真相与跨视图状态一致性（Single Status Truth）**
   - 同一篇文献在 Base 表格、卡片视图、Companion 伴读侧栏、单篇 OCR 诊断弹窗、Quick Switcher 中**必须消费同一判定口径与统一词表**，绝不允许 A 处显示「部分解析」、B 处却说「状态健康无需修复」。
   - 多状态汇总时严格遵循 **IBM Carbon 最高严重度冒泡规则**（红 > 琥珀 > 蓝/进行中 > 绿/正常）。
4. **动作闭环与零死胡同（Closed-Loop Tasks）**
   - 任何涉及失败、拦截、缺失、登录过期、人工验证的流程，**必须在原地给出完整闭环**：`触发 → 进行中 → 成功（直达结果） / 失败（明确原因 + 单篇就地重试或人工解锁后自动续跑）`，严禁只吐一句报错就把用户丢在原地。
5. **诚实降级与干净笔记纪律（Honest Degradation & Human-Sovereign Notes）**
   - 后端离线、权限不足或抓取被拦截时，严禁伪装成「暂无数据」空状态或假成功状态（GitHub Primer *Degraded Experiences*）。
   - 严禁未经用户请求向 `.md` 笔记自动注入研究记忆块；`projects:` 投影仅原子写回受影响的笔记，100% 保留用户手写正文、YAML 字段与换行符；PDF 批注严格采用侧车无损存储，永不修改源 PDF 字节。
6. **L3 零黑话文案纪律（Scholarly Plain Copy）**
   - 默认界面严禁暴露 `Rust`、`SQLite`、`daemon`、`MCP`、`zotero_key`、`done_incomplete`、`margin_fallback`、`L0_unresolved`、`XML/HTML`、`PaperForge-trans/ocr/fetch` 等底层工程词与 `[!!]` / `[OK]` / `[i]` 日志前缀。
   - 严禁使用感叹号（`!`）与营销腔（`一键...`）；主界面说明 `<= 14` 个中文字符；技术诊断全部收口至 Tab 6 **`存储与维护 → 高级与开发者选项`** 或默认折叠的 `<details>` 中。

---

## 2. 视觉 Token、灰阶分层、几何、排版与动效

### 2.1 四套主题预设与唯一 Token 源

所有界面统一消费 `--pf-*` 语义 CSS 变量，**`styles.css` 与 `src/uikit/theme.ts` 必须保持单源严格一致**（严禁重复声明冲突的主题块）：

| `ui_theme_mode` | 用户可见名称 | 默认性 | Light (`Canvas / Surface / Accent`) | Dark (`Canvas / Surface / Accent`) | 语义角色 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`obsidian`** | 跟随 Obsidian | **默认** | 实时映射 `--background-secondary` / `--background-primary` / `--interactive-accent` | 同左 | 与任意社区主题无缝融合 |
| **`asterlab`** | AsterLab 单色石墨 | 推荐预设 | `#f7f8fa / #ffffff / #18181b` | `#0e0f12 / #16181d / #f4f4f5` | C1 精密科研单色仪器风（信号琥珀 `#c87010` / `#f0a52b`） |
| **`zinc`** | 冷灰高对比 | 可选 | `#fafafa / #ffffff / #18181b` | `#141416 / #1c1c1f / #e4e4e7` | 极简冷灰表格筛查 |
| **`warm`** | 暖纸护眼 | 可选 | `#f7f6f3 / #ffffff / #2b6457` | `#171614 / #1e1d1a / #6dc4b0` | 长时间夜间温和阅读 |

**Geist 灰阶与信号色纪律**：
- **实色 vs 半透明边界**：正文、图标、边框、分割线默认使用实色中性灰；仅在叠层背景、阴影与磨砂遮罩中使用 `alpha` 变体。
- **单主 CTA 铁律**：同一视口表面最多 **1 个** `--pf-accent` 实底主按钮；次要按钮用 `--pf-surface` + `--pf-border-strong`；危险确认按钮独占语义绯红 `--pf-danger`（`#b91c1c` / `#f87171`，**严禁**同时叠加 `mod-cta`）。
- **正常态静默**：健康/已就绪的常规行使用低噪中性灰文本或克制 1px 描边胶囊，不铺满高饱和绿底胶囊造成视觉轰炸。

### 2.2 几何栅格、圆角与排版尺度

| 维度 | 唯一规范 | 硬性红线 |
| :--- | :--- | :--- |
| **间距栅格** | 严格 `4px` 倍数：`4 / 8 / 12 / 16 / 24 / 32 / 48px` | 禁止 `5/7/9/10/14px` 随意散落 |
| **三档圆角** | `--pf-radius-control: 6px` · `--pf-radius-panel: 10px` · `--pf-radius-dialog: 12px`（短徽章胶囊可用 `999px`） | **0 处 `5/7/8/9px` 字面量**；嵌套内圆角遵循同心公式 `max(2, R_outer - pad)`；默认继承 Obsidian `--input-radius` / `--radius-s/m/l` |
| **三档密度** | `compact` (`24px` 控件 / `26px` 行) · `default` (`28px` / `32px`) · `comfortable` (`32px` / `38px`) | 通过 `pf-density-*` 全局切换 |
| **字号宪法** | 页标题 `20–22px / 600` · 分区标题 `15px / 600` · 正文/控件 `13px / 400–500` · 元数据/表头/徽章 `12px` | **中文可读底线 `>= 12px`**（仅纯拉丁键帽 `<kbd>` 允许 `11px`）；主数据永远重于次标签 |
| **等宽数字与混排** | 年份、IF、页码、计数、进度分数、耗时强制加 `.pf-tnum`（`tabular-nums`）；数值与单位间留 1 半角空格（`37 °C`、`100 µL`，`%` 除外） | 标题 `text-wrap: balance`、正文 `text-wrap: pretty`、按钮/标签 `white-space: nowrap`、截断容器强制 `min-width: 0` |
| **图标规范** | `14 / 16 / 18px` 偶数尺寸，统一由 `src/views/icons.ts` 渲染并带 `aria-hidden="true"` | **0 处 UI Emoji**；纯图标按钮**强制**配 `aria-label` |

### 2.3 Liquid Glass 材质与物理动效

- **材质边界（严禁 Glass-on-Glass）**：仅顶栏工具条与悬浮浮层（PDF 主栏、底部悬浮操作坞、高亮/选区气泡、Floating Orb 弹窗）开启毛玻璃（Light 浅透高光；Dark `rgba(20,22,28,0.88)` 烟熏清透）；侧栏、表格正文与模态弹窗必须为纯实底，防止底层文字透底重影；受设置 `ui_liquid_glass`（`.pf-no-glass`）全局控制。
- **四档动效与零静息律动**：
  - `MotionMicro` (`100ms`, `scale(0.97)`) · `MotionSnappy` (`160ms`, 栏位/标签切换) · `MotionFluid` (`220ms`, `cubic-bezier(0.22, 1, 0.36, 1)` 抽屉/弹窗) · `pf-nudge` (`±5px` 校验拒绝轻晃)。
  - **零静息动画**：悬浮球、状态点、进度条在空闲态严禁无限呼吸动画，仅在 `.is-busy` 运行态律动。
  - **全局无障碍降级**：`@media (prefers-reduced-motion: reduce)` 与 `body.pf-reduce-motion` **必须覆盖全部 PaperForge 根容器**（包括 Settings Tabs 1–6、Setup Wizard、Storage Explorer、Asset Upgrade、UIKit Toast/SidePeek/Popover、Orb、PDF、Base）。

### 2.4 TopInspo 105-Point Visual Craft & Anti-Regression Constitutions

以下 **8 条永久视觉工艺宪法** 源自 TopInspo 105 点全量审计，适用于 PaperForge 全部表面（Base 工作台、伴读侧栏、Quick Switcher、PDF 阅读器、Floating Orb、设置中心 Tabs 1–6、引导与反馈弹窗）。任何新功能与重构不得回退：

1. **色彩预算与正常态静默（Color Budget & Quiet Normal State）**
   - `>= 90%` 表面保持单色中性纸面/石墨画布，杜绝「红红绿绿」圣诞树效应。
   - **健康/正常状态必须静默**：`已索引`、`已就绪`、`已配置`、`实时同步`、`已精读` 等常规态必须使用中性单色墨迹/图标或极淡中性描边，**严禁**饱和绿色填充、绿色发光圆点、绿色边框或高亮紫色徽章。
   - 分类、研究领域（如 `骨科`、`运动医学`）与 Zotero 顶层文件夹**严禁**添加彩色圆点。
   - **`IF / 分区`** 统一使用单色等宽排版（`.pf-tnum`，IF 数值用正文墨色，分隔符与分区用次要灰字），**严禁**橙/红/蓝高饱和底色或边框胶囊。
   - 进度条与存储空间占用条（`.pf-storage-seg`）统一使用单色石墨 4 阶明度渐变（`is-library` / `is-cache` / `is-backups` / `is-trash`），**严禁**紫/棕/青/红彩虹分段。
   - **仅可行动异常使用唯一克制暖琥珀**：`无 PDF`、`待修复`、`未配置` 使用单一低饱和暖琥珀信号色（Light `#b45309` / Dark `#e5a93c`）；错误与破坏性动作独占克制绯红（`#b91c1c` / `#f87171`）。

2. **扁平原生设置与断点铁律（Flat Native Settings & Breakpoint Law）**
   - 设置中心 Tabs 1–6 直接排布于 Obsidian 原生背景上：**严禁**用 `.pf-set-group` 外框卡片包裹设置分组（`background: transparent; border: none; border-radius: 0`），**严禁**卡片套卡片、重复区块标题或与顶栏功能重复的说明卡。
   - **`@container pf-settings` 纵向堆叠断点必须 `<= 480px`**（推荐 `460px`），**严禁**使用 `>= 600px`（Obsidian 默认设置面板约 `660px` 宽，过宽断点会导致所有开关与控件错误堆叠成竖列）。

3. **控件克制（Control Restraint）**
   - `<= 3` 个互斥选项用分段控件（Segmented Control）；`>= 4` 个选项**必须**使用 `<select>` 下拉框或 Combobox。
   - API Key / 令牌统一收口为紧凑等宽掩码栏 `.pf-secret-field`（含 `.pf-secret-value` 与行内 `.pf-secret-actions`）。
   - 短文本/模型名/下拉选择统一使用 `.pf-input-compact` 并保持水平行布局。
   - 异步操作按钮使用宽度锁定的 `.pf-loading-btn`（`.is-loading` 隐藏文案居中转圈，零布局抖动）。
   - 每个视口表面最多 **1 个**实底主 CTA。

4. **发丝线与阴影纪律（Hairline & Shadow Discipline）**
   - 清理冗余与浑浊的单层大阴影，浮层/弹框/菜单统一收敛为克制的 4 层微弱投影 + `1px` 发丝线描边。
   - 避免在已有分隔线或容器边界上叠加多余边框；`box-shadow:` 总数受静态门禁棘轮只降不升。

5. **零噪列表（Zero-Noise Lists）**
   - 计数为 `0` 时隐藏徽章（如空的 `收件箱` 或空项目文件夹不渲染 `0`）。
   - 卡片次要操作默认静默，通过 `.pf-card-hover-cta` 在悬停或键盘聚焦时平滑显现。
   - 单行右侧最多保留 2 个静默元信息标签，杜绝标签堆积。
   - 所有快捷键提示必须渲染为真实 `<kbd class="pf-kbd">` 键帽，严禁裸拼接纯文本快捷键。

6. **结构化输出与中间截断（Structured Output & Middle Truncation）**
   - 元数据预览、支持诊断与系统状态统一使用 `.pf-kv-grid`（`.pf-kv-row` / `.pf-kv-key` / `.pf-kv-val`）双列对齐，**严禁**原始 `- key: value` 纯文本堆砌。
   - 长文件路径与长文件名统一采用 `.pf-mid-trunc` 中间省略截断，保留首部上下文与尾部文件名/扩展名。

7. **引导式空状态与骨架屏（Guided Empty States & Skeletons）**
   - 每个空状态使用 `.pf-empty-guided`（图标 + 1 行简洁说明 + 单一行动按钮或提示词芯片），严禁裸字空占位。
   - 加载等待优先使用 `.pf-skeleton-bar` 轻量骨架条占位（遵守 `prefers-reduced-motion`），替代裸 `正在检查状态...` 文本闪烁。

8. **静态美学门禁（Aesthetic Static Gates）**
   - 全部核心美学不变量由 `scripts/check_closed_loop_hygiene.py`（Check 4 规范词表含 `部分解析` 拦截 + Check 6 永久美学与反回归门禁）以及 `paperforge/plugin/tests/aesthetic-craft-gate.test.ts` 双重固化，违规即阻断合并。

**共享 CSS 类契约（TopInspo Overhaul Shared Class Contract）**：`.pf-kbd`、`.pf-kv-grid`/`.pf-kv-row`/`.pf-kv-key`/`.pf-kv-val`、`.pf-input-compact`、`.pf-secret-field`/`.pf-secret-value`/`.pf-secret-actions`、`.pf-loading-btn`/`.pf-loading-btn.is-loading`、`.pf-skeleton-bar`、`.pf-dropzone`、`.pf-card-hover-cta`、`.pf-col-sticky`、`.pf-split-divider`、`.pf-step-rail`/`.pf-step-dot`（`.is-done`/`.is-current`）、`.pf-mid-trunc`、`.pf-empty-guided`、`.pf-inline-err`、`.pf-guide-scroll-fade`、`.pf-sel-card-grid`/`.pf-sel-card`（`.is-selected`）/`.pf-sel-card-radio`。

---

## 3. 核心表面信息架构与边界

| 工作表面 | 唯一核心职责 | 必备交互骨架 | 严禁出现 |
| :--- | :--- | :--- | :--- |
| **文献工作台** (`PaperForge Hub.base`) | 文献收集整理、状态筛查、课题归类与批量派发 | 左 `224px` 可折叠双独立滚动浮卡（`项目文件树` + 只读 `Zotero 集合` + 顶部智能视图 `全部 / 收件箱 pf-inbox / 未归入项目 / 无 PDF`）+ 单行 `48px` 筛选条 + `[表格 \| 卡片]` 双视图 + 底部悬浮操作坞 + `SidePeek` | 行内按钮墙、重复顶栏、点树跳顶、宽表在 `<540px` 横向裁切、`课题树` 旧称 |
| **伴读侧栏** (`PaperForgeStatusView`) | 围绕当前文献/集合的静默伴读与 6 维研究记忆 | `全局 / 集合 / 单篇 / 版本历史` 四态自适应；`260px` 窄侧栏零横向溢出；单篇含 4 透镜（`大纲 / 记忆 / 图表 / 批注`）+ `HoverEndSlot` + PDF 原位 DeepLink；免费用户零误报红灯 | 窄栏横向挤爆（尤其版本历史）、无确认版本覆盖、旧版 Zotero 树重复 |
| **PDF / 译文 / 重构阅读器** (`PaperForgePdfView`) | 沉浸精读、对照翻译、无损侧车批注与图表检视 | `40px` 单行变形顶栏 `[原文 \| 译文 \| 并排 \| 重构]`；双缓冲无闪烁缩放 + 并排双向页锚定同步；Apple Preview 分体高亮 + 折叠二级标记栏；暗色 Oklab 护图 + `#0b0c0e` 暗房灯箱 | 划词打断弹窗、缩放白屏闪烁、暗色反色医学染色图、IME 回车误提交 |
| **行动球与抓取抽屉** (`FloatingOrb`) | 全局低噪快捷入口、跨库深检、任务监控与文献抓取 | 4 情境扇出（`library / pdf / paper_note / writing`）；`Alt+K` Spotlight 检索；队列抽屉；Fetch 闭环抽屉（6 源模糊候选 + 自动弹 Chrome + 显式开 Chrome + 置顶解锁卡 + 单篇重试 + 直开 PDF） | 静息呼吸动画、虚报 `已写回 Zotero`、无重试/无 Chrome 解锁死胡同 |
| **设置中心与存储台** (`Settings V2.1`) | 能力配置、凭据管理、首次引导与空间维护 | 扁平 6 标签（`概览 / Zotero / 解析与检索 / 阅读与翻译 / 抓取 / 存储与维护`）；SWR 静默刷新不丢输入焦点；OS 密钥链加密存储；`storage-explorer` 统一承载压缩与回收站 | 同一功能重复入口（如双压缩按钮）、冷启动双激活态、主标签泄漏底层术语 |

---

## 4. 状态机与「状态 → 动作」闭环矩阵（对标 Apple HIG + Carbon）

### 4.1 文献 6 态统一词表与动作矩阵

> **唯一真源（SSOT）**：文献 6 态规范枚举与中英文词表以 [XC-2026-002 跨表面单一真源总线](rfcs/XC-2026-002-cross-surface-state-ssot.md) 与 `paperforge/plugin/src/views/paper-interactions.ts#formatCanonicalIndexStatusLabel` 为唯一权威，**严禁**在任何表面使用「缺 PDF」「缺少 PDF」「部分解析」等历史漂移词。

**铁律（Apple HIG Context Menus）**：
- 右键菜单按当前状态**动态裁剪，隐藏不可用项而非灰掉**（剪贴板类通用项除外）；
- 严格 `<= 3` 个分组（主阅读/修复动作 · 管线与归类 · 复制/辅助），破坏性动作置底并标红；
- 表格状态胶囊与卡片状态胶囊均应提供**直达该状态最合理下一步**的点击行为。

| 文献状态 (`index_status`) | 规范中文 / EN | 视觉编码（双编码：形状/图标 + 颜色 + 文案） | 状态胶囊点击行为 | 右键菜单必须展示（按序） | 右键菜单必须隐藏 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `no_pdf` | `无 PDF` / `No PDF` | 实心/描边警告图标 + 仪表琥珀 + 文案 | 唤起本篇 PDF 抓取 | **抓取原文 PDF**（置顶）· 打开文献笔记 · 归入项目文件夹… · 复制 Key | 打开 PDF、并排阅读、解析全文、补全向量、诊断 |
| `pdf_only` | `仅 PDF` / `PDF Only` | 文档图标 + 中性灰 + 文案 | 触发本篇全文解析 | 打开内置 PDF · 并排打开文献笔记 · 打开文献笔记 · **解析全文** · 归入项目文件夹… · 复制 Key | 补全语义向量、诊断与修复 |
| `needs_repair` | `待修复` / `Needs Repair` | 警示三角 + 仪表琥珀/绯红 + 文案 | 打开「单篇 OCR 诊断」 | **诊断与修复 OCR**（置顶）· 打开内置 PDF · 并排/笔记 · 重新解析 OCR · 归入项目文件夹… · 复制 Key | 重复的「查看解析诊断」 |
| `indexed_text_only` | `已 OCR` / `OCR Done` | 文本勾图标 + 柔和蓝/中性 + 文案 | 触发本篇语义向量补全 | 打开内置 PDF · 并排/笔记 · **补全语义向量** · 查看解析诊断 · 重新解析 OCR · 归入项目文件夹… · 复制 Key | 解析全文（未解析态文案） |
| `indexing` | `索引中` / `Indexing` | 微动进度环 + 柔和蓝 + 百分比 | 打开悬浮球任务队列 | 打开内置 PDF · 并排/笔记 · 归入项目文件夹… · 复制 Key | 解析全文、重新解析 OCR（防并发冲突） |
| `indexed` | `已索引` / `Indexed` | 克制静默灰字/轻绿勾 + 文案 | 打开「单篇 OCR 诊断」（只读健康态） | 打开内置 PDF · 并排/笔记 · 查看解析诊断 · 重新解析 OCR · 归入项目文件夹… · 复制 Key | 补全语义向量、抓取原文 PDF |

### 4.2 文献抓取（Fetch）6 态闭环矩阵

| 队列状态 (`stage`) | 视觉表现 | 行内必配动作 | 置顶横幅行为 |
| :--- | :--- | :--- | :--- |
| `searching` | 蓝色脉冲点 + `检索中…` | （批处理栏提供 `停止`） | 隐藏 |
| `downloading` | 蓝色脉冲点 + `下载中…` | （批处理栏提供 `停止`） | 隐藏 |
| `needs_login` | 仪表琥珀点 + 具体原因（`WebVPN 已过期` / `目标站点拦截 · 请在 Chrome 打开` / `需手动下载`） | **`在 Chrome 打开`**（调 `native.fetch.unlock` 阻塞等待后自动续抓）· **`重试`** · `改词重搜` · `×` · 折叠 `失败详情` | **强制置顶显示**琥珀待解锁横幅 + 主 CTA `在 Chrome 打开` |
| `unlocking` | 活动点 + `等待 Chrome 验证/登录，完成后自动续抓…` | 锁定防误删 | 置顶提示 `Chrome 已打开 · 完成后自动续抓` |
| `failed` | 绯红点 + 人话失败原因（零假 `PMC OA`） | `在 Chrome 打开`（有 DOI/URL 时）· **`重试`** · `改词重搜` · `×` · 折叠 `失败详情` | 隐藏 |
| `done` | 绿色点 + `已入库并归入项目` / `已本地归档` | **`打开 PDF`**（支持 Zotero Key 与离线 `localPdfPath`）· `×` | 隐藏 |

---

## 5. 异步任务、加载时长分层与人工接管规范（对标 GitHub Primer）

### 5.1 等待时长 4 级分层

| 预期耗时 | 必用交互形态 | 典型场景 | 禁止行为 |
| :--- | :--- | :--- | :--- |
| **`< 1s`** | **不显示加载器**（直接出结果） | 本地筛选、Tab 切换、缓存命中打开侧栏、Quick Switcher 本地过滤 | 闪一下 100ms Spinner 造成顿挫感 |
| **`1–3s`** | **就地不确定态**（行内 Spinner / 按钮禁用态 / 轻量骨架屏） | 单篇诊断查询、6 源标题检索、关联文献加载、存储目录展开 | 锁死整个页面或静音无反应 |
| **`3–10s`** | **确定态进度条**（含 `x/y` 等宽数字或 `%`） | 单篇翻译、单篇 OCR、批量补抓（2–5 篇） | 永远停在 0% 直到突然跳 100% |
| **`> 10s`** | **后台非阻塞任务**（悬浮球进度环 + 队列抽屉 + 可取消/暂停） | 全库同步、批量 OCR、数百篇向量补全、大库迁移 | 用模态遮罩锁死 Obsidian 阻止用户继续阅读 |

### 5.2 异步操作 4 态强制闭环与并发守卫

每一个异步 UI 流程（检索、抓取、同步、OCR、向量、翻译、目录 CRUD、存储扫描）**必须同时具备**：
1. **Stale-RPC 守卫**：使用递增序列号（`reqSeq` / `generation`）+ `el.isConnected` 检查，丢弃已切换文献或已关闭弹窗的迟到响应。
2. **批处理单篇容错**：批量循环中**必须单篇 `try/catch`**（绝不允许第 2 篇抛异常把第 3–10 篇整批中断并遗留卡死 Toast），结束时给出 `成功 X · 失败 Y` 汇总与 **重试失败项** 入口。
3. **自动自愈优先（Spectrum Principle）**：如翻译遇到缺 `derived/resolved_document.json` 但存在 `raw/raw_document.json` 时，后端先零费用本地 `rebuild`，用户无感通过而非抛错。

---

## 6. 消息、报错与空状态决策树（对标 Carbon + Atlassian + Spectrum）

### 6.1 五类消息容器互斥选型表

**铁律（Adobe Spectrum）**：*先写清要对用户说的话与需要的动作，再选容器。*

| 容器组件 | 适用场景 | 是否允许自动消失 | 强制规范 |
| :--- | :--- | :--- | :--- |
| **Toast (`ToastQueue`)** | 无动作的瞬时结果确认（`已复制引文`、`已同步 12 篇`）或可撤销轻操作（`已删除批注 · 撤销`） | **无动作：3.5–5s 自动消失**；**带 `onUndo` / `action` 或 `danger`：严禁自动消失**（至少悬停/聚焦暂停计时，危险/可撤销项持久至用户确认或关闭） | 放右上角/安全区，同类去重，`danger` 级用 `role="alert"` |
| **Inline Alert (`renderInlineBanner` / `.pf-recovery-banner`)** | 局部面板内的可恢复报错、配置缺失、服务降级 | **永不自动消失**（直至问题解决或用户手动关闭） | 放于受影响区块顶部，必须含 **原因 + 直达修复/重试按钮** |
| **Priority Action Banner** | 当前流程被外部人工步骤阻断（如 Fetch 反爬/WebVPN 需 Chrome 解锁） | **永不自动消失**（解锁完成后自动解除） | 仪表琥珀高辨识软底 + 唯一主操作按钮 |
| **Modal Dialog (`PaperForgeConfirmModal` / 诊断弹窗)** | 不可逆破坏性操作确认（删目录、删孤儿文献、清空缓存、回滚/覆盖版本）或需要多步信息的深度诊断 | **永不自动消失** | 必须支持焦点陷阱、焦点归还、背景 `inert`；运行中（`_busy`）阻止误按 `Esc` 中断 |
| **Empty State (`renderEmptyState`)** | 列表/视图无内容可显示 | 静态占位 | **必须严格区分三态**：① 真为空库（引导同步/抓取）；② 筛选/搜索无命中（给「清除筛选」，不重置用户当前所在项目）；③ 后端离线/出错（切 Inline Alert 降级态，严禁伪装为空状态！） |

### 6.2 报错三要素模板

所有用户可见错误必须经 `formatHumanError`（或等效翻译器）格式化，严格包含三要素，禁止直吐原始 `error.message` / 堆栈 / 状态码：
1. **发生了什么**（面向用户目标，如「未能完成这篇文献的翻译」而非 `PaperForge-ocr failed exit 1`）；
2. **数据是否安全**（涉及写盘/迁移/删除时明确说明，如「原文献与笔记未被修改」）；
3. **下一步点哪里**（直接给可点击动作：`重试` / `本地免费修复` / `在 Chrome 打开` / `前往设置`）。

---

## 7. 键盘导航、焦点管理、IME 与无障碍规范

1. **IME 组合输入铁律（CJK 必保）**：所有自定义 `keydown` 处理器（PDF 快捷键、搜索框、行内编辑、批注输入、弹层 `Esc`）首行必须守卫 `if (ev.isComposing || ev.keyCode === 229) return;`。
2. **分层 `LayerStack` 与模态框和平共处**：
   - `LayerStack` 维护明确层级优先级：`modal > lightbox > drawer/sidepeek > popover/menu > inline-edit`。
   - 捕获阶段 `Esc` 必须先检查：① 若当前存在未注册到 `LayerStack` 的前景 Obsidian `.modal-container`，立即放行让模态框优先处理；② 若焦点位于非空 `<input type="search">` 且该输入框定义了 `Esc` 清空逻辑，首次 `Esc` 先清空输入、二次再关闭弹层。
3. **焦点生命周期完整闭环**：
   - 打开 Modal / SidePeek / Popover 时将焦点移入首交互控件；关闭后**必须归还焦点至触发元素**（若触发元素因重渲染已脱离 DOM，降级聚焦到其所属主容器如 `_tableWrapEl` / `_pdfSurface`，绝不掉回 `document.body`）。
4. **全键盘可达性与 `:focus-visible`**：
   - 项目树与 Zotero 树遵循 WAI-ARIA TreeView（`role="tree"` / `role="treeitem"` / `aria-expanded` / 方向键）；设置顶部标签遵循 WAI-ARIA Tabs（`role="tablist"` / `role="tab"` / `aria-selected` / `ArrowLeft/Right`）；卡片视图与表格视图共用键盘导航；可点击 SVG 节点和侧栏列表项必须具备 `tabindex="0"` + `Enter`/`Space` 激活。
   - `.pf-focus-ring:focus-visible` 及全部自定义按钮/开关/芯片/树节点必须渲染清晰 `2px solid var(--pf-focus-ring)` 焦点环。
5. **非色彩双编码（WCAG 1.4.1）**：任何状态点（Settings 内核条、Base Zotero 胶囊、卡片状态点、Orb 状态点）不得仅靠颜色区分状态，必须至少具备「颜色 + 形状/图标 + 文案（或 `aria-label`）」中的三项（至少两项非色彩线索）。

---

## 8. Do / Don't 反模式黑名单与自动化门禁

### 8.1 不可回退的 Don't 黑名单（源自历次实机踩坑）

| 类别 | ❌ 严禁（Don't） | ✅ 必须（Do） |
| :--- | :--- | :--- |
| **右键与状态** | 对所有文献显示同一份静态右键菜单，或对无 PDF 文献显示「打开 PDF / 运行 OCR」 | 按 `index_status` 动态裁剪，隐藏不可用项，把当前状态最高频动作置顶 |
| **破坏性操作** | 单击直接删除项目文件夹、覆盖版本或清理孤儿文献 | 有子项/不可逆操作必须经确认弹窗或带持久「撤销」的保护机制 |
| **通知与报错** | 用 3–5 秒自动消失的 Toast 报可撤销操作、长任务状态或需修复错误 | 带动作/可撤销/危险提示永不自动消失；局部可恢复错误用持久 Inline Banner |
| **列表与筛选** | 在激活筛选胶囊中显示 `needs_repair`、`3y` 等内部枚举；点击树节点导致滚动条跳回顶部 | 所有用户可见胶囊 100% 经词表映射；重渲染前后保存并恢复独立滚动条位置 |
| **窄分栏响应** | 用行内 `style.width` 锁死表格/抽屉宽度导致窄屏裁切；隐藏筛选芯片却不显示已激活计数 | 用 CSS 变量与 `min(W, 92vw)` 驱动宽容器；窄屏隐藏芯片时用筛选计数/胶囊补位 |
| **阅读与翻译** | 暗色高倍瓦片直接套整页图像坐标；译文报错条在底层撑开页面无关闭/重试；`compact` 批注卡隐藏灯箱按钮 | 瓦片按裁剪子视口投影坐标；错误条悬浮可关可重试；紧凑预览卡保留放大灯箱入口 |
| **文案与 Token** | 在主界面出现 `SQLite`、`MCP`、`Frontmatter`、`一键...`、`!`；中文字号 `< 12px`；重复声明冲突的 CSS 主题块 | 全文严格 L3 科研平实中文/英文；中文字号 `>= 12px`；单一 Token 真源 |

### 8.2 硬性自动化验收门禁

每次改动 UI、交互、CSS 或状态逻辑，合并前必须全绿通过：

1. **构建完整性**：`paperforge/plugin/main.js` 与 `paperforge/plugin/styles.css` 正常产出非空产物（不再设死 `main.js`/`styles.css` 体积上限，优先保证功能与 UX 完整，同时保持无重复死代码）。
2. **CSS 与闭环卫生**：`python3 -I scripts/check_closed_loop_hygiene.py` 全绿（`0 !important`、尾部唯一 `.pf-is-hidden` 规则、`0` `@container` 自查询、L3 零黑话、活 RFC 状态闸门与双向互链）、`0 bare *`、`0 transition: all`、`0` 非三档圆角（`5/7/8/9px`）、`0` 界面 Emoji、`0` 原始日志前缀。
3. **自动化测试**：Rust Daemon `cargo test` + Plugin `npm run typecheck && npm run build && npm test -- --run` + `check_ipc_route_coverage.mjs` + `verify_obsidian_review.mjs`。
4. **实机 / 真实浏览器像素验真**：运行 `python3 scripts/dev/run_all_ui_chaos.py`，并在真实 Obsidian / Chromium 中截取 Light + Dark + 窄分栏（`260px` 侧栏 / `540px` Base / `680px` PDF）截图肉眼复核。
5. **双账本同步**：每修完一项审计缺口或完成一个 T1/T2/T3 需求，必须同步更新对应 `docs/rfcs/` 活 RFC 的中环/内环记录与 [docs/DESIGN-AUDIT-MATRIX.md](DESIGN-AUDIT-MATRIX.md) 的对应行状态。

### 附：组件驱动文档截图渲染管线

如需重绘 `docs/images/ui-states/` 下的 13 张 `@2x` Retina 状态参考图，可在仓库根目录执行：

```bash
python3 scripts/dev/render_obsidian_ui_docs.py
```

管线组成：`scripts/dev/render_obsidian_ui_docs.py`（编排）、`scripts/dev/_obsidian_ui_showcase.ts`（场景构造）、`scripts/dev/_obsidian_browser_shim.ts`（Obsidian 运行时垫片）。

---

## 9. 7 态动作契约与 Experience-as-Code 门禁

### 9.1 7 态微交互契约

所有高频动作控件（勾选、归类、状态切换、批注、收入记忆、专注模式开关、删除/恢复）必须显式覆盖以下 7 态：

| 态序号 | 状态 | 契约要求 |
| :---: | :--- | :--- |
| 1 | **静止（Rest）** | 低噪纸面与清晰层级，正常态不铺满高饱和信号底色；零静息呼吸动画。 |
| 2 | **悬停 / 聚焦（Hover / Focus）** | 柔和背景/边框响应；键盘 `:focus-visible` 强制渲染 `2px solid var(--pf-focus-ring)` 焦点环。 |
| 3 | **按下（`<50ms` 乐观更新）** | 触感微缩 `scale(0.97)`（`MotionMicro` `100ms`），勾选与轻量状态变更在 `<50ms` 内先行更新 DOM，不等待网络往返。 |
| 4 | **耗时分级（Loading Tiers）** | `<1s` 不闪 Loader · `1–3s` 就地 Spinner/禁用态 · `3–10s` 确定态进度（`x/y` 或 `%`） · `>10s` 后台非阻塞队列与可取消入口。 |
| 5 | **成功可撤销（Undoable）** | 可逆变更通过持久 Undo Toast / Undo 栈提供一键撤回（不自动消失），确认反馈不阻断阅读流。 |
| 6 | **失败原位保留（Retention）** | RPC 或写入失败时回滚乐观态并保留用户上下文/草稿，就地给出三要素人话报错与重试入口。 |
| 7 | **全键盘与 IME 守卫** | 所有自定义 `keydown` 首行守卫 `isComposing || keyCode === 229`；弹窗/抽屉遵循 `LayerStack` 退栈并归还焦点。 |

### 9.2 规范状态词表与统一通知出口（静态门禁）

- **单一状态词表**：文献无 PDF 态统一为 **`无 PDF`**（`formatCanonicalIndexStatusLabel` 单源输出）；`scripts/check_closed_loop_hygiene.py` Check 4 拦截任何用户可见字符串中的漂移词（如 `缺 PDF`、`缺少 PDF`）。
- **零裸 `new Notice(` 铁律**：插件业务代码严禁直接调用 `new Notice(`，全部提示必须经 **`src/services/notify.ts`（`pfNotify`）** 统一出口路由（确保 L3 词表、持久策略、去重与可撤销行为一致）；`check_closed_loop_hygiene.py` Check 5 扫描 `paperforge/plugin/src/`，除 `services/notify.ts` 外出现任意裸调用即阻断通过。

### 9.3 自动化几何与分镜回归（Experience-as-Code）

`scripts/dev/stress_sota_ux_storyboard.py` 在真实 Chromium 中挂载 1,000 篇脏数据夹具（含全空列、200 字长标题、乱码标题 `64AWS4SU`、多作者分号串、阅读进度、空 `项目文件树` 与 `no_pdf` 行），执行自动断言并输出 Light / Dark / SidePeek / 窄栏 / PDF 专注模式 5 张关键帧：

1. **Tooltip 零遮挡**：智能视图提示与首屏行 0–1 零几何相交；
2. **多断点零横向溢出**：`260px`（窄侧栏）、`680px`（半屏）、`1440px`（桌面）均满足 `scrollWidth <= clientWidth`；
3. **空列自动隐藏**：默认视图自动隐藏全空 `journal` / `impact_factor` 列，杜绝纯 `-` 占位列；
4. **脏数据兜底与微标**：多作者格式化（`Marco et al.`）+ `.pf-base-meta-warn` 琥珀描边微标（WCAG `>=4.5:1`）；
5. **词表零漂移**：渲染 DOM 全文零 `缺 PDF` / `缺少 PDF`；
6. **响应手感与零跳动**：`<50ms` 乐观勾选更新，筛选/树交互 `0px` 非预期滚动跳顶；
7. **键盘分拣与专注阅读**：`j`/`k` 联动 `SidePeek` 同步分拣；`.pf-pdf-focus-mode` 平滑收起二级栏并保留顶缘悬停控制条（`>=90%` 视口归论文）。
