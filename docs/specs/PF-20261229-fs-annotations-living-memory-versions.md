---
spec_id: PF-20261229-fs-annotations-living-memory-versions
title: "无损 PDF 批注（Sidecar JSONL + 三级定位 + 旁注栏）× Living Memory Card × 研究记录与版本恢复闭环"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_specs:
  - PF-20261229-fe-pdf-reader-translation-viewport
  - PF-20261229-fs-base-organizer-zotero-sync
  - PF-20261229-fs-ocr-embed-status-convergence
contracts:
  - "PDF-005"
  - "PDF-006"
  - "PDF-007"
  - "PDF-008"
  - "PDF-009"
  - "PDF-010"
  - "PDF-011"
  - "PDF-014"
  - "PDF-016"
  - "PDF-017"
  - "PDF-018"
  - "READ-001"
  - "READ-003"
  - "READ-004"
  - "READ-005"
  - "READ-006"
  - "READ-008"
  - "READ-011"
  - "READ-012"
  - "UI-003"
  - "UI-004"
  - "UI-016"
---

# [FS] 无损 PDF 批注（Sidecar JSONL + 三级定位 + 旁注栏）× Living Memory Card × 研究记录与版本恢复闭环 需求与闭环设计文档

> **文档角色**：PaperForge 科研认知资产全链路（无损 Sidecar `annotations.jsonl` 事件日志 + 三级 PDF Grounding + 旁注栏 Margin Rail + 6 维 Living Memory Card 演进与历史回溯 + `reading-log` / `project-log` / `methodology` 永久研究记录 + 展示层 `L4b` OCR 版本历史恢复 + `note set-flag` 与 **D-3 人类主权洁净笔记不变量**）的权威活体需求文档。
> 本版基于 `8dc0a378` 生产源码逐行对账编写：外环已冻结为完整闭环设计，中环如实记录 15 项真实源码审计发现（`GAP-ANNO-01` ～ `GAP-ANNO-15`）。

---

## 一、背景、产品目标与边界（Stage 0）

### 1.1 端到端用户故事与痛点
- **研究者原话 / 真实卡点**：
  1. **原始 PDF 与主笔记零污染**：在 PDF 原文、重构阅读器或 AI 精读中做高亮、下划线、框选、旁注与 6 维记忆卡片时，绝不能破坏原始 PDF 文件，也绝不能未经明确指令向用户的文献主笔记 `<KEY>.md` 正文注入机器区块（`D-3` 铁律）；所有认知资产必须以单篇文本/JSONL Sidecar 无损落盘，且数据库丢失时可完整重建。
  2. **撤销、编辑与多表面绝不丢数据或串台**：在 PDF 划词、重构阅读器高亮、Companion 批注列表删改、或在 Companion 编辑 Living Memory 维度时，误删必须能无损撤销（保留原类型、颜色、坐标与 AI 元数据），后台刷新绝不能抹掉正在输入的记忆草稿，切换论文绝不能把 A 论文批注串到 B 论文。
  3. **Zero-Python 环境下研究记录与版本恢复全链路可用**：在无 Python 环境下打开研究记录详情、跳转来源 PDF、追加更正记录、或从任意入口恢复/重置历史 OCR 展示版本必须 100% 原生可用，且绝不能对用户作出虚假承诺（如宣称「自动备份」却未落盘）。
- **端到端闭环体验目标**：
  - `<ws>/annotations.jsonl`、`<ws>/ai/memory-card.json`、`<engine>/logs/{reading-log,project-log}.jsonl`、`<ocr>/<KEY>/{versions,backups,render,meta.json}` 构成故障半径仅 1 篇的 Tier-0 真源，配合原子落盘 + 文件锁 + SQLite 镜像 + `.state-seq.json` 广播，实现 PDF ↔ Reconstruct ↔ Companion（4 模式 / 4 镜头）↔ SidePeek ↔ Base 五表面实时收敛与零数据丢失。

### 1.2 范围、非目标与架构影响
- **In Scope**：
  - 后端（`crates/paperforge-daemon/src/`）：`annotations_ops.rs`、`annotations_batch_ops.rs`、`memory_log_ops.rs`、`versions_ops.rs`、`deep_read_ops.rs`、`ops_misc.rs`（`note set-flag`）、`query_ops.rs`（`annotations list/pdf-info` & `replay_active_annotations`）、`board_ops.rs`（`memory-card get/history` & `load_reading_log_native`）、`index_ops.rs`（Tier-0 保活与 Sidecar 重建）、`kernel_router.rs`。
  - 前端（`paperforge/plugin/src/`）：`views/pdf-annotator.ts`（批注 CRUD/颜色/编辑弹层/旁注栏/撤销栈/跨表面重载）、`views/reconstruct-reader.ts`（内联选段批注/高亮同步/热键撤销）、`views/dashboard.ts`（Companion 4 模式与 4 镜头、Living Memory Card 内联编辑/历史弹窗/清除撤销、批注列表升格/删除撤销、版本模式）、`views/research-record.ts`（捕获与详情/更正弹窗）、`views/version-restore-modal.ts`、`uikit/side-peek.ts`、`views/paperforge-base-view.ts`（SidePeek 集成）、`services/feedback.ts`、`styles.css`。
  - 伴随仓（`ocr / trans / fetch / embed`）：无直接协议修改；只读消费 OCR `derived/blocks.structured.jsonl`、`figure_inventory.json`、`table_inventory.json` 及 `versions/` 产物。
- **Non-Goals**：不修改原始 PDF 字节流（零 PDF 内嵌写回）；不自动向用户 `.md` 主笔记正文写入 `<!-- paperforge:memory -->` 区块（严格遵守 D-3）；不在 `versions restore` 中修改 OCR `raw/` 或 `derived/` 权威事实（严格遵守 `L4b` `restore.display_only`）。
- **是否需要同步新增 ADR**：`[x] 否（已由 ADR-018 / ADR-019 / ADR-020 / ADR-024 及 HANDOFF D-3 涵盖）`

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 冻结）

### 2.1 端到端面包板与时序流（End-to-End Breadboarding）

