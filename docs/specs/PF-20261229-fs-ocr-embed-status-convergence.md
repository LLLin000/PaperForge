---
spec_id: PF-20261229-fs-ocr-embed-status-convergence
title: "OCR 解析 → 自动建向量 → 五表面状态单一真源闭环"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_specs:
  - PF-20261229-fs-base-organizer-zotero-sync
  - PF-20261229-fs-fetch-webvpn-closed-loop
contracts:
  - "PBC-OCR-PIPELINE"
  - "PBC-EMBED-CONVERGENCE"
  - "PBC-SINGLE-STATUS-TRUTH"
---

# [FS] OCR 解析 → 自动建向量 → 五表面状态单一真源闭环 需求与闭环设计文档

> **文档角色**：PaperForge 最高故障率核心链路（OCR → 内存建库 → 向量化 → 五表面状态一致）的权威活体需求文档。
> 本版基于 `b6cc5188` 生产源码逐行对账编写：**外环已冻结为理想闭环目标**，中环与内环如实标出当前已达标项（`✅`）与审计发现的真实开环缺陷（`[ ] GAP-OCR-01` ～ `GAP-OCR-14`），作为下一轮彻底清零的唯一出发点。

---

## 一、背景、产品目标与边界（Stage 0）

### 1.1 端到端用户故事与痛点
- **研究者原话 / 历史反复出现的真机卡点**：
  1. 点「建立索引 / 解析全文」跑完后文献仍停在「已 OCR」，右侧 Companion 却仍催「补充向量」甚至透出 `/pf-deep` 内部黑话。
  2. 悬浮球或活动队列里的 OCR 进度条卡在 `0%` 然后直接跳完成，甚至同一篇任务显示「运行中 · 2」。
  3. 批量解析中途有 1 篇失败或手动取消后，前面已成功解析的 9 篇全被丢在「已 OCR」未建向量；失败的那篇刷新后又变回「仅 PDF」，找不到错误原因与重试入口。
  4. 右键「重新解析 OCR」点击后什么都没重新 OCR，反而悄悄跑了一遍向量；取消任务后后台进程仍在写库或直接硬杀导致磁盘半成品损坏。
- **端到端闭环体验目标**：
  - 用户点击一次「建立索引 / 解析全文」，系统在后台平滑完成 `OCR → memory_db → 自动建向量`，**终态自动收敛到「已索引」**；全程单条真实进度可视化、可优雅取消、部分失败时成功项立即收敛且失败项持久落盘并就地可重试；Base / Companion / 悬浮球 / Quick Switcher / PDF 与诊断弹窗 **5 大表面消费同一状态真源与同一中文词表**。

### 1.2 范围、非目标与架构影响
- **In Scope**：
  - 后端（`crates/paperforge-daemon/src/`）：`board_ops.rs`、`query_ops.rs`、`brief.rs`、`supervisor.rs`、`ops_misc.rs`、`auth_ops.rs`、`index_ops.rs`。
  - 前端（`paperforge/plugin/src/`）：`main.ts`、`views/paperforge-base-view.ts`、`views/dashboard.ts`、`views/floating-orb.ts`、`views/activity-popover.ts`、`views/ocr-diagnostic-modal.ts`、`views/paper-interactions.ts`、`views/quick-switcher.ts`、`views/pdf-annotator.ts`、`i18n.ts`、`feedback.ts`。
- **Non-Goals**：不改动独立引擎 `LLLin000/PaperForge-ocr` 的 10 阶段版面识别算法本身，仅约束 Daemon 调度、取消信号、落盘与插件状态收敛。
- **是否需要同步新增 ADR**：`[x] 否（已由 ADR-020 / ADR-024 涵盖）`

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 冻结）

### 2.1 端到端面包板与时序流（End-to-End Breadboarding）

```mermaid
sequenceDiagram
    participant U as 研究者 (5 大表面)
    participant P as Obsidian 插件 (main.ts)
    participant D as Rust Daemon (supervisor.rs)
    participant E as ocr-rs / paperforge.db / embed
    U->>P: 点击「建立索引 / 解析全文 / 重新解析 OCR / 重试」
    P->>D: ocr --dry-run (区分普通索引 vs --force 强制重跑)
    D-->>P: 返回 plan_token + needs_ocr_keys + skip_ocr_keys
    P->>D: job.stream ("ocr --stream [--force] --key ...")
    D->>E: 运行 paperforge-ocr-rs (--cancel-stdin)
    E-->>D: 逐页进度 + 单篇完成/失败
    D->>E: 单篇成功即原子写 meta.json + build_memory_db(严禁吞错); 失败持久写 ocr_status='failed'
    D-->>P: stream.chunk(progress / item_result) + task.updated(统一单任务)
    Note over D,P: 终态收敛由单一权威方触发（Daemon 统一提交 embed，插件仅订阅，禁止双触发抢锁）
    D->>E: 对所有本批成功篇目自动提交 embed（即使部分篇目失败或中途取消）
    E-->>D: 向量化进度 + 完成（支持 cancel_flag 优雅中止）
    D-->>P: task.updated(done) + 刷新 base-snapshot
    P-->>U: Base / Companion / 悬浮球 / QuickSwitcher / PDF 五表面同步变为「已索引」
```

