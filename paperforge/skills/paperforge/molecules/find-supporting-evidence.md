# find-supporting-evidence

为特定论点或问题查找文献中的证据支持。

> 检索决策由 `atoms/retrieval-routing.md` 决定。这个 molecule 只编排工作流和解释证据。

---

## Pre-flight Checklist

- [ ] `SKILL.md` §1b Pre-flight 全部通过（已调用 `paperforge_brief`，`capabilities.safe_read == true`）
- [ ] intent 已确定为 `find_supporting_evidence`
- [ ] `atoms/retrieval-routing.md` §5（Evidence Interpretation）已熟知

---

## 步骤

### Step 1: 解析证据需求与执行检索（MCP-First）

提取：
- **论点/问题**：需要支持的具体主张
- **范围**：是否限定特定论文、domain、作者
- **证据类型**：统计结果、方法引用、临床发现、机制解释

- **MCP 首选**：
  - 全库正文证据检索：`paperforge_retrieve(query="<user_query>", domain=..., deep=true)`（需要翻页用 `offset`）
  - 零结果回退（至多一次）：`paperforge_search(query="<user_query>", evidence=true)`
- **CLI 回退（仅无 MCP 环境）**：
  ```bash
  paperforge --vault "$VAULT" query-plan "<user_query>" --intent content --json
  ```
  打开 `atoms/retrieval-routing.md`，按 **Planner Protocol**（§2）和 **Safe Executor**（§3）执行 `data.primary`。

### Step 2: 评估结果

按 `atoms/retrieval-routing.md` §4（Exactly-One-Fallback Protocol）评估结果。
可能的 fallback trigger 为 `zero_results` 或 `no_direct_answer`。
本 molecule 不重新定义 trigger 规则。

### 有正文证据时（scope=library, primary=retrieve）
#### 如果 zero_results 且 fallback 为 null

告知用户"未检索到相关内容"。

### Step 3: Paper scope

当 scope=paper 时（已锁定单篇 `<KEY>`），先用 `paperforge_paper_board(paper_key=<KEY>)` 钉死单篇（KEY 非法/未知直接报错停止，不降级全库），再执行：

- **MCP 首选**：`paperforge_retrieve(query="<question>", paper="<KEY>")`
- **CLI 回退**：
  ```bash
  paperforge --vault "$VAULT" retrieve "<question>" --paper <KEY> --json
  ```

- 只查该论文
- `fallback=null`（paper scope 不执行 fallback）
- 无全文 → 报告"本文无可用正文"
- 零结果 → 报告"本文未检索到相关内容"
- 不能再 search 其他论文
- 引用作答前必须用 `paperforge_read_paper(with_anchors=true)` 回查原文锚点；`living_memory` 只做导航。
- 若命中 `status.asset_status == "hold"`，提示资产待刷新而不直接引用；优先采信 `status.localization_tier` 为 `L3`（Exact）或 `L2`（Page）的 `pdf_anchor` 证据，需要更多候选时用 `--offset` / `paperforge_retrieve(offset=...)` 翻页，需要跨篇扩展时调用 `paperforge_related(paper=<KEY>)`。

单事实问题（"用了多少 Hz"、"样本量多少"）直接用 `retrieve --paper KEY`。
不需要加载整篇 fulltext.md，不需要 StructureTree。

### Step 4: 展示证据

**正文证据区块**（来自 retrieve primary）：

```text
找到 N 条与 "<论点>" 相关的正文证据：

=== Smith 2024 (ABC12345) ===
[1] Introduction · section_title="Background"
    structure_resolved: true
    "…electrical stimulation parameters included 75 Hz frequency…"
```

**object / 图表证据**（来自 retrieve primary）：

打开 `atoms/retrieval-routing.md` §5 的 **Object Context Resolution Protocol**。
判断 caption 是否直接回答用户问题。如果需要作者解释或正文论证，执行一次
contextual retrieve，合并展示。

**元数据候选区块**（来自 search --evidence fallback）：

```text
evidence_status: metadata_only
fulltext_verified: false

[1] ABC12345 | Smith 2024 | 论文标题
[2] DEF67890 | Jones 2023 | 论文标题
```

两个区块不混合。metadata candidate 不显示章节位置，不显示正文摘要。
