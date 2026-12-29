---
spec_id: PF-20261229-fs-settings-onboarding-credentials-runtime
title: "Settings V2.1 六页设置中心 × Express 引导、OS 密钥链凭据持久化与伴随运行时/资产升级闭环"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_specs:
  - PF-20261229-fs-ocr-embed-status-convergence
  - PF-20261229-fs-fetch-webvpn-closed-loop
  - PF-20261229-fs-base-organizer-zotero-sync
  - PF-20261229-fe-pdf-reader-translation-viewport
contracts:
  - "RT-001"
  - "RT-003"
  - "RT-005"
  - "RT-006"
  - "RT-009"
  - "RT-012"
  - "RT-013"
  - "RT-014"
  - "CFG-001"
  - "CFG-002"
  - "CFG-003"
  - "CFG-004"
  - "CFG-006"
  - "CFG-007"
  - "CFG-008"
  - "CFG-010"
  - "CFG-013"
---

# [FS] Settings V2.1 六页设置中心 × Express 引导、OS 密钥链凭据持久化与伴随运行时/资产升级闭环 需求与闭环设计文档

> **文档角色**：PaperForge 零 Python 首次引导（WelcomeModal / Express Setup / SetupWizardModal）、Settings V2.1 六标签页控制中心、跨平台 OS 密钥链凭据持久化与迁移、以及 `paperforge-daemon` / 伴随 Rust 二进制（`embed` / `ocr-rs` / `fetch` / `trans`）/ 本地资产与 Vault 无损升级的权威活体需求文档。
> 本版基于 `8dc0a378` 生产源码逐行对账编写：外环已冻结为完整闭环设计，中环如实记录 **18 项**真实源码审计发现（`GAP-SET-01` ～ `GAP-SET-18`），覆盖阻塞主线程、多处假绿探针、升级丢设置/丢迁移、死代码代理恢复、共享密钥槽覆盖、窄宽裁切与 WAI-ARIA 缺口，用于按优先级逐项清零。

---

## 一、背景、产品目标与边界（Stage 0）

### 1.1 端到端用户故事与痛点
- **研究者原话 / 历史真机卡点**：
  1. **首次开箱卡在网络与引导**：校园网/医院内网首次下载原生守护进程失败后，引导页弹出了代理输入框，填完代理点「使用代理重试安装」却根本没生效；另有些用户在引擎未装好前点「保存密钥」直接报错，切个 AI 标签页刚保存过的明文密钥竟然又弹回输入框里。
  2. **假绿探针误导排查**：切到 `native_pdf` 或本地 ONNX 模型点测试永远报绿，真正运行解析/建向量却提示二进制或模型缺失；切到 MinerU 点测试发往的竟然是 PaddleOCR 地址；Daemon 离线冷启动时，设置页既不弹告警横幅，内核状态条还默认显示「本地引擎 已就绪」。
  3. **多服务商切换串用/静默覆盖密钥**：PaddleOCR 与 MinerU 共用同一个 `ocr` 密钥槽与 `_paddleocr_configured` 标志，DeepSeek/硅基流动/百炼/OpenAI 共用同一个 `trans` 槽，切换服务商后界面仍显示绿色「已存 · 密钥链」，一保存还把旧服务商密钥静默覆写。
  4. **升级与锁屏后“失忆”**：macOS 钥匙串锁定或 Linux 缺 `secret-tool` 时，设置页把 4 个已存密钥标志全刷成 `false` 像被清空了一样；老版本 Obsidian `SecretStorage` 迁移代码在生产包被 `PF_INCLUDE_GALLERY === "0"` 静默剪掉；`saveSettings()` 只保留 `DEFAULT_SETTINGS` 白名单键，跨版本回滚/升级会静默抹掉未知键。
  5. **并发冻结与窄窗裁切**：在设置页点「测试连接」或「拉取模型」时，Rust Daemon 主 RPC 线程被同步 `ureq` 卡死 8–15 秒，同时完全不走用户配的代理；在桌面 Obsidian 默认 ~640px 设置弹窗中，`@media (max-width: 720px)` 永不触发，密钥行按钮与报错文案被右侧 `overflow: hidden` 裁掉。
- **端到端闭环体验目标**：
  - **一次点通、诚实诊断、升级零丢失**：新用户从 WelcomeModal 明确同意下载 → Express Setup（含可用代理恢复）→ 选定 Zotero 集合并导入 → 进入 Ready 态；所有 API Key 严格落在 OS 密钥链（或规范环境变量）且按服务商/用途防串用、锁屏不误清标志、老用户无损迁移；所有连接测试与模型拉取均非阻塞、遵守代理、绝不假绿；守护进程与 4 个伴随二进制/本地资产升级原子可回滚，6 个 Settings V2.1 标签页在桌面 540–1440px 与深浅双主题下零溢出、键盘可达。

### 1.2 范围、非目标与架构影响
- **In Scope**：
  - 前端（`paperforge/plugin/src/`）：`settings-v21-layout.ts`、`settings.ts`、`main.ts`（`loadSettings` / `saveSettings` / `_hydrateConfigMirrors` / `grantEngineDownloadConsent` / `syncCredentialFlagsFromKeyring` / 启动流）、`constants.ts`、`views/welcome-modal.ts`、`views/modals.ts`（`PaperForgeSetupWizardModal` / `PaperForgeConfirmModal`）、`views/domain-preview.ts`、`views/asset-upgrade-card.ts`、`views/upgrade-modal.ts`、`services/secret-storage.ts`、`services/setup-decision-tree.ts`、`services/native-daemon.ts`、`services/companion-bins.ts`、`services/ui-reaction-registry.ts`、`services/runtime-paths.ts`、`client/paperforge-client.ts`、`styles.css`。
  - 后端（`crates/paperforge-daemon/src/`）：`auth_ops.rs`、`config_ops.rs`、`probe_ops.rs`、`health_ops.rs`、`tool_bridges.rs`（`ProviderBridge`）、`embed_bridge.rs`、`main.rs`（RPC 调度与升级屏障）、`Cargo.toml`。
  - 伴随仓资产契约：`paperforge-embed`、`paperforge-ocr-rs`、`paperforge-fetch`、`paperforge-trans` 的下载校验、解压、升级与可用性探针（不含伴随仓内部算法重写）。
