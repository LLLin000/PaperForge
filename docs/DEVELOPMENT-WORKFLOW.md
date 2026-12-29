# PaperForge 完整开发流程与三层闭环工程规范（Development Workflow SSOT）

> **权威定位**：本文档是 PaperForge 全仓（Rust 守护进程 + 伴随引擎 + Obsidian 插件 + Skills）的**唯一研发流程宪法**。
> 所有人类维护者与 AI Agent 在立项、设计、编码、验证、发版及缺陷回溯时，均须严格遵守本流程。
>
> **核心铁律**：
> 1. **先闭环、后编码**：需求未在文档里想透所有状态、异常与出口，严禁写第一行生产代码。
> 2. **活文档同步（Living Spec）**：开发过程中实时把中环落地与内环验收回写到需求文档；**功能做完 = 需求文档精美且与代码 100% 对齐**，严禁事后补写或让文档沦为废纸。
> 3. **双层验证与 PDCA 进化**：机器门禁守下限，真实渲染与交互核验把上限；每个真机缺陷必须反哺同类清扫、自动化回归与规范升级。

---

## 1. 需求分级标准与文档准入门槛（T0 – T3）

不是所有改动都走同样重的流程；用**影响面与复杂度**严格分级，做到**大需求绝不漏项、小改动绝不官僚**：

| 级别 | 适用范围（满足任一条即升级） | 必备文档与模板 | 冻结审批要求 | 必备验证下限 |
| :--- | :--- | :--- | :--- | :--- |
| **T0 · 零行为微调** | 纯注释/文档纠错、文案错别字、单行样式 Token 修正、依赖补丁 | 无需独立 Spec（在 Commit/PR 说明即可） | 无 | `preflight.py` 全绿 |
| **T1 · 缺陷修复 / 局部微增强** | 单模块 Bug 修复、单个交互细节打磨、单条 CLI 参数或单处 UI 边界修补（不新增状态/不新增跨端协议） | **1 页闭环修复卡**（[hotfix-card.md](specs/templates/hotfix-card.md)）或追加至原功能 Spec 的「迭代与问题溯源日志」 | 写清根因与兄弟清扫范围后即可开工 | 根因单测/混沌回归 + 同类兄弟清扫 + `preflight.py` |
| **T2 · 单端标准需求** | 新增/重构前端组件或视图；或新增/重构后端独立算法、存储表、后台任务、防封禁策略（仅单端变更，不改跨端 IPC 协议） | **前端细化需求文档**（[frontend-spec.md](specs/templates/frontend-spec.md)）**或** **后端细化需求文档**（[backend-spec.md](specs/templates/backend-spec.md)） | **外环全部填完并评审冻结（`Spec Frozen`）后方可写代码** | L1 全套单端自动化门禁 +（前端）真实 Chromium 多宽度双主题截图核验 |
| **T3 · 前后端融合 / 核心架构需求** | 任何同时改动 Rust Daemon/伴随引擎 + Obsidian 插件的功能；新增/变更 IPC 路由或 SQLite Schema；跨多表面联动工作流；影响升级迁移或安装分发 | **前后端融合细化需求文档**（[fullstack-spec.md](specs/templates/fullstack-spec.md)）+ 必要时新增 ADR | **外环 + 跨端契约 Freeze，确认前后端字段/错误码/状态机唯一对齐后方可并行开工** | 全套 L1 机器门禁（含 IPC 覆盖 + Rust + Vitest + `ci_real_e2e` + Chromium 混沌）+ L2 像素审验 |

> **升级判定红线（宁升勿降）**：
> - 原本按 T1 修 Bug，排查发现需要改状态机、改多表面联动或新增 RPC → **立即升级为 T2/T3**，补齐 Spec 再改。
> - 任何触及用户数据安全（Zotero 同步、SQLite 迁移、Frontmatter 写入、API Key/凭据存储）的改动 → **至少 T2/T3**，严禁走 T0。

---

## 2. 五阶段循环闭环研发流程（Stage-Gate Lifecycle）

每个 T2/T3 需求都必须走完以下 **5 个阶段**，并在需求文档顶部的 YAML Frontmatter 中实时推进 `status` 字段：

