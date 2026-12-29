---
rfc_id: XC-2026-004-daemon-dispatch-cancel-lifecycle
title: "Daemon 非阻塞调度（Immediate vs Deferred）、协作取消与子进程生命周期契约"
type: xc
tier: T3
status: verifying
owner: "PaperForge Architecture"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - FS-2026-001A-ocr-execution-and-auto-embed
  - FS-2026-002A-fetch-fuzzy-search-queue-and-filing
  - FS-2026-002B-webvpn-chrome-unlock-and-status-sync
  - BE-2026-004C-zotero-readonly-sync-and-easyscholar
  - FS-2026-005C-credentials-keyring-and-companion-updater
  - FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter
  - FS-2026-008A-vault-migration-barrier-and-rollback
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
contracts:
  - "RT-005"
  - "RT-006"
  - "STATE-001"
  - "STATE-002"
  - "STATE-003"
  - "STATE-004"
  - "STATE-009"
  - "STATE-010"
  - "STATE-014"
  - "STATE-015"
  - "PERF-006"
---

# [XC] Daemon 非阻塞调度（`Immediate` vs `Deferred`）、协作取消与子进程生命周期契约

> **文档类型**：跨切面共享机制 / 多域控制权仲裁契约（Cross-Cutting & Arbitration Contract）。
> **触发条件**：跨 ≥2 个产品域/表面的共享机制，或两份及以上 RFC 对同一状态/手势/数据存在控制权冲突时，**严禁在各功能 RFC 中重复定义**，必须在此建立唯一权威裁决。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 一、适用边界与冲突背景（Stage 0）

### 1.1 为什么必须独立成 XC 契约
- **覆盖产品域 / 表面**：Rust Daemon `--stdio` 调度主循环（`main.rs`）、任务监督与取消原语（`supervisor.rs`）、跨平台子进程托管与回收（`platform.rs`）、插件传输层（`node-transport.ts`）、伴随二进制热更新（`native-daemon.ts` / `companion-bins.ts`）、以及消费端 OCR/Embed、Fetch/WebVPN、Zotero Sync、Provider 探测/Keyring、混合检索取消、Heavy Finalizer 退出切分等全部后台链路。
- **历史分散定义导致的真实事故**：
  1. **主 RPC 线程队头阻塞**：除 `native.fetch.*` 已迁至 `Deferred` 外，`native.provider.{models,test}`、`ocr/embed test-connection`、`native.trans.*`、`native.reconstruct.render`、`vault.reconcile`、`upgrade.finalize_heavy_cutover` 与无超时的 Linux `secret-tool` 均同步阻塞 `--stdio` 读循环，期间 `ping`/`job.cancel`/`retrieve.cancel`/`shutdown` 全部假死（`GAP-SET-01`、`GAP-SET-07`、`GAP-PROTO-05`）。
  2. **取消失灵与僵尸作业**：`retrieve.cancel` 递增的 `latest_retrieve_seq` 在生产代码 0 处校验（`GAP-SEARCH-04`）；`cancel_job` 超时强杀后未从 `active_jobs` 摘除僵尸作业导致 `has_active_jobs()` 恒真（`GAP-PROTO-11`）；前端 `shutdownDaemon` 600ms 硬杀早于后端 1000ms 串行 `cancel_all_jobs`（`GAP-PROTO-06`）。
  3. **Linux 误杀常驻进程与跨平台孤儿泄漏**：`platform.rs` `PR_SET_PDEATHSIG` 绑定短命工作线程 TID，线程退出即误杀常驻 `paperforge-embed`；`tool_bridges.rs` 8 处漏调 `attach_child_to_job`（`GAP-PROTO-03`）；空闲看门狗直接 `exit(0)` 未关闭伴随进程且忽略在途 `Deferred` 请求（`GAP-PROTO-05`）。
  4. **传输层退避绕过、流异常炸连接与 Windows `.exe` 锁冲突**：`NodeProcessTransport.rpc()` 绕过指数退避引发 spawn 风暴；`stream.chunk` 未隔离回调异常；`job.stream` ack 超时未补发 `job.cancel`（`GAP-PROTO-07`）；`companion-bins.ts` 直接 `renameSync` 覆盖运行中 `.exe`，`native-daemon.ts` 常规升级跳过 `runWithTransportSwap` 排干（`GAP-SET-08`）。

