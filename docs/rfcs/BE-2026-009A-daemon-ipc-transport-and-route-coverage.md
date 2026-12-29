---
rfc_id: BE-2026-009A-daemon-ipc-transport-and-route-coverage
title: "Daemon --stdio IPC 传输协议、子进程回收与路由覆盖门禁"
type: backend
tier: T2
status: in_progress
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
| **1** | **核心流水线与不变量** | 路由唯一覆盖、五通道静态扫描、非阻塞分发、响应封包一致 | `[ ]` | **已达成**：`kernel_router.rs:63-478` 集中声明路由；`node-transport.ts:59-115` `NdjsonStreamParser` 10 词表单终态。<br>**未闭环**：`GAP-PROTO-04`（门禁漏检 `_executeRaw`/`_executeStructuredJson`）、`GAP-PROTO-05`（`--stdio` 队头阻塞）、`GAP-PROTO-14`（CLI 帧缺 `ok` 字段、`KERNEL_ROUTES` 元数据漂移）。 |
| **2** | **错误码与结构化协议** | `PFResult` 清晰返回、零 `unwrap()` 崩进程、参数键名一致 | `[ ]` | **已达成**：`main.rs:76-95` `catch_unwind` 防护 handler panic。<br>**未闭环**：`GAP-PROTO-08`（`kernel.state` 键错配、`ocr.upgrade_clear_quarantine` 忽略单数 `key`、`storage.op.cancel` 参数漂移）、`GAP-PROTO-09`（`--stdio` 单帧无 64 MiB 硬顶：`main.rs:1862`、`node-transport.ts:788`）、`GAP-PROTO-14`（`stdout` 断管吞错）。 |
| **3** | **原子持久化与锁安全** | 心跳原子写盘、排他屏障校验、参数 fail-closed | `[ ]` | **已达成**：`.daemon-state.json` 原子写盘。<br>**未闭环**：`GAP-PROTO-08`（空参数清空全库 quarantine 风险）。 |
| **4** | **调度与协作取消** | 不阻塞主 RPC 线程、并发取消宽限对齐、三平台子进程必回收 | `[ ]` | **已达成**：`paperforge-client.ts:2140-2340` `OperationQueue` 读写分离；`transport.ts:127-273` `RingBuffer` + `AsyncEventQueue`；`platform.rs:585-749` Win Job Object / macOS kqueue reaper。<br>**未闭环**：`GAP-PROTO-03`（Linux `PR_SET_PDEATHSIG` 误杀 `embed_bridge` + 8 处漏挂 Job Object）、`GAP-PROTO-05`（看门狗直接 `exit(0)`）、`GAP-PROTO-06`（600ms vs 1000ms 串行 cancel、POSIX `detached: true`）、`GAP-PROTO-07`（`rpc()` 绕过退避、`stream.chunk` 无异常隔离、ack 超时孤儿流）、`GAP-PROTO-11`（`cancel_job` 僵尸项）。 |
| **5** | **安全、外网与三轴预算** | `shell:false`、凭据剥离、trace 脱敏、有界缓冲与内存裁剪 | `[ ]` | **已达成**：`node-transport.ts:418-496` 环境剥离；`kernel_router.rs:665-668` 脱敏状态；`node-transport.ts:165-208` 512 事件 / 8 KB stderr 裁剪；`paperforge-client.ts:2666,2845` LRU 256 项；`main.rs:1852` `trim_idle_memory`。<br>**未闭环**：`GAP-PROTO-07`（`options.env` 静默忽略）、`GAP-PROTO-09`（`--stdio` 无 64 MiB 帧长上限）。 |
| **6** | **横向兄弟模块对齐** | `supervisor`/`platform`/`embed_bridge`/`tool_bridges`/`ops_misc`/`ocr_upgrade_eval` 与 MCP/Skills 一致 | `[ ]` | **已达成**：基线 `check_ipc_route_coverage.mjs` 通过 75 CLI / 51 RPC / 2 Job。<br>**未闭环**：待联动 [BE-2026-009B](BE-2026-009B-rust-mcp-server-and-probe.md)（共享帧长限制与 `.daemon-state.json` 作业视图）与 [BE-2026-009C](BE-2026-009C-zero-dependency-skills-hub-and-distribution.md)（`skill-sync-all` 退出码与 `requires_vault`）。 |

