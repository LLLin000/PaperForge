---
spec_id: PF-20261229-be-mcp-skills-cli-protocol
title: "Rust MCP 服务器、零依赖 Skills Hub 与 Daemon IPC / CLI 传输协议闭环"
type: backend
tier: T2
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_specs:
  - PF-20261229-fs-ocr-embed-status-convergence
  - PF-20261229-fs-base-organizer-zotero-sync
  - PF-20261229-fs-fetch-webvpn-closed-loop
contracts:
  - "AGT-001"
  - "AGT-002"
  - "AGT-003"
  - "AGT-006"
  - "AGT-007"
  - "AGT-008"
  - "AGT-009"
  - "AGT-010"
  - "AGT-011"
  - "AGT-012"
  - "AGT-013"
  - "AGT-015"
  - "STATE-001"
  - "STATE-002"
  - "STATE-003"
  - "STATE-004"
  - "STATE-008"
  - "STATE-009"
  - "STATE-010"
  - "STATE-014"
  - "STATE-015"
  - "CFG-012"
---

# [BE] Rust MCP 服务器、零依赖 Skills Hub 与 Daemon IPC / CLI 传输协议 需求与闭环设计文档

> **文档定位**：PaperForge 全仓跨进程通信、AI Agent 接入与零依赖脚本运行时的权威后端活体规范，覆盖三大耦合子系统：
> 1. **Rust 原生 MCP 服务器**（`crates/paperforge-daemon/src/mcp.rs`）：双封包（NDJSON + LSP `Content-Length`）JSON-RPC 2.0 服务、16 个 MCP 工具、4 项资源、3 套 Prompt、实时 Poki 会话在线态（`agent-sessions.json`）、稳定二进制转发（`maybe_reexec_latest_binary`）与跨平台配置安装/自检。
> 2. **零依赖 Skills Hub 与分发链路**（`paperforge/skills/paperforge/`、`mcp.rs`、`paperforge/plugin/src/main.ts`、`paperforge-client.ts`）：`SKILL.md` / `scripts/pf_deep.py` / `scripts/pf_bootstrap.py` 的 `python3 -I` 隔离运行契约、`~/.paperforge/skills/paperforge` 机器级 Hub 部署与 `skillSyncHub` / `skillSyncAll` 签名短路同步。
> 3. **Daemon IPC / CLI 传输协议与路由门禁**（`crates/paperforge-daemon/src/main.rs`、`kernel_router.rs`、`supervisor.rs`、`platform.rs`、`paperforge/plugin/src/client/node-transport.ts`、`paperforge-client.ts`、`tests/ipc_route_manifest.json`、`scripts/check_ipc_route_coverage.mjs`）：双工 NDJSON 复用、`PFResult` 契约、车道并发锁（`OperationQueue`）、协作取消（`PAPERFORGE_STOP` / `job.cancel`）、跨平台子进程回收与消费端驱动 IPC 路由覆盖门禁。
>
> **审计基线**：本版基于 commit `8dc0a378` 真实生产源码逐行对账编写。**外环已冻结为目标闭环规范（零待定占位符）**；中环与内环如实区分已达标项（`✅` + 精确 `file:line` 锚点）与审计暴露的真实开环缺陷（`[ ] GAP-PROTO-01` ～ `GAP-PROTO-14`），作为下一轮彻底清零的唯一权威清单。

---

## 一、背景、目标与架构边界（Stage 0）

### 1.1 问题背景与核心收益
- **核心痛点（真实工程风险）**：
  1. **IPC 协议与路由漂移**：前端经由 `_executePfResult` / `streamOperation` / `_executeRaw` / `_executeStructuredJson` / `rpc` 五条通道向 Rust Daemon 发请求，一旦门禁存在盲区或参数键名漂移（如单复数 `key` vs `keys`、`active` vs `jobs`），线上静默返回 `UNSUPPORTED_COMMAND` 或误触发全库变更。
  2. **跨进程生命周期与孤儿回收脆弱**：Daemon `--stdio` 单线程读循环被长耗时同步 RPC 队头阻塞；客户端 `shutdownDaemon` 600ms 硬杀窗口与 Rust `cancel_all_jobs(1000)` 串行退出竞态；Linux `PR_SET_PDEATHSIG` 绑定短命线程误杀预热子进程；Windows/macOS 多处伴随桥接子进程漏挂 Job Object / kqueue Reaper。
  3. **Skills Hub 发布与运行断链**：发布流程打包了 `paperforge-skills-<tag>.tar.gz`，但插件与 Daemon 均无下载解压逻辑，导致纯 Zero-Python 用户首次 `skill sync-hub` 必败；既有 Hub 升级永不刷新；零依赖脚本 `pf_bootstrap.py` / `pf_deep.py` 仍残留旧 `System/PaperForge` 默认值与忽略 `PAPERFORGE_HOME` 的历史债务。
  4. **MCP 协议健壮性与自检真实性不足**：单条畸形 JSON-RPC 帧静默杀死整个 MCP 服务进程且 NDJSON 无帧长上限；`mcp-check --probe-mcp` 在未配置时回落进程内自测导致 `mcp_handshake_ok: true` 假阳性；独立 MCP 进程看不到插件常驻 Daemon 的活跃作业。
- **可量化闭环目标**：
  - **IPC 覆盖确定性 100%**：前端所有调用入口（含 `_executeRaw` 与 `_executeStructuredJson`）100% 纳入静态 AST + 实机二进制双阶段覆盖门禁，零死路由、零参数键漂移。
  - **连接与进程收敛 100%**：Daemon 冷启 `< 15ms`、常驻 RSS `<= 20 MB`（空闲裁剪后）、零孤儿伴随子进程（Win/Linux/macOS 三平台实测）、`shutdown` 与 `PAPERFORGE_STOP` / `job.cancel` 在宽限窗口内干净收敛且不破坏 SQLite/JSONL。
  - **MCP 协议合标与边界隔离**：单帧内存上限 `<= 64 MiB`（双封包一致）、畸形帧返回标准 JSON-RPC `-32700` 不崩进程、16 工具 Schema 与实现 100% 一致、`--vault` 越界 100% fail-closed。
  - **Skills 零依赖与端到端可部署**：`python3 -I` 隔离模式下零第三方包可独立运行，完整尊重 `PAPERFORGE_HOME` 与 v2 `.paperforge/` 布局，Release tarball 具备 SHA-256 校验与原子替换部署闭环。

### 1.2 范围、非目标与架构红线检查
- **本次包含（In Scope）**：
  - Rust Daemon 协议与控制面：`crates/paperforge-daemon/src/main.rs`、`kernel_router.rs`、`mcp.rs`、`supervisor.rs`、`platform.rs`、`ops_misc.rs`、`ocr_upgrade_eval.rs`、`embed_bridge.rs`、`tool_bridges.rs`。
  - 零依赖 Skills 包与发布链路：`paperforge/skills/paperforge/SKILL.md`、`scripts/pf_bootstrap.py`、`scripts/pf_deep.py`、`.github/workflows/publish.yml`、`scripts/fast_prerelease.py`。
  - 插件传输与客户端：`paperforge/plugin/src/client/transport.ts`、`node-transport.ts`、`paperforge-client.ts`、`action-contract.ts`、`trace.ts`、`paperforge/plugin/src/main.ts`（`skillSync*` 启动调度）、`tests/ipc_route_manifest.json`、`scripts/check_ipc_route_coverage.mjs`。
- **明确不做（Non-Goals）**：
  - 不改写伴随仓库（`PaperForge-ocr` / `PaperForge-trans` / `paperforge-fetch` / `paperforge-embed`）内部推理/解析算法，仅约束 Daemon 与它们的拉起、取消、回收与协议封包边界。
  - 不改动 Obsidian 视图层 UI 布局与 CSS 令牌（见对应前端/融合 Spec）。
  - 不在零依赖 Skills 中引入 `pip`/`uv` 或任何第三方 Python 依赖。
- **零 Python 与伴随仓边界确认（ADR-024）**：
  - `[ ]` 确认不引入任何 Python 运行时依赖、`uv`/venv 或已退役的 `index` 路径（审计发现 `pf_bootstrap.py:51-56,174-219,498-516` 与 `ops_misc.rs:1341` 仍残留旧 Python 回退路径，已登记为 `GAP-PROTO-04` 与 `GAP-PROTO-12` 待清理）
  - `[x]` 若涉及伴随仓（`PaperForge-ocr` / `PaperForge-trans` / `paperforge-fetch` / `paperforge-embed`），已明确版本兼容与降级策略：伴随仓均以独立可执行文件放置于 `<PAPERFORGE_HOME>/bin/`，通过 `kernel.state` 零拉起探测可用性；缺失或崩溃时返回结构化错误码（`OCR_BINARY_MISSING` / `EMBED_BINARY_MISSING` / FTS5 BM25 降级），绝不回退 Python 或阻塞主控制面。

---

## 二、外环：数据流、状态机与容错闭环设计（Stage 1 · 开工前冻结）

### 2.1 入口与执行流水线（Entry → Stages → Terminal Outputs）

