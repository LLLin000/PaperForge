import type {
  EvidenceLocalizationTier,
  EvidenceType,
} from "../client/paperforge-client";
import { t, getActiveLang } from "../i18n";
import { setPfIcon, type PfIconName } from "./icons";

export type EvidenceFilterKind = "all" | "body" | "object";

export interface NormalizedEvidenceHit {
  raw: Record<string, unknown>;
  paperKey: string;
  unitId: string;
  title: string;
  firstAuthor: string;
  year: string;
  journal: string;
  domain: string;
  mainNotePath: string | null;
  notePath: string | null;
  hasPdf: boolean;
  evidenceType: EvidenceType;
  sectionBreadcrumb: string;
  objectLabel: string;
  excerpt: string;
  page: number | null;
  rects: number[][];
  localizationTier: EvidenceLocalizationTier;
  assetStatus: string;
  structureStatus: string;
  score: number | null;
  channels: string[];
  queryIntent: string;
  matchedSnippet?: string;
  matchedQuery?: string;
}

export interface RenderEvidenceListOptions {
  results: unknown[];
  query: string;
  activeIndex: number;
  filter: EvidenceFilterKind;
  scopePaperKey: string | null;
  scopePaperOnly: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError?: string | null;
  alwaysShowFilter?: boolean;
  collectedUnitIds?: Set<string>;
  resolveNotePath: (hit: NormalizedEvidenceHit) => string | null;
  onJumpToPdf: (hit: NormalizedEvidenceHit, notePath: string | null) => void;
  onOpenNote: (
    hit: NormalizedEvidenceHit,
    notePath: string | null,
    mod: boolean
  ) => void;
  onOpenSplit?: (hit: NormalizedEvidenceHit, notePath: string | null) => void;
  onExploreRelated?: (hit: NormalizedEvidenceHit) => void;
  onCopyCitation: (hit: NormalizedEvidenceHit, notePath: string | null) => void;
  onToggleCollect?: (hit: NormalizedEvidenceHit) => void;
  onSelectCard?: (hit: NormalizedEvidenceHit, index: number) => void;
  onFilterChange: (nextFilter: EvidenceFilterKind) => void;
  onScopeChange?: (paperOnly: boolean) => void;
  onLoadMore?: () => void;
  onHoverBind?: (card: HTMLElement, notePath: string | null) => void;
  onContextMenu?: (
    ev: MouseEvent,
    hit: NormalizedEvidenceHit,
    notePath: string | null
  ) => void;
}

/**
 * Single canonical key for compare-basket add, membership check, and removal.
 * Ensures hits without `unitId` never get stuck in the basket.
 */
export function evidenceCollectKey(hit: NormalizedEvidenceHit): string {
  return (
    hit.unitId || `${hit.paperKey}:${hit.page ?? 0}:${hit.excerpt.slice(0, 32)}`
  );
}

function asStr(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function prettyObjectLabel(raw: string): string {
  return raw
    .replace(/^figure_0*(\d+)$/i, "Fig. $1")
    .replace(/^table_0*(\d+)$/i, "Table $1")
    .replace(/^equation_0*(\d+)$/i, "Eq. $1");
}

function inferEvidenceType(
  rec: Record<string, unknown>,
  meta?: Record<string, unknown> | null
): EvidenceType {
  const et = (
    asStr(rec["evidence_type"]) || asStr(meta?.["evidence_type"])
  ).toLowerCase();
  if (et === "body" || et === "figure" || et === "table" || et === "object") {
    return et;
  }
  const ok = (
    asStr(rec["object_kind"]) || asStr(meta?.["object_kind"])
  ).toLowerCase();
  if (ok === "figure" || ok === "table") return ok;
  const sk = (
    asStr(rec["source_kind"] || rec["source"]) ||
    asStr(meta?.["source_kind"] || meta?.["source"])
  ).toLowerCase();
  const lbl = (
    asStr(rec["object_label"]) || asStr(meta?.["object_label"])
  ).toLowerCase();
  if (sk === "object") {
    if (lbl.startsWith("tab")) return "table";
    if (lbl.startsWith("fig")) return "figure";
    return "object";
  }
  return "body";
}

function normalizeRects(raw: unknown): number[][] {
  if (!Array.isArray(raw)) return [];
  const out: number[][] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 4) continue;
    const x0 = Number(item[0]);
    const y0 = Number(item[1]);
    const x1 = Number(item[2]);
    const y1 = Number(item[3]);
    if (
      Number.isFinite(x0) &&
      Number.isFinite(y0) &&
      Number.isFinite(x1) &&
      Number.isFinite(y1) &&
      x0 >= 0 &&
      y0 >= 0 &&
      x1 <= 1.05 &&
      y1 <= 1.05 &&
      x1 > x0 &&
      y1 > y0
    ) {
      out.push([
        Math.max(0, Math.min(1, x0)),
        Math.max(0, Math.min(1, y0)),
        Math.max(0, Math.min(1, x1)),
        Math.max(0, Math.min(1, y1)),
      ]);
    }
  }
  return out;
}

