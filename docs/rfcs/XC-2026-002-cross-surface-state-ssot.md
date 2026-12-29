---
rfc_id: XC-2026-002-cross-surface-state-ssot
title: "跨表面单一真源总线（paperforge:state-changed × vault_state_seq × 6 态词表 × 缓存指纹）"
type: xc
tier: T3
status: verifying
owner: "PaperForge Architecture"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - FS-2026-001A-ocr-execution-and-auto-embed
  - FS-2026-001B-five-surface-status-and-activity-queue
  - FS-2026-002A-fetch-fuzzy-search-queue-and-filing
  - FS-2026-002B-webvpn-chrome-unlock-and-status-sync
  - FE-2026-004A-paperforge-hub-table-cards-and-trees
  - FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm
  - FS-2026-005A-settings-v21-tabs-and-config-mirror
  - FS-2026-006B-spotlight-quick-switcher-and-citations
  - FS-2026-006C-related-papers-and-evidence-comparison
  - FS-2026-007A-lossless-sidecar-annotations-and-margin-rail
  - FS-2026-007B-living-memory-card-and-research-records
contracts:
  - "PBC-SINGLE-STATUS-TRUTH"
  - "PBC-BASE-ORGANIZER-SSOT"
  - "PBC-FETCH-WEBVPN"
  - "STATE-001"
  - "CFG-001"
  - "CFG-004"
  - "PDF-017"
---

# [XC] 跨表面单一真源总线（`paperforge:state-changed` × `vault_state_seq` × 6 态词表 × 缓存指纹）

> **文档类型**：跨切面共享机制 / 多域控制权仲裁契约（Cross-Cutting & Arbitration Contract）。
> **触发条件**：跨 ≥2 个产品域/表面的共享机制，或两份及以上 RFC 对同一状态/手势/数据存在控制权冲突时，**严禁在各功能 RFC 中重复定义**，必须在此建立唯一权威裁决。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 一、适用边界与冲突背景（Stage 0）

### 1.1 为什么必须独立成 XC 契约
- **覆盖产品域 / 表面**：OCR/向量流水线、Fetch/WebVPN 与 Settings 同步、PaperForge Hub（表格 / 卡片 / 项目树 / Zotero 树 / SidePeek）、Settings V2.1 六标签页镜像回水、Spotlight 与 Quick Switcher、相关论文星图、PDF/Reconstruct 批注、Living Memory Card 与研究记录、以及 Rust Daemon 侧 `bump_vault_state_seq` 与 `base-snapshot` 缓存指纹。
- **历史分散定义导致的真实事故**：
  1. **状态词表与派生口径多头漂移**：`brief.rs`、`board_ops.rs`、`ocr-diagnostic-modal.ts`、`quick-switcher.ts` 各自拼写「已索引 / 部分解析 / 缺少 PDF」，导致同一篇文献在 Base 显示「已 OCR」，在诊断弹窗显示「已索引」，在 Quick Switcher 隐藏徽标（`GAP-OCR-09`、`GAP-OCR-12`、`GAP-OCR-14`）。
  2. **事件漏广播、自循环风暴与二次 bump 丢 `changed_keys`**：Settings 与 Orb 互发 `paperforge:fetch-status-changed` 导致 3× 自放大轮询（`GAP-FETCH-06`）；`sync_ops.rs` 与 `supervisor.rs` 二次 bump 覆盖精确 `changed_keys`（`GAP-BASE-06/07`）；`memory_log_ops.rs` 与 `versions_ops.rs` 写入后直接跳过 `bump_vault_state_seq`（`GAP-ANNO-02`、`GAP-ANNO-04`、`GAP-ANNO-06`）。
  3. **多表面缓存失配与草稿误抹**：`base-snapshot` 缓存指纹漏纳入 `paperforge.json`（`GAP-BASE-04d`）；Companion 漏清 `_relatedCache` 与未调用 `_refreshCompanionAnnotationsLens`（`GAP-SEARCH-14`、`GAP-ANNO-08`）；PDF `_reloadAnnotationsOnly` 缺少 `paperKey` 竞态校验导致跨论文串批注（`GAP-ANNO-08`）；后台 `state-changed` 直接清空用户正在输入的 Living Memory 草稿（`GAP-ANNO-09`）；`main.ts` `_hydrateConfigMirrors` 漏同步 6 个 V2.1 字段且 `if (val)` 无法清空已重置项（`GAP-SET-05`）。
  4. **200 篇截断与 0% 命中 `WeakMap`**：`getSearchItems()` 硬截断 `.slice(0, 200)` 且每次重建对象，让 Spotlight 搜不到第 201+ 篇并让 `_searchHayCache` 永久失效（`GAP-SEARCH-07`）。

