---
rfc_id: FS-2026-005A-settings-v21-tabs-and-config-mirror
title: "Settings V2.1 六标签页控制中心与 Config/data.json 镜像同步"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-005-error-erp-honest-degradation
  - FE-2026-005B-express-onboarding-and-welcome
  - FS-2026-005C-credentials-keyring-and-companion-updater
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
---

# [FS] Settings V2.1 六标签页控制中心与 Config/data.json 镜像同步 活 RFC 与闭环设计文档

> **使用说明**：本 RFC 聚焦 Settings V2.1 六标签页控制中心、`paperforge.json` Schema v2 与 `data.json` 双向镜像同步、决策树/目录预览/资产升级卡/Vault 升级弹窗对齐、窄容器 `@container` 布局及 WAI-ARIA 完整度（T3）。
> 首次引导弹窗与 Express Setup 代理恢复已拆归 [FE-2026-005B-express-onboarding-and-welcome.md](FE-2026-005B-express-onboarding-and-welcome.md)；OS 密钥链读写/迁移、非阻塞代理探针与守护进程/伴随二进制升级已拆归 [FS-2026-005C-credentials-keyring-and-companion-updater.md](FS-2026-005C-credentials-keyring-and-companion-updater.md)；跨表面状态总线与统一 ERP 降级分别直接引用 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) 与 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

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
  - 前端（`paperforge/plugin/src/`）：`settings-v21-layout.ts`（6 Tabs：`overview` / `zotero` / `ocr_embed` / `reading_trans` / `fetch` / `kernel_storage`）、`settings.ts`（宿主与清理生命周期）、`main.ts`（`saveSettings` / `_hydrateConfigMirrors`）、`constants.ts`、`views/domain-preview.ts`、`views/asset-upgrade-card.ts`、`views/upgrade-modal.ts`、`services/setup-decision-tree.ts`、`styles.css`（Settings V2.1 区块）。
  - 后端（`crates/paperforge-daemon/src/`）：`config_ops.rs`（`FIELD_SPECS`、原子锁与备份回滚）、`probe_ops.rs`（`local_embedding_enabled` 与模式判定一致性）、`health_ops.rs`（自定义 Obsidian `configDir` 兼容）。
- **Non-Goals**：
  - WelcomeModal、Express Setup、代理恢复卡与 `PaperForgeSetupWizardModal` 归属 [FE-2026-005B-express-onboarding-and-welcome.md](FE-2026-005B-express-onboarding-and-welcome.md)；
  - OS 密钥链底层读写/超时/迁移、HTTP 探针 `Deferred` 调度/代理穿透及 Daemon/伴随二进制安全下载升级归属 [FS-2026-005C-credentials-keyring-and-companion-updater.md](FS-2026-005C-credentials-keyring-and-companion-updater.md)；
  - 不改动伴随引擎内部模型推理/抓取/翻译算法，不引入 Python 强依赖（ADR-024）。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)：跨表面事件广播（`paperforge:config-changed` / `paperforge:fetch-status-changed`）与缓存失效协议；
  - [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)：禁止冷启动假绿、统一 ERP 三段式文案与可执行恢复按钮。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- `Settings 顶栏 6 Tabs / Ribbon / 命令面板` → `settings-v21-layout.ts`（渲染缓存帧-0 + 异步拉取权威状态）→ `cli.configSet` / `persistConfigField` → Daemon `config_ops.rs`（`paperforge.json.lock` + `paperforge.json.bak.<ts>` + `atomic_write_bytes` + 回读校验）→ 插件 `saveSettings()`（无损保留未知键）+ `_hydrateConfigMirrors` 全字段回水 → 依 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) 广播 `paperforge:config-changed` 并按 `origin` 防回环 → Base / Companion / Orb / PDF 阅读器同帧收敛；若写盘失败则控件立即回滚至旧值并渲染 ERP 行内恢复槽。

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
| `upgrade --plan / --apply / --heal / --rollback` + `upgrade.finalize_*` | 独占屏障（`VAULT_UPGRADE_BARRIER_ACTIVE`） | `["upgrade", flag, "--json"]` / RPC params → `{ provenance, manifest_state, rollback_available, ok }` | `[x]` |
| `ocr.upgrades` / `ocr.rebuild_structure` / `ocr.upgrade_clear_quarantine` | `Immediate` / 后台任务 | `{ key?, lazy? }` → `{ local_rebuildable, upgrade_keys[], quarantined[], needs_reocr[] }` | `[x]` |