#### 通道 A：Obsidian 插件 ↔ Rust Daemon `--stdio` 双工协议流水线
```text
Entry: PaperForgeClient (execute / _executePfResult / rpc / streamOperation)
  -> Stage 1 [车道锁与退避门禁]:
       - 读路径 (lane="read") 与写/长任务车道 (sync/ocr/embed/storage/runtime/maintenance) 分离；
       - 同写车道 FIFO 排队或拒绝冲突；所有通道 (execute/rpc/stream) 统一经过 `_swapInFlight` 屏障与指数退避 `[5s, 15s, 45s]` 门禁。
  -> Stage 2 [单实例会话复用与 NDJSON 封包]:
       - `_ensureDaemonSession` 以 `shell: false`, `PAPERFORGE_PARENT_PID`, `PAPERFORGE_DAEMON_PUSH=1` 启动 `paperforge-daemon --stdio --idle-timeout 300`；
       - 上行帧: `{"id": N, "vault": "...", "op": "..."}` 或 `{"id": N, "vault": "...", "argv": [...], "stdin": ...}` + `\n`；
       - 下行双工解帧（单行上限 <= 64 MiB）:
           * `id != undefined` -> 匹配 `pending[id]` RPC/CLI 应答；
           * `event == "stream.chunk" | "stream.end"` -> 路由到 `streams[stream_id]` 并经 `NdjsonStreamParser` 严格 fail-closed 解析（10 词表 + 单一终态）；
           * 其他 `event` (`task.updated` / `notice.push` / `state.changed` / `vault.delta` / `activity.*`) -> 异常隔离分发至 `_daemonListeners`。
  -> Stage 3 [Rust 控制面非阻塞分发]:
       - `dispatch_request_guarded` 以 `catch_unwind` 包裹防进程级 panic；
       - 快速内存/SQLite 只读请求同步返回 `DispatchOutcome::Immediate`；
       - 所有外网/重 IO/外部子进程请求统一派发到受管后台线程池返回 `DispatchOutcome::Deferred`（并计入在途活跃计数，禁止阻塞 stdin 读循环）。
  -> Terminal:
       - 统一响应信封 `{ id, ok, exit_code, stdout, stderr }`；业务层 JSON 严格遵循 `PFResult { ok, command, data?, error?: { code, message, details, hints } }`；
       - 流式终态以 `stream.end { stream_id, exit_code, cancelled, stderr, job_id, trace_id }` 精确收敛并释放 `OperationQueue` 车道槽位 + 按标签刷新客户端缓存 epoch。
```

#### 通道 B：AI Agent ↔ Rust MCP 服务器 (`--mcp`) 流水线
```text
Entry: paperforge-daemon --mcp [--vault <VAULT>]
  -> Stage 0 [稳定入口转发]:
       - 若通过 `<PAPERFORGE_HOME>/bin/paperforge-daemon` 稳定入口启动，校验 `.daemon-meta.json`（版本号 >= 当前版 + 路径严格受限于 managed bin dir + SHA-256 精确匹配），满足条件则以 `PAPERFORGE_DAEMON_NO_REEXEC=1` 透明转交最新二进制。
  -> Stage 1 [双封包读帧与协议校验]:
       - 自动识别 `Content-Length: N\r\n\r\n<body>` (LSP) 与单行 NDJSON；**两种封包共享 64 MiB 单帧上限**；
       - 畸形 JSON / 非法头 / 超限帧必须回复标准 JSON-RPC 2.0 `-32700 Parse error`（或 `-32600 Invalid Request`）并继续保持会话存活，仅在 stdin EOF 或 stdout `BrokenPipe` 时退出。
  -> Stage 2 [会话与权限边界]:
       - `initialize`: 协商至最新兼容协议版本（客户端版本高于当前支持最高版本时协商回 `2025-03-26`，而非降级至旧版），注入 `instructions`、注册 `McpSessionTracker` 到 `<PAPERFORGE_HOME>/state/agent-sessions.json` 并递增 `.state-seq.json`；
       - 任何心跳/请求（`ping` / `tools/call` / `resources/read` / `prompts/get`）刷新 `last_seen_unix`；
       - `resolve_tool_vault`: 当启动参数锁定 `--vault` 时，严禁工具参数 `vault` 越界访问其他库（fail-closed）；写工具必须检查 `active_exclusive_barrier`（含读取 `.daemon-state.json` 跨进程屏障）。
  -> Stage 3 [16 工具 / 4 资源 / 3 Prompt 执行]:
       - 全部工具走 Zero-Python Rust 原生实现，所有 `argv` 拼接必须对用户输入加 `--` 分隔符与 NUL 字节校验，枚举与区间参数 100% 与 `mcp_tools_list()` JSON Schema 一致。
  -> Terminal:
       - 工具业务失败返回 `{"content": [...], "isError": true}`，未知工具/资源/Prompt 返回 JSON-RPC `-32602`，未知方法返回 `-32601`，捕获 panic 返回 `-32603`；
       - 退出时 `McpSessionTracker::close()` 摘除活跃会话、写入 `historical_clients`、递增 `agent.disconnected` 状态序号，并清理本进程发起的所有后台作业。
```

#### 通道 C：Zero-Dependency Skills Hub 部署与 `python3 -I` 脚本契约流水线
```text
Entry: Release 资产 `paperforge-skills-<tag>.tar.gz` + `SHA256SUMS` / 本地开发源码树
  -> Stage 1 [Hub 拉取与原子更新 (`skill sync-hub`)]:
       - 生产环境在插件启动/升级下载 daemon 二进制时同步拉取并校验 `paperforge-skills-<tag>.tar.gz`（SHA-256 fail-closed），解压至暂存目录后与目标 `<PAPERFORGE_HOME>/skills/paperforge` 做树摘要比对；
       - 仅当源树摘要 != Hub 摘要时执行 `atomic_replace_dir`（stage -> digest 二次校验 -> rename 备份 -> rename 落位 -> 清理备份）并原子写 `.skill-meta.json`。
  -> Stage 2 [已注册 Agent 副本传播 (`skill-sync-all`)]:
       - 遍历 `<PAPERFORGE_HOME>/agent-installs.json`：不存在条目剪枝；路径安全门禁（绝对路径、无 `..`、叶目录名为 `paperforge`、不在根目录或用户家目录直属层、拒绝指向 Hub 外部的软链）；
       - 软链到 Hub 直接标记 `up_to_date`；复制副本仅当 `cur_digest == last_synced_digest`（用户未定制）时原子替换更新，否则保留用户定制（`customized_preserved`）。
  -> Stage 3 [插件启动签名短路与严格成功契约]:
       - 签名输入 = `pluginVersion + Hub 全树摘要（或 .skill-meta.json digest） + 同步完成后最新 agent-installs.json 哈希`；
       - 仅当返回满足严格成功契约（`ok != false && hub_exists === true && non-empty hub_digest && errors.length === 0 && 5 项非负整数统计`）时原子写入 `<PAPERFORGE_HOME>/.skill-sync-sig.json`；任何错误/部分失败均不落签名，确保下次启动自动重试。
  -> Stage 4 [隔离脚手架脚本运行 (`python3 -I`)]:
       - `pf_bootstrap.py` 与 `pf_deep.py` 严禁依赖任何非 stdlib 模块、严禁修改 `sys.path` 导入 `paperforge` 包、严禁依赖 Python 托管运行时；统一优先读 `PAPERFORGE_HOME` 与 v2 `.paperforge/` 布局，所有写盘必须临时文件原子替换并做路径越界拦截。
```

- **不可违反的阶段不变量（Invariants）**：
  1. **单一真源不变量**：IPC 路由表（`tests/ipc_route_manifest.json`）必须覆盖前端所有 CLI/RPC/Job 调用通道（含 `_executeRaw` / `_executeStructuredJson`），不允许存在任何未登记或仅剩旧 Python 注释回退的死路由。
  2. **帧完整性不变量**：`--stdio` 与 `--mcp` 任意单帧不得超过 `64 MiB`；流式通道必须严格遵循 `#137` 10 词表与单终态语义，任何非 JSON 行、未知事件、终态后追发事件或无终态 EOF 均立即 fail-closed 标记 `protocolFailure`。
  3. **进程树必回收不变量**：Daemon 死亡（正常退出、空闲退出或 `SIGKILL` 强杀）后，其派生的一切伴随/作业子进程必须在 3 秒内全部终止；任何工作线程退出**绝不得**误杀需跨请求常驻的子进程（如 `paperforge-embed`）。
  4. **优雅优先于强杀不变量**：传输层关闭宽限期必须**大于**后端最大并行取消宽限期（例如后端并发 `cancel_all_jobs(1000)` 耗时 `<= 1200ms`，前端 `shutdownDaemon` 硬杀兜底定时器应 `>= 2000ms`），避免在落盘窗口截杀。
  5. **零越界与零静默写盘不变量**：MCP 锁定 `--vault` 时绝不读写他库；Skill 同步绝不覆写用户定制副本或 Hub 外部软链目标；所有 JSON/笔记/状态文件写入必须原子写盘。

---

### 2.2 全状态 × 事件与异常恢复矩阵（Total Statechart）

