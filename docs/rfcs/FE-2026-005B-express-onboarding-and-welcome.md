---
rfc_id: FE-2026-005B-express-onboarding-and-welcome
title: "首次启动 WelcomeModal、Express 引导代理恢复与 SetupWizardModal"
type: frontend
tier: T2
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "22bea4ea"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - XC-2026-008-uikit-primitives-theme-and-vault-store
  - FS-2026-005A-settings-v21-tabs-and-config-mirror
  - FS-2026-005C-credentials-keyring-and-companion-updater
contracts:
  - "RT-001"
  - "RT-003"
  - "CFG-001"
  - "CFG-008"
---

# [FE] 首次启动 WelcomeModal、Express 引导代理恢复与 SetupWizardModal 活 RFC 与闭环设计文档

```yaml rfc-status
module: "设置与安装向导"
ceo_summary: "欢迎授权、代理重试引导与老用户重进向导已闭环；待断直连填代理拉取守护进程与双主题真机验。"
stage: ci_green
owned_paths:
  - "paperforge/plugin/src/views/welcome-modal.ts"
  - "paperforge/plugin/src/views/modals.ts"
  - "paperforge/plugin/src/views/quick-guide-modal.ts"
  - "paperforge/plugin/src/views/whats-new-modal.ts"
  - "paperforge/plugin/src/services/release-notes.ts"
  - "paperforge/plugin/src/release-notes.json"
release_gates:
  cuj_e2e: ["CUJ-01"]
  perf_budget: "向导首屏渲染 < 300ms；冷启动不阻塞 UI"
  upgrade_compat: "老用户重入向导不清空已完成态与已有配置"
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

> **使用说明**：本 RFC 聚焦纯前端首次开箱引导链路——`PaperForgeWelcomeModal` 下载授权门禁、Express Setup 与代理重试恢复、密钥草稿防护及 `PaperForgeSetupWizardModal` 焦点/忙态守卫（T2）。
> `LayerStack` Esc 退栈、快捷键与焦点归位统一引用 [XC-2026-001-layerstack-focus-lightbox.md](XC-2026-001-layerstack-focus-lightbox.md)；Settings V2.1 六标签页与 `persistConfigField` 配置落盘路径见 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，设计系统见 [docs/DESIGN-SYSTEM.md](../DESIGN-SYSTEM.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - `PaperForgeWelcomeModal` 同意复选框严格门控主按钮（`welcome-modal.ts:122-137`），`_startSetupJourney` 不再提前抹除 `_setup_complete`（`settings.ts:1759-1780`），Express Setup `!rtReady` 禁用密钥保存并在保存后清空 `_expressAiDraftKeys`；
  - `PaperForgeSetupWizardModal` 已接入忙态 `canClose`、`LayerStack` priority `50` 与重绘选区/焦点保留（`modals.ts:1183-1289`），`.pf-express-ai-tabs` 已支持窄窗折行；
  - **新手使用指南与版本更新说明彻底分离 + `X.Y.Z` 分级契约（Scheme A）**：
    - `QuickGuideModal`（5 页图文导览）改为**一生仅自动触发一次**（`_onboarding_guide_seen`，新用户完成 Express Setup 时弹出，去掉每版本复选框，底部改为 `1 / 5` 步骤指示）；老用户随时从设置顶栏「? 使用指南」或命令面板重开；
    - `WhatsNewModal`（`paperforge/plugin/src/views/whats-new-modal.ts` + `services/release-notes.ts`）仅在老用户升级时出现：`X`/`Y` 升级自动弹**精美图文更新说明**（`>= 2` 条带配图亮点 + 可选直达按钮，跨版本顺带折叠所含 `Z` 修订），仅 `Z` 升级保持**零弹窗打扰**（设置顶栏轻提示点开看简洁文字列表），底部统一提供「查看使用指南」轻入口；
    - `scripts/check_version_sync.py` 新增 `check_release_notes_contract` 机械门禁，在 `L0` CI 与 `preflight.py` 强制校验 `release-notes.json` 的 `X.Y.Z` 分级结构。
  - 自动化验证：Vitest **112 文件 / 1,471**（含 `wave2-settings-upgrade-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`、`tests/loop2-ts-closer.test.ts`）、Rust Daemon **336/336** + Reconstruct **18/18**、Chromium UI 混沌 **4/4**、Preflight **12/12 PASS**。
- **✅ Loop 2 源码深审发现与修复闭环（2 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · Express Setup 显式 `proxyUrl` 绕过 `fetchBuffer` 走代理通道 + 透出真实下载诊断**（`paperforge/plugin/src/services/native-daemon.ts:1037-1138`、`paperforge/plugin/src/services/companion-bins.ts:1910-2066`、`paperforge/plugin/src/settings.ts:18, 2640`）：`proxyUrl` 非空时强制绕过 `opts.fetchBuffer` 使用尊重 `httpEnv`/`proxyUrl` 的 Node HTTPS 通道，且 `settings.ts:2640` 现已接入 `getLastNativeDaemonError() || "native engine binary unavailable"`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · 老用户重进 `PaperForgeSetupWizardModal` 不自闭 + 关窗清草稿 + `WelcomeModal` 接入 `LayerStack`**（`paperforge/plugin/src/views/modals.ts:1229-1290`、`paperforge/plugin/src/views/welcome-modal.ts:141-156`）：自动关窗门控已修正为 `(currentSettings?._setup_complete === true && !tabAny._setupJourneyExplicitlyOpened) || tabAny._setupJourneyDismissedForSession === true`、`onClose()` 同步清理 `_setupJourneyExplicitlyOpened` 与 `_expressAiDraftKeys`；`PaperForgeWelcomeModal` 已向 `installA11y` 注册 `layerId: "welcome-modal"`, `layerPriority: LAYER_PRIORITY.modal`。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：
    - [ ] Windows 断直连后在 Express Setup 输入 `http://127.0.0.1:7890` 点击「使用代理重试安装」，验证真实通过代理拉取守护进程与伴随二进制；
    - [ ] 真机 Obsidian 桌面下复核老用户重开 `SetupWizardModal` 全流程及 540px/680px 双主题视觉。
  - **有意不做（Non-Goals / 延后边界）**：Settings V2.1 六标签页主体归 [FS-2026-005A](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)；二进制校验和/流式下载/Windows 锁免疫归 [FS-2026-005C](FS-2026-005C-credentials-keyring-and-companion-updater.md)。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 用户痛点与业务价值
