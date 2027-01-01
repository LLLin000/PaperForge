---
rfc_id: FS-2026-005C-credentials-keyring-and-companion-updater
title: "OS 密钥链凭据、非阻塞代理探针与守护进程/伴随二进制安全升级"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "22bea4ea"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
  - FE-2026-005B-express-onboarding-and-welcome
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - FS-2026-001C-ocr-artifacts-conflicts-and-upgrades
  - FS-2026-005A-settings-v21-tabs-and-config-mirror
contracts:
  - "RT-003"
  - "RT-005"
  - "RT-006"
  - "RT-012"
  - "RT-013"
  - "RT-014"
  - "CFG-003"
  - "CFG-006"
  - "CFG-007"
  - "RT-004"
  - "RT-007"
  - "RT-008"
  - "RT-010"
  - "CFG-005"
  - "REL-001"
  - "REL-002"
  - "REL-003"
  - "REL-009"
  - "REL-010"
  - "REL-011"
---

# [FS] OS 密钥链凭据、非阻塞代理探针与守护进程/伴随二进制安全升级 活 RFC 与闭环设计文档

```yaml rfc-status
module: "设置与安装向导"
ceo_summary: "跨平台密钥链、下载单飞锁与伴随安全升级已闭环；待三平台锁屏保活与 Windows 运行中热替换实机验。"
stage: ci_green
owned_paths:
  - "paperforge/plugin/src/services/companion-bins.ts"
  - "paperforge/plugin/src/services/system-proxy.ts"
  - "paperforge/plugin/src/services/native-daemon.ts"
release_gates:
  cuj_e2e: ["CUJ-01"]
  perf_budget: "伴随下载单飞锁；零假绿启动探针"
  upgrade_compat: "兼容显式 proxyUrl 与跨平台密钥链锁定降级"
  rollback_safe: true
rings:
  outer: done
  middle: done
  l1: done
  l2: pending
rigor:
  six_dim: done
  domain: na
open_gaps: 0
ceo_decisions: []
verified_commit: "e970df98"
```

> **使用说明**：本 RFC 聚焦跨平台 OS 密钥链凭据安全与老版本迁移、非阻塞且遵守代理的连通性/模型探针（零假绿）、以及 `paperforge-daemon` 与 4 个伴随二进制（`embed` / `ocr-rs` / `fetch` / `trans`）安全下载与热升级（T3）。
> Daemon 非阻塞调度引用 [XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)，禁假绿探针与统一错误码映射引用 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)，上层 Settings V2.1 表单交互见 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 跨平台 OS 密钥链（Win `CredWriteW` 独立复合靶名、macOS `Security.framework`、Linux `secret-tool` ≤5s 硬超时强杀回收）与锁屏保活（`authStatusAll` 保留 `unknown`/`backendLocked`，绝不把标志刷成 `false`）、生产包旧密钥回读迁移（`PF_ENABLE_LEGACY_MIGRATION="1"`）已闭环；
  - 全部网络探针与 `auth` CLI 已迁入 Rust 6-worker `Deferred` 池并经 `platform::http_agent_builder` 穿透系统代理 + 绕过 loopback/`NO_PROXY`；`native_pdf`/ONNX/MinerU/PaddleOCR/EasyScholar 假绿已清零；
  - 4 个伴随二进制（`ocr-rs v0.2.2` / `trans v0.4.4` / `fetch v0.1.7` / `embed v0.2.0`）官方 `github.com` 校验和 + 流式 SHA-256 + `replaceFileAtomicWithRetry`/`renamePathWithRetry` 全覆盖 + `hasRequiredBundleAssets` 守卫均已落地；
  - 自动化验证：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**（含 `wave2-client-services-closed-loop.test.ts` 与 `tests/loop2-ts-closer.test.ts`）、Chromium UI 混沌 **4/4**、Preflight **12/12 PASS**、IPC 路由覆盖（**87 CLI / 58 RPC / 2 job**）PASS。
