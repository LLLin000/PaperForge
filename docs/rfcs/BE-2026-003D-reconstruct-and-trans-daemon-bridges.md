---
rfc_id: BE-2026-003D-reconstruct-and-trans-daemon-bridges
title: "文档重构引擎（paperforge-reconstruct）与 Daemon 翻译/重构桥接"
type: backend
tier: T2
status: verifying
owner: "PaperForge Core"
created: 2026-12-30
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "22bea4ea"
related_rfcs:
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
  - FE-2026-003A-pdf-viewport-zoom-tiles-and-toolbar
  - FE-2026-003B-live-translation-overlay-and-side-by-side
  - FE-2026-003C-reconstruct-reflowable-reader
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
contracts:
  - "PBC-LIVE-TRANSLATION"
  - "PBC-RECONSTRUCT-READER"
  - "PERF-014"
---

# [BE] 文档重构引擎（`paperforge-reconstruct`）与 Daemon 翻译/重构桥接 活 RFC 与闭环设计文档

```yaml rfc-status
module: "阅读与翻译"
ceo_summary: "翻译/重构后端桥接已完成 15s 超时、无黑窗、协议净化及 SCH-001 4 项修复（LaTeX 词边界、$$ 公式、数值单位保护、低置信表格回退标记）；待配合 trans v0.4.4 联调。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/reconstruct_ops.rs"
  - "crates/paperforge-daemon/src/tool_bridges.rs"
  - "crates/paperforge-reconstruct/src/ingest_html.rs"
  - "crates/paperforge-reconstruct/src/ingest_xml.rs"
release_gates:
  cuj_e2e: ["CUJ-07"]
  perf_budget: "单次桥接 15s 超时托管 + 有界 stdout/stderr"
  upgrade_compat: "兼容 paperforge-trans v0.4.4 三源输出"
  rollback_safe: true
rings:
  outer: done
  middle: done
  l1: done
  l2: pending
rigor:
  six_dim: done
  domain: done
open_gaps: 0
ceo_decisions: []
verified_commit: "e970df98"
```

> **使用说明**：本 RFC 聚焦 `003 阅读器族` 的纯后端流水线——独立 Rust 引擎 `crates/paperforge-reconstruct`（JATS XML / 学术 HTML / OCR 产物三源路由与流式 HTML/JATS 生成）、Daemon 侧重构编排 `crates/paperforge-daemon/src/reconstruct_ops.rs`，以及 `paperforge-trans` 伴随翻译桥接 `crates/paperforge-daemon/src/tool_bridges.rs`（`native.trans.{status,layout,pdf,paper_status,start,render}` 与 `native.reconstruct.{status,render}`）（T2）。
> 前端实时翻译并排对照与重构 iframe 交互分别归属 [FE-2026-003B-live-translation-overlay-and-side-by-side.md](FE-2026-003B-live-translation-overlay-and-side-by-side.md) 与 [FE-2026-003C-reconstruct-reflowable-reader.md](FE-2026-003C-reconstruct-reflowable-reader.md)；非阻塞 `Deferred` 调度与子进程回收遵循 [XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)，原子缓存写盘遵循 [XC-2026-003-storage-locks-atomic-io-recovery.md](XC-2026-003-storage-locks-atomic-io-recovery.md)，诚实降级与结构化错误遵循 [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，架构底线见 [AGENTS.md](../../AGENTS.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 纯 Rust `paperforge-reconstruct` 三源自动路由（`JATS XML > 学术 HTML 质量门控 > .pfocr-bundle`）、表格重建、双语对齐与 `article.html` / `article.jats.xml` / `document.ir.json` 原子落盘；Daemon `native.reconstruct.{status,render}` 与 `native.trans.{status,layout,pdf,paper_status,start,render}` 共 8 条路由全量 `Deferred` 非阻塞分发与 IPC 覆盖登记；`is_safe_segment` / `is_safe_lang` / `safe_join_rel` 路径与参数白名单。
  - 自动化验证：`preflight.py` **12/12 PASS**、Rust Daemon **336/336** & Reconstruct **18/18**、Vitest **112 文件 / 1,471** 全绿、`node scripts/check_ipc_route_coverage.mjs`（**87 CLI / 58 RPC / 2 job**）100% PASS。
- **✅ Loop 2 源码深审发现与修复闭环（3 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P0 · 进程托管/超时/Windows 黑框)** `crates/paperforge-daemon/src/reconstruct_ops.rs:885-888` & `crates/paperforge-daemon/src/tool_bridges.rs:2052-2060, 2108-2164`：`maybe_materialize_translation_alignment` 已由裸 `cmd.status()` 替换为 `crate::tool_bridges::run_command_with_timeout(&mut cmd, Duration::from_secs(15))`（自动挂 Job Object、15s 超时回收、Windows `CREATE_NO_WINDOW (0x0800_0000)` 与有界 stdout 16 MiB / stderr 512 KiB 排空）。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · Windows 控制台黑框)** `crates/paperforge-daemon/src/tool_bridges.rs:2108-2164`：`run_command_with_timeout` 已设为 `pub(crate)` 并在 Windows 强制设置 `CREATE_NO_WINDOW (0x0800_0000)`，根除 `native.trans.{pdf,render}` 等伴随 CLI 调用时的控制台黑框闪烁。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **(P1 · URL 协议净化纵深防御)** `crates/paperforge-reconstruct/src/ingest_html.rs:2025-2070` 与 `crates/paperforge-reconstruct/src/ingest_xml.rs:1642-1684`：提取 `image_path` 现已显式拒绝 `javascript:` / `vbscript:` / `data:text/html` 协议并统一将 `\` 归一化为 `/`。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ]` **真机物理验收项**：在真实 Windows/macOS 环境配合 `paperforge-trans v0.4.4` 实测三源（JATS XML / 学术 HTML / OCR 产物）切换重构、无黑框闪现及长文档翻译取消回收。
  - **有意不做（Non-Goals / 延后边界）**：前端并排翻译与重构 iframe 交互归 `FE-2026-003B` / `FE-2026-003C`；不改动外部伴随仓 `PaperForge-trans` 内部翻译推理与排印算法。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 问题背景与核心收益