- **入口与防呆清单**：
  - 触发入口：Base 表格/卡片状态胶囊点击、Base 右键菜单（「解析全文」「重新解析 OCR」「补充向量」「查看解析诊断」）、底部选择坞「建立索引」、Companion 论文卡「解析全文 / 补充向量 / 修复解析」、OCR 诊断弹窗「重试解析」。
  - 终态收敛铁律：
    1. **单一自动建向量编排权**：OCR 成功后的自动建向量必须由单一权威（Rust Daemon `trigger_post_ocr_embed`）发起，或插件与 Daemon 共享幂等去重键；严禁两处同时提交不同 `scope_key` 互相触发 `pipeline_job_conflict` 假报错。
    2. **部分成功仍收敛**：批量 OCR 中即便有 1 篇失败或中途取消，**已成功解析的 N 篇必须照常刷缓存并进入自动建向量**，不得因整批 `rc != 0` 被遗弃在 `indexed_text_only`。
    3. **失败持久可见**：单篇 OCR 失败必须落盘 `papers.ocr_status = 'failed'` 与诊断摘要并递增 `vault_state_seq`，确保所有表面显示「待修复」并提供诊断与强制重跑入口。
    4. **强制重跑语义清晰**：右键「重新解析 OCR」与诊断弹窗「重试」必须显式带 `--force` / `--redo`，真实重跑 OCR 并覆盖旧 `meta.json` / `fulltext.md`，绝不能被 `planIndexRun` 静默跳过变成只跑向量。

### 2.2 前后端唯一共享状态机（Single Source of Truth Statechart）

> 全后端所有查询入口（`board_ops.rs`、`query_ops.rs`、`brief.rs`、`ocr list`）与前端 5 大表面必须共享 `derive_index_status`（`crates/paperforge-daemon/src/board_ops.rs:29-56`）的 6 态规范定义及统一中文词表：

| 规范状态枚举（SSOT） | 后端唯一判定条件 | 唯一标准中/英文词表（5 表面严格一致） | 允许的主动作 / 右键动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `no_pdf` | `!has_pdf` 或记录有 PDF 但本地文件已丢失且无有效 OCR 块 | `无 PDF` / `No PDF` | 抓取原文 PDF（禁止出现 OCR/建向量） | `pdf_only` |
| `pdf_only` | 本地 PDF 存在且尚无有效结构化正文块 | `仅 PDF` / `PDF Only` | 解析全文（OCR→自动建向量）、打开 PDF | `indexing` → `indexed` |
| `indexing` | 存在进行中的 `ocr` / `embed` / `index` 活跃任务（含批量队列中待处理篇） | `索引中` / `Indexing` | 查看进度、取消任务 | `indexed` / `indexed_text_only` / `needs_repair` |
| `needs_repair` | `ocr_status ∈ {failed, error, done_incomplete}` 或 `validity ∈ {pdf_replaced, corrupt, stale, claimed_done_missing}` | `待修复` / `Needs Repair` | 查看解析诊断、重新解析 OCR（`--force`） | `indexing` → `indexed` |
| `indexed_text_only` | 有效正文块 `> 0` 且 `valid_vector_count == 0` | `已 OCR` / `OCR Done` | 补充语义向量、重新解析 OCR（`--force`） | `indexing` → `indexed` |
| `indexed` | 有效正文块 `> 0` 且 `valid_vector_count > 0` | `已索引` / `Indexed` | 打开 PDF/重构阅读、重新解析 OCR（`--force`） | `indexed` |