```mermaid
sequenceDiagram
    participant U as 研究者 / AI Agent
    participant UI as PDF / Reconstruct / Companion / Modals
    participant D as Rust Daemon (annotations / memory_log / versions / ops_misc)
    participant FS as Per-Paper Sidecars & paperforge.db & .state-seq.json
    U->>UI: 创建/编辑/删除/撤销批注 · 精炼/清除记忆 · 保存/更正研究记录 · 恢复版本 · 切换笔记标记
    UI->>D: CLI / IPC (--json)
    alt 批注 CRUD / 批量 Grounding
        D->>FS: 获取 annotations.jsonl.lock -> 损毁容错读取 -> 三级 Grounding / 校验 -> 原子写入(+自动压缩) -> 同步 paper_annotations -> bump state_seq
    else Living Memory / 研究记录 / 升格
        D->>FS: 获取 per-paper/log 锁 -> 校验/去重 -> 原子写 memory-card.json / reading-log.jsonl -> 同步 SQLite (paper_memory_* / reading_log) -> bump state_seq
    else 展示全文版本恢复 / 重置 (L4b)
        D->>FS: 路径边界与权威清单校验 -> 获取版本锁 -> 原子覆写 render/fulltext.md -> 更新 meta.json.restore_provenance -> bump state_seq (raw/derived 零改动)
    else 笔记工作流标记 (note set-flag / deep-finalize · D-3)
        D->>FS: 仅外科式更新 YAML Frontmatter (保留 LF/CRLF 与正文逐字节不变) + 同步 DB/Index -> bump state_seq
    end
    D-->>UI: 结构化 PFResult 回执 + .state-seq.json 变化通知
    UI-->>U: 更新内存缓存、Undo 栈、PDF 覆盖层/旁注栏、Reconstruct 高亮、Companion、SidePeek 与 Base
```

- **入口与防呆清单（Places → Affordances → Connections）**：
  - **PDF 阅读器（`PaperForgePdfView`）**：主工具栏 6 色高亮分体按钮（`yellow`/`green`/`blue`/`pink`/`red`/`purple`）+ 折叠标记栏（`underline`/`strikethrough`/`area`/`note`/`textbox`/`shape`/`ink`）+ 选区浮条 + 批注编辑弹层 + 右侧旁注栏 Margin Rail + 侧栏「批注」Tab（筛选/采纳/升格/删除/清空 AI 批注）+ `Ctrl/Cmd+Z` 撤销栈。
  - **重构阅读器（`ReconstructReaderController`）**：iframe 内划词 → `pf:selection` → 选段工具栏（5 色高亮 + 下划线 + 行内批注输入框 + 复制引用 + 向 AI 提问）→ `addAnnotation(anchor_kind="block_text", block_id, anchor_lang)` → 回推 `pf:apply-highlights`；iframe 内 `Ctrl/Cmd+Z` 透传宿主撤销。
  - **Companion 侧栏（`PaperForgeStatusView` · 4 模式）**：`global`（全库总览）/ `paper`（4 镜头：`outline` 大纲、`memory` 6 维 Living Memory Card + 关联研究记录 + 版本历史入口、`figures` 图表、`annotations` 批注列表含跳转/升格/删除+撤销）/ `collection`（集合视图）/ `versions`（文件恢复式版本时间轴与段落对比）。
  - **研究记录与版本弹窗**：`ResearchRecordCaptureModal`（捕获原文+用途+可折叠来源定位）、`ResearchRecordModal`（详情/结构化溯源/跳来源 PDF/追加更正）、`MemoryFacetHistoryModal`（单维度修订时间轴与一键回滚）、`VersionRestoreModal`（时间轴/段落 Diff/行内二次确认恢复/重置最新解析版本）。
  - **D-3 人类主权洁净 `.md` 笔记不变量**：
    1. 任何批注、Living Memory Card、研究记录、版本恢复操作**严禁自动向用户文献主笔记 `<KEY>.md` 正文写入机器块**（如 `<!-- paperforge:memory -->`），除非用户显式点击「复制引用 / 导出」。
    2. `note set-flag`（`do_ocr`/`analyze`）与 `deep-finalize`（`deep_reading_status`）**只允许外科式更新顶层 YAML Frontmatter 单一字段**，必须保留原始行尾（`\n` 或 `\r\n`）、保留嵌套 YAML 缩进，并保证 `---` 闭围栏之后的全部用户正文**逐字节零改动**；仅允许在 Vault 边界内且非符号链接的合法 `.md` 文件上原子写入。
  - **终态收敛保证**：
    - 批注增改删/采纳/清空/升格、记忆精炼/清除、研究记录写入/更正、版本恢复/重置成功后，**必须**同步收敛磁盘 Sidecar、SQLite 查询镜像与 `.state-seq.json`；任何环节失败须诚实暴露状态并提供可重试路径，严禁静默丢数据或产生假成功。

### 2.2 前后端唯一共享状态机（Single Source of Truth Statechart）

#### A. 批注与撤销生命周期状态机（`annotations.jsonl` SSOT）
| 规范状态枚举 | 含义与判定条件 | 中文显示（L3 ≤14 字） | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `draft_selecting` | 用户在 PDF/Reconstruct 划词或拖拽选区 | 选区待标记 | 高亮/下划线/框选/写批注/取消(`Esc`) | `persisting` / `idle` |
| `persisting` | `annotations add/update/delete/adopt` 写盘中（禁用重复提交） | 保存中… | 等待回执（锁定弹层防误关） | `active_user` / `active_agent` / `deleted_undoable` / `error_retryable` |
| `active_user` | 活跃用户批注（`author="user"`），`provenance_status` ∈ `verified \| changed \| unknown` | 我的批注 | 编辑颜色与内容、跳页、升格为研究记录、复制引用、删除 | `persisting` → `deleted_undoable` |
| `active_agent` | 活跃 AI 批注（`author="agent"`，含 `lens` 与三级 `grounding_tier`） | AI 导读批注 | 采纳为我的批注(`adopt`)、编辑、跳页、按镜头清空(`clear-agent`)、删除 | `active_user` / `deleted_undoable` |
| `deleted_undoable` | 已写入 `{"op":"delete"}` 且快照保存在会话 Undo 栈（6s Toast + `Ctrl/Cmd+Z`） | 已删除（可撤销） | 点击「撤销」或 `Ctrl/Cmd+Z`（完整保真恢复原 `kind`/`author`/`lens`/`style`/`rects`） | `active_user` / `active_agent` / `tombstoned` |
| `error_retryable` | 校验失败、文件锁超时或 Daemon 离线 | 保存失败 | 「重试」CTA / 保留草稿重新编辑 | `persisting` / `idle` |

