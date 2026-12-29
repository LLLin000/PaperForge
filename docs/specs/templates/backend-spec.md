---
spec_id: PF-YYYYMMDD-be-slug
title: "<简洁明确的后端功能/模块名称>"
type: backend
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

# [BE] <功能 / 模块名称> 需求与闭环设计文档

> **使用说明**：本模板适用于纯后端（`crates/paperforge-daemon`、`crates/paperforge-reconstruct`、伴随 Rust 引擎或零依赖 Skills，不改动前端交互协议）的 T2 需求。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../../DEVELOPMENT-WORKFLOW.md)，架构底线见 [AGENTS.md](../../../AGENTS.md) 与 [docs/ARCHITECTURE.md](../../ARCHITECTURE.md)。
> **同步铁律**：外环章节在开工前冻结（`status: approved`）；中环与内环在编码和验证期间实时填写真实源码锚点与实测指标；交付时全文不得残留 `TBD` 或未勾阻断项。

---

## 一、背景、目标与架构边界（Stage 0）

### 1.1 问题背景与核心收益
- **问题/痛点**：<当前引擎/同步/存储/检索存在什么瓶颈或缺陷？>
- **可量化目标**：<如延迟从 X 降到 Y、确定性 100%、失败率下降等>

### 1.2 范围、非目标与架构红线检查
- **本次包含（In Scope）**：<条目>
- **明确不做（Non-Goals）**：<条目>
- **零 Python 与伴随仓边界确认（ADR-024）**：
  - `[ ]` 确认不引入任何 Python 运行时依赖、`uv`/venv 或已退役的 `index` 路径
  - `[ ]` 若涉及伴随仓（`PaperForge-ocr` / `PaperForge-trans` / `paperforge-fetch` / `paperforge-embed`），已明确版本兼容与降级策略：`<说明或“不涉及”>`

---

## 二、外环：数据流、状态机与容错闭环设计（Stage 1 · 开工前冻结）

### 2.1 入口与执行流水线（Entry → Stages → Terminal Outputs）
> 标明 CLI 子命令 / Daemon RPC / 后台任务入口、固定阶段顺序与阶段间不变量（Invariants）。

```text
Entry (<CLI / RPC / Worker>)
  -> Stage 1: <校验与前置检查>
  -> Stage 2: <核心处理（分批/流式）>
  -> Stage 3: <原子持久化 / 索引更新>
  -> Terminal: <精确终态输出 + 下游触发（如 OCR -> auto_embed）>
```

- **阶段不变量（Invariants）**：
  - <例如：writeback 必须在 write_inventory 之前；组织关系调整不得触发向量重建>

### 2.2 全状态 × 事件与异常恢复矩阵（Total Statechart）
> 覆盖正常流、部分失败、中途取消（`PAPERFORGE_STOP`）、进程崩溃重启、断网/限流熔断。

| 当前状态 | 触发事件 | 目标状态 | 持久化落盘行为 | 恢复 / 重试策略 |
| :--- | :--- | :--- | :--- | :--- |
| `queued` | 正常启动 | `running` | `<写 job 状态>` | `<并发锁防重复执行>` |
| `running` | `PAPERFORGE_STOP` / 取消信号 | `cancelled` | `<保留已完成项，清理半成品临时文件>` | `<再次触发从断点幂等续跑>` |
| `running` | 单条失败 / 外部 429/403 | `partial / degraded` | `<记录失败项与熔断时间戳>` | `<按单条失败列表重试，不重跑已成功项>` |
| `running` | 进程意外崩溃 / 断电 | `recoverable` | `<WAL + 临时文件原子 rename，不损坏主库>` | `<重启后自动识别陈旧锁并安全恢复>` |
| `running` | 全部成功 | `done` | `<原子提交并推进下游终态>` | `<幂等重跑零副作用>` |

### 2.3 存储、Schema 与兼容迁移契约
- **涉及 SQLite 表 / 列 / 索引**（`paperforge.db`）：`<精确 DDL 或“无变更”>`
- **Shadow-DB Swap / 备份保护**：`<确认在 memory build 影子库切换时不丢失用户数据>`
- **文件与 Frontmatter 写入原则**：
  - 原子写盘（tmp + fsync/rename）：`<路径>`
  - 是否修改用户 `.md` 笔记：`<否 / 仅按 D-2 选择性投影 projects: [...]>`
- **旧版本向上兼容与回滚方案**：`<旧数据如何无感升级；若失败如何零损回滚>`

