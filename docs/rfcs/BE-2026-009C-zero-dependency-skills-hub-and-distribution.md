---
rfc_id: BE-2026-009C-zero-dependency-skills-hub-and-distribution
title: "零依赖 Skills Hub 分发部署与 python3 -I 脚本契约"
type: backend
tier: T2
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - BE-2026-009B-rust-mcp-server-and-probe
contracts:
  - "AGT-011"
  - "AGT-012"
  - "AGT-013"
  - "AGT-015"
  - "CFG-012"
---

# [BE] 零依赖 Skills Hub 分发部署与 python3 -I 脚本契约 活 RFC 与闭环设计文档

> **使用说明**：本文件聚焦 `009 协议与扩展` 族中的 **零依赖 Skills Hub、Release tarball 分发校验链路、`skill sync-hub` / `skill-sync-all` 传播与 `python3 -I` 隔离脚本契约** 单一后端子系统（T2）。
> 同族 Daemon `--stdio` 传输（含 `skill-sync-all` 的 `KERNEL_ROUTES` 元数据修正）见 [BE-2026-009A-daemon-ipc-transport-and-route-coverage](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md)；MCP 工具与 `mcp-check` 状态衔接见 [BE-2026-009B-rust-mcp-server-and-probe](BE-2026-009B-rust-mcp-server-and-probe.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，架构底线见 [AGENTS.md](../../AGENTS.md)。审计基线：commit `8dc0a378`（溯源原全量规范 `docs/specs/PF-20261229-be-mcp-skills-cli-protocol.md`）。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 问题背景与核心收益
- **问题/痛点**：
  1. **发布断链**：CI 打包上传了 `paperforge-skills-<tag>.tar.gz` 与 `SHA256SUMS`，但插件与 Daemon 均无下载解压逻辑，导致脱离开发源码仓的纯 Zero-Python 用户首次 `skill sync-hub` 必败。
  2. **升级冻结与签名失真**：插件启动只要检测到 Hub `SKILL.md` 已存在即跳过 `skillSyncHub()`，升级后永久冻结在旧版；`computeSkillSyncSignature` 仅哈希 `SKILL.md` 单文件；写回的是同步前旧 `agent-installs.json` 字节计算的签名且采用非原子写盘。
  3. **错误吞没与退出码失真**：`skill-sync-all` 失败仍返 `rc=0`；`skill sync-hub` 未返回 `PFResult` 信封、吞掉 `.skill-meta.json` 写错且子同步 `errors` 非空仍返 `ok: true`。
  4. **零依赖脚本历史债务**：`pf_bootstrap.py` 忽略 `PAPERFORGE_HOME`、残留旧 `System/PaperForge` 默认值与已退役 Python `paperforge` 包 / `pointer.json` 探测逻辑（违背 ADR-024）、浅路径触发 `parents[4]` `IndexError`、错误分支 `sys.exit(0)`；`pf_deep.py` 未拦截 `zotero_key` 路径遍历、非原子覆写主笔记与 `figure-map.json`、回滚误删原 `figure-map.json`、`validate-note` 漏传 `figure_map`。
- **可量化目标**：
  - **零源码机开箱部署 100%**：无 git 仓、无 Python `paperforge` 包、自定义 `PAPERFORGE_HOME` 下，Release tarball 经 SHA-256 fail-closed 校验后原子落盘 Hub，版本升级 100% 自动刷新。
  - **同步耗时与定制保护**：`skill-sync-all`（10 个注册副本）`< 150 ms`；签名短路命中时 0 次 RPC；用户定制副本 100% 保留（`customized_preserved`）。
  - **严格零依赖**：`pf_bootstrap.py` 与 `pf_deep.py` 在 `python3 -I` 隔离模式下零第三方包可独立运行，100% 尊重 `PAPERFORGE_HOME` 与 v2 `.paperforge/` 布局。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope**：
  - 技能包与隔离脚本：`paperforge/skills/paperforge/SKILL.md`、`scripts/pf_bootstrap.py`、`scripts/pf_deep.py`。
  - 发布与下载链路：`.github/workflows/publish.yml`、`scripts/fast_prerelease.py`、`paperforge/plugin/src/services/native-daemon.ts`（tarball 拉取校验）。
  - 同步控制面与启动调度：`crates/paperforge-daemon/src/mcp.rs`（`resolve_packaged_skill_source_dir`、`is_safe_registered_skill_dir`、`atomic_replace_dir`、`sync_skill_hub_with_paths`）、`kernel_router.rs`（`skill-sync-all` 退出码）、`main.rs`（`skill-sync-all` 入口）、`paperforge/plugin/src/main.ts`（`computeSkillSyncSignature`、`skillSyncHub`/`skillSyncAll` 调度、`.skill-sync-sig.json`）。
- **Non-Goals**：
  - 不在零依赖 Skills 中引入 `pip`/`uv` 或任何第三方 Python 依赖。
  - 不修改 Daemon `--stdio` 传输、线程调度或 MCP JSON-RPC 协议层（见 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md)、[BE-2026-009B](BE-2026-009B-rust-mcp-server-and-probe.md)）。
  - 不改动 Obsidian 视图层 UI 与 CSS 令牌。
