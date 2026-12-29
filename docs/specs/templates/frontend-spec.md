---
spec_id: PF-YYYYMMDD-fe-slug
title: "<简洁明确的前端功能/组件名称>"
type: frontend
tier: T2
status: draft # draft | review | approved | in_progress | verifying | shipped
owner: "<维护者 / Agent>"
created: YYYY-MM-DD
updated: YYYY-MM-DD
target_version: "2.1.x"
pr_or_commit: "TBD"
related_specs: []
contracts: [] # 对应 docs/PRODUCT-BEHAVIOR-CONTRACT.md 中的稳定 ID
---

# [FE] <功能 / 组件名称> 需求与闭环设计文档

> **使用说明**：本模板适用于纯前端（Obsidian 插件视图、UIKit 组件、交互/阅读器/样式改造，不改动 Rust IPC 契约）的 T2 需求。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../../DEVELOPMENT-WORKFLOW.md)，视觉与交互底线见 [docs/DESIGN-SYSTEM.md](../../DESIGN-SYSTEM.md)。
> **同步铁律**：外环章节在开工前冻结（`status: approved`）；中环与内环在编码和验证期间实时填写真实源码锚点与实测证据；交付时全文不得残留 `TBD` 或未勾阻断项。

---

## 一、背景、目标与边界（Stage 0）

### 1.1 用户痛点与业务价值
- **真实场景**：<研究者在什么步骤、遇到了什么卡点？>
- **预期体验效果**：<完成后研究者直观感受到什么改善？>

### 1.2 范围与明确的非目标（Non-Goals）
- **本次包含（In Scope）**：
  - <条目 1>
- **本次明确不做（Non-Goals）**：
  - <条目 1 — 防止需求蔓延>

---

## 二、外环：业务流与交互闭环设计（Stage 1 · 开工前冻结）

### 2.1 面包板连线（Breadboarding: Places → Affordances → Connections）
> 每个按钮、右键菜单、快捷键、筛选器都必须连到明确结果与终态，严禁悬空入口或死胡同。

| 所在表面（Place） | 交互触点（Affordance） | 触发条件 / 禁用条件 | 执行中反馈 | 终态去向（Connection） | 异常出口（ERP） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `<Base / Companion / PDF / Orb / Settings>` | `<按钮 / 菜单 / 快捷键>` | `<何时可见/隐藏/禁用>` | `<骨架 / 进度 / 锁防连点>` | `<终态 UI + 焦点位置>` | `<失败提示 + 重试/修复动作>` |

### 2.2 全状态 × 事件矩阵（UI Stack 5+N 态 + 4 类空态分治）
> 严禁把“首次空 / 筛选无结果 / 已清空 / 真实报错”混写成同一句“暂无数据”；严禁出现布尔值拼装导致的非法态。

- **显式状态枚举**：`idle | loading | running | partial | empty_first_use | empty_no_results | empty_cleared | error | done`

| 当前状态 | 用户/系统事件 | 目标状态 | 界面呈现与关键文案（L3 ≤14 字） | 下一步唯一清晰动作 |
| :--- | :--- | :--- | :--- | :--- |
| `loading` | 首次拉取 / 切换视图 | `idle / empty_* / error` | `<骨架屏或真实进度，绝不提前闪现“暂无数据”>` | `<支持取消或等待>` |
| `empty_first_use` | 尚无任何数据 | `idle` | `<引导说明>` | `<主 CTA，如去同步/去导入>` |
| `empty_no_results` | 筛选/搜索 0 命中 | `idle` | `<明确提示“当前筛选无结果”>` | `<一键重置筛选>` |
| `empty_cleared` | 待办/收件箱已清空 | `done` | `<正向确认已处理完毕>` | `<可选查看全部>` |
| `partial` | 部分数据可用/部分失败 | `done / error` | `<诚实区分已完成与缺失部分>` | `<仅重试失败项 / 补全缺失项>` |
| `error` | IPC 超时 / 离线 / 权限不足 | `loading` | `<问题 + 原因 + 动作（ERP 三段式）>` | `<原位重试 / 打开设置>` |

- **异步竞态与防幽灵刷新策略**：
  - 过期请求守卫：`<generation token / currentPaperKey 校验方式>`
  - 卸载清理清单：`<onClose / onunload 必须释放的 listener / timer / RAF / Observer>`

### 2.3 跨表面单一真源联动（Cross-Surface Convergence）
> 状态变化后，哪些相邻表面必须同步刷新，保证全界面绝不互相打架？

| 关联表面 | 消费的数据源 / 事件 | 本次变更后的预期同步行为 |
| :--- | :--- | :--- |
| Base 表格与卡片视图 | `<store / event>` | `<同步说明>` |
| Companion 伴读侧栏 | `<store / event>` | `<同步说明>` |
| 底部悬浮球 / 队列抽屉 | `<store / event>` | `<同步说明>` |
| PDF / 翻译 / 重构阅读器 | `<store / event>` | `<同步说明>` |
| Settings 设置中心 | `<store / event>` | `<同步说明>` |

