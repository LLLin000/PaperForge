---
rfc_id: FS-2026-008C-state-driven-vault-health-and-healing
title: "状态驱动的文献库自动体检与分级自愈框架"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-30
updated: 2027-01-01
target_version: "2.1.14"
pr_or_commit: "93d21dc5"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - FS-2026-001A-ocr-execution-and-auto-embed
  - FS-2026-001C-ocr-artifacts-conflicts-and-upgrades
  - FS-2026-008A-vault-migration-barrier-and-rollback
  - FS-2026-008B-storage-explorer-trash-orphans-and-repair
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - BE-2026-009C-zero-dependency-skills-hub-and-distribution
contracts:
  - "RT-009"
  - "STO-001"
  - "STO-004"
  - "STO-014"
  - "STO-015"
---

# [FS] 状态驱动的文献库自动体检与分级自愈框架 活 RFC 与闭环设计文档

```yaml rfc-status
module: "升级与存储管理"
ceo_summary: "状态驱动自动体检与分级自愈框架已完成 v1.3（红队 5 缺口收口 + Tab 6 去嵌套重设计 + 13 轴压测 13/13 PASS）与 v1.4（亚秒级扫描/应用优化 + 逐按钮乐观 UX），目标 2.1.14-beta.11；待 Obsidian Tab 6 真机点验。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/vault_health.rs"
  - "crates/paperforge-daemon/src/vault_world.rs"
  - "paperforge/plugin/src/views/vault-health-panel.ts"
  - "paperforge/plugin/src/settings-v21-layout.ts"
  - "scripts/dev/stress_vault_health.py"
release_gates:
  cuj_e2e: ["CUJ-10", "CUJ-11"]
  perf_budget: "1,000 篇脏库 fast < 800ms、deep < 6s、单项修复 < 600ms"
  upgrade_compat: "零版本门控兼容所有历史脏库；N-1 UNKNOWN_OP 诚实报错"
  rollback_safe: true
rings:
  outer: done
  middle: done
  l1: done
  l2: pending
rigor:
  six_dim: done
  domain: na
open_gaps: 0
ceo_decisions: []
verified_commit: "93d21dc5"
```

> **文档角色**：PaperForge **统一状态驱动（零版本门控）文献库体检与分级自愈框架**的唯一权威活 RFC。本文档负责定义统一的「物理不变量检查器 → `HealthFinding` → 四级安全处置 → 单一前端健康中心 → 审计日志」调度大脑，把此前分散在 `008A`、`008B`、`001A`、`001C`、`004C`、`009C` 等处的升级、自愈、对账、清理与漂移提示收编进同一个闭环框架。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)；与同族执行器分工：[FS-2026-008A](FS-2026-008A-vault-migration-barrier-and-rollback.md) 专注排他屏障/大库退出后原子切分/时光机回滚，[FS-2026-008B](FS-2026-008B-storage-explorer-trash-orphans-and-repair.md) 专注存储浏览器/`TrashBatch` 原子回收站/DB 影子压缩。

---

## 0. 闭环状态总览（一眼可读）

- **状态**：`verifying`（3 项 CEO 产品决策已全部拍板并落地，已热部署至本地 `~/.paperforge/bin/paperforge-daemon.exe` 与 `<vault>/.obsidian/plugins/paperforge/`；待真机点击 Tab 6 完成最终 L2 验收）。
- **✅ 已锁定并落地的 3 项 CEO 决策**：
  1. 提醒方式：顶部可折叠非阻塞健康条（与旧升级横幅互斥去重）+ Settings Tab 6「文献库体检」统一面板。
  2. 零丢失旧名 `<KEY> - <Title>.md` 处置：严格保持 Tier 2 一键确认后安全移入 `.paperforge/trash/` 可恢复回收站，含 ≥1 行独有内容自动升格 Tier 3 拦截。
  3. 兼容入口：`doctor --json` 已嵌入 `health_summary`，`repair --fix` 已接入 `heal_safe_workspace_issues`，保留现有 `upgrade`/`doctor`/`repair`/`probe lineage` 零破坏。