- **真实场景**：
  1. 校园网/内网用户首次下载原生引擎失败后，Express Setup 弹出了代理输入框，填完点击「使用代理重试安装」却完全无效（`_setupProxyUrl` 从未被读取）；
  2. 引擎未就绪时 Express Setup 仍允许点击「保存密钥」必败，且保存 OCR/Embed 密钥后漏清草稿与漏调 `syncC2Header()`，切换 AI 标签后明文密钥重现输入框；
  3. `_startSetupJourney` 一打开就落盘 `_setup_complete = false`，用户按 `Esc` 关闭或宿主崩溃后，老用户重启会被困在引导页；
  4. `PaperForgeSetupWizardModal` 缺忙态 `canClose` 与 `layerStack`，每次重绘 `_renderBody()` 强制 `focusInitial()` 抢走输入焦点；`PaperForgeWelcomeModal` 在 `engineInstalled=true` 时取消勾选同意复选框仍可点击主按钮；
  5. `.pf-express-ai-tabs` 缺折行与最大宽度约束，在窄容器下横向溢出。
- **预期体验效果**：新用户从明确同意下载 → 代理可生效地完成引擎准备 → 保存密钥零泄露零报错 → 选择 Zotero 集合并进入 `ready`；老用户误开向导取消不丢 `_setup_complete`；所有引导弹窗键盘/焦点/窄窗均稳健可靠。

