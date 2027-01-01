---
rfc_id: FS-2026-001A-ocr-execution-and-auto-embed
title: "OCR 执行流水线、失败落盘与自动建向量单源收敛"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "229b67f9"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - FS-2026-001B-five-surface-status-and-activity-queue
  - FS-2026-001C-ocr-artifacts-conflicts-and-upgrades
  - FS-2026-008C-state-driven-vault-health-and-healing
contracts:
  - "PBC-OCR-PIPELINE"
  - "PBC-EMBED-CONVERGENCE"
  - "OCR-001"
  - "OCR-002"
  - "OCR-003"
  - "OCR-018"
  - "OCR-020"
  - "MEM-008"
  - "MEM-009"
  - "MEM-010"
  - "MEM-011"
  - "PERF-011"
---

# [FS] OCR 执行流水线、失败落盘与自动建向量单源收敛 活 RFC 与闭环设计文档

```yaml rfc-status
module: "OCR 与向量索引"
ceo_summary: "OCR→DB→自动建向量、取消回收与 SCH-001 学术内容保真（done_degraded 显式透传、原 PDF 零污染、块级溯源）已闭环；待 3 篇混合文献批量真机验。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/supervisor.rs"
  - "crates/paperforge-daemon/src/embed_bridge.rs"
  - "crates/paperforge-daemon/src/ops_misc.rs"
release_gates:
  cuj_e2e: ["CUJ-05"]
  perf_budget: "stderr 排空有界 <= 256 KiB；终态收敛零重复事件"
  upgrade_compat: "兼容旧版 OCR 产物与无向量模型环境降级"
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

> **文档角色**：PaperForge 后端 `OCR → memory_db → 自动建向量` 核心执行流水线与强制重跑/优雅取消机制的单一原子活 RFC（拆分自 Wave 1 闭环文档 2026-12-29 Wave 1 审计归档快照）。
> **分工边界**：五表面状态单一真源消费、活动队列进度与词表展示归属兄弟 RFC [FS-2026-001B-five-surface-status-and-activity-queue.md](FS-2026-001B-five-surface-status-and-activity-queue.md)；共享状态总线与调度取消契约直接引用 `XC-2026-002` 与 `XC-2026-004`，本文不重复定义。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - `OCR → build_memory_db → 自动建向量` 单源编排闭环（`GAP-OCR-01`～`GAP-OCR-08` 清零）：`keys:` 去重合并与 `deferred_auto_embed`（`supervisor.rs:345-425, 2495-2565`）、部分失败/中途取消仍收敛成功篇（`supervisor.rs:3204-3211, 5856-6365`）、失败态三处原子落盘 `persist_ocr_item_failure`（`supervisor.rs:5747-5854`）、`build_memory_db` 零吞错校验（`supervisor.rs:6238-6279`）、Embed `cancel_flag` 与 OCR `--cancel-stdin` 3000ms 宽限取消（`supervisor.rs:2825-3030, 3253-3434`）、云端/本地自动向量恢复对称（`supervisor.rs:3933-4030`）、`--force`/`--redo` 覆盖清错（`ops_misc.rs:2365-2392`, `supervisor.rs:6200-6235`）。
  - 自动化验证：Rust Daemon **336/336** + Reconstruct **18/18**（含 `supervisor::tests` 全绿）、Vitest **112 文件 / 1,471**（含 `spec1-ocr-embed-closed-loop.test.ts` 与 `tests/loop2-ts-closer.test.ts`）、Chromium UI Chaos `4/4`、`preflight.py` **12/12 PASS**、IPC **87 CLI / 58 RPC / 2 job**。
- **✅ Loop 2 源码深审发现与修复闭环（3 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 取消超宽限后的重复终态事件与晚到写回竞态**（`crates/paperforge-daemon/src/supervisor.rs:3114-3239`）：已以 `let was_active = g.active_jobs.remove(&jid_owned).is_some();` 门控重复结算（跳过重复 `recent_jobs.push_back`、`finish_external_activity`、`stream.end`、`task.updated` 及 `Succeeded`/`Failed` 副作用），同时保留 `!ocr_succeeded_keys.is_empty()` 成功篇收敛。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 `job.stream` 良性合并响应 `coalesced: true` 传输层放行**（`paperforge/plugin/src/client/node-transport.ts:1605-1635`）：`ack` 类型已增补 `coalesced?: boolean` 并与 `ack.deduplicated` 同等按良性成功放行，不再误判 `protocolFailure`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 OCR 子进程 `stderr` 有界 256 KiB 截断并持续排空管道**（`crates/paperforge-daemon/src/supervisor.rs:6067-6091`）：保留上限 `256 KiB` 并排空至 EOF，消除 RSS 尖峰与管道背压死锁。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：
    - `[ ]` 在真实 Windows Obsidian（`2.1.14`）对 3 篇混合文献（1 篇正常、1 篇损坏 PDF、1 篇已有 OCR `--force`）执行批量索引 + 中途取消，确认成功篇自动建向量收敛、失败篇持久 `needs_repair` 且取消后无半成品损坏文件或孤儿进程。
  - **有意不做（Non-Goals / 延后边界）**：
    - 不修改独立引擎 `paperforge-ocr-rs` 10 阶段版面算法；五表面状态展示与队列 UI 归属 `FS-2026-001B`；单篇 OCR 进程暂不硬设固定墙钟超时（大部头 100+ 页云端 OCR 耗时可变，依赖用户主动 `--cancel-stdin` 取消与心跳进度观测）。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**（源自 `b6cc5188` 生产源码审计 `GAP-OCR-01`～`GAP-OCR-08`）：
  1. Daemon `trigger_post_ocr_embed` 与插件同时提交不同 `scope_key`（`key:K1` vs `keys:K1`），互相撞出 `pipeline_job_conflict` 假报错。
  2. 批量 OCR 中只要有 1 篇失败或中途取消，整批 `rc != 0` 就跳过缓存失效与自动建向量，导致已成功的 N 篇停留在「已 OCR」。
  3. 单篇 OCR 失败或 `build_memory_db` 失败被 `let _ =` 静默吞掉，未持久化 `ocr_status = "failed"`，刷新后退回「仅 PDF」且无重试依据。
  4. `NativeJobRoute::Embed` 未接 `cancel_flag`，取消后仍继续写库并反手写入 `Succeeded`；原生 OCR 任务未接入 `--cancel-stdin` 宽限取消，硬杀易留半成品文件。
  5. `embed.retry_auto` / `embed.resume_auto` 仅放行本地 ONNX 而遗漏云端 OpenAI-compatible 通道，且暂停标记回滚条件写反。
  6. 「重新解析 OCR」/诊断弹窗重试未显式带 `--force`/`--redo`，被 `planIndexRun` 静默跳过变成只跑向量。
- **端到端闭环体验目标**：
  - 单次触发「建立索引 / 解析全文 / 重新解析 OCR」后，由 Daemon 单一权威完成 `OCR → build_memory_db(严禁吞错) → 自动建向量`；部分失败或中途取消时成功项仍立即收敛、失败项持久落盘 `needs_repair`；OCR 与 Embed 双链路均支持优雅取消；云端与本地自动向量恢复对称。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（后端 / 前端触发侧）**：
  - 后端（`crates/paperforge-daemon/src/`）：`crates/paperforge-daemon/src/supervisor.rs`（`infer_kind_and_scope`、`embed_scopes_coalesce`、`try_submit_native_job`、`run_native_ocr_queue`、`persist_ocr_item_failure`、`NativeJobRoute::Embed`、`cancel_job`、`resume_or_retry_auto_embed`）、`crates/paperforge-daemon/src/ops_misc.rs`（`try_handle_ocr_dry_run_cli` `--force`/`--redo`）。
  - 前端触发编排（`paperforge/plugin/src/main.ts`）：`_chainEmbedAfterOcr` 良性合并、`requestOcrRun` / `requestIndexRun` 部分成功仍串联成功集、`planIndexRun` / `runOcrIndex` / `openOcrDiagnostic` 透传 `force: true`。
- **Non-Goals**：
  - 不改动独立引擎 `paperforge-ocr-rs` 的 10 阶段版面识别算法本身。
  - 五表面状态派生统一（`crates/paperforge-daemon/src/brief.rs` `GAP-OCR-09`）、活动队列进度与取消按钮 UI、词表与弹窗对齐（`GAP-OCR-10`～`GAP-OCR-14b`）拆归 [FS-2026-001B-five-surface-status-and-activity-queue.md](FS-2026-001B-five-surface-status-and-activity-queue.md)。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-002-cross-surface-state-ssot](XC-2026-002-cross-surface-state-ssot.md)：`bump_vault_state_seq` 状态版本广播、vault 缓存失效与 6 态规范枚举。
  - [XC-2026-004-daemon-dispatch-cancel-lifecycle](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)：`Deferred`/`Stream` 调度、`--cancel-stdin` 宽限期、`cancel_flag` 协作取消与 `kill_pid_tree` 兜底回收。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流

```mermaid
sequenceDiagram
    participant P as 插件触发侧 (main.ts)
    participant D as Rust Daemon (supervisor.rs / ops_misc.rs)
    participant E as paperforge-ocr-rs / paperforge.db / embed
    P->>D: ocr --dry-run (区分普通索引 vs --force/--redo 强制重跑)
    D-->>P: 返回 plan_token + needs_ocr_keys[] + skip_ocr_keys[]
    P->>D: job.stream ("ocr --stream [--force] --key ...")
    D->>E: 启动 paperforge-ocr-rs (--cancel-stdin)
    E-->>D: 逐页 progress + 单篇完成/失败
    alt 单篇成功
        D->>E: 原子覆盖 fulltext.md 与 meta.json(清理旧错误字段) + build_memory_db(显式校验)
    else 单篇失败或 build_memory_db 失败
        D->>E: persist_ocr_item_failure 原子写 ocr_status='failed' + bump_vault_state_seq("ocr.failed")
    end
    Note over D,P: 单一自动建向量权威（Daemon 统一触发，keys: 规范 scope 去重合并）
    D->>E: 只要 !succeeded_keys.is_empty() 即清限流并触发 trigger_post_ocr_embed（即使部分失败/取消）
    E-->>D: 分篇检查 cancel_flag；中止则发射 Cancelled 且跳过 record_auto_embed_settled
    D-->>P: stream.end + task.updated（供 FS-2026-001B 五表面收敛）
