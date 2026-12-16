# deep-analyze-paper

> [!warning] Safety Rules
> - **禁止主动加 `--force`** — 只有用户明确要求重读时才能用
> - **禁止猜测 `--figures N`** — N 必须来自 Step 1 prepare 输出的实际数字
> - **禁止重复跑 `prepare`** — prepare 只跑一次。跑了两次以上 → 检查 note 结构是否被破坏
> - 不要在 Pass 1 完成前碰 Pass 2/3
> - 不要把推断写成文献事实——区分"作者说了 X"和"我推断 Y"
> - 不要跨 figure 写综合判断（Pass 2 逐图，Pass 3 才做综合）
> - validate 失败超过 3 轮 → 执行自查清单，不要盲目重试

Keshav 三阶段精读。在 formal note 中写入结构化的 `## 精读` 区域。

> 检索决策由 `atoms/retrieval-routing.md` 决定。StructureTree 在本 molecule 中作为导航地图使用。

---

## Pre-flight Checklist

- [ ] `SKILL.md` §1b Pre-flight 全部通过（已调用 `paperforge_brief(paper_key=...)`，`capabilities.safe_read == true` 且 `capabilities.safe_write == true`）
- [ ] OCR status 为 `done`（或原生 PDF 可读，若需完整图表资产精读则需 OCR `done`）
- [ ] intent 已确定为 `deep_analyze_paper`

---

## 入口：定位论文（如果需要）

> **图表处理说明：** Pass 2 已包含完整图表上下文化（读 caption → 读图像 → 查正文 → 逐图分析），
> 不重复执行 `atoms/retrieval-routing.md` §5 的通用 Object Context Resolution Protocol。

如果尚未有唯一 `zotero_key`，先定位：

- **MCP 首选**：调用 `paperforge_search(query="<identifier>")` 或 `paperforge_library_query(query="<identifier>")` 定位候选；多候选时让用户选择。
- **CLI 回退（仅无 MCP 的纯终端环境）**：
  ```bash
  paperforge --vault "$VAULT" query-plan "<identifier>" --intent locate --json
  ```
  执行 `data.primary`（同 `atoms/retrieval-routing.md` §2–§3）。

获得唯一 KEY 后进入 Step 0。

如果已有唯一 KEY，直接进入 Step 0。

### Step 0: Board-first 入口（唯一默认入口，不预加载完整历史 Context）

1. 调用 `paperforge_brief(paper_key=<KEY>)` 确认 `capabilities.safe_read` / `safe_write` 与活跃作业 `hints`。
2. 调用 **`paperforge_paper_board(paper_key=<KEY>)`** 获取单篇状态板：
   - **Tier 1（唯一事实底座）**：索引/OCR 状态、StructureTree 章节导航地图、图表清单与页码范围；若 OCR 尚未完成，提示用户先运行索引/OCR 后停止。
   - **Tier 2（用户信号）**：若 Board 显示存在 `user_annotations.questions` 或用户高亮，仅按 ID 调 `paperforge_pull` 拉取用户疑问正文，Pass 2/3 必须逐条回原文核实并回应。
   - **Tier 3（折叠指针，不默认展开）**：`living_memory` / `prior_notes` / 旧 AI 批注只记录为 `recheck_targets`；**禁止在精读开始前全量展开历史总结**，避免历史 AI 结论污染本次独立判断。
3. **事实读取统一走 Tier 1 原文工具**：
   - 按章节/页码分页读原文：`paperforge_read_paper(paper_key=<KEY>, pages="...", with_anchors=true)`；
   - 单篇定向查证：`paperforge_retrieve(query="...", paper=<KEY>)`；
   - Pass 2 逐图核查：`paperforge_view_pdf(paper_key=<KEY>, object_id="figure_001")`（或按 `page` / `bbox` 看原图）。

**StructureTree 导航规则：**
- StructureTree 是**导航地图，不是全文内容替代品**。用于确定章节父子关系、`document_order` 与判断 evidence 所在章节；若暂不可用（`structure_available = false`），按 `paperforge_read_paper` 分页通读与单篇 `retrieve` 继续，不终止精读。
- **不要硬编码英文章节标题**，优先识别 Methods / Results / Discussion 语义角色（如 Materials and Methods / Experimental / Findings 等变体）。

**兼容回退（仅按需调用，非默认步骤）：**
- 仅当需要通过旧 `pf_deep.py prepare/write` 脚本写入 Obsidian formal note（需获取 `note_path`、`analyze` 开关），或处于无 MCP/Board 的纯终端环境时，才按需执行一次 `paperforge paper-context <zotero_key> --json` 获取路径与 `analyze` 标志；严禁把其中的 `living_memory` / `prior_notes` 直接当作原文事实，也禁止修改或提示用户在 `.paperforge/ocr/<KEY>/fulltext.md` 上写批注。
- 正式笔记中的图表图片嵌入使用工作区独立命名格式 `![[<KEY>_figure_001.jpg]]` / `![[<KEY>_table_001.jpg]]`。

---

## 执行流程

### Step 1: Prepare（MCP-First，零 Shell）

- **MCP 首选**：调用 `paperforge_deep_read(action="prepare", key="<zotero_key>")`。
- **CLI 回退（仅无 MCP 环境）**：
  ```bash
  $PYTHON "$SKILL_DIR/scripts/pf_deep.py" prepare --key <zotero_key> --vault "$VAULT"
  ```

> [!warning] `--force` 禁止在精读过程中使用。仅在用户明确要求重读时才能用。

解析返回 JSON：

- `status: "ok"` → 记下 `figures`、`tables`、`figure_map`、`chart_type_map`、`formal_note`、`fulltext_md` 路径
- `status: "warn"` + `deep_reading_status: done` → 告知用户"该文献已精读过"，确认是否重读
- `status: "error"` → 报告 `message`，停止

