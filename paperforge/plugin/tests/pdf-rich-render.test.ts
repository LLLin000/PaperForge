import { describe, it, expect, vi } from "vitest";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
(globalThis as any).document = dom.window.document;
(globalThis as any).window = dom.window;
(globalThis as any).DOMParser = dom.window.DOMParser;

vi.mock("obsidian", () => ({
  App: class {},
  MarkdownRenderer: {
    render: vi.fn(),
  },
  setIcon: vi.fn(),
}));

import * as obsidian from "obsidian";
import {
  sanitizeInlineSvg,
  hasRichVisualSyntax,
  renderRichAnnotationContent,
} from "../src/views/pdf-rich-render";

describe("pdf-rich-render", () => {
  it("sanitizes dangerous SVG tags, inline event handlers, and script URIs", () => {
    const dirty =
      '<svg onclick="alert(1)" viewBox="0 0 100 50"><script>alert(1)</script><foreignObject><div>bad</div></foreignObject><a href="javascript:alert(2)"><rect onload="bad()" width="40" height="20"/></a></svg>';
    const clean = sanitizeInlineSvg(dirty);
    expect(clean).toContain("<svg");
    expect(clean).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toMatch(/<foreignObject/i);
    expect(clean).not.toMatch(/\sonclick=/i);
    expect(clean).not.toMatch(/\sonload=/i);
    expect(clean).not.toMatch(/javascript:/i);
  });

  it("detects rich visual syntax (mermaid, svg, block math, pipe tables)", () => {
    expect(hasRichVisualSyntax("```mermaid\ngraph TD\nA-->B\n```")).toBe(true);
    expect(hasRichVisualSyntax("```svg\n<svg></svg>\n```")).toBe(true);
    expect(hasRichVisualSyntax("Result:\n$$E=mc^2$$")).toBe(true);
    expect(
      hasRichVisualSyntax(
        "Summary:\n| Group | N |\n| --- | --- |\n| Train | 60 |"
      )
    ).toBe(true);
    expect(
      hasRichVisualSyntax("Plain analytical critique without diagrams.")
    ).toBe(false);
  });

  it("renders sanitized SVG fence blocks with lightbox trigger and falls back cleanly on mocked MarkdownRenderer", () => {
    const host = dom.window.document.createElement("div");
    const lightboxSpy = vi.fn();
    (obsidian.MarkdownRenderer.render as any).mockImplementation(
      (_app: unknown, md: string, el: HTMLElement) => {
        const p = el.ownerDocument.createElement("p");
        p.textContent = `RENDERED:${md}`;
        el.appendChild(p);
      }
    );

    renderRichAnnotationContent({
      app: new (obsidian.App as any)(),
      markdown:
        '核心路径比较：\n```svg\n<svg viewBox="0 0 100 40"><rect width="80" height="20" /></svg>\n```\n说明：联合模型提升不显著。',
      containerEl: host,
      sourcePath: "paper.md",
      component: {} as any,
      onOpenLightbox: lightboxSpy,
    });

    const svgEl = host.querySelector(".pf-pdf-rich-svg svg");
    expect(svgEl).not.toBeNull();
    const zoomBtn = host.querySelector(
      ".pf-pdf-visual-zoom-btn"
    ) as HTMLButtonElement | null;
    expect(zoomBtn).not.toBeNull();
    zoomBtn?.click();
    expect(lightboxSpy).toHaveBeenCalledTimes(1);
    const mdEls = host.querySelectorAll(".pf-pdf-rich-md");
    expect(mdEls).toHaveLength(2);
    expect(mdEls[0].textContent).toContain("RENDERED:核心路径比较：");
  });
});