### 2.4 外部网络、安全与凭据边界
- **外网请求治理**（如有，如 EasyScholar `.cc` / WebVPN / OCR API）：
  - 缓存周期、去重键、请求节流（pacing）、单批上限、熔断条件与冷却窗口：`<具体参数或“无外网调用”>`
- **凭据与隐私红线**：
  - 严禁明文日志打印 API Key / Cookie / Token；凭据统一走现有加密/OS Keyring 通道，升级后不失效。

### 2.5 存储、内存与性能三轴量化预算（AGENTS Design Rule 4）

| 维度 | 设计预算 / 上限 | 关键机制（流式 / 分块 / 清理周期） | 极端场景（如 2,000 篇文献）预期表现 |
| :--- | :--- | :--- | :--- |
| **磁盘存储** | `<增量上限与缓存回收策略>` | `<去重 / TTL / 清理路径>` | `<预估>` |
| **内存占用** | `<峰值工作集上限>` | `<分批窗口 / 并发池上限 / 严禁整库常驻>` | `<预估>` |
| **运行耗时** | `<热路径 / 批处理耗时目标>` | `<增量更新 / SQLite 索引 / 避免全库扫描>` | `<预估>` |

### 2.6 横向兄弟模块影响清单
| 关联模块 / Crate / 命令 | 共享契约或数据结构 | 是否同步核查 | 说明 |
| :--- | :--- | :---: | :--- |
| `<crates/paperforge-daemon/src/...>` | `<共享结构体 / DB 表 / 错误码>` | `[ ] 是 / [ ] 不涉及` | `<影响说明>` |

---

## 三、中环：工程实现与实时落地台账（Stage 2 · 开发中实时更新）

> 每完成一项，立即勾选并填写真实源码锚点；实现如有偏离外环，必须同步回写上文第二章。

| # | 后端闭环维度 | 关键核验点 | 状态 | 源码落地锚点与实测说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **核心流水线与不变量** | 阶段顺序正确、幂等性、终态自动收敛（无半截中间态） | `[ ]` | `<crates/.../src/foo.rs#fn_name>` |
| **2** | **错误码与结构化协议** | 返回清晰 `PFResult` / 错误码、绝不吞错或 `unwrap()` 崩进程 | `[ ]` | `<file#symbol>` |
| **3** | **原子持久化与迁移安全** | 原子写盘、WAL/锁安全、Shadow-Swap 保活、旧数据无感兼容 | `[ ]` | `<file#symbol>` |
| **4** | **流式进度与协作取消** | 真实百分比/条目进度事件、响应 `PAPERFORGE_STOP` 干净收尾 | `[ ]` | `<file#symbol>` |
| **5** | **外网治理与凭据安全** | 限速/缓存/熔断到位、日志脱敏、升级不丢 Key | `[ ]` | `<file#symbol>` |
| **6** | **三轴性能实测对齐** | 磁盘、内存、耗时实测均在 §2.5 预算内 | `[ ]` | `<实测数据>` |
| **7** | **横向兄弟模块对齐** | 已核查 §2.6 全部关联模块与 CLI/MCP 入口无回归 | `[ ]` | `<核查清单>` |

---

## 四、内环：双层验收报告（Stage 3 · 验证后如实回填）

### 4.1 L1 机器下限（Automated Floor）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 本地综合预检 | `python3 -I scripts/preflight.py` | `[ ]` | `<X/X passed>` |
| Rust 格式与静态审查 | `cargo fmt --check && cargo clippy --all-targets` | `[ ]` | `<0 warnings / 0 errors>` |
| Daemon 单元测试（含新增边界/崩溃/取消测试） | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | `<新增测试名 & X/X passed>` |
| Reconstruct 测试（如涉及） | `cargo test --manifest-path crates/paperforge-reconstruct/Cargo.toml` | `[ ]` | `<结果或 N/A>` |
| IPC 路由覆盖（如触及路由表） | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | `<结果>` |
| 真实 E2E 集成测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | `<结果>` |

### 4.2 压测、确定性与真实环境核验
- **大库/边界实测**：`<记录 1,000+ 篇或大 PDF 实测耗时、峰值内存与磁盘增量>`
- **真机/外网待确认项**：`<如有真实校园网/Windows 文件锁等需真机复核项，诚实列出>`

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型（变更 / PDCA 修复） | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| YYYY-MM-DD | `v1.0` | 初版交付 | `<初始需求闭环>` | — | — | `<hash>` |
