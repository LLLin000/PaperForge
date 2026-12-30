# PaperForge v2.0.37 Release Candidate 验收报告

> 日期：2026-12-15  
> 候选版本：`2.0.37`（`chore/rc-2.0.37`，基于 `master` 的 RC 收敛提交）  
> 结论：**Automated RC gates PASS；正式发布前仍需 Owner 完成 3 项人工/真机确认**（物理中文 IME、操作系统级 URI 打开、真实文件浏览器右键菜单点击）。

---

## 1. RC 范围与原则

本轮只做发布候选收尾，不开展泛化重构、不扩张产品契约数量、不改变 OCR/检索核心架构：

- **RC-0**：恢复 `master` 全绿，修复最低支持宿主 Obsidian 1.11.4 的协议真机 E2E。
- **RC-1**：高风险数据安全验收（state-seq 写入、prune、运行时安装/失败隔离、旧库升级保留）。
- **RC-2**：真实日常工作流验收（引用补全 IME、深链、文件多选批量 OCR、明暗主题/窄侧栏、完整科研流程）。
- **RC-3**：候选产物构建、全新安装、v2.0.36 → 候选升级、失败回滚、wheel 干净环境安装演练。

约束：使用隔离夹具与合成旧库副本，不对生产文献库执行破坏性操作；不发布 tag、不更新本地真实库运行时。

---

## 2. RC-0：master 全绿与最低宿主兼容

### 根因

Obsidian 1.11.4 的 workspace 协议 API 形态与 1.15.x 不同：

- 1.11.4：`workspace.protocolHandlers` Map + `window.OBS_ACT`
- 1.15.x：`workspace.protocolHandler.dispatch()`

`PDF-011`/`UI-012` 的 E2E 直接访问 `app.workspace.protocolHandler`，在最低版本矩阵读取 undefined 导致两个用例失败；**生产插件使用公开 API `registerObsidianProtocolHandler`，路由本身正常**。

### 修复（PR #488）

- 在 E2E 中集中添加跨版本 `installProtocolDispatchAdapter()`：
  - 优先 `workspace.protocolHandler.dispatch`
  - 其次 `window.OBS_ACT`
  - 回退 `workspace.protocolHandlers.get("paperforge")`
- 统一传入 `action: "paperforge"`（真实 Obsidian 会把查询 `action` 覆写为协议名，子动作走 `target`）。
- 同步把 release notes 中的示例链接从旧 `action=` 改为 `target=`；仓库检索确认无其他旧链接生产者。

### 验证

- 本地 Obsidian 1.11.4（installer 1.11.4）：`PDF-011` + `UI-012` **2 passing**。
- PR #488 全量 CI 通过；另触发完整非 PR 矩阵 run `49487482620`，`H1 — Obsidian Runtime & Core (earliest, installer=latest)` **success**，`latest` 同时 success。
- 生产代码未变更；`npx tsc --noEmit`、`tests/commands.test.ts` + `tests/pdf-annotator.test.ts` **33 passed**。

---

## 3. RC-1：高风险数据安全验收

| 契约 | 验收动作与证据 | 本轮结果 |
| --- | --- | --- |
| `STO-009` | 并发子进程 4×8 次 `bump_state_seq_in_dir` 后 seq 精确 = 32 且 JSON 合法；注入 `os.replace` 失败保持原文件字节且清理临时文件；损坏文件可恢复为合法 JSON；无残留 `.tmp` | **COVERED** |
| `LIB-010` | 保留 active 文献；未带 PaperForge 溯源的普通 Markdown 用户目录不再被当作孤立文献；真正的孤立 workspace 经回收站移走并可 restore；`move_to_trash_atomic` 注入 `PermissionError` 时目录原地保留、`failed_keys` 正确；空 key 集合拒绝清理 | **COVERED** |
| `RT-014` | runtime 安装 publish 失败注入 `OSError("disk full")`：旧 pointer 原样保留、候选目录清理、vault 数据字节不变；runtime 路径被文件阻挡返回 `runtime.directory_failed` | **COVERED** |
| `RT-016` | 在隔离 home 下执行首装 + force 重装，vault 中 `data.json`（含未知键）、`paperforge.json`、用户笔记、备份目录字节摘要前后完全一致 | **PARTIAL**（运行时重装/失败隔离已测；真实 Obsidian 插件卸载重装 GUI 流程未自动化） |
| `RT-009` / `STO-003` | 合成旧布局 vault（`System/PaperForge` + flat `paperforge.json`）升级：配置切到 `.paperforge`；用户笔记、annotations.jsonl、reading-log.jsonl、插件 data.json、备份字节保持不变；随后 rollback 仍保持用户数据不变 | **PARTIAL**（合成旧库升级/回滚有 L2 证据；真实大规模库升级演练与真实宿主版本升级提示仍待补） |

