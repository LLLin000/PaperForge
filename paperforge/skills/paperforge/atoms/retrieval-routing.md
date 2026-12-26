# retrieval-routing

**Agent 检索决策的唯一事实源。**

这个 atom 定义 Agent 如何调用 PaperForge 检索后端：
1. 判断本次检索的意图
2. 通过 planner 决定执行路径
3. 安全执行一条命令
4. 最多执行一次 fallback（由 trigger 类型决定）
5. 解释结构化结果

> 这是检索路由的**单一权威协议**。molecules 不复制、不绕过这套规则。

---

## 1. Intent Determination

每次检索从三个意图中选定一个：

| Intent | 含义 | 对应用户问题 |
|--------|------|-------------|
| **locate** | 定位一篇已明确的论文 | "帮我找 DOI 10.1234/abcd 的论文"、"查 Smith 2024" |
| **discover** | 发现一批相关论文 | "找 PTOA 相关的文献"、"骨科 collection 里有什么" |
| **content** | 查找正文中的事实/参数/证据 | "这篇用了多少 Hz"、"支持 galvanotaxis 的证据" |

注意：这是**一次检索动作**的 intent，不是 molecule 名称。
molecule 决定工作流编排；retrieval-routing 只决定这一次调用哪条 CLI 路径。

---

## 2. Planner Protocol

**MCP 环境优先直接调用 `paperforge_search` / `paperforge_retrieve` / `paperforge_paper_board`；在无 MCP 的纯 CLI 回退环境，第一步通过 `paperforge-daemon --stdio` RPC 调用 `query-plan`，不要自行猜测命令。**

```bash
printf '{"id":1,"vault":"%s","argv":["query-plan","<user_query>","--intent","<locate|discover|content>","--json"]}\n' "$VAULT" \
  | paperforge-daemon --stdio
```

读取以下固定字段：

```
data.intent          — 回显本次检索意图
data.query           — 原始用户输入（fallback 时用作备选 query）
data.scope           — "paper"（单篇范围）| "library"（全库范围）
data.paper_key       — scope=paper 时的 paper identifier；scope=library 时为 null
data.primary         — 推荐命令 + 规范化执行参数
data.fallback        — 触发声明条件时的备选（非零结果专用）
```

`data.primary.args` 中包含 primary 的规范化执行参数（含经过 planner 规整的 query）：

```json
{
  "command": "search",
  "args": {
    "query": "Smith",           // 规整后的执行 query（不是原始输入）
    "year_from": 2024,
    "year_to": 2024,
    "limit": 10
  }
}
```

`data.fallback` 结构：

```
{
  "command": "search" | "retrieve",
  "mode": "evidence" | "content" | null,
  "triggers": ["zero_results", "no_direct_answer"]
}
```

`mode=evidence` 表示 fallback 应使用 `search --evidence`。
`mode=content` 表示 fallback 应使用 `retrieve`。
### 不再读取的字段（后端已移除，molecules 不得引用）

```
recommended_primary     ← 已简化为 data.primary
query_class             ← 已移除
suggested_modes         ← 已移除
query_writing_rules     ← 已移除
```

---

## 3. Safe Command Executor

`data.primary.command` 和 `data.primary.args` 必须按以下规则映射为 MCP 工具调用（或 `paperforge-daemon --stdio` 的 `argv`）。

### 命令白名单

只允许以下三个命令。planner 返回其他命令时停止并报告 contract mismatch，不要自行猜测。

| command | MCP 工具 / `paperforge-daemon --stdio` `argv` 形式 |
|---------|----------|
| `paper-context` | MCP `paperforge_paper_context(paper_key=<args.key>)` / `argv`: `["paper-context", "<args.key>", "--json"]` |
| `search` | MCP `paperforge_search(query=<args.query>, ...)` / `argv`: `["search", "<args.query>", "--domain", "...", "--year-from", "...", "--year-to", "...", "--ocr", "...", "--limit", "...", "--json"]` |
| `retrieve` | MCP `paperforge_retrieve(query=<args.query>, paper=<args.paper>, ...)` / `argv`: `["retrieve", "<args.query>", "--paper", "<args.paper>", "--deep", "--limit", "...", "--json"]` |

### Query 来源规则

**primary 使用 `primary.args.query`（planner 规整后的执行 query）。**
**fallback 使用 `plan.query`（原始用户输入）。**

示例：用户输入"帮我找 Smith 2024 cartilage"：

