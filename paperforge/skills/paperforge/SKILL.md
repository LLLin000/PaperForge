---
name: paperforge
description: >
  Research Memory Runtime — 文献搜索、精读、PDF 批注、问答、阅读笔记、
  工作记录、方法论提取。Triggered by:
  pf-deep pf-paper pf-sync pf-ocr pf-status,
  "精读" "批注" "标注 PDF" "找文献" "搜文献" "文献问答" "读一下" "看看这篇"
  "讨论" "记录阅读" "记录工作" "总结会话" "提取方法论"
  "记一下" "保存这次" "找证据" "找75 Hz" "找支持" "collection" "库里".
source: paperforge
skill_version: 2026-11-28.1
skill_api_version: 3
---
# PaperForge — Research Memory Runtime

PaperForge 将文献、阅读痕迹、工作过程、方法论和产物
组织成可检索、可复核、可由 agent 调用的研究记忆。

**触发原则：只要用户意图涉及以下任一类，必须调用 paperforge skill：**

- 文献库 / vault 中的论文检索、collection / domain 盘点
- 已知论文的定位、阅读、问答、/pf-paper
- 正文内容、术语、参数、方法、支持证据的查找
- 单篇论文精读、/pf-deep
- PaperForge 阅读笔记、项目日志、方法论卡片保存、PDF 批注

---

## 1. MCP-First 工作流（首选入口 — 零引号转义问题）

**第一步始终直接调用 `paperforge_brief`**（如已锁定单篇论文，传入 `paper_key`），一次性获取库路径、能力状态（含 `index_counts`）、活跃作业与高优先级提示。

核心 MCP 工具全集（16 个，参数细则以 MCP Tool Schema 为准）：

| 类别 | MCP 工具 | 用途 |
|---|---|---|
| 状态板与按需拉取 | `paperforge_brief` / `paperforge_library_query` / `paperforge_paper_board` / `paperforge_pull` | 会话交接、分页盘点、单篇轻状态板（Tier 1 索引、Tier 2 用户信号、Tier 3 折叠指针）与按 `ids` 懒加载 |
| 检索与关联发现 | `paperforge_search` / `paperforge_retrieve` / `paperforge_related` | 元数据 FTS5、全库/单篇正文 BM25+向量检索，以及基于局部质心与引文的相关论文及桥接证据发现 |
| 读原文与看原图 | `paperforge_read_paper` / `paperforge_view_pdf` / `paperforge_paper_context` | 已建库论文由 Rust 直接返回 `[p.N·anchor_id]` 与图表清单，未建库/失效回退原生 PDF；按需调 `paperforge_view_pdf` 直接查看图表/区域 PNG |
| 批注读写 | `paperforge_annotate_batch` / `paperforge_annotations` | `dry_run`+`strict` 证据校验与原子提交（支持 `anchor_id`、`linked_anchors`、`kind` 枚举 `highlight\|underline\|area\|margin\|visual` 与 Mermaid/SVG）；`list`/`adopt`/`clear_agent`/`delete` |
| 记忆与日志 | `paperforge_memory_refine` / `paperforge_log_write` | 演化 Living Paper Memory Card（含自定义分面与批量更新）；写入 `reading_log`（含 `context` 与物理页码溯源）/ `project_log` / `methodology` |
| 精读与流水线作业 | `paperforge_deep_read` / `paperforge_job` | `paperforge_deep_read`（`action`: `prepare` / `validate` / `finalize`, `key`）让 MCP-only Agent 零 Shell 完成三阶段精读与 `deep_reading_status: "done"` 收尾；`paperforge_job` 查询或触发 `status` / `ocr` / `embed` / `sync` / `reconcile` / `cancel` |

> **CLI 回退（仅在无 MCP 的纯终端环境使用）**：`paperforge-daemon agent-brief --vault "$VAULT" --json` / `paperforge-daemon paper-board --vault "$VAULT" --key <KEY>` / `paperforge-daemon pull --vault "$VAULT" --key <KEY> --kind <KIND>`，或通过 `paperforge-daemon --stdio` JSON-RPC 发送 `{"id":1,"vault":"$VAULT","argv":[...]}`；在 Windows PowerShell 传中文/多行 JSON 时优先使用 `--input <file>` 或 stdin `--input -`。

## 1a. 权威分层、科研底线与按需探索原则

1. **三层信息权威划分（防止旧 AI 结论污染判断）**：
   - **Tier 1（原文与原图，最高权威）**：`paperforge_read_paper` 输出的 `[p.N·anchor_id]`、Structure Tree、图表清单及 `paperforge_view_pdf` 原图；
   - **Tier 2（用户意图）**：用户自己在 PDF 划的 `user_questions` 与高亮；
   - **Tier 3（二手参考）**：历史 `living_memory`、旧 AI 批注与 `reading_log`。`paperforge_paper_board` 默认只给指针，仅在你需要对比演化或核查前次判断时用 `paperforge_pull` 按 ID 拉取，严禁未回查 Tier 1 原文就直接沿用历史总结。
