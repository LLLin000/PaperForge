# PaperForge 产品行为契约（Product Behavior Contract）

> 目的：把“用户实际依赖的行为”从“代码结构/测试数量”里独立出来，作为长期可维护的质量索引与调度层。  
> 背景：v2.0.36 审计暴露了静态检查/单测全绿但真实功能回归（PDF 批注动态类被死代码清理误删）、深链 selector 注入、不可达落库路径、实测负收益缓存。后续重构、清理、性能优化都必须声明影响哪些契约并重新取证。

---

## 0. 使用规则（治理规范）

### 0.1 契约稳定性

1. 契约 ID 稳定，禁止复用、重编号；当前契约数量与优先级/状态分布以第 1 节由明细自动生成的汇总为准，不手工硬编码。只修正契约描述与证据状态，不无故扩张数量。
2. 废弃契约必须永久保留在 `tests/contracts_ratchet.json` 的 `deprecated` 映射中并写明原因；被废弃 ID 不得重新出现在契约表，重新生成基线也不得自动清除该记录。
3. 新增契约必须满足对应的 Required Evidence 要求，且需同步更新 ratchet 基线（基线更新本身须通过结构校验）。

### 0.2 两个独立维度：Priority 与 Required Evidence

`Priority` 表示**行为失效后的严重程度**；`Required Evidence` 表示**足以证明该行为成立的最低验证要求**。L0–L4 是不同验证类型而非质量排名，不能互相替代：

| 契约类型 | 典型 Required Evidence |
| --- | --- |
| 静态架构/文档/格式约束 | `L0` |
| 确定性算法/单元行为 | `L1`（算法类可要求 `L1+语料`） |
| 跨模块集成/数据完整性/故障恢复 | `L2`（可要求 `L2+故障注入`） |
| 性能/资源预算 | `L2+benchmark` |
| 真实 GUI/用户交互 | `L3` |
| 安装、升级、迁移、发布演练与人工验收 | `L3/L4` 或 `L4` |

P0 不再机械要求 L3；P0 必须满足其对应的 Required Evidence。禁止把“存在某个测试文件”直接等同于覆盖成立。

### 0.3 单一状态枚举（禁止混合状态）

每条契约只能有一个状态，缺口/补充说明写入 `Gap / 说明` 列：

| 状态 | 含义 |
| --- | --- |
| `COVERED` | 现有证据满足该契约的 Required Evidence，且无已知未登记缺口 |
| `PARTIAL` | 证据存在但层级不足、范围/语料/真机/函数级定位不足，或仅部分场景覆盖 |
| `MISSING` | 尚无有效证据或机制尚未建立 |
| `DEFECT` | 已确认的行为异常（不只是测试缺口） |
| `RULE` | 规则/治理类契约（无可执行业务行为） |

### 0.4 证据类型（现有证据列必须以类型标注）

| 标记 | 最低结构与追溯要求 |
| --- | --- |
| `auto(Lx)` | 必须引用具体有效的测试/检查入口文件（`tests/**`、插件 `tests/**`、`scripts/**`、`.github/workflows/**`，或含 `#[cfg(test)]` 的 Rust 源码文件）；目录、源码实现文件、文档、package.json 等不算有效入口 |
| `bench(Lx)` | 必须给出可复现脚本/测试文件、已有报告文件路径，或 `commit <sha>` / `workflow run` 等可追溯运行记录 |
| `run(Lx)` | 必须给出 `commit <sha>`、`workflow #run` 或有效报告文件路径 |
| `manual(Lx)` | 必须包含日期（`YYYY-MM-DD`）、验收对象，以及报告位置/commit/workflow |
| `history:` | 必须带可追溯的 commit、workflow run 或报告路径；**不贡献当前有效证据等级**，不能单独支撑 `COVERED` |

- 证据按 `；` 分条解析；每条证据必须符合对应类型的最低结构，不得把关键字（如 “failure”“benchmark”）当作可追溯引用。
- `Required Evidence` 的附加条件必须由结构化证据满足：
  - `+benchmark`：至少一条级别达标的 `bench(Lx)` 条目（或证据标签显式带 `+benchmark`）；
  - `+故障注入`：至少一条级别达标、路径位于 `scripts/dev/run_all_ui_chaos.py/**` 的 `auto` 证据，或证据标签显式带 `+故障注入`；
  - `+语料`：至少一条级别达标且引用 `tests/` 下 corpus 目录或路径段含 `corpus` 的证据，或证据标签显式带 `+语料`；
  - `+人工验收`：至少一条 L4 的 `manual`/`run` 证据，或证据标签显式带 `+人工验收`。
- 明确标记为仓库内文件的证据路径必须真实存在；文件/引用存在性只证明引用完整性，**L0 不自动证明业务语义覆盖成立**。
- 具体测试尽量锚定到测试文件或测试函数；无法锚定时状态不得高于 `PARTIAL`。
- 历史证据必须带可追溯的 commit、workflow run 或报告位置；旧版本运行记录不能自动算作当前版本 `COVERED`。

### 0.5 Ratchet（棘轮）政策

- `tests/contracts_ratchet.json` 记录当前契约 ID、优先级、Required Evidence 与状态基线；同时保留永久性的 `deprecated` 历史记录（即使 ID 被错误重新加入文档，也不得自动删除废弃记录）。
- **本地一致性**：当前契约明细必须与当前基线一致（字段精确匹配）。
- **跨版本转换**：CI 以 PR 的 base SHA 上的基线为起点校验转换；禁止通过同时修改文档与基线静默删除/废弃 ID、复用废弃 ID、降低优先级、削弱/改变证据要求或降级状态。
  - 首次引入基线允许显式 `--allow-baseline-bootstrap`（仅在 base 上不存在基线时生效）。
  - 确需降级/废弃/改变证据要求时，必须在 PR 的 `Not applicable / Exceptions` 中以 `- <ID>: <原因>` 声明具体 ID 与理由。
  - 状态 **晋升**（如 `DEFECT` → `PARTIAL`/`COVERED`）不需要例外；已确认缺陷修复后可直接更新证据与基线并合法晋升。
- `--write-baseline` 必须先完成候选数据/结构/（如指定 `--base`）转换校验，再原子写入；非法数据不得破坏现有基线。
- 不要求单个 PR 清偿全部历史缺口；历史缺口允许保持登记。新增契约或直接受影响的历史缺口需重新评估。
- 例外必须可审计（PR 声明），不允许静默绕过。

### 0.6 PR 声明与影响分级

PR 必须填写 `## Product Behavior Contracts` 声明（模板见 `.github/PULL_REQUEST_TEMPLATE.md`）：

- **Direct**：直接改变契约行为的 ID，必须提供对应层级证据。
- **Related**：可能受依赖关系影响的 ID；执行聚焦回归，或说明不受影响的原因。
- **Release**：全量矩阵只在正式发布、周期性审计或重大架构变更时运行，不要求每次 PR 全量重跑。
- 字段不得重复；`Evidence` 必须同时提供非空的 `Command / test / artifact:` 与 `Result:`；模板占位符不得原样提交。
- 纯文档/非行为变更可写 `Direct: none` / `Touched contracts: none`，但必须在 `Not applicable / Exceptions` 写明理由。
- 生产代码变更使用 `Direct: none` 时必须明确说明非行为变更理由；高风险路径（`paperforge/plugin/styles.css`、`paperforge/plugin/src/**`、`crates/paperforge-daemon/src/index_ops.rs`、`crates/paperforge-daemon/src/journal_metrics.rs`、`crates/paperforge-daemon/src/**`）还必须在 Related 或 Exceptions 中说明候选契约影响范围。
- 文件路径映射只生成**候选影响范围**，不得机械要求整个领域全部重新验收。
- PR 描述编辑通过轻量 `contracts-pr` workflow 重新校验声明（带 `--base` 的转换校验），不重跑完整 CI 矩阵。

`Required Evidence` 中的 `/` 表示“任一满足即可”（例如 `L3/L4`），`+` 表示同时需要额外条件（例如 `L2+故障注入`、`L1+语料`、`L2+benchmark`）。

### 0.7 验证层级图例

- `L0` 静态/类型/文档/架构门禁
- `L1` 单元/组件测试
- `L2` 集成/CLI/daemon/故障注入/benchmark
- `L3` 真实 Obsidian / 真实 OS 端到端（含真机截图、DOM/computed style）
- `L4` 发布演练/人工真机验收

---

## 1. 汇总统计（由明细自动生成，禁止手工修改）

<!-- CONTRACT-SUMMARY:START -->
| 指标 | 值 |
| --- | --- |
| 契约总数 | 226 |
| 领域数 | 15 |
| Priority P0 / P1 / P2 | 100 / 118 / 8 |
| Status COVERED / PARTIAL / MISSING / DEFECT / RULE | 119 / 96 / 10 / 0 / 1 |

| 领域 | 代码 | 契约数 | COVERED | PARTIAL | MISSING | DEFECT | RULE |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 运行时、安装与升级 | `RT` | 16 | 8 | 8 | 0 | 0 | 0 |
| 配置、凭据与设置 | `CFG` | 13 | 6 | 6 | 1 | 0 | 0 |
| 文献库同步、索引与 Base | `LIB` | 18 | 12 | 6 | 0 | 0 | 0 |
| Companion、搜索与导航 UI | `UI` | 16 | 7 | 9 | 0 | 0 | 0 |
| 引用与写作 | `CITE` | 9 | 5 | 4 | 0 | 0 | 0 |
| PDF 阅读器与无损批注 | `PDF` | 18 | 12 | 5 | 1 | 0 | 0 |
| 深读、Living Memory 与研究记录 | `READ` | 12 | 8 | 4 | 0 | 0 | 0 |
| OCR 管线、对象与渲染 | `OCR` | 20 | 14 | 6 | 0 | 0 | 0 |
| Memory DB、Embedding 与检索 | `MEM` | 18 | 10 | 7 | 1 | 0 | 0 |
| Agent / MCP / Skills | `AGT` | 15 | 4 | 10 | 1 | 0 | 0 |
| 存储、归属、迁移与恢复 | `STO` | 15 | 9 | 5 | 1 | 0 | 0 |
| 跨进程状态、可靠性与并发 | `STATE` | 15 | 8 | 7 | 0 | 0 | 0 |
| UI 规范、无障碍、主题与 i18n | `A11Y` | 15 | 3 | 9 | 3 | 0 | 0 |
| 性能与资源预算 | `PERF` | 14 | 6 | 6 | 1 | 0 | 1 |
| 打包、发布与跨平台 | `REL` | 12 | 7 | 4 | 1 | 0 | 0 |
<!-- CONTRACT-SUMMARY:END -->

