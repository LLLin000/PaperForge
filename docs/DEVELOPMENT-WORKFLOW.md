# PaperForge 完整开发流程与三层闭环工程规范（Development Workflow SSOT）

> **权威定位**：本文档是 PaperForge 全仓（Rust 守护进程 + 伴随引擎 + Obsidian 插件 + Skills）的**唯一研发流程宪法**。
> 所有人类维护者与 AI Agent 在立项、设计、编码、验证、发版及缺陷回溯时，均须严格遵守本流程。
>
> **核心铁律**：
> 1. **先闭环、后编码**：需求未在 `docs/rfcs/` 活 RFC 中想透所有状态、异常、控制权归属与出口，严禁写第一行生产代码。
> 2. **严禁笼统大包干（三条强制拆分红线）**：跨 ≥2 域共享机制、多文档控制权冲突、复杂子组件必须拆分为独立 `XC-` 契约或原子子 RFC，并强制**双向互链**。
> 3. **活文档同步（Living RFC）**：开发过程中实时把中环落地与内环验收回写到 RFC；**功能做完 = RFC 精美且与代码 100% 对齐**，严禁事后补写或让文档沦为废纸。
> 4. **双层验证与 PDCA 进化**：机器门禁守下限，真实渲染与交互核验把上限；每个真机缺陷必须反哺同类清扫、自动化回归与规范升级。

---

## 1. 需求分级标准与文档准入门槛（T0 – T3）

用**影响面与复杂度**严格分级，做到**大需求绝不漏项、小改动绝不官僚**：

| 级别 | 适用范围（满足任一条即升级） | 必备文档与模板（`docs/rfcs/`） | 冻结审批要求 | 必备验证下限 |
| :--- | :--- | :--- | :--- | :--- |
| **T0 · 零行为微调** | 纯注释/文档纠错、文案错别字、单行样式 Token 修正、依赖补丁 | 无需独立 RFC（在 Commit/PR 说明即可） | 无 | `preflight.py` 全绿 |
| **T1 · 缺陷修复 / 局部微增强** | 单模块 Bug 修复、单个交互细节打磨（不新增跨端协议/不改核心状态机/不跨 ≥2 域） | **1 页 PDCA 修复卡**（[hotfix-card.md](rfcs/templates/hotfix-card.md)）或追加至原功能 RFC 的 Revision 日志 | 写清根因与兄弟清扫范围后即可开工 | 根因单测/混沌回归 + 同类兄弟清扫 + `preflight.py` |
| **T2 · 单端原子需求** | 新增/重构单一前端原子视图/子组件；或新增/重构单一后端模块、MCP、Skills、传输协议（不改跨端 IPC） | **前端原子 RFC**（[frontend-rfc.md](rfcs/templates/frontend-rfc.md)）**或** **后端原子 RFC**（[backend-rfc.md](rfcs/templates/backend-rfc.md)） | **外环全部填完并冻结（`status: approved`）后方可写代码** | L1 全套单端自动化门禁 +（前端）真实 Chromium 多宽度双主题核验 |
| **T3 · 融合原子需求 / 跨切面仲裁契约** | 同时改动 Rust Daemon + Obsidian 插件的原子功能；**或任何跨 ≥2 域共享机制 / 控制权冲突仲裁** | **前后端融合原子 RFC**（[fullstack-rfc.md](rfcs/templates/fullstack-rfc.md)）**或** **跨切面/仲裁契约**（[xc-contract.md](rfcs/templates/xc-contract.md)） | **外环 + 跨端/仲裁契约 Freeze，确认字段/错误码/优先级唯一对齐后方可开工** | 全套 L1 机器门禁（含 IPC + 双向互链 + Rust + Vitest + Chromium 混沌）+ L2 像素审验 |

---

## 2. 三条不可违反的活 RFC 拆分红线（Granularity & Anti-Bloat Law）

凡在写/审活 RFC 过程中发现以下任一情况，**严禁硬塞进单一功能文档或在两份 RFC 里各自重复定义**，必须立刻拆成独立文件并在关联文档的 YAML Frontmatter `related_rfcs` 中**严格双向互链**（受 `scripts/check_closed_loop_hygiene.py` 机器自动校验）：

