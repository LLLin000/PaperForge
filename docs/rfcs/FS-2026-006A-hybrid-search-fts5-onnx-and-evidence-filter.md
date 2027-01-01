---
rfc_id: FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter
title: "混合检索（FTS5 + ONNX/云端向量 RRF）、证据过滤与协作取消"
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
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - FS-2026-006B-spotlight-quick-switcher-and-citations
  - FS-2026-006C-related-papers-and-evidence-comparison
contracts:
  - "LIB-014"
  - "LIB-015"
  - "READ-009"
  - "READ-010"
  - "MEM-015"
  - "PERF-006"
  - "MEM-012"
  - "MEM-013"
  - "MEM-014"
---

# [FS] 混合检索（FTS5 + ONNX/云端向量 RRF）、证据过滤与协作取消 活 RFC 与闭环设计文档

```yaml rfc-status
module: "混合检索与引用"
ceo_summary: "检索覆盖率（coverage）与跨语言生效状态（crosslingual_effective）已贯通 Rust/插件/MCP 并过单测；待千篇实库抽查。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/embed_bridge.rs"
  - "crates/paperforge-daemon/src/query_ops.rs"
release_gates:
  cuj_e2e: ["CUJ-06"]
  perf_budget: "1,000+ 篇混合检索走 Deferred 池支持协作取消"
  upgrade_compat: "无 ONNX/断网时诚实降级为 FTS5 检索"
  rollback_safe: true
rings:
  outer: done
  middle: done
  l1: done
  l2: pending
rigor:
  six_dim: done
  domain: done
open_gaps: 0
ceo_decisions: []
verified_commit: "e970df98"
```

> **使用说明**：本 RFC 聚焦 PaperForge 混合检索主干引擎（`search`、`retrieve`、`native.embed.search`、`retrieve.cancel`、`embed.warmup`）、`--evidence-type body|object` 筛选、云端向量 `vault` 注入、协作取消槽位、降级诚实度契约及 Companion 检索抽屉的查询执行与结果归一化（T3）。
> Spotlight/Quick Switcher/`[@` 引用补全已拆归 [FS-2026-006B-spotlight-quick-switcher-and-citations.md](FS-2026-006B-spotlight-quick-switcher-and-citations.md)；相关论文星图与证据对比篮已拆归 [FS-2026-006C-related-papers-and-evidence-comparison.md](FS-2026-006C-related-papers-and-evidence-comparison.md)；协作取消与诚实降级分别直接引用 [XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md) 与 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 混合检索主干（`search` 5 级 CJK/连字符回退、`retrieve` 优先 `embed.db` + 0 命中回退 FTS5 + 元数据批量富化、`--evidence-type body|object` 正文/图表过滤、分页上限提升至 500 与 `has_more`）；
  - 云端 OpenAI-Compatible `vault` 凭据自动注入（`embed_bridge.rs:640-776`）、`crosslingual_retrieval` / `degraded_reason` / `fts_fallback` 诚实透传、CLI `retrieve` 接入 `begin_retrieve_slot`/`is_retrieve_current` 协作取消；
  - 前端 `normalizeEvidenceHit` 兼容 `doc_id`/顶层 `page`/`metadata.*`、分页 `AbortController` + 重试、方向键高亮卡片回车直开、研究记录隐私脱敏；自动化门禁：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**、Chromium UI chaos `4/4`、Preflight **12/12 PASS**、IPC **87 CLI / 58 RPC / 2 job** 全绿。
