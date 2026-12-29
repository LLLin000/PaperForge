---
rfc_id: HF-2026-NNN-slug
title: "<简洁明确的缺陷/局部增强名称>"
type: hotfix
tier: T1
status: draft # draft | in_progress | verifying | shipped
owner: "<维护者 / Agent>"
created: YYYY-MM-DD
updated: YYYY-MM-DD
target_version: "2.1.x"
pr_or_commit: "pending-closure"
related_rfcs: [] # 必须双向互链原功能 RFC（如 FS-2026-001A-...）
contracts: []
---

# [HF] <缺陷 / 局部增强标题> 1 页 PDCA 闭环修复卡

> **适用范围**：单模块 Bug 修复或局部打磨（不新增跨端协议、不改动核心状态机）。若排查中发现跨 ≥2 域或需改状态机/控制权，请立即升级为 `XC` / `FE` / `BE` / `FS` 完整 RFC。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../../DEVELOPMENT-WORKFLOW.md)。

---

## 1. 外环：现象、复现与根因定位
- **关联原功能 RFC**：`<双向互链原 RFC 并在原 RFC 补记 Revision>`
- **用户可观测现象**：<截图/日志/具体交互表现>
- **稳定复现步骤**：<1. ... 2. ...>
- **真正根因（Root Cause）**：<精确到文件、函数、CSS 特异性或状态漏洞>

---

## 2. 中环：4 步 PDCA 修复与横向兄弟清扫

| PDCA 步骤 | 执行要求 | 状态 | 源码锚点 / 证据 |
| :--- | :--- | :-: | :--- |
| **Step 1 · 根因修复** | 修复根因本身（无 hack、无 `!important`、无静默吞错） | `[ ]` | `<file#symbol>` |
| **Step 2 · 横向兄弟清扫** | 全局检索同类模式/组件/路由，同步修复 | `[ ]` | `<兄弟清单>` |
| **Step 3 · 自动化回归锁定** | 在 Vitest / Rust test / `run_all_ui_chaos.py` 新增回归断言 | `[ ]` | `<测试锚点>` |
| **Step 4 · 规范与门禁反哺** | 若属通用反模式，反写进对应 `XC-*` / `DESIGN-SYSTEM.md` / `check_closed_loop_hygiene.py` | `[ ]` | `<已更新项>` |

---

## 3. 内环：双层验收结果
- `[ ]` `python3 -I scripts/preflight.py` — `<结果>`
- `[ ]` 目标单测 / Rust test — `<结果>`
- `[ ]` `python3 scripts/dev/run_all_ui_chaos.py` + 真实渲染核验（涉 UI 必填）— `<结果>`
- **真机待确认项**：`<无 / 具体项>`