export function normalizeEvidenceHit(
  raw: unknown
): NormalizedEvidenceHit | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const meta =
    rec["metadata"] && typeof rec["metadata"] === "object"
      ? (rec["metadata"] as Record<string, unknown>)
      : null;
  const paperKey =
    asStr(rec["zotero_key"]) ||
    asStr(rec["paper_id"]) ||
    asStr(rec["doc_id"]) ||
    asStr(meta?.["zotero_key"]) ||
    asStr(meta?.["paper_id"]) ||
    asStr(meta?.["doc_id"]);
  const unitId = asStr(rec["unit_id"]) || asStr(rec["id"]);
  const fileName = asStr(rec["file_name"]) || asStr(meta?.["file_name"]);
  const title =
    asStr(rec["title"]) ||
    asStr(meta?.["title"]) ||
    fileName ||
    paperKey ||
    t("ev_untitled");
  const firstAuthor =
    asStr(rec["first_author"]) || asStr(meta?.["first_author"]);
  const yearVal = rec["year"] ?? meta?.["year"];
  const year =
    typeof yearVal === "number" || typeof yearVal === "string"
      ? String(yearVal).trim()
      : "";
  const journal = asStr(rec["journal"]) || asStr(meta?.["journal"]);
  const domain = asStr(rec["domain"]) || asStr(meta?.["domain"]);
  const mainNotePath =
    asStr(rec["main_note_path"]) || asStr(meta?.["main_note_path"]) || null;
  const notePath =
    asStr(rec["note_path"]) || asStr(meta?.["note_path"]) || null;
  const hasPdf =
    rec["has_pdf"] !== undefined
      ? rec["has_pdf"] !== false
      : meta?.["has_pdf"] !== false;

  const evidenceType = inferEvidenceType(rec, meta);
  const rawPath = rec["structure_path"] ?? meta?.["structure_path"];
  const pathParts = Array.isArray(rawPath)
    ? rawPath.map((p) => String(p ?? "").trim()).filter(Boolean)
    : [];
  const sectionBreadcrumb =
    pathParts.join(" / ") ||
    asStr(rec["section_title"]) ||
    asStr(meta?.["section_title"]) ||
    asStr(rec["heading"]) ||
    asStr(meta?.["heading"]);
  const rawObjLabel =
    asStr(rec["object_label"]) || asStr(meta?.["object_label"]);
  const objectLabel = rawObjLabel ? prettyObjectLabel(rawObjLabel) : "";

  const excerpt =
    asStr(rec["caption_text"]) ||
    asStr(rec["text"]) ||
    asStr(rec["chunk_text"]) ||
    asStr(rec["snippet"]) ||
    asStr(rec["abstract"]) ||
    asStr(meta?.["abstract"]);

  const rawAnchor = rec["pdf_anchor"] ?? meta?.["pdf_anchor"];
  const anchor =
    rawAnchor && typeof rawAnchor === "object"
      ? (rawAnchor as Record<string, unknown>)
      : null;
  const anchorPageNum =
    anchor &&
    Number.isFinite(Number(anchor["page"])) &&
    Number(anchor["page"]) >= 1
      ? Math.floor(Number(anchor["page"]))
      : null;
  const rawSpan = rec["page_span"] ?? meta?.["page_span"];
  const ps = Array.isArray(rawSpan) ? rawSpan : [];
  const spanPageNum =
    ps.length > 0 && Number.isFinite(Number(ps[0])) && Number(ps[0]) >= 1
      ? Math.floor(Number(ps[0]))
      : null;
  const topPageRaw = rec["page"] ?? meta?.["page"];
  const topPageNum =
    topPageRaw !== undefined &&
    topPageRaw !== null &&
    topPageRaw !== "" &&
    Number.isFinite(Number(topPageRaw)) &&
    Number(topPageRaw) >= 1
      ? Math.floor(Number(topPageRaw))
      : null;
  const page = anchorPageNum ?? spanPageNum ?? topPageNum;
  const anchorQuality = asStr(anchor?.["quality"]).toLowerCase();
  const isCandidateQuality =
    anchorQuality === "candidate" ||
    anchorQuality === "coarse" ||
    anchorQuality === "page_only";
  const rawRects = anchor ? normalizeRects(anchor["rects"]) : [];

  const statusObj =
    rec["status"] && typeof rec["status"] === "object"
      ? (rec["status"] as Record<string, unknown>)
      : null;
  const rawTier =
    asStr(statusObj?.["localization_tier"]) || asStr(rec["localization_tier"]);
  let localizationTier: EvidenceLocalizationTier;
  if (
    rawTier === "L3_exact" ||
    rawTier === "L2_page" ||
    rawTier === "L1_section" ||
    rawTier === "L0_unresolved"
  ) {
    localizationTier = rawTier;
  } else if (page !== null && rawRects.length > 0 && !isCandidateQuality) {
    localizationTier = "L3_exact";
  } else if (page !== null) {
    localizationTier = "L2_page";
  } else if (sectionBreadcrumb) {
    localizationTier = "L1_section";
  } else {
    localizationTier = "L0_unresolved";
  }
  const rects =
    localizationTier === "L3_exact" && !isCandidateQuality ? rawRects : [];

  const assetStatus = asStr(statusObj?.["asset_status"]) || "not_applicable";
  const structureStatus =
    asStr(statusObj?.["structure_status"]) || "unresolved";

  const rawScore = rec["score"];
  const score =
    typeof rawScore === "number" && Number.isFinite(rawScore) ? rawScore : null;

  const rsObj =
    rec["retrieval_scores"] && typeof rec["retrieval_scores"] === "object"
      ? (rec["retrieval_scores"] as Record<string, unknown>)
      : null;
  const channels = Array.isArray(rsObj?.["channels"])
    ? (rsObj["channels"] as unknown[]).map((c) => String(c))
    : [];
  const queryIntent =
    asStr(rsObj?.["query_intent"]) || asStr(rec["query_intent"]) || "general";

  return {
    raw: rec,
    paperKey,
    unitId,
    title,
    firstAuthor,
    year,
    journal,
    domain,
    mainNotePath,
    notePath,
    hasPdf,
    evidenceType,
    sectionBreadcrumb,
    objectLabel,
    excerpt,
    page,
    rects,
    localizationTier,
    assetStatus,
    structureStatus,
    score,
    channels,
    queryIntent,
  };
}

