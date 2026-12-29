---
rfc_id: FS-2026-006B-spotlight-quick-switcher-and-citations
title: "悬浮球 Spotlight、Quick Switcher 与 [@ 引用补全插入闭环"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - XC-2026-001-layerstack-focus-lightbox
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-005-error-erp-honest-degradation
  - FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter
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
---

# [FS] 悬浮球 Spotlight、Quick Switcher 与 `[@` 引用补全插入闭环 活 RFC 与闭环设计文档

> **使用说明**：本 RFC 聚焦全库检索的三大高频轻量入口——悬浮球 Spotlight 与插入引用弹窗（`floating-orb.ts`）、Quick Switcher 三模快速切换器（`quick-switcher.ts`）、编辑器 `[@` 实时引用补全（`citation-suggest.ts`）以及底层全库快照数据源 `getSearchItems` / `nativeEmbedSearch`（T3）。
> 底层混合检索内核见 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)；`LayerStack`/焦点/IME、跨表面快照真源与 ERP 降级分别引用 [XC-2026-001-layerstack-focus-lightbox.md](XC-2026-001-layerstack-focus-lightbox.md)、[XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)、[XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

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
  - 前端（`paperforge/plugin/src/`）：`views/floating-orb.ts`（Spotlight & 插入引用弹窗）、`views/quick-switcher.ts`（`open` / `cite` / `command` 三模）、`views/citation-suggest.ts`（`[@` 补全）、`main.ts`（`getSearchItems` / `_baseSnapshotCache` / 引用桥接）、`client/paperforge-client.ts`（`nativeEmbedSearch` 错误透传）。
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
| `native.embed.search` (RPC) | `Deferred` + 槽位抢占 | 同 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md)（`paperforge-client.ts` **严禁吞错返 `null`**，需透传结构化错误对象或抛出） | `[x]` |

- **错误码 → ERP 恢复映射**（遵守 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)）：`BACKEND_UNAVAILABLE` / `TIMEOUT` / `EMBED_*` 均在 Spotlight `@`、Quick Switcher 与 `[@` 补全中保留查询词并展示可点击/可回车的「重试」项；`RETRIEVE_CANCELLED` 静默丢弃。
- **跨表面同步与三轴预算**（遵守 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) / `XC-2026-003`）：
  - 复用单一 `BaseTableSnapshotDto` 副本与按 `vault_state_seq` 懒建的可复用检索索引（禁止击键克隆整库）；5,000 篇库工作集增量 `<15 MB`、首帧本地过滤 `<16ms`；
  - 竞态守卫：`_morphReqSeq` / `_citeReqSeq`、`QuickSwitcher._closed`、`[@` 快照到达回调重触发。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **全库快照与错误透传客户端契约** | `getSearchItems` 零截断且对象稳定；`nativeEmbedSearch` 透传错误不返 `null` | `[ ]` | `❌` **GAP-SEARCH-07 (P0)**：`paperforge/plugin/src/main.ts:6670-6683`（`getSearchItems`）在过滤前把文献库硬截断为 `.slice(0, 200)` 且每次调用重新 `.map()` 构造新对象，导致 >200 篇库中 Spotlight 本地搜索漏掉第 201+ 篇、语义结果富化表 `byKey`（`floating-orb.ts:4600,4653`）缺失 citekey/notePath/作者年份，且 `floating-orb.ts:1056,4511`（`4506-4526`）的 `WeakMap` 缓存命中率为 0%！<br>`❌` **GAP-SEARCH-08 (客户端部分, P1)**：`paperforge/plugin/src/client/paperforge-client.ts:6244-6246`（`nativeEmbedSearch`）吞掉所有异常返回 `null`，导致 `floating-orb.ts:4576-4588` 错误捕获分支永不执行。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **Spotlight 融合、IME 与插入引用闭环** | 保留精确标题置顶+降级提示、错误重试、IME 守卫、自动聚焦与失败不关窗 | `[ ]` | `✅` `floating-orb.ts:1521-1565` 接入 `LayerStack` Esc 退栈与焦点归位；`✅` `floating-orb.ts:5818-5863`（`destroy`）完整清理定时器、监听与 `LayerStack`。<br>`❌` **GAP-SEARCH-08 (UI 部分, P1)**：`floating-orb.ts:4572-4658` Spotlight `@` 故障静默显空态无重试按钮，且库内模式 `4614-4658` 用异步语义命中整表覆盖本地精确标题匹配，引发选中项跳变且不展示降级标识。<br>`❌` **GAP-SEARCH-09 (P1)**：`floating-orb.ts:4447-4469`（Spotlight `input`）与 `5693-5697`（插入引用 `input`）**完全缺失 IME `composition` 守卫**，中文拼音输入每键触发 RPC；`5616-5719` 打开「插入引用」弹窗未调用 `input.focus()`；`5596-5614` 忽略 `insertCitation` 返回的 `false` 静默关窗。 |
