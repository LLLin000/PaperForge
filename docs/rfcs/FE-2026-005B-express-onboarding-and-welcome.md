---
rfc_id: FE-2026-005B-express-onboarding-and-welcome
title: "首次启动 WelcomeModal、Express 引导代理恢复与 SetupWizardModal"
type: frontend
tier: T2
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - FS-2026-005A-settings-v21-tabs-and-config-mirror
contracts:
  - "RT-001"
  - "RT-003"
  - "CFG-001"
  - "CFG-008"
---

# [FE] 首次启动 WelcomeModal、Express 引导代理恢复与 SetupWizardModal 活 RFC 与闭环设计文档

> **使用说明**：本 RFC 聚焦纯前端首次开箱引导链路——`PaperForgeWelcomeModal` 下载授权门禁、Express Setup 与代理重试恢复、密钥草稿防护及 `PaperForgeSetupWizardModal` 焦点/忙态守卫（T2）。
> `LayerStack` Esc 退栈、快捷键与焦点归位统一引用 [XC-2026-001-layerstack-focus-lightbox.md](XC-2026-001-layerstack-focus-lightbox.md)；Settings V2.1 六标签页与 `persistConfigField` 配置落盘路径见 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，设计系统见 [docs/DESIGN-SYSTEM.md](../DESIGN-SYSTEM.md)。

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
| Express Setup 引擎准备区 | 代理输入框 +「使用代理重试安装」 | 首次下载失败后展示；代理 URL 非空或留空走系统代理 | 真实透传 `_setupProxyUrl` 至 `_downloadNativeEngine` 与 `main.ts` 下载器 | 安装成功推进至 Zotero/AI 步骤 | 显示非空诊断原因，保留输入代理草稿 |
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
| **1** | **数据与状态闭环** | 代理重试真实透传、`_setup_complete` 仅在提交成功后置位、显式重装仍可进入向导、主 CTA 与 Tab 2 共用配置写路 | `[x]` | ✅ **GAP-SET-04 (已闭合)**：`paperforge/plugin/src/settings.ts:2601-2620` 与 `paperforge/plugin/src/main.ts:3800-3825` 将 `_setupProxyUrl` 经 `_downloadNativeEngine` → `grantEngineDownloadConsent({ triggerDownload: true, proxyUrl })` 透传至 `ensureNativeDaemonDownloaded`（`native-daemon.ts:899,952` `envWithProxyOverride`）。<br>✅ **GAP-SET-10 ④ (已闭合)**：`settings.ts:1768-1781` 移除 `_startSetupJourney` 内提前落盘 `_setup_complete = false`；Coordinator 补齐 `settings.ts:980-984` `_setupJourneyExplicitlyOpened` 门控（`this.plugin.settings._setup_complete === false \|\| this._setupJourneyExplicitlyOpened`），确保显式重装可打开 Setup Journey 而不清除 `_setup_complete`。<br>✅ **GAP-SET-18 (已闭合)**：Tab 2 已统一经 `cli.configSet` 双写对齐（见 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)）。回归：`wave2-client-services-closed-loop.test.ts`。 |
| **2** | **交互与焦点闭环** | 忙态 `canClose` + `LayerStack`、重绘不抢焦点、Consent 门禁严格一致 | `[x]` | ✅ 基类 `PaperForgeModal` 焦点陷阱：`paperforge/plugin/src/views/modals.ts:64-211`。<br>✅ **GAP-SET-10 ①⑤⑥ (已闭合)**：① `settings.ts:12213-12255,12618-12660,12719-12735` 保存 OCR/Embed 密钥后清空 `_expressAiDraftKeys.ocr/.embed` 并调用 `syncC2Header()`，`!rtReady` 时禁用保存按钮；⑤ `modals.ts:166-182,1070-1210` `PaperForgeSetupWizardModal` 增加忙态 `canClose`、`LayerStack` priority `50`（忙态被拦时自动重新入栈）并在 `_renderBody()` 重绘时保留输入焦点与选区；⑥ `welcome-modal.ts:122-137` 无论 `engineInstalled` 真假复选框均保持可交互并门控主按钮。回归：`wave2-settings-upgrade-closed-loop.test.ts`。 |
| **3** | **防御式布局闭环** | Express AI 标签栏窄宽零溢出、0 `!important` | `[x]` | ✅ **GAP-SET-11 ③ (已闭合)**：`paperforge/plugin/styles.css:14538-14545,24497-24505` 为两处 `.pf-express-ai-tabs` 补齐 `flex-wrap: wrap; max-width: 100%; min-width: 0;`。回归：`check_closed_loop_hygiene.py` + `npm run lint:css` PASS。 |
| **4** | **错误与恢复闭环** | 下载失败显真实诊断、保留代理输入草稿、禁用必败动作 | `[x]` | ✅ 代理透传（`GAP-SET-04`）、`!rtReady` 禁用（`GAP-SET-10 ①`）与底层下载诊断保留（`native-daemon.ts:916` `getLastNativeDaemonError()` / [FS-2026-005C-credentials-keyring-and-companion-updater.md](FS-2026-005C-credentials-keyring-and-companion-updater.md) `GAP-SET-08`）均已闭合。 |
| **5** | **文案与认知闭环** | L3 ≤14 字、双语 `i18n.ts`、0 黑话/0 UI Emoji | `[x]` | ✅ `python3 -I scripts/check_closed_loop_hygiene.py` 校验 `i18n=0-jargon` 通过。 |
| **6** | **生命周期清理** | 关闭/切步清空明文草稿、释放监听与 `LayerStack` | `[x]` | ✅ `settings.ts:14580` `hide()` 清空 `_expressAiDraftKeys`；`PaperForgeSetupWizardModal` 关闭时释放 `LayerStack`。 |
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

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 `PF-20261229-fs-settings-onboarding-credentials-runtime` 拆出原子 RFC `FE-2026-005B` | 完整承接 `GAP-SET-04`、`GAP-SET-10 ①④⑤⑥`、`GAP-SET-11 ③` 及 `GAP-SET-18` 引导侧锚点，双向互链 `XC-2026-001` 与 `FS-2026-005A` | 待补 Vitest 与 Chromium 窄宽回归 assertions | `pending-closure` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环修复与验证 | 闭合 `GAP-SET-04`、`GAP-SET-10 ①④⑤⑥`、`GAP-SET-11 ③`、`GAP-SET-18` 并补 Coordinator `settings.ts:980` 显式开启门控 | 覆盖 `settings.ts`（含 `980` `_setupJourneyExplicitlyOpened` 门控）、`main.ts`、`modals.ts`、`welcome-modal.ts`、`styles.css`；`status` 推进至 `verifying`，保留 Windows 真机代理实测 `[ ]` | `325/325` Rust、`1,467/1,467` Vitest（含 `wave2-settings-upgrade-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`）、`4/4` Chromium UI chaos、`87 CLI / 50 RPC / 2 job` IPC 门禁 PASS | `working-tree-wave2` |
