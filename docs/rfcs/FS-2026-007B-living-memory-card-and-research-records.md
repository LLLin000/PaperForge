---
rfc_id: FS-2026-007B-living-memory-card-and-research-records
title: "Living Memory Card（6 维记忆）× 永久研究记录与 D-3 洁净笔记标记"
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
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - FS-2026-007A-lossless-sidecar-annotations-and-margin-rail
  - FS-2026-007C-ocr-version-history-and-restore
contracts:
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

# [FS] Living Memory Card（6 维记忆）× 永久研究记录与 D-3 洁净笔记标记 活 RFC 与闭环设计文档

> **文档角色**：PaperForge 6 维 Living Memory Card（`<ws>/ai/memory-card.json`）、永久研究记录（`<engine>/logs/{reading-log,project-log}.jsonl` 与 `methodology`）Zero-Python 原生读写与更正溯源，以及 D-3 人类主权洁净 `.md` 笔记约束下 `note set-flag` / `deep-finalize` 的唯一权威原子 RFC。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)；源审计快照见 `PF-20261229-fs-annotations-living-memory-versions.md`（基线 `8dc0a378`）。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **主笔记零污染与跨平台换行安全**：记忆卡片与研究记录绝不能自动向用户的 `<KEY>.md` 正文写入机器区块；`note set-flag` 只允许外科式更新 YAML Frontmatter 顶层字段，在 Windows `\r\n` 文件与缩进嵌套 YAML 下绝不能跳过或破坏结构。
  2. **记忆草稿不丢失、并发不覆盖**：在 Companion 内联编辑记忆维度时，后台 `state-changed` 绝不能抹掉未保存草稿；并发 UI 与 MCP 精炼 `memory-card.json` 不得丢失更新；损坏时精炼单维度不得清空其余全部维度与历史。
  3. **Zero-Python 研究记录全链路原生可用**：打开来源 PDF（`--source-check`）与追加更正记录（`--correct`）绝不能在无 Python 环境下硬失败；原生写入的 `reading-log` / `project-log` 必须去重、同步 SQLite 并触发跨表面刷新，且重建数据库时可无损回灌。
- **端到端闭环体验目标**：以 `<ws>/ai/memory-card.json` 和 `<engine>/logs/{reading-log,project-log}.jsonl` 为 Tier-0 真源，配合单篇/日志写锁、原子落盘、SQLite 镜像与 `.state-seq.json` 广播，实现 Companion `memory` 镜头 ↔ 研究记录弹窗 ↔ SidePeek ↔ Base 表格计数实时收敛。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`memory_log_ops.rs`、`deep_read_ops.rs`、`ops_misc.rs`（`note set-flag`）、`board_ops.rs`（`memory-card get/history` & `load_reading_log_native`）、`index_ops.rs`（重建 DB 时回灌 `memory-card.json`、`reading-log.jsonl`、`project-log.jsonl`）、`kernel_router.rs`。
  - 前端（`paperforge/plugin/src/`）：`views/dashboard.ts`（Companion `memory` 镜头、Living Memory 内联编辑、清除撤销、`MemoryFacetHistoryModal`）、`views/research-record.ts`（`ResearchRecordCaptureModal` 与 `ResearchRecordModal`）、`views/modals.ts`（统一模态基类交互）、`uikit/side-peek.ts`、`views/paperforge-base-view.ts`（记忆卡片与 `memory_facet_count`）、`services/feedback.ts`（记忆/记录/锁超时错误映射）、`client/paperforge-client.ts`（`reading-log` 客户端）、`styles.css`（`.pf-record-meta-grid`）。