实现变更：`paperforge/worker/prune.py` 的 `_has_workspace_provenance()` 收紧：非空目录若只包含普通 Markdown 且没有 `paperforge`/`zotero_key` 标记，则视为用户自治目录保留，而不是仅凭目录名形如 `KEY - Title` 就清理。

验证命令：

- `python -m pytest tests/test_rc1_data_safety.py tests/unit/worker/test_prune.py -q` → **24 passed**
- `python -m pytest tests/unit/worker/test_prune.py tests/unit/services/test_sync_service_prune.py tests/test_runtime_installer.py tests/unit/test_data_safety_and_settings.py tests/test_reconcile.py -q` → **71 passed**
- `python -m pytest tests/test_ci_shard_map.py -q` → **4 passed**

---

## 4. RC-2：真实日常工作流验收

### 自动化证据

| 项目 | 证据 | 状态 |
| --- | --- | --- |
| 引用补全键盘/IME | 真实 Obsidian E2E：`[@` 补全、Tab 接受、弹层关闭、单右括号；Chromium `Input.imeSetComposition` 组合输入不打断；单测 + 插件测试 | 已覆盖自动路径；物理中文 IME 待人工 |
| 深链协议 | 真实宿主 `protocolHandler`/`OBS_ACT` dispatch：`open-companion`/`open-pdf`+page+ann、未知 target、缺 key、非法 page/ann、目标不存在、内部异常；Obsidian 1.11.4 与 1.15.1 均通过 | 已覆盖；OS 外部启动 `obsidian://` 待人工 |
| 多选批量 OCR 菜单 | 真实 workspace `files-menu` + 两个真实 `TFile`：生成去重后的 `(2)` 批量 OCR 项并请求 `[TSTONE001, TSTONE002]`；`editor-menu` 仅 Markdown 出现 Insert Citation；单测 + 真实宿主 E2E | workspace 事件路径已验证；真实文件浏览器 DOM 右键菜单点击待人工 |
| 明暗主题 / 窄侧栏 | 2.0.36 真实宿主截图与 300px 几何证据；2.0.37 未修改布局/主题 CSS 主规则（仅新增 PDF/引用补全相关规则） | 可复用；最终视觉确认可由 Owner 复核 |
| 完整科研流程 | CI `H1/H2`、`J-Matrix`、CLI-host acceptance、本地真实宿主 E2E（A01/A06/H1-H4/PDF/CITE/LIB/UI） | 自动矩阵通过（最终 RC PR CI 为准） |

### 需 Owner 人工确认

1. Windows/macOS 物理中文输入法（微软拼音 / 系统输入法）在真实 Obsidian 中输入 `[@` 与搜索 dock 的行为。
2. 从系统/外部应用实际打开 `obsidian://paperforge?target=...`（第二实例转发链路）。
3. 在真实文件浏览器中多选文献右键点击批量 OCR 菜单项（原生菜单 UI 层）。

---

## 5. RC-3：候选产物与发布演练

### 候选产物构建（本 RC PR HEAD 重建）

- `paperforge/plugin/main.js`（1,245,824 B，生产剥离 gallery）
- `paperforge/plugin/manifest.json`（318 B，version 2.0.37）
- `paperforge/plugin/styles.css`（501,348 B）
- `paperforge-2.0.37-py3-none-any.whl`（3,706,577 B；以发布 workflow 重建的 checksum 为准）
- Windows x64 `paperforge-daemon.exe`（4,093,440 B；其他平台由发布 workflow 构建）

