# PaperForge 全平台零 Python 安装与热更新架构（`v2.1.14`）

> **定位**：面向维护者与工程演进的安装、二进制分发与跨设备协同升级架构说明。  
> **适用范围**：Obsidian 桌面端全平台（**Windows x64/ARM64、macOS Apple Silicon/Intel、Linux x64/ARM64**；`isDesktopOnly: true`）。  
> **当前版本基线**：`v2.1.14`（**ADR-024 Zero-Python Rust Core**；历史 `uv` / `python-build-standalone` / `.whl` 托管方案已于 `v2.1.11` 彻底退役）。

---

## 1. 核心架构概览（Zero-Python Rust Core）

PaperForge 彻底移除了端侧 Python 运行时、`uv` 引导器与 `.whl` 安装链，收敛为 **“Thin-Client 插件 + 原生 Rust 守护内核 + 4 个按需托管的伴生 Rust 二进制 + 零依赖离线 Skills 包”** 四层架构：

```mermaid
flowchart TB
  subgraph Vault["Obsidian Vault（随 Sync / Git / 网盘跨设备同步）"]
    L1["L1 前端插件<br/>.obsidian/plugins/paperforge/<br/>main.js + styles.css + manifest.json<br/>(paperforge/plugin/package.json 声明 minEngineVersion)"]
    L4["L4 协同资产<br/>.agents/skills/paperforge/ + paperforge.json"]
    L5["L5 隐藏数据面<br/>.paperforge/indexes/paperforge.db + embed.db<br/>.paperforge/ocr/<KEY>/ (Tier-0 缓存) + trash/"]
  end

  subgraph LocalOS["本机 ~/.paperforge/（按 OS/Arch 隔离，严禁进 Vault）"]
    BIN["~/.paperforge/bin/<br/>paperforge-daemon + .daemon-meta.json<br/>paperforge-ocr-rs v0.2.2<br/>paperforge-trans v0.4.4<br/>paperforge-fetch v0.1.7<br/>paperforge-embed v0.2.0"]
    MOD["~/.paperforge/models/<br/>potion-multilingual-128M (ONNX) + 重排器"]
    SKL["~/.paperforge/skills/paperforge/<br/>由 paperforge-skills-<tag>.tar.gz 校验解压"]
  end

  L1 -- "JSON-RPC + Duplex NDJSON (--stdio)" --> BIN
  L1 -- "SHA-256 校验 + replaceFileAtomicWithRetry" --> BIN
  L1 -- "ensureSkillsBundleDownloaded" --> SKL
  BIN -- "只读快照 / ACID 写入" --> L5
  BIN -- "本地 ONNX 推理" --> MOD
  SKL -- "skill sync-hub / skill-sync-all" --> L4
```

### 组件分层与跨设备边界

| 层级 | 组件 | 存储位置 | 跨设备同步属性 |
| :--- | :--- | :--- | :--- |
| **L1 前端插件** | `main.js`、`styles.css`、`manifest.json` | `<vault>/.obsidian/plugins/paperforge/` | 随 Vault 同步；`paperforge/plugin/package.json` 声明 `minEngineVersion`（当前 `2.1.14`） |
| **L2 核心守护进程** | `paperforge-daemon`（6 平台单二进制，`~4–6 MB` RSS） | `~/.paperforge/bin/`（含 `.daemon-meta.json`） | **严禁进 Vault**；负责 `<5ms` 查询、Zotero 只读同步、统一 SQLite、**16 个原生 MCP 工具**与任务监督 |
| **L3 4 个纯 Rust 伴生二进制** | `paperforge-ocr-rs v0.2.2`、`paperforge-trans v0.4.4`、`paperforge-fetch v0.1.7`、`paperforge-embed v0.2.0` | `~/.paperforge/bin/` | **严禁进 Vault**；由 `companion-bins.ts` 按平台拉取并严格校验 `checksums.txt` |
| **L4 本地模型与离线 Skills** | `potion-multilingual-128M` ONNX 权重、`paperforge-skills-<tag>.tar.gz` | `~/.paperforge/models/`、`~/.paperforge/skills/` | 跨 Vault 共享；无源码机器由 `ensureSkillsBundleDownloaded` 自动拉取校验 |
| **L5 Vault 隐藏存储与侧车** | `paperforge.db`、`embed.db`、`.paperforge/ocr/`、`org-snapshot.json`、`annotations.jsonl` | `<vault>/.paperforge/` 与各文献工作区 | `paperforge.db` 可由 Zotero + 侧车 + Tier-0 OCR 真值重建；人类笔记主权神圣不可侵犯 |

---

## 2. 二进制分发、SHA-256 校验与 Windows 原子替换

### 2.1 Fail-Closed 校验与稳定入口路由
- **构建与发布（`.github/workflows/publish.yml`）**：为 6 个桌面目标（`win32-x64`、`win32-arm64`、`darwin-arm64`、`darwin-x64`、`linux-x64-musl`、`linux-arm64-musl`）编译 `paperforge-daemon`，并生成不可变 `checksums.txt`（覆盖插件、守护进程与 `paperforge-skills-<tag>.tar.gz`）。
- **无浏览器隔离属性下载**：`native-daemon.ts` 与 `companion-bins.ts` 直接通过 Node `https` 下载，避免 macOS 浏览器添加 `com.apple.quarantine` 触发 Gatekeeper 误拦，同时支持可配置代理与国内镜像回退。
- **稳定垫片与安全转发（`maybe_reexec_latest_binary`）**：MCP 宿主配置固定指向 `~/.paperforge/bin/paperforge-daemon(.exe)`；启动时校验 `.daemon-meta.json` 中的版本单调性（拒绝降级）、路径严格位于托管 `bin/` 目录内且 SHA-256 匹配后再透明转发。