- **Non-Goals**：
  - 无损 PDF 批注 CRUD、三级 Grounding 与旁注栏拆归 [FS-2026-007A](FS-2026-007A-lossless-sidecar-annotations-and-margin-rail.md)。
  - OCR 展示层版本历史与恢复（`L4b`）拆归 [FS-2026-007C](FS-2026-007C-ocr-version-history-and-restore.md)。
  - 不自动向用户 `.md` 主笔记正文写入 `<!-- paperforge:memory -->` 区块（主权边界由 `XC-2026-007` 仲裁）。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-001](XC-2026-001-layerstack-focus-lightbox.md)：`MemoryFacetHistoryModal`、`ResearchRecordCaptureModal`、`ResearchRecordModal` 与内联编辑器的 `LayerStack`、焦点归位与 IME 守卫。
  - [XC-2026-002](XC-2026-002-cross-surface-state-ssot.md)：`paperforge:state-changed` × `.state-seq.json` 跨表面刷新与编辑态防冲刷策略。
  - [XC-2026-003](XC-2026-003-storage-locks-atomic-io-recovery.md)：`memory-card.json.lock`、日志锁、原子 IO、坏文件零清空保护与 `paperforge.db.write.lock`。
  - [XC-2026-007](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md)：D-3 人类主权洁净 `.md` 笔记不变量（禁止正文章节自动注入，Frontmatter 外科式更新保留 LF/CRLF 与正文逐字节不变）。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流

```mermaid
sequenceDiagram
    participant U as 研究者 / AI Agent
    participant UI as Companion / ResearchRecordModal / SidePeek
    participant D as Rust Daemon (memory_log_ops / deep_read_ops / ops_misc)
    participant FS as memory-card.json / reading-log.jsonl / note.md / paperforge.db
    U->>UI: 精炼/清除记忆 · 回滚历史 · 保存/更正研究记录 · 切换笔记标记
    UI->>D: CLI / IPC (--json)
    alt Living Memory / 研究记录
        D->>FS: 获取单篇/日志锁 -> 损毁容错读/SHA-256 去重 -> 原子写盘 -> 同步 SQLite -> bump state_seq
    else note set-flag / deep-finalize (D-3)
        D->>FS: 校验非 symlink 且在 Vault 内 -> 持 DB 锁 -> 仅改列 0 YAML 字段(保留 LF/CRLF 与正文) -> bump state_seq
    end
    D-->>UI: 结构化 PFResult 回执 + .state-seq.json 广播
    UI-->>U: 更新记忆卡片(编辑中延迟合并)/研究记录详情/SidePeek/Base
```

- **入口与防呆清单**：
  - **Companion `memory` 镜头**：6 个标准维度（`overview` / `idea_logic` / `methods_params` / `research_craft` / `critique_limits` / `my_connection`）+ 可选自定义维度、关联研究记录与版本历史入口（版本弹窗见 `FS-2026-007C`）；内联编辑器 `.pf-living-memory-editor` 期间**免疫后台 `state-changed` 整块重绘**。
  - **研究记录弹窗**：`ResearchRecordCaptureModal`（捕获原文 + 用途 + 可折叠来源定位；可选 `page` 字段留空传 `undefined` 而非 `0`）、`ResearchRecordModal`（详情/结构化溯源/跳来源 PDF/追加更正，重绘后保留焦点）、`MemoryFacetHistoryModal`（单维度修订时间轴与一键回滚）。
  - **D-3 笔记工作流标记**：`note set-flag`（`do_ocr` / `analyze`）与 `deep-finalize`（`deep_reading_status`）遵守 `XC-2026-007`，只做列 0 顶层 Frontmatter 外科式更新并校验 Vault 边界与非符号链接。
  - **批注升格联动**：由 [FS-2026-007A](FS-2026-007A-lossless-sidecar-annotations-and-margin-rail.md) 的 `annotations promote` 触发，在本模块收敛 `reading-log.jsonl`、SQLite `reading_log` 与 Companion 研究记录列表刷新。

### 2.2 前后端唯一共享状态机（SSOT）

| 域 / 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| **Memory**：`empty` → `populated` | 6 标准维度均空 / 至少 1 维度有值 | 未填写 / 已记录 | 开始编辑、查看历史 | `editing_inline` |
| **Memory**：`editing_inline` | `.pf-living-memory-editor` 聚焦输入中（免疫后台重绘） | 编辑中（草稿受保护） | 保存、取消(`Esc`，IME 守卫) | `saving` / `populated` |
| **Memory**：`saving` / `cleared_undoable` / `history_restoring` | 写盘中 / 清除后保留 `history` 与 6.5s 撤销提示 / 回滚为新修订(`revision+1`) | 保存中… / 已清除（可撤销） | 等待回执、撤销清除 | `populated` / `empty` |
| **Records**：`draft` → `recorded(active)` → `corrected` | 写 `<engine>/logs/reading-log.jsonl`（SHA-256 `source_binding` + `paper_id+excerpt` 去重）并镜像 SQLite `reading_log`；`provenance.status` ∈ `verified \| changed \| unknown` | 草稿 / 已记录 / 已更正 | 打开来源 PDF（原位校验溯源）、追加更正（不覆写原条）、跳父论文 | `recorded` / `corrected` |