| 子系统 | 当前状态 | 触发事件 | 目标状态 | 持久化 / 进程动作 | 恢复 / 重试策略 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Daemon 传输** | `cold` | 首个 `execute` / `rpc` / `stream` | `connecting` → `ready` | 按 `PAPERFORGE_HOME` 解析二进制，以 `shell:false` 启动 `--stdio`，记录 `executeChildRegistry` | 收到首个合法帧后重置退避计数并广播 `daemon.connected` |
| **Daemon 传输** | `connecting` / `ready` | 进程非预期退出 / `spawn error` | `backoff` | `failPending` 拒绝所有在途 RPC、对活跃 stream 触发 `finishEOF` 并广播 `daemon.disconnected` | **所有通道（`execute`/`rpc`/`stream`）统一**递增失败计数并进入 `[5s, 15s, 45s]` 指数退避，冷却期满自动放行探针 |
| **Daemon 传输** | `ready` | 单条 RPC / `execute` 超时 | `ready`（有受保护作业）或 `restarting` | 若无受保护后台作业（OCR/Embed/Stream），优雅发送 `shutdown` 后重启；若有受保护作业，仅拒绝超时请求并保留会话 | 依赖后端非阻塞线程池保证单条慢请求不拖垮心跳/取消通道 |
| **Daemon 传输** | `ready` | 触发二进制热替换（`runWithDaemonSwap`） | `swapping` → `ready` | 持有 `_swapInFlight` 屏障 → `shutdownDaemonAsync` 等旧进程退出 → 原子替换二进制 → 重置退避 | 屏障期间到达的新 RPC 挂起等待完成后自动重放（`PaperForge daemon shut down` 单次透明重试） |
| **长任务 / 流式** | `running` | 用户点击取消 / 插件卸载 | `cancelling` → `cancelled` | 发送 `job.cancel`（或直接写 `PAPERFORGE_STOP\n` / OCR `--cancel-stdin` `cancel\n`）→ 置位 `cancel_flag` → 等 `grace_ms` | 超时后调用跨平台 `kill_pid_tree` / `kill_process_tree`，并**强制**从 `active_jobs` 移除、转入 `recent_jobs`、发 `task.updated(cancelled)` + `stream.end` |
| **Daemon 看门狗** | `idle` | 空闲超 `idle_timeout_secs` 或父 PID 消失 | `exiting` | 仅当 `active_jobs` 与在途 `Deferred` 请求均为空时触发；**必须先调用 `cancel_all_jobs(1000)`** 关闭 `embed_bridge` 与 `vault_world` 再退出 | 下次前端发请求时 5ms 透明冷启重连 |
| **子进程回收** | `worker_running` | Daemon 意外崩溃 / `SIGKILL` | `reaped` | Windows: `KILL_ON_JOB_CLOSE` Job Object；macOS: `kqueue(EVFILT_PROC, NOTE_EXIT)` reaper；Linux: 仅短命工作子进程用线程安全回收或独立进程监视器（常驻 `embed` 绑定父进程退出监听，禁绑定短命 TID） | 全 3 OS 下无残留孤儿进程与僵尸进程 |
| **MCP 服务** | `serving` | 收到畸形帧 / 超 64 MiB 帧 / 未知工具 / 内部 panic | `serving`（保活） | 解析错误回 `-32700`；非法请求回 `-32600`；未知工具回 `-32602`；工具业务错误回 `isError: true`；`catch_unwind` 回 `-32603` | 不中断主循环；仅 stdin EOF 或 stdout 断管时执行 `McpSessionTracker::close()` + `cancel_all_jobs` 干净退出 |
| **MCP 会话** | `active` | 连续请求或空闲期间收到 `ping` | `active` | 每次 `initialize` / `ping` / `tools/call` / `resources/read` / `prompts/get` 刷新 `agent-sessions.json` 中 `last_seen_unix` | 仅当 PID 已死或超过 `SESSION_STALE_SECS` 无任何帧时摘除 |
| **Skills Hub** | `stale` / `missing` | 启动 / 插件版本升级 / 手动刷新 | `synced` 或 `retry_pending` | 下载校验 Release tarball → 原子替换 Hub → 写 `.skill-meta.json` → `skill-sync-all` 传播至未定制副本 | 仅在严格成功（`errors=[]`）后以**同步后最新文件字节**原子写 `.skill-sync-sig.json`；失败不落签名，下次启动续跑 |
| **隔离脚本** | `invoked` (`python3 -I`) | 缺库 / 坏配置 / 写盘中断 | `ok` (rc=0) 或 `error` (rc=1) | 只读 stdlib；先写同目录 `.tmp` 再 `os.replace` 原子落盘；失败保留原始文件并输出结构化 JSON 错误 + 非零退出码 | 幂等重跑零残留、零损坏笔记 |

---

### 2.3 存储、Schema 与兼容迁移契约

- **涉及 SQLite 表 / 列 / 索引**（`paperforge.db`）：本规范不新增 SQLite 表；MCP 与 Daemon 只读查询遵循既有 schema v7（`papers`、`body_units`、`object_units`、`ocr_catalog`、`meta`、`org_folders`、`org_memberships`），连接遵循 `busy_timeout=5000` 与 WAL 模式。
- **关键控制面状态文件布局（全部尊重 `PAPERFORGE_HOME`，缺省 `~/.paperforge`）**：

| 文件路径 | 所有者 | 写入机制与锁 | Schema 与兼容性要求 |
| :--- | :--- | :--- | :--- |
| `<PAPERFORGE_HOME>/bin/.daemon-meta.json` | 插件下载器 / Daemon | 原子写盘 | `{ tag, sha256 (64-hex), binaryPath }`；`validate_meta_binary_for_reexec` 强制校验版本 `>= PF_VERSION`、目录受限与 SHA-256 |
| `<PAPERFORGE_HOME>/state/agent-sessions.json` | `mcp.rs` (`McpSessionTracker`) | 文件顾问锁 `.lock` + `atomic_write_bytes` | `schema_version: 1`，含 `active_sessions[]`、`historical_clients[]`（截断 20 条）、`updated_at` |
| `<PAPERFORGE_HOME>/agent-installs.json` | `mcp.rs` (`mcp-check --register` / `skill-sync-all`) | `atomic_write_bytes` | `schema_version: 1`，含 `installs[{ skill_dir, mcp_config, vault, link_mode, last_synced_digest, updated_at }]` |
| `<PAPERFORGE_HOME>/skills/.skill-meta.json` | `mcp.rs` (`sync_skill_hub_with_paths`) | `atomic_write_bytes`（写错必须上抛） | `schema_version: 1`，含 `digest`、`paperforge_version`、`source_dir`、`updated_at` |
| `<PAPERFORGE_HOME>/.skill-sync-sig.json` | 插件 `main.ts` | 原子写盘（tmp + rename，确保父目录存在） | `{ sig: "<pluginVersion>:<hubDigest>:<agentInstallsSha256>" }` |
| `<VAULT>/.paperforge/indexes/.state-seq.json` | `mcp.rs` / 各写模块 | `.state-seq.json.lock` + `atomic_write_bytes` | 单调递增 `seq` + `reason` + 去重 `changed_keys`（最多 50 个） |
| `<VAULT>/.paperforge/indexes/.daemon-state.json` | `supervisor.rs` (`write_heartbeat`) | `atomic_write_bytes` | `schema_version: 1`，向外部 MCP 进程暴露 `pid`、`active_jobs`、`exclusive_barrier`、`recent_notices` |
| Vault / 全局 Agent MCP 配置（`.mcp.json` / `.cursor/mcp.json` / `opencode.json` / Codex TOML） | `mcp.rs` (`handle_mcp_install`) | 非破坏性合并 + `atomic_write_bytes` | 仅读写 `paperforge` 键，严禁覆盖用户其他 MCP 服务；JSON 损坏或类型不符时 fail-closed 拒绝覆写 |

- **Shadow-DB Swap / 备份保护**：本模块不直接执行 `paperforge.db` 重建，但在写类 MCP 工具（`paperforge_annotate_batch`、`paperforge_annotations`、`paperforge_memory_refine`、`paperforge_log_write`、`paperforge_deep_read`、`paperforge_job`）与 Daemon 写 RPC 入口统一强制检查 `active_exclusive_barrier`，防止与升级迁移或 Shadow-DB 切换并发冲突。
- **文件与 Frontmatter 写入原则**：
  - 原子写盘（tmp + rename）：所有上述状态文件、MCP 配置文件与 `pf_deep.py` 生成的 `figure-map.json` / `chart-type-map.json` / 正式笔记精读脚手架均须原子写盘。
  - 是否修改用户 `.md` 笔记：仅 `paperforge_deep_read(prepare|finalize)` 与 `pf_deep.py ensure-scaffold` 在用户明确触发精读时追加/更新精读区块，写前必须保留快照并在异常时原子还原，绝不破坏用户手写正文。
- **旧版本向上兼容与回滚方案**：
  - 稳定入口 `~/.paperforge/bin/paperforge-daemon` 经 `.daemon-meta.json` 转发时，若新版本二进制缺失、校验失败或被杀毒软件隔离，`validate_meta_binary_for_reexec` fail-closed 回退执行当前二进制，保证 Agent MCP 配置无需重写即可降级存活。
  - Skills 副本采用 `stage -> digest 校验 -> rename bak -> rename dst` 两段切换，任意一步失败自动将 `bak` 还原回 `dst`。

---

### 2.4 外部网络、安全与凭据边界

- **外网请求治理**：
  - Daemon `--stdio` / `--mcp` 协议本身**零外网调用**。
  - 仅 Release 资产拉取（插件下载 `paperforge-daemon` 与 `paperforge-skills-<tag>.tar.gz`）涉及 GitHub Release / 镜像站外网访问，强制执行：TTL 缓存去重、体积上限（checksums / tarball 硬顶）、SHA-256 强制校验 fail-closed、失败保留现有可用本地版本不破坏现状。
- **进程与命令注入防线**：
  - 全仓子进程拉起强制 `shell: false`（`node-transport.ts`、`mcp.rs`、`supervisor.rs`）。
  - MCP 工具向内部 CLI 转发用户自由输入（`query`、`paper_key`、`ann_id`、`domain` 等）时，必须先做 `validate_no_nul` 并统一使用 `--` 终止选项解析（防止 `-` 开头输入注入 CLI 选项）。
  - `validate_relaunch_target` 限制 `--relaunch-exe` 必须为存在的 Obsidian 可执行文件且 `--relaunch-uri` 必须以 `obsidian://` 开头；`validate_finalize_legacy_dir` 拦截 `..` 与跨 Vault 边界逃逸。
  - `is_safe_registered_skill_dir` 拦截相对路径、`..`、非 `paperforge` 叶目录、文件系统根/家目录直属路径、以及指向 Hub 外部的软链或 Junction。