### 1.2 唯一权威裁决范围与非目标
- **本契约唯一裁决（Authoritative Scope）**：
  1. `DispatchOutcome::Immediate` vs `DispatchOutcome::Deferred` 分类红线（`< 50ms` 阈值）与有界工作线程池契约；
  2. 协作取消协议（OCR `--cancel-stdin`、Embed `cancel_flag`、Sync `cancel_flag`、`retrieve.cancel` 槽位抢占、`job.cancel` 终态收口）；
  3. 优雅关闭宽限窗口对齐（后端并发 `cancel_all_jobs` vs 前端 `shutdownDaemon` 硬杀兜底）；
  4. 跨平台（Windows Job Object / macOS `kqueue` reaper / Linux 父进程保活）子进程托管与回收；
  5. 传输层退避、异常隔离与伴随二进制热替换排干（`runWithTransportSwap`）。
- **明确不裁决（Non-Goals）**：
  - 伴随仓内部模型推理与站点抓取算法；
  - 业务层错误文案与空态设计（归 [XC-2026-005](XC-2026-005-error-erp-honest-degradation.md)）。

---

## 二、外环：跨切面唯一契约与控制权仲裁矩阵（Stage 1 · 冻结）

### 2.1 共享机制 / 优先级 / 仲裁总表

