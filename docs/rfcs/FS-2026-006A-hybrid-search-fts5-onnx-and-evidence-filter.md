---
rfc_id: FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter
title: "混合检索（FTS5 + ONNX/云端向量 RRF）、证据过滤与协作取消"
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
  - FS-2026-006B-spotlight-quick-switcher-and-citations
  - FS-2026-006C-related-papers-and-evidence-comparison
contracts:
  - "LIB-014"
  - "LIB-015"
  - "READ-009"
  - "READ-010"
  - "MEM-015"
  - "PERF-006"
---

# [FS] 混合检索（FTS5 + ONNX/云端向量 RRF）、证据过滤与协作取消 活 RFC 与闭环设计文档

> **使用说明**：本 RFC 聚焦 PaperForge 混合检索主干引擎（`search`、`retrieve`、`native.embed.search`、`retrieve.cancel`、`embed.warmup`）、`--evidence-type body|object` 筛选、云端向量 `vault` 注入、协作取消槽位、降级诚实度契约及 Companion 检索抽屉的查询执行与结果归一化（T3）。
> Spotlight/Quick Switcher/`[@` 引用补全已拆归 [FS-2026-006B-spotlight-quick-switcher-and-citations.md](FS-2026-006B-spotlight-quick-switcher-and-citations.md)；相关论文星图与证据对比篮已拆归 [FS-2026-006C-related-papers-and-evidence-comparison.md](FS-2026-006C-related-papers-and-evidence-comparison.md)；协作取消与诚实降级分别直接引用 [XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md) 与 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **深度检索绕过混合向量与图表筛选失效**：Companion 证据检索恒传 `deep: true`，客户端跳过 `nativeEmbedSearch`，后端 `query_ops.rs` 直接短接 `fallback_bm25` 绕过 `embed.db`，且 `fallback_bm25` 忽略 `--evidence-type`，导致「图表」筛选永远 0 命中。
  2. **降级谎报与 0 命中误报环境不支持**：`native.embed.search` 降级返回 `"fts_fallback"` 被客户端谎报为未降级；`retrieve` 漏输出 `runtime.capabilities.crosslingual_retrieval` 与 `degraded_reason`，导致所有 0 命中搜索被误报为 `runtime-unsupported`（版本 `?`）。
  3. **云端向量失效与取消空实现**：`retrieve` 调 `embed_bridge.handle_search` 未传 `"vault"` 导致无法加载云端 OpenAI Embedding 凭据，且 0 命中时不融合 FTS5 或富化元数据；`retrieve.cancel` 递增的 `latest_retrieve_seq` 在生产代码中 0 处校验，旧请求持续占锁 `WarmEmbedProcess`；`fetch_limit` 硬截断在 `.min(50)` 导致分页 >50 永久空集。
  4. **归一化漏字段与键盘回车失配**：`normalizeEvidenceHit` 漏读 `doc_id`、顶层 `page` 与 `metadata.*`；方向键选中卡片后按 `Enter` 仍重跑检索；分页缺少 `AbortSignal` 且出错静默藏按钮；研究记录并行查询无取消并透出裸 ID/错误。