### 1.2 唯一权威裁决范围与非目标
- **本契约唯一裁决（Authoritative Scope）**：
  1. 后端 `bump_vault_state_seq` 与 `<VAULT>/.paperforge/indexes/.state-seq.json` 的唯一递增与 `changed_keys` 保留语义；
  2. 前端事件总线：`paperforge:state-changed`、`paperforge:config-changed`、`paperforge:fetch-status-changed`（含 `detail.origin` 防自循环）的载荷与消费者刷新义务；
  3. 全系统唯一 6 态文献索引规范词表（`CanonicalIndexStatus` / `formatCanonicalIndexStatusLabel`）与 Fetch 成功/登录墙判定器（`isCanonicalFetchSuccess` / `isCanonicalFetchLoginWall`）；
  4. 缓存指纹（`base-snapshot` 纳入 `paperforge.json` SHA-256）、`paperKey` 竞态校验与内联编辑草稿免冲刷守卫。
- **明确不裁决（Non-Goals）**：
  - 文件锁与原子写盘顺序归 [XC-2026-003](XC-2026-003-storage-locks-atomic-io-recovery.md)；
  - 错误码映射与空态文案呈现归 [XC-2026-005](XC-2026-005-error-erp-honest-degradation.md)；
  - 检索召回与相关论文算法本身归 `FS-2026-006A` / `FS-2026-006C`。

---

## 二、外环：跨切面唯一契约与控制权仲裁矩阵（Stage 1 · 冻结）

### 2.1 共享机制 / 优先级 / 仲裁总表