| 冲突场景 / 共享触点 | 参与方 A | 参与方 B | 唯一裁决规则（优先级 / 归属权） | 违规兜底与可观测信号 |
| :--- | :--- | :--- | :--- | :--- |
| **Daemon 调度分流（`Immediate` vs `Deferred`）** | `--stdio` 主读循环（`ping` / `daemon.health` / `kernel.state` / `job.cancel` / `retrieve.cancel` / `config.*` / 快读 SQLite） | 外网 HTTP、伴随进程拉起、重 IO、超时可能 `> 50ms` 的请求（`native.fetch.{run,search,unlock,schools,diagnostics,configure}`、`native.provider.*`、`ocr/embed test-connection`、`native.trans.*`、`native.reconstruct.render`、`vault.reconcile`、`auth` on Linux `secret-tool`、`upgrade.finalize_heavy_cutover`） | **凡涉及外网、外部进程或重 IO 且耗时可能 `> 50ms` 的路由，100% 必须走 `DispatchOutcome::Deferred` 有界工作线程池**，严禁阻塞 stdin 读循环 | 压测门禁：5s 慢请求期间并发 `ping`/`job.cancel` P99 `< 50ms` |
| **单一流水线并发与幂等去重** | 插件请求自动建向量 | Daemon `trigger_post_ocr_embed` | **单一权威由 Daemon 发起**或共享 `keys:` 幂等去重键；并发命中返回结构化 `{ coalesced: true }` / `pipeline_job_conflict`，前端良性合并而非报红错 | `supervisor.rs:345-425, 2445-2513` |
| **长任务协作取消协议** | `job.cancel` / `PAPERFORGE_STOP` / `--cancel-stdin` | OCR / Embed / Sync / Fetch 子进程与作业线程 | **先协作宽限退出，超时再强杀**：OCR 先发 `cancel\n` 等 `grace_ms (3000ms)`；Embed/Sync 分篇轮询 `cancel_flag` 并如实派发 `Cancelled`（禁反向写 `Succeeded`）；超宽限后执行 `kill_pid_tree` 并**强制调用 `finalize_job` 从 `active_jobs` 移入 `recent_jobs` + 推送终态事件** | 杜绝终态僵尸滞留 `active_jobs` 永久阻塞同类任务 |
| **高频检索槽位抢占（`retrieve.cancel`）** | 新查询 / `Esc` 取消请求 | 在飞 `retrieve` / `native.embed.search` | 入口必须调用 `begin_retrieve_slot(vault)` 获取 `slot_seq`；在 `embed_bridge` 前后及 BM25 过滤循环校验 `is_retrieve_current(vault, slot_seq)`；失效立即返回 `RETRIEVE_CANCELLED` 并释放互斥锁 | 前端同步 `AbortController.abort()` + `cancelRetrieve()`，过期回包静默丢弃 |
| **优雅关闭宽限窗口对齐** | 前端 `node-transport.ts#shutdownDaemon` | 后端 `main.rs` / `supervisor.rs#cancel_all_jobs(grace_ms)` | **前端硬杀定时器必须 `>=` 后端并发取消窗口**：Rust `cancel_all_jobs(1000)` 改为先**并发广播**取消再共享同一 `1000ms` 截止时间等待；前端硬杀兜底统一上调至 `>= 2000ms`（建议 `2500ms`）；POSIX 短命强杀子进程设 `detached: true` | 避免落盘窗口被 600ms 提前截杀及 `-child.pid` 触发 `ESRCH` |
| **空闲看门狗与 `in_flight_requests`** | Daemon `--idle-timeout` 看门狗 | 在途 `Deferred` 线程与 `active_jobs` | 用 `AtomicUsize` 追踪 `in_flight_requests` 纳入空闲判定；仅当 `active_jobs == 0 && in_flight_requests == 0` 才触发退出，且退出前**必须调用 `cancel_all_jobs(1000)`** 关闭 `embed_bridge` 与 `vault_world` | 严禁看门狗裸 `std::process::exit(0)` 泄漏伴随子进程或腰斩请求 |
| **跨平台子进程托管与保活** | 短命工作子进程（`fetch` / `trans` / `ocr`） vs 常驻伴随进程（`paperforge-embed`） | Windows / macOS / Linux 内核线程 | **全 3 OS 强制 `attach_child_to_job(&child)`**（Win Job Object `KILL_ON_JOB_CLOSE` / macOS `kqueue` reaper）；**Linux 严禁将 `PR_SET_PDEATHSIG` 绑定至短命工作线程 TID**——常驻 `embed` 改由 stdin EOF + `PAPERFORGE_PARENT_PID` 保活或专用长命 spawner 派生 | Daemon 强杀后 3s 内零孤儿进程；`embed.warmup` 静置 5s 后存活 |
| **传输层退避、异常隔离与帧上限** | `execute()` / `rpc()` / `stream()` | 损坏二进制 / UI 回调抛错 / ack 超时 / 畸形帧 | **全通道统一走 `_canAttemptDaemon()` 与 `[5s, 15s, 45s]` 指数退避**；`stream.chunk` 内 `onEvent` 必须 `try/catch` 隔离；`job.stream` ack 超时必须补发 `job.cancel(stream_id)`；`--stdio` 单帧硬顶 `64 MiB` | 单条回调抛错或单帧异常绝不得拖垮共享连接 |
| **Daemon / 伴随二进制热更新排干** | `native-daemon.ts` / `companion-bins.ts` | 运行中的 `.exe` 进程句柄 | Daemon 任意版本替换均经 `runWithTransportSwap`（持有 `_swapInFlight` 屏障排干并透明重放一次）；伴随二进制使用版本化路径/延迟切换避免 Windows `EPERM`/`EBUSY` 覆写失败 | 失败记录真实诊断至 `_lastCompanionErrors` / `onDiagnostic`，不吞错 |
| **Heavy Cutover 退出后重拉宿主** | `upgrade.finalize_on_parent_exit` | Obsidian 主进程退出后 | 无论切分成功、失败或超时，**均必须尝试拉起 `relaunch_exe`** 并通过日志与 manifest 状态向用户汇报结果 | 严禁失败分支直接 `process::exit(1)` 将用户晾在桌面 |