- **端到端闭环体验目标**：从 Companion 或任意客户端发起检索均真实走 `embed.db`（本地 ONNX 或云端 Embedding + FTS5 RRF），不可用时诚实降级为词法结果；4 类空态与各类错误分治且自带可执行 CTA；`retrieve.cancel` 即时抢占并释放锁；分页支持 `offset > 50` 无硬顶。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`query_ops.rs`（`search`、`retrieve` CLI）、`board_ops.rs`（`try_retrieve_bm25_native`、正文/图表过滤）、`embed_bridge.rs`（`WarmEmbedProcess`、`handle_search`、云端/本地配置注入）、`brief.rs`（检索能力摘要）、`main.rs`（`native.embed.search`、`retrieve.cancel`）、`supervisor.rs`（`begin_retrieve_slot` / `is_retrieve_current` / `cancel_retrieve`）、`kernel_router.rs`（CLI 分发）。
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
  - `paperforge.db`（FTS5）与 `embed.db`（向量）严格物理隔离（`query_ops.rs:2117`），云端/本地配置统一由 `resolve_vault_embed_runtime_config(vault)` 解析；兼容旧版缺 `object_units_fts` / `citation_key` 库；
  - 耗时 SLA：`search` p95 `<30ms`（1,000 篇）/ `<80ms`（5,000 篇）；`retrieve`/`native.embed.search` 预热 p95 `<150ms`、冷启动 `<2,500ms`（250ms 内切骨架态）；分页支持 `offset > 50` 无硬顶死锁；
  - 落点精度：严格校验 `localization_tier === "L3_exact"` 才传 `focusRects` 至 PDF 阅读器。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **混合检索通路、`--evidence-type` 与云端 `vault` 注入** | `retrieve --deep` 优先走 `embed.db` 混合检索、支持 `body\|object`、传入 `"vault"`、0 命中融合 FTS5 与元数据补全、分页 `offset > 50` | `[ ]` | `✅` `search` 5 级 CJK/连字符/作者+年份 FTS5 回退、有界 `LIMIT` 与 `paperforge.db` 物理隔离（`crates/paperforge-daemon/src/query_ops.rs:1642-1678,1733-1903,2116-2118`）；`✅` `body_units` 有效性过滤（`board_ops.rs:4056-4187`）；`✅` `embed_bridge` 256 条流式写入（`embed_bridge.rs:1031`）。<br>`[ ]` **GAP-SEARCH-01 (P0)**：`dashboard.ts:8292-8299` 恒传 `deep: true` → `paperforge-client.ts:4710` 跳过 `nativeEmbedSearch` → `query_ops.rs:2089-2101` 在 `if deep` 时直接短接 `fallback_bm25(...)` 绕过 `embed.db` 混合检索（使 `query_ops.rs:2161,2263,2266` 成为死代码），且 `fallback_bm25` 未接收 `evidence_type` 且只查 `body_units_fts`，导致点击「图表」筛选永远 0 命中！<br>`[ ]` **GAP-SEARCH-03 (P0)**：`query_ops.rs:2155-2173`（`2155-2288`）调用 `embed_bridge().handle_search(&req)` 未传 `"vault"`，导致 `embed_bridge.rs:689-733`（`inject_default_db_and_model`）无法读取云端 OpenAI Embedding 配置而静默失效降级；且 `embed_bridge` 返回 `ok: true` 但 `hits: []` 时不回退/融合 FTS5，也不补全 `title`/`first_author`/`year`/`citation_key`。<br>`[ ]` **GAP-SEARCH-06 (c) (P1)**：`query_ops.rs:2056` 把 `fetch_limit` 硬截断在 `.min(50)`，导致证据分页超过 50 条后永久返回空集。（`GAP-SEARCH-06` (a)(b) 相关论文性能见 [FS-2026-006C-related-papers-and-evidence-comparison.md](FS-2026-006C-related-papers-and-evidence-comparison.md)。） |