- **异常与取消流转**：
  - **优雅取消 OCR**：`job.cancel` 先通过 `--cancel-stdin` 发送 `cancel\n` 并等待 `grace_ms`（如 3000ms），仅超时未退出时才 `kill_pid_tree`，避免写半截损坏磁盘文件。
  - **优雅取消 Embed**：`NativeJobRoute::Embed` 必须向 `embed_bridge` 透传 `cancel_flag`，中止后如实上报 `JobStatus::Cancelled`（不得继续后台写库并在结束后反手写 `Succeeded`）。
  - **云端/本地向量化恢复对称**：`embed.retry_auto` 与 `embed.resume_auto` 必须同时支持本地 ONNX 与云端 OpenAI-Compatible Embedding；且恢复失败时正确回滚持久化暂停标记。
  - **进程/宿主重启恢复**：`daemon.disconnected` 清空瞬态任务表，`daemon.connected` 立即向 `daemon.health.active_jobs` 对账并刷新 `base-snapshot`。

### 2.3 跨端 IPC / RPC 协议与错误码契约（冻结区）

| RPC / CLI 路由 | 请求参数 Schema | 响应与流式进度 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `ocr --dry-run` | `{ key?, all?, force? }` | `{ plan_token, needs_ocr_keys[], skip_ocr_keys[], target_status }` | `✅` |
| `job.stream` (`ocr --stream`) | `{ argv: ["ocr", "--stream", ...], plan_token }` | `stream.chunk` (`progress` 含 `progressPct`, `item_result`) + `stream.end` | `✅` |
| `job.submit` (`embed`) | `{ kind: "embed", argv: ["embed", "build", ...] }` | `{ accepted, job_id?, reason? }` | `✅` |
| `job.cancel` | `{ job_id?, stream_id?, grace_ms?: 3000, wait?: bool }` | `{ cancelled, status }` | `✅` |
| `embed.retry_auto` / `embed.resume_auto` / `embed.pause_auto` | `{ vault }` | `{ ok, reason?, status }` | `✅` |
| `memory-card base-snapshot` | `{ vault, keys? }` | `{ items: [{ zotero_key, index_status, has_pdf, pdf_file_missing, ... }] }` | `✅` |

- **错误码 → 前端 ERP 三段式文案映射表**：

| 后端 `ErrorCode` / `reason` | 真实根因 | 前端呈现方式 | L3 人类可读文案（问题 + 原因） | 可执行恢复按钮（Action CTA） |
| :--- | :--- | :--- | :--- | :--- |
| `OCR_RS_NOT_FOUND` | 伴随 OCR 引擎缺失或未解压 | 持久 Banner / Toast | 解析引擎未安装，无法解析全文 | 前往设置安装引擎 |
| `OCR_FAILED` / 401 / 429 | OCR 凭据失效、限流或 PDF 损坏 | 持久错误态（`needs_repair`）+ 诊断弹窗 | 全文解析失败（可展开具体原因） | 重新解析 OCR / 打开凭据设置 |
| `EMBED_FAILED` / 熔断 (`failures >= 2`) | 本地模型缺失或云端向量接口失败 | 悬浮球/队列告警 + Companion 卡片 | 语义向量构建失败，全文已保存 | 重试建向量 / 检查向量设置 |
| `pipeline_job_conflict` | 同类流水线任务已在执行 | 静默合并或温和提示（非假报错） | 任务已在后台运行，无需重复提交 | 查看后台队列 |
| `vault_upgrade_barrier_active` | 正在执行 Vault 升级迁移 | Banner / Toast | 正在升级文献库结构，请稍候完成 | 查看升级进度 |

### 2.4 跨表面单一真源一致性矩阵（Cross-Surface Sync）

| 表面 | 订阅的事件 / 刷新机制 | 变更后预期 UI 状态 | 防打架策略 |
| :--- | :--- | :--- | :--- |
| **Base 表格 / 卡片 / 筛选** | `paperforge:state-changed` + `isOcrRunningForKey`（需同时识别 `ocr`/`embed`/`index` 与批队列） | 实时切 `索引中 → 已索引`；`pdf_file_missing` 同时纳入 `no_pdf` 筛选 | 表格与卡片共用同一词表函数，严禁各自拼写「缺少 PDF / 部分解析」 |
| **Companion 伴读侧栏** | 订阅 `paperforge:state-changed`（不得丢弃活跃任务切换事件） | 论文卡实时显 `索引中`；`needs_repair` 必须提供「查看诊断 / 重试解析」按钮 | 禁用 `/pf-deep` 黑话，且 `indexed_text_only` 状态卡与提示卡绝不互斥 |
| **悬浮球 & 活动队列抽屉** | `getActiveBackgroundTasks()`（去重，单篇 OCR 只显示 1 条任务） | 悬浮球与队列进度条共同消费 `task.progressPct`；每行提供取消按钮 | 彻底消除本地 `index` 与 daemon `ocr` 重复投影导致的「运行中 · 2」 |
| **Quick Switcher** | `base-snapshot` + 活跃任务状态 | 统一 6 态词表，`no_pdf` 永不静默隐藏徽标 | 统一调用标准词表映射 |
| **OCR 诊断弹窗 & PDF 阅读器** | `base-snapshot` / `paper-board`（不得仅靠裸 `ocr_status=='done'` 判「已索引」） | `indexed_text_only` 诚实显示「已 OCR」；重试显式走 `--force` | 废弃 `ocr-diagnostic-modal` 内私有状态词映射 |