- **Non-Goals**：不在本 Spec 重写伴随引擎自身模型推理/抓取/翻译核心；不引入任何 Python 强依赖（严格遵守 ADR-024 零 Python 原生 Rust 架构）；不改动用户原始 Zotero 数据库与 PDF 文件。
- **是否需要同步新增 ADR**：`[x] 否`（沿用既有 ADR-024 零 Python 架构与 #173 OS Keyring 凭据权威边界）。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 冻结）

### 2.1 端到端面包板与时序流（End-to-End Breadboarding）

```mermaid
sequenceDiagram
    participant U as 研究者 (UI)
    participant P as Obsidian 插件 (Welcome / Express / Settings V2.1)
    participant DL as 二进制下载器 (native-daemon / companion-bins)
    participant D as Rust Daemon (Deferred / Immediate)
    participant OS as OS Keyring / paperforge.json / data.json
    U->>P: 首次打开插件 / 点击设置中心
    alt 尚未授予下载许可
        P-->>U: PaperForgeWelcomeModal (明确勾选同意后才联网)
        U->>P: 勾选并点击「开始引导设置」
        P->>OS: 持久化 engine_download_consented=true (无损保留未知键)
    end
    P->>DL: 下载 paperforge-daemon + 4 伴随二进制 (走系统/显式代理 + 官方 github.com SHA-256)
    alt 校验/网络失败
        DL-->>P: 返回结构化错误原因 (非空 diagnostic)
        P-->>U: 展示 ERP 错误卡 + 可生效的代理重试栏
    else 安装成功
        DL->>D: 原子切换版本化二进制 + 排干在途任务 (runWithTransportSwap)
    end
    U->>P: Express Setup 确认 Zotero 目录与集合 / Settings V2.1 修改配置或密钥
    P->>D: config set <k> <v> / auth set <kind> --stdin --replace
    D->>OS: advisory lock + atomic_write_bytes(paperforge.json) / OS Keyring 写入并回读验证
    OS-->>D: 校验通过回执 (绝不回显明文)
    D-->>P: 返回权威字段 / 凭据状态
    P->>OS: 同步镜像至 data.json 并广播 paperforge:config-changed
    U->>P: 点击「测试连接」/「拉取模型」
    P->>D: native.provider.test / native.provider.models (必须 Deferred + 走代理 + 诚实探测)
    D-->>P: 真实连通/模型/延迟/错误码回执
    P-->>U: 行内状态槽收敛 + 跨表面 (Base/Companion/Orb/PDF) 即时生效
```

- **入口与防呆清单**：
  - **触发入口**：首次启动 `PaperForgeWelcomeModal`、Ribbon/命令面板「打开设置中心」、Settings 顶栏 6 标签页（`overview` / `zotero` / `ocr_embed` / `reading_trans` / `fetch` / `kernel_storage`）、`PaperForgeSetupWizardModal`、老库 `PaperForgeUpgradeModal`、OCR 本地资产升级卡 `renderAssetUpgradeCard`。
  - **前置缺失直达修复**：
    - 未同意下载：拦截所有静默联网，提供 WelcomeModal 一键授权；
    - 引擎未就绪：Express Setup 禁用「保存密钥」或明确引导先完成引擎准备，下载失败立即展示**真实生效**的代理输入与重试按钮；
    - 伴随组件缺失（`embed` / `ocr-rs` / `fetch` / `trans`）或 ONNX 权重缺失：对应标签页展示真实缺失项（区分“缺二进制”与“缺模型权重”）并提供带真实错误诊断的一键安装按钮；
    - 密钥链锁定/无后端：明确展示「系统密钥链已锁定 / 不可用」与解锁引导，绝不把已存状态误刷成“未配置”。
  - **终态收敛保证**：
    - Express Setup 点击主 CTA 必须依次收敛 `下载/对齐引擎 → config init/set → 增量同步 Zotero → _setup_complete = true → 切入主控制中心与 Base 总表`，任一步失败保留草稿与错误细节并允许原地重试；
    - 任意配置或密钥保存必须保证 `paperforge.json` / OS Keyring 与 `data.json` 镜像原子对齐，写后端失败则前端控件回滚到旧值。

### 2.2 前后端唯一共享状态机（Single Source of Truth Statechart）

> `setup-decision-tree.ts` 与后端 `kernel.state` / `probe all` / `auth status` / `upgrade --plan` 共同构成唯一状态机；前端严禁在后端返回空/失败时默认回退为 `ready`。

| 规范阶段（SSOT State） | 权威判定条件（Backend + Disk） | UI 显示（L3 ≤14 字） | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `express_setup` | `_setup_complete === false` 且非老库待升级，或首次启动未授权下载 | `快速连接文献库` / `等待下载授权` | 同意下载、选 Zotero 目录/集合、填代理重试、稍后逛逛 | `upgrading` / `configured` / `degraded_missing_bin` |
| `upgrading` | `daemonUpdating \|\| runtimeUpdating \|\| heavyCutoverPending \|\| vaultHealing \|\| assetUpgrading` | `正在更新引擎…` / `资产升级中…` | 查看进度、取消/停止监听（禁止 Esc/遮罩误关） | `configured` / `ready` / `degraded_missing_bin` |
| `degraded_missing_bin` | Daemon 离线/被杀毒隔离（`quarantinedBinDir`）/版本不兼容，或所选模式依赖的伴随二进制/ONNX 模型缺失 | `引擎未连接` / `缺少本地组件` | 重试检测、使用代理下载、一键安装组件、复制隔离路径 | `upgrading` → `configured` |
| `degraded_invalid_key` | 云服务商 `auth status` 为 `missing` / `backend_locked` / `permission_denied` / `backend_unavailable`，或实时探测返回 401/403/余额不足/模型不存在 | `密钥链已锁定` / `需更新密钥` / `模型不可用` | 解锁密钥链、保存/更换/清除密钥、重新测试、拉取模型 | `configured` / `ready` |
| `configured` | Daemon 在线 + `paperforge.json` Schema v2 有效 + Zotero 目录已配置，但索引过旧或待同步/待建向量 | `待同步文献` / `索引待建立` | 立即同步、重建向量索引、选择集合 | `ready` |
| `ready` | Daemon 在线且版本兼容 + Vault Schema v2 健康 + Zotero 已同步 + 所启用扩展组件/密钥校验通过 | `已就绪 · N 篇文献` | 打开文献总表、日常增改设置、按需升级资产 | `upgrading` / `degraded_*` |