- **零 Python 与伴随仓边界（ADR-024）**：Skills 脚本仅依赖 Python stdlib 在 `python3 -I` 下作为可选脚手架运行，严禁修改 `sys.path` 导入 `paperforge` 包或探测托管 Python 运行时（残留项已登记 `GAP-PROTO-12`）。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：本 RFC 在 `related_rfcs` 仅关联同族 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md) 与 [BE-2026-009B](BE-2026-009B-rust-mcp-server-and-probe.md)；原子替换与用户 `.md` 笔记写盘保护准则遵循全仓 `XC-2026-003` 与 `XC-2026-007`，诚实错误上报遵循 `XC-2026-005`（不重复定义）。

---

## 二、外环：数据流、状态机与容错闭环设计（Stage 1 · 开工前冻结）

### 2.1 执行流水线与阶段不变量（Invariants）
```text
Entry: Release 资产 paperforge-skills-<tag>.tar.gz + SHA256SUMS / 本地开发源码树
  -> Stage 1 [下载校验与 Hub 原子更新 (skill sync-hub)]:
       - 插件下载/升级 daemon 时并行拉取 paperforge-skills-<tag>.tar.gz，强制校验 SHA256SUMS (fail-closed)
         并解压至 <PAPERFORGE_HOME>/bin/skills/paperforge (缺失时返回结构化错误 SKILL_BUNDLE_NOT_DOWNLOADED)；
       - 当 forceSync || !hubBytes || prevPluginVersion !== pluginVersion 时执行 skillSyncHub()；
       - 仅当源树摘要 != Hub 摘要时执行 atomic_replace_dir (stage -> digest 二次校验 -> rename bak -> rename dst -> 清理 bak)，
         并原子写 .skill-meta.json (写错必须上抛，返回统一 PFResult 信封)。
  -> Stage 2 [已注册 Agent 副本传播 (skill-sync-all)]:
       - 遍历 <PAPERFORGE_HOME>/agent-installs.json：失效条目剪枝；路径安全门禁 is_safe_registered_skill_dir
         (绝对路径、无 ..、叶目录名为 paperforge、非根/家目录直属层、拒绝指向 Hub 外部的软链或 Junction)；
       - 软链到 Hub 标 up_to_date；复制副本仅当 cur_digest == last_synced_digest (未定制) 时原子替换，否则保留 customized_preserved；
       - 任一 errors 非空或 ok == false 时必须返回非零退出码 rc != 0。
  -> Stage 3 [插件启动签名短路与严格成功契约]:
       - 签名输入 = pluginVersion + hub_digest (全树摘要) + 同步完成后最新 agent-installs.json SHA-256；
       - 仅满足 ok != false && hub_exists === true && 非空 hub_digest && errors.length === 0 && 5 项非负整数统计 时，
         先确保父目录存在再以 tmp + rename 原子写 <PAPERFORGE_HOME>/.skill-sync-sig.json；失败不落签名，下次启动重试。
  -> Stage 4 [隔离脚手架脚本运行 (python3 -I)]:
       - pf_bootstrap.py 与 pf_deep.py 严禁依赖非 stdlib 模块、严禁探测旧 Python paperforge 包；
       - 统一通过 os.environ.get("PAPERFORGE_HOME") or Path.home() / ".paperforge" 解析主目录，
         v2 优先探测 .paperforge (仅 legacy System/PaperForge 存在且无 .paperforge 时回退)；
       - 拦截 zotero_key 路径分隔符 / ..；写盘一律同目录 .tmp + os.replace；异常回滚保留原文件快照，错误分支 sys.exit(1)。
```

