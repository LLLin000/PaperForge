---
rfc_id: BE-2026-009A-daemon-ipc-transport-and-route-coverage
title: "Daemon --stdio IPC 传输协议、子进程回收与路由覆盖门禁"
type: backend
tier: T2
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - BE-2026-009B-rust-mcp-server-and-probe
  - BE-2026-009C-zero-dependency-skills-hub-and-distribution
contracts:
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

# [BE] Daemon --stdio IPC 传输协议、子进程回收与路由覆盖门禁 活 RFC 与闭环设计文档

> **使用说明**：本文件聚焦 `009 协议与扩展` 族中的 **Daemon `--stdio` 双工 IPC / CLI 传输协议、跨平台子进程生命周期与 IPC 路由覆盖门禁** 单一后端子系统（T2）。
> 跨模块共享的非阻塞调度（`Immediate` vs `Deferred`）、协作取消与子进程回收基座契约直接引用 [XC-2026-004-daemon-dispatch-cancel-lifecycle](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)，**不重复定义**。同族 MCP 服务与 Skills Hub 分发见 [BE-2026-009B-rust-mcp-server-and-probe](BE-2026-009B-rust-mcp-server-and-probe.md) 与 [BE-2026-009C-zero-dependency-skills-hub-and-distribution](BE-2026-009C-zero-dependency-skills-hub-and-distribution.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，架构底线见 [AGENTS.md](../../AGENTS.md)。审计基线：commit `8dc0a378`（溯源原全量规范 `docs/specs/PF-20261229-be-mcp-skills-cli-protocol.md`）。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 问题背景与核心收益
- **问题/痛点**：
  1. **IPC 协议与路由漂移**：前端经由 `_executePfResult` / `streamOperation` / `_executeRaw` / `_executeStructuredJson` / `rpc` 五条通道向 Rust Daemon 发请求，现行路由门禁漏检 `_executeRaw` 与 `_executeStructuredJson`，导致 4 条已报废前端路由与多条现行命令逃逸监管；同时存在参数键名错配（`key` vs `keys`、`active` vs `jobs`、`op_id` vs `job_id`）及 CLI/RPC 顶层 `ok` 字段不一致。
  2. **跨进程生命周期与孤儿回收脆弱**：Daemon `--stdio` 单线程读循环被长耗时同步 RPC/CLI 队头阻塞；客户端 `shutdownDaemon` 600ms 硬杀早于 Rust `cancel_all_jobs(1000)` 串行退出；Linux `PR_SET_PDEATHSIG` 绑定短命工作线程误杀常驻 `paperforge-embed`；`tool_bridges.rs` 8 处伴随桥接子进程漏挂 Job Object / kqueue Reaper；`cancel_job` 超时强杀后作业滞留 `active_jobs`。
  3. **传输层健壮性缺口**：`NodeProcessTransport.rpc()` 绕过指数退避，`stream.chunk` 监听器未做异常隔离，`job.stream` ack 超时遗留孤儿作业，`--stdio` 单帧无 64 MiB 硬顶，`stdout` 断管错误被静默吞掉。
- **可量化目标**：
  - **IPC 覆盖确定性 100%**：五条调用通道全部纳入静态 AST + 实机二进制双阶段覆盖门禁，零死路由、零参数键名漂移。
  - **连接与进程收敛 100%**：Daemon 冷启至首帧 `< 15 ms`；空闲常驻 RSS `<= 10 MB`、活跃期 `<= 60 MB`；`ping` / `daemon.health` / `kernel.state` `< 5 ms`；即使在并发慢请求期间 `daemon.health` / `job.cancel` P99 `< 20 ms`；Daemon 死亡后 3 秒内零孤儿伴随子进程（Win/Linux/macOS）。
  - **帧与关闭确定性**：`--stdio` 单帧硬顶 `64 MiB`；关闭硬杀兜底窗口 `>= 2000 ms`（大于并发取消宽限期 `1000 ms`）。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope**：
  - Rust Daemon `--stdio` 控制面与路由分发：`crates/paperforge-daemon/src/main.rs`、`kernel_router.rs`、`supervisor.rs`、`platform.rs`、`ops_misc.rs`、`ocr_upgrade_eval.rs`、`embed_bridge.rs`、`tool_bridges.rs`。
  - Obsidian 插件传输层与门禁：`paperforge/plugin/src/client/transport.ts`、`node-transport.ts`、`paperforge-client.ts`（传输/车道/`runtimeStatus`/`render*`/取消入口）、`action-contract.ts`、`trace.ts`、`tests/ipc_route_manifest.json`、`scripts/check_ipc_route_coverage.mjs`。
- **Non-Goals**：
  - 不覆盖 `--mcp` JSON-RPC 2.0 协议、16 个 MCP 工具与 `mcp-check` 探针（见 [BE-2026-009B](BE-2026-009B-rust-mcp-server-and-probe.md)）。
  - 不覆盖 Release Skills tarball 下载、Hub 原子部署与 `python3 -I` 脚手架脚本（见 [BE-2026-009C](BE-2026-009C-zero-dependency-skills-hub-and-distribution.md)）。
  - 不改写伴随仓库内部算法，不改动前端 UI 视图与 CSS 令牌。
- **零 Python 与伴随仓边界（ADR-024）**：伴随引擎均以独立可执行文件位于 `<PAPERFORGE_HOME>/bin/`，通过 `kernel.state` 零拉起探测；缺失或崩溃返回结构化错误码，绝不回退 Python（已登记 `ops_misc.rs:1341` 旧注释回退清理项 `GAP-PROTO-04`）。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-004-daemon-dispatch-cancel-lifecycle](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)：规范 `Immediate` vs `Deferred` 非阻塞分发、协作取消与跨平台子进程回收语义。
  - 正文对齐原则：存储锁/原子写盘遵循 `XC-2026-003`；统一错误信封与禁静默失败遵循 `XC-2026-005`（不重复定义其通用契约）。