1. **红线 1 · 跨 ≥2 个产品域/表面的共享机制** → 拆为独立 `docs/rfcs/XC-YYYY-NNN-<slug>.md`
   - 例如：全局 `LayerStack` Esc 退栈与灯箱统一（`XC-2026-001`）、跨表面单一真源总线（`XC-2026-002`）、SQLite/Sidecar 并发锁与原子 IO（`XC-2026-003`）、Daemon 非阻塞调度与协作取消（`XC-2026-004`）、统一错误 ERP 与禁假绿降级（`XC-2026-005`）。
   - 各业务 RFC 只引用条款编号，严禁重复拷贝或私自改写。
2. **红线 2 · 两份 RFC 对同一状态/手势/数据存在控制权冲突** → 拆为独立 `docs/rfcs/XC-YYYY-NNN-<slug>.md` 仲裁契约
   - 例如：双模阅读器（PDF/并排译文/重构 iframe）视口手势 vs 批注高亮与撤销栈（`XC-2026-006`）；用户 `.md` 笔记主权（D-2/D-3）× Zotero 只读边界 × 升级/回收站写删保护（`XC-2026-007`）。
3. **红线 3 · 组件族内某单个子组件状态机极其复杂、拥有独立成熟度周期** → 从族中升格拆为带后缀字母的独立原子文件
   - 例如：`FE-2026-003A / 003B / 003C`（PDF 主视口 / 实时翻译 / 重构阅读器）、`FS-2026-005A / 005B / 005C`、`BE-2026-009A / 009B / 009C`。

---

## 3. 五阶段循环闭环研发流程（Stage-Gate Lifecycle）

每个 T2/T3 需求都必须走完以下 **5 个阶段**，并在 RFC 顶部的 YAML Frontmatter 中实时推进 `status` 字段：

```mermaid
flowchart LR
    S0["Stage 0: Triage & Split<br/>分级定模板 + 过3条拆分红线<br/>status: draft"] --> S1["Stage 1: Outer Loop<br/>外环想透并冻结 + 双向互链<br/>status: review -> approved"]
    S1 --> S2["Stage 2: Middle Loop<br/>垂直切片开发 + 活文档实时同步<br/>status: in_progress"]
    S2 --> S3["Stage 3: Inner Loop<br/>L1机器下限 + L2像素上限<br/>status: verifying"]
    S3 --> S4["Stage 4: Closure & PDCA<br/>归档锁定 + 源码锚点完整<br/>status: shipped"]
    S4 -. "后续缺陷 / 二期演进<br/>直接从原 RFC 或 XC 契约出发" .-> S1
```

### Stage 0：需求接诊、分级与防膨胀预拆
1. 明确真实用户痛点与非目标（Non-Goals）。
2. 先过第 2 节**三条拆分红线**：是否触及已有 `XC-` 契约？是否需要新立 `XC-` 仲裁契约？是否应拆成 `A/B/C` 独立子 RFC？
3. 在 `docs/rfcs/` 下按统一命名规则建档：`^(XC|FE|BE|FS|HF)-\d{4}-\d{3}[A-Z]?-[a-z0-9-]+\.md$`，并立即登记到 [docs/rfcs/README.md](rfcs/README.md)。

### Stage 1：外环设计冻结（Outer Loop — RFC Freeze）
开工前必须在文档里写透并冻结（**外环严禁残留 `TBD`**）：
1. **面包板连线（Breadboarding）**：`Places → Affordances → Connections`，零断路按钮、零死胡同。
2. **全状态 × 事件矩阵（Total Statechart）**：覆盖 5+N 态、空态分治、异常/取消/重试与终态收敛。
3. **跨端与跨切面契约对齐**：锁定 RPC 路由/Schema/错误码，并在 `related_rfcs` 与所有相关 `XC-` 及兄弟 RFC 建立**双向互链**。
4. **兔子洞与极端条件预拆**：大库、超长标题、4 档容器宽度（`1280/850/680/540px`）、双主题、物理滚轮/触控板、Windows 文件锁、校园网登录墙。
5. **验收标准预设**：开工前明确 L1 自动化测试与 L2 像素核验清单。
6. **学术保真 × UX 耦合契约（学术文献/OCR/翻译/检索/引文/MCP 证据类必填）**：对齐 `home/standards/SCHOLARLY-FIDELITY-CORE.md`（`SCH-001`–`SCH-005`），在同一份活 RFC 内完成 5 表签收（引用公理、证据/字段溯源矩阵、保真底线与不确定态诚实表达、身份归一化与禁静默覆写、黄金论文样本手检演练 Golden Paper Walkthrough）。非文献类功能显式注明「不适用」。