- **✅ Loop 2 源码深审发现与修复闭环（3 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · 并发下载补齐模块级单飞（Single-Flight）去重锁**（`paperforge/plugin/src/services/native-daemon.ts:1037-1138`、`paperforge/plugin/src/services/companion-bins.ts:1183-1220, 1910-2066`）：`ensureNativeDaemonDownloaded`、`ensureCompanionBinary` 与 `ensureSkillsBundleDownloaded` 均已加入模块级 in-flight `Map`（`finally` 清理），杜绝并发写同一目录/解压竞态。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · 显式 `proxyUrl` 绕过 `opts.fetchBuffer` + 透出 `getLastNativeDaemonError()`**（`paperforge/plugin/src/services/native-daemon.ts:1037-1138`、`paperforge/plugin/src/services/companion-bins.ts:1910-2066`、`paperforge/plugin/src/settings.ts:18, 2640`）：`proxyUrl` 非空时强制走尊重 `httpEnv` 代理的 Node HTTPS 通道，且下载失败准确展示底层错误诊断。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · `ui-reaction-registry.ts` 补齐密钥恢复 CTA 与 `stage="save"` 文案分流**（`paperforge/plugin/src/services/ui-reaction-registry.ts:134-160`）：详见 [XC-2026-005](XC-2026-005-error-erp-honest-degradation.md)。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：
    - [ ] **Windows 真机**：`paperforge-embed`/`paperforge-ocr-rs` 运行期间触发伴随热升级不因 `.exe` 占用失败；重启验证 Windows Credential Manager 密钥 100% 保留；
    - [ ] **macOS 真机**：锁定登录钥匙串提示「系统密钥链已锁定」且不覆写标志；开启系统代理穿透测试 OpenAI；
    - [ ] **Linux 真机**：无 `secret-tool` / 锁定 GNOME Keyring 下 `auth status` ≤5s 返回规范错误码不卡死 Daemon。
  - **有意不做（Non-Goals / 延后边界）**：Windows Credential Manager 单条通用凭据受 Win32 `CRED_MAX_CREDENTIAL_BLOB_SIZE`（2560 字节 ≈ 1280 UTF-16 字符）系统硬顶约束（超长 JWT/OAuth 票据属已知平台边界）；不重写伴随引擎内部算法；`python-bridge.ts` 严格维持零 Python 执行退役边界（ADR-024）。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **阻塞主线程与无视代理**：`native.provider.models`、`native.provider.test` 与 `ocr/embed test-connection` 在 Rust Daemon 主线程同步执行 8–15s 网络请求，卡死全库并发；且 `ureq` 未启用 `proxy-from-env`，所有后端探针无视代理。Linux `secret-tool` 同步阻塞主线程且无超时，D-Bus/钥匙环锁定时永久挂死守护进程。
  2. **多处假绿探针**：`native_pdf` 与本地 ONNX 跳过二进制/权重检查即返回通过；MinerU 测试误发 PaddleOCR 地址并放行 HTTP 400；`trans`/`embed` 仅测免鉴权 `GET /models`；EasyScholar 缺 `api_code` 判绿；`probe_installation_native` 无条件报 `ready`。
  3. **锁屏误清与迁移变死代码**：生产构建 `PF_INCLUDE_GALLERY="0"` 剪掉了 `_migrateLegacyCredentials`；`authStatusAll()` 将锁定/拒绝/不可用折叠为 `false`，锁屏时把 4 个 `_*_configured` 标志误刷成 `false`；`paperforge/plugin/src/services/secret-storage.ts` 迁移首个匹配旧 ID 即返回；错误码点/下划线失配导致恢复文案退化；`tests/ipc_route_manifest.json` 字段名写 `"kind"` 而非 `"service"`。
  4. **伴随热升级锁冲突与吞错**：Windows 并发运行升级时 `renameSync` 直接覆盖运行中 `.exe` 报错；网络/SHA-256 异常被吞掉不写入 `_lastCompanionErrors` / `onDiagnostic`；12h 快速路径跳过 `pdfium` 与 `fonts/` 完整性检查；常规版本升级跳过 `runWithTransportSwap` 排干。
