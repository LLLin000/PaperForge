---
rfc_id: FS-2026-002B-webvpn-chrome-unlock-and-status-sync
title: "校园网 WebVPN 登录、Chrome 解锁与跨表面状态同步"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "229b67f9"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - FS-2026-002A-fetch-fuzzy-search-queue-and-filing
contracts:
  - "PBC-FETCH-WEBVPN"
---

# [FS] 校园网 WebVPN 登录、Chrome 解锁与跨表面状态同步 活 RFC 与闭环设计文档

> **文档角色**：PaperForge 校园网 WebVPN 认证、出版商人工 Chrome 解锁异步调度、诚实会话探针以及 Settings ↔ Floating Orb 双向状态同步的原子活 RFC（拆分自 `PF-20261229-fs-fetch-webvpn-closed-loop.md`）。
> **分工边界**：模糊检索、抓取队列、统一分类器、错误透传与项目归档归属 [FS-2026-002A-fetch-fuzzy-search-queue-and-filing.md](FS-2026-002A-fetch-fuzzy-search-queue-and-filing.md)；非阻塞调度与跨表面总线分别引用 `XC-2026-004` 与 `XC-2026-002`。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**（源自 `b6cc5188` 生产源码审计 `GAP-FETCH-01, 06, 10, 13, 16`）：
  1. `native.fetch.unlock`（等待人工 Chrome 登录）与 `native.fetch.configure` 跑在 Daemon `Immediate` 主线程，解锁期间卡死全站所有 RPC。
  2. `detect_chrome_session_ready` 仅检查目录存在即报绿灯（假绿），无法识别已过期/未初始化的 Chrome 会话。
  3. Settings Fetch 页的 `paperforge:fetch-status-changed` 广播未标记来源，触发自循环与轮询 3× 自放大；保存代理/出版商 Key 后不主动重测广播；Orb 解锁成功后不同步 Settings。
  4. WebVPN 状态徽章缺少 `.is-error` / `.is-idle` 与错误圆点样式。
- **端到端闭环体验目标**：
  - `unlock` / `configure` 100% 运行在 `Deferred` 工作线程且绝不阻塞 Daemon 主 RPC；Chrome 会话探针校验真实 JSON 有效性与过期时间；Settings 与 Orb 通过带 `detail.origin` 的单源节流广播双向同步（3s 轮询 / 最长 180s），并在解锁后自动触发单篇续抓。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（后端 / 前端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`main.rs`（`native.fetch.unlock` / `native.fetch.configure` 迁至 `Deferred`）、`tool_bridges.rs`（`detect_chrome_session_ready_in_dir`、`handle_unlock` / `handle_diagnostics` / `load_raw_school_presets` 超时保护）。
  - 前端（`paperforge/plugin/src/`）：`settings-v21-layout.ts`、`views/floating-orb.ts`、`styles.css`（WebVPN 徽章状态样式）。
- **Non-Goals**：
  - 不改动伴随仓 `paperforge-fetch` 内部学校 WebVPN 域名规则。
  - 搜索、抓取队列、项目归档与 Base/Companion 入口分类器归属 [FS-2026-002A-fetch-fuzzy-search-queue-and-filing.md](FS-2026-002A-fetch-fuzzy-search-queue-and-filing.md)（其中 `GAP-FETCH-08` 登录墙 Chrome CTA 联动本 RFC 提供的解锁能力）。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-002-cross-surface-state-ssot](XC-2026-002-cross-surface-state-ssot.md)：`paperforge:fetch-status-changed` 带 `origin` 防自循环广播契约。
  - [XC-2026-004-daemon-dispatch-cancel-lifecycle](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)：`Immediate` vs `Deferred` 分流、panic-safe `frame_sink` 与超时子进程回收。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流
- `Settings Fetch 页 / Orb 抽屉 / Base 登录墙` → 点击「登录 WebVPN / 打开 Chrome 解锁」 → `native.fetch.login`（非阻塞 spawn + 300ms 探活）或 `native.fetch.unlock`（`Deferred` 工作线程等待人工完成） → 诚实探针 `detect_chrome_session_ready_in_dir` 验证会话 JSON 有效期 → 跃迁时派发 `paperforge:fetch-status-changed`（含 `detail.origin`） → Settings / Orb 双向刷新，触发端自动续抓原文献。

### 2.2 前后端唯一共享状态机（SSOT）

| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `idle` | 未配置学校或未检测 WebVPN | `未连接` / `Idle`（`.is-idle`） | 选择学校、登录 WebVPN | `unlocking` |
| `unlocking` | `native.fetch.unlock` 在 `Deferred` 线程等待人工 Chrome 登录 | `等待 Chrome 登录…` | 取消等待 | `ready` / `expired` |
| `ready` | `webvpn_valid` 或 `detect_chrome_session_ready_in_dir == true`（JSON 有效未过期） | `已就绪` / `Ready` | 抓取、重测诊断 | `expired` |
| `expired` | `webvpn_expired` 或会话 JSON 过期/损坏 | `会话已过期` / `Expired`（`.is-error`） | 重新打开 Chrome 登录 | `unlocking` → `ready` |

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `native.fetch.status` | `Immediate`（零 spawn） | `{}` → `{ available, program, chrome_session_ready }` | `✅` |
| `native.fetch.unlock` | **`Deferred`（panic-safe `frame_sink`）** | `{ url?, doi?, channel?, wait?, timeout_secs? }` → `{ launched, completed, unlocked?, exit_code?, error? }` | `✅` |
| `native.fetch.configure` | **`Deferred`（避免冷加载阻塞）** | `{ school_id?, webvpn_base?, network_proxy?, *_api_key? }` → `{ updated_keys[], configured_keys }` | `✅` |
| `native.fetch.schools` | `Deferred` | `{ refresh?, query? }` → `{ schools[], total, cached }` | `✅` |
| `native.fetch.diagnostics` | `Deferred` | `{}` → `{ available, school_id, webvpn_valid, webvpn_expired, chrome_ready, proxy_url, configured_keys }` | `✅` |
| `native.fetch.login` | `Immediate`（非阻塞 spawn + 300ms 探活） | `{ kind: "webvpn" \| "publisher", url?, publisher? }` → `{ launched, kind, pid?, error? }` | `✅` |

