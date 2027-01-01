---
rfc_id: FS-2026-006C-related-papers-and-evidence-comparison
title: "相关论文时间轴星图、桥接证据与证据对比篮"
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
  - FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter
  - FS-2026-006B-spotlight-quick-switcher-and-citations
contracts:
  - "LIB-015"
  - "READ-009"
  - "READ-010"
  - "MEM-015"
  - "PERF-006"
---

# [FS] 相关论文时间轴星图、桥接证据与证据对比篮 活 RFC 与闭环设计文档

```yaml rfc-status
module: "混合检索与引用"
ceo_summary: "已通过 SCH-002 学术保真深审：桥接证据透出原文摘录类型/块 ID/溯源态与真实资产态，对比表导出诚实标注未定位与截断。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/deep_read_ops.rs"
  - "paperforge/plugin/src/views/dashboard.ts"
release_gates:
  cuj_e2e: ["CUJ-06"]
  perf_budget: "relations 计算走 Deferred 池；引用发现 Top-20 有界"
  upgrade_compat: "兼容无向量论文退化为 TF-IDF/元信息关联"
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

> **使用说明**：本 RFC 聚焦单篇相关论文发现（`related` CLI / `native.embed.relations` RPC、Hub-and-Spoke 时间轴 SVG 星图、桥接证据精确锚点）与证据对比篮/Markdown 对比表导出闭环（T3）。
> 跨表面缓存失效遵循 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)；检索主干与 `paperforge/plugin/src/views/evidence-list.ts` 归一化见 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - `related_ops.rs` 有界候选扫描（`MAX_TFIDF_CANDIDATES = 300`、`MAX_REF_FILES_SCANNED = 20`、`load_paper_meta_batch` 消除 N+1）、桥接证据输出真实 `pdf_anchor` + 规范 `bridge_role` + `status` 对象与 `summary.degraded_reason`；
  - Companion 监听 `paperforge:state-changed` 自动淘汰 `_relatedCache` 并刷新已展开星图；SVG 星图保留 `<g>` 键盘焦点并明示 >8 节点截断；证据对比篮贯通统一 `evidenceCollectKey(hit)`（`views/deep-search-session.ts`）、窄栏 `minmax(min(220px, 100%), 1fr)` 零溢出、清除 `Hybrid centroid`/`BM25` 算法黑话；自动化门禁：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**、Chromium UI chaos `4/4`、Preflight **12/12 PASS**、`lint:css` 全绿。
- **✅ Loop 2 源码深审发现与修复闭环（2 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/main.rs:141-265, 1138-1246`：`native.embed.relations` RPC 现已通过 `spawn_deferred_guarded` 迁入 `Deferred` 线程池，匹配 §2.3 非阻塞契约。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/related_ops.rs:1068-1080`：`discover_citations` 对 `bounded` 已按 `sem_map[k].max(lex_map[k])` 相关度降序排序后再取 Top-20（`.take(MAX_REF_FILES_SCANNED)`），大库不再漏检高相关入链。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ] 真机物理验收项`：在真实库中完成 OCR/向量构建后核验相关论文星图自动刷新升级；点击桥接证据与对比卡片「跳至 PDF / 分栏对照」核验准确翻页并定位高亮。
  - **有意不做（Non-Goals / 延后边界）**：桥接证据在缺块级 bbox 时降级至 `L2_page` 精准翻页（不强造伪框选）；不引入跨库/在线引文图谱 API（如 Semantic Scholar）。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **桥接证据无法定位与词表漂移**：`related_ops.rs` 硬编码 `pdf_anchor: null`、输出裸字符串 `status: "ready"`、`bridge_role` 为 `"background"`/`"context"` 与前端不匹配，导致每条桥接证据全标 `L0` 未定位且隐藏「跳至 PDF / 分栏对照」按钮；`asset_status` 仅凭 `ocr_status == "done"` 判定且缺 `degraded_reason`。
  2. **违背零全库 RAM 扫描红线**：每次打开相关论文，`related_ops.rs` 全表读取全库 `papers` 的标题+摘要在堆内存构建 TF-IDF 词袋、二次全表扫描、`O(R×N)` 标题子串遍历、同步读盘最多 45 份 `blocks.jsonl` 并做 N+1 次 `load_paper_meta` SQL。
  3. **星图缓存永陈旧、焦点丢失与静默截断**：`paperforge/plugin/src/views/dashboard.ts` 收到 `paperforge:state-changed` 时漏清 `_relatedCache`，OCR/向量完成后图谱永久停在旧的纯关键词态；点击星图节点整块 `container.empty()` 销毁键盘焦点；静默 `.slice(0, 8)` 隐藏第 9+ 篇节点无提示。
  4. **证据对比篮删不掉与窄栏溢出/黑话泄漏**：缺 `unitId` 的证据存入对比篮后移除键错位导致永久删不掉；`.pf-ev-compare-grid` 使用 `minmax(220px, 1fr)` 在窄侧栏（<240px）横向溢出；残留内联 `style.display`/`.is-hidden`、按钮缺 `type="button"`、硬编码 `Remove`/`(untitled)` 以及 `paperforge/plugin/src/i18n.ts` 泄露 `BM25`/`Hybrid centroid` 算法黑话。