- **核心不变量**：
  1. **零覆写用户定制不变量**：绝不覆写 `cur_digest != last_synced_digest` 的用户定制副本，绝不穿透 Hub 外部软链目标。
  2. **原子替换与快照回滚不变量**：Hub/副本采用 `stage -> digest -> bak -> dst` 两段切换；`pf_deep.py` 写主笔记与 `figure-map.json` 前必保留原内容用于回滚，严禁 `unlink` 原本已存在的文件。
  3. **严格成功签名不变量**：未满足零错误契约或使用旧字节算签时严禁落盘 `.skill-sync-sig.json`。
  4. **主目录单一来源不变量**：`PAPERFORGE_HOME` 在 Rust Daemon、Obsidian 插件与零依赖脚本中唯一对齐，严禁硬编码 `~/.paperforge` 绕过隔离环境。

### 2.2 全状态 × 异常与取消恢复矩阵

| 当前状态 | 触发事件 | 目标状态 | 持久化 / 进程动作 | 恢复 / 重试策略 |
| :--- | :--- | :--- | :--- | :--- |
| `missing` / `stale` | 插件启动 / 版本升级 / 手动刷新 | `synced` 或 `retry_pending` | 下载校验 Release tarball → 原子替换 Hub → 写 `.skill-meta.json` → `skill-sync-all` 传播未定制副本 | 仅严格成功（`errors=[]`）后以最新文件字节原子写 `.skill-sync-sig.json`；失败不落签名，下次启动自动重试 |
| `syncing` | tarball 下载失败或 SHA-256 失配 | `retry_pending` | fail-closed 丢弃暂存包，保留既有本地可用 Hub | 返回 `SKILL_BUNDLE_NOT_DOWNLOADED` / 校验错误码 |
| `syncing` | 副本为 Hub 软链 / 用户已定制 | `up_to_date` / `customized_preserved` | 跳过覆写，记录统计计数 | 绝不破坏用户手工定制 |
| `syncing` | `.skill-meta.json` 写失败或子安装 `errors` 非空 | `error`（`rc != 0`） | 经 `PFResult` 上抛错误，不写 `.skill-sync-sig.json` | 下次启动或手动刷新自动续跑 |
| `syncing` | 两段替换中途失败 | `rolled_back` | `atomic_replace_dir` 自动将 `.bak` 还原回 `dst` 并清理临时目录 | 保持旧版可用 |
| `invoked` (`python3 -I`) | 缺库 / 坏配置 / 写盘中断 / 非法 `zotero_key` | `ok` (`rc=0`) 或 `error` (`rc=1`) | 仅 stdlib；原子 `.tmp` + `os.replace`；失败还原原文件快照并输出结构化 JSON + 非零退出码 | 幂等重跑零残留、零损坏笔记 |

### 2.3 存储、Schema、安全与三轴量化预算（AGENTS Design Rule 4）
- **控制面状态文件（尊重 `PAPERFORGE_HOME`，缺省 `~/.paperforge`）**：

