---
rfc_id: FS-2026-002A-fetch-fuzzy-search-queue-and-filing
title: "文献抓取模糊检索、队列重试、错误透传与项目归档闭环"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "229b67f9"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
  - FS-2026-002B-webvpn-chrome-unlock-and-status-sync
contracts:
  - "PBC-FETCH-RECOVERY"
---

# [FS] 文献抓取模糊检索、队列重试、错误透传与项目归档闭环 活 RFC 与闭环设计文档

> **文档角色**：PaperForge 文献抓取（`native.fetch.search` 多源模糊校对、`native.fetch.run` 队列/重试/取消、统一成功与登录墙判定、RPC 错误透传、Zotero 离线兜底与项目归档）的原子活 RFC（拆分自 `PF-20261229-fs-fetch-webvpn-closed-loop.md`）。
> **分工边界**：校园网 WebVPN / Chrome 解锁异步调度、会话有效性探针与设置页状态同步拆归 [FS-2026-002B-webvpn-chrome-unlock-and-status-sync.md](FS-2026-002B-webvpn-chrome-unlock-and-status-sync.md)；共享机制引用 `XC-2026-002` / `XC-2026-004` / `XC-2026-005`。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**（源自 `b6cc5188` 生产源码审计 `GAP-FETCH-02..05, 07..09, 11, 11b, 12, 14, 15`）：
  1. 冷启动打开 Orb 抓取抽屉时 `orgFolderId` 被丢弃导致抓完误入收件箱；单篇补抓未贯穿 `targetZoteroKey` 导致偏航进入模糊检索而无法原地挂接。
  2. `paperforge-client.ts` 将 RPC 错误吞成 `null`，无法区分组件缺失/限流/超时/无权限；`handle_search` 截断为 3 源而非默认全量 6 源；语言硬编码 `zh`；子进程缺少有界超时与树级回收。
  3. Companion、Base 与 Orb 各自判定成功与登录墙，Companion 补抓后不刷新 Base/论文卡；Base 批抓空查询未被诚实记失败、登录墙缺 Chrome 解锁按钮。
  4. 入库后未回填 `resolvedKey` 导致「打开 PDF」不可用；单篇重试进度计数错乱、>20 篇队列被隐藏/不可取消。
  5. 窄宽抽屉操作行裁切；模糊检索输入框缺少 `combobox` ARIA、`aria-live` 与关闭清理。
- **端到端闭环体验目标**：
  - 4 大抓取入口共享唯一 `isCanonicalFetchSuccess` / `isCanonicalFetchLoginWall` 判定器与错误透传协议；多源检索完整 6 源可键盘校对；冷启动稳定归档项目文件夹；>20 篇队列可见可取消可单篇重试；Zotero 离线自动落盘 `fetched-pdfs/<key>.pdf`。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（后端 / 前端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`tool_bridges.rs`（`run_command_with_timeout`、`handle_run`、`handle_search` 6 源、`resolve_widget_lang`、离线兜底存档）、`sync_ops.rs:1040-1067`。
  - 前端（`paperforge/plugin/src/`）：`client/paperforge-client.ts`、`views/paper-interactions.ts`、`views/floating-orb.ts`、`views/paperforge-base-view.ts`、`views/dashboard.ts`、`main.ts`、`styles.css`。
- **Non-Goals**：
  - 不重写伴随仓 `paperforge-fetch` 的站点解析器本身。
  - `native.fetch.unlock` / `configure` 异步 `Deferred` 调度、Chrome 会话文件探针及 WebVPN 状态广播/样式拆归 [FS-2026-002B-webvpn-chrome-unlock-and-status-sync.md](FS-2026-002B-webvpn-chrome-unlock-and-status-sync.md)。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-002-cross-surface-state-ssot](XC-2026-002-cross-surface-state-ssot.md)：入库后跨表面刷新 Base / Companion / Orb 状态。
  - [XC-2026-004-daemon-dispatch-cancel-lifecycle](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)：`Deferred` 有界超时子进程、`kill_pid_tree` 与 child reaping。
  - [XC-2026-005-error-erp-honest-degradation](XC-2026-005-error-erp-honest-degradation.md)：严禁把 RPC 错误吞成 `null`，按真实错误码渲染 L3 ERP CTA。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- `Orb / Base / Companion 输入 DOI·PMID·标题或点「补抓 PDF」` → （若无 `targetZoteroKey` 且非直达标识符）`native.fetch.search`（6 源联邦 + ARIA `combobox` 键盘校对） → `native.fetch.run`（携带 `target_zotero_key` / `org_folder_id` / `lang`） → Zotero 挂载或离线暂存 `fetched-pdfs/<key>.pdf` → `onFetchBatchComplete` 回传 `resolvedKeyByQuery` 与 `assignedFolderId` → Orb 展示「打开 PDF」且 Base / Companion 同步切出 `no_pdf`。
