---
spec_id: PF-20261229-fs-search-related-evidence-citations
title: "混合检索（FTS5 + ONNX RRF）、Spotlight & Quick Switcher、相关论文星图、证据对比表与 [@ 引用插入闭环"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_specs:
  - PF-20261229-fs-ocr-embed-status-convergence
  - PF-20261229-fs-base-organizer-zotero-sync
  - PF-20261229-fe-pdf-reader-translation-viewport
  - PF-20261229-fs-fetch-webvpn-closed-loop
  - PF-20261229-fs-annotations-living-memory-versions
contracts:
  - "LIB-014"
  - "LIB-015"
  - "LIB-017"
  - "UI-014"
  - "CITE-001"
  - "CITE-002"
  - "CITE-003"
  - "CITE-004"
  - "CITE-006"
  - "CITE-007"
  - "CITE-008"
  - "CITE-009"
  - "READ-009"
  - "READ-010"
  - "MEM-015"
  - "PERF-006"
---

# [FS] 混合检索（FTS5 + ONNX RRF）、Spotlight & Quick Switcher、相关论文星图、证据对比表与 `[@` 引用插入闭环 需求与闭环设计文档

> **文档角色**：PaperForge 全库检索与知识发现主干链路（FTS5 + ONNX 向量 RRF 混合检索、悬浮球 Spotlight 与插入引用、Quick Switcher、相关论文时间轴星图、证据篮与 Markdown 对比表、`[@` 编辑器实时引用补全）的权威活体需求文档。
> 本版基于 `8dc0a378` 生产源码逐行对账编写：**外环已冻结为理想闭环目标**，中环与内环如实标出当前已达标项（`✅`）与审计发现的 15 项真实开环缺陷（`[ ] GAP-SEARCH-01` ～ `GAP-SEARCH-15`），作为下一轮清零与验收的唯一出发点。

---

## 一、背景、产品目标与边界（Stage 0）

### 1.1 端到端用户故事与痛点
- **研究者原话 / 真实工作流断点**：
  1. **深度证据检索被悄悄降级且 0 命中误报“环境不支持”**：在 Companion 切到「证据」标签（`@`）搜一个词，本以为在跑 ONNX 向量 + FTS5 混合检索，实际后端 `retrieve --deep` 直接绕过了 `embed.db` 只跑 BM25；一旦 0 命中，页面竟直接弹出「当前运行时版本不支持跨语言检索（版本 `?`）」，把普通无结果误报成环境损坏；点击「图表」筛选永远返回 0 条。
  2. **降级不诚实与云端向量失效**：当本地 ONNX 不可用、后端静默退回 `fts_fallback` 时，插件客户端却把结果标成「跨语言混合检索正常」；配置了云端 OpenAI-Compatible Embedding 的库走 `retrieve` CLI 时未传入 `vault`，导致无法加载云端凭据而被迫退回纯关键词检索。
  3. **取消失灵与大库性能退化**：用户连续改词或取消检索时，前端发出的 `retrieve.cancel` 在 Rust 后端未接入任何执行路径，旧请求继续霸占 `WarmEmbedProcess` 互斥锁；每次点开「相关论文星图」，后端竟全表扫描全库 `papers` 的标题与摘要在内存中重建 TF-IDF 词袋，并同步读盘 45 个 `blocks.jsonl`。
  4. **相关论文桥接证据跳不动、星图焦点丢失、缓存永不刷新**：Rust 后端把桥接证据的 `pdf_anchor` 硬编码为 `null` 且 `status` 输出为裸字符串 `"ready"`，导致前端每条桥接证据全标「未定位」且「跳至 PDF / 分栏对照」按钮彻底消失；OCR 与向量刚跑完，Companion 的 `_relatedCache` 却从未随 `paperforge:state-changed` 失效，始终显示旧的纯关键词图谱。
  5. **200 篇截断、多词补全失灵与静默吞错**：1000 篇大库里悬浮球 Spotlight 本地列表被 `.slice(0, 200)` 硬截断，第 201 篇起根本搜不到；`[@Balint 2013` 多词引用补全因整串 `includes` 返回 0 条且弹窗静默消失；Spotlight 深度检索遇到 RPC 故障时静默吞错成「无匹配」，没有重试按钮；中文拼音输入组合态期间疯狂向后端发检索请求。
  6. **证据对比表删不掉卡片与窄栏溢出**：缺少 `unit_id` 的证据被收集到对比篮后，点 `×` 无法移除；Companion 窄侧栏下对比网格 `minmax(220px, 1fr)` 触发横向溢出。
- **端到端闭环体验目标**：
  - 无论 20 篇还是 5,000+ 篇大库，研究者从 **Companion 检索 / 悬浮球 Spotlight / Quick Switcher / 相关论文星图 / 编辑器 `[@`** 任一入口触发查询，都能在可预期的延迟内获得**真实混合检索（FTS5 + ONNX/云端向量 RRF）或诚实标明的词法降级结果**；4 类空态与各类错误均带直达修复按钮；取消即时生效；证据可一键收集、移除、分栏对比、跳回 PDF 精确页码/框选区并导出双语 Markdown 对比表；`[@` 与插入引用全程尊重中文 IME、多词匹配与焦点归位。

### 1.2 范围、非目标与架构影响
- **In Scope**：
  - **后端（`crates/paperforge-daemon/src/`）**：`query_ops.rs`（`search`、`retrieve` CLI）、`board_ops.rs`（`try_retrieve_bm25_native`、正文 FTS/LIKE 与资产有效性过滤）、`related_ops.rs`（相关论文图谱、引用匹配、桥接证据）、`embed_bridge.rs`（`WarmEmbedProcess`、`handle_search`、`handle_relations`、云端/本地配置注入）、`brief.rs`（检索能力摘要与降级提示）、`main.rs`（`native.embed.search`、`native.embed.relations`、`retrieve.cancel`）、`supervisor.rs`（检索槽位取消机制）、`kernel_router.rs`（CLI 分发）。
  - **前端（`paperforge/plugin/src/`）**：`client/paperforge-client.ts`（`search`、`retrieve`、`nativeEmbedSearch`、`relatedPapers`、`cancelRetrieve`、`parseRetrievalMeta`）、`views/floating-orb.ts`（Spotlight 形态搜索与插入引用弹窗）、`views/quick-switcher.ts`（文献/引用/命令三模快速切换）、`views/citation-suggest.ts`（`[@` 编辑器补全）、`views/evidence-list.ts`（证据卡片归一化、筛选、高亮与 Markdown 对比表导出）、`views/deep-search-session.ts`（证据篮会话存储）、`views/related-papers.ts`（时间轴 Hub-and-Spoke 星图与桥接证据）、`views/dashboard.ts`（Companion 检索抽屉、证据对比抽屉、相关论文折叠区）、`main.ts`（搜索数据源、引用桥接、缓存失效）、`i18n.ts`、`styles.css`。
  - **伴随仓（只读契约边界）**：`PaperForge-embed`（`serve --stdio` NDJSON 协议：`search`、`relations`、`index` 的 RRF 融合与 `mode_effective` 返回契约）。