- **异常与取消流转**：
  - **用户取消（`PAPERFORGE_STOP` / 取消安装 / 取消资产升级）**：停止当前下载/重建任务并清理 `.tmp` 临时文件，保留原可用二进制与已有配置，状态回落到操作前真实态；
  - **部分失败（伴随批量同步 / 资产升级隔离 / MCP 多平台配置）**：已成功项立即落盘生效，失败项保留结构化原因与单项重试按钮（如 `asset-upgrade-card.ts` 隔离队列与 `re-OCR` 分治）；
  - **进程/宿主重启与升级恢复**：重启后按 `data.json` 备份回退（`_readSettingsBackup`）→ `config list` 全字段权威回水 → `auth status --json` 区分 `available / missing / locked` 同步标志 → `upgrade --plan` 检测未完成 `heavy_cutover_pending` / `heal_pending`，严禁丢失未知键或覆盖旧配置。

### 2.3 跨端 IPC / RPC 协议与错误码契约（冻结区）

> 所有路由均须与 `tests/ipc_route_manifest.json` 保持 100% 一致，且通过 `node scripts/check_ipc_route_coverage.mjs`。

| RPC / CLI 路由 | 调度模型要求 | 核心入参 Schema | 核心出参 Schema | 注册状态 |
| :--- | :--- | :--- | :--- | :-: |
| `auth status` | `Deferred`（Linux `secret-tool` 需超时防护）或零阻塞 `Immediate` | `[kind?, "--profile", p?, "--json"]` | `{ schema_version, credentials: [{ kind, profile, state, source, backend, remediation_code }] }` | `✅` |
| `auth set` | `Immediate`（Win/macOS） / 带超时 `Deferred`（Linux） | `[kind, "--stdin", "--replace"?, "--profile", p?, "--json"]` + `stdin: secret` | `{ schema_version, kind, profile, state, source }`（严禁回显明文） | `✅` |
| `auth delete` | 同上 | `[kind, "--yes", "--profile", p?, "--json"]` | `{ schema_version, kind, profile, deleted, environment_override_present }` | `✅` |
| `config list / get / set / unset / validate / migrate / init` | `Immediate`（`<2ms` 原子锁写盘） | `[verb, key?, val?, "--dry-run"?, "--json"]` | `{ schema_version: 2, revision, unknown_keys[], fields[] \| field \| changed }` | `✅` |
| `probe <module\|all>` | `Immediate`（只读磁盘/DB，不假绿） | `["probe", "all"\|module, "--json"]` | `{ capability_state, user_state, severity, reason, primary_action, details }` | `✅` |
| `doctor` / `runtime-health` | `Immediate`（零 Python，含 4 伴随状态） | `["doctor"\|"runtime-health", "--json"]` | `{ checks[], verdict, summary, layers, runtime, capabilities }` | `✅` |
| `kernel.state` / `daemon.health` | `Immediate` | `{}` | `{ engine_capabilities: { daemon, ocr_rs, embed, trans, fetch, python_optional } }` | `✅` |
| `native.provider.models` | **必须改为 `Deferred` + 遵守代理** | `{ service: "trans"\|"embed", base_url, api_key? }` | `{ models[], total, elapsed_ms }` | `✅` |
| `native.provider.test` | **必须改为 `Deferred` + 遵守代理 + 实测** | `{ service: "trans"\|"embed"\|"ocr"\|"easyscholar", provider?, base_url?, model?, api_key? }` | `{ reachable, endpoint_reachable?, model_found?, latency_ms, message }` | `✅` |
| `ocr test-connection` / `embed test-connection` / `embed list-models` | **必须改为 `Deferred` + 遵守代理** | `["ocr"\|"embed", verb, "--json"]` | `{ passed?, dimension?, latency_ms?, models?, error?, fix? }` | `✅` |
| `upgrade --plan / --apply / --heal / --rollback` + `upgrade.finalize_*` | 独占屏障（`VAULT_UPGRADE_BARRIER_ACTIVE`） | `["upgrade", flag, "--json"]` / RPC params | `{ provenance, manifest_state, rollback_available, ok }` | `✅` |
| `ocr.upgrades` / `ocr.rebuild_structure` / `ocr.upgrade_clear_quarantine` | `Immediate` / 后台任务 | `{ key?, lazy? }` | `{ local_rebuildable, upgrade_keys[], quarantined[], needs_reocr[] }` | `✅` |

- **错误码 → 前端 ERP 三段式文案映射表**（统一 `ui-reaction-registry.ts` 下划线/点号规范并渲染可执行 CTA）：

