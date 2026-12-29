# PaperForge 需求文档总台账（Living Specs Registry）

> 本目录存放 PaperForge 全仓所有 T1/T2/T3 级别需求的**活体需求与闭环设计文档**，受 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md) 与 `scripts/check_closed_loop_hygiene.py` 自动化门禁约束。
>
> **核心理念**：每完成一项功能，这里就会沉淀下一份**外环完整、中环精确到源码锚点、内环附实测验证**的精美活文档。今后无论过了多久，遇到真机 Bug 或要做二期演进，**直接打开对应 Spec 即可从设计真源出发续干**。

---

## 1. 模板选型速查（独立维护）

| 模板 | 类型 | 适用级别 | 何时选用 |
| :--- | :---: | :---: | :--- |
| [templates/frontend-spec.md](templates/frontend-spec.md) | `frontend` | `T2` | 纯前端视图、UIKit 组件、CSS 布局、交互/阅读器/快捷键/动效改造（不改跨端 IPC） |
| [templates/backend-spec.md](templates/backend-spec.md) | `backend` | `T2` | 纯后端 Rust Daemon / Reconstruct / 伴随引擎算法、SQLite 存储、外网治理、后台任务（不改前端协议） |
| [templates/fullstack-spec.md](templates/fullstack-spec.md) | `fullstack` | `T3` | 前后端融合：新增/修改 IPC 路由、跨多表面状态联动、核心工作流闭环、升级/迁移/架构演进 |
| [templates/hotfix-card.md](templates/hotfix-card.md) | `hotfix` | `T1` | 单模块缺陷修复或局部微增强（强制走 4 步 PDCA：根因 + 横向清扫 + 回归锁死 + 规范反哺） |

---

## 2. 使用与维护铁律

1. **命名规范**：`docs/specs/PF-YYYYMMDD-<kebab-slug>.md`（例如 `PF-20261229-pdf-toolbar-closed-loop.md`），并与文件头部的 `spec_id` 完全一致。
2. **状态流转**：`draft` → `review` → `approved`（外环冻结，此时方可写代码）→ `in_progress`（边做边同步中环源码锚点）→ `verifying`（跑双层验证并回填实测数据）→ `shipped`（全文 0 `TBD`、0 未勾阻断项，合并归档）。
3. **禁止事后补写**：实现过程中若调整了字段、状态或交互，必须在同一提交中同步修订 Spec，保证代码与文档零漂移。
4. **从旧 Spec 发起二期或修 Bug**：
   - 小修（T1）：直接在原 Spec 的「第五章 · 迭代与问题溯源日志」追加一条 `Revision / PDCA` 记录，或另建 `hotfix-card` 并在 `related_specs` 指向原 Spec。
   - 大改（T2/T3）：新建 Spec，在 `related_specs` 中双向互链，明确新旧行为边界。

---

## 3. 需求台账（Active & Shipped Ledger）

> 新建或结项任何 Spec 时，必须同步登记或更新下表状态。

| Spec ID | 标题 | 类型 | 级别 | 当前状态 | 目标版本 | 文档链接 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `PF-20261229-fs-ocr-embed-status-convergence` | OCR 解析 → 自动建向量 → 五表面状态单一真源闭环 | `fullstack` | `T3` | `verifying` | `2.1.14` | [查看文档](PF-20261229-fs-ocr-embed-status-convergence.md) |
| `PF-20261229-fs-fetch-webvpn-closed-loop` | 文献抓取（Fetch）× 校园网 WebVPN 登录墙、模糊校对与单篇重试闭环 | `fullstack` | `T3` | `verifying` | `2.1.14` | [查看文档](PF-20261229-fs-fetch-webvpn-closed-loop.md) |
| `PF-20261229-fe-pdf-reader-translation-viewport` | PDF 原文 / 实时并排翻译 / 重构阅读器视口缩放、工具栏与暗色护图闭环 | `frontend` | `T2` | `verifying` | `2.1.14` | [查看文档](PF-20261229-fe-pdf-reader-translation-viewport.md) |
| `PF-20261229-fs-base-organizer-zotero-sync` | PaperForge Hub（Base 表格/卡片）× 项目文件树 × Zotero 只读同步与 PF-INBOX 闭环 | `fullstack` | `T3` | `verifying` | `2.1.14` | [查看文档](PF-20261229-fs-base-organizer-zotero-sync.md) |
| `PF-20261229-fs-settings-onboarding-credentials-runtime` | 设置中心 V2.1（六标签）、首次极速引导、凭据持久化与伴随热更新闭环 | `fullstack` | `T3` | `in_progress` | `2.1.14` | [查看文档](PF-20261229-fs-settings-onboarding-credentials-runtime.md) |
| `PF-20261229-fs-search-related-evidence-citations` | 混合检索（FTS5 + ONNX）、Spotlight / 关联文献星图、证据对比与引用插入闭环 | `fullstack` | `T3` | `in_progress` | `2.1.14` | [查看文档](PF-20261229-fs-search-related-evidence-citations.md) |
| `PF-20261229-fs-annotations-living-memory-versions` | 无损 PDF 批注（Sidecar JSONL）、Living Memory Card、研究记录与版本恢复闭环 | `fullstack` | `T3` | `in_progress` | `2.1.14` | [查看文档](PF-20261229-fs-annotations-living-memory-versions.md) |
| `PF-20261229-fs-vault-upgrade-storage-maintenance` | Vault 升级迁移、孤儿文献清理、存储空间浏览器与诊断维修闭环 | `fullstack` | `T3` | `in_progress` | `2.1.14` | [查看文档](PF-20261229-fs-vault-upgrade-storage-maintenance.md) |
| `PF-20261229-be-mcp-skills-cli-protocol` | Rust MCP 服务、零依赖 Skills Hub 与 Daemon IPC/CLI 传输协议闭环 | `backend` | `T2` | `in_progress` | `2.1.14` | [查看文档](PF-20261229-be-mcp-skills-cli-protocol.md) |
