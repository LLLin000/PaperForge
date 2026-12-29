/**
 * Ordered overlay LayerStack so Escape strictly dismisses ONLY the topmost active overlay.
 * Supports semantic priority tiers (`modal > lightbox > drawer > popover > inline`),
 * IME composition protection, unregistered foreground Obsidian modal yielding,
 * and non-empty input/search Escape-to-clear yielding.
 */

export type LayerPriority =
  "inline" | "popover" | "drawer" | "lightbox" | "modal";

export const LAYER_PRIORITY: Record<LayerPriority, number> = {
  inline: 10,
  popover: 20,
  drawer: 30,
  lightbox: 40,
  modal: 50,
};

export interface LayerRegisterOptions {
  priority?: LayerPriority | number;
  element?: HTMLElement;
}

export interface LayerEntry {
  id: string;
  onDismiss: () => void;
  priority: number;
  seq: number;
  element?: HTMLElement;
}

const TEXT_INPUT_TYPES = new Set([
  "",
  "search",
  "text",
  "url",
  "email",
  "tel",
  "number",
  "password",
]);

function resolvePriority(
  priorityOrOpts?: LayerPriority | number | LayerRegisterOptions
): { priority: number; element?: HTMLElement } {
  if (typeof priorityOrOpts === "number") {
    return { priority: priorityOrOpts };
  }
  if (typeof priorityOrOpts === "string") {
    return {
      priority: LAYER_PRIORITY[priorityOrOpts] ?? LAYER_PRIORITY.popover,
    };
  }
  if (priorityOrOpts && typeof priorityOrOpts === "object") {
    const raw = priorityOrOpts.priority;
    const priority =
      typeof raw === "number"
        ? raw
        : typeof raw === "string"
          ? (LAYER_PRIORITY[raw] ?? LAYER_PRIORITY.popover)
          : LAYER_PRIORITY.popover;
    return { priority, element: priorityOrOpts.element };
  }
  return { priority: LAYER_PRIORITY.popover };
}

function isVisibleModalContainer(el: HTMLElement): boolean {
  if (!el.isConnected || el.hidden) return false;
  if (el.style.display === "none" || el.style.visibility === "hidden") {
    return false;
  }
  return true;
}

function isNonEmptyEditableInput(el: HTMLElement | null): boolean {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === "TEXTAREA") {
    const ta = el as HTMLTextAreaElement;
    return !ta.disabled && !ta.readOnly && ta.value.length > 0;
  }
  if (tag === "INPUT") {
    const input = el as HTMLInputElement;
    if (input.disabled || input.readOnly) return false;
    const type = (input.type || "text").toLowerCase();
    if (!TEXT_INPUT_TYPES.has(type)) return false;
    return input.value.length > 0;
  }
  return false;
}

export class LayerStack {
  private _entries: LayerEntry[] = [];
  private _seq = 0;

  register(
    id: string,
    onDismiss: () => void,
    priorityOrOpts?: LayerPriority | number | LayerRegisterOptions
  ): void {
    if (!id) return;
    const idx = this._entries.findIndex((e) => e.id === id);
    if (idx >= 0) {
      this._entries.splice(idx, 1);
    }
    const { priority, element } = resolvePriority(priorityOrOpts);
    this._seq += 1;
    this._entries.push({
      id,
      onDismiss,
      priority,
      seq: this._seq,
      element,
    });
  }

  unregister(id: string): void {
    const idx = this._entries.findIndex((e) => e.id === id);
    if (idx >= 0) {
      this._entries.splice(idx, 1);
    }
  }

  hasOpen(): boolean {
    return this._entries.length > 0;
  }

  private _topIndex(): number {
    if (this._entries.length === 0) return -1;
    let bestIdx = 0;
    for (let i = 1; i < this._entries.length; i++) {
      const cand = this._entries[i];
      const best = this._entries[bestIdx];
      if (
        cand.priority > best.priority ||
        (cand.priority === best.priority && cand.seq > best.seq)
      ) {
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  topId(): string | null {
    const idx = this._topIndex();
    return idx >= 0 ? this._entries[idx].id : null;
  }

  dismissTop(): boolean {
    const idx = this._topIndex();
    if (idx < 0) return false;
    const [top] = this._entries.splice(idx, 1);
    top.onDismiss();
    return true;
  }

  handleKeyDown(ev: KeyboardEvent): boolean {
    if (ev.isComposing || ev.keyCode === 229) return false;
    if (ev.key !== "Escape" || this._entries.length === 0) return false;

    const topIdx = this._topIndex();
    const top = topIdx >= 0 ? this._entries[topIdx] : null;
    if (!top) return false;

    const eventTarget =
      ev.target && (ev.target as Node).nodeType === 1
        ? (ev.target as HTMLElement)
        : null;
    const doc =
      eventTarget?.ownerDocument ||
      (ev.target instanceof Node && ev.target.ownerDocument) ||
      (typeof document !== "undefined" ? document : null);

    // 1. Yield to foreground unregistered Obsidian Modals (`.modal-container`)
    if (doc) {
      const visibleModals = Array.from(
        doc.querySelectorAll<HTMLElement>(".modal-container")
      ).filter(isVisibleModalContainer);
      if (visibleModals.length > 0) {
        if (top.priority < LAYER_PRIORITY.modal) {
          return false;
        }
        const topModal = visibleModals[visibleModals.length - 1];
        if (
          top.element &&
          topModal !== top.element &&
          !topModal.contains(top.element)
        ) {
          return false;
        }
      }
    }

    // 2. Yield to non-empty search/text inputs so first Escape can clear input
    const activeEl =
      doc?.activeElement &&
      doc.activeElement !== doc.body &&
      doc.activeElement !== doc.documentElement
        ? (doc.activeElement as HTMLElement)
        : null;
    const focusedTarget = eventTarget ?? activeEl;
    if (isNonEmptyEditableInput(focusedTarget)) {
      return false;
    }

    ev.preventDefault();
    ev.stopPropagation();
    return this.dismissTop();
  }

  clear(): void {
    this._entries = [];
  }
}
