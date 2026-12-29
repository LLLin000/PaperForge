---
spec_id: PF-20261229-fs-base-organizer-zotero-sync
title: "PaperForge Hub（Base 表格/卡片）× 项目文件树 × Zotero 只读同步与 PF-INBOX 闭环"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_specs:
  - PF-20261229-fs-ocr-embed-status-convergence
  - PF-20261229-fs-fetch-webvpn-closed-loop
contracts:
  - "PBC-BASE-ORGANIZER-SSOT"
  - "PBC-ZOTERO-SYNC-INBOX"
  - "PBC-EASYSCHOLAR-ANTIBAN"
---

# [FS] PaperForge Hub（Base 表格/卡片）× 项目文件树 × Zotero 只读同步与 PF-INBOX 闭环 需求与闭环设计文档

> **文档角色**：PaperForge 主工作台（`Bases/PaperForge Hub.base` 表格/卡片双模、左侧双浮卡项目文件树 + 只读 Zotero 树、统一 SQLite `org_*` 真源、Zotero 只读同步、`PF-INBOX` 冲突状态机、EasyScholar `.cc` 4 层防封禁）的权威活体需求文档。
> 本版基于 `b6cc5188` 生产源码逐行对账编写：外环已冻结为完整闭环设计，中环如实记录 15 项真实源码审计发现（`GAP-BASE-01` ～ `GAP-BASE-15`）。

---

## 一、背景、产品目标与边界（Stage 0）

### 1.1 端到端用户故事与痛点
- **研究者原话 / 历史真机卡点**：
  1. Zotero 负责原始文献入库，Obsidian 这边只用自己的「项目文件树」分项目；两者文件系统解耦，Zotero 调子分类不影响项目，但把文献移出同步范围的 Zotero 子分类时需要在收件箱用色彩徽标提示并允许一键加回同步范围。
  2. 如果用户本来就有一个名为 `pf-inbox` 的 Zotero 集合，必须纳入统一状态机自动升级为 `PF-INBOX` 并通过不可变 `zotero_key` 追踪改名与删除，不另起炉灶。
  3. 左侧项目文件树滚动后点击节点不能弹回顶部；表格/卡片拖拽进项目文件夹必须清晰、可撤回、计数准确；极窄 540px 分栏绝不出现横向溢出；后端离线绝不能伪装成「文献库为空」；Zotero 同步绝不能卡死或无法取消。
- **端到端闭环体验目标**：
  - `paperforge.db` 内的 `org_folders` / `org_memberships` / `org_engine_state` 作为唯一整理真源（0 向量重建 + 原子镜像 `org-snapshot.json` + 选择性 Frontmatter `projects:` 投影）；表格与卡片视图实时同步、离线诚实降级、项目树与 Zotero 树独立滚动保位、同步可取消且绝不因重复开库锁死主工作台。

### 1.2 范围、非目标与架构影响
- **In Scope**：
  - 后端（`crates/paperforge-daemon/src/`）：`org_ops.rs`、`sync_ops.rs`、`native_engines.rs`、`journal_metrics.rs`、`query_ops.rs`、`index_ops.rs`、`supervisor.rs`。
  - 前端（`paperforge/plugin/src/`）：`views/paperforge-base-view.ts`、`uikit/filter-bar.ts`、`uikit/side-peek.ts`、`main.ts`、`styles.css`。
- **Non-Goals**：不改变 `Bases/PaperForge Hub.base` 单一 Base 文件的混合原生架构；不在 Obsidian 侧反向修改 Zotero 集合（Zotero 树始终只读）。
- **是否需要同步新增 ADR**：`[x] 否（已由 ADR-020 / ADR-021 / ADR-022 涵盖）`

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 冻结）

### 2.1 端到端面包板与时序流（End-to-End Breadboarding）