- **✅ Loop 2 源码深审发现与修复闭环（2 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/main.rs:141-265, 1138-1246`：`native.embed.search`（及 `native.embed.index`）现已通过 `spawn_deferred_guarded` 异步分发，接入 `begin_retrieve_slot` / `is_retrieve_current` + `handle_search_cancellable`，且 BM25 降级已切换至 `try_retrieve_bm25_native_with_filter` 完整保留 `kind`/`offset`/`limit.clamp(1, 500)` 并透传 `degraded_reason: "embed_search_failed"`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P2]** `crates/paperforge-daemon/src/supervisor.rs:3805-3821`：`cancel_retrieve` 现已返回递增后的实际取消槽位计数，不再恒返 `0`。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ] 真机物理验收项`：在真实 1,000+ 篇库切换本地 ONNX / 云端 OpenAI-Compatible Embedding / 断网模式，核验 Companion 诚实展示「语义+关键词」或「关键词检索」且 0 命中绝不误报运行时过旧。
  - **有意不做（Non-Goals / 延后边界）**：不改动 `PaperForge-embed` 底层 ONNX 算子；不引入在线外部搜索 API（如 PubMed）；Spotlight/`[@` 归属 `FS-2026-006B`，星图与对比篮归属 `FS-2026-006C`。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **深度检索绕过混合向量与图表筛选失效**：Companion 证据检索恒传 `deep: true`，客户端跳过 `nativeEmbedSearch`，后端 `crates/paperforge-daemon/src/query_ops.rs` 直接短接 `fallback_bm25` 绕过 `embed.db`，且 `fallback_bm25` 忽略 `--evidence-type`，导致「图表」筛选永远 0 命中。
  2. **降级谎报与 0 命中误报环境不支持**：`native.embed.search` 降级返回 `"fts_fallback"` 被客户端谎报为未降级；`retrieve` 漏输出 `runtime.capabilities.crosslingual_retrieval` 与 `degraded_reason`，导致所有 0 命中搜索被误报为 `runtime-unsupported`（版本 `?`）。
  3. **云端向量失效与取消空实现**：`retrieve` 调 `embed_bridge.handle_search` 未传 `"vault"` 导致无法加载云端 OpenAI Embedding 凭据，且 0 命中时不融合 FTS5 或富化元数据；`retrieve.cancel` 递增的 `latest_retrieve_seq` 在生产代码中 0 处校验，旧请求持续占锁 `WarmEmbedProcess`；`fetch_limit` 硬截断在 `.min(50)` 导致分页 >50 永久空集。
  4. **归一化漏字段与键盘回车失配**：`normalizeEvidenceHit` 漏读 `doc_id`、顶层 `page` 与 `metadata.*`；方向键选中卡片后按 `Enter` 仍重跑检索；分页缺少 `AbortSignal` 且出错静默藏按钮；研究记录并行查询无取消并透出裸 ID/错误。
- **端到端闭环体验目标**：从 Companion 或任意客户端发起检索均真实走 `embed.db`（本地 ONNX 或云端 Embedding + FTS5 RRF），不可用时诚实降级为词法结果；4 类空态与各类错误分治且自带可执行 CTA；`retrieve.cancel` 即时抢占并释放锁；分页支持 `offset > 50` 无硬顶。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`crates/paperforge-daemon/src/query_ops.rs`（`search`、`retrieve` CLI）、`crates/paperforge-daemon/src/board_ops.rs`（`try_retrieve_bm25_native`、正文/图表过滤）、`crates/paperforge-daemon/src/embed_bridge.rs`（`WarmEmbedProcess`、`handle_search`、云端/本地配置注入）、`crates/paperforge-daemon/src/brief.rs`（检索能力摘要）、`crates/paperforge-daemon/src/main.rs`（`native.embed.search`、`retrieve.cancel`）、`crates/paperforge-daemon/src/supervisor.rs`（`begin_retrieve_slot` / `is_retrieve_current` / `cancel_retrieve`）、`crates/paperforge-daemon/src/kernel_router.rs`（CLI 分发）。
  - 前端（`paperforge/plugin/src/`）：`client/paperforge-client.ts`（`search`、`retrieve`、`parseRetrievalMeta`、`cancelRetrieve`）、`views/dashboard.ts`（Companion 检索输入、分页、研究记录并行查询、错误卡）、`views/evidence-list.ts`（`normalizeEvidenceHit` 与 `L3_exact` 框选守卫）。
  - 只读契约边界：`PaperForge-embed`（`serve --stdio` NDJSON 协议 `search` / `index`）。