- **凭据与隐私红线**：
  - `node-transport.ts:418-496` (`paperforgeEnrichedEnv`) 每次构造子进程环境均经 `stripCredentialEnv` 剥离明文凭据环境变量，并删除 `PYTHONPATH`/`PYTHONHOME`。
  - `kernel_router.rs:665-668` (`build_vault_runtime_state`) 仅返回 `credential_status_json` 布尔/元数据状态，严禁输出明文 secret。
  - `paperforge/plugin/src/client/trace.ts` 仅记录操作名、耗时、状态码与 epoch 元数据，严禁记录 `argv` 参数值、`stdin`、查询词或凭据内容。
  - `PAPERFORGE_HOME` 在 Rust Daemon、Obsidian 插件与零依赖 Skills 脚本中必须唯一对齐，绝不私自拼接 `os.homedir()/.paperforge` 绕过隔离测试环境。

---

### 2.5 存储、内存与性能三轴量化预算（AGENTS Design Rule 4）

| 维度 | 设计预算 / 上限 | 关键机制（流式 / 分块 / 清理周期） | 极端场景（2,000 篇文献 / 高频事件流）预期表现 |
| :--- | :--- | :--- | :--- |
| **磁盘存储** | 控制面状态文件总计 `< 512 KB`；Skill Hub 整树 `< 2 MB` | `agent-sessions.json` 历史截断 20 条；`.state-seq.json` `changed_keys` 截断 50 条；`atomic_replace_dir` 完成后立即删除 `.bak` 与 `.stage` 临时目录 | 2,000 篇库下状态元数据维持 `< 100 KB`，无临时文件累积 |
| **内存占用** | Rust Daemon 空闲常驻 `<= 10 MB` RSS，活跃期 `<= 60 MB`；单帧硬顶 `64 MiB`；插件流事件环形缓冲上限 `512` 条、stderr 环形缓冲 `<= 8 KB`、客户端 LRU 缓存 `<= 256` 项 | `RingBuffer` O(1) 定长覆盖防无限增长；`AsyncEventQueue` 默认 `maxBufferedEvents=4096`；Daemon 120s 空闲 `trim_idle_memory` 裁剪 vault LRU 缓存；双封包单帧 `64 MiB` 拒绝超限帧 | 连续推送 10,000 条 NDJSON 进度帧时插件堆增长 `< 2 MB`；Daemon 持续运行 24h 无内存泄漏 |
| **运行耗时** | Daemon 冷启至首帧 `< 15 ms`；`ping` / `daemon.health` / `kernel.state` / `agent-sessions` `< 5 ms`；`skill-sync-all`（10 个注册副本）`< 150 ms`；`check_ipc_route_coverage --static` `< 2 s` | 单实例常驻复用免重复冷启；`kernel.state` 零网络/零子进程拉起；`skillSync` 启动签名短路（命中时 0 次 RPC）；重任务全部下沉至非阻塞 `Deferred` 线程池 | 2,000 篇库下 `daemon.health` / `job.cancel` 即使在并发拉取/同步期间响应延迟仍 `< 20 ms`（修复 `GAP-PROTO-05` 后） |

---

### 2.6 横向兄弟模块影响清单

| 关联模块 / Crate / 命令 | 共享契约或数据结构 | 是否同步核查 | 说明 |
| :--- | :--- | :---: | :--- |
| `crates/paperforge-daemon/src/supervisor.rs` | `active_jobs` / `list_jobs` / `cancel_job` / `cancel_all_jobs` / `PAPERFORGE_STOP` / `stream.chunk` / `stream.end` | `✅ 已核查` | 发现 `GAP-PROTO-06`（串行 cancel 竞态）、`GAP-PROTO-08`（`active` 键错配）、`GAP-PROTO-11`（强杀超时残留僵尸 job） |
| `crates/paperforge-daemon/src/platform.rs` | `configure_worker_command` / `attach_child_to_job` / `run_macos_kqueue_reaper` / `kill_pid_tree` / `atomic_write_bytes` | `✅ 已核查` | 发现 `GAP-PROTO-03`（Linux `PR_SET_PDEATHSIG` 绑定短命 TID 误杀 `embed_bridge`） |
| `crates/paperforge-daemon/src/embed_bridge.rs` & `tool_bridges.rs` | 伴随进程拉起、重用与死后回收契约 | `✅ 已核查` | 发现 `GAP-PROTO-03`（`embed_bridge.rs:1065` 受 `PR_SET_PDEATHSIG` 影响；`tool_bridges.rs` 8 处漏调 `attach_child_to_job`） |
| `crates/paperforge-daemon/src/ops_misc.rs` & `ocr_upgrade_eval.rs` | `render` CLI 子命令与 `ocr.upgrade_clear_quarantine` 参数契约 | `✅ 已核查` | 发现 `GAP-PROTO-04`（`render promote-r/reconcile/accept-proposal` 死路由）、`GAP-PROTO-08`（`key` 误清全库隔离态） |
| `crates/paperforge-daemon/src/brief.rs` & `board_ops.rs` | MCP `paperforge_brief` / `paperforge_paper_board` / `paperforge_read_paper` / `paperforge_retrieve` 下游实现 | `✅ 已核查` | `brief.rs:1150` 提示命令与 `mcp.rs` 保持一致；`paperforge_paper_context` 与 `board_ops` 存在 Schema 缺字段（`GAP-PROTO-09`） |
| `paperforge/plugin/src/services/native-daemon.ts` & `.github/workflows/publish.yml` | Release 资产打包、校验与下载落盘链路 | `✅ 已核查` | 发现 `GAP-PROTO-01`（`paperforge-skills-*.tar.gz` 只打包上传、从未下载解压） |
| `paperforge/plugin/src/main.ts` & `settings.ts` | `skillSyncHub` / `skillSyncAll` 启动调度、设置页 MCP 状态与手动修复入口 | `✅ 已核查` | 发现 `GAP-PROTO-02`（已有 Hub 升级不刷新、签名覆盖不全与旧字节写回） |

---

## 三、中环：工程实现与实时落地台账（Stage 2 · 源码逐行审计对账）

> 以下台账基于 commit `8dc0a378` 源码逐行核验：`✅` 表示当前源码已满足外环契约并给出精确锚点；`[ ]` 表示存在真实开环缺陷，对应下方详列编号 `GAP-PROTO-01` ～ `GAP-PROTO-14`。

### 3.1 后端七维闭环审计总表