| 后端 `ErrorCode` | 真实根因 | 前端呈现方式 | L3 人类可读文案（问题 + 原因） | 可执行恢复按钮（Action CTA） |
| :--- | :--- | :--- | :--- | :--- |
| `CREDENTIAL_MISSING` | OS 密钥链与环境变量均无该槽位密钥 | 行内状态槽（`warn`） | 尚未配置 API 密钥，保存后即可启用 | 聚焦密钥框 / 获取密钥 ↗ |
| `CREDENTIAL_BACKEND_LOCKED` | macOS 钥匙串或 Linux 密钥环被锁定 | 行内状态槽 + 顶栏提示（不清空已有标志） | 系统密钥链已锁定，解锁后即可读取已存密钥 | 重新检测 / 查看解锁步骤 |
| `CREDENTIAL_BACKEND_UNAVAILABLE` | Linux 缺 `secret-tool` / D-Bus 不可用 | 行内状态槽（`err`） | 未检测到系统密钥链，可安装 `libsecret-tools` 或改用环境变量 | 复制配置命令 |
| `CREDENTIAL_PERMISSION_DENIED` | 系统拒绝访问钥匙串/凭据管理器 | 行内状态槽（`err`） | 系统拒绝访问密钥链，请在系统权限中允许 PaperForge | 重新保存 |
| `CREDENTIAL_CONFLICT` | 非 `--replace` 迁移遇已有密钥 | 行内状态槽 / Notice（`warn`） | 密钥链已存在有效密钥，已保留现值未覆盖 | 保持现有 / 手动更换 |
| `config.migration_required` | 旧版 `paperforge.json` 含遗留结构或内联密钥 | Settings 顶部横幅 | 配置文件为旧版格式，需一键升级至 v2（自动备份） | 一键迁移配置 |
| `config.invalid` / `config.unknown_key` | 字段枚举/URL/目录非法或 Schema 未注册 | 行内状态槽（`err`，并回滚输入） | 配置值格式无效，已恢复为原设置 | 恢复默认 |
| `PROVIDER_UNREACHABLE` / HTTP 401 / 403 / 404 | 代理未通、密钥无效、余额不足或模型不存在 | 密钥行或模型行内状态槽（精确分流） | 认证失败（401） / 网络超时 / 接口不含所选模型 | 更换密钥 / 拉取模型 / 检查代理 |
| `VAULT_UPGRADE_BARRIER_ACTIVE` | Vault 正在执行排他升级/回滚 | Banner / Modal 拦截（`warn`） | 正在迁移文献库结构，完成后自动恢复操作 | 查看升级进度 |
| `BINARY_DOWNLOAD_FAILED` / `UNSUPPORTED_ARCH` | GitHub 校验和不可达、SHA-256 不匹配、Windows 文件锁或架构不支持 | Express 代理恢复卡 / 组件行内错误槽 | 组件下载或替换受阻（附真实原因） | 使用代理重试 / 稍后重试 |

### 2.4 跨表面单一真源一致性矩阵（Cross-Surface Sync）

| 表面 | 订阅的事件 / 刷新机制 | 配置/凭据/升级变更后预期 UI 状态 | 防冲突策略 |
| :--- | :--- | :--- | :--- |
| **Settings 设置中心（6 Tabs）** | `paperforge:config-changed`、`paperforge:fetch-status-changed`、`invalidateV21ClientCaches`、`setKernelState` | 6 个标签页、顶部降级横幅、Tab 6 内核条与 Overview 决策树同帧对齐；未保存密钥草稿切换前保护 | 写盘失败即回滚控件；所有安装成功后统一失效 `kernel`/`embed`/`fetch` 缓存 |
| **Base 表格 / 卡片 / 树** | `paperforge:config-changed` + `refreshBaseSnapshot` | 变更 `zotero_selected_collections`、`domain_mode`、`journal_metrics_mode` 或完成资产升级后立即刷新列与状态胶囊 | 独占升级屏障期间暂停自动同步，防止并发写冲突 |
| **Companion 伴读侧栏** | `paperforge:config-changed` + `kernel.state` | OCR/Embedding/Translation 密钥或伴随组件就绪后，缺失状态提示立即转为可执行动作按钮 | 不缓存独立凭据真值，统一读取插件同步后的状态与后端探针 |
| **悬浮球 & 队列抽屉** | `paperforge:fetch-status-changed` + `daemonJobs` | Fetch 代理/学校/出版商 Key 或 `paperforge-fetch` 安装完成后立即刷新就绪态；守护进程热切换时暂停派发并自动续接 | 携带 `origin` 字段避免 Settings 与 Orb 互相回环触发刷新 |
| **PDF / 翻译 / 重构阅读器** | `paperforge:config-changed` | `pdf_dark_mode_default`、`pdf_default_highlight_color`、`trans_provider`/`trans_model`/`trans_font_preset`/`trans_default_view` 及 `paperforge-trans` 安装态即时生效 | 阅读器只读配置镜像，不反写 `paperforge.json` |

### 2.5 数据迁移、升级兼容与三轴预算
- **配置 / 凭据 / 二进制升级无损兼容**：
  - `data.json`：`saveSettings()` 必须保留原有未知键（仅覆盖已知字段并剥离明文历史键），维护 `.bak` 备份并在损坏时自动回滚；
  - `paperforge.json`：`config_ops.rs` 通过 `paperforge.json.lock` 独占锁 + `paperforge.json.bak.<ts>`（含密钥时 `0600`）+ `atomic_write_bytes` + 重载回读回滚，确保未知键保留且明文密钥被自动剥离；
  - 凭据迁移：生产包严禁裁剪 `_migrateLegacyCredentials`，显式迁移须按 `{ replace: false }` 写入 → `auth status` 核验 → 清理全部匹配的旧 ID；
  - 二进制升级：`paperforge-daemon` 与 4 个伴随二进制均强制从官方 `github.com` 拉取 `checksums.txt`/`SHA256SUMS.txt`（PF-SEC-001）、校验 SHA-256、版本化路径/临时文件原子切换，Windows 运行中占用不覆盖崩溃，且校验 `bundleRootFiles`（`pdfium`）与 `bundleSubdirs`（`fonts/`）完整性。
