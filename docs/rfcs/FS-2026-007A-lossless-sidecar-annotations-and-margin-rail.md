---
rfc_id: FS-2026-007A-lossless-sidecar-annotations-and-margin-rail
title: "无损 PDF 批注（Sidecar JSONL × 三级 Grounding × 旁注栏）"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-006-reader-viewport-vs-annotations-arbitration
  - FS-2026-007B-living-memory-card-and-research-records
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
---

# [FS] 无损 PDF 批注（Sidecar JSONL × 三级 Grounding × 旁注栏）活 RFC 与闭环设计文档

> **文档角色**：PaperForge 单篇级无损批注事件日志（`<ws>/annotations.jsonl`）、三级 PDF Grounding、SQLite 查询镜像与重建回灌、旁注栏（Margin Rail）、PDF ↔ Reconstruct ↔ Companion 批注同步及高保真撤销栈的唯一权威原子 RFC。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)；源审计快照见 `PF-20261229-fs-annotations-living-memory-versions.md`（基线 `8dc0a378`）。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **原始 PDF 零污染与损毁不清空**：在 PDF 原文与重构阅读器做高亮、下划线、框选、旁注时，绝不能写回原始 PDF 字节流；已有 `annotations.jsonl` 遇非法 UTF-8 截断字节或瞬时读错时，绝不能退回空串覆写清空历史批注。
  2. **多表面不串台、撤销不丢元数据**：快速切换论文时异步 `listAnnotations` 绝不能把 A 论文批注串到 B 论文；PDF、Reconstruct 与 Companion 任一入口删改后三端必须收敛；误删 AI 或用户批注后撤销必须 100% 保留原 `kind`、`author`、`lens`、`style`、`rects` 与锚定元数据。
  3. **窄屏与无障碍不失守**：批注编辑弹层不得向用户泄漏内部 `grounding_tier` 枚举；旁注栏不得在窄分栏或双栏翻译下裁切溢出，且必须支持键盘访问并在重绘时释放 Markdown 子组件。
- **端到端闭环体验目标**：以 `<ws>/annotations.jsonl` 为故障半径仅 1 篇的 Tier-0 真源，配合单篇文件锁、无损解码、自动压缩、SQLite 镜像与跨表面事件广播，实现 PDF ↔ Reconstruct ↔ Companion 批注镜头 ↔ SidePeek/Base 计数实时收敛、零静默数据丢失。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`annotations_ops.rs`、`annotations_batch_ops.rs`、`query_ops.rs`（`annotations list/pdf-info` 与 `replay_active_annotations`）、`index_ops.rs`（重建 DB 时回灌 `annotations.jsonl` 至 `paper_annotations`）、`kernel_router.rs`。
  - 前端（`paperforge/plugin/src/`）：`views/pdf-annotator.ts`（批注 CRUD、颜色、编辑弹层、旁注栏、撤销栈、跨表面重载）、`views/reconstruct-reader.ts`（内联选段批注、高亮同步、热键撤销）、`views/dashboard.ts`（Companion `annotations` 镜头列表、删改/撤销/升格触发按钮、`state-changed` 刷新）、`uikit/side-peek.ts`、`views/paperforge-base-view.ts`（批注计数与 `SidePeek`）、`services/feedback.ts`（批注与锁超时错误映射）、`styles.css`（旁注栏布局）。
  - 伴随仓：只读消费 OCR `derived/blocks.structured.jsonl`、`figure_inventory.json`、`table_inventory.json`，零协议修改。