export function getExactFocusRects(
  hit: Pick<NormalizedEvidenceHit, "localizationTier" | "rects">
): number[][] | undefined {
  return hit.localizationTier === "L3_exact" && hit.rects.length > 0
    ? hit.rects
    : undefined;
}

export function formatEvidenceCitation(
  hit: NormalizedEvidenceHit,
  resolvedNotePath?: string | null
): string {
  const cleanExcerpt = hit.excerpt.replace(/\s+/g, " ").trim();
  const clipped =
    cleanExcerpt.length > 280
      ? `${cleanExcerpt.slice(0, 277)}...`
      : cleanExcerpt;
  const target = resolvedNotePath
    ? resolvedNotePath.replace(/\.md$/i, "")
    : hit.paperKey || hit.title;
  const labelParts: string[] = [];
  if (hit.firstAuthor && hit.year) {
    labelParts.push(`${hit.firstAuthor} ${hit.year}`);
  } else if (hit.paperKey) {
    labelParts.push(hit.paperKey);
  } else {
    labelParts.push(hit.title);
  }
  if (hit.evidenceType !== "body" && hit.objectLabel) {
    labelParts.push(hit.objectLabel);
  }
  if (hit.page !== null) {
    labelParts.push(`p.${hit.page}`);
  }
  const citeTag = `[[${target}|${labelParts.join(" · ")}]]`;
  if (!clipped) return citeTag;
  return `> "${clipped}" — ${citeTag}`;
}

