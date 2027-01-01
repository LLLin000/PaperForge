# PaperForge 活 RFC 总台账与跨切面契约中心（Living RFCs Registry）

<!-- AUTO-SUMMARY:START -->
> **自动同步台账快照（由 `scripts/check_cuj_and_drift.py --sync-readme` 生成，禁手改）**：共 **`35`** 份活 RFC（`XC` **`8`** + `FE/BE/FS` **`27`**）· `release_gates` **`35/35`** · `open_gaps` **`0`** · 核心用户旅程 **`12/12`**（**`42`** 条实存锚点） · frontmatter 状态：`verifying=35` · 发布阶段 `stage`：`ci_green=35`
<!-- AUTO-SUMMARY:END -->

> **`rfc-status` 结构化状态卡（`home` `standards v1.0.3`）**：本目录 **`35/35`** 份活 RFC 均已接入由 Agent 实时维护的 ```` ```yaml rfc-status ```` 状态卡——当前 **`35` 份全部已就绪（待 L2 真机验）**、**`0` 份待补 `SCH-001`–`SCH-005` 学术保真深审**（`0` 份缺卡、`0` 处代码漂移；已完成 Pilot `SCH-002`/`003` + Batch 1 `SCH-001` 4 份 + Batch 2 `SCH-002`/`005` 3 份 + Batch 3 `SCH-004`/`005` 5 份）。
>
> **Loop 2 源码级 6 维盲区深审与全量修复总览**：本目录 `35/35` 活 RFC（8 份 `XC-` 跨切面契约 + 27 份 `FE/BE/FS` 原子功能 RFC · `226/226` PBC 契约 100% 覆盖）均已完成 Loop 2 源码级 6 维盲区深审，发现的全部 **38 项（5 P0 / 31 P1 / 2 P2）真实代码/安全/Windows/门禁盲区已 100% 修复并单测闭环**；`FS-2026-008C`（状态驱动自动体检与分级自愈统一框架）已完成 **`v1.3`（红队 5 缺口收口 + Tab 6 去嵌套重设计 + 13 轴压测 `13/13 PASS`）与 `v1.4`（亚秒级扫描/应用优化 + 逐按钮乐观 UX）**，当前为 `verifying`（`stage: ci_green`，目标 `2.1.14-beta.11`）。
>
> 本目录（`docs/rfcs/`）受 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md) 与 `scripts/check_closed_loop_hygiene.py` 自动化门禁约束（强制校验元数据、状态闸门、`## 0. 闭环状态总览`、`6 维边缘场景与盲区审查清单` 与 `related_rfcs` **严格双向互链**）。

---

## 1. 三条不可违反的 RFC 拆分红线

凡在写/审活 RFC 过程中发现以下任一情况，**严禁硬塞进单一功能文档或在两份 RFC 里各自重复定义**，必须立刻拆成独立文件并在关联文档 `related_rfcs` 中**双向互链**：

1. **跨 ≥2 个产品域/表面的共享机制** → 拆为 `docs/rfcs/XC-2026-NNN-<slug>.md`（如全局 `LayerStack` Esc 退栈、跨表面单一真源总线、并发锁与原子 IO、Daemon 调度与取消、错误 ERP 降级）。
2. **两份 RFC 对同一状态/手势/数据存在控制权冲突** → 拆为独立 `XC-2026-NNN-<slug>.md` 仲裁契约（如双模阅读器视口手势 vs 批注撤销栈；用户 `.md` 笔记主权 vs Zotero 只读与升级/回收站边界）。
3. **组件族内某单个子组件状态机极其复杂、拥有独立成熟度周期** → 从族中升格拆为带后缀字母的独立原子文件（如 `FE-2026-003A / 003B / 003C`、`FS-2026-005A / 005B / 005C`）。

---

## 2. 模板选型速查（5 套独立维护）