- **Non-Goals**：
  - 不修改原始 PDF 字节流（零 PDF 内嵌写回）。
  - Living Memory Card、研究记录 `reading-log` / `project-log` 持久化及升格目标写入、`note set-flag` 拆归 [FS-2026-007B](FS-2026-007B-living-memory-card-and-research-records.md)。
  - OCR 展示层版本历史与恢复拆归 [FS-2026-007C](FS-2026-007C-ocr-version-history-and-restore.md)（非本 RFC `related_rfcs` 直接依赖）。
  - 全局 `LayerStack`/焦点/IME、跨表面总线、锁与原子 IO、视口手势 vs 批注撤销仲裁一律引用下方 `XC-*` 契约，不在本文件重复定义。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-001](XC-2026-001-layerstack-focus-lightbox.md)：批注编辑弹层与旁注卡的 `LayerStack` Esc 退栈、Tab 焦点陷阱、焦点归位与 IME 守卫。
  - [XC-2026-002](XC-2026-002-cross-surface-state-ssot.md)：`paperforge:state-changed` × `.state-seq.json` 跨表面刷新与 `paperKey` 竞态守卫。
  - [XC-2026-003](XC-2026-003-storage-locks-atomic-io-recovery.md)：`annotations.jsonl.lock` 单篇写锁、锁内去重/读改写、原子写盘与损毁文件零清空保护。
  - [XC-2026-006](XC-2026-006-reader-viewport-vs-annotations-arbitration.md)：双模阅读器视口手势 vs 划词批注、`Ctrl/Cmd+Z` 撤销栈控制权仲裁。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流

```mermaid
sequenceDiagram
    participant U as 研究者 / AI Agent
    participant UI as PDF / Reconstruct / Companion
    participant D as Rust Daemon (annotations_ops / batch_ops / query_ops)
    participant FS as annotations.jsonl & paperforge.db & .state-seq.json
    U->>UI: 划词高亮/下划线/框选/编辑/删除/撤销/批量 Grounding
    UI->>D: CLI / IPC (--json)
    D->>FS: 获取 annotations.jsonl.lock -> 字节流容错解码 -> 三级 Grounding / style 校验
    D->>FS: 原子写盘 (+条件压缩) -> 同步 paper_annotations -> bump state_seq
    D-->>UI: 结构化 PFResult 回执 + .state-seq.json 通知
    UI-->>U: 校对 paperKey 后更新 _annotations / Undo 栈 / 旁注栏 / Reconstruct / Companion / Base
```

- **入口与防呆清单（Places → Affordances → Connections）**：
  - **PDF 阅读器（`PaperForgePdfView`）**：主工具栏 6 色高亮分体按钮（`yellow`/`green`/`blue`/`pink`/`red`/`purple`）+ 折叠标记栏（`underline`/`strikethrough`/`area`/`note`/`textbox`/`shape`/`ink`）+ 选区浮条 + 批注编辑弹层 + 右侧旁注栏 Margin Rail + 侧栏「批注」Tab（筛选/采纳/升格/删除/清空 AI 批注）+ `Ctrl/Cmd+Z` 撤销栈。
  - **重构阅读器（`ReconstructReaderController`）**：iframe 内划词 → `pf:selection` → 选段工具栏（5 色高亮 + 下划线 + 行内批注输入框 + 复制引用 + 向 AI 提问）→ `addAnnotation(anchor_kind="block_text", block_id, anchor_lang)` → 回推 `pf:apply-highlights`（0 条也发空数组清除残留）；iframe 内 `Ctrl/Cmd+Z` 透传宿主撤销（仲裁规则遵守 `XC-2026-006`）。
  - **Companion 侧栏（`annotations` 镜头）**：批注列表支持跳页、升格为研究记录（写入端见 `FS-2026-007B`）、删除与撤销提示；防连点禁用并同步 `paperforge:state-changed`。
  - **终态收敛保证**：任何批注增改删、采纳、清空 AI 批注、批量标注成功后，磁盘 Sidecar、SQLite `paper_annotations` 镜像与 `.state-seq.json` 必须同步收敛；写入失败须诚实暴露并保留 Undo 栈项/输入草稿。

### 2.2 前后端唯一共享状态机（SSOT）

| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `draft_selecting` | 用户在 PDF/Reconstruct 划词或拖拽选区 | 选区待标记 / Selecting | 高亮/下划线/框选/写批注/取消(`Esc`) | `persisting` / `idle` |
| `persisting` | `annotations add/update/delete/adopt` 写盘中（禁用重复提交） | 保存中… / Saving… | 等待回执（锁定弹层防误关） | `active_user` / `active_agent` / `deleted_undoable` / `error_retryable` |
| `active_user` | 活跃用户批注（`author="user"`），`provenance_status` ∈ `verified \| changed \| unknown` | 我的批注 / My Note | 编辑颜色与内容、跳页、升格为研究记录、复制引用、删除 | `persisting` → `deleted_undoable` |
| `active_agent` | 活跃 AI 批注（`author="agent"`，含 `lens` 与三级 `grounding_tier`） | AI 导读批注 / AI Guide | 采纳为我的批注(`adopt`)、编辑、跳页、按镜头清空(`clear-agent`)、删除 | `active_user` / `deleted_undoable` |
| `deleted_undoable` | 已写入 `{"op":"delete"}` 且快照保存在会话 Undo 栈（6s Toast + `Ctrl/Cmd+Z`） | 已删除（可撤销） / Deleted (Undo) | 点击「撤销」或 `Ctrl/Cmd+Z`（完整保真恢复原 `kind`/`author`/`lens`/`style`/`rects`） | `active_user` / `active_agent` / `tombstoned` |
| `error_retryable` | 校验失败、文件锁超时或 Daemon 离线 | 保存失败 / Save Failed | 「重试」CTA / 保留草稿重新编辑 | `persisting` / `idle` |

- **三级 PDF Grounding 枚举与 L3 映射（严禁向 UI 直接渲染内部枚举原词）**：
  - **Tier 1（精确文本/对象锚定）**：`exact` / `exact_text` / `exact_object` / `exact_visual` → L3 显示「精确定位」。
  - **Tier 2（区块/模糊/手工定位）**：`block_match` / `block_fuzzy` / `manual` → L3 显示「段落定位 / 手动标记」。
  - **Tier 3（页边兜底锚定）**：`margin_fallback`（`kind="margin"`，`rects=[[0.02,0.08,0.06,0.16]]`）→ L3 显示「页边批注」。
- **跨表面同步矩阵（遵守 `XC-2026-002`）**：
  - **PDF 创建/编辑/删除/撤销**：立即刷新目标页覆盖层、旁注栏、侧栏列表并同步压入 Undo 栈；若 Reconstruct 已挂载立即 `applyHighlights(...)`；通过 `paperforge:pdf-state` + `paperforge:state-changed` 更新 Companion 与 Base 计数。
  - **Reconstruct 内联高亮/撤销**：与 PDF 共享 `this._annotations` 与 `_undoStack`，立即 `applyHighlights(...)`（0 条也发空数组），并触发 `_emitReaderStateToCompanion()`。
  - **Companion 删除/撤销/升格 或 MCP 批量标注**：订阅 `paperforge:state-changed`（含仅开 Reconstruct 无 `_doc` 场景），经 `paperKey` 竞态校验后重载并回推 Reconstruct；Companion 同步调用 `_refreshCompanionAnnotationsLens`；Base 与 `SidePeek` 增量刷新 `user_ann_count`/`agent_ann_count`。

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `annotations pdf-info` / `list` | Immediate | `<paper_key> --json` → 活跃批注列表（按 `page, y0, x0, created_at` 排序）与实时 `provenance_status`（`verified\|changed\|unknown`） | `[x]` |
| `annotations add` | Immediate | `<paper_key> --page N --rects-json ... [--kind --color --intent --exact-text --comment --tags-json --style-json] --json` → 校验保留完整 `AnnotationStyleDto`（含 `linked_anchors`/`visual_*`/`anchor_*`/`verification_status`）；写 JSONL + 条件压缩 + 同步 SQLite + bump `state_seq` | `[x]` |
| `annotations update` / `delete` / `adopt` / `clear-agent` | Immediate | `<paper_key> [<ann_id>] [--color --comment --tags-json --style-json --rects-json --lens] --json` → 在 `annotations.jsonl.lock` 内读改写 + 条件压缩 + SQLite 同步 + bump `state_seq` | `[x]` |
| `annotations promote` | Immediate | `<paper_key> <ann_id> [--usage --project] --json` → 升格为 `reading-log` 记录（附 PDF 物理页溯源，写入契约归 `FS-2026-007B`）+ 去重 + 镜像 SQLite + bump `state_seq` | `[x]` |
| `annotations agent-apply` / `native.ground.quote` | Immediate | `<paper_key> --input -\|path [--lens --replace-lens --dry-run --strict --max-items]` → 锁内去重 + 三级 Grounding + 批量原子写盘 + SQLite 批量同步 + 单次 bump `state_seq` | `[x]` |