| # | 后端闭环维度 | 关键核验点 | 状态 | 源码落地锚点与实测审计结论 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **核心流水线与不变量** | 路由唯一覆盖、非阻塞分发、16 工具与实现一致、Hub 端到端闭环 | `[ ]` | **已达成**：`mcp.rs:1872-2239` 16 工具清单与 `SKILL.md:33-42` 对齐；`kernel_router.rs:63-478` 集中声明路由；`node-transport.ts:59-115` `NdjsonStreamParser` 严格 fail-closed 10 词表单终态。<br>**未闭环**：`GAP-PROTO-01`（Release skill tarball 无下载器）、`GAP-PROTO-02`（已有 Hub 升级不刷新）、`GAP-PROTO-04`（覆盖门禁漏检 `_executeRaw`/`_executeStructuredJson` 掩盖 4 条死路由）、`GAP-PROTO-05`（`--stdio` 单线程读循环队头阻塞）、`GAP-PROTO-09`（`paperforge_paper_context` 缺 annotations/memory card）。 |
| **2** | **错误码与结构化协议** | `PFResult` / JSON-RPC 2.0 规范、零 `unwrap()` 崩进程、单帧上限与参数一致 | `[ ]` | **已达成**：`main.rs:76-95` 与 `mcp.rs:4777-4850` 均以 `catch_unwind` 防护 handler panic；`mcp.rs:4923-4931` 已对 `Content-Length` 设 64 MiB 上限。<br>**未闭环**：`GAP-PROTO-08`（`kernel.state` 键名错配恒空、`ocr.upgrade_clear_quarantine` 忽略 `key` 误清全库、`storage.op.cancel` 键名漂移）、`GAP-PROTO-09`（`serve_mcp_with_io` 畸形帧直接杀进程不回 `-32700`、NDJSON 无长度上限）、`GAP-PROTO-11`（`skill-sync-all` 失败仍 `rc=0`）、`GAP-PROTO-13`（版本降级与 `-32600` 校验）、`GAP-PROTO-14`（CLI 帧缺失 `ok` 字段）。 |
| **3** | **原子持久化与迁移安全** | 原子写盘、锁保护、版本校验、无损回滚与配置安全合并 | `[ ]` | **已达成**：`mcp.rs:107-146` `.state-seq.json` 与 `mcp.rs:2498-2603` `agent-sessions.json` 采用顾问锁 + `atomic_write_bytes`；`mcp.rs:280-369` `validate_meta_binary_for_reexec` 校验版本/目录边界/SHA-256；`mcp.rs:833-868` `atomic_replace_dir` 两段切换回滚；`mcp.rs:469-578` `handle_mcp_install` 非破坏性合并且坏 JSON fail-closed。<br>**未闭环**：`GAP-PROTO-02`（`main.ts:244` `.skill-sync-sig.json` 非原子写盘且不建目录）、`GAP-PROTO-10`（`mcp_target_relpath` 对 Codex/多平台误写 `.mcp.json`）、`GAP-PROTO-11`（`mcp.rs:1089` `.skill-meta.json` 吞写错）、`GAP-PROTO-12`（`pf_deep.py:1816,1849` 非原子覆写主笔记与回滚误删原 `figure-map.json`）。 |
| **4** | **流式进度与协作取消** | `OperationQueue` 并发隔离、`PAPERFORGE_STOP` / `job.cancel` 优雅收敛、跨平台子进程必回收 | `[ ]` | **已达成**：`paperforge-client.ts:2140-2340` `OperationQueue` 读写车道分离、同写车道 FIFO 排队；`transport.ts:127-273` `RingBuffer` + `AsyncEventQueue` 有界 O(1) 缓冲；`platform.rs:585-749` 实现 Windows Job Object 与 macOS kqueue reaper。<br>**未闭环**：`GAP-PROTO-03`（Linux `PR_SET_PDEATHSIG` 绑定短命线程误杀 `paperforge-embed`；`tool_bridges.rs` 8 处漏调 `attach_child_to_job`）、`GAP-PROTO-05`（看门狗未清子进程直接 `exit(0)`）、`GAP-PROTO-06`（600ms 硬杀早于 1000ms 串行 `cancel_all_jobs`；POSIX `hardKill` 未设 `detached:true`）、`GAP-PROTO-07`（`rpc()` 绕过退避、`stream.chunk` 无异常隔离、ack 超时孤儿流）、`GAP-PROTO-11`（`cancel_job` 超时残留僵尸 `active_jobs`）。 |
| **5** | **外网治理与凭据安全** | `shell:false`、凭据剥离、`--vault` 锁定、防参数注入与路径遍历、`PAPERFORGE_HOME` 统一 | `[ ]` | **已达成**：`node-transport.ts:418-496` `paperforgeEnrichedEnv` 剥离凭据与 `PYTHONPATH`/`PYTHONHOME`；`mcp.rs:2856-2895` 锁定 `--vault` 跨库拒绝；`mcp.rs:777-812` `is_safe_registered_skill_dir` 拦截路径逃逸与外部软链；`main.rs:1451-1492` 校验 finalize 路径与 Obsidian relaunch 目标。<br>**未闭环**：`GAP-PROTO-09`（`mcp.rs:3947-3952` `annotations list` 缺 `--` 存在参数注入面）、`GAP-PROTO-12`（`pf_bootstrap.py:124,286` 忽略 `PAPERFORGE_HOME`；`pf_deep.py:1782` 未拦截 `zotero_key` 路径遍历）。 |
| **6** | **三轴性能实测对齐** | 磁盘、内存、耗时与背压缓冲在 §2.5 预算内 | `[ ]` | **已达成**：`node-transport.ts:165-208` `MAX_RETAINED_STREAM_EVENTS=512` 与 `DAEMON_STDERR_RING_MAX_CHARS=8192` 有界裁剪；`paperforge-client.ts:2666,2845` `MAX_CACHE_ENTRIES=256` LRU 淘汰；`main.rs:1852` 空闲周期调用 `trim_idle_memory`。<br>**未闭环**：受 `GAP-PROTO-05`（同步 RPC 阻塞 stdin 循环）与 `GAP-PROTO-09`（NDJSON 无帧长上限）影响，极端大消息与并发阻塞场景尚未达标；缺跨进程背压与 64 MiB 拒绝回归压测。 |
| **7** | **横向兄弟模块对齐** | CLI / MCP / Plugin / Skills 四侧契约、自检与发布脚本一致 | `[ ]` | **已达成**：`check_ipc_route_coverage.mjs` 静态校验已接通 75 CLI / 51 RPC / 2 Job 基线；`pf_deep.py` 与 `pf_bootstrap.py` 可通过 `python3 -I --help` 零依赖冒烟。<br>**未闭环**：`GAP-PROTO-04`（门禁盲区）、`GAP-PROTO-09`（MCP 进程与插件 Daemon 作业视图割裂）、`GAP-PROTO-10`（`mcp-check --probe-mcp` 假阳性 & 与 `agent-onboarding` 状态判据冲突）、`GAP-PROTO-12`（Skills 脚本默认 `System/PaperForge` 漂移与 `pf_deep.py validate-note` 漏传 `figure_map`）。 |

---

### 3.2 源码审计开环缺陷清单（`GAP-PROTO-01` ～ `GAP-PROTO-14`）

#### P0 阻断级缺陷（上线必清零）

- `[ ]` **`GAP-PROTO-01`（P0 · Skill Hub 发布资产无消费端，纯 Zero-Python 装机 `skill sync-hub` 必败）**
  - **源码根因**：`.github/workflows/publish.yml:312,363,408,484` 与 `scripts/fast_prerelease.py:174` 均已确定性打包并发布 `paperforge-skills-<tag>.tar.gz` 及其 `SHA256SUMS`，但 `paperforge/plugin/src/` 与 `crates/paperforge-daemon/src/` **完全没有任何代码下载或解压该 tarball**。`crates/paperforge-daemon/src/mcp.rs:626-674`（`resolve_packaged_skill_source_dir`）仅查找 `PAPERFORGE_SKILL_SOURCE_DIR`、daemon 旁 `skills/paperforge`、向上 6 层源码仓或 `cwd` 向上 4 层（而 `node-transport.ts:762` 将 daemon `cwd` 设为 `os.tmpdir()`）。
  - **真实后果**：脱离开发源码仓的真实 Obsidian 用户在安装插件与原生 daemon 后，点击或自动触发 `skillSyncHub()` 必然失败返回 `rc=1, {"ok":false,"error":"Skills source not found"}`，`~/.paperforge/skills/paperforge` 永远无法落地。
  - **闭环修复方案**：在 `native-daemon.ts` 下载/升级 daemon 时并行拉取 `paperforge-skills-<tag>.tar.gz`，强制校验 `SHA256SUMS` 后解压到 `<PAPERFORGE_HOME>/bin/skills/paperforge`（或直接原子替换 Hub 并写 `.skill-meta.json`），同时让 `skillSyncHub` 在缺失本地包时返回明确结构化错误码 `SKILL_BUNDLE_NOT_DOWNLOADED`。

- `[ ]` **`GAP-PROTO-02`（P0 · 插件升级永不刷新既有 Skill Hub + 签名漏算脚本与子目录 + 写回同步前旧签名）**
  - **源码根因**：
    1. `paperforge/plugin/src/main.ts:3224-3231`：`if (nativeReady && !hubBytes) { skillSyncHub() } else if ((forceSync || prevSkillSig !== wantSkillSig) && agentBytes) { skillSyncAll() }`。只要 Hub 的 `SKILL.md` 已存在（`hubBytes != null`），升级版本后永不再调 `skillSyncHub()`，Hub 永久冻结在首次安装的旧版；且未注册任何外部 Agent（`agentBytes == null`）时连 `skillSyncAll()` 都不触发。
    2. `paperforge/plugin/src/main.ts:154-166`（`computeSkillSyncSignature`）仅哈希 `SKILL.md` 单个文件，修改 `scripts/pf_deep.py`、`scripts/pf_bootstrap.py`、`molecules/*.md` 或 `atoms/*.md` 无法使签名失效。
    3. `paperforge/plugin/src/main.ts:3207-3251`：`skillSyncAll()` 成功后会改写 `agent-installs.json`（更新 `last_synced_digest` / `updated_at` / 剪枝），但 `persistSkillSyncSignatureIfSuccessful` 写入的是调用前按旧 `agentBytes` 算出的 `wantSkillSig`，导致下次启动必然失配重跑；且 `main.ts:244` 使用非原子 `fs.writeFileSync` 且未 `mkdirSync(pfHome, { recursive: true })`。
  - **闭环修复方案**：当 `forceSync || !hubBytes || prevPluginVersion !== pluginVersion` 时先执行 `skillSyncHub()`（其内部已串联 `sync_all_registered_installs_with_paths`）；签名改用 `pluginVersion + hub_digest（来自 daemon 返回或 .skill-meta.json 全树摘要） + 同步完成后重读的 agent-installs.json SHA-256`，并通过临时文件 `rename` 原子落盘 `.skill-sync-sig.json`。

- `[ ]` **`GAP-PROTO-03`（P0 · Linux `PR_SET_PDEATHSIG` 绑定短命工作线程误杀常驻 `paperforge-embed` + 8 处桥接子进程漏挂 Job Object / kqueue Reaper）**
  - **源码根因**：
    1. `crates/paperforge-daemon/src/platform.rs:881-892`（`configure_worker_command`）在 Linux `pre_exec` 中注册 `prctl(PR_SET_PDEATHSIG, SIGTERM)`。Linux 内核将该信号绑定至**执行 `fork()` 的具体内核线程（TID）**，而非父进程（TGID）。当 `crates/paperforge-daemon/src/main.rs:252-258`（`embed.warmup`）或后台 job 线程调用 `embed_bridge.rs:1065` 拉起常驻 `paperforge-embed` 后，只要该短命 `thread::spawn` 退出，Linux 立即向 `paperforge-embed` 发送 `SIGTERM` 将其杀死。
    2. `crates/paperforge-daemon/src/tool_bridges.rs:1105,1800,2298,2965,3295,3310,3995,4181` 共 8 处子进程启动仅调用了 `configure_worker_command`，漏调 `attach_child_to_job(&child)`（全文件仅 `tool_bridges.rs:2076` 调用），导致 Windows/macOS 下 daemon 异常终止时 `paperforge-fetch` / `paperforge-trans` 成为孤儿进程。
  - **闭环修复方案**：(a) 为需跨线程常驻的伴随进程（`embed_bridge`）移除短命线程上的 `PR_SET_PDEATHSIG`，改为由 `paperforge-embed` 监听 stdin EOF + `PAPERFORGE_PARENT_PID` 保活，或通过专用常驻 spawner 线程派生；(b) 将 `tool_bridges.rs` 全部 8 处 `spawn` 统一补齐 `attach_child_to_job(&child)`，并增加 L0/L1 静态检查防止未来漏挂。