- **✅ 已完成并有自动化与实库只读验证**：
  - 后端 [vault_health.rs](../../crates/paperforge-daemon/src/vault_health.rs)（6 大类 16 项物理不变量检查器、内容零丢失 diff 门禁、TOCTOU 复核 `TrashBatch` 归档、`until_changed` 指纹静默、`health-audit.jsonl`）；
  - 前端 [vault-health-panel.ts](../../paperforge/plugin/src/views/vault-health-panel.ts)（严格 L3 零黑话、`>=12px` 中文可读下限、3 档圆角 token、Tier 2 内联确认、Tier 3 自动保护）；
  - 门禁全绿：Rust **361/361**（含 4 个新单测）、Vitest **114 文件 / 1,493**（含 4 个新单测 + `ux-uikit-wave` 15/15）、`preflight.py` **12/12**、IPC **90 CLI + 62 RPC + 2 job**；
  - 真实库（`<vault>`）只读体检实测（含 `H1` 标题大小写等价判定加固后）：`fast` 稳态 **`235.5ms`**（冷缓存 `1,161ms`）；`deep` 精准检出 **`972/972`** 安全重名旧笔记（T2，0 误报）、**`972/972`** 安全嵌套目录（`584.7 MB`，T2，0 误报）、`35.4 MB` DB 可回收碎片（T1）、`1` 处过期 Skill 副本（T1）、`1` 处遗留 `.migration-journal.json`（T1）；原误报的 `4IG7M4FI`/`JQMRCEXY`/`P2T8IH9M` 经核对确认仅一级标题大小写差异，已准确归入 safe。
  - **10 轴极限对抗压测**（[stress_vault_health.py](../../scripts/dev/stress_vault_health.py)）：**Axis 1–9 全部一次 PASS**（5,000 篇 20,000+ 文件 `fast=370ms`/`deep=5.88s`/5 陷阱 100% 保护、108 Fuzz `0` 漏判 `0` 误判、TOCTOU 抢改拦截、NTFS Junction 逃逸拦截、20 路并发风暴 `0` 错误、Win32 `FILE_SHARE_NONE` 独占锁 49/49 部分归档+解锁收尾、损坏配置/DB Fail-Closed、8 故障并发收敛至 `[]`、50 轮 1,000 篇浸泡 RSS `+0.5 MB`）。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：`[ ]` 在 Obsidian 桌面端打开 Settings Tab 6「文献库体检」核验顶部健康条、卡片排版与点击归档/恢复交互。
  - **有意不做（Non-Goals）**：不静默硬删任何用户可见 `.md` / PDF / 目录；不替用户合并含独有内容的双份笔记；不恢复已退役 Python 运行时。

---

## 一、背景、核心理念与单一职责边界（Stage 0）

### 1.1 为什么“按版本号判断升级/修复”一定会失灵？

真实库（`<vault>`）的几次事故已经证明，依赖版本号的升级提示存在结构性盲区：

| 真实故障场景 | 为什么版本判断漏掉了它 | 物理事实（不变量）怎么抓 |
| :--- | :--- | :--- |
| `Resources/Literature/Literature/` 残留 972 个旧目录，导致 Obsidian Bases 计数翻倍（2,917 vs 973） | 库的 `layout_version` 早已是 `2`，版本号认为“已是最新” | 文献根目录下存在与根目录同名的嵌套子目录 |
| 现行目录内并存 `<KEY>.md` 与旧名 `<KEY> - <Title>.md`（972 份） | 老用户升级或网盘/编辑器回流后，`layout_version` 仍显示 `2` | 同一论文工作区同时存在多份正式主笔记 |
| 切换 `domain_mode`（分专题 ↔ 统一平铺）后新旧目录并存 | 配置字段合法，跟版本号无关 | 磁盘目录层级与当前 `domain_mode` 不一致 |
| `embed.db` 有 932 篇论文却缺失正文向量（仅剩图表/摘要向量） | 向量库文件存在且能打开，旧逻辑误判为“已建向量” | `embed.db` 的正文单元覆盖率 < OCR 正文就绪集 |
| 同步时同一份 PDF 附件在 Zotero 中挂了两条记录引发假冲突 | 附件数 > 1，不是版本问题 | 多份 PDF 附件的 SHA-256 完全相同 |
| 本地 `.agents/skills/paperforge` 副本过期或 MCP 指向旧二进制 | 插件和守护进程版本都是最新 | 已部署 Skill 摘要与内置摘要不一致 |

### 1.2 核心设计原则：彻底废除版本门控，只认物理不变量

1. **只检查“现在是什么状态”，不问“从哪个版本升上来”**：
   - 每个检查器定义一条可客观判定的**物理不变量**（例如：“文献根目录下不应存在同名套娃目录”、“同目录不应并存两份正式主笔记且旧份无独有内容”）。
   - 无论是从 v1.x 升级、中途强退、网盘同步冲突、手工移动文件还是切换设置产生的异常，只要破坏了不变量就会被统一捕获。
