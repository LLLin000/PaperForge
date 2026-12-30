# PaperForge-ocr 纯 Rust 独立引擎说明（`paperforge-ocr-rs v0.2.2`）

> **独立仓库**：`LLLin000/PaperForge-ocr`（`Apache-2.0`）  
> **锁定版本**：`v0.2.2`（`paperforge/plugin/src/services/companion-bins.ts` & `paperforge/integrations/pfocr/ocr-engine.lock.json`）  
> **宿主集成入口**：`crates/paperforge-daemon/src/{sdk_bridge.rs,ocr_artifact.rs,ocr_upgrade_eval.rs}`

`PaperForge-ocr` 是完全独立、零 Python 依赖的**纯 Rust 学术文献 OCR 后处理、版面排序、图文归属与 Markdown 投影引擎**（二进制名 `paperforge-ocr-rs`）。自 **PaperForge v2.1.11（ADR-024）** 起，`paperforge-ocr-rs` 正式取代历史 42.7K 行 Python V3 OCR 与旧版 `paperforge_ocr` Python Wheel，成为全栈唯一 OCR 引擎。

---

## 1. 核心定位与设计原则

| 原则 | 说明 |
| :--- | :--- |
| **100% Zero-Python 纯 Rust 单二进制** | 彻底移除 Python 运行时、`pypdfium2` 桥接、PyInstaller 打包与旧版宿主适配层；通过 6 平台预编译二进制随 `companion-bins.ts` 自动安装至 `~/.paperforge/bin/paperforge-ocr-rs(.exe)`。 |
| **R0–R4 影子等价性验证** | 在真实学术论文语料上通过 R0–R4 影子等价门禁：较旧版 Python V3 提速 **`1.7×–2.75×`**，重跑实现 **`20/20` 字节级完全确定性**。 |
| **内置 ML 仲裁模型束（零外挂配置）** | `v0.2.2` 内嵌轻量化仲裁权重并正式退役旧版 `geom_only` 规则开关；修复 IMRaD 章节判定与 `seam1_role` 特征，规则层仅作为结构边界护栏而非反向覆盖高置信度 ML 判定。 |
| **离线 `native_pdf` + 可选云端 OCR** | 原生数字 PDF 支持纯本地零 API 费 `native_pdf` 提取；扫描版 PDF、复杂多栏公式与高精度配图裁剪支持接入云端 `paddleocr` / `mineru`（BYOK）。 |
| **Tier-0 真值缓存与零费本地升级** | 原始识别块永久保存在 `<vault>/.paperforge/ocr/<KEY>/`，未来 `paperforge-ocr-rs` 算法升级后可本地零 API 费用重建目录、Markdown 与图表裁剪。 |

---

## 2. 5 层冻结 IR 与固定阶段顺序

`paperforge-ocr-rs` 内部执行严格的 5 层冻结中间表示（`L1 → L5`）与 4 种显式坐标空间（`PROVIDER`、`PDF_USER`、`PAGE_NORMALIZED`、`RASTER`），并维持固定阶段顺序（下游严格依赖上游写入的候选角色与归属字段）：

```text
L1 Observation  (RawDocument / RawBlock — preparsed / native_pdf / paddleocr / mineru)
  ▼
L2 Evidence     (DocumentBlueprint + PDF 原生字块/矢量线 + L2 evidence_cache.json)
  ▼
L3 Candidate    (XY-Cut++ 多栏重排 → seed_roles → pre_match_normalize)
  ▼
L4 Decision     (figure/table 匹配与冲突消解 → post_match_normalize → apply_object_writebacks)
  ▼
L5 Projection   (write inventory → extract bbox-expanded crops → render fulltext.md + result-hash.txt)
```