- **问题/痛点**：
  1. `crates/paperforge-reconstruct`（11 个 Rust 源文件、约 12,967 LOC）与 `crates/paperforge-daemon/src/reconstruct_ops.rs`（1,759 LOC）及 `native.trans.*` 桥接在 `FE-2026-003B` / `FE-2026-003C` 中均列为 Non-Goals，长期缺乏正式 RFC 管辖其源路由优先级、安全路径边界、缓存失效键与伴随进程环境注入契约。
  2. 翻译与重构均涉及外部伴随二进制（`paperforge-trans`、`pdfium` 共享库）或重 CPU/IO 文档解析，若运行在 `--stdio` 主循环或遗漏子进程 Job Object / 缓存原子替换，极易引发队头阻塞、跨平台孤儿进程或缓存撕裂。
- **可量化目标**：
  - **三源确定性路由**：自动按质量门控在 `JATS XML > 学术 HTML > OCR 结构化产物` 间择优路由，单源质量不达标自动安全降级至次优源。
  - **零主循环阻塞**：`native.reconstruct.render`、`native.trans.{layout,pdf,start,render}` 100% 走 `DispatchOutcome::Deferred` 线程池，期间 `ping`/`job.cancel` P99 `< 50 ms`。
  - **零孤儿与零缓存撕裂**：伴随 `paperforge-trans` 子进程统一经 `run_command_with_timeout` 挂载 `attach_child_to_job`；缓存元数据与生成 HTML/PDF 走原子落盘。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope**：
  - 重构核心 Crate（`crates/paperforge-reconstruct/src/`）：`lib.rs`、`crates/paperforge-daemon/src/main.rs`、`model.rs`、`router.rs`、`loader.rs`、`ingest_xml.rs`、`ingest_html.rs`、`jats.rs`、`html.rs`、`layout_model.rs`、`table.rs`。
  - Daemon 重构桥接（`crates/paperforge-daemon/src/reconstruct_ops.rs`）：`reconstruct_status`、`reconstruct_render`、多源附件发现（`discover_zotero_sqlite_attachments` / `scan_dir_for_attachments`）、安全路径拼接（`safe_join_rel` / `is_safe_segment` / `is_safe_lang`）、缓存元数据（`ReconstructCacheMeta`）。
  - Daemon 翻译桥接（`crates/paperforge-daemon/src/tool_bridges.rs` + `crates/paperforge-daemon/src/main.rs`）：`native.trans.{status,layout,pdf,paper_status,start,render}`、`resolve_trans_binary`、`resolve_sibling_pdfium_lib`、`inject_trans_companion_env`、`trans_layout_cache_path`、`trans_pdf_cache_paths`、`trans_cache_json_paths`、`handle_pdf`、`parse_trans_render_cache_miss`、`resolve_trans_api_key`。