> 当前重点缺口（摘要）：真实 GUI 升级/下载链路、多选右键批量 OCR、中文 IME 与 Tab 引用补全、state-seq 连续失败与刷新失败故障注入、skillSync 严格成功契约、动态 CSS 保留机制与全批注视觉回归、axe 明暗复测、并发 SQLite 峰值内存与可复现 benchmark 台账。

---

## 2. 契约明细

### 2.1 运行时、安装与升级（RT）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| RT-001 | 零 Python 前置可启动，四步引导完成配置；未配置不阻塞进入帮助 | P0 | L1/L3 | auto(L1) paperforge/plugin/tests/settings-decision-tree-walkthrough.test.ts；auto(L1) paperforge/plugin/tests/settings-decision-tree-walkthrough.test.ts | COVERED | — |
| RT-002 | 运行时版本与插件 minEngineVersion 兼容判定正确；不兼容明确提示或自动升级 | P0 | L1 | auto(L1) paperforge/plugin/tests/real-upgrade-decision-tree.test.ts；auto(L1) paperforge/plugin/tests/settings-decision-tree-walkthrough.test.ts | COVERED | — |
| RT-003 | 运行时缺失/损坏可自动安装、修复；网络失败给出可操作诊断 | P0 | L2+故障注入 | auto(L1) paperforge/plugin/tests/client/native-rust-daemon.test.ts；auto(L1) paperforge/plugin/tests/client/node-transport.test.ts | PARTIAL | 缺少断网/损坏/下载中断真实演练与故障注入 |
| RT-004 | 运行时安装单所有者互斥，并发启动不互相覆盖 venv/pointer | P1 | L1 | auto(L1) paperforge/plugin/tests/runtime-single-owner.test.ts | COVERED | — |
| RT-005 | daemon 按平台/架构下载、checksums 校验、镜像回退、原子替换 | P0 | L3/L4 | auto(L1) paperforge/plugin/tests/client/native-rust-daemon.test.ts；run(L2) workflow #49324236358 @ commit 90c986c1 | PARTIAL | 真实 GUI 自动下载与替换链路仅文件级/发布级验证，缺真机升级演练 |
| RT-006 | daemon 替换/升级等待在途任务完成，transport swap 不丢请求/事件 | P0 | L2+故障注入 | auto(L1) paperforge/plugin/tests/long-task-client.test.ts；auto(L1) paperforge/plugin/tests/daemon-timeout-protection.test.ts | PARTIAL | 缺任务进行中升级/transport swap 真机并发测试 |
| RT-007 | Python/daemon/plugin/manifest/Cargo/tag 版本号一致，发布资产匹配 | P0 | L0 | auto(L0) scripts/check_version_sync.py；auto(L0) scripts/check_version_sync.py；run(L2) workflow #49324236358 @ commit 90c986c1 | COVERED | — |
| RT-008 | patch 升级是否重装 Python runtime 有明确策略（minEngineVersion 语义） | P1 | L1 | auto(L1) paperforge/plugin/tests/real-upgrade-decision-tree.test.ts | PARTIAL | 策略与升级前后差异未文档化/未专项测试 |
| RT-009 | 插件升级保留 data.json、旧设置键与用户库文件；未知键不丢失 | P0 | L3 | run(L2) 2.0.34→2.0.35 文件级演练 @ commit 90c986c1；auto(L1) paperforge/plugin/tests/upgrade-ux.test.ts；auto(L2) crates/paperforge-daemon/src/trash_engine.rs | PARTIAL | 真实 Obsidian 升级提示与数据保留未自动化，仅文件级演练 |
| RT-010 | 回滚插件文件不破坏用户数据；运行时/DB 降级策略明确 | P1 | L2 | run(L2) 2.0.34→2.0.35 文件级回滚演练 @ commit 90c986c1 | PARTIAL | 运行时/DB 降级未演练 |
| RT-011 | 版本更新后展示对应 release notes，并记忆已读版本 | P1 | L1 | auto(L1) paperforge/plugin/tests/upgrade-ux.test.ts | PARTIAL | 真机弹窗/忽略行为未覆盖 |
| RT-012 | 旧配置/旧库/旧搬迁入口（migrate-config、vault-upgrade、migrate-storage）可用且幂等 | P0 | L1/L2 | auto(L2) crates/paperforge-daemon/src/config_ops.rs；auto(L2) crates/paperforge-daemon/src/storage_ops.rs | COVERED | — |
| RT-013 | 运行状态异常（缺凭据/缺模型/缺 daemon）在控制中心/doctor 给出结构化诊断 | P0 | L1/L2 | auto(L1) crates/paperforge-daemon/src/health_ops.rs；auto(L2) crates/paperforge-daemon/src/health_ops.rs | COVERED | — |
| RT-014 | 安装/升级失败 fail-closed，不静默破坏现有可用运行时 | P0 | L2+故障注入 | auto(L1) paperforge/plugin/tests/client/native-rust-daemon.test.ts；auto(L2+故障注入) crates/paperforge-daemon/src/trash_engine.rs | COVERED | — |
| RT-015 | 生产构建不暴露开发调试入口（UI Gallery 与 dev 命令剥离） | P1 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts；auto(L0) scripts/preflight.py | COVERED | — |
| RT-016 | 卸载/重装运行时或插件不误删用户文献库、配置与备份 | P0 | L3 | auto(L2) crates/paperforge-daemon/src/trash_engine.rs；auto(L1) paperforge/plugin/tests/client/native-rust-daemon.test.ts | PARTIAL | 运行时重装/失败隔离已测，真实宿主插件卸载重装 GUI 流程仍需人工或独立宿主测试 |

### 2.2 配置、凭据与设置（CFG）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| CFG-001 | config schema v2 字段默认值/读写/迁移正确，未知字段不静默丢弃 | P0 | L1/L2 | auto(L2) crates/paperforge-daemon/src/config_ops.rs；auto(L1) crates/paperforge-daemon/src/config_ops.rs | COVERED | — |
| CFG-002 | 设置保存只写已知字段，不破坏用户配置与其它插件键 | P0 | L1 | auto(L1) paperforge/plugin/tests/settings-decision-tree-walkthrough.test.ts | PARTIAL | 需补充未知键/多插件键保留的显式断言 |
| CFG-003 | API Key/凭据仅存安全存储，日志/诊断/导出不泄露明文 | P0 | L1 | auto(L1) paperforge/plugin/tests/secret-storage.test.ts；auto(L1) paperforge/plugin/tests/ocr-diagnostic-privacy.test.ts | COVERED | — |
| CFG-004 | 凭据缺失/无效时 fail-closed，不静默使用错误配置 | P1 | L1 | auto(L1) crates/paperforge-daemon/src/auth_ops.rs；auto(L1) paperforge/plugin/tests/settings-decision-tree-walkthrough.test.ts | PARTIAL | 部分 UI 失败路径未覆盖 |
| CFG-005 | Embedding provider 配置、连通性测试、模型列表与维度检测正确 | P1 | L1/L2 | auto(L2) crates/paperforge-daemon/src/tool_bridges.rs；auto(L1) crates/paperforge-daemon/src/embed_bridge.rs | COVERED | — |
| CFG-006 | 本地 ONNX 模型安装/状态/损坏恢复可操作 | P1 | L1 | auto(L1) paperforge/plugin/tests/local-embedding-ux.test.ts | PARTIAL | 真实下载/断网/损坏恢复未覆盖 |
| CFG-007 | OCR provider 配置、连接测试、doctor 诊断正确且本地化 | P0 | L1/L2 | auto(L1) crates/paperforge-daemon/src/probe_ops.rs；auto(L1) paperforge/plugin/tests/plugin-views-regressions.test.ts | COVERED | — |
| CFG-008 | 代理配置（系统/HTTP/SOCKS）生效与网络恢复不阻塞主流程 | P1 | L1/L2 | auto(L1) paperforge/plugin/tests/system-proxy.test.ts | PARTIAL | 真实代理环境/网络恢复未验证 |
| CFG-009 | 破坏性动作需二次确认/权限边界，不静默执行 | P0 | L1/L2 | auto(L1) crates/paperforge-daemon/src/ops_misc.rs；auto(L1) paperforge/plugin/tests/modals.test.ts | COVERED | — |
| CFG-010 | 设置中心 10 态决策树与五页控制中心导航一致、可回退 | P1 | L1 | auto(L1) paperforge/plugin/tests/settings-decision-tree-walkthrough.test.ts；auto(L1) paperforge/plugin/tests/settings-quick-filter-nav.test.ts | COVERED | — |
| CFG-011 | 外观偏好（主题/密度/液态玻璃/减弱动效）持久化且命令可发现、旧快捷键不失效 | P1 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts | PARTIAL | 旧版本热键迁移提示未验证 |
| CFG-012 | 自定义 PAPERFORGE_HOME 在 plugin/daemon/Python 路径解析一致 | P1 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts；run(L2) 真实 daemon CLI skill-sync @ commit 90c986c1 | PARTIAL | 其它硬编码 os.homedir() 调用点未全量审计 |
| CFG-013 | 配置损坏/缺失时进入可恢复状态（默认值/修复提示），不崩溃 | P1 | L2+故障注入 | — | MISSING | 损坏文件真实恢复未覆盖 |

