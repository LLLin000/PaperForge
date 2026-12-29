# PaperForge 本地开发交接文档（Local Development Handoff）

> **交接日期**：2026-12-29  
> **当前版本**：`2.1.14`（开发主干已合入 `master`；GitHub Stable `Latest` 保持 `2.1.11` 不动，最近内测预发布为 `2.1.14-beta.9`）  
> **交接状态**：云端 Wave 1（64 项）+ Wave 2（76 项）共 **140 项代码/协议/UI 闭环缺口已全部修清并跑绿全栈自动化门禁**；31/31 份活 RFC 均已同步至 `status: verifying`，等待本地真机（Windows / Obsidian Electron / 校园网 WebVPN）最终验收后推进 `shipped` 与正式发版。

---

## 1. 仓库与分支状态总览

### 1.1 主仓库（`LLLin000/PaperForge`）
- **开发分支**：`fix/v2.1.14-real-machine-ux-polish` 已全量提交、推送，并合并至 `master`（且已推送 `origin/master`）。
- **本地拉取即刻开工**：
  ```bash
  git fetch origin
  git checkout master
  git pull --ff-only origin master
  ```
- **发布通道保护**：GitHub Releases 的 Stable `Latest` 仍安全锁定在 `2.1.11`；本地测试请继续使用 Fast Prerelease（`2.1.14-beta.10`）或直接热拷贝构建产物进本地 Obsidian 测试库，**未完成真机清单前勿打 `2.1.14` 正式 Tag**。

### 1.2 配套子仓库（均已 Zero-Python Rust 化并推送至 `origin/main`）
| 仓库 | 最新版本 / 状态 | 核心变更摘要 |
| :--- | :---: | :--- |
| `LLLin000/PaperForge-ocr` | `v0.2.2`（`main` 已同步） | 移除全部遗留 Python 运行时、内嵌 arbiter 模型、退役 `geom_only`、修复 IMRaD 与 `seam1_role` |
| `LLLin000/PaperForge-trans` | `v0.4.4`（`main` 已同步） | Zero-Python 纯 Rust 翻译引擎、复用同级 `paperforge-ocr-rs`、加固首页版式 |
| `LLLin000/paperforge-fetch` | `v0.1.7`（`main` 已同步） | 6 源搜索与 JATS 标题解析、引用/文体消歧、Zotero 自动建分类、诚实 429/未命中回报 |
| `LLLin000/PaperForge-embed` | `v0.2.0`（`main` 已同步） | 统一 `--model-dir`、Model2Vec 懒读取、常驻 `--stdio serve` |
| `LLLin000/PaperForge-sdk` | `v0.3.1`（`main` 已同步） | Rust SDK 与协议对齐 |

---

## 2. 本轮云端已落地的核心体系与成果

### 2.1 企业级闭环研发规范与 31 份活 RFC（`docs/rfcs/`）
- **研发规范总纲**：[docs/DEVELOPMENT-WORKFLOW.md](DEVELOPMENT-WORKFLOW.md)（外环规格 → 中环原子落地 → 内环多层验收 → 活文档反哺）
- **统一设计规范与 42 组件矩阵**：[docs/DESIGN-SYSTEM.md](DESIGN-SYSTEM.md)、[docs/DESIGN-AUDIT-MATRIX.md](DESIGN-AUDIT-MATRIX.md)
- **活 RFC 总台账**：[docs/rfcs/README.md](rfcs/README.md)（含 **5 套细分模板** `docs/rfcs/templates/`：**7 份跨切面/仲裁契约 `XC-2026-001..007`** + **24 份原子功能活 RFC `001A..009C`**，共 **73 对严格对称双向互链**）。
- **自动化门禁已接入 `scripts/preflight.py` 与 `.github/workflows/ci.yml`**：
  - `scripts/check_closed_loop_hygiene.py`：强校验 RFC 命名/Frontmatter/阶段闸门、`related_rfcs` 100% 双向互链、`styles.css` 零 `!important` / 尾置 `.pf-is-hidden` / 零自查询、`i18n` 零内部黑话。
  - `scripts/check_ipc_route_coverage.mjs`：静态 TS AST 扫描覆盖 `_executeRaw` / `_executeStructuredJson` / `rpc` / `stream`，确保前后端路由契约 100% 登记。