- **Non-Goals**：
  - Spotlight、Quick Switcher 与 `[@` 引用补全归属 [FS-2026-006B-spotlight-quick-switcher-and-citations.md](FS-2026-006B-spotlight-quick-switcher-and-citations.md)；
  - 相关论文星图、桥接证据与证据对比篮归属 [FS-2026-006C-related-papers-and-evidence-comparison.md](FS-2026-006C-related-papers-and-evidence-comparison.md)；
  - 不改动 `PaperForge-embed` 底层 ONNX 推理算子，不引入在线外部搜索 API（如 PubMed）。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)：`begin_retrieve_slot` / `is_retrieve_current` 协作取消与子进程生命周期；
  - [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)：禁止假绿谎报、4 类空态分治与 ERP 三段式恢复。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- `Companion 检索输入（M / @）` → IME 守卫 + 防抖 + `generation++` + `AbortController` → `search` / `retrieve` / `native.embed.search` → Daemon 调用 `begin_retrieve_slot(vault)` 抢占旧槽位 → 若 `embed.db` 与本地 ONNX 或云端配置就绪则走 `paperforge-embed`（Vector + FTS5 RRF，传入 `"vault"`）并补全 `paperforge.db` 元数据；否则降级 SQLite `body_units_fts` + `object_units_fts` / `paper_fts` BM25 → 输出统一信封（`matches` + `route_explanation` + `runtime.capabilities.crosslingual_retrieval` + `degraded_reason`）→ 前端校验 `generation` 与 `!aborted`，诚实渲染混合态 / 词法降级态 / 4 类空态 / ERP 错误卡；新查询或按 `Esc` 立即触发 `abort()` + `retrieve.cancel`。

### 2.2 前后端唯一共享状态机（SSOT）

> 统一检索状态与 4 类空态分治遵循 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)；严禁将普通 0 命中误判为 `runtime_unsupported`，严禁将 `fts_fallback` 伪装为 `hybrid_ready`。

| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `idle` | 查询为空或刚清空 | `输入关键词搜索文献或证据` / `Type to search` | 输入、切换 `M`/`@`、切范围 | `loading` |
| `loading` | 新 `generation` 请求在飞；>250ms 升格骨架态 | `检索中…` / `正在预热引擎…` | 改词（抢占取消）、按 `Esc` | `hybrid_ready` / `fts_only_fallback` / `empty_*` / `error` |
| `hybrid_ready` | `ok=true`、`matches.length > 0`、`mode_effective ∈ {"hybrid","hybrid_centroid"}`、`degraded=false` | `找到 N 条 · 语义+关键词` | 跳 PDF、分栏、收集对比、分页 | `loading` / `idle` |
| `fts_only_fallback` | `ok=true`、`mode_effective ∈ {"bm25","fts_only","fts_fallback","bm25_metadata_fallback"}` 或 `degraded=true` | `关键词检索（未启用语义）` | 浏览结果 + 前往向量设置 | `loading` / `hybrid_ready` |
| `empty_vault_not_synced` | `paper_count == 0` | `文献库为空，尚未导入文献` | 「立即同步 Zotero」/「抓取文献」 | `loading` |
| `empty_not_indexed` | `fulltext_unavailable=true` 或 `body_units == 0` | `该范围尚未解析全文` | 「解析全文」/「切回全库检索」 | `loading` / `hybrid_ready` |
| `empty_no_match` | 索引正常且无筛选遮挡，确实 0 命中 | `未找到匹配结果` | 修改关键词 / 切换模式 | `loading` / `idle` |
| `empty_filter_excluded` | 总结果 `> 0`，但被正文/图表或单篇筛选过滤为 0 | `当前筛选下暂无结果` | 「查看全部类型」/「切回全库」/「加载更多」 | `hybrid_ready` / `fts_only_fallback` |
| `error` | `PATH_NOT_FOUND` / `PRECONDITION_FAILED` / `MODEL_CHANGED` / `EMBED_*` / `TIMEOUT` / `BACKEND_UNAVAILABLE` | 见 §2.3 ERP 映射 | 保留输入词 +「重试 / 前往设置 / 运行诊断」 | `loading` / `idle` |