- **端到端闭环体验目标**：1,000–5,000+ 篇大库下相关论文图谱 p95 `<120ms`/`<250ms`、零全库 RAM 扫描；桥接证据真实定位到页码与 `L3_exact` 框选（降级 `L2_page` 翻页）；状态变更自动淘汰陈旧图谱缓存；星图节点键盘切换不丢焦点；证据对比篮任意卡片可一键移除、窄栏零溢出、L3 文案零黑话。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`related_ops.rs`、`crates/paperforge-daemon/src/embed_bridge.rs`（`handle_relations`）、`crates/paperforge-daemon/src/main.rs`（`native.embed.relations`）。
  - 前端（`paperforge/plugin/src/`）：`views/related-papers.ts`、`views/deep-search-session.ts`、`views/evidence-list.ts`（对比篮收藏键匹配）、`views/dashboard.ts`（`_relatedCache` 失效、证据对比抽屉、非规范类清理）、`paperforge/plugin/src/i18n.ts`、`paperforge/plugin/styles.css`（`.pf-ev-compare-grid`）。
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

## 三、中环：前后端闭环实时落地台账（Stage 2 · Wave 2 实时同步）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **桥接证据精确锚点、规范 `status` 与词表对齐** | 真实 `pdf_anchor`、`status: { localization_tier }`、规范 `bridge_role`、准确 `asset_status` 与 `degraded_reason` | `[x]` | `✅` **GAP-SEARCH-05 (已闭合)**：`crates/paperforge-daemon/src/related_ops.rs` 对齐 `bridge_role`（`introduction`/`body`/`abstract`），输出真实 `pdf_anchor` 与 `status` 对象（`localization_tier`, `asset_status`），按磁盘 blocks 校验 `asset_status` 并补齐 `summary.degraded` / `degraded_reason`；前端 `paperforge/plugin/src/views/related-papers.ts:50-103,870-895,942-966` 与 `paperforge/plugin/src/views/dashboard.ts` 新增 `bridgePageOf` / `bridgeTierOf` 与 `background`/`context` 角色映射，暴露「跳至 PDF / 分栏对照」。回归：`wave2-search-companion-closed-loop.test.ts` + Rust 全量单测（325/325）。 |
| **B2** | **零全库 RAM 扫描与消除 N+1/同步读盘** | 有界 TF-IDF 候选与引用文件扫描、批量 SQL 消除 N+1 | `[x]` | `✅` **GAP-SEARCH-06 (a)(b) (已闭合)**：`crates/paperforge-daemon/src/related_ops.rs` 限定 `MAX_TFIDF_CANDIDATES = 300` 与 `MAX_REF_FILES_SCANNED = 20`，新增 `load_paper_meta_batch` 消除 N+1 `load_paper_meta` SQL。回归：Rust 全量单测（325/325 PASS）。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **缓存失效、焦点保持、节点提示与对比篮键一致** | `state-changed` 清理 `_relatedCache`、增量更新保持星图焦点、明示截断、`evidenceCollectKey` 一致 | `[x]` | `✅` `DeepSearchSessionStore` 跨重挂载保持与星图 ARIA 角色已就位。<br>`✅` **GAP-SEARCH-12 (对比篮部分，已闭合)**：导出统一 `evidenceCollectKey(hit)` 并贯通 `paperforge/plugin/src/views/deep-search-session.ts:61-88`、`paperforge/plugin/src/views/evidence-list.ts:77-81,851` 与 `paperforge/plugin/src/views/dashboard.ts:8933`，确保缺 `unitId` 条目可稳定移除。<br>`✅` **GAP-SEARCH-14 / GAP-SEARCH-14b (已闭合)**：`paperforge/plugin/src/views/dashboard.ts` 在 `paperforge:state-changed` 时清理 `_relatedCache` 并刷新已展开图谱；`paperforge/plugin/src/views/related-papers.ts:390-400` 补充 >8 节点溢出提示、`739-747,797-811` 保留 SVG `<g>` 键盘焦点。回归：`wave2-search-companion-closed-loop.test.ts`。 |
| **F2** | **防御式布局、无障碍与 L3 文案去黑话** | 窄栏对比网格零溢出、规范 `.pf-is-hidden`、按钮 `type="button"`、双语零硬编码、零算法黑话 | `[x]` | `✅` **GAP-SEARCH-15 / GAP-SEARCH-15b (已闭合)**：`paperforge/plugin/styles.css` 将 `.pf-ev-compare-grid` 改为 `repeat(auto-fit, minmax(min(220px, 100%), 1fr))` 并补全 `min-width: 0` / `overflow-x: clip` / `overflow-wrap: anywhere`；`paperforge/plugin/src/views/dashboard.ts` 统一 `.pf-is-hidden`；`paperforge/plugin/src/views/related-papers.ts:766,938,948,961` 补齐 `type="button"`；`paperforge/plugin/src/views/dashboard.ts` 改为本地化 `ev_action_remove` / `ev_untitled`；`paperforge/plugin/src/i18n.ts:171-173,180-181,1769-1771,1778-1779` 清除 `Hybrid centroid`/`BM25` 算法黑话。回归：`check_closed_loop_hygiene.py` + `npm run lint:css` + `wave2-search-companion-closed-loop.test.ts`。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生 & CSS 静态门禁 | `python3 -I scripts/check_closed_loop_hygiene.py && npm run lint:css` | `[x]` | PASS：`0 !important`、`i18n=0-jargon`、尾部 `.pf-is-hidden` |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | PASS：`87 CLI routes, 50 RPC ops, 2 job kinds — 100% registered.` |
| Rust 全量测试 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | PASS：`325/325` Rust 单测通过 |
| 插件构建、Typecheck、Vitest | `npm run build && npx tsc --noEmit && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[x]` | PASS：`1,467/1,467` Vitest 通过（含 `wave2-search-companion-closed-loop.test.ts`）；TS 0 错 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | PASS：`4/4` Chromium UI 混沌套件通过 |