- **错误码 → ERP 恢复映射**（遵守 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)）：
  - `config.migration_required` → Settings 顶部横幅 → 旧版格式需自动备份升级至 v2 → CTA「一键迁移配置」；
  - `config.invalid` / `config.unknown_key` → 行内状态槽（`err`）并回滚输入 → 配置值格式无效，已恢复为原设置 → CTA「恢复默认」；
  - `VAULT_UPGRADE_BARRIER_ACTIVE` → Banner / Modal 拦截（`warn`）→ 正在迁移文献库结构，完成后自动恢复操作 → CTA「查看升级进度」；
  - 伴随组件安装/Fetch 保存失败 → 行内错误槽（带真实 `diagnostic` 文本）→ 禁止仅显「安装失败/失败」→ CTA「重试 / 使用代理重试 / 检查配置」；
  - `applyReactionToSlot` 必须渲染 `rx.suggestedAction` 可执行 CTA，禁止丢弃恢复按钮。
- **跨表面同步与三轴预算**（遵守 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) / `XC-2026-003`）：
  - **受影响表面**：Settings 6 Tabs（变更后与顶栏/Tab 6 内核条同帧对齐，未保存草稿切换前保护）、Base（`zotero_selected_collections` / `domain_mode` / `journal_metrics_mode` 变更即刷新；升级屏障期间暂停同步）、Companion（凭据/伴随就绪即切换 CTA）、悬浮球 & 队列抽屉（Fetch 代理/Key 变更 `origin` 防回环刷新）、PDF/翻译/重构阅读器（只读镜像 `pdf_dark_mode_default` / `pdf_default_highlight_color` / `trans_*`）；
  - **配置无损兼容**：`saveSettings()` 保留未知键并维护 `.bak`，剥离明文历史密钥；`config_ops.rs` 通过 `paperforge.json.lock` + `paperforge.json.bak.<ts>`（含密钥时 `0600`）+ `atomic_write_bytes` 保留未知键并自动剥离明文；
  - **三轴预算**：`config list/set` `< 2ms`，Settings V2.1 切 Tab 帧-0 缓存命中 `< 16ms`；540px/680px 窄容器零裁切，使用 `@container` 而非窗口 `@media`；
  - **横向兄弟清单**：Settings V2.1 全部 6 个 Tab、`domain-preview.ts`、`asset-upgrade-card.ts`、`upgrade-modal.ts`、`setup-decision-tree.ts`、`PaperForgeBaseView`、`PdfAnnotatorView`、`FloatingOrb`。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · Wave 2 源码实测对账）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **核心配置 Schema v2 与原子持久化** | `paperforge.json` 原子锁写盘、备份回滚、`FIELD_SPECS` 与插件默认值 100% 对齐、`_hydrateConfigMirrors` 全字段且支持清空 | `[x]` | ✅ 原子锁写盘与备份回滚：`crates/paperforge-daemon/src/config_ops.rs:1369-1457,1668-1748`。<br>✅ **GAP-SET-05 (已闭合)**：① `paperforge/plugin/src/constants.ts:218` 默认 `mineru_ocr_mode` 改为 `"auto"`；② `crates/paperforge-daemon/src/config_ops.rs:381-392,770-775` 在 `FIELD_SPECS` 注册 `mineru_api_url` 并接入 `validate_http_url`；③ `paperforge/plugin/src/main.ts:8950-8995` `_hydrateConfigMirrors` 全量回水 7 个 V2.1 字段（含 `vector_db_dimensions`、`mineru_api_url`、`trans_default_view`、`domain_mode`、`journal_metrics_mode`、`fetch_default_collection`、`fetch_unpaywall_email`）且支持空串清空。回归：`wave2-client-services-closed-loop.test.ts` + Rust 全量单测（325/325）。 |