- 命中登录墙时转交 [FS-2026-002B-webvpn-chrome-unlock-and-status-sync.md](FS-2026-002B-webvpn-chrome-unlock-and-status-sync.md) 打开 Chrome 解锁并在成功后自动单篇重试。

### 2.2 前后端唯一共享状态机（SSOT）

| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `searching` | 排队中或模糊检索候选中 | `排队中` / `检索候选…` | 取消 | `downloading` / `failed` |
| `downloading` | `native.fetch.run` 执行中 | `抓取中…` | 取消（终止子进程） | `done` / `needs_login` / `failed` |
| `needs_login` | `isCanonicalFetchLoginWall(res)` 为真 | `需要登录验证` | 打开 Chrome 解锁（转 `002B`）、单篇重试 | `unlocking` → `downloading` |
| `done` | `isCanonicalFetchSuccess(res)` 为真（已入库或本地暂存） | `已入库` / `已入库并归入项目` / `已暂存本地` | 打开 PDF / 打开本地 PDF | `done` |
| `failed` | 无全文、超时、限流、参数无效、引擎缺失或空查询 | 按真实错误码分治显示 | 单篇重试（`1 / 1`）、重新检索、打开设置 | `downloading` / `searching` |

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `native.fetch.search` | `Deferred` + 超时回收 | `{ query, limit?, sources?, oa_only?, year_from?, year_to? }` → `{ count, hits[], source_stats, elapsed_ms }`（省略 `sources` 默认跑 6 源） | `✅` |
| `native.fetch.run` | `Deferred` + 超时回收 | `{ vault, query, target_zotero_key?, org_folder_id?, zotero_collection?, auto_sync?, browser?, interactive?, ensure_pdf? }` → `{ query, resolved_zotero_key, zotero_status, zotero_offline, local_pdf_archived, local_pdf_path, assigned_folder_id, fetch }` | `✅` |

- **错误码 → ERP 恢复映射**（遵守 `XC-2026-005`）：
  - `FETCH_UNAVAILABLE` → 横幅 + 行内错误 → 「文献抓取组件未安装」 → 「前往设置安装」。
  - `WEBVPN_EXPIRED` / `NEEDS_LOGIN` / `BLOCKED_BY_HOST` / `CAPTCHA_REQUIRED` → 顶栏优先横幅 + 行内 CTA → 「校园网会话已过期 / 该出版商需要浏览器验证」 → 「打开 Chrome 解锁」。
  - `NOT_FOUND` / `NO_PDF` → 行内失败 + 折叠详情 → 「未找到可下载全文，可换关键词检索」 → 「重新检索 / 重试」。
  - `RATE_LIMITED` / `TIMEOUT` / `NETWORK_ERROR` → 行内失败 + 批量重试 → 「源站限流或连接超时，请稍后重试」 → 「单篇重试 / 重试失败项」。
  - `VALIDATION_ERROR` / `FETCH_SPAWN_FAILED` → 行内错误 + 折叠诊断 → 「抓取启动失败（展开查看原因）」 → 「查看详情 / 打开设置」。
- **跨表面同步与三轴预算**（遵守 `XC-2026-002` / `XC-2026-003`）：
  - 存储：Zotero 离线暂存仅写验证 `%PDF-` 头的有效文件，同步入库后可安全清理。
  - 内存：单篇流式下载，插件主进程不缓存 PDF 字节。
  - 耗时：`run_command_with_timeout` 并发排空管道 + 有界超时 + `kill_pid_tree` 回收防僵尸进程。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · Wave 1 清零同步）

### 3.1 后端与跨端契约落地

| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **子进程超时与树回收（`GAP-FETCH-05`）** | `handle_run`/`handle_search` 并发排管道、有界超时、`kill_pid_tree` 与子进程回收 | `✅` | `crates/paperforge-daemon/src/tool_bridges.rs:2013-2330, 2955-3025`：接入 `run_command_with_timeout`（同步覆盖 `handle_unlock`/`handle_diagnostics`/`load_raw_school_presets`） |
| **B2** | **默认全量 6 源检索（`GAP-FETCH-11b`）** | 省略 `sources` 时不再截断为 `openalex,crossref,europepmc` | `✅` | `crates/paperforge-daemon/src/tool_bridges.rs:2955-3025`：移除 3 源截断默认跑全量 6 源，显式 `sources` 仍原样透传 |
| **B3** | **动态语言参数（`GAP-FETCH-12`）** | 移除硬编码 `PAPERFORGE_WIDGET_LANG=zh` | `✅` | `crates/paperforge-daemon/src/tool_bridges.rs:2013-2330, 3282-3315`：新增 `resolve_widget_lang(params)`（param → env → locale） |
| **B4** | **Zotero 离线兜底与原地挂接** | `target_zotero_key` 存在时离线写入 `fetched-pdfs/<key>.pdf` | `✅` | `crates/paperforge-daemon/src/tool_bridges.rs:2771-2792`, `sync_ops.rs:1040-1067` |
| **B5** | **RPC 错误透传（`GAP-FETCH-04`）** | 保留 `{ ok: false, error_code, error_message }`，非 JSON 才返回 `null` | `✅` | `paperforge/plugin/src/client/paperforge-client.ts`（`nativeFetchRun` / `nativeFetchSearch` / `nativeFetchUnlock`） |

