import * as obsidian from "obsidian";
import type { App, Component } from "obsidian";
import { t, getActiveLang } from "../i18n";
import { setPfIcon } from "./icons";

function resolveMarkdownRenderer(): typeof obsidian.MarkdownRenderer | null {
  try {
    const mod = (obsidian as unknown as Record<string, unknown>)[
      "MarkdownRenderer"
    ];
    if (mod && typeof (mod as { render?: unknown }).render === "function") {
      return mod as typeof obsidian.MarkdownRenderer;
    }
  } catch {
    // Partial mock fallback in tests without MarkdownRenderer
  }
  return null;
}

const DISALLOWED_SVG_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "link",
  "meta",
  "base",
  "form",
  "style",
  "animate",
  "animatetransform",
  "animatemotion",
  "set",
  "handler",
  "feimage",
]);

const SAFE_LOCAL_FRAGMENT_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;
const URI_ATTR_NAMES = new Set([
  "href",
  "xlink:href",
  "src",
  "action",
  "formaction",
]);
const DANGEROUS_STYLE_RE =
  /url\s*\([^)]*\)|expression\s*\([^)]*\)|javascript\s*:|vbscript\s*:|data\s*:\s*image\/svg\+xml|@import\b[^;]*/gi;

const SVG_FENCE_RE = /```svg\s*\r?\n([\s\S]*?)```/gi;
const RICH_SYNTAX_RE =
  /```(?:mermaid|svg)\b|\$\$[\s\S]+?\$\$|\n\|[^\n]+\|\r?\n\|\s*[:\-| ]+\|/i;

function resolveDomParserCtor(): typeof DOMParser | null {
  if (typeof DOMParser === "function") return DOMParser;
  if (
    typeof window !== "undefined" &&
    typeof (window as unknown as { DOMParser?: typeof DOMParser }).DOMParser ===
      "function"
  ) {
    return (window as unknown as { DOMParser: typeof DOMParser }).DOMParser;
  }
  return null;
}

function resolveXmlSerializerCtor(): typeof XMLSerializer | null {
  if (typeof XMLSerializer === "function") return XMLSerializer;
  if (
    typeof window !== "undefined" &&
    typeof (window as unknown as { XMLSerializer?: typeof XMLSerializer })
      .XMLSerializer === "function"
  ) {
    return (window as unknown as { XMLSerializer: typeof XMLSerializer })
      .XMLSerializer;
  }
  return null;
}

function compactSchemeValue(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) > 0x20) out += raw[i];
  }
  return out.toLowerCase();
}

function isSafeLocalFragment(val: string): boolean {
  const normalized = val.trim();
  return SAFE_LOCAL_FRAGMENT_RE.test(normalized);
}

function sanitizeSvgStyleAttr(rawStyle: string): string {
  // Collapse CSS escapes so obfuscated `url(...)` / `javascript:` cannot bypass checks.
  const withoutEscapes = rawStyle.replace(/\\[0-9a-fA-F]{1,6}\s?|\\./g, "");
  return withoutEscapes
    .replace(DANGEROUS_STYLE_RE, "")
    .replace(/;\s*;/g, ";")
    .trim();
}

function sanitizeSvgTree(svgEl: Element): void {
  const walk = (el: Element): void => {
    const children = Array.from(el.children);
    for (const child of children) {
      const tag = (child.localName || child.nodeName).toLowerCase();
      if (DISALLOWED_SVG_ELEMENTS.has(tag)) {
        child.remove();
        continue;
      }
      if (tag === "a") {
        const hrefAttr =
          child.getAttribute("href") ??
          child.getAttribute("xlink:href") ??
          child.getAttributeNS("http://www.w3.org/1999/xlink", "href");
        if (hrefAttr !== null && !isSafeLocalFragment(hrefAttr)) {
          child.remove();
          continue;
        }
      }
      if (tag === "use") {
        const hrefAttr =
          child.getAttribute("href") ??
          child.getAttribute("xlink:href") ??
          child.getAttributeNS("http://www.w3.org/1999/xlink", "href");
        if (hrefAttr !== null && !isSafeLocalFragment(hrefAttr)) {
          child.remove();
          continue;
        }
      }
      walk(child);
    }

    for (const attr of Array.from(el.attributes)) {
      const rawName = attr.name.toLowerCase();
      const localName = (attr.localName || rawName).toLowerCase();
      if (rawName.startsWith("on") || localName.startsWith("on")) {
        el.removeAttributeNode(attr);
        continue;
      }
      if (URI_ATTR_NAMES.has(rawName) || URI_ATTR_NAMES.has(localName)) {
        if (!isSafeLocalFragment(attr.value)) {
          el.removeAttributeNode(attr);
        }
        continue;
      }
      if (rawName === "style" || localName === "style") {
        const cleanedStyle = sanitizeSvgStyleAttr(attr.value);
        if (cleanedStyle) {
          attr.value = cleanedStyle;
        } else {
          el.removeAttributeNode(attr);
        }
        continue;
      }
      // Block embedded dangerous URI schemes in arbitrary attributes (e.g. values/from/to)
      const valNormalized = compactSchemeValue(attr.value);
      if (
        valNormalized.startsWith("javascript:") ||
        valNormalized.startsWith("vbscript:") ||
        valNormalized.startsWith("data:image/svg+xml") ||
        valNormalized.startsWith("data:text/html")
      ) {
        el.removeAttributeNode(attr);
      }
    }
  };
  walk(svgEl);
}

/**
 * Sanitize inline SVG emitted by an Agent or Markdown note so diagrams render
 * safely inside Obsidian without scripts, event handlers, animation hijacks,
 * external references, or foreign HTML. Uses strict DOMParser XML tree walk
 * and fails closed on parse errors.
 */
export function sanitizeInlineSvg(rawSvg: string): string {
  const src = String(rawSvg || "").trim();
  if (!src) return "";
  const startIdx = src.search(/<svg\b/i);
  if (startIdx < 0) return "";
  const endIdx = src.toLowerCase().lastIndexOf("</svg>");
  let trimmed =
    endIdx > startIdx ? src.slice(startIdx, endIdx + 6) : src.slice(startIdx);

  // Strip DOCTYPE / ENTITY / processing instructions before XML parsing (fail-closed against XXE).
  trimmed = trimmed
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .replace(/<!ENTITY[\s\S]*?>/gi, "")
    .replace(/<\?[\s\S]*?\?>/g, "");

  // Ensure XML-safe SVG namespace when Agent omits xmlns on <svg>
  if (!/<svg\b[^>]*\bxmlns\s*=/i.test(trimmed)) {
    trimmed = trimmed.replace(
      /<svg\b/i,
      '<svg xmlns="http://www.w3.org/2000/svg"'
    );
  }
  if (
    /\bxlink:/i.test(trimmed) &&
    !/<svg\b[^>]*\bxmlns:xlink\s*=/i.test(trimmed)
  ) {
    trimmed = trimmed.replace(
      /<svg\b/i,
      '<svg xmlns:xlink="http://www.w3.org/1999/xlink"'
    );
  }

  const ParserCtor = resolveDomParserCtor();
  if (!ParserCtor) return "";

  let parsed: Document;
  try {
    parsed = new ParserCtor().parseFromString(trimmed, "image/svg+xml");
  } catch {
    return "";
  }
  if (!parsed || parsed.querySelector("parsererror")) {
    return "";
  }
  const svgEl = parsed.documentElement;
  if (!svgEl || (svgEl.localName || svgEl.nodeName).toLowerCase() !== "svg") {
    return "";
  }

  sanitizeSvgTree(svgEl);

  if (!svgEl.getAttribute("xmlns")) {
    svgEl.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }

  const SerializerCtor = resolveXmlSerializerCtor();
  let serialized = "";
  if (SerializerCtor) {
    serialized = new SerializerCtor().serializeToString(svgEl);
  } else if (typeof svgEl.outerHTML === "string") {
    serialized = svgEl.outerHTML;
  } else {
    return "";
  }
  if (!/<svg\b[^>]*\bxmlns\s*=/i.test(serialized)) {
    serialized = serialized.replace(
      /<svg\b/i,
      '<svg xmlns="http://www.w3.org/2000/svg"'
    );
  }
  return serialized;
}

/** Detect Mermaid, inline SVG, block math, or pipe tables in annotation text. */
export function hasRichVisualSyntax(markdown: string): boolean {
  return RICH_SYNTAX_RE.test(String(markdown || ""));
}

export interface RichAnnotationRenderOpts {
  app: App;
  markdown: string;
  containerEl: HTMLElement;
  sourcePath: string;
  component: Component;
  compact?: boolean;
  isZh?: boolean;
  onOpenLightbox?: (
    title: string,
    renderFn: (host: HTMLElement) => void
  ) => void;
}

function resolveRichIsZh(explicit?: boolean): boolean {
  if (typeof explicit === "boolean") return explicit;
  try {
    return getActiveLang() === "zh";
  } catch {
    return false;
  }
}

function attachLightboxTrigger(
  wrapper: HTMLElement,
  title: string,
  ariaLabel: string,
  cloneSource: () => Node | null,
  onOpenLightbox?: RichAnnotationRenderOpts["onOpenLightbox"]
): void {
  if (!onOpenLightbox) return;
  const doc = wrapper.ownerDocument;
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = "pf-pdf-visual-zoom-btn";
  btn.setAttribute("aria-label", ariaLabel);
  btn.title = ariaLabel;
  setPfIcon(btn, "maximize-2", 12);
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onOpenLightbox(title, (host) => {
      const cloned = cloneSource();
      if (cloned) host.appendChild(cloned);
    });
  });
  wrapper.appendChild(btn);
}

function attachMermaidLightboxTriggers(
  mdHost: HTMLElement,
  isZh: boolean,
  onOpenLightbox?: RichAnnotationRenderOpts["onOpenLightbox"]
): void {
  if (!onOpenLightbox) return;
  const candidates = Array.from(
    mdHost.querySelectorAll<HTMLElement>(".mermaid, pre.mermaid")
  );
  if (candidates.length === 0) return;
  // Deduplicate nested `.mermaid` inside `pre.mermaid`
  const mermaidEls = candidates.filter(
    (el) => !candidates.some((other) => other !== el && other.contains(el))
  );
  const ariaLabel = isZh ? "放大查看图表" : "Expand diagram";
  const title = isZh ? "Mermaid 图表" : "Mermaid diagram";
  for (const mermaidEl of mermaidEls) {
    if (mermaidEl.querySelector(":scope > .pf-pdf-visual-zoom-btn")) continue;
    attachLightboxTrigger(
      mermaidEl,
      title,
      ariaLabel,
      () => {
        const clone = mermaidEl.cloneNode(true) as HTMLElement;
        clone
          .querySelectorAll(".pf-pdf-visual-zoom-btn")
          .forEach((b) => b.remove());
        return clone;
      },
      onOpenLightbox
    );
  }
}

/**
 * Render Markdown + Mermaid / mindmap / LaTeX / sanitized inline SVG diagrams
 * into *containerEl* with clean JSDOM fallback when MarkdownRenderer is unavailable.
 */
export function renderRichAnnotationContent(
  opts: RichAnnotationRenderOpts
): void {
  const {
    app,
    markdown,
    containerEl,
    sourcePath,
    component,
    compact = false,
    isZh: explicitIsZh,
    onOpenLightbox,
  } = opts;
  const isZh = resolveRichIsZh(explicitIsZh);
  const text = String(markdown || "").trim();
  containerEl.textContent = "";
  if (!text) return;

  const doc = containerEl.ownerDocument;
  const chunks: Array<{ type: "md" | "svg"; body: string }> = [];
  let cursor = 0;
  SVG_FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SVG_FENCE_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      const mdPart = text.slice(cursor, match.index).trim();
      if (mdPart) chunks.push({ type: "md", body: mdPart });
    }
    chunks.push({ type: "svg", body: match[1] || "" });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    const tail = text.slice(cursor).trim();
    if (tail) chunks.push({ type: "md", body: tail });
  }
  if (chunks.length === 0) {
    chunks.push({ type: "md", body: text });
  }

  for (const chunk of chunks) {
    if (chunk.type === "svg") {
      const safeSvg = sanitizeInlineSvg(chunk.body);
      if (!safeSvg) continue;
      const box = doc.createElement("div");
      box.className = compact
        ? "pf-pdf-rich-svg is-compact"
        : "pf-pdf-rich-svg";
      const parsed = new DOMParser().parseFromString(safeSvg, "image/svg+xml");
      const svgNode = parsed.documentElement;
      if (
        svgNode &&
        svgNode.nodeName.toLowerCase() === "svg" &&
        !parsed.querySelector("parsererror")
      ) {
        box.appendChild(doc.importNode(svgNode, true));
      } else {
        box.textContent = safeSvg;
      }
      if (onOpenLightbox) {
        attachLightboxTrigger(
          box,
          isZh ? "SVG 图表" : "SVG diagram",
          isZh ? "放大查看图表" : "Expand diagram",
          () => box.querySelector("svg")?.cloneNode(true) ?? null,
          onOpenLightbox
        );
      }
      containerEl.appendChild(box);
      continue;
    }

    const mdHost = doc.createElement("div");
    mdHost.className = compact ? "pf-pdf-rich-md is-compact" : "pf-pdf-rich-md";
    containerEl.appendChild(mdHost);

    const mr = resolveMarkdownRenderer();
    const hasObsidianRenderer = Boolean(mr && app != null);
    if (hasObsidianRenderer && mr) {
      let fallbackUsed = false;
      try {
        const ret: unknown = mr.render(
          app,
          chunk.body,
          mdHost,
          sourcePath,
          component
        );
        if (
          ret !== null &&
          typeof ret === "object" &&
          "then" in ret &&
          typeof (ret as PromiseLike<unknown>).then === "function"
        ) {
          void (ret as Promise<unknown>)
            .then(() => {
              if (mdHost.childNodes.length === 0 && !mdHost.textContent) {
                mdHost.textContent = chunk.body;
                return;
              }
              attachMermaidLightboxTriggers(mdHost, isZh, onOpenLightbox);
            })
            .catch(() => {
              if (!fallbackUsed && !mdHost.textContent) {
                fallbackUsed = true;
                mdHost.textContent = chunk.body;
              }
            });
        } else {
          attachMermaidLightboxTriggers(mdHost, isZh, onOpenLightbox);
        }
        // In mocked JSDOM tests where MarkdownRenderer.render is a no-op vi.fn(),
        // ensure visible fallback text if render produced nothing synchronously.
        if (mdHost.childNodes.length === 0 && !ret) {
          fallbackUsed = true;
          mdHost.textContent = chunk.body;
        }
      } catch {
        mdHost.textContent = chunk.body;
      }
    } else {
      mdHost.textContent = chunk.body;
    }
  }
}