- **Non-Goals**：不改动 `PaperForge-embed` 底层 ONNX Runtime 推理算子或模型权重训练；不改动 Zotero 同步协议或 OCR 版面识别算法本身；不在检索层引入新的外部云端搜索 API（如在线 PubMed 检索留待独立 Spec）。
- **是否需要同步新增 ADR**：`[x] 否（已由 ADR-020 统一检索契约、ADR-024 零 Python 原生 Rust 架构涵盖）`

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 冻结）

### 2.1 端到端面包板与时序流（End-to-End Breadboarding）

```mermaid
sequenceDiagram
    participant U as 研究者 (5 入口)
    participant P as Obsidian 插件 (UI + Client)
    participant D as Rust Daemon (Router + Supervisor)
    participant S as SQLite FTS5 / embed.db / ONNX
    U->>P: 输入查询 / 打开相关论文 / 键入 [@
    Note over P: IME composition 守卫 + 防抖 + generation++ + AbortController
    P->>D: search / retrieve / native.embed.search / related
    D->>D: begin_retrieve_slot(vault) 抢占旧检索槽位
    alt 混合模式可用 (embed.db + 本地ONNX或云端配置就绪)
        D->>S: paperforge-embed (Vector + FTS5 RRF) + paperforge.db 元数据补全
        S-->>D: hits + mode_effective="hybrid" + duration_ms
    else 向量未就绪 / 仅 FTS5 降级
        D->>S: SQLite body_units_fts + object_units_fts / paper_fts BM25
        S-->>D: hits + mode_effective="fts_only" + degraded_reason
    end
    D-->>P: 统一信封 (matches + route_explanation + capabilities)
    Note over P: 核对 generation & !aborted; 诚实渲染 Hybrid 或 FTS 降级标识
    P-->>U: 渲染列表 / 星图 / 证据对比篮 / 引用插入并归位焦点
    U->>P: 点击跳至 PDF / 分栏对照 / 收集对比 / 插入 [@key]
    P-->>U: 直达目标页码+精确框选 或 编辑器原子写入 [@citekey]
```

- **入口与防呆清单（Places → Affordances → Connections）**：
  1. **Companion 检索抽屉（`dashboard.ts`）**：
     - 入口：Companion 顶栏搜索按钮 / 深链 `target=search` / 快捷键。
     - 双模分段切换：「文献 (`M`)」走元数据 FTS5（`search`），「证据 (`@`)」走混合证据检索（`retrieve`，支持正文 + 图表过滤 + 单篇范围限定 + 分页加载 + 证据篮对比表）。
     - 防呆：输入 `@` 自动切证据态；中文 IME 组合期间禁发请求、禁抢 `Enter`/`Esc`；`ArrowUp/Down` 选中卡片后按 `Enter` 直接打开选中项，而非重复重搜。
  2. **悬浮球 Spotlight 与插入引用（`floating-orb.ts`）**：
     - 入口：悬浮球主点击 / 全局快捷键打开 Spotlight 形态条；工具箱「插入引用」弹窗。
     - 能力：库内检索覆盖全库快照（禁止 200 篇硬截断），本地瞬时匹配与混合语义结果融合排序而不整表闪替；`@` 深度态展示延迟、诚实显示降级徽标、RPC 异常必显行内错误 +「重试」按钮；「插入引用」打开自动聚焦输入框，支持 `[@key]` / `[[Note]]` 切换并明确回执「已插入 / 已复制 / 失败」。
  3. **Quick Switcher（`quick-switcher.ts`）**：
     - 入口：命令面板打开 `open` / `cite` / `command`（`>` 前缀）三模。
     - 能力：内存匹配覆盖全库标题/作者/年份/期刊/citekey，无命中或短词支持防抖异步 FTS5 摘要补全；区分 4 类空态与冷启动失败（带重试）；`Ctrl/⌘↵` 需校验 `!pdf_file_missing`；`Shift↵` 行为与底栏提示 100% 对齐（复制 `[@citekey]`）。
  4. **相关论文时间轴星图（`related-papers.ts` + `dashboard.ts`）**：
     - 入口：Companion 单篇视图「相关论文」折叠区、证据卡片「探索相关论文」按钮。
     - 能力：Hub-and-Spoke SVG 时间轴星图（按年份映射横轴，明确标注「显示前 8 篇 / 共 N 篇」或支持切换）+ 排序卡片 + 桥接证据（携带 `page_span` / `pdf_anchor` 与真实 `localization_tier`，支持一键跳 PDF 与分栏对照）；键盘操作节点切换选中态时不销毁当前节点焦点。
  5. **`[@` 编辑器实时引用补全（`citation-suggest.ts`）**：
     - 入口：Markdown 正文输入 `[@`（YAML frontmatter / 代码块 / 行内代码 / 数学公式中严格禁触发）。
     - 能力：支持空格多词组合过滤（如 `[@Balint 2013`、`[@Smith hydrogel`）；冷启动加载完成后自动刷新补全列表不卡死在 `Loading…`；无结果与空库给出明确空态行而不静默消失；错误行支持回车/点击重试；自动吞并 Obsidian 自动闭合的 `]` 确保输出 `[@citekey]` 无多余 `]]`。

### 2.2 前后端唯一共享状态机（Single Source of Truth Statechart）

> 检索与发现全链路（Companion、Spotlight、Quick Switcher、Related、Citation Suggest）统一消费以下规范状态与 4 类空态分治语义，严禁将「正常 0 命中」误判为 `runtime_unsupported`，也严禁将「FTS 降级」伪装成 `hybrid_ready`：

| 规范状态枚举（SSOT） | 后端/客户端唯一判定条件 | UI 中文显示（L3 ≤14 字） | 允许动作 / 恢复 CTA | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `idle` | 查询为空或刚清空 | 输入关键词搜索文献或证据 | 输入、切换 `M`/`@`、切换范围 | `loading` |
| `loading` | 新 `generation` 请求在飞；超过 250ms 升格 `slow_cold` 骨架提示 | 检索中… / 正在预热引擎… | 改词（自动取消旧请求）、按 `Esc` 取消 | `hybrid_ready` / `fts_only_fallback` / `empty_*` / `error` |
| `hybrid_ready` | `ok=true` 且 `matches.length > 0` 且 `mode_effective ∈ {"hybrid", "hybrid_centroid"}` 且 `degraded=false` | `找到 N 条 · 语义+关键词` | 跳转 PDF、分栏、收集对比、加载更多、插入引用 | `loading` / `idle` |
| `fts_only_fallback` | `ok=true` 且 `mode_effective ∈ {"bm25", "fts_only", "fts_fallback", "bm25_metadata_fallback"}` 或 `degraded=true` | `关键词检索（未启用语义）` | 正常浏览结果 + 可选跳转向量设置 / 补充向量 | `loading` / `hybrid_ready` |
| `empty_vault_not_synced` | 4 类空态之一：全库 `paper_count == 0`（尚未同步 Zotero 或导入文献） | 文献库为空，尚未导入文献 | 「立即同步 Zotero」/「抓取文献」 | `loading` |
| `empty_not_indexed` | 4 类空态之一：全库或当前限定单篇尚无可用 OCR 正文块（`fulltext_unavailable=true` 或 `body_units == 0`） | 该范围尚未解析全文 | 「解析全文」/「切回全库检索」 | `loading` / `hybrid_ready` |
| `empty_no_match` | 4 类空态之一：索引正常且无筛选遮挡，但查询词确实 0 命中 | 未找到匹配结果 | 修改关键词 / 切至关键词或语义模式 | `loading` / `idle` |
| `empty_filter_excluded` | 4 类空态之一：总结果 `> 0`，但被「正文 / 图表」或「仅当前论文」筛选过滤后为 0 | 当前筛选下暂无结果 | 「查看全部类型」/「切回全库」/「加载更多」 | `hybrid_ready` / `fts_only_fallback` |
| `error` | `backend_unavailable` / `timeout` / `missing_memory_index` / `vectors_not_built` / `model_changed` / `rpc_failed` | 见 §2.3 ERP 三段式映射 | 保留输入词 +「重试」/「前往设置」/「运行诊断」 | `loading` / `idle` |