### Stage 2：中环实现与活文档实时同步（Middle Loop — Live Sync）
1. 按垂直切片开发，每落地一个模块当场把**精确源码锚点（`file:line` / 符号）**回写至 RFC 中环台账。
2. **零漂移铁律（Zero Drift）**：实现中若调整字段、状态或裁决规则，必须在同一次提交中同步修订对应 RFC / `XC-` 契约，并更新 [docs/DESIGN-AUDIT-MATRIX.md](DESIGN-AUDIT-MATRIX.md)。
3. 触及共享模式时强制执行**横向兄弟清扫**。

### Stage 3：内环双层验证（Inner Loop — Dual-Layer Verification）
1. **L1 · 机器下限（一项不过即阻断）**：
   - `python3 -I scripts/preflight.py`（含 `check_closed_loop_hygiene.py` 双向互链与 RFC/CSS/i18n 闭环门禁）
   - `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1`
   - `npm run build && npm run typecheck && npm run gallery && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench`
   - `node scripts/check_ipc_route_coverage.mjs`
   - `python3 scripts/dev/run_all_ui_chaos.py`（凡涉 UI/样式/阅读器/Base/Settings 必跑）
2. **L2 · 像素与体感上限（禁 JSDOM 盲签）**：真实 Chromium 多宽度 × 深浅双主题截图人工逐张核验；无法在云端沙箱复现的真机硬件/外网项诚实记入「真机待确认项」。

### Stage 4：结项归档与 4 步 PDCA 进化闭环
1. 结项置 `status: shipped` 时，门禁强制校验：全文 `0 TBD`、中环/内环 `0` 未勾 `[ ]`、`pr_or_commit` 为真实提交号、双向互链 100% 对称。
2. 未来出现真机 Bug 或二期需求，**第一步从 `docs/rfcs/` 原 RFC 与相关 `XC-` 契约出发**，走完 **4 步 PDCA**：根因修复 → 横向兄弟清扫 → 补自动化回归断言 → 反哺 `XC-` / 规范 / 静态门禁。

---

## 4. AI Agent 与多 Agent（Swarm）协同纪律

1. **并行拆活先锁契约与文件所有权**：多 Agent 并行前，必须按原子 RFC 与 `XC-` 契约冻结接口签名和严格不重叠的文件清单。
2. **发版纪律**：日常验证统一走 `beta` prerelease 通道，绝不污染 `master` 与稳定版 `Latest`；仅真机验绿后按补丁号（`X.Y.Z -> X.Y.(Z+1)`）合并主干发稳定版。

---

## 5. 七道发版前 CI 防线、12 条核心用户旅程与 4 灯 `release_gates`

在日常 L0/L1 预检之上，全仓统一维护 **7 道发版前 CI 防线**（由 `docs/CUJ-MATRIX.yaml`、`scripts/check_cuj_and_drift.py` 与 `.github/workflows/{ci,publish,companion-roll}.yml` 机器执行）：