| **B2** | **模式判定一致性与 `configDir` 兼容** | 后端 `local_embedding_enabled` 判定自洽，不硬编码 `.obsidian` 目录，路由与 `XC-2026-003/004/005` 对齐 | `[x]` | ✅ **GAP-SET-12 (后端部分，已闭合)**：`crates/paperforge-daemon/src/probe_ops.rs:203-211,1608,1695,2541` 统一复用 `is_local_embedding_mode` 消除 `embed_status_native` / `handle_embed_test_connection` / `probe_memory_native` 口径分歧；`crates/paperforge-daemon/src/health_ops.rs:34-62` 新增 `resolve_obsidian_config_dir` 兼容自定义 `configDir` 并在 `doctor`（`807-824`）加入 `PRAGMA quick_check`。回归：`doctor_runs_quick_check_and_honors_custom_obsidian_config_dir`（325/325 PASS）。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **升级无损保留、冷启动诚实态与跨表面真源** | `data.json` 保留未知键、Tab 2 双写同步、冷启动不假绿、安装后失效缓存、分商密钥槽隔离 | `[x]` | ✅ **GAP-SET-03a (已闭合)**：`paperforge/plugin/src/main.ts:8864,9012` 在 `loadSettings()` 捕获 `_unknownSettingsExtras` 并在 `saveSettings()` 无损保留未知/未来/旧版键。<br>✅ **GAP-SET-05b (已闭合)**：`paperforge/plugin/src/settings-v21-layout.ts:2091-2126` Tab 2 Zotero「重扫」经 `cli.configSet` 双写同步 `zotero_data_dir`。<br>✅ **GAP-SET-13 (已闭合)**：`settings-v21-layout.ts:1815-1965` 冷启动未返回时显示冷静「检测中… / Checking…」（禁假绿）且降级横幅受 `probed` 门控；伴随组件安装后失效 `"kernel"` 缓存，`embed` 额外重探 `nativeEmbedStatus`。<br>✅ **GAP-SET-06 (已闭合)**：`settings-v21-layout.ts:1114-1420,1484-1655,2702-2706` 免密钥保存调公开 `cli.authDeleteSecret?.()`（回退 `host.authDeleteSecret`）；「↻ 拉取模型」透传未保存 `apiKey` 草稿并经 `applyReactionToSlot` 显示结构化错误；以 `providerMetaKey`（`_ocr_`/`_embed_`/`_trans_configured_provider`）追踪服务商并在切换不匹配时给琥珀提示。<br>✅ **GAP-SET-10 ②③ (已闭合)**：`settings-v21-layout.ts:2813-2828,2925-3055,3524-3575` Tab 3 冷启动激活 `native_pdf` 调用 `prependOption` + `host.refresh()`；embed/trans 服务商切换失败即中断回滚分段选中态并警告保留未保存密钥草稿。回归：`wave2-settings-upgrade-closed-loop.test.ts`。 |
| **F2** | **防御式布局、ERP、WAI-ARIA 与核心底座** | `@container` 替换 `@media`、4 档宽度零裁切、ERP 带可执行 CTA、完整 `tablist/tab/tabpanel`、生命周期清理、底座矩阵对齐 | `[x]` | ✅ 0 `!important`、尾部唯一 `.pf-is-hidden`（`styles.css:29790-29794`）、0 `@container` 自查与双主题 Token 变量已过卫生检查；键盘切 Tab 与 `_v21CleanupFns` 生命周期清理已闭合（`settings.ts:1118-1120,14566-14636`）。<br>✅ **GAP-SET-11 ①② (已闭合)**：`paperforge/plugin/styles.css:23155-23156` 在 `.pf-settings-scope` 声明 `container-type: inline-size; container-name: pf-settings;`；`24112-24155` 将 `@media (max-width: 720px)` 改为 `@container pf-settings (max-width: 720px)`；`23545-23606` 允许 `.pf-set-row-ctrl`/`.is-key-row`/`.is-path-row`/`.pf-set-inline-status` 弹性折行并消除裁切。<br>✅ **GAP-SET-15 ②③ (已闭合)**：`settings-v21-layout.ts:454-510` `applyReactionToSlot` 渲染可点击 `rx.suggestedAction` CTA；安装/Fetch 保存失败透传真实 `diagnostic` 原因与恢复动作。<br>✅ **GAP-SET-16 (已闭合)**：`settings-v21-layout.ts:1736-1745,1988,2027,2571,3255,3458,3618,3746-3756,3854,4226,4402-4556` 补齐 6 Tab `id`/`aria-controls` ↔ `role="tabpanel"`/`aria-labelledby`、`<select>` `aria-label`、Fetch 出版商密钥 Show/Hide/Clear 与 Tab 4 自定义语言失败回滚。<br>✅ **GAP-SET-17 / 18 (闭环收口)**：本轮 Wave 2 全部 Settings V2.1 缺口代码与测试闭环（矩阵文档随文档发布批同步），Zotero 配置写入已走 `cli.configSet` 双写路径。回归：`wave2-settings-upgrade-closed-loop.test.ts` + `check_closed_loop_hygiene.py` PASS。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生 & CSS 静态门禁 | `python3 -I scripts/check_closed_loop_hygiene.py && npm run lint:css` | `[x]` | PASS：`0 !important`、尾部 `.pf-is-hidden`（`styles.css:29790-29794`）、0 `@container` 自查、`i18n` 0 黑话 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | PASS：`87 CLI routes, 50 RPC ops, 2 job kinds — 100% registered.` |
| Rust 全量测试 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | PASS：`325/325` Rust 单测通过（含 `doctor_runs_quick_check_and_honors_custom_obsidian_config_dir`） |
| 插件构建、Typecheck、Vitest | `npm run build && npx tsc --noEmit && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[x]` | PASS：`main.js` 构建通过、TS 0 错、`1,467/1,467` Vitest 通过（含 `wave2-settings-upgrade-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | PASS：`4/4` Chromium UI 混沌套件通过 |

- **真机待确认项**：
  - [ ] 在真实 Windows/macOS/Linux Obsidian 桌面 ~640px 设置弹窗下复核 6 Tabs 零裁切与深浅主题对比度；
  - [ ] 在自定义 `configDir` 库下验证 `health_ops` 与 `data.json` 镜像读写一致。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 `PF-20261229-fs-settings-onboarding-credentials-runtime` 拆出原子 RFC `FS-2026-005A` | 基于 `8dc0a378` 完整承接 `GAP-SET-05`/`05b`/`06`/`12`/`13`/`16`/`17`/`18` 及 `GAP-SET-03 ①`/`10 ②③`/`11 ①②`/`15 ②③`，与 `FE-2026-005B`、`FS-2026-005C`、`XC-2026-002`、`XC-2026-005` 双向互链 | 待逐项修复并补全 Rust / Vitest / Chromium 混沌回归门禁 | `pending-closure` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环修复与验证 | 闭合 `GAP-SET-03a`/`05`/`05b`/`06`/`10 ②③`/`11 ①②`/`12`/`13`/`15 ②③`/`16`/`17`/`18` 全部代码与门禁项 | 覆盖 `config_ops.rs`、`probe_ops.rs`、`health_ops.rs`、`constants.ts`、`main.ts`、`settings-v21-layout.ts`、`styles.css`；`status` 推进至 `verifying`，仅保留真机待确认项 `[ ]` | `325/325` Rust、`1,467/1,467` Vitest（含 `wave2-settings-upgrade-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`）、`4/4` Chromium UI chaos、`87 CLI / 50 RPC / 2 job` IPC 门禁 PASS | `working-tree-wave2` |