- **异常、竞态与取消流转**：
  - **前端竞态守卫**：每次检索/分页/相关论文请求单调递增 `generation` / `reqSeq`，并绑定 `AbortController`；新查询触发或面板关闭时立刻 `abort()` + 通知 `retrieve.cancel`，所有过期回包 100% 静默丢弃。
  - **后端协作取消**：`try_handle_retrieve_cli` 与 `native.embed.search` 入口必须调用 `daemon.begin_retrieve_slot(vault)` 获取 `slot_seq`，在调用 `embed_bridge` 前后及 BM25 过滤循环中核查 `daemon.is_retrieve_current(vault, slot_seq)`；收到 `retrieve.cancel` 或被新槽位抢占时立即返回 `RETRIEVE_CANCELLED` 并释放锁。
  - **进程重启 / 索引变更恢复**：收到 `paperforge:state-changed`（含 `assetsChanged !== false`）或 `daemon.connected` 时，统一清空客户端 `search`/`retrieve` 缓存、刷新 `_baseSnapshotCache`，并**同步清空 Companion `_relatedCache` 与 Spotlight 搜索索引**；正在展示的 `[@` 或 Quick Switcher 若处于 `loading` 态需自动重算列表。

### 2.3 跨端 IPC / RPC 协议与错误码契约（冻结区）

> 以下路由均需与 `tests/ipc_route_manifest.json` 保持 100% 同步并通过 `node scripts/check_ipc_route_coverage.mjs`。

| RPC / CLI 路由 | 请求参数 Schema（必填/选填） | 响应与元数据 Schema（冻结口径） | 注册状态 |
| :--- | :--- | :--- | :-: |
| `search` (CLI) | `<query> --json [--limit N] [--domain D] [--org-folder F] [--year-from Y] [--year-to Y] [--ocr S] [--deep S] [--lifecycle L] [--evidence]` | `{ ok, data: { query, matches: [{ zotero_key, citation_key, title, first_author, year, journal, domain, abstract, score, fulltext_available, body_units_count, ocr_status }], count, route_explanation: { primary_arm: "paper_fts", mode_effective: "fts_only", degraded: false } } }` | `✅` |
| `retrieve` (CLI) | `<query> --json [--limit N] [--offset M] [--deep] [--paper KEY] [--domain D] [--org-folder F] [--evidence-type body\|object]` | `{ ok, data: { query, matches: [EvidenceResultDto], count, has_more?, fulltext_unavailable?, route_explanation: { primary_arm, mode_effective: "hybrid"\|"fts_only"\|"fts_fallback", hybrid: bool, degraded: bool, degraded_reason?: string }, runtime: { backend: "rust-native", capabilities: { crosslingual_retrieval: bool } } } }` | `✅` |
| `native.embed.search` (RPC) | `{ op, vault, query, mode?: "hybrid"\|"vector"\|"bm25", limit?, offset?, doc_id?, kind?: "body"\|"object", rewrite?, rerank? }` | `{ ok, data: { query, hits: [{ doc_id, zotero_key, unit_id, kind, section_path, page, page_span, block_id, text, score, rrf_score?, bm25_score?, vec_score?, channels?, metadata: { title, first_author, year, journal, citation_key, domain, main_note_path, has_pdf } }], mode_requested, mode_effective: "hybrid"\|"bm25"\|"fts_fallback", fallback: bool, degraded_reason?: string, duration_ms } }` | `✅` |
| `retrieve.cancel` (RPC) | `{ op: "retrieve.cancel", vault?, request_id? }` | `{ ok: true, data: { cancelled: number } }` | `✅` |
| `embed.warmup` (RPC) | `{ op: "embed.warmup", vault? }` | `{ ok: true, data: { warming: bool } }` | `✅` |
| `related` (CLI) | `<paper> --json [--limit 1..30] [--min-score F] [--mode hybrid\|bm25] [--no-evidence]` | `{ ok, data: { center, related: [{ zotero_key, citation_key, title, year, journal, first_author, score, primary_type, relation_types, signals, asset_status, bridge_evidence: [{ unit_id, paper_id, section_path, text, page_span, pdf_anchor: { page, rects, grounding_tier }, bridge_role, status: { localization_tier, asset_status } }] }], graph: { nodes, edges }, summary: { mode: "hybrid_centroid"\|"bm25_metadata_fallback", degraded: bool, degraded_reason?: string, candidate_count, returned_count, citation_edges, semantic_edges } } }` | `✅` |
| `native.embed.relations` (RPC) | `{ op: "native.embed.relations", vault?, db?, doc_id, limit? }` | `{ ok, data: { relations: [{ doc_id, score\|similarity\|distance }] } }` | `✅` |
| `memory-card base-snapshot` (CLI) | `["memory-card", "base-snapshot", "--json"]` | `{ ok, data: { vault_state_seq, rows: Record<zotero_key, BasePaperRowDto> } }` | `✅` |

- **错误码 → 前端 ERP 三段式文案映射表**（问题 + 原因 + 可执行恢复按钮）：

