# PaperForge-ocr 独立引擎与伴随打包说明

> 独立仓库：`LLLin000/PaperForge-ocr`（Apache-2.0） | 宿主适配入口：`paperforge/integrations/pfocr/` | 引擎锁文件：`paperforge/integrations/pfocr/ocr-engine.lock.json`

`PaperForge-ocr` 是从 PaperForge 宿主中抽离重构的**独立、无宿主耦合、ML-First** 学术文献 OCR 后处理、版面排序、图文归属与 Markdown 投影引擎。PaperForge 通过伴随 Wheel（Companion Wheel）机制将其作为标准可插拔引擎引入，所有后续 OCR 算法、模型权重与性能优化均在 `PaperForge-ocr` 仓库中独立迭代。

---

## 1. 定位与核心设计原则

| 原则 | 说明 |
| --- | --- |
| **独立与零宿主硬编码** | `paperforge_ocr` 包内部不导入 `paperforge`、不依赖 Zotero Key、Obsidian Vault 布局或宿主数据库，仅通过标准 `DocumentBundle` 目录与通用 `project_bundle()` 接口对外交互。 |
| **Apache-2.0 纯 `pypdfium2` 主路径** | 默认 PDF 后端为纯 `pypdfium2` + `pypdfium2.raw` C 绑定（`PdfiumBackend`），具备 TeX 字体矩阵缩放、文本对象指针缓存与递归 Form XObject 矢量线提取能力；核心依赖零 `PyMuPDF`（AGPL）与零 `pdfplumber`。 |
| **ML-First 仲裁原则** | 剥离易互相冲突和污染特征的传统启发式规则库，规则层仅作为 ML 模型的结构边界护栏与显式降级保障，不再反向限制或覆盖高置信度 ML 判定。 |
| **4 宏观区 + 强锚定 `REFERENCES`** | 取消独立的 `BACKMATTER` 宏观区，宏观区简化为 `FRONTMATTER`、`ABSTRACT`、`BODY`、`REFERENCES` 4 个状态；参考文献区作为强锚定岛识别，尾部致谢/附录可干净退出回 `BODY` 按正常标题层级渲染。 |
| **宿主侧显式隔离与一键回退** | PaperForge 仅在 `paperforge/integrations/pfocr/` 维护薄适配层，旧版内置管线完整隔离于 `*_legacy`；随时可通过环境变量 `PAPERFORGE_OCR_ENGINE=legacy` 零风险回退。 |

---

## 2. 系统架构与 5 层冻结 IR 管线

`PaperForge-ocr` 内部以 5 层不可变冻结 IR（`paperforge_ocr.ir`）与 4 种显式坐标空间（`PROVIDER`、`PDF_USER`、`PAGE_NORMALIZED`、`RASTER`）严格串联，杜绝隐式坐标混用与跨阶段脏写：

```text
L1 Observation (RawDocument / RawBlock)
  │  providers/: preparsed / paddleocr / mineru
  ▼
L2 Evidence (DocumentBlueprint / PdfNativeHints)
  │  pdf/: PdfiumBackend + evidence/pdf_spans.py + evidence/blueprint.py
  ▼
L3 Candidate (BlockCandidate / MediaCandidate)
  │  layout/: xy_cut_plus_order + semantics/seed_roles.py
  ▼
L4 Decision (ResolvedDocument / FigureInventory / TableInventory / DecisionRecord)
  │  arbiter/hybrid.py (ONNX+NPZ) + association/ + materialization/
  ▼
L5 Projection (DocumentBundle -> exports/ + quality/ + result-hash.txt)
     export/: GFM / Obsidian 投影，由宿主适配器映射至 PaperForge 契约
```

### 核心子模块速查