- **端到端闭环体验目标**：所有密钥严格落盘 OS 密钥链、锁屏不误清、老用户生产包无损迁移；所有网络探针与 `secret-tool` 非阻塞、走代理、零假绿；二进制升级严格校验官方 SHA-256、免疫 Windows 文件锁、透传真实诊断并安全排干切换。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`crates/paperforge-daemon/src/auth_ops.rs`、`crates/paperforge-daemon/src/probe_ops.rs`、`crates/paperforge-daemon/src/tool_bridges.rs`（`ProviderBridge`）、`crates/paperforge-daemon/src/embed_bridge.rs`、`crates/paperforge-daemon/src/main.rs`（RPC 调度）、`Cargo.toml`（`ureq` feature）。
  - 前端与构建（`paperforge/plugin/`）：`src/services/secret-storage.ts`、`src/services/native-daemon.ts`、`src/services/companion-bins.ts`、`src/services/system-proxy.ts`（跨平台代理探测 `resolveElectronSessionProxy` / `parseWindowsRegProxyOutput` / `parseMacScutilProxyOutput` / `buildProxyEnvOverlay` / `mergeNoProxy`）、`src/services/python-bridge.ts`（ADR-024 退役边界：仅保留纯错误分类器 `classifyError`/`classifySetupFailure` 与旧 BBT 目录扫描工具，**零 Python 执行能力**）、`src/services/ui-reaction-registry.ts`、`src/client/paperforge-client.ts`、`src/main.ts`（`syncCredentialFlagsFromKeyring`）、`src/settings.ts`（迁移入口与删除调用）、`esbuild.config.mjs`、`tests/ipc_route_manifest.json`。
- **Non-Goals**：Settings V2.1 表单 UI 与配置 Schema v2 归属 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)；Express 引导 UI 与代理框透传归属 [FE-2026-005B-express-onboarding-and-welcome.md](FE-2026-005B-express-onboarding-and-welcome.md)；不重写伴随引擎内部算法。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)：`native.provider.*`、`ocr/embed test-connection` 与 Linux `secret-tool` 必须走 `Deferred` 与硬超时；
  - [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)：零假绿探针、`CREDENTIAL_*` 错误码透传与可执行恢复引导。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- **凭据链路**：`Settings / 迁移触发` → `auth set <kind> --stdin --replace` → Daemon `crates/paperforge-daemon/src/auth_ops.rs`（Win `CredWriteW` / macOS `Security.framework` / Linux `secret-tool` ≤5s 超时）写入并回读校验（绝不回显明文）→ `auth status --json` 返回规范 `state`（保留 `backend_locked`/`permission_denied`/`backend_unavailable`）→ `paperforge/plugin/src/client/paperforge-client.ts` 透传而非折叠为 `false` → 前端按 `XC-2026-005` 渲染解锁/安装引导。
- **探针链路**：`点击测试连接 / 拉取模型` → `native.provider.test` / `native.provider.models` / `ocr|embed test-connection`（均 `Deferred` + 代理穿透 + 实测真实依赖/鉴权/模型存在性）→ 返回真实延迟、模型列表或精确 HTTP/错误码。
- **二进制升级链路**：`paperforge/plugin/src/services/native-daemon.ts` / `paperforge/plugin/src/services/companion-bins.ts` 从官方 `github.com` 流式下载 `checksums.txt`/`SHA256SUMS.txt` + 归档 → 流式 SHA-256 校验（单文件上限 `256 MB`、总量 `512 MB`）→ 校验 `bundleRootFiles`（`pdfium`）与 `bundleSubdirs`（`fonts/`）→ 经 `replaceFileAtomicWithRetry`（覆盖全部替换路径）与排干切换（`runWithTransportSwap`）落盘 → 失败必写入 `_lastCompanionErrors` 并触发 `onDiagnostic`。
- **当前基线锁定伴随二进制版本（`paperforge/plugin/src/services/companion-bins.ts#COMPANION_SPECS`，受 `scripts/check_version_sync.py` 校验）**：
  - `paperforge-ocr-rs`: **`v0.2.2`**（`LLLin000/PaperForge-ocr`，校验和文件 `checksums.txt`）
  - `paperforge-trans`: **`v0.4.4`**（`LLLin000/PaperForge-trans`，校验和文件 `SHA256SUMS.txt`）
  - `paperforge-fetch`: **`v0.1.7`**（`LLLin000/paperforge-fetch`，校验和文件 `checksums.txt`）
  - `paperforge-embed`: **`v0.2.0`**（`LLLin000/PaperForge-embed`，校验和文件 `checksums.txt`）