---

## 二、外环：数据流、状态机与容错闭环设计（Stage 1 · 开工前冻结）

### 2.1 执行流水线与阶段不变量（Invariants）
```text
Entry: PaperForgeClient (execute / _executePfResult / _executeRaw / _executeStructuredJson / rpc / streamOperation)
  -> Stage 1 [车道锁与退避门禁]:
       - OperationQueue 读写车道分离 (lane="read" vs sync/ocr/embed/storage/runtime/maintenance)；
       - 同写车道 FIFO 排队或拒绝冲突；所有通道 (execute/rpc/stream) 统一经过 _swapInFlight 屏障与 [5s, 15s, 45s] 指数退避。
  -> Stage 2 [单实例会话复用与 NDJSON 双工封包]:
       - _ensureDaemonSession 以 shell:false, PAPERFORGE_PARENT_PID, PAPERFORGE_DAEMON_PUSH=1 启动 paperforge-daemon --stdio --idle-timeout 300；
       - 上行帧: {"id": N, "vault": "...", "op": "..."} 或 {"id": N, "vault": "...", "argv": [...], "stdin": ...} + \n；
       - 下行解帧 (单行硬顶 <= 64 MiB):
           * id != undefined -> 匹配 pending[id] RPC/CLI 应答；
           * event == "stream.chunk" | "stream.end" -> 路由至 streams[stream_id]，经 NdjsonStreamParser fail-closed 解析 (10 词表 + 单一终态)，st.onEvent 异常隔离；
           * 其他 event (task.updated / notice.push / state.changed / vault.delta / activity.*) -> 异常隔离分发至 _daemonListeners。
  -> Stage 3 [Rust 控制面非阻塞分发 (遵守 XC-2026-004)]:
       - dispatch_request_guarded 以 catch_unwind 包裹防 panic；
       - 快速内存/SQLite 只读请求返回 DispatchOutcome::Immediate；
       - 外网/重 IO/外部子进程请求统一派发至受管有界线程池 (4~8 线程) 返回 DispatchOutcome::Deferred，并计入 AtomicUsize in_flight_requests。
  -> Terminal:
       - 统一响应信封 { id, ok, exit_code, stdout, stderr } (CLI 与 RPC 均含 ok: rc == 0)；
       - 业务层 JSON 遵循 PFResult { ok, command, data?, error?: { code, message, details, hints } }；
       - 流式终态以 stream.end 收敛，释放 OperationQueue 车道槽位并刷新客户端缓存 epoch；stdout 遇 BrokenPipe 立即置位 stop 退出。
```