- **错误码 → ERP 恢复映射**（遵守 `XC-2026-005`）：
  - `WEBVPN_EXPIRED` → `.is-error` 徽章 + 横幅 → 「校园网会话已过期，需重新登录」 → 「打开 Chrome 登录」。
  - `NEEDS_LOGIN` / `BLOCKED_BY_HOST` / `CAPTCHA_REQUIRED` → 横幅 + 解锁 CTA → 「该出版商需要浏览器验证」 → 「打开 Chrome 解锁」。
- **跨表面同步与三轴预算**（遵守 `XC-2026-002` / `XC-2026-003`）：
  - 配置持久化：`~/.paperforge-fetch/config.env` 原子写入，升级插件绝不覆盖用户学校、WebVPN 与出版商 Key。
  - 轮询预算：WebVPN 登录轮询单源节流（3s 一次、最长 180s），仅在状态跃迁时广播，杜绝 3× 自放大。
  - 并发安全：Chrome 解锁等待期间 Daemon 其余 RPC（Base / Settings / OCR）零卡顿。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · Wave 1 清零同步）

### 3.1 后端与跨端契约落地

| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **非阻塞 `Deferred` 调度（`GAP-FETCH-01`）** | `unlock(wait:true)` 与 `configure` 脱离主 RPC 线程并保证 `frame_sink` panic-safe | `✅` | `crates/paperforge-daemon/src/main.rs:1039-1058, 1101-1120`（单测 `fetch_unlock_and_configure_dispatch_deferred_off_rpc_thread`） |
| **B2** | **诚实 Chrome 会话探针（`GAP-FETCH-16`）** | 替换裸目录存在检查，校验会话 JSON 有效性与过期时间及 Profile 初始化文件 | `✅` | `crates/paperforge-daemon/src/tool_bridges.rs:3955-4055, 4175-4230`（`detect_chrome_session_ready_in_dir`） |
| **B3** | **解锁/诊断/预设命令超时回收（`GAP-FETCH-05` 协同）** | `handle_unlock`/`handle_diagnostics`/`load_raw_school_presets` 均走 `run_command_with_timeout` | `✅` | `crates/paperforge-daemon/src/tool_bridges.rs:2013-2330, 3282-3315`（主项登记于 `FS-2026-002A`） |

### 3.2 前端七维组件完备契约落地

| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **防自循环状态同步（`GAP-FETCH-06`）** | `paperforge:fetch-status-changed` 携带 `detail.origin`，忽略自身事件，轮询仅在状态跃迁时广播 | `✅` | `paperforge/plugin/src/settings-v21-layout.ts`、`views/floating-orb.ts`（解锁成功广播 + Chrome 回退时启动 WebVPN 监听） |
| **F2** | **保存配置后即时失效重测（`GAP-FETCH-10`）** | Proxy / Unpaywall / 出版商 Key 保存后失效缓存、`runDiag(true)` 并广播刷新 Orb | `✅` | `paperforge/plugin/src/settings-v21-layout.ts` |
| **F3** | **WebVPN 错误与空闲徽章样式（`GAP-FETCH-13`）** | 补齐 `.is-error` / `.is-idle` 与 error dot 完整 CSS 样式（零 `!important`） | `✅` | `paperforge/plugin/styles.css:20879-20901, 21599-21949, 26058-26128, 28465-28562` |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `✅` | `9/9 passed` |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `✅` | 8 条 `native.fetch.*` 路由 100% 注册 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | **312/312 passed**（含 `unlock` Deferred 与 `chrome_session_ready` 回归） |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `✅` | **107/107 文件，1,427/1,427 passed**（含 `spec2-fetch-webvpn-closed-loop.test.ts` 6 用例） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `✅` | **4/4 套件（17/17 子套件）100% passed**（含 Settings 3 套件 + Orb 4 套件） |

- **真机待确认项**：待 `2.1.14-beta.10` 在真实 Windows + 校园网 WebVPN 环境演练：遇登录墙点「打开 Chrome 解锁」期间点击 Base/Settings 无卡死、解锁完成后双端绿灯同步并自动续抓。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 源码审计 | 反向审计 WebVPN/Chrome 解锁与状态同步链路 | 定位 `GAP-FETCH-01, 06, 10, 13, 16` | 登记为阻断项 | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | Wave 1 闭环清零 | 一次性闭环上述 5 项缺陷 | 清扫 `main.rs`、`tool_bridges.rs`、`settings-v21-layout.ts`、`floating-orb.ts`、`styles.css` | Rust 312/312 + Vitest 1,427/1,427 + Chromium 4/4 全绿 | `229b67f9` |
| 2026-12-29 | `v1.2-rfc-split` | 活 RFC 拆分升格 | 独立 WebVPN/Chrome 解锁与同步职责 | 拆为 `FS-2026-002B`，共享机制链接至 `XC-2026-002` / `XC-2026-004` | 完整保留 GAP ID 与源码锚点 | `229b67f9` |
