---
rfc_id: BE-2026-NNNX-slug
title: "<简洁明确的后端原子模块名称>"
type: backend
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

# [BE] <原子后端模块名称> 活 RFC 与闭环设计文档

> **使用说明**：本模板适用于纯后端（Rust Daemon 独立子系统、伴随引擎桥接、MCP/Skills 或 CLI 协议，不改动前端视图）的 T2 需求。
> 凡跨模块共享基础设施（锁/原子 IO/调度取消/错误码规范）直接引用 `XC-2026-NNN` 契约，**严禁重复定义**。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../../DEVELOPMENT-WORKFLOW.md)，架构底线见 [AGENTS.md](../../../AGENTS.md)。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 问题背景与核心收益
- **问题/痛点**：<当前瓶颈或缺陷>
- **可量化目标**：<延迟、确定性、容错率目标>

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope**：<单一后端模块的明确职责>
- **Non-Goals**：<明确不做>
- **零 Python 与伴随仓边界（ADR-024）**：不引入 Python 运行时依赖或已退役 `index` 路径。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：<列出并在 `related_rfcs` 双向互链>

---

## 二、外环：数据流、状态机与容错闭环设计（Stage 1 · 开工前冻结）

### 2.1 执行流水线与阶段不变量（Invariants）
- `<Entry -> Stages -> Terminal Outputs 及不变量>`

### 2.2 全状态 × 异常与取消恢复矩阵
- 覆盖正常流、部分失败、协作取消（遵守 `XC-2026-004`）、进程崩溃与幂等重跑。

### 2.3 存储、Schema、安全与三轴量化预算（AGENTS Design Rule 4）
- **磁盘存储 / 原子持久化 / 锁顺序**：遵守 `XC-2026-003` 与 `XC-2026-007`。
- **内存与性能预算**：峰值工作集、批窗口与热路径耗时 SLA。
- **外网治理与凭据安全**：节流/缓存/熔断/脱敏规则（如有）。

---

## 三、中环：后端闭环实时落地台账（Stage 2 · 实时同步）

| # | 后端闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **核心流水线与不变量** | 阶段顺序、幂等、终态收敛 | `[ ]` | `<crates/...>` |
| **2** | **错误码与结构化协议** | `PFResult` 清晰返回、零 `unwrap()` 崩进程（遵守 `XC-2026-005`） | `[ ]` | `<file#symbol>` |
| **3** | **原子持久化与锁安全** | 原子写盘、读不抢写锁、坏文件保护（遵守 `XC-2026-003`） | `[ ]` | `<file#symbol>` |
| **4** | **调度与协作取消** | 不阻塞主 RPC 线程、有界超时与干净回收（遵守 `XC-2026-004`） | `[ ]` | `<file#symbol>` |
| **5** | **安全、外网与三轴预算** | 限速/熔断/脱敏与三轴指标实测达标 | `[ ]` | `<file#symbol>` |
| **6** | **横向兄弟模块对齐** | 关联模块与 CLI/MCP 入口无回归 | `[ ]` | `<核查清单>` |

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | `<结果>` |
| Rust Clippy & 全量 Daemon 测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | `<结果>` |
| IPC 路由覆盖 / 真实 E2E | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | `<结果>` |

- **真机/外网待确认项**：`<无 / 具体项>`

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| YYYY-MM-DD | `v1.0` | 初建活 RFC | `<初始闭环>` | — | — | `<hash>` |
