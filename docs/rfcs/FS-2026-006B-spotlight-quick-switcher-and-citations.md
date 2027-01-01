---
rfc_id: FS-2026-006B-spotlight-quick-switcher-and-citations
title: "悬浮球 Spotlight、Quick Switcher 与 [@ 引用补全插入闭环"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "22bea4ea"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
  - FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter
  - FS-2026-006C-related-papers-and-evidence-comparison
contracts:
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
  - "LIB-013"
  - "CITE-005"
  - "UI-011"
  - "UI-012"
  - "UI-013"
---

# [FS] 悬浮球 Spotlight、Quick Switcher 与 `[@` 引用补全插入闭环 活 RFC 与闭环设计文档

```yaml rfc-status
module: "混合检索与引用"
ceo_summary: "已通过 SCH-004 审查：支持变音折叠匹配、CJK 多词与同年 a/b 无损保真，并新增重复引用键冲突徽标与 #zotero_key 区分。"
stage: ci_green
owned_paths:
  - "paperforge/plugin/src/views/quick-switcher.ts"
  - "paperforge/plugin/src/views/citation-suggest.ts"
  - "paperforge/plugin/src/views/floating-orb.ts"
release_gates:
  cuj_e2e: ["CUJ-06"]
  perf_budget: "空库 [@ 补全零 IPC 风暴；拼音 IME 零抢键"
  upgrade_compat: "兼容既有 bibkey/wikilink 双格式插入"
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

> **使用说明**：本 RFC 聚焦全库检索的三大高频轻量入口——悬浮球 Spotlight 与插入引用弹窗（`paperforge/plugin/src/views/floating-orb.ts`）、Quick Switcher 三模快速切换器（`paperforge/plugin/src/views/quick-switcher.ts`）、编辑器 `[@` 实时引用补全（`paperforge/plugin/src/views/citation-suggest.ts`）以及底层全库快照数据源 `getSearchItems` / `nativeEmbedSearch`（T3）。
> 底层混合检索内核见 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)；`LayerStack`/焦点/IME、跨表面快照真源与 ERP 降级分别引用 [XC-2026-001-layerstack-focus-lightbox.md](XC-2026-001-layerstack-focus-lightbox.md)、[XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)、[XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - `getSearchItems()` 取消 200 篇硬截断并按 `_baseSnapshotCache` 记忆化稳定对象恢复 `WeakMap` 命中；`nativeEmbedSearch()` 向上透传错误不再吞为 `null`；
  - Spotlight 保留精确标题置顶 + 按 `key` 去重融合异步语义命中 + 降级徽标 + 错误重试；Spotlight 与插入引用弹窗补齐 IME 守卫、自动聚焦输入框及插入失败不关窗；
  - `[@` 补全支持非正文区禁触发、多词过滤、>500ms 冷启动自动重触发、显式空/错行与闭合 `]` 吞并；Quick Switcher 补齐 `_closed` 守卫、摘要匹配、6 态词表、`Ctrl↵` 尊重 `pdf_file_missing` 与 `Shift↵` 对齐复制 `[@citekey]`；自动化门禁：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**、Chromium UI chaos `4/4`、Preflight **12/12 PASS** 全绿。
- **✅ Loop 2 源码深审发现与修复闭环（2 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `paperforge/plugin/src/views/citation-suggest.ts:314, 455`：`getSuggestions` 已改判 `!this._snapshot()` 而非 `rows.length === 0`，根除已同步空库下每次键入触发 `refreshBaseSnapshot()` 的 IPC 风暴。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `paperforge/plugin/src/views/quick-switcher.ts:154-198, 540-550, 600-620, 726-750`：已在 `selectSuggestion` 拦截 `error`/`loading`/`empty` 项阻止 `SuggestModal` 回车关窗（回车原地重试可见结果），并显式分治 `empty_vault` 与 `no_match`。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ] 真机物理验收项`：在真实 Windows/macOS Obsidian + 1,000 篇库下用原生中文拼音 IME 实测 Spotlight 与 `[@` 补全，确认候选期间零抢键、上屏即命中、插入 `[@citekey]` 无多余 `]]`。
  - **有意不做（Non-Goals / 延后边界）**：Quick Switcher 保持纯内存亚毫秒匹配（已覆及 `abstract` 字段），不额外发起远程 FTS5 阻塞打字；底层混合检索引擎归属 `FS-2026-006A`，星图/对比篮归属 `FS-2026-006C`。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **200 篇硬截断与缓存失效**：`getSearchItems()` 过滤前硬截断 `.slice(0, 200)` 且每次重建新对象，>200 篇库 Spotlight 漏掉第 201+ 篇、语义结果富化表 `byKey` 缺 citekey/notePath/作者年份，`WeakMap` 缓存命中率为 0%。
  2. **静默吞错与整表覆盖**：`nativeEmbedSearch` 吞掉异常返回 `null` 致 Spotlight `@` 错误重试分支成死代码；库内模式异步语义结果整表覆盖本地精确标题匹配，引发跳变且不显降级标识。
  3. **中文 IME、多词匹配与焦点缺失**：Spotlight 与插入引用 `input` 缺 IME `composition` 守卫；插入引用弹窗打开不自动聚焦输入框且忽略 `insertCitation` 失败静默关窗；`[@` 仅做整串 `includes` 不支持多词（如 `[@Balint 2013`）、冷启动超 500ms 卡死 `Loading…`、漏监听 `compositioncancel`、空库/无结果静默消失、错误行无法重试。
  4. **Quick Switcher 契约漂移与泄漏**：仅扫内存行不支持摘要/FTS5 补全、冷启动失败静默显空、无 `onClose()` 守卫仍向分离 DOM 派发 `input`、`Ctrl/⌘↵` 漏判 `pdf_file_missing`、`Shift↵` 语义与底栏提示冲突、无资产条目回车无反馈。
- **端到端闭环体验目标**：5,000+ 篇大库下 Spotlight / Quick Switcher / `[@` 首帧 `<16ms` 无截断；全程尊重中文 IME、多词组合与焦点归位；空态/降级/错误均诚实呈现并带重试；插入 `[@citekey]` 原子可靠且无多余 `]]`。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端契约联动）**：
  - 前端（`paperforge/plugin/src/`）：`paperforge/plugin/src/views/floating-orb.ts`（Spotlight & 插入引用弹窗）、`views/quick-switcher.ts`（`open` / `cite` / `command` 三模）、`views/citation-suggest.ts`（`[@` 补全）、`paperforge/plugin/src/main.ts`（`getSearchItems` / `_baseSnapshotCache` / 引用桥接）、`client/paperforge-client.ts`（`nativeEmbedSearch` 错误透传）。
  - 后端依赖：复用 `search` / `native.embed.search` / `memory-card base-snapshot`（协议与内核归属 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)）。