- **核心不变量**：
  1. **路由单一真源不变量**：`tests/ipc_route_manifest.json` 必须覆盖前端五条调用通道（含 `_executeRaw` / `_executeStructuredJson`），零未登记死路由。
  2. **帧完整性不变量**：`--stdio` 双向单帧硬顶 `64 MiB`；流式通道严格遵守 10 词表与单终态语义，异常/无终态 EOF 立即 fail-closed 标记 `protocolFailure`。
  3. **进程树必回收不变量**：Daemon 死亡后 3 秒内全部伴随/作业子进程终止；常驻跨线程子进程（如 `paperforge-embed`）绝不绑定短命工作线程 `PR_SET_PDEATHSIG`。
  4. **优雅优先于强杀不变量**：前端 `shutdownDaemon` 硬杀兜底窗口（`>= 2000 ms`，统一对齐 `2500 ms`）必须大于 Rust 并发 `cancel_all_jobs(1000)` 宽限窗口（耗时 `<= 1200 ms`）。

### 2.2 全状态 × 异常与取消恢复矩阵

| 当前状态 | 触发事件 | 目标状态 | 持久化 / 进程动作 | 恢复 / 重试策略 |
| :--- | :--- | :--- | :--- | :--- |
| `cold` | 首个 `execute` / `rpc` / `stream` | `connecting` → `ready` | 按 `PAPERFORGE_HOME` 解析二进制，`shell: false` 启动 `--stdio`，登记 `executeChildRegistry` | 收到首个合法帧后重置退避计数并广播 `daemon.connected` |
| `connecting` / `ready` | 非预期退出 / `spawn error` | `backoff` | `failPending` 拒绝在途 RPC、活跃 stream 触发 `finishEOF`、广播 `daemon.disconnected` | 全通道（`execute`/`rpc`/`stream`）统一进入 `[5s, 15s, 45s]` 指数退避 |
| `ready` | 单条 RPC / `execute` 超时 | `ready`（有受保护作业）或 `restarting` | 无受保护作业则优雅 `shutdown` 后重启；有作业仅拒绝超时请求 | 依赖后端 `Deferred` 线程池保证心跳/取消通道不阻塞 |
| `ready` | 二进制热替换（`runWithDaemonSwap`） | `swapping` → `ready` | 持 `_swapInFlight` 屏障 → `shutdownDaemonAsync` → 原子替换 → 重置退避 | 屏障期间新 RPC 挂起并在结束后自动单次重试 |
| `running`（流/长任务） | `job.cancel` / `PAPERFORGE_STOP` / ack 超时 | `cancelling` → `cancelled` | 置位 `cancel_flag` → 等 `grace_ms`；超时调用 `kill_pid_tree` 并经统一 `finalize_job` 摘除 `active_jobs`、归档 `recent_jobs`、发 `task.updated(cancelled)` + `stream.end` | ack 超时主动补发 `job.cancel(stream_id)` 防孤儿作业 |
| `idle` | 空闲超 `idle_timeout_secs` 或父 PID 消失 | `exiting` | 仅当 `active_jobs` 与 `in_flight_requests` 均为空时触发；退出前**必须**调用 `cancel_all_jobs(1000)` 关闭 `embed_bridge` 与 `vault_world` | 下次请求冷启重连 |
| `worker_running` | Daemon 崩溃 / `SIGKILL` | `reaped` | Win: `KILL_ON_JOB_CLOSE` Job Object；macOS: `kqueue(EVFILT_PROC, NOTE_EXIT)`；Linux: 短命 worker 线程安全回收，常驻 `embed` 监听 stdin EOF + `PAPERFORGE_PARENT_PID` | 三平台无孤儿与僵尸进程 |