### 1.2 范围、非目标与引用的 XC 契约
- **本次包含（In Scope）**：`paperforge/plugin/src/views/welcome-modal.ts`、`paperforge/plugin/src/views/modals.ts`（`PaperForgeSetupWizardModal` 与基类 `PaperForgeModal` 联动）、`paperforge/plugin/src/settings.ts`（Express Setup UI、`_setupProxyUrl`、`_expressAiDraftKeys`、`_startSetupJourney`、`_downloadNativeEngine` 透传）、`paperforge/plugin/src/main.ts`（下载代理参数透传与 `grantEngineDownloadConsent`）、`paperforge/plugin/styles.css`（`.pf-express-ai-tabs`）。
- **明确不做（Non-Goals）**：
  - Settings V2.1 六标签页主体、配置 Schema v2 与 Tab 2 集合双写归属 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)；
  - 二进制 SHA-256 校验、流式下载器与 Windows `.exe` 锁免疫归属 [FS-2026-005C-credentials-keyring-and-companion-updater.md](FS-2026-005C-credentials-keyring-and-companion-updater.md)。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-001-layerstack-focus-lightbox.md](XC-2026-001-layerstack-focus-lightbox.md)：`PaperForgeSetupWizardModal` 与 `PaperForgeWelcomeModal` 接入全局 `LayerStack`、忙态禁关 `Esc`/遮罩与焦点归位。

---

## 二、外环：业务流与交互闭环设计（Stage 1 · 开工前冻结）

### 2.1 面包板连线（Breadboarding: Places → Affordances → Connections）

| 所在表面（Place） | 交互触点（Affordance） | 触发 / 禁用条件 | 执行中反馈 | 终态去向（Connection） | 异常出口（ERP） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `PaperForgeWelcomeModal` | 同意下载复选框 +「开始引导设置」 | 未勾选同意时**无论 `engineInstalled` 真假均禁用主按钮** | 持久化 `engine_download_consented=true` | 关闭欢迎窗并进入 Express Setup | 写盘失败保留弹窗并提示重试 |
| Express Setup 引擎准备区 | 代理输入框 +「使用代理重试安装」 | 首次下载失败后展示；代理 URL 非空或留空走系统代理 | 真实透传 `_setupProxyUrl` 至 `_downloadNativeEngine` 与 `paperforge/plugin/src/main.ts` 下载器 | 安装成功推进至 Zotero/AI 步骤 | 显示非空诊断原因，保留输入代理草稿 |
| Express Setup AI 标签区 | OCR / Embed 密钥框 +「保存密钥」 | `!rtReady` 时禁用保存按钮并提示先完成引擎准备 | 保存中禁用按钮防双击 | 成功后清空 `_expressAiDraftKeys.ocr/.embed` 并调用 `syncC2Header()` | 失败保留草稿并渲染 ERP 槽 |
| Express Setup 主 CTA | 「完成并连接文献库」 | Zotero 路径与集合已选定且引擎就绪 | 依次收敛 `config init/set`（复用 005A `persistConfigField`）→ 同步 → `_setup_complete = true` | 进入主控制中心与 Base 总表 | 任一步失败保留草稿与错误细节原地重试 |
| `PaperForgeSetupWizardModal` | 上一步/下一步/完成/`Esc` | 忙态期间锁定 `canClose=false` 阻断 `Esc`/遮罩误关 | 重绘 `_renderBody()` 时仅在切步时聚焦首控件，不抢输入焦点 | 关闭并按 `XC-2026-001` 归位焦点 | 失败保留当前步输入与错误提示 |

### 2.2 全状态 × 事件矩阵（UI Stack 5+N 态 + 空态分治）
- **显式状态枚举**：`awaiting_consent`（未授权下载）→ `downloading`（下载/校验中，禁关）→ `download_failed_proxy`（失败展示真实代理重试栏）→ `rt_ready_configuring`（配置 Zotero 集合与可选 AI 密钥）→ `committing`（串行执行配置与首次同步，失败不标 `_setup_complete = true`）→ `completed`（切入主界面）；`cancelled_preserved`（`_startSetupJourney` 未完成前按 `Esc` 取消，保留原 `_setup_complete` 值）。
- **异步竞态与卸载清理**：下载、同步与保存均带防重入锁与卸载守卫；弹窗 `onClose` 清理定时器、注销 `LayerStack` 并清空内存明文草稿 `_expressAiDraftKeys`。

