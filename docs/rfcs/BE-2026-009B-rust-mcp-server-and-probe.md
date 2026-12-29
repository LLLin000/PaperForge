---
rfc_id: BE-2026-009B-rust-mcp-server-and-probe
title: "Rust 原生 MCP 服务器、会话在线态与 mcp-check 探针"
type: backend
tier: T2
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - XC-2026-005-error-erp-honest-degradation
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - BE-2026-009C-zero-dependency-skills-hub-and-distribution
contracts:
  - "AGT-001"
  - "AGT-002"
  - "AGT-003"
  - "AGT-006"
  - "AGT-007"
  - "AGT-008"
  - "AGT-009"
  - "AGT-010"
  - "AGT-012"
  - "AGT-013"
  - "AGT-015"
---

# [BE] Rust 原生 MCP 服务器、会话在线态与 mcp-check 探针 活 RFC 与闭环设计文档

> **使用说明**：本文件聚焦 `009 协议与扩展` 族中的 **Rust 原生 MCP 服务器（`--mcp`）、`McpSessionTracker` 会话追踪、跨平台配置安装与 `mcp-check --probe-mcp` 自检探针** 单一后端子系统（T2）。
> 跨模块禁假绿探针、诚实降级与结构化错误契约直接引用 [XC-2026-005-error-erp-honest-degradation](XC-2026-005-error-erp-honest-degradation.md)，**不重复定义**。Daemon `--stdio` 传输与 Skills Hub 分发分别见 [BE-2026-009A-daemon-ipc-transport-and-route-coverage](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md) 与 [BE-2026-009C-zero-dependency-skills-hub-and-distribution](BE-2026-009C-zero-dependency-skills-hub-and-distribution.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，架构底线见 [AGENTS.md](../../AGENTS.md)。审计基线：commit `8dc0a378`（溯源原全量规范 `docs/specs/PF-20261229-be-mcp-skills-cli-protocol.md`）。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 问题背景与核心收益
- **问题/痛点**：
  1. **MCP 解帧与工具契约缺陷**：单条畸形 JSON-RPC 帧或超限帧静默杀死整个 MCP 服务进程且不回 `-32700`；NDJSON 模式无 64 MiB 单帧上限；独立 MCP 进程看不到插件常驻 Daemon 的活跃作业；`paperforge_paper_context` 描述与实现不符（缺 annotations 与 memory card）；`annotations list` 漏 `--` 存在参数注入面；`retrieve` 遇 `-` 开头查询跳过混合向量检索；`reconcile` 忽略 `paper_keys`。
  2. **自检假阳性与多平台配置失配**：`mcp-check --probe-mcp` 在未配置时回落进程内自测并置 `mcp_handshake_ok: Some(true)`，误导 `agent-onboarding`；与 MCP-First 策略冲突（缺 Skill 强判 `needs_install`）；`agent-installs.json` 未按 `vault` / `platform` 过滤；Codex 等 TOML 平台误写 JSON `.mcp.json`；探针 `child.wait()` 无超时。
  3. **协议协商与空闲保活瑕疵**：高版本客户端握手被向旧降级至 `2024-11-05`；`ping` / `resources/read` / `prompts/get` 不续期 `last_seen_unix` 导致空闲会话误判掉线；缺 `method` 返回 `-32601` 而非 `-32600`；部分工具缺 Schema 边界校验。
- **可量化目标**：
  - **协议合标与健壮性**：双封包（NDJSON + LSP `Content-Length`）共享 `64 MiB` 单帧硬顶；畸形帧回 `-32700` 且进程存活；16 工具 / 4 资源 / 3 Prompt Schema 与实现 100% 一致。
  - **边界隔离 100%**：`--vault` 锁定场景跨库访问 100% fail-closed；写工具 100% 检查 `active_exclusive_barrier`；用户输入参数 100% 校验无 NUL 且带 `--` 分隔符。
  - **自检真实性 100%**：未配置场景 `mcp_handshake_ok` 必为 `Some(false)`（严禁假绿，遵守 `XC-2026-005`）；探针子进程关闭等待超时 `<= 1 s`。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope**：
  - `crates/paperforge-daemon/src/mcp.rs`（双封包服务端、`McpSessionTracker`、16 工具/4 资源/3 Prompt、`handle_mcp_install`、`handle_agent_onboarding`、`probe_configured_mcp_binary`、`validate_meta_binary_for_reexec`）。
  - 下游衔接核查：`crates/paperforge-daemon/src/brief.rs`（`brief.rs:1150`）、`crates/paperforge-daemon/src/board_ops.rs`。
- **Non-Goals**：
  - 不覆盖 `--stdio` 双工通道、线程池与 `tool_bridges.rs` 回收（见 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md)）。
  - 不覆盖 Release Skills tarball 分发、`skill sync-hub` / `skill-sync-all` 与 `python3 -I` 脚本（见 [BE-2026-009C](BE-2026-009C-zero-dependency-skills-hub-and-distribution.md)）。
  - 不改动前端设置页 UI 布局与 CSS 令牌。