- **存储 / 内存 / 性能三轴预算**：
  - **存储**：`~/.paperforge/bin/` 单次下载后自动回收旧版本二进制与超 1h `.tmp` 残片；ZIP/tar.gz 解压硬上限单文件 `256 MB`、总量 `512 MB`；
  - **内存**：归档下载流式落盘（`httpsDownloadToFile`）+ 流式 SHA-256（`sha256FileAsync`），避免将 140 MB 归档常驻 Electron 堆内存；
  - **耗时**：`config list/set` `< 2ms`，Settings V2.1 切 Tab 帧-0 缓存命中 `< 16ms`；所有网络探测与外部进程调用必须放 Deferred 线程且带硬超时（HTTP 8–15s、`secret-tool` ≤ 5s），严禁阻塞 Daemon 主 RPC 循环或 Obsidian UI 线程。
- **极端条件（Rabbit Holes）**：
  - 540px / 680px 桌面 Obsidian 设置弹窗窄宽度（窗口 1440px 但 Settings 内容区 < 680px）；
  - 1000+ 篇大 Zotero 文库首次导入（强制勾选集合防误导全库）与老库 Heavy Cutover（`>50` 目录项退出时切盘）；
  - 断网 / 校园网代理 / GitHub 直连受限、macOS 钥匙串锁屏、Linux 无 `secret-tool`、Windows Defender 隔离 `.exe`、Windows 运行中更新伴随 `.exe` 锁冲突、自定义 Obsidian `configDir`、深浅双主题与中英双语切换。
- **横向兄弟影响清单**：`WelcomeModal`、`PaperForgeSetupWizardModal`、`PaperForgeConfirmModal`、`PaperForgeUpgradeModal`、`renderAssetUpgradeCard`、Settings V2.1 全部 6 个 Tab、`FloatingOrb`（Fetch 状态同步）、`PaperForgeBaseView`（`domain_mode` / 集合同步）、`PdfAnnotatorView`（默认暗色/高亮/翻译设置）。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · `8dc0a378` 源码审计对账）

