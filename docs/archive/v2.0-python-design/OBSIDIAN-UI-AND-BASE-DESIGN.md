# PaperForge Obsidian UI 与 Base 视图设计规范（已合并至唯一权威文档）

> **本文档已整合至唯一权威设计系统**，避免同一仓库多份设计文档前后冲突：
>
> - **唯一权威设计系统（宪法与全部交互规范）**：[docs/DESIGN-SYSTEM.md](DESIGN-SYSTEM.md)
> - **全组件 UX 规范对标与缺口追踪矩阵**：[docs/DESIGN-AUDIT-MATRIX.md](DESIGN-AUDIT-MATRIX.md)
>
> ### 附：组件驱动文档截图渲染管线
>
> 如需重绘 `docs/images/ui-states/` 下的 13 张 `@2x` Retina 状态参考图，可在仓库根目录执行：
>
> ```bash
> python3 scripts/dev/render_obsidian_ui_docs.py
> ```
>
> 管线组成：`scripts/dev/render_obsidian_ui_docs.py`（编排）、`scripts/dev/_obsidian_ui_showcase.ts`（场景构造）、`scripts/dev/_obsidian_browser_shim.ts`（Obsidian 运行时垫片）。