- **错误码 → ERP 恢复映射**（由 `services/feedback.ts#formatHumanError` 统一翻译）：
  - `PAPER_NOT_FOUND` / `PATH_NOT_FOUND` → Inline Banner / Notice → 「未找到该论文记录，可能已被移除或尚未同步」 → 「重新同步文献库」/「关闭」。
  - `VALIDATION_ERROR`（`Annotation not found`）→ Error Pill / Toast → 「该批注已不存在，列表可能已更新」 → 「刷新批注列表」。
  - `LOCK_TIMEOUT` / `DATABASE_BUSY` → Error Pill / 持久 Toast → 「文件正忙（后台任务正在写入），请稍后重试」 → 「重试」。
  - `CONFIG_ERROR` → Recovery Banner → 「文献库配置缺失或异常，无法读写批注与记忆」 → 「打开设置修复」。
- **跨表面同步与三轴预算**（遵守 `XC-2026-002` / `XC-2026-003`）：
  - **存储**：所有写路径在行数 `≥ 100` 且 `> 2×` 活跃数且 `has_corrupt == false` 时触发原子压缩；`area` 截图压缩为 JPEG。
  - **内存**：80 页 / 240 批注（`PDF-004`）下旁注栏每次重绘**必须卸载上一批子 `Component`**，禁止向长生命周期 `_mdComponent` 无限挂载子渲染组件。
  - **耗时**：单条批注 CRUD `< 15ms` P95（Native Rust 零 Python）；`annotations list` `< 5ms`。
  - **兼容与灾备**：兼容无 `style` 字段的老版 `annotations.jsonl`；删除 `paperforge.db` 后执行 `memory build` 必须从全部单篇 `annotations.jsonl` 100% 无损重建 `paper_annotations`。
  - **横向兄弟约束**：`annotations_ops.rs` ↔ `annotations_batch_ops.rs` ↔ `query_ops.rs` 应抽共享 JSONL 扫描/写盘/SQLite 同步模块消除分叉；`pdf-annotator.ts` ↔ `reconstruct-reader.ts` ↔ `dashboard.ts` 统一批注渲染与撤销契约。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