### 2.2 Wave 1 + Wave 2 全系统 140 项缺口清零摘要
- **Wave 1（10 份 RFC：`001A..004C` + `XC-001`，64 项缺口）**：
  - OCR 执行与自动向量链（零静默吞错、五表面单一真源同步、活跃队列去重与进度条真实推进）
  - Fetch 模糊搜索 / 队列 / Zotero 归档 + WebVPN Chrome 解锁闭环（单篇重试、状态自动刷新）
  - PDF 视口物理缩放（PDF.js 级光标锚定、单行 40px 工具栏）、并排译文双向防抖同步、重构视图防中英混杂
  - PaperForge Hub 统一表格/卡片视图、2,000+ 行虚拟滚动防跳顶、Obsidian 复选框屏蔽、SQLite 项目文件树 + `pf-inbox` 状态机、Zotero 只读同步与 EasyScholar 指标
- **Wave 2（14 份 RFC：`005A..009C` + `XC-002..007`，76 项缺口）**：
  - **设置 / 引导 / 凭据 / 热更新（`005A/B/C`）**：Deferred 探针池 + 系统/手动代理统一透传；彻底消灭 MinerU / PaddleOCR / ONNX / EasyScholar 假绿探针；Linux `secret-tool` 5s 超时防挂起；`authStatusAll` 区分 `unknown` 与 `backendLocked`；Setup Journey 重装显式打开不破坏 `_setup_complete`；Windows 锁文件原子重试替换 `replaceFileAtomicWithRetry`；Tab 6 存储压缩区恢复可见与 `@container` 窄屏适配。
  - **检索 / 速搜 / 引用 / 相关论文（`006A/B/C`）**：证据检索默认恢复 `deep: false` 混合检索 + 诚实 FTS 降级提示 + `AbortController` / Rust 协作取消；移除 200 篇前端截断；Spotlight 错态重试与 IME 守护；`citation-suggest` 多词匹配与空库提示行；`related_ops.rs` 输出真实 `pdf_anchor` / 规范 `bridge_role` / 有界 TF-IDF 扫描与批量元数据读取；洗清 `BM25` / `Hybrid centroid` 内部黑话。
  - **批注 / 活记忆卡 / 版本历史（`007A/B/C`）**：JSONL 坏字节容错与原子写盘、SQLite 镜像失败告警与重建重灌、`MarginFallback` 页码与无损 Undo 重映射、批注定位标签本地化（`精确定位`）、`reading-log` 纠错与溯源纯 Rust 化（零 Python 回退）、活记忆卡未保存草稿保护与 `LayerStack` Esc 退栈、版本恢复并发锁与 `vault_state_seq` 同步。
  - **Vault 升级 / 排他屏障 / 存储与回收站（`008A/B`）**：RAII `ExclusiveBarrierGuard` 全链路排他锁（自动取消活跃 Job 与 StorageOp）；`run_finalize_on_parent_exit` 遇 `finalize_failure` 先记录并**强制重拉 Obsidian 宿主**再退出 `1`（`GAP-UPG-08`）；损坏 `paperforge.json` fail-closed；`moved_dirs` 对称回滚；纯 Rust `library.prune` 清理孤儿 OCR 目录进入 `TrashBatch`；`TrashEngine` 严格限制跨盘复制至 `EXDEV` 并校验大小与符号链接边界。
  - **Daemon IPC / MCP / Zero-Dep Skills（`009A/B/C`）**：Linux `PR_SET_PDEATHSIG` 仅主线程守护 + 常驻 `embed.warmup` 线程 + 全量 companion spawn 挂 OS Job Object；64 MiB NDJSON 帧上限与 `BrokenPipe` 退出；优雅关闭窗口对齐（`2500ms` / `2800ms`）+ 并发 `cancel_all_jobs`；MCP `-32700` 保活 / `--` 参数隔离 / Codex TOML 输出 / 真实握手探测；`ensureSkillsBundleDownloaded` 离线包校验解压与 `pf_bootstrap.py` / `pf_deep.py` 零源码独立运行。