- **真机待确认项**：
  - [ ] 在真实库中完成 OCR/向量构建后核验相关论文星图自动刷新升级；点击桥接证据与对比卡片「跳至 PDF / 分栏对照」核验准确翻页并定位高亮。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | Companion `_relatedReqSeq` 与 `state-changed` 自动清缓存已闭环；`main.rs:141-265, 1138-1246` 已将 `native.embed.relations` 迁至 `spawn_deferred_guarded` 异步分发。 |
| **2. 异常 / 坏数据 / 降级回退** | ✅ 已闭环 | 缺 `embed.db`/二进制时诚实降级 `bm25_metadata_fallback` 并附 `degraded_reason`（`related_ops.rs:1244-1265`）；损坏 JSONL 行静默跳过不崩溃；错误态自带 `type="button"` 重试。 |
| **3. Windows 平台专项风险** | ✅ 已闭环 | 纯路径拼接经 `Path::join`，无平台换行敏感解析；只读打开 `paperforge.db` 不触发写锁冲突。 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `MAX_TFIDF_CANDIDATES = 300`、`MAX_REF_FILES_SCANNED = 20` 与 `load_paper_meta_batch` 消除全库 RAM 扫描与 N+1；`related_ops.rs:1068-1080` 已按 `sem_map[k].max(lex_map[k])` 降序截断优先扫描高相关入链。 |
| **5. UX / CJK / IME / 键盘 / 诚实文案** | ✅ 已闭环 | CJK 双字 bigram 分词（`related_ops.rs:64-82`）、SVG `<g>` 焦点保持（`related-papers.ts:739-811`）、>8 节点提示、窄栏对比网格防溢出与 L3 零算法黑话。 |
| **6. 安全 / 边界 / 隐私隔离** | ✅ 已闭环 | SVG 节点全部经 `createElementNS` + `textContent` 构建无 `innerHTML` 注入；只读访问 `paperforge.db`/`embed.db`/`ocr` 目录。 |