- `[ ]` **`GAP-PROTO-04`（P0 · IPC 路由覆盖门禁对 `_executeRaw` / `_executeStructuredJson` 失明，4 条已报废前端路由在线上必报 `UNSUPPORTED_COMMAND`）**
  - **源码根因**：`scripts/check_ipc_route_coverage.mjs:178-187` 仅扫描 `._executePfResult` 与 `.streamOperation`，遗漏 `._executeRaw` 与 `._executeStructuredJson`。导致以下 4 条前端方法在 Zero-Python Rust 核中已彻底失效却持续通过 L0/L1 门禁：
    1. `paperforge/plugin/src/client/paperforge-client.ts:3131-3159`（`runtimeStatus` → `["runtime", "status", ...]`）：Rust Daemon 无任何 `runtime` 命令处理，每次调用重试 2 次均返回 `exit_code=2 / UNSUPPORTED_COMMAND`。
    2. `paperforge-client.ts:4992-5002`（`renderReconcileStaging` → `["render", "reconcile", key, "--json"]`）：`crates/paperforge-daemon/src/ops_misc.rs:1172-1345`（`try_handle_render_cli`）无 `reconcile` 分支，恒返回 `None` → `UNSUPPORTED_COMMAND`。
    3. `paperforge-client.ts:5004-5014`（`promoteR` → `["render", "promote-r", key, ...objectIds, "--json"]`）：`ops_misc.rs:1304-1343` 未解析位置 `key`/`objectIds`，且合法参数路径仍保留旧注释 `// Fall back cleanly to Python` 并硬编码返回 `None` → `UNSUPPORTED_COMMAND`。
    4. `paperforge-client.ts:5016-5035`（`acceptProposal` → `["render", "accept-proposal", ...]`）：`ops_misc.rs:1172-1345` 无 `accept-proposal` 分支，恒返回 `UNSUPPORTED_COMMAND`。
    - 此外 `skill sync-hub`（`paperforge-client.ts:7554`）、`paper-status`（`:4882`）、`read`（`:4866`）、`reconcile`（`:3175`）同样逃逸 `tests/ipc_route_manifest.json` 监管。
  - **闭环修复方案**：扩展 `scripts/check_ipc_route_coverage.mjs` 扫描 `._executeRaw` 与 `._executeStructuredJson`；将上述有效路由注册入 `tests/ipc_route_manifest.json`；彻底移除或以 `kernel.state` 替代已退役的 `runtimeStatus()`，并在 `ops_misc.rs` 补全或显式下线 `render reconcile / promote-r / accept-proposal`。

---

#### P1 高危缺陷（严重影响稳定性、正确性或安全）

- `[ ]` **`GAP-PROTO-05`（P1 · Daemon `--stdio` 单线程读循环队头阻塞 + 空闲看门狗直接 `exit(0)` 未关闭伴随进程且可能腰斩 `Deferred` 请求）**
  - **源码根因**：
    1. `crates/paperforge-daemon/src/main.rs:1862-1899` 主循环中仅 `native.fetch.{run,search,unlock,schools,diagnostics,configure}` 派发至后台线程返回 `DispatchOutcome::Deferred`（`:995-1121`）；而 `native.trans.{layout,pdf,render}`（`:969-990`）、`native.provider.{models,test}`（`:1126-1133`）、`native.reconstruct.render`（`:1138-1141`）、`vault.reconcile`（`:587-618`）、`upgrade.finalize_heavy_cutover`（`:619-643`）及所有同步 `argv` CLI（`:1345-1356`）全部阻塞 stdin 主循环，期间 `ping`/`daemon.health`/`job.cancel`/`retrieve.cancel`/`shutdown` 均无法被读取。
    2. `main.rs:1847-1856` 空闲看门狗仅检查 `d_watch.has_active_jobs()`（不包含 `Deferred` 线程及同步阻塞 RPC），超时后在 `:1854` 直接 `std::process::exit(0)`，**跳过** `d_watch.cancel_all_jobs(1000)`（不关闭 `embed_bridge` 与 `vault_world`）；`shutdown`/EOF（`:173, :1902`）也不取消在途 `Deferred` 线程持有的 `paperforge-fetch` 子进程。
  - **闭环修复方案**：引入有界工作线程池（如 4~8 线程）将所有外部网络/伴随子进程/重 IO 路由转为 `Deferred`，用 `AtomicUsize` 追踪 `in_flight_requests` 并纳入空闲看门狗判定；空闲退出前必须先调用 `d_watch.cancel_all_jobs(1000)`；为 `Deferred` 子进程注册可取消句柄表。

- `[ ]` **`GAP-PROTO-06`（P1 · 优雅关闭 600ms 硬杀早于 Rust 1000ms 串行取消 + POSIX 进程组 `hardKill` 未设 `detached: true` 空转）**
  - **源码根因**：
    1. `paperforge/plugin/src/client/node-transport.ts:1251-1265` 发送 `{"id":0,"op":"shutdown"}` 后仅等 **600ms** 即执行 `hardKill(active.child)`；而 Rust `main.rs:173` 调用 `daemon.cancel_all_jobs(1000)`，且 `supervisor.rs:3335-3337` 按 `for jid in ids { cancel_job(&jid, 1000, true); }` **串行**等待，1 个任务即可耗时 1000ms、2 个任务耗时 2000ms，导致前端必然在 Rust 收尾完成前强杀进程。
    2. `node-transport.ts:157-161`（`hardKill`）在 POSIX 上调用 `process.kill(-child.pid, "SIGKILL")` 并注释假定子进程为独立进程组首领，但 `runLongTask`（`:237-247`）与 `_ensureDaemonSession`（`:761-767`）均未传 `detached: true`，导致 `-child.pid` 恒触发 `ESRCH` 退化为仅杀直系子进程。
  - **闭环修复方案**：Rust `cancel_all_jobs(grace_ms)` 改为先并发广播所有任务取消信号，再共享同一个 `grace_ms` 截止时间等待全部退出；将 `node-transport.ts:1264` 兜底硬杀定时器上调至 `>= 2000ms`（匹配 `shutdownDaemonAsync` 的 `1500ms` → 统一为 `2500ms`）；POSIX 下为需要进程组强杀的短命子进程显式配置 `detached: true` 并配合 `child.unref()` / 显式回收表。

- `[ ]` **`GAP-PROTO-07`（P1 · `NodeProcessTransport.rpc()` 绕过指数退避 + `stream.chunk` 无异常隔离 + `job.stream` ack 超时遗留孤儿作业 + `options.env` 被忽略）**
  - **源码根因**：
    1. `paperforge/plugin/src/client/node-transport.ts:1055-1075`（`rpc()`）未检查 `_canAttemptDaemon()` 也未调用 `_recordDaemonUnavailable()`（对比 `execute()` `:1398,1435` 与 `stream()` `:1596,1656`），daemon 二进制损坏时 `rpc()` 轮询绕过 `[5s, 15s, 45s]` 退避持续 spawn 风暴。
    2. `node-transport.ts:829` 在 `stream.chunk` 解帧循环中裸调 `st.onEvent(ev)` 未包裹 `try/catch`（对比 `runLongTask` `:275` 与 `_emitDaemonEvent` `:1019`），任一 UI 监听抛错将中止整条 `stdout.on("data")` 回调，导致共享连接上所有在途 RPC 永久失联。
    3. `node-transport.ts:1493-1534`：若 `job.stream` 的 ack 因队头阻塞超 15s 超时，仅 `session.streams.delete(streamId)` 后 reject，未向 daemon 补发 `job.cancel`，后端随后启动无人消费的孤儿流作业。
    4. `node-transport.ts:1339-1392` / `:1441-1585`：warm daemon 模式下 `ExecuteOptions.env` 与 `StreamOptions.env` 被静默忽略。
  - **闭环修复方案**：将 `_canAttemptDaemon()` / `_recordDaemonUnavailable()` 统一收口到 `_rpcOnce` / `rpc()`；用 `try/catch` 隔离 `stream.chunk` 中 `st.onEvent(ev)`；`job.stream` ack 超时时主动发送 `job.cancel(stream_id)`；对传入非空 `options.env` 的调用明确记录白名单透传或显式拒绝不支持的自定义 env 避免静默失效。

- `[ ]` **`GAP-PROTO-08`（P1 · `kernel.state` 字段错配恒返空 `active_jobs: []` + `ocr.upgrade_clear_quarantine` 忽略单数 `key` 误清全库隔离态 + `storage.op.cancel` 参数漂移）**
  - **源码根因**：
    1. `crates/paperforge-daemon/src/supervisor.rs:3391`（`list_jobs`）返回 `{"active": active, "recent": recent}`，但 `crates/paperforge-daemon/src/kernel_router.rs:670-675` 读取 `jobs_payload.get("jobs").or_else(|| jobs_payload.get("active_jobs"))`，导致 `kernel.state` **永远返回 `"active_jobs": []`**。
    2. `crates/paperforge-daemon/src/main.rs:786-796`（`ocr.upgrade_clear_quarantine`）仅解析 `req.get("keys")` 数组而忽略 `req.get("key")`（`tests/ipc_route_manifest.json:115` 发送 `{"key": "DUMMY001"}`）；当调用方传入单数 `key` 时 `keys_opt` 为 `None`，触发 `crates/paperforge-daemon/src/ocr_upgrade_eval.rs:864-869` 清空**全库所有论文**的 quarantine 状态！
    3. `tests/ipc_route_manifest.json:127` 向 `storage.op.cancel` 传 `{"op_id": "probe_0"}`，而 `main.rs:508-513` 仅读取 `job_id` / `activity_id`（`paperforge-client.ts:3734` 传 `job_id`），导致 manifest 探针未测试到真实取消键路径。
  - **闭环修复方案**：`kernel_router.rs:671` 优先读 `jobs_payload.get("active")`；`main.rs:786` 兼容 `key` / `paper_key` 单值并明确要求全库清空必须显式传 `all: true`（fail-closed，空参数绝不误清全库）；`main.rs:508` 兼容 `op_id` 别名并同步对齐 `ipc_route_manifest.json`。

