---
rfc_id: FS-2026-005C-credentials-keyring-and-companion-updater
title: "OS 密钥链凭据、非阻塞代理探针与守护进程/伴随二进制安全升级"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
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
---

# [FS] OS 密钥链凭据、非阻塞代理探针与守护进程/伴随二进制安全升级 活 RFC 与闭环设计文档

> **使用说明**：本 RFC 聚焦跨平台 OS 密钥链凭据安全与老版本迁移、非阻塞且遵守代理的连通性/模型探针（零假绿）、以及 `paperforge-daemon` 与 4 个伴随二进制（`embed` / `ocr-rs` / `fetch` / `trans`）安全下载与热升级（T3）。
> Daemon 非阻塞调度引用 [XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)，禁假绿探针与统一错误码映射引用 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)，上层 Settings V2.1 表单交互见 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **阻塞主线程与无视代理**：`native.provider.models`、`native.provider.test` 与 `ocr/embed test-connection` 在 Rust Daemon 主线程同步执行 8–15s 网络请求，卡死全库并发；且 `ureq` 未启用 `proxy-from-env`，所有后端探针无视代理。Linux `secret-tool` 同步阻塞主线程且无超时，D-Bus/钥匙环锁定时永久挂死守护进程。
  2. **多处假绿探针**：`native_pdf` 与本地 ONNX 跳过二进制/权重检查即返回通过；MinerU 测试误发 PaddleOCR 地址并放行 HTTP 400；`trans`/`embed` 仅测免鉴权 `GET /models`；EasyScholar 缺 `api_code` 判绿；`probe_installation_native` 无条件报 `ready`。
  3. **锁屏误清与迁移变死代码**：生产构建 `PF_INCLUDE_GALLERY="0"` 剪掉了 `_migrateLegacyCredentials`；`authStatusAll()` 将锁定/拒绝/不可用折叠为 `false`，锁屏时把 4 个 `_*_configured` 标志误刷成 `false`；`secret-storage.ts` 迁移首个匹配旧 ID 即返回；错误码点/下划线失配导致恢复文案退化；`tests/ipc_route_manifest.json` 字段名写 `"kind"` 而非 `"service"`。
  4. **伴随热升级锁冲突与吞错**：Windows 并发运行升级时 `renameSync` 直接覆盖运行中 `.exe` 报错；网络/SHA-256 异常被吞掉不写入 `_lastCompanionErrors` / `onDiagnostic`；12h 快速路径跳过 `pdfium` 与 `fonts/` 完整性检查；常规版本升级跳过 `runWithTransportSwap` 排干。
- **端到端闭环体验目标**：所有密钥严格落盘 OS 密钥链、锁屏不误清、老用户生产包无损迁移；所有网络探针与 `secret-tool` 非阻塞、走代理、零假绿；二进制升级严格校验官方 SHA-256、免疫 Windows 文件锁、透传真实诊断并安全排干切换。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`auth_ops.rs`、`probe_ops.rs`、`tool_bridges.rs`（`ProviderBridge`）、`embed_bridge.rs`、`main.rs`（RPC 调度）、`Cargo.toml`（`ureq` feature）。
  - 前端与构建（`paperforge/plugin/`）：`src/services/secret-storage.ts`、`src/services/native-daemon.ts`、`src/services/companion-bins.ts`、`src/services/ui-reaction-registry.ts`、`src/client/paperforge-client.ts`、`src/main.ts`（`syncCredentialFlagsFromKeyring`）、`src/settings.ts`（迁移入口与删除调用）、`esbuild.config.mjs`、`tests/ipc_route_manifest.json`。
- **Non-Goals**：Settings V2.1 表单 UI 与配置 Schema v2 归属 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)；Express 引导 UI 与代理框透传归属 [FE-2026-005B-express-onboarding-and-welcome.md](FE-2026-005B-express-onboarding-and-welcome.md)；不重写伴随引擎内部算法。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)：`native.provider.*`、`ocr/embed test-connection` 与 Linux `secret-tool` 必须走 `Deferred` 与硬超时；
  - [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)：零假绿探针、`CREDENTIAL_*` 错误码透传与可执行恢复引导。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- **凭据链路**：`Settings / 迁移触发` → `auth set <kind> --stdin --replace` → Daemon `auth_ops.rs`（Win `CredWriteW` / macOS `Security.framework` / Linux `secret-tool` ≤5s 超时）写入并回读校验（绝不回显明文）→ `auth status --json` 返回规范 `state`（保留 `backend_locked`/`permission_denied`/`backend_unavailable`）→ `paperforge-client.ts` 透传而非折叠为 `false` → 前端按 `XC-2026-005` 渲染解锁/安装引导。