### 学术保真 × UX 耦合契约

#### 1. 引用公理清单
| 公理 | 适用条款 | 本组件落位 |
| :--- | :--- | :--- |
| `SCH-002` | 证据链可溯源与反幻觉（`1` 原文摘录标识 / `2` 溯源五要素） | `related_ops.rs` 桥接证据与 `evidence-list.ts` Markdown 对比表导出 |
| `SCH-003` | 检索覆盖率与降级诚实表达 | `summary.degraded` / `degraded_reason` 退回关键词关联时诚实标示 |

#### 2. 证据 / 字段溯源矩阵
| 输出字段 / 表面 | `paper_id` | `page` | `block_id / rects` | `localization_tier` | `content_kind / provenance_status` | `author` |
| :--- | :-: | :-: | :-: | :-: | :-: | :-: |
| `related[].bridge_evidence[]`（CLI/RPC） | ✅ `paper_id` | ✅ `pdf_anchor.page` / `page_span` | ✅ `block_id` + `source_block_ids` | ✅ `status.localization_tier` | ✅ `verbatim_excerpt` / `indexed \| ungrounded` | 原文提取（无 AI 改写） |
| 证据对比篮 Markdown 表（UI 导出） | ✅ `[[note\|Author Year]]` | ✅ `p.N` 或未定位提示 | 经点击原卡回跳 | ✅ 缺页码区分 `L1_section` / `L0` | ✅ >260 字明示 `[已截断，请回看原文]` | 原文摘录 |

#### 3. 保真底线与不确定态诚实表达
| 不确定 / 降级态 | CLI / RPC 契约 | UI / 导出表格表达 |
| :--- | :--- | :--- |
| 缺块级 bbox，仅有页码 | `pdf_anchor.status = "page_only"`，`localization_tier = "L2_page"` | 显示「页码定位 · p.N」，不伪造框选矩形 |
| 缺页码但有章节路径 | `pdf_anchor = null`，`provenance_status = "ungrounded"`，`localization_tier = "L1_section"` | 对比表标注 `仅章节（待核页码）` / `section only (verify page)` |
| 完全无定位锚点 | `pdf_anchor = null`，`provenance_status = "ungrounded"`，`localization_tier = "L0"` | 对比表标注 `未定位（待核原文）` / `ungrounded (verify PDF)` |
| 摘录超 260 字导出 | 后端保留 480 字窗口 | 导出表尾部追加 `… [已截断，请回看原文]` / `… [clipped — verify source]` |
| `asset_status` 非 `ready` | `bridge_evidence[].status.asset_status` 实时继承计算结果（不再硬编码 `"ready"`） | 如实反映磁盘可用态 |