### 2.2 全生命周期不变量（Invariants）
1. **读循环零阻塞不变量**：任何外网请求、子进程等待、`secret-tool`（须 ≤ 5s 硬超时）或重 IO 不得同步运行在 `--stdio` stdin 读线程。
2. **终态必收敛不变量**：任何已启动的作业（无论成功、部分失败、取消还是超时强杀）最终必须移出 `active_jobs`、归档 `recent_jobs` 并推送唯一终态事件（`stream.end` / `task.updated`）。
3. **进程树零孤儿 & 常驻不误杀不变量**：所有短命子进程必须挂载 Job Object / kqueue reaper；常驻 `paperforge-embed` 绝不因发起 `embed.warmup` 的短命线程退出而被 Linux `PR_SET_PDEATHSIG` 杀死。
4. **宽限期单调不变量**：`clientHardKillMs > backendParallelCancelGraceMs` 始终成立，杜绝提前截杀。
5. **全通道退避与异常隔离不变量**：`execute`/`rpc`/`stream` 共享同一退避状态机与 `_swapInFlight` 屏障；单个监听器抛错绝不终止 `stdout` 解帧循环。
6. **帧长有界不变量**：`--stdio` 上下行与 `--mcp` 双封包单帧硬上限 `64 MiB`，遇 `BrokenPipe` 立即置位退出标志而非静默循环。

### 2.3 受约束的关联 RFC 双向互链清单

| 关联 RFC ID | 角色（生产者 / 消费者 / 仲裁方） | 必须遵守的本契约条款 |
| :--- | :--- | :--- |
| `FS-2026-001A-ocr-execution-and-auto-embed` | 消费者 | OCR `--cancel-stdin`、Embed `cancel_flag`、单源去重与 `coalesced: true` |
| `FS-2026-002A-fetch-fuzzy-search-queue-and-filing` | 消费者 | `native.fetch.{run,search,schools,diagnostics,configure}` 走 `Deferred` + 有界超时 + `attach_child_to_job` |
| `FS-2026-002B-webvpn-chrome-unlock-and-status-sync` | 消费者 | `native.fetch.unlock` 强制 `Deferred`；`native.fetch.login` 非阻塞 spawn + 300ms 探活 |
| `BE-2026-004C-zotero-readonly-sync-and-easyscholar` | 消费者 | `sync` 作业响应 `cancel_flag`；EasyScholar 网络探测遵循超时与熔断预算 |
| `FS-2026-005C-credentials-keyring-and-companion-updater` | 消费者 / 生产者 | `native.provider.*` 与 `ocr/embed test-connection` 改 `Deferred`；Linux `secret-tool` ≤5s 超时；伴随更新防 Win 文件锁与常规升级排干 |
| `FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter` | 消费者 | `retrieve.cancel` 真实接入 `begin_retrieve_slot` / `is_retrieve_current`；常驻 `embed` 免疫 Linux 误杀 |
| `FS-2026-008A-vault-migration-barrier-and-rollback` | 消费者 | `upgrade.finalize_heavy_cutover` 不阻塞主循环；`finalize_on_parent_exit` 失败/超时仍必重拉 Obsidian |
| `BE-2026-009A-daemon-ipc-transport-and-route-coverage` | 核心承载方 | 维护有界线程池、`in_flight_requests` 看门狗、`cancel_all_jobs` 并发化、传输层退避/隔离、`BrokenPipe` 退出与 `64 MiB` 帧上限 |

---

## 三、中环：全仓落地与横向对齐台账（Stage 2 · 实时同步）

