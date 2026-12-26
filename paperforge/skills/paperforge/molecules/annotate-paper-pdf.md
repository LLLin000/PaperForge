# annotate-paper-pdf

> [!warning] Safety Rules
> - **严禁使用捏造的引文**：`quote` 必须是 `paperforge_read_paper` 读出的原文（`[p.N·anchor_id]` 对应块、OCR `fulltext.md` 或 PDF 原生文本层）中的**逐字原文片段**，不可自行改写后再传给定位引擎。
> - **严格区分「已定位原文」与「解读正确」**：`dry_run` / `strict` 只验证原文块定位与边界；学术推论、数字对比与结论有效性必须由作者/读者/独立核对对照原文。
> - **遇到跨段矛盾，保留双方原文，不擅自拍板**：摘要、方法、表格、结果、图注或结论不一致时，必须分别锚定双方原文并用 `linked_anchors` 双向关联，写明「作者报告 A / 作者报告 B」与「Agent 判断」。
> - **严禁同义复述型无效批注**：`comment` 不得复述划线原句内容，必须写出推理角色、隐藏前提、参数坑点或跨章节联系（`mermaid` / `svg` 图示块豁免字数/复述检测）。
> - **永不修改原 PDF 字节**：所有 AI 批注写入侧车层（`<workspace>/annotations.jsonl` 与 SQLite `paper_annotations`，`author: "agent"`），Obsidian 内置阅读器通过 **[🤖 AI 批注层]** 呈现（支持悬停浮卡、切换页边批注栏 `[页边栏]`、整卡点击定位、以及内联 SVG/Mermaid 可视化卡片）。

受控的人机协同 PDF 精读与批注工作流：支持**无需强制先跑 OCR**的原生文本直读、按需视觉看图（`paperforge_view_pdf`）、以及**目标驱动自由批注 / 三阶段深读（3-Pass Deep-Read）**两种模式。

---

## Pre-flight Checklist

- [ ] 已调用 `paperforge_brief(paper_key=...)` 且 `capabilities.safe_write == true`
- [ ] intent 已确定为 `annotate_paper_pdf`

---

## Step 1: 定位论文、Board-first 入口、带锚点读原文与按需看图（MCP-First）

1. 若尚未掌握唯一 `<KEY>`，调用 `paperforge_search` 或 `paperforge_library_query` 定位论文。
2. 调用 **`paperforge_paper_board`**（`paper_key=<KEY>`）作为唯一单篇入口：直接拿到 Tier 1（`has_pdf` / 索引状态 / 结构树 / 图表清单）、Tier 2（用户高亮与疑问指针）、Tier 3（历史记忆与旧 AI 批注折叠指针）。**不再默认调用 `paperforge_paper_context`**；仅当需要查看特定用户疑问或历史记忆条目正文时，按 ID 调用 `paperforge_pull` 懒加载（记忆仅作 `recheck_targets`，不作证据）。
3. **带锚点通读原文（无需等待 OCR）**：
   - 调用 **`paperforge_read_paper`**（`paper_key=<KEY>, pages="1-4", with_anchors=true`，按需翻页）。
   - 返回正文每段附带轻量块级锚点 **`[p.N·anchor_id]`**（例如 `[p.3·p3_b012]`；OCR 与非 OCR 原生 PDF 均适用），并在 `objects` 中列出已识别图表 ID。
4. **按需视觉看图（On-Demand PDF Vision）**：
   - 当正文文字不足以判断图表坐标轴、KM 曲线、列线图、ROC 表格对齐或疑似 OCR 识别异常时，调用 **`paperforge_view_pdf`**：
     - 传入 `object_id="figure_001"`（优先复用高分辨率裁剪资产），或
     - 传入 `page=<N>`（及可选归一化区域 `bbox=[x0, y0, x1, y1]`）渲染页面局部 PNG，直接核对视觉数字与版面。

---

## Step 2: 选择工作模式与视角

按用户意图选择一种模式，禁止机械套用固定条数凑数：

### 模式 A：目标驱动自由批注（Goal-Driven）
- 适用于用户有明确目标（例如：“只细看这篇的方法学与样本量”、“核对 Table 1 和正文是否一致”、“给算法流程画一张结构图”）。
- 仅在用户关心的目标节段/图表落高质量批注（可 3–6 条高度聚焦，也可按需展开），不强制覆盖不相关章节。

### 模式 B：三阶段 PDF 精读与跨段核对（3-Pass Deep-Read on PDF）
- 适用于完整精读、审稿前核查或与 `deep-analyze-paper.md` 联动的全文审计。
- 写批注前先建立**全文证据清单**：逐一登记每个终点的样本量 $N$、入排/分组/解剖部位、内部划分 vs 外部验证、主结果指标及统计检验，并横向核对 **Abstract ↔ Methods ↔ Tables ↔ Results ↔ Figures ↔ Conclusion**。
- 发现数值/人群/部位/验证口径矛盾时，用 **`linked_anchors`** 链接对应另一处 `anchor_id` 与逐字原文 `quote`。