| 文件路径 | 所有者 | 写入机制与锁 | Schema 与兼容性要求 |
| :--- | :--- | :--- | :--- |
| `<PAPERFORGE_HOME>/agent-installs.json` | `mcp-check --register` / `skill-sync-all` | `atomic_write_bytes` | `schema_version: 1`，`installs[{ skill_dir, mcp_config, vault, link_mode, last_synced_digest, updated_at }]` |
| `<PAPERFORGE_HOME>/skills/.skill-meta.json` | `sync_skill_hub_with_paths` | `atomic_write_bytes`（写错必上抛） | `schema_version: 1`，`digest`、`paperforge_version`、`source_dir`、`updated_at` |
| `<PAPERFORGE_HOME>/.skill-sync-sig.json` | 插件 `main.ts` | `mkdirSync` + tmp + rename | `{ sig: "<pluginVersion>:<hubDigest>:<agentInstallsSha256>" }` |

- **用户笔记与脚手架写盘边界**：仅 `pf_deep.py ensure-scaffold` 在用户显式触发精读时追加/更新精读区块，写前保留原快照，原子写盘，绝不破坏手写正文。
- **外网治理**：仅 GitHub Release / 镜像站拉取 `paperforge-skills-<tag>.tar.gz` 与 `SHA256SUMS` 涉及外网；强制 TTL 缓存去重、体积硬顶、SHA-256 强制校验 fail-closed、失败保留现有可用版本。
- **安全门禁**：`is_safe_registered_skill_dir` 拦截相对路径、`..`、非 `paperforge` 叶目录、文件系统根/家目录直属路径、以及指向 Hub 外部的软链或 Junction；`pf_deep.py` 拦截 `zotero_key` 路径遍历。
- **三轴预算**：
  - 磁盘：Skill Hub 整树 `< 2 MB`；`atomic_replace_dir` 完成后立即清理 `.bak` 与 `.stage`。
  - 内存：单文件哈希/解压流式处理，无常驻守护占用。
  - 耗时：`skill-sync-all`（10 个注册副本）`< 150 ms`；签名短路命中 0 次 RPC。

---

## 三、中环：后端闭环实时落地台账（Stage 2 · 实时同步）

### 3.1 六维闭环审计总表

| # | 后端闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **核心流水线与不变量** | Release tarball 下载消费、版本升级自动刷新、全树摘要短路 | `[ ]` | **已达成**：`.github/workflows/publish.yml:312,363,408,484` 与 `scripts/fast_prerelease.py:174` 已打包发布 tarball 与 `SHA256SUMS`。<br>**未闭环**：`GAP-PROTO-01`（无下载解压端）、`GAP-PROTO-02`（已有 Hub 升级永不刷新、仅哈希 `SKILL.md`）。 |
| **2** | **错误码与结构化协议** | `PFResult` 统一信封、错误分支非零退出码 | `[ ]` | **未闭环**：`GAP-PROTO-11`（`skill-sync-all` 硬编码 `rc=0`；`skill sync-hub` 裸 JSON 且吞写错与子错误）、`GAP-PROTO-12`（`pf_bootstrap.py:336,342,358` 错误分支 `sys.exit(0)`）。 |
| **3** | **原子持久化与回滚安全** | `atomic_replace_dir`、`.skill-sync-sig.json` 与 `pf_deep.py` 原子写盘/回滚 | `[ ]` | **已达成**：`mcp.rs:833-868` `atomic_replace_dir` 两段切换回滚。<br>**未闭环**：`GAP-PROTO-02`（`main.ts:244` 非原子写签名且未建目录）、`GAP-PROTO-11`（`mcp.rs:1089` `.skill-meta.json` 吞写错）、`GAP-PROTO-12`（`pf_deep.py:1816,1849` 非原子写盘、`1872-1875` 回滚误删原文件）。 |
| **4** | **隔离脚本零依赖契约** | `python3 -I` 独立运行、零 ADR-024 残留、`PAPERFORGE_HOME` 与 v2 `.paperforge` 默认布局 | `[ ]` | **已达成**：`pf_deep.py --help` 与 `pf_bootstrap.py --help` 隔离冒烟通过。<br>**未闭环**：`GAP-PROTO-12`（忽略 `PAPERFORGE_HOME`、默认 `System/PaperForge`、`parents[4]` 越界、残留旧 Python 包探测、`validate-note` 漏传 `figure_map`）。 |
| **5** | **安全、外网与三轴预算** | SHA-256 强制校验、路径逃逸拦截、Hub `< 2 MB`、传播 `< 150 ms` | `[ ]` | **已达成**：`mcp.rs:777-812` `is_safe_registered_skill_dir` 拦截路径逃逸与外部软链。<br>**未闭环**：`GAP-PROTO-01`（缺下载与 SHA-256 校验消费端）、`GAP-PROTO-12`（`pf_deep.py:1782` 未拦截 `zotero_key` 路径遍历）。 |
| **6** | **横向兄弟模块对齐** | `SKILL.md` 工具表与 `mcp.rs`、`skill-sync-all` 与 `KERNEL_ROUTES` | `[ ]` | **已达成**：`SKILL.md:33-42` 与 `mcp.rs:1872-2239` 16 工具清单对齐。<br>**未闭环**：联动 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md) 修正 `kernel_router.rs:271` `requires_vault = false` 与 `paperforge-client.ts:7554` 登记。 |