> 以下为基于 `8dc0a378` 生产源码的逐行实证审计结果：`✅` 表示闭环已真实落地并附精确源码锚点；`[ ]` 均为已定位到精确 `file:line` 的真实开环缺陷（`GAP-SET-01` ～ `GAP-SET-18`）。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **核心配置 Schema v2 与原子持久化** | `paperforge.json` 原子锁写盘、备份回滚、明文密钥拦截、Schema 与插件默认值 100% 对齐 | `[ ]` | ✅ 原子锁写盘与备份回滚已闭合：`crates/paperforge-daemon/src/config_ops.rs:1369-1457,1668-1748`。<br>❌ **GAP-SET-05 (P0)**：① `paperforge/plugin/src/constants.ts:218` 默认 `mineru_ocr_mode: "vlm"` 非法于 `config_ops.rs:55`（仅允许 `auto\|txt\|ocr`）；② `mineru_api_url` 被 `probe_ops.rs:948` 与 `supervisor.rs:1708,5777` 读取但缺失于 `config_ops.rs:80-477` `FIELD_SPECS`，导致 `config set mineru_api_url` 报 `config.unknown_key`；③ `main.ts:8950-8968` `_hydrateConfigMirrors` 漏同步 6 个 V2.1 字段（`domain_mode` / `journal_metrics_mode` / `trans_default_view` / `fetch_default_collection` / `fetch_unpaywall_email` / `vector_db_dimensions`）且 `if (val)` 无法清空已重置字段。 |
| **B2** | **非阻塞并发调度与代理穿透** | 探测/拉模型/鉴权绝不阻塞 Daemon 主 RPC 线程；所有 Daemon HTTP 探针遵守 `PAPERFORGE_PROXY` / 系统代理 | `[ ]` | ❌ **GAP-SET-01 (P0)**：`crates/paperforge-daemon/src/main.rs:1126-1133`（`native.provider.models` / `native.provider.test`）与 `main.rs:1345-1356`（`ocr/embed test-connection`）均走 `DispatchOutcome::Immediate` 同步执行 8–15s 网络请求，卡死全 Daemon 并发；且 `crates/paperforge-daemon/Cargo.toml:28` 编译 `ureq` 未启用 `proxy-from-env`，`tool_bridges.rs:4369,4695,4826` 与 `probe_ops.rs:1050,1232,1670,1792,1875` 均未配置代理，导致所有后端连通性测试无视用户代理。<br>❌ **GAP-SET-07 (P1)**：`crates/paperforge-daemon/src/auth_ops.rs:643-728` Linux `secret-tool` 通过 `Command::output()` / `wait_with_output()` 同步运行于 `main.rs:1316` 主线程且**无超时**，D-Bus/钥匙环锁定时将永久卡死守护进程。 |
| **B3** | **诚实状态探针（零假绿）** | `native_pdf` / `local_onnx` / MinerU / PaddleOCR / EasyScholar / `embed.status` / `probe_installation` / `probe_memory` 均实测真实依赖 | `[ ]` | ❌ **GAP-SET-02 (P0)**：① `tool_bridges.rs:4559-4571`（`embed` 本地模式）与 `4769-4778`（`ocr` `native_pdf`）及 `probe_ops.rs:977-988` 未检查 `paperforge-embed` / ONNX 模型 / `paperforge-ocr-rs` 文件存在性即返回 `reachable: true` / `passed: true`；② `tool_bridges.rs:4779-4856` 测试 MinerU 时误回退 `paddleocr_job_url` 并发送 PaddleOCR 载荷，对 HTTP 400 无条件放行且未解析 HTTP 200 响应体错误码；`probe_ops.rs:1110-1119,1290-1298` 同样把 HTTP 400/422 当通过且 PaddleOCR `1269-1279` 漏判 403；③ `tool_bridges.rs:4625-4662` 对 `trans`/`embed` 仅测 `GET /models`（免鉴权/欠费中转站假绿），EasyScholar `4716` 把 `api_code.is_none()` 判绿；④ `embed_bridge.rs:1217-1252` 仅查二进制存在即报 `available: true`（不查 `~/.paperforge/models/` 权重）；⑤ `probe_ops.rs:1947-1976` `probe_installation_native` 无条件报 `ready`。<br>❌ **GAP-SET-12 (P1)**：`probe_ops.rs:2457-2459` 只要 `local_embedding_enabled=true` 就强判本地模式（与 `1610-1612` 矛盾）；`health_ops.rs:36` 硬编码 `.obsidian/plugins/paperforge/data.json` 忽略自定义 `configDir`。 |
| **B4** | **OS 密钥链、Profile 一致性与跨端错误契约** | Win/macOS/Linux 密钥链安全隔离、Profile 回退一致、客户端透传错误码与 `ipc_route_manifest.json` 载荷对齐 | `[ ]` | ✅ Windows `CredWriteW` 独立 `<username>@paperforge` 槽位与 macOS `Security.framework` 原生读写、写入后回读校验及失败回滚已闭合：`auth_ops.rs:371-413,485-602,882-918`。<br>❌ **GAP-SET-06b (P1)**：`tool_bridges.rs:4477,4603` 与 `probe_ops.rs:1879` 读密钥仅查 `"default"` 或不回退 `default`（与 `probe_ops.rs:1663` 的 `read_secret_with_fallback` 不一致）；`probe_ops.rs:2276` 漏检 MinerU 环境变量。<br>❌ **GAP-SET-09 (P1)**：① `tests/ipc_route_manifest.json:105-106` 探针字段名写 `"kind"` 而 `tool_bridges.rs:4438,4510` 读 `"service"`，导致 L1/L4 探针仅命中校验错；② `paperforge-client.ts:3560-3578` `authStatusAll()` 将 `backend_locked`/`permission_denied`/`backend_unavailable` 全部折叠为 `false`；③ `paperforge-client.ts:7017-7039` `nativeProviderModels()` 吞掉 RPC 错误为 `null`；④ `PaperForgeClient` 缺失公开 `authDeleteSecret()`（`settings.ts:13911-13923` 依赖私有 `_executePfResult`，缺方法时静默返回 `{ ok: true }`）。 |
| **B5** | **守护进程与伴随二进制安全下载/热升级** | PF-SEC-001 官方校验和、SHA-256、流式解压、Windows 文件锁免疫、完整 Bundle 检查与真实失败诊断 | `[ ]` | ✅ PF-SEC-001 官方 `github.com` 校验和、纯 Node `zlib` 路径穿越防护、版本化 `paperforge-daemon` 防 Windows `.exe` 锁已闭合：`native-daemon.ts:1040-1167`、`companion-bins.ts:551-1061,1234-1260`。<br>❌ **GAP-SET-08 (P1)**：① `companion-bins.ts:804,1054,1414` 直接 `renameSync` 覆盖运行中 `destPath`，Windows 并发运行升级报 `EPERM`/`EBUSY` 失败；② `companion-bins.ts:1249-1260,1319-1443` 与 `native-daemon.ts:1049-1054,1168` 吞掉网络/校验和/SHA-256 异常，不写入 `_lastCompanionErrors` 也不回调 `onDiagnostic`；③ `companion-bins.ts:1195-1208` 12h 快速路径未核验 `bundleRootFiles`（`pdfium.dll`/`libpdfium.*`）与 `fonts/` 存在性；④ `native-daemon.ts:1145-1164` 仅在 `repairingSamePath` 时调用 `opts.onReplace`（`runWithTransportSwap`），常规版本升级跳过排干。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **升级无损保留、密钥迁移与单一真源同步** | `data.json` 保留未知键、生产包支持旧密钥迁移、锁屏不误清标志、6 页缓存与跨端镜像一致 | `[ ]` | ❌ **GAP-SET-03 (P0)**：① `paperforge/plugin/src/main.ts:9004-9019` `saveSettings()` 仅拷贝 `Object.keys(DEFAULT_SETTINGS)`，每次保存静默删除所有未知/未来/旧版键（违反 **RT-009** / **CFG-002**）；② `esbuild.config.mjs:84` 在生产构建注入 `PF_INCLUDE_GALLERY="0"`，导致 `settings.ts:13644,13681` `_migrateLegacyCredentials` / `_collectLegacyMigrations` 在生产包直接 `return` 变成死代码；③ `main.ts:8909-8934` `syncCredentialFlagsFromKeyring()` 因 `authStatusAll()` 折叠锁定态为 `false`，锁屏时把 4 个 `_*_configured` 标志全覆盖成 `false`。<br>❌ **GAP-SET-05b (P0)**：`settings-v21-layout.ts:2094-2096,2118-2119` Tab 2 Zotero「重扫」仅写 `data.json` 未调 `cli.configSet`，导致 `paperforge.json` 脱节。<br>❌ **GAP-SET-13 (P1)**：`settings-v21-layout.ts:1912,1817` 冷启动 `kernelState === null` 时，`renderKernelStateStrip` 默认 `daemonOk = true` 假绿且 `renderKernelDegradedBanner` 隐藏；`settings-v21-layout.ts:3020,3387,4463` 安装伴随组件后未失效 `kernel` 缓存且 `embed` 安装仅装二进制即报「已就绪」。<br>❌ **GAP-SET-14 (P2)**：`secret-storage.ts:131-189` 迁移首个匹配旧 ID 即返回（残留次级旧 ID）且清除前未独立回读 `auth status`。 |
| **F2** | **Express 引导、向导弹窗与草稿/焦点闭环** | 代理重试生效、密钥草稿不泄露/不丢、切 Tab 防丢草稿、模态框忙态锁 Esc、Consent 逻辑一致 | `[ ]` | ❌ **GAP-SET-04 (P0)**：`settings.ts:12774-12806` Express 代理恢复框写入 `this._setupProxyUrl` 后调用 `_downloadNativeEngine`，但 `settings.ts:2597-2651` 与 `main.ts:3792-3815` **完全未读取 `_setupProxyUrl`**，代理重试为彻底死代码。<br>❌ **GAP-SET-06 (P1)**：PaddleOCR/MinerU 共用 `ocr` 槽与 `_paddleocr_configured`（`settings-v21-layout.ts:2695-2705`），云端 Embedding/Translation 各服务商共用单槽单标志，切换即假绿并静默覆写旧商密钥；`1345-1379` 免密钥保存仅改 `data.json` 标志未删除密钥链旧值；`1608-1609`「↻ 拉取模型」未传输入框中尚未保存的 `apiKey`。<br>❌ **GAP-SET-10 (P1)**：① Express Setup（`settings.ts:12249,12656`）保存 OCR/Embed 密钥后漏清 `_expressAiDraftKeys.ocr/.embed` 与漏调 `syncC2Header()`，切标签后明文密钥重现输入框，且 `!rtReady` 时允许点击「保存密钥」必败；② Tab 3 冷启动（`settings-v21-layout.ts:2651-2674`）异步检出 `ocr_rs` 后只切分段按钮不重绘面板体，PaddleOCR 表单残留在「本地离线」下；③ 服务商切换（`2927-2973,3528-3552`）未检查首步 `persistConfigField` 成败即连写 `base_url`/`model` 并刷新，且切换 Tab/服务商静默丢失未点保存的密钥输入；④ `_startSetupJourney`（`settings.ts:1780`）一打开即落盘 `_setup_complete = false`，Esc 关闭或崩溃后老用户被困引导页；⑤ `PaperForgeSetupWizardModal`（`modals.ts:1070-1126`）缺 `canClose` 忙态守卫与 `layerStack`，且每次 `_renderBody()`（`1084`）强行 `focusInitial()` 抢走输入焦点；⑥ `PaperForgeWelcomeModal`（`welcome-modal.ts:87,122-138`）在 `engineInstalled=true` 时取消勾选复选框仍允许点击主按钮。 |
| **F3** | **防御式布局与窄宽容器适配闭环** | 540px/680px 桌面设置窗零裁切、使用 `@container` 替代窗口 `@media`、尾部 `.pf-is-hidden`、0 `!important` | `[ ]` | ✅ 全局 0 `!important`、尾部 `.pf-is-hidden` 唯一规则、0 `@container` 自查与双主题 Token 变量已过门禁（`styles.css:23060-23074`）。<br>❌ **GAP-SET-11 (P1)**：① `styles.css:24015-24050` Settings V2.1 响应式误用 `@media (max-width: 720px)`（窗口宽度）而非 `@container`，桌面 1440px 窗口内的 ~640px Obsidian 设置弹窗永不触发折行；② `styles.css:23467-23470` `.is-key-row` / `.is-path-row` 强制 `flex-wrap: nowrap`、`23582,23600` 固定 `min-width: 160px/190px`、`23505` `.pf-set-inline-status { white-space: nowrap; }` 叠加 `23324` `.pf-set-group { overflow: hidden; }` 导致按钮与报错文案被右侧裁切；③ `styles.css:14516-14525` `.pf-express-ai-tabs` 缺 `flex-wrap: wrap; max-width: 100%;` 窄宽溢出。 |
| **F4** | **错误与恢复（ERP）闭环** | 映射表覆盖全部 `CREDENTIAL_*` 与组件下载错误、渲染可执行 CTA、不吞 RPC 错误 | `[ ]` | ❌ **GAP-SET-15 (P1)**：① `ui-reaction-registry.ts:86-97` 匹配点号 `credential.` 而 Rust `auth_ops.rs:44-57` 发下划线 `CREDENTIAL_*`，导致密钥链锁屏/无后端/拒绝访问全退化为通用报错；② `settings-v21-layout.ts:454-476` `applyReactionToSlot` 完全丢弃 `rx.suggestedAction`，无恢复按钮；③ 伴随组件安装失败（`3021-3027,3388-3403,4465-4472`）与 Fetch 代理/出版商 Key 保存失败（`4316,4432`）仅显示「安装失败 / 失败」，无具体原因与恢复路径。 |
| **F5** | **无障碍（WAI-ARIA）与文案认知闭环** | 完整 `tablist/tab/tabpanel` 关联、控件可访问名、L3 零黑话与双语一致 | `[ ]` | ✅ `renderV21TopBar` 键盘左右/Home/End 切 Tab 与 `i18n.ts` 零内部黑话已闭合（`settings-v21-layout.ts:1751-1792`、`PaperForgeModal` 焦点陷阱 `modals.ts:64-211`、`asset-upgrade-card.ts` 按钮外置 `<summary>` `324-352`）。<br>❌ **GAP-SET-16 (P1)**：`renderV21TopBar`（`settings-v21-layout.ts:1722-1749`）`role="tab"` 缺 `id`/`aria-controls`，6 个内容面板缺 `role="tabpanel"`/`aria-labelledby`；`<select>`（`3459,3855,4227`）缺 `aria-label`；Tab 5 出版商密钥行（`4379-4439`）缺显示/隐藏、清除与空输入提示；Tab 4 自定义语言（`3506`）缺失败回滚。 |
| **F6** | **生命周期清理与防泄漏** | `hide()` / 切 Tab 清理定时器、窗口监听与存储浏览器实例 | `✅` | `settings.ts:1118-1120,14566-14636`（`_v21CleanupFns` 在重绘与 `hide()` 统一清理 `clearConfirmTimer`、`loginPollTimer`、`focus` 与 `paperforge:fetch-status-changed` 监听）。 |
| **F7** | **核心底座（决策树 / 预览 / 资产升级卡 / Vault 升级弹窗）与矩阵对齐** | 决策树 16 态收敛、目录实时预览、资产升级卡隔离队列与 Vault 升级回滚骨架 | `[ ]` | ✅ `setup-decision-tree.ts:209-675`（确定性单 Hero 决策树）、`domain-preview.ts:193-330`（双模式实时目录/Base 预览）、`asset-upgrade-card.ts:122-553`（本地资产升级与隔离/重解析分治）、`upgrade-modal.ts:272-1698`（老库无损升级与回滚确认）主体闭环已就位。<br>❌ **GAP-SET-17 (P2)**：待上述 `GAP-SET-01` ～ `GAP-SET-16` 修复后同步收口并更新 `docs/DESIGN-AUDIT-MATRIX.md`。<br>❌ **GAP-SET-18 (P2)**：Express Setup 主 CTA 路径与 Tab 2 集合勾选双轨并存，需在修复 `GAP-SET-05b` 后统一走同一 `persistConfigField` 写入路径并补全测试锁死。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 持续更新）