| 模板文件 | 类型 | 命名规范 | 适用场景 |
| :--- | :---: | :--- | :--- |
| [templates/xc-contract.md](templates/xc-contract.md) | `xc` | `XC-YYYY-NNN-<slug>.md` | 跨 ≥2 域共享机制或控制权仲裁契约（T3） |
| [templates/frontend-rfc.md](templates/frontend-rfc.md) | `frontend` | `FE-YYYY-NNN[A-Z]-<slug>.md` | 纯前端原子视图 / 子组件 / 交互引擎（T2） |
| [templates/backend-rfc.md](templates/backend-rfc.md) | `backend` | `BE-YYYY-NNN[A-Z]-<slug>.md` | 纯后端 Rust 模块 / MCP / Skills / 传输协议（T2） |
| [templates/fullstack-rfc.md](templates/fullstack-rfc.md) | `fullstack` | `FS-YYYY-NNN[A-Z]-<slug>.md` | 前后端融合原子功能（T3） |
| [templates/hotfix-card.md](templates/hotfix-card.md) | `hotfix` | `HF-YYYY-NNN-<slug>.md` | T1 缺陷 1 页 4 步 PDCA 闭环修复卡 |

---

## 3. 表 A：跨切面共享机制与控制权仲裁契约（8 份 `XC-`）

| RFC ID | 类型 | 当前状态 | 已闭环与本轮修复盲区（Loop 2 100% 修复） | 剩余待真机项 / 边界 | 文档链接 |
| :--- | :---: | :---: | :--- | :--- | :--- |
| `XC-2026-001-layerstack-focus-lightbox` | 共享机制 | `verifying` | 5 档 `LayerStack`/IME/灯箱已闭环；**Loop 2 修复 4 P1**：`ContextMenu` Esc 防冒泡、`installModalA11y` 传 `element`、Base 删除弹窗层级/焦点陷阱/`onunload` 清理、两套灯箱断图占位与 `SidePeek` 宿主归焦 | Win Obsidian 中文 IME 组合态与嵌套原生弹窗单步 Esc 真机抽检 | [查看](XC-2026-001-layerstack-focus-lightbox.md) |
| `XC-2026-002-cross-surface-state-ssot` | 共享机制 | `verifying` | `vault_state_seq`/6 态词表/防回环/缓存指纹与草稿保护已闭环；**Loop 2 修复 2 P1**：`clear_quarantine` 补 `bump_vault_state_seq`、全量 `sync` 删文献并入 `changed_keys` | Win Obsidian 多窗格联动与 Living Memory 内联草稿保活真机验 | [查看](XC-2026-002-cross-surface-state-ssot.md) |
| `XC-2026-003-storage-locks-atomic-io-recovery` | 共享机制 | `verifying` | 锁序/RAII 屏障/Sidecar 容错/影子压缩已闭环；**Loop 2 修复全仓弱原子**：`trash_engine.rs`/`org_ops.rs` 全切 `platform::atomic_write_bytes`、`mcp.rs` 目录替换重试 + 坏 JSON Fail-Closed、`saveSettings` 串行队列 | 真机 `ci_real_e2e.py` 升级/回滚/孤儿回收/断电恢复演练 | [查看](XC-2026-003-storage-locks-atomic-io-recovery.md) |
| `XC-2026-004-daemon-dispatch-cancel-lifecycle` | 共享机制 | `verifying` | 6-worker `Deferred` 池/看门狗/并发取消/热替换排干已闭环；**Loop 2 修复 4 P0/P1**：`native.embed.*`/`sdk.ocr.*`/`native.fetch.login` 迁 `Deferred`、`reconstruct_ops.rs` 15s 超时托管、`taskkill` `windowsHide: true`、`was_active` 去重终态 + `ack.coalesced` | 三平台 `SIGKILL`/强退 3s 零孤儿、慢请求并发 `ping` P99 `<50ms` 压测 | [查看](XC-2026-004-daemon-dispatch-cancel-lifecycle.md) |
| `XC-2026-005-error-erp-honest-degradation` | 共享机制 | `verifying` | 禁假绿探针/诚实降级/5+4 空态/0 黑话已闭环；**Loop 2 修复 2 P1**：`ui-reaction-registry` 激活密钥恢复 CTA + `stage="save"` 分流、`settings.ts` 接入 `getLastNativeDaemonError()` | 真机 live WebVPN 失效、三平台锁 Keychain 与外部 MCP ERP 复核 | [查看](XC-2026-005-error-erp-honest-degradation.md) |
| `XC-2026-006-reader-viewport-vs-annotations-arbitration` | 控制权仲裁 | `verifying` | 双模手势守卫/保真防重入撤销栈/旁注栏避让已闭环；**Loop 2 修复 2 P1**：重构 `_commitSelection` 快照 `_mountSeq`/`_paperKey` 防跨篇串写、译文 `_dc` 增 `MAX_CACHED_DOCS=4` LRU 淘汰 | Win Electron 三模快切 + 划词批注 + `Ctrl+Z` 连续撤销手感验 | [查看](XC-2026-006-reader-viewport-vs-annotations-arbitration.md) |
| `XC-2026-007-human-sovereign-notes-and-zotero-boundary` | 控制权仲裁 | `verifying` | D-2/D-3 正文主权/Zotero 只读/`PF-INBOX` 四重写删红线已闭环；**Loop 2 修复全消费方 2 P0 + 3 P1**：`trash_move` NTFS/symlink/`embed.db`、`org_ops.rs` 原子 `.md` 落盘、`note set-flag` BOM/错误上抛、`rollback` 防越界/脑裂、未建 `ws_dir` 校验 | 合成 v1.5 老库 Win 实机 `plan→apply→heal→rollback` 与 BOM 笔记 E2E | [查看](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md) |
| `XC-2026-008-uikit-primitives-theme-and-vault-store` | 共享基础设施 | `verifying` | UIKit 原语/63 SVG/`VaultStateStore`/零裸 Modal/画廊剥离/CSS 卫生已闭环；**Loop 2 修复 3 P1**：`ToastQueue` 优先淘汰非持久通知、`ContextMenu` Esc 防冒泡、`installModalA11y` `element` + `SidePeek` 宿主归焦 | Win Obsidian Popout 窗口/4 预设主题/3 档密度/生产包无画廊命令验 | [查看](XC-2026-008-uikit-primitives-theme-and-vault-store.md) |