- **三级 PDF Grounding 枚举与 L3 映射（严禁直接向用户暴露内部下划线枚举）**：
  - **Tier 1（精确文本/对象锚定）**：`exact` / `exact_text` / `exact_object` / `exact_visual` → L3 显示「精确定位」。
  - **Tier 2（区块/模糊/手工定位）**：`block_match` / `block_fuzzy` / `manual` → L3 显示「段落定位 / 手动标记」。
  - **Tier 3（页边兜底锚定）**：`margin_fallback`（`kind="margin"`，`rects=[[0.02,0.08,0.06,0.16]]`）→ L3 显示「页边批注」（**绝不可向 UI 渲染 `margin_fallback` 原词**）。

#### B. Living Memory Card × 研究记录 × 版本恢复状态机
| 域 | 规范状态枚举 | 判定条件 | 允许动作与收敛出口 |
| :--- | :--- | :--- | :--- |
| **Living Memory Card** | `empty` → `populated` → `editing_inline` → `saving` → `cleared_undoable` / `history_restoring` | 6 个标准维度（`overview`/`idea_logic`/`methods_params`/`research_craft`/`critique_limits`/`my_connection`）+ 可选自定义维度；`editing_inline` 期间**免疫后台 `state-changed` 整块重绘覆盖** | 编辑保存（`revision+1` 并追加 `history`）、查看历史并回滚为新修订、清除维度（保留 `history` + 6.5s 撤销提示） |
| **Research Records** | `draft` → `recorded(active)` → `corrected`（附 `corrections[]`）；`provenance.status` ∈ `verified \| changed \| unknown` | 写入 `<engine>/logs/reading-log.jsonl`（带 SHA-256 `source_binding` 与 `paper_id+excerpt` 去重）并镜像至 SQLite `reading_log` | 打开来源 PDF（原位校验溯源）、追加更正记录（不覆写原条，追加 `record_status="corrected"`）、跳转父论文 |
| **Version History（L4b）** | `canonical_live`（无 `restore_provenance`）↔ `restored_pinned`（`meta.json.restore_provenance.label` 生效）→ `confirming_restore` / `confirming_reset` → `busy_restoring` | 仅操作 `<ocr>/<KEY>/render/fulltext.md` 与 `meta.json`；`raw/` 与 `derived/` 永久只读不可变 | 段落 Diff 对比、二次行内确认恢复（写入 `restore_provenance` 并更新 `current_label` 视图 + bump `state_seq`）、重置为最新规范版本（从 `exports/fulltext.md` 恢复并清除 `restore_provenance` + bump `state_seq`） |

- **异常、并发冲突与恢复规则**：
  - **并发写冲突**：同一论文的 `annotations.jsonl`、`memory-card.json`、`<ocr>/<KEY>/render/fulltext.md` 读写改全链路必须持单篇 advisory lock（超时 10s 返回可重试 `LOCK_TIMEOUT`），严禁锁外读-锁内写 TOCTOU。
  - **文件损毁/部分写入（`PDF-016`）**：JSONL 逐行按字节流容错解码（`from_utf8_lossy`），跳过单条残缺行并标记 `has_corrupt=true`（禁用自动压缩以保证据），**严禁把已存在文件的读错误当成空文件覆写清空**。
  - **宿主/Daemon 重启恢复**：全部状态以磁盘 Sidecar + `meta.json` 为真源；重建 `paperforge.db` 时须自动回灌 `annotations.jsonl`、`ai/memory-card.json`、`reading-log.jsonl`、`project-log.jsonl` 至 Tier-0 表。

### 2.3 跨端 IPC / RPC 协议与错误码契约（冻结区）

| RPC / CLI 路由 | 请求参数 Schema（必填/选填） | 响应与不变量 | 清单注册 |
| :--- | :--- | :--- | :-: |
| `annotations pdf-info` / `list` | `<paper_key> --json` | 返回活跃批注列表（按 `page, y0, x0, created_at` 排序）与实时 `provenance_status`（`verified\|changed\|unknown`） | `✅` |
| `annotations add` | `<paper_key> --page N --rects-json ... [--kind --color --intent --exact-text --comment --tags-json --style-json] --json` | 校验并保留完整 `AnnotationStyleDto`（含 `linked_anchors`/`visual_*`/`anchor_*`）；写 JSONL + 同步 SQLite + bump `state_seq` | `✅` |
| `annotations update` / `delete` / `adopt` / `clear-agent` | `<paper_key> [<ann_id>] [--color --comment --tags-json --style-json --rects-json --lens] --json` | 在 `annotations.jsonl.lock` 内读改写 + 条件压缩（`>=100` 行且 `>2x` 活跃且无损毁行）+ SQLite 同步 + bump `state_seq` | `✅` |
| `annotations promote` | `<paper_key> <ann_id> [--usage --project] --json` | 将批注升格为 `reading-log` 记录（附 PDF 物理页溯源）+ 去重 + 镜像 SQLite + bump `state_seq` | `✅` |
| `annotations agent-apply` / `native.ground.quote` | `<paper_key> --input -\|path [--lens --replace-lens --dry-run --strict --max-items]` | 锁内去重 + 三级 Grounding + 批量原子写盘 + SQLite 批量同步 + 单次 bump `state_seq` | `✅` (`native.ground.quote`) |
| `memory-card get` / `history` / `refine` / `clear` | `<paper_key> [--facet F --content C] --json` | 持 `memory-card.json.lock` 原子读写（损毁不静默清空其他维度）+ 同步 `paper_memory_cards`/`paper_memory_history` + bump `state_seq` | `✅` |
| `reading-log`（`--search` / `--write` / `--lookup` / `--correct` / `--source-check` / `--render`） | 对应标志 + `--json` | **全部子动词必须 100% Native Rust（零 Python 回退）**；写/更正同步 SQLite `reading_log` 并 bump `state_seq` | `✅`（待补 `--correct`/`--source-check` 探针） |
| `versions list` / `show` / `backups` / `paths` / `restore` / `reset-live` | `[--key K] [--label L] --json` | `list` 合并 `manifest` 与纯旧 `backups`；`show` 反映 `meta.json.restore_provenance`；`restore`/`reset-live` 持锁 + `L4b` 仅写 `render/fulltext.md` + bump `state_seq` | `✅` |
| `note set-flag` | `--key K --field do_ocr\|analyze --value true\|false --json` | 持 DB 写锁 + 更新 `formal-library.json` + 外科式更新 Frontmatter（兼容 LF/CRLF、仅匹配列 0 键、校验非 symlink 且在 Vault 内）+ bump `state_seq` | `✅` |

- **错误码 → 前端 ERP 三段式文案映射表**（由 `services/feedback.ts#formatHumanError` 统一翻译，消灭英文技术栈泄漏）：