### 3.2 前端七维组件完备契约落地

| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **冷启动项目归档 & `targetZoteroKey`（`GAP-FETCH-02` / `GAP-FETCH-03`）** | `autoSubmit` 不丢 `orgFolderId`；带 `targetZoteroKey` 跳过模糊检索直抓挂接 | `✅` | `paperforge/plugin/src/views/floating-orb.ts`（`\|\|` 保留 `rawTargetProject`、贯穿 `targetZoteroKey`）、`views/paperforge-base-view.ts:2420-2427`、`main.ts`（`paperforge:open-orb-tool`） |
| **F2** | **统一分类器、Companion & Base 对齐（`GAP-FETCH-07` / `GAP-FETCH-08`）** | 共享 `isCanonicalFetchSuccess` / `isCanonicalFetchLoginWall`；Companion 补抓刷 Base+重绘；Base 补抓支持登录墙 Chrome CTA 且诚实记空查询失败 | `✅` | `paperforge/plugin/src/views/paper-interactions.ts:213-250+`、`views/dashboard.ts`、`views/paperforge-base-view.ts:5357-5625` |
| **F3** | **入库回填 & 队列 >20 篇完整性（`GAP-FETCH-09` / `GAP-FETCH-11`）** | 回填 `resolvedKeyByQuery` 与 `assignedFolderId` 激活「打开 PDF」；单篇重试重置 `1 / 1`；>20 篇队列可见可取消 | `✅` | `paperforge/plugin/src/main.ts`（`onFetchBatchComplete`）、`views/floating-orb.ts` |
| **F4** | **抽屉窄宽防御式布局（`GAP-FETCH-14`）** | 抽屉操作行可折行不裁切 | `✅` | `paperforge/plugin/styles.css:20879-20901, 21599-21949, 26058-26128, 28465-28562`（`flex-wrap: wrap` + `min-width: 0`） |
| **F5** | **ARIA 与关闭清理（`GAP-FETCH-15`）** | 模糊候选输入配 `combobox` ARIA、`aria-live="polite"` 与 `closePopover` 类清理 | `✅` | `paperforge/plugin/src/views/floating-orb.ts`（`role="combobox"` / `aria-expanded` / `aria-controls` / `aria-activedescendant` + `pf-orb-fetch-popover` 清理） |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `✅` | `9/9 passed` |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `✅` | 8 条 `native.fetch.*` 路由 100% 注册 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | **312/312 passed**（含 `timeout`、6 源、`resolve_widget_lang` 回归） |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `✅` | **107/107 文件，1,427/1,427 passed**（含 `spec2-fetch-webvpn-closed-loop.test.ts` 6 用例） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `✅` | **4/4 套件（17/17 子套件）100% passed**（含 Orb 4 套件） |

- **真机待确认项**：待 `2.1.14-beta.10` 在真实 Windows Obsidian 核验 Base 单篇 `no_pdf` 补抓归入指定项目并激活「打开 PDF」、以及 >20 篇队列取消与单篇重试。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 源码审计 | 反向审计 Fetch 搜索、队列、错误与归档链路 | 定位 `GAP-FETCH-02..05, 07..09, 11, 11b, 12, 14, 15` | 登记为阻断项 | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | Wave 1 闭环清零 | 一次性闭环上述全部 12 项缺陷 | 清扫 `tool_bridges.rs` + `paperforge-client.ts` / `floating-orb.ts` / `paperforge-base-view.ts` / `dashboard.ts` / `styles.css` | Rust 312/312 + Vitest 1,427/1,427 + Chromium 4/4 全绿 | `229b67f9` |
| 2026-12-29 | `v1.2-rfc-split` | 活 RFC 拆分升格 | 独立抓取队列/检索/归档与 WebVPN 解锁同步 | 拆为 `FS-2026-002A`，共享机制链接至 `XC-2026-002/004/005` | 完整保留 GAP ID 与源码锚点 | `229b67f9` |