function extractSearchTerms(cleanQuery: string): string[] {
  return cleanQuery
    .replace(/^@\s*/, "")
    .trim()
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2)
    .slice(0, 6);
}

/**
 * Extract a query-centered excerpt window so matches deep inside long units
 * (e.g. char 900) are immediately visible on the collapsed evidence card.
 */
export function buildMatchedExcerptWindow(
  text: string,
  query: string,
  maxLen = 240
): { snippet: string; truncated: boolean } {
  const clean = (text || "").trim();
  if (clean.length <= maxLen) {
    return { snippet: clean, truncated: false };
  }
  const terms = extractSearchTerms(query).map((t) => t.toLowerCase());
  if (terms.length === 0) {
    return { snippet: `${clean.slice(0, maxLen)}...`, truncated: true };
  }

  const lower = clean.toLowerCase();
  const positions: Array<{ pos: number; termIdx: number }> = [];
  terms.forEach((term, termIdx) => {
    let from = 0;
    let hits = 0;
    while (from < lower.length && hits < 8) {
      const idx = lower.indexOf(term, from);
      if (idx === -1) break;
      positions.push({ pos: idx, termIdx });
      from = idx + Math.max(1, term.length);
      hits++;
    }
  });

  if (positions.length === 0) {
    return { snippet: `${clean.slice(0, maxLen)}...`, truncated: true };
  }

  // Score candidate windows anchored slightly before each match to maximize distinct query terms
  let bestStart = Math.max(0, positions[0].pos - Math.floor(maxLen * 0.25));
  let bestDistinct = -1;
  for (const anchor of positions) {
    const start = Math.max(
      0,
      Math.min(clean.length - maxLen, anchor.pos - Math.floor(maxLen * 0.25))
    );
    const end = start + maxLen;
    const distinct = new Set<number>();
    for (const p of positions) {
      if (p.pos >= start && p.pos < end) distinct.add(p.termIdx);
    }
    if (distinct.size > bestDistinct) {
      bestDistinct = distinct.size;
      bestStart = start;
    }
  }

  // Snap start forward to whitespace boundary if inside a word
  if (
    bestStart > 0 &&
    /\w/.test(clean[bestStart]) &&
    /\w/.test(clean[bestStart - 1])
  ) {
    const nextSpace = clean.indexOf(" ", bestStart);
    if (nextSpace !== -1 && nextSpace - bestStart < 24) {
      bestStart = nextSpace + 1;
    }
  }
  const bestEnd = Math.min(clean.length, bestStart + maxLen);
  const prefix = bestStart > 0 ? "…" : "";
  const suffix = bestEnd < clean.length ? "..." : "";
  return {
    snippet: `${prefix}${clean.slice(bestStart, bestEnd).trim()}${suffix}`,
    truncated: true,
  };
}