| 后端 `ErrorCode` | 真实根因 | 前端呈现方式 | L3 人类可读文案（问题 + 原因） | 可执行恢复按钮（Action CTA） |
| :--- | :--- | :--- | :--- | :--- |
| `PAPER_NOT_FOUND` / `PATH_NOT_FOUND` | 论文键不存在、已从库删除或工作区路径缺失 | Inline Banner / Notice | 「未找到该论文记录，可能已被移除或尚未同步」 | 「重新同步文献库」/「关闭」 |
| `VALIDATION_ERROR`（`Annotation not found`） | 批注已被另一窗口/Agent 删除或撤销旧 ID 失效 | Error Pill / Toast | 「该批注已不存在，列表可能已更新」 | 「刷新批注列表」 |
| `VALIDATION_ERROR`（`content exceeds 2000 chars` / `page >= 1`） | 记忆维度超长或研究记录页码非法 | 行内表单报错 + 轻抖 | 「输入超出字数限制或页码无效，请调整后重试」 | 聚焦错误输入框保留草稿 |
| `LOCK_TIMEOUT` / `DATABASE_BUSY` | `annotations.jsonl.lock` 或 `paperforge.db.write.lock` 并发争用超时 | Error Pill / 持久 Toast | 「文件正忙（后台任务正在写入），请稍后重试」 | 「重试」 |
| `CONFIG_ERROR` | `paperforge.json` 缺失或损坏 | Recovery Banner | 「文献库配置缺失或异常，无法读写批注与记忆」 | 「打开设置修复」 |
| `UNSUPPORTED_COMMAND` / `NO_PYTHON` | Zero-Python 环境下命中未原生化子动词（如当前 `--correct`/`--source-check`） | Modal Inline Alert | 「当前版本内核暂不支持此操作，请升级守护进程」 | 「打开诊断」/「复制错误」 |

### 2.4 跨表面单一真源一致性矩阵（Cross-Surface Sync）

| 变更来源 | PDF 原文视图 & 旁注栏 | Reconstruct 重构阅读器 | Companion 侧栏（4 模式/4 镜头） | Base 表格 & SidePeek |
| :--- | :--- | :--- | :--- | :--- |
| **PDF 创建/编辑/删除/撤销批注** | 立即刷新目标页覆盖层、旁注栏与侧栏列表；同步压入 Undo 栈 | 若已挂载立即 `applyHighlights(...)` 刷新内联高亮 | 通过 `paperforge:pdf-state` + `paperforge:state-changed` 实时更新角标与批注列表 | `.state-seq.json` 驱动 `user_ann_count`/`agent_ann_count` 增量刷新 |
| **Reconstruct 内联高亮/撤销** | 同屏共享 `this._annotations` 与 `_undoStack`，切回 PDF 立即呈现 | 立即 `applyHighlights(...)`（清空至 0 条时仍须发空数组清除残留） | 同步触发 `_emitReaderStateToCompanion()` 刷新批注计数与列表 | 同步刷新计数 |
| **Companion 删除/撤销/升格 或 MCP 批量标注** | 订阅 `paperforge:state-changed`（含仅开 Reconstruct 无 `_doc` 场景），带 `paperKey` 竞态校验后重载 | 重载后**必须**向 iframe 推送最新 `applyHighlights` | 立即更新批注列表（删除/撤销）与研究记录列表（升格），`state-changed` 须同时刷新批注镜头 | 实时刷新行计数与已打开的 `SidePeek` |
| **Companion / MCP 精炼或清除 Living Memory** | 无需重绘 PDF | 无需重绘 iframe | 立即刷新 Memory 镜头（**但若用户正在 `.pf-living-memory-editor` 内编辑则延迟合并，绝不清空草稿**） | 刷新 `memory_facet_count` 与已打开的 `SidePeek` 记忆卡片 |
| **Version Restore / Reset-Live** | 刷新诊断全文预览（若已打开） | 提示或重新拉取最新重构全文 | 更新当前版本标签与 `restore_provenance` 提示，同步刷新 Companion Version 模式 | 刷新 Base 资产状态 |

### 2.5 数据迁移、升级兼容、三轴预算与横向兄弟清单
- **升级兼容与灾难恢复（Calibre 模式）**：老版本 `annotations.jsonl`（无 `style` 字段）、旧 `backups/fulltext.pre-rebuild.*.md` 与旧 `memory-card.json`（`facets` 为数组或对象两种格式）均 100% 向前兼容；删除 `paperforge.db` 后执行 `memory build` 必须从全部单篇 Sidecar 100% 无损重建 `paper_annotations`、`paper_memory_cards`、`paper_memory_history`、`reading_log`、`project_log`。
- **存储 / 内存 / 性能三轴量化预算**：
  - **存储**：`annotations.jsonl` 当行数 `≥ 100` 且 `> 2×` 活跃数且零损毁行时在**所有写路径**触发原子压缩；`memory-card.json` 历史上限 `MAX_HISTORY_ENTRIES = 60` 条/篇、单维度 `≤ 2000` 字；`area` 截图压缩为 JPEG。
  - **内存**：80 页 / 240 批注场景下（`PDF-004`），旁注栏与弹窗每次重绘**必须卸载上一批子 `Component`**，禁止向长生命周期 `_mdComponent` 无限挂载子渲染组件；版本预览读取大文件（`> 256KB`）走异步 I/O 且 Diff 段落渲染上限或分片防主线程卡死。
  - **耗时**：单条批注/记忆 CRUD `< 15ms` P95（Native Rust 零 Python）；`annotations list` `< 5ms`；版本切换预览主线程阻塞 `< 16ms`。
- **极端条件（Rabbit Holes）**：
  - 含非 UTF-8 截断字节的 `annotations.jsonl` / 损坏 `memory-card.json`；并发 Companion 编辑 + MCP 批量写入；Windows `\r\n` CRLF 笔记执行 `note set-flag`；快速连续切换 PDF 标签导致异步 `listAnnotations` 乱序返回；中文 IME 组合态按 `Esc`/`Enter`；`≤ 680px` / `≤ 540px` 窄分栏下的旁注栏与 `VersionRestoreModal`；无 `manifest.json` 仅存旧 `backups/` 的历史论文。
- **横向兄弟影响清单**：
  - `pdf-annotator.ts` ↔ `reconstruct-reader.ts` ↔ `dashboard.ts`（三处批注渲染/撤销逻辑与 `LayerStack` 注册）
  - `modals.ts`（`PaperForgeModal`）↔ `research-record.ts` ↔ `version-restore-modal.ts` ↔ `dashboard.ts#MemoryFacetHistoryModal`（统一模态框 A11y、`LayerStack` 与焦点归位）
  - `annotations_ops.rs` ↔ `annotations_batch_ops.rs` ↔ `query_ops.rs`（三处重复实现的 JSONL 扫描/写盘/SQLite 同步，应抽共享模块消除分叉）

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 源码审计对账）