| `lens` | 适用场景 | 批注焦点 |
|---|---|---|
| `skeleton` | 全篇领读 / 梳理逻辑 | 研究缺口 → 核心假说 → 关键实验 → 主结论与三阶段交叉核对 |
| `methods` | 方法学迁移 / 实验复现 | 队列/标本、特征提取、划分与泄漏风险、统计效能与复现坑点 |
| `critique` | 审稿挑刺 / 跨段找矛盾 | 样本量不一致、部位前后矛盾、指标差异、阴性与非显著结论外推 |
| `custom` | 用户指定特定问题 | 紧扣用户指定问题提取正反原文证据并配示意图 |

---

## Step 3: 证据预校验（`dry_run` + `strict`）与原子写入

**推荐两步式调用 `paperforge_annotate_batch`**：

1. **先预校验（零写入落盘）**：
   - 在 `items[]` 中优先填 **`anchor_id`**（来自 `paperforge_read_paper` 的 `pN_bXXX`）+ 逐字 **`quote`**（或 **`figure_id`**），设置 `dry_run: true, strict: true`。
   - 检查返回的每条 `grounding` 结果：`status` 为 `exact` / `ambiguous` / `unmatched` / `margin_fallback`，以及 `page`、`matched_quote`、`candidates`。
   - **定位失败（`unmatched`）或存在歧义（`ambiguous`）时严禁硬画高亮**，应补充 `anchor_id`、更具体 `quote` 或 `page_hint` 后重检。
2. **确认后写入**：
   - 去掉 `dry_run`（建议保留 `strict: true` 确保未命中原文的条款不误高亮）。
   - 单条支持字段：
     - `anchor_id` / `quote` / `figure_id` / `page_hint`
     - `comment`: 区分作者报告与 Agent 判断的分析评注；支持 Markdown，内嵌 ```` ```mermaid ```` 或 ```` ```svg ```` 图示块。
     - `kind`: `"highlight"` | `"underline"` | `"area"` | `"margin"` | `"visual"`（仅允许这 5 个枚举值；`"visual"` 为视觉图示批注，可选 `visual_placement: "inline" | "card"`；存疑/审稿质疑请用 `lens: "critique"` 或在侧车 `intent` 字段标识，切勿传 `"note"` 或 `"question"` 作为 `kind`）
     - `linked_anchors`: `[{ "anchor_id": "p2_b008", "page": 2, "quote": "...", "label": "Methods n=60" }]`（读者在侧卡/浮卡中点击即可直跳对照原文）
     - `color`: `purple` / `blue` / `red` / `green` / `yellow`

管理/清理已有批注时直接调用 **`paperforge_annotations`**（`action`: `"list"` | `"adopt"` | `"clear_agent"` | `"delete"`）。

> **CLI 回退（仅限无 MCP 环境）**：在 Windows PowerShell 切勿直接在命令行参数拼接中文引号，应写入 UTF-8 JSON 后经 `paperforge-daemon --stdio` 发送（支持 `--dry-run --strict`）：
> `printf '{"id":1,"vault":"<VAULT>","argv":["annotations","agent-apply","<KEY>","--input","payload.json","--lens","skeleton","--strict","--json"]}\n' | paperforge-daemon --stdio`

---

## Step 4: 同步演进 Living Paper Memory Card

完成 PDF 批注后，调用 **`paperforge_memory_refine`**（写入 `idea_logic` / `methods_params` / `critique_limits` / `my_connection`）；若需沉淀可检索原文摘录或工作记录，调用 **`paperforge_log_write`**。

---

## Step 5: 汇报结果与 Obsidian 查看指引

向用户报告：
- 论文标题、模式（目标驱动 / 三阶段深读）与所用 `lens`；
- 成功写入的批注数量、定位状态分布（`exact_anchor` / `exact_sentence` / `exact_cross_column` / `exact_object` / `margin_fallback`），以及未通过预校验而被拦截修正的条目（如有）；
- 若存在跨章节数字/口径冲突，单独列出双方原文页码与已建立的 `linked_anchors` 跳转关系；
- 提示用户在 Obsidian PDF 视图中：直接**点击左侧卡片即刻跳转并高亮脉冲定位**、**悬停正文高亮自动弹出浮卡**、可通过工具栏 **[页边栏]** 切换右侧联动批注栏，并可通过卡片徽章区分「已定位原文 (`Source verified`)」与「`AI · Unreviewed`」，认同条目可点 **[✓ 采纳]** 永久保留。
