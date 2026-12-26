# atom: update-paper-memory

维护单篇论文的 **Living Paper Memory Card（动态认知记忆卡片）**。存储于 SQLite (`paper_memory_cards` / `paper_memory_history`) 与工作区镜像 `<workspace>/ai/memory-card.json`，用于在多次跨会话讨论、精读与 PDF 批注间持续演化对论文的理解，而非堆积冗余对话记录。

---

## 核心原则

1. **Board-first 按分面懒加载（先看指针、按需 Pull，避免全量加载污染上下文）**
   在更新记忆前，先看 `paperforge_paper_board(paper_key=<KEY>)` 返回的 Tier 3 `living_memory` 折叠指针；仅对本次准备演化的目标 `facet`，调用 `paperforge_pull(paper_key=<KEY>, kind="memory", ids=["<facet>"])` 拉取该分面的既有内容（**不再默认调用完整 `paper-context` 或全量 `memory-card get`**）。
   - 如果该分面此前已沉淀了方法参数、硬伤或课题联想，在核对 Tier 1 原文后**自然衔接并深化**，而不是重新泛泛概括。
   - **安全红线**：`living_memory` 反映历史认知沉淀；任何数值与事实主张必须对照 Tier 1 原文/图表核实后再修订（`refine`）。

2. **Refine-Don't-Append（提炼覆盖，而非无限追加聊天记录）**
   每次讨论有新收获时，将“原有该维度记忆 + 本次新验证洞见”**重写融合成一段紧凑的高信息密度摘要**（建议每维度 2–6 句话，上限 4000 字符），严禁把原始 Q&A 对话整段贴入。

---

## 标准认知维度（Facets）

| `facet` 标识符 | 显示标签 | 记录重点 |
|---|---|---|
| `overview` | 文章概览 | 1–3 句话高密度总览本文核心科学问题、研究路径与主结论（将直接展示在 Obsidian 侧边栏顶部概览槽位） |
| `idea_logic` | 研究思路与逻辑链 | 核心假说、论证骨架、关键实验跃迁与主要结论 |
| `methods_params` | 实验技术与关键参数 | 模型/样本量、刺激参数/剂量/时间窗、测量指标、关键对照与复现坑点 |
| `research_craft` | 研究技巧与巧思 | 实验设计巧妙之处、阴性/挽救对照思路、统计或图表呈现技巧 |
| `critique_limits` | 硬伤、边界与存疑 | 样本/机制边界、逻辑跳跃、未解决的问题与审稿级质疑点 |
| `my_connection` | 课题迁移与灵感 | 与用户当前研究课题、实验方案或潜在引用的具体关联 |

> [!note] 若上述 6 个标准维度确实无法覆盖特殊主题，可使用 2–32 位小写字母/数字/下划线自定义 `facet`（如 `biomarker_panel`），优先复用标准维度以保持 Obsidian 面板整洁。

---

## 执行步骤

### 1. 按分面读取现有记忆（MCP-First）

1. 先从本会话已获取的 `paperforge_paper_board(paper_key=<KEY>)` 查看 Tier 3 哪些 `facet` 已有记录；
2. 仅对本次需要融合更新的 `facet`，调用 `paperforge_pull(paper_key=<KEY>, kind="memory", ids=["<facet>"])` 拉取该分面原文；若目标分面尚未建立，则直接写入。

> CLI 回退（仅无 MCP 环境）：`paperforge-daemon pull --vault "$VAULT" --key <KEY> --kind memory` 或通过 `paperforge-daemon --stdio` 调用 `["memory-card","get","<KEY>","--json"]`。

### 2. 融合更新有实质增量的维度

仅更新在本次交流/精读/PDF 批注中**产生了新洞见、新参数或纠正了旧认知**的维度：

- **MCP 首选**：调用 `paperforge_memory_refine(paper_key=<KEY>, facet="<facet>", content="...")`（支持自定义分面及批量 `facets` 更新）；
- **CLI 回退**（通过 `paperforge-daemon --stdio`）：
```bash
printf '{"id":1,"vault":"%s","argv":["memory-card","refine","<KEY>","--facet","<facet>","--content","<融合旧认知与新发现的紧凑总结，关键数据标注 [p.X / Sec. Y / Fig. Z]>","--json"]}\n' "$VAULT" \
  | paperforge-daemon --stdio
```

### 3. 输出要求

- 每条 `refine` 必须保持事实依据可追溯（引用页码、章节或图表编号）。
- `memory-card refine` 会自动递增该维度的 `revision` 并在 `paper_memory_history` 保留版本快照，同时递增 `.state-seq.json` 触发 Obsidian Dashboard 与 Base 工作台实时刷新。
- 更新完成后，用 1–2 句简短向用户反馈本次更新了哪些记忆维度与版本号（如 `已深化「硬伤、边界与存疑 (r2)」`）。