> 以下为 `8dc0a378` 真实源码逐行对账结果；所有 `[ ]` 均为已定位到精确行号的真实开环缺陷（共 15 项：`GAP-ANNO-01` ～ `GAP-ANNO-15`）。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **Sidecar 无损读写、并发锁与压缩契约** | `annotations.jsonl` / `memory-card.json` / `reading-log.jsonl` 损毁容错绝不清空旧数据；写前持锁防 TOCTOU；写路径自动压缩 | `[ ]` | **已落地**：基础 JSONL 追加/压缩逻辑与 `annotations.jsonl.lock` (`annotations_ops.rs:489-612, 1249-1258`)。<br>**GAP-ANNO-01 (P0·数据丢失)**：`annotations_ops.rs:601` & `annotations_batch_ops.rs:489` 中 `fs::read_to_string(jsonl_path).unwrap_or_default()` 在已有文件含非法 UTF-8 字节或遇瞬时读锁错误时退回空串并覆写整文件，**永久清空全部历史批注**；`scan_jsonl_state` (`annotations_ops.rs:490`, `annotations_batch_ops.rs:381`) 与 `replay_active_annotations` (`query_ops.rs:3934`) 同样在非 UTF-8 时返回空集（违背 `PDF-016`）；`memory_log_ops.rs:615-620, 644-649, 809-887` 在 `memory-card.json` 损坏/瞬时不可读时返回空映射，精炼单维度会清空其余全部维度与历史；`memory_log_ops.rs:189-199` `append_jsonl_atomic` 未检查尾部换行符。<br>**GAP-ANNO-02 (P0·并发竞态)**：`memory_log_ops.rs:809-888, 942-961` 读写 `memory-card.json` 无单篇文件锁，并发 UI + MCP 精炼丢失更新，且 `892` 行 SQLite 锁超时提前返回 `Err` 时跳过 `bump_vault_state_seq` (`916`)；`annotations_batch_ops.rs:625` 锁外去重、`1139` 才加锁存在 TOCTOU 重复写入；`annotations_ops.rs:1255` `handle_add` 传 `None` 永不触发压缩。 |
| **B2** | **Zero-Python 原生覆盖、IPC 契约与 SQLite/Sidecar 一致性** | `reading-log` 全部前端调用子动词 Native Rust；SQLite 镜像不静默丢同步；DB 重建无损回灌 Sidecar | `[ ]` | **已落地**：`annotations` CRUD/promote、`memory-card get/history/refine/clear`、`reading-log --write/--search/--lookup` 已原生化 (`annotations_ops.rs:987-1002`, `memory_log_ops.rs:1036, 2255`, `board_ops.rs:4378`)。<br>**GAP-ANNO-03 (P0·Zero-Python 断链)**：`memory_log_ops.rs:2358-2362` 对 `--correct`/`--correction`/`--reason`/`--source-check` 直接返回 `None`，导致 `paperforge-client.ts:4591-4621` 与 `research-record.ts:377, 445` 的「打开来源 PDF」和「追加更正」在 Zero-Python 环境下**100% 硬失败**（`tests/ipc_route_manifest.json:52` 未探查这两个标志）。<br>**GAP-ANNO-04 (P0·SQLite 漂移与断联)**：`annotations_ops.rs:636-715` & `annotations_batch_ops.rs:502-582` 在 `paperforge.db.write.lock` 2s 超时或 SQL 失败时静默 `return`/`let _ =` 吞错；`memory_log_ops.rs:1407-1508` (`append_reading_note_native`) & `1619-1679` (`append_project_log_native`) **从不写入 SQLite `reading_log`/`project_log`、不做去重（违背 `READ-005`）、不调 `bump_vault_state_seq`**，导致仅读 SQLite 的 `board_ops.rs:2768-2785` (`load_reading_log_native`) 永远看不到原生写入的研究记录；`index_ops.rs:1974-2200` (`build_memory_db`) 从不回灌 `annotations.jsonl`/`memory-card.json`/`reading-log.jsonl`。 |
| **B3** | **三级 Grounding、`style_json` 保真与 `versions_ops` L4b 闭环** | `normalize_style` 保留全部合法字段；`versions` 含锁、`state_seq`、真实 `current_label` 与旧备份可见性 | `[ ]` | **已落地**：`versions_ops.rs:68-96, 581-591` 严格路径包含与防符号链接逃逸，且 `raw/`/`derived/` 零触碰（`L4b`）；`annotations_batch_ops.rs:825-939` 接入 `paperforge_ground` 三级定位。<br>**GAP-ANNO-05 (P1·元数据静默丢弃)**：`annotations_ops.rs:142-256` (`normalize_style`) 白名单漏掉 `linked_anchors`、`verification_status`、`visual_placement`、`visual_rect`（见 `paperforge-client.ts:210-226`），`add`/`update` 静默剥离；`annotations_batch_ops.rs:895` `MarginFallback` 取 `gr.page.max(page_hint)` 而非优先有效 `gr.page`。<br>**GAP-ANNO-06 (P1·版本恢复闭环残缺)**：`versions_ops.rs:615-635, 674-688` 无文件锁且**从未调用 `bump_vault_state_seq`**；`restore` 仅写 `meta.json.restore_provenance` 不改 `manifest.json.current`，且 `versions show` (`465-469`) 不读 `restore_provenance.label`，重开弹窗仍把旧版本标为 `current`；`versions list` (`407-426`) 遗漏仅有 `backups/` 的论文；`dashboard.ts:7065-7068` 宣称「现有版本将自动备份」，实际 `versions_ops.rs:615` 直接覆写无备份。 |
| **B4** | **D-3 人类主权洁净笔记与 `note set-flag` 边界** | 绝不自动向 `.md` 正文写机器记忆块；`deep-finalize` 与 `note set-flag` 兼容 LF/CRLF、防嵌套 YAML 破坏与路径越界 | `[ ]` | **已落地**：`deep_read_ops.rs:98-162` 保留 CRLF/LF 与正文逐字节不变且校验 symlink 与 `zotero_key`；全仓后端均不向用户 `.md` 正文自动注入记忆块（D-3 主体守住）。<br>**GAP-ANNO-07 (P1·Windows CRLF 与 Frontmatter 破坏)**：`ops_misc.rs:2316-2317` 硬编码 `strip_prefix("---\n")` 与 `find("\n---\n")`，**Windows `\r\n` 笔记与无尾换行闭围栏全部静默跳过更新**；`ops_misc.rs:2326` 用 `l.trim_start().starts_with(...)` 误伤嵌套缩进 YAML 键并将其压平到第 0 列；`ops_misc.rs:2238-2258` 写 `paperforge.db` 无 `paperforge.db.write.lock` 与 `busy_timeout`；`ops_misc.rs:2313` 写 `vault.join(note_rel)` 缺 `is_symlink_or_reparse` 与 `canonical_inside_root` 校验。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **数据与跨表面状态闭环（PDF ↔ Reconstruct ↔ Companion ↔ SidePeek）** | `paperKey` 异步竞态守卫；五表面订阅 `state-changed` 均收敛；内联编辑草稿不被后台刷新冲掉 | `[ ]` | **已落地**：`reconstruct-reader.ts:1024-1026` 0 条高亮也会清旧标记；`paperforge-base-view.ts:1744-1765, 9046-9116` `SidePeek` 响应 `state-changed` 并带记忆加载错误重试横幅。<br>**GAP-ANNO-08 (P0·跨表面失步与串批注竞态)**：`pdf-annotator.ts:2444-2462` `_reloadAnnotationsOnly()` 在 `await listAnnotations(key)` 后**未校验 `this._state.paperKey === key`**（快切论文会串批注，违背 `PDF-017`），且**从未调用 `this._reconstructReader.applyHighlights(...)`**；`pdf-annotator.ts:2387` 因 `if (!key || !this._doc) return;` 导致无 PDF 仅开 Reconstruct 时忽略 `state-changed`；`pdf-annotator.ts:8298-8339` 弹层编辑批注后未同步 Reconstruct；`dashboard.ts:9480-9573` 收到 `state-changed` 后只清 `_companionAnnCache` 却**从未调用 `_refreshCompanionAnnotationsLens`**。<br>**GAP-ANNO-09 (P0·记忆草稿被后台事件抹除)**：`dashboard.ts:9557-9572` 在用户正于 `.pf-living-memory-editor` (`4397`) 输入时收到任意 `state-changed` 即重绘 `body.empty()`，**无提示清空未保存记忆草稿**。 |
| **F2** | **撤销栈保真、交互防连点、键盘/IME 与焦点闭环** | 撤销保真（含 AI 元数据与 `kind`/`style`）；IME 守卫；防连点；`LayerStack` 与焦点归位 | `[ ]` | **已落地**：`pdf-annotator.ts:8258`、`reconstruct-reader.ts:664, 1269`、`research-record.ts:193` 已加 IME 守卫；`version-restore-modal.ts:190-222` 列表支持方向键、`Home`、`End`。<br>**GAP-ANNO-10 (P1·撤销失真与链断裂)**：`pdf-annotator.ts:10302-10355` 撤销删除 AI 批注走 `addAnnotation` 永久丢失 `author="agent"`/`lens`/`grounding_tier`/`visual_rect`/`linked_anchors` 且生成新 `ann_id`（导致栈内更早 `create` 条目二次撤销报 `Annotation not found`）；不支持 `update`/`adopt`/`clear-agent` 撤销；无 `_undoInFlight` 防重入锁且失败即丢栈项；撤销未发 `_emitReaderStateToCompanion()`。`dashboard.ts:3619-3632` Companion 删除撤销漏传 `kind`/`intent`/`tags`/`style`，且缺失 `rects` 时传 `undefined` 致 `Invalid rects-json`。<br>**GAP-ANNO-11 (P1·防连点与静默吞错)**：`dashboard.ts:3572-3575` Companion「升格」无禁用态、无成功 Notice、无 `.catch()` 且不刷新研究记录列表；`dashboard.ts:3583-3588` (`delBtn`) 与 `4567-4572` (`clearBtn`) 无并发禁用；`dashboard.ts:4923-4925` 记忆清除撤销失败静默吞错。<br>**GAP-ANNO-09b (IME 漏防)**：`dashboard.ts:4450-4460` Living Memory 内联编辑器 `keydown` 缺 `ev.isComposing \|\| ev.keyCode === 229` 守卫且未注册 `LayerStack`。<br>**GAP-ANNO-15a (A11y 与焦点)**：`dashboard.ts:9809-9944` `MemoryFacetHistoryModal` 继承裸 `Modal`（零 `installA11y`/`LayerStack`/异步 `isConnected` 守卫）；`pdf-annotator.ts:8070-8290` 批注编辑弹层无焦点归位、无 Tab 焦点陷阱且保存中未阻断关闭；`pdf-annotator.ts:8818-8857` 旁注卡仅支持鼠标（缺 `tabindex`/`role`/键盘操作，违背 `PDF-018`）；`research-record.ts:457` 重绘详情弹窗后焦点丢失到弹窗外；`version-restore-modal.ts:104-108, 254-349` 未接 `LayerStack` 且展开行内确认条后焦点掉回 `document.body`。 |
| **F3** | **防御式布局与窄分栏闭环** | 4 档宽度零溢出、双主题、无破坏性高度截断与旁注栏碰撞 | `[ ]` | **已落地**：`styles.css` 零 `!important`、`.pf-is-hidden` 置尾；`.pf-record-meta-grid` (`styles.css:20289`) 与 `.pf-companion-ann-item` (`25262`) 基础响应式可用。<br>**GAP-ANNO-15b (P1·窄屏溢出与弹窗截断)**：`styles.css:8924-8928` `.pf-vr-layout.pf-vr-layout.pf-vr-layout` 全局将 `VersionRestoreModal` 限死在 `max-height: 300px`，且 `.pf-vr-sidebar` (`5307-5314`) 固定 `210px` 宽在 `<=680px` 下无垂直堆叠；`styles.css:15606-15614` `.pf-pdf-margin-rail` (`left: calc(100% + 14px); width: 264px`) 无窄屏或双栏翻译避让规则，窄分栏下触发裁切或横向溢出。 |
| **F4** | **表单校验、入口一致性与 ERP 错误恢复闭环** | 非法表单拦在前端；版本入口能力对等；后端错误码全映射为 L3 中文 ERP | `[ ]` | **GAP-ANNO-12 (P1·研究记录表单缺陷)**：`research-record.ts:205-213` 预填 `pdfPath` 后留空可选 `page` 字段会送出 `physical_page: Number("") === 0` 致校验失败或写脏页码；`227-230` 保存成功后全字段置灰但取消按钮仍写「取消」且不移交焦点。<br>**GAP-ANNO-13 (P1·版本恢复入口割裂与空态混淆)**：`dashboard.ts:3217-3236` 从 Companion 打开 `VersionRestoreModal` 漏传 `onRestored` 与 `resetLive`（对比 `main.ts:7754-7755`）；`main.ts:7746` 未在 `versions.length === 0` 时回退查询 `versionsBackups`；`version-restore-modal.ts:74-75, 95-99` 主线程同步 `fs.readFileSync`；`167, 233` 空时间戳渲染 `"Invalid Date"`；`427-442` 未区分是否处于恢复态常驻显示重置按钮；`dashboard.ts:6889-6899` 版本筛选 0 命中误显示「暂无备份」且无重置筛选按钮。<br>**GAP-ANNO-14b (P1·错误码未映射)**：`services/feedback.ts:60-184` 未映射 `PAPER_NOT_FOUND`、批注/记忆/版本 `VALIDATION_ERROR` 与 `paperforge.db.write.lock timed out`，英文技术报错直接透出至用户界面。 |
| **F5** | **L3 文案与双语认知闭环** | L3 ≤14 字、零内部枚举/黑话泄漏 | `[ ]` | **GAP-ANNO-14a (P1·内部枚举泄漏)**：`pdf-annotator.ts:8130-8136` 在批注编辑弹层 `.pf-pdf-popover-grounding` 直接输出原始内部枚举 `existingAnn.grounding_tier`（如 `margin_fallback`、`exact_visual`），违背 L3 零黑话铁律。 |
| **F6** | **生命周期与内存清理** | 重绘不泄漏 Markdown 子 `Component`、关闭清理订阅/定时器 | `[ ]` | **已落地**：`dashboard.ts:502-529` 清理 `_modeSubscribers`；`side-peek.ts:188-198` 清理 `_exitTimer` 与 `LayerStack`。<br>**GAP-ANNO-15c (P1·子组件内存泄漏)**：`pdf-annotator.ts:8830-8838` 每次 `_refreshOverlays()` 重建旁注栏均向长寿命 `this._mdComponent` 挂载新 `MarkdownRenderer` 子组件而从未卸载旧子组件；`version-restore-modal.ts:353-359` 每次切换版本均向同一 `this.mdComponent` 累积子组件直至弹窗关闭。 |
| **F7** | **横向兄弟与矩阵对齐** | 全仓清扫完毕并同步更新 `docs/DESIGN-AUDIT-MATRIX.md` | `[ ]` | 待 `GAP-ANNO-01` ～ `GAP-ANNO-15` 闭环修复后统一更新 `docs/DESIGN-AUDIT-MATRIX.md` 与 `tests/ipc_route_manifest.json`（补 `--correct`/`--source-check` 探针）。 |