| **F2** | **`[@` 补全与 Quick Switcher 闭环** | 多词过滤、冷启动刷新、空/错显式项、`compositioncancel`、FTS5 摘要补全、按键对齐、`onClose` 守卫 | `[ ]` | `✅` `citation-suggest.ts:209-240,490-507` 严守非正文区禁触发与自动吞并闭合 `]`；`✅` `quick-switcher.ts:22-97` 已对齐统一 6 态规范中文词表。<br>`❌` **GAP-SEARCH-10 (P1)**：`paperforge/plugin/src/views/citation-suggest.ts:396-418` 仅做整串 `includes(q)`，**多词查询（如 `[@Balint 2013`）全军覆没**；`343-382` 冷启动超 500ms 卡死在 `Loading…` 后快照到达不自动刷新；`283-306` 漏监听 `compositioncancel`；空库/无结果返回 `[]` 导致弹窗静默消失（违背 `CITE-006`）；错误行选中仅关闭不重试（覆盖范围 `343-428,474-486`）。<br>`❌` **GAP-SEARCH-11 / GAP-SEARCH-11b (P1)**：`paperforge/plugin/src/views/quick-switcher.ts:229-293,461-476` 仅扫内存行、无法检索摘要/FTS5（违背 `LIB-017`）；`426-460` 冷启动失败静默显空；`618-644` 中 `Ctrl/⌘↵` 未校验 `pdf_file_missing`、`Shift↵` 在 `open` 模式插入 `[[wikilink]]` 与底栏「复制引用」不符、无笔记无 PDF 回车静默无反馈；`415-435`（`415-476`）未重写 `onClose()` 守卫，弹窗已关闭后冷启动 `finally` 回调仍向已分离的 `inputEl` 派发 `input` 事件。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待 `GAP-SEARCH-07`/`08`/`09`/`10`/`11`/`11b` 修复后复跑 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 复用 [FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md) 全量路由核验 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待与 `FS-2026-006A` 联调复跑 |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 待补 Vitest：Spotlight >200 篇 + `WeakMap` 命中 + 错误重试 + IME、`[@` 多词/空态/冷启动刷新/`compositioncancel`、Quick Switcher FTS5 补全/失败重试/`onClose` |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待补 `1440px`/`680px` × Dark/Light 下 Spotlight、`[@`、Quick Switcher 与中文 IME 组合断言 |

- **真机待确认项**：在真实 Windows/macOS Obsidian + 1,000 篇文献库下使用原生中文拼音输入法测试 Spotlight 与 `[@` 补全：确认候选期间零抢键、上屏即命中、插入 `[@citekey]` 无多余 `]]`。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 拆分自总 Spec & 源码审计建档 | 从 `PF-20261229-fs-search-related-evidence-citations` 拆出原子 RFC `FS-2026-006B` | 完整承接 `GAP-SEARCH-07`/`08`/`09`/`10`/`11`/`11b`，双向互链 `XC-2026-001`、`XC-2026-002`、`XC-2026-005`、`FS-2026-006A` | 待补 Vitest 与 Chromium IME 回归门禁 | `pending-closure` |