| 后端 `ErrorCode` / `degraded_reason` | 真实根因 | 前端呈现方式 | L3 人类可读文案（中/英，零黑话） | 可执行恢复按钮（Action CTA） |
| :--- | :--- | :--- | :--- | :--- |
| `PATH_NOT_FOUND` (无 `paperforge.db`) | 尚未生成文献记忆索引库 | 行内状态卡（Companion）/ 提示行（QS/Spotlight） | 索引数据库尚未建立，暂时无法检索 / Search index not built yet | 前往记忆设置重建索引 |
| `PRECONDITION_FAILED` (`vector_state: not_built\|stale`) | 向量尚未构建或与正文版本不一致 | 行内提示卡 / 降级徽标 | 语义向量尚未就绪，当前仅显示关键词结果 / Semantic index not ready; showing keyword matches | 构建语义向量 / 仍用关键词检索 |
| `MODEL_CHANGED` / 维度不匹配 | 切换了嵌入模型或云端服务商导致维度冲突 | 警告状态卡 | 向量模型已变更，需重建向量库才能恢复语义检索 / Embedding model changed; rebuild vectors | 前往向量设置重建 |
| `EMBED_NOT_AVAILABLE` / `EMBED_SPAWN_FAILED` / `EMBED_IPC_FAILED` | 本地向量引擎缺失、崩溃或云端凭据错误 | FTS 降级横幅（有结果时）或错误卡（全链路失败时） | 语义检索服务暂不可用，已自动切换关键词检索 / Semantic service unavailable; using keyword search | 重试 / 检查向量设置 |
| `TIMEOUT` / `EMBED_TIMEOUT` | 冷启动超时或检索耗时超过上限 | 行内错误卡（保留输入词） | 检索请求超时，请重试或缩短关键词 / Search timed out; try again | 重试检索 |
| `BACKEND_UNAVAILABLE` / Daemon 断连 | 后台服务未启动或 IPC 断开 | 行内错误卡 + 悬浮球错误行 | 后台检索服务未连接，请检查服务状态 / Background service disconnected | 运行诊断 / 重试 |
| `VALIDATION_ERROR` (无效论文/空参数) | 目标文献不存在或参数非法 | 行内提示（不吞错） | 未找到指定文献，可能已移除或尚未同步 / Target paper not found | 刷新文献库 |
| `RETRIEVE_CANCELLED` | 新查询抢占或用户按 `Esc` 取消 | 静默丢弃（不弹报错） | — | — |

### 2.4 跨表面单一真源一致性矩阵（Cross-Surface Sync）

| 表面 | 订阅的事件 / 刷新机制 | 变更后预期 UI 状态 | 防打架策略 |
| :--- | :--- | :--- | :--- |
| **Companion 检索抽屉 & 证据对比表** | `paperforge:state-changed` + `DeepSearchSessionStore` | 索引/同步完成后清空 `client` 检索缓存；证据收集篮跨重挂载保留；移除/清空即时同步卡片收藏态 | `generation` + `AbortController` 严格串行生效；比较篮使用统一 `evidenceCollectKey(hit)` 键函数，绝不与 `unitId` 裸值错位 |
| **Companion 相关论文星图** | `paperforge:state-changed`（必须清理 `_relatedCache`） | OCR/向量就绪后自动淘汰旧 `bm25_metadata_fallback` 缓存，下次展开或当前已展开时重新拉取真实混合图谱 | `_relatedReqSeq` + `_currentPaperKey` 双重校验防切篇串台；节点选中态增量更新 DOM 而非清空销毁焦点 |
| **悬浮球 Spotlight & 插入引用** | `getSearchItems()` 读取最新 `_baseSnapshotCache` 全量行 + `LayerStack` | 同步/新增文献后立即可搜（不受 200 篇截断）；插入引用后保持格式偏好 | `_morphReqSeq` / `_citeReqSeq` 竞态锁；库内模式保留精确标题置顶并与异步语义命中按 `key` 去重融合，不整表闪替 |
| **Quick Switcher (`open`/`cite`/`command`)** | `getBaseSnapshotCache()` + `isOcrRunningForKey()` + `refreshBaseSnapshot()` | 与 Base/Companion 共享 6 态规范词表；冷启动拉取结束后若弹窗仍打开则刷新，关闭后停止派发 | 弹窗 `onClose()` 置 `_closed = true`；失败显式呈现错误项 + 重试 |
| **`[@` 编辑器引用补全** | `getBaseSnapshotCache()` + `refreshBaseSnapshot()` 回调重触发 | 冷启动超过 500ms 后快照就绪自动刷新候选列表；多词即时命中；空库/无匹配展示明确提示行 | 遵循 `isInNonProseContext`（禁 frontmatter/代码/数学）与完整 IME 生命周期（`compositionstart`/`end`/`cancel`） |
| **PDF / 重构阅读器（落点目标）** | `openPaperPdf(key, { page, focusRects, focusLabel })` / `openPaperSplitReading` | 证据列表、对比抽屉、Spotlight 与相关论文桥接证据点击均直达真实页码与 `L3_exact` 框选（降级 `L2_page` 翻页） | 严格校验 `localization_tier === "L3_exact"` 才传 `focusRects`，杜绝粗粒度候选框误高亮 |

### 2.5 数据迁移、升级兼容与三轴预算
- **SQLite / 配置 / 凭据兼容**：
  - `paperforge.db`（FTS5 索引 `paper_fts`、`body_units_fts`、`object_units_fts`）与 `embed.db`（ONNX/云端向量表）严格物理隔离（`query_ops.rs:2117`），永不把 `paperforge.db` 传给 `paperforge-embed` 导致脑裂污染。
  - 云端 OpenAI-Compatible Embedding 凭据统一由 `resolve_vault_embed_runtime_config(vault)` 从 OS Keyring + 配置文件解析，`retrieve` 与 `native.embed.search` 必须同样传入 `vault` 以 100% 兼容云端与本地双轨配置。
  - 兼容旧版未生成 `object_units_fts` 或 `citation_key` 缺失的库：查询优雅回退 `zotero_key` 与 `LIKE`，绝不崩溃。
- **存储 / 内存 / 性能三轴预算（零全库 RAM 扫描红线）**：
  - **存储**：检索链路为纯只读操作，零额外磁盘持久化膨胀；`embed.db` 随文献删除增量清理，不留孤儿向量。
  - **内存**：**严禁任何单次检索或相关论文请求把全库 `papers` 标题/摘要或全文正文加载到进程堆内存**（彻底消灭 `related_ops.rs` 全表 TF-IDF 词袋构造）；前端 Spotlight/Quick Switcher 仅复用单一 `BaseTableSnapshotDto` 内存副本及按 `vault_state_seq` 懒建的可复用检索索引（禁止每次击键重新 `.map()` 克隆整库），前端检索工作集增量 `< 15 MB`（5,000 篇库）。
  - **耗时 SLA**：
    - `search`（SQLite FTS5 元数据）：p95 `< 30ms`（1,000 篇库）、`< 80ms`（5,000 篇库）。
    - `retrieve` / `native.embed.search`（预热态 ONNX+FTS5 RRF）：p95 `< 150ms`；冷启动首次加载模型 `< 2,500ms` 且 250ms 内切入骨架加载态。
    - `related`（单篇相关论文图谱）：p95 `< 120ms`（1,000 篇库）、`< 250ms`（5,000 篇库），严禁同步遍历 45 份磁盘 JSONL 文件。
    - `[@` / Quick Switcher / Spotlight 本地首帧过滤：`< 16ms`（1 帧内完成），分页支持 `offset > 50` 无硬顶死锁。