### 2.5 数据迁移、升级兼容与三轴预算
- **凭据兼容**：API Key 统一走 OS Keyring + 环境变量通道（`auth_ops.rs` + `secret-storage.ts`），插件版本升级绝不清空或覆盖用户已存凭据。
- **三轴预算**：
  - 存储：OCR 产物单份落盘，重复/失败重试覆盖清理旧临时文件，不留孤儿目录。
  - 内存：批量 OCR 与向量化分篇流式执行，不把全库正文常驻内存。
  - 耗时：单篇状态派生与 `base-snapshot` 走 SQLite 索引，交互刷新 `< 150ms`。
- **横向兄弟影响清单**：`board_ops.rs`、`query_ops.rs`、`brief.rs`（3 处后端状态派生）、`paperforge-base-view.ts`（Table + Card + Filter）、`dashboard.ts`、`floating-orb.ts`、`activity-popover.ts`、`ocr-diagnostic-modal.ts`、`quick-switcher.ts`。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 源码审计对账）

> 以下为 `b6cc5188` 真实源码逐行对账结果；所有 `[ ]` 均为已定位到精确行号的真实开环缺陷。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **单源自动建向量与部分成功收敛** | 无双触发冲突；部分失败/中途取消时已成功篇仍收敛建向量；不吞 `build_memory_db` 错 | `[ ]` | **GAP-OCR-01** (`supervisor.rs:2839-2841` vs `main.ts:2016,2342` 双触发 `scope_key` 冲突致假报错)；**GAP-OCR-02** (`supervisor.rs:2804-2841` & `main.ts:1968,2310` 部分失败/取消丢弃已成功篇)；**GAP-OCR-04** (`supervisor.rs:5659` `let _ = build_memory_db(...)` 静默吞错) |
| **B2** | **失败态持久落盘与统一状态派生** | OCR 失败落盘 `ocr_status='failed'`；`brief.rs` 与 `board_ops.rs` 派生口径一致 | `[ ]` | **GAP-OCR-03** (`supervisor.rs:5394-5407,5685-5738` 失败未写 SQLite/`meta.json` 导致刷新后恢复 `pdf_only`)；**GAP-OCR-09** (`brief.rs:468,711,1306` 未查 `validity.state` 与 `pdf_file_missing`) |
| **B3** | **优雅取消（OCR & Embed）** | OCR 先走 `--cancel-stdin` 宽限退出；Embed 响应 `cancel_flag` 且不反向写 `Succeeded` | `[ ]` | **GAP-OCR-05** (`supervisor.rs:2650-2688` Embed 忽略 `cancel_flag` 致幽灵写库与矛盾终态)；**GAP-OCR-06** (`supervisor.rs:2919-2941` OCR 取消跳过 `--cancel-stdin` 立即 `kill_pid_tree`) |
| **B4** | **云端/本地向量化恢复对称 & 凭据安全** | `embed.retry_auto`/`resume_auto` 兼容云端；暂停回滚逻辑正确；Key 升级不丢 | `[ ]` | 凭据存储 `✅` (`auth_ops.rs:805-961`, `secret-storage.ts:1-68`)；**GAP-OCR-07** (`supervisor.rs:3505-3508` 云端向量被 `local_embedding_disabled` 拒绝，且 `3549-3551` 暂停回滚条件 `!cleared` 取反) |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **五表面状态单一真源 & 实时任务对齐** | 5 表面词表与判定 100% 一致；队列无重复任务；Companion/QuickSwitcher 感知运行态 | `[ ]` | **GAP-OCR-11** (`main.ts:4793-4819` 重复推送 `ocr`+`index` 显示「运行中 · 2」)；**GAP-OCR-12** (`main.ts:4870-4876` `isOcrRunningForKey` 漏 `embed`/`index` 及批队列，`dashboard.ts:9340` 丢弃 `assetsChanged===false`)；**GAP-OCR-13** (`paperforge-base-view.ts:1341,1357` `pdf_file_missing` 被 `no_pdf`/`pending` 双重漏筛)；**GAP-OCR-14** (`ocr-diagnostic-modal.ts:62-64` 把 `indexed_text_only` 错标「已索引」；5 表面「无 PDF/缺 PDF/缺少 PDF」「待修复/解析异常/部分解析」词表漂移) |
| **F2** | **队列控制与进度反馈闭环** | ActivityPopover 显示真实 `progressPct` 且每行有取消按钮；「重新解析 OCR」真正重跑 | `[ ]` | **GAP-OCR-08** (`paperforge-base-view.ts:6770-6782` 右键「重新解析 OCR」未传 `force` 被跳过变成只跑向量；`main.ts:7236-7238` 诊断重试同理)；**GAP-OCR-10** (`main.ts:5446-5529,6283-6317` 未传 `onCancelTask` 致队列无取消按钮，`activity-popover.ts:159-169` 忽略 `progressPct` 致单篇卡 0%) |
| **F3** | **防御式布局与无障碍闭环** | 状态胶囊双编码（Lucide SVG + 文本）、4 档宽度零截断、Companion `needs_repair` 可操作 | `[ ]` | 胶囊双编码与窄栏布局 `✅` (`paperforge-base-view.ts:2138-2297`)；**GAP-OCR-12b** (`dashboard.ts:2780-2861` Companion 论文卡在 `needs_repair` 态缺修复/诊断按钮) |
| **F4** | **错误与恢复闭环** | `formatHumanError` / `formatDaemonNotice` 映射到位、无-PDF/已索引点索引有清晰回执 | `[ ]` | 核心错误映射 `✅` (`feedback.ts:60-255`)；**GAP-OCR-14b** (`main.ts:2193-2246` 对无 PDF 或已索引项点索引时静默提交空/全库 embed 且无提示) |
| **F5** | **文案与认知闭环** | 零 `/pf-deep`、`Agent` 等黑话泄漏 | `✅` | 已清除 `dashboard.ts` 与 `i18n.ts` 矛盾卡片及内部黑话 (`8149a5c5`) |
| **F6** | **生命周期清理与重连恢复** | `daemon.disconnected/connected` 正常对账 | `✅` | `main.ts:763-779, 1290-1346` |
| **F7** | **横向兄弟与矩阵对齐** | 5 表面全部清扫并在 `DESIGN-AUDIT-MATRIX.md` 更新 | `[ ]` | 待上述 14 项 GAP 修复后统一收口 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 持续更新）