- **Non-Goals**：Companion 证据抽屉/混合检索后端内核归属 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)；相关论文星图与证据对比篮归属 [FS-2026-006C-related-papers-and-evidence-comparison.md](FS-2026-006C-related-papers-and-evidence-comparison.md)。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-001-layerstack-focus-lightbox.md](XC-2026-001-layerstack-focus-lightbox.md)：`LayerStack` Esc 退栈、中文 IME 组合守卫与焦点自动落位/归位；
  - [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)：复用单一 `_baseSnapshotCache` + 6 态规范词表 + `vault_state_seq` 指纹缓存；
  - [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)：诚实降级徽标、空态分治与错误重试行。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- **悬浮球 Spotlight & 插入引用**：点击悬浮球/全局快捷键 → `LayerStack` 入栈 → 读取全库 `_baseSnapshotCache`（无 200 篇截断，按 `vault_state_seq` 懒建索引使 `WeakMap` 命中）→ 输入时走完整 IME 守卫 → 库内模式保留精确标题置顶并与异步语义命中按 `key` 去重融合（诚实显示降级徽标），`@` 深度态失败必显行内错误 +「重试」；「插入引用」打开自动聚焦输入框，支持 `[@key]` / `[[Note]]` 切换并明确回执「已插入 / 已复制 / 失败」（失败不静默关窗）。