```mermaid
sequenceDiagram
    participant U as 研究者 (PaperForge Hub)
    participant P as Base View / Plugin (main.ts)
    participant D as Rust Daemon (org_ops / sync_ops / query_ops)
    participant DB as paperforge.db & org-snapshot.json & Zotero SQLite
    U->>P: 点击「同步文献库」或操作项目文件树 (新建/重命名/删除/拖拽归类)
    alt Zotero 同步 (可取消)
        P->>D: job.submit ("sync")
        D->>DB: 单次只读/有界在线备份读 Zotero -> 对账 PF-INBOX -> EasyScholar 4层防封 -> 原子更新 formal-library + paperforge.db + 清理孤儿 memberships
        D-->>P: task.updated + 精确 changed_keys
        P-->>U: 刷新快照与 orgTree，表格/卡片/侧栏/SidePeek 同步收敛
    else 项目文件树变更 (0 向量重建)
        P->>D: org.folder.* / org.assign
        D->>DB: SQLite 事务提交 -> 原子镜像 org-snapshot.json -> 仅投影受影响 .md 的 projects: -> bump state_seq
        D-->>P: 返回最新 orgTree + 实际新增/移除数 + 投影告警(如有)
        P-->>U: 同步更新内存快照与所有打开的 Hub 面板（含从最后一个项目移出后彻底清掉旧标签）
    end
```

### 2.2 前后端唯一共享状态机（PF-INBOX & Base 5 类空态）

#### A. `PF-INBOX` 统一状态机（`org_ops.rs:73-94`）
| 阶段枚举 | 触发条件 | 规则与防冲突约束 |
| :--- | :--- | :--- |
| `uninitialized` | 尚未绑定 | 首次同步或抓取时自动执行绑定，仅检查**顶层**集合（绝不把嵌套子分类 `Work/pf-inbox` 误判为顶层 `pf-inbox` 冲突） |
| `bound_default` | 绑定顶层托管 `pf-inbox` | 捕获不可变 `zotero_key` 写入 `org_engine_state` |
| `bound_escalated` | 顶层已存在用户非托管 `pf-inbox` | 自动升级为 `PF-INBOX`（必要时 `PF-INBOX-2..99`），标记 `collision_from = "pf-inbox"` 且不误判为 `user_override` |
| `bound_custom` | 用户在设置中显式指定自定义集合 | 保留 `user_override = 1`（即使显式选了 `pf-inbox`/`PF-INBOX` 也尊重用户选择） |
| `rebound_by_key` | 托管集合被用户在 Zotero 改名 | 仅凭 `zotero_key` 跟随新名；当 `collection_key` 明确不等于 `zotero_key` 时严禁退回同名兄弟匹配 |
| `missing_in_zotero` | 托管集合在 Zotero 中被删除 | 保留记录与提示，下次抓取可安全重建并重绑 |

#### B. PaperForge Hub 空态与降级 5 态分治（Shopify Polaris + IBM Carbon 铁律）
| 态 | 真实触发条件 | 界面呈现与唯一主动作 |
| :--- | :--- | :--- |
| **1. 后端离线 / 快照错误态** | Daemon 断连或 `getBaseTableSnapshot` 失败（**绝不能被 `catch` 吞成 `null` 伪装为空库！**） | `base-offline-banner`（或列表顶部降级条）+「重试连接」CTA |
| **2. 真首次空库态** | 后端健康且全库总篇数 `=== 0` | 引导提示 +「同步 Zotero 文献库」CTA |
| **3. 筛选 / 搜索 0 命中态** | 全库非空但当前 FilterBar/搜索 0 命中 | 「当前筛选无匹配文献」+「重置筛选」CTA（同时关闭已打开的筛选弹窗并释放 `LayerStack`） |
| **4. 正向已清空态（收件箱 / 未归类 / 缺 PDF 为 0）** | `inbox` / `uncategorized` / `missing_pdf` 智能视图篇数为 0 | 正向完成提示（如「收件箱已清空」/「所有文献均已归类」/「所有文献均有 PDF」），附「查看全部文献」或「抓取新文献」CTA，绝不误落入「筛选无结果」 |
| **5. 空项目文件夹态** | 选中某自建项目且该项目下 0 篇 | 「该项目暂无文献」+「+ 抓取文献到此项目」CTA |

### 2.3 跨端 IPC / RPC 协议与错误码契约（冻结区）

