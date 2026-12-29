import {
  EvidenceResultDto,
  RelatedPaperDto,
  RelatedPapersResponseDto,
} from "../client/paperforge-client";
import { t } from "../i18n";
import { setPfIcon } from "./icons";

export interface RenderRelatedPapersOptions {
  data: RelatedPapersResponseDto | null;
  loading: boolean;
  error: string | null;
  selectedKey: string | null;
  onSelectPaper: (zoteroKey: string) => void;
  onOpenRelatedNote: (paper: RelatedPaperDto) => void;
  onJumpToBridgeEvidence: (
    paper: RelatedPaperDto,
    evidence: EvidenceResultDto
  ) => void;
  onOpenBridgeSplit?: (
    paper: RelatedPaperDto,
    evidence: EvidenceResultDto
  ) => void;
  onRetry?: () => void;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function relationTypeLabel(type: string): string {
  switch (type) {
    case "citation":
      return t("rel_type_citation");
    case "suspected_citation":
      return t("rel_type_suspected_citation");
    case "semantic":
      return t("rel_type_semantic");
    case "collection":
      return t("rel_type_collection");
    case "domain":
      return t("rel_type_domain");
    case "venue":
      return t("rel_type_venue");
    case "lexical":
      return t("rel_type_lexical");
    default:
      return t("rel_type_metadata");
  }
}

function bridgeRoleLabel(role: string): string {
  switch (role) {
    case "citation_context":
    case "context":
      return t("rel_role_citation_context");
    case "results":
      return t("rel_role_results");
    case "discussion":
      return t("rel_role_discussion");
    case "methods":
      return t("rel_role_methods");
    case "introduction":
    case "background":
      return t("rel_role_introduction");
    case "abstract":
      return t("rel_role_abstract");
    default:
      return t("rel_role_body");
  }
}

function bridgePageOf(ev: EvidenceResultDto): number | null {
  const anchorPage = ev.pdf_anchor?.page;
  if (
    typeof anchorPage === "number" &&
    Number.isFinite(anchorPage) &&
    anchorPage >= 1
  ) {
    return Math.floor(anchorPage);
  }
  const span = (ev as { page_span?: unknown }).page_span;
  if (Array.isArray(span) && span.length > 0) {
    const first = Number(span[0]);
    if (Number.isFinite(first) && first >= 1) return Math.floor(first);
  }
  const topPage = (ev as { page?: unknown }).page;
  if (typeof topPage === "number" && Number.isFinite(topPage) && topPage >= 1) {
    return Math.floor(topPage);
  }
  return null;
}

function bridgeTierOf(ev: EvidenceResultDto): string {
  const rawStatus = (ev as { status?: unknown }).status;
  if (rawStatus && typeof rawStatus === "object") {
    const tier = (rawStatus as { localization_tier?: unknown })
      .localization_tier;
    if (typeof tier === "string" && tier.trim()) return tier.trim();
  }
  const topTier = (ev as { localization_tier?: unknown }).localization_tier;
  if (typeof topTier === "string" && topTier.trim()) return topTier.trim();
  const page = bridgePageOf(ev);
  const rects = ev.pdf_anchor?.rects;
  if (page !== null && Array.isArray(rects) && rects.length > 0) {
    return "L3_exact";
  }
  if (page !== null) return "L2_page";
  if (ev.section_title) return "L1_section";
  return "L0_unresolved";
}

function friendlyTierLabel(tier: string): string {
  switch (tier) {
    case "L3_exact":
      return t("rel_tier_exact");
    case "L2_page":
      return t("rel_tier_page");
    case "L1_section":
      return t("rel_tier_section");
    case "L0":
    case "L0_unresolved":
    default:
      return t("ev_loc_unresolved");
  }
}

function createSvgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function cleanDisplayTitle(raw: string): string {
  return (raw || "")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateLabel(text: string, maxLen = 16): string {
  const clean = (text || "").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

let graphUidCounter = 0;

interface GraphNodePos {
  x: number;
  y: number;
  r: number;
  item: RelatedPaperDto;
}

function parseValidYear(year: unknown): number | null {
  if (year === null || year === undefined || year === "") return null;
  const num = typeof year === "number" ? year : Number(String(year).trim());
  return Number.isFinite(num) && num > 1900 && num < 2100
    ? Math.round(num)
    : null;
}

function formatSpokeShortLabel(item: RelatedPaperDto): string {
  if (item.citation_key) {
    return truncateLabel(item.citation_key.trim(), 14);
  }
  const surname = item.first_author
    ? item.first_author.split(",")[0].trim().split(/\s+/).pop() || ""
    : "";
  const yr = parseValidYear(item.year);
  if (surname && yr) {
    return truncateLabel(`${surname} ${yr}`, 14);
  }
  return truncateLabel(surname || item.zotero_key, 14);
}

function solveConstellationPositions(
  data: RelatedPapersResponseDto,
  spokes: RelatedPaperDto[]
): {
  centerX: number;
  spineY: number;
  axisY: number;
  centerYear: number | null;
  tickYears: number[];
  nodes: GraphNodePos[];
} {
  const xMin = 48;
  const xMax = 332;
  const yMin = 30;
  const yMax = 170;
  const spineY = 104;
  const axisY = 192;

  const centerYear = parseValidYear(data.center.year);
  const spokeYears = spokes.map((s) => parseValidYear(s.year));
  const allYears = [
    ...(centerYear !== null ? [centerYear] : []),
    ...spokeYears.filter((y): y is number => y !== null),
  ];
  const uniqueYears = Array.from(new Set(allYears)).sort((a, b) => a - b);
  const hasChrono = uniqueYears.length >= 2;
  const minY = hasChrono ? uniqueYears[0] : 0;
  const maxY = hasChrono ? uniqueYears[uniqueYears.length - 1] : 0;

  const mapYearToX = (yr: number): number =>
    xMin + ((yr - minY) / Math.max(1, maxY - minY)) * (xMax - xMin);

  const centerX =
    hasChrono && centerYear !== null ? mapYearToX(centerYear) : 190;

  // Pick up to 5 evenly spaced tick years, always keeping min, max, and centerYear
  let tickYears: number[] = [];
  if (hasChrono) {
    const picked = new Set<number>([minY, maxY]);
    if (centerYear !== null) picked.add(centerYear);
    if (uniqueYears.length <= 5) {
      for (const y of uniqueYears) picked.add(y);
    } else {
      const step = (uniqueYears.length - 1) / 4;
      for (let i = 1; i < 4; i++) {
        picked.add(uniqueYears[Math.round(i * step)]);
      }
    }
    tickYears = Array.from(picked).sort((a, b) => a - b);
  }

  // Sort spokes by descending score to balance higher-relevance nodes closer to the spine
  const indexed = spokes
    .map((item, idx) => ({ item, idx, yr: spokeYears[idx] }))
    .sort((a, b) => b.item.score - a.item.score);

  const fallbackLeftX = [82, 130, 66, 152];
  const fallbackRightX = [298, 250, 314, 228];
  let leftIdx = 0;
  let rightIdx = 0;
  let sameYearAlt = 0;

  const nodes: GraphNodePos[] = [];
  for (let rank = 0; rank < indexed.length; rank++) {
    const { item, yr } = indexed[rank];
    const citedByCenter = Boolean(item.signals?.cited_by_center);
    const citesCenter = Boolean(item.signals?.cites_center);

    let x: number;
    if (hasChrono && yr !== null) {
      x = mapYearToX(yr);
      if (centerYear !== null && yr === centerYear) {
        const dir = citedByCenter
          ? -1
          : citesCenter
            ? 1
            : sameYearAlt++ % 2 === 0
              ? -1
              : 1;
        x += dir * 32;
      }
    } else if (hasChrono) {
      const dir = citedByCenter
        ? -1
        : citesCenter
          ? 1
          : rank % 2 === 0
            ? -1
            : 1;
      x = centerX + dir * (40 + (rank % 3) * 22);
    } else if (citedByCenter) {
      x = fallbackLeftX[leftIdx++ % fallbackLeftX.length];
    } else if (citesCenter) {
      x = fallbackRightX[rightIdx++ % fallbackRightX.length];
    } else if (rank % 2 === 0) {
      x = fallbackLeftX[leftIdx++ % fallbackLeftX.length];
    } else {
      x = fallbackRightX[rightIdx++ % fallbackRightX.length];
    }

    const sign = rank % 2 === 0 ? -1 : 1;
    const clampedScore = Math.min(1, Math.max(0, item.score));
    const offset = 30 + (1 - clampedScore) * 38;
    const y = spineY + sign * offset;
    const r = Number((5.8 + clampedScore * 3.0).toFixed(2));

    nodes.push({
      x: Math.min(336, Math.max(44, x)),
      y: Math.min(yMax, Math.max(yMin, y)),
      r,
      item,
    });
  }

  // Deterministic 2D relaxation pass to prevent node/label overlap
  for (let iter = 0; iter < 18; iter++) {
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      // Keep clear of center node + center pill
      const dxC = a.x - centerX;
      const dyC = a.y - (spineY + 6);
      if (Math.abs(dxC) < 52 && Math.abs(dyC) < 36) {
        const pushY = dyC >= 0 ? 1 : -1;
        a.y += pushY * (36 - Math.abs(dyC)) * 0.45;
        if (Math.abs(dxC) < 28) {
          a.x += (dxC >= 0 ? 1 : -1) * 4;
        }
      }

      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        if (Math.abs(dx) < 54 && Math.abs(dy) < 32) {
          const pushY = dy >= 0 ? 1 : -1;
          const deltaY = (32 - Math.abs(dy)) * 0.35;
          a.y -= pushY * deltaY;
          b.y += pushY * deltaY;
          if (Math.abs(dx) < 24) {
            const pushX = dx >= 0 ? 1 : -1;
            a.x -= pushX * 2.5;
            b.x += pushX * 2.5;
          }
        }
      }

      a.x = Math.min(336, Math.max(44, a.x));
      a.y = Math.min(yMax, Math.max(yMin, a.y));
    }
  }

  return { centerX, spineY, axisY, centerYear, tickYears, nodes };
}

function buildBezierEdgePath(
  sx: number,
  sy: number,
  ex: number,
  ey: number,
  trimStart: number,
  trimEnd: number
): string {
  const dx = ex - sx;
  const dy = ey - sy;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;

  const p1x = sx + ux * trimStart;
  const p1y = sy + uy * trimStart;
  const p2x = ex - ux * trimEnd;
  const p2y = ey - uy * trimEnd;

  if (Math.abs(p2x - p1x) < 28) {
    const curveDir = p1x >= 190 ? 1 : -1;
    const cx1 = p1x + curveDir * 28;
    const cx2 = p2x + curveDir * 28;
    return `M ${p1x.toFixed(1)} ${p1y.toFixed(1)} C ${cx1.toFixed(1)} ${p1y.toFixed(1)}, ${cx2.toFixed(1)} ${p2y.toFixed(1)}, ${p2x.toFixed(1)} ${p2y.toFixed(1)}`;
  }

  const sign = p2x >= p1x ? 1 : -1;
  const cpx = Math.max(24, Math.abs(p2x - p1x) * 0.48);
  const cx1 = p1x + sign * cpx;
  const cx2 = p2x - sign * cpx;
  return `M ${p1x.toFixed(1)} ${p1y.toFixed(1)} C ${cx1.toFixed(1)} ${p1y.toFixed(1)}, ${cx2.toFixed(1)} ${p2y.toFixed(1)}, ${p2x.toFixed(1)} ${p2y.toFixed(1)}`;
}

function renderHubSpokeSvg(
  container: HTMLElement,
  data: RelatedPapersResponseDto,
  selectedKey: string | null,
  onSelectPaper: (zoteroKey: string) => void
): void {
  const uid = `pf-rel-g${++graphUidCounter}`;
  const wrap = container.createDiv({ cls: "pf-rel-graph-wrap" });

  // Compact editorial legend strip
  const header = wrap.createDiv({ cls: "pf-rel-graph-header" });
  header.createSpan({
    cls: "pf-rel-graph-axis-hint",
    text: `${t("rel_graph_axis_earlier")} → ${t("rel_graph_axis_later")}`,
  });
  const legend = header.createDiv({ cls: "pf-rel-graph-legend" });
  const legendItems: Array<{ cls: string; label: string }> = [
    { cls: "is-center", label: t("rel_graph_legend_center") },
    { cls: "is-citation", label: t("rel_graph_legend_citation") },
    { cls: "is-semantic", label: t("rel_graph_legend_semantic") },
  ];
  for (const li of legendItems) {
    const itemEl = legend.createSpan({ cls: "pf-rel-legend-item" });
    itemEl.createSpan({ cls: `pf-rel-legend-dot ${li.cls}` });
    itemEl.createSpan({ text: li.label });
  }

  const spokes = data.related.slice(0, 8);
  if (data.related.length > spokes.length) {
    const isZh = t("rel_section_title").includes("相关");
    header.createSpan({
      cls: "pf-rel-graph-overflow pf-tnum",
      attr: { "data-pf-testid": "rel-graph-overflow" },
      text: isZh
        ? `显示前 ${spokes.length} / 共 ${data.related.length} 篇`
        : `Showing top ${spokes.length} of ${data.related.length}`,
    });
  }
  const hasSelection =
    selectedKey !== null && spokes.some((s) => s.zotero_key === selectedKey);

  const svg = createSvgEl("svg", {
    class: ["pf-rel-svg", hasSelection ? "has-selection" : ""]
      .filter(Boolean)
      .join(" "),
    viewBox: "0 0 380 228",
    role: "img",
    "aria-label": t("rel_section_title"),
  });
  wrap.appendChild(svg);

  // Scoped SVG <defs>: dot-matrix backdrop, directional citation markers, subtle elevation
  const defs = createSvgEl("defs", {});
  const pattern = createSvgEl("pattern", {
    id: `${uid}-dots`,
    width: 14,
    height: 14,
    patternUnits: "userSpaceOnUse",
  });
  pattern.appendChild(
    createSvgEl("circle", {
      cx: 7,
      cy: 7,
      r: 0.75,
      class: "pf-rel-grid-dot",
    })
  );
  defs.appendChild(pattern);

  const mkArrow = (id: string, cls: string) => {
    const m = createSvgEl("marker", {
      id,
      markerWidth: 6,
      markerHeight: 6,
      refX: 5,
      refY: 3,
      orient: "auto",
    });
    m.appendChild(
      createSvgEl("path", {
        d: "M0.8,0.8 L5.2,3 L0.8,5.2 L2.0,3 Z",
        class: cls,
      })
    );
    return m;
  };
  defs.appendChild(mkArrow(`${uid}-arrow-cit`, "pf-rel-arrow-cit"));
  defs.appendChild(mkArrow(`${uid}-arrow-cit-sel`, "pf-rel-arrow-cit-sel"));

  const filter = createSvgEl("filter", {
    id: `${uid}-elev`,
    x: "-20%",
    y: "-20%",
    width: "140%",
    height: "140%",
  });
  filter.appendChild(
    createSvgEl("feDropShadow", {
      dx: 0,
      dy: 1.5,
      stdDeviation: 2,
      "flood-opacity": 0.16,
    })
  );
  defs.appendChild(filter);
  svg.appendChild(defs);

  const { centerX, spineY, axisY, centerYear, tickYears, nodes } =
    solveConstellationPositions(data, spokes);

  // Subtle dot-grid canvas
  svg.appendChild(
    createSvgEl("rect", {
      x: 14,
      y: 8,
      width: 352,
      height: 184,
      rx: 6,
      fill: `url(#${uid}-dots)`,
      class: "pf-rel-grid-bg",
    })
  );

  // Chronological axis & vertical year guides
  if (tickYears.length >= 2) {
    const minY = tickYears[0];
    const maxY = tickYears[tickYears.length - 1];
    for (const yr of tickYears) {
      const tx = 48 + ((yr - minY) / Math.max(1, maxY - minY)) * (332 - 48);
      const isCenterYear = centerYear !== null && yr === centerYear;
      svg.appendChild(
        createSvgEl("line", {
          x1: tx.toFixed(1),
          y1: 12,
          x2: tx.toFixed(1),
          y2: axisY,
          class: ["pf-rel-year-guide", isCenterYear ? "is-center-year" : ""]
            .filter(Boolean)
            .join(" "),
        })
      );
      svg.appendChild(
        createSvgEl("line", {
          x1: tx.toFixed(1),
          y1: axisY,
          x2: tx.toFixed(1),
          y2: axisY + 3.5,
          class: "pf-rel-axis-line",
        })
      );
      const tickLabel = createSvgEl("text", {
        x: tx.toFixed(1),
        y: axisY + 14,
        "text-anchor": "middle",
        class: [
          "pf-rel-year-tick",
          "pf-tnum",
          isCenterYear ? "is-center-year" : "",
        ]
          .filter(Boolean)
          .join(" "),
      });
      tickLabel.textContent = String(yr);
      svg.appendChild(tickLabel);
    }
  }
  svg.appendChild(
    createSvgEl("line", {
      x1: 20,
      y1: axisY,
      x2: 360,
      y2: axisY,
      class: "pf-rel-axis-line",
    })
  );

  // Cubic Bezier edges (draw unselected first, selected on top)
  const sortedForEdges = [...nodes].sort((a, b) => {
    const aSel = a.item.zotero_key === selectedKey ? 1 : 0;
    const bSel = b.item.zotero_key === selectedKey ? 1 : 0;
    return aSel - bSel;
  });

  for (const node of sortedForEdges) {
    const { x, y, r, item } = node;
    const isCitation = item.relation_types.includes("citation");
    const isSuspected =
      !isCitation && item.relation_types.includes("suspected_citation");
    const isSelected = selectedKey === item.zotero_key;
    const citedByCenter = Boolean(item.signals?.cited_by_center);

    const centerR = 9;
    const arrowPad = isCitation ? 4.5 : 1.5;
    const sx = citedByCenter ? x : centerX;
    const sy = citedByCenter ? y : spineY;
    const ex = citedByCenter ? centerX : x;
    const ey = citedByCenter ? spineY : y;
    const trimStart = citedByCenter ? r + 1.5 : centerR + 1.5;
    const trimEnd = citedByCenter ? centerR + arrowPad : r + arrowPad;

    const pathD = buildBezierEdgePath(sx, sy, ex, ey, trimStart, trimEnd);
    const strokeWidth = (
      (isSelected ? 1.8 : 1.15) +
      Math.min(1, Math.max(0, item.score)) * 1.1
    ).toFixed(2);

    const edgeAttrs: Record<string, string | number> = {
      d: pathD,
      class: [
        "pf-rel-edge",
        isCitation
          ? "pf-rel-edge-citation"
          : isSuspected
            ? "pf-rel-edge-suspected"
            : "pf-rel-edge-semantic",
        isSelected ? "is-selected" : "",
      ]
        .filter(Boolean)
        .join(" "),
      "stroke-width": strokeWidth,
    };
    if (isCitation) {
      edgeAttrs["marker-end"] = isSelected
        ? `url(#${uid}-arrow-cit-sel)`
        : `url(#${uid}-arrow-cit)`;
    }
    svg.appendChild(createSvgEl("path", edgeAttrs));
  }

  // Spoke nodes (draw unselected first, selected on top)
  const sortedForNodes = [...nodes].sort((a, b) => {
    const aSel = a.item.zotero_key === selectedKey ? 1 : 0;
    const bSel = b.item.zotero_key === selectedKey ? 1 : 0;
    return aSel - bSel;
  });

  for (const { x, y, r, item } of sortedForNodes) {
    const isSelected = selectedKey === item.zotero_key;
    const isCitation = item.relation_types.includes("citation");
    const isSuspected =
      !isCitation && item.relation_types.includes("suspected_citation");
    const hasBridge = (item.bridge_evidence?.length ?? 0) > 0;

    const yrSuffix = item.year ? ` (${item.year})` : "";
    const ariaText = `${cleanDisplayTitle(item.title || "") || item.citation_key || item.zotero_key}${yrSuffix}`;
    const g = createSvgEl("g", {
      class: [
        "pf-rel-node",
        "pf-rel-node-spoke",
        isCitation ? "is-citation" : isSuspected ? "is-suspected" : "",
        isSelected ? "is-selected" : "",
      ]
        .filter(Boolean)
        .join(" "),
      "data-key": item.zotero_key,
      tabindex: "0",
      role: "button",
      "aria-label": ariaText,
      "aria-pressed": isSelected ? "true" : "false",
    });
    g.addEventListener("click", () => onSelectPaper(item.zotero_key));
    g.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        onSelectPaper(item.zotero_key);
      }
    });

    const titleTip = createSvgEl("title", {});
    titleTip.textContent = `${item.title || item.citation_key || item.zotero_key}${yrSuffix} · ${item.score.toFixed(2)}`;
    g.appendChild(titleTip);

    if (isSelected) {
      g.appendChild(
        createSvgEl("circle", {
          cx: x.toFixed(1),
          cy: y.toFixed(1),
          r: (r + 4.2).toFixed(2),
          class: "pf-rel-node-focus-ring",
        })
      );
    }

    g.appendChild(
      createSvgEl("circle", {
        cx: x.toFixed(1),
        cy: y.toFixed(1),
        r: r.toFixed(2),
        class: "pf-rel-node-circle-spoke",
      })
    );

    if (hasBridge) {
      g.appendChild(
        createSvgEl("circle", {
          cx: x.toFixed(1),
          cy: y.toFixed(1),
          r: 2.1,
          class: "pf-rel-node-bridge-pip",
        })
      );
    }

    const labelX = Math.min(340, Math.max(40, x));
    const labelY = y < spineY ? y - r - 5 : y + r + 11.5;
    const label = createSvgEl("text", {
      x: labelX.toFixed(1),
      y: labelY.toFixed(1),
      "text-anchor": "middle",
      class: "pf-rel-node-label",
    });
    label.textContent = formatSpokeShortLabel(item);
    g.appendChild(label);
    svg.appendChild(g);
  }

  // Center seed paper node (concentric anchor + floating pill badge)
  const centerGroup = createSvgEl("g", {
    class: "pf-rel-node pf-rel-node-center",
  });
  centerGroup.appendChild(
    createSvgEl("circle", {
      cx: centerX.toFixed(1),
      cy: spineY,
      r: 14.5,
      class: "pf-rel-node-center-halo",
    })
  );
  centerGroup.appendChild(
    createSvgEl("circle", {
      cx: centerX.toFixed(1),
      cy: spineY,
      r: 8.5,
      class: "pf-rel-node-circle-center",
      filter: `url(#${uid}-elev)`,
    })
  );

  const centerText = truncateLabel(
    data.center.citation_key || data.center.zotero_key,
    12
  );
  const pillWidth = Math.max(54, centerText.length * 5.6 + 14);
  const pillX = Math.min(
    364 - pillWidth,
    Math.max(16, centerX - pillWidth / 2)
  );
  const pillY = spineY + 13;

  centerGroup.appendChild(
    createSvgEl("rect", {
      x: pillX.toFixed(1),
      y: pillY,
      width: pillWidth.toFixed(1),
      height: 15.5,
      rx: 4,
      class: "pf-rel-center-pill",
      filter: `url(#${uid}-elev)`,
    })
  );
  const centerLabel = createSvgEl("text", {
    x: (pillX + pillWidth / 2).toFixed(1),
    y: pillY + 10.6,
    "text-anchor": "middle",
    class: "pf-rel-node-label-center",
  });
  centerLabel.textContent = centerText;
  centerGroup.appendChild(centerLabel);
  svg.appendChild(centerGroup);
}