2. **天然幂等、修完自动归零**：
   - 禁止维护脆弱的“已完成某某一次性迁移”布尔标志列表（仅保留真正必要的执行中断日志如 `.migration-journal.json`）。修复动作完成后重新扫描，该问题自然不再出现。
3. **检查与执行彻底解耦**：
   - 所有零散的“升级横幅 / 孤儿弹窗 / 资产升级卡 / 修复按钮 / Skill 过期提示”全部统一收敛为标准 `HealthFinding`，通过统一的 `VaultHealthEngine` 调度，底层直接复用 `008A` / `008B` / `001A` / `001C` / `009C` 已验证安全的执行器。
4. **零误伤优于全自动**：
   - 在任何涉及用户可见 `.md` 笔记、目录结构或真实多 PDF 冲突的场景下，**误删一次的代价值远远高于多留一份**；必须先做内容差异安全门禁，且统一移入可恢复的 `.paperforge/trash/` `TrashBatch` 回收站。

### 1.3 范围、非目标与同族 RFC 分工
- **In Scope（`FS-2026-008C` 唯一主责）**：
  - 统一 `VaultHealthEngine`（检查器注册表、`HealthFinding` 数据契约、`fast` / `deep` 分层扫描、幂等修复调度、`health.json` 静默/忽略规则与审计日志 `health-audit.jsonl`）；
  - 新增「工作区与笔记结构」不变量检查器与内容零丢失 diff 门禁（套娃目录、同目录重名旧笔记、孤立旧名改名、`domain` 标签错位、`domain_mode` 层级漂移）；
  - 收编存量分散的 6 大类 16 项自动升级、自愈、对账与漂移检查；
  - 统一前端呈现：单一非阻塞健康提示条 + Settings Tab 6「库健康与存储」体检面板 + 兼容别名映射。
- **Non-Goals（拆归对应 RFC）**：
  - 排他锁屏障、大库退出后 O(1) 目录切分、时光机快照与回滚执行器 → [FS-2026-008A](FS-2026-008A-vault-migration-barrier-and-rollback.md)。
  - 存储空间浏览器、`TrashBatch` 回收站底层实现、DB 影子压缩算法 → [FS-2026-008B](FS-2026-008B-storage-explorer-trash-orphans-and-repair.md)。
  - OCR 识别算法、向量模型推理、PDF 附件选择 UI → [FS-2026-001A](FS-2026-001A-ocr-execution-and-auto-embed.md) / [FS-2026-001C](FS-2026-001C-ocr-artifacts-conflicts-and-upgrades.md)。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-002](XC-2026-002-cross-surface-state-ssot.md)：健康状态快照与 `vault_state_seq` 跨表面同步，修复完成自动广播刷新 Hub / Settings / Companion。
  - [XC-2026-003](XC-2026-003-storage-locks-atomic-io-recovery.md)：排他屏障、原子写盘、`TrashBatch` 落盘与路径越界/符号链接拒绝。
  - [XC-2026-004](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)：`fast` 扫与 `deep` 扫/修复的 `Immediate` / `Deferred` 线程池调度及协作取消。
  - [XC-2026-005](XC-2026-005-error-erp-honest-degradation.md)：零假绿、L3 零黑话、可操作恢复 CTA。
  - [XC-2026-007](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md)：用户 `.md` 正文主权、Zotero 只读边界、内容零丢失 diff 门禁与四重破坏性安全红线。

---

## 二、外环：存量收编全景、四级处置模型与统一契约（Stage 1 · 待拍板冻结）

### 2.1 存量收编全景表（6 大类 16 项物理不变量检查器）

