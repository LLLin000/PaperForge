/**
 * Unified notification authority for PaperForge.
 *
 * Routes live Obsidian notifications through the mounted `ToastQueue`
 * (Sonner-style stacking, ID deduplication, hover/focus pause, persistent
 * Undo/danger notices) and falls back cleanly to Obsidian `Notice` when the
 * queue is not mounted (e.g. headless unit tests spying on `Notice`).
 */

import { Notice } from "obsidian";
import type { ToastQueue, ToastTone } from "../uikit/toast";

export interface PfNotifyOptions {
  id?: string;
  message: string;
  tone?: ToastTone;
  durationMs?: number;
  persistent?: boolean;
  undoLabel?: string;
  onUndo?: () => void;
  actionLabel?: string;
  onAction?: () => void;
}

type QueueLike = Pick<ToastQueue, "push"> & {
  isMounted?: () => boolean;
};

type HostLike = {
  toastQueue?: QueueLike | null;
  plugin?: { toastQueue?: QueueLike | null } | null;
  app?: {
    plugins?: {
      getPlugin?: (id: string) => { toastQueue?: QueueLike | null } | null;
    } | null;
  } | null;
};

function resolveToastQueue(host: unknown): QueueLike | null {
  if (!host || typeof host !== "object") return null;
  try {
    const h = host as HostLike;
    const candidate =
      h.toastQueue ??
      h.plugin?.toastQueue ??
      h.app?.plugins?.getPlugin?.("paperforge")?.toastQueue ??
      null;
    if (!candidate || typeof candidate.push !== "function") return null;
    if (typeof candidate.isMounted === "function" && !candidate.isMounted()) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

function inferTone(message: string): ToastTone {
  const lower = message.toLowerCase();
  if (
    /失败|错误|无法|异常|未完成|拒绝|禁止|拦截|已失效|过期|超时/.test(
      message
    ) ||
    /\b(failed|error|unable|denied|invalid|expired|timeout)\b/.test(lower)
  ) {
    return "danger";
  }
  if (
    /警告|注意|部分|缺|待修复|需|未找到|未配置|繁忙|已取消|已跳过/.test(
      message
    ) ||
    /\b(warning|partial|missing|not found|not configured|busy|cancelled|skipped)\b/.test(
      lower
    )
  ) {
    return "warning";
  }
  if (
    /已完成|已保存|已复制|已创建|已删除|已归档|已恢复|已同步|已更新|已绑定|已清除|已导出|成功/.test(
      message
    ) ||
    /\b(done|saved|copied|created|deleted|archived|restored|synced|updated|success)\b/.test(
      lower
    )
  ) {
    return "success";
  }
  return "info";
}

/**
 * Single authorized notification entry point across the PaperForge plugin.
 * Every UI surface should call `pfNotify(...)` instead of raw `new Notice(...)`.
 */
export function pfNotify(
  host: unknown,
  input: string | PfNotifyOptions,
  durationMs?: number
): void {
  const opts: PfNotifyOptions =
    typeof input === "string"
      ? { message: input, durationMs }
      : {
          ...input,
          durationMs: input.durationMs ?? durationMs,
        };
  const message = String(opts.message ?? "");
  if (!message) return;

  const queue = resolveToastQueue(host);
  if (queue) {
    const tone = opts.tone ?? inferTone(message);
    queue.push({
      id: opts.id,
      tone,
      message,
      durationMs: opts.durationMs,
      persistent: opts.persistent,
      undoLabel: opts.undoLabel,
      onUndo: opts.onUndo,
      actionLabel: opts.actionLabel,
      onAction: opts.onAction,
    });
    return;
  }

  new Notice(message, opts.durationMs);
}