- **探针链路**：`点击测试连接 / 拉取模型` → `native.provider.test` / `native.provider.models` / `ocr|embed test-connection`（均 `Deferred` + 代理穿透 + 实测真实依赖/鉴权/模型存在性）→ 返回真实延迟、模型列表或精确 HTTP/错误码。
- **二进制升级链路**：`native-daemon.ts` / `companion-bins.ts` 从官方 `github.com` 流式下载 `checksums.txt`/`SHA256SUMS.txt` + 归档 → 流式 SHA-256 校验（单文件上限 `256 MB`、总量 `512 MB`）→ 校验 `bundleRootFiles`（`pdfium`）与 `bundleSubdirs`（`fonts/`）→ 版本化路径或原子排干切换（`runWithTransportSwap`）→ 失败必写入 `_lastCompanionErrors` 并触发 `onDiagnostic`。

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

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **非阻塞并发调度、代理穿透与 `secret-tool` 超时** | 探针/拉模型走 `Deferred`、`ureq` 启用 `proxy-from-env`、Linux `secret-tool` ≤5s 超时 | `[ ]` | ❌ **GAP-SET-01 (P0)**：`crates/paperforge-daemon/src/main.rs:1126-1133`（`native.provider.models` / `native.provider.test`）与 `main.rs:1345-1356`（`ocr/embed test-connection`）均走 `DispatchOutcome::Immediate` 同步执行 8–15s 网络请求，卡死全 Daemon 并发；且 `crates/paperforge-daemon/Cargo.toml:28` 编译 `ureq` 未启用 `proxy-from-env`，`tool_bridges.rs:4369,4695,4826` 与 `probe_ops.rs:1050,1232,1670,1792,1875` 均未配置代理，导致所有后端连通性测试无视用户代理。<br>❌ **GAP-SET-07 (P1)**：`crates/paperforge-daemon/src/auth_ops.rs:643-728` Linux `secret-tool` 通过 `Command::output()` / `wait_with_output()` 同步运行于 `main.rs:1316` 主线程且**无超时**，D-Bus/钥匙环锁定时将永久卡死守护进程。 |
| **B2** | **诚实状态探针（零假绿）** | `native_pdf` / `local_onnx` / MinerU / PaddleOCR / EasyScholar / `embed.status` / `probe_installation` 均实测真实依赖 | `[ ]` | ❌ **GAP-SET-02 (P0)**：① `tool_bridges.rs:4559-4571`（`embed` 本地模式）与 `4769-4778`（`ocr` `native_pdf`）及 `probe_ops.rs:977-988` 未检查 `paperforge-embed` / ONNX 模型 / `paperforge-ocr-rs` 文件存在性即返回 `reachable: true` / `passed: true`；② `tool_bridges.rs:4779-4856` 测试 MinerU 时误回退 `paddleocr_job_url` 并发送 PaddleOCR 载荷，对 HTTP 400 无条件放行且未解析 HTTP 200 响应体错误码；`probe_ops.rs:1110-1119,1290-1298` 同样把 HTTP 400/422 当通过且 PaddleOCR `1269-1279` 漏判 403；③ `tool_bridges.rs:4625-4662` 对 `trans`/`embed` 仅测 `GET /models`（免鉴权/欠费中转站假绿），EasyScholar `4716` 把 `api_code.is_none()` 判绿；④ `embed_bridge.rs:1217-1252` 仅查二进制存在即报 `available: true`（不查 `~/.paperforge/models/` 权重）；⑤ `probe_ops.rs:1947-1976` `probe_installation_native` 无条件报 `ready`。 |
| **B3** | **OS 密钥链、Profile 一致性与 IPC 契约** | Win/macOS 安全隔离、Profile 回退一致、`ipc_route_manifest.json` 载荷与公开 API 完整 | `[ ]` | ✅ Windows `CredWriteW` 独立 `<username>@paperforge` 槽位与 macOS `Security.framework` 原生读写、写入后回读校验及失败回滚已闭合：`auth_ops.rs:371-413,485-602,882-918`。<br>❌ **GAP-SET-06b (P1)**：`tool_bridges.rs:4477,4603` 与 `probe_ops.rs:1879` 读密钥仅查 `"default"` 或不回退 `default`（与 `probe_ops.rs:1663` 的 `read_secret_with_fallback` 不一致）；`probe_ops.rs:2276` 漏检 MinerU 环境变量。<br>❌ **GAP-SET-09 (P1)**：① `tests/ipc_route_manifest.json:105-106` 探针字段名写 `"kind"` 而 `tool_bridges.rs:4438,4510` 读 `"service"`，导致 L1/L4 探针仅命中校验错；② `paperforge-client.ts:3560-3578` `authStatusAll()` 将 `backend_locked`/`permission_denied`/`backend_unavailable` 全部折叠为 `false`；③ `paperforge-client.ts:7017-7039` `nativeProviderModels()` 吞掉 RPC 错误为 `null`；④ `PaperForgeClient` 缺失公开 `authDeleteSecret()`（`settings.ts:13911-13923` 依赖私有 `_executePfResult`，缺方法时静默返回 `{ ok: true }`）。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **密钥迁移、锁屏保活与错误码映射** | 生产包启用旧密钥迁移、锁屏不误清标志、多旧 ID 全部回读后清理、`CREDENTIAL_*` 下划线规范映射 | `[ ]` | ❌ **GAP-SET-03 ②③ (P0)**：② `paperforge/plugin/esbuild.config.mjs:84` 在生产构建注入 `PF_INCLUDE_GALLERY="0"`，导致 `settings.ts:13644,13681` `_migrateLegacyCredentials` / `_collectLegacyMigrations` 在生产包直接 `return` 变成死代码；③ `main.ts:8909-8934` `syncCredentialFlagsFromKeyring()` 因 `authStatusAll()` 折叠锁定态为 `false`，锁屏时把 4 个 `_*_configured` 标志全覆盖成 `false`。（`GAP-SET-03` ① `saveSettings()` 见 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)。）<br>❌ **GAP-SET-14 (P2)**：`paperforge/plugin/src/services/secret-storage.ts:131-189` 迁移首个匹配旧 ID 即返回（残留次级旧 ID）且清除前未独立回读 `auth status`。<br>❌ **GAP-SET-15 ① (P1)**：`paperforge/plugin/src/services/ui-reaction-registry.ts:86-97` 匹配点号 `credential.` 而 Rust `auth_ops.rs:44-57` 发下划线 `CREDENTIAL_*`，导致密钥链锁屏/无后端/拒绝访问全退化为通用报错。（`GAP-SET-15` ②③ CTA 渲染见 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)。） |
| **F2** | **守护进程与伴随二进制安全下载/热升级** | 官方校验和、SHA-256、Windows 文件锁免疫、失败诊断透传、`bundleRootFiles`/`fonts/` 完整性、常规升级排干 | `[ ]` | ✅ PF-SEC-001 官方 `github.com` 校验和、纯 Node `zlib` 路径穿越防护、版本化 `paperforge-daemon` 防 Windows `.exe` 锁已闭合：`paperforge/plugin/src/services/native-daemon.ts:1040-1167`、`companion-bins.ts:551-1061,1234-1260`。<br>❌ **GAP-SET-08 (P1)**：① `companion-bins.ts:804,1054,1414` 直接 `renameSync` 覆盖运行中 `destPath`，Windows 并发运行升级报 `EPERM`/`EBUSY` 失败；② `companion-bins.ts:1249-1260,1319-1443` 与 `native-daemon.ts:1049-1054,1168` 吞掉网络/校验和/SHA-256 异常，不写入 `_lastCompanionErrors` 也不回调 `onDiagnostic`；③ `companion-bins.ts:1195-1208` 12h 快速路径未核验 `bundleRootFiles`（`pdfium.dll`/`libpdfium.*`）与 `fonts/` 存在性；④ `native-daemon.ts:1145-1164` 仅在 `repairingSamePath` 时调用 `opts.onReplace`（`runWithTransportSwap`），常规版本升级跳过排干。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待 `GAP-SET-01`/`02`/`03 ②③`/`06b`/`07`/`08`/`09`/`14`/`15 ①` 修复后复跑 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 待修 `GAP-SET-09`（`tests/ipc_route_manifest.json` `"kind"` → `"service"`）后复跑 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待补 Deferred 非阻塞、代理穿透、诚实探针、Linux `secret-tool` ≤5s 超时与 Profile 回退单测 |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 待补生产包密钥迁移、`authStatusAll` 锁屏保活、`authDeleteSecret`、伴随升级错误透传与 `CREDENTIAL_*` 映射单测 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待联调核验锁屏降级与伴随安装失败 ERP 槽 |

- **真机待确认项**：
  - **Windows 真机**：`paperforge-embed`/`paperforge-ocr-rs` 运行期间触发伴随升级不因 `.exe` 占用失败；重启后验证 Windows Credential Manager 密钥 100% 保留；
  - **macOS 真机**：锁定登录钥匙串提示「系统密钥链已锁定」且不覆写标志为 `false`；开启系统代理测试 OpenAI 连通性正常穿透；
  - **Linux 真机**：无 `secret-tool` / 锁定 GNOME Keyring 下 `auth status` ≤5s 返回 `CREDENTIAL_BACKEND_UNAVAILABLE` / `CREDENTIAL_BACKEND_LOCKED` 不卡死 Daemon。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 `PF-20261229-fs-settings-onboarding-credentials-runtime` 拆出原子 RFC `FS-2026-005C` | 完整承接 `GAP-SET-01`/`02`/`03 ②③`/`06b`/`07`/`08`/`09`/`14`/`15 ①`，双向互链 `XC-2026-004`、`XC-2026-005` 与 `FS-2026-005A` | 待补 Rust / Vitest / 三平台真机回归验证 | `pending-closure` |
