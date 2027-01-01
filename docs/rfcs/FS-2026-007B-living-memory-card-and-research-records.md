---
rfc_id: FS-2026-007B-living-memory-card-and-research-records
title: "Living Memory Card（6 维记忆）× 永久研究记录与 D-3 洁净笔记标记"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "36ab6249"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - XC-2026-008-uikit-primitives-theme-and-vault-store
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
  - "READ-002"
  - "AGT-005"
---

# [FS] Living Memory Card（6 维记忆）× 永久研究记录与 D-3 洁净笔记标记 活 RFC 与闭环设计文档

```yaml rfc-status
module: "批注与记忆卡"
ceo_summary: "已通过 SCH-002/005 学术保真深审：记忆卡与历史记录强制携带 author 与 human/ai_synthesis 归因隔离，MCP 日志默认标 mcp-agent。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/memory_log_ops.rs"
  - "paperforge/plugin/src/views/research-record.ts"
  - "paperforge/plugin/src/views/dashboard.ts"
release_gates:
  cuj_e2e: ["CUJ-08"]
  perf_budget: "记忆卡内联编辑与保存 < 100ms（保草稿防丢）"
  upgrade_compat: "note set-flag 保留 UTF-8 BOM 与人工正文主权"
  rollback_safe: true
rings:
  outer: done
  middle: done
  l1: done
  l2: pending
rigor:
  six_dim: done
  domain: done
open_gaps: 0
ceo_decisions: []
verified_commit: "e970df98"
```

> **文档角色**：PaperForge 6 维 Living Memory Card（`<ws>/ai/memory-card.json`）、永久研究记录（`<engine>/logs/{reading-log,project-log}.jsonl` 与 `methodology`）Zero-Python 原生读写与更正溯源，以及 D-3 人类主权洁净 `.md` 笔记约束下 `note set-flag` / `deep-finalize` 的唯一权威原子 RFC。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)；源审计快照见 2026-12-29 Wave 1 审计归档快照（基线 `8dc0a378`）。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 6 维 Living Memory Card（`<ws>/ai/memory-card.json`）持单篇写锁 + fail-closed 坏文件拒覆盖 + SQLite 镜像 + 重建 DB 回灌；永久研究记录 `reading-log`（含 `--correct` / `--source-check`）100% Zero-Python 原生 Rust 落地并入 `ipc_route_manifest`；
  - `note set-flag` 持 `paperforge.db.write.lock`、校验 symlink/Vault 边界、保留 LF/CRLF 与列 0 顶层 YAML 精准更新；Companion 内联编辑器免疫后台 `state-changed` 草稿冲刷并接入 `LayerStack`+IME 守卫、持久 `ToastQueue` 清除撤销；研究记录弹窗空页码不送 `0`、显式 Close 与更正焦点定位；自动化门禁：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**、Chromium UI chaos `4/4`、Preflight **12/12 PASS**、IPC **87 CLI / 58 RPC / 2 job** 全绿。