### 3.2 开环缺陷清单（本 RFC 归属）

- `[ ]` **`GAP-PROTO-01`（P0 · Skill Hub 发布资产无消费端，纯 Zero-Python 装机 `skill sync-hub` 必败）**
  - **源码锚点**：`.github/workflows/publish.yml:312,363,408,484`、`scripts/fast_prerelease.py:174`、`crates/paperforge-daemon/src/mcp.rs:626-674`（`resolve_packaged_skill_source_dir` 仅找环境变量、daemon 旁或源码仓）、`paperforge/plugin/src/client/node-transport.ts:762`（daemon `cwd` 设为 `os.tmpdir()`）。
  - **修复**：在 `native-daemon.ts` 下载/升级 daemon 时并行拉取 `paperforge-skills-<tag>.tar.gz`，强制校验 `SHA256SUMS` 解压至 `<PAPERFORGE_HOME>/bin/skills/paperforge`（或直写 Hub + `.skill-meta.json`）；缺失返回 `SKILL_BUNDLE_NOT_DOWNLOADED`。

- `[ ]` **`GAP-PROTO-02`（P0 · 插件升级永不刷新既有 Skill Hub + 签名漏算脚本与子目录 + 写回同步前旧签名）**
  - **源码锚点**：`paperforge/plugin/src/main.ts:3224-3231`（`!hubBytes` 条件冻结升级刷新，且 `agentBytes == null` 跳过同步）、`paperforge/plugin/src/main.ts:154-166`（`computeSkillSyncSignature` 仅哈希 `SKILL.md`）、`paperforge/plugin/src/main.ts:3207-3251`（写入同步前旧 `agentBytes` 签名）、`main.ts:244`（非原子 `fs.writeFileSync` 且未 `mkdirSync(pfHome, { recursive: true })`）。
  - **修复**：`forceSync || !hubBytes || prevPluginVersion !== pluginVersion` 时先调 `skillSyncHub()`；签名改为 `pluginVersion + hub_digest + 同步后重读 agent-installs.json SHA-256`，以 tmp + rename 原子落盘 `.skill-sync-sig.json`。

- `[ ]` **`GAP-PROTO-11`（P1 · Skills 同步子项：`skill-sync-all` / `skill sync-hub` 失败仍返 `rc=0` / `ok:true`）**
  - **源码锚点**：`crates/paperforge-daemon/src/kernel_router.rs:740-743, 836-839` 与 `main.rs:1608-1612`（硬编码 `rc = 0`）；`crates/paperforge-daemon/src/mcp.rs:1089-1112`（`sync_skill_hub_with_paths` 裸 JSON、`mcp.rs:1089` `.skill-meta.json` `let _ =` 吞写错、子安装 `errors` 非空仍返 `(0, {"ok": true})`）。Daemon `cancel_job` 子项归属 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md)。
  - **修复**：`skill-sync-all` 在 `ok == false` 或 `!errors.is_empty()` 时返回非零退出码；`skill sync-hub` 统一返回 `PFResult` 信封并暴露写盘与子同步错误。