```json
{
  "query": "帮我找 Smith 2024 cartilage",
  "primary": {
    "command": "search",
    "args": {"query": "Smith", "year_from": 2024, "year_to": 2024, "limit": 10}
  }
}
```

正确渲染：

```bash
# MCP: paperforge_search(query="Smith", year_from=2024, year_to=2024, limit=10)
printf '{"id":1,"vault":"%s","argv":["search","Smith","--year-from","2024","--year-to","2024","--limit","10","--json"]}\n' "$VAULT" \
  | paperforge-daemon --stdio
```

错误渲染（使用原始输入）：

```bash
# ❌ 错误—query 是原始用户输入，不是规整后的执行 query
# paperforge_search(query="帮我找 Smith 2024 那篇关于 cartilage 的论文")
```

**当 `retrieve` 的 `primary.args` 不含 `query` 字段时**，回退到 `plan.query`：

```json
{
  "query": "75 Hz frequency",
  "primary": {
    "command": "retrieve",
    "args": {"paper": "ABCDEFGH"}
  }
}
```

渲染：

```bash
# MCP: paperforge_retrieve(query="75 Hz frequency", paper="ABCDEFGH")
printf '{"id":1,"vault":"%s","argv":["retrieve","75 Hz frequency","--paper","ABCDEFGH","--json"]}\n' "$VAULT" \
  | paperforge-daemon --stdio
```

### Fallback mode 渲染

fallback 使用 `plan.query`（原始输入），不读取 `primary.args.query`。

| fallback.mode | CLI 参数 |
|--------------|----------|
| `"evidence"` | `--evidence` |
| `"content"` | （无额外 flag，用标准检索） |
| `null` | （无额外 flag） |

```bash
# fallback.command == "search", fallback.mode == "evidence"
# MCP: paperforge_search(query="<plan.query>", evidence=true)
printf '{"id":1,"vault":"%s","argv":["search","<plan.query>","--evidence","--json"]}\n' "$VAULT" \
  | paperforge-daemon --stdio

# fallback.command == "retrieve", fallback.mode == null
# MCP: paperforge_retrieve(query="<plan.query>")
printf '{"id":1,"vault":"%s","argv":["retrieve","<plan.query>","--json"]}\n' "$VAULT" \
  | paperforge-daemon --stdio
```

### scope safety guard

当 `scope=paper` 时，即使 planner 返回的 fallback 存在，Agent 也**不执行** fallback（见第 4 节）。

---

## 4. Exactly-One-Fallback Protocol

### 状态机

```text
1. 执行 primary 命令（按 §3 渲染）

2. 评估 primary 结果：
   a. ok=false（INTERNAL_ERROR / 系统错误）
      → 报告错误和 repair action（如有）
      → 不把系统错误伪装成"零结果"
      → 不触发 fallback

   b. ok=true，matches 为空
      → trigger = "zero_results"
      → 进入步骤 3

   c. ok=true，matches 非空，但没有正文证据能回答用户问题
      → trigger = "no_direct_answer"
      → 进入步骤 3
      判断标准：所有 match 的 text 字段均不包含与问题直接相关的内容
      禁止纯粹因分数低而认定 no_direct_answer

   d. ok=true，有匹配且能回答用户问题
      → trigger = "satisfied"
      → 直接返回，不触发 fallback

3. 检查 trigger 是否在 data.fallback.triggers 中：
   a. trigger 在列表中 且 scope=library
      → 执行一次 fallback（按 §3 渲染，含 fallback.mode）
   b. trigger 不在列表中 或 scope=paper
      → 不触发 fallback
      → zero_results：报告"未检索到相关内容"
      → no_direct_answer：报告"检索到的结果未直接回答问题"

4. fallback 结束后不再二次 fallback，不再重新调用 query-plan
```

### 硬规则

- 最多一次 fallback
- `ok=false` 时不触发 fallback
- `scope=paper` 时永远不得扩大到 library
- fallback 后不再调用 query-plan
- fallback 后不再触发第二条 fallback

---

## 5. Evidence Interpretation

### body 结果（正文）

```yaml
source_kind: "body"
structure_resolved: true
  → 该片段已被映射到某个结构节点
  → section_title / section_level / part_ordinal 可用
  → Agent 仍必须阅读 text，判断它是否直接支持用户问题
  → structure_resolved=true 不代表"该文本正确"或"支持用户的主张"

source_kind: "body"
structure_resolved: false
  → 内容存在，但章节所有权未确认
  → 慎用，必须标注"章节位置未确认"

body 结果包含:
  - text: 匹配正文片段
  - node_id: structure tree 节点 ID
  - structure_path: 章节路径数组
```