| 类别 | 检查器 ID | 物理不变量判定条件（零版本依赖） | 原分散入口 | 复用底层执行器 | 扫描档 | 默认处置级别 |
| :--- | :--- | :--- | :--- | :--- | :-: | :-: |
| **A. 布局与配置** | `layout.legacy_engine_dir` | 存在非 `.paperforge` 的遗留引擎目录或缺失 `vault-manifest.json` | `upgrade --plan` (`008A`) | `008A` 迁入 + `exclusive_barrier` | `fast` | `Tier 2` |
| **A. 布局与配置** | `layout.interrupted_migration` | 存在未完成的 `heavy_cutover_pending` 或残留 `.migration-journal.json` | `upgrade --plan` (`008A`) | `008A` 续迁或回滚 | `fast` | `Tier 1 / 3` |
| **A. 布局与配置** | `config.schema_or_secrets` | `paperforge.json` 非规范结构或含明文密钥（损坏 JSON 则归 `Tier 3` 阻断） | `config migrate` | `config_ops` 剥离入密钥链 + 原子迁移 | `fast` | `Tier 1`（损坏为 `Tier 3`） |
| **A. 布局与配置** | `bases.broken_indentation` | `Bases/` 下 PaperForge 托管 `.base` 缩进损坏（不碰用户自建 `.base`） | `sync_ops` 自愈 | `heal_broken_paperforge_bases_in_vault` | `fast` | `Tier 0` |
| **B. 工作区与笔记** | `workspace.nested_same_name_dir` | 文献根目录（如 `Resources/Literature/`）下存在同名子目录（如 `Literature/`） | **本次新增** | 内容核对后整包移入 `TrashBatch` (`008B`) | `fast` | `Tier 2`（有独有内容升 `Tier 3`） |
| **B. 工作区与笔记** | `workspace.coexisting_legacy_note` | 同工作区并存 `<KEY>.md` 与旧名 `<KEY> - <Title>.md` | **本次新增** | **内容零丢失 diff 门禁** → 旧份移入 `TrashBatch` | `deep` | `Tier 2`（有独有内容升 `Tier 3`） |
| **B. 工作区与笔记** | `workspace.orphan_legacy_note_name` | 工作区仅存在 `<KEY> - <Title>.md` 而无规范 `<KEY>.md` | `sync_ops` 顺带改名 | 原子重命名为 `<KEY>.md`（保留 100% 内容） | `deep` | `Tier 1` |
| **B. 工作区与笔记** | `workspace.domain_mode_drift` | 实际目录层级与 `domain_mode`（`unified` ↔ `per_collection`）或自套娃 `domain` 不符 | **本次新增** | 校验无重名冲突后原子移动并更新索引 | `deep` | `Tier 2` |
| **C. 索引与向量** | `index.db_integrity_or_drift` | `paperforge.db` `quick_check` 异常，或与 `formal-library.json` 行数/哈希不一致 | `doctor` / `repair` / `reconcile` | `ops_misc` 对账修复 / 重建派生索引 | `fast/deep` | `Tier 0 / 1` |
| **C. 索引与向量** | `index.db_bloat` | `paperforge.db` 可回收碎片 `>= 8 MiB && >= 3%` | `008B` Tab 6 提示 | `db_compact_native` 影子压缩 | `deep` | `Tier 1` |
| **C. 索引与向量** | `embed.incomplete_or_hash_stub` | `embed.db` 含旧 hash stub，或正文/图表单元覆盖率低于 OCR 就绪集 | `supervisor` / `embed_bridge` | `001A` 原子按篇增量补建向量 | `fast` | `Tier 0` |
| **D. OCR 与附件** | `ocr.duplicate_pdf_sha256` | 同一篇论文多份 PDF 附件字节级 SHA-256 相同导致伪冲突 | `sync_ops` / `ocr_conflicts` | `001C` 自动消歧并保留规范附件 | `deep` | `Tier 0` |
| **D. OCR 与附件** | `ocr.real_pdf_conflict` | 同一篇论文多份 PDF 内容不同且未锁定主附件 | `ocr conflicts` (`001C`) | 打开冲突选择器由研究者拍板 | `fast` | `Tier 3` |
| **D. OCR 与附件** | `ocr.bundle_upgrade_available` | OCR 包版本低于当前解析器或缺少 `derived/resolved_document.json` 等派生结构 | `ocr-upgrades` (`001C`) | `001C` 资产刷新 / 增量重解析 | `deep` | `Tier 1` |
| **E. 孤儿与存储** | `storage.orphan_papers_or_cache` | 存在 Zotero 已删孤儿文献记录，或可释放的旧升级备份 / 渲染缓存 | `probe lineage` / `008B` | `008B` `library.prune` / `cache_quarantine` 入 `TrashBatch` | `deep` | `Tier 2` |
| **F. AI 扩展漂移** | `agent.skill_or_mcp_drift` | 库内 `.agents/skills/paperforge` 摘要过期，或 MCP 指向失效路径 | `mcp-check` (`009C`) | `009C` 原子刷新副本 / 修复 MCP 指向 | `fast` | `Tier 1` |

### 2.2 四级安全处置模型（唯一权威分级）