```

- **四条执行铁律**：
  1. **单一自动建向量编排权**：`infer_kind_and_scope` 统一产出规范 `keys:...`，活跃 `embed` 任务按 `embed_scopes_coalesce` 合并并返回结构化 `{ coalesced: true, reason: "already_running", job_id }`（未覆盖键写入 `deferred_auto_embed`）。
  2. **部分成功仍收敛**：`run_native_ocr_queue` 在全部出口（成功、部分失败、中途取消）返回 `(rc, cancelled, err_msg, succeeded_keys)`；只要 `succeeded_keys` 非空，立即刷新缓存、`clear_auto_embed_throttle` 并提交自动建向量。
  3. **零吞错与失败持久落盘**：`build_memory_db` 显式检查 `(mem_rc, mem_val)`，失败即走 `persist_ocr_item_failure` 原子写入 `<ocr_root>/<key>/meta.json`、SQLite `papers` / `ocr_catalog` 及 `formal-library.json` 并递增 `vault_state_seq`。
  4. **强制重跑覆盖干净**：`ocr redo`、`--redo` 与 `--force` 强制纳入 `needs_ocr_keys`，完成时原子覆盖旧 `fulltext.md` / `meta.json` 并清除残留 `error` / `error_summary` / `ocr_failed_at`。

### 2.2 前后端唯一共享状态机（SSOT）

> **唯一真源指针**：规范 6 态文献索引枚举（`no_pdf` / `pdf_only` / `indexing` / `needs_repair` / `indexed_text_only` / `indexed`）与中英文词表唯一定义见 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) §2.1（本 RFC 不重复定义词表）。
> 本执行流水线仅驱动以下后台状态跃迁：`pdf_only` / `needs_repair` / `indexed_text_only` / `indexed`（`--force`） → `indexing` → 终态收敛至 `indexed`（OCR + Embed 成功）、`indexed_text_only`（OCR 成功但 Embed 被取消或熔断）或 `needs_repair`（`persist_ocr_item_failure` 落盘 `ocr_status = "failed"` 或 `build_memory_db` 失败）。

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `ocr --dry-run` | `Immediate` / CLI 预检 | `{ key?, all?, force?, redo? }` → `{ plan_token, needs_ocr_keys[], skip_ocr_keys[], target_status }` | `✅` |
| `job.stream` (`ocr --stream`) | `Stream`（支持 `--cancel-stdin`） | `{ argv: ["ocr", "--stream", "--force"? , ...], plan_token }` → `stream.chunk` (`progressPct`, `item_result`) + `stream.end` | `✅` |
| `job.submit` (`embed`) | `Deferred`（`keys:` 去重合并） | `{ kind: "embed", argv: ["embed", "build", ...] }` → `{ accepted, coalesced?, job_id?, reason? }` | `✅` |
| `job.cancel` | `Immediate` 信号下发 + 可选等待 | `{ job_id?, stream_id?, grace_ms?: 3000, wait?: bool }` → `{ cancelled, status }` | `✅` |
| `embed.retry_auto` / `embed.resume_auto` / `embed.pause_auto` | `Deferred` / 状态控制 | `{ vault }` → `{ ok, reason?, status }`（兼容 `onnx_local` 与 `cloud_ready`） | `✅` |

- **错误码 → ERP 恢复映射**（遵守 `XC-2026-005`）：
  - `OCR_RS_NOT_FOUND` → 持久 Banner/Toast → 「解析引擎未安装，无法解析全文」 → 「前往设置安装引擎」。
  - `OCR_FAILED` / 401 / 429 → 落盘 `needs_repair` + 诊断弹窗 → 「全文解析失败（可展开具体原因）」 → 「重新解析 OCR / 打开凭据设置」。
  - `EMBED_FAILED` / 熔断 (`failures >= 2`) → 队列告警 + Companion 提示 → 「语义向量构建失败，全文已保存」 → 「重试建向量 / 检查向量设置」。
  - `pipeline_job_conflict` / `already_running` → 良性合并（非假报错） → 「任务已在后台运行，无需重复提交」 → 「查看后台队列」。
  - `vault_upgrade_barrier_active` → Banner/Toast → 「正在升级文献库结构，请稍候完成」 → 「查看升级进度」。
- **跨表面同步与三轴预算**（遵守 `XC-2026-002` / `XC-2026-003`）：
  - 存储：OCR 产物单份原子覆盖落盘，重试清理旧错误字段与临时文件。
  - 内存：批量 OCR 与 Embed 分篇流式执行，不在内存中累积全库正文。
  - 耗时：`cancel_job` 宽限期默认 `3000ms`；自动建向量按 `keys:` 合并避免重复计算。
  - 凭据兼容：API Key 走 OS Keyring + 环境变量，升级绝不清空或覆盖。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · Wave 1 清零同步）

### 3.1 后端与跨端契约落地

| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **自动建向量 `keys:` 去重合并（`GAP-OCR-01`）** | 消除 `key:K1` vs `keys:K1` 假冲突；重叠/全库活跃任务结构化合并并延迟排队未覆盖键 | `✅` | `crates/paperforge-daemon/src/supervisor.rs:345-425, 2445-2513, 3145-3153`：统一 `parse_argv_keys` 产出 `keys:...`，新增 `embed_scopes_coalesce` 返回 `{ coalesced: true, reason: "already_running", job_id }` 并调度 `deferred_auto_embed` |
| **B2** | **部分失败与中途取消仍收敛（`GAP-OCR-02`）** | 批量 OCR 即使 `rc != 0` 或取消，已成功篇目仍刷缓存并自动建向量 | `✅` | `crates/paperforge-daemon/src/supervisor.rs:2648, 2970-3030, 3102-3165, 5733-6230`：`run_native_ocr_queue` 返回 `(rc, cancelled, err_msg, succeeded_keys)`，只要 `!ocr_succeeded_keys.is_empty()` 即清限流并调用 `trigger_post_ocr_embed` |
| **B3** | **失败态持久落盘（`GAP-OCR-03`）** | 单篇失败原子写 `meta.json` + SQLite + `formal-library.json` 并递增 `state_seq` | `✅` | `crates/paperforge-daemon/src/supervisor.rs:5624-5731, 5845, 6135, 6155, 6173, 6188`：新增 `persist_ocr_item_failure` 并调用 `bump_vault_state_seq(vault, "ocr.failed", &[key])` |
| **B4** | **严禁吞掉 `build_memory_db` 错误（`GAP-OCR-04`）** | 显式校验 `(mem_rc, mem_val)`，失败标记 `failed` 并剔除出 `succeeded` | `✅` | `crates/paperforge-daemon/src/supervisor.rs:6116-6146`：替换 `let _ = build_memory_db(...)`，失败走 `persist_ocr_item_failure` 并发射 `item_result { status: "failed" }` |
| **B5** | **Embed 优雅取消（`GAP-OCR-05`）** | `cancel_flag` 贯通预检/篇间/后置，中止报 `Cancelled` 且不写 `Succeeded` | `✅` | `crates/paperforge-daemon/src/supervisor.rs:2778-2970`：`NativeJobRoute::Embed` 分篇轮询 `cancel_flag`，中止发射 `JobStatus::Cancelled` + `stream.end { cancelled: true }` 并跳过 `record_auto_embed_settled` |
| **B6** | **原生 OCR `--cancel-stdin` 宽限取消（`GAP-OCR-06`）** | 先发 `cancel\n` 等待 `grace_ms`（默认 `3000ms`），超时再兜底 `kill_pid_tree` | `✅` | `crates/paperforge-daemon/src/supervisor.rs:3214-3315`：`supports_graceful_child_cancel` 覆盖 `kind == "ocr"` 且 `source` 为 `stream_native\|native_rust` 的任务 |
| **B7** | **云端/本地自动向量恢复对称（`GAP-OCR-07`）** | `resume_or_retry_auto_embed` 放行 `onnx_local` 与 `cloud_ready`，修正暂停回滚条件 | `✅` | `crates/paperforge-daemon/src/supervisor.rs:3810-3890`：支持云端 OpenAI-compatible 通道，回滚条件由 `if paused_now && !cleared` 修正为 `if paused_now && cleared` |
| **B8** | **强制重跑 `--force`/`--redo`（`GAP-OCR-08`）** | 强制重跑跳过缓存并原子覆盖旧 `fulltext.md`/`meta.json` 清除错误字段 | `✅` | `crates/paperforge-daemon/src/ops_misc.rs:2365-2392` 识别 `ocr redo` 与 `--redo`；`crates/paperforge-daemon/src/supervisor.rs:6078-6108` 完成时原子覆盖并清除残留 `error`/`error_summary`/`ocr_failed_at` |

### 3.2 前端触发编排落地

| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **触发侧去冲突与部分成功串联（`GAP-OCR-01/02`）** | 良性合并 `pipeline_job_conflict` / `already_running`；部分失败仍仅对 `succeededKeys` 串联建向量 | `✅` | `paperforge/plugin/src/main.ts`：`_chainEmbedAfterOcr` 识别 coalesced 无假报警；`requestOcrRun` / `requestIndexRun` 排除失败篇后仅串联 `succeededKeys` |
| **F2** | **强制重跑透传（`GAP-OCR-08`）** | 右键「重新解析 OCR」与诊断弹窗重试传 `force: true` 真实重跑 | `✅` | `paperforge/plugin/src/main.ts`：`requestIndexRun` 新增 `force?: boolean`，`planIndexRun` / `runOcrIndex` 透传 `--force`，`openOcrDiagnostic` 以 `force: true` 发起重试 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `✅` | `9/9 passed` |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `✅` | `75 CLI / 53 RPC / 2 job`（Wave 1 基线；Wave 2+A 收口 `87+ CLI / 58+ RPC / 2 job`） |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | **312/312 passed**（Wave 1 基线；Wave 2 收口 325/325）（含 `GAP-OCR-01`～`GAP-OCR-08` 回归单测） |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `✅` | **107/107 文件，1,427/1,427 passed**（Wave 1 基线；Wave 2 收口 1,467/1,467）（含 `spec1-ocr-embed-closed-loop.test.ts` 10 用例） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `✅` | **4/4 套件（17/17 子套件）100% passed** |

- **真机待确认项**：待 `2.1.14` 在真实 Windows Obsidian 上对 3 篇文献（1 篇正常、1 篇损坏 PDF、1 篇已有 OCR）跑批量索引 + 中途取消，确认成功篇收敛、失败篇持久 `needs_repair` 且无半成品损坏文件。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 核验结论与源码锚点 / 处置说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `keys:` 作用域合并与 `deferred_auto_embed` 已落地；`supervisor.rs:3114-3239` 已用 `was_active = g.active_jobs.remove(&jid_owned).is_some()` 根除取消超宽限后的重复 `stream.end`/`task.updated`；`node-transport.ts:1605-1635` 已放行 `ack.coalesced`。 |
| **2. 异常 / 脏数据 / 网络 / 429 / 崩溃恢复** | `✅ 已闭环` | 单篇 OCR / `build_memory_db` 失败均走 `persist_ocr_item_failure` 原子落盘（`supervisor.rs:5747-5854, 6238-6279`）；部分失败或取消仍为 `succeeded_keys` 触发建向量（`supervisor.rs:3204-3211`）；`auto_embed_failures >= 2` 熔断且云/本地恢复对称（`supervisor.rs:3933-4030`）。 |
| **3. Windows 平台陷阱** | `🧪 待真机验` | 子进程统一 `configure_worker_command`（`CREATE_NO_WINDOW` + UTF-8）与 `attach_child_to_job`（`supervisor.rs:6031-6036`）；`meta.json`/`fulltext.md` 走 `atomic_write_bytes`；真机待验取消宽限后无锁残留与孤儿进程。 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 批量 OCR 与 Embed 按单篇流式推进，不常驻全库正文；`MAX_CONCURRENT_RASTER_JOBS` 限制栅格并发；`supervisor.rs:6067-6091` `run_native_ocr_queue` 已将 `stderr` 保留截断至 `256 KiB` 并持续排空管道至 EOF。 |
| **5. UX / CJK / 窄视口 / 空态 / 诚实文案** | `✅ 已闭环` | `L1_provider` 阶段有单调进度心跳避免进度条卡 `0%`（`supervisor.rs:6070-6105`）；空目标/缺失 PDF 显式逐篇上报 `item_result: failed`（`supervisor.rs:5916-5931`）；五表面 L3 展示由 `FS-2026-001B` 承接。 |
| **6. 安全 / 凭据 / 权限 / 主权边界** | `✅ 已闭环` | OCR API Key 经 `resolve_ocr_api_key_for_vault` 仅通过子进程 env 注入不落盘（`supervisor.rs:5883, 6014-6021`）；`plan_token` 仅存 SHA-256 摘要不落明文（`supervisor.rs:429-456`）；绝不覆写用户手写 `.md` 笔记。 |

### 学术保真 × UX 耦合契约（对齐 `home/standards/SCHOLARLY-FIDELITY-CORE.md` `SCH-001`）

| 签收项 | 结论 |
| :--- | :--- |
| **引用公理** | `SCH-001`（学术内容零篡改保真：原貌只读、低置信显式透传、可回查原文） |
| **证据 / 字段溯源矩阵** | `meta.json` `status`（`done` / `done_degraded`）→ `index_ops.rs:1046-1060` 同步至 `paperforge.db` `ocr_status`；结构块与公式/表格保留在 `derived/blocks.structured.jsonl` 与 `fulltext.md` |
| **保真底线与不确定态表达** | 降级解析产物保持 `done_degraded` 绝不假绿升为 `done`；解析失败或 `build_memory_db` 出错显式落盘 `needs_repair`（`persist_ocr_item_failure`） |
| **身份归一化与禁静默覆写** | 原始 PDF 字节流严格只读；`--force`/`--redo` 仅覆盖派生 OCR 产物并清除残留错误字段，绝不覆写用户 `.md` 笔记 |
| **黄金论文样本演练** | 见 `supervisor.rs` 回归测试（正常/损坏 PDF/已有 OCR 混批 + 中途取消收敛）与 `FE-2026-003C` / `BE-2026-003D` `SCH-001` 黄金单测 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 源码审计 | 反向审计 OCR→Embed 执行链路 | 定位 `GAP-OCR-01`～`GAP-OCR-08` 共 8 项执行/取消/落盘缺陷 | 登记为阻断项 | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | Wave 1 闭环清零 | 一次性闭环 `GAP-OCR-01`～`GAP-OCR-08` | 清扫 `crates/paperforge-daemon/src/supervisor.rs`、`crates/paperforge-daemon/src/ops_misc.rs`、`paperforge/plugin/src/main.ts` | Rust 312/312 + Vitest 1,427/1,427 + Chromium 4/4 全绿 | `229b67f9` |
| 2026-12-29 | `v1.2-rfc-split` | 活 RFC 拆分升格 | 按单职责红线拆分执行流水线与五表面状态 | 独立为 `FS-2026-001A`，共享约束外提至 `XC-2026-002` / `XC-2026-004` | 零源码锚点与 GAP ID 丢失 | `229b67f9` |
| 2026-12-30 | `v1.3-loop2` | Loop 2 六维源码深审 | 核查生产代码在并发取消、流式合并与内存边界的隐蔽盲区 | 定位 3 项 P1 盲区（`supervisor.rs:3108-3170` 重复终态、`node-transport.ts:1584-1628` 漏判 `coalesced`、`supervisor.rs:6045-6052` 无界 stderr）并新增 §0 总览与 6 维矩阵 | 已全部于 `v1.4-loop2-closed` 修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.4-loop2-closed` | Loop 2 盲区修复闭环 | 关闭取消重复终态、`coalesced` 误判与无界 stderr 3 项 P1 盲区 | `supervisor.rs:3114-3239, 6067-6091` + `node-transport.ts:1605-1635` 落地修复与回归单测 | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** + IPC **87 CLI / 58 RPC / 2 job** 全绿 | `working-tree` |