- **零 Python 与伴随仓边界（ADR-024）**：16 个 MCP 工具全部走 Zero-Python Rust 原生实现，不依赖 Python 运行时或已退役 `index` 路径；伴随引擎缺失时通过结构化错误返回。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-005-error-erp-honest-degradation](XC-2026-005-error-erp-honest-degradation.md)：规范禁假绿探针（`mcp-check --probe-mcp` 与 `self_test_ok` 分离）、结构化错误码与诚实降级。
  - 正文对齐原则：状态文件锁与原子写盘遵循 `XC-2026-003`；退出清理与后台作业取消遵循 `XC-2026-004`；跨进程 `--stdio` 共享帧上限对齐 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md)。

---

## 二、外环：数据流、状态机与容错闭环设计（Stage 1 · 开工前冻结）

### 2.1 执行流水线与阶段不变量（Invariants）
```text
Entry: paperforge-daemon --mcp [--vault <VAULT>]
  -> Stage 0 [稳定入口转发]:
       - 若经 <PAPERFORGE_HOME>/bin/paperforge-daemon 稳定入口启动，校验 .daemon-meta.json
         (版本号 >= 当前版 + 路径受限于 managed bin dir + SHA-256 精确匹配)；
       - 满足条件则设置 PAPERFORGE_DAEMON_NO_REEXEC=1 透明转交最新二进制；失败 fail-closed 回退自身。
  -> Stage 1 [双封包读帧与协议校验]:
       - 自动识别 Content-Length: N\r\n\r\n<body> (LSP) 与单行 NDJSON；双封包共享 64 MiB 单帧硬顶 (BufRead::take(MAX_MCP_MESSAGE_BYTES + 1))；
       - 畸形 JSON / 非法头 / 超限帧回复 JSON-RPC 2.0 -32700 Parse error (缺 method 回 -32600) 并保持主循环存活；
       - 仅 stdin EOF 或 stdout BrokenPipe 时退出。
  -> Stage 2 [会话与权限边界]:
       - initialize: 未知高版本协商至服务端支持最新版 2025-03-26 (严禁向旧降级)，注入 instructions，
         注册 McpSessionTracker 至 <PAPERFORGE_HOME>/state/agent-sessions.json 并递增 .state-seq.json；
       - ping / tools/call / resources/read / prompts/get 均刷新 last_seen_unix；
       - resolve_tool_vault: 锁定 --vault 时严禁跨库访问 (fail-closed)；写工具强制检查 active_exclusive_barrier (含读取 .daemon-state.json)。
  -> Stage 3 [16 工具 / 4 资源 / 3 Prompt 执行]:
       - 全 Zero-Python Rust 实现；argv 拼接对用户输入执行 validate_no_nul 并加 -- 分隔符；
       - 参数枚举、页码与数组上限 100% 与 mcp_tools_list() JSON Schema 一致；
       - paperforge_job(status) 合并读取 .daemon-state.json 外部活跃作业；cancel 对外部作业给出明确跨进程提示或走跨进程取消信号。
  -> Terminal:
       - 工具业务失败返回 {"content": [...], "isError": true}；未知工具/资源/Prompt 回 -32602；未知方法回 -32601；catch_unwind 回 -32603；
       - 退出时 McpSessionTracker::close() 摘除活跃会话、写入 historical_clients (截断 20)、递增 agent.disconnected 序号并清理本进程后台作业。
```