| 冲突场景 / 共享触点 | 参与方 A | 参与方 B | 唯一裁决规则（优先级 / 归属权） | 违规兜底与可观测信号 |
| :--- | :--- | :--- | :--- | :--- |
| **文献 6 态索引词表与派生真源** | 后端 `board_ops.rs#derive_index_status` / `brief.rs` | Base / 卡片 / Companion / Orb / Quick Switcher / 诊断弹窗 | **唯一 6 态枚举**：`no_pdf`（无 PDF）、`pdf_only`（仅 PDF）、`indexing`（索引中）、`needs_repair`（待修复）、`indexed_text_only`（已 OCR）、`indexed`（已索引）；前端统一调用 `paper-interactions.ts#formatCanonicalIndexStatusLabel` | 禁止任何视图私有映射「部分解析 / 缺少 PDF」；`pdf_file_missing` 无有效正文时统一归 `no_pdf` |
| **Fetch 结果分类真源** | `native.fetch.run` 返回对象 | Orb / Base 单篇补抓 / Base 批量补抓 / Companion | 统一经 `paper-interactions.ts#isCanonicalFetchSuccess` 与 `isCanonicalFetchLoginWall` 判定，严禁各自手写布尔判断 | 保留 `{ ok: false, error_code, error_message }`，禁止吞错成 `null` |
| **`vault_state_seq` 递增与 `changed_keys`** | `sync_ops.rs` / `supervisor.rs` / `org_ops.rs` / `annotations_ops.rs` / `memory_log_ops.rs` / `versions_ops.rs` / `ops_misc.rs` | `.state-seq.json` 与插件 `main.ts` 广播 | **单一提交路径递增一次**（`mcp.rs#bump_vault_state_seq`），`changed_keys` 去重上限 50；严禁外层调用方在子操作已 bump 后二次空 bump 冲掉精确 `changed_keys` | `.state-seq.json.lock` 原子写盘；`state.changed` 驱动 `_runRefreshBaseSnapshot` 并 diff `_sameSnapshotRow` |
| **跨表面事件防回环** | Settings Fetch 页 (`settings-v21-layout.ts`) | Floating Orb (`floating-orb.ts`) | `paperforge:fetch-status-changed` **必须携带 `detail.origin`**；接收方忽略自身发出的事件，轮询仅在状态发生真实跃迁时广播 | 彻底消除 3× 自放大轮询风暴 |
| **配置真源与镜像回水** | Rust `paperforge.json` (`config_ops.rs`) | 插件 `data.json` (`_hydrateConfigMirrors` / `saveSettings`) | **`paperforge.json` 为业务配置权威**，`data.json` 为只读镜像 + 插件 UI 偏好；写后端失败时前端控件回滚旧值；`saveSettings()` 必须无损保留未知键；`_hydrateConfigMirrors` 必须同步全部 V2.1 字段并支持清空重置 | 严禁用 `if (val)` 跳过空串/默认值重置；禁止 Tab 2 Zotero 重扫只写 `data.json` 绕过 `cli.configSet` |
| **`base-snapshot` 缓存指纹** | `query_ops.rs` 内存快照缓存 | `paperforge.json` 集合/配置变更 & Zotero SQLite | 缓存指纹必须纳入 `paperforge.json` SHA-256，并在单次请求内复用同一次 Zotero 集合读取 | 变更同步范围、域名模式或期刊指标模式后立即失效快照 |
| **后台刷新 vs 内联编辑草稿** | `paperforge:state-changed` 事件 | Companion `.pf-living-memory-editor` 或其他未保存表单 | **活跃编辑草稿优先**：处于 `editing_inline` 期间禁止 `body.empty()` 整块重绘覆盖，改为延迟合并或非破坏性局部更新 | 仅在用户保存/取消/切换论文后消费挂起刷新 |
| **异步重载竞态校验（`paperKey` / `generation`）** | 快速切换论文 / 连续输入查询 | 在飞的 `listAnnotations` / `retrieve` / `related` 回包 | 每次请求绑定单调递增 `reqSeq`/`generation` 及目标 `paperKey`；回包后**必须双检 `this._state.paperKey === key` 与序号一致**，过期结果 100% 静默丢弃 | 杜绝 A 论文批注串入 B 论文视图 |
| **本地运行态任务去重** | 插件本地 `_indexRunLocal` | Daemon 活跃任务表 `active_jobs` | `getActiveBackgroundTasks()` 按 `key` 与阶段合并去重（保留更新的 `progressPct`），同时区分并发的不同阶段（`ocr` vs `embed`） | 消除悬浮球「运行中 · 2」重复计数 |
| **全库快照引用稳定性** | `main.ts#getSearchItems()` | Spotlight `WeakMap` 缓存与 Quick Switcher | **禁止过滤前 `.slice(0, 200)` 硬截断**；按 `vault_state_seq` 缓存对象数组引用以保证 `WeakMap` 高命中率 | 5,000 篇大库下本地搜索首帧 `< 16ms` |