### 4.1 L1 机器下限（Automated Floor）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生与 Spec 校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `[ ]` | 基线 `templates=4/4, css/i18n passed`；待 `@coordinator` 将本 Spec 登记至 `docs/specs/README.md` 后全绿 |
| 综合静态预检 | `python3 -I scripts/preflight.py` | `[ ]` | 待本批 GAP 修复并合入后重跑确认全绿 |
| IPC 路由全覆盖（含修正 `native.provider.*` 探针字段名） | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 待修 `GAP-SET-09`（`kind` → `service`）并核验 `native.provider.*` 真路径通过 |
| Rust 核心测试与 Clippy（含 Deferred 非阻塞、代理穿透、诚实探针、Linux `secret-tool` 超时、Schema 对齐单测） | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待补 `GAP-SET-01`/`02`/`05`/`07`/`09`/`12` 回归单测 |
| 插件构建、Typecheck、Vitest（含 `saveSettings` 未知键保留、生产包密钥迁移、`authStatusAll` 锁屏保活、Express 代理重试与草稿清理、分商密钥隔离） | `npm run build && npm run typecheck && npm run gallery && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 待补 `GAP-SET-03`/`04`/`06`/`08`/`10`/`13`/`15` 回归用例 |
| 真实 Chromium UI 混沌套件（新增 540px/680px Settings V2.1 密钥行/报错槽零裁切断言） | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待修 `GAP-SET-11`（`@container` 替换 `@media`）并追加窄宽断言 |
| 真实前后端 E2E 测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待修复闭环后执行全链路 E2E 验证 |

### 4.2 L2 真实 Chromium 像素与全链路体感上限（Visual Ceiling）

| 核验场景（表面 × 宽度 × 主题 × 关键状态） | 截图/证据标识 | 人工像素与交互核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| Settings V2.1 6 Tabs 桌面常规宽（`1060px` × Dark / Light × 正常态 + Daemon 离线降级横幅） | 待修复后实截 | 待核验 6 Tab 切换、离线横幅出现、Tab 6 内核条诚实报暗灯与暗色对比度 | `[ ]` |
| Settings V2.1 窄容器（`680px` / `540px` × Dark / Light × Tab 2 路径行 + Tab 3 密钥行长报错） | 待修复后实截 | 待核验 `@container` 触发折行、按钮与报错文案 0 溢出 0 裁切 | `[ ]` |
| Express Onboarding & Modals（`WelcomeModal` + `Express Setup` 代理恢复态 + `SetupWizardModal` 窄宽） | 待修复后实截 | 待核验 AI 标签栏不溢出、保存密钥后切标签不回显明文、代理恢复栏对齐 | `[ ]` |

### 4.3 真机待确认项（Beta 通道验证清单）
- **Windows 真机（含代理/校园网与杀软场景）**：首次启动同意下载 → 断直连后在 Express Setup 输入本地代理 `http://127.0.0.1:7890` 点击「使用代理重试安装」验证真实通过代理拉取守护进程与伴随二进制；在 `paperforge-embed`/`paperforge-ocr-rs` 运行期间触发伴随升级验证不因 `.exe` 占用失败；重启后验证 Windows Credential Manager 密钥与 `data.json` 未知键 100% 保留。
- **macOS 真机（钥匙串锁屏与热切换）**：锁定登录钥匙串后打开 Settings，验证界面明确提示「系统密钥链已锁定」且不把已存标志覆写为 `false`；解锁后验证 PaddleOCR/MinerU、DeepSeek/硅基流动切换不串用密钥，开启系统代理测试 OpenAI 连通性正常穿透。
- **Linux 真机（无 `secret-tool` / 锁定 GNOME Keyring）**：验证 `auth status` 在 ≤5s 内优雅返回 `CREDENTIAL_BACKEND_UNAVAILABLE` / `CREDENTIAL_BACKEND_LOCKED` 而不卡死 Daemon，且 ERP 提示给出可执行修复引导。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

