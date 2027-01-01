/**
 * Non-blocking Optimistic ToastQueue with Sonner-style stacked deck depth,
 * hover/focus pause, persistent danger/actionable notices, swipe-to-dismiss,
 * and keyed DOM reconciliation.
 */

import { t } from "../i18n";
import { createPfIconBtn, setPfIcon, type PfIconName } from "../views/icons";
import { applyElevation, applyFocusRing } from "./elevation";

export type ToastTone = "info" | "success" | "warning" | "danger";

export interface ToastInput {
  id?: string;
  tone?: ToastTone;
  message: string;
  undoLabel?: string;
  onUndo?: () => void;
  actionLabel?: string;
  onAction?: () => void;
  durationMs?: number;
  persistent?: boolean;
}

export interface ToastItem {
  id: string;
  tone: ToastTone;
  message: string;
  undoLabel: string;
  onUndo?: () => void;
  actionLabel?: string;
  onAction?: () => void;
  durationMs: number;
  persistent: boolean;
  createdAt: number;
}

interface ToastTimerEntry {
  timer: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number;
  paused: boolean;
}

export class ToastQueue {
  private _items: ToastItem[] = [];
  private _seq = 0;
  private _hostEl: HTMLElement | null = null;
  private _stackEl: HTMLElement | null = null;
  private _timers = new Map<string, ToastTimerEntry>();
  private _cardEls = new Map<string, HTMLElement>();
  private _stackHovered = false;
  private _stackFocused = false;
  private _hoveredCards = new Set<string>();
  private _focusedCards = new Set<string>();

  mount(hostEl: HTMLElement): void {
    this._hostEl = hostEl;
    if (!this._stackEl) {
      const doc = hostEl.ownerDocument || document;
      this._stackEl = doc.createElement("div");
      this._stackEl.className = "pf-kit-toast-stack";
      this._stackEl.setAttribute("role", "status");
      this._stackEl.setAttribute("aria-live", "polite");
      this._stackEl.setAttribute("aria-relevant", "additions text");
      this._stackEl.addEventListener("mouseenter", () => {
        this._stackHovered = true;
        this._syncPauseStates();
      });
      this._stackEl.addEventListener("mouseleave", () => {
        this._stackHovered = false;
        this._syncPauseStates();
      });
      this._stackEl.addEventListener("focusin", () => {
        this._stackFocused = true;
        this._syncPauseStates();
      });
      this._stackEl.addEventListener("focusout", (ev: FocusEvent) => {
        const next = ev.relatedTarget as Node | null;
        if (!next || !this._stackEl?.contains(next)) {
          this._stackFocused = false;
          this._syncPauseStates();
        }
      });
    }
    if (this._stackEl.parentElement !== hostEl) {
      hostEl.appendChild(this._stackEl);
    }
    this._render();
  }

  isMounted(): boolean {
    return Boolean(this._stackEl && this._stackEl.isConnected);
  }

  push(input: ToastInput): string {
    this._seq += 1;
    const id = input.id || `pf-toast-${this._seq}`;
    const tone: ToastTone = input.tone ?? "info";
    const hasAction = Boolean(input.onUndo || input.onAction);
    const persistent =
      input.persistent === true ||
      (input.persistent !== false &&
        (hasAction || tone === "danger" || input.durationMs === 0));
    const durationMs = persistent
      ? 0
      : input.durationMs && input.durationMs > 0
        ? input.durationMs
        : 5000;
    const item: ToastItem = {
      id,
      tone,
      message: input.message,
      undoLabel: input.undoLabel || t("uikit_toast_undo"),
      onUndo: input.onUndo,
      actionLabel: input.actionLabel,
      onAction: input.onAction,
      durationMs,
      persistent,
      createdAt: Date.now(),
    };
    const existingIdx = this._items.findIndex((it) => it.id === id);
    if (existingIdx >= 0) {
      this._items[existingIdx] = item;
      this._clearTimer(id);
      const existingCard = this._cardEls.get(id);
      if (existingCard && !item.onUndo && !item.onAction) {
        this._patchCardInPlace(existingCard, item);
      } else if (existingCard) {
        existingCard.remove();
        this._cardEls.delete(id);
      }
    } else {
      this._items.push(item);
    }
    while (this._items.length > 6) {
      const nonPersistentIdx = this._items.findIndex((it) => !it.persistent);
      const evictIdx = nonPersistentIdx >= 0 ? nonPersistentIdx : 0;
      const [evicted] = this._items.splice(evictIdx, 1);
      if (evicted) {
        this._clearTimer(evicted.id);
        this._hoveredCards.delete(evicted.id);
        this._focusedCards.delete(evicted.id);
        this._removeCardNode(evicted.id, true);
      }
    }
    if (!persistent && durationMs > 0) {
      this._scheduleTimer(id, durationMs);
    }
    this._render();
    return id;
  }

