---
spec_id: PF-20261229-fs-fetch-webvpn-closed-loop
title: "文献抓取（Fetch）× 校园网 WebVPN 登录墙、模糊校对与单篇重试闭环"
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
  - PF-20261229-fs-ocr-embed-status-convergence
contracts:
  - "PBC-FETCH-WEBVPN"
  - "PBC-FETCH-RECOVERY"
---

# [FS] 文献抓取（Fetch）× 校园网 WebVPN 登录墙、模糊校对与单篇重试闭环 需求与闭环设计文档

> **文档角色**：PaperForge 文献抓取（单篇/批量/补抓缺 PDF）、模糊标题校对、WebVPN/出版商人工 Chrome 解锁与项目自动归档的权威活体需求文档。
> 本版基于 `b6cc5188` 生产源码逐行对账编写：外环已冻结为完整闭环设计，中环如实记录 16 项真实源码审计发现（`GAP-FETCH-01` ～ `GAP-FETCH-16`），用于按优先级逐项清零。

---

## 一、背景、产品目标与边界（Stage 0）

### 1.1 端到端用户故事与痛点
- **研究者原话 / 历史真机卡点**：
  1. 粘贴的论文标题不可能和原文一字不差，直接抓取失败，必须先模糊检索并列出候选供研究者校对。
  2. 校园网 WebVPN 登录按钮点了状态不自动刷新；遇到出版商反爬或登录墙时没有「打开 Chrome 解锁」入口、没有单篇重试、出错只能干瞪眼。
  3. Base 列表右键/胶囊点「补抓 PDF」、批量补抓、Companion 补抓和悬浮球抓取抽屉四处逻辑各自为政，出现“有的支持 Chrome、有的不支持、有的归档丢失、有的成功了列表不刷新”。
  4. 抓完后明明选了项目文件夹，结果进了收件箱；或者 Zotero 离线时抓下来的 PDF 没有兜底存档。
- **端到端闭环体验目标**：
  - 全系统所有抓取入口共享**唯一后端语义与统一成功/失败/登录墙分类器**；遇登录墙可一键打开 Chrome 解锁并自动续抓（且绝不阻塞 Daemon 主 RPC 线程）；支持多篇进度、单篇重试、真实取消、Zotero 离线本地兜底、项目文件夹稳定归档，且 WebVPN/Chrome 状态在设置页与悬浮球实时双向同步。

### 1.2 范围、非目标与架构影响
- **In Scope**：
  - 后端（`crates/paperforge-daemon/src/`）：`main.rs`（`native.fetch.*` 调度）、`kernel_router.rs`、`tool_bridges.rs`（`FetchBridge`）、`sync_ops.rs`、`org_ops.rs`。
  - 前端（`paperforge/plugin/src/`）：`views/floating-orb.ts`、`views/paperforge-base-view.ts`、`views/dashboard.ts`、`views/paper-interactions.ts`、`settings-v21-layout.ts`、`client/paperforge-client.ts`、`main.ts`、`styles.css`。
- **Non-Goals**：不在本仓重写独立伴随仓 `paperforge-fetch` 的站点解析器；本 Spec 聚焦 PaperForge Daemon 桥接层与 Obsidian 插件闭环交互。
- **是否需要同步新增 ADR**：`[x] 否`

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 冻结）

### 2.1 端到端面包板与时序流（End-to-End Breadboarding）