2. **过程自由、结果严谨**：
   - 不必每篇论文都机械走同一套固定条数；根据用户提问与论文研究设计（如临床试验 / 影像组学 / 机制研究 / 综述），自主规划需核查的关键维度与页码范围；
   - 系统深读或跨段核查时，应核对样本量、分组/部位、验证口径与主要指标，遇到前后矛盾时保留双方逐字原文并用 `linked_anchors` 双向互链，不擅自挑选单一口径。
   - **「已定位原文」不等于「解读正确」**：写批注前建议 `dry_run=true, strict=true` 预校验定位，无法定位时严禁硬猜高亮。

## 1b. Pre-flight Checklist（强制门禁）

**进入任何 molecule 之前，必须核对以下事项：**

- [ ] **handoff completed**：已通过 `paperforge_brief` 拿到 `data.capabilities` 与 `data.hints`
- [ ] **respect blocked_actions & hints**：
  - `capabilities.safe_read == false`：禁止路由到 discover-papers、read-known-paper、deep-analyze-paper
  - `capabilities.safe_write == false`：禁止路由到任何日志/记忆/批注写入操作
  - 有 `has_pdf == true` 的论文**无需等待 OCR**：可直接调用 `paperforge_read_paper` 分页读取原生 PDF 文本，并用 `paperforge_annotate_batch` 完成定位批注；仅当 `has_pdf == false` 时才禁止 PDF 批注
  - 若 `hints` 中存在正在执行的作业（如 `job.ocr.running` / `job.sync.running`），避免重复触发同类作业
- [ ] **intent identified**：用户意图已映射到一个顶层 research intent
- [ ] **molecule selected**：已路由到对应的 `molecules/<intent>.md`
- [ ] **board-first 就绪**：单篇范围走 §1c（`brief → board → read_paper → 按需 view_pdf/pull`），记忆只做导航；`paper` 参数原样贯穿，非法 KEY 不降级全库。

> **检索路由原则**：执行语义和 fallback 规则以 `atoms/retrieval-routing.md` 为准；MCP 优先使用 `paperforge_search` / `paperforge_retrieve` / `paperforge_library_query`；若使用 CLI `query-plan`，统一使用 `--intent <locate|discover|content>`（`known-paper` 为 `locate` 的别名）。
## 1c. Board-first 路由（Wave 2A：单篇走 Board，全库走检索）

单篇范围（用户已指向一篇论文：key/DOI/标题唯一命中）必须走 Board-first，不得直接跳进检索或记忆：

1. `paperforge_brief(paper_key=<KEY>)` → 拿 `capabilities` 与 `hints`（阻塞/作业状态）；
2. `paperforge_paper_board(paper_key=<KEY>)` → 单篇轻状态板：Tier 1 索引状态/结构树/图表清单、Tier 2 用户信号、Tier 3 折叠指针（只看指针，不展开）；
3. 事实断言必须回 Tier 1 原文：`paperforge_read_paper(paper_key=<KEY>, with_anchors=true)` 分页读原文，图表/版面疑点按需 `paperforge_view_pdf` 核对；
4. `paperforge_pull` 仅按 ID 懒加载 Board 上已折叠的 facet/annotation/log/object。**禁止在 `paperforge_paper_board` 之后默认再调用 `paperforge_paper_context`**；`paperforge_paper_context` 仅作为无 MCP/Board 时的兼容回退，或旧 `pf_deep.py` 明确需要路径字段时按需调用，且绝不作为证据来源。

- **记忆只做导航，不做证据**：`living_memory` / 旧 AI 批注 / `reading_log` 只能决定优先复查什么（记入 `recheck_targets`），任何事实回答都必须标注已回 Tier 1 原文复核（见 §3）。
- **单篇范围钉死**：`paperforge_retrieve` 使用 `paper=<KEY>`；`paperforge_read_paper` 使用 `paper_key=<KEY>`。检索回退也必须保留同一论文范围；KEY 非法或未知时停止，不降级为全库检索。
- 全库范围（discover / 未指向单篇的 evidence）仍走 `atoms/retrieval-routing.md` 的 planner → primary → 至多一次 fallback；一旦用户选中单篇，立即切回 Board-first（见 `molecules/read-known-paper.md` 阶段 A）。

## 2. 意图路由

用户输入按以下顺序判定并路由到 molecule。

### A. 机械命令（不经过 research intent routing）

| 用户说        | 动作                                                       |
| ------------- | ---------------------------------------------------------- |
| `/pf-sync`    | 调用 `paperforge_job(action="sync")`（CLI 回退 `paperforge sync --json`），解释结果 |
| `/pf-ocr`     | 调用 `paperforge_job(action="ocr", ...)`（CLI 回退 `paperforge ocr --json`），解释结果 |
| `/pf-status`  | 调用 `paperforge_job(action="status")` 或 `paperforge_brief`（CLI 回退 `paperforge status --json` / `runtime-health --json`） |