- **Non-Goals**：
  - 不涵盖前端 PDF/并排翻译交互与滚动同步（归属 [FE-2026-003B](FE-2026-003B-live-translation-overlay-and-side-by-side.md)）及前端 Reconstruct iframe 交互/灯箱/热键转发（归属 [FE-2026-003C](FE-2026-003C-reconstruct-reflowable-reader.md)）。
  - 不改动外部伴随仓 `PaperForge-trans` 内部翻译推理与排印算法本身。
- **零 Python 与伴随仓边界（ADR-024）**：重构引擎为纯 Rust 静态链接入 Daemon；翻译桥接仅调用同级伴随二进制 `paperforge-trans` 并按需自动触发零费用本地 OCR 结构重建（缺失 `resolved_document.json` 但存在 `raw_document.json` 时），严禁引入任何 Python 运行时依赖。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-003-storage-locks-atomic-io-recovery.md](XC-2026-003-storage-locks-atomic-io-recovery.md)：缓存 HTML/JSON/PDF 原子写盘与路径安全校验；
  - [XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)：`Deferred` 非阻塞调度、超时控制与 `attach_child_to_job` 跨平台子进程托管；
  - [XC-2026-005-error-erp-honest-degradation.md](XC-2026-005-error-erp-honest-degradation.md)：诚实状态探针、缓存缺失自愈与结构化错误透传。

---

## 二、外环：数据流、状态机与容错闭环设计（Stage 1 · 开工前冻结）

### 2.1 执行流水线与阶段不变量（Invariants）
```text
[1] Reconstruct Pipeline (native.reconstruct.status / native.reconstruct.render):
  Entry: Daemon RPC (main.rs -> reconstruct_ops.rs)
    -> Stage 1 [参数安全校验]: 校验 paper_key (is_safe_segment)、target_lang (is_safe_lang)、layout (HtmlLayout) 与输出路径 (safe_join_rel)。
    -> Stage 2 [三源自动发现与路由 (router.rs)]:
         * 扫描 Vault OCR bundle + Zotero 只读附件目录 (discover_zotero_sqlite_attachments / scan_dir_for_attachments)；
         * 分类校验 JATS XML (ingest_xml::validate_jats_xml) / 学术 HTML (ingest_html::assess_html_quality) / OCR 结构产物 (loader::load_and_reconstruct)；
         * router::select_best_source 按质量门控与优先级产出 AutoRouteDecision。
    -> Stage 3 [模型重构、表格重建与双语合并]:
         * layout_model.rs 提取块特征与段落流合并概率 (predict_block_role / predict_flow_merge_prob)；
         * table.rs 重构表格并合并翻译缓存查表 (TranslationLookup::from_json / merge_from_json / lookup_batch_chunk)；
         * html.rs (emit_html_with_options) / jats.rs (emit_jats_xml) 生成流式阅读 HTML 与产物清单 (WrittenArtifacts)。
    -> Terminal: 原子落盘重构 HTML 与 ReconstructCacheMeta（含源指纹、语言、布局、译文缓存哈希）；命中缓存直接返回零重复计算。

[2] Translation Daemon Bridge Pipeline (native.trans.*):
  Entry: Daemon RPC (main.rs -> tool_bridges.rs)
    -> native.trans.status (Immediate): 探测同级 paperforge-trans、pdfium 与字体目录状态。
    -> native.trans.paper_status (Immediate): 读取指定论文的译文布局/PDF 缓存与活跃任务状态。
    -> native.trans.start / layout / pdf / render (Deferred):
         * resolve_trans_binary + resolve_sibling_pdfium_lib + inject_trans_companion_env 注入伴随环境；
         * resolve_trans_api_key 从 OS Keyring/环境变量安全解析密钥（免密钥服务商由 is_trans_provider_keyless 放行）；
         * 若缺失 derived/resolved_document.json 但存在 raw_document.json，先零费用本地重建 OCR 产物再翻译；
         * 经 run_command_with_timeout + attach_child_to_job 执行 paperforge-trans；
         * 解析 parse_trans_render_cache_miss 区分缓存失效与硬失败，原子更新 trans_layout_cache_path / trans_pdf_cache_paths。
```

