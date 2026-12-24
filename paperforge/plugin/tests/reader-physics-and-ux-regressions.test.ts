// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { classifyImageForDarkInvert } from "../src/views/pdf-dark-mode";
import { PdfLiveTranslationController } from "../src/views/pdf-live-translation";
import { PaperForgeFloatingOrb } from "../src/views/floating-orb";
import {
  resolveTranslatedHeadingRect,
  type PageTextModel,
} from "../src/views/pdf-selection-engine";

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("Deep Reader Physics & UX Regressions (v2.1.8)", () => {
  it("Dark mode classifier inverts image-heavy medical MRI pages (>=35% white margins) while preserving full-bleed color photos", () => {
    // Synthetic Page 2: 45% mid-gray MRI scans, 45% white paper margin, 10% black text
    const w = 100;
    const h = 100;
    const mriPage = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        if (y >= 10 && y < 55 && x >= 10 && x < 90) {
          // Grayscale MRI scan region (mid-gray L ~ 0.45)
          mriPage[idx] = 110;
          mriPage[idx + 1] = 110;
          mriPage[idx + 2] = 110;
          mriPage[idx + 3] = 255;
        } else if (y >= 65 && y < 75 && x >= 10 && x < 90) {
          // Black text lines
          mriPage[idx] = 18;
          mriPage[idx + 1] = 18;
          mriPage[idx + 2] = 18;
          mriPage[idx + 3] = 255;
        } else {
          // White paper background
          mriPage[idx] = 255;
          mriPage[idx + 1] = 255;
          mriPage[idx + 2] = 255;
          mriPage[idx + 3] = 255;
        }
      }
    }
    const mriStats = classifyImageForDarkInvert(mriPage, w, h);
    expect(mriStats.decision).toBe("invert");

    // Synthetic full-bleed saturated color histology/photograph (zero white paper margin)
    const fullBleedPhoto = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h * 4; i += 4) {
      fullBleedPhoto[i] = 210;
      fullBleedPhoto[i + 1] = 65;
      fullBleedPhoto[i + 2] = 140;
      fullBleedPhoto[i + 3] = 255;
    }
    const photoStats = classifyImageForDarkInvert(fullBleedPhoto, w, h);
    expect(photoStats.decision).toBe("preserve");
  });

  it("Translated overlay canvas keeps 100% responsive CSS sizing across zoom bursts and re-renders at updated scale", async () => {
    const root = document.createElement("div");
    const page1 = document.createElement("div");
    page1.className = "pf-pdf-page";
    page1.setAttribute("data-page-number", "1");
    page1.style.width = "612px";
    page1.style.height = "792px";
    root.appendChild(page1);
    document.body.appendChild(root);

    const renderedScales: number[] = [];
    const fakeDoc = {
      numPages: 1,
      getPage: vi.fn(async () => ({
        getViewport: ({ scale }: { scale: number }) => {
          renderedScales.push(scale);
          return { width: 612 * scale, height: 792 * scale };
        },
        render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
      })),
    };

    const ctrl = new PdfLiveTranslationController();
    ctrl.setPaper("P_ZOOM", "zh");
    ctrl.attachContainers(root, new Map([[1, page1]]), null, null);
    ctrl.registerDocument("P_ZOOM", "zh", "/tmp/trans.pdf", fakeDoc);
    ctrl.setMode("translated");
    await ctrl.ensureLoadedAndRender(async () => fakeDoc, [1], 1.0);

    const c1 = page1.querySelector<HTMLCanvasElement>(".pf-trans-pdf-canvas");
    expect(c1).not.toBeNull();
    expect(c1!.style.width).toBe("100%");
    expect(c1!.style.height).toBe("100%");

    // Simulate zoom to 202%
    page1.style.width = "1236px";
    page1.style.height = "1600px";
    ctrl.setScale(2.02, [1]);
    await new Promise((r) => setTimeout(r, 20));

    const c2 = page1.querySelector<HTMLCanvasElement>(".pf-trans-pdf-canvas");
    expect(c2).not.toBeNull();
    expect(c2!.style.width).toBe("100%");
    expect(c2!.style.height).toBe("100%");
    expect(renderedScales.some((s) => Math.abs(s - 2.02) < 0.01)).toBe(true);
  });

  it("Side-by-side scroll sync uses page-anchored alignment across US-Letter multi-page spreads", async () => {
    const root = document.createElement("div");
    const srcScroll = document.createElement("div");
    const sbsHost = document.createElement("div");
    root.appendChild(srcScroll);
    root.appendChild(sbsHost);
    document.body.appendChild(root);

    const pageEls = new Map<number, HTMLElement>();
    for (let p = 1; p <= 3; p++) {
      const el = document.createElement("div");
      el.className = "pf-pdf-page";
      el.setAttribute("data-page-number", String(p));
      el.style.width = "612px";
      el.style.height = "792px";
      Object.defineProperty(el, "offsetTop", { value: (p - 1) * 808 });
      Object.defineProperty(el, "offsetHeight", { value: 792 });
      srcScroll.appendChild(el);
      pageEls.set(p, el);
    }
    Object.defineProperty(srcScroll, "scrollHeight", { value: 2424 });
    Object.defineProperty(srcScroll, "clientHeight", { value: 700 });

    const fakeDoc = {
      numPages: 3,
      getPage: vi.fn(async () => ({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
        }),
        render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
      })),
    };

    const ctrl = new PdfLiveTranslationController();
    ctrl.setPaper("P_SBS", "zh");
    ctrl.attachContainers(root, pageEls, sbsHost, srcScroll);
    ctrl.registerDocument("P_SBS", "zh", "/tmp/trans.pdf", fakeDoc);
    ctrl.setMode("side_by_side");
    await ctrl.ensureLoadedAndRender(async () => fakeDoc, [1], 1.0);

    const sbsScroll = sbsHost.querySelector<HTMLElement>(
      ".pf-trans-sbs-scroll"
    )!;
    expect(sbsScroll).not.toBeNull();
    const wraps = Array.from(
      sbsScroll.querySelectorAll<HTMLElement>(".pf-trans-sbs-page-wrap")
    );
    expect(wraps.length).toBe(3);
    // All 3 right-pane page wraps inherit exact 612x792 dimensions (not hardcoded A4 595x842)
    expect(wraps[1].style.height).toBe("792px");
    expect(wraps[2].style.height).toBe("792px");

    wraps.forEach((wEl, i) => {
      Object.defineProperty(wEl, "offsetTop", { value: i * 808 });
      Object.defineProperty(wEl, "offsetHeight", { value: 792 });
    });
    Object.defineProperty(sbsScroll, "scrollHeight", { value: 2424 });
    Object.defineProperty(sbsScroll, "clientHeight", { value: 700 });

    // Scroll left pane to exact midpoint of Page 2 (808 + 396 = 1204)
    srcScroll.scrollTop = 1204;
    srcScroll.dispatchEvent(new Event("scroll"));
    expect(Math.abs(sbsScroll.scrollTop - 1204)).toBeLessThanOrEqual(2);
  });

  it("Floating Orb search card puts input on top, results below, and toggles closed when clicking the orb", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const orb = new PaperForgeFloatingOrb({
      container: host,
      isZh: true,
      getSearchItems: () => [
        { key: "K1", title: "Shoulder MRI Study", year: "2026" },
      ],
    });

    orb.openMorphSearch();
    expect(orb.isMorphSearchOpen()).toBe(true);

    const wrap = host.querySelector<HTMLElement>(
      '[data-pf-testid="floating-orb-morph-wrap"]'
    )!;
    expect(wrap).not.toBeNull();
    expect(wrap.hidden).toBe(false);
    // Input bar is FIRST (top), results list flows naturally BELOW it
    expect(wrap.firstElementChild?.classList.contains("pf-orb-morph-bar")).toBe(
      true
    );
    expect(wrap.children[1]?.classList.contains("pf-orb-morph-results")).toBe(
      true
    );

    // Clicking the Floating Orb button while search is open smoothly closes search
    const orbBtn = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-btn"]'
    )!;
    orbBtn.click();
    expect(orb.isMorphSearchOpen()).toBe(false);

    orb.destroy();
  });

  it("resolveTranslatedHeadingRect snaps elastic-shifted Chinese headings onto exact rendered text boxes without cross-column jumps", () => {
    const mkLine = (
      idx: number,
      col: number,
      l: number,
      t: number,
      r: number,
      b: number,
      str: string
    ) => ({
      line: { lineIndex: idx, columnId: col, l, t, r, b, runIndices: [idx] },
      run: {
        str,
        l,
        t,
        r,
        b,
        fontH: b - t,
        hasEOL: true,
        charEdges: [l, r],
        lineIndex: idx,
        columnId: col,
        orderIndex: idx,
      },
    });
    const entries = [
      // Left column: shifted UP from English y=0.39 -> Chinese y=0.31
      mkLine(0, 0, 0.08, 0.31, 0.22, 0.33, "案例报告"),
      mkLine(
        1,
        0,
        0.08,
        0.35,
        0.45,
        0.365,
        "一名 20 岁男性在左肩首次出现半脱位"
      ),
      mkLine(
        2,
        0,
        0.08,
        0.39,
        0.46,
        0.405,
        "此处为原来英文标题位置的中文正文内容"
      ),
      // Right column: shifted UP from English y=0.43 -> Chinese y=0.36
      mkLine(3, 1, 0.54, 0.36, 0.64, 0.38, "患者 2"),
      mkLine(
        4,
        1,
        0.54,
        0.43,
        0.9,
        0.445,
        "另一段正文在右侧列继续描述术后复查"
      ),
      // Custom heading shifted DOWN to y=0.62
      mkLine(5, 1, 0.54, 0.62, 0.78, 0.64, "MRI 风险分层"),
    ];
    const model: PageTextModel = {
      pageWidth: 612,
      pageHeight: 792,
      lines: entries.map((e) => e.line),
      runs: entries.map((e) => e.run),
      plainText: entries.map((e) => e.run.str).join("\n"),
    };

    // 1. Standard bilingual synonym match ("CASE REPORTS" -> "案例报告", shifted 8% up)
    const rCase = resolveTranslatedHeadingRect(
      model,
      [0.08, 0.39, 0.28, 0.41],
      "CASE REPORTS"
    );
    expect(Math.abs(rCase[1] - 0.31)).toBeLessThan(0.01);
    expect(rCase[0]).toBeLessThan(0.15);

    // 2. Numbered patient heading in right column ("Patient 2" -> "患者 2")
    const rPat2 = resolveTranslatedHeadingRect(
      model,
      [0.54, 0.43, 0.68, 0.45],
      "Patient 2"
    );
    expect(Math.abs(rPat2[1] - 0.36)).toBeLessThan(0.01);
    expect(rPat2[0]).toBeGreaterThan(0.5);

    // 3. Custom heading with explicit titleZh from trans-cache.zh.json
    const rCustom = resolveTranslatedHeadingRect(
      model,
      [0.54, 0.55, 0.8, 0.57],
      "MRI Risk Stratification",
      "MRI 风险分层"
    );
    expect(Math.abs(rCustom[1] - 0.62)).toBeLessThan(0.01);
  });
});