- **极端条件（Rabbit Holes）**：
  1. **1,000～5,000+ 篇大库**：Spotlight 不截断前 200 篇；`related` 走 SQLite FTS5 + 预建引用边/索引表，不做 O(R×N) 标题子串扫描。
  2. **超长无空格标题 / DOI / 窄侧栏（260px～340px Companion、540px/680px 分栏）**：对比抽屉网格采用 `minmax(min(220px, 100%), 1fr)`，卡片标题与来源行强约束 `min-width: 0; overflow-wrap: anywhere`；星图 SVG 响应式缩放零裁切。
  3. **中文 / 中英混排 & 中文 IME（Windows 微软拼音 / macOS 简体拼音 / Linux Fcitx）**：`compositionstart` 暂停一切搜索触发、`compositionend` 与 `compositioncancel` 干净恢复；CJK 查询走 n-gram/双字切分与跨语言向量桥接。
  4. **断网离线 / 仅本地 FTS5 / 云端 Embedding 401/429**：优雅降级并诚实展示「关键词检索」徽标与一键修复入口，绝不卡死或误报「运行时版本过旧」。
  5. **深浅双主题（Light + Dark）**：高亮 `<mark>`、星图 SVG 连线/焦点环、错误卡与降级徽标全部走 CSS Token，无硬编码色值失效。
- **横向兄弟影响清单（Sibling Impact List）**：
  - 后端：`crates/paperforge-daemon/src/query_ops.rs`、`board_ops.rs`、`related_ops.rs`、`embed_bridge.rs`、`brief.rs`、`main.rs`、`supervisor.rs`、`mcp.rs`（MCP `paperforge_search` / `paperforge_retrieve` / `paperforge_related` 共享同一后端内核）。
  - 前端：`paperforge/plugin/src/client/paperforge-client.ts`、`views/dashboard.ts`、`views/floating-orb.ts`、`views/quick-switcher.ts`、`views/citation-suggest.ts`、`views/evidence-list.ts`、`views/deep-search-session.ts`、`views/related-papers.ts`、`main.ts`、`i18n.ts`、`styles.css`。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · `8dc0a378` 源码审计对账）