- **系统代理探测与 ADR-024 `python-bridge.ts` 退役边界**：`system-proxy.ts` 依次解析显式代理环境变量、Electron Session 代理与 OS 注册表/`scutil`，经 `buildProxyEnvOverlay` 与 `mergeNoProxy` 注入下载与探针链路；`python-bridge.ts` 仅保留纯函数错误分类（`classifyError` / `classifySetupFailure`）与遗留 BBT 导出路径扫描，严禁执行或拉起 Python 解释器。

### 2.2 前后端唯一共享状态机（SSOT）
| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `credential_available` | OS Keyring 或规范环境变量存在且未锁定 | `已存 · 密钥链` / `Stored` | 更换、清除、测试连接 | `credential_missing` / `credential_locked` |
| `credential_missing` | OS Keyring 与环境变量均无该槽位密钥 | `尚未配置` / `Missing` | 保存密钥、获取密钥 | `credential_available` |
| `credential_locked` | `CREDENTIAL_BACKEND_LOCKED` / `PERMISSION_DENIED` / `UNAVAILABLE`（不覆盖已有标志） | `密钥链已锁定` / `不可用` | 解锁后重测、复制安装命令 | `credential_available` |
| `binary_ready` | 官方 SHA-256 校验通过且主程序与 `pdfium`/`fonts/` 完整存在 | `已就绪` / `Ready` | 正常运行、检查更新 | `binary_updating` |
| `binary_updating` | 流式下载/校验/排干热切换进行中 | `正在更新引擎…` / `Updating…` | 查看进度、取消清理 `.tmp` | `binary_ready` / `binary_failed` |
| `binary_failed` | 网络/校验和/SHA-256/文件锁/架构错误（带非空 `diagnostic`） | `组件下载或替换受阻` | 使用代理重试、查看原因 | `binary_updating` |

### 2.3 跨端 IPC / RPC 路由与错误码契约
| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `auth status` | `Deferred`（Linux `secret-tool` ≤5s 超时防护） | `[kind?, "--profile", p?, "--json"]` → `{ schema_version, credentials: [{ kind, profile, state, source, backend, remediation_code }] }` | `[x]` |
| `auth set` | `Immediate`（Win/macOS）/ 带超时 `Deferred`（Linux） | `[kind, "--stdin", "--replace"?, "--profile", p?, "--json"]` + `stdin: secret` → `{ schema_version, kind, profile, state, source }` | `[x]` |
| `auth delete` | 同上 | `[kind, "--yes", "--profile", p?, "--json"]` → `{ schema_version, kind, profile, deleted, environment_override_present }` | `[x]` |
| `native.provider.models` | `Deferred` + 遵守代理 | `{ service: "trans"\|"embed", base_url, api_key? }` → `{ models[], total, elapsed_ms }` | `[x]` |
| `native.provider.test` | `Deferred` + 遵守代理 + 实测 | `{ service: "trans"\|"embed"\|"ocr"\|"easyscholar", provider?, base_url?, model?, api_key? }` → `{ reachable, endpoint_reachable?, model_found?, latency_ms, message }` | `[x]` |
| `ocr test-connection` / `embed test-connection` / `embed list-models` | `Deferred` + 遵守代理 | `["ocr"\|"embed", verb, "--json"]` → `{ passed?, dimension?, latency_ms?, models?, error?, fix? }` | `[x]` |

- **错误码 → ERP 恢复映射**（遵守 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)）：
  - `CREDENTIAL_MISSING` → 行内状态槽（`warn`）→ 尚未配置 API 密钥 → CTA「聚焦密钥框 / 获取密钥」；
  - `CREDENTIAL_BACKEND_LOCKED` → 行内状态槽 + 顶栏提示（不清空已有标志）→ 系统密钥链已锁定 → CTA「重新检测 / 查看解锁步骤」；
  - `CREDENTIAL_BACKEND_UNAVAILABLE` → 行内状态槽（`err`）→ 未检测到系统密钥链 → CTA「复制 `libsecret-tools` 安装命令」；
  - `CREDENTIAL_PERMISSION_DENIED` → 行内状态槽（`err`）→ 系统拒绝访问密钥链 → CTA「重新保存」；
  - `CREDENTIAL_CONFLICT` → 行内状态槽 / Notice（`warn`）→ 密钥链已存在有效密钥，已保留现值 → CTA「保持现有 / 手动更换」；
  - `PROVIDER_UNREACHABLE` / HTTP 401 / 403 / 404 → 精确分流（认证失败/网络超时/不含所选模型）→ CTA「更换密钥 / 拉取模型 / 检查代理」；
  - `BINARY_DOWNLOAD_FAILED` / `UNSUPPORTED_ARCH` → Express 代理恢复卡 / 组件行内错误槽（附真实原因）→ CTA「使用代理重试 / 稍后重试」。