| RPC / CLI 路由 | 请求参数 | 响应与不变量 | 注册状态 |
| :--- | :--- | :--- | :-: |
| `org.tree` | `{ vault }` | 只读查询（严禁占用 10s 排他写锁）；返回 `folders[]`（计数与前端一致，不含孤儿 `paper_key`）、`memberships`、`inbox_state` | `✅` |
| `org.folder.create` / `rename` / `delete` | `{ vault, ... }` | 事务更新 SQLite + 原子写 `org-snapshot.json` + 仅投影受影响 `.md` + 递增 `state_seq`；`delete` 永不删笔记/PDF；**0 向量重建** | `✅` |
| `org.assign` | `{ vault, folder_id, add_keys[], remove_keys[] }` | 返回 `{ added, removed, updated_notes, projection_warnings? }`；写快照失败不得跳过前端/笔记同步或静默吞错 | `✅` |
| `sync`（`job.submit`） | `{ vault, ... }` | 必须响应 `cancel_flag`；单次只读/有界备份读 Zotero；`bump_vault_state_seq` 仅一次保留精确 `changed_keys`；清理已删文献的孤儿 `org_memberships` | `✅` |
| `memory-card base-snapshot` | `{ vault, keys? }` | 缓存指纹必须纳入 `paperforge.json` 配置变更；单次读 Zotero 集合（严禁重复开库 2 次）；只读不抢排他写锁 | `✅` |

### 2.4 跨表面单一真源一致性矩阵（Cross-Surface Sync）

| 变更来源 | Base 表格视图 | Base 卡片视图 | 项目树 / Zotero 树 | 选择坞 / SidePeek |
| :--- | :--- | :--- | :--- | :--- |
| `paperforge:state-changed`（含 `projects`/`org_folder_ids`/`zotero_out_of_scope`/`pdf_file_missing`） | 行级增量 patch 或重绘 | **卡片模式必须真实更新可见 `.pf-paper-card`**（严禁被隐藏 `tbody` 截胡提前 `return`） | 重新拉取最新 `_orgTree` 保持跨面板/Orb/MCP 同步 | 打开中的 `SidePeek` 实时同步最新状态与项目标签 |
| 移出最后项目 / 删除唯一项目 | 立即清除项目胶囊、同步更新缓存行 | 立即清除项目胶囊 | 立即更新「未归类」计数与子树计数 | 选择坞「移入项目」计数与左侧树一致；支持撤回（Undo） |
| 拖拽归类 | 明确区分「加入项目（Copy）」与「移入项目（Move）」文案与行为；取消拖拽恢复自动展开的侧栏 | 与表格完全一致 | 独立滚动条零跳顶（取消旧 rAF，防止 `0` 覆写 `_projectsScrollTop`） | Toast 报真实新增篇数 `res.added` + 提供 Undo |

### 2.5 数据迁移、升级兼容与三轴预算
- **EasyScholar `.cc` 4 层防封禁红线**：90 天命中 / 7 天空命中负缓存（仅 `api_code == 200`）+ `0.35s` 节流 + 单次 `25` 期刊 & `4000ms` 预算 + `429/403`/3 错 `15m` 熔断；`local_only` 模式绝不能污染 `easyscholar` 网络内存负缓存；内存命中必须遵守 TTL；超范围文献不消耗网络配额。
- **表格与极窄 540px 预算**：纯 `px` 元数据列 + 唯一 `auto` 标题列；0 个项目文件夹时不强插 114px `projects` 列；`<=540px` 隐藏非核心列并零横向溢出，虚拟滚动兼容窄屏变高行并在紧凑副标题展示项目与超范围提示。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 源码审计对账）

