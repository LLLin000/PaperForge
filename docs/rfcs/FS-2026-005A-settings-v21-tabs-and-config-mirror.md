---
rfc_id: FS-2026-005A-settings-v21-tabs-and-config-mirror
title: "Settings V2.1 六标签页控制中心与 Config/data.json 镜像同步"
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
  - XC-2026-008-uikit-primitives-theme-and-vault-store
  - FE-2026-005B-express-onboarding-and-welcome
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - FS-2026-001C-ocr-artifacts-conflicts-and-upgrades
  - FS-2026-005C-credentials-keyring-and-companion-updater
  - FS-2026-008A-vault-migration-barrier-and-rollback
contracts:
  - "CFG-001"
  - "CFG-002"
  - "CFG-003"
  - "CFG-004"
  - "CFG-006"
  - "CFG-007"
  - "CFG-008"
  - "CFG-010"
  - "CFG-013"
  - "RT-009"
  - "STATE-011"
---

# [FS] Settings V2.1 六标签页控制中心与 Config/data.json 镜像同步 活 RFC 与闭环设计文档

```yaml rfc-status
module: "设置与安装向导"
ceo_summary: "6 标签页设置中心、历史明文密钥剥离与串行保存已闭环；待桌面窄窗与自定义 configDir 真机复核。"
stage: ci_green
owned_paths:
  - "paperforge/plugin/src/settings.ts"
  - "paperforge/plugin/src/settings-v21-layout.ts"
  - "crates/paperforge-daemon/src/config_ops.rs"
release_gates:
  cuj_e2e: ["CUJ-01"]
  perf_budget: "Settings 6 Tabs 切换 < 50ms；saveSettings 串行队列"
  upgrade_compat: "兼容 schema v2 迁移与自定义 configDir"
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

> **使用说明**：本 RFC 聚焦 Settings V2.1 六标签页控制中心、`paperforge.json` Schema v2 与 `data.json` 双向镜像同步、决策树/目录预览对齐、窄容器 `@container` 布局及 WAI-ARIA 完整度（T3）。
> 首次引导弹窗与 Express Setup 代理恢复已拆归 [FE-2026-005B-express-onboarding-and-welcome.md](FE-2026-005B-express-onboarding-and-welcome.md)；OS 密钥链读写/迁移、非阻塞代理探针与守护进程/伴随二进制升级已拆归 [FS-2026-005C-credentials-keyring-and-companion-updater.md](FS-2026-005C-credentials-keyring-and-companion-updater.md)；Vault 升级迁移弹窗（`paperforge/plugin/src/views/upgrade-modal.ts`）与 `upgrade --*` RPC 归属 [FS-2026-008A-vault-migration-barrier-and-rollback.md](FS-2026-008A-vault-migration-barrier-and-rollback.md)；OCR 资产升级卡片（`asset-upgrade-card.ts`）与 `ocr.upgrades` 归属 [FS-2026-001C-ocr-artifacts-conflicts-and-upgrades.md](FS-2026-001C-ocr-artifacts-conflicts-and-upgrades.md)；跨表面状态总线与统一 ERP 降级分别引用 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) 与 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - `paperforge.json` Schema v2（`config_ops.rs:1369-1457` 原子锁 + 备份回滚 + `mineru_api_url` 注册）与插件 `data.json` 镜像（`_hydrateConfigMirrors` 全量 7 个 V2.1 字段回水且支持空串清空、未知键保留）已闭环；
  - Settings V2.1 6 个标签页冷启动诚实态（`probed` 门控、禁假绿）、Tab 2 Zotero 双写、分商密钥槽隔离与未保存草稿保护、WAI-ARIA `tablist/tab/tabpanel` 关联、`.pf-settings-scope` `@container` 窄窗折行均已落地；
  - 自动化验证：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**（含 `wave2-settings-upgrade-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`、`tests/loop2-ts-closer.test.ts`）、Chromium UI 混沌 **4/4**、Preflight **12/12 PASS**、IPC **87 CLI / 58 RPC / 2 job**。
- **✅ Loop 2 源码深审发现与修复闭环（2 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · 历史明文密钥剥离 + `vector_db_api_key` 写盘置空 + `saveSettings()` 串行写队列**（`paperforge/plugin/src/main.ts:29-42, 517, 9127-9139, 9325-9357`）：`loadSettings()` 与 `saveSettings()` 均剥离 `LEGACY_PLAINTEXT_SECRET_KEYS`、写盘前强制 `dataToSave.vector_db_api_key = ""`，并通过 `_saveSettingsChain` 串行化全部并发写盘。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · 密钥错误槽 CTA 激活与 `stage="save"` 精准文案分流**（`paperforge/plugin/src/services/ui-reaction-registry.ts:134-160`、`paperforge/plugin/src/i18n.ts:867-868, 2252-2253`）：仅在 `stage === "save"` 包裹 `err_secret_save_failed`，并为 `missing`/`input_required` 与 `backend_unavailable` 精准产出 `credential.focus_input` / `credential.copy_libsecret_cmd`（详见 [XC-2026-005](XC-2026-005-error-erp-honest-degradation.md)）。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：
    - [ ] 在真实 Windows/macOS/Linux Obsidian 桌面 ~640px 设置窗复核 6 Tabs 零裁切与深浅双主题对比度；
    - [ ] 在自定义 `configDir`（非 `.obsidian`）真机库中验证 `health_ops` 与 `data.json` 镜像读写一致。
  - **有意不做（Non-Goals / 延后边界）**：首次开箱引导归 [FE-2026-005B](FE-2026-005B-express-onboarding-and-welcome.md)；OS 密钥链底层与伴随升级归 [FS-2026-005C](FS-2026-005C-credentials-keyring-and-companion-updater.md)；Vault 升级迁移与 OCR 资产升级卡片分别归 [FS-2026-008A](FS-2026-008A-vault-migration-barrier-and-rollback.md) / [FS-2026-001C](FS-2026-001C-ocr-artifacts-conflicts-and-upgrades.md)；绝不引入 Python 强依赖（ADR-024）。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **配置漂移与升级丢键**：`saveSettings()` 仅拷贝 `DEFAULT_SETTINGS` 白名单键，跨版本回滚/升级静默抹掉未知键；`mineru_ocr_mode` 默认 `"vlm"` 与后端校验冲突，`mineru_api_url` 缺失于 `FIELD_SPECS`，`_hydrateConfigMirrors` 漏同步 6 个 V2.1 字段且 `if (val)` 无法清空已重置字段；Tab 2 Zotero「重扫」仅写 `data.json` 不写 `paperforge.json`。
  2. **冷启动假绿与缓存失配**：`kernelState === null` 时内核状态条默认显示「本地引擎 已就绪」且隐藏降级横幅；安装伴随组件后未失效 `kernel` 缓存；服务商切换未校验首步写盘成败即连写 `base_url`/`model`，且切换 Tab/服务商静默丢失未保存草稿。
  3. **多服务商槽位混淆与报错无恢复**：UI 上 PaddleOCR/MinerU 共用 `ocr` 槽、云端 Embedding/Translation 多商共用单槽，免密钥保存不删密钥链旧值；「拉取模型」未传未保存 `apiKey`；`applyReactionToSlot` 丢弃恢复按钮 `suggestedAction`。
  4. **桌面窄窗裁切与 WAI-ARIA 缺口**：Obsidian 默认 ~640px 设置窗内 `@media (max-width: 720px)` 永不触发，密钥行/路径行与长报错文案被右侧 `overflow: hidden` 裁切；`tablist/tab/tabpanel` 关联与 `<select>` 可访问名缺失。
- **端到端闭环体验目标**：
  - `paperforge.json` Schema v2 与 `data.json` 镜像原子对齐、升级零丢键；6 个标签页在 540–1440px 桌面设置窗与深浅双主题下零溢出、键盘与读屏完整可达；冷启动与错误态诚实透明并自带可执行恢复动作。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 前端（`paperforge/plugin/src/`）：`paperforge/plugin/src/settings-v21-layout.ts`（6 Tabs：`overview` / `zotero` / `ocr_embed` / `reading_trans` / `fetch` / `kernel_storage`）、`paperforge/plugin/src/settings.ts`（宿主与清理生命周期）、`paperforge/plugin/src/main.ts`（`saveSettings` / `_hydrateConfigMirrors`）、`paperforge/plugin/src/constants.ts`、`views/domain-preview.ts`、`services/setup-decision-tree.ts`、`paperforge/plugin/styles.css`（Settings V2.1 区块）。
  - 后端（`crates/paperforge-daemon/src/`）：`crates/paperforge-daemon/src/config_ops.rs`（`FIELD_SPECS`、原子锁与备份回滚）、`crates/paperforge-daemon/src/probe_ops.rs`（`local_embedding_enabled` 与模式判定一致性）、`crates/paperforge-daemon/src/health_ops.rs`（自定义 Obsidian `configDir` 兼容）。
- **Non-Goals**：
  - WelcomeModal、Express Setup、代理恢复卡与 `PaperForgeSetupWizardModal` 归属 [FE-2026-005B-express-onboarding-and-welcome.md](FE-2026-005B-express-onboarding-and-welcome.md)；
  - OS 密钥链底层读写/超时/迁移、HTTP 探针 `Deferred` 调度/代理穿透及 Daemon/伴随二进制安全下载升级归属 [FS-2026-005C-credentials-keyring-and-companion-updater.md](FS-2026-005C-credentials-keyring-and-companion-updater.md)；
  - Vault 升级迁移弹窗（`views/upgrade-modal.ts`）与 `upgrade --plan/--apply/--heal/--rollback`、`upgrade.finalize_*` RPC 归属 [FS-2026-008A-vault-migration-barrier-and-rollback.md](FS-2026-008A-vault-migration-barrier-and-rollback.md)（Settings 仅提供触发入口，不重复定义契约）；
  - OCR 资产增量升级卡片（`views/asset-upgrade-card.ts`）与 `ocr.upgrades`/`ocr.rebuild_structure`/`ocr.upgrade_clear_quarantine` 归属 [FS-2026-001C-ocr-artifacts-conflicts-and-upgrades.md](FS-2026-001C-ocr-artifacts-conflicts-and-upgrades.md)；
  - 不改动伴随引擎内部模型推理/抓取/翻译算法，不引入 Python 强依赖（ADR-024）。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)：跨表面事件广播（`paperforge:config-changed` / `paperforge:fetch-status-changed`）与缓存失效协议；
  - [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)：禁止冷启动假绿、统一 ERP 三段式文案与可执行恢复按钮。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- `Settings 顶栏 6 Tabs / Ribbon / 命令面板` → `paperforge/plugin/src/settings-v21-layout.ts`（渲染缓存帧-0 + 异步拉取权威状态）→ `cli.configSet` / `persistConfigField` → Daemon `crates/paperforge-daemon/src/config_ops.rs`（`paperforge.json.lock` + `paperforge.json.bak.<ts>` + `atomic_write_bytes` + 回读校验）→ 插件 `saveSettings()`（无损保留未知键）+ `_hydrateConfigMirrors` 全字段回水 → 依 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) 广播 `paperforge:config-changed` 并按 `origin` 防回环 → Base / Companion / Orb / PDF 阅读器同帧收敛；若写盘失败则控件立即回滚至旧值并渲染 ERP 行内恢复槽。

### 2.2 前后端唯一共享状态机（SSOT）

> 本表复用 `setup-decision-tree.ts` 与后端 `kernel.state` / `probe all` / `config validate` 统一词表；跨表面一致性遵循 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)，冷启动未返回时严禁默认 `ready`（遵守 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)）。

| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `express_setup` | `_setup_complete === false` 且非老库待升级，或未授权下载 | `快速连接文献库` / `Express setup` | 进入 [FE-2026-005B-express-onboarding-and-welcome.md](FE-2026-005B-express-onboarding-and-welcome.md) 引导 | `upgrading` / `configured` / `degraded_missing_bin` |
| `upgrading` | `daemonUpdating \|\| runtimeUpdating \|\| heavyCutoverPending \|\| vaultHealing \|\| assetUpgrading` | `资产升级中…` / `Upgrading…` | 查看进度、停止监听（禁误关） | `configured` / `ready` / `degraded_missing_bin` |
| `degraded_missing_bin` | `kernelState === null`（冷启动未连接）或 Daemon 离线/隔离/伴随缺失 | `引擎未连接` / `缺少本地组件` | 重试检测、前往 Tab 6 安装、复制隔离路径 | `upgrading` → `configured` |
| `degraded_invalid_key` | 当前服务商槽位凭据缺失/锁定/探测失败（详情见 [FS-2026-005C-credentials-keyring-and-companion-updater.md](FS-2026-005C-credentials-keyring-and-companion-updater.md)） | `密钥链已锁定` / `需更新密钥` | 更换/清除密钥、拉取模型、重新测试 | `configured` / `ready` |
| `configured` | Daemon 在线 + `paperforge.json` Schema v2 有效 + Zotero 目录已配，但待同步/待建向量 | `待同步文献` / `索引待建立` | 立即同步、重建向量、勾选集合 | `ready` |
| `ready` | Daemon 在线且兼容 + Vault 健康 + Zotero 已同步 + 所启用模式组件/密钥就绪 | `已就绪 · N 篇文献` / `Ready` | 日常修改配置、按需升级资产 | `upgrading` / `degraded_*` |

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `config list / get / set / unset / validate / migrate / init` | `Immediate`（`<2ms` 原子锁写盘） | `[verb, key?, val?, "--dry-run"?, "--json"]` → `{ schema_version: 2, revision, unknown_keys[], fields[] \| field \| changed }` | `[x]` |
| `probe <module\|all>` | `Immediate`（只读磁盘/DB，不假绿） | `["probe", "all"\|module, "--json"]` → `{ capability_state, user_state, severity, reason, primary_action, details }` | `[x]` |
| `doctor` / `runtime-health` | `Immediate`（零 Python，含 4 伴随状态） | `["doctor"\|"runtime-health", "--json"]` → `{ checks[], verdict, summary, layers, runtime, capabilities }` | `[x]` |
| `kernel.state` / `daemon.health` | `Immediate` | `{}` → `{ engine_capabilities: { daemon, ocr_rs, embed, trans, fetch, python_optional } }` | `[x]` |

> 注：Vault 升级 RPC（`upgrade --*` / `upgrade.finalize_*`）唯一定义见 [FS-2026-008A](FS-2026-008A-vault-migration-barrier-and-rollback.md)；OCR 资产升级 RPC（`ocr.upgrades` / `ocr.rebuild_structure` / `ocr.upgrade_clear_quarantine`）唯一定义见 [FS-2026-001C](FS-2026-001C-ocr-artifacts-conflicts-and-upgrades.md)。

- **错误码 → ERP 恢复映射**（遵守 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)）：
  - `config.migration_required` → Settings 顶部横幅 → 旧版格式需自动备份升级至 v2 → CTA「一键迁移配置」；
  - `config.invalid` / `config.unknown_key` → 行内状态槽（`err`）并回滚输入 → 配置值格式无效，已恢复为原设置 → CTA「恢复默认」；
  - `VAULT_UPGRADE_BARRIER_ACTIVE` → Banner / Modal 拦截（`warn`）→ 正在迁移文献库结构，完成后自动恢复操作 → CTA「查看升级进度」；
  - 伴随组件安装/Fetch 保存失败 → 行内错误槽（带真实 `diagnostic` 文本）→ 禁止仅显「安装失败/失败」→ CTA「重试 / 使用代理重试 / 检查配置」；
  - `applyReactionToSlot` 必须渲染 `rx.suggestedAction` 可执行 CTA，禁止丢弃恢复按钮。
- **跨表面同步与三轴预算**（遵守 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) / `XC-2026-003`）：
  - **受影响表面**：Settings 6 Tabs（变更后与顶栏/Tab 6 内核条同帧对齐，未保存草稿切换前保护）、Base（`zotero_selected_collections` / `domain_mode` / `journal_metrics_mode` 变更即刷新；升级屏障期间暂停同步）、Companion（凭据/伴随就绪即切换 CTA）、悬浮球 & 队列抽屉（Fetch 代理/Key 变更 `origin` 防回环刷新）、PDF/翻译/重构阅读器（只读镜像 `pdf_dark_mode_default` / `pdf_default_highlight_color` / `trans_*`）；
  - **配置无损兼容**：`saveSettings()` 保留未知键并维护 `.bak`，剥离明文历史密钥；`crates/paperforge-daemon/src/config_ops.rs` 通过 `paperforge.json.lock` + `paperforge.json.bak.<ts>`（含密钥时 `0600`）+ `atomic_write_bytes` 保留未知键并自动剥离明文；
  - **三轴预算**：`config list/set` `< 2ms`，Settings V2.1 切 Tab 帧-0 缓存命中 `< 16ms`；540px/680px 窄容器零裁切，使用 `@container` 而非窗口 `@media`；
  - **横向兄弟清单**：Settings V2.1 全部 6 个 Tab、`domain-preview.ts`、`asset-upgrade-card.ts`、`paperforge/plugin/src/views/upgrade-modal.ts`、`setup-decision-tree.ts`、`PaperForgeBaseView`、`PdfAnnotatorView`、`FloatingOrb`。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · Wave 2 源码实测对账）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **核心配置 Schema v2 与原子持久化** | `paperforge.json` 原子锁写盘、备份回滚、`FIELD_SPECS` 与插件默认值 100% 对齐、`_hydrateConfigMirrors` 全字段且支持清空 | `[x]` | ✅ 原子锁写盘与备份回滚：`crates/paperforge-daemon/src/config_ops.rs:1369-1457,1668-1748`。<br>✅ **GAP-SET-05 (已闭合)**：① `paperforge/plugin/src/constants.ts:218` 默认 `mineru_ocr_mode` 改为 `"auto"`；② `crates/paperforge-daemon/src/config_ops.rs:381-392,770-775` 在 `FIELD_SPECS` 注册 `mineru_api_url` 并接入 `validate_http_url`；③ `paperforge/plugin/src/main.ts` `_hydrateConfigMirrors` 全量回水 7 个 V2.1 字段（含 `vector_db_dimensions`、`mineru_api_url`、`trans_default_view`、`domain_mode`、`journal_metrics_mode`、`fetch_default_collection`、`fetch_unpaywall_email`）且支持空串清空。回归：`wave2-client-services-closed-loop.test.ts` + Rust 全量单测（325/325）。 |
| **B2** | **模式判定一致性与 `configDir` 兼容** | 后端 `local_embedding_enabled` 判定自洽，不硬编码 `.obsidian` 目录，路由与 `XC-2026-003/004/005` 对齐 | `[x]` | ✅ **GAP-SET-12 (后端部分，已闭合)**：`crates/paperforge-daemon/src/probe_ops.rs:203-211,1608,1695,2541` 统一复用 `is_local_embedding_mode` 消除 `embed_status_native` / `handle_embed_test_connection` / `probe_memory_native` 口径分歧；`crates/paperforge-daemon/src/health_ops.rs:34-62` 新增 `resolve_obsidian_config_dir` 兼容自定义 `configDir` 并在 `doctor`（`807-824`）加入 `PRAGMA quick_check`。回归：`doctor_runs_quick_check_and_honors_custom_obsidian_config_dir`（325/325 PASS）。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **升级无损保留、冷启动诚实态与跨表面真源** | `data.json` 保留未知键、Tab 2 双写同步、冷启动不假绿、安装后失效缓存、分商密钥槽隔离 | `[x]` | ✅ **GAP-SET-03a (已闭合)**：`paperforge/plugin/src/main.ts` 在 `loadSettings()` 捕获 `_unknownSettingsExtras` 并在 `saveSettings()` 无损保留未知/未来/旧版键。<br>✅ **GAP-SET-05b (已闭合)**：`paperforge/plugin/src/settings-v21-layout.ts` Tab 2 Zotero「重扫」经 `cli.configSet` 双写同步 `zotero_data_dir`。<br>✅ **GAP-SET-13 (已闭合)**：`paperforge/plugin/src/settings-v21-layout.ts` 冷启动未返回时显示冷静「检测中… / Checking…」（禁假绿）且降级横幅受 `probed` 门控；伴随组件安装后失效 `"kernel"` 缓存，`embed` 额外重探 `nativeEmbedStatus`。<br>✅ **GAP-SET-06 (已闭合)**：`paperforge/plugin/src/settings-v21-layout.ts` 免密钥保存调公开 `cli.authDeleteSecret?.()`（回退 `host.authDeleteSecret`）；「↻ 拉取模型」透传未保存 `apiKey` 草稿并经 `applyReactionToSlot` 显示结构化错误；以 `providerMetaKey`（`_ocr_`/`_embed_`/`_trans_configured_provider`）追踪服务商并在切换不匹配时给琥珀提示。<br>✅ **GAP-SET-10 ②③ (已闭合)**：`paperforge/plugin/src/settings-v21-layout.ts` Tab 3 冷启动激活 `native_pdf` 调用 `prependOption` + `host.refresh()`；embed/trans 服务商切换失败即中断回滚分段选中态并警告保留未保存密钥草稿。回归：`wave2-settings-upgrade-closed-loop.test.ts`。 |
| **F2** | **防御式布局、ERP、WAI-ARIA 与核心底座** | `@container` 替换 `@media`、4 档宽度零裁切、ERP 带可执行 CTA、完整 `tablist/tab/tabpanel`、生命周期清理、底座矩阵对齐 | `[x]` | ✅ 0 `!important`、尾部唯一 `.pf-is-hidden`（`paperforge/plugin/styles.css`）、0 `@container` 自查与双主题 Token 变量已过卫生检查；键盘切 Tab 与 `_v21CleanupFns` 生命周期清理已闭合（`paperforge/plugin/src/settings.ts`）。<br>✅ **GAP-SET-11 ①② (已闭合)**：`paperforge/plugin/styles.css` 在 `.pf-settings-scope` 声明 `container-type: inline-size; container-name: pf-settings;`；`24112-24155` 将 `@media (max-width: 720px)` 改为 `@container pf-settings (max-width: 720px)`；`23545-23606` 允许 `.pf-set-row-ctrl`/`.is-key-row`/`.is-path-row`/`.pf-set-inline-status` 弹性折行并消除裁切。<br>✅ **GAP-SET-15 ②③ (已闭合)**：`paperforge/plugin/src/settings-v21-layout.ts` `applyReactionToSlot` 渲染可点击 `rx.suggestedAction` CTA；安装/Fetch 保存失败透传真实 `diagnostic` 原因与恢复动作。<br>✅ **GAP-SET-16 (已闭合)**：`paperforge/plugin/src/settings-v21-layout.ts` 补齐 6 Tab `id`/`aria-controls` ↔ `role="tabpanel"`/`aria-labelledby`、`<select>` `aria-label`、Fetch 出版商密钥 Show/Hide/Clear 与 Tab 4 自定义语言失败回滚。<br>✅ **GAP-SET-17 / 18 (闭环收口)**：本轮 Wave 2 全部 Settings V2.1 缺口代码与测试闭环（矩阵文档随文档发布批同步），Zotero 配置写入已走 `cli.configSet` 双写路径。回归：`wave2-settings-upgrade-closed-loop.test.ts` + `check_closed_loop_hygiene.py` PASS。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生 & CSS 静态门禁 | `python3 -I scripts/check_closed_loop_hygiene.py && npm run lint:css` | `[x]` | PASS：`0 !important`、尾部 `.pf-is-hidden`（`paperforge/plugin/styles.css`）、0 `@container` 自查、`i18n` 0 黑话 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | PASS：`87 CLI routes, 50 RPC ops, 2 job kinds — 100% registered.` |
| Rust 全量测试 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | PASS：`325/325` Rust 单测通过（含 `doctor_runs_quick_check_and_honors_custom_obsidian_config_dir`） |
| 插件构建、Typecheck、Vitest | `npm run build && npx tsc --noEmit && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[x]` | PASS：`main.js` 构建通过、TS 0 错、`1,467/1,467` Vitest 通过（含 `wave2-settings-upgrade-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | PASS：`4/4` Chromium UI 混沌套件通过 |