```mermaid
sequenceDiagram
    participant U as 研究者 (Orb / Base / Companion / Settings)
    participant P as Obsidian 插件
    participant D as Rust Daemon (Deferred Worker)
    participant F as paperforge-fetch / Chrome / Zotero
    U->>P: 输入 DOI/PMID/标题 或 点击「补抓原文 PDF」
    alt 非直达标识符（模糊标题）
        P->>D: native.fetch.search (Deferred)
        D->>F: 联邦多源检索
        F-->>P: 候选列表 (Listbox + 键盘上下/Enter 校对)
        U->>P: 选中目标文献
    end
    P->>D: native.fetch.run (Deferred, 带 target_zotero_key / org_folder_id / interactive)
    D->>F: 尝试抓取 PDF 并挂载 Zotero（离线则本地存档 fetched-pdfs/<key>.pdf）
    alt 命中登录墙 / WebVPN 过期 / 反爬验证
        F-->>P: 返回 WEBVPN_EXPIRED / NEEDS_LOGIN + manual_url
        U->>P: 点击「打开 Chrome 解锁」
        P->>D: native.fetch.unlock (必须 Deferred，严禁阻塞主线程!)
        D->>F: 打开真实 Chrome 等待用户完成验证
        F-->>P: unlocked=true -> 自动单篇重试 + 同步刷新 Settings/Orb 状态
    else 抓取成功
        D-->>P: 返回 resolved_zotero_key / local_pdf_path / assigned_folder_id
        P->>D: sync + org.assign (保留用户所选项目文件夹)
        P-->>U: Base / Companion / Orb 同步更新并展示「打开 PDF」按钮
    end
```

- **入口统一原则**：
  - 所有单篇补抓入口（Base 右键 / 状态胶囊 / 卡片按钮 / SidePeek / Companion）都必须携带 `targetZoteroKey`（用于原地挂接与 Zotero 离线兜底存档），且与 Orb 抽屉共用同一成功判定与登录墙解锁体验。
  - 所有可能阻塞超过 50ms 的伴随命令（`run`、`search`、`unlock(wait:true)`、`schools`、`diagnostics`、`configure` 冷加载）必须运行在 **Deferred 工作线程**，并支持真实进程取消与超时回收。

### 2.2 前后端唯一共享状态机（Single Source of Truth Statechart）

| 队列项规范状态 | 含义与判定条件 | 中文 UI 显示（L3 ≤14 字） | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `searching` | 排队中或模糊检索候选中 | `排队中` / `检索候选…` | 取消 | `downloading` / `failed` |
| `downloading` | `native.fetch.run` 执行中 | `抓取中…` | 取消（终止子进程） | `done` / `needs_login` / `failed` |
| `needs_login` | 命中 `WEBVPN_EXPIRED` / `NEEDS_LOGIN` / `BLOCKED_BY_HOST` / `CAPTCHA_REQUIRED` | `需要登录验证` / `校园网已过期` | 打开 Chrome 解锁、单篇重试 | `unlocking` → `downloading` |
| `unlocking` | `native.fetch.unlock` 等待人工 Chrome 完成 | `等待 Chrome 登录…` | 取消等待 | `downloading` / `needs_login` |
| `done` | PDF 下载并成功入库，或 Zotero 离线已本地归档 | `已入库` / `已暂存本地` | 打开 PDF / 打开本地 PDF | `done` |
| `failed` | 确无全文、超时、无权限、引擎缺失或用户取消 | 按真实错误码分治显示（含可展开诊断） | 单篇重试、重新检索、打开设置 | `downloading` / `searching` |

### 2.3 跨端 IPC / RPC 协议与错误码契约（冻结区）

| RPC 路由（均注册于 `tests/ipc_route_manifest.json:96-103`） | 调度模型要求 | 核心参数 Schema | 核心响应 Schema | 注册状态 |
| :--- | :--- | :--- | :--- | :-: |
| `native.fetch.status` | `Immediate`（零 spawn） | `{}` | `{ available, program, chrome_session_ready }` | `✅` |
| `native.fetch.run` | `Deferred` + 可取消/超时 | `{ vault, query, target_zotero_key?, org_folder_id?, zotero_collection?, auto_sync?, browser?, interactive?, ensure_pdf? }` | `{ query, resolved_zotero_key, zotero_status, zotero_offline, local_pdf_archived, local_pdf_path, assigned_folder_id, fetch }` | `✅` |
| `native.fetch.search` | `Deferred` + 可取消/超时 | `{ query, limit?, sources?, oa_only?, year_from?, year_to? }` | `{ count, hits[], source_stats, elapsed_ms }` | `✅` |
| `native.fetch.unlock` | **必须改为 `Deferred`** | `{ url?, doi?, channel?, wait?, timeout_secs? }` | `{ launched, completed, unlocked?, exit_code?, error? }` | `✅` |
| `native.fetch.schools` | `Deferred` | `{ refresh?, query? }` | `{ schools[], total, cached }` | `✅` |
| `native.fetch.diagnostics` | `Deferred` | `{}` | `{ available, school_id, webvpn_valid, webvpn_expired, chrome_ready, proxy_url, configured_keys }` | `✅` |
| `native.fetch.configure` | `Deferred`（或零 spawn `Immediate`） | `{ school_id?, webvpn_base?, network_proxy?, *_api_key? }` | `{ updated_keys[], configured_keys }` | `✅` |
| `native.fetch.login` | `Immediate`（非阻塞 spawn + 300ms 探活） | `{ kind: "webvpn" \| "publisher", url?, publisher? }` | `{ launched, kind, pid?, error? }` | `✅` |