- **核心不变量**：
  1. **协议保活不变量**：任何单条畸形/超限/非法/panic 帧均不得杀死 MCP 主循环。
  2. **越界与注入零容忍不变量**：锁定 `--vault` 绝不读写他库；自由输入透传 CLI 必带 `--` 与无 NUL 校验。
  3. **探针诚实不变量（`XC-2026-005`）**：未配置 MCP 时 `mcp_handshake_ok` 必为 `Some(false)`，仅以独立 `self_test_ok` 表示进程内自检结果。
  4. **配置非破坏性不变量**：`handle_mcp_install` 仅合并 `paperforge` 键，损坏 JSON 或非 JSON 平台（Codex TOML）严禁覆写破坏用户其他 MCP 服务。

### 2.2 全状态 × 异常与取消恢复矩阵

| 当前状态 | 触发事件 | 目标状态 | 持久化 / 进程动作 | 恢复 / 重试策略 |
| :--- | :--- | :--- | :--- | :--- |
| `starting` | 稳定入口 `.daemon-meta.json` 校验失败/缺失 | `serving`（当前版） | `validate_meta_binary_for_reexec` fail-closed 回退执行当前二进制 | Agent MCP 配置无需重写即可降级存活 |
| `serving` | 畸形 JSON / 非法头 / 超 64 MiB 帧 | `serving`（保活） | 回 JSON-RPC `-32700` 并记录错误 | 继续读下一帧，不退出进程 |
| `serving` | 缺 `method` / 未知方法 / 未知工具 / handler panic | `serving`（保活） | 分别回 `-32600` / `-32601` / `-32602` / `-32603`（`catch_unwind`）；工具业务错误回 `isError: true` | 保持会话存活 |
| `serving` | 收到 `stdin EOF` / `stdout BrokenPipe` | `closed` | `McpSessionTracker::close()` + 清理本进程后台作业 + 更新 `.state-seq.json` | 由宿主 Agent 按需重拉 |
| `active` | 连续 `ping` / `resources/read` / `prompts/get` / `tools/call` | `active` | 刷新 `agent-sessions.json` 中 `last_seen_unix` | 仅当 PID 已死或超 `SESSION_STALE_SECS`（300s）无任何帧时摘除 |
| `probing` | `mcp-check --probe-mcp` 未配置或路径错误 | `not_configured` | `mcp_handshake_ok: Some(false)`；可选 `self_test_ok: Some(true)` | 如实返回错误与引导（MCP-First，Skill 状态独立字段 `skill_status`） |
| `probing` | 被测二进制未随 `stdin EOF` 退出 | `probe_timeout` | `child.wait()` 1s 超时后调用 `kill_process_tree` | 防止自检永久挂死 |

### 2.3 存储、Schema、安全与三轴量化预算（AGENTS Design Rule 4）
- **关键控制面状态文件（尊重 `PAPERFORGE_HOME`，缺省 `~/.paperforge`）**：