export async function copyEvidenceClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function formatCollectedComparisonMarkdown(
  hits: NormalizedEvidenceHit[],
  resolveNotePath: (hit: NormalizedEvidenceHit) => string | null = () => null,
  lang?: "zh" | "en"
): string {
  const isZh = (lang ?? (getActiveLang() === "zh" ? "zh" : "en")) === "zh";
  const lines = isZh
    ? ["| 论文 / 来源 | 章节与定位 | 关键证据 |", "| --- | --- | --- |"]
    : [
        "| Paper / Source | Section & Location | Key Evidence |",
        "| --- | --- | --- |",
      ];
  for (const hit of hits) {
    const note = resolveNotePath(hit);
    const target = note
      ? note.replace(/\.md$/i, "")
      : hit.paperKey || hit.title;
    const authorYear =
      [hit.firstAuthor, hit.year].filter(Boolean).join(" ") ||
      hit.paperKey ||
      hit.title;
    const paperCell = `[[${target}|${authorYear}]]`;
    const locParts = [
      (hit.evidenceType !== "body" && hit.objectLabel) || hit.sectionBreadcrumb,
      hit.page !== null ? `p.${hit.page}` : "",
    ].filter(Boolean);
    if (hit.page === null) {
      if (hit.localizationTier === "L1_section") {
        locParts.push(
          isZh ? "仅章节（待核页码）" : "section only (verify page)"
        );
      } else {
        locParts.push(isZh ? "未定位（待核原文）" : "ungrounded (verify PDF)");
      }
    }
    const locCell = locParts.join(" · ") || "—";
    const rawExcerpt = hit.matchedSnippet || hit.excerpt;
    const excerptClean = rawExcerpt
      .replace(/\s+/g, " ")
      .replace(/\|/g, "\\|")
      .trim();
    const clipped =
      excerptClean.length > 260
        ? `${excerptClean.slice(0, 257)}${
            isZh ? "… [已截断，请回看原文]" : "… [clipped — verify source]"
          }`
        : excerptClean;
    lines.push(`| ${paperCell} | ${locCell} | ${clipped || "—"} |`);
  }
  return lines.join("\n");
}

