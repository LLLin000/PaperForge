// @vitest-environment jsdom
/**
 * Focused tests for PaperForgeStatusView.open(): right-sidebar leaf
 * acquisition (ensureSideLeaf -> getRightLeaf -> getLeaf), query
 * application on fresh/existing leaves, and localized paperKey
 * not-found handling.
 */
import { describe, it, expect, vi } from "vitest";
import { I18N_DICTIONARIES } from "../src/i18n";
import { PaperForgeStatusView } from "../src/views/dashboard";

function mockView(overrides: Record<string, unknown> = {}) {
  return {
    _searchInput: null as any,
    _searchQuery: "",
    _setSearchOpen: vi.fn(),
    executeSearch: vi.fn(async () => {}),
    _detectAndSwitch: vi.fn(async () => {}),
    _findEntry: vi.fn(() => null),
    ...overrides,
  };
}

function leafWith(view: unknown) {
  return { setViewState: vi.fn(async () => {}), view };
}

function pluginWith(
  workspace: Record<string, unknown>,
  extra: Record<string, unknown> = {}
) {
  return { app: { workspace }, ...extra } as any;
}

describe("PaperForgeStatusView.open sidebar leaf acquisition", () => {
  it("prefers ensureSideLeaf('right') when available", async () => {
    const view = mockView();
    const leaf = leafWith(view);
    const ensureSideLeaf = vi.fn(async () => leaf);
    const getRightLeaf = vi.fn(() => {
      throw new Error("getRightLeaf must not be called");
    });
    const getLeaf = vi.fn();
    const revealLeaf = vi.fn(async () => {});
    const result = await PaperForgeStatusView.open(
      pluginWith({
        getLeavesOfType: () => [],
        ensureSideLeaf,
        getRightLeaf,
        getLeaf,
        revealLeaf,
      })
    );
    expect(ensureSideLeaf).toHaveBeenCalledWith("paperforge-status", "right", {
      active: true,
      split: false,
      reveal: true,
    });
    expect(getRightLeaf).not.toHaveBeenCalled();
    expect(getLeaf).not.toHaveBeenCalled();
    expect(leaf.setViewState).toHaveBeenCalledWith({
      type: "paperforge-status",
      active: true,
    });
    expect(revealLeaf).toHaveBeenCalledWith(leaf);
    expect(result).toBe(view);
  });

  it("falls back to getRightLeaf(false) when ensureSideLeaf is absent", async () => {
    const view = mockView();
    const leaf = leafWith(view);
    const getRightLeaf = vi.fn(() => leaf);
    const getLeaf = vi.fn();
    const revealLeaf = vi.fn(async () => {});
    const result = await PaperForgeStatusView.open(
      pluginWith({
        getLeavesOfType: () => [],
        getRightLeaf,
        getLeaf,
        revealLeaf,
      })
    );
    expect(getRightLeaf).toHaveBeenCalledWith(false);
    expect(getLeaf).not.toHaveBeenCalled();
    expect(leaf.setViewState).toHaveBeenCalledWith({
      type: "paperforge-status",
      active: true,
    });
    expect(revealLeaf).toHaveBeenCalledWith(leaf);
    expect(result).toBe(view);
  });

  it("falls back to getLeaf('tab') when getRightLeaf returns null", async () => {
    const view = mockView();
    const leaf = leafWith(view);
    const getRightLeaf = vi.fn(() => null);
    const getLeaf = vi.fn(() => leaf);
    const revealLeaf = vi.fn(async () => {});
    const result = await PaperForgeStatusView.open(
      pluginWith({
        getLeavesOfType: () => [],
        getRightLeaf,
        getLeaf,
        revealLeaf,
      })
    );
    expect(getRightLeaf).toHaveBeenCalledWith(false);
    expect(getLeaf).toHaveBeenCalledWith("tab");
    expect(result).toBe(view);
  });

  it("reuses an existing leaf of the same type before acquiring a new one", async () => {
    const view = mockView();
    const leaf = leafWith(view);
    const ensureSideLeaf = vi.fn(async () => leafWith(mockView()));
    const revealLeaf = vi.fn(async () => {});
    const result = await PaperForgeStatusView.open(
      pluginWith({
        getLeavesOfType: () => [leaf],
        ensureSideLeaf,
        revealLeaf,
      })
    );
    expect(revealLeaf).toHaveBeenCalledWith(leaf);
    expect(ensureSideLeaf).not.toHaveBeenCalled();
    expect(result).toBe(view);
  });
});