---

## 4. 表 B：全系统原子功能活 RFC 台账（27 份 `FE / BE / FS` · 35 份总计 · 226/226 PBC 契约 100% 覆盖）

| RFC ID | 产品域 | 类型 | 级别 | 当前状态 | 已闭环与本轮修复盲区（Loop 2 100% 修复） | 剩余待真机项 / 边界 | 文档链接 |
| :--- | :--- | :---: | :---: | :---: | :--- | :--- | :--- |
| `FS-2026-001A-ocr-execution-and-auto-embed` | 001 OCR 与向量 | `fullstack` | `T3` | `verifying` | OCR→DB→自动建向量单源收敛已闭环；**Loop 2 修复 3 P1**：`was_active` 根除取消超宽限重复终态、`node-transport` 放行 `ack.coalesced`、OCR stderr 256 KiB 有界排空 | Win 3 篇混合文献批量索引 + 中途取消实机验（不改 `ocr-rs` 算法） | [查看](FS-2026-001A-ocr-execution-and-auto-embed.md) |
| `FS-2026-001B-five-surface-status-and-activity-queue` | 001 OCR 与向量 | `fullstack` | `T3` | `verifying` | `brief.rs` 统一派生与五表面 6 态词表/队列真进度已闭环；**Loop 2 修复 1 P1**：`build_agent_brief` 全库循环改 `check_pdf_sha256 = false` 消除大库冷缓存阻塞 | Win 批量索引/取消/重启后五表面终态 100% 一致与窄窗双语抽检 | [查看](FS-2026-001B-five-surface-status-and-activity-queue.md) |
| `FS-2026-001C-ocr-artifacts-conflicts-and-upgrades` | 001 OCR 与向量 | `fullstack` | `T3` | `verifying` | 规范产物解析/多 PDF 冲突锁/SDK 桥接/v0.2.2 升级卡已闭环；**Loop 2 修复 3 P1**：`clear_quarantine` 写锁+`state_seq`、`SdkBridge` 探 `~/.paperforge/bin/` + `sdk.ocr.*` 迁 `Deferred`、`pdf_pages_fast` 64 MiB + `key` 穿越校验 | Win 多 PDF 附件（正文+SI）锁定切换与 v0.2.2 资产升级卡实机验 | [查看](FS-2026-001C-ocr-artifacts-conflicts-and-upgrades.md) |
| `FS-2026-002A-fetch-fuzzy-search-queue-and-filing` | 002 文献抓取 | `fullstack` | `T3` | `verifying` | 6 源模糊检索/队列归档/RPC 错透传/离线 `%PDF-` 暂存已闭环；**Loop 2 修复 2 P1 + 1 P2**：`handle_search` 补 `--`、Orb `try/finally` + 交叠批次累加、`run_command_with_timeout` 有界管道 | Win Base 补抓归入项目、Zotero 离线暂存挂载与 >20 篇队列重试/取消验 | [查看](FS-2026-002A-fetch-fuzzy-search-queue-and-filing.md) |
| `FS-2026-002B-webvpn-chrome-unlock-and-status-sync` | 002 文献抓取 | `fullstack` | `T3` | `verifying` | WebVPN/Chrome 解锁/诚实会话探针/防回环同步已闭环；**Loop 2 修复 1 P1**：`native.fetch.login` 迁入 `spawn_deferred_guarded` 消除 300ms 同步阻塞 | Win 真实高校校园网 WebVPN 登录墙 Chrome 解锁与自动续抓演练 | [查看](FS-2026-002B-webvpn-chrome-unlock-and-status-sync.md) |
| `FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar` | 003 阅读器族 | `frontend` | `T2` | `verifying` | 视口缩放守卫/40px 单行顶栏/高倍瓦片 LRU/暗色护图/灯箱已闭环；**Loop 2 修复 1 P2**：`pdf_render_ops.rs` `max_edge_px == 0` 强制封顶 `HARD_MAX_EDGE_PX = 8192` | Win 物理滚轮 + 精密触控板 + HiDPI 快切 5 篇与三主题切换抽检 | [查看](FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar.md) |
| `FE-2026-003B-live-translation-overlay-and-side-by-side` | 003 阅读器族 | `frontend` | `T2` | `verifying` | 并排 RAF+120ms 回声锁/右栏独立锚点/`setScale`/重试胶囊已闭环；**Loop 2 修复 1 P1**：`_dc` 增 `MAX_CACHED_DOCS = 4` LRU 淘汰（`doc.destroy?.()` + 清 `_trImgRects`） | Win 双栏快速双向滚动零抖动、右栏捏合缩放与重译失败保旧缓存验 | [查看](FE-2026-003B-live-translation-overlay-and-side-by-side.md) |
| `FE-2026-003C-reconstruct-reflowable-reader` | 003 阅读器族 | `frontend` | `T2` | `verifying` | 暖复用 iframe/快捷键转发/ERP 报错/三套灯箱优先级已闭环；**Loop 2 修复 3 P1**：`_commitSelection` 跨篇竞态守卫、Win `\` 归一与危险协议拦截、Reconstruct/Companion 灯箱断图占位与双语 `alt` | Win 快切 5 篇进入重构视图零旧高亮残影、原生弹窗叠加单步 Esc 验 | [查看](FE-2026-003C-reconstruct-reflowable-reader.md) |
| `BE-2026-003D-reconstruct-and-trans-daemon-bridges` | 003 阅读器族 | `backend` | `T2` | `verifying` | 三源路由/`native.reconstruct.*` & `native.trans.*` 8 路由全闭环；**Loop 2 修复 1 P0 + 2 P1**：`reconstruct_ops.rs` 15s 超时托管、`tool_bridges.rs` `CREATE_NO_WINDOW` + 有界管道、`ingest_html/xml` 图片协议净化 | Win/macOS 配合 `paperforge-trans v0.4.4` 三源切换重构与无黑框实测 | [查看](BE-2026-003D-reconstruct-and-trans-daemon-bridges.md) |
| `FE-2026-004A-paperforge-hub-table-cards-and-trees` | 004 Hub 与整理 | `frontend` | `T2` | `verifying` | 2,000+ 篇虚拟滚动/卡片双模/双树滚动保位/5 类空态已闭环；**Loop 2 修复 2 P1**：抽 `focus-trap.ts` 修复 Base 8 处 `LayerStack` 注册/焦点陷阱/`onunload` 清理、`SidePeek` 宿主归焦 | Win 600+ 篇真实库树滚动零跳顶、多选拖拽撤回、离线重试条实机验 | [查看](FE-2026-004A-paperforge-hub-table-cards-and-trees.md) |
| `FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm` | 004 Hub 与整理 | `fullstack` | `T3` | `verifying` | SQLite `org_*` 0 向量真源/只读不抢锁/`PF-INBOX` 6 态机已闭环；**Loop 2 修复 1 P0**：删除 `org_ops.rs` 非原子写盘，全 3 处（含 `.md` 投影）统一委托 `platform::atomic_write_bytes` | Win 600+ 篇实库顶层 `pf-inbox` 升级与并发打开 `.md` 执行 `org.assign` 验 | [查看](FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm.md) |
| `BE-2026-004C-zotero-readonly-sync-and-easyscholar` | 004 Hub 与整理 | `backend` | `T2` | `verifying` | Zotero 只读在线备份/协作取消与 EasyScholar 4 层防封已闭环；**Loop 2 修复 2 P1**：`inmem_miss_network` 升 7d TTL `HashMap`、全量同步删文献并入 `changed_keys` | Win 600+ 篇 Zotero 活跃 WAL 并发写同步取消与弱网 EasyScholar 抽检 | [查看](BE-2026-004C-zotero-readonly-sync-and-easyscholar.md) |
| `FS-2026-005A-settings-v21-tabs-and-config-mirror` | 005 设置与运行时 | `fullstack` | `T3` | `verifying` | 6 Tabs/Schema v2/窄窗容器查询/冷启动禁假绿已闭环；**Loop 2 修复 2 P1**：剥离历史明文密钥 + `vector_db_api_key` 置空 + `_saveSettingsChain` 串行队列、密钥 CTA 激活 | 桌面 ~640px 6 Tabs 双主题与自定义非 `.obsidian` `configDir` 真机复核 | [查看](FS-2026-005A-settings-v21-tabs-and-config-mirror.md) |
| `FE-2026-005B-express-onboarding-and-welcome` | 005 设置与运行时 | `frontend` | `T2` | `verifying` | 欢迎授权与向导主链路已闭环；**Loop 2 修复 2 P1**：显式 `proxyUrl` 绕过 `fetchBuffer` + 透出 `getLastNativeDaemonError()`、老用户重进向导不自闭/清草稿 + `WelcomeModal` 接 `LayerStack` | Win 断直连填代理重试拉取守护进程、老用户重开向导与窄窗双主题验 | [查看](FE-2026-005B-express-onboarding-and-welcome.md) |
| `FS-2026-005C-credentials-keyring-and-companion-updater` | 005 设置与运行时 | `fullstack` | `T3` | `verifying` | 跨平台密钥链/零假绿探针/4 伴随安全升级已闭环；**Loop 2 修复 3 P1**：下载模块级单飞锁、`proxyUrl` 绕过 `fetchBuffer` + 透诊断、密钥 CTA 与测试密钥隔离 | 三平台 Keychain 锁屏/重启保活、Win 运行中 `.exe` 热替换（Win32 2560B 平台边界） | [查看](FS-2026-005C-credentials-keyring-and-companion-updater.md) |
| `FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter` | 006 检索与研读 | `fullstack` | `T3` | `verifying` | 混合检索/图表过滤/云端注入/协作取消已闭环；**Loop 2 修复 1 P1 + 1 P2**：`native.embed.search` 迁 `Deferred` + 槽位取消 + 完整过滤降级、`cancel_retrieve` 返真实计数 | 1,000+ 篇实库切换本地 ONNX / 云端 / 断网诚实徽标与延迟实测 | [查看](FS-2026-006A-hybrid-search-fts5-onnx-and-evidence-filter.md) |
| `FS-2026-006B-spotlight-quick-switcher-and-citations` | 006 检索与研读 | `fullstack` | `T3` | `verifying` | Spotlight 融合/IME/插入引用/Quick Switcher/`[@` 已闭环；**Loop 2 修复 2 P1**：`[@` 改判 `!_snapshot()` 消空库 IPC 风暴、Quick Switcher 拦错项回车保活 + 空库/0 命中分治 | Win/macOS 1,000 篇库原生中文拼音 IME 实测 Spotlight 与 `[@` 补全 | [查看](FS-2026-006B-spotlight-quick-switcher-and-citations.md) |
| `FS-2026-006C-related-papers-and-evidence-comparison` | 006 检索与研读 | `fullstack` | `T3` | `verifying` | 有界 TF-IDF/桥接锚点/星图焦点保位与对比篮窄栏已闭环；**Loop 2 修复 2 P1**：`native.embed.relations` 迁 `Deferred`、`discover_citations` 按相关度降序取 Top-20 | 真实库 OCR/向量后星图自动刷新与桥接证据跳 PDF 精准定位高亮验 | [查看](FS-2026-006C-related-papers-and-evidence-comparison.md) |
| `FS-2026-007A-lossless-sidecar-annotations-and-margin-rail` | 007 批注与记忆 | `fullstack` | `T3` | `verifying` | 无损 Sidecar JSONL/三级 Grounding/跨表面同步/旁注栏已闭环；**Loop 2 修复 1 P0 + 2 P1**：`DOMParser` SVG 白名单彻底消除 XSS、未建 `ws_dir` 边界校验、全删重建先清旧行 | Win 11 + Defender 实时扫描下连击 10 条批注增改删撤 + 并发 OCR 验 | [查看](FS-2026-007A-lossless-sidecar-annotations-and-margin-rail.md) |
| `FS-2026-007B-living-memory-card-and-research-records` | 007 批注与记忆 | `fullstack` | `T3` | `verifying` | 6 维记忆锁与容错/Zero-Python 研究记录/`note set-flag` 已闭环；**Loop 2 修复 2 P1 + 1 P2**：`note set-flag` 保 UTF-8 BOM + 写错上抛 `IO_ERROR`、捕获弹窗 `canClose` 关锁、清空重建先清旧行 | Win CRLF/BOM 笔记 `note set-flag`、Zero-Python 升格记录与中文 IME 验 | [查看](FS-2026-007B-living-memory-card-and-research-records.md) |
| `FS-2026-007C-ocr-version-history-and-restore` | 007 批注与记忆 | `fullstack` | `T3` | `verifying` | L4b 展示层版本锁/旧备份兼容/异步预览/容器查询已闭环；**Loop 2 修复 2 P1**：`version-diff` 先归一 `\r\n` 再分段、`renderDiffView` 200 行初始上限 + 展开全部 | Zero-Python 真机包版本历史恢复/重置往返与重开 `current_label` 验 | [查看](FS-2026-007C-ocr-version-history-and-restore.md) |
| `FS-2026-008A-vault-migration-barrier-and-rollback` | 008 升级与存储 | `fullstack` | `T3` | `verifying` | 老库归属/fail-closed 阻断/RAII 屏障/Heavy 失败重拉 Obsidian 已闭环；**Loop 2 修复 3 P1**：`rollback` `src_rel` 校验 + 遇错中止防脑裂、heavy cutover 补记 `moved_dirs`、失败 `apply` 不写 v2 | Win Defender 下 `>2000` 文件大库切分、失败注入重拉与老库一键回滚验 | [查看](FS-2026-008A-vault-migration-barrier-and-rollback.md) |
| `FS-2026-008B-storage-explorer-trash-orphans-and-repair` | 008 升级与存储 | `fullstack` | `T3` | `verifying` | 孤儿剪枝/TrashBatch/影子压缩/`repair` 诚实码与 Tab 6 UI 已闭环；**Loop 2 修复 2 P0 + 3 P1**：`trash_move` NTFS/symlink/`embed.db`、`Boolean(barrier_active)` + `.pf-is-hidden`、`backups_quarantine` 屏障、checkpoint 态扫描、`library.prune` FK + 原子清单 | 500+ 篇真实库缓存入回收站 → 重扫 → CLI/UI 对齐 → 整批还原实机验 | [查看](FS-2026-008B-storage-explorer-trash-orphans-and-repair.md) |
| `FS-2026-008C-state-driven-vault-health-and-healing` | 008 升级与存储 | `fullstack` | `T3` | `verifying` | 状态驱动 6 大类 16 项物理不变量检查器、`vault_health.rs`、`health.*` 4 路由、顶部健康条 + Tab 6 去嵌套重设计；完成 `v1.3`（红队 5 缺口收口 + 13 轴压测 `13/13 PASS`）与 `v1.4`（亚秒级扫描/应用优化 + 逐按钮乐观 UX，目标 `2.1.14-beta.11`） | Obsidian 桌面端 Tab 6 真机点击与归档/还原验收 | [查看](FS-2026-008C-state-driven-vault-health-and-healing.md) |
| `BE-2026-009A-daemon-ipc-transport-and-route-coverage` | 009 协议与扩展 | `backend` | `T2` | `verifying` | `--stdio` 线程池/回收/87 CLI+58 RPC+2 job 覆盖已闭环；**Loop 2 修复 2 P1**：TS `session.buffer` 64 MiB 硬顶 + 断连重启、`stripCredentialEnv` 全量现代密钥剥离 | `ci_real_e2e.py`、慢请求并发 `ping` P99、三平台强退 3s 孤儿回收验 | [查看](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md) |
| `BE-2026-009B-rust-mcp-server-and-probe` | 009 协议与扩展 | `backend` | `T2` | `verifying` | 16 MCP 工具/诚实探针/Codex TOML 转义已闭环；**Loop 2 修复 2 P1**：`Content-Length` `-32700` 按 `last_mode` 回发 + 超限干净断开、Win 探针 `configure_worker_command` 消黑框 | 四大宿主（Claude/Cursor/OpenCode/Codex TOML）真实联调与 64 MiB 混沌验 | [查看](BE-2026-009B-rust-mcp-server-and-probe.md) |
| `BE-2026-009C-zero-dependency-skills-hub-and-distribution` | 009 协议与扩展 | `backend` | `T2` | `verifying` | tarball 校验/`python3 -I` 8/8/退出码已闭环；**Loop 2 修复 3 P1**：升级始终校验下载新版 tarball、`atomic_replace_dir` 原子 nonce + 4× 重试 + 坏 `agent-installs.json` Fail-Closed、单飞锁与 `proxyUrl` | 全新零源码机（无 git/无 Python 包/自定义 `PAPERFORGE_HOME`）实网演练 | [查看](BE-2026-009C-zero-dependency-skills-hub-and-distribution.md) |