```mermaid
flowchart LR
    S0["Stage 0: Triage<br/>分级定模板<br/>status: draft"] --> S1["Stage 1: Outer Loop<br/>外环想透并冻结<br/>status: review -> approved"]
    S1 --> S2["Stage 2: Middle Loop<br/>垂直切片开发 + 活文档同步<br/>status: in_progress"]
    S2 --> S3["Stage 3: Inner Loop<br/>L1机器下限 + L2像素上限<br/>status: verifying"]
    S3 --> S4["Stage 4: Closure & PDCA<br/>归档索引 + 源码锚点锁定<br/>status: shipped"]
    S4 -. "后续缺陷 / 二期需求<br/>直接从原 Spec 发起 Revision" .-> S1
```

### Stage 0：需求接诊与分级（Triage & Intake）

1. 明确需求解决的**真实用户痛点**与**非目标（Non-Goals）**——先把不做什么划清，防止范围蔓延。
2. 对照第 1 节确定级别（`T1/T2/T3`）与类型（`frontend` / `backend` / `fullstack` / `hotfix`）。
3. 在 `docs/specs/` 下按统一命名规则创建文档：
   - 命名规范：`PF-YYYYMMDD-<kebab-slug>.md`（例如 `PF-20261229-fetch-webvpn-closed-loop.md`）。
   - 若是对已有功能的二期增强或缺陷修补，优先打开该功能已归档的 Spec，在其「迭代与问题溯源日志」中登记新 Revision（大改则新立 Spec 并相互链接 `supersedes / related_specs`）。
4. 立即在 [docs/specs/README.md](specs/README.md) 的台账表登记该 Spec。

### Stage 1：外环设计冻结（Outer Loop — Spec Freeze）

**目标**：在写第一行代码前，把整件事的边界、状态、交互、协议、异常处理和极端场景在需求文档里全部闭环。

必须完成并锁死的 6 件事：
1. **面包板流（Breadboarding）**：逐条写明 `触发入口（Places）→ 交互触点（Affordances）→ 去向与终态（Connections）`，确认零断路按钮、零悬空分支。
2. **全状态 × 事件矩阵（Total Statechart）**：穷举所有状态（禁止模糊布尔拼装）与事件（开始、进度、成功、部分完成、取消、失败、超时、离线、重试、过期响应丢弃、卸载清理），保证**每个中间态都有清晰终态收敛路径**（例如 `解析全文` 必须闭环到 `已索引`，不得停在半截中间态）。
3. **跨表面与跨端契约（SSOT）**：
   - 前端：明确 Base / Companion / 悬浮球 / PDF / Settings 谁消费、如何实时同步同一真源。
   - 后端：明确 SQLite 表/列、文件布局、原子写入与崩溃恢复、存储/内存/性能三轴权衡。
   - 融合：精确定义 RPC 路由、入参/出参 JSON Schema、错误码 → L3 人类可读 ERP 文案映射。
4. **兔子洞与极端条件预拆（Rabbit-Hole Patching）**：提前列清真实世界极端数据与环境（如 1000+ 篇大库、超长无空格标题、540px/680px 窄分栏、Windows 物理滚轮与触控板混用、校园网 WebVPN 登录墙、升级覆盖旧配置、断网离线）。
5. **横向兄弟影响面清单（Sibling Impact List）**：列出全仓复用相同模式/原语/样式的兄弟组件或模块，确认本次改动不会破坏它们，或同步升级以保持全仓一致。
6. **验收标准预设（Acceptance Criteria）**：开工前就写好可执行的通过判据（哪些 Vitest、哪些 Rust test、哪些 Chromium 混沌断言、哪几张宽度×主题截图）。

> **准出门禁**：只有外环所有必填项无 `TBD`、无悬空出口，状态置为 `approved` 后，才允许进入 Stage 2 写代码。

### Stage 2：中环实现与活文档实时同步（Middle Loop — Live Sync）

**目标**：按**垂直切片（Vertical Slice）**推进实现（宁可先打通一条完整端到端闭环，也不做一堆半成品），并在编码过程中**实时维护需求文档**。

