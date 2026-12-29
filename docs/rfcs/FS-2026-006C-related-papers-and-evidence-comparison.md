---
rfc_id: FS-2026-006C-related-papers-and-evidence-comparison
title: "相关论文时间轴星图、桥接证据与证据对比篮"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter
contracts:
  - "LIB-015"
  - "READ-009"
  - "READ-010"
  - "MEM-015"
  - "PERF-006"
---

# [FS] 相关论文时间轴星图、桥接证据与证据对比篮 活 RFC 与闭环设计文档

> **使用说明**：本 RFC 聚焦单篇相关论文发现（`related` CLI / `native.embed.relations` RPC、Hub-and-Spoke 时间轴 SVG 星图、桥接证据精确锚点）与证据对比篮/Markdown 对比表导出闭环（T3）。
> 跨表面缓存失效遵循 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)；检索主干与 `evidence-list.ts` 归一化见 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **桥接证据无法定位与词表漂移**：`related_ops.rs` 硬编码 `pdf_anchor: null`、输出裸字符串 `status: "ready"`、`bridge_role` 为 `"background"`/`"context"` 与前端不匹配，导致每条桥接证据全标 `L0` 未定位且隐藏「跳至 PDF / 分栏对照」按钮；`asset_status` 仅凭 `ocr_status == "done"` 判定且缺 `degraded_reason`。
  2. **违背零全库 RAM 扫描红线**：每次打开相关论文，`related_ops.rs` 全表读取全库 `papers` 的标题+摘要在堆内存构建 TF-IDF 词袋、二次全表扫描、`O(R×N)` 标题子串遍历、同步读盘最多 45 份 `blocks.jsonl` 并做 N+1 次 `load_paper_meta` SQL。
  3. **星图缓存永陈旧、焦点丢失与静默截断**：`dashboard.ts` 收到 `paperforge:state-changed` 时漏清 `_relatedCache`，OCR/向量完成后图谱永久停在旧的纯关键词态；点击星图节点整块 `container.empty()` 销毁键盘焦点；静默 `.slice(0, 8)` 隐藏第 9+ 篇节点无提示。
  4. **证据对比篮删不掉与窄栏溢出/黑话泄漏**：缺 `unitId` 的证据存入对比篮后移除键错位导致永久删不掉；`.pf-ev-compare-grid` 使用 `minmax(220px, 1fr)` 在窄侧栏（<240px）横向溢出；残留内联 `style.display`/`.is-hidden`、按钮缺 `type="button"`、硬编码 `Remove`/`(untitled)` 以及 `i18n.ts` 泄露 `BM25`/`Hybrid centroid` 算法黑话。
- **端到端闭环体验目标**：1,000–5,000+ 篇大库下相关论文图谱 p95 `<120ms`/`<250ms`、零全库 RAM 扫描；桥接证据真实定位到页码与 `L3_exact` 框选（降级 `L2_page` 翻页）；状态变更自动淘汰陈旧图谱缓存；星图节点键盘切换不丢焦点；证据对比篮任意卡片可一键移除、窄栏零溢出、L3 文案零黑话。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`related_ops.rs`、`embed_bridge.rs`（`handle_relations`）、`main.rs`（`native.embed.relations`）。
  - 前端（`paperforge/plugin/src/`）：`views/related-papers.ts`、`views/deep-search-session.ts`、`views/evidence-list.ts`（对比篮收藏键匹配）、`views/dashboard.ts`（`_relatedCache` 失效、证据对比抽屉、非规范类清理）、`i18n.ts`、`styles.css`（`.pf-ev-compare-grid`）。
- **Non-Goals**：混合检索主干与 Companion 检索分页/键盘回车归属 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)；Spotlight/Quick Switcher/`[@` 引用补全归属 [FS-2026-006B-spotlight-quick-switcher-and-citations.md](FS-2026-006B-spotlight-quick-switcher-and-citations.md)。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)：监听 `paperforge:state-changed` 自动淘汰 `_relatedCache` 并同步刷新当前已展开星图，对比篮使用统一 `evidenceCollectKey(hit)`。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- **相关论文星图**：Companion 单篇「相关论文」折叠区 / 证据卡「探索相关论文」→ 校验 `_relatedCache`（随 `paperforge:state-changed` 清理）与 `_relatedReqSeq` + `_currentPaperKey` → `related` CLI / `native.embed.relations`（走 SQLite FTS5 + 预建引用边/索引表，禁全表 RAM 扫描与 45 份 JSONL 同步读盘）→ 返回 `bridge_evidence`（含真实 `page_span`、`pdf_anchor`、`status: { localization_tier, asset_status }` 与规范 `bridge_role`）+ `summary`（含 `degraded_reason`）→ 渲染 Hub-and-Spoke SVG 时间轴星图（标注「显示前 8 篇 / 共 N 篇」或支持切换）→ 键盘选中节点增量更新 DOM 不销毁 `<g tabindex="0">` 焦点 → 点击「跳至 PDF / 分栏对照」直达精确页码/框选。
- **证据对比篮**：证据卡片收藏/取消 → 统一调用 `evidenceCollectKey(hit)` 写入/移除 `DeepSearchSessionStore`（跨重挂载保留）→ 抽屉内点击移除 `×` 必按同一键删除并同步卡片收藏态 → 响应式网格 `minmax(min(220px, 100%), 1fr)` 导出双语 Markdown 对比表。