### 2.4 兔子洞与极端条件预拆（Rabbit-Hole Patching）
- **超长文本 / 极端数据量**：<如 120 字符无空格标题、900+ 篇文献滚动、100 条批注>
- **4 档容器宽度预算**：
  - 宽屏（`>=1280px`）：<布局策略>
  - 标准分栏（`850px–1060px`）：<布局策略>
  - 窄分栏（`680px`）：<溢出收纳/折叠策略>
  - 极窄分栏（`540px`）：<零横向溢出底线>
- **平台与输入差异**：<Windows 物理滚轮 vs 触控板双指捏合 / 中文 IME 组合态 / 深浅双主题对比度>

### 2.5 横向兄弟组件影响清单（Sibling Parity List）
> 凡改动通用交互、样式原语、容器查询、灯箱、显隐类或状态徽标，开工前必须列出全仓所有同类兄弟组件，确保一次拉齐。

| 兄弟组件 / 文件 | 共享的模式或样式原语 | 本次是否同步对齐 | 备注 |
| :--- | :--- | :---: | :--- |
| `<paperforge/plugin/src/...>` | `<如灯箱缩放 / .pf-is-hidden / 滚轮手势>` | `[ ] 是 / [ ] 不涉及` | `<原因>` |

---

## 三、中环：组件七维完备契约与实时落地台账（Stage 2 · 开发中实时更新）

> **强制要求**：每落地一个维度，立即勾选并填写**真实源码路径与符号/行锚点**；若实现偏离外环设计，必须同步回写上文第二章并在文末记录变更原因。

| # | 闭环维度 | 关键核验点 | 状态 | 源码落地锚点与实测说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **数据与状态闭环** | 5+N 态完整、4 类空态分治、竞态丢弃、无中间死路 | `[ ]` | `<file#symbol>` |
| **2** | **交互与焦点闭环** | 键盘导航 + IME `isComposing` + `LayerStack` Esc + 关闭焦点归位 + 滚动保位 + 防连点 | `[ ]` | `<file#symbol>` |
| **3** | **防御式布局闭环** | 4 档宽度零溢出、`min-width: 0`、`table-layout: fixed` 纯 `px+auto`、外容器内 `@container`、尾部 `.pf-is-hidden`（0 `!important`）、双主题与 `prefers-reduced-motion` | `[ ]` | `<styles.css#L...>` |
| **4** | **错误与恢复闭环** | ERP 三段式报错、保留用户输入、单条/批量可重试、零静默 `return` | `[ ]` | `<file#symbol>` |
| **5** | **文案与认知闭环** | L3 ≤14 字、中英双语 `i18n.ts` 同步、0 内部黑话（禁 `/pf-deep`/`Agent`/`MCP`/原始枚举）、无 Emoji | `[ ]` | `<src/i18n.ts#L...>` |
| **6** | **协议与生命周期闭环** | 对齐现有 IPC 签名、配置兼容、`onClose`/`onunload` 100% 释放资源 | `[ ]` | `<file#symbol>` |
| **7** | **横向兄弟对齐闭环** | 已按 §2.5 逐一核查并同步修复全仓同类兄弟组件；已同步更新 `docs/DESIGN-AUDIT-MATRIX.md` | `[ ]` | `<受检文件清单>` |

---

## 四、内环：双层验收报告（Stage 3 · 验证后如实回填）

### 4.1 L1 机器下限（Automated Floor）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要（数值/通过率） |
| :--- | :--- | :-: | :--- |
| 本地综合预检（含闭环卫生/CSS/Obsidian Review） | `python3 -I scripts/preflight.py` | `[ ]` | `<X/X passed>` |
| 插件构建 + 类型检查 + Gallery | `npm run build && npm run typecheck && npm run gallery` | `[ ]` | `<结果>` |
| 状态机与交互 Vitest（含本次新增回归） | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[ ]` | `<新增测试文件 & X/X passed>` |
| 性能基线 | `npm run bench` | `[ ]` | `<关键指标无回退>` |
| 真实 Chromium 混沌交互套件（含本次新增断言） | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | `<新增断言 & X/X passed>` |

### 4.2 L2 真实 Chromium 像素与体感上限（Visual Pixel Ceiling）
> 严禁仅凭 JSDOM 宣称通过。列出实际核验过的真实 Chromium 截图与人工逐项结论。

| 核验场景（表面 × 宽度 × 主题 × 状态） | 截图/证据标识 | 布局/溢出/对齐/对比度核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| `<如 Base 表格 · 1440px · Dark · 理想态>` | `<artifact / local check>` | `<零裁切、列宽平衡、对比度清晰>` | `[ ]` |
| `<如 Base 表格 · 540px · Light · 极窄态>` | `<artifact / local check>` | `<scrollWidth <= clientWidth>` | `[ ]` |
| `<异常/空态场景>` | `<artifact / local check>` | `<ERP 按钮可达、不挡后层>` | `[ ]` |

### 4.3 真机待确认项（若受云端沙箱硬件/环境限制）
- `<如无则写“无”；若有 Windows 物理滚轮/高 DPI/真实插件宿主需真机复核项，必须诚实列出>`

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

> 以后本功能出现真机 Bug 或二期需求，**直接从此表续写**，保证设计与演进链路永不断裂。

| 日期 | Revision / 版本 | 类型（变更 / PDCA 修复） | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| YYYY-MM-DD | `v1.0` | 初版交付 | `<初始需求闭环>` | — | — | `<hash>` |