> 以下为 `b6cc5188` 真实源码逐行对账结果；所有 `[ ]` 均为已定位到精确行号的真实开环缺陷。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **统一 SQLite 整理 SSOT & 0 向量重建** | `org_folders`/`org_memberships`/`org_engine_state` + 原子镜像 + 自动恢复 + 0 向量重建 | `✅` | `org_ops.rs:37-70, 150-363, 2261-2265`（局部完善项见 B2–B4） |
| **B2** | **Zotero 同步可取消、防竞态与 `state_seq` 保真** | Sync 响应 `cancel_flag`；明确处理 `bbt`/`--prune`；单次 `bump_vault_state_seq` 保 `changed_keys`；清理孤儿 `org_memberships` | `[ ]` | **GAP-BASE-06** (`supervisor.rs:2585-2649` Sync 无 `cancel_flag`，120s 超时后后台线程继续写库竞态；`4603-4606` + `sync_ops.rs:1284` 令 `bbt`/`--prune` 硬失败 `SYNC_UNAVAILABLE`；`sync_ops.rs:1793` + `supervisor.rs:2613` 双重 bump 抹掉 `changed_keys`)；**GAP-BASE-07** (`index_ops.rs:1888-1895` 删文献未清孤儿 `org_memberships` 致计数虚高) |
| **B3** | **`base-snapshot` & `org.tree` 锁/缓存性能与 Frontmatter 容错** | 只读查询不抢排他写锁；不重复开 Zotero SQLite；配置变更刷缓存；Frontmatter/Snapshot 失败可感知 | `[ ]` | **GAP-BASE-04d** (`query_ops.rs:124-146` 缓存指纹漏 `paperforge.json`)；**GAP-BASE-08** (`query_ops.rs:249-253` 单次 `base-snapshot` 开 Zotero 2 次最慢 16s 且抢 10s 排他写锁，`org_ops.rs:1627` 只读 `org.tree` 同样抢排他写锁)；**GAP-BASE-09** (`org_ops.rs:1486-1511` 静默吞 Frontmatter 失败，`1905-2132` 快照失败后跳过投影与 `state_seq`) |
| **B4** | **`PF-INBOX` 状态机与 EasyScholar 4 层防封禁边界** | 顶层精确防冲突；`PF-INBOX-2` 不误判自定义；`zotero_key` 严格优先；`local_only` 不污染内存负缓存 | `[ ]` | **GAP-BASE-10** (`org_ops.rs:530-545` 嵌套子分类 `Work/pf-inbox` 误触发顶层冲突，`701-708` 漏豁免 `PF-INBOX-2..99`，`1071-1092` `collection_key` 不匹配仍退回同名兄弟)；**GAP-BASE-11** (`journal_metrics.rs:1269-1273` `local_only` 污染 `inmem_miss` 直至重启，`775-803` `inmem_hits` 无 TTL，`976,1112` 超 4s 仍虚计配额，`sync_ops.rs:1646` 超范围篇白烧配额) |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **诚实 5 空态 & 缓存/真源实时同步** | 后端离线可达离线横幅；卡片模式响应 `changedKeys`；移出最后项目清旧胶囊；外部 `org.*` 刷新 `_orgTree` 与 `SidePeek` | `[ ]` | **GAP-BASE-01** (`main.ts:6914-6923` 吞异常致 `paperforge-base-view.ts:1538-1547` 离线态完全不可达，伪装为空库)；**GAP-BASE-02** (`paperforge-base-view.ts:1086-1166,3312-3450` 移出最后项目退回旧 `row.org_folder_ids` 留幽灵标签)；**GAP-BASE-03** (`1567-1573` 隐藏 `tbody` 截胡 `changedKeys` 致卡片视图永不热更新)；**GAP-BASE-04** (`main.ts:7012-7055` diff 漏 `projects`/`org_folder_ids`/`zotero_out_of_scope`/`pdf_file_missing`，`_orgTree` 加载后永不刷新，`SidePeek` 不响应变更)；**GAP-BASE-15c** (`8660-8782` 零项智能视图误落筛选空态、`empty-inbox` 无 CTA、清空选区未注销 `LayerStack`) |
| **F2** | **同步范围添加、拖拽闭环与侧栏滚动保位** | 加回同步范围写合法 Zotero Key 且失败可回滚；拖拽文案/语义/计数/Undo 一致；树滚动零跳顶 | `[ ]` | **GAP-BASE-05** (`main.ts:6133-6179` 写入展示路径而非 Key、无回滚且可能覆写后端范围)；**GAP-BASE-12** (`paperforge-base-view.ts:3510,3599` 文案说「移入」实为复制、`3434` 报总输入数非 `res.added` 且无 Undo、取消拖拽未收起自动展开侧栏、`1767` `onunload` 漏清 `_dragExpandTimer`)；**GAP-BASE-13** (`4713-4734` 未取消旧 rAF 致快速重绘或布局归零覆写 `_projectsScrollTop = 0`) |
| **F3** | **表格列预算、540px 极窄与虚拟滚动闭环** | 0 文件夹不强插 `projects` 列；540px 零溢出且虚拟滚动兼容变高行 | `[ ]` | 540px `scrollWidth <= clientWidth` 已达标 `✅` (`b6cc5188`)；**GAP-BASE-14** (`1919-1929` 0 文件夹仍强插 114px `projects` 列；`6470-6477` vs `styles.css:27916` 540px 变高行与定高虚拟滚动冲突，且紧凑副标题漏项目/超范围徽标) |
| **F4** | **卡片视图、FilterBar、选择坞交互对齐** | 卡片/表格能力与键位对等；筛选重置清弹窗；选择坞搜索不被勾选清空 | `[ ]` | **GAP-BASE-15** (卡片缺分组/排序/全选/虚拟化与网格上下键；`uikit/filter-bar.ts:302` 点选丢焦点、Reset 留 `pickerOpen` 与 `LayerStack` 泄漏；选择坞 Move 弹窗勾选清搜索框，且 `f.count` 含孤儿与侧栏子树数打架) |
| **F5** | **删除文件夹强确认与 L3 词表** | 删除确认列出影响子目录与篇数、不删笔记/PDF；统一「项目文件树」词表 | `✅` | `paperforge-base-view.ts:3134-3279` |
| **F6** | **双树键盘无障碍骨架** | `role="tree"` / `treeitem` / 方向键 / `F2` / `Delete` | `✅` | `paperforge-base-view.ts:4221-4328, 4557-4650` |
| **F7** | **横向兄弟与矩阵对齐** | 全仓清扫后同步 `docs/DESIGN-AUDIT-MATRIX.md` | `[ ]` | 待上述 15 项 GAP 修复后统一收口 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 持续更新）