- `[ ]` **`GAP-PROTO-09`（P1 · MCP 解帧缺陷（畸形帧杀进程 + NDJSON 无内存上限）与工具实现/跨进程作业视图失配）**
  - **源码根因**：
    1. `crates/paperforge-daemon/src/mcp.rs:4966-4974`（`serve_mcp_with_io`）使用 `while let Ok(Some((req, mode))) = read_next_mcp_message(reader)`，一旦遇到非法 JSON、畸形 `Content-Length` 或超限帧，直接跳出循环正常退出进程，既不返回 JSON-RPC `-32700 Parse error` 也不记录错误。
    2. `mcp.rs:4894` NDJSON 模式直接 `reader.read_line(&mut line)` **无单行字节上限**（`MAX_MCP_MESSAGE_BYTES = 64 MiB` 仅写在 `Content-Length` 分支 `:4923-4931`）；同样 `main.rs:1862` `--stdio` 与 `node-transport.ts:788` `session.buffer` 均无单帧内存硬顶。
    3. `mcp.rs:4963`（`serve_mcp_with_io`）创建独立 `NativeControlDaemon::new(None, None)`，导致 `paperforge_job(action="status"|"cancel")`（`:4309, 4499-4506`）**无法看到或取消 Obsidian 插件常驻 daemon 中的活跃作业**（仅读自身内存 `active_jobs`，未合并 `.daemon-state.json` 心跳数据）。
    4. `mcp.rs:1962` 描述 `paperforge_paper_context` 包含 `annotations` 与 `Living Memory Card`，但 `build_paper_context_native`（`:4983-5178`）仅返回 `paper`、`prior_notes`、`structure`，从未加载批注与记忆卡。
    5. `mcp.rs:3947-3952`：`paperforge_annotations(action="list")` 构造 `native_argv` 漏掉 `--` 分隔符（`-` 开头 `paper_key` 可注入 CLI 参数）；`mcp.rs:3676` `paperforge_retrieve` 遇 `-` 开头查询跳过混合向量检索直落 BM25；`mcp.rs:4475-4484` `paperforge_job(action="reconcile", dry_run=false)` 忽略 `paper_keys` 直接全库执行。
  - **闭环修复方案**：为 `BufRead` 增加有界读行器（`take(MAX_MCP_MESSAGE_BYTES + 1)`）统一约束 NDJSON 与 `--stdio` 帧长；`serve_mcp_with_io` 对 `InvalidData` 错误发射 `-32700` 后继续读下一帧；`paperforge_job(status)` 合并读取 `.daemon-state.json` 外部活跃作业并在 `cancel` 时对外部作业给出明确不可跨进程取消提示或走跨进程取消信号；补全 `build_paper_context_native` 的 `annotations` / `memory_card` 字段；修复 `annotations list` 与 `retrieve` 的 `--` 参数分隔符及 `reconcile` 作用域透传。

- `[ ]` **`GAP-PROTO-10`（P1 · `mcp-check --probe-mcp` 未配置假阳性 + 与 `agent-onboarding` 判据冲突 + 多平台配置误写 `.mcp.json` + 探针 `child.wait()` 无超时）**
  - **源码根因**：
    1. `crates/paperforge-daemon/src/mcp.rs:1711-1751`：带 `--probe-mcp` 执行 `mcp-check` 时，若 `mcp_res.configured == false`（如传入错误 `--mcp-config` 路径或尚未配置），代码落入 `else` 分支执行进程内 `process_mcp_message` 自测并设置 `mcp_handshake_ok = Some(true)`！而 `handle_agent_onboarding`（`:1174, :1189`）指示 Agent 以 `data.mcp_handshake_ok == true` 验收接入成功，直接造成假阳性。
    2. `mcp.rs:1169, 1184` 告知 Agent 本地 Skill 安装可选且禁止污染 Vault 根目录，但 `mcp.rs:1802-1810` 只要 `!skill_deployed` 即强判 `status: "needs_install"`。
    3. `mcp.rs:1645-1654` 解析已安装 Skill 目录时直接取 `agent-installs.json` 中第一条有效 `skill_dir`，未按当前 `vault` 或 `platform` 过滤，导致跨平台误报。
    4. `mcp.rs:380-386, 456-594`：`mcp_target_relpath` 仅支持 `opencode`（`opencode.json`）、`cursor`（`.cursor/mcp.json`），其余包括 `codex`（实际使用 TOML `[mcp_servers.paperforge]`）在内的所有平台均静默写入 JSON `.mcp.json`。
    5. `mcp.rs:1582-1586`（`probe_configured_mcp_binary`）在读线程拿到前 2 条回复后调用阻塞式 `child.wait()` 无超时，若被测二进制未随 stdin EOF 退出将永久卡死。
  - **闭环修复方案**：`mcp_res.configured == false` 时 `mcp_handshake_ok` 必须为 `Some(false)`（新增 `self_test_ok` 区分内部能力检测）；对齐 `mcp-check` 状态机与 MCP-First 策略（MCP 就绪即允许 `ready`，Skill 状态作为独立 `skill_status` 字段）；`agent-installs.json` 检索按 `vault` + `platform` 过滤；对 TOML 平台（Codex）在 `mcp-install` 中明确采用 TOML 非破坏性合并或返回显式指引而不误写 `.mcp.json`；为 `probe_configured_mcp_binary` 退出等待加 1s 超时兜底 `kill_process_tree`。

- `[ ]` **`GAP-PROTO-11`（P1 · `cancel_job` 超时强杀后作业滞留 `active_jobs` 僵尸项 + `skill-sync-all` / `skill sync-hub` 失败仍返 `rc=0` / `ok:true`）**
  - **源码根因**：
    1. `crates/paperforge-daemon/src/supervisor.rs:3310-3314`：`cancel_job` 宽限期超时后对 `is_runtime_job` 仅更新 `j.status = JobStatus::Cancelled`、`finished_at`、`exit_code = Some(130)`，**未从 `g.active_jobs` 摘除、未写入 `g.recent_jobs`、未推送 `task.updated(cancelled)` / `stream.end`**。若底层线程阻塞卡死，该作业将作为终态僵尸永驻 `active_jobs`，导致 `has_active_jobs()` 恒真且同类任务永久报冲突。
    2. `crates/paperforge-daemon/src/kernel_router.rs:740-743, 836-839` 与 `main.rs:1608-1612`：`skill-sync-all` 硬编码返回 `rc = 0`，即使 `handle_skill_sync_all()` 返回 `pf_err("PATH_NOT_FOUND")`（`ok: false`）或 `data.errors` 非空。
    3. `crates/paperforge-daemon/src/mcp.rs:1089-1112`（`sync_skill_hub_with_paths`）：输出未按 `PFResult` 封装（裸 JSON），`.skill-meta.json` 写错被 `let _ =` 静默吞掉，且子安装 `sync_data["errors"]` 非空时仍返回 `(0, {"ok": true})`。
  - **闭环修复方案**：在 `cancel_job` 强杀超时路径调用统一的 `finalize_job` 摘除 `active_jobs`、归档 `recent_jobs` 并推送终态帧；`skill-sync-all` 在 `ok == false` 或 `!errors.is_empty()` 时返回非零退出码；`skill sync-hub` 统一返回 `PFResult` 信封并暴露写盘与子同步错误。

- `[ ]` **`GAP-PROTO-12`（P1 · 零依赖 Skills 脚本违反 `PAPERFORGE_HOME` / v2 `.paperforge` 默认布局 / 原子写盘 / ADR-024 契约）**
  - **源码根因**：
    1. `paperforge/skills/paperforge/scripts/pf_bootstrap.py:124, 286` 硬编码 `(home or Path.home()) / ".paperforge"`，完全忽略 `PAPERFORGE_HOME` 环境变量（违反 `AGT-011` / `CFG-012`）。
    2. `pf_bootstrap.py:255-261` 与 `pf_deep.py:21-29, 116-136` 仍以 legacy `"System"` 为 `system_dir` 默认值；当 v2 库的 `paperforge.json` 存在但省略 `system_dir` 时，两者均错误解析到 `<VAULT>/System/PaperForge`（`pf_deep.py:134` 仅在 `paperforge.json` 不存在时才检查 `.paperforge`）。
    3. `pf_bootstrap.py:40-42` `Path(__file__).resolve().parents[4]` 在浅路径（如 `/skills/paperforge/scripts/pf_bootstrap.py`）触发 `IndexError` 崩溃；`:51-56, 174-219, 498-516` 仍残留已退役的 Python `paperforge` 包与 `pointer.json` 探测逻辑（违背 ADR-024）；错误分支 `:336, 342, 358` 以 `sys.exit(0)` 伪装成功退出。
    4. `pf_deep.py:1782` 未拦截 `zotero_key` 中的路径分隔符或 `..`；`:1816, 1849` 直接非原子 `write_text` 写用户主笔记与 `figure-map.json`；回滚块 `:1872-1875` 会直接 `unlink` 原本已存在的 `figure-map.json`；`validate-note`（`:2076`）调用 `extract_tables_from_fulltext(fulltext)` 漏传已加载的 `figure_map`，导致所有表号退化为 `"?"` 使 `--tables` 校验失效。
  - **闭环修复方案**：统一由 `os.environ.get("PAPERFORGE_HOME") or Path.home() / ".paperforge"` 解析主目录；v2 优先探测 `.paperforge`（仅在 legacy `System/PaperForge` 存在且无 `.paperforge` 时兼容回退）；彻底剥离 `pf_bootstrap.py` 中 `parents[4]` 越界索引与旧 Python runtime 探测代码，错误分支改为 `sys.exit(1)`；`pf_deep.py` 增补 `zotero_key` 路径校验、原子写盘 helper（tmp + `os.replace`）、保留原有文件内容用于回滚，并向 `extract_tables_from_fulltext` 透传 `figure_map`。

