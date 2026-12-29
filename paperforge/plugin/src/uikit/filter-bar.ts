/**
 * Composable Twenty/Plane-style FilterBar engine: search + saved views +
 * multi-condition popover + removable active condition pills.
 * Mirrors `cellplanner-replica/prototypes/mygo-run/internal/uikit/kit/filter_bar.go`.
 */

import { t } from "../i18n";
import { setPfIcon } from "../views/icons";
import { applyElevation, applyFocusRing } from "./elevation";
import type { LayerStack } from "./layer-stack";
import { renderListItem } from "./primitives";

export interface FilterOption {
  value: string;
  label: string;
}

export interface FilterField {
  key: string;
  label: string;
  options: FilterOption[];
}

export interface ActiveFilter {
  fieldKey: string;
  value: string;
}

export interface SavedFilterView {
  id: string;
  label: string;
  filters: ActiveFilter[];
}

export class FilterBarState {
  query = "";
  active: ActiveFilter[] = [];
  savedViewId = "";
  pickerOpen = false;
  pickerField = "";
  /** Internal focus handoff across functional re-renders ("popover" | "trigger" | option target | null). */
  _pendingFocus:
    | "popover"
    | "trigger"
    | { kind: "option"; fieldKey: string; value: string }
    | null = null;

  hasFilter(fieldKey: string, value: string): boolean {
    return this.active.some(
      (f) => f.fieldKey === fieldKey && f.value === value
    );
  }

  toggleFilter(fieldKey: string, value: string): void {
    this.savedViewId = "";
    const idx = this.active.findIndex(
      (f) => f.fieldKey === fieldKey && f.value === value
    );
    if (idx >= 0) {
      this.active.splice(idx, 1);
      return;
    }
    this.active.push({ fieldKey, value });
  }

  clearFilters(): void {
    this.active = [];
    this.savedViewId = "";
    this.pickerOpen = false;
    this._pendingFocus = null;
  }

  applySavedView(view: SavedFilterView): void {
    this.savedViewId = view.id;
    this.active = view.filters.map((f) => ({ ...f }));
  }
}

export interface RenderFilterBarOptions {
  state: FilterBarState;
  fields: FilterField[];
  savedViews?: SavedFilterView[];
  searchPlaceholder?: string;
  layerStack?: LayerStack;
  layerId?: string;
  hideSearch?: boolean;
  hidePills?: boolean;
  addButtonLabel?: string;
  onChange?: () => void;
}

function resolveLabels(
  fields: FilterField[],
  filter: ActiveFilter
): { fieldLabel: string; optLabel: string } {
  const fd = fields.find((f) => f.key === filter.fieldKey);
  if (!fd) return { fieldLabel: filter.fieldKey, optLabel: filter.value };
  const opt = fd.options.find((o) => o.value === filter.value);
  return {
    fieldLabel: fd.label,
    optLabel: opt ? opt.label : filter.value,
  };
}