### 2.3 跨端 IPC / RPC 路由与错误码契约
| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `search` (CLI) | `Immediate` / 有界 FTS5 | `<query> --json [--limit N] [--domain D] [--org-folder F] [--year-from Y] [--year-to Y] [--ocr S] [--deep S] [--lifecycle L] [--evidence]` → `{ ok, data: { query, matches[], count, route_explanation: { primary_arm: "paper_fts", mode_effective: "fts_only", degraded: false } } }` | `[x]` |
| `retrieve` (CLI) | `Deferred` + 槽位抢占 | `<query> --json [--limit N] [--offset M] [--deep] [--paper KEY] [--domain D] [--org-folder F] [--evidence-type body\|object]` → `{ ok, data: { query, matches[], count, has_more?, fulltext_unavailable?, route_explanation: { primary_arm, mode_effective, hybrid, degraded, degraded_reason? }, runtime: { backend: "rust-native", capabilities: { crosslingual_retrieval: bool } } } }` | `[x]` |
| `native.embed.search` (RPC) | `Deferred` + 槽位抢占 | `{ op, vault, query, mode?: "hybrid"\|"vector"\|"bm25", limit?, offset?, doc_id?, kind?: "body"\|"object", rewrite?, rerank? }` → `{ ok, data: { query, hits[], mode_requested, mode_effective, fallback, degraded_reason?, duration_ms } }` | `[x]` |
| `retrieve.cancel` (RPC) | `Immediate`（递增 `latest_retrieve_seq`） | `{ op: "retrieve.cancel", vault?, request_id? }` → `{ ok: true, data: { cancelled: number } }` | `[x]` |
| `embed.warmup` (RPC) | `Deferred` | `{ op: "embed.warmup", vault? }` → `{ ok: true, data: { warming: bool } }` | `[x]` |

- **错误码 → ERP 恢复映射**（遵守 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)）：
  - `PATH_NOT_FOUND`（无 `paperforge.db`）→ 索引数据库尚未建立 → CTA「前往记忆设置重建索引」；
  - `PRECONDITION_FAILED`（`vector_state: not_built|stale`）→ 语义向量尚未就绪，当前仅显示关键词结果 → CTA「构建语义向量 / 仍用关键词检索」；
  - `MODEL_CHANGED` / 维度不匹配 → 向量模型已变更，需重建向量库 → CTA「前往向量设置重建」；
  - `EMBED_NOT_AVAILABLE` / `EMBED_SPAWN_FAILED` / `EMBED_IPC_FAILED` → 语义检索服务暂不可用，已自动切换关键词检索 → CTA「重试 / 检查向量设置」；
  - `TIMEOUT` / `EMBED_TIMEOUT` → 检索请求超时 → CTA「重试检索」；
  - `BACKEND_UNAVAILABLE` / Daemon 断连 → 后台检索服务未连接 → CTA「运行诊断 / 重试」；
  - `VALIDATION_ERROR` → 未找到指定文献 → CTA「刷新文献库」；
  - `RETRIEVE_CANCELLED` → 静默丢弃不弹报错。
- **跨表面同步与三轴预算**（遵守 `XC-2026-002` / `XC-2026-003`）：
  - `paperforge.db`（FTS5）与 `embed.db`（向量）严格物理隔离（`crates/paperforge-daemon/src/query_ops.rs:2117`），云端/本地配置统一由 `resolve_vault_embed_runtime_config(vault)` 解析；兼容旧版缺 `object_units_fts` / `citation_key` 库；
  - 耗时 SLA：`search` p95 `<30ms`（1,000 篇）/ `<80ms`（5,000 篇）；`retrieve`/`native.embed.search` 预热 p95 `<150ms`、冷启动 `<2,500ms`（250ms 内切骨架态）；分页支持 `offset > 50` 无硬顶死锁；
  - 落点精度：严格校验 `localization_tier === "L3_exact"` 才传 `focusRects` 至 PDF 阅读器。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · Wave 2 实时同步）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **混合检索通路、`--evidence-type` 与云端 `vault` 注入** | `retrieve` 优先走 `embed.db` 混合检索、支持 `body\|object`、传入 `"vault"`、0 命中融合 FTS5 与元数据补全、分页 `offset > 50` | `[x]` | `✅` `search` 5 级 CJK/连字符/作者+年份 FTS5 回退与 `paperforge.db` 物理隔离（`crates/paperforge-daemon/src/query_ops.rs:1642-1678,1733-1903,2116-2118`）。<br>`✅` **GAP-SEARCH-01 (已闭合)**：`paperforge/plugin/src/views/dashboard.ts` 改为传 `deep: false` 启用 `nativeEmbedSearch` / 混合 RRF；`crates/paperforge-daemon/src/query_ops.rs` 移除 `if deep` 短接；`crates/paperforge-daemon/src/board_ops.rs`（`build_rust_object_match_json` / `run_object_fts_query` / `run_object_like_query` / `try_retrieve_bm25_native_with_filter`）支持 `evidence_type`。<br>`✅` **GAP-SEARCH-03 (已闭合)**：`crates/paperforge-daemon/src/query_ops.rs` 向 `handle_search_cancellable` 传入 `vault`（云端 OpenAI 配置注入）+ `evidence_type`，0 命中时回退 FTS5 并批量富化 `title`/`first_author`/`year`/`citation_key`/`domain`。<br>`✅` **GAP-SEARCH-06 (c) (已闭合)**：`crates/paperforge-daemon/src/board_ops.rs` 将 `limit` 上限自 `50` 抬升至 `500` 并输出 `has_more`。回归：`wave2-search-companion-closed-loop.test.ts` + Rust 全量单测（325/325）。 |