### B. 研究命令别名

| 用户说      | 路由到的 intent              |
| ----------- | ---------------------------- |
| `/pf-deep`  | `deep_analyze_paper`         |
| `/pf-paper` | `read_known_paper`           |

### C. 顶层研究意图（按判定顺序）

1. **`capture_project_knowledge`** — 直接保存/归档/提取（用户说"记一下"、"保存这次"、"提取方法论"）
2. **`annotate_paper_pdf`** — 用户明确要求给某篇论文做 PDF 批注 / 领读标注（"批注这篇"、"在 PDF 上标出逻辑链/实验参数/硬伤"、`molecules/annotate-paper-pdf.md`）
3. **`deep_analyze_paper`** — 用户明确要求精读（出现"精读"、"深度分析"、"完整分析"、"Keshav"等动作词时，优先于普通问答）
4. **`synthesize_evidence_matrix`** — 用户要求横向对比多篇文献、归纳参数窗或生成证据矩阵（"横向对比"、"证据矩阵"、"compare papers"）
5. **`read_known_paper`** — 用户给定了明确的 paper（key/DOI/标题），但未要求精读
6. **`discover_papers`** — 用户要找一批论文（"找XX的文章"、"collection里有什么"）
7. **`find_supporting_evidence`** — 用户要找具体证据/参数/术语（"找75 Hz"、"找支持这句话的依据"）

**判定顺序（必须严格按此顺序执行）：**

```text
0. 处理机械命令（A 节）
1. 处理别名（B 节）→ deep_analyze_paper / read_known_paper
2. 如果用户要求保存/归档/从上下文提取 → capture_project_knowledge
3. 如果用户明确要求对论文 PDF 划线/打批注 → annotate_paper_pdf
4. 如果用户明确要求精读（含"精读"、"深度分析"、"Keshav"等词）→ deep_analyze_paper
5. 如果用户已指向单一论文但未要求精读 → read_known_paper
6. 如果用户想要论文列表 → discover_papers
7. 如果用户想要证据/支持 → find_supporting_evidence
8. 如果意图无法判定 → 打开 atoms/clarify-user-intent.md
   注意：如果多个 intent 同时匹配（如"找这篇的证据然后保存"），**除非某个 intent 明显主导**，否则也走 clarify；不要硬猜。
9. post-action：molecule 输出后，如果用户要求保存 → capture_project_knowledge
```

### D. Clarify 回退

- 不能稳定判定 intent 时，打开 `atoms/clarify-user-intent.md`
- 最多两轮

未知或拼错的 `/pf-*` 命令不要静默掉进 `project-engineering`，必须明确提示用户命令不存在或请澄清意图。

---

## 3. Reading-Log Safety Rule — 全局规则，所有 workflow 必须遵守

Reading-log 不是事实源。它记录的是**之前的关注点、解读和预期用途**。

当存在 prior reading-log 时：
1. 用它决定**优先复查什么**，不是用它回答用户问题
2. 重新打开**原文/图表/表格**（通过 `paperforge_read_paper` 或 `paperforge_retrieve`），核实之前的解读
3. 确认的，说明"已回原文复核"
4. 被推翻的，创建 correction note
5. **绝对禁止**仅根据 reading-log 内容回答事实性问题

---

## 4. 全局禁止规则

- **禁止自行拼接文件路径**。所有读取、批注与写入通过 MCP 工具或 PaperForge CLI 完成。
- **禁止绕过工具直接扫描库文件**。检索用 `paperforge_search` / `paperforge_retrieve`，不用 glob/grep 扫库。
- **禁止在未查看 `paperforge_paper_board` 并用 `paperforge_read_paper`（`with_anchors=true`）回查原文前对已知论文下结论**（`paperforge_paper_context` 只给记忆/批注指针与结构树，不算回查）。

---

## 文件结构

```
paperforge/skills/paperforge/
├── SKILL.md              ← 本文件（compound：MCP-First 路由 + 全局规则）
├── molecules/            ← 1 molecule = 1 intent 的完整执行流程
│   ├── read-known-paper.md
│   ├── annotate-paper-pdf.md
│   ├── discover-papers.md
│   ├── find-supporting-evidence.md
│   ├── deep-analyze-paper.md
│   ├── synthesize-evidence-matrix.md
│   └── capture-project-knowledge.md
├── atoms/                ← 可复用子步骤
│   ├── clarify-user-intent.md
│   ├── retrieval-routing.md
│   ├── update-paper-memory.md
│   ├── write-reading-log-jsonl.md
│   ├── write-project-reading-log.md
│   ├── write-project-log.md
│   ├── extract-methodology-card.md
│   └── chart-reading/
├── scripts/
│   ├── pf_bootstrap.py
│   └── pf_deep.py
└── workflows/
    └── project-engineering.md
```
