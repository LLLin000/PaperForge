---
rfc_id: FS-2026-001B-five-surface-status-and-activity-queue
title: "五表面索引状态单一真源、词表与活动队列进度收敛"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "229b67f9"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
  - FS-2026-001A-ocr-execution-and-auto-embed
contracts:
  - "PBC-SINGLE-STATUS-TRUTH"
  - "LIB-011"
  - "UI-007"
  - "UI-008"
  - "OCR-013"
  - "OCR-014"
---

# [FS] 五表面索引状态单一真源、词表与活动队列进度收敛 活 RFC 与闭环设计文档

```yaml rfc-status
module: "OCR 与向量索引"
ceo_summary: "五表面状态词表、统一派生与活动队列已闭环（Loop 2 消除冷缓存 SHA 阻塞）；待批量取消重启一致性真机抽检。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/brief.rs"
  - "crates/paperforge-daemon/src/board_ops.rs"
  - "paperforge/plugin/src/views/activity-popover.ts"
  - "paperforge/plugin/src/views/floating-orb.ts"
release_gates:
  cuj_e2e: ["CUJ-05"]
  perf_budget: "全库状态汇总禁冷缓存全量 SHA-256 阻塞（< 300ms）"
  upgrade_compat: "兼容五表面既有 6 态枚举与空队列显示"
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

> **文档角色**：PaperForge 后端 `crates/paperforge-daemon/src/brief.rs` 权威状态派生对齐与前端 5 大表面（Base 表格/卡片/筛选、Companion、悬浮球与活动队列抽屉、Quick Switcher、OCR 诊断弹窗与 PDF 阅读器）共享单一词表与任务进度的原子活 RFC（拆分自 2026-12-29 Wave 1 审计归档快照）。
> **分工边界**：OCR 执行、自动建向量去重与取消机制归属 [FS-2026-001A-ocr-execution-and-auto-embed.md](FS-2026-001A-ocr-execution-and-auto-embed.md)；全局 6 态总线与 ERP 降级标准引用 `XC-2026-002` 与 `XC-2026-005`。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 后端权威状态派生统一（`GAP-OCR-09`）：`derive_authoritative_status_for_paper` 接入 `query_paper_brief`、`build_agent_brief` 与 `query_library_filtered`（`brief.rs:388-585, 838-885, 1412-1515`），与 `board_ops.rs` 100% 同源。
  - 五表面统一词表与活动队列收敛（`GAP-OCR-10`～`GAP-OCR-14b`）：唯一 `formatCanonicalIndexStatusLabel`（`paper-interactions.ts:138-165`）、`paintFill` 消费真实 `progressPct` 与行内取消 CTA（`activity-popover.ts:159-175, 513-620`）、`getActiveBackgroundTasks` 任务去重与 `isOcrRunningForKey` 全阶段覆盖（`main.ts:5024-5160, 5324-5370`）、断线重连对账与零黑话 L3 文案。
  - 自动化验证：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**（含 `spec1-ocr-embed-closed-loop.test.ts`、`activity-popover.test.ts`、`paperforge-base-view.test.ts`）、Chromium UI Chaos `4/4`、`preflight.py` **12/12 PASS**、IPC **87 CLI / 58 RPC / 2 job**。
- **✅ Loop 2 源码深审发现与修复闭环（1 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 大库冷缓存下 `build_agent_brief` 全库 `index_counts` 关闭同步全库 SHA-256 哈希**（`crates/paperforge-daemon/src/brief.rs:866-878, 1684-1706`）：全库聚合循环已切换为 `check_pdf_sha256 = false`（仅单篇 `query_paper_brief` 保留 `true`），彻底消除 2,000+ 篇冷缓存库阻塞 `Immediate` 主 RPC 线程数十秒的风险。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：
    - `[ ]` 在真实 Windows Obsidian（`2.1.14`）执行批量索引/取消/重启后，核对 Base 表格与卡片、Companion、悬浮球、活动队列抽屉、Quick Switcher、诊断弹窗五表面终态 100% 一致，窄视口与中/英文切换无截断。
  - **有意不做（Non-Goals / 延后边界）**：
    - 不在本 RFC 定义 OCR/Embed 子进程调度与 `--cancel-stdin`（归 `FS-2026-001A`）；活动队列按服务槽位（`sync`/`ocr`/`embed`）各展示 1 条主活跃任务（由 `getActiveBackgroundTasks` 显式合并去重，不平铺同类并发子行）。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**（源自 `b6cc5188` 生产源码审计 `GAP-OCR-09`～`GAP-OCR-14b`）：
  1. `crates/paperforge-daemon/src/brief.rs` 与 `crates/paperforge-daemon/src/board_ops.rs` / `crates/paperforge-daemon/src/query_ops.rs` 对 `validity` 与 `pdf_file_missing` 的派生口径不一致，导致不同表面同时给出「已索引」与「待修复」。
  2. 活动队列进度条忽略真实 `progressPct`，长期卡在 `0%`；且缺少行内取消按钮；本地 `index` 与 daemon `ocr` 重复投影导致「运行中 · 2」。
  3. `isOcrRunningForKey` 未覆盖 `embed`/`index` 与批队列键；Companion 丢弃运行态翻转事件且 `needs_repair` 缺少诊断与重试按钮；Quick Switcher 静默隐藏 `no_pdf`。
  4. OCR 诊断弹窗使用私有状态词表（把仅 OCR 完误标「已索引」或漂移成「部分解析」），空目标索引静默发出空/全库 embed，部分失败仍弹矛盾「解析完成」。
  5. Base 筛选 `_isRowMissingPdf` 漏算 `pdf_file_missing`。
- **端到端闭环体验目标**：
  - 后端 3 处派生入口与前端 5 大表面 100% 消费同一 `derive_index_status` 口径和 `formatCanonicalIndexStatusLabel` 中英双语词表；活动队列单篇仅显示 1 条真实进度任务且可直接取消；所有空态、部分失败与待修复态均提供诚实文案与可操作入口。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（后端 / 前端）**：
  - 后端（`crates/paperforge-daemon/src/brief.rs`）：`derive_authoritative_status_for_paper` 接入 `query_paper_brief`、`build_agent_brief`（`index_counts`）与 `query_library_filtered`（`library-query`），对齐 `crates/paperforge-daemon/src/board_ops.rs:29-56` / `crates/paperforge-daemon/src/query_ops.rs`。
  - 前端（`paperforge/plugin/src/`）：`views/paper-interactions.ts`、`paperforge/plugin/src/main.ts`、`views/activity-popover.ts`、`paperforge/plugin/src/views/floating-orb.ts`、`paperforge/plugin/src/views/paperforge-base-view.ts`、`views/dashboard.ts`、`views/quick-switcher.ts`、`views/ocr-diagnostic-modal.ts`、`paperforge/plugin/src/i18n.ts`。
- **Non-Goals**：
  - 不涉及 OCR 进程调度、自动建向量提交与 `--cancel-stdin` 实现（归属 [FS-2026-001A-ocr-execution-and-auto-embed.md](FS-2026-001A-ocr-execution-and-auto-embed.md)）。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-002-cross-surface-state-ssot](XC-2026-002-cross-surface-state-ssot.md)：`paperforge:state-changed` 总线、6 态规范枚举与跨表面防打架策略。
  - [XC-2026-005-error-erp-honest-degradation](XC-2026-005-error-erp-honest-degradation.md)：诚实降级、禁假完成/禁空目标误触发与 L3 文案卫生（零 `/pf-deep`、`Agent` 黑话）。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- `crates/paperforge-daemon/src/board_ops.rs` / `crates/paperforge-daemon/src/query_ops.rs` / `crates/paperforge-daemon/src/brief.rs`（统一 `derive_authoritative_status_for_paper`） → `memory-card base-snapshot` & `paperforge:state-changed` → `paperforge/plugin/src/main.ts`（`getActiveBackgroundTasks` 单任务去重 + `isOcrRunningForKey`） → `formatCanonicalIndexStatusLabel`（唯一词表） → Base / Companion / 悬浮球与队列抽屉 / Quick Switcher / 诊断弹窗五表面同步渲染与交互闭环。

### 2.2 前后端唯一共享状态机（SSOT）

> **唯一真源指针**：文献 6 态规范枚举、后端派生口径与中英文 L3 词表唯一定义见 [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md) §2.1（及 [docs/DESIGN-SYSTEM.md](../DESIGN-SYSTEM.md) §4.1 动作矩阵），本 RFC 不重复抄录 6 态全表。
> 五大前端表面（Base 表格/卡片/筛选、Companion、悬浮球与活动队列抽屉、Quick Switcher、OCR 诊断弹窗）**必须** 100% 消费 `paperforge/plugin/src/views/paper-interactions.ts#formatCanonicalIndexStatusLabel`，与后端 `crates/paperforge-daemon/src/brief.rs#derive_authoritative_status_for_paper` / `crates/paperforge-daemon/src/board_ops.rs#derive_index_status` 保持零漂移。

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `memory-card base-snapshot` | `Immediate`（走 SQLite 索引与缓存指纹） | `{ vault, keys? }` → `{ items: [{ zotero_key, index_status, has_pdf, pdf_file_missing, ... }] }` | `✅` |
| `brief` / `library-query` | `Immediate`（复用 `derive_authoritative_status_for_paper`） | `{ vault, filter? }` → `{ index_counts, items[] }` | `✅` |
| `daemon.health.active_jobs` | `Immediate`（断线重连对账） | `{}` → `{ active_jobs[] }` | `✅` |