- **跨表面同步矩阵（遵守 `XC-2026-002`）**：
  - **Companion / MCP 精炼或清除 Living Memory**：刷新 Memory 镜头（若正在 `.pf-living-memory-editor` 内编辑则延迟合并，绝不清空草稿）；同步刷新 Base `memory_facet_count` 与已打开的 `SidePeek` 记忆卡片。
  - **研究记录写入 / 升格 / 更正**：同步写 `reading-log.jsonl` + SQLite `reading_log` + bump `state_seq`，确保只读 SQLite 的 `load_reading_log_native` 立即可见。

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `memory-card get` / `history` / `refine` / `clear` | Immediate | `<paper_key> [--facet F --content C] --json` → 持 `memory-card.json.lock` 原子读写（损毁不静默清空其他维度）+ 同步 `paper_memory_cards`/`paper_memory_history` + bump `state_seq` | `[x]` |
| `reading-log`（`--search` / `--write` / `--lookup` / `--correct` / `--source-check` / `--render`） | Immediate | 对应标志 + `--json` → **全部子动词必须 100% Native Rust（零 Python 回退）**；写/更正去重、同步 SQLite `reading_log` 并 bump `state_seq` | `[ ]`（待补 `--correct`/`--source-check` 探针） |
| `note set-flag` | Immediate | `--key K --field do_ocr\|analyze --value true\|false --json` → 持 DB 写锁 + 更新 `formal-library.json` + 外科式更新 Frontmatter（兼容 LF/CRLF、列 0 键、非 symlink 且在 Vault 内）+ bump `state_seq` | `[x]` |

- **错误码 → ERP 恢复映射**（由 `services/feedback.ts#formatHumanError` 统一翻译）：
  - `VALIDATION_ERROR`（`content exceeds 2000 chars` / `page >= 1`）→ 行内表单报错 + 轻抖 → 「输入超出字数限制或页码无效，请调整后重试」 → 聚焦错误输入框保留草稿。
  - `UNSUPPORTED_COMMAND` / `NO_PYTHON` → Modal Inline Alert → 「当前版本内核暂不支持此操作，请升级守护进程」 → 「打开诊断」/「复制错误」。
  - `LOCK_TIMEOUT` / `DATABASE_BUSY` → Error Pill / 持久 Toast → 「文件正忙（后台任务正在写入），请稍后重试」 → 「重试」。
  - `PAPER_NOT_FOUND` / `PATH_NOT_FOUND` → Inline Banner / Notice → 「未找到该论文记录，可能已被移除或尚未同步」 → 「重新同步文献库」/「关闭」。
- **三轴预算与灾备（遵守 `XC-2026-003`）**：
  - **存储**：`memory-card.json` 历史上限 `MAX_HISTORY_ENTRIES = 60` 条/篇、单维度 `≤ 2000` 字；兼容 `facets` 为数组或对象两种历史格式。
  - **耗时**：单条记忆 CRUD `< 15ms` P95（Native Rust 零 Python）。
  - **灾备重建**：删除 `paperforge.db` 后执行 `memory build` 必须从全部单篇 `ai/memory-card.json`、`reading-log.jsonl`、`project-log.jsonl` 100% 无损重建 `paper_memory_cards`、`paper_memory_history`、`reading_log`、`project_log`。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