> 以下为 `8dc0a378` 真实源码逐行对账结果；所有 `✅` 均附精确源码锚点，所有 `[ ]` 均为已定位到精确 `file:line` 根因的真实开环缺陷（`GAP-SEARCH-01` ～ `GAP-SEARCH-15`）。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **混合检索通路与过滤完整度（FTS5 + ONNX RRF）** | `retrieve --deep` 优先走 `embed.db` 混合检索、仅不可用时降级 BM25；支持 `--evidence-type body\|object`；`paperforge.db` 物理隔离；CJK/连字符/作者+年份 FTS5 多级回退 | `[ ]` | `✅` `search` 5 级 CJK/连字符/作者+年份 FTS5 回退与 `paperforge.db` 物理隔离（`crates/paperforge-daemon/src/query_ops.rs:1733-1903, 2116-2118`）；`✅` `body_units` 有效性过滤（`board_ops.rs:4056-4187`）。<br/>`[ ]` **GAP-SEARCH-01 (P0)**：`dashboard.ts:8292-8299` 恒传 `deep: true` → `paperforge-client.ts:4710` 跳过 `nativeEmbedSearch` → `query_ops.rs:2089-2101` 在 `if deep` 时直接短接 `fallback_bm25(...)` 绕过 `embed.db` 混合检索（使 `query_ops.rs:2161, 2263, 2266` 成为死代码），且 `fallback_bm25` 未接收 `evidence_type` 且只查 `body_units_fts`，导致点击「图表」筛选永远 0 命中！<br/>`[ ]` **GAP-SEARCH-03 (P0)**：`query_ops.rs:2155-2173` 调用 `embed_bridge().handle_search(&req)` 未传 `"vault"`，导致 `embed_bridge.rs:689-733`（`inject_default_db_and_model`）无法读取云端 OpenAI Embedding 配置而静默失效降级；且 `embed_bridge` 返回 `ok: true` 但 `hits: []` 时不回退/融合 FTS5，也不补全 `title`/`first_author`/`year`/`citation_key`。 |
| **B2** | **IPC 协议、降级诚实度与错误码映射** | `ipc_route_manifest.json` 100% 覆盖；降级模式字段前后端统一；0 命中绝不误报 `runtime-unsupported`；相关论文桥接证据携带可定位页码与规范 `status` | `[ ]` | `✅` 全量 CLI/RPC 路由已在 `tests/ipc_route_manifest.json:53-57, 86-87, 92-95, 122` 注册；`✅` `brief.rs:991-1025, 1212-1223` 准确汇报 `vector_enabled`/`vector_retrieve` 状态。<br/>`[ ]` **GAP-SEARCH-02 (P0)**：(a) `crates/paperforge-daemon/src/main.rs:941-950` 降级返回 `mode: "fts_fallback", fallback: true`，但 `paperforge-client.ts:4724-4735` 只判 `effMode === "bm25"`，导致降级被谎报为 `crosslingualRetrieval: true, degraded: false`；(b) `board_ops.rs:4352-4362` 与 `query_ops.rs:2258-2268` 均未输出 `runtime.capabilities.crosslingual_retrieval` 与 `degraded_reason`，导致 `paperforge-client.ts:2508` 恒得 `false` → `dashboard.ts:8318-8325` 把**所有 0 命中证据检索**全部劫持为 `runtime-unsupported` 错误卡（显示版本 `?`）！<br/>`[ ]` **GAP-SEARCH-05 (P1)**：`related_ops.rs:645-652` 硬编码 `"pdf_anchor": Value::Null` 与 `"status": "ready"`（裸字符串而非 `{ localization_tier }`），且 `578, 580` 输出 `bridge_role` 为 `"background"`/`"context"` 与 `related-papers.ts:60-65` 不匹配；导致 `related-papers.ts:826-838, 849, 902` 与 `dashboard.ts:4227, 4249` 永远把桥接证据标为 `L0` 未定位且隐藏「跳至 PDF / 分栏对照」按钮；另 `related_ops.rs:1004-1008` 仅凭 `ocr_status == "done"` 判 `asset_status` 且 `1158-1164` 缺少 `degraded_reason`。 |
| **B3** | **取消机制与并发锁安全** | `retrieve.cancel` 真实中断/作废在飞检索并释放 `WarmEmbedProcess`；超时有界且自动重建崩溃子进程 | `[ ]` | `✅` `WarmEmbedProcess` 具备 30s 超时自杀与单次自动 respawn（`embed_bridge.rs:1033-1040, 1129-1143, 1286-1345`）；`✅` `supervisor.rs:3639-3669` 已实现 `begin_retrieve_slot`/`is_retrieve_current`/`cancel_retrieve` 原语。<br/>`[ ]` **GAP-SEARCH-04 (P0)**：`main.rs:263-269` 的 `retrieve.cancel` 虽递增 `latest_retrieve_seq`，但 `begin_retrieve_slot` 与 `is_retrieve_current` 在生产代码（`query_ops.rs`、`main.rs`、`board_ops.rs`）中**调用次数为 0**（仅在单测 `supervisor.rs:6931-6942` 被调用），导致前端 `AbortController` + `cancelRetrieve()` 在后端完全是空操作，旧请求继续阻塞 `self.proc.lock_recover()`（`embed_bridge.rs:1287`）。 |
| **B4** | **三轴性能与内存预算（零全库 RAM 扫描）** | 杜绝全库正文/摘要进堆内存；杜绝 O(R×N) 与同步大批量读盘；分页支持 `offset > 50` | `[ ]` | `✅` `search` SQLite FTS5 查询走索引且 `LIMIT` 有界（`query_ops.rs:1642-1678`）；`✅` `embed_bridge` 建库分批 256 条流式写入（`embed_bridge.rs:1031`）。<br/>`[ ]` **GAP-SEARCH-06 (P1)**：(a) `related_ops.rs:110-219`（`compute_title_abstract_lexical_scores`）每次请求全表读取 `papers` 全部 `title` + `abstract` 并在堆上构建全库 TF-IDF 词袋 `Vec<(String, HashMap<String, f64>)>`，直接违背零全库 RAM 扫描红线；(b) `related_ops.rs:748-817` 二次全表扫描 `papers`、在 `423-432` 做 O(R×N) 标题子串遍历、在 `801-817` 同步读盘最多 45 份 `blocks.jsonl`，且 `926-932` 循环执行 N+1 次 `load_paper_meta` SQL；(c) `query_ops.rs:2056` 把 `fetch_limit` 硬截断在 `.min(50)`，导致证据分页超过 50 条后永久返回空集。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **数据、状态与跨表面真源闭环** | 覆盖全库（不截断 200 篇）、4 类空态分治、竞态守卫、五表面实时同步、证据归一化兼容 `doc_id`/`page`/`metadata` | `[ ]` | `✅` Companion 具备 `generation` 计数与 `DeepSearchSessionStore` 跨重挂载保持（`dashboard.ts:8200, 7256-7308`）；`✅` `evidence-list.ts:184-214, 261-267` 严格守卫 `L3_exact` 框选不误高亮粗锚点。<br/>`[ ]` **GAP-SEARCH-07 (P0)**：`main.ts:6670-6683`（`getSearchItems`）在过滤前把文献库硬截断为 `.slice(0, 200)` 且每次调用重新 `.map()` 构造新对象，导致 >200 篇库中 Spotlight 本地搜索漏掉第 201+ 篇、语义结果富化表 `byKey`（`floating-orb.ts:4600, 4653`）缺失 citekey/notePath/作者年份，且 `floating-orb.ts:1056, 4511` 的 `WeakMap` 缓存命中率为 0%！<br/>`[ ]` **GAP-SEARCH-08 (P1)**：`paperforge-client.ts:6244-6246`（`nativeEmbedSearch`）吞掉所有异常返回 `null`，导致 `floating-orb.ts:4576-4588` 错误捕获分支永不执行（Spotlight `@` 故障静默显空态、无重试按钮）；且 Spotlight 库内模式 `4614-4658` 用异步语义命中整表覆盖本地精确标题匹配，引发选中项跳变且不展示降级标识。<br/>`[ ]` **GAP-SEARCH-12 (P1)**：`dashboard.ts:8611` 用 `session.removeCollected(hit.unitId)` 移除对比卡，当 `unitId` 为空时与 `deep-search-session.ts:63-65` 回退键不匹配导致卡片**永久删不掉**（同理 `evidence-list.ts:775` 无法标记已收集）；`dashboard.ts:8412-8478` 分页缺 `AbortSignal` 且出错静默隐藏加载更多按钮；`8232-8283` 并行 `readingRecords` 无取消守卫。<br/>`[ ]` **GAP-SEARCH-13 (P1)**：`evidence-list.ts:137-184`（`normalizeEvidenceHit`）未读取 `doc_id`、顶层 `page` 与 `metadata.*`。<br/>`[ ]` **GAP-SEARCH-14 (P1)**：`dashboard.ts:9480-9489` 收到 `paperforge:state-changed` 时清理了 `_memoryCardCache` 和 `_companionAnnCache`，却**漏清 `_relatedCache`**，导致 OCR/向量完成后相关论文图谱永久陈旧。 |
| **F2** | **交互、键盘、IME 与焦点闭环** | 键盘全可达、完整 IME 守卫、焦点自动落位与归位、点击/回车行为与提示一致 | `[ ]` | `✅` `citation-suggest.ts:209-240, 490-507` 严守非正文区禁触发（frontmatter/代码/数学）与自动吞并闭合 `]`；`✅` Companion 抽屉与 Spotlight 均接入 `LayerStack` Esc 退栈与焦点归位（`dashboard.ts:745-770`、`floating-orb.ts:1521-1565`）；`✅` Companion 输入框接入 `compositionstart/end` 与 focus-scoped `Ctrl+Enter`（`dashboard.ts:7521-7538, 7652-7722`）。<br/>`[ ]` **GAP-SEARCH-09 (P1)**：`floating-orb.ts:4447-4469`（Spotlight `input`）与 `5693-5697`（插入引用 `input`）**完全缺失 IME `composition` 守卫**，中文拼音输入每键触发 RPC；`5616-5719` 打开「插入引用」弹窗未调用 `input.focus()`；`5596-5614` 忽略 `insertCitation` 返回的 `false` 静默关窗。<br/>`[ ]` **GAP-SEARCH-10 (P1)**：`citation-suggest.ts:396-418` 仅做整串 `includes(q)`，**多词查询（如 `[@Balint 2013`）全军覆没**；`343-382` 冷启动超 500ms 卡死在 `Loading…` 后快照到达不自动刷新；`283-306` 漏监听 `compositioncancel`；空库/无结果返回 `[]` 导致弹窗静默消失（违背 `CITE-006`）；错误行选中仅关闭不重试。<br/>`[ ]` **GAP-SEARCH-11 (P1)**：`quick-switcher.ts:229-293, 461-476` 仅扫内存行、无法检索摘要/FTS5（违背 `LIB-017`）；`618-644` 中 `Ctrl/⌘↵` 未校验 `pdf_file_missing`、`Shift↵` 在 `open` 模式插入 `[[wikilink]]` 与底栏「复制引用」不符、无笔记无 PDF 回车静默无反馈。<br/>`[ ]` **GAP-SEARCH-13b (P1)**：`dashboard.ts:7562-7609` 方向键高亮卡片后按 `Enter` 仍重跑检索而非打开高亮卡片，且边界未按筛选后的 `visibleHits` 计算。<br/>`[ ]` **GAP-SEARCH-14b (P1)**：`related-papers.ts:692, 750` 选中星图节点后 `container.empty()` 整块重建 DOM，导致键盘用户在 `<g tabindex="0">` 按回车/空格后焦点丢失；`353` 静默 `.slice(0, 8)` 隐藏第 9+ 篇节点无提示。 |
| **F3** | **防御式布局与无障碍闭环** | 4 档容器宽度零溢出、规范 `.pf-is-hidden`、0 `!important`、按钮 `type="button"`、双主题可读 | `[ ]` | `✅` `styles.css` 0 `!important`、尾部 `.pf-is-hidden` 规范完整；星图节点带 `role="button"` / `aria-label` / `aria-pressed`（`related-papers.ts:571-575`）。<br/>`[ ]` **GAP-SEARCH-15 (P2)**：`styles.css:18166-18193` 中 `.pf-ev-compare-grid` 使用 `minmax(220px, 1fr)` 在窄侧栏（<240px）横向溢出且 `.pf-ev-compare-paper`/`.pf-ev-compare-title` 缺 `min-width: 0; overflow-wrap: anywhere`；`dashboard.ts:4127-4128` 使用内联 `style.display`、`dashboard.ts:660, 785` 使用非规范 `.is-hidden`；`related-papers.ts:717, 895, 903, 917` 漏写 `type="button"`。 |
| **F4** | **错误与恢复闭环** | 全部异常走 ERP 三段式（问题 + 原因 + 恢复按钮），保留输入上下文 | `[ ]` | `✅` Companion 检索具备 6 类结构化错误卡片与重试/设置跳转（`dashboard.ts:7871-8155`）；`✅` 相关论文错误态带「重试」按钮（`related-papers.ts:706-724`）。<br/>`[ ]` 受 **GAP-SEARCH-02 / 08 / 10 / 11 / 12** 阻断：Quick Switcher 冷启动失败静默显空（`quick-switcher.ts:426-460`）、Spotlight `@` 吞错显空、Companion 0 命中误报运行时不支持、证据分页失败静默消失、研究记录检索透出裸 `error.message`（`dashboard.ts:8278`）。 |
| **F5** | **文案与认知闭环（ZH/EN & L3 零黑话）** | 100% 双语对齐、零硬编码英文、零内部算法/枚举黑话、零 UI Emoji | `[ ]` | `✅` 核心提示词多数已入 `i18n.ts`；`quick-switcher.ts:22-97` 已对齐统一 6 态规范中文词表。<br/>`[ ]` **GAP-SEARCH-15b (P2)**：`dashboard.ts:8608` 硬编码 `title: "Remove"`；`evidence-list.ts:140` & `dashboard.ts:8855` 硬编码 `"(untitled)"`；`dashboard.ts:8249` 透出裸 `${record.id} — ${record.paper_id}`；`i18n.ts:176-177, 1770-1771` 透出算法黑话 `"Hybrid centroid"` / `"BM25 fallback"` / `"语义质心融合"` / `"BM25 回退"`。 |
| **F6** | **生命周期清理与防泄漏** | `onClose` / `destroy` 100% 清理定时器、监听器、`AbortController`、`LayerStack` 与模态框异步回调 | `[ ]` | `✅` `floating-orb.ts:5818-5863`（`destroy`）完整清理全部定时器、捕获监听与 `LayerStack`；`✅` `dashboard.ts:560-605` 清理检索定时器与 `AbortController`。<br/>`[ ]` 受 **GAP-SEARCH-11b** 影响：`quick-switcher.ts:415-435` 未重写 `onClose()` 守卫，弹窗已关闭后冷启动 `finally` 回调仍向已分离的 `inputEl` 派发 `input` 事件。 |
| **F7** | **横向兄弟清扫与设计总账本对齐** | 搜索/星图/引用/对比表 6 个视图全部收敛并同步 `docs/DESIGN-AUDIT-MATRIX.md` | `[ ]` | 待上述 `GAP-SEARCH-01` ～ `GAP-SEARCH-15` 修复落地后统一清扫并回写 `docs/DESIGN-AUDIT-MATRIX.md`。 |