### 2.2 前后端唯一共享状态机（SSOT）
| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `idle_collapsed` | 折叠区未展开 | `相关论文` / `Related papers` | 展开拉取 | `loading` / `hybrid_ready` |
| `loading` | `_relatedReqSeq` 请求在飞 | `正在分析关联文献…` | 切篇（自动作废旧回包） | `hybrid_ready` / `bm25_fallback` / `empty` / `error` |
| `hybrid_ready` | `summary.mode === "hybrid_centroid"` 且 `degraded=false` | `语义关联 · 显示前 K / 共 N 篇` | 选中节点、跳 PDF、分栏 | `loading` |
| `bm25_fallback` | `summary.mode === "bm25_metadata_fallback"` 或 `degraded=true` | `关键词关联（未启用语义）` | 浏览关联、前往向量设置 | `hybrid_ready` |
| `empty` | 确实无关联候选 | `暂无足够关联文献` | 刷新或切换模式 | `loading` |
| `error` | RPC 或索引失败 | 人类可读原因 | 点击「重试」（`type="button"`） | `loading` |

### 2.3 跨端 IPC / RPC 路由与错误码契约
| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `related` (CLI) | `Deferred` | `<paper> --json [--limit 1..30] [--min-score F] [--mode hybrid\|bm25] [--no-evidence]` → `{ ok, data: { center, related: [{ zotero_key, citation_key, title, year, journal, first_author, score, primary_type, relation_types, signals, asset_status, bridge_evidence: [{ unit_id, paper_id, section_path, text, page_span, pdf_anchor: { page, rects, grounding_tier }, bridge_role, status: { localization_tier, asset_status } }] }], graph: { nodes, edges }, summary: { mode: "hybrid_centroid"\|"bm25_metadata_fallback", degraded, degraded_reason?, candidate_count, returned_count, citation_edges, semantic_edges } } }` | `[x]` |
| `native.embed.relations` (RPC) | `Deferred` | `{ op: "native.embed.relations", vault?, db?, doc_id, limit? }` → `{ ok, data: { relations: [{ doc_id, score\|similarity\|distance }] } }` | `[x]` |

- **错误码 → ERP 恢复映射**（遵守 `XC-2026-005`）：`VALIDATION_ERROR`（目标文献不存在）→ 未找到指定文献 → CTA「刷新文献库」；`EMBED_*` 不可用 → 诚实降级「关键词关联」并附 `degraded_reason`；`BACKEND_UNAVAILABLE` / `TIMEOUT` → 错误态带 `type="button"`「重试」。
- **跨表面同步与三轴预算**（遵守 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) / `XC-2026-003`）：
  - **耗时 SLA**：`related` p95 `<120ms`（1,000 篇）/ `<250ms`（5,000 篇），禁止全表扫描 `papers` 构建 TF-IDF 或同步遍历 45 份 `blocks.jsonl`；
  - **窄栏防御**：260–340px Companion 侧栏下 `.pf-ev-compare-grid` 使用 `minmax(min(220px, 100%), 1fr)`，标题/来源强约束 `min-width: 0; overflow-wrap: anywhere`；星图 SVG 响应式缩放零裁切；
  - **L3 文案**：禁止暴露 `Hybrid centroid` / `BM25 fallback` / `语义质心融合` / `BM25 回退` 或硬编码英文 `Remove` / `(untitled)`。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **桥接证据精确锚点、规范 `status` 与词表对齐** | 真实 `pdf_anchor`、`status: { localization_tier }`、规范 `bridge_role`、准确 `asset_status` 与 `degraded_reason` | `[ ]` | `❌` **GAP-SEARCH-05 (P1)**：`crates/paperforge-daemon/src/related_ops.rs:645-652` 硬编码 `"pdf_anchor": Value::Null` 与 `"status": "ready"`（裸字符串而非 `{ localization_tier }`），且 `578,580` 输出 `bridge_role` 为 `"background"`/`"context"` 与 `related-papers.ts:60-65`（`50-67`）不匹配；导致 `related-papers.ts:826-838,849,902` 与 `dashboard.ts:4227,4249` 永远把桥接证据标为 `L0` 未定位且隐藏「跳至 PDF / 分栏对照」按钮；另 `related_ops.rs:1004-1008` 仅凭 `ocr_status == "done"` 判 `asset_status` 且 `1158-1164` 缺少 `degraded_reason`。 |