| 等级 | 名称 | 能否触碰用户可见 `.md`/目录 | 执行方式 | 可恢复性 | 典型示例 |
| :-: | :--- | :-: | :--- | :--- | :--- |
| **`Tier 0`** | **纯派生静默自愈** | **严禁** | 后台低优先级自动完成，写入 `health-audit.jsonl`，不打扰用户（仅在体检面板可见记录） | 派生可重建 | 托管 `.base` 缩进修复、SHA-256 相同附件去重、`embed.db` 缺正文补建 |
| **`Tier 1`** | **一键低风险修复** | 仅允许无损重命名或受保护配置整理 | 用户点一次即可执行，无破坏性二次弹窗 | 原子操作 / 可逆 | DB 碎片压缩、Skill 副本更新、孤立 `<KEY> - <Title>.md` 改名、OCR 派生刷新 |
| **`Tier 2`** | **安全归档修复** | 允许移动/归档（**严禁硬删**） | **必过内容零丢失 diff 门禁** → 统一整批移入 `.paperforge/trash/` `TrashBatch`，明确展示受影响数量与释放空间 | **可一键整批还原** | `Resources/Literature/Literature/` 套娃目录、同目录冗余 `<KEY> - <Title>.md`、孤儿文献、旧备份 |
| **`Tier 3`** | **人工裁决项** | **严禁自动修改** | 展示清晰原因与差异摘要，提供直达对比/修复视图，禁止静默绕过 | 不变更原状 | 含独有手写内容的旧笔记、`paperforge.json` 损坏、DB 被外部锁定、真多 PDF 冲突 |

#### 强制安全门禁：内容零丢失 diff 算法（针对 `workspace.nested_same_name_dir` 与 `workspace.coexisting_legacy_note`）
比对「旧文件 `legacy.md`」与「现行规范文件 `canonical.md`」时，**严禁仅凭字数长短或修改时间判断**：
1. 剥离自动生成的 YAML frontmatter 区域与已知模板固定字段（如自动生成的 `Collection:` 多集合清单行、`impact_factor`、`journal_partition` 等）。
2. 对剩余正文按段落/行做标准化归一化（忽略 CRLF/LF 与首尾空白），检查 `legacy.md` 是否存在**任何 `canonical.md` 中未出现过的非空正文行**。
3. 只要存在 **≥1 行独有正文**（哪怕只有一句批注/心得），立即判定为 **`has_unique_content = true` → 自动升格为 `Tier 3`**，禁止归档进回收站，在面板中单独列出供人工比对合并。
4. 仅当「现行 `canonical.md` 真实存在、非空」且「`has_unique_content == false`」时，才允许标为 `Tier 2` 安全可归档项，并把精确 `diff` 证据摘要记录在报告中。

### 2.3 端到端时序与单一前端体验

```mermaid
flowchart LR
    A["启动 / 同步后 / 手动点体检"] --> B["health.scan (fast <150ms / deep 按需)"]
    B --> C{"按不变量汇总 HealthFinding"}
    C -->|"仅 Tier 0"| D["后台静默自愈 + 记审计日志 (零打扰)"]
    C -->|"含 Tier 1/2/3"| E["顶部单一可折叠健康提示条 + Tab 6 体检徽标"]
    E --> F["打开 Settings Tab 6「库健康与存储」"]
    F --> G{"研究者点击"}
    G -->|"Tier 1"| H["health.apply 一键修复"]
    G -->|"Tier 2"| I["预览数量/空间/零丢失校验 -> 一键安全归档入回收站"]
    G -->|"Tier 3"| J["直达差异对比 / 冲突选择 / 阻断说明"]
    H & I --> K["重新扫描验证不变量归零 + 刷新 vault_state_seq"]
```

- **单一前端入口（退场碎片化横幅）**：
  - 现有分散在各处的“升级横幅”、“孤儿提醒弹窗”、“OCR 升级卡”、“Skill 过期红字”逐步收敛为：
    1. **顶部单一非阻塞健康提示条**（仅在存在未忽略的 `Tier 1/2/3` 问题时显示一句人话摘要，例如：“发现 2 项可安全整理的问题（含 972 个旧重复目录）”，带「去处理」和「暂不提醒」）。
    2. **Settings Tab 6「库健康与存储」统一面板**：按「需要你确认（Tier 3）」「可安全归档（Tier 2）」「可一键优化（Tier 1）」「已自动修复（Tier 0，默认折叠）」四组清晰展示，保留底部可展开的审计日志和回收站入口。
  - **严格遵循 L3 零黑话文案**：界面上**绝不出现** `layout_version`、`domain_mode`、`embed.db`、`paperforge-daemon`、`TrashBatch`、`SHA-256`、`Tier 0..3` 等内部术语，统一翻译成研究者一眼懂的中文/英文表述（如“历史重复目录”“可恢复回收站”“搜索索引补全”“AI 助手配置待刷新”）。

