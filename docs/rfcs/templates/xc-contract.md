---
rfc_id: XC-2026-NNN-slug
title: "<跨切面机制 / 控制权仲裁契约名称>"
type: xc
tier: T3
status: draft # draft | review | approved | in_progress | verifying | shipped
owner: "<维护者 / Agent>"
created: YYYY-MM-DD
updated: YYYY-MM-DD
target_version: "2.1.x"
pr_or_commit: "pending-closure"
related_rfcs: [] # 必须与所有受约束的 FE/BE/FS/XC 文档保持严格双向互链
contracts: []
---

# [XC] <跨切面机制 / 控制权仲裁契约名称>

```yaml rfc-status
module: "跨模块共享契约"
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
  - "paperforge/plugin/src/"
release_gates:
  cuj_e2e: []
  perf_budget: "<延迟/内存上限或 N/A 原因>"
  upgrade_compat: "<升级兼容说明>"
  rollback_safe: true
ceo_decisions: []
verified_commit: "pending"
```

> **文档类型**：跨切面共享机制 / 多域控制权仲裁契约（Cross-Cutting & Arbitration Contract）。
> **触发条件**：跨 ≥2 个产品域/表面的共享机制，或两份及以上 RFC 对同一状态/手势/数据存在控制权冲突时，**严禁在各功能 RFC 中重复定义**，必须在此建立唯一权威裁决。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - `<核心跨切面原语、仲裁规则与门禁实测摘要>`
- **🔍 本轮深审发现的盲区 / 修复记录**：
  - `<无 / 列出每项盲区、file:line 与闭环状态>`
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：`[ ] <具体 OS / 宿主 / 场景，无则写“无”>`
  - **有意不做（Non-Goals / 延后边界）**：`<明确边界及对应关联 RFC>`

---

## 一、适用边界与冲突背景（Stage 0）

### 1.1 为什么必须独立成 XC 契约
- **覆盖产品域 / 表面**：<列出所有消费或受本契约约束的模块与 RFC>
- **历史分散定义导致的真实事故**：<简述未抽离前发生的互相踩踏、失步或重复踩坑>

### 1.2 唯一权威裁决范围与非目标
- **本契约唯一裁决（Authoritative Scope）**：<明确归属本契约的不变量、优先级表、事件协议或锁顺序>
- **明确不裁决（Non-Goals）**：<各业务域自身特有逻辑仍归各自原子 RFC>

---

## 二、外环：跨切面唯一契约与控制权仲裁矩阵（Stage 1 · 冻结）

### 2.1 共享机制 / 优先级 / 仲裁总表
> 用确定性表格写死“谁优先、谁让渡、谁拥有写权、冲突时如何收敛”，消灭一切口头约定。

| 冲突场景 / 共享触点 | 参与方 A | 参与方 B | 唯一裁决规则（优先级 / 归属权） | 违规兜底与可观测信号 |
| :--- | :--- | :--- | :--- | :--- |
| `<场景 1>` | `<模块 A>` | `<模块 B>` | `<明确优先级与让渡顺序>` | `<日志 / 断言 / 降级行为>` |

### 2.2 全生命周期不变量（Invariants）
1. `<不变量 1 — 如 LayerStack 优先级严禁省略默认 20>`
2. `<不变量 2 — 如读路径绝不抢 10s 排他写锁>`
3. `<不变量 3 — 如异常时绝不吞错或清空已有用户文件>`

### 2.3 受约束的关联 RFC 双向互链清单
> 下表与 YAML Frontmatter `related_rfcs` 严格一致，受 `scripts/check_closed_loop_hygiene.py` 自动双向对称校验。

| 关联 RFC ID | 角色（生产者 / 消费者 / 仲裁方） | 必须遵守的本契约条款 |
| :--- | :--- | :--- |
| `<FE/BE/FS/XC-2026-...>` | `<角色>` | `<条款编号>` |

---

## 三、中环：全仓落地与横向对齐台账（Stage 2 · 实时同步）

| # | 契约条款 / 共享基础设施 | 关键核验点 | 状态 | 源码锚点与对齐说明 |
| :-: | :--- | :--- | :-: | :--- |
| **X1** | `<基础原语 / 裁决入口>` | `<核验点>` | `[ ]` | `<file#symbol>` |
| **X2** | `<全仓消费方逐一对齐>` | `<所有关联模块无私自绕过>` | `[ ]` | `<file#symbol>` |

---

## 四、内环：自动化门禁与回归验收（Stage 3 · 实测回填）

| 门禁 / 回归测试 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生与双向互链校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `[ ]` | `<结果>` |
| 跨模块回归单测 / 混沌断言 | `<命令>` | `[ ]` | `<结果>` |

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ / 🧪 / N/A` | `<锁序 / 竞态守卫 / 单调序号实证>` |
| **2. 异常 / 坏数据 / 降级回退** | `✅ / 🧪 / N/A` | `<Fail-Closed / 断图 / 离线降级实证>` |
| **3. Windows 平台专项风险** | `✅ / 🧪 / N/A` | `<原子写 / 长路径 / CREATE_NO_WINDOW / 大小写与 BOM 实证>` |
| **4. 规模 / 内存 / 性能边界** | `✅ / 🧪 / N/A` | `<有界队列 / LRU / 分页 / 内存上限实证>` |
| **5. UX / CJK / IME / 焦点 / 诚实文案** | `✅ / 🧪 / N/A` | `<LayerStack / IME / 窄屏 / L3 零黑话实证>` |
| **6. 安全 / 边界 / 隐私隔离** | `✅ / 🧪 / N/A` | `<路径边界 / XSS 净化 / 凭据剥离 / 笔记主权实证>` |

---

## 五、迭代与仲裁演进日志（Stage 4 · Living Revision Log）

| 日期 | Revision | 类型 | 变更或裁决原因 | 受影响 RFC 范围 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| YYYY-MM-DD | `v1.0` | 初建契约 | `<抽离跨切面唯一真源>` | `<RFC 列表>` | `<hash>` |