| # | 契约条款 / 共享基础设施 | 关键核验点 | 状态 | 源码锚点与对齐说明 |
| :-: | :--- | :--- | :-: | :--- |
| **X1** | **OCR / Embed / Sync 协作取消与单源去重** | `--cancel-stdin` 宽限退出；Embed/Sync 轮询 `cancel_flag`；`keys:` 去重返回 `coalesced: true` | `✅` | **GAP-OCR-01/05/06 / GAP-BASE-06 已清零**：`supervisor.rs:345-425, 2445-2513, 2650-2970, 3214-3315`、`sync_ops.rs:1305-1820` |
| **X2** | **Fetch 全量 `Deferred` 与有界超时** | `native.fetch.{run,search,unlock,schools,diagnostics,configure}` 全部非阻塞并接入 `run_command_with_timeout` | `✅` | **GAP-FETCH-01/05 已清零**：`main.rs:995-1121`、`tool_bridges.rs:2013-2330` |
| **X3** | **有界工作线程池 & Provider/Trans/Reconstruct/Keyring 非阻塞化** | 迁移 `native.provider.*`、`ocr/embed test-connection`、`native.trans.*`、`native.reconstruct.render`、`vault.reconcile`、`finalize_heavy_cutover` 至 `Deferred`；Linux `secret-tool` ≤5s 超时；看门狗追踪 `in_flight_requests` 且退出前调 `cancel_all_jobs` | `✅` | **GAP-SET-01/07 / GAP-PROTO-05 已清零**：`main.rs:70-141, 740-773, 1145-1365, 1543-1605`（6-worker `Deferred` 线程池 + `spawn_deferred_guarded` `IN_FLIGHT_REQUESTS` RAII guard）、`main.rs:2140-2149`（看门狗检 `IN_FLIGHT_REQUESTS > 0` 并退出前调 `cancel_all_jobs(1000)`）、`auth_ops.rs:615-755`（Linux `secret-tool` 5s 超时）；测：Rust 325/325 |
| **X4** | **`retrieve.cancel` 生产链路接入** | 在 `query_ops.rs` / `main.rs` 接入 `begin_retrieve_slot` / `is_retrieve_current` 并及时释放 `WarmEmbedProcess` | `✅` | **GAP-SEARCH-04 已清零**：`embed_bridge.rs`（`call_with_api_key_cancel` + `handle_search_cancellable`）、`query_ops.rs`（`begin_retrieve_slot`/`is_retrieve_current` 协作取消）；测：Rust 325/325 |
| **X5** | **优雅关闭对齐、`cancel_job` 防僵尸与传输层加固** | Rust `cancel_all_jobs` 并发化；前端硬杀窗口 `>= 2000ms`；POSIX `detached: true`；`cancel_job` 超时调 `finalize_job`；`rpc()` 接入退避；`stream.chunk` `try/catch`；ack 超时补发 `job.cancel`；`BrokenPipe` 退出与 `64 MiB` 上限 | `✅` | **GAP-PROTO-06/07/11/14 已清零**：`node-transport.ts:156-180, 267, 789, 854-858, 1091-1110, 1308, 1341, 1395, 1525, 1552, 1569`（`DAEMON_GRACEFUL_SHUTDOWN_TIMEOUT_MS=2500`、`shutdownDaemonAsync` `2800ms`、POSIX `detached`、`rpc()` 退避、`stream.chunk` `try/catch`、ack 超时补发 `job.cancel`、`sanitizeForwardedEnv`）、`supervisor.rs:3138-3142, 3302-3437`（先落盘中断态再发 `stream.end` + `cancel_job` 超时摘除归档 + 并行 `cancel_all_jobs`）、`main.rs:165-199, 1486-1600, 2097-2180`（64 MiB 帧上限 + `BrokenPipe` 标志）；测：Rust `supervisor::tests` 49/49（含 `gap_ocr_05`）、`wave2-client-services-closed-loop.test.ts` |
| **X6** | **Linux `PR_SET_PDEATHSIG` 保活修复 & 8 处 Job Object 补挂** | 常驻 `paperforge-embed` 脱离短命 TID 绑定；`tool_bridges.rs` 8 处 spawn 补齐 `attach_child_to_job` | `✅` | **GAP-PROTO-03 已清零**：`platform.rs:866-903`（`is_linux_main_thread()` 守卫 `PR_SET_PDEATHSIG` + `configure_persistent_worker_command`）、`main.rs:143-163, 382`（`embed.warmup` 走常驻线程 `enqueue_embed_warmup`）、`tool_bridges.rs:1107-1143, 1821-1851`（`native.trans.pdf`/`render` 改走 `run_command_with_timeout` 统一挂 `attach_child_to_job`）；测：Rust 325/325（跨平台实机 `SIGKILL` 孤儿回收另留 Inner Loop `[ ]`） |
| **X7** | **二进制热更新排干与 Heavy Finalizer 必重启宿主** | `native-daemon.ts` 常规升级接入 `runWithTransportSwap`；`companion-bins.ts` 免疫 Win 文件锁并记录诊断；`run_finalize_on_parent_exit` 失败仍重拉 Obsidian | `✅` | **`GAP-SET-08` 与 `GAP-UPG-08` 均已清零**：`companion-bins.ts:367, 856, 877, 890, 984, 1140, 1227, 1336, 1553`（`replaceFileAtomicWithRetry` + `hasRequiredBundleAssets` + 保留诊断）、`native-daemon.ts:899, 916, 952, 1166, 1205`（`envWithProxyOverride` + `getLastNativeDaemonError` + `existingPath !== null` 必调 `onReplace`）、`main.rs:1793-1823`（`run_finalize_on_parent_exit` 遇 `finalize_failure` 先记录并重拉 `relaunch_exe` 再退出 `1`）。 |