- **跨表面同步与三轴预算**（遵守 `XC-2026-002` / `XC-2026-003` / `XC-2026-004`）：
  - 归档流式落盘（`httpsDownloadToFile`）+ 流式 SHA-256（`sha256FileAsync`），避免 140 MB 常驻 Electron 堆内存；单文件解压上限 `256 MB`、总量 `512 MB`；
  - `~/.paperforge/bin/` 自动回收旧版本二进制与超 1h `.tmp`；HTTP 探针硬超时 8–15s，`secret-tool` 硬超时 ≤5s。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · Wave 2 实时同步）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **非阻塞并发调度、代理穿透与 `secret-tool` 超时** | 探针/拉模型走 `Deferred`、`ureq` 走代理并绕过 loopback/`NO_PROXY`、Linux `secret-tool` ≤5s 超时 | `[x]` | ✅ **GAP-SET-01 (已闭合)**：`crates/paperforge-daemon/src/platform.rs:894-989` 新增 `http_agent_builder` / `resolve_proxy_url` / `should_bypass_proxy`（`ureq::Proxy::new` 已编译启用）；接入 `crates/paperforge-daemon/src/tool_bridges.rs:4409,4735,4855` 与 `crates/paperforge-daemon/src/probe_ops.rs:1060,1239,1755,1875,1957`；`crates/paperforge-daemon/src/main.rs` 将 `native.provider.{models,test}`、`ocr/embed test-connection`、`embed list-models` 与 `auth` CLI 迁入 6-worker `Deferred` 池。<br>✅ **GAP-SET-07 (已闭合)**：`crates/paperforge-daemon/src/auth_ops.rs:615-755` 为 Linux `secret-tool`（`lookup`/`store`/`clear`）接入 5s `run_cmd_with_timeout` 强杀回收，且 `crates/paperforge-daemon/src/main.rs` 将 `auth` CLI 移出主 RPC 线程。回归：`proxy_bypass_skips_loopback_and_no_proxy_hosts`、`secret_tool_timeout_kills_and_reaps_hanging_child`（325/325 PASS）。 |