- **真机待确认项**：
  - [ ] 在真实 Windows/macOS/Linux Obsidian 桌面 ~640px 设置弹窗下复核 6 Tabs 零裁切与深浅主题对比度；
  - [ ] 在自定义 `configDir` 库下验证 `health_ops` 与 `data.json` 镜像读写一致。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实测锚点 / 盲区与处置说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 后端 `config_ops.rs:1399` 已持 `paperforge.json.lock`；前端 `main.ts:517, 9325-9357` 已落地 `_saveSettingsChain` 串行 Promise 队列，根除并发 `saveSettings()` 交错覆写 `data.json`/`.bak` 竞态。 |
| **2. 异常 / 坏数据 / 代理 / 崩溃恢复** | ✅ 已闭环 | `config_ops.rs:1410-1444` 写前写 `.bak.<ts>` + `atomic_write_bytes` + 回读校验失败自动还原旧字节；`main.ts:9107-9111` 损坏 `data.json` 自动回退 `.bak`；`_hydrateConfigMirrors` 识别 `config.migration_required` 显横幅。 |
| **3. Windows 平台特性与句柄锁** | 🧪 待真机验 | `config_ops.rs` 经 `platform::atomic_write_bytes` 含 4 次重试与长路径 `\\?\` 规范化；自定义 `configDir` 与 Obsidian Windows 640px 窗体布局待真机复核。 |
| **4. 规模 / 内存 / 性能边界** | ✅ 已闭环 | `settings-v21-layout.ts:540-595` 采用客户端级 WeakMap 短 TTL（3s/5s）+ in-flight 去重缓存，切 Tab 帧-0 `<16ms`，配置读写 `<2ms`。 |
| **5. UX / CJK / IME / 窄窗 / 焦点 / 诚实文案** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `settings-v21-layout.ts:1871` 已做 IME `isComposing/keyCode===229` 守卫、`styles.css` 已迁 `@container pf-settings (max-width: 720px)`、冷启动 `probed` 防假绿；`ui-reaction-registry.ts:134-160` 已补齐密钥 `suggestedAction` 与 `stage="save"` 精准前缀分流。 |
| **6. 安全 / 凭据卫生 / 供应链完整性** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 后端 `config_ops.rs:1422` 对剥离密钥后的 `.bak` 设 `0600`；前端 `main.ts:29-42, 9127-9139, 9325-9357` 已全量剥离 `LEGACY_PLAINTEXT_SECRET_KEYS` 并写盘前强制置空 `vector_db_api_key`。 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 2026-12-29 Wave 1 审计归档快照 拆出原子 RFC `FS-2026-005A` | 基于 `8dc0a378` 完整承接 `GAP-SET-05`/`05b`/`06`/`12`/`13`/`16`/`17`/`18` 及 `GAP-SET-03 ①`/`10 ②③`/`11 ①②`/`15 ②③`，与 `FE-2026-005B`、`FS-2026-005C`、`XC-2026-002`、`XC-2026-005` 双向互链 | 待逐项修复并补全 Rust / Vitest / Chromium 混沌回归门禁 | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环修复与验证 | 闭合 `GAP-SET-03a`/`05`/`05b`/`06`/`10 ②③`/`11 ①②`/`12`/`13`/`15 ②③`/`16`/`17`/`18` 全部代码与门禁项 | 覆盖 `crates/paperforge-daemon/src/config_ops.rs`、`crates/paperforge-daemon/src/probe_ops.rs`、`crates/paperforge-daemon/src/health_ops.rs`、`paperforge/plugin/src/constants.ts`、`paperforge/plugin/src/main.ts`、`paperforge/plugin/src/settings-v21-layout.ts`、`paperforge/plugin/styles.css`；`status` 推进至 `verifying`，仅保留真机待确认项 `[ ]` | `325/325` Rust、`1,467/1,467` Vitest（含 `wave2-settings-upgrade-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`）、`4/4` Chromium UI chaos、`87 CLI / 50 RPC / 2 job` IPC 门禁 PASS | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与 6 维盲区盘点 | 补齐「§0 闭环状态总览」与「6 维边缘场景审查清单」，对照真实源码深挖残留竞态与凭据卫生盲区 | 发现 2 项真实 P1 盲区：`main.ts:9113-9119, 9303-9328` 遗留明文密钥未剥离 + `saveSettings()` 无串行队列；`ui-reaction-registry.ts:127-146` 密钥 `suggestedAction` 死代码与 `stage="test"` 误套保存前缀 | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭明文密钥剥离、`saveSettings` 串行队列与密钥 CTA/文案 2 项 P1 盲区 | `main.ts:29-42,517,9127-9139,9325-9357`、`ui-reaction-registry.ts:134-160`、`i18n.ts:867-868,2252-2253` 落地修复并补单测 | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471**（含 `tests/loop2-ts-closer.test.ts`）+ Preflight **12/12** 全绿 | `working-tree` |