---

#### P2 规范与边界细节缺陷

- `[ ]` **`GAP-PROTO-13`（P2 · MCP 协议协商向旧降级、空闲会话 `ping` 不续期及入参校验缺口）**
  - **源码根因**：
    1. `crates/paperforge-daemon/src/mcp.rs:4783-4786` 对未知高版本（如 `2025-06-18`）回退至旧版 `2024-11-05`，按 MCP 规范应协商为服务端支持的最新协议版本 `2025-03-26`。
    2. `mcp.rs:2273, 2332-2346, 4807-4841`：`McpSessionTracker` 仅在 `initialize` 和 `tools/call` 调用 `update_activity`，空闲 IDE 仅发 `ping` / `resources/read` / `prompts/get` 超过 `SESSION_STALE_SECS`（300s）即被误判掉线摘除。
    3. `mcp.rs:4751-4759` 缺少 `method` 字段的请求返回 `-32601` 而非 JSON-RPC `-32600 Invalid Request`；`paperforge_pull`（`:3401-3403`）未校验 `author`/`lens` 枚举与 `page >= 1`；`paperforge_annotate_batch`（`:3855`）未拒绝超 `maxItems=25` 的 `items`。
  - **闭环修复方案**：未知协议版本默认协商至最新支持版 `2025-03-26`；在 `ping` / `resources/read` / `prompts/get` 同步续期 `last_seen_unix`；补齐 `-32600` 请求校验与 `paperforge_pull` / `paperforge_annotate_batch` Schema 边界校验。

- `[ ]` **`GAP-PROTO-14`（P2 · Daemon `--stdio` 响应封包 `ok` 字段不一致、`stdout` 断管静默忽略与 `KERNEL_ROUTES` 元数据漂移）**
  - **源码根因**：
    1. `crates/paperforge-daemon/src/main.rs:97-105`（RPC `json_ok_resp`）含顶层 `"ok": true`，而 CLI `argv` 响应（`:1253, 1282, 1307, 1319, 1353, 1374`）省略 `"ok"` 字段。
    2. `main.rs:1808` `let _ = writeln!(guard, "{line}");` 吞掉 `BrokenPipe` IO 错误，未触发退出标志。
    3. `crates/paperforge-daemon/src/kernel_router.rs:271` 声明 `skill-sync-all` 的 `requires_vault: true`，与 `try_dispatch_no_vault_native_cli`（`:740`）无库直达实现矛盾；`main.rs:1597` 在解析子命令前全局拦截 `-h/--help`。
  - **闭环修复方案**：统一 CLI `argv` 响应包含 `"ok": rc == 0`；`write_frame` 遇 `BrokenPipe` 置位 `stop` 退出循环；修正 `KERNEL_ROUTES` 中 `skill-sync-all.requires_vault = false` 并将 `-h/--help` 限定于根命令或各子命令独立处理。

---

## 四、内环：双层验收报告（Stage 3 · 审计实测与待闭环验证）

### 4.1 L1 机器下限（Automated Floor）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要（基线 commit `8dc0a378`） |
| :--- | :--- | :-: | :--- |
| IPC 静态路由覆盖（现行基线） | `node scripts/check_ipc_route_coverage.mjs` | `✅` | `[PASS] 75 CLI routes, 51 RPC ops, 2 job kinds — 100% registered`（**注意**：受 `GAP-PROTO-04` 盲区影响，未覆盖 `_executeRaw` / `_executeStructuredJson`） |
| Skills 隔离脚本冒烟 | `python3 -I paperforge/skills/paperforge/scripts/pf_deep.py --help && python3 -I paperforge/skills/paperforge/scripts/pf_bootstrap.py --help` | `✅` | 两者均在 `python3 -I` 隔离模式下零外部依赖成功退出 `rc=0` |
| 本地综合预检（含 Spec 卫生） | `python3 -I scripts/preflight.py` | `[ ]` | 待本 Spec 登记入 `docs/specs/README.md` 且完成 `GAP-PROTO-01..14` 修复后全量执行 |
| Rust 格式、静态审查与单测 | `cargo fmt --check && cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待针对 `GAP-PROTO-03/05/06/08/09/10/11/13/14` 补入回归测试（含 MCP 畸形帧 `-32700`、NDJSON 64 MiB 上限、`kernel.state.active_jobs`、Linux `embed.warmup` 保活）后实测签收 |
| IPC 实机二进制覆盖门禁 | `node scripts/check_ipc_route_coverage.mjs --verify-daemon <daemon_bin>` | `[ ]` | 待修复 `GAP-PROTO-04` 并扩展门禁覆盖 `_executeRaw` / `_executeStructuredJson` 后执行三平台实机二进制验证 |
| 插件单测与类型检查 | `npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[ ]` | 待针对 `GAP-PROTO-01/02/06/07` 补入 `node-transport` 退避/异常隔离/关闭宽限测试与 `skillSync` 升级刷新测试后签收 |
| 真实 E2E 集成测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待修复上述阻断缺陷后在隔离临时库运行全链路 E2E 签收 |

### 4.2 压测、确定性与真实环境核验
- **协议健壮性与边界实测（待闭环执行清单）**：
  1. **64 MiB 单帧与畸形帧混沌测试**：向 `--mcp`（NDJSON 与 `Content-Length` 双模式）及 `--stdio` 注入超 64 MiB 单行、截断 JSON、非法头后紧跟合法 `ping`，断言进程不崩溃、返回 `-32700` 且后续 `ping` 正常应答。
  2. **并发队头阻塞压测**：在 `--stdio` 发起模拟 5s 慢 `native.provider.test` / `native.trans.layout` 期间并发发送 20 次 `ping` 与 `job.cancel`，断言 P99 响应 `< 50 ms`。
  3. **跨平台孤儿进程回收实测**：在 Linux 上执行 `embed.warmup` 后静置 5s 验证 `paperforge-embed` 存活（验证 `GAP-PROTO-03` 根治），随后向 daemon 发 `SIGKILL` 验证所有伴随子进程 3s 内退出；在 Windows / macOS 上复核 `tool_bridges.rs` 全 8 处子进程随 daemon 死亡同步回收。
  4. **全新零源码机 Skills Hub 端到端演练**：在无 git 仓、无 Python `paperforge` 包、自定义 `PAPERFORGE_HOME` 的干净环境验证 `paperforge-skills-<tag>.tar.gz` 下载、SHA-256 校验、`skill sync-hub`、版本升级自动刷新、`skill-sync-all` 定制保留与 `python3 -I` 实库运行。
- **真机 / 外网待确认项**：
  - Windows NTFS 进程句柄锁与 `taskkill /T /F` 配合 `cutoverParents` 的升级热替换实机复核（`RT-005` / `RT-006` / `STATE-004`）。
  - macOS `kqueue(EVFILT_PROC, NOTE_EXIT)` reaper 在真实 Electron Obsidian 强制退出（`Cmd+Q` / Activity Monitor Force Quit）下的伴随子进程回收复核。
  - Claude Code、Cursor、OpenCode、Codex（TOML）四类真实 Agent 宿主在跨项目全局 MCP 模式下的握手、重连与多平台配置文件非破坏性合并验收（`AGT-012`）。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型（变更 / PDCA 修复） | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 全栈源码基线审计立项 | 针对 Rust MCP 服务器、零依赖 Skills Hub 与 Daemon IPC / CLI 传输协议建立权威活体规范，系统性暴露隐性跨端漂移、孤儿回收与发布断链缺陷 | 逐行审计 `crates/paperforge-daemon/src/{mcp,kernel_router,main,supervisor,platform,ops_misc,ocr_upgrade_eval,embed_bridge,tool_bridges}.rs`、`paperforge/skills/paperforge/{SKILL.md,scripts/pf_deep.py,scripts/pf_bootstrap.py}`、`paperforge/plugin/src/{main.ts,client/node-transport.ts,client/transport.ts,client/paperforge-client.ts}`、`tests/ipc_route_manifest.json`、`scripts/check_ipc_route_coverage.mjs` 与 `.github/workflows/publish.yml`，沉淀冻结外环契约及 14 项带精确 `file:line` 根因的开环缺陷（4 P0 / 8 P1 / 2 P2：`GAP-PROTO-01`～`14`） | 实测 `check_ipc_route_coverage.mjs`（暴露 `_executeRaw`/`_executeStructuredJson` 盲区）与 `python3 -I` 隔离冒烟；已将全部 14 项缺陷及 L1/实机验证判据写入本 Spec，待后续 PR 逐项清零后晋升 `status: shipped` | `8dc0a378`（审计基线，`pending-closure`） |