describe("PaperForgeStatusView.open query handling", () => {
  it("sets query and executes search without throwing when input is null", async () => {
    const view = mockView();
    const leaf = leafWith(view);
    const result = await PaperForgeStatusView.open(
      pluginWith({
        getLeavesOfType: () => [leaf],
        revealLeaf: vi.fn(async () => {}),
      }),
      { query: "attention paper" }
    );
    expect(view._setSearchOpen).toHaveBeenCalledWith(true);
    expect(view._searchQuery).toBe("attention paper");
    expect(view.executeSearch).toHaveBeenCalledTimes(1);
    expect(result).toBe(view);
  });

  it("sets input value and focuses it when the input exists", async () => {
    const input = { value: "", focus: vi.fn() };
    const view = mockView({ _searchInput: input });
    const leaf = leafWith(view);
    await PaperForgeStatusView.open(
      pluginWith({
        getLeavesOfType: () => [leaf],
        revealLeaf: vi.fn(async () => {}),
      }),
      { query: "graph neural nets" }
    );
    expect(input.value).toBe("graph neural nets");
    expect(input.focus).toHaveBeenCalledTimes(1);
    expect(view._searchQuery).toBe("graph neural nets");
    expect(view.executeSearch).toHaveBeenCalledTimes(1);
  });

  it("builds the panel first on a fresh leaf whose search UI is not wired yet", async () => {
    const input = { value: "", focus: vi.fn() };
    const view: any = mockView();
    view._buildPanel = vi.fn(() => {
      view._searchInput = input;
    });
    const containerEl = document.createElement("div") as any;
    containerEl.createEl = vi.fn();
    view.containerEl = containerEl;
    const leaf = leafWith(view);
    const ensureSideLeaf = vi.fn(async () => leaf);
    await PaperForgeStatusView.open(
      pluginWith({
        getLeavesOfType: () => [],
        ensureSideLeaf,
        revealLeaf: vi.fn(async () => {}),
      }),
      { query: "fresh leaf query" }
    );
    expect(view._buildPanel).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("fresh leaf query");
    expect(input.focus).toHaveBeenCalledTimes(1);
    expect(view.executeSearch).toHaveBeenCalledTimes(1);
  });
});

describe("PaperForgeStatusView.open paperKey handling", () => {
  it("refreshes the base snapshot before switching when the key is unresolved", async () => {
    const view = mockView();
    const leaf = leafWith(view);
    const refreshBaseSnapshot = vi.fn(async () => null);
    await PaperForgeStatusView.open(
      pluginWith(
        {
          getLeavesOfType: () => [leaf],
          revealLeaf: vi.fn(async () => {}),
        },
        { refreshBaseSnapshot, getBaseSnapshotCache: () => null }
      ),
      { paperKey: "MISSING1" }
    );
    expect(refreshBaseSnapshot).toHaveBeenCalledTimes(1);
    expect(view._detectAndSwitch).toHaveBeenCalledWith({
      mode: "paper",
      filePath: null,
      key: "MISSING1",
      domain: null,
    });
  });

  it("skips the snapshot refresh when the key already resolves", async () => {
    const view = mockView({
      _findEntry: vi.fn(() => ({ zotero_key: "K1" })),
    });
    const leaf = leafWith(view);
    const refreshBaseSnapshot = vi.fn(async () => null);
    await PaperForgeStatusView.open(
      pluginWith(
        {
          getLeavesOfType: () => [leaf],
          revealLeaf: vi.fn(async () => {}),
        },
        { refreshBaseSnapshot, getBaseSnapshotCache: () => null }
      ),
      { paperKey: "K1" }
    );
    expect(refreshBaseSnapshot).not.toHaveBeenCalled();
    expect(view._detectAndSwitch).toHaveBeenCalledWith({
      mode: "paper",
      filePath: null,
      key: "K1",
      domain: null,
    });
  });

  it("has localized dash_paper_not_found keys with {key} in both languages", () => {
    const en = I18N_DICTIONARIES.en.dash_paper_not_found;
    const zh = I18N_DICTIONARIES.zh.dash_paper_not_found;
    expect(en).toContain("{key}");
    expect(zh).toContain("{key}");
    expect(zh).not.toBe(en);
    expect(en.replace("{key}", "ABC")).toBe(
      'Paper "ABC" not found in canonical index. Sync first.'
    );
  });
});