### 3.3 审计发现阻断缺陷优先级总表（Top P0 / P1 / P2 清单）

| GAP ID | 级别 | 所属端 | 一句话根因摘要 | 精确源码锚点 |
| :--- | :-: | :-: | :--- | :--- |
| **GAP-SEARCH-01** | **P0** | 全栈 | Companion 证据检索恒传 `deep: true` 绕过 `nativeEmbedSearch` 且 `query_ops.rs` 短接纯 BM25，彻底跳过 ONNX 混合检索并忽略 `--evidence-type` 导致图表筛选恒为 0 | `dashboard.ts:8292-8299`, `paperforge-client.ts:4710`, `query_ops.rs:2089-2101` |
| **GAP-SEARCH-02** | **P0** | 全栈 | (a) `native.embed.search` 降级返回 `"fts_fallback"` 被客户端谎报为未降级；(b) Rust `retrieve` 未输出 `crosslingual_retrieval`，导致所有 0 命中证据搜索被误报为 `runtime-unsupported`（版本 `?`） | `main.rs:941-950`, `paperforge-client.ts:2508, 4724-4735`, `board_ops.rs:4352-4362`, `dashboard.ts:8318-8325` |
| **GAP-SEARCH-03** | **P0** | Rust | `try_handle_retrieve_cli` 调 `embed_bridge.handle_search` 未传 `"vault"`，导致云端 OpenAI Embedding 凭据/模型无法注入；0 命中也不融合 FTS5 或富化论文元数据 | `query_ops.rs:2155-2288`, `embed_bridge.rs:689-733` |
| **GAP-SEARCH-04** | **P0** | Rust | `retrieve.cancel` 递增的 `latest_retrieve_seq` 在生产代码中 0 处校验，取消指令完全失效，旧请求持续占锁 | `main.rs:263-269`, `supervisor.rs:3639-3669`（仅单测 `6931` 调用） |
| **GAP-SEARCH-07** | **P0** | 插件 | `getSearchItems` 硬截断 `.slice(0, 200)` 且每次重建对象，>200 篇大库 Spotlight 搜不到且缺富化，WeakMap 缓存命中率 0% | `main.ts:6670-6683`, `floating-orb.ts:1056, 4506-4526, 4600, 4653` |
| **GAP-SEARCH-05** | **P1** | 全栈 | 相关论文桥接证据硬编码 `pdf_anchor: null` 与字符串 `status: "ready"`、`bridge_role` 词表漂移，导致每条桥接永远显示 `L0` 且隐藏跳 PDF/分栏按钮 | `related_ops.rs:578, 580, 645-652, 1004-1008`, `related-papers.ts:50-67, 826-838, 849, 902`, `dashboard.ts:4227, 4249` |
| **GAP-SEARCH-06** | **P1** | Rust | `related_ops.rs` 全表扫描全库标题+摘要进堆构建 TF-IDF + O(R×N) 标题子串扫描 + 同步读盘 45 份 JSONL + N+1 查询；`query_ops.rs` 分页上限硬截断 50 | `related_ops.rs:110-219, 423-432, 748-817, 926-932`, `query_ops.rs:2056` |
| **GAP-SEARCH-08** | **P1** | 插件 | `nativeEmbedSearch` 吞错返 `null` 致 Spotlight `@` 错误分支成死代码（无错误卡/重试）；库内模式语义结果整表覆盖本地精确标题且无降级提示 | `paperforge-client.ts:6244-6246`, `floating-orb.ts:4572-4658` |
| **GAP-SEARCH-09** | **P1** | 插件 | Spotlight 与插入引用 `input` 缺 IME 组合态守卫；插入引用弹窗打开不自动聚焦输入框，插入/复制失败时静默关窗无提示 | `floating-orb.ts:4447-4469, 5596-5614, 5616-5719` |
| **GAP-SEARCH-10** | **P1** | 插件 | `[@` 引用补全整串 `includes` 不支持多词查询；冷启动超 500ms 永久卡死 `Loading…`；空库/无结果静默消失；漏 `compositioncancel`；错误行无法重试 | `citation-suggest.ts:283-306, 343-428, 474-486` |
| **GAP-SEARCH-11** | **P1** | 插件 | Quick Switcher 冷启动失败静默显空、无 `onClose` 清理；纯内存过滤不搜摘要/FTS5；`Ctrl↵` 漏判 `pdf_file_missing`、`Shift↵` 语义与提示冲突、无资产条目回车无反馈 | `quick-switcher.ts:229-293, 415-476, 618-644` |
| **GAP-SEARCH-12** | **P1** | 插件 | 证据对比抽屉对空 `unitId` 卡片移除键错位导致永久删不掉；加载更多无 `AbortSignal` 且出错静默藏按钮；并行研究记录查询无取消且透出裸 ID/错误 | `deep-search-session.ts:63-65`, `evidence-list.ts:775`, `dashboard.ts:8232-8283, 8412-8478, 8611` |
| **GAP-SEARCH-13** | **P1** | 插件 | `normalizeEvidenceHit` 漏读 `doc_id`/顶层 `page`/`metadata.*`；Companion 检索输入框方向键选中卡片后按 `Enter` 仍重搜而非打开选中项 | `evidence-list.ts:137-184`, `dashboard.ts:7562-7609` |
| **GAP-SEARCH-14** | **P1** | 插件 | `_relatedCache` 未在 `paperforge:state-changed` 时失效导致图谱永久陈旧；星图点击重渲染销毁焦点；静默截断前 8 节点无提示 | `dashboard.ts:9480-9489`, `related-papers.ts:353, 692, 750` |
| **GAP-SEARCH-15** | **P2** | 插件 | 对比表网格 `minmax(220px, 1fr)` 窄栏溢出、内联 `style.display`/`.is-hidden` 残留、按钮缺 `type="button"`、`Remove`/`(untitled)` 硬编码英文与 `BM25`/`Hybrid centroid` 算法黑话泄漏 | `styles.css:18166-18193`, `dashboard.ts:660, 785, 4127-4128, 8608, 8855`, `evidence-list.ts:140`, `related-papers.ts:717, 895, 903, 917`, `i18n.ts:176-177, 1770-1771` |

