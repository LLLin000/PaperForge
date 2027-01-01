---
rfc_id: FS-2026-001C-ocr-artifacts-conflicts-and-upgrades
title: "OCR 产物解析、主 PDF 冲突裁决、SDK 桥接与资产增量升级"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-30
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "22bea4ea"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - FS-2026-001A-ocr-execution-and-auto-embed
  - FS-2026-005A-settings-v21-tabs-and-config-mirror
  - FS-2026-005C-credentials-keyring-and-companion-updater
  - FS-2026-007C-ocr-version-history-and-restore
  - FS-2026-008C-state-driven-vault-health-and-healing
contracts:
  - "LIB-004"
  - "READ-007"
  - "OCR-004"
  - "OCR-005"
  - "OCR-006"
  - "OCR-007"
  - "OCR-008"
  - "OCR-009"
  - "OCR-010"
  - "OCR-011"
  - "OCR-012"
  - "OCR-015"
  - "OCR-016"
  - "OCR-017"
  - "OCR-019"
---

# [FS] OCR 产物解析、主 PDF 冲突裁决、SDK 桥接与资产增量升级 活 RFC 与闭环设计文档

```yaml rfc-status
module: "OCR 与向量索引"
ceo_summary: "已上线纯学习 KB 级逻辑回归模型（kb-ngram-logreg-v2，9.4 KB，零硬编码 SI 词表）并补齐 Settings 冲突待确认标签与一键预览按钮；1,210 篇真实 Zotero PDF 盲测 0 误杀。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/ocr_conflicts_ops.rs"
  - "crates/paperforge-daemon/src/ocr_upgrade_eval.rs"
  - "paperforge/plugin/src/views/paper-interactions.ts"
release_gates:
  cuj_e2e: ["CUJ-04"]
  perf_budget: "多 PDF 冲突检测与元数据快读封顶 64 MiB"
  upgrade_compat: "兼容旧版 ocr-rs 产物目录与隔离恢复"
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

> **使用说明**：本 RFC 聚焦 `001 OCR 与向量` 域中独立于单次 OCR 调度执行的四项资产管理子系统——OCR 规范产物解析（`crates/paperforge-daemon/src/ocr_artifact.rs`）、多 PDF 附件冲突与主 PDF 锁定裁决（`crates/paperforge-daemon/src/ocr_conflicts_ops.rs`）、`PaperForge-sdk` OCR 引擎受管桥接（`crates/paperforge-daemon/src/sdk_bridge.rs`）以及声明式 OCR 资产增量升级评估与卡片 UI（`crates/paperforge-daemon/src/ocr_upgrade_eval.rs` / `ocr_upgrade_eval/plan.rs` + `views/asset-upgrade-card.ts`）（T3）。
> OCR 批执行与自动建向量收敛见 [FS-2026-001A-ocr-execution-and-auto-embed.md](FS-2026-001A-ocr-execution-and-auto-embed.md)；Settings V2.1 宿主承载见 [FS-2026-005A-settings-v21-tabs-and-config-mirror.md](FS-2026-005A-settings-v21-tabs-and-config-mirror.md)；伴随二进制下载更新见 [FS-2026-005C-credentials-keyring-and-companion-updater.md](FS-2026-005C-credentials-keyring-and-companion-updater.md)；状态总线、原子 IO 与诚实降级分别引用 `XC-2026-002`、`XC-2026-003` 与 `XC-2026-005`。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 统一 OCR 产物解析器（`ocr_artifact.rs:1-395`）：兼容 v2 `.pfocr-bundle`/`exports/`/`derived/`/`raw/` 与旧 Python 布局，单源解析 `fulltext.md`、`blocks.structured.jsonl`、`result_hash`、`trans_ready_bundle_dir` 与 `read_ocr_manifest`。
  - 多 PDF 冲突检测与锁定裁决（`ocr_conflicts_ops.rs:1-1060`）：支持 `pdf_selection_conflict`/`fingerprint_drift`/`content_mismatch` 识别、`lock_pdf`/`accept_existing`/`re_ocr`（移入 `trash/` 备份）与原子锁写盘。
  - OCR 单域受管 SDK 桥接（`sdk_bridge.rs:1-255`）与 `v0.2.2` 声明式资产升级纯规划器 + 升级卡片 UI（`ocr_upgrade_eval.rs`、`ocr_upgrade_eval/plan.rs`、`asset-upgrade-card.ts`，含超 20 条折叠、错误人类化与 `<details>` 折叠、空参数 fail-closed 防误清隔离）。
  - 自动化验证：Rust Daemon **336/336** + Reconstruct **18/18**（含 `ocr_artifact`、`ocr_conflicts_ops`、`sdk_bridge`、`ocr_upgrade_eval` 全量单测）、Vitest **112 文件 / 1,471**（含 `ds4-asset-upgrade-ui.test.ts`）、IPC 路由覆盖（**87 CLI / 58 RPC / 2 job**）PASS、`preflight.py` **12/12 PASS**。
- **✅ Loop 2 源码深审发现与修复闭环（3 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 `clear_ocr_upgrade_quarantine_native` 补齐写锁与 `vault_state_seq` 递增**（`crates/paperforge-daemon/src/ocr_upgrade_eval.rs:839-893`）：打开 `READ_WRITE` 前已获取 `paperforge.db.write.lock` 顾问锁，且 `cleared > 0` 时自动调用 `bump_vault_state_seq(..., "ocr.upgrade_clear_quarantine", ...)`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 `SdkBridge` 委托 `~/.paperforge/bin/` 探测 & `sdk.ocr.*` 迁入 `Deferred` 线程池**（`crates/paperforge-daemon/src/sdk_bridge.rs:58, 121-125`、`crates/paperforge-daemon/src/main.rs:141-265`）：`resolve_managed_ocr_command()` 已委托 `resolve_standalone_ocr_rs_bin()`，且 `sdk.ocr.{capability,doctor,providers}` 已全部经 `spawn_deferred_guarded` 异步分发。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 `ocr_conflicts_ops` `pdf_pages_fast` 64 MiB 读上限 & `resolve_ocr_conflict` `key` 路径穿越拦截**（`crates/paperforge-daemon/src/ocr_conflicts_ops.rs:145-157, 853-859`）：PDF 页数快读封顶 `64 MiB`，且 `resolve_ocr_conflict` 严格拒绝含 `/`、`\`、`:`、`.`、`..` 的非法 `key`。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：
    - `[ ]` 在真实 Windows 多 PDF 附件库（含正文 + SI PDF）与老版 OCR 产物库中验证主 PDF 锁定切换、`accept_existing`/`re_ocr`（进 trash）以及 `v0.2.2` 资产升级卡零费用本地重建与隔离单篇恢复闭环。
  - **有意不做（Non-Goals / 延后边界）**：
    - 单次 OCR 调度与自动建向量归 `FS-2026-001A`；版本历史对比与 L4b 恢复归 `FS-2026-007C`；伴随二进制下载/热替换归 `FS-2026-005C`；`SdkBridge` 有意仅注册 `["ocr"]` 单域。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **多版本产物路径分叉**：历史与现行 OCR 目录并存 `derived/`、`canonical/`、`render/`、`exports/` 等子布局，各读侧模块若各自拼路径极易导致读漏正文、图表清单、结构树或翻译包。
  2. **多 PDF 附件与源替换冲突**：同一 Zotero 条目含正文 PDF 与补充材料 SI PDF，或本地 PDF 字节被替换时，缺少确定性的主 PDF 锁定（`main_pdf_locks`）与冲突检出/裁决流程会导致解析错文件。
  3. **OCR 引擎升级后存量资产老化与隔离态失明**：当 `paperforge-ocr-rs` 升级至新版本（如 `v0.2.2`）带来零费用本地结构修复或必要重跑规则时，用户需要清晰透明的资产升级卡片：区分可免费本地重建（`local_rebuildable`）、需重跑 OCR（`needs_reocr`）与连续失败被隔离（`quarantined`）三类论文，避免无差别重跑烧额度。
  4. **SDK 工具边界**：`SdkBridge` 必须严格限定 OCR 域（`sdk.ocr.{capability,doctor,providers}`），避免与 `trans`/`fetch` 桥接混淆。
- **端到端闭环体验目标**：统一单源解析全部 OCR 产物与结果指纹；多 PDF 冲突可列举、可锁定主 PDF、可安全重绑并刷新 DB/状态序号；资产升级由纯函数规划器评估、零费用本地重建优先、隔离态可单篇精准清理且 UI 遵循 L3 科研平实文案。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（后端 / 前端）**：
  - 后端（`crates/paperforge-daemon/src/`）：
    - `crates/paperforge-daemon/src/ocr_artifact.rs`（`OcrManifestMeta`、`resolve_derived_dir`、`resolve_fulltext_md`、`resolve_structure_tree`、`resolve_structured_blocks`、`resolve_trans_ready_bundle_dir`、`resolve_figure_inventory`、`resolve_table_inventory`、`resolve_result_hash`、`resolve_raw_truth`、`read_ocr_manifest`）；
    - `crates/paperforge-daemon/src/ocr_conflicts_ops.rs`（`list_ocr_conflicts`、`resolve_ocr_conflict`、`try_handle_ocr_conflicts_cli`、`read_main_pdf_locks`、`set_main_pdf_lock`、`sha256_file_fingerprint`、`collect_pdf_candidates_for_paper`）；
    - `crates/paperforge-daemon/src/sdk_bridge.rs`（`SdkBridge`、`resolve_standalone_ocr_rs_bin`、`resolve_managed_ocr_command`、`ocr_capability`、`ocr_doctor`、`ocr_providers`、`sdk_event_to_daemon_push`）；
    - `crates/paperforge-daemon/src/ocr_upgrade_eval.rs` & `ocr_upgrade_eval/plan.rs`（`CURRENT_OCR_ENGINE_VERSION = "0.2.2"`、`EngineUpgradeManifest`、`evaluate_vault_ocr_upgrades`、`handle_ocr_upgrades_native`、`clear_ocr_upgrade_quarantine_native`、纯规划函数 `plan::decision`）。
  - 前端（`paperforge/plugin/src/views/asset-upgrade-card.ts`）：`renderAssetUpgradeCard`、`updateAssetUpgradeProgress`（规则汇总、超 20 条展开、错误人类化映射与 `<details>` 技术折叠、`.is-indeterminate` 进度条、隔离态单篇/全库解除）。
- **Non-Goals**：
  - 单次 OCR 队列调度、自动建向量与 `--cancel-stdin` 归属 [FS-2026-001A](FS-2026-001A-ocr-execution-and-auto-embed.md)；
  - OCR 展示层版本历史对比与 `L4b` 恢复归属 [FS-2026-007C](FS-2026-007C-ocr-version-history-and-restore.md)；
  - 伴随二进制 `paperforge-ocr-rs` 的下载、校验与热替换归属 [FS-2026-005C](FS-2026-005C-credentials-keyring-and-companion-updater.md)。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-002-cross-surface-state-ssot.md](XC-2026-002-cross-surface-state-ssot.md)：冲突裁决、本地重建与清隔离后统一递增 `vault_state_seq` 驱动五表面收敛；
  - [XC-2026-003-storage-locks-atomic-io-recovery.md](XC-2026-003-storage-locks-atomic-io-recovery.md)：`main-pdf` 锁文件、quarantine 与产物重写走原子 IO 且绝不破坏用户批注与手写笔记；
  - [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)：错误分类人类化映射、底层字段收口 `<details>` 及空参数防误清全库隔离态。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- **产物解析流**：全仓消费方（`crates/paperforge-daemon/src/brief.rs` / `crates/paperforge-daemon/src/board_ops.rs` / `crates/paperforge-daemon/src/reconstruct_ops.rs` / `crates/paperforge-daemon/src/tool_bridges.rs` / `crates/paperforge-daemon/src/index_ops.rs`）统一经 `crates/paperforge-daemon/src/ocr_artifact.rs` 查找规范产物与 `result_hash`（含 pending 判定），消除各模块私拼路径漂移。
- **PDF 冲突裁决流**：`ocr conflicts list` / `main-pdf list|set|unset` → `crates/paperforge-daemon/src/ocr_conflicts_ops.rs` 对比 Zotero 候选附件与 SHA-256 指纹 → 用户锁定主 PDF → `set_main_pdf_lock` 原子写盘 + 更新 `formal-library.json` 与 SQLite `papers` + bump `state_seq`。
- **资产升级评估与执行流**：Settings Tab 6 / Overview 加载 `ocr.upgrades` → `ocr_upgrade_eval::evaluate_vault_ocr_upgrades`（基于 `CURRENT_OCR_ENGINE_VERSION` 与 `plan::decision` 纯状态机）返回 `local_rebuildable` / `needs_reocr` / `quarantined` → `asset-upgrade-card.ts` 渲染升级卡 → 用户触发 `ocr.rebuild_structure`（零费用本地重建，不重新扣 OCR 费用）或针对性重跑 OCR，或对隔离项执行 `ocr.upgrade_clear_quarantine`（单篇传 `key` / 全库显式传 `all: true`）。

### 2.2 前后端唯一共享状态机（SSOT · `ocr_upgrade_eval/plan.rs`）

| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `up_to_date` | `result_hash` 与目标 `target_upgrade_sig` 一致且无待匹配升级规则 | `已是最新` / `Up to date` | 无须操作 | `up_to_date` |
| `local_rebuildable` | 存在 `raw` 事实且命中零费用本地结构修复规则（不需重跑远程 OCR） | `可本地免费修复` / `Free local rebuild` | 触发 `ocr.rebuild_structure` | `upgrading` → `up_to_date` |
| `needs_reocr` | 命中需重新解析的高成本规则或 `raw` 事实缺失/过期 | `建议重新解析` / `Needs re-OCR` | 查看清单、按需触发 `--force` OCR | `upgrading` → `up_to_date` |
| `quarantined` | 同一 `target_upgrade_sig` 下连续升级失败达到隔离阈值 | `已暂停自动升级` / `Paused (quarantined)` | 展开失败原因（`<details>`）、单篇解除隔离重试 | `local_rebuildable` / `needs_reocr` |
| `conflict_pending` | 论文存在多候选 PDF 未锁定或源 PDF SHA-256 已变化 | `待确认主 PDF` / `PDF conflict` | 选择并锁定主 PDF（`main-pdf set`） | `needs_reocr` / `up_to_date` |

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `ocr.upgrades` | `Immediate`（只读评估） | `{ key? }` → `{ target_sig, counts, local_rebuildable, upgrade_keys[], rules[], quarantined[], needs_reocr[] }` | `[x]` |
| `ocr.rebuild_structure` | `Deferred` / 后台批处理 | `{ keys? \| key? }` → 零费用本地重建 `derived/` 与 `render/`，更新 `result_hash` 与 SQLite | `[x]` |
| `ocr.upgrade_clear_quarantine` | `Immediate`（fail-closed） | `{ key? \| paper_key? \| keys? \| all?: true }` → 单篇精准解除或显式 `all: true` 全库解除，空参数拒绝误清 | `[x]` |
| `sdk.ocr.capability` / `sdk.ocr.doctor` / `sdk.ocr.providers` | `Immediate` / `Deferred` | `{}` → 经 `SdkBridge` 查询受管 `paperforge-ocr-rs` 能力、健康与服务商列表 | `[x]` |
| `ocr conflicts` / `main-pdf list\|set\|unset` | `Immediate` | CLI argv + `--json` → 列出 PDF 冲突或原子更新 `main_pdf_locks` 与数据库 | `[x]` |

- **错误码 → ERP 恢复映射**（遵守 `XC-2026-005`）：
  - 升级失败原因在 `asset-upgrade-card.ts` 经人类化映射展示并把底层 `error_class`/技术字段收口进 `<details>`；
  - `ocr.upgrade_clear_quarantine` 传入空参数时返回参数校验错，杜绝误清全库隔离态；
  - `SdkBridge` 严格注册 OCR 单域，拒绝将 `trans`/`fetch` 混入 OCR SDK 客户端。
- **跨表面同步与三轴预算**（遵守 `XC-2026-002` / `XC-2026-003`）：
  - **存储**：`ocr_conflicts_ops::write_json_atomic` 原子写盘；重建与晋升绝不修改用户手写 `.md` 与 `annotations.jsonl`（`OCR-017`）。
  - **内存与耗时**：`ocr.upgrades` 纯本地文件/DB 评估不触发网络；升级卡片清单超过 20 条默认折叠并展示 `+N 更多` +「展开全部」，防大库 DOM 膨胀。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **OCR 规范产物单源解析（`crates/paperforge-daemon/src/ocr_artifact.rs`）** | 统一解析 `derived`、`fulltext.md`、`structure_tree`、`blocks.structured.jsonl`、图表清单、`result_hash`、`raw` 与翻译就绪目录 | `[x]` | `crates/paperforge-daemon/src/ocr_artifact.rs#resolve_derived_dir` / `#resolve_fulltext_md` / `#resolve_structure_tree` / `#resolve_structured_blocks` / `#resolve_trans_ready_bundle_dir` / `#resolve_figure_inventory` / `#resolve_table_inventory` / `#resolve_result_hash` / `#resolve_raw_truth` / `#read_ocr_manifest` |