| 防线 | 覆盖目标 | 权威入口 / 门禁 |
| :--- | :--- | :--- |
| **1. N-1 混版本与脏库矩阵** | 旧 daemon `UNKNOWN_OP` 诚实报错、老库 v1.5、脏库嵌套目录/重名笔记/坏配置 fail-closed | `paperforge/plugin/tests/client/real-client-e2e.test.ts` |
| **2. 大库规模性能预算** | 1,000 篇脏库 `fast < 800ms`、`deep < 6s`、单项修复 `< 600ms`、归档→缓存新鲜→还原 `< 15s`、并发锁与浸泡内存 | `scripts/dev/ci_scale_perf_gate.py` |
| **3. 12 条 CUJ 真按钮 E2E** | 覆盖安装到 MCP 的 12 条核心用户旅程（`CUJ-01`..`CUJ-12`），真按钮端到端操作与真实 Obsidian 验真 | `docs/CUJ-MATRIX.yaml` + `smoke_fullstack_gui_daemon.py` + `ci_real_obsidian_e2e.py` |
| **4. 视觉工艺防退化** | 浅/深双主题、`1280px`/`680px`、零嵌套框、零 `border-left` 色条、`>=12px` 中文下限与截图留档 | `scripts/dev/stress_base_sidebar_settings_chaos.py` + `ux-uikit-wave.test.ts` |
| **5. 伴随仓预发布联动** | 伴随引擎发布后自动触发 `companion-roll.yml` 兼容性冒烟与 SHA-256 核验 | `.github/workflows/companion-roll.yml` + 4 伴随仓 `release.yml` |
| **6. 故障注入与破坏性护栏** | 坏 JSONL / 非法 UTF-8 / 路径穿越 fail-closed、不破坏既有笔记与批注、错误横幅诚实可重试 | `annotations_ops.rs` / `org_ops.rs` 单测 + `L3.5:fault-injection` |
| **7. Beta → Stable 两级发版闸门** | 稳定版强制校验 `open_gaps == 0`、CUJ 锚点全绿、全 RFC 带 `release_gates`，且同版本号已先发 `beta` 预发布 | `.github/workflows/publish.yml` + `check_cuj_and_drift.py --require-stable-ready` |

### 4 灯 `release_gates` 与 Spec-Code 漂移门禁

每份活 RFC 的 ```` ```yaml rfc-status ```` 状态卡均须维护 `stage`（`draft | approved | built | ci_green | beta_verified | shipped`）、`owned_paths` 与 4 灯 `release_gates`：
- `cuj_e2e`（**核心流程灯**）：关联的 `CUJ-01`..`CUJ-12` 测试编号。
- `perf_budget`（**大库性能灯**）：可量化延迟/内存上限。
- `upgrade_compat`（**升级兼容灯**）：N-1 守护进程与老库兼容性结论。
- `rollback_safe`（**可逆恢复灯**）：是否支持无损回退/原子恢复（布尔值）。

**Spec-Code 漂移门禁**：`scripts/check_cuj_and_drift.py --base <sha>` 会对照 `git diff --name-only <base>...HEAD`——若改动命中某 RFC 的 `owned_paths` 却未同步更新该 RFC 或其关联 CUJ 锚点测试，将自动告警（加 `--strict-drift` 直接阻断）。

---

## 6. 自动化闭环门禁速查表

| 门禁层 | 命令 | 守住的闭环底线 |
| :--- | :--- | :--- |
| **一键本地预检（13 门禁）** | `python3 -I scripts/preflight.py` | 串联全套 L0 静态检查、ESLint、CSS、Obsidian Review、活 RFC 门禁与 CUJ/漂移门禁 |
| **活 RFC 与双向互链门禁** | `python3 -I scripts/check_closed_loop_hygiene.py` | 校验 5 套模板、全部 `docs/rfcs/` 命名/元数据/阶段闸门、`stage`/`release_gates` 语法、**`related_rfcs` 100% 双向对称**、CSS `0 !important` / 尾部唯一 `.pf-is-hidden` / `0 @container` 自查、L3 零黑话 |
| **12-CUJ 锚点、README 同步与漂移门禁** | `python3 -I scripts/check_cuj_and_drift.py --check-readme` | 校验 `CUJ-01`..`CUJ-12` 实存锚点、全部 35 份 RFC 的 `stage`/`owned_paths`/`release_gates`、`docs/rfcs/README.md` 自动汇总一致性（`--sync-readme` 可确定性回写，`--base <sha>` 检测规范-代码漂移，`--require-stable-ready` 用于稳定版闸门） |
| **IPC 跨端路由覆盖** | `node scripts/check_ipc_route_coverage.mjs` | 防止前端调用未注册后端路由或协议漂移 |
| **产品行为契约** | `python3 -I scripts/contracts_lint.py` | 226 条产品行为契约（`docs/PRODUCT-BEHAVIOR-CONTRACT.md`）与 `tests/contracts_ratchet.json` 双向对齐 |
| **真实 Chromium UI 混沌** | `python3 scripts/dev/run_all_ui_chaos.py` | 真引擎校验多宽度溢出、工具栏单行、隐藏泄漏、滚轮物理与并排同步 |