### 2.3 4 档容器宽度与防御式布局预算
- 宽屏（`>=1280px`）/ 标准（`850–1060px`）/ 窄栏（`680px`）/ 极窄（`540px`/`520px`）：`.pf-express-ai-tabs` 强制 `flex-wrap: wrap; max-width: 100%`；代理输入与重试按钮在 `<680px` 内折行堆叠且零溢出；深浅双主题全走 CSS Token。

### 2.4 横向兄弟组件影响清单
- `PaperForgeWelcomeModal`、`PaperForgeSetupWizardModal`、`PaperForgeConfirmModal`、`PaperForgeUpgradeModal`、Settings V2.1 `overview` / `zotero` 标签页（共享 `setup-decision-tree.ts` 与 `persistConfigField`，详见 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)）。

---

## 三、中环：组件七维完备契约与实时落地台账（Stage 2 · Wave 2 实时同步）

| # | 闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **数据与状态闭环** | 代理重试真实透传、`_setup_complete` 仅在提交成功后置位、显式重装仍可进入向导、主 CTA 与 Tab 2 共用配置写路 | `[x]` | ✅ **GAP-SET-04 (已闭合)**：`paperforge/plugin/src/settings.ts` 与 `paperforge/plugin/src/main.ts` 将 `_setupProxyUrl` 经 `_downloadNativeEngine` → `grantEngineDownloadConsent({ triggerDownload: true, proxyUrl })` 透传至 `ensureNativeDaemonDownloaded`（`paperforge/plugin/src/services/native-daemon.ts` `envWithProxyOverride`）。<br>✅ **GAP-SET-10 ④ (已闭合)**：`paperforge/plugin/src/settings.ts` 移除 `_startSetupJourney` 内提前落盘 `_setup_complete = false`；Coordinator 补齐 `paperforge/plugin/src/settings.ts` `_setupJourneyExplicitlyOpened` 门控（`this.plugin.settings._setup_complete === false \|\| this._setupJourneyExplicitlyOpened`），确保显式重装可打开 Setup Journey 而不清除 `_setup_complete`。<br>✅ **GAP-SET-18 (已闭合)**：Tab 2 已统一经 `cli.configSet` 双写对齐（见 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)）。回归：`wave2-client-services-closed-loop.test.ts`。 |
| **2** | **交互与焦点闭环** | 忙态 `canClose` + `LayerStack`、重绘不抢焦点、Consent 门禁严格一致 | `[x]` | ✅ 基类 `PaperForgeModal` 焦点陷阱：`paperforge/plugin/src/views/modals.ts:64-211`。<br>✅ **GAP-SET-10 ①⑤⑥ (已闭合)**：① `paperforge/plugin/src/settings.ts` 保存 OCR/Embed 密钥后清空 `_expressAiDraftKeys.ocr/.embed` 并调用 `syncC2Header()`，`!rtReady` 时禁用保存按钮；⑤ `paperforge/plugin/src/views/modals.ts:166-182,1070-1210` `PaperForgeSetupWizardModal` 增加忙态 `canClose`、`LayerStack` priority `50`（忙态被拦时自动重新入栈）并在 `_renderBody()` 重绘时保留输入焦点与选区；⑥ `paperforge/plugin/src/views/welcome-modal.ts:122-137` 无论 `engineInstalled` 真假复选框均保持可交互并门控主按钮。回归：`wave2-settings-upgrade-closed-loop.test.ts`。 |
| **3** | **防御式布局闭环** | Express AI 标签栏窄宽零溢出、0 `!important` | `[x]` | ✅ **GAP-SET-11 ③ (已闭合)**：`paperforge/plugin/styles.css` 为两处 `.pf-express-ai-tabs` 补齐 `flex-wrap: wrap; max-width: 100%; min-width: 0;`。回归：`check_closed_loop_hygiene.py` + `npm run lint:css` PASS。 |
| **4** | **错误与恢复闭环** | 下载失败显真实诊断、保留代理输入草稿、禁用必败动作 | `[x]` | ✅ 代理透传（`GAP-SET-04`）、`!rtReady` 禁用（`GAP-SET-10 ①`）与底层下载诊断保留（`paperforge/plugin/src/services/native-daemon.ts` `getLastNativeDaemonError()` / [FS-2026-005C-credentials-keyring-and-companion-updater.md](FS-2026-005C-credentials-keyring-and-companion-updater.md) `GAP-SET-08`）均已闭合。 |
| **5** | **文案与认知闭环** | L3 ≤14 字、双语 `paperforge/plugin/src/i18n.ts`、0 黑话/0 UI Emoji | `[x]` | ✅ `python3 -I scripts/check_closed_loop_hygiene.py` 校验 `i18n=0-jargon` 通过。 |
| **6** | **生命周期清理** | 关闭/切步清空明文草稿、释放监听与 `LayerStack` | `[x]` | ✅ `paperforge/plugin/src/settings.ts` `hide()` 清空 `_expressAiDraftKeys`；`PaperForgeSetupWizardModal` 关闭时释放 `LayerStack`。 |
| **7** | **横向兄弟对齐** | 与 `setup-decision-tree.ts` 16 态及 005A 对齐 | `[x]` | ✅ 复用 `setup-decision-tree.ts:209-675`，与 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md) 同步推进至 `verifying`。 |

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