| 文件路径 | 所有者 | 写入机制与锁 | Schema 与兼容性要求 |
| :--- | :--- | :--- | :--- |
| `<PAPERFORGE_HOME>/bin/.daemon-meta.json` | 插件下载器 / Daemon | 原子写盘 | `{ tag, sha256 (64-hex), binaryPath }`；校验版本 `>= PF_VERSION`、目录受限与 SHA-256 |
| `<PAPERFORGE_HOME>/state/agent-sessions.json` | `McpSessionTracker` | `.lock` 顾问锁 + `atomic_write_bytes` | `schema_version: 1`，`active_sessions[]`、`historical_clients[]`（截断 20 条）、`updated_at` |
| `<VAULT>/.paperforge/indexes/.state-seq.json` | `mcp.rs` / 写模块 | `.state-seq.json.lock` + `atomic_write_bytes` | 单调递增 `seq` + `reason` + 去重 `changed_keys`（最多 50 个） |
| `<VAULT>/.paperforge/indexes/.daemon-state.json` | 只读消费（`supervisor.rs` 写入） | 只读合并 | 读取外部插件 Daemon 的 `active_jobs` 与 `exclusive_barrier` |
| Vault / 全局 MCP 配置（`.mcp.json` / `.cursor/mcp.json` / `opencode.json` / Codex TOML） | `handle_mcp_install` | 非破坏性合并 + `atomic_write_bytes` | 仅读写 `paperforge` 键；JSON 损坏 fail-closed；TOML 平台不误写 JSON |

- **SQLite 只读查询**：遵循 `paperforge.db` schema v7（`papers`、`body_units`、`object_units`、`ocr_catalog`、`meta`、`org_folders`、`org_memberships`），`busy_timeout=5000` + WAL。
- **三轴预算**：
  - 磁盘：状态文件 `< 512 KB`（`historical_clients` 截断 20、`changed_keys` 截断 50）。
  - 内存：单帧硬顶 `64 MiB`；Daemon/MCP 服务空闲 `<= 10 MB` RSS、活跃 `<= 60 MB`。
  - 耗时：`agent-sessions` / `ping` `< 5 ms`；零外网调用；探针退出等待上限 `1 s`。
- **安全边界**：`shell: false`；`--vault` 锁定 fail-closed；写工具（`paperforge_annotate_batch`、`paperforge_annotations`、`paperforge_memory_refine`、`paperforge_log_write`、`paperforge_deep_read`、`paperforge_job`）强制检查 `active_exclusive_barrier`。

---

## 三、中环：后端闭环实时落地台账（Stage 2 · 实时同步）

### 3.1 六维闭环审计总表