- **错误码 → 前端 ERP 三段式文案映射表（严禁把 RPC 错误吞成 `null`）**：

| 后端 `ErrorCode` / `status` | 真实根因 | 前端呈现方式 | L3 人类可读文案 | 可执行恢复按钮（Action CTA） |
| :--- | :--- | :--- | :--- | :--- |
| `FETCH_UNAVAILABLE` | `paperforge-fetch` 未安装或路径失效 | 抽屉横幅 + 行内错误 | 文献抓取组件未安装 | 前往设置安装 |
| `WEBVPN_EXPIRED` | 校园网会话过期 | 顶栏优先横幅 + 行内按钮 | 校园网会话已过期，需重新登录 | 打开 Chrome 登录 |
| `NEEDS_LOGIN` / `BLOCKED_BY_HOST` / `CAPTCHA_REQUIRED` | 出版商需登录或人机验证 | 顶栏优先横幅 + 行内按钮 | 该出版商需要浏览器验证 | 打开 Chrome 解锁 |
| `NOT_FOUND` / `NO_PDF` | 未匹配到开放/机构全文 | 行内失败 + 折叠详情 | 未找到可下载全文，可换关键词检索 | 重新检索 / 重试 |
| `RATE_LIMITED` / `TIMEOUT` / `NETWORK_ERROR` | 限流、502/503 或网络超时 | 行内失败 + 批量重试 | 源站限流或连接超时，请稍后重试 | 单篇重试 / 重试失败项 |
| `VALIDATION_ERROR` / `FETCH_SPAWN_FAILED` | 参数无效或进程启动失败 | 行内错误 + 折叠诊断 | 抓取启动失败（展开查看原因） | 查看详情 / 打开设置 |

### 2.4 跨表面单一真源一致性矩阵（Cross-Surface Sync）

| 触发动作 | Settings Fetch 页 | Floating Orb 抽屉 | Base 表格 / 卡片 | Companion 侧栏 |
| :--- | :--- | :--- | :--- | :--- |
| WebVPN 登录完成（任意端） | 实时更新绿灯（且不触发重复自循环轮询） | 实时更新徽章 | 不适用 | 不适用 |
| Chrome 出版商解锁完成 | 同步刷新诊断状态 | 同步刷新并自动续抓该篇 | 续抓成功后自动刷新行 | 续抓成功后刷新 |
| 代理 / 出版商 API Key 保存 | 失效缓存并重测刷新状态胶囊 | 接收广播同步刷新 | 不适用 | 不适用 |
| 任意端单篇/批量抓取成功 | 不适用 | 更新行态并回填 `resolvedKey` 展示「打开 PDF」 | 立即调用 `refreshBaseSnapshot` 切出 `no_pdf` | 立即重绘论文卡与缺失雷达 |

### 2.5 数据迁移、升级兼容与三轴预算
- **配置持久化**：`~/.paperforge-fetch/config.env` 原子写入，升级插件绝不覆盖用户学校、WebVPN 与出版商 Key。
- **三轴预算**：
  - 存储：Zotero 离线暂存仅放验证过 `%PDF-` 头的有效文件，同步入库后可安全清理。
  - 内存：单篇流式下载，不在插件主进程缓存 PDF 字节。
  - 耗时：WebVPN 登录轮询单源节流（3s 一次、最多 180s、绝不 3× 自放大）；解锁等待绝不阻塞 Daemon 其余 RPC。