### 演练结果（隔离目录，不触碰生产库）

使用脚本校验：旧版 v2.0.36 官方发布资产 checksum → 全新安装插件 → 从 v2.0.36 覆盖升级到候选并保留 `data.json`（含自定义未知键）→ 模拟损坏 main.js/manifest 的失败升级 → 回滚到候选备份 → 隔离 venv 安装候选 wheel 并导入校验版本。

结果摘要（隔离目录，不触碰生产库）：

- `versions`: 2.0.36 → 2.0.37 PASS
- `old_release_checksums`: checksums.txt 13 项与下载资产一致 PASS
- `clean_install`: manifest 2.0.37、minAppVersion 1.11.4 PASS
- `upgrade`: 用户笔记/annotations/reading-log/backup/paperforge.json/data.json 摘要完全不变 PASS
- `failed_update_rollback`: 损坏状态用户数据不变，恢复候选 main.js，data.json 不变 PASS
- `wheel_clean_install`: 隔离 venv 安装候选 wheel，`paperforge.__version__ == 2.0.37` PASS

候选产物 hash：

```json
{
  "main.js": "d4323895a8b8ca7da18f6683632c8a28a376a70c50c381648eb111a2ca54012e",
  "styles.css": "845f89f46592ca9e2035bc9ce8bc53ee3a5f279cf08deb93faeb10df4bf8c85f",
  "manifest.json": "564dd18ad9d80e70c58a04617d68b0a676aa442e5d1e704bedd92ec6e9db57fe",
  "paperforge-2.0.37-py3-none-any.whl": "97d0639beba0bd30d354af0212e7f8521d035145252d1027966b0f478d1e49d4",
  "paperforge-daemon-x86_64-pc-windows-msvc.exe": "2d595e2fae690bba765dcc33e7988c84e02259c1943a556ecc337e943535f483"
}
```

---

## 6. 契约与质量门禁

- 契约更新（本报告所在 RC PR，当前台账 `COVERED=122 PARTIAL=91 MISSING=12 DEFECT=0 RULE=1`）：
  - `STO-009` `MISSING → COVERED`
  - `LIB-010` `MISSING → COVERED`
  - `RT-014` `PARTIAL → COVERED`
  - `RT-016` `MISSING → PARTIAL`
  - `LIB-012` `MISSING → PARTIAL`（real-host workspace menu 已覆盖，文件浏览器 DOM 右键原生菜单仍待人工）
  - `RT-009` / `STO-003` 证据补充，保持 `PARTIAL`
- 不追求契约统计 100%；未充分验证的项目继续保留 `PARTIAL/MISSING`。
- 治理框架保持冻结，不再扩张；契约仅作为现有测试体系的索引与证据台账。

---

## 7. 残余风险与发布建议

**仍存在但非本轮阻断的缺口：**

- `LIB-012`：真实宿主 workspace `files-menu` + 真实 TFile 已验证，但原生文件浏览器 DOM 多选右键菜单点击仍建议 Owner 复核。
- `MEM-005` / `PERF-006/007/008`：SQLite per-conn 缓存峰值预算、snapshot/table_columns benchmark 可复跑脚本与预算门禁尚未固化。
- `A11Y-001/004`：修复后未跑明暗主题 axe 自动扫描。
- `RT-016`：真实 Obsidian 插件卸载/重装 GUI 流程未自动化。
- `CITE-009` / `UI-014`：物理系统中文输入法仍为人工验收项。
- 大规模真实库升级与长时间运行观察（建议发布后进入 1–2 周真实使用观察期）。

**建议：** 完成第 4 节 3 项人工确认（物理中文 IME、系统/外部 URI 打开、真实文件浏览器多选右键菜单点击）、确认 CITE-009/UI-012 无新增问题后，再将候选 commit 打 tag 发布 v2.0.37；不追加新功能。若人工确认发现问题，优先走小修补丁，不重开大范围重构。发布后建议进入 1–2 周真实使用观察期。