---

## 3. 云端最新全栈验证计分板（交接前全部实跑 100% 绿）

| 验证门禁 | 执行命令 | 结果 |
| :--- | :--- | :--- |
| **Rust Daemon 全量单测** | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | **325 passed / 0 failed** |
| **Rust Clippy 静态检查** | `cargo clippy --manifest-path crates/paperforge-daemon/Cargo.toml --all-targets` | **0 errors** |
| **Plugin 全量 Vitest** | `env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test` | **111 files, 1,467 passed / 0 failed** |
| **Plugin 构建 + Typecheck + Gallery** | `npm --prefix paperforge/plugin run build && npm --prefix paperforge/plugin run typecheck && npm --prefix paperforge/plugin run gallery` | **PASS**（`main.js 1.6mb`） |
| **性能与宿主影响基准（Strict）** | `npm --prefix paperforge/plugin run bench` | **9/9 PASS**（`onload 27.47ms`、`VirtualList 0.11ms/frame`、`0 bare *`） |
| **IPC 静态 AST 路由覆盖** | `node scripts/check_ipc_route_coverage.mjs` | **87 CLI / 50 RPC / 2 job — 100% 注册** |
| **真实 Chromium 交互混沌** | `python3 scripts/dev/run_all_ui_chaos.py` | **4/4 大套件（17 子套件）PASS** |
| **综合预检（含 ESLint / CSS / Obsidian Review / 闭环卫生）** | `python3 -I scripts/preflight.py` | **9/9 PASS**（`templates=5/5, rfcs=31, bidirectional_links=73`） |
| **一致性审计** | `python3 -I scripts/consistency_audit.py` | **5/5 PASS**（0 死链 / 0 旧命令 / 0 重复工具） |

---

## 4. 本地开发与调试常用命令

### 4.1 日常构建与测试
```bash
# 1. 构建 Rust Daemon（Release 版用于真机测试）
cargo build --release --manifest-path crates/paperforge-daemon/Cargo.toml

# 2. 安装依赖并构建 Obsidian 插件
npm --prefix paperforge/plugin ci
npm --prefix paperforge/plugin run build

# 3. 跑全量自检（发 PR / 切 Beta 前必跑）
python3 -I scripts/preflight.py
python3 -I scripts/consistency_audit.py
node scripts/check_ipc_route_coverage.mjs
env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test
cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1

# 4. 针对真机编译好的 daemon 验证运行时 IPC 分发一致性
node scripts/check_ipc_route_coverage.mjs --verify-daemon
```

### 4.2 本地热拷贝进 Obsidian 测试库（秒级真机验证）
将构建产物直接拷贝到你的测试 Vault 插件目录 `<VAULT>/.obsidian/plugins/paperforge/`：
- `paperforge/plugin/main.js`
- `paperforge/plugin/styles.css`
- `paperforge/plugin/manifest.json`
- 若同时改了 Rust Daemon：将 `crates/paperforge-daemon/target/release/paperforge-daemon.exe`（Windows）替换至插件缓存的 `bin/` 目录或配置环境变量 `PAPERFORGE_DAEMON_BIN` 指向该二进制，随后在 Obsidian 内重载插件即可。

### 4.3 切 Fast Prerelease（约 60 秒出 Beta 包，零污染 Stable `2.1.11`）
- 可通过 GitHub Actions 手动触发 `.github/workflows/fast-prerelease.yml`（或运行 `scripts/` 下快速预发布脚本），发布 `2.1.14-beta.10` 供 Windows 真机直接下载/BRAT 安装验证。

---

## 5. 本地真机待验收清单（31 份 RFC 从 `verifying` 升格 `shipped` 的唯一剩余门槛）

云端 Linux 沙箱无法替代以下**真机物理环境**检查，请在 Windows / 真实 Obsidian Electron 环境中逐项勾检：