| # | 后端闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **核心流水线与不变量** | 16 工具/资源/Prompt 一致、双封包读帧、稳定入口转发 | `[x]` | `mcp.rs:1872-2239` 16 工具与 `SKILL.md:33-42` 对齐；`mcp.rs:280-369` `validate_meta_binary_for_reexec`；`mcp.rs:5066-5106,5139-5169` 64 MiB 有界 NDJSON 读帧与 `-32700` 保活循环；`mcp.rs:5352-5376` `build_paper_context_native` 加载 `annotations` + `memory_card`；`mcp.rs:4654-4665` `reconcile` apply 透传 `paper_keys`。 |
| **2** | **错误码与结构化协议** | JSON-RPC 2.0 规范（`-32700`/`-32600`/`-32601`/`-32602`/`-32603`）、协议协商、Schema 校验 | `[x]` | `mcp.rs:4777-4850` `catch_unwind`；`mcp.rs:5139-5169` `-32700` Parse error 保活；`mcp.rs:4958-4960` 缺 `method` 回 `-32600`；`mcp.rs:4965-4972` 协议版本协商保留 `2025-03-26`；`mcp.rs:3554-3572,4017-4019` 补齐 `pull`（`author`/`lens`/`page>=1`）与 `annotate_batch`（`maxItems=25`）校验。 |
| **3** | **原子持久化与锁安全** | 会话锁、序号锁、MCP 配置非破坏合并 | `[x]` | `mcp.rs:107-146` `.state-seq.json` 与 `mcp.rs:2498-2603` `agent-sessions.json` 顾问锁 + `atomic_write_bytes`；`mcp.rs:468-484` `handle_mcp_install` 拒绝向 `codex` 误写 JSON `.mcp.json` 并返回 `toml_snippet`；`mcp.rs:3049-3054,3989,4108,4232,4272,4470,4726` 写工具统一读 `.daemon-state.json` 校验 `active_exclusive_barrier`。 |
| **4** | **调度、探针与保活** | 空闲会话续期、探针退出超时、跨进程屏障与诚实探针 | `[x]` | `mcp.rs:4986-5025` `ping`/`tools/list`/`resources/*`/`prompts/*` 全量续期 TTL；`mcp.rs:1658-1686` `probe_configured_mcp_binary` 增加 1s `wait_reap` 超时；`mcp.rs:1803-1844` 未配置 `mcp-check --probe-mcp` 如实返回 `mcp_handshake_ok: false` 并与 `self_test_ok` 分离。 |
| **5** | **安全、边界与三轴预算** | `--vault` 锁定、防 `--` 参数注入、64 MiB 单帧硬顶 | `[x]` | `mcp.rs:2856-2895` 锁定 `--vault` 跨库拒绝；`mcp.rs:5066-5106` 与 `Content-Length` 统一共享 64 MiB 硬顶；`mcp.rs:4124` `annotations list`（`key` 前）与 `mcp.rs:3845-3867` `paperforge_retrieve`（`query` 前）补齐 `--` 分隔符。 |
| **6** | **横向兄弟模块对齐** | `brief.rs` / `board_ops.rs` / `agent-onboarding` 与 `mcp-check` 状态判据 | `[x]` | `mcp.rs:1740-1792` `agent-installs.json` 按 `vault` + `platform` 过滤；`mcp.rs:1892-1931` MCP-First 独立 `skill_status` 字段；与 `brief.rs:1150` / `board_ops.rs` 对齐。 |

### 3.2 开环缺陷清单（本 RFC 归属）

- `[x]` **`GAP-PROTO-09`（P1 · MCP 解帧缺陷 + 跨进程作业屏障 + 工具实现与参数分隔符缺口）**
  - **已闭环（Wave 2）**：
    1. `crates/paperforge-daemon/src/mcp.rs:5139-5169`：`-32700` Parse error 返回后保持主循环存活。
    2. `mcp.rs:5066-5106`：NDJSON 读帧统一启用 64 MiB 硬顶（与 `--stdio` [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md) 对齐）。
    3. `mcp.rs:3049-3054`：写工具经 `active_exclusive_barrier` 读取 `.daemon-state.json` 跨进程屏障（多进程活跃作业联调复核保留在 §4 `ci_real_e2e.py`）。
    4. `mcp.rs:5352-5376`：`build_paper_context_native` 加载 `annotations` 与 `memory_card`。
    5. `mcp.rs:4124`（`annotations list`）与 `mcp.rs:3845-3867`（`paperforge_retrieve`）补齐 `--` 参数分隔符；`mcp.rs:4654-4665` `reconcile` apply 透传 `paper_keys`。
  - **验证**：全量 Rust `325/325` 单测 PASS。

- `[x]` **`GAP-PROTO-10`（P1 · `mcp-check --probe-mcp` 未配置假阳性 + 与 `agent-onboarding` 判据冲突 + 多平台配置误写 `.mcp.json` + 探针 `child.wait()` 无超时）**
  - **已闭环（Wave 2）**：
    1. `mcp.rs:1803-1844`：未配置 `mcp-check --probe-mcp` 返回 `mcp_handshake_ok: false` 并独立暴露 `self_test_ok`。
    2. `mcp.rs:1892-1931`：对齐 MCP-First，新增独立 `skill_status` 字段。
    3. `mcp.rs:1740-1792`：`agent-installs.json` 按 `vault` + `platform` 精确过滤。
    4. `mcp.rs:468-484`：`handle_mcp_install` 拒绝向 `codex` 写 JSON `.mcp.json` 并返回 `toml_snippet`。
    5. `mcp.rs:1658-1686`：`probe_configured_mcp_binary` 增设 1s `wait_reap` 超时。
  - **验证**：全量 Rust `325/325` 单测 PASS（四类真实 Agent 宿主联调保留在 §4）。