### 3.2 开环缺陷清单（本 RFC 归属）

- `[ ]` **`GAP-PROTO-03`（P0 · Linux `PR_SET_PDEATHSIG` 绑定短命工作线程误杀常驻 `paperforge-embed` + 8 处桥接子进程漏挂 Job Object / kqueue Reaper）**
  - **源码锚点**：`crates/paperforge-daemon/src/platform.rs:881-892`（`configure_worker_command` 注册 `prctl(PR_SET_PDEATHSIG, SIGTERM)` 绑定 fork 线程 TID）、`crates/paperforge-daemon/src/main.rs:252-258`（`embed.warmup`）、`embed_bridge.rs:1065`、`crates/paperforge-daemon/src/tool_bridges.rs:1105,1800,2298,2965,3295,3310,3995,4181`（8 处漏调 `attach_child_to_job`，全文件仅 `tool_bridges.rs:2076` 调用）。
  - **修复**：常驻 `embed_bridge` 改用 stdin EOF + `PAPERFORGE_PARENT_PID` 保活或专用常驻 spawner 线程；`tool_bridges.rs` 全部 8 处补齐 `attach_child_to_job(&child)` 并加静态防漏检查。

- `[ ]` **`GAP-PROTO-04`（P0 · IPC 路由覆盖门禁对 `_executeRaw` / `_executeStructuredJson` 失明，4 条失效前端路由线上必报 `UNSUPPORTED_COMMAND`）**
  - **源码锚点**：`scripts/check_ipc_route_coverage.mjs:178-187`；4 条失效路由：`paperforge/plugin/src/client/paperforge-client.ts:3131-3159`（`runtimeStatus`）、`paperforge-client.ts:4992-5002`（`renderReconcileStaging`）、`paperforge-client.ts:5004-5014`（`promoteR`）、`paperforge-client.ts:5016-5035`（`acceptProposal`）；后端缺失/残留：`crates/paperforge-daemon/src/ops_misc.rs:1172-1345`、`ops_misc.rs:1304-1343`、`ops_misc.rs:1341`（旧注释 `// Fall back cleanly to Python`）；逃逸 manifest 命令：`paperforge-client.ts:7554`（`skill sync-hub`）、`:4882`（`paper-status`）、`:4866`（`read`）、`:3175`（`reconcile`）。
  - **修复**：扩展门禁扫描 `_executeRaw` 与 `_executeStructuredJson`；有效路由登记入 `tests/ipc_route_manifest.json`；退役/替换 `runtimeStatus()` 为 `kernel.state`；补全或显式下线 `render reconcile / promote-r / accept-proposal` 并清理 `ops_misc.rs:1341` Python 回退残留。

- `[ ]` **`GAP-PROTO-05`（P1 · Daemon `--stdio` 单线程读循环队头阻塞 + 空闲看门狗直接 `exit(0)` 未关闭伴随进程且可能腰斩 `Deferred` 请求）**
  - **源码锚点**：`crates/paperforge-daemon/src/main.rs:1862-1899`（仅 `native.fetch.*` `:995-1121` 为 `Deferred`；`native.trans.{layout,pdf,render}` `:969-990`、`native.provider.{models,test}` `:1126-1133`、`native.reconstruct.render` `:1138-1141`、`vault.reconcile` `:587-618`、`upgrade.finalize_heavy_cutover` `:619-643` 及同步 `argv` CLI `:1345-1356` 阻塞主循环）；看门狗 `main.rs:1847-1856`（`:1854` 直接 `std::process::exit(0)`）；`shutdown`/EOF `:173`、`:1902` 未取消在途 `Deferred` 子进程。
  - **修复**：引入 4~8 线程有界工作池统一转 `Deferred`；`AtomicUsize` 追踪 `in_flight_requests` 纳入空闲判定；退出前必调 `cancel_all_jobs(1000)`；为 `Deferred` 子进程登记可取消句柄表。