### 3.3 P0 / P1 审计缺陷快速索引（供修复切片认领）
| 编号 | 级别 | 归属端 | 精确源码锚点 | 一句话根因 |
| :--- | :-: | :-: | :--- | :--- |
| `GAP-ANNO-01` | **P0** | Rust | `annotations_ops.rs:490,601`; `annotations_batch_ops.rs:381,489`; `query_ops.rs:3934`; `memory_log_ops.rs:189,615,644` | 已有 JSONL/JSON 遇非 UTF-8 或瞬时读错退回空串并原子覆写整文件，**永久清空全部历史批注/记忆** |
| `GAP-ANNO-02` | **P0** | Rust | `memory_log_ops.rs:809-896,942-961`; `annotations_batch_ops.rs:625,1139`; `annotations_ops.rs:1255` | `memory-card.json` 读写无锁且 DB 忙跳过 `state_seq`；`agent-apply` 锁外去重 TOCTOU；`add` 永不压缩 |
| `GAP-ANNO-03` | **P0** | Rust | `memory_log_ops.rs:2358-2362`; `paperforge-client.ts:4591-4621`; `research-record.ts:377,445` | `reading-log --correct`/`--source-check` 返回 `None`，Zero-Python 下研究记录溯源与更正 100% 失败 |
| `GAP-ANNO-04` | **P0** | Rust | `annotations_ops.rs:636-715`; `annotations_batch_ops.rs:502-582`; `memory_log_ops.rs:1407,1619`; `board_ops.rs:2768`; `index_ops.rs:1974` | 批注 SQLite 同步静默吞错；原生 `reading-log`/`project-log` 不写 SQLite/不去重/不 bump `state_seq`；重建 DB 不回灌 Sidecar |
| `GAP-ANNO-08` | **P0** | Plugin | `pdf-annotator.ts:2387,2444-2462,8298-8339`; `dashboard.ts:9480-9573` | 批注重载无 `paperKey` 竞态校验会串论文、不回推 Reconstruct、无 `_doc` 忽略变更；Companion `state-changed` 不刷新批注镜头 |
| `GAP-ANNO-09` | **P0** | Plugin | `dashboard.ts:4389-4460,9557-9572` | 后台 `state-changed` 无预警清空正在输入的 Living Memory 内联编辑器草稿；编辑器缺 IME 守卫与 `LayerStack` |
| `GAP-ANNO-05` | P1 | Rust | `annotations_ops.rs:142-256`; `annotations_batch_ops.rs:895` | `normalize_style` 静默剥离 `linked_anchors`/`visual_*`/`verification_status`；`MarginFallback` 页码取 `max` 失准 |
| `GAP-ANNO-06` | P1 | Rust+TS | `versions_ops.rs:407-469,615-688`; `dashboard.ts:7065-7068` | `restore`/`reset-live` 无锁且不 bump `state_seq`、`show` 不认 `restore_provenance`、`list` 漏旧备份、UI 虚假宣称「自动备份」 |
| `GAP-ANNO-07` | P1 | Rust | `ops_misc.rs:2238-2258,2313-2346` | `note set-flag` 不支持 Windows CRLF、误改缩进嵌套 YAML、写 DB 无锁无 `busy_timeout`、缺 symlink/边界校验 |
| `GAP-ANNO-10` | P1 | Plugin | `pdf-annotator.ts:10302-10408`; `dashboard.ts:3619-3632` | PDF 撤销删 AI 批注丢失元数据并换新 ID 断链、缺重入锁与 edit 撤销；Companion 撤销漏 `kind`/`style`/`rects` |
| `GAP-ANNO-11` | P1 | Plugin | `dashboard.ts:3572-3588,4567-4572,4923-4925` | Companion 升格无禁用/反馈/报错/刷新；删除与清除按钮缺防连点；记忆撤销失败静默吞错 |
| `GAP-ANNO-12` | P1 | Plugin | `research-record.ts:205-230,457`; `modals.ts:202,232` | 研究记录留空页码送出 `physical_page: 0`；保存后按钮文案与焦点停滞；追加更正重绘弹窗后焦点丢出对话框 |
| `GAP-ANNO-13` | P1 | Plugin | `dashboard.ts:3217-3236,6889-6899,7036`; `main.ts:7746`; `version-restore-modal.ts:74-108,167,427` | Companion/命令面板版本弹窗能力割裂、主线程同步 `readFileSync`、`"Invalid Date"`、筛选 0 命中误报无备份 |
| `GAP-ANNO-14` | P1 | Plugin | `pdf-annotator.ts:8130-8136`; `services/feedback.ts:60-184` | 批注弹层直出 `grounding_tier` 内部枚举；批注/记忆/版本/锁超时错误码未映射 L3 ERP 中文文案 |
| `GAP-ANNO-15` | P1 | Plugin | `dashboard.ts:9809-9944`; `pdf-annotator.ts:8070-8290,8785-8872`; `version-restore-modal.ts:353`; `styles.css:5296,8924,15606` | `MemoryFacetHistoryModal` 无 A11y、弹层与旁注卡缺键盘操作、Markdown 子组件泄漏、`VersionRestoreModal` 被截 300px、旁注栏窄屏溢出 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 持续更新）