> 后续任意版本若发现本功能回归或提出二期增强，**必须直接从本文档出发并在下表追加 Revision**。

| 日期 | Revision / 版本 | 类型（变更 / PDCA 修复） | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 全量源码审计 | 以新闭环规范反向审计 Settings V2.1 6 Tabs、Express 引导、OS 密钥链凭据持久化与伴随运行时/资产升级全链路 | 基于 `8dc0a378` 定位 18 项真实开环缺陷（`GAP-SET-01` ～ `GAP-SET-18`），核心 P0 包括：`native.provider.*` 与连接测试同步阻塞 Daemon 且 `ureq` 完全无视代理、多处假绿探针（`native_pdf`/`local_onnx`/MinerU/冷启动 `daemonOk=true`）、`saveSettings()` 静默抹掉未知键 & 生产包 `PF_INCLUDE_GALLERY="0"` 剪掉旧密钥迁移 & 锁屏覆写凭据标志、Express 代理重试为死代码、`mineru_ocr_mode="vlm"`/`mineru_api_url`/镜像回水 Schema 漂移；以及多项 P1（共享密钥槽覆盖、Windows 伴随 `.exe` 锁冲突与吞错、Linux `secret-tool` 无超时、错误码点/下划线失配、`@media` 窄窗裁切与 WAI-ARIA 缺口） | 已登记为本 Spec 阻断清单，供后续垂直切片修复并同步补齐 Rust / Vitest / Chromium 混沌回归门禁 | `pending-closure` |