### object 结果（图表）

```yaml
source_kind: "object"
object_kind: "figure" | "table"
  → 图或表证据
  → object_kind 区分类型

structure_resolved: false（默认）
  → 图表章节归属未确认，这是正常状态
  → 不等于不可用——见下方 Object Context Resolution Protocol

object 结果包含:
  - object_label: "Figure 2" / "Table 1"
  - caption_text: caption 正文
  - text: 图表标签 + caption + 附近正文
  - page_span: [开始页, 结束页]（存在时）
  - node_id: ""（通常为空）
```

### Object Context Resolution Protocol

object hit 的 `structure_resolved=false` 不意味着它不可用，而是需要**按需**补正文上下文。

#### 判断流程

```text
收到 source_kind=object 的 hit：

1. 读取 object_label、caption_text、object_kind，以及可选的 page_span

2. 判断 caption 是否已直接回答用户问题：
   ├── 是 → 直接使用
   │        标注为"图表 caption 信息"
   │        不追加检索
   └── 否 → 进入步骤 3

3. 判断是否需要作者解释/章节语境/正文论证：
   ├── 需要 → 在同一 paper scope 内补查正文引用
   │          执行一次 contextual retrieve（见下方）
   └── 不需要 → 仅展示 caption

4. 合并 object hit 与正文引用

5. 找不到正文引用时：
   → 仍可展示 caption
   → 明确说明"未检索到正文中的直接讨论"
```

#### 哪些情况触发补查

| 触发 | 不触发 |
|------|--------|
| 用户问"这张图说明什么" | caption 已包含所需参数 |
| Caption 相关但不足以支持主张 | 用户只要求列出图表 |
| 章节位置对回答重要 | object hit 仅是候选（未确定相关） |
| 需要区分结果与讨论（同一图在不同章节的引用） | discover 工作流 |
| | deep analysis Pass 2 已逐图处理 |
| | 本 session 已补查过同一 object_label |

#### Contextual retrieve 方法

```bash
# MCP 首选: paperforge_retrieve(query="<normalized object_label> <caption 核心术语>", paper="<KEY>")
printf '{"id":1,"vault":"%s","argv":["retrieve","<normalized object_label> <caption 核心术语>","--paper","<KEY>","--json"]}\n' "$VAULT" \
  | paperforge-daemon --stdio
```

规则：

- query 使用规范化后的 object_label（如 "Figure 3"） + caption 的 2–4 个高信息词
- 只将 `source_kind=body` 的结果视为正文讨论
- contextual retrieve 再返回 object hit 时忽略
- 不递归补查
- 最多一次 CLI 调用

#### 调用数量控制

- 每个 object 最多执行一次 contextual retrieve
- 同一 object_label 每个 session 最多补查一次
- 单次用户问题最多对两个 object 执行补查
- 只对最终准备用于回答的 object 做补查

## Session State

```text
paper-key：session 生命周期内复用
  - session 内再次出现同一 paper_key 的请求，直接 retrieve --paper KEY
  - 不重新调用 query-plan，不重新加载 structure

structure：成功后不清除
  - 第一次 paper-context --structure 后缓存
  - 后续同一 paper 的结构问题直接用缓存回答

metadata：不重复调用 paper-context
  - title、first_author、year 从首次 paper-context 或 search 结果保存

重置条件：
  - 用户明确切换论文时重置全部 session state
```

### metadata 候选项

```yaml
来自 search 命令（无 --evidence）:
  fulltext_available: false
  body_units_count: 0
  ocr_status: "pending"
  → 仅元数据候选项，不是正文验证
  → 标注为"metadata candidate — fulltext not yet available"

来自 search --evidence ：
  → data.evidence_status: "metadata_only"（顶层字段）
  → data.fulltext_verified: false（顶层字段）
  → data.metadata_candidates[]: 候选项列表
  展示时与正文 evidence 分两个区块，不混合
```

### 不存在正文时的边界

```yaml
paper scope + fulltext_unavailable:
  → 明确报告限制，不搜索其他论文
  → 不虚构引用位置或片段
```

---

## 检索命令说明

### `paper-context` — 论文完整上下文

```
paper-context <KEY> --json
  → paper 元数据 + 状态 + 关联笔记 + prior_notes + user_annotations (total/questions/highlights)

paper-context <KEY> --structure --json
  → 附加 StructureTree（论文章节导航地图）
  structure 可能为 null（OCR 不可用等场景）
  → 此时不使用 node/path 导航，工作流继续

StructureTree 是导航地图，不是全文内容替代品：
  - 用于确定章节父子关系、document order、图表所在章节
  - 不能仅靠 StructureTree 回答事实性问题
```