- **✅ Loop 2 源码深审发现与修复闭环（3 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/ops_misc.rs:2599-2720`：`note set-flag` 现已正确保留 Windows UTF-8 BOM（`\u{feff}`）并完成 frontmatter 更新，且写盘失败严格上抛 `IO_ERROR` 不再吞错谎报成功。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `paperforge/plugin/src/views/research-record.ts:190-275`：`ResearchRecordCaptureModal` 已向 `installA11y` 传入 `canClose: () => !saving` 并在 `await` 返回后校验 `this.contentEl.isConnected`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P2]** `crates/paperforge-daemon/src/index_ops.rs:2410-2476`：`reingest_sidecars_into_db` 只要 `memory-card.json` 存在即先删除该篇旧 `paper_memory_cards` 行，根除清空全部维度后的幽灵计数残留。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ] 真机物理验收项`：Windows 11 CRLF `.md` 主笔记验证 `note set-flag` 保留 `\r\n` 与正文零改动；Zero-Python 真机包验证 Companion「升格」→ 研究记录详情 → 「打开来源 PDF」→ 追加更正；真实中文 IME 下在 Living Memory 内联编辑器组合态按 `Esc`/`Enter` 不误关不丢草稿。
  - **有意不做（Non-Goals / 延后边界）**：严禁自动向用户 `.md` 主笔记正文写入 `<!-- paperforge:memory -->` 区块（D-3 人类主权由 `XC-2026-007` 仲裁）；无损 PDF 批注归属 `FS-2026-007A`，OCR 版本历史归属 `FS-2026-007C`。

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
  - 后端（`crates/paperforge-daemon/src/`）：`crates/paperforge-daemon/src/memory_log_ops.rs`、`crates/paperforge-daemon/src/deep_read_ops.rs`、`crates/paperforge-daemon/src/ops_misc.rs`（`note set-flag`）、`crates/paperforge-daemon/src/board_ops.rs`（`memory-card get/history` & `load_reading_log_native`）、`crates/paperforge-daemon/src/index_ops.rs`（重建 DB 时回灌 `memory-card.json`、`reading-log.jsonl`、`project-log.jsonl`）、`crates/paperforge-daemon/src/kernel_router.rs`。
  - 前端（`paperforge/plugin/src/`）：`views/dashboard.ts`（Companion `memory` 镜头、Living Memory 内联编辑、清除撤销、`MemoryFacetHistoryModal`）、`views/research-record.ts`（`ResearchRecordCaptureModal` 与 `ResearchRecordModal`）、`views/modals.ts`（统一模态基类交互）、`paperforge/plugin/src/uikit/side-peek.ts`、`paperforge/plugin/src/views/paperforge-base-view.ts`（记忆卡片与 `memory_facet_count`）、`services/feedback.ts`（记忆/记录/锁超时错误映射）、`client/paperforge-client.ts`（`reading-log` 客户端）、`paperforge/plugin/styles.css`（`.pf-record-meta-grid`）。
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
| **Memory**：`saving` / `cleared_undoable` / `history_restoring` | 写盘中 / 清除后保留 `history` 并通过持久 `ToastQueue` 提供撤销（严禁自动消失，遵守 `DESIGN-SYSTEM.md` §6.1 与 [XC-2026-008](XC-2026-008-uikit-primitives-theme-and-vault-store.md)） / 回滚为新修订(`revision+1`) | 保存中… / 已清除（可撤销） | 等待回执、撤销清除 | `populated` / `empty` |
| **Records**：`draft` → `recorded(active)` → `corrected` | 写 `<engine>/logs/reading-log.jsonl`（SHA-256 `source_binding` + `paper_id+excerpt` 去重）并镜像 SQLite `reading_log`；`provenance.status` ∈ `verified \| changed \| unknown` | 草稿 / 已记录 / 已更正 | 打开来源 PDF（原位校验溯源）、追加更正（不覆写原条）、跳父论文 | `recorded` / `corrected` |