| **B2** | **主 PDF 冲突检测、指纹校验与锁定（`crates/paperforge-daemon/src/ocr_conflicts_ops.rs`）** | 多候选 PDF 扫描、SHA-256 指纹、原子写锁表、`formal-library.json` 与 DB 同步更新 | `[x]` | `crates/paperforge-daemon/src/ocr_conflicts_ops.rs#list_ocr_conflicts` / `#resolve_ocr_conflict` / `#try_handle_ocr_conflicts_cli` / `#read_main_pdf_locks` / `#set_main_pdf_lock` / `#sha256_file_fingerprint` |
| **B3** | **受管 OCR SDK 桥接（`crates/paperforge-daemon/src/sdk_bridge.rs`）** | 优先探测同级 `paperforge-ocr-rs`、仅注册 OCR 单域、SDK 事件转为 Daemon 推送 | `[x]` | `crates/paperforge-daemon/src/sdk_bridge.rs#SdkBridge` / `#resolve_standalone_ocr_rs_bin` / `#resolve_managed_ocr_command` / `#ocr_capability` / `#ocr_doctor` / `#ocr_providers` / `#sdk_event_to_daemon_push` |
| **B4** | **声明式资产升级评估与纯规划器（`ocr_upgrade_eval`）** | 引擎基线对齐 `0.2.2`（Wave A 更新 `CURRENT_OCR_ENGINE_VERSION` 与 `ocr-engine.lock.json`）、纯函数 `plan::decision` 分类与隔离管理 | `[x]` | `crates/paperforge-daemon/src/ocr_upgrade_eval.rs#compute_target_upgrade_sig` / `#load_engine_upgrade_manifest` / `#evaluate_vault_ocr_upgrades` / `#handle_ocr_upgrades_native` / `#clear_ocr_upgrade_quarantine_native`、`crates/paperforge-daemon/src/ocr_upgrade_eval/plan.rs#decision`、`crates/paperforge-daemon/src/main.rs`（`ocr.upgrades` / `ocr.rebuild_structure` / `ocr.upgrade_clear_quarantine`） |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **资产升级卡片交互与渐进披露** | 展示规则摘要、超 20 条 `+N 更多` 展开、不确定态 `.is-indeterminate` 进度条、隔离项单篇重试 | `[x]` | `paperforge/plugin/src/views/asset-upgrade-card.ts#renderAssetUpgradeCard` / `#updateAssetUpgradeProgress` |
| **F2** | **L3 文案、按钮样式与错误折叠** | 人类化错误徽章、技术字段收口 `<details>`、按钮统一 `.pf-kit-btn`、0 黑话 | `[x]` | `paperforge/plugin/src/views/asset-upgrade-card.ts` + `paperforge/plugin/styles.css`（已纳入 `DESIGN-AUDIT-MATRIX.md` §E `✅ 达标`） |
| **F3** | **Settings 冲突 `uncertain` 选择器与一键预览** | 候选项标注 `[推荐主稿]` / `[待确认]` / `[补充材料]`；存在 `uncertain` 或 `>=2` 个非 SI 候选时展示提示条，并提供一键打开候选 PDF 预览按钮 | `[x]` | `paperforge/plugin/src/settings.ts`（`formatConflictCandidateOptionLabel`、`ocr-conflict-uncertain-hint`、`ocr-conflict-preview-candidate`）+ `paperforge/plugin/src/client/paperforge-client.ts` + `paperforge/plugin/styles.css` |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | 活 RFC 双向互链与闭环卫生校验 PASS |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | `ocr.upgrades` / `ocr.rebuild_structure` / `ocr.upgrade_clear_quarantine` / `sdk.ocr.*` 100% 注册 PASS |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | **325/325 passed**（含 `ocr_upgrade_eval`、`ocr_conflicts_ops`、`ocr_artifact`、`sdk_bridge` 全部单测） |
| 插件构建、Typecheck、Vitest | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[x]` | **1,467/1,467 passed**（含 `ds4-asset-upgrade-ui.test.ts` 与 Settings V2.1 回归） |

- **真机待确认项**：在真实多 PDF 附件库（含正文 + SI PDF）与老版 OCR 产物库中验证主 PDF 锁定切换与 `0.2.2` 资产升级卡零费用本地重建闭环。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 核验结论与源码锚点 / 处置说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `set_main_pdf_lock` 与 `update_formal_library_entry` 均持 advisory lock；`ocr_upgrade_eval.rs:839-893` 已补 `paperforge.db.write.lock` 与 `bump_vault_state_seq`；`main.rs:141-265` 已将 `sdk.ocr.{capability,doctor,providers}` 迁入 `spawn_deferred_guarded`。 |
| **2. 异常 / 脏数据 / 网络 / 429 / 崩溃恢复** | `✅ 已闭环` | `read_ocr_manifest` 明确上报 `corrupt: true`（`ocr_artifact.rs:285-315`）；`plan::read` 遇畸形 `plan_facts_json` fail-closed 标记 `plan_complete: false`（`ocr_upgrade_eval/plan.rs:297-302`）；`re_ocr` 先移入 `trash/` 写 `manifest.json` 再改状态（`ocr_conflicts_ops.rs:956-978`）。 |
| **3. Windows 平台陷阱** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `ocr_conflicts_ops.rs` 使用 `atomic_write_bytes`、剥离 `//?/` 前缀及 `with_zotero_sqlite_readonly` 避免 Windows Zotero WAL 锁冲突；`sdk_bridge.rs:58, 121-125` 已委托 `resolve_standalone_ocr_rs_bin()` 完整覆盖 `~/.paperforge/bin/paperforge-ocr-rs.exe`。 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `ocr_upgrade_eval.rs` 限制 `MAX_HEALTH_JSON_BYTES = 512 KiB`、`MAX_CANDIDATES_IN_PLAN = 100`，且 `asset-upgrade-card.ts` 超过 20 条默认折叠；`ocr_conflicts_ops.rs:145-157` `pdf_pages_fast` 已加 `64 MiB` 硬上限防大 PDF 内存尖峰。 |
| **5. UX / CJK / 窄视口 / 空态 / 诚实文案** | `✅ 已闭环` | `asset-upgrade-card.ts` 将 `<button>` 置于 `<summary>` 之外合规可访问、隔离错误人类化映射并将底层 `error_class`/`error_code` 收口 `<details>`、`planIncomplete` 时禁用派发仅提供「重新检测」、标题优先从 `formal-library.json`/frontmatter 解析避免裸 key。 |
| **6. 安全 / 凭据 / 权限 / 主权边界** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `SdkBridge` 严守 `["ocr"]` 单域；`ocr.upgrade_clear_quarantine` 空参数 fail-closed 拒清全库；`user_drift` 保护用户手写 `fulltext.md`；`ocr_conflicts_ops.rs:853-859` `resolve_ocr_conflict` 已拒绝含 `/`/`\`/`:`/`.`/`..` 的非法 `key`。 |

### 学术保真 × UX 耦合契约

| **1. 引用公理清单** | | |
| 公理 | 适用条款 | 本组件落位 |
| :--- | :--- | :--- |
| `SCH-004` | `2` 正文主 PDF 与补充材料（SI）角色隔离 | `pdf_role_model.rs`（`kb-ngram-logreg-v2`）+ `ocr_conflicts_ops.rs` 三态排序 |
| `SCH-005` | `1` 原始 PDF 与手写产物零污染 | `main-pdf` 锁只记录选中定位符，`re_ocr` 先移入 `trash/` 备份 |
| `SCHOLARLY-FIDELITY-CORE §三` | 防误判与分类器选型红线（禁裸子串硬判、KB 级轻量模型、三态保守输出） | 零硬编码 SI 词表，内嵌 `models/pdf-role-v1.json`（`9,604 B` / `9,277 B` LF，`300` 残差词汇 n-gram + `7` 结构特征）；清洁解压非图像/非字体内容流提取 `BT...ET` 与 `TJ`；`uncertain` 不降权；支持 `<engine>/models/pdf-role-v1.json`（`≤256 KiB`）热覆盖 |

#### 2. 证据 / 字段溯源矩阵
| 输出字段 / 表面 | `locator / path` | `pages / size_bytes` | `pdf_role` | `is_supplementary` | `role_confidence / model_version` |
| :--- | :-: | :-: | :-: | :-: | :-: |
| `ocr conflicts` `candidates[]` | ✅ | ✅ | ✅ `main_candidate` / `uncertain` / `supplementary` | ✅ 仅高置信 SI 为 `true` | ✅ 概率置信度 + `kb-ngram-logreg-v2` |

#### 3. 保真底线与不确定态诚实表达
| 不确定 / 冲突态 | 后端契约 | UI 表达 |
| :--- | :--- | :--- |
| 医学标题含 `supplementation`/`appendix`/`附件` | 标题词从残差 n-gram 剔除 + `title_fn_overlap`/`title_head_overlap` 负权，判为 `main_candidate` | 绝不把主题含敏感词的主稿误杀为 SI |
| 匿名扫描件 / 未知语言（如中文空流 `补充材料.pdf`） | 输出 `pdf_role: "uncertain"`、`is_supplementary: false`，排位介于主稿与已确认 SI 之间 | Settings 下拉标注 `[待确认]`、显示提示条与一键预览按钮 |
| 匿名文件名（如 `media-1.pdf`）但首页解压流含 `Supplementary Information` | 清洁解压内容流 `h1:*` 特征命中，高置信判为 `supplementary` | 标注 `[补充材料]` 并排在主稿与待确认项之后 |
| `plan_facts_json` 损坏 | `plan_complete: false` fail-closed | 禁用派发仅提供「重新检测」 |

#### 4. 身份归一化与禁静默覆写表
| 场景 | 允许自动操作 | 禁止行为 |
| :--- | :--- | :--- |
| 多附件共存（主稿 + 待确认 + MOESM/SI/补充材料） | 经 `kb-ngram-logreg-v2` 评分按 `main_candidate → uncertain → supplementary` 排序供用户锁定 | 禁止硬编码裸子串词表或按页数静默用 SI 覆盖主 PDF 锁定 |
| 自定义校准权重 | `<engine>/models/pdf-role-v1.json`（`≤256 KiB`，校验有限数与阈值序） | 禁止加载越界/损坏权重，失败自动回退内置 `kb-ngram-logreg-v2` |
| 资产升级 | 优先 `local_rebuildable` 零费用重建 | 禁止修改用户手写 `fulltext.md` 与批注 |

#### 5. 黄金论文样本手检演练 & L1 夹具锚点
| 样本场景 | 预期检查值 | 对应 L1 黄金测试 |
| :--- | :--- | :--- |
| 2 页 `manuscript.pdf`（含 Abstract/DOI）+ 4 页空流 `补充材料.pdf` + 6 页 `41586_2024_MOESM1_ESM.pdf` + 4 页 `pone.0310001.s001.pdf` | `cands[0]` 必为 `manuscript.pdf`（`main_candidate`）；`cands[1]` 为 `补充材料.pdf`（`uncertain`）；`cands[2..]` 均为 `supplementary` | `ocr_conflicts_ops::tests::test_sch004_si_pdf_is_isolated_and_never_outranks_shorter_main_manuscript` |
| 医学标题含 `supplementation`/`appendix`/`附件` | 全部判为 `main_candidate`、`is_supplementary==false`（零假阳性误伤） | `pdf_role_model::tests::test_medical_false_positives_are_never_classified_as_si` |
| 匿名 FlateDecode `media-1.pdf` vs `1-s2.0-*.pdf` | 分别判为 `supplementary`（`p_si>=si_threshold`）与 `main_candidate` | `pdf_role_model::tests::test_opaque_filename_si_detected_via_flate_page1_text` |
| 无文本扫描件 `scan_001.pdf` / 损坏自定义 JSON 权重 | 输出 `uncertain`；损坏 JSON 回退 `kb-ngram-logreg-v2` | `pdf_role_model::tests::test_ambiguous_scanned_pdf_outputs_uncertain_never_falsely_demoted`、`test_custom_kb_model_json_override_loads_and_rejects_corrupt_weights` |
| 真实样本库外部盲测（`1,210` 篇在盘 Zotero PDF，0 篇参与训练） | **221 篇多出版商 OA 实训 + 49 条 PMC OAI SI 标签视图**，5 折 GroupKFold OOF AUROC = `0.99959`（`TP=102/116`, `FP=0/105`）；盲测 `main_candidate=1182` / `uncertain=27 (2.2%)` / `supplementary=1`（`MOESM1_ESM` `0.9320`），**FPR `0/1,206 (0.00%)`**、`5/5` 医学 `supplementation` 论文零误判；Rust `--release` 编译态耗时 `mean=10.343ms / p50=11.242ms / p95=18.938ms / p99=21.360ms / max=51.397ms`（1,210 篇总耗时 `12.68s`）；已知数据缺口：JAMA `Supplemental Online Content.pdf`（首页含完整标题）与中文 SI 样本待后续补入真实 OA 语料再训 | `pdf_role_model::tests::bench_real_zotero_corpus_rust_latency`（`#[ignore]`） |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-30 | `v1.0` | 初建活 RFC（补齐 P1 覆盖盲区） | 全仓审计发现 `crates/paperforge-daemon/src/ocr_conflicts_ops.rs`、`crates/paperforge-daemon/src/ocr_artifact.rs`、`crates/paperforge-daemon/src/sdk_bridge.rs`、`ocr_upgrade_eval/` 与 `views/asset-upgrade-card.ts` 尚未归属正式 RFC | 拆立 `FS-2026-001C` 承接 OCR 产物/冲突/SDK 桥接/增量升级全栈职责，同步 Wave A `CURRENT_OCR_ENGINE_VERSION = "0.2.2"` 更新，并与 `FS-2026-001A`、`FS-2026-005A/C`、`XC-2026-002/003/005` 建立双向互链 | 补齐 `LIB-004`、`READ-007`、`OCR-004..012/015..017/019` PBC 契约映射 | `22bea4ea` |
| 2026-12-30 | `v1.1-loop2` | Loop 2 六维源码深审 | 逐行深审产物解析、冲突裁决、SDK 桥接与升级评估全链路 | 定位 3 项 P1 盲区（`ocr_upgrade_eval.rs:835-866` 缺写锁与 `state_seq`、`sdk_bridge.rs:58-76` 漏探 `~/.paperforge/bin/` + `main.rs:1009-1025` `Immediate` 阻塞、`ocr_conflicts_ops.rs:145-173,845-852` 无界 PDF 读与 `key` 穿越校验）并补齐 §0 与 6 维矩阵 | 已全部于 `v1.2-loop2-closed` 修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 3 项 OCR 升级/SDK/冲突 P1 盲区 | `ocr_upgrade_eval.rs:839-893`、`sdk_bridge.rs:58,121-125`、`main.rs:141-265`、`ocr_conflicts_ops.rs:145-157,853-859` 落地修复并补单测 | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** + IPC **87 CLI / 58 RPC / 2 job** 全绿 | `working-tree` |
| 2026-12-30 | `v1.3-sch004-batch3` | 学术保真 `SCH-004` 深审闭环 | 新增 `classify_pdf_role` 隔离中英文 SI/MOESM/appendix 并确保主稿候选恒排在补充材料之前 | `ocr_conflicts_ops.rs`；回填 5 表耦合契约并升 `rigor.domain: done` | 新增 Rust 黄金测试并全套门禁复核通过 | `working-tree` |
| 2026-12-30 | `v1.4-kb-pdf-role-model` | 防误判规范落地 & KB 级模型升级 | 去除裸子串误伤医学标题词风险（`supplementation`/`appendix`/`附件`） | 新增 `pdf_role_model.rs`（`kb-logreg-v1` 8 特征逻辑回归 + FlateDecode 首页提取 + 三态 `main_candidate`/`uncertain`/`supplementary`），支持 `<engine>/models/pdf-role-v1.json` | 新增 4 条 `pdf_role_model` 防误判黄金测试 | `working-tree` |
| 2026-12-30 | `v1.5-kb-ngram-v2-and-uncertain-ui` | 纯学习模型去硬编码 + 清洁流提取 + 前端预览闭环 | 去除 `kb-logreg-v1` 固定 SI 词表，修复原始 PDF 二进制流误扫 `BT...ET` 噪声 bug，并补齐 Settings 冲突待确认选择体验 | 训练 `models/pdf-role-v1.json`（`9.4 KB` / `kb-ngram-logreg-v2`）：221 篇真实多出版商 OA PDF + 49 条 PMC OAI SI 标签视图，5 折 GroupKFold OOF AUROC `0.99959`；盲测 1,210 篇 Zotero PDF 获 `0/1,206 FPR`、`27 (2.2%)` 待确认、Python/Rust 100% 位级一致；Rust `--release` `mean=10.34ms / p50=11.24ms / p95=18.94ms`；新增 Settings `uncertain` 提示与一键预览按钮 | Rust 单测 350/350 + `--release` 基准 + Vitest + Preflight + `homectl check` 全绿 | `working-tree` |