- **Quick Switcher (`open`/`cite`/`command`)**：命令面板触发 → 内存匹配全库 + 无命中/短词防抖异步 FTS5 摘要补全 → 区分 4 类空态与冷启动失败（带重试）→ `Ctrl/⌘↵` 校验 `!pdf_file_missing`、`Shift↵` 与底栏提示 100% 对齐（复制 `[@citekey]`）、无资产回车明确提示 → `onClose()` 置 `_closed = true` 停止异步派发。
- **`[@` 编辑器引用补全**：正文键入 `[@`（`isInNonProseContext` 严禁 frontmatter/代码块/行内代码/数学公式）→ 支持空格多词组合过滤（`[@Balint 2013`）→ 完整监听 `compositionstart`/`end`/`cancel` → 冷启动快照就绪后自动刷新补全列表不卡死 `Loading…` → 空库/无结果/错误均显式渲染（错误行支持回车/点击重试）→ 吞并自动闭合 `]` 输出 `[@citekey]`。

### 2.2 前后端唯一共享状态机（SSOT）
| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `idle_prompt` | 弹窗刚开且输入为空 | 展示最近/全部候选或提示词 | 输入查询、切换模式 | `local_instant` / `loading_async` |
| `local_instant` | 全库 `_baseSnapshotCache` 命中（`<16ms`） | 列表 + 6 态规范词表 | 回车打开/插入、继续输入 | `hybrid_merged` / `done` |
| `loading_async` | FTS5 摘要补全 / `native.embed.search` / 冷启动拉取在飞 | `检索中…` / `正在加载文献库…` | 改词取消、按 `Esc` 退栈 | `hybrid_merged` / `fts_only_fallback` / `empty_*` / `error` |
| `hybrid_merged` | 异步语义命中按 `key` 去重融合（不覆盖精确标题） | `语义+关键词` / `已就绪` | 打开 PDF/笔记、插入/复制引用 | `done` |
| `fts_only_fallback` | `mode_effective === "fts_fallback"` / `bm25` / `degraded=true` | `关键词检索（未启用语义）` | 正常选取或前往设置 | `done` |
| `empty_no_match` / `empty_vault_not_synced` | 确实无匹配或全库 0 篇（禁止弹窗静默消失） | `未找到匹配结果` / `文献库为空` | 修改关键词 / 同步文献库 | `idle_prompt` / `loading_async` |
| `error` | `nativeEmbedSearch` / 冷启动快照失败 | 问题 + 原因（不吞错） | 「重试」（保留输入词） | `loading_async` |

### 2.3 跨端 IPC / RPC 路由与错误码契约
| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `memory-card base-snapshot` (CLI) | `Immediate` | `["memory-card", "base-snapshot", "--json"]` → `{ ok, data: { vault_state_seq, rows: Record<zotero_key, BasePaperRowDto> } }` | `[x]` |
| `search` (CLI) | `Immediate` / 有界 FTS5 | 同 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)（用于 Quick Switcher 摘要补全） | `[x]` |
| `native.embed.search` (RPC) | `Deferred` + 槽位抢占 | 同 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)（`paperforge/plugin/src/client/paperforge-client.ts` **严禁吞错返 `null`**，需透传结构化错误对象或抛出） | `[x]` |