| **B2** | **IPC、降级诚实度与协作取消锁安全** | 路由全覆盖、`crosslingual_retrieval` 与 `fts_fallback` 诚实透传、`begin_retrieve_slot`/`is_retrieve_current` 真实接入 | `[x]` | `✅` CLI/RPC 路由注册：`tests/ipc_route_manifest.json`（`87 CLI / 50 RPC / 2 job`）。<br>`✅` **GAP-SEARCH-02 (已闭合)**：`paperforge/plugin/src/client/paperforge-client.ts` 对 `mode === "fts_fallback"` / `fallback === true` 诚实上报 `degraded: true, crosslingualRetrieval: false`；`crates/paperforge-daemon/src/board_ops.rs` 与 `crates/paperforge-daemon/src/query_ops.rs` 输出 `runtime.capabilities.crosslingual_retrieval` 与 `route_explanation.degraded_reason`；`paperforge/plugin/src/views/dashboard.ts` 消除 0 命中误报 `runtime-unsupported` 并展示 FTS 降级横幅。<br>`✅` **GAP-SEARCH-04 (已闭合)**：`crates/paperforge-daemon/src/embed_bridge.rs` 新增 `call_with_api_key_cancel` & `handle_search_cancellable`；`crates/paperforge-daemon/src/query_ops.rs` 接入 `begin_retrieve_slot` / `is_retrieve_current` 协作取消。回归：`wave2-client-services-closed-loop.test.ts` + `wave2-search-companion-closed-loop.test.ts` + Rust 全量单测（325/325）。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **归一化、分页取消与并行记录守卫** | 兼容 `doc_id`/`page`/`metadata.*`、分页带 `AbortSignal` 且报错不藏按钮、研究记录无裸 ID/裸错 | `[x]` | `✅` Companion `generation` 计数与 `L3_exact` 框选守卫已就位。<br>`✅` **GAP-SEARCH-12 (分页/记录部分，已闭合)**：`paperforge/plugin/src/views/dashboard.ts` 与 `paperforge/plugin/src/views/evidence-list.ts:47,675-692,919-936` 为分页接入 `AbortController` 与 `loadMoreError` 重试按钮；`paperforge/plugin/src/views/dashboard.ts` 取消并行 `readingRecords` 并脱敏裸 `${record.id} — ${record.paper_id}` / `error.message`。<br>`✅` **GAP-SEARCH-13 (已闭合)**：`paperforge/plugin/src/views/evidence-list.ts:134-210` `normalizeEvidenceHit` 完整兼容 `doc_id`、顶层 `page` 与 `metadata.*` 回退。回归：`wave2-search-companion-closed-loop.test.ts`。 |
| **F2** | **交互、IME、焦点与错误卡闭环** | 方向键选中卡片回车直开、中文 IME 守卫、`LayerStack`、6 类错误卡 | `[x]` | `✅` Companion 抽屉 `LayerStack`、IME 组合守卫与结构化错误卡片已就位。<br>`✅` **GAP-SEARCH-13b (已闭合)**：`paperforge/plugin/src/views/dashboard.ts` 将 Arrow 导航边界限定为可见 `.paperforge-search-result-card`，按 `Enter` 直接打开当前高亮卡片而非重跑检索。回归：`wave2-search-companion-closed-loop.test.ts`。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生检查 | `python3 -I scripts/check_closed_loop_hygiene.py` | `[x]` | PASS：CSS/i18n 卫生全绿（含 `search_fts_fallback_notice` 双语键 `paperforge/plugin/src/i18n.ts:173,1771`） |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | PASS：`87 CLI routes, 50 RPC ops, 2 job kinds — 100% registered.` |
| Rust 全量测试 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | PASS：`325/325` Rust 单测通过 |
| 插件构建、Typecheck、Vitest | `npm run build && npx tsc --noEmit && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[x]` | PASS：`1,467/1,467` Vitest 通过（含 `wave2-search-companion-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`）；TS 0 错 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | PASS：`4/4` Chromium UI 混沌套件通过 |