- `[x]` **`GAP-PROTO-13`（P2 · MCP 协议协商向旧降级、空闲会话 `ping` 不续期及入参校验缺口）**
  - **已闭环（Wave 2）**：
    1. `mcp.rs:4965-4972`：未知高版本协商保留 `2025-03-26`，不再向旧降级。
    2. `mcp.rs:4986-5025`：`ping` / `tools/list` / `resources/*` / `prompts/*` 均续期会话 TTL。
    3. `mcp.rs:4958-4960` 缺 `method` 回 `-32600`；`mcp.rs:3554-3572` `paperforge_pull` 校验 `author`/`lens`/`page>=1`；`mcp.rs:4017-4019` `paperforge_annotate_batch` 校验 `maxItems=25`。
  - **验证**：全量 Rust `325/325` 单测 PASS。

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待四组 RFC 同步收敛后执行全仓预检 |
| Rust 全量 Daemon 单测 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | Wave 2 收口实测 **325/325 PASS**（覆盖 `mcp::tests` `-32700` / 64 MiB / `-32600` / `2025-03-26` / TTL 续期 / `mcp_handshake_ok: false` / 1s 探针超时 / Codex TOML 拒写 JSON） |
| IPC 静态路由覆盖门禁 | `node scripts/check_ipc_route_coverage.mjs` | `✅` | `[PASS] Static TS AST IPC route coverage: 87 CLI routes, 50 RPC ops, 2 job kinds — 100% registered.` |
| 真实 E2E 集成测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待隔离临时库复核跨进程 `.daemon-state.json` 作业视图与 `--vault` 锁定 fail-closed |

- **混沌压测与真机待确认项**：
  - `[ ]` 64 MiB 单帧与畸形帧混沌测试：向 `--mcp`（NDJSON 与 `Content-Length` 双模式）注入超 64 MiB 单行、截断 JSON、非法头后紧跟 `ping`，断言不崩溃、回 `-32700` 且 `ping` 正常应答。
  - `[ ]` 真实宿主联调：Claude Code、Cursor、OpenCode、Codex（TOML）四类真实 Agent 宿主在跨项目全局 MCP 模式下的握手、重连与配置文件非破坏性合并验收（`AGT-012`）。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 拆分立项（原子化活 RFC） | 从原全量规范 `PF-20261229-be-mcp-skills-cli-protocol` 拆出独立 Rust MCP 服务器与探针 RFC | 归属 `GAP-PROTO-09`（MCP 侧全部子项）、`GAP-PROTO-10`、`GAP-PROTO-13`，诚实探针与禁假绿契约外链至 `XC-2026-005` | 已登记 64 MiB 混沌测试、探针假阳性清零与四宿主验收清单 | `8dc0a378`（`pending-closure`） |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环同步（转 `verifying`） | 关闭全部 3 项归属缺陷（`GAP-PROTO-09/10/13`）并升级状态至 `verifying` | 补齐 `-32700` 保活与 64 MiB NDJSON 限长、`paper_context` `annotations`/`memory_card`、`--` 参数分隔符、`reconcile` `paper_keys`、未配置 `mcp_handshake_ok: false`、MCP-First `skill_status`、Codex TOML `toml_snippet`、1s 探针超时、`-32600`/`2025-03-26`/TTL 续期与 Schema 校验 | Rust **325/325** & IPC **87 CLI / 50 RPC / 2 job** PASS；四宿主真实联调与 64 MiB 实时注入压测保持待签收 | `wave2-verifying` |