| **B2** | **IPC、降级诚实度与协作取消锁安全** | 路由全覆盖、`crosslingual_retrieval` 与 `fts_fallback` 诚实透传、`begin_retrieve_slot`/`is_retrieve_current` 真实接入 | `[ ]` | `✅` CLI/RPC 路由已注册于 `tests/ipc_route_manifest.json:53-57,86-87,92-95,122`；`✅` `brief.rs:991-1025,1212-1223` 准确汇报 `vector_enabled`/`vector_retrieve`；`✅` `WarmEmbedProcess` 30s 超时自杀与单次自动 respawn（`embed_bridge.rs:1033-1040,1129-1143,1286-1345`）；`✅` `supervisor.rs:3639-3669` 已实现 `begin_retrieve_slot`/`is_retrieve_current`/`cancel_retrieve`。<br>`[ ]` **GAP-SEARCH-02 (P0)**：(a) `crates/paperforge-daemon/src/main.rs:941-950` 降级返回 `mode: "fts_fallback", fallback: true`，但 `paperforge-client.ts:4724-4735` 只判 `effMode === "bm25"`，导致降级被谎报为 `crosslingualRetrieval: true, degraded: false`；(b) `board_ops.rs:4352-4362` 与 `query_ops.rs:2258-2268` 均未输出 `runtime.capabilities.crosslingual_retrieval` 与 `degraded_reason`，导致 `paperforge-client.ts:2508` 恒得 `false` → `dashboard.ts:8318-8325` 把所有 0 命中证据检索全部劫持为 `runtime-unsupported` 错误卡（显示版本 `?`）！<br>`[ ]` **GAP-SEARCH-04 (P0)**：`main.rs:263-269` 的 `retrieve.cancel` 虽递增 `latest_retrieve_seq`，但 `begin_retrieve_slot` 与 `is_retrieve_current` 在生产代码（`query_ops.rs`、`main.rs`、`board_ops.rs`）中**调用次数为 0**（仅在单测 `supervisor.rs:6931-6942` 被调用），导致前端 `AbortController` + `cancelRetrieve()` 在后端完全是空操作，旧请求继续阻塞 `self.proc.lock_recover()`（`embed_bridge.rs:1287`）。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **归一化、分页取消与并行记录守卫** | 兼容 `doc_id`/`page`/`metadata.*`、分页带 `AbortSignal` 且报错不藏按钮、研究记录无裸 ID/裸错 | `[ ]` | `✅` Companion `generation` 计数与生命周期清理已就位（`dashboard.ts:560-605,8200`）；`✅` `evidence-list.ts:184-214,261-267` 严格守卫 `L3_exact` 框选。<br>`[ ]` **GAP-SEARCH-12 (分页/记录部分, P1)**：`dashboard.ts:8412-8478` 分页缺 `AbortSignal` 且出错静默隐藏加载更多按钮；`8232-8283` 并行 `readingRecords` 无取消守卫，`8249` 透出裸 `${record.id} — ${record.paper_id}`，`8278` 透出裸 `error.message`。（对比篮键错位见 [FS-2026-006C-related-papers-and-evidence-comparison.md](FS-2026-006C-related-papers-and-evidence-comparison.md)。）<br>`[ ]` **GAP-SEARCH-13 (P1)**：`paperforge/plugin/src/views/evidence-list.ts:137-184`（`normalizeEvidenceHit`）未读取 `doc_id`、顶层 `page` 与 `metadata.*`。 |
| **F2** | **交互、IME、焦点与错误卡闭环** | 方向键选中卡片回车直开、中文 IME 守卫、`LayerStack`、6 类错误卡 | `[ ]` | `✅` Companion 抽屉接入 `LayerStack` Esc 退栈与焦点归位（`dashboard.ts:745-770`）；`✅` 输入框接入 `compositionstart/end` 与 focus-scoped `Ctrl+Enter`（`dashboard.ts:7521-7538,7652-7722`）；`✅` 6 类结构化错误卡片与重试/设置跳转（`dashboard.ts:7871-8155`）。<br>`[ ]` **GAP-SEARCH-13b (P1)**：`dashboard.ts:7562-7609` 方向键高亮卡片后按 `Enter` 仍重跑检索而非打开高亮卡片，且边界未按筛选后的 `visibleHits` 计算。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待 `GAP-SEARCH-01`/`02`/`03`/`04`/`06(c)`/`12`/`13` 修复后复跑 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 待验证 `search`/`retrieve`/`native.embed.search`/`retrieve.cancel` 协议字段全覆盖 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待补单测：`retrieve --deep` 优先走混合向量 + `--evidence-type object`、云端 `vault` 注入、`retrieve.cancel` 槽位抢占、分页 `offset > 50` |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 待补 Vitest：`parseRetrievalMeta` 与 `fts_fallback` 诚实降级、0 命中不误报 `runtime-unsupported`、`normalizeEvidenceHit`、分页出错恢复与方向键 Enter 打开 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待补 Companion Hybrid / FTS 降级徽标、4 类空态专属 CTA 与中文 IME 组合断言 |

- **真机待确认项**：在真实 1,000+ 篇库切换本地 ONNX / 云端 OpenAI-Compatible Embedding / 断网模式，核验 Companion 诚实展示「语义+关键词」或「关键词检索」状态，且 0 命中绝不误报「运行时版本过旧」。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 `PF-20261229-fs-search-related-evidence-citations` 拆出原子 RFC `FS-2026-006A` | 完整承接 `GAP-SEARCH-01`/`02`/`03`/`04`/`06(c)`/`12(分页与记录)`/`13`/`13b`，双向互链 `XC-2026-004`、`XC-2026-005`、`FS-2026-006B`、`FS-2026-006C` | 待补 Rust / Vitest / Chromium 回归门禁 | `pending-closure` |