function appendHighlightedExcerpt(
  el: HTMLElement,
  text: string,
  cleanQuery: string
): void {
  const terms = extractSearchTerms(cleanQuery).slice(0, 5);
  if (terms.length === 0) {
    el.textContent = text;
    return;
  }
  const esc = terms.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(${esc.join("|")})`, "gi");
  const parts = text.split(re);
  const doc = el.ownerDocument || document;
  parts.forEach((part, idx) => {
    if (!part) return;
    if (idx % 2 === 1) {
      el.createEl("mark", { cls: "pf-search-hl", text: part });
    } else {
      el.appendChild(doc.createTextNode(part));
    }
  });
}

function locBadgeInfo(hit: NormalizedEvidenceHit): {
  cls: string;
  text: string;
} {
  if (hit.localizationTier === "L3_exact" && hit.page !== null) {
    return {
      cls: "pf-ev-loc-badge is-exact pf-tnum",
      text: t("ev_loc_exact").replace("{p}", String(hit.page)),
    };
  }
  if (hit.localizationTier === "L2_page" && hit.page !== null) {
    return {
      cls: "pf-ev-loc-badge is-page pf-tnum",
      text: t("ev_loc_page").replace("{p}", String(hit.page)),
    };
  }
  if (hit.localizationTier === "L1_section") {
    return {
      cls: "pf-ev-loc-badge is-section",
      text: t("ev_loc_section"),
    };
  }
  return {
    cls: "pf-ev-loc-badge is-unresolved",
    text: t("ev_loc_unresolved"),
  };
}

function addActionButton(
  parent: HTMLElement,
  icon: PfIconName,
  label: string,
  testid: string,
  onClick: (ev: MouseEvent) => void
): HTMLButtonElement {
  const btn = parent.createEl("button", {
    cls: "pf-ev-action-btn",
    attr: {
      type: "button",
      "data-pf-testid": testid,
      title: label,
    },
  }) as HTMLButtonElement;
  const iconHost = btn.createSpan({ cls: "pf-ev-action-icon" });
  setPfIcon(iconHost, icon, 12);
  btn.createEl("span", { text: label });
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    onClick(ev);
  });
  return btn;
}

export function renderEvidenceList(
  container: HTMLElement,
  opts: RenderEvidenceListOptions
): void {
  container.setAttr("aria-live", "polite");

  const normalizedAll = opts.results
    .map((r) => normalizeEvidenceHit(r))
    .filter((x): x is NormalizedEvidenceHit => x !== null);

  if (normalizedAll.length === 0) {
    container.createEl("div", {
      cls: "paperforge-search-empty",
      text: t("dash_no_results"),
    });
    return;
  }

  // Header row (preserves .paperforge-search-results-header & .paperforge-search-mode for compatibility)
  const header = container.createEl("div", {
    cls: "paperforge-search-results-header",
  });
  const countSpan = header.createEl("span", {
    text: t("retrieval_results_count")
      .replace("{n}", String(normalizedAll.length))
      .replace("{s}", normalizedAll.length !== 1 ? "s" : ""),
  });
  countSpan.setAttr("aria-live", "polite");

  const headerRight = header.createDiv({ cls: "pf-ev-header-right" });
  if (opts.scopePaperKey && opts.onScopeChange) {
    const scopeGroup = headerRight.createDiv({ cls: "pf-ev-scope-toggle" });
    const allBtn = scopeGroup.createEl("button", {
      cls: `pf-ev-scope-btn${!opts.scopePaperOnly ? " is-active" : ""}`,
      text: t("ev_scope_library"),
      attr: { type: "button", "data-pf-testid": "ev-scope-all" },
    });
    const paperBtn = scopeGroup.createEl("button", {
      cls: `pf-ev-scope-btn${opts.scopePaperOnly ? " is-active" : ""}`,
      text: t("ev_scope_paper"),
      attr: { type: "button", "data-pf-testid": "ev-scope-paper" },
    });
    allBtn.addEventListener("click", () => opts.onScopeChange?.(false));
    paperBtn.addEventListener("click", () => opts.onScopeChange?.(true));
  }
  headerRight.createEl("span", {
    cls: "paperforge-search-mode",
    text: "@",
  });

  // Type filter bar (always shown in Evidence mode when requested, or when mixed/filtered)
  const bodyCount = normalizedAll.filter(
    (h) => h.evidenceType === "body"
  ).length;
  const objCount = normalizedAll.length - bodyCount;
  if (
    opts.alwaysShowFilter ||
    (bodyCount > 0 && objCount > 0) ||
    opts.filter !== "all"
  ) {
    const filterBar = container.createDiv({
      cls: "pf-ev-filter-bar",
      attr: { "data-pf-testid": "ev-filter-bar" },
    });
    const specs: Array<{
      id: EvidenceFilterKind;
      label: string;
      count: number;
    }> = [
      { id: "all", label: t("ev_filter_all"), count: normalizedAll.length },
      { id: "body", label: t("ev_filter_body"), count: bodyCount },
      { id: "object", label: t("ev_filter_objects"), count: objCount },
    ];
    for (const sp of specs) {
      const pill = filterBar.createEl("button", {
        cls: `pf-ev-filter-pill pf-tnum${opts.filter === sp.id ? " is-active" : ""}`,
        text: opts.alwaysShowFilter ? sp.label : `${sp.label} ${sp.count}`,
        attr: {
          type: "button",
          "data-pf-testid": `ev-filter-${sp.id}`,
          "aria-pressed": opts.filter === sp.id ? "true" : "false",
        },
      });
      pill.addEventListener("click", () => opts.onFilterChange(sp.id));
    }
  }

  const visibleHits = normalizedAll.filter((h) => {
    if (opts.filter === "body") return h.evidenceType === "body";
    if (opts.filter === "object") return h.evidenceType !== "body";
    return true;
  });

  if (visibleHits.length === 0) {
    container.createEl("div", {
      cls: "paperforge-search-empty",
      text: t("ev_filter_empty").replace(
        "{kind}",
        opts.filter === "body" ? t("ev_filter_body") : t("ev_filter_objects")
      ),
    });
    if ((opts.hasMore || opts.loadMoreError) && opts.onLoadMore) {
      const moreRow = container.createDiv({ cls: "pf-ev-load-more-row" });
      if (opts.loadMoreError) {
        moreRow.createEl("div", {
          cls: "pf-ev-load-more-error",
          text: opts.loadMoreError,
          attr: { role: "alert", "data-pf-testid": "ev-load-more-error" },
        });
      }
      const moreBtn = moreRow.createEl("button", {
        cls: "pf-ev-load-more-btn",
        text: opts.loadingMore
          ? t("ev_loading_more")
          : opts.loadMoreError
            ? t("retrieval_retry")
            : t("ev_load_more"),
        attr: {
          type: "button",
          "data-pf-testid": "ev-load-more",
          ...(opts.loadingMore ? { disabled: "true" } : {}),
        },
      });
      moreBtn.addEventListener("click", () => opts.onLoadMore?.());
    }
    return;
  }

  for (let i = 0; i < visibleHits.length; i++) {
    const hit = visibleHits[i];
    const resolvedPath = opts.resolveNotePath(hit);
    const isActive = i === opts.activeIndex;
    const isObj = hit.evidenceType !== "body";

    const card = container.createEl("div", {
      cls: "paperforge-search-result-card pf-ev-card",
      attr: {
        role: "option",
        tabindex: "0",
        "aria-selected": isActive ? "true" : "false",
        "aria-posinset": String(i + 1),
        "aria-setsize": String(visibleHits.length),
        "data-pf-testid": "evidence-card",
        "data-ev-tier": hit.localizationTier,
        "data-ev-type": hit.evidenceType,
      },
    });
    if (isActive) card.addClass("active");

    // 1. Evidence-First Eyebrow: type icon + section/object breadcrumb + hold + localization badge
    const eyebrow = card.createDiv({ cls: "pf-ev-card-eyebrow" });
    if (hit.score !== null) {
      const scoreTitleParts = [`${t("dash_score")}${hit.score.toFixed(3)}`];
      if (hit.channels.length > 0) {
        scoreTitleParts.push(hit.channels.join("+"));
      }
      eyebrow.setAttr("title", scoreTitleParts.join(" · "));
    }
    const eyebrowLeft = eyebrow.createDiv({ cls: "pf-ev-card-eyebrow-left" });
    const iconSpan = eyebrowLeft.createSpan({ cls: "pf-ev-type-icon" });
    setPfIcon(iconSpan, isObj ? "layout-grid" : "file-text", 13);
    const crumb =
      (isObj && hit.objectLabel) || hit.sectionBreadcrumb || hit.objectLabel;
    if (crumb) {
      eyebrowLeft.createEl("span", {
        cls: "paperforge-search-result-section pf-ev-breadcrumb pf-tnum",
        text: crumb,
      });
    }
    if (hit.assetStatus === "hold") {
      eyebrowLeft.createEl("span", {
        cls: "pf-ev-hold-badge",
        text: t("ev_hold_badge"),
        attr: { "data-pf-testid": "ev-hold-badge" },
      });
    }
    const loc = locBadgeInfo(hit);
    eyebrow.createEl("span", {
      cls: loc.cls,
      text: loc.text,
      attr: { "data-pf-testid": "ev-loc-badge" },
    });

    // 2. Hero Excerpt: query-centered window with inline expand/collapse
    if (hit.excerpt) {
      const MAX_COLLAPSED = 240;
      const win = buildMatchedExcerptWindow(
        hit.excerpt,
        opts.query,
        MAX_COLLAPSED
      );
      const needsExpand = win.truncated;
      let expanded = false;
      const snipEl = card.createEl("div", {
        cls: `pf-ev-excerpt${isObj ? " is-object" : ""}`,
        attr: { "data-pf-testid": "ev-excerpt" },
      });
      const renderExcerptText = () => {
        snipEl.empty();
        const shown = !needsExpand || expanded ? hit.excerpt : win.snippet;
        appendHighlightedExcerpt(snipEl, shown, opts.query);
      };
      renderExcerptText();

      if (needsExpand) {
        const expandBtn = card.createEl("button", {
          cls: "pf-ev-expand-btn",
          text: t("ev_expand"),
          attr: { type: "button", "data-pf-testid": "ev-expand-btn" },
        });
        expandBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          expanded = !expanded;
          renderExcerptText();
          expandBtn.setText(expanded ? t("ev_collapse") : t("ev_expand"));
        });
      }
    }

    // 3. Attribution row: paper title + author/year/journal
    const attrib = card.createDiv({ cls: "pf-ev-card-attribution" });
    attrib.createEl("div", {
      cls: "paperforge-search-result-title pf-ev-card-title",
      text: hit.title,
    });
    const metaParts = [hit.firstAuthor, hit.year, hit.journal].filter(Boolean);
    if (metaParts.length > 0) {
      const meta = attrib.createEl("div", {
        cls: "paperforge-search-result-meta pf-ev-card-meta",
      });
      if (hit.firstAuthor) {
        meta.createEl("span", {
          cls: "paperforge-search-result-author",
          text: hit.firstAuthor,
        });
      }
      if (hit.year) {
        meta.createEl("span", {
          cls: "paperforge-search-result-year pf-tnum",
          text: hit.year,
        });
      }
      if (hit.journal) {
        meta.createEl("span", {
          cls: "pf-ev-card-journal",
          text: hit.journal,
        });
      }
    }

    // 4. Reading & collection interaction footer
    const actions = card.createDiv({ cls: "pf-ev-actions" });
    if (hit.page !== null) {
      addActionButton(
        actions,
        "mouse-pointer-click",
        t("ev_action_jump_pdf"),
        "ev-jump-pdf",
        () => opts.onJumpToPdf(hit, resolvedPath)
      );
    }
    if (opts.onOpenSplit) {
      addActionButton(
        actions,
        "columns-2",
        t("ev_action_split"),
        "ev-open-split",
        () => opts.onOpenSplit?.(hit, resolvedPath)
      );
    }
    if (opts.onToggleCollect) {
      const isCollected = Boolean(
        opts.collectedUnitIds?.has(evidenceCollectKey(hit))
      );
      const collectBtn = addActionButton(
        actions,
        isCollected ? "check" : "plus",
        isCollected ? t("ev_action_collected") : t("ev_action_collect"),
        "ev-collect-btn",
        () => opts.onToggleCollect?.(hit)
      );
      if (isCollected) collectBtn.addClass("is-collected");
    }
    if (opts.onExploreRelated && hit.paperKey) {
      addActionButton(
        actions,
        "layers",
        t("ev_action_related"),
        "ev-explore-related",
        () => opts.onExploreRelated?.(hit)
      );
    }
    addActionButton(
      actions,
      "book-open",
      t("ev_action_note"),
      "ev-open-note",
      (ev) =>
        opts.onOpenNote(hit, resolvedPath, Boolean(ev.ctrlKey || ev.metaKey))
    );
    addActionButton(
      actions,
      "quote",
      t("ev_action_copy_cite"),
      "ev-copy-cite",
      () => opts.onCopyCitation(hit, resolvedPath)
    );

    // Card click / keyboard / hover / context menu
    const triggerPrimary = (mod: boolean) => {
      if (opts.onSelectCard && !mod) {
        opts.onSelectCard(hit, i);
        return;
      }
      if (!mod && hit.page !== null) {
        opts.onJumpToPdf(hit, resolvedPath);
      } else {
        opts.onOpenNote(hit, resolvedPath, mod);
      }
    };
    card.addEventListener("click", (ev: MouseEvent) => {
      triggerPrimary(Boolean(ev.ctrlKey || ev.metaKey));
    });
    card.addEventListener("auxclick", (ev: MouseEvent) => {
      if (ev.button !== 1) return;
      ev.preventDefault();
      opts.onOpenNote(hit, resolvedPath, true);
    });
    card.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "Enter" && ev.shiftKey && opts.onOpenSplit) {
        ev.preventDefault();
        opts.onOpenSplit(hit, resolvedPath);
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        triggerPrimary(Boolean(ev.ctrlKey || ev.metaKey));
      }
    });
    opts.onHoverBind?.(card, resolvedPath);
    if (opts.onContextMenu) {
      card.addEventListener("contextmenu", (ev: MouseEvent) => {
        opts.onContextMenu?.(ev, hit, resolvedPath);
      });
    }
  }

  if ((opts.hasMore || opts.loadMoreError) && opts.onLoadMore) {
    const moreRow = container.createDiv({ cls: "pf-ev-load-more-row" });
    if (opts.loadMoreError) {
      moreRow.createEl("div", {
        cls: "pf-ev-load-more-error",
        text: opts.loadMoreError,
        attr: { role: "alert", "data-pf-testid": "ev-load-more-error" },
      });
    }
    const moreBtn = moreRow.createEl("button", {
      cls: "pf-ev-load-more-btn",
      text: opts.loadingMore
        ? t("ev_loading_more")
        : opts.loadMoreError
          ? t("retrieval_retry")
          : t("ev_load_more"),
      attr: {
        type: "button",
        "data-pf-testid": "ev-load-more",
        ...(opts.loadingMore ? { disabled: "true" } : {}),
      },
    });
    moreBtn.addEventListener("click", () => opts.onLoadMore?.());
  }
}