- `[ ]` **`GAP-PROTO-06`（P1 · 优雅关闭 600ms 硬杀早于 Rust 1000ms 串行取消 + POSIX 进程组 `hardKill` 未设 `detached: true` 空转）**
  - **源码锚点**：`paperforge/plugin/src/client/node-transport.ts:1251-1265`（600ms 后 `hardKill`，`node-transport.ts:1264` 定时器）、`main.rs:173`（`cancel_all_jobs(1000)`）、`supervisor.rs:3335-3337`（串行等待）、`node-transport.ts:157-161`（`process.kill(-child.pid, "SIGKILL")`）、`node-transport.ts:237-247`（`runLongTask`）与 `:761-767`（`_ensureDaemonSession`）未设 `detached: true`。
  - **修复**：`cancel_all_jobs(grace_ms)` 改为并发广播后共享截止时间等待；前端硬杀兜底统一上调至 `2500ms`；POSIX 短命子进程显式配置 `detached: true` 配合回收表。

- `[ ]` **`GAP-PROTO-07`（P1 · `NodeProcessTransport.rpc()` 绕过指数退避 + `stream.chunk` 无异常隔离 + `job.stream` ack 超时遗留孤儿作业 + `options.env` 被忽略）**
  - **源码锚点**：`paperforge/plugin/src/client/node-transport.ts:1055-1075`（对比 `execute()` `:1398,1435` 与 `stream()` `:1596,1656`）、`node-transport.ts:829`（对比 `runLongTask` `:275` 与 `_emitDaemonEvent` `:1019`）、`node-transport.ts:1493-1534`（ack 超时未补发 `job.cancel`）、`node-transport.ts:1339-1392` 与 `:1441-1585`（warm daemon 忽略 `options.env`）。
  - **修复**：`_rpcOnce`/`rpc()` 统一接入 `_canAttemptDaemon()` / `_recordDaemonUnavailable()`；`try/catch` 包裹 `st.onEvent(ev)`；ack 超时主动发 `job.cancel(stream_id)`；对非空 `options.env` 白名单透传或显式拒绝。

- `[ ]` **`GAP-PROTO-08`（P1 · `kernel.state` 字段错配恒返空 `active_jobs: []` + `ocr.upgrade_clear_quarantine` 忽略单数 `key` 误清全库隔离态 + `storage.op.cancel` 参数漂移）**
  - **源码锚点**：`crates/paperforge-daemon/src/supervisor.rs:3391`（返回 `{"active": ..., "recent": ...}`）、`crates/paperforge-daemon/src/kernel_router.rs:670-675`（`:671` 读 `jobs`/`active_jobs`）、`crates/paperforge-daemon/src/main.rs:786-796`（忽略单数 `key`）、`tests/ipc_route_manifest.json:115`（传 `{"key": "DUMMY001"}`）、`crates/paperforge-daemon/src/ocr_upgrade_eval.rs:864-869`（空值清空全库）、`tests/ipc_route_manifest.json:127`（传 `{"op_id": "probe_0"}`）、`main.rs:508-513`（仅读 `job_id`/`activity_id`）、`paperforge-client.ts:3734`。
  - **修复**：`kernel_router.rs:671` 优先读 `"active"`；`main.rs:786` 兼容 `key`/`paper_key` 且全库清空强制要求 `all: true`；`main.rs:508` 兼容 `op_id` 并同步 `ipc_route_manifest.json`。

- `[ ]` **`GAP-PROTO-09`（P1 · `--stdio` 帧长子项）**
  - **源码锚点**：`main.rs:1862`（`--stdio` 读行无上限）与 `node-transport.ts:788`（`session.buffer` 无上限）。MCP 服务侧其余子项归属 [BE-2026-009B](BE-2026-009B-rust-mcp-server-and-probe.md)。
  - **修复**：双端共享 `64 MiB` 单帧硬顶，超限立即 fail-closed 拒收并返回结构化错误。