---

## 四、内环：自动化门禁与回归验收（Stage 3 · 实测回填）

| 门禁 / 回归测试 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生与双向互链校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `✅` | 已通过：`templates=5/5, rfcs=31, bidirectional_links=73, css=0-important/tail-hidden/0-self-container, i18n=0-jargon`（`9/9` preflight + `5/5` consistency 全绿） |
| Wave 1+2 Daemon 调度与取消单测 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | Wave 2 已验证：`325/325` Rust 测试通过（含 `supervisor::tests` 49/49、`gap_ocr_05`、`fetch_unlock_and_configure_dispatch_deferred_off_rpc_thread`、`finalize_on_parent_exit_validation_rejects_escapes_and_non_obsidian_exe`） |
| 队头阻塞、Linux `embed` 保活与跨平台进程树回收压测 | 按 `PF-20261229-be-mcp-skills-cli-protocol` §4.2 执行慢请求并发 `ping`/`cancel` 与 `SIGKILL` 孤儿回收实测 | `[ ]` | 待真机 Windows/macOS/Linux 环境完成 `SIGKILL` 3s 孤儿回收、5s `embed.warmup` 与并发延迟实测 |
| `node-transport` 退避/异常隔离/宽限窗口单测 | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test` | `✅` | Wave 2 已验证：`wave2-client-services-closed-loop.test.ts` + 全量 `1,467/1,467` Vitest PASS（`87 CLI / 50 RPC / 2 job` IPC 门禁 PASS；Windows `.exe` 锁替换待真机实测） |

---

## 五、迭代与仲裁演进日志（Stage 4 · Living Revision Log）

| 日期 | Revision | 类型 | 变更或裁决原因 | 受影响 RFC 范围 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建契约 | 抽离 Daemon 非阻塞调度、协作取消、优雅关闭宽限期、跨平台子进程托管及二进制热替换排干唯一权威契约 | `FS-2026-001A`, `FS-2026-002A`, `FS-2026-002B`, `BE-2026-004C`, `FS-2026-005C`, `FS-2026-006A`, `FS-2026-008A`, `BE-2026-009A` | `36ab6249` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 收口转 `verifying` | 闭环 `X3`～`X7`（含 `GAP-SET-08` 与 `GAP-UPG-08` `main.rs:1793-1823` 失败仍重拉 Obsidian）；回填 `325/325` Rust、`1,467/1,467` Vitest、`9/9` preflight、`87 CLI / 50 RPC / 2 job` IPC 门禁；保留真机跨平台压测 `[ ]` | `FS-2026-005C`, `FS-2026-006A`, `FS-2026-008A`, `BE-2026-009A` | `wave2-closure` |