### 4.1 L1 机器下限（Automated Floor）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检 | `python3 -I scripts/preflight.py` | `✅` | 基线 `9/9 passed` |
| Rust 核心测试（含待补 `org_ops` / `sync_ops` / `journal_metrics` / `query_ops` 回归） | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待补 Sync 取消、孤儿清理、PF-INBOX 嵌套子分类、EasyScholar `local_only` 切换与只读不抢写锁测试 |
| 插件 Vitest（含待补离线态可达、卡片热更新、移出最后项目、树滚动保位回归） | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[ ]` | 基线 `103/103`；待补上述回归用例 |
| 真实 Chromium Base 混沌套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 基线 `4/4 passed`；待补离线横幅、卡片热更新与 540px 大库虚拟滚动断言 |

### 4.2 L2 真实 Chromium 像素与体感上限

| 核验场景 | 证据标识 | 人工核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| Base 表格 `1440 / 1060 / 540px` + 卡片视图（Dark + Light） | `audit_b10_base_1440_dark`, `audit_b10_base_1060_dark`, `audit2_base_540_narrow`, `audit2_base_light_cards_dock` | 1440/1060/540px 列预算与零溢出已验绿；待补离线态、正向空态与 540px 副标题项目胶囊截图 | `[ ]` |

### 4.3 真机待确认项（Beta 通道验证清单）
- 在真实 Windows + 600+ 篇 Zotero 真实库下：滚轮向下滚动项目树点选深层文件夹确认零跳顶；拖拽多篇进项目并点撤回；断掉 Daemon 确认弹出诚实离线重试条而非空库提示；Zotero 移走一篇出同步子分类后测试「加回同步范围」端到端闭环。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 全量源码审计 | 以新闭环规范反向审计 PaperForge Hub × 项目树 × Zotero 同步 × PF-INBOX | 定位 15 项真实开环缺陷（`GAP-BASE-01`～`GAP-BASE-15`，首要 P0 包括离线空态被吞异常完全不可达、移出最后项目留幽灵胶囊、卡片模式被隐藏 `tbody` 截胡永不热更新、Sync 无法取消、`base-snapshot` 双开 Zotero+抢 10s 排他锁、`addZoteroCollectionToSyncScope` 写错路径而非 Key） | 已登记为本 Spec 阻断项，作为下一轮修复闭环清单 | `pending-closure` |