### 2.2 全生命周期不变量（Invariants）
1. **单一 6 态词表不变量**：全系统 5 大表面与诊断弹窗显示的状态中文/英文文案 100% 来自 `formatCanonicalIndexStatusLabel`，与后端 `derive_index_status` 一一对应。
2. **变更必递增不变量**：任何持久化变更（OCR 完成/失败、Embed 完成、Sync 完成、`org.*`、`annotations.*`、`memory-card refine/clear`、`reading-log --write/--correct`、`versions restore/reset-live`、`note set-flag`）成功后**必须**递增 `vault_state_seq` 恰好一次并保留精确 `changed_keys`（无界全库操作可为空数组）。
3. **事件必有消费闭环不变量**：`paperforge:state-changed` 到达时，Base 表格、Base **可见卡片**、`_orgTree`、打开中的 `SidePeek`、PDF/Reconstruct 批注、`Companion` 批注镜头与 `_relatedCache` **必须全部按受影响键收敛**，严禁被隐藏 `tbody` 或 `if (!this._doc)` 截胡。
4. **草稿保护不变量**：任何后台事件绝不得无提示清空用户正在编辑的 Living Memory、批注或配置密钥草稿。
5. **配置双向一致与未知键保活不变量**：`data.json` 与 `paperforge.json` 不得长期分裂；`saveSettings()` 绝不删除 `DEFAULT_SETTINGS` 之外的未知键。
6. **无假活跃与无重复投影不变量**：`daemon.disconnected` 清空瞬态任务表，`daemon.connected` 立即向 `daemon.health.active_jobs` 对账；同一 `key` 的本地/Daemon `ocr` 投影严格合并为单条任务。

### 2.3 受约束的关联 RFC 双向互链清单

| 关联 RFC ID | 角色（生产者 / 消费者 / 仲裁方） | 必须遵守的本契约条款 |
| :--- | :--- | :--- |
| `FS-2026-001A-ocr-execution-and-auto-embed` | 生产者 | OCR 成功/失败（`persist_ocr_item_failure`）与 Embed 完成必须单次递增 `vault_state_seq` 并携带精确 `changed_keys` |
| `FS-2026-001B-five-surface-status-and-activity-queue` | 消费者 | 五表面严格使用 6 态词表、`getActiveBackgroundTasks` 去重与 `daemon.disconnected/connected` 对账 |
| `FS-2026-002A-fetch-fuzzy-search-queue-and-filing` | 生产者 / 消费者 | 全入口共享 `isCanonicalFetchSuccess` / `isCanonicalFetchLoginWall`，完成后刷 `refreshBaseSnapshot` 并回填 `resolvedKey` |
| `FS-2026-002B-webvpn-chrome-unlock-and-status-sync` | 生产者 / 消费者 | `paperforge:fetch-status-changed` 必须带 `detail.origin` 防回环，仅状态跃迁时广播 |
| `FE-2026-004A-paperforge-hub-table-cards-and-trees` | 消费者 | `_sameSnapshotRow` 覆盖全部投影字段；卡片视图热更新不被隐藏 `tbody` 截胡；SidePeek 实时同步 |
| `FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm` | 生产者 | `org.*` 与 `sync` 仅单次 bump `vault_state_seq`；`base-snapshot` 缓存指纹纳入 `paperforge.json` SHA-256 |
| `FS-2026-005A-settings-v21-tabs-and-config-mirror` | 生产者 / 消费者 | `saveSettings()` 保留未知键；`_hydrateConfigMirrors` 同步全部 V2.1 字段并支持清空；Tab 2 重扫走 `cli.configSet` |
| `FS-2026-006B-spotlight-quick-switcher-and-citations` | 消费者 | `getSearchItems()` 取消 200 篇硬截断并保持引用稳定；Quick Switcher 消费统一 6 态词表 |
| `FS-2026-006C-related-papers-and-evidence-comparison` | 消费者 | `paperforge:state-changed` 必须失效 `_relatedCache` 并清理检索客户端缓存 |
| `FS-2026-007A-lossless-sidecar-annotations-and-margin-rail` | 生产者 / 消费者 | 批注增改删/批量写入单次 bump `vault_state_seq`；`_reloadAnnotationsOnly` 校验 `paperKey`、同步 Reconstruct 并刷新 Companion 批注镜头 |
| `FS-2026-007B-living-memory-card-and-research-records` | 生产者 / 消费者 | 记忆/研究记录写入必须 bump `vault_state_seq`；`.pf-living-memory-editor` 免疫后台重绘冲刷草稿 |