| 包路径 | 核心职责 |
| --- | --- |
| `paperforge_ocr.ir` | 5 层冻结数据模型（`L1`–`L5`）、4 种显式坐标空间变换与 JSON Schema 导出 |
| `paperforge_ocr.pdf` | `PdfBackend` 抽象与 `PdfiumBackend`（默认），支持 TeX 字体缩放、C 级缓存、位图裁剪 |
| `paperforge_ocr.evidence` | PDF 原生字块/矢量线提取、`xy_cut_plus_order`、4 状态 Viterbi 宏观分区 |
| `paperforge_ocr.providers` | 可插拔 Provider 契约（`preparsed`、`paddleocr`、`mineru`），内置 `urllib` 零外依传输回退 |
| `paperforge_ocr.layout` | 多栏与嵌套容器阅读顺序重排（`merge_box_content` → `order_document_blocks`）与冲突诊断 |
| `paperforge_ocr.semantics` | 种子角色标注、非破坏性门控与规范化（无 `BACKMATTER` 污染） |
| `paperforge_ocr.arbiter` | `HybridArbiter` 与内置 `2026.12.05-v2-depolluted` 轻量化 ONNX+NPZ 权重束 |
| `paperforge_ocr.association` | 图表盘点、跨页图表配对、资产冲突消解、`apply_object_writebacks` 与 `figure_inner_text` 归属 |
| `paperforge_ocr.materialization` | 图表裁剪（随 `_object_owner_id` 自动扩展边界合图）、表格 GFM/HTML 规范化与公式清理 |
| `paperforge_ocr.export` | 纯净 GFM Markdown 渲染、结构索引及通用 `project_bundle()` 投影器 |
| `paperforge_ocr.quality` | `HealthSummary`、6 项就绪度门禁、IR 级一致性审计与哈希绑定人工反馈 sidecar |
| `paperforge_ocr.storage` | 不可变 `raw/` 仓、Windows 原子提交重试、L2 `evidence_cache.json` 二级证据缓存 |

---

## 3. 关键解析与模型机制

1. **多栏与复杂版面排序（`xy_cut_plus_order`）**：
   - 先过滤页眉页脚等装饰性 `chrome` 块，避免横跨页边的噪声污染 X 轴投影切分；
   - 结合居中跨栏标题、窄栏沟槽检测与 PDF 原生垂直分隔线（`PageVectorLayout.v_rules`）确定栏序；
   - 在阅读顺序排序前先执行 `merge_box_content`，保持图文容器原子性。
2. **去污染 ML 仲裁模型束（`2026.12.05-v2-depolluted`）**：
   - 随 wheel 内置 `manifest.json`、`mobilenetv3_small_s16.onnx` 与 `ocr_arbiter_heads.npz`；
   - 包含 `seam1_role`（51 维特征，去除了生物信息正则噪声污染）、`same_figure`、`inner_text`、`asset_real_fig`（14 维）等仲裁头；
   - 对无法触发局部裁剪或缺少 PDF 的场景自动退化并显式记录在 `quality/health.json`。
3. **图表合图与归属防冲突**：
   - `figure_inner_text`（坐标轴标签、子图编号、列线图变量名等）不再作为正文散落输出，而是通过 `_object_owner_id` 驱动裁剪边界自动扩展，直接合并进裁出的图片；
   - 通过 `resolve_media_asset_conflicts` 与确定性排序 `table_id` 消除同一图像资产被图/表双重认领的问题。

---

## 4. 实测质量与性能基准

以下数据来自 `PaperForge-ocr` 的 **187 篇双轨评测**（Track A：对比 Legacy v1；Track B：对比 Raw OCR）及 **300 篇极端语料压测**（均在禁用 `PyMuPDF`/`fitz` 的纯 `PdfiumBackend` 下测得）：