| **B2** | **零全库 RAM 扫描与消除 N+1/同步读盘** | 禁止全表 TF-IDF 词袋、`O(R×N)` 子串遍历、45 份 JSONL 同步读盘与 N+1 SQL | `[ ]` | `❌` **GAP-SEARCH-06 (a)(b) (P1)**：(a) `crates/paperforge-daemon/src/related_ops.rs:110-219`（`compute_title_abstract_lexical_scores`）每次请求全表读取 `papers` 全部 `title` + `abstract` 并在堆上构建全库 TF-IDF 词袋 `Vec<(String, HashMap<String, f64>)>`，直接违背零全库 RAM 扫描红线；(b) `related_ops.rs:748-817` 二次全表扫描 `papers`、在 `423-432` 做 `O(R×N)` 标题子串遍历、在 `801-817` 同步读盘最多 45 份 `blocks.jsonl`，且 `926-932` 循环执行 N+1 次 `load_paper_meta` SQL。（`GAP-SEARCH-06` (c) 分页上限 50 见 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)。） |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **缓存失效、焦点保持、节点提示与对比篮键一致** | `state-changed` 清理 `_relatedCache`、增量更新保持星图焦点、明示截断、`evidenceCollectKey` 一致 | `[ ]` | `✅` `DeepSearchSessionStore` 跨重挂载保持（`dashboard.ts:7256-7308`）；`✅` 星图节点带 `role="button"` / `aria-label` / `aria-pressed`（`related-papers.ts:571-575`）与错误重试态（`related-papers.ts:706-724`）。<br>`❌` **GAP-SEARCH-12 (对比篮部分, P1)**：`dashboard.ts:8611` 用 `session.removeCollected(hit.unitId)` 移除对比卡，当 `unitId` 为空时与 `paperforge/plugin/src/views/deep-search-session.ts:63-65` 回退键不匹配导致卡片**永久删不掉**（同理 `evidence-list.ts:775` 无法标记已收集）。（分页与研究记录取消见 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)。）<br>`❌` **GAP-SEARCH-14 / GAP-SEARCH-14b (P1)**：`dashboard.ts:9480-9489` 收到 `paperforge:state-changed` 时清理了 `_memoryCardCache` 和 `_companionAnnCache`，却**漏清 `_relatedCache`**，导致 OCR/向量完成后相关论文图谱永久陈旧；`related-papers.ts:692,750` 选中星图节点后 `container.empty()` 整块重建 DOM，导致键盘用户在 `<g tabindex="0">` 按回车/空格后焦点丢失；`353` 静默 `.slice(0, 8)` 隐藏第 9+ 篇节点无提示。 |
| **F2** | **防御式布局、无障碍与 L3 文案去黑话** | 窄栏对比网格零溢出、规范 `.pf-is-hidden`、按钮 `type="button"`、双语零硬编码、零算法黑话 | `[ ]` | `❌` **GAP-SEARCH-15 / GAP-SEARCH-15b (P2)**：`paperforge/plugin/styles.css:18166-18193` 中 `.pf-ev-compare-grid` 使用 `minmax(220px, 1fr)` 在窄侧栏（<240px）横向溢出且 `.pf-ev-compare-paper`/`.pf-ev-compare-title` 缺 `min-width: 0; overflow-wrap: anywhere`；`dashboard.ts:4127-4128` 使用内联 `style.display`、`dashboard.ts:660,785` 使用非规范 `.is-hidden`；`related-papers.ts:717,895,903,917` 漏写 `type="button"`；`dashboard.ts:8608` 硬编码 `title: "Remove"`；`evidence-list.ts:140` & `dashboard.ts:8855` 硬编码 `"(untitled)"`；`i18n.ts:176-177,1770-1771` 透出算法黑话 `"Hybrid centroid"` / `"BM25 fallback"` / `"语义质心融合"` / `"BM25 回退"`。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待 `GAP-SEARCH-05`/`06(a)(b)`/`12(对比篮)`/`14`/`14b`/`15`/`15b` 修复后复跑 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 待核验 `related` 与 `native.embed.relations` 扩展字段 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待补 `related` 桥接 `pdf_anchor` / `status` / `bridge_role` / `degraded_reason` 与无全表 TF-IDF 扫描单测 |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 待补对比篮空 `unitId` 删除、`_relatedCache` 失效、星图焦点保持与 L3 文案去黑话回归用例 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待补 `260px`/`320px`/`680px` × Light/Dark 对比抽屉零横向溢出与星图键盘 Enter 焦点保持断言 |

- **真机待确认项**：在真实库中完成 OCR/向量构建后核验相关论文星图自动刷新升级；点击桥接证据与对比卡片「跳至 PDF / 分栏对照」核验准确翻页并定位高亮。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 `PF-20261229-fs-search-related-evidence-citations` 拆出原子 RFC `FS-2026-006C` | 完整承接 `GAP-SEARCH-05`/`06(a)(b)`/`12(对比篮)`/`14`/`14b`/`15`/`15b`，双向互链 `XC-2026-002` 与 `FS-2026-006A` | 待补 Rust / Vitest / Chromium 回归门禁 | `pending-closure` |
