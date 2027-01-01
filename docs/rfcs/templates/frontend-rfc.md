---
rfc_id: FE-2026-NNNX-slug
title: "<简洁明确的前端原子功能/子组件名称>"
type: frontend
tier: T2
status: draft # draft | review | approved | in_progress | verifying | shipped
owner: "<维护者 / Agent>"
created: YYYY-MM-DD
updated: YYYY-MM-DD
target_version: "2.1.x"
pr_or_commit: "pending-closure"
related_rfcs: [] # 必须双向互链所依赖的 XC-2026-NNN 契约及同族子 RFC
contracts: []
---

# [FE] <原子功能 / 子组件名称> 活 RFC 与闭环设计文档

```yaml rfc-status
module: "<模块分组名称>"
ceo_summary: "<一句话人话说明当前状态与剩余门槛>"
stage: draft # draft | approved | built | ci_green | beta_verified | shipped
rings:
  outer: pending
  middle: pending
  l1: pending
  l2: pending
rigor:
  six_dim: pending
  domain: na
open_gaps: 0
owned_paths:
  - "paperforge/plugin/src/views/"
release_gates:
  cuj_e2e: []
  perf_budget: "<首屏渲染/交互帧率/内存预算>"
  upgrade_compat: "<配置/UI 向后兼容说明>"
  rollback_safe: true
ceo_decisions: []
verified_commit: "pending"
```

> **使用说明**：本模板适用于纯前端（单一原子视图、组件或子引擎，不改动跨端 IPC）的 T2 需求。
> 凡跨 ≥2 个表面的共享机制（`LayerStack`/焦点/灯箱/状态总线/错误降级）直接引用对应 `XC-2026-NNN` 契约，**严禁在本文中重复定义**。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../../DEVELOPMENT-WORKFLOW.md)，设计系统见 [docs/DESIGN-SYSTEM.md](../../DESIGN-SYSTEM.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - `<核心视图/组件能力与 Vitest / Chromium Chaos / Preflight 实测摘要>`
- **🔍 本轮深审发现的盲区 / 修复记录**：
  - `<无 / 列出每项盲区、file:line 与闭环状态>`
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：`[ ] <具体 Windows/macOS Electron / IME / 视口验收项>`
  - **有意不做（Non-Goals / 延后边界）**：`<明确边界及关联 RFC>`

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 用户痛点与业务价值
- **真实场景**：<研究者在什么步骤遇到了什么卡点？>
- **预期体验效果**：<完成后直观感受到什么改善？>

### 1.2 范围、非目标与引用的 XC 契约
- **本次包含（In Scope）**：<单一子系统/组件的清晰职责>
- **明确不做（Non-Goals）**：<防止塞成全家桶>
- **引用的跨切面 / 仲裁契约（`XC-*`）**：<列出并在 `related_rfcs` 双向互链>

---

## 二、外环：业务流与交互闭环设计（Stage 1 · 开工前冻结）

### 2.1 面包板连线（Breadboarding: Places → Affordances → Connections）

| 所在表面（Place） | 交互触点（Affordance） | 触发 / 禁用条件 | 执行中反馈 | 终态去向（Connection） | 异常出口（ERP） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `<表面>` | `<触点>` | `<条件>` | `<反馈>` | `<终态 + 焦点>` | `<失败恢复动作>` |

### 2.2 全状态 × 事件矩阵（UI Stack 5+N 态 + 空态分治）
- **显式状态枚举**：`<列出本组件精确状态枚举>`
- **异步竞态与卸载清理**：`<generation token / onClose 释放清单>`

### 2.3 4 档容器宽度与防御式布局预算
- 宽屏（`>=1280px`）/ 标准（`850–1060px`）/ 窄栏（`680px`）/ 极窄（`540px`/`520px`）与深浅双主题策略。

### 2.4 横向兄弟组件影响清单
- `<列出同类兄弟组件及对齐要求>`

---

## 三、中环：组件七维完备契约与实时落地台账（Stage 2 · 实时同步）

| # | 闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **数据与状态闭环** | 全状态无死路、竞态守卫、与 `XC-2026-002` 真源对齐 | `[ ]` | `<file#symbol>` |
| **2** | **交互与焦点闭环** | 键盘/IME/`LayerStack`/焦点归位（遵守 `XC-2026-001`） | `[ ]` | `<file#symbol>` |
| **3** | **防御式布局闭环** | 4 档宽度零溢出、外容器内 `@container`、尾部 `.pf-is-hidden`（0 `!important`） | `[ ]` | `<styles.css#L...>` |
| **4** | **错误与恢复闭环** | ERP 三段式（遵守 `XC-2026-005`）、保留上下文、可重试 | `[ ]` | `<file#symbol>` |
| **5** | **文案与认知闭环** | L3 ≤14 字、双语 `i18n.ts`、0 黑话/0 UI Emoji | `[ ]` | `<src/i18n.ts#L...>` |
| **6** | **生命周期清理** | `onClose`/`onunload`/`_teardownDocument` 100% 释放资源 | `[ ]` | `<file#symbol>` |
| **7** | **横向兄弟对齐** | 同类组件拉齐并同步 `docs/DESIGN-AUDIT-MATRIX.md` | `[ ]` | `<核查清单>` |

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

### 4.1 L1 机器下限
| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | `<结果>` |
| 插件构建 + Typecheck + Vitest + Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | `<结果>` |
| 真实 Chromium 混沌交互套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | `<结果>` |

### 4.2 L2 真实 Chromium 像素与体感上限
| 核验场景（表面 × 宽度 × 主题 × 状态） | 证据标识 | 人工核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| `<场景>` | `<artifact / chaos>` | `<结论>` | `[ ]` |

### 4.3 真机待确认项
- `<如无写“无”，否则诚实列出>`

### 4.4 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ / 🧪 / N/A` | `<generation token / AbortController / 防重入锁实证>` |
| **2. 异常 / 坏数据 / 降级回退** | `✅ / 🧪 / N/A` | `<ERP 错误态 / 断图占位 / 离线回退实证>` |
| **3. Windows 平台专项风险** | `✅ / 🧪 / N/A` | `<反斜杠路径 / 滚轮触控板 / CRLF / Popout 实证>` |
| **4. 规模 / 内存 / 性能边界** | `✅ / 🧪 / N/A` | `<虚拟列表 / LRU 缓存 / 卸载清理实证>` |
| **5. UX / CJK / IME / 窄屏 / 焦点 / A11y** | `✅ / 🧪 / N/A` | `<LayerStack / IME 守卫 / @container 窄屏 / 归焦实证>` |
| **6. 安全 / XSS / 净化 / 笔记主权** | `✅ / 🧪 / N/A` | `<纯 DOM 构建 / SVG 或 URL 净化 / 不碰用户 .md 实证>` |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| YYYY-MM-DD | `v1.0` | 初建活 RFC | `<初始闭环>` | — | — | `<hash>` |