| **B2** | **诚实状态探针（零假绿）** | `native_pdf` / `local_onnx` / MinerU / PaddleOCR / EasyScholar / `embed.status` / `probe_installation` 均实测真实依赖 | `[x]` | ✅ **GAP-SET-02 (已闭合)**：本地 ONNX 校验 `resolve_embed_binary()` + `default_models_dir`/`has_local_model_files`（`crates/paperforge-daemon/src/tool_bridges.rs:4606-4638`、`crates/paperforge-daemon/src/embed_bridge.rs` 返回 `available = binary_available && model_ready`）；`native_pdf` 校验 `resolve_sibling_ocr_rs_bin`（`crates/paperforge-daemon/src/tool_bridges.rs:4806-4826`、`crates/paperforge-daemon/src/probe_ops.rs:989-1023`）；MinerU 使用 `resolve_mineru_probe_endpoint` + `{}` 请求体，拒绝 HTTP `400`/`422` 并校验 HTTP `200` JSON `code ∈ {0, 200}`（`crates/paperforge-daemon/src/tool_bridges.rs:4828-4938`、`crates/paperforge-daemon/src/probe_ops.rs:1120-1168`）；PaddleOCR 拦截 `401\|403`、拒绝 `400`/`422` 并校验 JSON（`crates/paperforge-daemon/src/probe_ops.rs:1275-1350`）；EasyScholar 强制 `api_code == Some(200)`（`crates/paperforge-daemon/src/tool_bridges.rs:4754`）。回归：`warm_stdio_roundtrip_reuses_pid_and_respawns_after_crash`、`mock_http_ocr_and_embed_test_connection_and_list_models`（325/325 PASS）。 |
| **B3** | **OS 密钥链、Profile 一致性与 IPC 契约** | Win/macOS 安全隔离、Profile 回退一致、`tests/ipc_route_manifest.json` 载荷与公开 API 完整 | `[x]` | ✅ Windows `CredWriteW` 与 macOS `Security.framework` 原生读写/回读/回滚：`crates/paperforge-daemon/src/auth_ops.rs:371-413,485-602,882-918`。<br>✅ **GAP-SET-06b (已闭合)**：`crates/paperforge-daemon/src/tool_bridges.rs:4509-4516,4629-4644,4719` 与 `crates/paperforge-daemon/src/probe_ops.rs:1620,1959` 统一使用 `auth_ops::read_secret_with_fallback`，`crates/paperforge-daemon/src/probe_ops.rs:2356-2360` `probe_ocr_native` 补充 MinerU 环境变量检测。<br>✅ **GAP-SET-09 (已闭合)**：`tests/ipc_route_manifest.json:118-119` 修正为 `"service"`、`140` 修正为 `"job_id"`；`paperforge/plugin/src/client/paperforge-client.ts` `authStatusAll()` 保留 `states[kind] = "unknown"` 与 `backendLocked: true`；`paperforge/plugin/src/client/paperforge-client.ts` 暴露公开 `authDeleteSecret(slot)`；`paperforge/plugin/src/client/paperforge-client.ts` `nativeProviderModels()` 改为 `_rpcDataWithError` 透传 `{ ok: false, error_code, error, models: [], total: 0, elapsed_ms: 0 }`。回归：`wave2-client-services-closed-loop.test.ts` + IPC 门禁 PASS。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **密钥迁移、锁屏保活与错误码映射** | 生产包启用旧密钥迁移、锁屏不误清标志、多旧 ID 全部回读后清理、`CREDENTIAL_*` 下划线规范映射 | `[x]` | ✅ **GAP-SET-03 ②③ (已闭合)**：`paperforge/plugin/esbuild.config.mjs:84-85` 保留 `PF_INCLUDE_GALLERY: prod ? "0" : "1"` 并新增 `PF_ENABLE_LEGACY_MIGRATION: "1"`；`paperforge/plugin/src/settings.ts` 解耦旧密钥迁移开关并接入 `verifyCredential` 回读验证；`paperforge/plugin/src/main.ts` `syncCredentialFlagsFromKeyring()` 在 `states[slot] === "unknown"` 或 `backendLocked === true` 时保留既有 `_*_configured` 标志。<br>✅ **GAP-SET-14 (已闭合)**：`paperforge/plugin/src/services/secret-storage.ts:71,208` 新增可选 `verifyCredential` 回读校验并在清理前遍历所有旧 ID。<br>✅ **GAP-SET-15 ① (已闭合)**：`paperforge/plugin/src/services/ui-reaction-registry.ts:46,112` `canonicalCredentialSubcode()` 同时兼容下划线 `CREDENTIAL_*` 与点号 `credential.*` 并提供双语文案。回归：`wave2-client-services-closed-loop.test.ts`。 |
| **F2** | **守护进程与伴随二进制安全下载/热升级、系统代理与退役边界** | 官方校验和、SHA-256、Windows 文件锁全覆盖免疫、失败诊断透传、`bundleRootFiles`/`fonts/` 完整性、常规升级排干、`system-proxy.ts` 与 `python-bridge.ts` 边界 | `[x]` | ✅ PF-SEC-001 官方 `github.com` 校验和、纯 Node `zlib` 路径穿越防护与版本化 `paperforge-daemon` 防锁已闭合；4 伴随版本锁定 `paperforge-ocr-rs v0.2.2` / `paperforge-trans v0.4.4` / `paperforge-fetch v0.1.7` / `paperforge-embed v0.2.0`。<br>✅ **GAP-SET-08 + Wave A 原子替换全覆盖已闭合**：`paperforge/plugin/src/services/native-daemon.ts#replaceFileAtomicWithRetry`（`:228`）与 `#renamePathWithRetry`（`:293`，在 `paperforge/plugin/src/services/companion-bins.ts` `:48` 重导出）已在 Wave A 覆盖 `paperforge/plugin/src/services/native-daemon.ts`（`syncStableDaemonEntry` `:329`/`:359`、meta/binary 替换 `:1254, :1296, :1319`）与 `paperforge/plugin/src/services/companion-bins.ts`（`writeMetaAtomic` `:330`/`:334`、skills 目录替换 `:2062, :2065, :2074`）全部原裸 `fs.renameSync` 调用点；`hasRequiredBundleAssets()` 守卫 12h 快速路径；`getLastNativeDaemonError()` 保留下载/SHA-256 诊断；`existingPath !== null` 必调 `opts.onReplace` 排干切换；`paperforge/plugin/src/services/system-proxy.ts#buildProxyEnvOverlay` / `#resolveElectronSessionProxy` 与 `paperforge/plugin/src/services/python-bridge.ts#classifyError`（零 Python 执行退役边界）对齐。回归：`wave2-client-services-closed-loop.test.ts`。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生 & 脚本检查 | `python3 -I scripts/check_closed_loop_hygiene.py && node --check paperforge/plugin/esbuild.config.mjs` | `[x]` | PASS：闭环卫生与构建脚本语法检查通过 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | PASS：`87 CLI routes, 50 RPC ops, 2 job kinds — 100% registered.`（`native.provider.{models,test}` 已对齐 `"service"`、`storage.op.cancel` 对齐 `"job_id"`） |
| Rust 全量测试 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | PASS：`325/325` Rust 单测通过（含 `proxy_bypass_skips_loopback_and_no_proxy_hosts`、`secret_tool_timeout_kills_and_reaps_hanging_child`、`warm_stdio_roundtrip_reuses_pid_and_respawns_after_crash`、`mock_http_ocr_and_embed_test_connection_and_list_models`） |
| 插件构建、Typecheck、Vitest | `npm run build && npx tsc --noEmit && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[x]` | PASS：`1,467/1,467` Vitest 通过（含 `wave2-client-services-closed-loop.test.ts`）；TS 0 错 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | PASS：`4/4` Chromium UI 混沌套件通过 |

