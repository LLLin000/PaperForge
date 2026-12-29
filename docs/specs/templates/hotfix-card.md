---
spec_id: PF-YYYYMMDD-fix-slug
title: "<简洁明确的缺陷/局部增强名称>"
type: hotfix
tier: T1
status: draft # draft | in_progress | verifying | shipped
owner: "<维护者 / Agent>"
created: YYYY-MM-DD
updated: YYYY-MM-DD
target_version: "2.1.x"
pr_or_commit: "TBD"
related_specs: [] # 优先关联原功能 Spec（如 PF-YYYYMMDD-...）
contracts: []
---

# [T1 Hotfix] <缺陷 / 局部增强标题> 1 页闭环修复卡

> **适用范围**：单模块 Bug 修复或局部打磨（不新增跨端协议、不改动核心状态机）。若排查中发现需改状态机或跨端协议，请立即升级为 T2/T3 完整模板。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../../DEVELOPMENT-WORKFLOW.md)。

---

## 1. 外环：现象、复现与根因定位
- **关联原功能 Spec**：`<若原功能已有 docs/specs/PF-*.md，必须链接并在原 Spec 补记 Revision>`
- **用户可观测现象**：<截图/日志/具体交互表现>
- **稳定复现步骤**：
  1. `<步骤 1>`
  2. `<步骤 2>`
- **真正根因（Root Cause）**：<精确到文件、函数、CSS 特异性或状态流转漏洞；禁止只修表象>

---

## 2. 中环：4 步 PDCA 修复与横向兄弟清扫

| PDCA 步骤 | 执行要求 | 状态 | 源码锚点 / 证据 |
| :--- | :--- | :-: | :--- |
| **Step 1 · 根因修复** | 修复根因本身（无临时 hack、无 `!important`、无静默吞错） | `[ ]` | `<file#symbol>` |
| **Step 2 · 横向兄弟清扫** | 全局检索同类模式/组件/路由，列出所有受检兄弟并同步修复 | `[ ]` | `<受检兄弟清单 & 修复情况>` |
| **Step 3 · 自动化回归锁定** | 在 Vitest / Rust test / `run_all_ui_chaos.py` 新增能稳定复现该缺陷的断言 | `[ ]` | `<测试文件#用例名>` |
| **Step 4 · 规范与门禁反哺** | 若属通用反模式，更新 `DESIGN-SYSTEM.md` / `DESIGN-AUDIT-MATRIX.md` / `check_closed_loop_hygiene.py` | `[ ]` | `<已更新文档或“属个案无需升规”>` |

---

## 3. 内环：双层验收结果
- **L1 机器下限**：
  - `[ ]` `python3 -I scripts/preflight.py` — `<结果>`
  - `[ ]` 目标单测 / Rust test — `<结果>`
  - `[ ]` `python3 scripts/dev/run_all_ui_chaos.py`（凡涉及 UI/样式必跑）— `<结果>`
- **L2 真实渲染核验（涉及 UI 必填）**：
  - `[ ]` 已通过真实 Chromium 检查修复后截图（宽/窄 + Light/Dark）— `<核验结论>`
- **真机待确认项**：`<无 / 列出具体项>`