### 2.3 存储、Schema、安全与三轴量化预算（AGENTS Design Rule 4）
- **磁盘存储 / 原子持久化 / 锁顺序**：`--stdio` 状态心跳 `<VAULT>/.paperforge/indexes/.daemon-state.json`（`supervisor.rs` `write_heartbeat` 原子写盘，向独立 MCP 进程暴露 `pid`、`active_jobs`、`exclusive_barrier`、`recent_notices`）；控制面写 RPC 入口检查 `active_exclusive_barrier`；锁与原子 IO 遵守 `XC-2026-003`。
- **内存与性能预算**：
  - 磁盘：控制面状态文件总计 `< 512 KB`。
  - 内存：Daemon 空闲 `<= 10 MB` RSS、活跃 `<= 60 MB`；单帧硬顶 `64 MiB`；插件流事件环形缓冲 `<= 512` 条、stderr 环形缓冲 `<= 8 KB`、客户端 LRU 缓存 `<= 256` 项；`AsyncEventQueue` 默认 `maxBufferedEvents=4096`；120s 空闲触发 `trim_idle_memory`。
  - 耗时：冷启 `< 15 ms`；`ping` / `daemon.health` / `kernel.state` `< 5 ms`；`check_ipc_route_coverage --static` `< 2 s`。
- **进程与凭据安全**：
  - 子进程拉起强制 `shell: false`（`node-transport.ts`、`supervisor.rs`）。
  - `node-transport.ts:418-496`（`paperforgeEnrichedEnv`）经 `stripCredentialEnv` 剥离明文凭据并删除 `PYTHONPATH`/`PYTHONHOME`。
  - `kernel_router.rs:665-668`（`build_vault_runtime_state`）仅返回 `credential_status_json` 布尔/元数据状态。
  - `paperforge/plugin/src/client/trace.ts` 仅记录操作名、耗时、状态码与 epoch，严禁记录 `argv` 参数值、`stdin` 或凭据。
  - `main.rs:1451-1492` 校验 `validate_finalize_legacy_dir` 与 `validate_relaunch_target`（Obsidian 可执行文件与 `obsidian://` 前缀）。
  - `options.env` 透传仅允许明确白名单或显式拒绝未知自定义 env，严禁静默忽略。

---

## 三、中环：后端闭环实时落地台账（Stage 2 · 实时同步）

### 3.1 六维闭环审计总表

| # | 后端闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **核心流水线与不变量** | 路由唯一覆盖、五通道静态扫描、非阻塞分发、响应封包一致 | `[x]` | `kernel_router.rs:63-478,271` 集中声明路由并修正 `skill-sync-all` `requires_vault: false`；`node-transport.ts:59-115` `NdjsonStreamParser` 10 词表单终态；`check_ipc_route_coverage.mjs:74,181-182` 扩展扫描 `_executeRaw`/`_executeStructuredJson`（**87 CLI / 50 RPC / 2 job** 100% 登记）；`ops_misc.rs:1407,1465,1506` 补齐 `render promote-r`/`reconcile`/`accept-proposal`；`main.rs:74-141,740-773,1145-1365,1486-1600` 统一有界 `Deferred` 池与 CLI `"ok": rc == 0`。 |
| **2** | **错误码与结构化协议** | `PFResult` 清晰返回、零 `unwrap()` 崩进程、参数键名一致 | `[x]` | `main.rs:76-95` `catch_unwind` 防护；`kernel_router.rs:672` 优先读取 `"active"`；`main.rs:634` 接受 `op_id`（`ipc_route_manifest.json:140` 对齐 `job_id`）、`main.rs:936-972` 支持单数 `key`/`paper_key` 且全库清空必传 `all: true`；`main.rs:165-199,2097-2180` 实施 64 MiB `--stdio` NDJSON 帧上限、`BrokenPipe` 置位 `stop` 与 CLI `"ok": rc == 0`。 |
| **3** | **原子持久化与锁安全** | 心跳原子写盘、排他屏障校验、参数 fail-closed | `[x]` | `.daemon-state.json` 原子写盘；`supervisor.rs:636-646,1107-1144` `ExclusiveBarrierGuard` RAII；`main.rs:936-972` 空参数拒绝误清全库 quarantine（需显式 `all: true`）。 |
| **4** | **调度与协作取消** | 不阻塞主 RPC 线程、并发取消宽限对齐、三平台子进程必回收 | `[x]` | `paperforge-client.ts:2140-2340` 读写车道分离；`transport.ts:127-273` `RingBuffer` + `AsyncEventQueue`；`platform.rs:865-902` 守护 Linux `PR_SET_PDEATHSIG` 仅绑主线程 + `configure_persistent_worker_command`；`main.rs:143-163,382` `enqueue_embed_warmup` 常驻线程；`tool_bridges.rs:1107-1143,1821-1851,2111-2116` 全部经 `run_command_with_timeout` 挂 `attach_child_to_job`；`main.rs:2140-2149` 看门狗检查 `IN_FLIGHT_REQUESTS` 并调 `cancel_all_jobs(1000)`；`node-transport.ts:156-173,267,789,854-858,1091-1110,1308,1341,1525,1569`；`supervisor.rs:3302-3437` 超时归档与并发取消。 |
| **5** | **安全、外网与三轴预算** | `shell:false`、凭据剥离、trace 脱敏、有界缓冲与内存裁剪 | `[x]` | `node-transport.ts:180,418-496,1395,1552` `sanitizeForwardedEnv` 白名单透传与凭据/`PYTHONPATH` 剥离；`kernel_router.rs:665-668` 脱敏状态；`node-transport.ts:165-208` 512 事件 / 8 KB stderr 裁剪；`paperforge-client.ts:2666,2845` LRU 256 项；`main.rs:165-199,2097-2180` 64 MiB `--stdio` 帧上限与 `trim_idle_memory`。 |
| **6** | **横向兄弟模块对齐** | `supervisor`/`platform`/`embed_bridge`/`tool_bridges`/`ops_misc`/`ocr_upgrade_eval` 与 MCP/Skills 一致 | `[x]` | `check_ipc_route_coverage.mjs` 通过 **87 CLI / 50 RPC / 2 job** 100% 登记；与 [BE-2026-009B](BE-2026-009B-rust-mcp-server-and-probe.md) 共享 64 MiB 帧上限，与 [BE-2026-009C](BE-2026-009C-zero-dependency-skills-hub-and-distribution.md) 对齐 `kernel_router.rs:271,731-761,853-859` `skill-sync-all` 退出码与 `requires_vault: false`。 |