- `[ ]` **`GAP-PROTO-12`（P1 · 零依赖 Skills 脚本违反 `PAPERFORGE_HOME` / v2 `.paperforge` 默认布局 / 原子写盘 / ADR-024 契约）**
  - **源码锚点**：
    1. `paperforge/skills/paperforge/scripts/pf_bootstrap.py:124, 286`（忽略 `PAPERFORGE_HOME`）。
    2. `pf_bootstrap.py:255-261`、`pf_deep.py:21-29, 116-136`（`pf_deep.py:134` 仅在无 `paperforge.json` 时检查 `.paperforge`），默认解析旧 `System/PaperForge`。
    3. `pf_bootstrap.py:40-42`（`parents[4]` 浅路径 `IndexError`）、`pf_bootstrap.py:51-56,174-219,498-516`（ADR-024 残留旧 Python 包与 `pointer.json` 探测）、`pf_bootstrap.py:336, 342, 358`（错误分支 `sys.exit(0)`）。
    4. `pf_deep.py:1782`（未拦截 `zotero_key` 路径分隔符 / `..`）、`pf_deep.py:1816, 1849`（非原子 `write_text` 写主笔记与 `figure-map.json`）、`:1872-1875`（回滚误 `unlink` 原有 `figure-map.json`）、`:2076`（`validate-note` 漏传 `figure_map` 导致表号退化 `"?"`）。
  - **修复**：统一优先读 `PAPERFORGE_HOME` 与 v2 `.paperforge/` 布局；移除 `parents[4]` 与旧 Python 探测，错误分支改为 `sys.exit(1)`；`pf_deep.py` 补 `zotero_key` 校验、tmp + `os.replace` 原子写盘、原文件快照回滚与 `figure_map` 透传。

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| Skills 隔离脚本冒烟 | `python3 -I paperforge/skills/paperforge/scripts/pf_deep.py --help && python3 -I paperforge/skills/paperforge/scripts/pf_bootstrap.py --help` | `✅` | 两者均在 `python3 -I` 隔离模式下零外部依赖成功退出 `rc=0`（基线 `8dc0a378`） |
| 综合静态预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待完成 `GAP-PROTO-01/02/11/12` 修复后全量执行 |
| Rust Clippy & Daemon 测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待补齐 `skill-sync-all` 非零退出码、`skill sync-hub` `PFResult` 与 `.skill-meta.json` 写错上抛单测后签收 |
| 插件单测与类型检查 | `npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[ ]` | 待补齐 `skillSync` 升级自动刷新、全树签名与原子写签名测试后签收 |
| 真实 E2E 集成测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待在隔离临时库运行全链路校验 |

- **零源码机演练与真机待确认项**：
  - 全新零源码机端到端演练：无 git 仓、无 Python `paperforge` 包、自定义 `PAPERFORGE_HOME` 下验证 `paperforge-skills-<tag>.tar.gz` 下载、SHA-256 校验、`skill sync-hub`、版本升级自动刷新、`skill-sync-all` 定制保留与 `python3 -I` 实库运行（含 `validate-note --tables`）。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 拆分立项（原子化活 RFC） | 从原全量规范 `PF-20261229-be-mcp-skills-cli-protocol` 拆出独立零依赖 Skills Hub 与分发部署 RFC | 归属 `GAP-PROTO-01`、`GAP-PROTO-02`、`GAP-PROTO-11`（Skills 同步子项）、`GAP-PROTO-12`，保留全部源码与发布脚本行号锚点 | 已登记 `python3 -I` 冒烟基线与零源码机端到端验收清单 | `8dc0a378`（`pending-closure`） |