- **错误码 → ERP 恢复映射**（遵守 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)）：`BACKEND_UNAVAILABLE` / `TIMEOUT` / `EMBED_*` 均在 Spotlight `@`、Quick Switcher 与 `[@` 补全中保留查询词并展示可点击/可回车的「重试」项；`RETRIEVE_CANCELLED` 静默丢弃。
- **跨表面同步与三轴预算**（遵守 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) / `XC-2026-003`）：
  - 复用单一 `BaseTableSnapshotDto` 副本与按 `vault_state_seq` 懒建的可复用检索索引（禁止击键克隆整库）；5,000 篇库工作集增量 `<15 MB`、首帧本地过滤 `<16ms`；
  - 竞态守卫：`_morphReqSeq` / `_citeReqSeq`、`QuickSwitcher._closed`、`[@` 快照到达回调重触发。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · Wave 2 实时同步）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **全库快照与错误透传客户端契约** | `getSearchItems` 零截断且对象稳定；`nativeEmbedSearch` 透传错误不返 `null` | `[x]` | `✅` **GAP-SEARCH-07 (已闭合)**：`paperforge/plugin/src/main.ts` 移除 `getSearchItems()` 的 `.slice(0, 200)` 硬截断，并按 `_baseSnapshotCache` 引用与 `seq` 记忆化稳定对象，恢复 `WeakMap` 命中率。<br>`✅` **GAP-SEARCH-08 (客户端部分，已闭合)**：`paperforge/plugin/src/client/paperforge-client.ts` `nativeEmbedSearch()` 向上透传传输/RPC 异常而非吞成 `null`（`retrieve()` 内部捕获以回退 CLI）。回归：`wave2-client-services-closed-loop.test.ts` + `wave2-search-companion-closed-loop.test.ts`。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **Spotlight 融合、IME 与插入引用闭环** | 保留精确标题置顶+降级提示、错误重试、IME 守卫、自动聚焦与失败不关窗 | `[x]` | `✅` `paperforge/plugin/src/views/floating-orb.ts:1521-1565` `LayerStack` Esc 退栈与 `destroy` 清理已闭合。<br>`✅` **GAP-SEARCH-08 (UI 部分，已闭合)**：`paperforge/plugin/src/views/floating-orb.ts:4601-4695,4830-4840` 在 Spotlight 深度模式显式呈现抛出/结构化 `{ ok: false }` 错误与 Retry CTA，库内模式保留精确标题匹配并与异步 chunk 命中按 `key` 去重融合且显降级提示。<br>`✅` **GAP-SEARCH-09 (已闭合)**：`paperforge/plugin/src/views/floating-orb.ts:1056,1068,4215,4449-4489,5786-5815` 为 Spotlight 与插入引用输入补齐 `compositionstart`/`end`/`cancel` 与 `_morphComposing`/`_citeComposing` 守卫；打开插入引用自动聚焦输入框（`5810-5814`）；`insertCitation` 返回 `false` 时保持弹窗并显示行内警报（`5696-5711`）。回归：`wave2-search-companion-closed-loop.test.ts`。 |
| **F2** | **`[@` 补全与 Quick Switcher 闭环** | 多词过滤、冷启动刷新、空/错显式项、`compositioncancel`、摘要检索、按键对齐、`onClose` 守卫 | `[x]` | `✅` `paperforge/plugin/src/views/citation-suggest.ts` 非正文区禁触发与自动吞并闭合 `]` 及 `paperforge/plugin/src/views/quick-switcher.ts` 6 态词表已就位。<br>`✅` **GAP-SEARCH-10 (已闭合)**：`paperforge/plugin/src/views/citation-suggest.ts:19-21,112-151,341-487,511-521` 新增 `CITATION_EMPTY_KEY` / `citationEmptyRow` 空库与 0 匹配显式提示、`compositioncancel` 监听、多词过滤（如 `[@Balint 2013`）、>500ms 冷启动自动重触发与可点击/回车 `CITATION_ERROR_KEY` 重试。<br>`✅` **GAP-SEARCH-11 / GAP-SEARCH-11b (已闭合)**：`paperforge/plugin/src/views/quick-switcher.ts:149-182,263-291,388,439-484,509-534,681-754` 新增 `QuickSwitcherErrorItem` 冷启动失败重试、`_closed` `onClose()` 守卫、`abstract` 摘要匹配、`Ctrl↵` 尊重 `pdf_file_missing` 与无资产提示、`Shift↵` 对齐底栏复制 `[@citekey]`。回归：`wave2-search-companion-closed-loop.test.ts`。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生检查 | `python3 -I scripts/check_closed_loop_hygiene.py` | `[x]` | PASS：CSS/i18n 闭环卫生通过 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | PASS：`87 CLI routes, 50 RPC ops, 2 job kinds — 100% registered.` |
| Rust 全量测试 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | PASS：`325/325` Rust 单测通过 |
| 插件构建、Typecheck、Vitest | `npm run build && npx tsc --noEmit && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[x]` | PASS：`1,467/1,467` Vitest 通过（含 `wave2-search-companion-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`）；TS 0 错 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | PASS：`4/4` Chromium UI 混沌套件通过 |