- **跨表面同步矩阵（遵守 `XC-2026-002`）**：
  - **Companion / MCP 精炼或清除 Living Memory**：刷新 Memory 镜头（若正在 `.pf-living-memory-editor` 内编辑则延迟合并，绝不清空草稿）；同步刷新 Base `memory_facet_count` 与已打开的 `SidePeek` 记忆卡片。
  - **研究记录写入 / 升格 / 更正**：同步写 `reading-log.jsonl` + SQLite `reading_log` + bump `state_seq`，确保只读 SQLite 的 `load_reading_log_native` 立即可见。

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `memory-card get` / `history` / `refine` / `clear` | Immediate | `<paper_key> [--facet F --content C] --json` → 持 `memory-card.json.lock` 原子读写（损毁不静默清空其他维度）+ 同步 `paper_memory_cards`/`paper_memory_history` + bump `state_seq` | `[x]` |
| `reading-log`（`--search` / `--write` / `--lookup` / `--correct` / `--source-check` / `--render`） | Immediate | 对应标志 + `--json` → **全部子动词必须 100% Native Rust（零 Python 回退）**；写/更正去重、同步 SQLite `reading_log` 并 bump `state_seq` | `[x]`（`tests/ipc_route_manifest.json:56-58` 已含 `--correct`/`--source-check` 探针） |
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
| **B1** | **记忆卡片与日志无损读写、并发锁与尾换行保护** | `memory-card.json` 损毁不清空其余维度；写前持锁；DB 忙不跳过 `state_seq` | `[x]` | ✅ **GAP-ANNO-01 / 02 已闭环**：`crates/paperforge-daemon/src/memory_log_ops.rs` 为 `append_jsonl_atomic` 补尾换行守卫；新增 fail-closed `read_card_json_checked` / `read_card_facets_checked` / `read_card_history_checked` + 单篇 `memory-card.json.lock` RMW，并确保每次写入无条件 `bump_vault_state_seq`。 |
| **B2** | **Zero-Python 研究记录全覆盖、SQLite 镜像与 D-3 `note set-flag`** | `--correct`/`--source-check` 原生可用；原生日志去重+写 SQLite+`state_seq`；DB 重建回灌；CRLF/缩进 YAML 安全 | `[x]` | ✅ **GAP-ANNO-03 已闭环**：`crates/paperforge-daemon/src/memory_log_ops.rs:2681` 原生 Rust 实现 `reading-log --correct/--correction/--reason` 与 `--source-check`（零 Python 回退），并在 `tests/ipc_route_manifest.json:56-58` 补齐探针。<br>✅ **GAP-ANNO-04 已闭环**：`crates/paperforge-daemon/src/memory_log_ops.rs:1481` `sync_reading_log_row_sqlite` 及 `append_reading_note_native`/`append_project_log_native` 接入 `READ-005` 去重、SQLite `reading_log`/`project_log` 镜像与 `bump_vault_state_seq`；`crates/paperforge-daemon/src/index_ops.rs:2371` `reingest_sidecars_into_db` 在 `build_memory_db` 时回灌 `ai/memory-card.json`、`reading-log.jsonl` 与 `project-log.jsonl`。<br>✅ **GAP-ANNO-07 已闭环**：`crates/paperforge-daemon/src/ops_misc.rs` `note set-flag` 补齐 `paperforge.db.write.lock` + `busy_timeout`、symlink/Vault 边界校验、CRLF 保留、EOF `---` 支持与列 0 YAML 键匹配。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **草稿保护与跨表面同步** | 后台 `state-changed` 绝不冲掉正在输入的记忆草稿；`SidePeek` 响应更新；可见文案不泄漏原始 ID | `[x]` | ✅ **GAP-ANNO-09 已闭环**：`paperforge/plugin/src/views/dashboard.ts` `_loadLivingMemoryInto` 不再冲刷已打开的 `.pf-living-memory-editor` 未保存草稿（改为展示非破坏性外部更新横幅）。<br>✅ **研究记录结果卡隐私/L3 呈现**：`paperforge/plugin/src/views/dashboard.ts` 在 `.paperforge-record-result` 上挂载 `data-paper-id` 属性供测试/跳转定位，同时可见文本仅显示论文标题与本地化状态，隐藏原始 `record.id`/`paper_id`（`wave2-search-companion-closed-loop.test.ts` 17/17）。 |
| **F2** | **IME/A11y/焦点、防连点、表单校验与 ERP 错误恢复** | 遵守 `XC-2026-001`；空页码不送 `0`；记忆清除/撤销不吞错；L3 零技术报错泄漏 | `[x]` | ✅ **GAP-ANNO-09b 已闭环**：`paperforge/plugin/src/views/dashboard.ts` Living Memory 内联编辑器补齐 IME 守卫并接入 `LayerStack`（`LAYER_PRIORITY.inline`）。<br>✅ **GAP-ANNO-11 + Wave A 持久 Undo 已闭环**：`paperforge/plugin/src/views/dashboard.ts` `clearBtn` 在途禁用，记忆清除撤销统一接入持久 `ToastQueue`（消除 6.5s 自动消失裸 `Notice`），撤销失败诚实提示。<br>✅ **GAP-ANNO-12 已闭环**：`paperforge/plugin/src/views/research-record.ts:205-248` `ResearchRecordCaptureModal` 留空/非法时省略 `physical_page`（绝不送 `Number("") === 0`），保存后切换已保存态并将取消按钮升级聚焦为主按钮「关闭 / Close」；`273, 365-505` `ResearchRecordModal` 新增显式 Close 按钮（`data-pf-testid="record-detail-close"`）并在追加更正后聚焦新 `.pf-record-correction-item`（`tabindex="-1"`）。<br>✅ **GAP-ANNO-14b / 15a 已闭环**：`paperforge/plugin/src/services/feedback.ts:143-200` 映射锁超时/记忆/研究记录错误；`paperforge/plugin/src/views/dashboard.ts` `MemoryFacetHistoryModal` 接入 `installModalA11y` + `LAYER_PRIORITY.modal` + `isConnected` 守卫 + `.cleanup()`（`wave2-annotations-modals-closed-loop.test.ts` 9/9）。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | ✅ 卫生门禁与 RFC 双向互链通过 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | ✅ `87 CLI / 50 RPC / 2 job` 全绿（含 `tests/ipc_route_manifest.json:56-58` `reading-log --correct` / `--source-check` 原生探针） |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | ✅ `325/325` Rust 单测全绿（含 `reading_log_append_search_lookup_validate_and_index_md`、`index_ops` 回灌与 CRLF `note set-flag`） |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[x]` | ✅ `1,467/1,467` Vitest 全绿（含 `wave2-annotations-modals-closed-loop.test.ts` 9/9、`wave2-search-companion-closed-loop.test.ts` 17/17、`living-memory-and-reset.test.ts` 4/4） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | ✅ `4/4` Chromium UI 混沌套件全绿 |

- **真机待确认项**（保持 `[ ]` 未在真机完成）：`[ ]` Windows 11 CRLF `.md` 主笔记验证 `note set-flag` 保留 `\r\n` 与正文零改动；`[ ]` Zero-Python 真机包验证 Companion「升格」→ 研究记录详情 → 「打开来源 PDF」→ 追加更正；`[ ]` 真实中文 IME 下在 Living Memory 内联编辑器组合态按 `Esc`/`Enter` 不误关不丢草稿。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 后端 `memory-card.json.lock` RMW 与 `paperforge.db.write.lock`、前端草稿免疫后台重绘与 `clearBtn` 在途禁用已闭环；`research-record.ts:190-275` 已补 `canClose: () => !saving` 与 `this.contentEl.isConnected` 守卫。 |
| **2. 异常 / 坏数据 / 降级回退** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `read_card_json_checked` 损坏 fail-closed；`ops_misc.rs:2599-2720` 写盘失败严格上抛 `IO_ERROR` 不再谎报成功；`index_ops.rs:2410-2476` 清空全部维度后重建 DB 先删旧 `paper_memory_cards` 根除残留。 |
| **3. Windows 平台专项风险** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `note set-flag`（`ops_misc.rs:2599-2720`）已支持保留 LF/CRLF、EOF `---` 与 Windows UTF-8 BOM（`\u{feff}---\r\n`）无损回写；CRLF 实机项待真机验证。 |
| **4. 规模 / 内存 / 性能边界** | ✅ 已闭环 | 历史上限 `MAX_HISTORY_ENTRIES = 60`、单维度 `<=2000` 字、单条原生 Rust CRUD `<15ms`、SHA-256 去重防日志膨胀。 |
| **5. UX / CJK / IME / 键盘 / 诚实文案** | 🧪 待真机验 | Living Memory 内联编辑器已接入 `LayerStack`+IME 守卫、持久 `ToastQueue` 撤销、研究记录 `data-paper-id` 隐藏裸 ID；真实中文 IME 组合态需真机验收。 |
| **6. 安全 / 边界 / 隐私隔离** | ✅ 已闭环 | `note set-flag` 强校验 `is_symlink_or_reparse` 与 `canonical_inside_root`（`ops_misc.rs:2593-2615`），列 0 匹配严守 D-3 正文逐字节零改动。 |

### 学术保真 × UX 耦合契约

#### 1. 引用公理清单
| 公理 | 适用条款 | 本组件落位 |
| :--- | :--- | :--- |
| `SCH-002` | `1` 原文摘录与 AI 归纳强隔离 / `2` 溯源绑定 | `memory-card.json`（`content_kind: "synthesis_card"` + 维度级 `human_synthesis` / `ai_synthesis`）与 `reading-log.jsonl` `source_binding` |
| `SCH-005` | `1` 人类主权笔记零污染 / `2` AI 写回可归因 | `note set-flag` 保留 BOM/CRLF 正文零改动；CLI/MCP 记忆卡与研究日志全链路携带 `author` / `agent` |

#### 2. 证据 / 字段溯源矩阵
| 输出字段 / 表面 | `paper_id` | `page` | `pdf_sha256` | `provenance_status` | `content_kind` | `author / agent` |
| :--- | :-: | :-: | :-: | :-: | :-: | :-: |
| `memory-card get`（CLI/RPC） | ✅ | —（卡片级归纳） | — | — | ✅ 顶层 `synthesis_card`；维度 `human_synthesis` / `ai_synthesis` / `synthesis` | ✅ 维度 `author` + `attribution_summary { total, human, ai, unknown }` |
| `memory-card history` | ✅ | — | — | — | ✅ 写入时落盘 | ✅ 每条历史保留 `author`（旧记录诚实标 `unknown`） |
| `reading-log`（MCP 写入） | ✅ | ✅ `source.physical_page` | ✅ `source.sha256` | ✅ `verified / changed / unknown` | 原文 `excerpt` + `context`/`note` 分离 | ✅ 缺省自动填 `agent: "mcp-agent"` |

#### 3. 保真底线与不确定态诚实表达
| 不确定 / 降级态 | 后端 / MCP 契约 | UI / 消费方表达 |
| :--- | :--- | :--- |
| 历史旧记忆卡或仅 SQLite 回退无 `author` | 如实返回 `author: "unknown"`、`content_kind: "synthesis"` 并计入 `attribution_summary.unknown` | 绝不伪造成 `"user"` 或 `"agent"` |
| `memory-card.json` 损坏 | `read_card_facets_checked` Fail-Closed 拒写 | 提示错误，绝不清空其余维度 |
| `reading-log` 原 PDF 换版 | `source_provenance` 检出 SHA-256 失配并返回 `status: "changed"` | 提示原文已变更待重核 |

#### 4. 身份归一化与禁静默覆写表
| 场景 | 允许自动操作 | 禁止行为 |
| :--- | :--- | :--- |
| CLI 默认 `memory-card refine` | `--author` 缺省 `"user"`，支持显式 `--author <id>` | 禁止把 AI 批量精炼标成 `"user"` |
| MCP `paperforge_memory_refine` | 默认 `"agent"`（允许传入具体 Agent 标识） | 禁止遗漏 `author` 与 `content_kind` |
| D-3 `note set-flag` | 仅更新 YAML Frontmatter 列 0 顶层布尔键 | 禁止往用户 `.md` 正文自动插入记忆卡或机器块 |

#### 5. 黄金论文样本手检演练 & L1 夹具锚点
| 样本场景 | 预期检查值 | 对应 L1 黄金测试 |
| :--- | :--- | :--- |
| 同篇先后由人写 `overview`、由 MCP 批写 `critique_limits` | `content_kind=="synthesis_card"`、`attribution_summary=={total:2,human:1,ai:1,unknown:0}`、维度与历史分别保留 `user`/`human_synthesis` 与 `agent`/`ai_synthesis` | `memory_log_ops::tests::test_sch002_sch005_memory_card_attribution_and_synthesis_isolation` |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建活 RFC（拆自 2026-12-29 Wave 1 审计归档快照） | 按单一原子职责将 6 维 Living Memory Card、永久研究记录与 D-3 `note set-flag` 拆出为独立 `FS-2026-007B` | 完整继承 `8dc0a378` 审计中的对应切片（`GAP-ANNO-01/02/03/04/07/09/09b/11/12/14b/15a`）及全部 `file:line` 锚点 | 待补 Zero-Python `--correct`/`--source-check` IPC 探针与全栈回归 | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环收口（`in_progress` → `verifying`） | 关闭全部 11 项记忆卡片/研究记录/`note set-flag` 缺口（`GAP-ANNO-01/02/03/04/07/09/09b/11/12/14b/15a`） | 后端补 `memory-card.json` 锁/fail-closed、原生 `reading-log --correct`/`--source-check`、SQLite 镜像与重建回灌、CRLF 安全 `note set-flag`；前端补草稿保护、IME/`LayerStack`、空页码防护、显式 Close/焦点管理、`data-paper-id` 属性与 `MemoryFacetHistoryModal` A11y | `325/325` Rust 单测、`1,467/1,467` Vitest、`4/4` Chromium UI 混沌、`87 CLI / 50 RPC / 2 job` IPC 门禁；真机 Windows/Zero-Python/IME 项保留 `[ ]` | `36ab6249` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与盲区建档 | 逐行核查 `ops_misc.rs`/`memory_log_ops.rs`/`index_ops.rs`/`research-record.ts` 边缘闭环 | 新增 `## 0` 闭环总览与 6 维审查清单；定位 `ops_misc.rs:2613-2676` BOM 跳过与吞写盘错、`research-record.ts:185-256` 保存中可关窗与缺 `isConnected`、`index_ops.rs:2466-2476` 清空回灌残留 | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `36ab6249` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 `note set-flag` BOM/吞错、捕获弹窗关锁与清空回灌残留 3 项盲区（2 P1 / 1 P2） | `ops_misc.rs:2599-2720`、`research-record.ts:190-275`、`index_ops.rs:2410-2476` 落地修复并补单测 | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** + IPC **87 CLI / 58 RPC / 2 job** 全绿 | `working-tree` |
| 2026-12-30 | `v1.4-sch002-batch2` | 学术保真 `SCH-002`/`005` 深审闭环 | 记忆卡与历史补齐 `author`/`content_kind`/`attribution_summary`，MCP `reading_log` 默认归因 `mcp-agent` | `memory_log_ops.rs` + `board_ops.rs` + `mcp.rs`；回填 5 表耦合契约并升 `rigor.domain: done` | 新增 Rust 黄金测试并全套门禁复核通过 | `working-tree` |