- **横向兄弟影响清单**：`floating-orb.ts`（Fetch 抽屉）、`paperforge-base-view.ts`（`_triggerFetchPdfForRow` + `_fillMissingPdfs`）、`dashboard.ts`（Companion 缺 PDF 卡）、`settings-v21-layout.ts`（Fetch 设置页）、`paperforge-client.ts`（`unwrapNativeRpcObject`）。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 源码审计对账）

> 以下为 `b6cc5188` 真实源码逐行对账结果；所有 `[ ]` 均为已定位到精确行号的真实开环缺陷。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **非阻塞并发调度** | `unlock(wait:true)` 与 `configure` 绝不阻塞 Daemon 主 RPC 线程 | `[ ]` | **GAP-FETCH-01** (`main.rs:1039-1042` `native.fetch.unlock` 走 `Immediate` 同步执行 180–300s `cmd.output()` 卡死整个 Daemon；`main.rs:1084-1087` `configure` 冷缓存也会同步 spawn `schools`) |
| **B2** | **子进程取消、超时与参数保真** | Stop/取消可真实终止 `paperforge-fetch` 子进程；尊重语言设置；搜索源与文案一致 | `[ ]` | **GAP-FETCH-05** (`tool_bridges.rs:2720,3015,3712,3866` 无超时/无取消句柄，点 Stop 后后台孤儿进程继续跑)；**GAP-FETCH-11b** (`tool_bridges.rs:3671` 宣传 6 源但默认仅传 3 源)；**GAP-FETCH-12** (`tool_bridges.rs:2707,3861` 硬编码 `PAPERFORGE_WIDGET_LANG=zh`) |
| **B3** | **RPC 错误透传 & 诚实状态探针** | 客户端保留真实错误码与原因；`status` 不在 Cookie 过期时误报 Chrome 就绪 | `[ ]` | **GAP-FETCH-04** (`paperforge-client.ts:813-836` `unwrapNativeRpcObject` 把所有失败 RPC 静默吞为 `null`)；**GAP-FETCH-16** (`tool_bridges.rs:2011-2029` 仅凭目录存在返回 `chrome_session_ready: true`) |
| **B4** | **Zotero 离线兜底与原地挂接** | `target_zotero_key` 存在时离线写入 `fetched-pdfs/<key>.pdf` 并原地挂接 | `✅` | `tool_bridges.rs:2771-2792`, `sync_ops.rs:1040-1067`（但前端单篇入口漏传该字段，见 F1） |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **项目归档、单篇 `targetZoteroKey` 与回填** | 冷启动不丢项目文件夹；单篇补抓传 `targetZoteroKey`；入库后回填 `resolvedKey` 展示「打开 PDF」 | `[ ]` | **GAP-FETCH-02** (`floating-orb.ts:3704,3440` `sel.value ?? _fetchSelectedOrgFolderId` 因空串 `""` 失效导致冷启动静默丢项目)；**GAP-FETCH-03** (`paperforge-base-view.ts:2058-2095` 单篇补抓未传 `targetZoteroKey` 破坏离线归档且误放 `pf-inbox`)；**GAP-FETCH-09** (`main.ts:6383-6440` 同步后未回填 `item.resolvedKey` 且 `assigned_folder_id` 文案为死代码) |
| **F2** | **跨表面统一成功判定与实时同步** | 无轮询 3× 自放大；Companion/Settings/Orb 四端同步且共享分类器与登录墙解锁 | `[ ]` | **GAP-FETCH-06** (`settings-v21-layout.ts:4018-4029,4449-4463` 轮询每次广播致自身+Orb 触发 3× / 6 子进程)；**GAP-FETCH-07** (`dashboard.ts:6030-6053` Companion 补抓成功后未重绘卡片也未刷 Base)；**GAP-FETCH-08** (`paperforge-base-view.ts:4967-4976` 漏 `SAVED/FETCHED/CACHED/COMPLETED/WRITTEN`、无登录墙解锁、空查询静默跳过)；**GAP-FETCH-10** (Chrome 解锁/代理/出版商 Key 保存未广播状态) |
| **F3** | **队列计数与批量 >20 篇完整性** | 单篇重试进度不错乱；超过 20 篇仍可见且可取消 | `[ ]` | **GAP-FETCH-11** (`floating-orb.ts:3443` 单篇重试显示旧批次 `3 / 3`；`3720-3721` 队列截断 20 条导致第 21+ 篇不可见也无法被 Stop 标记取消) |
| **F4** | **防御式 CSS 与窄宽适配** | WebVPN 错误/空闲徽章有完整样式；抽屉操作行可折行不裁切 | `[ ]` | **GAP-FETCH-13** (`styles.css:25915-25931,20783-20787` 缺 `.is-error`/`.is-idle` 与 error dot 样式)；**GAP-FETCH-14** (`styles.css:21747,21821,28225,28263` 缺 `flex-wrap` 与 `min-width: 0` 致窄宽裁切) |
| **F5** | **无障碍与弹窗清理** | 模糊候选输入配完整 `combobox` ARIA；动态状态加 `aria-live`；关闭彻底清类 | `[ ]` | **GAP-FETCH-15** (`floating-orb.ts:2540-2559` 缺 `role="combobox"`/`aria-controls`/`aria-activedescendant`；缺 `aria-live="polite"`；`1905-1911` `closePopover` 漏清 `pf-orb-fetch-popover`) |
| **F6** | **模糊检索候选列表与单篇/批量重试骨架** | 非标识符触发候选校对、支持单篇与批量失败重试 | `✅` | `floating-orb.ts:470-478, 2926-3086, 3156-3172, 3555-3591` |
| **F7** | **横向兄弟与矩阵对齐** | 4 个抓取入口与 Settings 全拉齐并同步 `DESIGN-AUDIT-MATRIX.md` | `[ ]` | 待上述 16 项 GAP 修复后统一收口 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 持续更新）

