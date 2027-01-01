# PaperForge 新手入门指南（`v2.1.14`）

> 三分钟跑通第一批文献。PaperForge **零 Python 前置**、**Zotero 原库全程只读**，核心阅读与检索功能免费本地可用。

---

## 3 分钟快速开始

### 第 1 步：安装插件并启动引擎

1. 在 Obsidian 桌面端（`>= 1.11.4`）通过 **BRAT** 添加 `https://github.com/LLLin000/PaperForge`，或从 [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) 下载 `main.js`、`manifest.json`、`styles.css` 放入 `<vault>/.obsidian/plugins/paperforge/` 并启用。
2. 首次打开会弹出欢迎窗口，勾选同意下载本地辅助服务后，点击 **「开始引导设置」**（也可随时通过命令面板 **「打开 PaperForge 设置控制中心」** 进入）。
3. 在 **设置 → PaperForge → 概览** 点击 **「一键启用引擎并同步文献库」**，插件会自动下载并校验 `paperforge-daemon` 及 4 个纯 Rust 组件到 `~/.paperforge/bin/`：
   - `paperforge-ocr-rs`（`v0.2.2`）：PDF 文本与版面解析
   - `paperforge-trans`（`v0.4.4`）：实时双语翻译
   - `paperforge-fetch`（`v0.1.7`）：多源文献抓取与 WebVPN 会话
   - `paperforge-embed`（`v0.2.0`）：本地语义向量检索

> 如果公司/校园网无法直连 GitHub 下载后台服务，可在插件设置中导入离线安装包（仅接收校验合法的可执行文件，详见 [故障排除](troubleshooting.md#7-后台服务缺失或被杀毒软件--windows-defender-隔离)）。

### 第 2 步：关联 Zotero

1. 打开 **设置 → PaperForge → Zotero**，确认已自动识别到包含 `zotero.sqlite` 和 `storage/` 的目录（如未识别可手动选择文件夹）。
2. PaperForge 使用**只读快照**直连 `zotero.sqlite`，**不需要 Better BibTeX**，也不会锁死或修改你的 Zotero 数据库和原始 PDF。
3. 勾选你想导入的 Zotero 集合（首次同步需要明确选择范围，避免一次性导入过大文库）。

### 第 3 步：配置 OCR（核心步骤）

OCR 决定了 PaperForge 能否准确拆出章节大纲、图表、表格、双语译文和原文溯源坐标。打开 **设置 → PaperForge → 解析与检索**，按你的 PDF 类型三选一：

| 引擎 | 费用与密钥 | 适用场景 | 建议 |
| :--- | :--- | :--- | :--- |
| **`native_pdf`（本地）** | **免费 · 免密钥** | 现代电子版 PDF（文字可选中、排版规整） | 零配置立即可用，适合先跑通流程 |
| **`PaddleOCR`（云端）** | 百度 AI Studio **每日免费额度**，需填 Token | 扫描版 PDF、双栏论文、表格与公式较多的文献 | 多数个人研究者首选，复制 Token 粘贴即可 |
| **`MinerU`（云端）** | 需填 MinerU API Token | 对复杂公式、学术版面还原要求更高的 PDF | 与 `PaddleOCR` 互补按需切换 |

> 复制 API Token 时多带了 `Bearer`、引号、空格或换行也没关系，快速填 Key 弹窗会自动帮你清洗；所有密钥均加密存入系统凭据管理器（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service），不会明文写入仓库或配置。

### 第 4 步：同步第一批文献

1. 点击同步后，PaperForge 会生成 `Bases/PaperForge Hub.base` 并为每篇文献创建干净的 Markdown 笔记。
2. 同步完成后，本地 `paperforge-embed` 会立刻基于标题与摘要生成 `:meta_abstract` 语义索引——**第一天不跑 OCR 也能中英跨语种搜索**。
3. 在文献库勾选几篇有 PDF 的论文，点击 **「建立索引」** 即可体验 `OCR → 结构记忆 → 正文向量` 完整流程。

---

## 文献自动下载的能力边界（提前说清楚）

PaperForge 会尽最大努力帮你省下找 PDF 的时间，但不会做夸大承诺。实际下载边界如下：

- **开放获取（OA）论文**：自动检索并下载全文 PDF（支持 PubMed Central、OpenAlex 等开源渠道）。
- **付费论文（有高校权限）**：在校园网直连或完成 **WebVPN 登录** 后，可自动走机构通道抓取 PDF。
- **学校未订购 / 无权限论文**：任何工具都无法突破授权限制，这类论文需要你在浏览器手动获取后放回 Zotero。
- **出版商随机反爬风控（403 / 429 / 验证码）**：属于学术出版网站的客观常态。PaperForge 会合理控制请求频率并在失败时如实提示；遇到拦截时，点击在 Chrome 中完成人机验证后再重试单篇即可。

---

## 4 种用户身份：选对你的抓取通道

在 **设置 → PaperForge → 抓取** 中，按你的真实网络环境选择对应方式：

| 身份类型 | 典型场景 | 实际效果 |
| :--- | :--- | :--- |
| **① 校外 · 无高校权限** | 毕业后、独立研究者、未绑定高校账号 | 仅走开源 OA 与公开数据源（`oa_only`），免费论文自动下，付费论文需手动补 PDF |
| **② 校内 · 校园网直连** | 连接学校办公室 / 实验室 / 宿舍有线或 Wi-Fi | 选择「校园网」模式，无需 WebVPN 登录即可尝试直接获取机构已订购论文 |
| **③ 校外 · 高校 WebVPN** | 在家 / 出差通过学校 WebVPN 访问期刊 | 选择你的学校并点 **「Chrome 登录」**，登录后建议运行 **「实测通道是否真生效」** 确认三层状态 |
| **④ 自有代理 / 机构 TDM 密钥** | 使用代理网络，或已申请 OpenAlex / Elsevier / Wiley / Springer API 密钥 | 填入代理或对应密钥后，系统会在抓取时优先复用官方合规通道 |

> 只在本地看到“已保存登录态”并不等于通道一定可用——点击实测看到真正拉通校内页面，才算 WebVPN 有效。

---

## 界面 6 个设置分页速览

| 分页 | 负责什么 |
| :--- | :--- |
| **概览** | 总体状态、一键启用引擎、快捷同步与引导入口 |
| **Zotero** | Zotero 目录、集合导入范围、期刊指标（EasyScholar） |
| **解析与检索** | OCR 引擎（`native_pdf` / `PaddleOCR` / `MinerU`）、本地或云端向量索引 |
| **阅读与翻译** | 阅读主题/暗色保真、默认翻译视图、翻译模型或本地 Ollama |
| **抓取** | 机构访问模式、学校 WebVPN、Chrome 登录、代理与出版商密钥 |
| **存储与维护** | `文献库体检`、空间占用、回收站恢复、AI/MCP 接入、诊断导出 |

---

## 遇到问题去哪找帮助

- **应用内 `? 使用指南`**：在设置控制中心顶部随时点开四步速查弹窗，不用离开 Obsidian。
- **应用内 `反馈问题`**：自动收集运行日志并做**严格脱敏**（剔除 API Key、邮箱、本机用户名路径与长正文），生成可检查的诊断 `.zip` 压缩包后再提交。
- **常见问题手册**：直接查阅 [故障排除（docs/troubleshooting.md）](troubleshooting.md)，按 12 类真实报错逐项定位。
- **完整功能手册**：查阅 [用户使用手册（docs/user-manual.md）](user-manual.md)。