export function renderFilterBar(
  parent: HTMLElement,
  opts: RenderFilterBarOptions
): HTMLElement {
  const doc = parent.ownerDocument || document;
  const st = opts.state;
  const savedViews = opts.savedViews ?? [];
  const layerId = opts.layerId || "pf-kit-filterbar-picker";

  const root = doc.createElement("div");
  root.className = "pf-kit-filterbar";

  const mainRow = doc.createElement("div");
  mainRow.className = "pf-kit-filterbar-main";
  applyElevation(mainRow, "surface");

  if (!opts.hideSearch) {
    const searchWrap = doc.createElement("div");
    searchWrap.className = "pf-kit-filterbar-search";
    const searchIco = doc.createElement("span");
    searchIco.className = "pf-kit-filterbar-search-icon";
    setPfIcon(searchIco, "search", 14);
    searchWrap.appendChild(searchIco);

    const searchInput = doc.createElement("input");
    searchInput.type = "search";
    searchInput.className = "pf-kit-filterbar-input";
    searchInput.value = st.query;
    searchInput.placeholder =
      opts.searchPlaceholder ?? t("uikit_filter_search_placeholder");
    searchInput.setAttribute(
      "aria-label",
      opts.searchPlaceholder ?? t("uikit_filter_search_placeholder")
    );
    applyFocusRing(searchInput);
    searchInput.addEventListener("input", () => {
      st.query = searchInput.value;
      opts.onChange?.();
    });
    searchInput.addEventListener("keydown", (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (
        ev.key === "Backspace" &&
        searchInput.value === "" &&
        st.active.length > 0
      ) {
        st.active.pop();
        st.savedViewId = "";
        opts.onChange?.();
      }
    });
    searchWrap.appendChild(searchInput);
    mainRow.appendChild(searchWrap);
  }

  if (savedViews.length > 0) {
    if (!opts.hideSearch) {
      const sep = doc.createElement("span");
      sep.className = "pf-kit-filterbar-sep";
      mainRow.appendChild(sep);
    }

    const viewsRow = doc.createElement("div");
    viewsRow.className = "pf-kit-filterbar-views";
    for (const sv of savedViews) {
      const isDefaultEmpty =
        !st.savedViewId && sv.filters.length === 0 && st.active.length === 0;
      const active = st.savedViewId === sv.id || isDefaultEmpty;
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = `pf-kit-btn ${active ? "pf-kit-btn--toolbar is-active" : "pf-kit-btn--ghost"} pf-tnum`;
      btn.textContent = sv.label;
      applyFocusRing(btn);
      btn.addEventListener("click", () => {
        st.applySavedView(sv);
        if (st.pickerOpen) {
          st.pickerOpen = false;
          opts.layerStack?.unregister(layerId);
        }
        opts.onChange?.();
      });
      viewsRow.appendChild(btn);
    }
    mainRow.appendChild(viewsRow);
  }

  let focusTargetOnMount: HTMLElement | null = null;

  if (opts.fields.length > 0) {
    const pickerWrap = doc.createElement("div");
    pickerWrap.className = "pf-kit-filterbar-picker-wrap";

    const dismissPicker = (restoreFocus = true) => {
      if (!st.pickerOpen) return;
      st.pickerOpen = false;
      if (restoreFocus) {
        st._pendingFocus = "trigger";
      }
      opts.layerStack?.unregister(layerId);
      opts.onChange?.();
      // Fallback when caller does not synchronously re-render onChange
      if (
        restoreFocus &&
        st._pendingFocus === "trigger" &&
        addBtn.isConnected
      ) {
        st._pendingFocus = null;
        try {
          addBtn.focus();
        } catch {
          // Ignore detached trigger
        }
      }
    };

    const addBtn = doc.createElement("button");
    addBtn.type = "button";
    addBtn.className = "pf-kit-btn pf-kit-btn--secondary";
    addBtn.textContent = opts.addButtonLabel ?? t("uikit_filter_add");
    addBtn.setAttribute("aria-expanded", String(st.pickerOpen));
    addBtn.setAttribute("aria-haspopup", "dialog");
    addBtn.setAttribute("data-pf-testid", "base-filter-add");
    applyFocusRing(addBtn);
    addBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      st.pickerOpen = !st.pickerOpen;
      if (st.pickerOpen && !st.pickerField) {
        st.pickerField = opts.fields[0].key;
      }
      if (st.pickerOpen) {
        st._pendingFocus = "popover";
        opts.layerStack?.register(
          layerId,
          () => dismissPicker(true),
          "popover"
        );
      } else {
        st._pendingFocus = "trigger";
        opts.layerStack?.unregister(layerId);
      }
      opts.onChange?.();
    });
    pickerWrap.appendChild(addBtn);

    if (!st.pickerOpen && st._pendingFocus === "trigger") {
      st._pendingFocus = null;
      focusTargetOnMount = addBtn;
    }

    if (st.pickerOpen) {
      const popover = doc.createElement("div");
      popover.className = "pf-kit-filterbar-popover";
      popover.setAttribute("role", "dialog");
      popover.setAttribute("aria-label", t("uikit_filter_popover_title"));
      popover.setAttribute("data-pf-testid", "filterbar-popover");
      popover.tabIndex = -1;
      applyElevation(popover, "floating");
      popover.addEventListener("click", (ev) => ev.stopPropagation());

      const popTitle = doc.createElement("div");
      popTitle.className = "pf-kit-filterbar-pop-title";
      popTitle.textContent = t("uikit_filter_popover_title");
      popover.appendChild(popTitle);

      const fieldTabs = doc.createElement("div");
      fieldTabs.className = "pf-kit-filterbar-field-tabs";
      fieldTabs.setAttribute("role", "tablist");
      const tabButtons: HTMLButtonElement[] = [];
      for (const fd of opts.fields) {
        const ftBtn = doc.createElement("button");
        ftBtn.type = "button";
        const on = st.pickerField === fd.key;
        ftBtn.className = `pf-kit-btn ${on ? "pf-kit-btn--toolbar is-active" : "pf-kit-btn--ghost"}`;
        ftBtn.textContent = fd.label;
        ftBtn.setAttribute("role", "tab");
        ftBtn.setAttribute("aria-selected", String(on));
        ftBtn.setAttribute("data-pf-filter-tab", fd.key);
        applyFocusRing(ftBtn);
        ftBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          st.pickerField = fd.key;
          st._pendingFocus = "popover";
          opts.onChange?.();
        });
        tabButtons.push(ftBtn);
        fieldTabs.appendChild(ftBtn);
      }
      popover.appendChild(fieldTabs);

      const optList = doc.createElement("div");
      optList.className = "pf-kit-filterbar-opt-list";
      const curField =
        opts.fields.find((f) => f.key === st.pickerField) ?? opts.fields[0];
      const optionItems: HTMLElement[] = [];
      const optionItemByValue = new Map<string, HTMLElement>();
      for (const opt of curField.options) {
        const selected = st.hasFilter(curField.key, opt.value);
        const itemEl = renderListItem(optList, {
          title: opt.label,
          selected,
          compact: true,
          renderStart: (slot) => {
            setPfIcon(slot, selected ? "check-circle" : "circle", 14);
          },
          onClick: () => {
            st._pendingFocus = {
              kind: "option",
              fieldKey: curField.key,
              value: opt.value,
            };
            st.toggleFilter(curField.key, opt.value);
            opts.onChange?.();
          },
        });
        itemEl.setAttribute("data-pf-filter-opt", opt.value);
        optionItems.push(itemEl);
        optionItemByValue.set(opt.value, itemEl);
      }
      popover.appendChild(optList);

      popover.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        const active = doc.activeElement as HTMLElement | null;
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          dismissPicker(true);
          return;
        }
        const tabIdx = active
          ? tabButtons.indexOf(active as HTMLButtonElement)
          : -1;
        if (
          tabIdx >= 0 &&
          (ev.key === "ArrowRight" || ev.key === "ArrowLeft")
        ) {
          ev.preventDefault();
          const delta = ev.key === "ArrowRight" ? 1 : -1;
          const nextTab =
            tabButtons[
              (tabIdx + delta + tabButtons.length) % tabButtons.length
            ];
          nextTab?.focus();
          return;
        }
        if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
          if (optionItems.length === 0) return;
          ev.preventDefault();
          const curIdx = active ? optionItems.indexOf(active) : -1;
          let nextIdx: number;
          if (curIdx < 0) {
            nextIdx = ev.key === "ArrowDown" ? 0 : optionItems.length - 1;
          } else {
            nextIdx =
              (curIdx +
                (ev.key === "ArrowDown" ? 1 : -1) +
                optionItems.length) %
              optionItems.length;
          }
          optionItems[nextIdx]?.focus();
          return;
        }
        if (ev.key === "Home" && optionItems.length > 0) {
          ev.preventDefault();
          optionItems[0]?.focus();
          return;
        }
        if (ev.key === "End" && optionItems.length > 0) {
          ev.preventDefault();
          optionItems[optionItems.length - 1]?.focus();
        }
      });

      pickerWrap.appendChild(popover);

      if (st._pendingFocus === "popover") {
        st._pendingFocus = null;
        focusTargetOnMount = optionItems[0] ?? tabButtons[0] ?? popover;
      } else if (
        st._pendingFocus &&
        typeof st._pendingFocus === "object" &&
        st._pendingFocus.kind === "option" &&
        st._pendingFocus.fieldKey === curField.key
      ) {
        const targetVal = st._pendingFocus.value;
        st._pendingFocus = null;
        focusTargetOnMount =
          optionItemByValue.get(targetVal) ?? optionItems[0] ?? popover;
      }

      const win = doc.defaultView || window;
      const clampViewport = () => {
        if (typeof popover.getBoundingClientRect !== "function") return;
        popover.style.removeProperty("--pf-filter-pop-shift-x");
        popover.classList.remove("is-h-clamped");
        const rect = popover.getBoundingClientRect();
        const vw = win.innerWidth || 1024;
        const vh = win.innerHeight || 900;
        if (
          rect.height > 0 &&
          rect.bottom > vh - 8 &&
          rect.top > rect.height + 16
        ) {
          popover.classList.add("is-flipped-up");
        }
        if (rect.width > 0) {
          let shiftX = 0;
          if (rect.left < 8) {
            shiftX = 8 - rect.left;
          }
          if (rect.right + shiftX > vw - 8) {
            shiftX -= rect.right + shiftX - (vw - 8);
          }
          if (rect.left + shiftX < 8) {
            shiftX = 8 - rect.left;
          }
          if (Math.abs(shiftX) >= 1) {
            popover.style.setProperty(
              "--pf-filter-pop-shift-x",
              `${Math.round(shiftX)}px`
            );
            popover.classList.add("is-h-clamped");
          }
        }
      };
      if (typeof win.requestAnimationFrame === "function") {
        win.requestAnimationFrame(clampViewport);
      } else {
        clampViewport();
      }
    } else {
      opts.layerStack?.unregister(layerId);
    }

    mainRow.appendChild(pickerWrap);
  }

  root.appendChild(mainRow);

  if (!opts.hidePills && (st.active.length > 0 || st.query.trim())) {
    const pillsRow = doc.createElement("div");
    pillsRow.className = "pf-kit-filterbar-pills";
    for (const f of st.active) {
      const { fieldLabel, optLabel } = resolveLabels(opts.fields, f);
      const pill = doc.createElement("button");
      pill.type = "button";
      pill.className = "pf-kit-filterbar-pill";
      pill.title = t("uikit_filter_remove_pill");
      applyFocusRing(pill);

      const txt = doc.createElement("span");
      txt.textContent = `${fieldLabel}: ${optLabel}`;
      pill.appendChild(txt);

      const x = doc.createElement("span");
      x.className = "pf-kit-filterbar-pill-x";
      setPfIcon(x, "x", 12);
      pill.appendChild(x);

      pill.addEventListener("click", () => {
        st.toggleFilter(f.fieldKey, f.value);
        opts.onChange?.();
      });
      pillsRow.appendChild(pill);
    }

    const clearBtn = doc.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "pf-kit-btn pf-kit-btn--ghost pf-kit-filterbar-clear";
    clearBtn.textContent = t("uikit_filter_clear");
    applyFocusRing(clearBtn);
    clearBtn.addEventListener("click", () => {
      st.query = "";
      st.clearFilters();
      opts.layerStack?.unregister(layerId);
      opts.onChange?.();
    });
    pillsRow.appendChild(clearBtn);
    root.appendChild(pillsRow);
  }

  parent.appendChild(root);

  if (focusTargetOnMount && typeof focusTargetOnMount.focus === "function") {
    try {
      focusTargetOnMount.focus();
    } catch {
      // Ignore in detached/headless environments
    }
  }

  return root;
}