### 3.2 开环缺陷清单（本 RFC 归属）

- `[x]` **`GAP-PROTO-03`（P0 · Linux `PR_SET_PDEATHSIG` 绑定短命工作线程误杀常驻 `paperforge-embed` + 8 处桥接子进程漏挂 Job Object / kqueue Reaper）**
  - **已闭环（Wave 2）**：`platform.rs:865-902` 用 `is_linux_main_thread()` 保护 `PR_SET_PDEATHSIG` 并新增 `configure_persistent_worker_command`；`main.rs:143-163,382` 将 `embed.warmup` 路由至常驻 `enqueue_embed_warmup` 线程；`tool_bridges.rs:1107-1143,1821-1851` 改为 `run_command_with_timeout`（`tool_bridges.rs:2111-2116` 统一调用 `attach_child_to_job(&child)`）。**验证**：Rust `platform`/`tool_bridges`/`main` 定向单测及全量 `325/325` PASS（Win/macOS 真机强退回收保留在 §4 待签收）。

- `[x]` **`GAP-PROTO-04`（P0 · IPC 路由覆盖门禁对 `_executeRaw` / `_executeStructuredJson` 失明，4 条失效前端路由线上必报 `UNSUPPORTED_COMMAND`）**
  - **已闭环（Wave 2）**：`scripts/check_ipc_route_coverage.mjs:74,181-182` 扩展扫描 `_executeRaw` / `_executeStructuredJson` 及 `reading-log --correct`/`--source-check`；`tests/ipc_route_manifest.json:7,57-58,67,71,118-119,140` 补登全部 12 条路由 + `action run library.prune` 并修正 `native.provider.{models,test}`（`"service"`）与 `storage.op.cancel`（`"job_id"`）；`crates/paperforge-daemon/src/ops_misc.rs:1407,1465,1506` 落地 Rust 原生 `render promote-r`、`render reconcile`、`render accept-proposal`（零 Python 回退）。**验证**：`node scripts/check_ipc_route_coverage.mjs` → `[PASS] 87 CLI routes, 50 RPC ops, 2 job kinds — 100% registered`。