1. **Windows 11 + Obsidian Electron 核心交互**
   - [ ] **PDF / 译文 / 重构阅读器**：`Ctrl+滚轮` 光标锚定缩放、并排译文缩放与滚动双向对齐、重构视图中英纯净度、批注高亮/撤回与 Esc 退栈焦点归位。
   - [ ] **PaperForge Hub & 项目文件树**：2,000+ 文献大库虚拟滚动零跳顶、拖拽进项目文件夹、`pf-inbox` 状态着色与 Zotero 同步（含 Zotero WAL 正在写入时的无锁只读同步）。
   - [ ] **OCR → 自动向量 5 表面实时同步**：执行单篇/批量 OCR 时悬浮球进度条实时推进，完成后自动触发向量索引且 Hub / Companion / 悬浮球 / 侧栏 5 处状态立即收敛一致。
   - [ ] **中文输入法（IME）兼容**：Spotlight 速搜、`[@` 引用补全、活记忆卡编辑状态下使用中文拼音输入法，确认候选期 `Enter`/`Esc`/`Tab` 不误触发提交或关闭。
2. **Windows 系统级文件锁、凭据与升级安全**
   - [ ] **Windows Credential Manager**：API Key 跨插件更新持久化不失效，重启 Obsidian 后探针状态真实且无假绿。
   - [ ] **Companion 热替换**：在 `paperforge-daemon.exe` / `paperforge-embed.exe` 运行中触发更新，确认 `replaceFileAtomicWithRetry` 排干与重试生效。
   - [ ] **老库升级与 Heavy Finalizer**：真实 v1.5 `System/PaperForge` 老库（或 `>2000` 缓存文件）在 Windows Defender 实时扫描下执行升级、`defer-heavy-dirs` → `finalize_on_parent_exit` 并在失败注入后确认 Obsidian 仍自动重开，随后验证一键回滚无损复原。
   - [ ] **跨平台零孤儿进程**：强制结束 Obsidian（任务管理器 End Task / `SIGKILL`），确认 3 秒内 `paperforge-daemon` 与全部子进程（`ocr`/`trans`/`fetch`/`embed`）完全退出。
3. **校园网真实 WebVPN & 外部 AI 宿主**
   - [ ] **WebVPN + Chrome 解锁抓取**：真实校园网/校外 WebVPN 登录、Chrome 窗口弹出解锁、状态自动回刷、模糊搜索匹配与批量下载入 Zotero + Obsidian 项目归档。
   - [ ] **4 宿主 MCP & 零源码 Skills**：在无源码机器测试 `ensureSkillsBundleDownloaded`，并在 Claude Code / Codex（TOML）/ Cursor / Windsurf 验证真实 MCP 握手与工具调用。

### 5.1 本轮审计记录的非阻塞后续微调备忘（低优先级）
以下 2 项在 RFC 核验时被诚实记为后续体验微调（不影响核心正确性与 CI 全绿）：
1. `paperforge/plugin/src/main.ts:7927-7941`（`_openPaperVersionsModal`）：可按需补充 `versionsBackups` 兜底与 `isRestored` 透传（见 [FS-2026-007C](rfcs/FS-2026-007C-ocr-version-history-and-restore.md)）。
2. `paperforge/plugin/styles.css:10262`（`.pf-upgrade-metrics`）：当前为 `repeat(3, minmax(0, 1fr))`，真机窄窗（`<=540px`）若显拥挤可加 `@container` 折行（见 [FS-2026-008A](rfcs/FS-2026-008A-vault-migration-barrier-and-rollback.md)）。

---

## 6. 给本地新会话 AI 助手的接力提示（可直接粘贴）

> 我刚从云端开发切换回本地 `PaperForge` 仓库（已拉取最新 `master`）。请先阅读 `docs/HANDOFF-LOCAL-DEV.md`、`AGENTS.md` 和 `docs/rfcs/README.md`。目前 31/31 份活 RFC 均处于 `verifying`（Wave 1 + Wave 2 共 140 项代码缺口已清零、全栈自动化测试已绿），接下来按 `docs/HANDOFF-LOCAL-DEV.md` 第 5 节的真机验收清单推进本地测试与问题修补；任何修复必须同步更新对应 `docs/rfcs/*.md` 并跑通 `python3 -I scripts/preflight.py`。