  dismiss(id: string): void {
    this._clearTimer(id);
    this._hoveredCards.delete(id);
    this._focusedCards.delete(id);
    const before = this._items.length;
    this._items = this._items.filter((it) => it.id !== id);
    if (this._items.length !== before) {
      this._removeCardNode(id, false);
      this._render();
    }
  }

  items(): ToastItem[] {
    return this._items.map((it) => ({ ...it }));
  }

  clear(): void {
    for (const id of [...this._timers.keys()]) {
      this._clearTimer(id);
    }
    this._hoveredCards.clear();
    this._focusedCards.clear();
    this._stackHovered = false;
    this._stackFocused = false;
    this._items = [];
    for (const card of this._cardEls.values()) {
      card.remove();
    }
    this._cardEls.clear();
    this._render();
  }

  destroy(): void {
    this.clear();
    this._stackEl?.remove();
    this._stackEl = null;
    this._hostEl = null;
  }

  private _isPaused(id: string): boolean {
    return (
      this._stackHovered ||
      this._stackFocused ||
      this._hoveredCards.has(id) ||
      this._focusedCards.has(id)
    );
  }

  private _scheduleTimer(id: string, durationMs: number): void {
    this._clearTimer(id);
    const paused = this._isPaused(id);
    const entry: ToastTimerEntry = {
      timer: null,
      remainingMs: durationMs,
      startedAt: Date.now(),
      paused,
    };
    if (!paused) {
      entry.timer = setTimeout(() => {
        this.dismiss(id);
      }, durationMs);
    }
    this._timers.set(id, entry);
  }