> 基于 `8dc0a378` 源码逐行审计；`GAP-ANNO-01/02/04/11/14b/15` 的批注与版本切片分别归属 [FS-2026-007A](FS-2026-007A-lossless-sidecar-annotations-and-margin-rail.md) 与 [FS-2026-007C](FS-2026-007C-ocr-version-history-and-restore.md)。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **记忆卡片与日志无损读写、并发锁与尾换行保护** | `memory-card.json` 损毁不清空其余维度；写前持锁；DB 忙不跳过 `state_seq` | `[ ]` | **已落地**：`memory-card get/history/refine/clear`、`reading-log --write/--search/--lookup` 已原生化 (`memory_log_ops.rs:1036, 2255`, `board_ops.rs:4378`)。<br>**GAP-ANNO-01 (P0·数据丢失)**：`memory_log_ops.rs:615-620, 644-649, 809-887` 在 `memory-card.json` 损坏/瞬时不可读时返回空映射，精炼单维度会清空其余全部维度与历史；`memory_log_ops.rs:189-199` `append_jsonl_atomic` 未检查尾部换行符。（`annotations.jsonl` 部分见 `FS-2026-007A`。）<br>**GAP-ANNO-02 (P0·并发竞态)**：`memory_log_ops.rs:809-896`（及 `942-961`，核心 `809-888`）读写 `memory-card.json` 无单篇文件锁，并发 UI + MCP 精炼丢失更新，且 `892` 行 SQLite 锁超时提前返回 `Err` 时跳过 `bump_vault_state_seq` (`916`)。 |
| **B2** | **Zero-Python 研究记录全覆盖、SQLite 镜像与 D-3 `note set-flag`** | `--correct`/`--source-check` 原生可用；原生日志去重+写 SQLite+`state_seq`；DB 重建回灌；CRLF/缩进 YAML 安全 | `[ ]` | **已落地**：`deep_read_ops.rs:98-162` 保留 CRLF/LF 与正文逐字节不变且校验 symlink 与 `zotero_key`。<br>**GAP-ANNO-03 (P0·Zero-Python 断链)**：`memory_log_ops.rs:2358-2362` 对 `--correct`/`--correction`/`--reason`/`--source-check` 直接返回 `None`，导致 `paperforge-client.ts:4591-4621` 与 `research-record.ts:377, 445` 的「打开来源 PDF」和「追加更正」在 Zero-Python 环境下**100% 硬失败**（`tests/ipc_route_manifest.json:52` 未探查这两个标志）。<br>**GAP-ANNO-04 (P0·SQLite 漂移与断联)**：`memory_log_ops.rs:1407-1508` (`append_reading_note_native`) & `1619-1679` (`append_project_log_native`) **从不写入 SQLite `reading_log`/`project_log`、不做去重（违背 `READ-005`）、不调 `bump_vault_state_seq`**，导致仅读 SQLite 的 `board_ops.rs:2768-2785` (`load_reading_log_native`) 永远看不到原生写入的研究记录；`index_ops.rs:1974-2200` (`build_memory_db`) 从不回灌 `memory-card.json`/`reading-log.jsonl`。（`annotations` 部分见 `FS-2026-007A`。）<br>**GAP-ANNO-07 (P1·Windows CRLF 与 Frontmatter 破坏)**：`ops_misc.rs:2316-2317` 硬编码 `strip_prefix("---\n")` 与 `find("\n---\n")`，**Windows `\r\n` 笔记与无尾换行闭围栏全部静默跳过更新**；`ops_misc.rs:2326` 用 `l.trim_start().starts_with(...)` 误伤嵌套缩进 YAML 键并将其压平到第 0 列；`ops_misc.rs:2238-2258` 写 `paperforge.db` 无 `paperforge.db.write.lock` 与 `busy_timeout`；`ops_misc.rs:2313` 写 `vault.join(note_rel)` 缺 `is_symlink_or_reparse` 与 `canonical_inside_root` 校验。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **草稿保护与跨表面同步** | 后台 `state-changed` 绝不冲掉正在输入的记忆草稿；`SidePeek` 响应更新 | `[ ]` | **已落地**：`paperforge-base-view.ts:1744-1765, 9046-9116` `SidePeek` 响应 `state-changed` 并带记忆加载错误重试横幅；`dashboard.ts:502-529` 清理 `_modeSubscribers`；`side-peek.ts:188-198` 清理 `_exitTimer` 与 `LayerStack`。<br>**GAP-ANNO-09 (P0·记忆草稿被后台事件抹除)**：`dashboard.ts:9557-9572` 在用户正于 `.pf-living-memory-editor` (`dashboard.ts:4389-4460`, 编辑器 `4397`) 输入时收到任意 `state-changed` 即重绘 `body.empty()`，**无提示清空未保存记忆草稿**。 |
| **F2** | **IME/A11y/焦点、防连点、表单校验与 ERP 错误恢复** | 遵守 `XC-2026-001`；空页码不送 `0`；记忆清除/撤销不吞错；L3 零技术报错泄漏 | `[ ]` | **已落地**：`research-record.ts:193` 已加 IME 守卫；`.pf-record-meta-grid` (`styles.css:20289`) 基础响应式可用。<br>**GAP-ANNO-09b (P0·IME 漏防)**：`dashboard.ts:4450-4460` Living Memory 内联编辑器 `keydown` 缺 `ev.isComposing \|\| ev.keyCode === 229` 守卫且未注册 `LayerStack`。<br>**GAP-ANNO-11 (P1·防连点与静默吞错)**：`dashboard.ts:4567-4572` (`clearBtn`) 无并发禁用；`dashboard.ts:4923-4925` 记忆清除撤销失败静默吞错。（Companion 批注 `delBtn`/升格触发按钮见 `FS-2026-007A`。）<br>**GAP-ANNO-12 (P1·研究记录表单与焦点缺陷)**：`research-record.ts:205-230`（页码 `205-213`）预填 `pdfPath` 后留空可选 `page` 字段会送出 `physical_page: Number("") === 0` 致校验失败或写脏页码；`227-230` 保存成功后全字段置灰但取消按钮仍写「取消」且不移交焦点；`research-record.ts:457` 重绘详情弹窗后焦点丢失到弹窗外（参考 `modals.ts:202, 232` 基类约束）。<br>**GAP-ANNO-14b (P1·错误码未映射)**：`services/feedback.ts:60-184` 未映射记忆/研究记录 `VALIDATION_ERROR` 与 `paperforge.db.write.lock timed out`。<br>**GAP-ANNO-15a (P1·`MemoryFacetHistoryModal` A11y 缺失)**：`dashboard.ts:9809-9944` `MemoryFacetHistoryModal` 继承裸 `Modal`（零 `installA11y`/`LayerStack`/异步 `isConnected` 守卫）。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待 `GAP-ANNO-01/02/03/04/07/09/09b/11/12/14b/15a` 收口后执行 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 当前 `reading-log` 仅探查 `--paper`，需在 `tests/ipc_route_manifest.json:52` 补全 `--correct` 与 `--source-check` 原生探针并验绿 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 需补损毁 `memory-card.json` 不清空、并发锁、Zero-Python 更正/溯源、原生日志写 SQLite/去重、`memory build` 回灌、Windows CRLF `note set-flag` 回归 |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 既有 `living-memory-and-reset.test.ts`、`ux-companion-modals-wave.test.ts`；待补编辑草稿保护、IME 守卫与 `ResearchRecordCaptureModal` 空页码回归 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待核验 Companion Memory 6 维内联编辑（`360 / 300 / 280px`）、`ResearchRecordModal` 与 `MemoryFacetHistoryModal`（`1060 / 680px`）Dark/Light 零溢出 |

- **真机待确认项**：Windows 11 CRLF `.md` 主笔记验证 `note set-flag` 保留 `\r\n` 与正文零改动；Zero-Python 真机包验证 Companion「升格」→ 研究记录详情 → 「打开来源 PDF」→ 追加更正；真实中文 IME 下在 Living Memory 内联编辑器组合态按 `Esc`/`Enter` 不误关不丢草稿。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建活 RFC（拆自 `PF-20261229-fs-annotations-living-memory-versions`） | 按单一原子职责将 6 维 Living Memory Card、永久研究记录与 D-3 `note set-flag` 拆出为独立 `FS-2026-007B` | 完整继承 `8dc0a378` 审计中的对应切片（`GAP-ANNO-01/02/03/04/07/09/09b/11/12/14b/15a`）及全部 `file:line` 锚点 | 待补 Zero-Python `--correct`/`--source-check` IPC 探针与全栈回归 | `pending-closure` |