- **错误码 → ERP 恢复映射**（遵守 `XC-2026-005`）：
  - 空目标集合（`needs_ocr == 0 && skip_ocr == 0`） → 诚实 Toast（禁止提交空/全库 embed） → 「当前没有需要解析或建向量的文献」。
  - 部分失败完成 → 传 `suppressCompleteNotice`（禁止弹矛盾「解析完成」） → 「部分文献解析失败，已成功项正在建向量」 → 「查看待修复项」。
  - `daemon.disconnected` / `daemon.connected` → 清空瞬态任务表并重连向 `daemon.health.active_jobs` 对账 + 刷新 `base-snapshot`。
- **跨表面同步与三轴预算**（遵守 `XC-2026-002` / `XC-2026-003`）：
  - 五表面防打架：表格/卡片/Companion/QuickSwitcher/诊断弹窗禁止各自维护私有状态映射；队列签名纳入 `progressPct` 且单篇只投影 1 条。
  - 耗时：单篇状态派生与 `base-snapshot` 走 SQLite 索引，交互刷新 `< 150ms`。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · Wave 1 清零同步）

### 3.1 后端与跨端契约落地

| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **`crates/paperforge-daemon/src/brief.rs` 权威状态派生统一（`GAP-OCR-09`）** | 与 `crates/paperforge-daemon/src/board_ops.rs:29-56` / `crates/paperforge-daemon/src/query_ops.rs` 对齐 `validity`（`pdf_replaced`/`corrupt`/`stale`/claimed-done-missing）及 `pdf_file_missing` | `✅` | `crates/paperforge-daemon/src/brief.rs:388-585, 838-885, 1412-1515`：新增 `derive_authoritative_status_for_paper`，接入 `query_paper_brief`、`build_agent_brief`（`index_counts`）与 `query_library_filtered`（`library-query`） |