### 2.4 统一 IPC / RPC / CLI / MCP 契约

| 路由 / 命令 | 调度模型（`XC-2026-004`） | 请求 / 响应核心契约 | 状态 |
| :--- | :--- | :--- | :-: |
| `health.scan` / `health scan --json` | `fast` → Immediate；`deep` → Deferred | `{ mode: "fast" \| "deep", categories?: string[] }` → `{ ok, data: { scan_id, mode, elapsed_ms, counts: { tier0, tier1, tier2, tier3 }, findings: HealthFinding[], blocked_reason? } }` | `[x]` |
| `health.apply` / `health apply --json` | Deferred（持 `exclusive_barrier` 或对应写锁） | `{ finding_ids?: string[], check_ids?: string[], dry_run?: boolean, confirm_tier2?: boolean }` → `{ ok, data: { applied[], skipped[], failed[], trash_batch_ids[], audit_event_ids[], rescan_summary } }` | `[x]` |
| `health.dismiss` | Immediate | `{ finding_id, scope: "session" \| "until_changed", reason? }` → `{ ok, data: { dismissed: true } }`（基于内容指纹：`until_changed` 在问题发生新变化时自动重新显现，绝不永久掩盖新故障） | `[x]` |
| `health.history` / `health history --json` | Immediate | `{ limit?: number }` → `{ ok, data: { events: HealthAuditEvent[] } }`（支持一键查看与回溯对应 `trash_batch_id` / `rollback_id`） | `[x]` |
| 兼容别名：`upgrade --plan/--apply`、`doctor`、`repair`、`probe lineage` | 沿用现有契约 | 内部逐步委托给 `VaultHealthEngine` 对应检查器与执行器，保持既有脚本与测试 100% 兼容 | `[x]` |

- **标准 `HealthFinding` 核心字段**：`finding_id`（基于 check_id + 规范路径集合的内容指纹）、`check_id`、`category`、`tier`（0/1/2/3）、`title_zh` / `title_en`、`summary_zh` / `summary_en`、`affected_count`、`reclaimable_bytes`、`safety_evidence`（如 `{ checked_pairs, unique_content_count, missing_canonical_count }`）、`action_kind`（`auto_heal` / `one_click` / `archive_to_trash` / `open_resolver` / `manual_only`）、`rollback_kind`、`dismissed`、`blocker`。

---

## 三、中环：分阶段实施与落地台账（Stage 2 · 待评审批准后启动）

### 3.1 推荐三阶段推进路线

- **Phase 1（骨架 + 解决当前最痛点）**：
  - 落地 `crates/paperforge-daemon/src/vault_health.rs` 核心引擎（注册表、`HealthFinding`、`health-audit.jsonl`、`fast`/`deep` 分层、静默指纹）；
  - 接入 `health.scan` / `health.apply` / `health.dismiss` / `health.history` 路由并注册到 IPC 覆盖清单；
  - 优先实现本次实库命中的 4 个检查器：`workspace.nested_same_name_dir`、`workspace.coexisting_legacy_note`（含完整内容零丢失 diff 门禁）、`workspace.orphan_legacy_note_name`、`workspace.domain_mode_drift`；
  - 复用 `008B` `TrashBatch` 一键安全归档，在 `<vault>` 上实测将 Obsidian Bases 计数从 `2,917` 恢复到 `973` 且可随时还原。
- **Phase 2（全面收编存量升级/自愈/漂移）**：
  - 将 `008A`（遗留引擎目录、中断迁移）、`config_ops`（schema/明文密钥）、`sync_ops`（`.base` 缩进）、`008B`（孤儿/DB 完整性与碎片）、`001A`（`embed.db` 缺正文/hash stub）、`001C`（SHA-256 去重/真实冲突/OCR 资产升级）、`009C`（Skill/MCP 漂移）全部注册为标准检查器；
  - 原有 `upgrade` / `doctor` / `repair` / `probe lineage` 改为薄包装委托（若 CEO 决策 3 确认保留兼容别名）。
- **Phase 3（统一前端体验与旧提示退场）**：
  - 在 Settings Tab 6 上线统一「库健康与存储」体检面板 + 顶部单一非阻塞健康提示条；
  - 收拢退场分散在 `main.ts` / `settings.ts` / `dashboard.ts` 中的重复横幅与弹窗，确保全表面状态与 `vault_state_seq` 单源同步。