强制规则：
1. **七维组件闭环逐项勾选**（前端/融合必填）：每完成一个组件或子面，当场在 Spec 的「中环七维闭环追踪表」里填入**真实源码路径与行号/符号锚点**，并将对应状态从 `⬜` 更新为 `✅`。
2. **三轴工程契约逐项核对**（后端/融合必填）：实测存储增量、内存占用、关键路径耗时，写入 Spec 的工程指标表。
3. **设计偏离即时回写（Zero Drift Rule）**：实现过程中一旦发现原设计需要调整（如字段名微调、新增边界状态、改用更优算法），**必须在同一次提交中同步修订需求文档并在变更记录里说明原因**。绝不允许“代码改了、Spec 还是旧方案”。
4. **横向兄弟同步清扫**：触及公共样式、公共交互原语或共享状态逻辑时，按 Stage 1 列出的兄弟清单逐一核对并同步对齐。
5. **前端同步维护总账本**：任何组件完成升级或新建，同步更新 [docs/DESIGN-AUDIT-MATRIX.md](DESIGN-AUDIT-MATRIX.md) 对应行。

### Stage 3：内环双层验证（Inner Loop — Dual-Layer Verification）

遵循业界“**机器守下限，人眼把上限**”的双层门禁定律，验证结果必须**完整回填至需求文档的「内环验收报告」章节**：

1. **L1 · 机器下限（Automated Floor — 一项不过即阻断）**：
   - 通用 L0 与闭环门禁：`python3 -I scripts/preflight.py`（含版本同步、零机密路径、零证据追踪、模块图、产品契约、ESLint、CSS 闭环卫生、Obsidian Review、Spec 结构校验）。
   - Rust 核心：`cargo fmt --check`、`cargo clippy --all-targets`、`cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1`。
   - 插件构建与单测：`npm run build && npm run typecheck && npm run gallery && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench`。
   - 跨端契约：`node scripts/check_ipc_route_coverage.mjs`。
   - 真实浏览器交互混沌测试（凡涉及 UI/CSS/阅读器/Base/Settings）：`python3 scripts/dev/run_all_ui_chaos.py`。
   - 真实端到端验证（T3 融合需求）：`python3 scripts/ci_real_e2e.py`（或对应子集）。
2. **L2 · 像素与体感上限（Human / Pixel Ceiling — 禁 JSDOM 盲签）**：
   - 对涉及 UI 的需求，必须在真实 Chromium 中渲染并人工逐张核验关键宽度（`1440 / 1060 / 850 / 680 / 540px` 按适用面）× **Light + Dark 双主题** + **核心异常态/空态**截图，将核验结论填入 Spec 验收表。
   - **红线**：严禁仅凭 JSDOM 单测通过就宣称 UI 布局、滚轮、暗色对比度或窄分栏没有问题。

### Stage 4：结项归档与缺陷反哺闭环（Closure & PDCA）

1. **Spec 结项锁定**：
   - 确认需求文档中**零 `TBD`**、中环与内环所有阻断项全部为 `✅`、源码锚点与最终提交一致。
   - 将文档头部 `status` 更新为 `shipped`，填好 `shipped_version` 与 `pr_or_commit`。
   - 更新 [docs/specs/README.md](specs/README.md) 台账状态，并视情况将稳定契约沉淀到 [docs/PRODUCT-BEHAVIOR-CONTRACT.md](PRODUCT-BEHAVIOR-CONTRACT.md) 与 [docs/ARCHITECTURE.md](ARCHITECTURE.md)。
2. **未来缺陷/二期需求的「从 Spec 出发」回溯原则**：
   - 以后某个已上线功能在真机出 Bug 或需要迭代，**第一步先打开它的 `docs/specs/PF-*.md`**——对照里面的状态机、契约与源码锚点快速定位是“设计漏了状态”还是“实现违背了契约”。
   - 每个真机 Bug 强制走完 **4 步 PDCA 进化闭环**：
     1. **修根因**：修复问题并在原 Spec 补记一条 `Revision / PDCA` 记录；
     2. **扫同类**：横向检索全仓所有兄弟组件/路由，清除同类隐患；
     3. **锁回归**：往 Vitest / Rust test / `run_all_ui_chaos.py` 补入能稳定复现该 Bug 的自动化断言；
     4. **升规则**：若属于通用反模式，写入 [docs/DESIGN-SYSTEM.md](DESIGN-SYSTEM.md)、本文档或 `scripts/check_closed_loop_hygiene.py`，让同类 Bug 永久绝迹。

---

## 3. 三套细化模板选型与核心关注点

三套模板独立维护，各自深挖所属领域最容易漏掉的闭环死角：