---

## 三、中环：全仓落地与横向对齐台账（Stage 2 · 实时同步）

| # | 契约条款 / 共享基础设施 | 关键核验点 | 状态 | 源码锚点与对齐说明 |
| :-: | :--- | :--- | :-: | :--- |
| **X1** | **后端 `vault_state_seq` 与 `derive_index_status`** | 单调递增写盘（最多 50 键）；`brief.rs` 与 `board_ops.rs` 6 态对齐；`sync_ops.rs` 去除二次 bump | `✅` | `crates/paperforge-daemon/src/mcp.rs:107`、`board_ops.rs:29-56`、`brief.rs:388-585`、`supervisor.rs:2702, 5730, 6155` |
| **X2** | **前端统一 6 态词表与 Fetch 分类器** | `formatCanonicalIndexStatusLabel`、`isCanonicalFetchSuccess`、`isCanonicalFetchLoginWall` 统一导出与消费 | `✅` | **GAP-OCR-11/12/14 / GAP-FETCH-07/08 已清零**：`paperforge/plugin/src/views/paper-interactions.ts:138, 162, 213, 242`、`main.ts:1897, 5226` |
| **X3** | **Fetch 状态事件 `detail.origin` 防回环** | Settings 与 Orb 不再互触发 3× 轮询；保存代理/Key 后立即广播 | `✅` | **GAP-FETCH-06/10 已清零**：`settings-v21-layout.ts`、`floating-orb.ts` |
| **X4** | **Hub 快照指纹、`_sameSnapshotRow` 与卡片热更新** | `base-snapshot` 纳入 `paperforge.json` SHA-256；卡片视图与 `SidePeek` 实时同步 `changed_keys` | `✅` | **GAP-BASE-01/02/03/04/04d 已清零**：`query_ops.rs:121-177, 213-280`、`paperforge-base-view.ts`、`uikit/side-peek.ts:64-144` |
| **X5** | **Settings 配置镜像与 `saveSettings` 未知键保留** | `_hydrateConfigMirrors` 补全 6 个 V2.1 字段与清空语义；`saveSettings` 保留未知键；Tab 2 重扫走 `cli.configSet`；Schema 对齐 `mineru_ocr_mode`/`mineru_api_url` | `✅` | **GAP-SET-03a/03b/03c / GAP-SET-05/05b 已清零**：`main.ts:8864, 9012`（`_unknownSettingsExtras`）、`main.ts:8927-8955`（保留 `unknown`/`backendLocked` 标志）、`main.ts:8950-8995` 与 `settings-v21-layout.ts:2091-2126`（全量 V2.1 镜像回水含空串重置 + Tab 2 双写 `cli.configSet`）、`settings.ts:13641, 13681`（`PF_ENABLE_LEGACY_MIGRATION` 解耦）、`constants.ts:218`（`mineru_ocr_mode: "auto"`）、`config_ops.rs:381-392, 770-775`（`mineru_api_url`）；测：`wave2-settings-upgrade-closed-loop.test.ts`、`wave2-client-services-closed-loop.test.ts`、Rust `config_ops` |
| **X6** | **Spotlight 全量稳定快照与 `_relatedCache` 失效** | 移除 `getSearchItems().slice(0, 200)` 并复用快照引用；`state-changed` 清理 `_relatedCache` | `✅` | **GAP-SEARCH-07/14 已清零**：`main.ts:471, 6678-6700`（移除 200 篇截断并按 `_baseSnapshotCache` 引用与 `seq` 记忆化）、`dashboard.ts:9759-9881`（`paperforge:state-changed` 失效 `_relatedCache` 并刷新展开相关图）；测：`wave2-search-companion-closed-loop.test.ts`、`wave2-settings-upgrade-closed-loop.test.ts` |
| **X7** | **批注/记忆/研究记录/版本 `state_seq` 与跨表面刷新及草稿保护** | `memory_log_ops`/`versions_ops` 补齐 `bump_vault_state_seq`；`_reloadAnnotationsOnly` 校验 `paperKey` 并推 Reconstruct；无 `_doc` 不忽略事件；Companion 刷新批注镜头；保护 Living Memory 草稿 | `✅` | **GAP-ANNO-02/04/06/08/08b/09 已清零**：`memory_log_ops.rs`（`memory-card.json.lock` RMW + `bump_vault_state_seq` + `READ-005` 去重 + SQLite 镜像）、`versions_ops.rs`（`versions.lock` + `restore`/`reset-live` `bump_vault_state_seq`）、`pdf-annotator.ts:2401-2408, 2454-2460, 2499-2532, 8298-8465`（无 `_doc` 仍监听 + 双检 `paperKey`/`_loadVersion` + 同步 Reconstruct/Companion）、`dashboard.ts:4400-4465, 4795-4835, 9855-9857`（刷新批注镜头 + 保护 `.pf-living-memory-editor` 草稿）；测：`wave2-annotations-modals-closed-loop.test.ts`、`wave2-search-companion-closed-loop.test.ts`、Rust 325/325 |