- **真机待确认项**：
  - [ ] **Windows 真机**：`paperforge-embed`/`paperforge-ocr-rs` 运行期间触发伴随升级不因 `.exe` 占用失败；重启后验证 Windows Credential Manager 密钥 100% 保留；
  - [ ] **macOS 真机**：锁定登录钥匙串提示「系统密钥链已锁定」且不覆写标志为 `false`；开启系统代理测试 OpenAI 连通性正常穿透；
  - [ ] **Linux 真机**：无 `secret-tool` / 锁定 GNOME Keyring 下 `auth status` ≤5s 返回 `CREDENTIAL_BACKEND_UNAVAILABLE` / `CREDENTIAL_BACKEND_LOCKED` 不卡死 Daemon。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实测锚点 / 盲区与处置说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | Rust 探针与 `auth` 已迁 `Deferred` 池；TS 侧 `native-daemon.ts:1037-1138` 与 `companion-bins.ts:1183-1220, 1910-2066` 已为 `ensureNativeDaemonDownloaded`/`ensureCompanionBinary`/`ensureSkillsBundleDownloaded` 补齐模块级单飞锁（`finally` 释放）。 |
| **2. 异常 / 坏数据 / 代理 / 崩溃恢复** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `system-proxy.ts`、`platform.rs:894-989`、`auth_ops.rs:615-755`（5s 超时）与 SHA-256 fail-closed 均已闭环；`native-daemon.ts:1037-1138` / `companion-bins.ts:1910-2066` 在 `proxyUrl` 非空时绕过 `fetchBuffer`，且 `settings.ts:18, 2640` 透出 `getLastNativeDaemonError()`。 |
| **3. Windows 平台特性与句柄锁** | ⚠️ 已知边界 | `auth_ops.rs:321-395` 使用独立复合靶名 `<username>@paperforge` 防串写，`replaceFileAtomicWithRetry` 覆盖全部替换点；已知边界：Win32 `CredWriteW` 存在 2560B（1280 UTF-16 字符）blob 上限；真机运行中 `.exe` 热替换待实机签收。 |
| **4. 规模 / 内存 / 性能边界** | ✅ 已闭环 | `companion-bins.ts:380` 流式落盘 + `sha256FileAsync` 流式哈希，单文件解压 `256 MB` / 总量 `512 MB` 硬顶；12h TTL 跳过重复外网校验且仍检查 `hasRequiredBundleAssets()`。 |
| **5. UX / CJK / IME / 窄窗 / 焦点 / 诚实文案** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 零假绿探针（`tool_bridges.rs:4606-4938` / `probe_ops.rs:989-1350`）与 `authStatusAll` `unknown`/`backendLocked` 保活已闭环；`ui-reaction-registry.ts:134-160` 已补齐密钥恢复 CTA 与 `stage="save"` 文案分流。 |
| **6. 安全 / 凭据卫生 / 供应链完整性** | ✅ 已闭环 | 官方 `github.com` `checksums.txt`/`SHA256SUMS.txt` fail-closed（绝不从镜像取校验和）、纯 Node ZIP/tar.gz 路径穿越与软链拒绝、`secret-storage.ts:71,208` 回读校验后再清理全部旧 ID；`python-bridge.ts` 零 `child_process`（ADR-024）。 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 2026-12-29 Wave 1 审计归档快照 拆出原子 RFC `FS-2026-005C` | 完整承接 `GAP-SET-01`/`02`/`03 ②③`/`06b`/`07`/`08`/`09`/`14`/`15 ①`，双向互链 `XC-2026-004`、`XC-2026-005` 与 `FS-2026-005A` | 待补 Rust / Vitest / 三平台真机回归验证 | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环修复与验证 | 闭合 `GAP-SET-01`/`02`/`03 ②③`/`06b`/`07`/`08`/`09`/`14`/`15 ①` | 覆盖 `crates/paperforge-daemon/src/platform.rs`、`crates/paperforge-daemon/src/auth_ops.rs`、`crates/paperforge-daemon/src/probe_ops.rs`、`crates/paperforge-daemon/src/tool_bridges.rs`、`crates/paperforge-daemon/src/embed_bridge.rs`、`crates/paperforge-daemon/src/main.rs`、`esbuild.config.mjs`、`paperforge/plugin/src/services/companion-bins.ts`、`paperforge/plugin/src/services/native-daemon.ts`、`paperforge/plugin/src/services/secret-storage.ts`、`paperforge/plugin/src/services/ui-reaction-registry.ts`、`paperforge/plugin/src/client/paperforge-client.ts`、`tests/ipc_route_manifest.json`；`status` 推进至 `verifying`，保留三平台 Keychain 真机项 `[ ]` | `325/325` Rust、`1,467/1,467` Vitest（含 `wave2-client-services-closed-loop.test.ts`）、`4/4` Chromium UI chaos、`87 CLI / 50 RPC / 2 job` IPC 门禁 PASS | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与 6 维盲区盘点 | 补齐「§0 闭环状态总览」与「6 维边缘场景审查清单」，深查 Windows 密钥链、代理覆盖与并发下载竞态 | 发现 2 项独立 P1 盲区：① `companion-bins.ts`/`native-daemon.ts` 缺并发下载单飞锁；② `native-daemon.ts:1089-1097`/`companion-bins.ts:1951` `fetchBuffer` 覆盖 `proxyUrl` + `getLastNativeDaemonError()` 无调用方；同步关联 `ui-reaction-registry.ts:127-146` 与 Win32 2560B blob 平台边界 | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭单飞锁、`proxyUrl` 绕过与诊断/CTA 3 项 P1 盲区（并加固 `auth_ops.rs:114-132` 测试密钥隔离） | `native-daemon.ts:1037-1138`、`companion-bins.ts:1183-1220,1910-2066`、`settings.ts:18,2640`、`ui-reaction-registry.ts:134-160`、`auth_ops.rs:114-132` 落地并补单测 | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471**（含 `tests/loop2-ts-closer.test.ts`）+ Preflight **12/12** + IPC **87 CLI / 58 RPC / 2 job** 全绿 | `working-tree` |