### 2.3 文献库同步、索引与 Base（LIB）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| LIB-001 | Zotero 只读直连与选择同步成功，绝不写回 Zotero 库 | P0 | L2 | auto(L2) crates/paperforge-daemon/src/sync_ops.rs | COVERED | — |
| LIB-002 | BBT 导出解析与导入范围（集合/目录）严格受控，不越界导入 | P0 | L1 | auto(L1) paperforge/plugin/tests/zotero-import-scope.test.ts；auto(L1) paperforge/plugin/tests/zotero-scope-sync-gate.test.ts | COVERED | — |
| LIB-003 | 多研究领域/多 collection 同步不串库、计数一致 | P1 | L2 | auto(L2) crates/paperforge-daemon/src/sync_ops.rs | COVERED | — |
| LIB-004 | PDF 解析与主 PDF 映射（main-pdf list/set/unset）正确、可修正 | P0 | L1/L2 | auto(L1) crates/paperforge-daemon/src/sync_ops.rs | PARTIAL | 冲突/多 PDF 场景缺少专项用例 |
| LIB-005 | 主笔记路径生成稳定，重复同步不重复建笔记、不覆盖手写内容 | P0 | L2 | auto(L2) crates/paperforge-daemon/src/sync_ops.rs；auto(L1) crates/paperforge-daemon/src/org_ops.rs | COVERED | — |
| LIB-006 | 统一增量索引（index）构建/刷新 Base snapshot，状态从仅PDF→已OCR→已索引→精读正确迁移 | P0 | L1/L2 | auto(L1) crates/paperforge-daemon/src/ops_misc.rs | COVERED | — |
| LIB-007 | 单一 .base 文献表列/筛选/排序/操作项与数据一致 | P0 | L3 | auto(L1) paperforge/plugin/tests/paperforge-base-view.test.ts；auto(L1) paperforge/plugin/tests/base-resize-and-floating-orb.test.ts | PARTIAL | 真实 Obsidian Bases 渲染未在 L3 固化 |
| LIB-008 | 本地索引缓存未构建时，深链/单篇打开不误报“未找到” | P1 | L3 | auto(L1) paperforge/plugin/tests/dashboard-sidebar.test.ts；run(L3) 2.0.36 真机冒烟 @ commit 90c986c1 | PARTIAL | 冷库真实夹具测试未固化 |
| LIB-009 | repair 修复分歧笔记时保留用户手写并只修生成区块 | P0 | L1/L2 | auto(L1) crates/paperforge-daemon/src/org_ops.rs；auto(L2) crates/paperforge-daemon/src/health_ops.rs | COVERED | — |
| LIB-010 | prune/孤立资产清理不误删仍被引用或有价值的文件 | P0 | L2+故障注入 | auto(L2+故障注入) crates/paperforge-daemon/src/trash_engine.rs；auto(L1) crates/paperforge-daemon/src/trash_engine.rs | COVERED | — |
| LIB-011 | 文献状态计数与仪表盘/侧栏显示一致，不虚报 OCR/索引数 | P1 | L1 | auto(L1) paperforge/plugin/tests/dashboard-runtime.test.ts | COVERED | — |
| LIB-012 | 文件浏览器多选 .md/.pdf 右键批量 OCR 菜单出现且仅处理所选 | P1 | L3 | auto(L1) paperforge/plugin/tests/commands.test.ts；auto(L1) paperforge/plugin/tests/client/main-ocr-run-cutover.test.ts；run(L3) 2026-12-15 real workspace files-menu with two real TFiles @ commit 58e32beade | PARTIAL | 已覆盖混合 .md/.pdf 去重、受控目录 key 回退与歧义 fail-closed；真实文件浏览器 DOM 多选右键原生菜单点击仍需人工复核 |
| LIB-013 | 编辑器右键菜单 Insert Citation 仅 Markdown 上下文出现，其它上下文不污染 | P1 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts | COVERED | — |
| LIB-014 | open-hub/open-companion 深链定位单篇/库界面正确 | P1 | L1/L3 | auto(L1) paperforge/plugin/tests/dashboard-sidebar.test.ts；run(L3) 2026-12-15 real-host target=open-companion citation-key focus and target=search query @ commit ed964710 | PARTIAL | 伴读 bootstrap 等待已修复，真机冒烟通过；Owner Windows Obsidian 复测待确认 |
| LIB-015 | 相关论文/谱系关系计算与展示可追溯且不产生幻觉引用 | P1 | L1/L2 | auto(L1) paperforge/plugin/tests/ds3-related-papers.test.ts；auto(L1) crates/paperforge-daemon/src/lookup_status_ops.rs | COVERED | — |
| LIB-016 | 领域/分类归类与筛选一致，跨领域同名不误配 | P1 | L2 | auto(L2) crates/paperforge-daemon/src/sync_ops.rs | COVERED | — |
| LIB-017 | 搜索（标题/作者/摘要）与 Quick Switcher 结果准确、延迟可接受 | P0 | L1+benchmark | auto(L1) paperforge/plugin/tests/quick-switcher.test.ts；bench(L2) paperforge/plugin/tests/perf-benchmark.test.ts | COVERED | — |
| LIB-018 | 空库/无 PDF/未配置 Zotero 时显示引导性空态而非错误堆栈 | P1 | L3 | auto(L1) paperforge/plugin/tests/plugin-views-regressions.test.ts | PARTIAL | 真实首次启动空态未覆盖 |

### 2.4 Companion、搜索与导航 UI（UI）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| UI-001 | 科研面板默认停靠右侧栏，保留已有 Backlinks/Outline 等标签不被覆盖 | P0 | L3 | auto(L1) paperforge/plugin/tests/dashboard-sidebar.test.ts；run(L3) 2.0.36 真机冒烟 @ commit 90c986c1 | COVERED | — |
| UI-002 | 已存在面板标签时复用而非重复创建，不抢焦点 | P1 | L3 | auto(L1) paperforge/plugin/tests/commands.test.ts | PARTIAL | 真实多窗口复用未测 |
| UI-003 | 右侧栏 280/300/360px 及其它窄宽度下无横向溢出、按钮文字可读（含搜索 dock） | P0 | L3 | auto(L1) paperforge/plugin/tests/dashboard-sidebar.test.ts；run(L3) 2.0.36 300px 冒烟 @ commit 90c986c1 | PARTIAL | 280/360px 与本地化长文案未全矩阵测试 |
| UI-004 | 侧栏 Tab（总表/设置/论文/搜索）切换状态稳定，返回时保留上下文 | P1 | L3 | auto(L1) paperforge/plugin/tests/plugin-views-regressions.test.ts | PARTIAL | 需真实交互回归 |
| UI-005 | 全局命令面板保留高频科研命令；外观命令可搜索绑定快捷键；不出现开发命令 | P1 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts | COVERED | — |
| UI-006 | 内部统一命令面板可打开、搜索、执行，替代项不丢失 | P1 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts | PARTIAL | 未独立 E2E |
| UI-007 | 后台任务进度、活动浮层、取消/重试可操作且状态真实 | P1 | L1 | auto(L1) paperforge/plugin/tests/activity-popover.test.ts；auto(L1) paperforge/plugin/tests/long-task-client.test.ts | PARTIAL | 真机长任务未覆盖 |
| UI-008 | 流式 NDJSON/长任务断线或异常不导致 UI 卡死/假进度 | P0 | L1 | auto(L1) paperforge/plugin/tests/stress-stream-loops.test.ts；auto(L1) paperforge/plugin/tests/progress-parser.test.ts | COVERED | — |
| UI-009 | 维护待办/诊断/一键修复有明确结果与错误反馈 | P1 | L1 | auto(L1) paperforge/plugin/tests/maintenance-inbox.test.ts；auto(L1) paperforge/plugin/tests/next-actions-orchestrator.test.ts | COVERED | — |
| UI-010 | 仪表盘系统状态/权限/健康度展示真实，不误导用户 | P0 | L3 | auto(L1) paperforge/plugin/tests/dashboard-runtime.test.ts；run(L3) 2.0.36 真实库冒烟 @ commit 90c986c1 | PARTIAL | 需固化真实库状态截图矩阵 |
| UI-011 | obsidian://paperforge 参数消毒与边界明确（控制字符、长度、target/action 子动作、ann 白名单、page 正整数语义；Obsidian 会覆写 action 故优先 target） | P0 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts；auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts | COVERED | — |
| UI-012 | 深链无效参数、目标不存在、内部失败有分级反馈/结构化日志，不静默吞错 | P1 | L3 | auto(L1) paperforge/plugin/tests/commands.test.ts；auto(L1) paperforge/plugin/tests/state-seq-consistency.test.ts；auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts；run(L3) 2026-12-15 real-host protocol target routing, invalid/missing/invalid params, target-not-found & internal-failure notices @ commit 0d4cb98b | COVERED | — |
| UI-013 | 未知 key 显示本地化提示且可回退搜索，无英文硬编码 | P1 | L1/L3 | auto(L1) paperforge/plugin/tests/dashboard-sidebar.test.ts；run(L3) 2.0.36 真机冒烟 @ commit 90c986c1 | COVERED | — |
| UI-014 | 搜索 dock 打开/输入/结果/清除/历史交互流畅 | P0 | L3 | run(L3) 2.0.36 300px geometry 冒烟 @ commit 90c986c1；run(L3) 2026-12-15 real Chromium IME guard for citation suggest (shared input path) @ commit 0455541b | PARTIAL | 搜索 dock 中文 IME 真机人工复核仍待补（底层组合输入守卫见 CITE-009） |
| UI-015 | Popout 窗口兼容（window.setTimeout/leaf 生命周期/事件清理） | P2 | L0 | auto(L0) scripts/verify_obsidian_review.mjs | PARTIAL | obsidian-review 仍有历史 warning，未收敛 |
| UI-016 | 加载骨架/空态/错误态完整，不白屏、不无限转圈 | P1 | L3 | auto(L1) paperforge/plugin/tests/plugin-views-regressions.test.ts | PARTIAL | 真实异常路径未全覆盖 |