- **真机待确认项**：
  - [ ] 在真实 1,000+ 篇库切换本地 ONNX / 云端 OpenAI-Compatible Embedding / 断网模式，核验 Companion 诚实展示「语义+关键词」或「关键词检索」状态，且 0 命中绝不误报「运行时版本过旧」。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `retrieve` CLI 与 `native.embed.search`（`main.rs:141-265, 1138-1246`）均已走 `Deferred` 池并接入 `begin_retrieve_slot`/`is_retrieve_current`/`handle_search_cancellable` 与前端 `AbortController`+`generation`，且 `cancel_retrieve`（`supervisor.rs:3805-3821`）返回真实取消计数。 |
| **2. 异常 / 坏数据 / 降级回退** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `retrieve` CLI 与 `native.embed.search`（`main.rs:1138-1246`）在 0 命中/失败时均诚实回退 `try_retrieve_bm25_native_with_filter`（保留 `kind`/`offset`/`limit.clamp(1, 500)`）并透传 `degraded_reason: "embed_search_failed"`。 |
| **3. Windows 平台专项风险** | ✅ 已闭环 | `embed_bridge.rs:20-26,1338` 兼容 `paperforge-embed.exe` 与 Job Object 子进程树回收（`kill_process_tree`），只读连接隔离 `paperforge.db` 与 `embed.db` 避免锁冲突。 |
| **4. 规模 / 内存 / 性能边界** | 🧪 待真机验 | CLI `retrieve` 分页上限已抬至 500、索引同步按 256-unit 分批流式写入；1,000+ 篇真实库端到端延迟与云端/断网切换待真机实测。 |
| **5. UX / CJK / IME / 键盘 / 诚实文案** | ✅ 已闭环 | 5 级 CJK/连字符 FTS5 回退（`query_ops.rs:1642-1903`）、Companion IME 守卫、方向键选卡回车直开、4 类空态分治与 `search_fts_fallback_notice` 双语无黑话（`i18n.ts:173,1771`）。 |
| **6. 安全 / 边界 / 隐私隔离** | ✅ 已闭环 | `paperforge.db` 与 `embed.db` 严格物理隔离（`query_ops.rs:2117`）、API Key 仅经进程环境注入不落盘日志、研究记录脱敏隐藏裸 `paper_id`/`error.message`。 |

### 学术保真 × UX 耦合契约（试点样板：对齐 `home/standards/SCHOLARLY-FIDELITY-CORE.md` `SCH-003`）

#### ① 引用公理清单
- `SCH-003`（检索覆盖率与召回诚实）：全库检索（CLI / 插件 UI / MCP `paperforge_retrieve`）必须诚实披露 `coverage` 与 `route_explanation.crosslingual_effective`，绝不把「未索引」包装成「文献里没写」。

#### ② 证据 / 字段溯源矩阵（`retrieve` & `parseRetrievalMeta`）
| 输出字段 | 暴露层级 | 约束与含义 |
| :--- | :--- | :--- |
| `coverage.total_papers` | CLI / MCP / UI | 库内登记论文总数 |
| `coverage.ocr_indexed_papers` | CLI / MCP / UI | 具备可检索 `body_units`（`indexable = 1`）的去重论文数（不超过 `total_papers`） |
| `coverage.vector_indexed_papers` | CLI / MCP / UI | 具备有效向量的去重论文数（优先 `embed.db`，回退 `vec_body_meta`） |
| `coverage.unindexed_papers` | CLI / MCP / UI | 尚未解析索引、未计入本次检索结果的论文数 |
| `coverage.complete` | CLI / MCP / UI | 仅当 `total_papers == 0 || unindexed_papers == 0` 为 `true` |
| `route_explanation.crosslingual_effective` | CLI / MCP / UI | 与运行时能力位分离：BM25 纯词法降级时强制为 `false`，真实混合语义检索时为 `true` |