---

## 四、内环：全栈双层验收报告（Stage 3 · 验证后如实回填）

### 4.1 L1 机器下限（Automated Floor）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含闭环卫生/契约/CSS/Obsidian Review） | `python3 -I scripts/preflight.py` | `[ ]` | 待 `GAP-SEARCH-01`～`15` 修复与 `docs/specs/README.md` 台账登记后复跑签收 |
| IPC 路由全覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 待验证 `search`/`retrieve`/`related`/`native.embed.search`/`retrieve.cancel` 协议字段扩展后 100% 通过 |
| Rust 核心测试与 Clippy（含新增 `GAP-SEARCH-01`～`06` 回归） | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待补单测：`retrieve --deep` 优先走混合向量 + `--evidence-type object`、云端 `vault` 注入、`retrieve.cancel` 槽位抢占、`related` 桥接 `pdf_anchor` 与无全表扫描、分页 `offset > 50` |
| 插件构建、Typecheck、Gallery、Vitest、Bench | `npm run build && npm run typecheck && npm run gallery && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 待补 Vitest：`parseRetrievalMeta` 与 `fts_fallback` 诚实降级、0 命中不误报 `runtime-unsupported`、Spotlight >200 篇 + IME + 错误重试、`[@` 多词/空态/冷启动自动刷新、Quick Switcher 失败重试、对比篮空 `unitId` 删除、`_relatedCache` 失效与星图焦点保持 |
| 真实 Chromium UI 混沌套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待补真实 Chromium 断言：中文 IME composition 组合输入（Spotlight / `[@` / Companion）、260px 窄栏对比抽屉零横向溢出、星图键盘 Enter 焦点保持 |
| 真实前后端 E2E 测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待验证 1,000+ 篇基准库混合检索、FTS 降级、相关论文星图跳 PDF、引用插入全链路 |

### 4.2 L2 真实 Chromium 像素与全链路体感上限（Visual Ceiling）

| 核验场景（表面 × 宽度 × 主题 × 关键状态） | 截图/证据标识 | 人工像素与交互核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| Companion 证据检索 + 对比表抽屉（320px / 540px × Light/Dark × Hybrid & FTS 降级） | 待修复后实截 | 待验证降级徽标清晰无黑话、4 类空态各具专属恢复 CTA、对比网格零横向溢出、长标题与长 DOI 自动换行 | `[ ]` |
| 相关论文时间轴星图 + 桥接证据（320px / 680px × Light/Dark） | 待修复后实截 | 待验证星图连线/焦点环双主题高对比度、桥接证据显示真实页码与「跳至 PDF / 分栏对照」按钮、节点键盘切换不丢焦点 | `[ ]` |
| 悬浮球 Spotlight（库内 / `@` 深度 / 报错重试）+ 插入引用 + Quick Switcher + `[@` 补全（1440px / 680px × Light/Dark） | 待修复后实截 | 待验证 >200 篇库秒搜命中、拼音输入不触发请求、空态/错误态诚实呈现且带重试、插入 `[@citekey]` 无多余 `]]` | `[ ]` |

### 4.3 真机待确认项（Beta 通道验证清单）
- 在真实 Windows/macOS Obsidian + 1,000 篇真实文献库下：使用系统原生中文拼音输入法分别在 Companion 检索、悬浮球 Spotlight 与编辑器 `[@` 中输入中文多词查询，核验拼音候选期间零抢键、上屏后即时命中且插入无 `]]`。
- 切换本地 ONNX 与云端 OpenAI-Compatible Embedding 及断网场景，核验 Companion 证据检索、Spotlight `@` 与相关论文星图均能诚实展示「语义+关键词」或「关键词检索」状态，且 0 命中绝不误报「运行时版本过旧」。
- 在真实库中点击相关论文桥接证据与证据对比卡片的「跳至 PDF / 分栏对照」，核验准确跳转至对应页码并自动定位高亮，且在刚完成 OCR/向量构建后相关论文星图自动刷新升级。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

> 后续任意版本若发现本功能回归或提出二期增强，**必须直接从本文档出发并在下表追加 Revision**。

| 日期 | Revision / 版本 | 类型（变更 / PDCA 修复） | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 全量源码审计 | 按三层闭环规范反向审计混合检索、Spotlight、Quick Switcher、相关论文星图、证据对比表与 `[@` 引用插入全链路 | 基于 `8dc0a378` 源码逐行定位 15 项真实开环缺陷（`GAP-SEARCH-01`～`GAP-SEARCH-15`，含 5 项 P0：`deep=true` 绕过混合检索与图表过滤失效、降级谎报与 0 命中误报 `runtime-unsupported`、云端向量缺 `vault`、`retrieve.cancel` 空实现、Spotlight 200 篇截断；9 项 P1 与 1 项 P2） | 已全部登记为本 Spec 中环阻断项并规划 L1/L2 回归断言清单，作为下一轮修复闭环出发点 | `pending-closure` |