### 2.5 引用与写作（CITE）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| CITE-001 | [@ 仅在正文触发补全；代码块/frontmatter/行内代码/数学环境不触发 | P0 | L1 | auto(L1) paperforge/plugin/tests/citation-suggest.test.ts | COVERED | — |
| CITE-002 | citekey 匹配正确：citation_key 优先、zotero_key 回退，支持标题/作者/年份/期刊 | P0 | L1 | auto(L1) paperforge/plugin/tests/citation-suggest.test.ts；run(L3) 2.0.36 真机 972 库 @ commit 90c986c1 | COVERED | — |
| CITE-003 | 回车插入 [@citekey]；自动闭合 ] 不产生 ]]（含真实 Obsidian 输入行为） | P0 | L1/L3 | auto(L1) paperforge/plugin/tests/citation-suggest.test.ts；run(L3) 2.0.36 真机 @ commit 90c986c1 | COVERED | — |
| CITE-004 | Quick Switcher 引用模式插入 [@citekey]；打开笔记模式保留 wikilink | P0 | L1 | auto(L1) paperforge/plugin/tests/quick-switcher.test.ts；auto(L1) paperforge/plugin/tests/citation-suggest.test.ts | COVERED | — |
| CITE-005 | 编辑器右键 Insert Citation 只在 Markdown 上下文添加 | P1 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts | COVERED | — |
| CITE-006 | 快照为空时自动刷新后再补全；无结果有空态提示 | P1 | L3 | auto(L1) paperforge/plugin/tests/citation-suggest.test.ts | PARTIAL | 无结果反馈/冷启动体验待真机确认 |
| CITE-007 | sync/state-seq/daemon 事件后补全数据及时刷新 | P1 | L2 | auto(L1) paperforge/plugin/tests/citation-suggest.test.ts | PARTIAL | 事件时序/快照陈旧未专项测试 |
| CITE-008 | 方向键选择、Tab/Enter 接受、Esc 关闭等键盘交互符合预期 | P1 | L3 | auto(L1) paperforge/plugin/tests/citation-suggest.test.ts；run(L3) 2026-12-15 real-host first-use [@ popup 15 items, ArrowDown selection, Tab/Enter insert+close @ commit ed964710 | PARTIAL | 首次快照未就绪导致空弹层已通过预热/加载态修复，真机冒烟通过；Owner Windows Obsidian 复测待确认 |
| CITE-009 | 中文 IME 组合输入期间不抢事件、不破坏候选输入 | P1 | L3 | auto(L1) paperforge/plugin/tests/citation-suggest.test.ts；run(L3) 2026-12-15 real Chromium Input.imeSetComposition guard, resume after commit @ commit 0455541b | PARTIAL | Chromium 真实 IME composition 输入管线已验证；物理系统中文输入法人工验收仍待补 |

### 2.6 PDF 阅读器与无损批注（PDF）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| PDF-001 | 单页/双栏打开 PDF；有主笔记时与阅读器联动 | P0 | L3 | auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts | PARTIAL | 双栏真实布局需截图/几何证据 |
| PDF-002 | 缺 PDF/路径失效时回退主笔记并给出可操作提示，不崩溃 | P0 | L1 | auto(L1) paperforge/plugin/tests/pdf-annotator-upgrade.test.ts | COVERED | — |
| PDF-003 | 页码输入/跳转边界合法（0/负数/小数/超大/非数字）不崩不越界 | P1 | L1 | auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts；auto(L1) paperforge/plugin/tests/commands.test.ts | COVERED | — |
| PDF-004 | 80 页/240 批注/15× 缩放压力下渲染与内存满足预算 | P0 | L2+benchmark | bench(L2) paperforge/plugin/tests/perf-pdf-runtime.test.ts；auto(L0) .github/workflows/ci.yml | COVERED | — |
| PDF-005 | 六种高亮颜色创建、渲染、持久化、重开恢复；动态 CSS 类有契约测试 | P0 | L3 | auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts；auto(L1) paperforge/plugin/tests/pdf-annotation-css-contract.test.ts；auto(L2) crates/paperforge-daemon/src/annotations_ops.rs；run(L3) 2026-12-15 real-host create/render/restart restore @ commit 1e2c465a | COVERED | — |
| PDF-006 | 下划线/删除线/区域/文本框/便签类型创建、渲染、持久化、重开恢复 | P0 | L3 | auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts；auto(L1) paperforge/plugin/tests/pdf-annotation-css-contract.test.ts；auto(L2) crates/paperforge-daemon/src/annotations_ops.rs；run(L3) 2026-12-15 real-host create/render/restart restore @ commit 1e2c465a | COVERED | — |
| PDF-007 | Agent 批注可区分显示、定位、hover 状态正确 | P1 | L3 | auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts；auto(L1) paperforge/plugin/tests/pdf-annotation-css-contract.test.ts；run(L3) 2026-12-15 agent overlay class/geometry, real mouse hover & AI layer toggle @ commit 0455541b | COVERED | — |
| PDF-008 | 批注增改删写入 annotations.jsonl 无损事件持久化，重启不丢 | P0 | L2 | auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts；auto(L1) crates/paperforge-daemon/src/annotations_ops.rs；auto(L2) crates/paperforge-daemon/src/annotations_ops.rs；run(L3) 2026-12-15 real-host restart restore @ commit 1e2c465a | COVERED | — |
| PDF-009 | 3 级 PDF grounding 与证据链可追溯（文本/区域/截图） | P0 | L1/L2 | auto(L1) crates/paperforge-daemon/src/annotations_ops.rs；auto(L1) crates/paperforge-daemon/src/board_ops.rs | COVERED | — |
| PDF-010 | 侧栏批注列表/筛选/跳页/闪目标定位正确 | P1 | L1 | auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts | PARTIAL | 真实大量批注下定位未覆盖 |
| PDF-011 | open-pdf?page=&ann= 深链定位正确；异常 ann 不抛错 | P1 | L1/L3 | auto(L1) paperforge/plugin/tests/commands.test.ts；auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts；auto(L1) paperforge/plugin/tests/pdf-annotator-upgrade.test.ts；run(L3) 2026-12-15 real-host target=open-pdf page=2 lands page 2 @ commit ed964710 | PARTIAL | 新增加载后 ann 页优先/旧 page 不再二次覆盖；真实带批注 PDF 的 Owner 复测与异常 ann 真机确认待补 |
| PDF-012 | 文本选择不跨栏污染、复制/高亮选区文本准确 | P0 | L1 | auto(L1) paperforge/plugin/tests/pdf-selection-engine.test.ts | COVERED | — |
| PDF-013 | 阅读进度/当前页保存与同步 | P1 | L1 | auto(L1) paperforge/plugin/tests/pdf-annotator-upgrade.test.ts | COVERED | — |
| PDF-014 | 富文本/Markdown 渲染（公式、表格、图）在 PDF 旁注/笔记中正确显示 | P1 | L1 | auto(L1) paperforge/plugin/tests/pdf-rich-render.test.ts | PARTIAL | 真实字体/主题未全覆盖 |
| PDF-015 | 大文档滚动时画布回收、visibilitychange 释放内存 | P1 | L2 | bench(L2) paperforge/plugin/tests/perf-pdf-runtime.test.ts | COVERED | — |
| PDF-016 | 损坏/部分写入的 annotations.jsonl 降级读取且不丢可读数据 | P1 | L2+故障注入 | auto(L2+故障注入) crates/paperforge-daemon/src/annotations_ops.rs | COVERED | — |
| PDF-017 | 多 PDF 切换/并发打开不串批注、不串阅读进度 | P1 | L2 | auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts | PARTIAL | 多标签并发未测 |
| PDF-018 | PDF 阅读器键盘可操作、焦点可见、明暗主题对比达标 | P1 | L3 | — | MISSING | 无专项 a11y 测试 |

### 2.7 深读、Living Memory 与研究记录（READ）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| READ-001 | deep-reading 队列与 deep-finalize 完成状态/通知正确 | P1 | L1/L2 | auto(L2) crates/paperforge-daemon/src/main.rs | COVERED | — |
| READ-002 | 深读工作流从仪表盘进入笔记/引用/记忆闭环不丢状态 | P1 | L2 | auto(L2) crates/paperforge-daemon/src/main.rs | PARTIAL | 真实 Obsidian 深度阅读未全流程 |
| READ-003 | Living Memory Card 6 维内容正确读出/展示/为空占位 | P1 | L1 | auto(L1) paperforge/plugin/tests/living-memory-and-reset.test.ts | COVERED | — |
| READ-004 | Memory Card refine/历史保留/重置/回滚不丢内容 | P1 | L1 | auto(L1) paperforge/plugin/tests/living-memory-and-reset.test.ts | COVERED | — |
| READ-005 | reading/project/methodology 永久日志追加、去重、可查询 | P1 | L1/L2 | auto(L1) crates/paperforge-daemon/src/memory_log_ops.rs | COVERED | — |
| READ-006 | 精读完成状态与仪表盘/侧栏计数同步 | P1 | L1 | auto(L1) paperforge/plugin/tests/dashboard-runtime.test.ts | COVERED | — |
| READ-007 | 资产升级卡片/UI 正确提示与执行 | P2 | L1 | auto(L1) paperforge/plugin/tests/ds4-asset-upgrade-ui.test.ts | COVERED | — |
| READ-008 | 历史版本恢复（version restore）安全、不覆盖最新错误 | P1 | L2 | auto(L2) crates/paperforge-daemon/src/versions_ops.rs | COVERED | — |
| READ-009 | Deep Search 会话、证据列表、相关论文展示可溯源 | P1 | L1 | auto(L1) paperforge/plugin/tests/deep-search-ux.test.ts；auto(L1) paperforge/plugin/tests/ds2-evidence-ui.test.ts | COVERED | — |
| READ-010 | 中文/混合语言深读检索结果质量与召回可接受 | P2 | L1+语料 | auto(L1) crates/paperforge-daemon/src/related_ops.rs；auto(L1) crates/paperforge-daemon/src/query_ops.rs；run(L2) 2026-12-15 972-paper real-vault CJK query via GTE title bridge surfaced English evidence @ commit 9a56bac7；bench(L2) scripts/dev/retrieval_crosslingual_eval.py 30-pair multi-domain synthetic corpus Recall@5=1.0 MRR=1.0 vs potion 0.9667/0.825 on 2026-12-15 | PARTIAL | GTE bridge 仍只做标题候选桥接，正文召回仍走 potion chunk；30 组合成语料结果不代表真实全库检索质量，且跨语言桥保留为实验性能力（可禁用） |
| READ-011 | 用户自定义记忆字段/备注不被系统重置覆盖 | P1 | L1 | auto(L1) paperforge/plugin/tests/living-memory-and-reset.test.ts | PARTIAL | 组合边界未覆盖 |
| READ-012 | 研究记录/诊断不含敏感原始病历或凭据（隐私脱敏） | P0 | L1 | auto(L1) paperforge/plugin/tests/ocr-diagnostic-privacy.test.ts | PARTIAL | 仅覆盖 OCR 诊断路径 |

### 2.8 OCR 管线、对象与渲染（OCR）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| OCR-001 | OCR 提交/批轮询/并发/取消/恢复/重试与 Paddle 异步协议一致 | P0 | L2 | auto(L2) crates/paperforge-daemon/src/supervisor.rs；auto(L2) crates/paperforge-daemon/src/sdk_bridge.rs | COVERED | — |
| OCR-002 | OCR 范围安全：只处理用户选择范围，不越界扫描/写入 | P0 | L1 | auto(L1) crates/paperforge-daemon/src/ops_misc.rs | COVERED | — |
| OCR-003 | OCR 进度/状态 NDJSON 契约与 UI 展示一致 | P0 | L1 | auto(L1) crates/paperforge-daemon/src/supervisor.rs；auto(L1) crates/paperforge-daemon/src/supervisor.rs | COVERED | — |
| OCR-004 | OCR 版本/redo/rebuild/冲突检测与解析可用且可追溯 | P0 | L2 | auto(L2) crates/paperforge-daemon/src/ocr_conflicts_ops.rs；auto(L1) crates/paperforge-daemon/src/ocr_conflicts_ops.rs | COVERED | — |
| OCR-005 | canonical blocks.raw.jsonl/derived 写入与 result-hash 契约稳定 | P0 | L1 | auto(L1) crates/paperforge-daemon/src/ocr_artifact.rs；auto(L1) crates/paperforge-daemon/src/ocr_artifact.rs | COVERED | — |
| OCR-006 | V3 阶段顺序不可破坏（raw→structured→pre_match→match→post_match→writeback→inventory→objects→render） | P0 | L1+语料 | auto(L1) crates/paperforge-daemon/src/board_ops.rs；auto(L1) crates/paperforge-daemon/src/board_ops.rs | PARTIAL | 结构变更需代表性语料 diff 对照并固化 |
| OCR-007 | 图表归属/bbox 扩张与 figure_inner_text 合图，不把图内文字漏成正文 | P0 | L1+语料 | auto(L1) crates/paperforge-daemon/src/board_ops.rs；auto(L1) crates/paperforge-daemon/src/board_ops.rs | PARTIAL | 需代表性语料验证与函数级证据锚点 |
| OCR-008 | 图表编号/附录/跨类型配对（图 vs 表）归属一致 | P0 | L1 | auto(L1) crates/paperforge-daemon/src/board_ops.rs；auto(L1) crates/paperforge-daemon/src/board_ops.rs | COVERED | — |
| OCR-009 | 图表对象生命周期（provenance/owner/消歧）符合 OBJECT-LIFECYCLE-CONTRACT | P0 | L1 | auto(L1) crates/paperforge-daemon/src/board_ops.rs | COVERED | — |
| OCR-010 | render 审计发现不一致但不静默修改已渲染产物 | P1 | L2 | auto(L1) crates/paperforge-daemon/src/ocr_artifact.rs | PARTIAL | 需定位到 render audit 专项用例 |
| OCR-011 | promote-r/accept-proposal 事务晋升、CAS 回滚正确 | P1 | L1 | auto(L1) crates/paperforge-daemon/src/memory_log_ops.rs | COVERED | — |
| OCR-012 | OCR 失败诊断/doctor/连接测试本地化、可执行 | P1 | L1 | auto(L1) crates/paperforge-daemon/src/probe_ops.rs；auto(L1) paperforge/plugin/tests/plugin-views-regressions.test.ts | PARTIAL | 真机弹窗未覆盖 |
| OCR-013 | OCR Workspace 大批量渲染/筛选/批量操作满足性能预算 | P1 | L2+benchmark | bench(L2) paperforge/plugin/tests/perf-benchmark.test.ts | COVERED | — |
| OCR-014 | OCR 诊断/日志不泄露 key、路径外信息、内容隐私 | P0 | L1 | auto(L1) paperforge/plugin/tests/ocr-diagnostic-privacy.test.ts | COVERED | — |
| OCR-015 | legacy OCR backfill / page cache 迁移平滑且可回滚 | P1 | L1/L2 | auto(L1) crates/paperforge-daemon/src/ocr_upgrade_eval.rs；auto(L1) crates/paperforge-daemon/src/pdf_render_ops.rs | COVERED | — |
| OCR-016 | 独立 paperforge-ocr 引擎开关、伴随打包兼容、失败回退 | P1 | L3 | auto(L1) crates/paperforge-daemon/src/supervisor.rs | PARTIAL | 运行时切换/回滚真机未演练 |
| OCR-017 | OCR 重跑/rebuild 不破坏已有用户批注与手写笔记 | P0 | L2+故障注入 | auto(L1) crates/paperforge-daemon/src/org_ops.rs；auto(L2+故障注入) crates/paperforge-daemon/src/annotations_ops.rs；auto(L2) crates/paperforge-daemon/src/sync_ops.rs | COVERED | — |
| OCR-018 | 坏图/超长文档/网络失败有超时与资源上限，不挂死队列 | P1 | L2+故障注入 | auto(L1) crates/paperforge-daemon/src/sdk_bridge.rs；auto(L2+故障注入) crates/paperforge-daemon/src/tool_bridges.rs | COVERED | — |
| OCR-019 | 图表裁剪/导出/Markdown 位置稳定，跨页/多图场景不丢对象 | P0 | L1 | auto(L1) crates/paperforge-daemon/src/board_ops.rs；auto(L1) crates/paperforge-daemon/src/annotations_ops.rs | COVERED | — |
| OCR-020 | OCR 任务重启后能恢复/结算已完成作业，不重复扣费或重复写 | P0 | L2+故障注入 | auto(L2) crates/paperforge-daemon/src/sdk_bridge.rs；auto(L1) crates/paperforge-daemon/src/ocr_conflicts_ops.rs | PARTIAL | 需重启/重复提交故障注入验证 |

### 2.9 Memory DB、Embedding 与检索（MEM）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| MEM-001 | SQLite schema v7 初始化/升级/表结构契约正确 | P0 | L1 | auto(L1) crates/paperforge-daemon/src/index_ops.rs | COVERED | — |
| MEM-002 | WriterLock 单写者与 busy_timeout，并发写不丢事务/不损坏 | P0 | L2+故障注入 | auto(L2) crates/paperforge-daemon/src/memory_log_ops.rs | PARTIAL | 缺并发写失败/锁竞争故障注入证据 |
| MEM-003 | SQLite PRAGMA 契约：busy_timeout=5000、temp_store=MEMORY、cache_size=-32000、WAL 下 synchronous=NORMAL | P1 | L1 | auto(L1) crates/paperforge-daemon/src/index_ops.rs | COVERED | — |
| MEM-004 | 所有 DB 连接关闭，无泄漏；失败路径也关闭 | P0 | L1+故障注入 | auto(L1) crates/paperforge-daemon/src/journal_metrics.rs；auto(L1) crates/paperforge-daemon/src/index_ops.rs | PARTIAL | 仅抽样路径，未全调用点强制审计 |
| MEM-005 | 多连接并发时的峰值内存有预算/上限（cache_size 是否 per-conn 叠加） | P1 | L2+benchmark | bench(L2) 审计 C mem3 50 连接 +211MB @ commit 90c986c1 | MISSING | 无预算门禁/无并发测试；待明确上限与池化策略 |
| MEM-006 | Shadow build 原子发布，读侧不脏读半成品 | P0 | L2 | auto(L1) crates/paperforge-daemon/src/index_ops.rs；auto(L2) crates/paperforge-daemon/src/memory_log_ops.rs | COVERED | — |
| MEM-007 | DB 备份/恢复/损坏隔离（quarantine）可用且不丢原库 | P0 | L2+故障注入 | auto(L2) crates/paperforge-daemon/src/org_ops.rs；auto(L2+故障注入) crates/paperforge-daemon/src/supervisor.rs | COVERED | — |
| MEM-008 | 本地 ONNX embedding 模型安装/状态/缺失处理正确 | P1 | L1 | auto(L1) paperforge/plugin/tests/local-embedding-ux.test.ts | PARTIAL | 真实断网/损坏未演练 |
| MEM-009 | 远程/本地 embedding provider 配置与向量维度检测正确 | P1 | L1/L2 | auto(L1) crates/paperforge-daemon/src/tool_bridges.rs；auto(L1) crates/paperforge-daemon/src/embed_bridge.rs | COVERED | — |
| MEM-010 | embed build/rebuild/增量/resume/幂等正确 | P0 | L2 | auto(L1) crates/paperforge-daemon/src/embed_bridge.rs；auto(L1) crates/paperforge-daemon/src/embed_bridge.rs | PARTIAL | 需定位到 resume 测试函数并升级为 L2 故障注入证据 |
| MEM-011 | ChromaDB → vec0 迁移与回滚/兼容正确 | P1 | L2 | auto(L1) crates/paperforge-daemon/src/embed_bridge.rs；auto(L2) crates/paperforge-daemon/src/embed_bridge.rs | COVERED | — |
| MEM-012 | 混合检索 BM25 + vec0 RRF、过滤与分层检索正确 | P0 | L1/L2 | auto(L2) crates/paperforge-daemon/src/query_ops.rs；auto(L1) crates/paperforge-daemon/src/query_ops.rs | COVERED | — |
| MEM-013 | paperforge_retrieve 检索结果带可溯源证据，不编造 | P0 | L2 | auto(L2) crates/paperforge-daemon/src/query_ops.rs；auto(L1) crates/paperforge-daemon/src/embed_bridge.rs | COVERED | — |
| MEM-014 | 检索 topK/阈值/空结果/超时/降级行为稳定 | P1 | L1 | auto(L1) crates/paperforge-daemon/src/embed_bridge.rs | PARTIAL | 边界阈值与超时测试需补充 |
| MEM-015 | 中文检索/FTS 分词查询行为符合预期 | P2 | L1+语料 | auto(L1) crates/paperforge-daemon/src/related_ops.rs；run(L2) 2026-12-15 972-paper real-vault CJK query with bridge and degraded route diagnostics @ commit 9a56bac7；bench(L2) scripts/dev/retrieval_crosslingual_eval.py 30-pair multi-domain Recall@1/5/MRR/nDCG recorded 2026-12-15 | PARTIAL | 中文 FTS LIKE/桥接通道已有测试；真实用户全库多领域 30 组标注评估仍待补，当前评估为合成标题语料 |
| MEM-016 | 动态表列读取（table_columns）在 ALTER/替换库后返回最新且无负收益缓存 | P0 | L1 | auto(L1) crates/paperforge-daemon/src/query_ops.rs | COVERED | — |
| MEM-017 | 上下文包（paper_context）包含结构/全文/批注/记忆卡并可溯源 | P1 | L1/L2 | auto(L1) crates/paperforge-daemon/src/memory_log_ops.rs；auto(L2) crates/paperforge-daemon/src/memory_log_ops.rs | PARTIAL | 需定位到 context pack 专项用例 |
| MEM-018 | 迁移前自动备份，失败不损坏现行库且可回退 | P0 | L2+故障注入 | auto(L2+故障注入) crates/paperforge-daemon/src/storage_ops.rs | COVERED | — |

### 2.10 Agent / MCP / Skills（AGT）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| AGT-001 | daemon stdio 协议、单实例、空闲退出、健康检查正确 | P0 | L1 | auto(L1) crates/paperforge-daemon/src/query_ops.rs；auto(L1) paperforge/plugin/tests/client/native-rust-daemon.test.ts | PARTIAL | 需分别锚定单实例/空闲退出/健康检查的 Rust 测试函数 |
| AGT-002 | MCP 工具清单/参数/返回结构稳定（brief/read_paper/retrieve/search/annotate_batch/memory_refine/log_write/job/library_query 等） | P0 | L1 | auto(L1) crates/paperforge-daemon/src/ocr_conflicts_ops.rs；auto(L1) crates/paperforge-daemon/src/main.rs | PARTIAL | 需 MCP 工具专有契约测试/函数级证据 |
| AGT-003 | 只读查询安全，不执行任意 SQL/不写库；坏参数不崩 | P0 | L1 | auto(L1) crates/paperforge-daemon/src/query_ops.rs | PARTIAL | 需恶意/坏参数专项用例与函数锚点 |
| AGT-004 | Agent 批量批注 grounding 原子写入，坐标/文本映射可追溯 | P0 | L2 | auto(L1) crates/paperforge-daemon/src/annotations_ops.rs | PARTIAL | 缺真实 batch 写入原子性 L2 用例 |
| AGT-005 | 永久日志（reading/project/methodology）写入契约与查询一致 | P1 | L1/L2 | auto(L1) crates/paperforge-daemon/src/memory_log_ops.rs | COVERED | — |
| AGT-006 | Skill Hub 部署与树摘要校验正确 | P1 | L2 | auto(L1) crates/paperforge-daemon/src/mcp.rs | PARTIAL | 仅 L1 CLI 测试；缺 L2 真实部署集成文件级证据 |
| AGT-007 | 15 个 Agent 平台安装目录检测与注册表正确 | P1 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts | PARTIAL | 需平台检测专项用例 |
| AGT-008 | skillSync 幂等、更新、保留用户自定义、清理失效注册 | P1 | L2 | run(L2) 真实 daemon CLI skill-sync @ commit 90c986c1；auto(L1) paperforge/plugin/tests/commands.test.ts | COVERED | — |
| AGT-009 | 签名短路（pluginVersion + hub SKILL.md + agent-installs）且新 Agent/变更能触发 | P1 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts | COVERED | — |
| AGT-010 | skillSync 仅在明确成功时写签名（成功/已最新/自定义保留是；部分失败/超时/异常结构/缺 hub 否） | P1 | L2 | auto(L1) paperforge/plugin/tests/commands.test.ts；run(L2) 2026-12-15 isolated daemon skill-sync-all success/missing-hub schema @ commit bbf45853 | COVERED | — |
| AGT-011 | 插件/daemon 统一尊重 PAPERFORGE_HOME | P1 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts；run(L2) 真实 daemon CLI @ commit 90c986c1 | PARTIAL | 其它路径硬编码待审计 |
| AGT-012 | Agent 配置注入/更新/回滚（各平台 MCP 配置）不破坏用户原配置 | P1 | L2 | — | MISSING | 缺各平台真机配置测试 |
| AGT-013 | /pf-* 斜杠工作流（deep-reading/deep-finalize）契约可执行 | P1 | L2 | auto(L2) crates/paperforge-daemon/src/main.rs | PARTIAL | 无端到端 Agent 模拟验证 |
| AGT-014 | Agent 读取内容的隐私边界与提示注入/越权防护（数据泄漏与越权部分按 P1 处理） | P1 | L2+故障注入 | auto(L1) paperforge/plugin/tests/ocr-diagnostic-privacy.test.ts | PARTIAL | 保留单 ID 覆盖隐私泄漏/越权与提示注入；缺恶意 content 注入测试 |
| AGT-015 | MCP 长任务后台执行/状态查询/取消可用 | P1 | L1/L2 | auto(L1) paperforge/plugin/tests/long-task-client.test.ts | PARTIAL | 需 MCP job 专项用例锚点 |

### 2.11 存储、归属、迁移与恢复（STO）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| STO-001 | .paperforge/ 隐藏布局与 resolve_paths() 为唯一路径真源 | P0 | L0/L1 | auto(L1) crates/paperforge-daemon/src/storage_ops.rs；auto(L0) paperforge/plugin/tests/client/architecture-boundaries.test.ts | COVERED | — |
| STO-002 | Vault 归属检测与四重防误触门禁，不接管/不改非本插件库 | P0 | L2 | auto(L2) crates/paperforge-daemon/src/storage_ops.rs | COVERED | — |
| STO-003 | Vault 升级可分批推进、失败可恢复/回滚、不丢数据 | P0 | L3/L4 | auto(L2) crates/paperforge-daemon/src/storage_ops.rs；auto(L2) crates/paperforge-daemon/src/trash_engine.rs | PARTIAL | 大规模真实库升级演练缺失；合成旧库升级/回滚已覆盖 |
| STO-004 | 目录布局迁移（migrate-storage/历史布局）兼容且可重跑 | P0 | L2 | auto(L1) crates/paperforge-daemon/src/storage_ops.rs；auto(L2) crates/paperforge-daemon/src/storage_ops.rs | COVERED | — |
| STO-005 | v1.2/v1.4 历史迁移通道保持幂等/可修复 | P1 | L2 | auto(L2) crates/paperforge-daemon/src/storage_ops.rs；auto(L2) crates/paperforge-daemon/src/storage_ops.rs | COVERED | — |
| STO-006 | 原子 IO 与临时文件清理：中断不会留下半个 JSON/JSONL | P0 | L2+故障注入 | auto(L2) crates/paperforge-daemon/src/supervisor.rs | PARTIAL | 需锚定具体故障注入测试函数 |
| STO-007 | 回收站 move/restore/purge 行为安全，误删可恢复 | P1 | L1/L2 | auto(L1) crates/paperforge-daemon/src/trash_engine.rs | COVERED | — |
| STO-008 | 缓存/DB/OCR 备份区可恢复与隔离，不静默丢数据 | P0 | L2+故障注入 | auto(L2+故障注入) crates/paperforge-daemon/src/supervisor.rs | COVERED | — |
| STO-009 | .state-seq.json 单调写入、跨进程可见、不损坏 | P0 | L2+故障注入 | auto(L1) paperforge/plugin/tests/dashboard-sidebar.test.ts；auto(L2+故障注入) crates/paperforge-daemon/src/trash_engine.rs | COVERED | — |
| STO-010 | 同步/修复/OCR 重跑保留用户手写与已有批注 | P0 | L2 | auto(L1) crates/paperforge-daemon/src/org_ops.rs；auto(L2) crates/paperforge-daemon/src/sync_ops.rs；auto(L2+故障注入) crates/paperforge-daemon/src/annotations_ops.rs | COVERED | — |
| STO-011 | Zotero 等外部系统严格只读，不产生写回 | P0 | L1 | auto(L1) crates/paperforge-daemon/src/sync_ops.rs | COVERED | — |
| STO-012 | 所有写入限制在 vault/受控目录内，防止路径遍历 | P0 | L1+故障注入 | auto(L1) paperforge/plugin/tests/client/architecture-boundaries.test.ts；auto(L1) crates/paperforge-daemon/src/ops_misc.rs | PARTIAL | 需路径越界专项安全用例 |
| STO-013 | Windows 文件占用/长路径/CRLF/GBK 控制台兼容，不卡死 | P1 | L3/L4 | run(L2) workflow #49324236358 @ commit 90c986c1 | PARTIAL | 真机升级文件占用/长路径未专项测试 |
| STO-014 | 磁盘满/权限不足/文件系统错误返回可恢复错误，不损坏库 | P0 | L2+故障注入 | auto(L2) crates/paperforge-daemon/src/trash_engine.rs | PARTIAL | 真磁盘满未演练 |
| STO-015 | 升级后旧版本打开新数据的兼容/降级策略明确（不支持降级时安全拒绝） | P1 | L2 | — | MISSING | 未定义安全拒绝/降级契约，原 P2 提升为 P1 |

### 2.12 跨进程状态、可靠性与并发（STATE）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| STATE-001 | 单一 OperationLock 互斥，长任务不重叠/不互相污染 | P0 | L1 | auto(L1) paperforge/plugin/tests/runtime-single-owner.test.ts；auto(L1) paperforge/plugin/tests/client/x03-concurrency-isolation.test.ts | COVERED | — |
| STATE-002 | daemon 崩溃/重启/超时后 UI 能恢复真实状态，不假死 | P0 | L2+故障注入 | auto(L1) crates/paperforge-daemon/src/supervisor.rs；auto(L1) paperforge/plugin/tests/client/runtime-status-retry.test.ts | PARTIAL | 需真实进程击杀与恢复完整路径验证 |
| STATE-003 | 用户取消（PAPERFORGE_STOP/cancel）协作式停止且落盘状态一致 | P0 | L2 | auto(L2) crates/paperforge-daemon/src/supervisor.rs；auto(L2) crates/paperforge-daemon/src/supervisor.rs | COVERED | — |
| STATE-004 | daemon 升级 transport swap 不丢请求/事件，旧传输正确清理 | P0 | L2+故障注入 | auto(L1) paperforge/plugin/tests/client/daemon-transport.test.ts | PARTIAL | 真机高速事件并发升级未测 |
| STATE-005 | state-seq 作为失效通知最终一致：连续读失败、watch 丢事件、聚焦对账、seq 异常均能收敛 | P0 | L2+故障注入 | auto(L2+故障注入) paperforge/plugin/tests/state-seq-consistency.test.ts；auto(L1) paperforge/plugin/tests/commands.test.ts；run(L2+故障注入) 2026-12-15 连续读失败/丢事件/聚焦/周期对账/低版本 seq 重置/重试耗尽 pending 保留故障注入 @ commit 8eadcb5f | COVERED | — |
| STATE-006 | 仅在 snapshot 成功应用后确认 seq；失败保留 pending；并发刷新旧结果不覆盖新结果 | P0 | L2+故障注入 | auto(L2+故障注入) paperforge/plugin/tests/state-seq-consistency.test.ts；run(L2+故障注入) 2026-12-15 pending 保留/失败重试/并发乱序保护/无 seq 不确认/陈旧 snapshot 拒绝/合法 reset @ commit 8eadcb5f | COVERED | — |
| STATE-007 | UI 刷新自适应防抖（空闲短、忙碌长），事件风暴不雪崩 | P1 | L1 | auto(L1) paperforge/plugin/tests/perf-benchmark.test.ts | PARTIAL | 真实忙碌期未量化 |
| STATE-008 | 流式 NDJSON 容错、断线重连、不因半行/异常卡死 | P0 | L1 | auto(L1) paperforge/plugin/tests/stress-stream-loops.test.ts | COVERED | — |
| STATE-009 | PFResult/错误码/退出码/NDJSON 错误结构稳定跨 CLI/daemon | P0 | L1 | auto(L1) crates/paperforge-daemon/src/config_ops.rs；auto(L1) crates/paperforge-daemon/src/main.rs | COVERED | — |
| STATE-010 | 请求超时/取消不悬挂 UI，有明确错误或恢复 | P0 | L1 | auto(L1) paperforge/plugin/tests/daemon-timeout-protection.test.ts | COVERED | — |
| STATE-011 | 检测 plugin/daemon/runtime 版本漂移并给用户可操作提示 | P1 | L2 | auto(L1) paperforge/plugin/tests/real-upgrade-decision-tree.test.ts | PARTIAL | 三端漂移真实场景未演练 |
| STATE-012 | 重复触发 sync/index/OCR/skillSync 幂等，不重复/不损坏 | P0 | L2 | run(L2) 真实 daemon CLI skill-sync @ commit 90c986c1；auto(L2) crates/paperforge-daemon/src/sync_ops.rs | PARTIAL | OCR/索引重复触发故障注入未统一覆盖 |
| STATE-013 | 多窗口/多实例并发写入不丢数据（单所有者边界） | P1 | L2+故障注入 | auto(L1) paperforge/plugin/tests/client/x03-concurrency-isolation.test.ts | PARTIAL | 多 Obsidian 窗口未测 |
| STATE-014 | 错误不静默吞掉：协议/后台/刷新失败有结构化日志或用户反馈 | P1 | L1 | auto(L1) paperforge/plugin/tests/state-seq-consistency.test.ts；auto(L1) paperforge/plugin/tests/commands.test.ts；run(L1) 2026-12-15 结构化 console.warn/lastBackgroundError/协议分级 Notice 测试 @ commit 8eadcb5f | COVERED | — |
| STATE-015 | 插件卸载/重载释放定时器、监听器、正在进行的请求 | P1 | L1 | auto(L1) paperforge/plugin/tests/plugin-views-regressions.test.ts | PARTIAL | 未系统性审计/测试 |

### 2.13 UI 规范、无障碍、主题与国际化（A11Y）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| A11Y-001 | 浅色/深色/主题下正文与控件对比度达 WCAG AA；关键状态文本 ≥4.5:1 | P0 | L3 | auto(L1) paperforge/plugin/tests/performance-hygiene.test.ts；history: 2.0.36 对比度计算（未复跑 axe） @ commit 90c986c1 | PARTIAL | 修复后未跑明暗双主题 axe 复测 |
| A11Y-002 | 全功能可纯键盘完成（Tab/方向/Enter/Esc），无键盘陷阱 | P1 | L3 | — | MISSING | 未系统自动化；已知 CITE-008 行为异常 |
| A11Y-003 | 焦点可见、Modal/SidePeek 焦点陷阱与关闭后恢复焦点 | P1 | L3 | auto(L1) paperforge/plugin/tests/modals.test.ts | PARTIAL | axe/真机未覆盖 |
| A11Y-004 | ARIA 角色/标签/按钮可读名称正确，无严重 axe 违规 | P1 | L3 | history: 2.0.36 审计修复对比度（未复测 axe） @ commit 90c986c1 | PARTIAL | 修复后未重新 axe 扫描 |
| A11Y-005 | prefers-reduced-motion / 减少动效设置生效 | P1 | L3 | auto(L1) paperforge/plugin/tests/commands.test.ts | PARTIAL | 未真机验证 |
| A11Y-006 | 200% 缩放/放大/高 DPI 下不截断关键操作 | P2 | L3 | — | MISSING | 无验证 |
| A11Y-007 | i18n en/zh 词条完整一致，无裸 key 泄漏 | P1 | L1 | auto(L1) paperforge/plugin/tests/feedback-i18n-unification.test.ts | COVERED | — |
| A11Y-008 | 用户可见错误/空态/提示均本地化，不混英文硬编码 | P1 | L1/L3 | auto(L1) paperforge/plugin/tests/feedback-i18n-unification.test.ts | PARTIAL | 其它遗漏文案未全扫 |
| A11Y-009 | 动态生成 CSS 类有显式保留机制；死码清理不得删运行中样式；有真实渲染回归 | P0 | L1/L3 | auto(L1) paperforge/plugin/tests/pdf-annotation-css-contract.test.ts；auto(L1) paperforge/plugin/tests/pdf-annotator.test.ts；run(L3) 2026-12-15 real-host synthetic annotation matrix H4 @ commit 0ed8ddd4 | COVERED | — |
| A11Y-010 | 控制 CSS specificity 债务（禁止无故重复类；布局响应式统一 container query） | P2 | L0 | — | MISSING | 技术债已登记，未重构；尚无自动化检查/专项测试 |
| A11Y-011 | 响应式布局：窄侧栏/宽屏/分屏/长语言不溢出 | P1 | L3 | run(L3) 2.0.36 300px 冒烟 @ commit 90c986c1；auto(L1) paperforge/plugin/tests/dashboard-sidebar.test.ts | PARTIAL | 需 280/360/宽屏/长语言截图矩阵 |
| A11Y-012 | 加载态/空态/错误态完整且提供下一步操作 | P1 | L3 | auto(L1) paperforge/plugin/tests/plugin-views-regressions.test.ts | PARTIAL | 真实错误路径未全覆盖 |
| A11Y-013 | 生产包无开发调试 UI/命令泄漏 | P1 | L1 | auto(L1) paperforge/plugin/tests/commands.test.ts | COVERED | — |
| A11Y-014 | 弹窗/菜单可 Esc/点击外部关闭，不阻断主界面 | P1 | L3 | auto(L1) paperforge/plugin/tests/modals.test.ts | PARTIAL | 真机全交互未覆盖 |
| A11Y-015 | CJK/长本地化文案在按钮/标签中不截断或换行破碎 | P2 | L3 | auto(L1) paperforge/plugin/tests/dashboard-sidebar.test.ts | PARTIAL | 全界面截图矩阵缺失 |

### 2.14 性能与资源预算（PERF）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| PERF-001 | plugin bundle 体积预算（main.js ~1.2MB，无 gallery 残留） | P1 | L2+benchmark | bench(L2) paperforge/plugin/tests/perf-benchmark.test.ts | COVERED | — |
| PERF-002 | styles.css 体积/洁净度（无 *、无 transition:all、零 !important） | P1 | L1 | auto(L1) paperforge/plugin/tests/perf-benchmark.test.ts；auto(L0) scripts/preflight.py | COVERED | — |
| PERF-003 | onload 启动时间与折叠侧栏 RPC 抑制预算 | P1 | L2+benchmark | bench(L2) paperforge/plugin/tests/perf-benchmark.test.ts | COVERED | — |
| PERF-004 | 2000 篇 Base/OCR Workspace 渲染与 Quick Switcher 延迟预算 | P1 | L2+benchmark | bench(L2) paperforge/plugin/tests/perf-benchmark.test.ts | COVERED | — |
| PERF-005 | PDF 阅读器渲染/缩放/内存/选区性能预算 | P0 | L2+benchmark | bench(L2) paperforge/plugin/tests/perf-pdf-runtime.test.ts；auto(L0) .github/workflows/ci.yml | COVERED | — |
| PERF-006 | 大库 snapshot 查询延迟有基线（含 citation_key 获取开销） | P1 | L2+benchmark | bench(L2) 972 篇库 227ms vs 218ms @ commit 90c986c1 | PARTIAL | 未固化可复跑 benchmark/预算 |
| PERF-007 | 查询路径优化必须有可复现 A/B；负收益立即回退（已删除 table_columns 缓存） | P1 | L2+benchmark | bench(L2) table_columns A/B 数据 @ commit 90c986c1 | PARTIAL | 基准脚本/账簿未入库可复跑 |
| PERF-008 | Python SQLite 并发连接峰值内存可控（cache_size=-32000 叠加预算） | P1 | L2+benchmark | bench(L2) 50 连接 +211MB 测量 @ commit 90c986c1 | MISSING | 无预算/无并发门禁；待明确上限或池化 |
| PERF-009 | Rust daemon 冷启动与只读 mmap 查询性能 | P2 | L2+benchmark | bench(L2) daemon 972 篇冷启动 @ commit 90c986c1 | PARTIAL | 无固化基准 |
| PERF-010 | state-seq/UI 刷新防抖与事件风暴抑制预算 | P1 | L1 | auto(L1) paperforge/plugin/tests/perf-benchmark.test.ts | PARTIAL | 忙碌期未量化 |
| PERF-011 | OCR/embedding 批处理内存与并发上限，长任务不 OOM | P1 | L2+benchmark | auto(L1) crates/paperforge-daemon/src/embed_bridge.rs | PARTIAL | 真机大库未测 |
| PERF-012 | 性能变更必须提交 before/after 数据；无数据不宣称提升 | P1 | RULE | auto(L0) scripts/contracts_lint.py | RULE | 已写入治理规则与 PR 模板，待接入实际门禁检查 |
| PERF-013 | 大列表虚拟化/DOM 节点上限与滚动流畅度 | P1 | L2+benchmark | bench(L2) paperforge/plugin/tests/perf-benchmark.test.ts | COVERED | — |
| PERF-014 | 页面/临时缓存有生命周期与回收（不无限占磁盘/内存） | P1 | L2+benchmark | auto(L1) crates/paperforge-daemon/src/pdf_render_ops.rs | PARTIAL | 真机长会话未验证 |

### 2.15 打包、发布与跨平台（REL）

| ID | 契约（用户可见保证 / 边界） | P | Required Evidence | 现有证据（类型/位置/运行） | Status | Gap / 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| REL-001 | 版本/CHANGELOG/release-notes/manifest/Cargo/tech-ref 全部同步 | P0 | L0 | auto(L0) scripts/preflight.py；auto(L0) scripts/check_version_sync.py | COVERED | — |
| REL-002 | 发布产物完整（main.js/styles/manifest/versions/wheel/sdist/多平台 daemon/pfocr wheel/checksums） | P0 | L2 | run(L2) workflow #49324236358 @ commit 90c986c1；auto(L0) .github/workflows/publish.yml | COVERED | — |
| REL-003 | daemon 二进制 checksum 与发布资产一致，下载校验失败 fail-closed | P0 | L2 | auto(L0) .github/workflows/publish.yml；auto(L1) paperforge/plugin/tests/client/native-rust-daemon.test.ts；run(L2) workflow #49324236358 @ commit 90c986c1 | COVERED | — |
| REL-004 | CI 矩阵覆盖 Python shards、Rust 三平台、Plugin、E2E/Audit、真机 Obsidian 矩阵、CLI acceptance | P0 | L0 | auto(L0) .github/workflows/ci.yml；run(L2) workflow #49324236358 @ commit 90c986c1 | COVERED | — |
| REL-005 | 新增 Python 测试自动加入 ci-shards，否则 CI 必须报错 | P1 | L1 | auto(L1) .github/workflows/ci.yml | COVERED | — |
| REL-006 | 文档与命令/源码实时同步门禁 | P1 | L0 | auto(L0) scripts/check_version_sync.py | COVERED | — |
| REL-007 | Obsidian 插件规范审查（register* 清理、DOM 构造、CSS 变量） | P1 | L0 | auto(L0) scripts/preflight.py | PARTIAL | 已有历史 warning，未逐项收敛 |
| REL-008 | Python 架构分层/AST 门禁（Core 唯一权威） | P0 | L0 | auto(L0) paperforge/plugin/tests/client/architecture-boundaries.test.ts；auto(L0) scripts/check_module_graph.py | COVERED | — |
| REL-009 | 发布后本地/CI 可复现安装（plugin+daemon+wheel+pointer） | P1 | L3/L4 | run(L2) workflow #49324236358 @ commit 90c986c1 | PARTIAL | 无自动化“全新机器”验证 |
| REL-010 | Windows/macOS/Linux 路径、编码、进程等待坑位兼容 | P1 | L3/L4 | run(L2) workflow #49324236358 @ commit 90c986c1；auto(L0) .github/workflows/ci.yml | PARTIAL | 未系统化测试 |
| REL-011 | 发布回滚/紧急补丁/撤回流程明确可执行 | P1 | L4 | — | MISSING | 缺 runbook/演练；原 P2 提升为 P1 |
| REL-012 | Release 验收清单与真机验收证据留档（截图/日志） | P1 | L4 | manual(L4) 2026-12-14 Release 验收记录 @ docs/audits/RELEASE-ACCEPTANCE.md | PARTIAL | 未纳入发布门禁强制归档 |

---

## 3. 变更影响映射（候选影响范围）

文件路径只用于生成候选影响范围，不机械要求整领域回归。PR 需按 Direct / Related 分级声明并附验证。

| 改动位置 / 类型 | Direct（必须给证据） | Related（聚焦回归或说明不受影响） | Release（全量矩阵，仅发布/周期审计/重大架构变更） |
| --- | --- | --- | --- |
| `paperforge/plugin/styles.css`、类名清理/死码清理 | `A11Y-009`、`PDF-005`、`PDF-006`、`A11Y-001` | `PDF-007`、`UI-003`、`A11Y-011`、`A11Y-015` | 全量 PDF 批注视觉、主题/宽度矩阵、axe |
| `paperforge/plugin/src/main.ts` 协议 handler / 深链 | `UI-011`、`UI-012`、`UI-013`、`PDF-011` | `LIB-008`、`PDF-003`、`STATE-014` | 全量深链/菜单/命令真机交互 |
| `paperforge/plugin/src/main.ts` state-seq/快照刷新/同步事件 | `STATE-005`、`STATE-006`、`STATE-014` | `CITE-007`、`LIB-011`、`STATE-007` | 跨进程状态机故障注入矩阵 |
| `paperforge/plugin/src/main.ts` 与 `paperforge/plugin/src/client/paperforge-client.ts` skillSync | `AGT-008`、`AGT-009`、`AGT-010`、`AGT-011` | `CFG-012`、`CFG-002` | 真实多 Agent daemon CLI + 重启验收 |
| `crates/paperforge-daemon/src/index_ops.rs`、`crates/paperforge-daemon/src/journal_metrics.rs`、连接/PRAGMA | `MEM-003`、`MEM-004`、`MEM-005`、`PERF-008` | `STATE-009`、`MEM-018` | 并发连接内存/迁移恢复矩阵 |
| `crates/paperforge-daemon/src/query_ops.rs` | `MEM-016`、`PERF-006`、`PERF-007` | `AGT-003`、`LIB-017`、`MEM-013` | Rust daemon 全量测试 + 基准复核 |
| OCR 管线阶段/对象匹配/渲染 | `OCR-006`、`OCR-007`、`OCR-008`、`OCR-009`、`OCR-017`、`OCR-019` | `OCR-005`、`OCR-010`、`OCR-016`、`STO-010` | 代表性语料全量 diff + 聚焦套件 |
| PDF 阅读器/批注/选区 | `PDF-004`、`PDF-005`、`PDF-006`、`PDF-008`、`PDF-011`、`PDF-012` | `PDF-007`、`PDF-014`、`PDF-015`、`A11Y-001` | 全量 PDF 用户行为矩阵 + 性能基准 |
| 引用补全/编辑器交互 | `CITE-001`、`CITE-002`、`CITE-003`、`CITE-004`、`CITE-008`、`CITE-009` | `UI-014`、`LIB-013`、`CITE-007` | 真实 Obsidian 键盘/IME/右键矩阵 |
| 同步/Zotero/Base/索引 | `LIB-001`、`LIB-002`、`LIB-004`、`LIB-005`、`LIB-006`、`LIB-007`、`LIB-009`、`STO-010`、`STO-011` | `LIB-003`、`LIB-011`、`LIB-016`、`LIB-018` | 真实库同步/笔记保留/多领域矩阵 |
| 升级/运行时/发布脚本 | `RT-002`、`RT-005`、`RT-006`、`RT-007`、`RT-009`、`RT-014`、`REL-001`、`REL-002`、`REL-003`、`REL-009`、`REL-011` | `RT-003`、`RT-010`、`CFG-012`、`REL-007`、`REL-012` | 真实旧版本升级/回滚/下载故障演练 |
| 配置/凭据/安全边界 | `CFG-001`、`CFG-003`、`CFG-009`、`STO-012` | `CFG-004`、`CFG-012`、`A11Y-008` | 凭据泄漏扫描 + 路径越界安全矩阵 |
| 性能相关改动（任意模块） | `PERF-006`、`PERF-007`、`PERF-008`、`PERF-012` | 受影响的对应 PERF 条目 | 全量性能基准（插件/PDF/Rust/Python） |

---

## 4. 证据治理与历史运行台账

- 自动化证据：`auto(Lx)` 指向具体有效的测试/门禁入口文件；文件存在只是引用完整，不等于覆盖成立。L0 只检查结构/引用/声明层级，不宣称自动证明业务语义覆盖。
- 运行/发布证据：须记录 workflow run 与 commit；当前可用台账：
  - `run(L2/L3/L4)` v2.0.36 发布：workflow run `#49324236358`，commit `90c986c1`，2026-12-14。
  - `run(L3)` v2.0.36 真实 Obsidian 隔离冒烟：commit `90c986c1`，2026-12-14（面板右侧栏、引用补全 `[@lin...`、PDF 计算样式代表值、300px 搜索 dock、深链快照回退）。
  - `history:` v2.0.36 规范对照审计 A–D：commit `90c986c1` 评审记录（不作为当前版本永久通过证明）。
- 旧版本历史运行记录不得自动视为当前版本 `COVERED`；需要重新验证或标注 `history:`。
- 一次测试通过不等于永久契约成立；受影响契约必须按 Direct/Related/Release 重新取证。

---

## 5. PR Contract Declaration 格式

PR 必须包含：

```
## Product Behavior Contracts

Direct:
- ID:

Related:
- ID:

Evidence:
- Command / test / artifact:
- Result:

Not applicable / Exceptions:
- Reason:
```

- 纯文档/非行为变更：`Direct: none`（或 `Touched contracts: none`），并在 `Not applicable / Exceptions` 说明理由。
- Direct 为空但存在 Related 时，仍需 Evidence 与说明。
- 字段不得重复；`Evidence` 必须分别给出非空 `Command / test / artifact:` 与 `Result:`；模板占位符不得原样提交；PR 声明不得替代真实测试结果。
- Ratchet 降级/废弃/证据要求变更例外写在 `Not applicable / Exceptions`：`- <ID>: <原因>`。
- 高风险生产路径变更不得用泛化理由跳过候选契约范围说明。

---

## 6. 发布后收尾清单（稳定性收敛队列）

> Priority 表示契约失效严重度；修复紧迫性可不同。当前生产批注已修复，因此其视觉回归可排在 P2；已确认的 `CITE-008` 行为异常与未实现的 `STATE-006` 按真实影响优先处理。

| 紧迫性 | 事项 | 关联契约 | 验收标准 |
| --- | --- | --- | --- |
| P1 | 真实文件浏览器多选右键批量 OCR | `LIB-012` | 真机菜单出现、显示篇数、仅处理所选、确认弹窗可取消 |
| P1 | 中文 IME 组合输入 + Tab 补全交互 | `CITE-008`、`CITE-009`、`UI-014` | 真实 Electron 输入：候选期间不误触发、Tab/Enter/Esc 明确；CITE-008 已确认异常需修复 |
| P1 | state-seq 最终一致性故障注入与实现 | `STATE-005`、`STATE-006`、`STATE-014` | 连续失败、丢事件、刷新失败、并发刷新均最终收敛；失败不静默 |
| P1 | skillSync 严格成功契约 | `AGT-010` | 成功/已最新/自定义保留/部分失败/超时/异常 JSON/缺 hub 七场景断言 |
| P1 | 动态 CSS 类保留机制与渲染回归 | `A11Y-009`、`PDF-005` | 动态生成类可被登记保留；真实 Obsidian 计算样式/截图验证 |
| P2 | PDF 全颜色、全类型、agent 批注视觉回归 | `PDF-006`、`PDF-007` | 浅/深主题真实截图/计算样式矩阵 |
| P2 | 明暗主题 axe 无障碍复测 | `A11Y-001`、`A11Y-004` | 修复后 0 serious/critical；对比度计算复核 |
| P2 | 深链页码边界与异常诊断验证 | `UI-011`、`UI-012`、`PDF-003` | 明确 1.9/1e3/0x10/1e100 预期并测试；无效/内部失败有反馈或日志 |
| P2 | SQLite 并发峰值内存测量与预算 | `MEM-005`、`PERF-008` | 明确并发预算；不达标则改小 cache 或池化/限并发 |
| P2 | table_columns 优化前后 benchmark 入库 | `PERF-006`、`PERF-007` | 可复跑脚本 + before/after 结果表 |
| P2 | 产品行为契约 L0 门禁与 PR 模板 | 全部 | 本次 PR 交付：契约规范化 + 校验脚本 + preflight/CI 接线 + PR 模板 |

---

## 7. 双线开发边界

- **PaperForge Stable**：冻结现有核心能力与数据契约；只修真实使用问题与补齐本契约证据；任何重构/清理/优化必须声明 Touched contracts 并跑对应层级；保持真实使用观察期。
- **OCR Next**：学术 OCR 独立化/可插拔模型/图表关联重建/独立 benchmark，在独立目录/分支推进；通过 `OCR-016` 开关与回滚契约稳定接入主项目，不与 Stable 的发布节奏耦合。