记下 `figures` 数量——Step 4 要用。读 formal note，确认 `## 精读` 骨架已插入。

---

### Step 2: Pass 1 — 概览

只填 `### Pass 1: 概览`。不碰 Pass 2/3。

填写内容必须来自原文，不可推断：

- **一句话总览**：论文类型 + 核心发现
- **5 Cs 快速评估**：Category / Context / Correctness / Contributions / Clarity
- **Figure 导读**基于 fulltext 浏览各图 caption：
  - 关键主图、证据转折点、需展开的 supplementary、关键表格

填完立即保存。

---

### Step 3: Pass 2 — 精读还原

填 `### Pass 2: 精读还原`。按 figure 顺序逐个处理，每处理完一个立即保存。

#### 图表类型定位

读 chart-type-map → Agent 读 caption 做最终判断（打开 `atoms/chart-reading/INDEX.md`）。

#### 每张 Figure 的子标题

```
**图像定位与核心问题**：页码 + 要回答什么问题
**方法与结果**：实验设计 / 核心数据 / 趋势 / 对比
**图表质量审查**：按 chart-reading 指南检查坐标轴、单位、误差棒、统计标注
**作者解释**：作者在正文中对该图的解读
**我的理解**：必须与作者解释做明显区分
**疑点/局限**：用 `> [!warning]` 突出
```

#### 每张 Table 的子标题（简化版）

```
回答什么问题、关键字段/分组、主要结果、我的理解、疑点/局限
```

#### 跨章节定向检索

在每个 Pass 内可用单篇定向检索确认具体参数或结论：

- **MCP 首选**：`paperforge_retrieve(query="experimental design", paper="<KEY>", deep=true)` / `paperforge_retrieve(query="main findings", paper="<KEY>", deep=true)`
- **CLI 回退**：
  ```bash
  paperforge --vault "$VAULT" retrieve "experimental design" --paper <KEY> --deep --json
  ```

但不能只依赖 top-k retrieve 宣称已经完整分析整篇。

#### 所有 figure/table 处理完后

关键方法补课 + 主要发现与新意（每条标注 Figure/Table 来源）。

---

### Step 4: Postprocess / Pass 2 校验

- **MCP 首选**：调用 `paperforge_deep_read(action="validate", key="<zotero_key>")` 检查骨架、callout 间距与空段；若需按图数量细查（CLI 回退）：
  ```bash
  $PYTHON "$SKILL_DIR/scripts/pf_deep.py" postprocess-pass2 "<formal_note_path>" --figures <N>
  ```

- `OK` → 继续 Step 5
- 错误列表 → 按提示修正，修正后重新跑
- 最多 3 轮修正

---

### Step 5: Pass 3 — 深度理解

填 `### Pass 3: 深度理解`。基于 Pass 1/2 已写内容。

- 假设挑战与隐藏缺陷
- 哪些结论扎实，哪些仍存疑（`> [!warning]`）
- Discussion 与 Conclusion 怎么读
- 对自己的启发
- 遗留问题（`> [!question]`），且若 `data.user_annotations.questions` 非空，必须逐条标注物理页码并回应用户划出的疑问

---

### Step 6: Final Validation

- **MCP 首选**：调用 `paperforge_deep_read(action="validate", key="<zotero_key>")`。
- **CLI 回退**：
  ```bash
  $PYTHON "$SKILL_DIR/scripts/pf_deep.py" validate-note "<formal_note_path>" --fulltext "<fulltext_path>"
  ```

- `OK` → 进入 Step 7
- 错误 → 修正缺失项，直到通过（最多 3 轮）

---

### Step 7: Finalize (`paperforge_deep_read`) & 同步演进单篇记忆与 PDF 原页批注

- **MCP 首选**：调用 `paperforge_deep_read(action="finalize", key="<zotero_key>")`（校验精读内容、将 `deep_reading_status` 原子更新为 `"done"` 并刷新索引）。
- **CLI 回退**：
  ```bash
  paperforge --vault "$VAULT" deep-finalize <zotero_key> --json
  ```

确认返回 `ok: true` 后：
1. 按 `atoms/update-paper-memory.md` 将本轮精读沉淀的关键内容分别融合更新至 `overview`、`idea_logic`、`methods_params`、`research_craft`、`critique_limits`、`my_connection` 对应分面；
2. **同步精读洞见至 PDF 原页（推荐）**：当论文绑定了 PDF 且用户需要在阅读器内对照原文复核时，按 `annotate-paper-pdf.md`：
   - 用 `paperforge_read_paper(..., with_anchors=true)` 获取 `[p.N·anchor_id]` 并按需调用 `paperforge_view_pdf` 核对关键图表/表格；
   - 整理每个终点的样本量 $N$、分组/部位、划分/验证方式及主要指标，交叉核对摘要、方法、表格、结果与结论；
   - 对发现的前后矛盾或关键推论，用 `dry_run: true, strict: true` 预校验后通过 `paperforge_annotate_batch` 写入 PDF（对冲突处使用 `linked_anchors` 双向互链并保留双方原文，必要时附 `kind="visual"` Mermaid/SVG 机理或流程示意图）；
3. 告知用户精读、PDF 锚定批注与动态记忆已更新，Obsidian 文献工作台（Base）、PDF 阅读器及 Dashboard 会实时反映最新状态。

---

## Callout 格式规则

- `> [!important]` — 每个 main finding
- `> [!warning]` — 疑问、局限、证据边界
- `> [!question]` — 遗留问题
- 相邻 callout 之间必须有空行

### Post-action: 保存/归档

如果用户要求保存精读成果到项目知识库，跳转至 `capture-project-knowledge.md`。
