# PaperForge 文档总导航（Documentation Index）

> PaperForge **v2.1.14（Zero-Python Rust Core / ADR-024）** 面向**研究者 / 终端用户**、**系统维护者**与 **AI Agent** 的权威文档总入口。
>
> - 快速上手：[新手入门指南](getting-started.md) · [中文内置引导](help/zh/guide.md) · [English Guide](help/en/guide.md)
> - 开发与真机交接：[开发交接指南与决策日志（HANDOFF）](HANDOFF.md)
> - 活 RFC 与跨切面契约：[Living RFCs Hub](rfcs/README.md)

---

## 1. 用户指南与安装运维（面向终端用户）

| 文档 | 用途说明 |
| :--- | :--- |
| [新手入门指南](getting-started.md) | Zero-Python 一键启用、Zotero 只读直连、6-Tab 设置、Fetch + WebVPN 与 PDF 精读入门 |
| [用户完整手册](user-manual.md) | PaperForge Hub（`[表格 \| 卡片]` + SQLite 课题树）、实时双语翻译与重构阅读器、悬浮球、检索与 16 工具 MCP 全流程 |
| [安装指南](../INSTALLATION.md) | Obsidian 插件 Express Setup、独立 `paperforge-daemon` 二进制与 AI Agent 零 Python 安装入口 |
| [CLI / RPC / MCP 命令参考](COMMANDS.md) | `paperforge-daemon` 独立子命令、原生 JSON-RPC 路由族与全部 16 个 MCP 工具速查 |
| [AI Agent 安装引导（中文）](ai-agent-setup-guide-zh.md) / [English](ai-agent-setup-guide.md) | 零 Python 环境下 Claude Code / Codex（TOML）/ Cursor / Windsurf 的 MCP 与离线 Skills 一键部署指南 |
| [常见问题排查](troubleshooting.md) | Zotero 只读同步、OCR 与自动向量、WebVPN Chrome 解锁、Windows 伴生更新与进程退出排障 |
| [升级与更新指南](update-upgrade.md) | 插件、Rust Daemon、4 个伴生二进制升级，以及 v1.5 老库排他屏障迁移与无损回滚 |
| [中文内置帮助](help/zh/guide.md) / [中文 FAQ](help/zh/faq.md) | Obsidian 插件内嵌中文使用说明与常见问题原文 |
| [English Help Guide](help/en/guide.md) / [English FAQ](help/en/faq.md) | Obsidian 插件内嵌英文使用说明与常见问题原文 |

---

## 2. 工程架构、活 RFC 与质量契约（面向维护者与 AI Agent）

| 文档 | 权威范围（SSOT） |
| :--- | :--- |
| [开发交接指南与决策日志（HANDOFF）](HANDOFF.md) | 当前 `v2.1.14` 主干与 6 子库状态、不可逆决策日志（`D-1`–`D-10`）、全栈验证命令与 Windows/Electron 真机验收清单 |
| [完整开发流程与三层闭环工程规范](DEVELOPMENT-WORKFLOW.md) | `T0`–`T3` 需求分级、三条拆分红线、五阶段门禁、外/中/内三层嵌套闭环与 4 步 PDCA 进化铁律 |
| [活 RFC 总台账与跨切面契约中心（Living RFCs）](rfcs/README.md) | 全仓 7 份跨切面/仲裁契约（`XC-2026-001..007`）+ 原子功能活 RFC 与 5 套模板（受双向互链门禁约束） |
| [系统架构概览](ARCHITECTURE.md) | Zero-Python Rust Core（`paperforge-daemon` + `paperforge-reconstruct`）、4 伴生 Rust 二进制、统一 SQLite `paperforge.db` 课题整理与 ADR-001..024 演进记录 |
| [跨平台安装与热更新架构](INSTALL-AND-UPDATE-ARCHITECTURE.md) | `paperforge-daemon` + `~/.paperforge/bin/` 伴生分发、Windows 原子重试替换（`replaceFileAtomicWithRetry`）、`minEngineVersion` 与离线 Skills 打包机制 |
| [PaperForge-ocr 独立 Rust 引擎说明](ocr/paperforge-ocr-engine.md) | 纯 Rust `paperforge-ocr-rs v0.2.2` 的 5 层冻结 IR、多栏重排、图表合图、零费用本地结构重建与 CLI 契约 |
| [视觉与交互设计系统（唯一权威）](DESIGN-SYSTEM.md) | AsterLab C1 + 混合原生宪法、6 状态标准标签、异步/持久撤销 Toast/无障碍规范与 Do/Don't 门禁 |
| [全组件 UX 规范对标与缺口追踪表](DESIGN-AUDIT-MATRIX.md) | 覆盖 42 个前端组件的实时落地状态、源码行级证据与持续迭代清单 |
| [产品行为契约（Product Behavior Contract）](PRODUCT-BEHAVIOR-CONTRACT.md) | 受 `scripts/contracts_lint.py` 棘轮约束的用户可见行为契约台账与变更影响映射 |
| [OCR 对象生命周期契约](OBJECT-LIFECYCLE-CONTRACT.md) | Figure / Table / Provenance 状态迁移契约 |
| [Reconcile 扩展契约](RECONCILE-EXTENSION-CONTRACT.md) | Reconcile 只读发现者与冻结变更通道约定 |
| [PDF 阅读器与宿主性能基准](PERFORMANCE-BENCHMARK.md) | 可复现的 Vitest / Chromium CDP 性能测试规范与指标台账 |
| [贡献与发版指南](../CONTRIBUTING.md) | 分支规范、本地与 CI 对齐的 L0–L5 门禁及 Rust/Plugin 补丁发版 SOP |

---

## 3. 架构决策记录（ADR）与专项审计

- **ADR 目录**：`docs/adr/`（包含 `0001`–`0006` 及已标明 `SUPERSEDED by ADR-024` 的历史 [python-core-authority.md](adr/python-core-authority.md)）。
- **活跃审计与发版验收**：[后端审计框架（PBAF）](audits/BACKEND-AUDIT-FRAMEWORK.md)、[发布验收基线](audits/RELEASE-ACCEPTANCE.md)。

---

## 4. 历史归档资料

Python Core v2.0 时代的 15 章专题分册（`handbook-v2.0-python/`）、过渡期设计草案（`v2.0-python-design/`）以及 v1.2/v1.4 迁移指南与历史快照（`historical/`）已统一收归 **[docs/archive/README.md](archive/README.md)**，不再作为现行实现依据。