> 基于 `8dc0a378` 源码逐行审计；`GAP-ANNO-01/02/04/11/14b/15` 的非批注切片分别归属 [FS-2026-007B](FS-2026-007B-living-memory-card-and-research-records.md) 与 `FS-2026-007C`。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **JSONL 无损读写、锁内去重与自动压缩** | 非 UTF-8/瞬时读错绝不清空旧数据；写前持锁防 TOCTOU；`add` 触发条件压缩 | `[ ]` | **已落地**：基础 JSONL 追加/压缩逻辑与 `annotations.jsonl.lock` (`annotations_ops.rs:489-612, 1249-1258`)。<br>**GAP-ANNO-01 (P0·数据丢失)**：`annotations_ops.rs:601` & `annotations_batch_ops.rs:489` 中 `fs::read_to_string(jsonl_path).unwrap_or_default()` 在已有文件含非法 UTF-8 字节或遇瞬时读锁错误时退回空串并覆写整文件，**永久清空全部历史批注**；`scan_jsonl_state` (`annotations_ops.rs:490`, `annotations_batch_ops.rs:381`) 与 `replay_active_annotations` (`query_ops.rs:3934`) 同样在非 UTF-8 时返回空集（违背 `PDF-016`）；应按字节流 `from_utf8_lossy` 解码并标记 `has_corrupt=true`（禁用自动压缩）。（`memory-card.json` 与 `append_jsonl_atomic` 部分见 `FS-2026-007B`。）<br>**GAP-ANNO-02 (P0·并发竞态)**：`annotations_batch_ops.rs:625` 锁外去重、`1139` 才加锁存在 TOCTOU 重复写入；`annotations_ops.rs:1255` `handle_add` 传 `None` 永不触发压缩。（`memory-card.json` 无锁部分见 `FS-2026-007B`。） |
| **B2** | **SQLite 镜像一致性、DB 重建回灌与三级 Grounding 保真** | SQLite 同步失败不静默吞错；重建 DB 回灌 `annotations.jsonl`；`normalize_style` 保留全部合法字段 | `[ ]` | **已落地**：`annotations` CRUD/promote 已原生化 (`annotations_ops.rs:987-1002`)；`annotations_batch_ops.rs:825-939` 接入 `paperforge_ground` 三级定位。<br>**GAP-ANNO-04 (P0·SQLite 漂移与断联)**：`annotations_ops.rs:636-715` & `annotations_batch_ops.rs:502-582` 在 `paperforge.db.write.lock` 2s 超时或 SQL 失败时静默 `return`/`let _ =` 吞错；`index_ops.rs:1974-2200` (`build_memory_db`) 从不回灌 `annotations.jsonl`。（`reading-log`/`project-log` 部分见 `FS-2026-007B`。）<br>**GAP-ANNO-05 (P1·元数据静默丢弃)**：`annotations_ops.rs:142-256` (`normalize_style`) 白名单漏掉 `linked_anchors`、`verification_status`、`visual_placement`、`visual_rect`（见 `paperforge-client.ts:210-226`），`add`/`update` 静默剥离；`annotations_batch_ops.rs:895` `MarginFallback` 取 `gr.page.max(page_hint)` 而非优先有效 `gr.page`。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **跨表面同步与 `paperKey` 竞态守卫** | PDF ↔ Reconstruct ↔ Companion ↔ Base/SidePeek 全链路收敛，快切论文不串批注 | `[ ]` | **已落地**：`reconstruct-reader.ts:1024-1026` 0 条高亮也会清旧标记；`paperforge-base-view.ts:1744-1765, 9046-9116` `SidePeek` 响应 `state-changed`；`dashboard.ts:502-529` 清理 `_modeSubscribers`；`side-peek.ts:188-198` 清理 `_exitTimer` 与 `LayerStack`。<br>**GAP-ANNO-08 (P0·跨表面失步与串批注竞态)**：`pdf-annotator.ts:2444-2462` `_reloadAnnotationsOnly()` 在 `await listAnnotations(key)` 后**未校验 `this._state.paperKey === key`**（快切论文会串批注，违背 `PDF-017`），且**从未调用 `this._reconstructReader.applyHighlights(...)`**；`pdf-annotator.ts:2387` 因 `if (!key || !this._doc) return;` 导致无 PDF 仅开 Reconstruct 时忽略 `state-changed`；`pdf-annotator.ts:8298-8339` 弹层编辑批注后未同步 Reconstruct；`dashboard.ts:9480-9573` 收到 `state-changed` 后只清 `_companionAnnCache` 却**从未调用 `_refreshCompanionAnnotationsLens`**。 |
| **F2** | **高保真撤销、防连点、IME/A11y、窄屏旁注栏、L3 文案与内存清理** | 撤销不丢元数据；无连点重复提交；遵守 `XC-2026-001`；旁注栏窄屏避让；无原始枚举泄漏；卸载子 `Component` | `[ ]` | **已落地**：`pdf-annotator.ts:8258`、`reconstruct-reader.ts:664, 1269` 已加 IME 守卫；`.pf-companion-ann-item` (`styles.css:25262`) 基础响应式可用。<br>**GAP-ANNO-10 (P1·撤销失真与链断裂)**：`pdf-annotator.ts:10302-10408`（核心 `10302-10355`）撤销删除 AI 批注走 `addAnnotation` 永久丢失 `author="agent"`/`lens`/`grounding_tier`/`visual_rect`/`linked_anchors` 且生成新 `ann_id`（导致栈内更早 `create` 条目二次撤销报 `Annotation not found`）；不支持 `update`/`adopt`/`clear-agent` 撤销；无 `_undoInFlight` 防重入锁且失败即丢栈项；撤销未发 `_emitReaderStateToCompanion()`。`dashboard.ts:3619-3632` Companion 删除撤销漏传 `kind`/`intent`/`tags`/`style`，且缺失 `rects` 时传 `undefined` 致 `Invalid rects-json`。<br>**GAP-ANNO-11 (P1·Companion 批注防连点)**：`dashboard.ts:3572-3588` 中 Companion「升格」（`3572-3575`）无禁用态、无成功 Notice、无 `.catch()` 且不刷新研究记录列表，`delBtn`（`3583-3588`）无并发禁用。（记忆清除部分见 `FS-2026-007B`。）<br>**GAP-ANNO-14a (P1·内部枚举泄漏)**：`pdf-annotator.ts:8130-8136` 在批注编辑弹层 `.pf-pdf-popover-grounding` 直接输出原始内部枚举 `existingAnn.grounding_tier`（如 `margin_fallback`、`exact_visual`），违背 L3 零黑话铁律。<br>**GAP-ANNO-14b (P1·错误码未映射)**：`services/feedback.ts:60-184` 未映射 `PAPER_NOT_FOUND`、批注 `VALIDATION_ERROR` 与 `paperforge.db.write.lock timed out`。<br>**GAP-ANNO-15a (P1·弹层与旁注卡 A11y/焦点)**：`pdf-annotator.ts:8070-8290` 批注编辑弹层无焦点归位、无 Tab 焦点陷阱且保存中未阻断关闭；`pdf-annotator.ts:8818-8857` 旁注卡仅支持鼠标（缺 `tabindex`/`role`/键盘操作，违背 `PDF-018`）。<br>**GAP-ANNO-15b (P1·旁注栏窄屏溢出)**：`styles.css:15606-15614` `.pf-pdf-margin-rail`（`left: calc(100% + 14px); width: 264px`）无窄屏或双栏翻译避让规则，`<= 680px` / `<= 540px` 下触发裁切或横向溢出。<br>**GAP-ANNO-15c (P1·子组件内存泄漏)**：`pdf-annotator.ts:8830-8838`（范围 `8785-8872`）每次 `_refreshOverlays()` 重建旁注栏均向长寿命 `this._mdComponent` 挂载新 `MarkdownRenderer` 子组件而从未卸载旧子组件。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待 `GAP-ANNO-01/02/04/05/08/10/11/14a/14b/15` 收口后执行 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 待验证 `annotations` / `native.ground.quote` 路由全绿 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 需补损毁 JSONL 不清空、锁内去重、`add` 触发压缩、SQLite 回灌与 `normalize_style` 保真单测 |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 既有 `pdf-annotator.test.ts`、`pdf-annotation-css-contract.test.ts`；待补跨表面同步、高保真撤销、`grounding_tier` L3 映射与子组件卸载测试 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待核验 PDF 旁注栏与编辑弹层 `1440 / 680 / 540px` × Dark/Light、Companion 批注列表 `360 / 300 / 280px` 零溢出及键盘焦点可见 |

- **真机待确认项**：Windows 11 + 防病毒实时扫描下连续快速创建/编辑/删除/撤销 10 条批注并并发运行后台 OCR，确认 `annotations.jsonl` 零丢失且 SQLite 计数一致。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建活 RFC（拆自 `PF-20261229-fs-annotations-living-memory-versions`） | 按单一原子职责将批注 Sidecar、三级 Grounding 与旁注栏拆出为独立 `FS-2026-007A` | 完整继承 `8dc0a378` 审计中的批注切片缺口（`GAP-ANNO-01/02/04/05/08/10/11/14a/14b/15`）及全部 `file:line` 锚点 | 待实现切片认领并补齐 Rust / Vitest / Chromium 回归 | `pending-closure` |
