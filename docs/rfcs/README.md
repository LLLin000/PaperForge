# PaperForge 活 RFC 总台账与跨切面契约中心（Living RFCs Registry）

> 本目录（`docs/rfcs/`）是 PaperForge 全仓所有**跨切面/仲裁契约（`XC-`）**与**原子功能活 RFC（`FE/BE/FS/HF-`）**的唯一权威台账，受 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md) 与 `scripts/check_closed_loop_hygiene.py` 自动化门禁约束（强制校验元数据、状态闸门与 `related_rfcs` **严格双向互链**）。

---

## 1. 三条不可违反的 RFC 拆分红线

凡在写/审活 RFC 过程中发现以下任一情况，**严禁硬塞进单一功能文档或在两份 RFC 里各自重复定义**，必须立刻拆成独立文件并在关联文档 `related_rfcs` 中**双向互链**：

1. **跨 ≥2 个产品域/表面的共享机制** → 拆为 `docs/rfcs/XC-2026-NNN-<slug>.md`（如全局 `LayerStack` Esc 退栈、跨表面单一真源总线、并发锁与原子 IO、Daemon 调度与取消、错误 ERP 降级）。
2. **两份 RFC 对同一状态/手势/数据存在控制权冲突** → 拆为独立 `XC-2026-NNN-<slug>.md` 仲裁契约（如双模阅读器视口手势 vs 批注撤销栈；用户 `.md` 笔记主权 vs Zotero 只读与升级/回收站边界）。
3. **组件族内某单个子组件状态机极其复杂、拥有独立成熟度周期** → 从族中升格拆为带后缀字母的独立原子文件（如 `FE-2026-003A / 003B / 003C`、`FS-2026-005A / 005B / 005C`）。

---

## 2. 模板选型速查（5 套独立维护）

| 模板文件 | 类型 | 命名规范 | 适用场景 |
| :--- | :---: | :--- | :--- |
| [templates/xc-contract.md](templates/xc-contract.md) | `xc` | `XC-YYYY-NNN-<slug>.md` | 跨 ≥2 域共享机制或控制权仲裁契约（T3） |
| [templates/frontend-rfc.md](templates/frontend-rfc.md) | `frontend` | `FE-YYYY-NNN[A-Z]-<slug>.md` | 纯前端原子视图 / 子组件 / 交互引擎（T2） |
| [templates/backend-rfc.md](templates/backend-rfc.md) | `backend` | `BE-YYYY-NNN[A-Z]-<slug>.md` | 纯后端 Rust 模块 / MCP / Skills / 传输协议（T2） |
| [templates/fullstack-rfc.md](templates/fullstack-rfc.md) | `fullstack` | `FS-YYYY-NNN[A-Z]-<slug>.md` | 前后端融合原子功能（T3） |
| [templates/hotfix-card.md](templates/hotfix-card.md) | `hotfix` | `HF-YYYY-NNN-<slug>.md` | T1 缺陷 1 页 4 步 PDCA 闭环修复卡 |

---

## 3. 表 A：跨切面共享机制与控制权仲裁契约（7 份 `XC-`）

| RFC ID | 类型 | 标题 | 当前状态 | 文档链接 |
| :--- | :---: | :--- | :---: | :--- |
| `XC-2026-001-layerstack-focus-lightbox` | 共享机制 | 全局 `LayerStack` Esc 退栈 × 快捷键/IME × 焦点归位 × 三套灯箱统一契约 | `verifying` | [查看](XC-2026-001-layerstack-focus-lightbox.md) |
| `XC-2026-002-cross-surface-state-ssot` | 共享机制 | 跨表面单一真源总线（`paperforge:state-changed` × `vault_state_seq` × 6 态词表 × 缓存指纹） | `in_progress` | [查看](XC-2026-002-cross-surface-state-ssot.md) |
| `XC-2026-003-storage-locks-atomic-io-recovery` | 共享机制 | SQLite / Sidecar 并发写锁、原子 IO、坏文件保护与 `exclusive_barrier` 契约 | `in_progress` | [查看](XC-2026-003-storage-locks-atomic-io-recovery.md) |
| `XC-2026-004-daemon-dispatch-cancel-lifecycle` | 共享机制 | Daemon 非阻塞调度（`Immediate` vs `Deferred`）、协作取消与子进程生命周期契约 | `in_progress` | [查看](XC-2026-004-daemon-dispatch-cancel-lifecycle.md) |
| `XC-2026-005-error-erp-honest-degradation` | 共享机制 | 统一 `ErrorCode` → L3 ERP 恢复、禁假绿探针与 5 类空态分治契约 | `in_progress` | [查看](XC-2026-005-error-erp-honest-degradation.md) |
| `XC-2026-006-reader-viewport-vs-annotations-arbitration` | 控制权仲裁 | 双模阅读器（PDF/并排译文/重构 iframe）视口手势 vs 批注高亮与撤销栈控制权仲裁 | `in_progress` | [查看](XC-2026-006-reader-viewport-vs-annotations-arbitration.md) |
| `XC-2026-007-human-sovereign-notes-and-zotero-boundary` | 控制权仲裁 | 用户 `.md` 笔记主权（D-2/D-3）× Zotero 只读边界 × 升级/回收站写删保护仲裁 | `in_progress` | [查看](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md) |

---

## 4. 表 B：全系统原子功能活 RFC 台账（24 份 `FE / BE / FS` · 100% 覆盖）

