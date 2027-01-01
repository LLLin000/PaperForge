---
rfc_id: FS-2026-NNNX-slug
title: "<简洁明确的前后端融合原子功能名称>"
type: fullstack
tier: T3
status: draft # draft | review | approved | in_progress | verifying | shipped
owner: "<维护者 / Agent>"
created: YYYY-MM-DD
updated: YYYY-MM-DD
target_version: "2.1.x"
pr_or_commit: "pending-closure"
related_rfcs: [] # 必须双向互链所依赖的 XC-2026-NNN 契约及同族子 RFC
contracts: []
---

# [FS] <前后端融合原子功能名称> 活 RFC 与闭环设计文档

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
  - "crates/paperforge-daemon/src/"
  - "paperforge/plugin/src/"
release_gates:
  cuj_e2e: []
  perf_budget: "<端到端耗时与内存预算>"
  upgrade_compat: "<老库/N-1 daemon 兼容说明>"
  rollback_safe: true
ceo_decisions: []
verified_commit: "pending"
```

> **使用说明**：本模板适用于同时涉及 Rust Daemon + Obsidian 插件的**单一原子核心功能**（T3）。
> 严禁把多个独立成熟度周期的子系统硬塞进一份文档；共享机制与控制权冲突一律引用对应 `XC-2026-NNN` 契约并双向互链。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - `<端到端前后端闭环能力与 Rust / Vitest / Chromium Chaos / IPC / Preflight 实测摘要>`
- **🔍 本轮深审发现的盲区 / 修复记录**：
  - `<无 / 列出每项盲区、file:line 与闭环状态>`
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：`[ ] <具体 Windows/macOS/Linux 真机端到端验收项>`
  - **有意不做（Non-Goals / 延后边界）**：`<明确边界及关联 RFC>`

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：<描述工作流断点>
- **端到端闭环体验目标**：<从触发到终态收敛无手工兜底>

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：<清晰单职责范围>
- **Non-Goals**：<明确不做，拆归其他原子 RFC 的部分需写明编号>
- **引用的跨切面 / 仲裁契约（`XC-*`）**：<列出并在 `related_rfcs` 双向互链>

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- `<入口触点 -> 插件 -> IPC -> Daemon -> 持久化/事件 -> 终态收敛>`

### 2.2 前后端唯一共享状态机（SSOT）
| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `<state>` | `<条件>` | `<展示>` | `<动作>` | `<流转>` |

### 2.3 跨端 IPC / RPC 路由与错误码契约
| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `<route>` | `<Immediate / Deferred / Stream>` | `<schema>` | `[ ]` |

- **错误码 → ERP 恢复映射**（遵守 `XC-2026-005`）：`<错误码 -> 呈现方式 -> 文案 -> Action CTA>`
- **跨表面同步与三轴预算**（遵守 `XC-2026-002` / `XC-2026-003`）：`<关键约束>`

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **核心流水线与终态收敛** | 幂等、阶段不变量、终态自动收敛 | `[ ]` | `<crates/...>` |
| **B2** | **IPC、错误码与取消/锁安全** | 路由覆盖、错误透传、符合 `XC-2026-003/004/005` | `[ ]` | `<file#symbol>` |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **状态机与跨表面同步** | 无死路、竞态守卫、符合 `XC-2026-002` | `[ ]` | `<plugin/src/...>` |
| **F2** | **交互、焦点、布局与恢复** | 符合 `XC-2026-001/005`、4 档宽度零溢出、L3 零黑话、生命周期清理 | `[ ]` | `<plugin/src/...>` |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | `<结果>` |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | `<结果>` |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | `<结果>` |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | `<结果>` |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | `<结果>` |

- **真机待确认项**：`<无 / 具体项>`

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ / 🧪 / N/A` | `<后端锁与 Deferred 调度 / 前端竞态守卫与防重入实证>` |
| **2. 异常 / 坏数据 / 降级回退** | `✅ / 🧪 / N/A` | `<Fail-Closed / 诚实降级 / ERP 错误恢复实证>` |
| **3. Windows 平台专项风险** | `✅ / 🧪 / N/A` | `<原子写 / 长路径 / BOM & CRLF / 句柄锁与黑框防护实证>` |
| **4. 规模 / 内存 / 性能边界** | `✅ / 🧪 / N/A` | `<有界缓存 / 分页 / 虚拟滚动 / 流式读写实证>` |
| **5. UX / CJK / IME / 窄屏 / 焦点 / 诚实文案** | `✅ / 🧪 / N/A` | `<LayerStack / IME / @container 窄屏 / L3 零黑话实证>` |
| **6. 安全 / 边界 / 隐私隔离** | `✅ / 🧪 / N/A` | `<路径越界与 symlink 拦截 / XSS 净化 / 凭据隔离 / 笔记主权实证>` |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| YYYY-MM-DD | `v1.0` | 初建活 RFC | `<初始闭环>` | — | — | `<hash>` |