### 4.1 L1 机器下限
| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生 & CSS 静态门禁 | `python3 -I scripts/check_closed_loop_hygiene.py && npm run lint:css` | `[x]` | PASS：`0 !important`、`i18n=0-jargon`、尾部 `.pf-is-hidden` |
| 插件构建 + Typecheck + Vitest | `npm run build && npx tsc --noEmit && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[x]` | PASS：`1,467/1,467` Vitest（含 `wave2-settings-upgrade-closed-loop.test.ts`：`WelcomeModal` 复选框门禁、`SetupWizardModal` `LayerStack` 50 + 忙态 + 焦点保留；`wave2-client-services-closed-loop.test.ts`：代理覆盖）；TS 0 错 |
| 真实 Chromium 混沌交互套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | PASS：`4/4` Chromium UI 混沌套件通过 |

### 4.2 L2 真实 Chromium 像素与体感上限
| 核验场景（表面 × 宽度 × 主题 × 状态） | 证据标识 | 人工核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| `WelcomeModal` + `Express Setup` 代理恢复态 + `SetupWizardModal`（`540px`/`680px` × Dark/Light） | Wave 2 Chromium UI 混沌回归（4/4 PASS） | 窄宽 `.pf-express-ai-tabs` 折行、草稿清理与焦点守卫通过自动混沌门禁；桌面真机视觉待复核 | `[x]` |