### 3.2 前端七维组件完备契约落地

| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **队列真实进度与取消闭环（`GAP-OCR-10`）** | ActivityPopover 消费 `task.progressPct`，每行可取消，Orb 队列签名同步刷新 | `✅` | `paperforge/plugin/src/views/activity-popover.ts:159-175`（`paintFill` 优先用 `task.progressPct`）；`paperforge/plugin/src/main.ts` `_buildActivityPopoverProps` 与 `_mountFloatingOrb` 传入 `onCancelTask` |
| **F2** | **活动任务去重（`GAP-OCR-11`）** | 消除本地 `index` 与 daemon `ocr` 重复投影导致的「运行中 · 2」 | `✅` | `paperforge/plugin/src/main.ts:1897, 4870+`：`getActiveBackgroundTasks` 去重 `_indexRunLocal` 与 daemon `ocr`（合并更新鲜的 `progressPct`）并保留独立任务 |
| **F3** | **运行态全表面感知与 Companion 操作（`GAP-OCR-12` / `GAP-OCR-12b`）** | `isOcrRunningForKey` 覆盖 `ocr`/`embed`/`index` + 批队列；Companion 响应运行态翻转并提供 `needs_repair` 诊断/重试按钮 | `✅` | `paperforge/plugin/src/main.ts:4870+`、`views/dashboard.ts`（`assetsChanged: false` 也刷新运行态 + 渲染诊断/强制重跑 OCR CTA） |
| **F4** | **五表面统一 6 态词表 & QuickSwitcher/Base 筛选（`GAP-OCR-13` / `GAP-OCR-14`）** | 唯一 `formatCanonicalIndexStatusLabel`；`no_pdf` 纳入 `pdf_file_missing` 且 QuickSwitcher 不隐藏；诊断弹窗不再误标「已索引」或「部分解析」 | `✅` | `paperforge/plugin/src/views/paper-interactions.ts:138-162+`（导出 `CanonicalIndexStatus` 与 `formatCanonicalIndexStatusLabel`）、`paperforge/plugin/src/views/paperforge-base-view.ts`（`_isRowMissingPdf`）、`views/quick-switcher.ts`、`views/ocr-diagnostic-modal.ts` |
| **F5** | **诚实提示与零黑话（`GAP-OCR-14b`）** | 空目标诚实 Toast 不误发全库 embed；部分失败传 `suppressCompleteNotice`；零 `/pf-deep`/`Agent` 泄漏 | `✅` | `paperforge/plugin/src/main.ts`、`views/dashboard.ts`、`paperforge/plugin/src/i18n.ts`（`check_closed_loop_hygiene.py` 0 违禁黑话） |
| **F6** | **断线重连对账 & 回归断言** | `daemon.disconnected/connected` 清理并对账；旧漂移标签测试同步更新 | `✅` | `paperforge/plugin/src/main.ts`；`paperforge/plugin/tests/paperforge-base-view.test.ts:206-215`、`paperforge/plugin/tests/ux-companion-modals-wave.test.ts:1272`、`paperforge/plugin/tests/spec1-ocr-embed-closed-loop.test.ts`（10 用例） |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `✅` | `9/9 passed` |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `✅` | `75 CLI / 53 RPC / 2 job`（Wave 1 基线；Wave 2+A 收口 `87+ CLI / 58+ RPC / 2 job`） |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | **312/312 passed**（Wave 1 基线；Wave 2 收口 325/325）（含 `crates/paperforge-daemon/src/brief.rs` `GAP-OCR-09` 回归） |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `✅` | **107/107 文件，1,427/1,427 passed**（Wave 1 基线；Wave 2 收口 1,467/1,467）（含 `spec1-ocr-embed-closed-loop.test.ts` 与 `paperforge-base-view.test.ts`） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `✅` | **4/4 套件（17/17 子套件）100% passed** |

