---
spec_id: PF-YYYYMMDD-fs-slug
title: "<简洁明确的前后端融合功能名称>"
type: fullstack
tier: T3
status: draft # draft | review | approved | in_progress | verifying | shipped
owner: "<维护者 / Agent>"
created: YYYY-MM-DD
updated: YYYY-MM-DD
target_version: "2.1.x"
pr_or_commit: "TBD"
related_specs: []
contracts: [] # 对应 docs/PRODUCT-BEHAVIOR-CONTRACT.md 中的稳定 ID
---

# [FS] <功能名称> 前后端融合需求与闭环设计文档

> **使用说明**：本模板适用于同时涉及 **Rust Daemon / 伴随引擎 + Obsidian 前端插件** 的 T3 核心需求（新增/变更 IPC 协议、跨表面状态联动、核心工作流闭环或架构演进）。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../../DEVELOPMENT-WORKFLOW.md)，设计系统见 [docs/DESIGN-SYSTEM.md](../../DESIGN-SYSTEM.md)。
> **同步铁律**：开工前必须把「外环 + 跨端唯一协议契约（§2.2–§2.3）」彻底冻结（`status: approved`），前后端严禁各自猜字段；开发与验证中实时同步中环与内环；结项时成为该功能唯一的权威活文档。

---

## 一、背景、产品目标与边界（Stage 0）

### 1.1 端到端用户故事与痛点
- **研究者原话 / 真实卡点**：<描述真实工作流断点>
- **端到端闭环体验目标**：<从点击到最终可用，中间无卡壳、无手工兜底>

### 1.2 范围、非目标与架构影响
- **In Scope（前端 / 后端 / 伴随引擎）**：
  - 前端（`paperforge/plugin/`）：<范围>
  - 后端（`crates/`）：<范围>
  - 伴随仓（`ocr / trans / fetch / embed`，如涉及）：<范围或“无”>
- **Non-Goals（明确不做）**：<条目>
- **是否需要同步新增 ADR**：`[ ] 是（docs/ARCHITECTURE.md ADR-0XX） / [ ] 否`

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流（End-to-End Breadboarding）
> 完整串起：用户触点 → 插件层 → IPC/Daemon → 伴随引擎/磁盘/SQLite → 进度事件 → 终态收敛 → 全表面同步。

```mermaid
sequenceDiagram
    participant U as 研究者 (UI)
    participant P as Obsidian 插件
    participant D as Rust Daemon
    participant S as SQLite / 磁盘 / 伴随引擎
    U->>P: 触发动作 (<入口>)
    P->>D: IPC (<method>)
    D->>S: 执行 (<阶段>)
    S-->>D: 实时进度 / 结果
    D-->>P: 事件推送 + 终态回执
    P-->>U: 多表面同步收敛 (<终态>)
```

- **入口与防呆清单**：
  - 触发入口：`<列出所有可触发表面与禁用条件>`
  - 前置缺失直达修复：`<如未登录 WebVPN / 缺 API Key / 未装模型时的一键引导>`
  - 终态收敛保证：`<明确完成后必须抵达的终态，例如 OCR -> 自动建向量 -> 已索引，严禁停在半截态>`

### 2.2 前后端唯一共享状态机（Single Source of Truth Statechart）
> 前后端必须使用**同一套状态枚举与流转语义**，严禁后端一个状态名、前端自己再猜一套。

| 规范状态枚举（Backend SSOT） | 含义与判定条件 | Base / Companion / Orb 中文显示（L3 ≤14 字） | 允许的右键/按钮动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `<state_a>` | `<判定条件>` | `<中文显示>` | `<动作集合>` | `<目标状态>` |
| `<state_b>` | `<判定条件>` | `<中文显示>` | `<动作集合>` | `<目标状态>` |

- **异常与取消流转**：
  - 用户取消（`PAPERFORGE_STOP`）：<后端清理 + 前端状态恢复>
  - 部分失败（批量场景）：<成功项立即生效 + 失败项汇总并支持“仅重试失败项”>
  - 进程/宿主重启恢复：<重启后前后端如何重新对齐真实状态>

### 2.3 跨端 IPC / RPC 协议与错误码契约（冻结区）
> **冻结规则**：此处列出的路由必须同步注册至 `tests/ipc_route_manifest.json` 并通过 `node scripts/check_ipc_route_coverage.mjs`。

| RPC / CLI 路由 | 请求参数 Schema（必填/选填） | 响应与流式进度 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `<e.g. fetch.retry_item>` | `{ paper_key: string, ... }` | `{ ok: bool, status: "...", progress?: ... }` | `[ ]` |

- **错误码 → 前端 ERP 三段式文案映射表**（消灭“神秘报错 / 未知错误”）：

| 后端 `ErrorCode` | 真实根因 | 前端呈现方式（Inline / Banner / Toast / Modal） | L3 人类可读文案（问题 + 原因） | 可执行恢复按钮（Action CTA） |
| :--- | :--- | :--- | :--- | :--- |
| `<ERR_AUTH_REQUIRED>` | `<如校园网会话过期>` | `<Banner / Drawer 提示>` | `<会话已过期，需重新登录校园网>` | `<打开 Chrome 登录>` |
| `<ERR_TIMEOUT>` | `<超时>` | `<Toast(持久) / 行内报错>` | `<请求超时，可重试或跳过>` | `<重试此篇>` |