| 指标维度 | 实测结果 |
| --- | --- |
| **角色分类精度（E1 Role Macro-F1）** | `0.7451`（Raw OCR）→ **`0.9768`**（+23.17 pt） |
| **页眉页脚抑制率（Chrome Suppression）** | **`100.00%`**（Blind-100 与 Track B） |
| **`inner_text` 泄漏率 / 正文召回** | 泄漏 `68.94% -> 19.70%`，正文召回 **`98.27%`** |
| **完整配图率 / 表格配对（SoM）** | `complete_figure`：`0.0274 -> 0.6381`；`table_pairing`：**`0.6341`** |
| **多栏逆序跳变（R→L Jumps）** | Blind-100 均值 **`0.55`** 次/篇，E1-30 **`0.00`** 次/篇 |
| **冷启动后处理速度（`v2_postprocess_only`）** | P50 **`215.76 ms/pg`**、Mean **`239.47 ms/pg`**、P95 **`398.51 ms/pg`**（5.55x 提速） |
| **热重建速度（`v2_rebuild_cached`）** | P50 **`106.12 ms/pg`**（11.29x 提速，命中 L2 `evidence_cache.json`） |
| **内存峰值（Peak RSS）** | **`210.2 MB`**（较旧版 `PyMuPDF` v1 降低 42%） |
| **稳定性与确定性** | 300 篇极端压测 **0 崩溃 / 0 慢拖尾**；Blind-100 一致性 **100/100**；重跑字节确定性 **20/20** |

---

## 5. PaperForge 宿主适配层与下游契约

PaperForge 宿主侧通过 [paperforge/integrations/pfocr/](../../paperforge/integrations/pfocr/engine.py) 无缝对接 `paperforge_ocr`：

- **引擎路由接缝**：
  - [engine.py](../../paperforge/integrations/pfocr/engine.py)：`resolve_ocr_engine()`、`is_pfocr_available()`、`load_ocr_engine_lock()`；包入口 `__init__.py` 对 `adapter.py` 采用懒加载（`__getattr__`），确保在未安装 `paperforge_ocr` 的安装引导期也能安全导入 `runtime_installer` 与 `versioning`。
  - [ocr.py](../../paperforge/worker/ocr.py) 的 `postprocess_ocr_result()` 与 [ocr_rebuild.py](../../paperforge/worker/ocr_rebuild.py) 的 `rebuild_derived_for_key()` 在入口处分派；`legacy` 实现完整保留为 `*_legacy`。
- **8 大下游契约兼容**：
  - [adapter.py](../../paperforge/integrations/pfocr/adapter.py) 调用 `parse_document()` / `derive_document()` 生成位于论文目录 `.pfocr-bundle/` 的标准 `DocumentBundle`（用于 L2 缓存复用），再经 `_project_bundle_to_paperforge_dir()` 投影输出，完整满足 PaperForge 既有契约：
    1. `ocr_hash`（`result-hash.txt` 与 pending 清理）
    2. `ocr_versions`（`raw_version` / `derived_version` 与 `ocr_engine_version` 记录）
    3. `materialization.ocr`（`materialization.provenance.json`）
    4. `validate_ocr_meta`
    5. `render_audit`（`CLEAN` 状态校验）
    6. `fulltext_reconciliation` & `ocr_fulltext_state`（重建前防漂移自动备份）
    7. `retrieval.units`（Body + Figure/Table 检索单元构建）
    8. `pdf_grounding`（精确 PDF 坐标回跳）

---

## 6. 启用、切换、回滚与独立 CLI 使用

### 6.1 在 PaperForge 中控制引擎开关

通过环境变量 `PAPERFORGE_OCR_ENGINE` 控制（大小写不敏感）：

| 取值 | 行为 |
| --- | --- |
| `auto` 或未设置（**默认**） | 若当前运行时已安装 `paperforge_ocr`，自动使用新版 **`pfocr`** 引擎；否则静默回退至 `legacy`。 |
| `pfocr` | 强制使用 `paperforge_ocr`；若未安装则 Fail-Closed 抛出 `RuntimeError`。 |
| `legacy` | 强制切回 PaperForge 原生旧版 OCR 管线（应急回滚或对照基准时使用）。 |

在激活的 PaperForge 运行时中检查当前引擎状态：

```bash
python -c "from paperforge.integrations.pfocr.engine import is_pfocr_available, resolve_ocr_engine; print(is_pfocr_available(), resolve_ocr_engine())"
```

### 6.2 `paperforge-ocr` 独立 CLI

安装该 wheel 后可直接独立使用 `paperforge-ocr` 命令行工具：

