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

const DISALLOWED_SVG_TAGS_RE =
  /<\s*(script|foreignObject|iframe|object|embed|link|meta|base|form)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>|<\s*(script|foreignObject|iframe|object|embed|link|meta|base|form)\b[^>]*\/?\s*>/gi;

const INLINE_EVENT_ATTR_RE = /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

const DANGEROUS_URI_ATTR_RE =
  /(\s(?:href|xlink:href|src|action|formaction)\s*=\s*)(["'])\s*(?:javascript:|vbscript:|data\s*:\s*text\/html)[^"']*\2/gi;

const SVG_CSS_EXPR_RE = /expression\s*\([^)]*\)|javascript\s*:/gi;

const SVG_FENCE_RE = /```svg\s*\r?\n([\s\S]*?)```/gi;
const RICH_SYNTAX_RE =
  /```(?:mermaid|svg)\b|\$\$[\s\S]+?\$\$|\n\|[^\n]+\|\r?\n\|\s*[:\-| ]+\|/i;

/**
 * Sanitize inline SVG emitted by an Agent or Markdown note so diagrams render
 * safely inside Obsidian without scripts, event handlers, or foreign HTML.
 */
export function sanitizeInlineSvg(rawSvg: string): string {
  const src = String(rawSvg || "").trim();
  if (!src) return "";
  const startIdx = src.search(/<svg\b/i);
  if (startIdx < 0) return "";
  const endIdx = src.toLowerCase().lastIndexOf("</svg>");
  const trimmed =
    endIdx > startIdx ? src.slice(startIdx, endIdx + 6) : src.slice(startIdx);

  let cleaned = trimmed
    .replace(/<!DOCTYPE[^>]*>/gi, "")
    .replace(DISALLOWED_SVG_TAGS_RE, "")
    .replace(INLINE_EVENT_ATTR_RE, "")
    .replace(DANGEROUS_URI_ATTR_RE, "$1$2#$2")
    .replace(SVG_CSS_EXPR_RE, "");

  // Ensure XML-safe responsive scaling when Agent omits explicit viewBox/sizing helpers
  if (!/<svg\b[^>]*\bxmlns\s*=/i.test(cleaned)) {
    cleaned = cleaned.replace(
      /<svg\b/i,
      '<svg xmlns="http://www.w3.org/2000/svg"'
    );
  }
  return cleaned;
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