- `[x]` **`GAP-PROTO-05`（P1 · Daemon `--stdio` 单线程读循环队头阻塞 + 空闲看门狗直接 `exit(0)` 未关闭伴随进程且可能腰斩 `Deferred` 请求）**
  - **已闭环（Wave 2）**：`crates/paperforge-daemon/src/main.rs:70-141,740-773,1145-1365,1543-1605` 引入 6 线程有界 `Deferred` 池及 `IN_FLIGHT_REQUESTS` RAII 守卫（覆盖 `vault.reconcile`、`upgrade.finalize_heavy_cutover`、`native.trans.{layout,pdf,render}`、`native.provider.*`、`native.reconstruct.render`、`native.fetch.*`、`auth` 与探测 CLI）；`main.rs:2140-2149` 看门狗检查 `IN_FLIGHT_REQUESTS > 0` 并在退出前调用 `cancel_all_jobs(1000)`。**验证**：全量 Rust 单测 `325/325` PASS。

- `[x]` **`GAP-PROTO-06`（P1 · 优雅关闭 600ms 硬杀早于 Rust 1000ms 串行取消 + POSIX 进程组 `hardKill` 未设 `detached: true` 空转）**
  - **已闭环（Wave 2）**：`node-transport.ts:173,1308,1341` 导出 `DAEMON_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 2500`（`shutdownDaemonAsync` 兜底 `2800ms`）；`node-transport.ts:267,789` 启用 `detached: process.platform !== "win32"` 并以正 `pid` 校验保护进程组 kill（`L156-170`）；`supervisor.rs:3415-3437` `cancel_all_jobs` 改为并发取消。**验证**：`wave2-client-services-closed-loop.test.ts:123` + `supervisor::tests` 49/49 PASS。

- `[x]` **`GAP-PROTO-07`（P1 · `NodeProcessTransport.rpc()` 绕过指数退避 + `stream.chunk` 无异常隔离 + `job.stream` ack 超时遗留孤儿作业 + `options.env` 被忽略）**
  - **已闭环（Wave 2）**：`node-transport.ts:1091-1110` 使 `rpc()` 统一走 `_canAttemptDaemon()` / `_recordDaemonUnavailable()` 退避；`L854-858` `try/catch` 包裹 `st.onEvent(ev)`；`L1525,1569` 在 15s `job.stream` ack 超时补发 `job.cancel`；`L180,1395,1552` `sanitizeForwardedEnv` 剥离凭据/`PYTHONPATH`/`PYTHONHOME` 后安全透传 `options.env`。**验证**：`wave2-client-services-closed-loop.test.ts:156` PASS。

- `[x]` **`GAP-PROTO-08`（P1 · `kernel.state` 字段错配恒返空 `active_jobs: []` + `ocr.upgrade_clear_quarantine` 忽略单数 `key` 误清全库隔离态 + `storage.op.cancel` 参数漂移）**
  - **已闭环（Wave 2）**：`kernel_router.rs:672` 优先读 `"active"`；`main.rs:936-972` 支持单数 `key`/`paper_key` 且全库清空必传 `all: true`；`main.rs:634` 接受 `op_id`，`tests/ipc_route_manifest.json:140` 对齐 `job_id`（`paperforge-client.ts:3734`）。**验证**：Rust `kernel_router`/`main` 单测及 `check_ipc_route_coverage.mjs` PASS。

- `[x]` **`GAP-PROTO-09`（P1 · `--stdio` 帧长子项）**
  - **已闭环（Wave 2）**：`main.rs:165-199,2097-2180` 实现 64 MiB 有界 NDJSON 读取器（MCP 侧其余子项见 [BE-2026-009B](BE-2026-009B-rust-mcp-server-and-probe.md)）。**验证**：全量 Rust 单测 `325/325` PASS。

- `[x]` **`GAP-PROTO-11`（P1 · Daemon 取消子项：`cancel_job` 超时强杀后作业滞留 `active_jobs` 僵尸项）**
  - **已闭环（Wave 2）**：`supervisor.rs:3302-3405` 在 `cancel_job` 超时路径摘除 `active_jobs`、归档 `recent_jobs`、完成活动、发 `stream.end` + `task.updated` 并刷新心跳；同时 `supervisor.rs:3138-3142` 先落盘 `mark_auto_embed_interrupted` 再发 `stream.end`（Skills 同步子项见 [BE-2026-009C](BE-2026-009C-zero-dependency-skills-hub-and-distribution.md)）。**验证**：`supervisor::tests` 49/49 PASS（含 `gap_ocr_05`）。