### 4.1 L1 机器下限（Automated Floor）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检 | `python3 -I scripts/preflight.py` | `✅` | 基线 `9/9 passed` |
| IPC 路由全覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `✅` | 8 条 `native.fetch.*` 路由 100% 注册 |
| Rust 核心测试（含待补 `unlock` 并发非阻塞 & 取消测试） | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待补 `native.fetch.unlock` Deferred 并发压测与取消清理单测 |
| 插件 Vitest（含待补冷启动项目归档、单篇 `targetZoteroKey`、统一分类器、防轮询放大测试） | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `[ ]` | 基线 `103/103`；待补上述回归用例 |
| 真实 Chromium UI 混沌套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待补 Fetch 抽屉窄宽与错误/登录墙徽章零裁切断言 |

### 4.2 L2 真实 Chromium 像素与全链路体感上限

| 核验场景 | 证据标识 | 人工核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| Orb Fetch 抽屉（宽/窄 × Dark/Light × `needs_login` + 模糊候选 + 折叠诊断） | 待修复后实截 | 待核验错误徽章配色、操作行不裁切、下拉选项目不坍缩 | `[ ]` |
| Settings Fetch 页（WebVPN 未登录 / 过期 / 已登录 + 代理保存刷新） | 待修复后实截 | 待核验状态胶囊切换与零自放大轮询 | `[ ]` |

### 4.3 真机待确认项（Beta 通道验证清单）
- 在真实 Windows + 校园网 WebVPN 环境下：从 Base 单篇 `no_pdf` 触发抓取 → 遇登录墙点「打开 Chrome 解锁」→ 验证解锁期间点击 Base/Settings 无卡死 → 验证自动续抓入库并归入指定项目、出现「打开 PDF」按钮。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 全量源码审计 | 以新闭环规范反向审计 Fetch × WebVPN 全链路 | 定位 16 项真实开环缺陷（`GAP-FETCH-01`～`GAP-FETCH-16`，首要 P0 包括 `unlock` 阻塞整个 Daemon 主线程、冷启动 `??` 丢项目文件夹、单篇补抓漏 `targetZoteroKey`、RPC 错误被吞 `null`、Settings 3× 轮询自放大、无进程取消） | 已登记为本 Spec 阻断项，作为下一轮修复闭环清单 | `pending-closure` |