- **核心不变量**：
  1. **只读源保护不变量**：重构与翻译桥接只读消费 Zotero 附件与 OCR `raw/`/`derived/`，绝不修改原始 PDF、原始 XML/HTML 或用户 `.md` 主笔记。
  2. **缓存指纹确定性不变量**：`ReconstructCacheMeta` 纳入源产物指纹、布局模式、目标语言与译文缓存时间戳；源或译文更新后自动触发增量重建。
  3. **路径与语言白名单不变量**：`paper_key`、`target_lang`、`font_preset`（`is_valid_trans_font_preset`）与相对路径均在入口严格校验，拒绝任何 `..` 或越界路径。

### 2.2 全状态 × 异常与取消恢复矩阵

| 路由 / 场景 | 调度模型 | 触发条件 / 异常 | 恢复与不变量约束 |
| :--- | :--- | :--- | :--- |
| `native.reconstruct.status` | `Immediate` | 查询论文可用重构源与缓存状态 | 只读磁盘探查，返回 `available`、候选源列表与缓存是否命中 |
| `native.reconstruct.render` | `Deferred` | JATS/HTML 质量不达标或解析异常 | `router::select_best_source` 自动回退至次优源（直至 OCR bundle）；无任何可用源时返回结构化错误供 `FE-2026-003C` 渲染 ERP + 返回 PDF |
| `native.trans.status` / `paper_status` | `Immediate` | 未安装 `paperforge-trans` 或缺字体/pdfium | 诚实返回 `available: false` 与具体缺失组件（遵守 `XC-2026-005`） |
| `native.trans.start` / `layout` / `pdf` / `render` | `Deferred` | 缺 `resolved_document.json`、子进程超时、渲染缓存未命中、API 401/429 | 存在 `raw_document.json` 时先零费用本地自愈；超时由 `run_command_with_timeout` 经 Job Object/kqueue 回收进程树；`parse_trans_render_cache_miss` 触发增量补算或返回结构化错误 |

### 2.3 存储、Schema、安全与三轴量化预算（AGENTS Design Rule 4）
- **磁盘存储 / 原子持久化 / 锁顺序**：重构与译文缓存全部落盘于受控 Vault `.paperforge/` 缓存目录，采用同目录临时文件原子替换（遵守 `XC-2026-003`）；遵守 `PERF-014` 缓存可清理与生命周期回收约束。
- **内存与性能预算**：缓存命中 `native.reconstruct.status` / `native.trans.paper_status` `< 10 ms`；`Deferred` 线程池隔离重解析与伴随调用，确保控制面 `ping` / `job.cancel` 零阻塞；`paperforge-trans` 子进程退出后立即释放内存。
- **外网治理与凭据安全**：API Key 经 `auth_ops::read_secret_with_fallback`（`resolve_trans_api_key`）通过环境变量安全注入短命子进程，严禁写入命令行参数或日志；代理配置遵守系统代理与 `NO_PROXY` 规则。

---

## 三、中环：后端闭环实时落地台账（Stage 2 · 实时同步）