- **真机待确认项**：
  - [ ] 在真实 Windows/macOS Obsidian + 1,000 篇文献库下使用原生中文拼音输入法测试 Spotlight 与 `[@` 补全：确认候选期间零抢键、上屏即命中、插入 `[@citekey]` 无多余 `]]`。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | Spotlight `_morphReqSeq`（`floating-orb.ts:4552`）与 Quick Switcher `_closed`（`quick-switcher.ts:448`）已闭环；`citation-suggest.ts:314, 455` 已改判 `!this._snapshot()` 根除空库击键 IPC 风暴。 |
| **2. 异常 / 坏数据 / 降级回退** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | Spotlight `@` 与库内模式诚实透传错误与降级提示；`quick-switcher.ts:154-198, 540-550, 600-620, 726-750` 已拦截 `error`/`loading`/`empty` 项回车保活原地重试并显式分治 `empty_vault` 与 `no_match`。 |
| **3. Windows 平台专项风险** | ✅ 已闭环 | 路径文件名提取兼容 `\` 与 `/`（`quick-switcher.ts:323`），`[@` 非正文区判定兼容 `\r\n` 行尾（`citation-suggest.ts:154`）。 |
| **4. 规模 / 内存 / 性能边界** | ✅ 已闭环 | `getSearchItems()` 移除 200 篇硬截断并稳定引用恢复 `WeakMap` 命中；Spotlight/Quick Switcher/`[@` 候选列表分别硬限 8 / 40 / 15 条避免大 DOM 抖动。 |
| **5. UX / CJK / IME / 键盘 / 诚实文案** | 🧪 待真机验 | 代码层已完备覆盖 `compositionstart`/`end`/`cancel`、`keyCode === 229`、`LayerStack` Esc 退栈与 CJK 单字高亮；原生中文拼音 IME 行为需真机物理验收。 |
| **6. 安全 / 边界 / 隐私隔离** | ✅ 已闭环 | 所有高亮片段均通过 `document.createTextNode` + `<mark>` DOM API 构造零 `innerHTML`（`quick-switcher.ts:189-216`、`citation-suggest.ts:24-60`）；`isInNonProseContext` 严禁在 frontmatter/代码块/数学公式内误插引用。 |

### 学术保真 × UX 耦合契约

#### 1. 引用公理清单
| 公理 | 适用条款 | 本组件落位 |
| :--- | :--- | :--- |
| `SCH-004` | `4` 引用键可逆保真（CJK / 变音符号 / 同年 `2024a/b`） | `citation-suggest.ts` `foldDiacritics` 匹配与 `quick-switcher.ts` `citationKeyOf` |
| `SCHOLARLY-FIDELITY-CORE §三` | 铁律 3：确定性身份与引用键禁用概率模型，冲突显式告警 | 重复 `citation_key` 渲染 `cite-key-duplicate-badge` 并附 `#zotero_key` 区分 |

#### 2. 证据 / 字段溯源矩阵
| 输出字段 / 表面 | 键保真规则 | 变音/CJK 检索 | 冲突/异常防御 |
| :--- | :--- | :--- | :--- |
| `citationKeyOf(row)` / `formatCitationToken(row)` | 原样保留 CJK、变音与 `2024a/b` 后缀 | 支持 NFD 去变音折叠匹配（`muller`→`Müller`）与 CJK 多词组合 | 剔除残留 `[`/`]`/`\r`/`\n` 防破坏 `[@key]` 语法 |
| `PaperForgeCitationSuggest.renderSuggestion` | 快照记忆化统计重复引用键 | 忽略大小写与变音碰撞计数 | 撞键 ≥2 篇时显示「重复键 · 共 N 篇」并附 `#zotero_key` |

#### 3. 保真底线与不确定态诚实表达
| 不确定 / 边界态 | 行为 |
| :--- | :--- |
| 同年同作者多篇（`lin2024a`/`lin2024b`） | 精确键 `lin2024b` 获最高分 `100` 置顶，避免误插错篇 |
| 不同论文撞同一 `citation_key` | 下拉列表显式展示 `role="status"` 警告徽标并在元信息附加 `#zotero_key` |
| 无匹配或空库 | 显式渲染 `CITATION_EMPTY_KEY` 分治提示，不静默消失 |

#### 4. 身份归一化与禁静默覆写表
| 场景 | 允许自动操作 | 禁止行为 |
| :--- | :--- | :--- |
| ASCII 输入检索变音作者 | 仅在匹配评分时做 NFD 折叠，保留原始 `citation_key` 输出 | 禁止篡改或丢弃 `citation_key` 中的 CJK 或 `a/b` 后缀；禁止用概率模型猜引用键 |

#### 5. 黄金论文样本手检演练 & L1 夹具锚点
| 样本场景 | 预期检查值 | 对应 L1 黄金测试 |
| :--- | :--- | :--- |
| `Müller`/`García` + `lin2024a`/`lin2024b` + 含尾 `]` 的 `张2024a]` | `muller` 命中 `M1`、`garcia` 命中 `G1`、`lin2024b` 置顶 `L2`、`林 2024` 命中两篇、`formatCitationToken` 产出 `[@张2024a]` | `tests/scholarly-fidelity-pilot.test.ts`（SCH-004 Batch 3） |
| 两篇不同文献同用 `lin2024` + 唯一键 `lin2024a` | 撞键条目渲染 `cite-key-duplicate-badge`（含 `2`）与 `#D1`；唯一条目无徽标 | `tests/scholarly-fidelity-pilot.test.ts`（duplicate citation key badge） |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 2026-12-29 Wave 1 审计归档快照 拆出原子 RFC `FS-2026-006B` | 完整承接 `GAP-SEARCH-07`/`08`/`09`/`10`/`11`/`11b`，双向互链 `XC-2026-001`、`XC-2026-002`、`XC-2026-005`、`FS-2026-006A` | 待补 Vitest 与 Chromium IME 回归门禁 | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环修复与验证 | 闭合 `GAP-SEARCH-07`/`08`/`09`/`10`/`11`/`11b` | 覆盖 `paperforge/plugin/src/main.ts`、`paperforge/plugin/src/client/paperforge-client.ts`、`paperforge/plugin/src/views/floating-orb.ts`、`paperforge/plugin/src/views/citation-suggest.ts`、`paperforge/plugin/src/views/quick-switcher.ts`；`status` 推进至 `verifying`，保留原生中文 IME 真机项 `[ ]` | `325/325` Rust、`1,467/1,467` Vitest（含 `wave2-search-companion-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`）、`4/4` Chromium UI chaos、`87 CLI / 50 RPC / 2 job` IPC 门禁 PASS | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与盲区建档 | 逐行核查 `citation-suggest.ts`/`quick-switcher.ts`/`floating-orb.ts` 边界条件 | 新增 `## 0` 闭环总览与 6 维审查清单；定位 `citation-suggest.ts:402-409` 空库击键 IPC 风暴与 `quick-switcher.ts:471-475,681-686` 错误项回车关窗/空态未分治 | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭空库 `[@` IPC 风暴与 Quick Switcher 错误项回车关窗/空态分治 2 项 P1 盲区 | `citation-suggest.ts:314,455` + `quick-switcher.ts:154-198,540-550,600-620,726-750` 落地修复并补单测 | Vitest **112 文件 / 1,471**（含 `tests/loop2-ts-closer.test.ts`）+ Rust Daemon **336/336** + Preflight **12/12** 全绿 | `working-tree` |
| 2026-12-30 | `v1.4-sch004-batch3` | 学术保真 `SCH-004` 深审闭环 | `citation-suggest.ts` 支持 NFD 变音折叠匹配，`citationKeyOf` 防括弧/换行污染并保真 CJK 与 `2024a/b` 后缀 | `citation-suggest.ts` + `quick-switcher.ts`；回填 5 表耦合契约并升 `rigor.domain: done` | 新增 Vitest 黄金测试并全套门禁复核通过 | `working-tree` |
| 2026-12-30 | `v1.5-citekey-dup-guard` | 防误判规范落地 & 重复键冲突提示 | 在 `[@` 下拉补全中显式标记不同论文撞用的重复 `citation_key` 并附加 `#zotero_key` 区分 | `citation-suggest.ts` + `styles.css`；无 `!important` | 新增重复引用键冲突徽标 Vitest 单测 | `working-tree` |
