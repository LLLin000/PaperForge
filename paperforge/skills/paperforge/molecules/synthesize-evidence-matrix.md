# synthesize-evidence-matrix

多文献横向证据对比与结构化矩阵综合工作流。

> [!warning] Evidence Boundary Rules
> - 每个单元格的数值、样本量、实验参数与结论必须来自 `paperforge_retrieve`、`paperforge_read_paper`、`paperforge_paper_board` Tier 2 用户批注或原文图表，严禁根据摘要推断或补全缺失字段。
> - 无 OCR 全文的文献（`fulltext_available == false` 且未读取原生 PDF）只能标注为 `metadata only — 未核验全文`，不得与已核验正文证据混排。
> - 明确区分**文献客观结果**、**作者解释**与**跨文献横向推断**。

---

## Pre-flight Checklist

- [ ] `SKILL.md` §1b Pre-flight 全部通过（已调用 `paperforge_brief`，`capabilities.safe_read == true`）
- [ ] 明确至少 2 个待比较维度（如模型/队列、刺激参数、关键结局、样本量、局限性）
- [ ] 遵循 `atoms/retrieval-routing.md` 单次 planner + 至多一次 fallback 协议

---

## 执行流程

### Step 1: 解析候选文献集合（MCP-First）

1. 若用户未给出明确的 `<zotero_key>` 列表，优先通过 `paperforge_library_query(collection=...)`、`paperforge_search(...)` 或 `paperforge_retrieve(..., deep=true)` 收集候选文献集合（CLI 回退：`query-plan` + `search --json` / `retrieve --deep --json`）；若用户从单篇种子文献出发做横向扩展，调用 `paperforge_related(paper=<KEY>)` 获取关联文献与 `bridge_evidence`。
2. 展示候选清单与各篇 `fulltext_available` 状态，候选题过多（> 20）时请用户收窄后再做横向精比，不静默丢弃。过滤或标注 `status.asset_status == "hold"` 的陈旧命中，优先以 `pdf_anchor`（`L3`/`L2`）标注物理页码。

### Step 2: 逐篇抽取可核验上下文（Board-first）

对每篇纳入对比的 `<KEY>`：

1. 调用 `paperforge_paper_board(paper_key=<KEY>)` 获取 Tier 1（索引状态、结构树、图表清单）与 Tier 2 用户信号（**不再默认调用完整 `paper-context`**，避免多篇叠加撑爆上下文）。
   - 范围守卫：每篇 `<KEY>` 即单篇范围——`paperforge_retrieve(paper=<KEY>)` 原样贯穿该 KEY，不扩大；KEY 非法/未知时停止该篇并标注，不降级全库；引用前须回 `paperforge_read_paper` 原文锚点复核，记忆只做导航。
2. 若 Tier 2 存在用户高亮或疑问，按需调用 `paperforge_pull(paper_key=<KEY>, kind="annotations", author="user")` 拉取用户标记的 `evidence` / `method` / `quote` 高亮及 `questions` 待查项（含物理页码与 `section_path` / `figure_id`）。
3. 若原文可用，按对比维度执行定向混合检索（支持未建向量时自动回退 FTS5 BM25）：
   - **MCP 首选**：`paperforge_retrieve(query="<dimension keywords>", paper="<KEY>", deep=true, limit=8)`，必要时 `paperforge_read_paper(paper_key=<KEY>, pages="...", with_anchors=true)` 或 `paperforge_view_pdf` 核对原图/原表；
   - **CLI 回退**：`paperforge --vault "$VAULT" retrieve "<dimension keywords>" --paper <KEY> --deep --limit 8 --json`。
4. 对返还的 `object` 命中（`figure` / `table`），按需执行 `atoms/retrieval-routing.md` §5 的 Contextual retrieve 补全作者正文解释。

### Step 3: 生成横向对比证据矩阵

按用户关切维度组织 Markdown 矩阵，每条主张附带可追溯出处（`<KEY>`、章节/图表编号、物理页码或 `ann_id`）：

```markdown
| 文献 (Key / Author Year) | 研究对象/模型 | 关键干预/参数 | 主要结果与定量指标 | 证据出处 (Section / Page / Annotation) | 局限与冲突点 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `<KEY>` Smith 2024 | ... | ... | ... | Results Fig.2 (p.5, ann_xxx) | ... |
```

在矩阵下方分两块总结：
1. **跨文献共识与参数边界**（仅基于已核验数据归纳区间与条件差异）
2. **方法学冲突、异质性与待核查缺口**（标注互相矛盾的结果及缺失数据）

### Step 4: Post-action 保存（可选）

若用户要求将矩阵或单条发现归档到项目知识库，跳转至 `molecules/capture-project-knowledge.md`（叙述矩阵走 `write-project-reading-log.md`，逐条引文走 `write-reading-log-jsonl.md` 或 `paperforge annotations promote`）。

---

## 禁止

- 禁止使用 `glob` / `grep` 扫 Vault 或绕过 CLI 自行拼接路径
- 禁止仅凭 stale `prior_notes` 填充证据矩阵单元格
- 禁止将“未报道该指标”写成“结果为阴性/无差异”