| # | 后端闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **核心重构引擎（`paperforge-reconstruct`）** | 三源路由、JATS/HTML/OCR 加载、布局角色模型、表格重建与双语 HTML/JATS 输出 | `[x]` | `crates/paperforge-reconstruct/src/lib.rs#reconstruct_to_dir`、`router.rs#select_best_source`、`loader.rs#load_and_reconstruct`、`ingest_xml.rs#parse_jats_xml`、`ingest_html.rs#parse_academic_html`、`layout_model.rs#predict_block_role`、`table.rs#reconstruct_table` / `TranslationLookup`、`html.rs#emit_html_with_options`、`jats.rs#emit_jats_xml`、`model.rs` |
| **2** | **Daemon 重构编排与安全校验** | `native.reconstruct.{status,render}` 路由、Zotero 附件发现、缓存校验与路径防穿越 | `[x]` | `crates/paperforge-daemon/src/reconstruct_ops.rs#reconstruct_status` / `#reconstruct_render` / `#discover_zotero_sqlite_attachments` / `#safe_join_rel` / `#is_safe_segment` / `#ReconstructCacheMeta`、`crates/paperforge-daemon/src/main.rs`（`native.reconstruct.status` / `native.reconstruct.render` 分发） |
| **3** | **Daemon 翻译桥接与伴随环境注入** | `native.trans.{status,layout,pdf,paper_status,start,render}` 6 路由、sibling `pdfium` 解析、免密钥与缓存失效识别 | `[x]` | `crates/paperforge-daemon/src/tool_bridges.rs#resolve_trans_binary` / `#resolve_sibling_pdfium_lib` / `#inject_trans_companion_env` / `#trans_layout_cache_path` / `#trans_pdf_cache_paths` / `#handle_pdf` / `#parse_trans_render_cache_miss` / `#is_valid_trans_font_preset` / `#is_trans_provider_keyless`、`crates/paperforge-daemon/src/main.rs`（6 条 `native.trans.*` 分发） |
| **4** | **调度与跨平台子进程托管** | 重载 RPC 全量 `Deferred` 非阻塞；子进程统一挂 `attach_child_to_job` | `[x]` | `crates/paperforge-daemon/src/main.rs`（6-worker `Deferred` 线程池 + `IN_FLIGHT_REQUESTS`）、`crates/paperforge-daemon/src/tool_bridges.rs#run_command_with_timeout`（对齐 `XC-2026-004`） |
| **5** | **IPC 路由覆盖全登记** | 全部 `native.trans.{paper_status,start,render,pdf}` 与 `native.reconstruct.{status,render}` 纳入静态/实机门禁 | `[x]` | `tests/ipc_route_manifest.json` + `scripts/check_ipc_route_coverage.mjs`（Wave A 补齐 `._transRpc` 扫描与 4 条遗漏路由登记，对齐 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md)） |
| **6** | **横向兄弟模块对齐** | 与前端阅读器 `FE-2026-003B` / `FE-2026-003C` 及 `BE-2026-009A` 路由契约 100% 一致 | `[x]` | `paperforge/plugin/src/views/pdf-live-translation.ts`、`paperforge/plugin/src/views/reconstruct-reader.ts`、`paperforge/plugin/src/client/paperforge-client.ts` |

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | 活 RFC 双向互链与闭环卫生校验 PASS |
| Rust Clippy & 全量 Daemon / Reconstruct 测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | `paperforge-daemon` 与 `paperforge-reconstruct` 单元测试全绿（Wave 2 基线 `325/325` + Wave A 回归） |
| IPC 路由覆盖门禁 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | 全部 `native.trans.*` 与 `native.reconstruct.*` 路由 100% 静态注册校验 PASS |

- **真机/外网待确认项**：在真实 Windows/macOS 环境下配合 `paperforge-trans v0.4.4` 实测三源（JATS XML / 学术 HTML / OCR 产物）切换重构与长文档翻译取消回收。