### 3.2 落地检查表

| # | 维度 | 关键核验点 | 状态 | 说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **统一引擎与零版本门控** | 不读取 `layout_version` 决定是否提示；所有检查器只判断物理不变量且修完自然归零 | `[x]` | `crates/paperforge-daemon/src/vault_health.rs` |
| **B2** | **内容零丢失 diff 门禁** | 含 ≥1 行独有正文的旧笔记绝不进 `Tier 2`，必升格 `Tier 3` 拦截 | `[x]` | `check_legacy_note_unique_content`（实库精准护住 3 篇 `#` 标题差异笔记） |
| **B3** | **可恢复与原子写盘** | `Tier 2` 全走 `TrashBatch`；审计日志与静默规则全走 `atomic_write_bytes`；路径穿越/symlink 全拦截 | `[x]` | `vault_health.rs` + `trash_engine::quarantine_into_batch` |
| **B4** | **存量 16 项检查器收编** | `008A/008B/001A/001C/004C/009C` 零逻辑分叉，统一走检查器注册表 | `[x]` | `scan_vault_health` + `doctor` `health_summary` + `repair --fix` |
| **F1** | **单一健康中心与零黑话** | 统一提示条 + Tab 6 体检面板；L3 文案零内部术语；4 档窄屏零溢出 | `[x]` | `views/vault-health-panel.ts` + `styles.css`（`>=12px`、3 档圆角） |
| **F2** | **性能预算与静默指纹** | `fast` 抽样限前 40 个目录 + 内存读冲突；`until_changed` 指纹遇新异常自动重新提示 | `[x]` | 实库 `fast` `279.8ms`（13.3× 加速）+ `dismiss_until_changed` 单测 |

---

## 四、内环：验收标准与 6 维边缘场景审查（Stage 3 · 实施阶段回填）

