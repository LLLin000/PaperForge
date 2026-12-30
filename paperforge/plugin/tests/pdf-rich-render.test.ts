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

  it("blocks unquoted javascript:, HTML entities, <animate>, external <use>, <style>, and data:image/svg+xml via DOM walk", () => {
    // Unquoted javascript: fails strict XML parse -> rejected fail-closed ("")
    expect(
      sanitizeInlineSvg("<svg><a href=javascript:alert(1)><rect/></a></svg>")
    ).toBe("");

    // HTML entity encoded javascript: decoded by DOMParser -> removed
    const entityDirty =
      '<svg viewBox="0 0 100 50"><a href="&#x6a;avascript:alert(1)"><rect width="10" height="10"/></a><circle cx="5" cy="5" r="4"/></svg>';
    const entityClean = sanitizeInlineSvg(entityDirty);
    expect(entityClean).toContain("<circle");
    expect(entityClean).not.toMatch(/<a\b/i);
    expect(entityClean).not.toMatch(/javascript:/i);

    // <animate>, <animateTransform>, <set>, <style>, <feImage> stripped
    const animDirty =
      '<svg viewBox="0 0 100 50"><style>rect{fill:url(javascript:alert(1))}</style><rect width="20" height="20" style="fill:red;background:url(https://evil.example/x);color:expression(alert(1))"><animate attributeName="href" to="javascript:alert(1)"/><animateTransform type="rotate"/><set attributeName="onbegin" to="alert(1)"/></rect><feImage href="https://evil.example/img.png"/></svg>';
    const animClean = sanitizeInlineSvg(animDirty);
    expect(animClean).not.toMatch(/<style/i);
    expect(animClean).not.toMatch(/<animate/i);
    expect(animClean).not.toMatch(/<set\b/i);
    expect(animClean).not.toMatch(/<feImage/i);
    expect(animClean).not.toMatch(/url\(/i);
    expect(animClean).not.toMatch(/expression\(/i);
    expect(animClean).toContain("<rect");

    // <use> allows strictly #local-id and blocks data:image/svg+xml or external URLs
    const useDirty =
      '<svg viewBox="0 0 100 50" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><rect id="box1" width="10" height="10"/></defs><use href="#box1"/><use xlink:href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="/><use href="https://evil.example/sprite.svg#x"/></svg>';
    const useClean = sanitizeInlineSvg(useDirty);
    expect(useClean).toContain('href="#box1"');
    expect(useClean).not.toMatch(/data:image\/svg\+xml/i);
    expect(useClean).not.toMatch(/evil\.example/i);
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