- `paperforge-ocr doctor --json`：自检 `PdfiumBackend`、ONNX Runtime 与内置模型完整性（`manifest.json` 校验）。
- `paperforge-ocr providers --json`：查看可用 OCR Provider（`preparsed`、`paddleocr`、`mineru`）。
- `paperforge-ocr parse <source> --bundle <bundle_dir> [--pdf <pdf_path>]`：从原始输入解析并构建完整 `DocumentBundle`。
- `paperforge-ocr rebuild <bundle_dir> [--pdf <pdf_path>]`：基于不可变 `raw/` 与 L2 缓存毫秒级重跑派生产物。
- `paperforge-ocr export <bundle_dir> --output <out_dir> [--format gfm|obsidian] [--mirror-root-markdown]`：将 `DocumentBundle` 投影为独立交付目录。
- `paperforge-ocr inspect <bundle_dir>` / `paperforge-ocr schema`：检视产物健康状态与冻结 IR JSON Schema。

---

## 7. 伴随双 Wheel 打包与 3 步日常更新流程

### 7.1 伴随打包与安装机制

- **版本锁文件**：[ocr-engine.lock.json](../../paperforge/integrations/pfocr/ocr-engine.lock.json) 精确锁定 `package`、`version`、`repo`、`tag`、`commit_sha`、`wheel_filename`、`compat_protocol`、`model_bundle_version` 与 `wheel_sha256`。
- **依赖指纹联动**：[versioning.py](../../paperforge/core/versioning.py) 的 `compute_deps_lock_hash()` 将 `ocr-engine.lock.json` 的 `(version, wheel_sha256)` 纳入运行时锁哈希，确保 OCR 升级后能准确触发增量同步。
- **CI 自动合入（[.github/workflows/publish.yml](../../.github/workflows/publish.yml)）**：
  - **Gate 3**：优先从 `LLLin000/PaperForge-ocr` 对应 Release 下载伴随 wheel（无 Release 时按 `commit_sha` 源码确定性构建），强制核验 `wheel_sha256` 一致、核验 `paperforge-*.whl` 内含锁文件，并在干净隔离环境中执行 `import paperforge, paperforge_ocr, openai, sqlite_vec` 冒烟；
  - **Gate 4**：将 `paperforge-*.whl` 与 `paperforge_ocr-*.whl` 一并上传至 PaperForge Release，并统一写入 `checksums.txt`。
- **客户端缓存与零重复下载（[runtime_uv.py](../../paperforge/runtime_uv.py) & [runtime_installer.py](../../paperforge/runtime_installer.py)）**：
  - 安装器根据锁文件通过 `download_companion_release_wheel()` 下载伴随 wheel，同时强制校验 `checksums.txt` 与 `expected_sha256`；
  - 若本地 wheel 缓存目录已存在且 SHA-256 匹配，直接 **0 字节命中缓存**，保留 PaperForge 小版本补丁约 2 秒快更体验，并把最终 `ocr_engine_version` 原子写入 `~/.paperforge/runtime/pointer.json`。

### 7.2 以后更新 OCR 的 3 步标准 SOP

1. **在 `PaperForge-ocr` 独立仓库开发与发版**：修改代码/模型、更新版本号、运行 `ruff check` + `pytest`，提交并打 `vX.Y.Z` tag 推送触发 `Release` 工作流。
2. **在 PaperForge 仓库刷新锁文件**：
   ```bash
   python scripts/bump_ocr_engine.py --ocr-repo <path-to-PaperForge-ocr>
   ```
   （或直接对照 `PaperForge-ocr` Release 的 `checksums.txt` 更新 [ocr-engine.lock.json](../../paperforge/integrations/pfocr/ocr-engine.lock.json) 中的 `version`、`tag`、`commit_sha`、`wheel_filename` 与 `wheel_sha256`。）
3. **提交并发布 PaperForge**：提交更新后的锁文件并按既有流程发布 PaperForge，CI 与客户端安装器将自动完成校验、打包与无感升级。