- **真机待确认项**：待 `2.1.14` 在真实 Windows Obsidian 批量索引/取消/重启后核对 Base、Companion、悬浮球、队列抽屉、Quick Switcher 五表面终态一致。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 核验结论与源码锚点 / 处置说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环` | `getActiveBackgroundTasks` 对本地 `_indexRunLocal` 与 Daemon `ocr` 去重合并并保留最新 `progressPct`（`main.ts:5024-5160`）；`daemon.disconnected` 清瞬态表、`daemon.connected` 对账 `active_jobs`；`updateActivityProgress` 校验 `rows.length === tasks.length` 与 `taskIdentity` 防错行更新（`activity-popover.ts:266-280`）。 |
| **2. 异常 / 脏数据 / 网络 / 429 / 崩溃恢复** | `✅ 已闭环` | `brief.rs` 显式探测 `db_corrupt` / `db.missing` / `logs.not_writable` / `exclusive_barrier` 并降级输出 `blocked_actions` 与修复提示（`brief.rs:765-955`）；空目标集合诚实提示且禁发全库 embed；部分失败传 `suppressCompleteNotice`。 |
| **3. Windows 平台陷阱** | `✅ 已闭环` | `openVaultFileSafely` 统一转换 `\\` → `/` 并按 `zoteroKey` 回退恢复 0 字节幽灵笔记（`paper-interactions.ts:46-112`）；`brief.rs` 统一 `strip_verbatim_prefix` 剥离 `\\?\` 前缀（`brief.rs:716, 1384`）。 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `query_library_filtered` 分页上限 `clamp(1, 100)`（`brief.rs:1244`）；ActivityPopover 仅渲染最多 4 条近期动态与 4 条活跃子项防 DOM 膨胀；`brief.rs:866-878, 1684-1706` 已将全库 `index_counts` 切换为 `check_pdf_sha256 = false`，根除大库冷缓存阻塞。 |
| **5. UX / CJK / 窄视口 / 空态 / 诚实文案** | `✅ 已闭环` | 五表面 100% 消费 `formatCanonicalIndexStatusLabel`（`paper-interactions.ts:138-165`）；ActivityPopover 键盘事件守卫 `e.isComposing \|\| e.keyCode === 229` 免疫 CJK IME 误触发（`activity-popover.ts:762`）；`query_library_filtered` 支持非 ASCII 大小写折叠（`brief.rs:1505`）；i18n 零违禁黑话。 |
| **6. 安全 / 凭据 / 权限 / 主权边界** | `✅ 已闭环` | `brief.rs`、`paper-interactions.ts` 与 `activity-popover.ts` 均为只读状态投影与安全打开，不修改用户手写 `.md`、不暴露凭据字段，且所有 DOM 写入使用 `textContent` 防 XSS。 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 源码审计 | 反向审计五表面状态与队列进度链路 | 定位 `GAP-OCR-09`～`GAP-OCR-14b` 派生/词表/去重/提示缺陷 | 登记为阻断项 | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | Wave 1 闭环清零 | 一次性闭环 `GAP-OCR-09`～`GAP-OCR-14b` | 清扫 `crates/paperforge-daemon/src/brief.rs` + `paperforge/plugin/src/views/paper-interactions.ts` / `paperforge/plugin/src/main.ts` / 5 大前端表面 | Rust 312/312 + Vitest 1,427/1,427 + Chromium 4/4 全绿 | `229b67f9` |
| 2026-12-29 | `v1.2-rfc-split` | 活 RFC 拆分升格 | 独立五表面状态真源与活动队列职责 | 拆为 `FS-2026-001B`，共享机制链接至 `XC-2026-002` / `XC-2026-005` | 完整保留 GAP ID 与源码锚点 | `229b67f9` |
| 2026-12-30 | `v1.3-loop2` | Loop 2 六维源码深审 | 审计 `brief.rs`、`paper-interactions.ts`、`activity-popover.ts`、`main.ts` 大库与边缘场景 | 定位 1 项 P1 盲区（`brief.rs:868-880` 全库冷缓存同步 `check_pdf_sha256 = true` 性能阻塞）并补齐 §0 总览与 6 维矩阵 | 已于 `v1.4-loop2-closed` 修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.4-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 `build_agent_brief` 全库冷缓存 SHA-256 同步阻塞 P1 盲区 | `crates/paperforge-daemon/src/brief.rs:866-878, 1684-1706` 全库 `index_counts` 改为 `check_pdf_sha256 = false` 并补单测 | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** 全绿 | `working-tree` |