### 核心不变量
1. **`writeback before write_inventory`**：`apply_object_writebacks` 必须在落盘前将 `associated_text_block_ids` 写入内存图表清单。
2. **基于候选角色匹配**：图文匹配读取 `role_candidate → role → seed_role`，确保在最终角色固化前看见图注候选。
3. **`figure_inner_text` 归属图片而非正文**：坐标轴标签、子图编号、列线图变量名等图内文字通过 `_object_owner_id` 驱动裁剪框自动扩展并合并进裁出图片，绝不作为散乱正文输出在图片下方。
4. **4 宏观区 + 强锚定 `REFERENCES`**：仅保留 `FRONTMATTER`、`ABSTRACT`、`BODY`、`REFERENCES` 四态，致谢/附录可干净退出参考文献岛恢复正常标题层级。

---

## 3. 与 `paperforge-daemon` 及伴生生态的集成

### 3.1 `paperforge-daemon` 调度链
- **二进制探测**：`crates/paperforge-daemon/src/sdk_bridge.rs` 优先读取 `PAPERFORGE_OCR_BIN`，其次探测同级 `~/.paperforge/bin/paperforge-ocr-rs(.exe)`。
- **端到端流水线**：原生 Rust `ocr` 任务按 **`paperforge-ocr-rs` 解析 → `build_memory_db`（写入 `paperforge.db`）→ `maybe_trigger_auto_embed`（`paperforge-embed` 增量向量）** 自动闭环。
- **结构升级与冲突处理**：
  - `ocr.upgrades` / `paperforge-daemon ocr-upgrades` 扫描受新引擎版本影响的论文（基于 `ocr_upgrade_eval.rs`）；
  - `ocr.rebuild_structure` 复用本地 Tier-0 真值零费用重建派生结构；
  - `sdk.ocr.capability` / `sdk.ocr.doctor` / `sdk.ocr.providers` 提供实时只读诊断，供 Obsidian Settings Tab 3 与 OCR 诊断弹窗消费。
- **同级复用**：`PaperForge-trans v0.4.4` 直接复用同级 `paperforge-ocr-rs` 执行翻译前版面解析，消除重复维护。

---

## 4. `paperforge-ocr-rs` 独立 CLI 速查

`paperforge-ocr-rs` 完全脱离 Obsidian 与 Zotero，可在任何终端或流水线中独立调用：

```bash
# 自检引擎版本、PDF 后端与内置仲裁模型完整性
paperforge-ocr-rs doctor --json

# 列出可用 OCR Provider（preparsed / native_pdf / paddleocr / mineru）
paperforge-ocr-rs providers --json

# 解析单个 PDF / 原始结果并生成标准 DocumentBundle
paperforge-ocr-rs parse <source> --bundle <bundle_dir> [--pdf <pdf_path>]

# 基于已有 Tier-0 raw/ 与 L2 缓存零费用本地重建结构与图表
paperforge-ocr-rs rebuild <bundle_dir> [--pdf <pdf_path>]

# 导出纯净 GFM 或 Obsidian Markdown 投影
paperforge-ocr-rs export <bundle_dir> --output <out_dir> [--format gfm|obsidian]

# 检视产物健康状态与冻结 IR Schema
paperforge-ocr-rs inspect <bundle_dir>
paperforge-ocr-rs schema
```

---

## 5. 下游契约与相关文档

`paperforge-ocr-rs` 输出的 `DocumentBundle` 经 `crates/paperforge-daemon/src/ocr_artifact.rs` 投影后，完整满足 PaperForge 的 8 项下游契约（`result-hash.txt` 发布门禁、版本记录、`materialization.provenance.json`、`render audit`、防漂移备份、`body_units`/`object_units` 检索单元以及精确 PDF 坐标回跳）：

- OCR 对象生命周期契约：[docs/OBJECT-LIFECYCLE-CONTRACT.md](../OBJECT-LIFECYCLE-CONTRACT.md)
- Reconcile 扩展契约：[docs/RECONCILE-EXTENSION-CONTRACT.md](../RECONCILE-EXTENSION-CONTRACT.md)
- 活 RFC：[FS-2026-001A（OCR 执行与自动向量）](../rfcs/FS-2026-001A-ocr-execution-and-auto-embed.md)、[FS-2026-007C（OCR 版本历史与回滚）](../rfcs/FS-2026-007C-ocr-version-history-and-restore.md)
- 历史 v1/Python 时代 OCR 审计留档：[docs/archive/README.md](../archive/README.md)
