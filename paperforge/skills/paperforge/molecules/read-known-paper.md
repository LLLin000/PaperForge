# read-known-paper

> [!warning] Safety Rules
> - 不要捏造论文未提及的内容
> - 不要把推断写成论文事实——严格区分"文献说了什么"和"我推断什么"
> - 引用原文时标注来源节点/章节
> - 论文未提及的内容明确说明"论文中未提及"

交互式文献问答。分为两个阶段：**A. 定位论文** → **B. 论文内 Q&A**。

> 检索决策由 `atoms/retrieval-routing.md` 决定。session 状态规则也定义在该 atom 中。

---

## Pre-flight Checklist

- [ ] `SKILL.md` §1b Pre-flight 全部通过（已调用 `paperforge_brief`，`capabilities.safe_read == true`）
- [ ] intent 已确定为 `read_known_paper`

---

## 阶段 A：定位论文与 Board-first 入口

用户可能给 zotero_key、DOI、标题关键词、作者+年份。

### Step A1: 定位唯一 `<KEY>`（仅当尚未掌握 Key）

- **MCP 首选**：调用 `paperforge_search(query="<identifier>")` 或 `paperforge_library_query` 定位候选；多候选时让用户选择，无结果时告知用户「未找到匹配论文」。
- **CLI 回退（仅无 MCP 环境，经 `paperforge-daemon --stdio`）**：
  ```bash
  printf '{"id":1,"vault":"%s","argv":["query-plan","<identifier>","--intent","locate","--json"]}\n' "$VAULT" \
    | paperforge-daemon --stdio
  ```
  仅用来解析出唯一 `<KEY>`，**不要再自动补调 `paper-context`**。

### Step A2: Board-first 钉死单篇（唯一默认入口）

拿到唯一 `<KEY>` 后、回答任何事实问题前，直接走 Board-first，**禁止默认加载完整 `paper-context`**：

1. `paperforge_brief(paper_key=<KEY>)` → 确认 `capabilities.safe_read` 与作业 `hints`；
2. `paperforge_paper_board(paper_key=<KEY>)` → 获取 Tier 1 状态（索引/结构树/图表清单）、Tier 2 用户信号（高亮与疑问指针）、Tier 3 折叠指针（只看指针，不默认展开历史记忆，避免历史 AI 结论污染上下文）；
3. 按任务需求直达原文工具：
   - 通读或查上下文：`paperforge_read_paper(paper_key=<KEY>, pages="1-4", with_anchors=true)`；
   - 单点事实/参数检索：`paperforge_retrieve(query="<question>", paper=<KEY>)`；
   - 图表或版面核对：`paperforge_view_pdf(paper_key=<KEY>, ...)`；
   - 仅当需要对照某条历史记忆/批注/日志正文时，按 ID 调用 `paperforge_pull` 懒加载。

- **记忆只做导航，不做证据**：`living_memory` / `prior_notes` 只能记入 `recheck_targets`，不得直接作为答案；每条事实回答必须追溯到本次回查的 Tier 1 原文锚点；若 Board 显示 `user_annotations.questions` 非空，优先关注用户划出的疑点并逐条回原文回应。
- **单篇范围钉死**：本 session 内 `retrieve` / `read_paper` 的 `paper` / `paper_key` 参数原样贯穿同一 KEY；KEY 非法/未知时停止并报错，不降级全库。
- **兼容回退（仅限无 MCP / 无 Board 环境）**：仅当 `paperforge_paper_board` 与 `paperforge-daemon paper-board` 均不可用时，才通过 `paperforge-daemon --stdio` 调用 `["paper-context","<KEY>","--json"]` 取基础元信息，且仍须回到原文核实。

### Step A3: 初始化 Q&A Session

展示论文信息，不加载全文：

```
已定位: <title> (<year>, <journal>)
作者: <authors> | Key: <KEY> | 领域: <domain>
正文可用: yes / no
StructureTree: available / unavailable

请问有什么问题？
```

如果 StructureTree 不可用，在后续章节级问答中：
- 不缓存 structure.nodes
- 报告"章节导航暂不可用"
- 仍可继续 scoped retrieve / fulltext 分析
- 回答中不声称章节位置已确认
## 阶段 B：论文内 Q&A

### 检索策略分类

本阶段所有 `retrieve --paper <KEY>` 复用阶段 A 已钉死的 KEY（`paper` 参数原样贯穿，不扩大到全库）。

#### 单事实问题

如"用了多少 Hz"、"样本量是多少"、"用的什么材料"、"随访多久"：

- **MCP 首选**：`paperforge_retrieve(query="<question>", paper="<KEY>")`
- **CLI 回退**（经 `paperforge-daemon --stdio`）：
  ```bash
  printf '{"id":1,"vault":"%s","argv":["retrieve","<question>","--paper","<KEY>","--json"]}\n' "$VAULT" \
    | paperforge-daemon --stdio
  ```

- 不重新调用 query-plan
- 不加载整篇 fulltext.md
- 不加载 StructureTree
- session 内的 `paper_key` 直接复用

#### 章节级 / 关系型问题