### 4.1 L1 机器下限（Automated Floor）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含闭环卫生） | `python3 -I scripts/preflight.py` | `✅` | 基线 `9/9 passed` |
| IPC 路由全覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `✅` | `75 CLI / 53 RPC / 2 job — 100% registered` |
| Rust 核心测试（含待补 GAP-OCR-01~07/09 回归） | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待补部分失败收敛、失败落盘、Embed 取消、云端重试回归测试 |
| 插件 Vitest（含待补 GAP-OCR-08/10~14 回归） | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[ ]` | 基线 `103/103 (1,382 passed)`；待补右键强制重跑、单任务去重、Popover 进度与取消、5 表面词表一致性测试 |
| 真实 Chromium UI 混沌套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `✅` | 基线 `4/4 passed` |

### 4.2 L2 真实 Chromium 像素与体感上限

| 核验场景 | 证据标识 | 核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| Base + Companion + Orb 运行态与终态收敛（Light/Dark） | 待修复后实截 | 待验证单篇 OCR 期间进度条平滑推进（悬浮球+队列同步）、完成后 5 表面同秒切「已索引」 | `[ ]` |
| 部分失败 / 手动取消 / `needs_repair` 恢复闭环 | 待修复后实截 | 待验证失败篇留「待修复」且成功篇完成建向量 | `[ ]` |

### 4.3 真机待确认项（Beta 通道验证清单）
- 在真实 Windows Obsidian 上对 3 篇文献（1 篇正常、1 篇损坏 PDF、1 篇已有 OCR）跑一次批量索引 + 中途点取消，核对悬浮球、队列抽屉、Base、Companion 与重启后的最终一致态。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 全量源码审计 | 以新闭环规范反向审计 OCR→Embed→五表面状态链路 | 定位 14 项真实开环缺陷（`GAP-OCR-01`～`GAP-OCR-14`，涵盖双触发竞态、部分失败遗弃、失败不落盘、Embed/OCR 取消失灵、云端重试报错、右键重跑失效、队列 0% 与重复任务、5 表面词表漂移） | 已登记为本 Spec 阻断项，作为下一轮修复闭环清单 | `pending-closure` |
