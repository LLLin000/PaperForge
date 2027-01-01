---
rfc_id: XC-2026-005-error-erp-honest-degradation
title: "统一 ErrorCode → L3 ERP 恢复、禁假绿探针与 5 类空态分治契约"
type: xc
tier: T3
status: verifying
owner: "PaperForge Architecture"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "22bea4ea"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-008-uikit-primitives-theme-and-vault-store
  - FE-2026-003B-live-translation-overlay-and-side-by-side
  - FE-2026-003C-reconstruct-reflowable-reader
  - FE-2026-004A-paperforge-hub-table-cards-and-trees
  - BE-2026-003D-reconstruct-and-trans-daemon-bridges
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - BE-2026-009B-rust-mcp-server-and-probe
  - BE-2026-009C-zero-dependency-skills-hub-and-distribution
  - FS-2026-001A-ocr-execution-and-auto-embed
  - FS-2026-001B-five-surface-status-and-activity-queue
  - FS-2026-001C-ocr-artifacts-conflicts-and-upgrades
  - FS-2026-002A-fetch-fuzzy-search-queue-and-filing
  - FS-2026-002B-webvpn-chrome-unlock-and-status-sync
  - FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm
  - FS-2026-005A-settings-v21-tabs-and-config-mirror
  - FS-2026-005C-credentials-keyring-and-companion-updater
  - FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter
  - FS-2026-006B-spotlight-quick-switcher-and-citations
  - FS-2026-006C-related-papers-and-evidence-comparison
  - FS-2026-008A-vault-migration-barrier-and-rollback
  - FS-2026-008B-storage-explorer-trash-orphans-and-repair
  - FS-2026-008C-state-driven-vault-health-and-healing
contracts:
  - "PBC-FETCH-RECOVERY"
  - "PBC-SINGLE-STATUS-TRUTH"
  - "UI-014"
  - "CITE-006"
  - "RT-012"
  - "RT-013"
  - "RT-014"
  - "AGT-008"
---

# [XC] 统一 `ErrorCode` → L3 ERP 恢复、禁假绿探针与 5 类空态分治契约