### `search` — 元数据全文搜索

```text
search "<query>" [--domain D] [--year-from Y] [--year-to Y] [--ocr S] [--limit N] --json
  → data.matches[]: zotero_key, title, first_author, year, journal, domain
    fulltext_available, body_units_count, ocr_status

search "<query>" --evidence --json
  → 顶层字段：data.evidence_status, data.fulltext_verified
     data.metadata_candidates[]: zotero_key, title, first_author, year
  fallback.mode=evidence 时使用此形式
```

### `retrieve` — 正文内容检索

```text
retrieve "<query>" [--paper KEY] [--deep] [--limit N] [--offset M] --json
  → data.matches[] / data.evidence[] (DS-1B EvidenceResult):
    zotero_key, unit_id, source_kind, structure_resolved,
    node_id, structure_path, section_title, section_level, part_ordinal,
    text, score,
    pdf_anchor (page, rects, grounding_tier, status, anchor_id, confidence),
    status (localization_tier: L3|L2|L1|L0, asset_status: ready|hold),
    object_kind, object_label, caption_text（仅 object）

--paper KEY: 限定到单篇论文
--offset M: 跳过前 M 条排序结果用于翻页
--deep: 全并集混合检索模式（FTS5 BM25 + body/object 向量融合），适用于需要跨章节关联的查询；未构建向量索引时仍可安全回退到 BM25 检索
```

- 质量守卫：若 `status.asset_status == "hold"`，标注 OCR 资产待重建，不将该命中作为精确原文引用；仅 `localization_tier == "L3"` 或 `"L2"` 可直接用于 `paperforge_view_pdf` / PDF 页内高亮跳转。

### `related` / `paperforge_related` — 论文关联网络发现（DS-3）

```text
related "<paper>" [--limit N] [--min-score F] [--mode hybrid|bm25] --json
MCP: paperforge_related(paper=KEY, limit=10, mode="hybrid")
  → data.center, data.related[] (score, primary_type, relation_types, signals, bridge_evidence[]), data.graph{nodes, edges}
```

用于从一篇核心论文向外扩展（同质方法、直接引文、同领域/集合关联）并获取跨篇 `bridge_evidence`。

### `query-plan` — 检索规划器

```text
query-plan "<query>" --intent <locate|discover|content> --json
```

query-plan 不取数据。它只返回意图分类 + 推荐的执行路径 + fallback 规则。
所有数据由 paper-context、search、retrieve 三个执行命令返回。

---

## 6. Board-first 单篇守卫（Wave 2A，MCP-First）

`query-plan` / `paper-context` / `search` / `retrieve` 是**全库检索与 CLI 回退**路径；一旦范围收敛到单篇论文（scope=paper、有唯一 KEY），事实链切换到 Board-first：

```text
paperforge_brief(paper_key=KEY) → paperforge_paper_board(paper_key=KEY)
  → paperforge_read_paper(paper_key=KEY, with_anchors=true) [+ 按需 paperforge_view_pdf]
  → paperforge_pull 仅按 ID 懒加载 Board 折叠项
```

- `paperforge_paper_context` 只提供 `user_annotations` / `living_memory` 指针与结构树；记忆只做导航（记入 `recheck_targets`），不当证据。
- `retrieve` 的单篇参数名统一为 **`paper`**（MCP `paper` / CLI `--paper`），primary 与 fallback 必须原样贯穿同一 KEY。
- KEY 非法/未知/解析失败 → 直接报错停止；**严禁静默降级为全库检索**（`scope=paper` 永不执行 library fallback，见 §4 硬规则）。
- CLI 无 MCP 环境回退：`paperforge-daemon paper-board --vault <DIR> --key <KEY>` / `pull --key <KEY> --kind ...` / `agent-brief --paper <KEY>`。

---

## 与旧系统的关系

这个 atom 取代了旧版本的 Ladder A/B/C/D 多臂检索系统：

| 旧机制 | 新机制 |
|--------|--------|
| 手动 embed status → 选 Arm | query-plan 决定 primary |
| 并行组合 retrieve + search | primary → 一次 fallback |
| rg / grep evidence ladder | structure 字段 + Agent 判断 |
| retrieve 只是"候选" | retrieve 输出包含结构坐标 |

旧文档中涉及的 `data.chunks`、`content-discovery`、`scoped-fetch`、`recommended_primary`、`Arm 1/2/3` 均已废弃。