- `[x]` **`GAP-PROTO-14`（P2 · Daemon `--stdio` 响应封包 `ok` 字段不一致、`stdout` 断管静默忽略与 `KERNEL_ROUTES` 元数据漂移）**
  - **已闭环（Wave 2）**：`main.rs:165-199,1486-1600,2097-2180` 统一 CLI 帧 `"ok": rc == 0`、`BrokenPipe` 置位 `stop`；`kernel_router.rs:271` 修正 `skill-sync-all.requires_vault = false`。**验证**：`kernel_router::tests::skill_sync_exit_code_and_route_metadata` + 全量 Rust `325/325` PASS。

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待四组 RFC 同步收敛后执行全仓预检 |
| Rust 全量 Daemon 单测 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | Wave 2 收口实测 **325/325 PASS**（含 `supervisor::tests` 49/49、`kernel_router`/`platform`/`main`/`tool_bridges` 定向回归） |
| IPC 静态路由覆盖门禁 | `node scripts/check_ipc_route_coverage.mjs` | `✅` | `[PASS] Static TS AST IPC route coverage: 87 CLI routes, 50 RPC ops, 2 job kinds — 100% registered.` |
| IPC 实机二进制覆盖门禁 | `node scripts/check_ipc_route_coverage.mjs --verify-daemon <daemon_bin>` | `[ ]` | 待三平台实机二进制签收 |
| 插件类型检查与传输单测 | `npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `✅` | Wave 2 收口实测 **`tsc --noEmit` 0 errors**、**1,467/1,467 Vitest PASS**、**4/4 Chromium UI 混沌 PASS**（含 `wave2-client-services-closed-loop.test.ts:123,156`） |
| 真实 E2E 集成测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待隔离临时库 / 真机环境全链路复核 |

- **压测与真机待确认项**：
  - `[ ]` 并发队头阻塞压测：慢 `native.provider.test` / `native.trans.layout`（5s）期间并发 20 次 `ping` 与 `job.cancel`，断言 P99 `< 50 ms`。
  - `[ ]` 跨平台孤儿回收实测：Linux `embed.warmup` 静置 5s 存活验证，随后 `SIGKILL` daemon 断言 3s 内全部伴随子进程退出；Windows NTFS 句柄锁 + `taskkill /T /F` 与 macOS `kqueue(EVFILT_PROC, NOTE_EXIT)` 在 Electron Obsidian 强退下的回收复核（`RT-005` / `RT-006` / `STATE-004`）。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 拆分立项（原子化活 RFC） | 从原全量规范 `PF-20261229-be-mcp-skills-cli-protocol` 拆出独立 Daemon IPC 传输、子进程回收与路由覆盖门禁 RFC | 归属 `GAP-PROTO-03/04/05/06/07/08/14` 全量与 `GAP-PROTO-09`（`--stdio` 帧长）、`GAP-PROTO-11`（`cancel_job` 僵尸项）子项，共享调度/取消基座外链至 `XC-2026-004` | 已登记 `node scripts/check_ipc_route_coverage.mjs` 基线实测与待补回归清单 | `8dc0a378`（`pending-closure`） |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环同步（转 `verifying`） | 关闭全部 9 项归属缺陷（`GAP-PROTO-03/04/05/06/07/08/09/11/14`）并升级状态至 `verifying` | 落地有界 `Deferred` 池、`PR_SET_PDEATHSIG` 主线程防护、`run_command_with_timeout` 统一 Job Object 挂载、`check_ipc_route_coverage` 五通道扫描与 `render` 原生 handler、2500ms 优雅关闭 + 并发 `cancel_all_jobs`、`rpc()` 退避/隔离/`sanitizeForwardedEnv`、64 MiB `--stdio` 帧上限与 `"ok": rc == 0` | Rust **325/325**、Vitest **1,467/1,467**、Chromium **4/4**、`check_ipc_route_coverage` **87 CLI / 50 RPC / 2 job** PASS；真机 Win/macOS/Linux 孤儿回收与 `--verify-daemon` 保持待签收 | `wave2-verifying` |