### 4.1 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证代码锚点 / 发现说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 重载 `native.reconstruct.render` 与 `native.trans.{layout,pdf,start,render}` 走 `Deferred` 线程池；缓存落盘经 `platform::atomic_write_bytes` 含全局递增 nonce；`reconstruct_ops.rs:885-888` 已改为 `tool_bridges::run_command_with_timeout(&mut cmd, Duration::from_secs(15))` 挂载 Job Object 并杜绝挂死占用工作线程 |
| **2. 异常 / 损坏数据 / 缺失资源 / 崩溃恢复** | `✅ 已闭环` | `reconstruct_ops.rs:1084-1102` 缓存元数据反序列化失败自动回退冷重构；`router::select_best_source` 在 JATS/HTML 质量不达标时自动回退至 `.pfocr-bundle`；`tool_bridges.rs:1914` `parse_trans_render_cache_miss` 精准区分缓存缺失与硬失败 |
| **3. Windows 平台陷阱** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `reconstruct_ops.rs:138-149` 统一 `strip_verbatim_prefix` 与大小写归一、`platform::atomic_write_bytes` 支持 `\\?\` MAX_PATH；`tool_bridges.rs:2108-2164` 与 `reconstruct_ops.rs:885-888` 均已补齐 `CREATE_NO_WINDOW (0x0800_0000)` 根除控制台黑框 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环` | 缓存指纹命中直接读取 `article.html` / `document.ir.json` 零重算；`paperforge-trans` 短命进程退出即释放内存；`tool_bridges.rs:2052-2060, 2108-2164` 双线程并发有界排空 stdout（16 MiB）/ stderr（512 KiB）防管道死锁与内存膨胀 |
| **5. UX / CJK / IME / 窄屏 / 焦点 / A11y** | `N/A` | 纯后端 Rust 引擎与 Daemon 桥接；所产出 HTML 内置 `@container pf-reader`、`tabindex="0"` / `role="region"` 表格滚动容器及双语 `zh`/`bilingual`/`en` 切换（交互归属 `FE-2026-003B/C`） |
| **6. 安全 / XSS / SVG 净化 / 笔记主权** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `reconstruct_ops.rs:94-108, 193-206` 严格 `is_safe_segment`/`is_safe_lang`/`safe_join_rel`；`html.rs` 全量 `esc_html` 且 `HTML_JS` 零 `innerHTML`；API Key 仅经环境变量注入短命进程；`ingest_html.rs:2025-2070` 与 `ingest_xml.rs:1642-1684` 已拦截 `javascript:`/`vbscript:`/`data:text/html` 并归一化 `\` → `/` |

### 学术保真 × UX 耦合契约（对齐 `home/standards/SCHOLARLY-FIDELITY-CORE.md` `SCH-001`）

| 签收项 | 结论 |
| :--- | :--- |
| **引用公理** | `SCH-001`（学术内容零篡改保真：数字/单位/公式/三线表/低置信诚实标注） |
| **证据 / 字段溯源矩阵** | `TableNode.low_confidence`（`model.rs` `#[serde(default)]`）经 `reconstruct_ops.rs#build_tables_json` 透传至 `tables[].low_confidence`；每个表/段保留 `provenance.{page,block_ids,bbox}` |
| **保真底线与不确定态表达** | `html.rs` 新增词边界命令替换（根除 `\left(` → `≤ft(`、`\neg` → `≠g`、`\simeq` → `~eq`）、平衡括号包装/分式、`$$...$$` 行间公式与有符号指数（`10^-6` → `10⁻⁶`）；`table.rs` 扩展保护有符号数字、空格不等式、数值+单位与统计赋值（`HR = 1.42` / `p < 0.001`）永不进翻译覆盖；空坐标回退表标 `low_confidence: true` 并输出 `data-fidelity="fallback"` 双语核对提示 |
| **身份归一化与禁静默覆写** | `TableNode.low_confidence` 使用 `#[serde(default)]` 100% 向后兼容既有 `document.ir.json` 缓存；回退表保留原文本，禁止静默用译文覆盖数值 |
| **黄金论文样本演练** | `html.rs::test_sch001_latex_word_boundary_and_display_math`、`table.rs::test_sch001_numeric_and_unit_cells_never_translated`、`table.rs::test_sch001_empty_spans_fallback_marks_low_confidence_and_protects_numbers` |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-30 | `v1.0` | 初建活 RFC（补齐 P0 覆盖盲区） | 全仓文档审计发现 `crates/paperforge-reconstruct`（11 文件 12.9k LOC）、`crates/paperforge-daemon/src/reconstruct_ops.rs` 与 `native.trans.*` 桥接在 `FE-2026-003B/C` 中均列为 Non-Goals，导致整套后端流水线无 RFC 管辖 | 独立建档 `BE-2026-003D` 承接全部重构与翻译后端桥接模块，并与 `FE-2026-003B/C`、`BE-2026-009A`、`XC-2026-003/004/005` 建立严格双向互链 | 同步 Wave A `scripts/check_ipc_route_coverage.mjs` 补齐 `._transRpc` 与 4 条 `native.trans.*` 路由登记 | `22bea4ea` |
| 2026-12-30 | `v1.1-loop2-audit` | Loop 2 深度闭环审计 | 6 维实码盲区扫描（`reconstruct_ops.rs` / `tool_bridges.rs` / `paperforge-reconstruct`） | 新增 §0 一眼总览与 §4.1 六维审查表；检出 `reconstruct_ops.rs:845-866` 裸 `cmd.status()`（P0）、`tool_bridges.rs:2111` 缺 `CREATE_NO_WINDOW`（P1）及 `ingest_html/xml` 图片协议白名单缺口（P1） | 已全部于 `v1.2-loop2-closed` 闭环修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2-closed` | Loop 2 盲区修复闭环 | 关闭全部 3 项盲区（1 P0 / 2 P1） | `tool_bridges.rs:2052-2060,2108-2164` 公开 `run_command_with_timeout` + `CREATE_NO_WINDOW` + 有界管道排空、`reconstruct_ops.rs:885-888` 接入 15s 超时托管、`ingest_html.rs:2025-2070`/`ingest_xml.rs:1642-1684` 净化图片协议与 `\` → `/` | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** + IPC **87 CLI / 58 RPC / 2 job** 全绿 | `working-tree` |