---

## 四、内环：自动化门禁与回归验收（Stage 3 · 实测回填）

| 门禁 / 回归测试 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生与双向互链校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `[ ]` | 待本批 31/31 RFC 状态同步后统一复跑校验双向互链对称性（CSS/i18n 子项已验 `0-important/0-self-container/0-jargon`） |
| Wave 1 跨表面状态同步回归 | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test -- tests/spec1-ocr-embed-closed-loop.test.ts tests/spec2-fetch-webvpn-closed-loop.test.ts tests/spec4-base-organizer-closed-loop.test.ts` | `✅` | Wave 1 已验证通过（10+6+10 用例覆盖 OCR/Fetch/Base 词表、事件防回环与卡片热更新） |
| 全仓 Rust 回归（`state_seq` 与配置 Schema） | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | Wave 2 已验证：`325/325` Rust 测试通过（含 `config_ops`、`memory_log_ops`、`versions_ops` 与 `supervisor::tests` 49/49） |
| 全仓插件构建与 Vitest（草稿保护 / 200+ 篇快照 / `saveSettings`） | `npm --prefix paperforge/plugin run build && npm --prefix paperforge/plugin run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test` | `✅` | Wave 2 已验证：`1,467/1,467` Vitest PASS、`npx tsc --noEmit` 0 错误、`npm run build` PASS、`87 CLI / 50 RPC / 2 job` IPC 门禁 PASS（真机 Obsidian Electron 多窗口联动另行归档） |

---

## 五、迭代与仲裁演进日志（Stage 4 · Living Revision Log）

| 日期 | Revision | 类型 | 变更或裁决原因 | 受影响 RFC 范围 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建契约 | 抽离全系统跨表面单一真源总线（`paperforge:state-changed`、`vault_state_seq`、6 态词表、`detail.origin` 防回环、缓存指纹与草稿免疫规则），消除多表面状态失步与重复定义 | `FS-2026-001A`, `FS-2026-001B`, `FS-2026-002A`, `FS-2026-002B`, `FE-2026-004A`, `FS-2026-004B`, `FS-2026-005A`, `FS-2026-006B`, `FS-2026-006C`, `FS-2026-007A`, `FS-2026-007B` | `pending-closure` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 收口转 `verifying` | 闭环 `X5`～`X7`（`GAP-SET-03/05/05b`、`GAP-SEARCH-07/14`、`GAP-ANNO-02/04/06/08/08b/09`），回填 `file:line` 锚点及自动化验证结果（`325/325` Rust、`1,467/1,467` Vitest、`4/4` Chromium UI chaos、`87 CLI / 50 RPC / 2 job` IPC 门禁） | `FS-2026-005A`, `FS-2026-006B`, `FS-2026-006C`, `FS-2026-007A`, `FS-2026-007B`, `FS-2026-007C` | `pending-closure` |