### 4.3 真机待确认项
- [ ] Windows 断直连后在 Express Setup 输入 `http://127.0.0.1:7890` 点击「使用代理重试安装」，验证真实通过代理拉取守护进程与伴随二进制。
- [ ] 真机 Obsidian 桌面复核老用户重开 `SetupWizardModal` 全流程与 540px/680px 深浅双主题排版。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实测锚点 / 盲区与处置说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `_downloadNativeEngine`（`settings.ts:2598`）具备 `_nativeEngineDownloading` 防重入锁；`modals.ts:1229-1290` 已修复老用户显式重开 `PaperForgeSetupWizardModal`（`_setupJourneyExplicitlyOpened`）误判 `_setup_complete === true` 自闭的竞态。 |
| **2. 异常 / 坏数据 / 代理 / 崩溃恢复** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `native-daemon.ts:1037-1138` 在 `proxyUrl` 非空时绕过 `opts.fetchBuffer` 走显式代理通道；`settings.ts:18, 2640` 已透出 `getLastNativeDaemonError()` 真实下载诊断。 |
| **3. Windows 平台特性与句柄锁** | 🧪 待真机验 | Windows 断直连代理重试拉取 `.exe` 与系统代理回退链路待真机验收；向导层不直接操作 OS 文件锁（由 `FS-2026-005C` 负责）。 |
| **4. 规模 / 内存 / 性能边界** | ✅ 已闭环 | 纯前端轻量引导弹窗，无大数组/长驻定时轮询；`hide()` 清理草稿与会话状态。 |
| **5. UX / CJK / IME / 窄窗 / 焦点 / 诚实文案** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `modals.ts:120-128` 已守卫 IME `isComposing`/`keyCode===229`、`.pf-express-ai-tabs` 已折行、`SetupWizardModal` 保留焦点与选区；`welcome-modal.ts:141-156` 已接入 `layerStack`（`layerId: "welcome-modal"`, `LAYER_PRIORITY.modal`）。 |
| **6. 安全 / 凭据卫生 / 供应链完整性** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `settings.ts:14637` 在 Settings `hide()` 与 `PaperForgeSetupWizardModal.onClose()`（`modals.ts:1229-1290`）均同步清空内存明文草稿 `_expressAiDraftKeys` 与 `_setupJourneyExplicitlyOpened`；`welcome-modal.ts:122` 强制显式下载授权。 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 2026-12-29 Wave 1 审计归档快照 拆出原子 RFC `FE-2026-005B` | 完整承接 `GAP-SET-04`、`GAP-SET-10 ①④⑤⑥`、`GAP-SET-11 ③` 及 `GAP-SET-18` 引导侧锚点，双向互链 `XC-2026-001` 与 `FS-2026-005A` | 待补 Vitest 与 Chromium 窄宽回归 assertions | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环修复与验证 | 闭合 `GAP-SET-04`、`GAP-SET-10 ①④⑤⑥`、`GAP-SET-11 ③`、`GAP-SET-18` 并补 Coordinator `paperforge/plugin/src/settings.ts` 显式开启门控 | 覆盖 `paperforge/plugin/src/settings.ts`（含 `980` `_setupJourneyExplicitlyOpened` 门控）、`paperforge/plugin/src/main.ts`、`paperforge/plugin/src/views/modals.ts`、`paperforge/plugin/src/views/welcome-modal.ts`、`paperforge/plugin/styles.css`；`status` 推进至 `verifying`，保留 Windows 真机代理实测 `[ ]` | `325/325` Rust、`1,467/1,467` Vitest（含 `wave2-settings-upgrade-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`）、`4/4` Chromium UI chaos、`87 CLI / 50 RPC / 2 job` IPC 门禁 PASS | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与 6 维盲区盘点 | 补齐「§0 闭环状态总览」与「6 维边缘场景审查清单」，逐行核查代理透传与引导弹窗生命周期 | 发现 2 项真实 P1 盲区：① `main.ts:4013-4024`/`native-daemon.ts:1089-1097` `fetchBuffer` 绕过 `proxyUrl` + `settings.ts:2635` 漏读 `getLastNativeDaemonError()`；② `modals.ts:1255-1267,1291` 老用户重进向导自闭与草稿漏清 + `welcome-modal.ts:139` 漏接 `layerStack` | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭代理绕过、诊断丢失、老用户向导自闭与 `WelcomeModal` `LayerStack` 2 项 P1 盲区 | `native-daemon.ts:1037-1138`、`settings.ts:18,2640`、`modals.ts:1229-1290`、`welcome-modal.ts:141-156` 落地修复并补单测 | Vitest **112 文件 / 1,471**（含 `tests/loop2-ts-closer.test.ts`）+ Rust Daemon **336/336** + Preflight **12/12** 全绿 | `working-tree` |