### 4.1 L1 机器下限（Automated Floor）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含闭环卫生/契约/CSS/Obsidian Review） | `python3 -I scripts/preflight.py` | `[ ]` | 待完成 `GAP-ANNO-01` ～ `GAP-ANNO-15` 修复与 `docs/specs/README.md` 索引登记后全绿签收 |
| IPC 路由全覆盖（含新增 `reading-log --correct` / `--source-check` 探针） | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 当前 `reading-log` 仅探查 `--paper`，需补全 `--correct` 与 `--source-check` 原生探针并验绿 |
| Rust 核心测试与 Clippy（含损毁 JSONL 不清空、并发锁、Zero-Python 更正/溯源、DB 回灌、CRLF `set-flag`、版本 `state_seq` 回归） | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 现有 `annotations_ops`/`annotations_batch_ops`/`memory_log_ops`/`versions_ops`/`ops_misc` 基础单测存在；待补齐 `GAP-ANNO-01`～`07` 专项回归 |
| 插件构建、Typecheck、Gallery、Vitest、Bench | `npm run build && npm run typecheck && npm run gallery && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 已有 `living-memory-and-reset.test.ts`、`pdf-annotator.test.ts`、`pdf-annotation-css-contract.test.ts`、`ux-companion-modals-wave.test.ts`；待补跨表面同步、编辑草稿保护、保真撤销与 `ResearchRecordCaptureModal` 空页码回归 |
| 真实 Chromium UI 混沌套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待补充 `VersionRestoreModal` 高度与窄屏堆叠、Companion 批注/记忆 280px/360px 零溢出及旁注栏窄屏避让断言 |
| 真实前后端 E2E 测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待全栈修复后跑通批注 → 升格 → 研究记录更正 → Living Memory → 版本恢复端到端闭环 |

### 4.2 L2 真实 Chromium 像素与全链路体感上限（Visual Ceiling）

| 核验场景（表面 × 宽度 × 主题 × 关键状态） | 截图/证据标识 | 人工像素与交互核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| PDF 阅读器（6 色高亮 + 旁注栏 + 编辑弹层）`1440 / 680 / 540px` Dark + Light | 待修复后补录 | 需核验旁注栏窄屏避让、无 `margin_fallback` 原始枚举泄漏、键盘焦点可见 | `[ ]` |
| Companion 侧栏（Memory 6 维内联编辑 + Annotations 列表 + Versions 模式）`360 / 300 / 280px` Dark + Light | 待修复后补录 | 需核验长文本不溢出、空态分治（筛选 0 命中 vs 无备份）、行内确认条清晰可读 | `[ ]` |
| `VersionRestoreModal` & `ResearchRecordModal` & `MemoryFacetHistoryModal` `1060 / 680px` Dark + Light | 待修复后补录 | 需核验 `VersionRestoreModal` 解除 `300px` 截断、680px 窄屏堆叠不挤爆、Diff 对比清晰 | `[ ]` |

### 4.3 真机待确认项（Beta 通道验证清单）
- 在真实 **Windows 11 Obsidian（CRLF `.md` 主笔记 + 防病毒实时扫描）** 下：验证 `note set-flag` 保留 `\r\n` 与正文零改动；连续快速在 PDF 创建/编辑/删除/撤销 10 条批注并同时运行后台 OCR，确认 `annotations.jsonl` 零丢失且 SQLite 计数一致。
- 在 **Zero-Python 真机包** 下：在 Companion 点击「升格」→ 打开研究记录详情 → 点击「打开来源 PDF」→ 追加一条更正记录 → 打开「版本历史」恢复旧版再重置为最新解析版本，验证全程无 Python 依赖报错且 PDF/Reconstruct/Companion/Base 五表面实时收敛。
- 在真实中文系统输入法（Windows 微软拼音 / macOS 拼音）下：于 Living Memory 内联编辑器与批注弹层输入中文组合字期间按 `Esc`/`Enter`，确认绝不误关编辑器或丢失草稿。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

> 后续任意版本若发现本功能回归或提出二期增强，**必须直接从本文档出发并在下表追加 Revision**。

| 日期 | Revision / 版本 | 类型（变更 / PDCA 修复） | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 全量源码审计 | 以 `DEVELOPMENT-WORKFLOW.md` 三层闭环规范反向审计无损 PDF 批注、Living Memory Card、研究记录、版本恢复与 D-3 笔记不变量 | 基于 `8dc0a378` 定位 15 项真实开环缺陷（`GAP-ANNO-01`～`GAP-ANNO-15`），含 6 项 P0：`annotations.jsonl`/`memory-card.json` 损毁或瞬时读错清空整文件、`memory-card.json` 无锁 RMW 与 `agent-apply` 锁外 TOCTOU、`reading-log --correct/--source-check` Zero-Python 断链、SQLite 静默漂移+原生日志不写 DB+重建 DB 不回灌 Sidecar、PDF 重载串论文与 Reconstruct/Companion 批注失步、后台 `state-changed` 抹除 Living Memory 未保存草稿 | 已登记为本 Spec 阻断项，待后端与前端修复切片认领并补齐 Rust / Vitest / IPC 探针 / Chromium 混沌回归 | `pending-closure` |