#### 4. 身份归一化与禁静默覆写表
| 场景 | 允许自动操作 | 禁止行为 |
| :--- | :--- | :--- |
| 引用边发现 | 按标准化 DOI 优先匹配入库文献 | 禁止仅靠模糊标题静默把无关文献标为 `verified` 引用 |
| 候选超 `MAX_REF_FILES_SCANNED` | 按 `sem_map.max(lex_map)` 相关度降序扫描 Top-20 | 禁止字典序静默截断高相关候选 |
| `embed.db` 不可用 | 退回 `bm25_metadata_fallback` 并附 `degraded_reason` | 禁止无向量时仍展示「语义关联」徽标 |

#### 5. 黄金论文样本手检演练 & L1 夹具锚点
| 样本场景 | 预期检查值 | 对应 L1 黄金测试 |
| :--- | :--- | :--- |
| 桥接证据带 `page_span=[4]`、`block_span=["b_0042"]` | `content_kind=="verbatim_excerpt"`、`block_id=="b_0042"`、`provenance_status=="indexed"`、`pdf_anchor.page==4`、`status.asset_status` 与磁盘一致 | `related_ops::tests::test_sch002_related_bridge_evidence_preserves_provenance_and_verbatim_kind` |
| 对比表含 `L1_section` 缺页码、`L0_unresolved` 与 280 字摘录 | 双语导出分别包含「仅章节（待核页码）」/「未定位（待核原文）」/「… [已截断，请回看原文]」及对应英文 | `tests/scholarly-fidelity-pilot.test.ts`（SCH-002 Batch 2） |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 2026-12-29 Wave 1 审计归档快照 拆出原子 RFC `FS-2026-006C` | 完整承接 `GAP-SEARCH-05`/`06(a)(b)`/`12(对比篮)`/`14`/`14b`/`15`/`15b`，双向互链 `XC-2026-002` 与 `FS-2026-006A` | 待补 Rust / Vitest / Chromium 回归门禁 | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环修复与验证 | 闭合 `GAP-SEARCH-05`/`06(a)(b)`/`12(对比篮)`/`14`/`14b`/`15`/`15b` | 覆盖 `related_ops.rs`、`paperforge/plugin/src/views/related-papers.ts`、`paperforge/plugin/src/views/deep-search-session.ts`、`paperforge/plugin/src/views/evidence-list.ts`、`paperforge/plugin/src/views/dashboard.ts`、`paperforge/plugin/src/i18n.ts`、`paperforge/plugin/styles.css`；`status` 推进至 `verifying`，保留真实库 OCR/跳转复核项 `[ ]` | `325/325` Rust、`1,467/1,467` Vitest（含 `wave2-search-companion-closed-loop.test.ts`）、`4/4` Chromium UI chaos、`87 CLI / 50 RPC / 2 job` IPC 门禁 PASS | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与盲区建档 | 逐行核查 `related_ops.rs`/`main.rs`/`related-papers.ts` 调度与排序边界 | 新增 `## 0` 闭环总览与 6 维审查清单；修正 `views/deep-search-session.ts` 路径；定位 `main.rs:1138-1141` 同步阻塞与 `related_ops.rs:1077-1083` 字典序截断 | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 `native.embed.relations` 同步阻塞与 `discover_citations` 字典序截断 2 项 P1 盲区 | `main.rs:141-265,1138-1246` 迁至 `Deferred`；`related_ops.rs:1068-1080` 按 `sem_map[k].max(lex_map[k])` 降序扫描并补单测 | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** + IPC **87 CLI / 58 RPC / 2 job** 全绿 | `working-tree` |
| 2026-12-30 | `v1.4-sch002-batch2` | 学术保真 `SCH-002` 深审闭环 | 桥接证据补齐 `content_kind`/`block_id`/`provenance_status` 并同步真实 `asset_status`，对比表导出诚实标注缺页码与截断 | `related_ops.rs` + `views/evidence-list.ts`；回填 5 表耦合契约并升 `rigor.domain: done` | 新增 Rust + Vitest 黄金测试并全套门禁复核通过 | `working-tree` |