```yaml rfc-status
module: "跨模块共享契约"
ceo_summary: "禁假绿探针、L3 恢复文案与空态分治已闭环（Loop 2 接通密钥恢复按钮与真实错误透传）；待真实 WebVPN 与钥匙链复核。"
stage: ci_green
owned_paths:
  - "paperforge/plugin/src/services/feedback.ts"
  - "paperforge/plugin/src/i18n.ts"
  - "paperforge/plugin/src/settings.ts"
release_gates:
  cuj_e2e: ["CUJ-01", "CUJ-03", "CUJ-11"]
  perf_budget: "错误提示渲染 < 50ms（零阻塞重试）"
  upgrade_compat: "兼容未知错误码安全兜底文案与零内部黑话"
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

> **文档类型**：跨切面共享机制 / 多域控制权仲裁契约（Cross-Cutting & Arbitration Contract）。
> **触发条件**：跨 ≥2 个产品域/表面的共享机制，或两份及以上 RFC 对同一状态/手势/数据存在控制权冲突时，**严禁在各功能 RFC 中重复定义**，必须在此建立唯一权威裁决。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 全仓禁假绿探针（`native_pdf`/ONNX/MinerU/PaddleOCR/EasyScholar/`embed.status`/`kernelState` 冷启动/`mcp-check --probe-mcp` 未配置 `mcp_handshake_ok: false`）已闭环；
  - 诚实降级与错误透传闭环：`parseRetrievalMeta` 识别 `fts_fallback`、`retrieve` 输出 `crosslingual_retrieval`、`repair --fix` 按修复后计数返 `rc=0`、`paperforge-client.ts` 保留结构化 `{ ok: false, error_code }` 与 `authStatusAll` `unknown`/`backendLocked`；
  - 5 类 Hub 空态 + 4 类检索空态 + `[@` / 孤儿 / 版本空态分治、阅读器翻译/重构 ERP 出口、`feedback.ts:143-200` 锁超时/批注/记忆/版本双语映射、以及 `i18n.ts` L3 零黑话门禁均已闭环；
  - 自动化验证：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**（含 `feedback-i18n-unification.test.ts`、`ui-reaction-registry.test.ts` 与 `tests/loop2-ts-closer.test.ts`）、Chromium UI 混沌 **4/4**、Preflight **12/12 PASS**、`check_closed_loop_hygiene.py`（`i18n=0-jargon`）**PASS**。
- **✅ Loop 2 源码深审发现与修复闭环（2 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · `ui-reaction-registry.ts` 密钥恢复 CTA 激活 + `stage="save"` 精准文案分流**（`paperforge/plugin/src/services/ui-reaction-registry.ts:134-160`、`paperforge/plugin/src/i18n.ts:867-868, 2252-2253`）：仅当 `stage === "save"` 时包裹 `err_secret_save_failed`，并为 `missing`/`input_required` 产出 `credential.focus_input`、为 `backend_unavailable` 产出 `credential.copy_libsecret_cmd`，全面激活 `settings-v21-layout.ts:494-501` 恢复按钮。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · Express 下载失败透出 `getLastNativeDaemonError()` 真实诊断**（`paperforge/plugin/src/settings.ts:18, 2640` ↔ `paperforge/plugin/src/services/native-daemon.ts:1037-1138`）：已接入 `getLastNativeDaemonError() || "native engine binary unavailable"`，遵守 §2.2 三段式 ERP 真实原因不变量（联动 [FE-2026-005B](FE-2026-005B-express-onboarding-and-welcome.md) / [FS-2026-005C](FS-2026-005C-credentials-keyring-and-companion-updater.md)）。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：
    - [ ] 真实环境复核 live WebVPN 失效、三平台锁定 Keychain、以及外部 MCP 宿主未配置/错误路径下的 ERP 文案与恢复 CTA 端到端体验。
  - **有意不做（Non-Goals / 延后边界）**：跨表面状态广播与 6 态文献枚举归 [XC-2026-002](XC-2026-002-cross-surface-state-ssot.md)；RPC 重试与后台调度归 [XC-2026-004](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)；`python-bridge.ts:28-100` 仅保留纯函数错误分类（内部历史英文 message 不直接暴露至 L3，由 `feedback.ts` 统一翻译）。

---

## 一、适用边界与冲突背景（Stage 0）

### 1.1 为什么必须独立成 XC 契约
- **覆盖产品域 / 表面**：五表面状态与队列告警、Fetch/WebVPN 错误分类与诊断、实时翻译与重构阅读器异常出口、PaperForge Hub 5 类空态与离线横幅、Settings V2.1 探针/冷启动内核条/`paperforge/plugin/src/services/ui-reaction-registry.ts`、OS 密钥链与伴随组件下载诊断、混合检索 4 类空态与诚实降级、Spotlight/Quick Switcher/`[@` 引用补全、Storage Explorer/`doctor`/`repair`/孤儿检测、以及 Rust MCP 自检探针（`mcp-check --probe-mcp`）。
- **历史分散定义导致的真实事故**：
  1. **多处假绿探针误导用户与 Agent**：`native_pdf` / 本地 ONNX 未查文件即报 `reachable: true`；MinerU 误测 PaddleOCR 地址且 HTTP 400 无条件放行；EasyScholar 把 `api_code.is_none()` 判绿；`embed.status` 仅查二进制不查权重；`probe_installation_native` 无条件报 `ready`；冷启动 `kernelState === null` 默认 `daemonOk = true`（`GAP-SET-02`、`GAP-SET-13`）；`mcp-check --probe-mcp` 未配置时回落进程内自测返回 `mcp_handshake_ok: true` 假阳性（`GAP-PROTO-10`）。
  2. **降级谎报与普通 0 命中误报损坏**：`native.embed.search` 返回 `mode: "fts_fallback", fallback: true`，客户端仅判 `effMode === "bm25"` 而谎报未降级；`retrieve` 漏输出 `crosslingual_retrieval`，导致每一次正常 0 命中证据检索都被劫持成 `runtime-unsupported`（版本 `?`）（`GAP-SEARCH-02`）。
  3. **吞错变空态与错误码格式失配**：`paperforge/plugin/src/services/ui-reaction-registry.ts` 匹配点号 `credential.` 而 Rust `crates/paperforge-daemon/src/auth_ops.rs` 发下划线 `CREDENTIAL_*`，且 `applyReactionToSlot` 丢弃 `suggestedAction`（`GAP-SET-15`）；`paperforge/plugin/src/client/paperforge-client.ts` 多处 `catch` 吞错返回 `null`（`GAP-FETCH-04`、`GAP-SEARCH-08`、`GAP-SET-09`）；`repair --fix` 修完后仍因修复前计数返回 `ok: false, exit_code: 1`（`GAP-UPG-10`）；`services/feedback.ts` 漏映射批注/记忆/锁超时错误码直出英文堆栈（`GAP-ANNO-14b`）。
  4. **空态混淆与 L3 黑话泄漏**：版本筛选 0 命中误显示「暂无备份」（`GAP-ANNO-13`）；`[@` 无结果静默消失（`GAP-SEARCH-10`）；孤儿检测 0 孤儿静默无反馈（`GAP-UPG-12`）；UI 透出 `margin_fallback`、`BM25`、`Hybrid centroid`、`/pf-deep`、硬编码 `Remove`/`(untitled)`（`GAP-ANNO-14a`、`GAP-SEARCH-15b`、`GAP-OCR-14`）。

### 1.2 唯一权威裁决范围与非目标
- **本契约唯一裁决（Authoritative Scope）**：
  1. 后端错误码 → 前端 L3 ERP 三段式（问题 + 原因 + 可执行恢复按钮 Action CTA）统一映射与透传规则（`paperforge/plugin/src/services/ui-reaction-registry.ts` + `services/feedback.ts`）；
  2. 禁假绿探针铁律（覆盖 OCR / Embed / MinerU / PaddleOCR / EasyScholar / `kernelState` / `mcp-check --probe-mcp` / `fetch.status`）；
  3. 诚实降级契约（混合检索 vs `fts_fallback`、修复后返回码、锁屏/无密钥链态区分）；
  4. PaperForge Hub 5 类空态、检索 4 类空态与 `[@` / 孤儿 / 版本空态分治规则；
  5. L3 研究者可读文案红线（零内部枚举、零算法黑话、零硬编码英文、零静默吞错）。
- **明确不裁决（Non-Goals）**：
  - 状态总线广播顺序与 6 态文献枚举定义归 [XC-2026-002](XC-2026-002-cross-surface-state-ssot.md)；
  - 各业务 RPC 内部重试策略与后台调度归 [XC-2026-004](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)。

---

## 二、外环：跨切面唯一契约与控制权仲裁矩阵（Stage 1 · 冻结）

### 2.1 共享机制 / 优先级 / 仲裁总表

| 冲突场景 / 共享触点 | 参与方 A | 参与方 B | 唯一裁决规则（优先级 / 归属权） | 违规兜底与可观测信号 |
| :--- | :--- | :--- | :--- | :--- |
| **RPC 失败透传 vs `null` 吞错** | `paperforge/plugin/src/client/paperforge-client.ts` | 所有前端视图 / 调用方 | **严禁把结构化 RPC 错误吞成 `null` 或空数组**：保留 `{ ok: false, error_code, error_message }`（仅真非 JSON 坏包可返回 `null`）；下游必须进入 ERP 错误态并保留用户上下文与「重试」CTA | 覆盖 `nativeFetch*`、`nativeProviderModels`、`nativeEmbedSearch`、`authStatusAll`、`getBaseTableSnapshot` |
| **错误码命名对齐与 Action CTA 渲染** | Rust `ErrorCode`（如 `CREDENTIAL_BACKEND_LOCKED`、`LOCK_TIMEOUT`、`PAPER_NOT_FOUND`） | `paperforge/plugin/src/services/ui-reaction-registry.ts` / `services/feedback.ts#formatHumanError` | 统一规范化大小写与分隔符（兼容下划线与点号），**严禁把锁定/权限/无后端态折叠为 `false`「未配置」**；`applyReactionToSlot` **必须**渲染 `rx.suggestedAction` 可执行按钮 | 未登记错误码须记录诊断并给带「复制错误 / 打开诊断」的安全兜底，不直接抛生肉堆栈 |
| **禁假绿探针裁决（零伪装就绪）** | `crates/paperforge-daemon/src/probe_ops.rs` / `crates/paperforge-daemon/src/tool_bridges.rs` / `crates/paperforge-daemon/src/embed_bridge.rs` / `crates/paperforge-daemon/src/mcp.rs` / `paperforge/plugin/src/settings-v21-layout.ts` | 用户配置页与 AI Agent 验收 | **只有真实核验全部运行依赖后才允许返回绿灯**：本地模式必查二进制 + ONNX 权重；MinerU 必用 MinerU 地址与载荷且拒绝 400/422；EasyScholar 必检 `api_code == 200`；`trans`/`embed` 不能仅测免鉴权 `GET /models`；冷启动 `kernelState === null` 默认 `unknown`（绝不 `daemonOk = true`）；`mcp-check` 未配置时 `mcp_handshake_ok` 必须 `false` | `self_test_ok` 与真实外部 `mcp_handshake_ok` 严格分字段 |
| **诚实降级与真实成功判定** | `native.embed.search` / `retrieve` / `repair --fix` | `parseRetrievalMeta` / Companion / Spotlight | **`mode ∈ {bm25, fts_only, fts_fallback, bm25_metadata_fallback}` 或 `fallback: true` 一律判定为 `degraded: true, crosslingualRetrieval: false`**；Rust `retrieve` 必须输出 `runtime.capabilities.crosslingual_retrieval` 与 `degraded_reason`；`repair --fix` 必须按**修复后**剩余问题数判定 `ok: remaining_issues == 0` | 杜绝正常 0 命中被误报 `runtime-unsupported`（版本 `?`）及成功修复反抛 `VALIDATION_ERROR` |
| **PaperForge Hub 5 类空态分治** | Base 表格 / 卡片 / 智能视图 | 后端离线 / 全库为空 / 筛选 0 / 正向清空 / 空项目 | **严格按优先级判定**：① 后端离线/快照错误 → 离线横幅+重试；② 全库 0 篇 → 首次引导+同步 Zotero；③ 筛选/搜索 0 → 无匹配+重置筛选；④ 智能视图清空（收件箱/未归类/缺 PDF 为 0）→ 正向完成态；⑤ 空自建项目 → 空项目+抓取到此项目 | 严禁把后端离线伪装成「文献库为空」或把正向清空混入「筛选无结果」 |
| **检索 4 类空态与 `[@` / 孤儿 / 版本空态** | Companion 检索 / Quick Switcher / `[@` 补全 / `OrphanModal` / Companion Versions | 0 命中 / 未建索引 / 筛选排除 / 真无孤儿 | 检索分治：`empty_vault_not_synced` / `empty_not_indexed` / `empty_no_match` / `empty_filter_excluded`；`[@` 无匹配与空库必须显示明确提示行（禁静默消失）；孤儿检测 0 孤儿给正向 Notice；版本筛选 0 命中提示「重置筛选」而非「暂无备份」 | 杜绝用户误判「功能坏了」或「没反应」 |
| **L3 人类可读文案红线（Zero Jargon）** | `paperforge/plugin/src/i18n.ts` / 视图组件 / `crates/paperforge-daemon/src/health_ops.rs` | 研究者可见 UI（含诊断弹窗、弹层、徽标） | 统一走 `paperforge/plugin/src/i18n.ts` 双语词条（L3 ≤14 字）；**严禁暴露** `margin_fallback`、`exact_visual`、`workspace_registry`、`BM25`、`Hybrid centroid`、`/pf-deep`、硬编码 `"Remove"`/`"(untitled)"`、裸 `${record.id}` 或未脱敏本机绝对路径 | `scripts/check_closed_loop_hygiene.py` 自动阻断违禁词回归 |
| **阅读器错误出口（翻译 / 重构）** | `paperforge/plugin/src/views/pdf-live-translation.ts` / `paperforge/plugin/src/views/reconstruct-reader.ts` | RPC 抛错 / 空 HTML / 翻译失败 | **禁止无限加载骨架**：重构渲染 `try/catch` 后展示报错态 +「重试」+「返回 PDF」；翻译失败回滚 `"original"` 并提供使用当前页/缩放的重试胶囊 + `×`；强制重译确认启动成功后再清旧缓存 | `GAP-PDF-17/18` 已确立该恢复模式为全阅读器标准 |

### 2.2 全生命周期不变量（Invariants）
1. **三段式 ERP 完备不变量**：面向用户的所有报错必须回答三件事——发生了什么（问题）、为什么（真实原因）、接下来点哪里（可执行 Action CTA）。
2. **零假绿不变量**：任何探针、状态条或安装回执在依赖缺失、冷启动未回包、未配置或仅检查部分条件时，严禁返回 `ready` / `available: true` / `mcp_handshake_ok: true` / `daemonOk = true`。
3. **空态 ≠ 错误态 ≠ 降级态不变量**：0 命中不得触发版本不支持报错；后端异常不得渲染为空库；关键词降级不得冒充跨语言混合检索。
4. **错误上下文保留不变量**：触发报错或降级后，必须保留用户输入的查询词、表单草稿、当前页码或失败项列表，支持原地一键重试。
5. **诚实文案不变量**：UI 承诺的语义必须与后端真实行为 100% 一致（例如不可声称「自动备份」若后端直接覆写；不可声称「永久移除」若实际移入回收站；不可声称「已就绪」若仅装了二进制缺模型权重）。

### 2.3 受约束的关联 RFC 双向互链清单

| 关联 RFC ID | 角色（生产者 / 消费者 / 仲裁方） | 必须遵守的本契约条款 |
| :--- | :--- | :--- |
| `FS-2026-001B-five-surface-status-and-activity-queue` | 消费者 | 五表面禁透 `/pf-deep` 黑话；良性合并 `pipeline_job_conflict`；部分失败不弹矛盾「完成」Toast |
| `FS-2026-002A-fetch-fuzzy-search-queue-and-filing` | 消费者 / 生产者 | 保留 `{ ok: false, error_code, error_message }` 禁吞成 `null`；`fetch.status` 校验会话文件有效性禁假绿 |
| `FE-2026-003B-live-translation-overlay-and-side-by-side` | 消费者 | 翻译失败回滚 `"original"`，错误胶囊带实时页/缩放重试与 `×`；强制重译确认启动后再清旧缓存 |
| `FE-2026-003C-reconstruct-reflowable-reader` | 消费者 | `reconstructRender` 抛错/空 HTML 必出 ERP 报错态 +「重试」+「返回 PDF」 |
| `FE-2026-004A-paperforge-hub-table-cards-and-trees` | 消费者 | 严格执行 PaperForge Hub 5 类空态分治（离线横幅可达，不把断连吞为空库） |
| `FS-2026-005A-settings-v21-tabs-and-config-mirror` | 消费者 | `paperforge/plugin/src/services/ui-reaction-registry.ts` 兼容 `CREDENTIAL_*` 下划线并渲染 `suggestedAction`；冷启动禁默认 `daemonOk = true` |
| `FS-2026-005C-credentials-keyring-and-companion-updater` | 生产者 / 消费者 | 消灭全部假绿探针（`native_pdf`/`local_onnx`/MinerU/EasyScholar/`embed.status`/`probe_installation`）；安装失败带真实诊断与恢复 CTA |
| `FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter` | 生产者 / 消费者 | `parseRetrievalMeta` 识别 `fts_fallback` 诚实降级；`retrieve` 必输出 `crosslingual_retrieval`；杜绝 0 命中误报 `runtime-unsupported` |
| `FS-2026-006B-spotlight-quick-switcher-and-citations` | 消费者 | Spotlight `@` 与 Quick Switcher 冷启动失败显式呈现错误+重试；`[@` 空库/无匹配不静默消失；清除算法黑话与硬编码英文 |
| `FS-2026-008B-storage-explorer-trash-orphans-and-repair` | 生产者 / 消费者 | `repair --fix` 按修复后计数返 `rc=0`；`doctor` 补 `quick_check` 与升级检查并脱敏路径；0 孤儿正向 Notice；文案与回收站语义一致 |
| `BE-2026-009B-rust-mcp-server-and-probe` | 生产者 | `mcp-check --probe-mcp` 未配置必返 `mcp_handshake_ok: false`（与 `self_test_ok` 分离）；`skill-sync-all`/`skill sync-hub` 失败必返非零 `rc` |

---

## 三、中环：全仓落地与横向对齐台账（Stage 2 · 实时同步）

| # | 契约条款 / 共享基础设施 | 关键核验点 | 状态 | 源码锚点与对齐说明 |
| :-: | :--- | :--- | :-: | :--- |
| **X1** | **OCR/Fetch/阅读器/Hub 首批 ERP 与 5 空态对齐** | Fetch 保留错误对象与会话校验；翻译/重构可重试；Hub 5 空态可达与离线横幅；零 `/pf-deep` 黑话 | `✅` | **GAP-OCR-01/02/14b, GAP-FETCH-04/16, GAP-PDF-17/18, GAP-BASE-01/07 已清零**：`paperforge/plugin/src/client/paperforge-client.ts`、`crates/paperforge-daemon/src/tool_bridges.rs`、`paperforge/plugin/src/views/pdf-live-translation.ts:1150-1438`、`paperforge/plugin/src/views/reconstruct-reader.ts:266-390`、`paperforge/plugin/src/views/paperforge-base-view.ts` |
| **X2** | **Settings 全部假绿探针清零 & 冷启动诚实状态** | 修复 `native_pdf`/ONNX/MinerU/PaddleOCR 403/EasyScholar/`embed.status`/`probe_installation`/冷启动 `daemonOk` 与安装失败原因透传；`crates/paperforge-daemon/src/health_ops.rs` 尊重自定义 `configDir` | `✅` | **GAP-SET-02/12/13/15 已清零**：`crates/paperforge-daemon/src/embed_bridge.rs`（`available = binary_available && model_ready`）、`crates/paperforge-daemon/src/tool_bridges.rs:4606-4638, 4754, 4806-4938` 与 `crates/paperforge-daemon/src/probe_ops.rs:203-211, 989-1023, 1120-1168, 1275-1350, 1608, 1695, 2541`（ONNX/`native_pdf`/MinerU 200 JSON code/PaddleOCR 401-403-400-422/EasyScholar `api_code==200`/统一 `is_local_embedding_mode`）、`crates/paperforge-daemon/src/health_ops.rs:34-62`（`resolve_obsidian_config_dir`）、`paperforge/plugin/src/settings-v21-layout.ts`（冷启动 `Checking…` 禁假绿 + `probed` 追踪）、`crates/paperforge-daemon/src/supervisor.rs:2422-2429`；测：Rust 325/325 + `wave2-settings-upgrade-closed-loop.test.ts` |
| **X3** | **错误码映射引擎统一（`ui-reaction-registry` + `paperforge/plugin/src/services/feedback.ts`）** | 兼容 `CREDENTIAL_*` 下划线并渲染 `suggestedAction`；映射批注/记忆/版本/锁超时错误码；`authStatusAll`/`nativeProviderModels` 保留错误态 | `✅` | **GAP-SET-09/12 / GAP-ANNO-14b 已清零**：`paperforge/plugin/src/client/paperforge-client.ts`（`authStatusAll` 保留 `unknown`/`backendLocked`、`authDeleteSecret`、`nativeProviderModels` 返回 `{ ok: false, error_code, error }`）、`paperforge/plugin/src/services/ui-reaction-registry.ts:46, 112`（`canonicalCredentialSubcode` 兼容 `CREDENTIAL_*`/`credential.*`）、`paperforge/plugin/src/settings-v21-layout.ts`（渲染 `rx.suggestedAction`）、`paperforge/plugin/src/services/feedback.ts:143-200`（L3 ZH/EN 映射置于通用 timeout 前）；测：`wave2-client-services-closed-loop.test.ts`、`feedback-i18n-unification.test.ts`、`wave2-settings-upgrade-closed-loop.test.ts` |
| **X4** | **混合检索降级诚实度 & 0 命中防误报** | `parseRetrievalMeta` 认 `fts_fallback`；`retrieve` 必出 `crosslingual_retrieval` 与 `degraded_reason`；Spotlight `@` / Quick Switcher 显式呈现错误+重试；`[@` 显示空态行 | `✅` | **GAP-SEARCH-02/08/10/11 已清零**：`crates/paperforge-daemon/src/board_ops.rs` & `crates/paperforge-daemon/src/query_ops.rs`（`runtime.capabilities.crosslingual_retrieval: true` + `route_explanation`）、`paperforge/plugin/src/client/paperforge-client.ts`（`fts_fallback` 诚实报 `degraded: true, crosslingualRetrieval: false`、`nativeEmbedSearch` 不吞错）、`paperforge/plugin/src/views/dashboard.ts`（传 `deep: false`、窄化 `runtime-unsupported`、显示 FTS 降级横幅）、`paperforge/plugin/src/views/floating-orb.ts:4601-4695, 4830-4840`、`paperforge/plugin/src/views/citation-suggest.ts:19-21, 112-151, 425-487`（`CITATION_EMPTY_KEY`）、`paperforge/plugin/src/views/quick-switcher.ts:149-182, 439-534`；测：`wave2-search-companion-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`、Rust 325/325 |
| **X5** | **维护诊断与空态/承诺文案诚实化** | `repair --fix` 按修复后计数返 `rc=0`；`doctor` 补 `quick_check` 与脱敏路径；0 孤儿给正向 Notice；版本筛选 0 命中提供重置筛选；修正「永久移除」/「自动备份」误导文案 | `✅` | **GAP-UPG-04/06/10/12 / GAP-ANNO-06/13a 已清零**：`crates/paperforge-daemon/src/ops_misc.rs`（`repair --fix` 修复后全清返 `ok: true` / exit `0`）、`crates/paperforge-daemon/src/health_ops.rs:807-824`（`PRAGMA quick_check`）、`paperforge/plugin/src/views/modals.ts:279-315, 349, 387-470, 568-645`（诚实可恢复回收站文案、0 孤儿正向 Notice）、`paperforge/plugin/src/views/dashboard.ts`（版本筛选 0 命中与 `version_no_backups` 分离并配重置筛选 + 展示层恢复文案）；测：Rust 325/325、`wave2-settings-upgrade-closed-loop.test.ts`、`wave2-search-companion-closed-loop.test.ts` |
| **X6** | **L3 内部枚举与算法黑话清零** | 移除批注弹层 `grounding_tier` 原词、`BM25`/`Hybrid centroid` 算法黑话、硬编码 `"Remove"`/`"(untitled)"` 与裸 `${record.id}` | `✅` | **GAP-ANNO-14a / GAP-SEARCH-15/15b 已清零**：`paperforge/plugin/src/views/pdf-annotator.ts`（`_formatGroundingTierLabel`）、`paperforge/plugin/src/i18n.ts:55, 171-173, 180-181, 803, 1519, 1769-1771, 1778-1779`（清洗 `BM25`/hybrid 并补 `orphan_none_found`/`ev_action_remove`/`ev_untitled`/`search_fts_fallback_notice`）、`paperforge/plugin/src/views/dashboard.ts`（清洗可见裸 `${record.id}` 与英文硬编码，仅保留 `data-paper-id` 属性于 `.paperforge-record-result` `paperforge/plugin/src/views/dashboard.ts`）、`paperforge/plugin/src/settings.ts`（移除 `workspace_registry`）；测：`check_closed_loop_hygiene.py` (`i18n=0-jargon`)、`wave2-annotations-modals-closed-loop.test.ts`、`wave2-search-companion-closed-loop.test.ts` |
| **X7** | **MCP 自检与 Skills 返回码去假阳性** | `mcp-check --probe-mcp` 未配置必返 `mcp_handshake_ok: false`（新增 `self_test_ok`）；`skill-sync-all` 与 `skill sync-hub` 错误时返非零 `rc` 与 `PFResult` | `✅` | **GAP-PROTO-10/11 已清零**：`crates/paperforge-daemon/src/mcp.rs`（未配置返回 `mcp_handshake_ok: false` 与 `self_test_ok` 分离；`sync_skill_hub_with_paths` 传播 `.skill-meta.json` 写错并返 `PFResult` + exit `1`）、`crates/paperforge-daemon/src/kernel_router.rs:729-858`、`crates/paperforge-daemon/src/main.rs`（`skill_sync_exit_code`）；测：Rust 325/325 |

---

## 四、内环：自动化门禁与回归验收（Stage 3 · 实测回填）

| 门禁 / 回归测试 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生、双向互链与 L3 词表校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `✅` | 全量 34 份活 RFC 阶段闸门、双向互链、CSS 与 L3 词表门禁 PASS |
| Rust 诚实探针、检索元数据、`repair` 与 `mcp-check` 单测 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | Wave 2 已验证：`325/325` Rust 测试通过（真机 live WebVPN / Keychain / 外部 MCP 客户端握手待真机另验） |
| 插件错误映射、`parseRetrievalMeta` 与空态分治 Vitest | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test` | `✅` | Wave 2 已验证：`1,467/1,467` Vitest PASS、`4/4` Chromium UI chaos PASS、`87 CLI / 50 RPC / 2 job` IPC 门禁 PASS |
| 真机端到端 ERP 恢复体验复核 | 真机 live WebVPN / 三平台 Keychain / 外部 MCP 宿主实测 | `[ ]` | 待真机验证锁定钥匙串、断网代理失败与未配置 MCP 宿主下的真实 ERP 文案与恢复按钮可达性 |

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实测锚点 / 盲区与处置说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | ✅ 已闭环 | `ui-reaction-registry.ts:169` 强制 `showToast = !hasInlineSlot` 防双弹窗风暴；`authStatusAll` 锁屏/瞬态返回 `unknown` 不覆盖既有已配置状态；翻译/重构错误态均保留上下文支持原地重试。 |
| **2. 异常 / 坏数据 / 代理 / 崩溃恢复** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `feedback.ts:143-200` 完整覆盖锁超时/版本/记忆/批注/网络/429/404；`paperforge-client.ts` 透传 `{ ok: false, error_code }`；`settings.ts:18, 2640` 已调用 `getLastNativeDaemonError()` 透出真实下载/SHA-256 诊断。 |
| **3. Windows 平台特性与句柄锁** | ✅ 已闭环 | `feedback.ts:195-218` 准确映射 Windows `os error 10061`/`10060`/`10054` 与 `EACCES`/`EBUSY`/`access is denied` 为 L3 可操作中文/英文恢复提示；真机 Keychain/WebVPN 实测待签收。 |
| **4. 规模 / 内存 / 性能边界** | ✅ 已闭环 | 错误格式化与反应注册表全为无状态纯函数（O(1) 匹配），无日志膨胀或内存滞留；单行错误摘要有界截断。 |
| **5. UX / CJK / IME / 窄窗 / 焦点 / 诚实文案** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `i18n.ts` 通过 `check_closed_loop_hygiene.py` 0 黑话门禁，5 类 Hub 空态 + 4 类检索空态 + `[@` 空态全分治；`ui-reaction-registry.ts:134-160` 已补齐密钥 `suggestedAction` 与 `stage="save"` 文案分流。 |
| **6. 安全 / 凭据卫生 / 供应链完整性** | ✅ 已闭环 | `feedback.ts` 与 `health_ops.rs` 脱敏本机绝对路径与原始堆栈，严禁在报错槽/Toast 中回显 API 密钥明文或环境变量值。 |

---

## 五、迭代与仲裁演进日志（Stage 4 · Living Revision Log）

| 日期 | Revision | 类型 | 变更或裁决原因 | 受影响 RFC 范围 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建契约 | 抽离统一 `ErrorCode` → L3 ERP 恢复、全仓禁假绿探针、诚实降级、5 类/4 类空态分治及 L3 零黑话唯一权威契约 | `FS-2026-001B`, `FS-2026-002A`, `FE-2026-003B`, `FE-2026-003C`, `FE-2026-004A`, `FS-2026-005A`, `FS-2026-005C`, `FS-2026-006A`, `FS-2026-006B`, `FS-2026-008B`, `BE-2026-009B` | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 收口转 `verifying` | 闭环 `X2`～`X7`（`GAP-SET-02/09/12/13/15`、`GAP-SEARCH-02/08/10/11/15/15b`、`GAP-ANNO-06/13a/14a/14b`、`GAP-UPG-04/06/10/12`、`GAP-PROTO-10/11`），回填 `325/325` Rust、`1,467/1,467` Vitest、`4/4` Chromium UI chaos、`87 CLI / 50 RPC / 2 job` IPC 门禁 | `FS-2026-005A`, `FS-2026-005C`, `FS-2026-006A`, `FS-2026-006B`, `FS-2026-008B`, `BE-2026-009B` | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与 6 维盲区盘点 | 补齐「§0 闭环状态总览」与「6 维边缘场景审查清单」，逐行核查 `ui-reaction-registry.ts`/`feedback.ts`/`settings.ts` 恢复闭环 | 发现 2 项真实 P1 盲区（均已于 `v1.3-loop2-closed` 修复并单测覆盖） | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | `ui-reaction-registry.ts:134-160` + `i18n.ts:867-868,2252-2253` 激活密钥恢复 CTA 与 `stage="save"` 分流；`settings.ts:18,2640` 透出 `getLastNativeDaemonError()`；Vitest **112 文件 / 1,471** + Rust **336/336** + Preflight **12/12** 全绿 | `FS-2026-005A`, `FE-2026-005B`, `FS-2026-005C` | `working-tree` |