- `[ ]` **`GAP-PROTO-11`（P1 · Daemon 取消子项：`cancel_job` 超时强杀后作业滞留 `active_jobs` 僵尸项）**
  - **源码锚点**：`crates/paperforge-daemon/src/supervisor.rs:3310-3314`（仅更新状态/退出码，未摘除 `active_jobs`、未归档 `recent_jobs`、未发终态事件）。Skills 同步退出码子项归属 [BE-2026-009C](BE-2026-009C-zero-dependency-skills-hub-and-distribution.md)。
  - **修复**：强杀超时路径调用统一 `finalize_job` 摘除、归档并推送 `task.updated(cancelled)` / `stream.end`。

- `[ ]` **`GAP-PROTO-14`（P2 · Daemon `--stdio` 响应封包 `ok` 字段不一致、`stdout` 断管静默忽略与 `KERNEL_ROUTES` 元数据漂移）**
  - **源码锚点**：`crates/paperforge-daemon/src/main.rs:97-105`（RPC 含 `"ok": true`）对比 CLI 响应 `:1253, 1282, 1307, 1319, 1353, 1374`（缺 `"ok"`）；`main.rs:1808`（吞掉 `BrokenPipe`）；`crates/paperforge-daemon/src/kernel_router.rs:271`（`skill-sync-all.requires_vault: true` 与 `:740` 矛盾）；`main.rs:1597`（全局拦截 `-h/--help`）。
  - **修复**：CLI 响应统一含 `"ok": rc == 0`；`write_frame` 遇 `BrokenPipe` 置位 `stop`；修正 `requires_vault = false`；`-h/--help` 下沉至子命令各自处理。

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待完成 `GAP-PROTO-03..08/11/14` 修复并运行全仓预检 |
| Rust 格式、Clippy & 全量 Daemon 测试 | `cargo fmt --check && cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待补齐 `kernel.state.active_jobs`、Linux `embed.warmup` 保活、`cancel_job` 强杀回收与并发退出回归测试后实测 |
| IPC 静态路由覆盖（基线） | `node scripts/check_ipc_route_coverage.mjs` | `✅` | `[PASS] 75 CLI routes, 51 RPC ops, 2 job kinds — 100% registered`（基线 `8dc0a378`，仍受 `GAP-PROTO-04` 盲区影响） |
| IPC 实机二进制覆盖门禁 | `node scripts/check_ipc_route_coverage.mjs --verify-daemon <daemon_bin>` | `[ ]` | 待扩展覆盖 `_executeRaw`/`_executeStructuredJson` 后三平台实机签收 |
| 插件类型检查与传输单测 | `npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[ ]` | 待补齐 `node-transport` 退避/异常隔离/2500ms 关闭宽限测试后签收 |
| 真实 E2E 集成测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待修复阻断缺陷后隔离临时库运行 |

- **压测与真机待确认项**：
  - 并发队头阻塞压测：慢 `native.provider.test` / `native.trans.layout`（5s）期间并发 20 次 `ping` 与 `job.cancel`，断言 P99 `< 50 ms`。
  - 跨平台孤儿回收实测：Linux `embed.warmup` 静置 5s 存活验证，随后 `SIGKILL` daemon 断言 3s 内全部伴随子进程退出；Windows NTFS 句柄锁 + `taskkill /T /F` 与 macOS `kqueue(EVFILT_PROC, NOTE_EXIT)` 在 Electron Obsidian 强退下的回收复核（`RT-005` / `RT-006` / `STATE-004`）。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 拆分立项（原子化活 RFC） | 从原全量规范 `PF-20261229-be-mcp-skills-cli-protocol` 拆出独立 Daemon IPC 传输、子进程回收与路由覆盖门禁 RFC | 归属 `GAP-PROTO-03/04/05/06/07/08/14` 全量与 `GAP-PROTO-09`（`--stdio` 帧长）、`GAP-PROTO-11`（`cancel_job` 僵尸项）子项，共享调度/取消基座外链至 `XC-2026-004` | 已登记 `node scripts/check_ipc_route_coverage.mjs` 基线实测与待补回归清单 | `8dc0a378`（`pending-closure`） |