如"实验设计是什么"、"结果如何支持结论"、"Methods 和 Results 是否一致"：

直接复用阶段 A 中 `paperforge_paper_board(paper_key=<KEY>)` 已返回的 Tier 1 `StructureTree` 导航地图（**不再调用 `paper-context --structure`**），再做单篇深度检索或按页读原文：

- MCP 首选：`paperforge_retrieve(query="<question>", paper=<KEY>, deep=true)` 或 `paperforge_read_paper(paper_key=<KEY>, pages="<目标页码>", with_anchors=true)`；
- CLI 回退（经 `paperforge-daemon --stdio`）：
```bash
printf '{"id":1,"vault":"%s","argv":["retrieve","<question>","--paper","<KEY>","--deep","--json"]}\n' "$VAULT" \
  | paperforge-daemon --stdio
```
`--deep` 启用 BM25 + 向量混合检索，适用于跨章节关联查询。

#### 图表相关问题

如"Figure 3 表明什么"、"这张图在哪个章节讨论"：

先做初始检索（MCP 首选 `paperforge_retrieve(query="<用户原问题，包含 Figure 3>", paper="<KEY>")`，需要看原图时直接 `paperforge_view_pdf(paper_key="<KEY>", object_id="figure_003")`）：

- **CLI 回退**（经 `paperforge-daemon --stdio`）：
  ```bash
  printf '{"id":1,"vault":"%s","argv":["retrieve","<用户原问题，包含 Figure 3>","--paper","<KEY>","--json"]}\n' "$VAULT" \
    | paperforge-daemon --stdio
  ```

拿到 object hit 后，按 `atoms/retrieval-routing.md` §5 **Object Context Resolution Protocol** 处理：

- Caption 已直接回答问题 → 直接使用，标注"图表 caption 信息"
- 需要作者解释/正文论证 → 执行一次 contextual retrieve（MCP `paperforge_retrieve(query="Figure 3 <caption 关键词>", paper="<KEY>", deep=true)`，CLI 回退经 `paperforge-daemon --stdio` 调用 `["retrieve","Figure 3 <caption 关键词>","--paper","<KEY>","--deep","--json"]`），只取 `source_kind=body` 的结果作为正文讨论
- 同一 session 同一图不重复补查
#### 总结型 / 整篇问题

基于 `paperforge_paper_board(paper_key=<KEY>)` 的 StructureTree 导航地图，使用 `paperforge_read_paper(paper_key=<KEY>, pages="1-...", with_anchors=true)` 分页通读原文并按需调用 `paperforge_view_pdf` 核对关键图表（**不再默认调用 `paper-context --structure`**；仅无 MCP 时回退读取全文）。

---

### 回答原则

- 严格基于正文内容
- 引用原文时标注来源（node、章节）
- 论文未提及的内容明确说明"论文中未提及"
- 区分"文献说了什么"和"我推断什么"
- 不要整段逐字复制——用自己的话总结

---

## 保存与演进单篇记忆

1. **动态单篇认知沉淀（`atoms/update-paper-memory.md`）**
   若讨论中针对论文的实验技术参数、研究逻辑、巧思设计、审稿硬伤或课题启发产生了新的已核实洞见（或用户明确说"记住这个理解/记进这张文献卡片"）：
   - 按 `atoms/update-paper-memory.md` 用 `paperforge_pull(paper_key=<KEY>, kind="memory", ids=["<facet>"])` 读取现有分面，融合后调用 `paperforge_memory_refine(paper_key=<KEY>, facet="<...>", content="...")`（CLI 回退：经 `paperforge-daemon --stdio` 调用 `["memory-card","refine","<KEY>","--facet","<...>","--content","...","--json"]`）；
   - **禁止**把逐字问答对话直接贴进记忆卡片，始终提炼为紧凑的多维度认知演变摘要。
   - 若用户明确希望顺手在 PDF 原页高亮关键句段或图表，可路由至 `molecules/annotate-paper-pdf.md`。

2. **保存问答对 / 项目知识库**
   用户明确说"保存讨论"、"结束"、"归档项目"时：
   - **MCP 首选**：调用 `paperforge_log_write(kind="reading_log" | "project_log", ...)` 或跳转至 `capture-project-knowledge.md`；
   - **CLI 回退**：经 `paperforge-daemon --stdio` 调用 `reading-log --write` / `project-log --write`（参见 `atoms/write-reading-log-jsonl.md` 与 `atoms/write-project-log.md`）。

如果用户要求保存到项目知识库，跳转至 `capture-project-knowledge.md`。

---

## Session 缓存规则

```
paper_key：    整个 Q&A session 复用
structure：    第一次章节/总结问题后缓存，不清除
metadata：     不重复调用 paper-context
重置条件：     用户明确切换论文时重置全部
```

---

## 过渡路由

| 用户动作 | 路由目标 |
|---------|---------|
| 结束 Q&A | 提示保存后结束 |
| 保存讨论到项目知识库 | `capture-project-knowledge.md` |
| 切换论文 | 重置 session 状态 → 阶段 A |