#### ③ 保真底线与不确定态诚实表达
- **部分索引提示**：全库模式下只要 `!complete && unindexed_papers > 0`，Companion（无论有结果还是 0 命中）均显示平静提示条 `retrieval_coverage_partial`（`data-pf-testid="dash-search-coverage-notice"`）。
- **语义降级提示**：`mode_effective === "bm25"` 或 `fallback === true` 时，`degraded = true`、`crosslingualEffective = false`，展示词法降级提示而非谎报语义检索。
- **旧版兼容**：无 `coverage` 字段的历史响应解析为 `undefined`，不抛错也不误报运行时过旧。

#### ④ 身份归一化与禁静默覆写表
- **单篇作用域**：勾选「本篇」时（`_searchScopePaperOnly = true`）不弹全库覆盖率提示条；仅对已核验 `paper_id` 检索。
- **能力位 vs 生效位隔离**：保留 `runtime.capabilities.crosslingual_retrieval: true` 兼容旧版检测；本次实际是否生效严格由 `route_explanation.crosslingual_effective` 表达。

#### ⑤ 黄金论文样本手检演练（Golden Paper Walkthrough — L1 夹具）
- **场景 A（5 篇库仅 2 篇建 OCR、0 向量）**：Rust 单测 `board_ops::test_sch003_bm25_retrieve_reports_honest_partial_coverage` 验证 `total_papers=5, ocr_indexed_papers=2, vector_indexed_papers=0, unindexed_papers=3, complete=false` 且 `crosslingual_effective=false`。
- **场景 B（前端 `parseRetrievalMeta`）**：Vitest 单测 `paperforge/plugin/tests/scholarly-fidelity-pilot.test.ts` 验证部分索引 BM25 降级、全量混合检索与旧版缺省字段 3 种形态。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 2026-12-29 Wave 1 审计归档快照 拆出原子 RFC `FS-2026-006A` | 完整承接 `GAP-SEARCH-01`/`02`/`03`/`04`/`06(c)`/`12(分页与记录)`/`13`/`13b`，双向互链 `XC-2026-004`、`XC-2026-005`、`FS-2026-006B`、`FS-2026-006C` | 待补 Rust / Vitest / Chromium 回归门禁 | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环修复与验证 | 闭合 `GAP-SEARCH-01`/`02`/`03`/`04`/`06(c)`/`12(分页与记录)`/`13`/`13b` | 覆盖 `crates/paperforge-daemon/src/embed_bridge.rs`、`crates/paperforge-daemon/src/board_ops.rs`、`crates/paperforge-daemon/src/query_ops.rs`、`paperforge/plugin/src/client/paperforge-client.ts`、`paperforge/plugin/src/views/dashboard.ts`、`paperforge/plugin/src/views/evidence-list.ts`、`paperforge/plugin/src/i18n.ts`；同步更新旧测试断言；`status` 推进至 `verifying`，保留 1,000+ 篇库真机项 `[ ]` | `325/325` Rust、`1,467/1,467` Vitest（含 `wave2-search-companion-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`）、`4/4` Chromium UI chaos、`87 CLI / 50 RPC / 2 job` IPC 门禁 PASS | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与盲区建档 | 逐行核查 `main.rs`/`embed_bridge.rs`/`query_ops.rs`/`supervisor.rs`/`paperforge-client.ts` 边缘闭环 | 新增 `## 0` 闭环总览与 6 维审查清单；定位 `main.rs:1044-1135` `native.embed.search` 同步阻塞 + 降级丢 `kind`/`offset`/截 50 与 `supervisor.rs:3792` 恒返 `0` | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 `native.embed.search` 同步阻塞/降级丢滤与 `cancel_retrieve` 恒返 0 共 2 项盲区 | `main.rs:141-265,1138-1246` + `supervisor.rs:3805-3821` 落地 `Deferred` 异步取消、`try_retrieve_bm25_native_with_filter` 与真实取消计数 | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** + IPC **87 CLI / 58 RPC / 2 job** 全绿 | `working-tree` |