### 2.4 跨表面单一真源一致性矩阵（Cross-Surface Sync）
> 一次后端数据变更后，全系统 5 大表面必须同时收敛到同一事实。

| 表面 | 订阅的事件 / 刷新机制 | 变更后预期 UI 状态 | 是否可能与他处打架（如何避免） |
| :--- | :--- | :--- | :--- |
| **Base 表格 / 卡片 / 树** | `<event / refresh>` | `<预期>` | `<防冲突策略>` |
| **Companion 伴读侧栏** | `<event / refresh>` | `<预期>` | `<防冲突策略>` |
| **悬浮球 & 队列抽屉** | `<event / refresh>` | `<预期>` | `<防冲突策略>` |
| **PDF / 翻译 / 重构阅读器** | `<event / refresh>` | `<预期>` | `<防冲突策略>` |
| **Settings 设置中心** | `<event / refresh>` | `<预期>` | `<防冲突策略>` |

### 2.5 数据迁移、升级兼容与三轴预算
- **SQLite / 配置 / 凭据兼容**：<老版本升级到本版本时，旧配置、API Key、已有数据库和项目目录如何 100% 无损保留>
- **存储 / 内存 / 性能三轴预算**：
  - 存储：<增量上限与回收策略>
  - 内存：<工作集上限与流式/分页策略>
  - 耗时：<交互响应与后台任务 SLA>
- **极端条件（Rabbit Holes）**：<1000+ 篇大库、540px/680px 窄分栏、断网、重复触发、中英双语、深浅双主题>
- **横向兄弟影响清单**：<列出涉及的所有兄弟组件、同类 RPC 或共享样式>

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 开发中实时更新）

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **核心流水线与终态收敛** | 阶段不变量、幂等、自动推进终态（无半截状态） | `[ ]` | `<crates/...>` |
| **B2** | **IPC 路由与错误码契约** | `ipc_route_manifest.json` 同步、错误码全映射、零 `unwrap` | `[ ]` | `<file#symbol>` |
| **B3** | **原子持久化与升级兼容** | 原子写盘、Shadow-Swap 保活、升级不丢 Key/配置 | `[ ]` | `<file#symbol>` |
| **B4** | **取消、限流与三轴预算** | `PAPERFORGE_STOP` 干净退出、外网熔断、实测达标 | `[ ]` | `<file#symbol>` |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **数据与状态闭环** | 5+N 态、4 类空态分治、竞态守卫、五表面单一真源同步 | `[ ]` | `<plugin/src/...>` |
| **F2** | **交互与焦点闭环** | 键盘 + IME + `LayerStack` Esc + 焦点归位 + 滚动保位 + 防连点 | `[ ]` | `<plugin/src/...>` |
| **F3** | **防御式布局闭环** | 4 档容器宽度零溢出、外容器内 `@container`、尾部 `.pf-is-hidden`、0 `!important`、双主题 | `[ ]` | `<styles.css#L...>` |
| **F4** | **错误与恢复闭环** | ERP 三段式报错全对接 §2.3 映射表、保留上下文、单条/批量重试 | `[ ]` | `<plugin/src/...>` |
| **F5** | **文案与认知闭环** | L3 ≤14 字、双语 `i18n.ts`、0 黑话/枚举泄漏、0 UI Emoji | `[ ]` | `<src/i18n.ts#L...>` |
| **F6** | **生命周期清理** | `onClose`/`onunload` 100% 清理监听器、定时器与订阅 | `[ ]` | `<plugin/src/...>` |
| **F7** | **横向兄弟与矩阵对齐** | 全仓同类兄弟清扫完毕；已同步更新 `docs/DESIGN-AUDIT-MATRIX.md` | `[ ]` | `<核查清单>` |

---

## 四、内环：全栈双层验收报告（Stage 3 · 验证后如实回填）

### 4.1 L1 机器下限（Automated Floor）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含闭环卫生/契约/CSS/Obsidian Review） | `python3 -I scripts/preflight.py` | `[ ]` | `<X/X passed>` |
| IPC 路由全覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | `<结果>` |
| Rust 核心测试与 Clippy | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | `<X/X passed>` |
| 插件构建、Typecheck、Gallery、Vitest、Bench | `npm run build && npm run typecheck && npm run gallery && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | `<X/X passed>` |
| 真实 Chromium UI 混沌套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | `<新增断言 & X/X passed>` |
| 真实前后端 E2E 测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | `<结果>` |

### 4.2 L2 真实 Chromium 像素与全链路体感上限（Visual Ceiling）

| 核验场景（表面 × 宽度 × 主题 × 关键状态） | 截图/证据标识 | 人工像素与交互核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| `<主工作流宽屏 Dark/Light>` | `<artifact>` | `<结论>` | `[ ]` |
| `<窄分栏 680px / 540px>` | `<artifact>` | `<结论>` | `[ ]` |
| `<异常/登录墙/重试闭环态>` | `<artifact>` | `<结论>` | `[ ]` |

### 4.3 真机待确认项（Beta 通道验证清单）
- `<列出需在真实 Windows/macOS Obsidian + 真实 Zotero/外网下抽检的 1–3 个具体动作>`

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

> 后续任意版本若发现本功能回归或提出二期增强，**必须直接从本文档出发并在下表追加 Revision**。

| 日期 | Revision / 版本 | 类型（变更 / PDCA 修复） | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| YYYY-MM-DD | `v1.0` | 初版交付 | `<端到端需求闭环>` | — | — | `<hash>` |