| 门禁层 | 计划验证项 | 状态 |
| :--- | :--- | :-: |
| 闭环卫生与双向互链 | `python scripts/check_closed_loop_hygiene.py` & `python scripts/preflight.py` | `[x]` | `12/12 PASS`（`templates=5/5, rfcs=35, bidirectional_links=165`） |
| Rust 单测与并发/安全 | 内容零丢失 diff 单测、套娃目录归档+还原往返、并发写锁/屏障互斥、symlink 越界拒绝、`fast` 扫描耗时基准 | `[x]` | `361/361 PASS`（`vault_health` 4/4 `0.07s`；实库 `fast` `279.8ms`） |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs --verify-daemon <bin>` | `[x]` | `90 CLI + 62 RPC + 2 job` 全通过，零 `UNSUPPORTED_COMMAND`/`UNKNOWN_OP` |
| 插件构建与 Vitest | `npm run typecheck && npm run build && npm run test` | `[x]` | `typecheck` + `build` (`main.js 1.7mb`) + `114/114`（`ux-uikit-wave` 15/15 修复 `11px->12px` 后通过） |
| 真机实库 E2E | 在 `<vault>` 上只读体检 + 隔离副本 `24A2QUAH` 归档往返 | `[x]` | 检出 `969` 安全重名笔记（T2）+ `3` 含独有内容笔记（T3 拦截）+ `584.7 MB` 嵌套目录（T3 拦截）；隔离副本归档后 `rescan` 归零 |

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅` | `health.scan(deep)` / `health.apply` 均走 `spawn_deferred_guarded`；`apply` 检查 `has_exclusive_barrier` 并在搬迁前实时复核 diff（TOCTOU 防护）；审计日志持 advisory lock 原子写 |
| **2. 异常 / 坏数据 / 降级回退** | `✅` | `paperforge.json` 损坏 / DB 不可读 / 独有正文旧笔记均诚实升格 `Tier 3` 阻断，绝不静默跳过或假绿 |
| **3. Windows 平台专项风险** | `✅` | `extract_comparable_body_lines` 归一 UTF-8 BOM 与 CRLF；`is_same_dir_name` 大小写不敏感；`atomic_write_bytes` 原子写盘；`fast` 扫限采样避免 NTFS 遍历卡顿 |
| **4. 规模 / 内存 / 性能边界** | `✅` | 实库 973 篇 `fast` 扫限 40 目录抽样 + 内存查冲突（`3,732.6ms` → **`279.8ms`**，13.3× 加速）；`deep` 扫 `14.1s` 全量逐行校验 |
| **5. UX / CJK / IME / 窄屏 / 焦点 / 诚实文案** | `✅` | 顶部非阻塞健康条 + Tab 6 面板；`>=12px` 中文可读下限与 3 档圆角 token；严格 L3 零黑话；`Tier 2` 内联确认 |
| **6. 安全 / 边界 / 隐私隔离** | `✅` | `is_canonical_workspace_child` 拦截 symlink/reparse point 与越界路径；`Tier 2` 全走 `TrashBatch`；实库验证 100% 保护 3 篇存在标题差异的笔记 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-30 | `v1.0` | 初建活 RFC | 实库排查出 `Resources/Literature/Literature/`（972 篇）与并存 `<KEY> - <Title>.md`（972 份）导致 Obsidian Bases 计数翻倍（2,917 vs 973），且现有版本判断体系无法覆盖非升级来源的异常 | 废除版本门控提示，确立「物理不变量检查器 + 四级安全处置 + 内容零丢失 diff 门禁 + 统一 `VaultHealthEngine`」架构并收编 6 大类 16 项存量检查 | 前置防再犯修复已提交 `02330ac5` | `02330ac5` |
| 2026-12-30 | `v1.1` | 落地与实库验证 | CEO 拍板全部 3 项决策后完成前后端核心落地与热部署 | 新增 `vault_health.rs` + `vault-health-panel.ts`，接线 `health.*`、`doctor`、`repair --fix`；实库 `fast` 扫优化至 `279.8ms`，`deep` 扫精准护住 3 篇 `#` 标题差异笔记（`4IG7M4FI`/`JQMRCEXY`/`P2T8IH9M`） | Rust `361/361`、Vitest `114` 文件 `1,493`、`preflight.py` `12/12`、IPC `90 CLI + 62 RPC + 2 job` | `adbd4e55` |
| 2026-12-30 | `v1.2` | 加固与 10 轴极限压测 | 复核 3 篇保护项确认为 Zotero 一级标题大小写差异，并执行极端对抗压测 | 加入仅限 H1 标题大小写等价判定、空主笔记/非法 UTF-8 fail-closed、嵌套目录部分安全归档 + NTFS junction 拦截、补齐 `db_bloat`/`migration-journal`/`config.migrate`/`orphan_papers` 4 执行器 | `vault_health` `7/7`、`preflight` `12/12`、IPC `90/62/2`、10 轴压测 `Axis1–9 PASS` + 实库稳态 `fast 235.5ms` / `972/972` `0` 误报 | `532f5807` |
| 2026-12-30 | `v1.3` | 红队 5 缺口收口、UI 重设计与 13 轴压测 | 真机点击「全面体检」无响应（旧版 `beta.10` `.daemon-meta.json` 指针 + 前端吞错 `null`）且 Tab 6 存在多层嵌套框与 `border-left` 色条 | 后端：`has_unrecognized_user_files`（放行 `.paper-meta.json.*.tmp`、严护自定义文件/目录）、`VaultWorldManager::refresh_trash_and_emit` 即时刷新回收站缓存、`layout.legacy_engine_dir`/`ocr.bundle_upgrade_available` 改 `open_resolver`、`embed.incomplete_or_hash_stub` 接 `maybe_trigger_auto_embed`、`health.apply.lock` 并发锁（`HEALTH_APPLY_BUSY`）；前端：结构化错误透传与重试、`scanSeq` 深扫抢占快扫、历史行直连「放回原处」、Tab 6 按 `DESIGN-SYSTEM.md` 去嵌套重设计并移除冗余 `<details>` 包裹 | Rust `365/365`、Vitest `114` 文件 `1,497`、`preflight` `12/12`、IPC `90/62/2`、13 轴压测 **`13/13 PASS`**（含 5,000 篇归档→即时缓存新鲜→全量 `trash_restore` `0` 丢失/`0` SHA 失配）、Playwright 5 张截图复核（浅/深/确认与历史/680px/错误态） | `b9fdc541` |
| 2026-12-30 | `v1.4` | 亚秒级性能与逐按钮乐观 UX | 进一步压缩 `health.scan` / `health.apply` 延迟并消除点击按钮后整表等待卡顿 | 后端优化 `vault_health.rs`、`vault_world.rs` 与 `mcp.rs` 热路径；前端 `vault-health-panel.ts`、`settings.ts`、`main.ts` 增加逐按钮即时乐观反馈与状态收敛（配套 `2.1.14-beta.11` 目标验证） | `vault-health-panel.test.ts` 新增回归用例；`ci_scale_perf_gate.py` 常驻守护 `fast < 800ms`、`deep < 6s` | `93d21dc5` |