| 模板文件 | 适用类型 | 核心强制闭环清单 |
| :--- | :--- | :--- |
| [frontend-spec.md](specs/templates/frontend-spec.md) | **前端（FE）** | 面包板连线、UI Stack 5+N 态、4 类空态分治、组件七维契约（键盘/IME/焦点归位/滚动保位、4 档容器宽度与 Defensive CSS 预算、ERP 错误恢复、L3 零黑话文案、横向兄弟清单）、Chromium 混沌与多宽度双主题像素审验表 |
| [backend-spec.md](specs/templates/backend-spec.md) | **后端（BE）** | Rust 零 Python 边界（ADR-024）、输入/输出与错误码契约、SQLite Schema 与 Shadow-Swap/迁移/回滚、原子 IO 与崩溃幂等、流式进度与 `PAPERFORGE_STOP` 协作取消、外网防封禁/限速/熔断、存储-内存-性能三轴量化预算、Rust 单元/压力/E2E 验收表 |
| [fullstack-spec.md](specs/templates/fullstack-spec.md) | **前后端融合（FS）** | 端到端时序与面包板、**前后端唯一共享状态机与 RPC/JSON 契约（SSOT）**、错误码→L3 ERP 映射表、跨表面单一真源同步矩阵（Base/Companion/Orb/PDF/Settings）、旧版本平滑升级与降级兼容、前端七维摘要 + 后端三轴摘要、跨端全栈双层验证台账 |
| [hotfix-card.md](specs/templates/hotfix-card.md) | **T1 缺陷闭环卡** | 现象与复现步骤、根因定位、4 步 PDCA 签收（根因修复 + 横向兄弟清扫 + 回归测试锁定 + 规范/Lint 反哺） |

---

## 4. AI Agent 与多 Agent（Swarm）协同纪律

1. **开工先读先建 Spec**：收到 T2/T3 需求时，Agent 必须先按对应模板生成外环设计并向用户呈现确认（除非用户明确授权直接按既定方案推进）；确认冻结后再进入编码。
2. **并行开发（Swarm）先锁契约**：多 Agent 并行拆活前，必须在 Spec 中冻结接口契约（RPC 签名、TypeScript 类型、CSS 令牌与类名、文件所有权边界），严禁两个 Agent 同时猜测对方数据结构。
3. **单一真源不撒谎**：向用户汇报“已完成”前，必须核实 Spec 中环与内环勾选全部基于本轮实际命令输出与真实截图观察；任何受云端环境限制无法验证的真机项（如 Windows 物理驱动、真实校园网账号）必须诚实标注在 Spec 的「真机待确认项」中。
4. **发版纪律**：
   - 日常验证统一走 `fast_prerelease`（`beta` prerelease 通道），绝不污染 `master` 与 GitHub Stable `Latest`。
   - 只有所有 T2/T3 Spec 处于 `shipped` 且真机验证闭环通过后，才按补丁号原则（`X.Y.Z -> X.Y.(Z+1)`）合并主干发稳定版。

---

## 5. 自动化闭环门禁速查表

所有门禁均可本地一键预检，并与 GitHub Actions CI 严格对齐：

| 门禁层 | 命令 | 守住的闭环底线 |
| :--- | :--- | :--- |
| **一键本地预检** | `python3 -I scripts/preflight.py` | 串联全部 L0 静态检查、ESLint、CSS、Obsidian Review 与闭环卫生门禁 |
| **闭环卫生与 Spec 校验** | `python3 -I scripts/check_closed_loop_hygiene.py` | 校验 Spec 元数据与 `shipped` 无残留未勾项/TBD、CSS 0 `!important`、禁止 `@container` 自查、`.pf-is-hidden` 全局尾部唯一规则、L3 用户文案零内部黑话 |
| **IPC 跨端路由覆盖** | `node scripts/check_ipc_route_coverage.mjs` | 防止前端调用未注册后端路由或协议漂移 |
| **产品行为契约** | `python3 -I scripts/contracts_lint.py` | 226+ 条产品行为契约与代码双向对齐 |
| **真实 Chromium UI 混沌** | `python3 scripts/dev/run_all_ui_chaos.py` | 真引擎校验多宽度溢出、工具栏单行、隐藏泄漏、物理滚轮/惯性手势 |
| **全量前后端测试** | `python3 -I scripts/preflight.py --full` | 在快速预检基础上追加 Rust `cargo test` + Plugin `typecheck` + 全量 Vitest |