export function renderRelatedPapersPanel(
  container: HTMLElement,
  opts: RenderRelatedPapersOptions
): void {
  const doc = container.ownerDocument || document;
  const activeEl = doc.activeElement as Element | null;
  const focusedSpokeKey =
    activeEl &&
    container.contains(activeEl) &&
    activeEl.classList?.contains("pf-rel-node-spoke")
      ? activeEl.getAttribute("data-key")
      : null;
  container.empty();
  const root = container.createDiv({ cls: "pf-rel-panel" });

  if (opts.loading) {
    const loadingEl = root.createDiv({ cls: "pf-rel-state" });
    setPfIcon(
      loadingEl.createSpan({ cls: "pf-rel-state-icon" }),
      "refresh-cw",
      14
    );
    loadingEl.createSpan({ text: t("rel_loading") });
    return;
  }

  if (opts.error) {
    const errEl = root.createDiv({ cls: "pf-rel-state pf-rel-state-error" });
    setPfIcon(
      errEl.createSpan({ cls: "pf-rel-state-icon" }),
      "alert-circle",
      14
    );
    errEl.createSpan({
      text: t("rel_error").replace("{msg}", opts.error),
    });
    if (opts.onRetry) {
      const retryBtn = errEl.createEl("button", {
        cls: "pf-rel-btn",
        text: t("rel_retry"),
        attr: { type: "button" },
      });
      retryBtn.addEventListener("click", () => opts.onRetry?.());
    }
    return;
  }

  const data = opts.data;
  if (!data || data.related.length === 0) {
    root.createDiv({ cls: "pf-rel-state", text: t("rel_empty") });
    return;
  }

  // Summary strip
  const summary = root.createDiv({ cls: "pf-rel-summary" });
  summary.createSpan({
    cls: "pf-rel-summary-pill pf-tnum",
    text: t("rel_summary_count").replace(
      "{count}",
      String(data.related.length)
    ),
  });
  summary.createSpan({
    cls: "pf-rel-mode-pill",
    text:
      data.summary?.mode === "hybrid_centroid"
        ? t("rel_mode_hybrid")
        : t("rel_mode_bm25"),
  });

  // Hub-and-spoke SVG graph
  renderHubSpokeSvg(root, data, opts.selectedKey, opts.onSelectPaper);

  // Restore SVG spoke focus if the user selected a node via keyboard
  if (focusedSpokeKey) {
    const spokeNodes = root.querySelectorAll(".pf-rel-node-spoke");
    for (let i = 0; i < spokeNodes.length; i++) {
      const el = spokeNodes[i] as HTMLElement & { focus?: () => void };
      if (el.getAttribute("data-key") === focusedSpokeKey) {
        try {
          el.focus?.();
        } catch {
          // Ignore headless SVG focus quirks
        }
        break;
      }
    }
  }

  // Ranked cards
  const list = root.createDiv({ cls: "pf-rel-list" });
  for (const item of data.related) {
    const isSelected = opts.selectedKey === item.zotero_key;
    const card = list.createDiv({
      cls: ["pf-rel-card", isSelected ? "is-selected" : ""]
        .filter(Boolean)
        .join(" "),
      attr: { "data-paper-key": item.zotero_key },
    });

    const header = card.createDiv({
      cls: "pf-rel-card-head",
      attr: {
        title: `${t("dash_score")}${item.score.toFixed(2)}`,
        "data-rel-score": item.score.toFixed(2),
      },
    });
    const titleBtn = header.createEl("button", {
      cls: "pf-rel-title-btn",
      text:
        cleanDisplayTitle(item.title || "") ||
        item.citation_key ||
        item.zotero_key,
      attr: { type: "button" },
    });
    titleBtn.addEventListener("click", () =>
      opts.onSelectPaper(item.zotero_key)
    );

    const metaParts = [
      item.first_author,
      item.year ? String(item.year) : "",
      item.journal,
    ].filter(Boolean);
    if (metaParts.length > 0) {
      card.createDiv({
        cls: "pf-rel-meta",
        text: metaParts.join(" · "),
      });
    }

    const tagsRow = card.createDiv({ cls: "pf-rel-tags" });
    for (const rtype of item.relation_types) {
      tagsRow.createSpan({
        cls: `pf-rel-tag pf-rel-tag-${rtype}`,
        text: relationTypeLabel(rtype),
      });
    }

    const renderBridgeEntry = (
      host: HTMLElement,
      ev: EvidenceResultDto,
      isPrimary: boolean
    ) => {
      const bridgeBox = host.createDiv({
        cls: `pf-rel-bridge${isPrimary ? "" : " is-extra"}`,
      });
      const bridgeHead = bridgeBox.createDiv({ cls: "pf-rel-bridge-head" });
      setPfIcon(
        bridgeHead.createSpan({ cls: "pf-rel-bridge-icon" }),
        "sparkles",
        12
      );
      bridgeHead.createSpan({
        cls: "pf-rel-bridge-label",
        text: t("rel_bridge_label"),
      });
      if (ev.bridge_role) {
        bridgeHead.createSpan({
          cls: `pf-rel-role pf-rel-role-${ev.bridge_role}`,
          text: bridgeRoleLabel(ev.bridge_role),
        });
      }
      const evPage = bridgePageOf(ev);
      const tier = bridgeTierOf(ev);
      bridgeHead.createSpan({
        cls: `pf-rel-tier pf-rel-tier-${tier.toLowerCase()} pf-tnum`,
        text: friendlyTierLabel(tier),
        attr: { "data-tier": tier },
      });
      if (evPage !== null) {
        bridgeHead.createSpan({
          cls: "pf-rel-page pf-tnum",
          text: `p.${evPage}`,
        });
      }

      const snippetText = (ev.text || ev.caption_text || "").trim();
      if (snippetText) {
        bridgeBox.createDiv({
          cls: "pf-rel-bridge-snippet",
          text:
            snippetText.length > 180
              ? `${snippetText.slice(0, 177)}...`
              : snippetText,
        });
      }
      if (!isPrimary && evPage !== null) {
        const extraJump = bridgeBox.createEl("button", {
          cls: "pf-rel-btn pf-rel-extra-jump",
          text: t("rel_jump_pdf"),
          attr: { type: "button" },
        });
        extraJump.addEventListener("click", () =>
          opts.onJumpToBridgeEvidence(item, ev)
        );
      }
    };

    // Top bridge evidence + expandable additional reasons
    const bridges = item.bridge_evidence || [];
    const bridge = bridges[0];
    if (bridge) {
      renderBridgeEntry(card, bridge, true);
      if (bridges.length > 1) {
        const extraWrap = card.createDiv({
          cls: "pf-rel-extra-bridges pf-is-hidden",
        });
        for (let bi = 1; bi < bridges.length; bi++) {
          renderBridgeEntry(extraWrap, bridges[bi], false);
        }
        let expanded = false;
        const moreBtn = card.createEl("button", {
          cls: "pf-rel-more-bridges-btn",
          text: t("rel_more_bridges").replace(
            "{n}",
            String(bridges.length - 1)
          ),
          attr: { type: "button", "data-pf-testid": "rel-more-bridges" },
        });
        moreBtn.addEventListener("click", () => {
          expanded = !expanded;
          extraWrap.classList.toggle("pf-is-hidden", !expanded);
          moreBtn.setText(
            expanded
              ? t("rel_hide_bridges")
              : t("rel_more_bridges").replace("{n}", String(bridges.length - 1))
          );
        });
      }
    }

    const actions = card.createDiv({ cls: "pf-rel-actions" });
    const noteBtn = actions.createEl("button", {
      cls: "pf-rel-btn",
      attr: { type: "button" },
    });
    setPfIcon(noteBtn.createSpan({ cls: "pf-rel-btn-icon" }), "book-open", 12);
    noteBtn.createSpan({ text: t("rel_open_note") });
    noteBtn.addEventListener("click", () => opts.onOpenRelatedNote(item));

    const bridgePage = bridge ? bridgePageOf(bridge) : null;
    if (bridge && bridgePage !== null) {
      const jumpBtn = actions.createEl("button", {
        cls: "pf-rel-btn",
        attr: { type: "button" },
      });
      setPfIcon(
        jumpBtn.createSpan({ cls: "pf-rel-btn-icon" }),
        "mouse-pointer-click",
        12
      );
      jumpBtn.createSpan({ text: t("rel_jump_pdf") });
      jumpBtn.addEventListener("click", () =>
        opts.onJumpToBridgeEvidence(item, bridge)
      );

      if (opts.onOpenBridgeSplit) {
        const splitBtn = actions.createEl("button", {
          cls: "pf-rel-btn",
          attr: { type: "button" },
        });
        setPfIcon(
          splitBtn.createSpan({ cls: "pf-rel-btn-icon" }),
          "columns-2",
          12
        );
        splitBtn.createSpan({ text: t("rel_open_split") });
        splitBtn.addEventListener("click", () =>
          opts.onOpenBridgeSplit?.(item, bridge)
        );
      }
    }
  }
}