| RFC ID | 产品域 | 类型 | 级别 | 当前状态 | 关联 `XC-` 契约 | 文档链接 |
| :--- | :--- | :---: | :---: | :---: | :--- | :--- |
| `FS-2026-001A-ocr-execution-and-auto-embed` | 001 OCR 与向量 | `fullstack` | `T3` | `verifying` | `XC-002, 004` | [查看](FS-2026-001A-ocr-execution-and-auto-embed.md) |
| `FS-2026-001B-five-surface-status-and-activity-queue` | 001 OCR 与向量 | `fullstack` | `T3` | `verifying` | `XC-002, 005` | [查看](FS-2026-001B-five-surface-status-and-activity-queue.md) |
| `FS-2026-002A-fetch-fuzzy-search-queue-and-filing` | 002 文献抓取 | `fullstack` | `T3` | `verifying` | `XC-002, 004, 005` | [查看](FS-2026-002A-fetch-fuzzy-search-queue-and-filing.md) |
| `FS-2026-002B-webvpn-chrome-unlock-and-status-sync` | 002 文献抓取 | `fullstack` | `T3` | `verifying` | `XC-002, 004` | [查看](FS-2026-002B-webvpn-chrome-unlock-and-status-sync.md) |
| `FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar` | 003 阅读器族 | `frontend` | `T2` | `verifying` | `XC-001, 006` | [查看](FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar.md) |
| `FE-2026-003B-live-translation-overlay-and-side-by-side` | 003 阅读器族 | `frontend` | `T2` | `verifying` | `XC-005, 006` | [查看](FE-2026-003B-live-translation-overlay-and-side-by-side.md) |
| `FE-2026-003C-reconstruct-reflowable-reader` | 003 阅读器族 | `frontend` | `T2` | `verifying` | `XC-001, 005, 006` | [查看](FE-2026-003C-reconstruct-reflowable-reader.md) |
| `FE-2026-004A-paperforge-hub-table-cards-and-trees` | 004 Hub 与整理 | `frontend` | `T2` | `verifying` | `XC-001, 002, 005` | [查看](FE-2026-004A-paperforge-hub-table-cards-and-trees.md) |
| `FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm` | 004 Hub 与整理 | `fullstack` | `T3` | `verifying` | `XC-002, 003, 007` | [查看](FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm.md) |
| `BE-2026-004C-zotero-readonly-sync-and-easyscholar` | 004 Hub 与整理 | `backend` | `T2` | `verifying` | `XC-003, 004, 007` | [查看](BE-2026-004C-zotero-readonly-sync-and-easyscholar.md) |
| `FS-2026-005A-settings-v21-tabs-and-config-mirror` | 005 设置与运行时 | `fullstack` | `T3` | `in_progress` | `XC-002, 005` | [查看](FS-2026-005A-settings-v21-tabs-and-config-mirror.md) |
| `FE-2026-005B-express-onboarding-and-welcome` | 005 设置与运行时 | `frontend` | `T2` | `in_progress` | `XC-001` | [查看](FE-2026-005B-express-onboarding-and-welcome.md) |
| `FS-2026-005C-credentials-keyring-and-companion-updater` | 005 设置与运行时 | `fullstack` | `T3` | `in_progress` | `XC-004, 005` | [查看](FS-2026-005C-credentials-keyring-and-companion-updater.md) |
| `FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter` | 006 检索与研读 | `fullstack` | `T3` | `in_progress` | `XC-004, 005` | [查看](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md) |
| `FS-2026-006B-spotlight-quick-switcher-and-citations` | 006 检索与研读 | `fullstack` | `T3` | `in_progress` | `XC-001, 002, 005` | [查看](FS-2026-006B-spotlight-quick-switcher-and-citations.md) |
| `FS-2026-006C-related-papers-and-evidence-comparison` | 006 检索与研读 | `fullstack` | `T3` | `in_progress` | `XC-002` | [查看](FS-2026-006C-related-papers-and-evidence-comparison.md) |
| `FS-2026-007A-lossless-sidecar-annotations-and-margin-rail` | 007 批注与记忆 | `fullstack` | `T3` | `in_progress` | `XC-001, 002, 003, 006` | [查看](FS-2026-007A-lossless-sidecar-annotations-and-margin-rail.md) |
| `FS-2026-007B-living-memory-card-and-research-records` | 007 批注与记忆 | `fullstack` | `T3` | `in_progress` | `XC-001, 002, 003, 007` | [查看](FS-2026-007B-living-memory-card-and-research-records.md) |
| `FS-2026-007C-ocr-version-history-and-restore` | 007 批注与记忆 | `fullstack` | `T3` | `in_progress` | `XC-001, 003` | [查看](FS-2026-007C-ocr-version-history-and-restore.md) |
| `FS-2026-008A-vault-migration-barrier-and-rollback` | 008 升级与存储 | `fullstack` | `T3` | `in_progress` | `XC-003, 004, 007` | [查看](FS-2026-008A-vault-migration-barrier-and-rollback.md) |
| `FS-2026-008B-storage-explorer-trash-orphans-and-repair` | 008 升级与存储 | `fullstack` | `T3` | `in_progress` | `XC-003, 005, 007` | [查看](FS-2026-008B-storage-explorer-trash-orphans-and-repair.md) |
| `BE-2026-009A-daemon-ipc-transport-and-route-coverage` | 009 协议与扩展 | `backend` | `T2` | `in_progress` | `XC-004` | [查看](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md) |
| `BE-2026-009B-rust-mcp-server-and-probe` | 009 协议与扩展 | `backend` | `T2` | `in_progress` | `XC-005` | [查看](BE-2026-009B-rust-mcp-server-and-probe.md) |
| `BE-2026-009C-zero-dependency-skills-hub-and-distribution` | 009 协议与扩展 | `backend` | `T2` | `in_progress` | — | [查看](BE-2026-009C-zero-dependency-skills-hub-and-distribution.md) |
