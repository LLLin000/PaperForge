# PaperForge Historical Documentation Archive

本目录存放已完成历史使命、被当前 **Zero-Python Rust Core（v2.1.14 / ADR-024）** 架构与活 RFC 体系替代的历史手册、Python 时代设计草案、迁移指南与早期审计快照。

> **当前权威事实来源（SSOT）**：
> - 顶层文档导航：[docs/README.md](../README.md)
> - 活 RFC 与跨切面契约中心：[docs/rfcs/README.md](../rfcs/README.md)
> - 零 Python Rust 系统架构：[docs/ARCHITECTURE.md](../ARCHITECTURE.md)
> - 视觉与交互设计系统：[docs/DESIGN-SYSTEM.md](../DESIGN-SYSTEM.md)
> - 产品行为契约门禁台账：[docs/PRODUCT-BEHAVIOR-CONTRACT.md](../PRODUCT-BEHAVIOR-CONTRACT.md)
> - 开发交接与决策日志：[docs/HANDOFF.md](../HANDOFF.md)

---

## 归档子目录总览

| 目录 / 文件 | 历史时期与内容 | 当前替代文档（SSOT） |
| :--- | :--- | :--- |
| [handbook-v2.0-python/](handbook-v2.0-python/README.md) | Python Core v2.0 时代的 15 章专题分册与单文件编译版 `PAPERFORGE-TECHNICAL-REFERENCE.md` | [docs/ARCHITECTURE.md](../ARCHITECTURE.md)、[docs/rfcs/README.md](../rfcs/README.md) |
| `v2.0-python-design/` | 2026-08/09 Python Core 权威过渡期设计稿（7 份 `design-*.md`、`BACKEND-FRONTEND-CONTRACT-MAPPING.md`、`ux-contract.md`、`OBSIDIAN-UI-AND-BASE-DESIGN.md`、`runtime-storage-consolidation.md`、`implementation-map-python-core-authority.md`、`maintainer-guide.md`） | [docs/rfcs/README.md](../rfcs/README.md)、[docs/DESIGN-SYSTEM.md](../DESIGN-SYSTEM.md)、[CONTRIBUTING.md](../../CONTRIBUTING.md) |
| `historical/` | 历史快照：v2.0.37 验收报告、`2026-09-18` 交互审计、`research/` 研究矩阵、`prototypes/` 早期原型、`2.0.0-candidate.json`、旧版 OCR 审计报告（`historical/ocr/`、`ocr-pipeline.html`）以及 `MIGRATION-v1.2.md` / `MIGRATION-v1.4.md` | [docs/update-upgrade.md](../update-upgrade.md)、[docs/ocr/paperforge-ocr-engine.md](../ocr/paperforge-ocr-engine.md) |

---

## 早期单文件归档（v1.x / v2.0 初期）

| 文件 | 历史主题 | 当前替代文档 |
| :--- | :--- | :--- |
| `CONSISTENCY-CHECKLIST.md` | 早期人工一致性核对清单 | `scripts/preflight.py` & `scripts/consistency_audit.py` |
| `LAYOUT-PLAN.md` | 早期目录布局规划草案 | [docs/ARCHITECTURE.md](../ARCHITECTURE.md) |
| `OBJECT-LIFECYCLE-BASELINE.md` | 2026-11 对象生命周期基线快照 | [docs/OBJECT-LIFECYCLE-CONTRACT.md](../OBJECT-LIFECYCLE-CONTRACT.md) |
| `OBJECT-LIFECYCLE-QUALITY-REPORT-2026-11-08.md` | 2026-11-08 语料质量评估报告 | [docs/ocr/paperforge-ocr-engine.md](../ocr/paperforge-ocr-engine.md) |
| `OBJECT-MIGRATION-DRYRUN-2026-11-08.md` | 2026-11-08 对象迁移演练日志 | [docs/ocr/paperforge-ocr-engine.md](../ocr/paperforge-ocr-engine.md) |
| `TABLE-STRUCTURE-DECISION.md` | 早期表格结构选型记录 | [docs/ocr/paperforge-ocr-engine.md](../ocr/paperforge-ocr-engine.md) |
| `cli-acceptance-harness.md` | 早期 CLI 验收测试草案 | [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md) |
| `design-v2-version-history-panel.md` | v2 版本历史面板设计草案 | [docs/rfcs/FS-2026-007C-ocr-version-history-and-restore.md](../rfcs/FS-2026-007C-ocr-version-history-and-restore.md) |
| `design-version-history-panel.excalidraw` / `.svg` | v2 版本历史面板线框图 | [docs/DESIGN-SYSTEM.md](../DESIGN-SYSTEM.md) |
| `ocr-rebuild-equivalence.md` | OCR Rebuild 等价性验证笔记 | [docs/ocr/paperforge-ocr-engine.md](../ocr/paperforge-ocr-engine.md) |
| `plan-python-action-contract.md` | Python Action 契约实施计划 | [docs/rfcs/BE-2026-009A-daemon-ipc-transport-and-route-coverage.md](../rfcs/BE-2026-009A-daemon-ipc-transport-and-route-coverage.md) |
| `prd-v2-search-rebuild-ux.md` | v2 搜索与重建 UX PRD | [docs/rfcs/FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](../rfcs/FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md) |
| `prd-v3-search-performance.md` | v3 搜索性能 PRD | [docs/rfcs/FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md](../rfcs/FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md) |
| `spec-thin-client-cutover.md` | Thin-Client 割接规范 | [docs/ARCHITECTURE.md](../ARCHITECTURE.md) |