### 2.2 Windows 文件锁安全热替换（`replaceFileAtomicWithRetry`）
Windows 下运行中的 `.exe` 句柄或 Windows Defender 实时扫描会导致裸 `fs.renameSync` 抛出 `EPERM` / `EBUSY`：
1. 下载写入临时文件前等待 `WriteStream` `'close'` 事件彻底释放句柄；启动时清理超过 1 小时的残留 `.*.tmp` 文件（`sweepStaleCompanionTempFiles`）。
2. 热替换前排干目标进程，再通过 **`replaceFileAtomicWithRetry`** 执行退避重试原子替换（覆盖 `native-daemon.ts` 与 `companion-bins.ts` 全部替换点）。
3. 守护进程通过 OS Job Object（Windows）、`PR_SET_PDEATHSIG`（Linux 主线程）与 `kqueue` reaper（macOS）绑定父进程生命周期，Obsidian 退出或强杀后 **3 秒内零孤儿进程退出**。

---

## 3. 版本契约与发布通道

### 3.1 版本单一真源与 `minEngineVersion`
- **版本 SSOT**：`paperforge/plugin/manifest.json` 是全仓唯一版本真源，通过 `scripts/bump.py` 同步至根 `manifest.json`、`versions.json`、`paperforge/plugin/versions.json`、`paperforge/plugin/package.json`、根 `package.json` 与 `crates/paperforge-daemon/Cargo.toml`，由 `scripts/check_version_sync.py` 强制门禁。
- **协议兼容基线（`minEngineVersion`）**：声明于 [`paperforge/plugin/package.json`](../paperforge/plugin/package.json)（与 `runtime status --expected-version` 配合）。当仅修复前端样式/交互而未改变守护协议时，不强制触发后端重下；当跨设备同步拉取到更高版本插件时，插件静默检测并在后台升级本机 `paperforge-daemon`。
- **补丁优先发布策略（D-9）**：主仓与 5 个伴生仓默认仅递增补丁号（`X.Y.Z → X.Y.(Z+1)`）。

### 3.2 双通道发布（Stable vs. Fast Prerelease）
- **Stable Release（`publish.yml`）**：打正式 Tag（如 `2.1.14`）触发全平台 6 目标构建、Plugin 产物与 `paperforge-skills-<tag>.tar.gz` 发布。
- **Fast Prerelease（`fast-prerelease.yml`）**：约 60 秒发布插件预发布包（如 `2.1.14-beta.x`）供 BRAT 与真机验收，绝不移动 GitHub Stable `Latest` 指针。

---

## 4. MCP 16 工具与零依赖离线 Skills 分发

- **16 个原生 MCP 工具**：全部由 `paperforge-daemon --mcp` 原生提供，支持 **Claude Code**（`.mcp.json`）、**Codex**（TOML 片段）、**Cursor**（`.cursor/mcp.json`）、**Windsurf** 与 **OpenCode**（`opencode.json`），并通过 `mcp-check --probe-mcp` 执行真实 JSON-RPC 握手自检。
- **离线 Skills 分发**：在无源码仓库的终端用户机器上，插件调用 `ensureSkillsBundleDownloaded` 从 GitHub Release 拉取并校验 `paperforge-skills-<tag>.tar.gz` 解压至 `~/.paperforge/skills/paperforge/`，再由 `paperforge-daemon skill sync-hub` / `skill-sync-all` 无损同步到用户 Vault 与各 Agent 目录。辅助脚本（`pf_deep.py`、`pf_bootstrap.py`）仅依赖 Python 标准库（`python3 -I` 零第三方依赖）。

---

## 5. Vault 升级排他屏障与回滚安全

针对从老版 `System/PaperForge/` 升级到 `.paperforge/` 的存量库：
- **排他屏障（`ExclusiveBarrierGuard`）**：`upgrade --apply`、`upgrade --rollback` 与 `finalize_on_parent_exit` 全链路获取 RAII 排他锁，自动取消活跃后台任务与存储操作，防止并发写入损坏。
- **快切流 + 退出后重型整理**：`--fast-cutover` 在 `<3s` 内完成逻辑切换；大体积缓存搬迁延迟至 `finalize_on_parent_exit`，即使发生 `finalize_failure` 也会记录故障并**强制重拉 Obsidian 宿主**再退出，确保用户可随时在 Settings Tab 6 执行一键无损回滚。

---

## 相关文档

- 系统架构与 ADR-024：[docs/ARCHITECTURE.md](ARCHITECTURE.md)
- 活 RFC 契约：[FS-2026-005C（凭据与伴生热更新）](rfcs/FS-2026-005C-credentials-keyring-and-companion-updater.md)、[FS-2026-008A（Vault 迁移屏障与回滚）](rfcs/FS-2026-008A-vault-migration-barrier-and-rollback.md)、[BE-2026-009C（零依赖 Skills 分发）](rfcs/BE-2026-009C-zero-dependency-skills-hub-and-distribution.md)
- 用户升级步骤：[docs/update-upgrade.md](update-upgrade.md)