  private _syncPauseStates(): void {
    const now = Date.now();
    for (const [id, entry] of this._timers.entries()) {
      const shouldPause = this._isPaused(id);
      const card = this._cardEls.get(id);
      if (shouldPause && !entry.paused) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        const elapsed = Math.max(0, now - entry.startedAt);
        entry.remainingMs = Math.max(250, entry.remainingMs - elapsed);
        entry.paused = true;
        if (card) card.dataset.paused = "true";
      } else if (!shouldPause && entry.paused) {
        entry.paused = false;
        entry.startedAt = now;
        entry.timer = setTimeout(() => {
          this.dismiss(id);
        }, entry.remainingMs);
        if (card) delete card.dataset.paused;
      }
    }
  }

  private _clearTimer(id: string): void {
    const entry = this._timers.get(id);
    if (entry) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      this._timers.delete(id);
    }
  }

  private _removeCardNode(id: string, immediate: boolean): void {
    const card = this._cardEls.get(id);
    this._cardEls.delete(id);
    if (!card) return;
    card.classList.remove("is-entering");
    card.dataset.state = "closed";
    const hasAnims =
      !immediate &&
      typeof card.getAnimations === "function" &&
      card.getAnimations().length > 0;
    if (hasAnims) {
      setTimeout(() => card.remove(), 140);
    } else {
      card.remove();
    }
  }

  private _iconForTone(tone: ToastTone): PfIconName {
    return tone === "success"
      ? "check-circle"
      : tone === "warning"
        ? "alert-triangle"
        : tone === "danger"
          ? "alert-circle"
          : "info";
  }

  private _applyCardAria(card: HTMLElement, tone: ToastTone): void {
    if (tone === "danger") {
      card.setAttribute("role", "alert");
      card.setAttribute("aria-live", "assertive");
    } else {
      card.setAttribute("role", "status");
      card.setAttribute("aria-live", "polite");
    }
    card.setAttribute("aria-atomic", "true");
  }

  private _patchCardInPlace(card: HTMLElement, item: ToastItem): void {
    const isEntering = card.classList.contains("is-entering");
    card.className = `pf-kit-toast pf-kit-toast--${item.tone}${isEntering ? " is-entering" : ""}`;
    card.dataset.state = "open";
    if (item.persistent) card.dataset.persistent = "true";
    else delete card.dataset.persistent;
    this._applyCardAria(card, item.tone);
    const iconWrap = card.querySelector<HTMLElement>(".pf-kit-toast-icon");
    if (iconWrap) {
      iconWrap.textContent = "";
      setPfIcon(iconWrap, this._iconForTone(item.tone), 15);
    }
    const msg = card.querySelector<HTMLElement>(".pf-kit-toast-msg");
    if (msg && msg.textContent !== item.message) {
      msg.textContent = item.message;
    }
  }

  private _createCard(doc: Document, item: ToastItem): HTMLElement {
    const card = doc.createElement("div");
    card.className = `pf-kit-toast pf-kit-toast--${item.tone} is-entering`;
    card.dataset.toastId = item.id;
    card.dataset.state = "open";
    if (item.persistent) card.dataset.persistent = "true";
    this._applyCardAria(card, item.tone);
    applyElevation(card, "floating");
    const clearEntering = () => card.classList.remove("is-entering");
    card.addEventListener("animationend", clearEntering, { once: true });
    setTimeout(clearEntering, 220);

    card.addEventListener("mouseenter", () => {
      this._hoveredCards.add(item.id);
      this._syncPauseStates();
    });
    card.addEventListener("mouseleave", () => {
      this._hoveredCards.delete(item.id);
      this._syncPauseStates();
    });
    card.addEventListener("focusin", () => {
      this._focusedCards.add(item.id);
      this._syncPauseStates();
    });
    card.addEventListener("focusout", (ev: FocusEvent) => {
      const next = ev.relatedTarget as Node | null;
      if (!next || !card.contains(next)) {
        this._focusedCards.delete(item.id);
        this._syncPauseStates();
      }
    });

    const mainWrap = doc.createElement("div");
    mainWrap.className = "pf-kit-toast-main";

    const iconWrap = doc.createElement("span");
    iconWrap.className = "pf-kit-toast-icon";
    setPfIcon(iconWrap, this._iconForTone(item.tone), 15);
    mainWrap.appendChild(iconWrap);

    const msg = doc.createElement("span");
    msg.className = "pf-kit-toast-msg";
    msg.textContent = item.message;
    mainWrap.appendChild(msg);
    card.appendChild(mainWrap);

    const actions = doc.createElement("div");
    actions.className = "pf-kit-toast-actions";

    if (item.onUndo) {
      const undoBtn = doc.createElement("button");
      undoBtn.type = "button";
      undoBtn.className = "pf-kit-btn pf-kit-btn--secondary pf-kit-toast-undo";
      undoBtn.textContent = item.undoLabel;
      applyFocusRing(undoBtn);
      undoBtn.addEventListener("click", () => {
        const cb = item.onUndo;
        this.dismiss(item.id);
        cb?.();
      });
      actions.appendChild(undoBtn);
    }

    if (item.onAction && item.actionLabel) {
      const actionBtn = doc.createElement("button");
      actionBtn.type = "button";
      actionBtn.className =
        "pf-kit-btn pf-kit-btn--secondary pf-kit-toast-action";
      actionBtn.textContent = item.actionLabel;
      applyFocusRing(actionBtn);
      actionBtn.addEventListener("click", () => {
        const cb = item.onAction;
        this.dismiss(item.id);
        cb?.();
      });
      actions.appendChild(actionBtn);
    }

    const closeBtn = createPfIconBtn(actions, {
      icon: "x",
      label: t("uikit_toast_close"),
      size: 13,
      cls: "pf-kit-toast-close",
    });
    applyFocusRing(closeBtn);
    closeBtn.addEventListener("click", () => this.dismiss(item.id));
    card.appendChild(actions);

    // Tactile swipe-to-dismiss gesture (horizontal flick >= 72px)
    let startX = 0;
    let dragging = false;
    const onMove = (ev: PointerEvent) => {
      if (!dragging) return;
      const dx = ev.clientX - startX;
      card.style.setProperty("--pf-toast-swipe-x", `${dx}px`);
      card.style.opacity = String(Math.max(0.25, 1 - Math.abs(dx) / 140));
    };
    const onUp = (ev: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      card.classList.remove("is-swiping");
      doc.removeEventListener("pointermove", onMove);
      doc.removeEventListener("pointerup", onUp);
      doc.removeEventListener("pointercancel", onUp);
      const dx = ev.clientX - startX;
      if (Math.abs(dx) >= 72) {
        this.dismiss(item.id);
      } else {
        card.style.removeProperty("--pf-toast-swipe-x");
        card.style.removeProperty("opacity");
      }
    };
    card.addEventListener("pointerdown", (ev: PointerEvent) => {
      if ((ev.target as HTMLElement | null)?.closest("button")) return;
      if (ev.button !== 0) return;
      dragging = true;
      startX = ev.clientX;
      card.classList.add("is-swiping");
      doc.addEventListener("pointermove", onMove);
      doc.addEventListener("pointerup", onUp);
      doc.addEventListener("pointercancel", onUp);
    });

    return card;
  }

  private _render(): void {
    if (!this._stackEl) return;
    const doc = this._stackEl.ownerDocument || document;
    const visible = this._items.slice(-3);
    const visibleIds = new Set(visible.map((v) => v.id));
    this._stackEl.classList.toggle("is-empty", visible.length === 0);

    // Drop stale cards no longer in the visible top-3 window
    for (const [id, el] of [...this._cardEls.entries()]) {
      if (!visibleIds.has(id)) {
        el.remove();
        this._cardEls.delete(id);
      }
    }

    // Reconcile existing cards + create new ones without re-appending stable DOM nodes
    const total = visible.length;
    visible.forEach((item, idx) => {
      const depth = total - 1 - idx; // 0 = frontmost newest, 1 = behind, 2 = back
      let card = this._cardEls.get(item.id);
      if (!card) {
        card = this._createCard(doc, item);
        this._cardEls.set(item.id, card);
        this._stackEl!.appendChild(card);
      } else if (
        card.parentElement !== this._stackEl ||
        this._stackEl!.children[idx] !== card
      ) {
        // Only move in DOM when order actually changed so animations never replay
        this._stackEl!.appendChild(card);
      }
      card.dataset.depth = String(depth);
      card.style.setProperty("--pf-toast-depth", String(depth));
    });
  }
}
