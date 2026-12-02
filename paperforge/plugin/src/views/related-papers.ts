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
      return t("rel_role_citation_context");
    case "results":
      return t("rel_role_results");
    case "discussion":
      return t("rel_role_discussion");
    case "methods":
      return t("rel_role_methods");
    case "introduction":
      return t("rel_role_introduction");
    case "abstract":
      return t("rel_role_abstract");
    default:
      return t("rel_role_body");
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

function truncateLabel(text: string, maxLen = 16): string {
  const clean = (text || "").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function renderHubSpokeSvg(
  container: HTMLElement,
  data: RelatedPapersResponseDto,
  selectedKey: string | null,
  onSelectPaper: (zoteroKey: string) => void
): void {
  const wrap = container.createDiv({ cls: "pf-rel-graph-wrap" });
  const svg = createSvgEl("svg", {
    class: "pf-rel-svg",
    viewBox: "0 0 360 210",
    role: "img",
    "aria-label": t("rel_section_title"),
  });
  wrap.appendChild(svg);

  const cx = 180;
  const cy = 105;
  const spokes = data.related.slice(0, 8);
  const count = spokes.length;

  const coords: Array<{ x: number; y: number; item: RelatedPaperDto }> = [];
  for (let i = 0; i < count; i++) {
    const item = spokes[i];
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(count, 1);
    const radius = 78 - Math.min(18, item.score * 16);
    const x = Math.round(cx + radius * 1.45 * Math.cos(angle));
    const y = Math.round(cy + radius * Math.sin(angle));
    coords.push({ x, y, item });

    const isCitation = item.relation_types.includes("citation");
    const isSelected = selectedKey === item.zotero_key;
    const strokeWidth = (1.1 + item.score * 1.8).toFixed(2);
    const edge = createSvgEl("line", {
      x1: cx,
      y1: cy,
      x2: x,
      y2: y,
      class: [
        "pf-rel-edge",
        isCitation ? "pf-rel-edge-citation" : "pf-rel-edge-semantic",
        isSelected ? "is-selected" : "",
      ]
        .filter(Boolean)
        .join(" "),
      "stroke-width": strokeWidth,
    });
    svg.appendChild(edge);
  }

  // Center node
  const centerGroup = createSvgEl("g", {
    class: "pf-rel-node pf-rel-node-center",
  });
  centerGroup.appendChild(
    createSvgEl("circle", {
      cx,
      cy,
      r: 21,
      class: "pf-rel-node-circle-center",
    })
  );
  const centerLabel = createSvgEl("text", {
    x: cx,
    y: cy + 3,
    "text-anchor": "middle",
    class: "pf-rel-node-label-center",
  });
  centerLabel.textContent = truncateLabel(
    data.center.citation_key || data.center.zotero_key,
    10
  );
  centerGroup.appendChild(centerLabel);
  svg.appendChild(centerGroup);

  // Spoke nodes
  for (const { x, y, item } of coords) {
    const isSelected = selectedKey === item.zotero_key;
    const isCitation = item.relation_types.includes("citation");
    const g = createSvgEl("g", {
      class: [
        "pf-rel-node",
        "pf-rel-node-spoke",
        isCitation ? "is-citation" : "",
        isSelected ? "is-selected" : "",
      ]
        .filter(Boolean)
        .join(" "),
      "data-key": item.zotero_key,
    });
    g.addEventListener("click", () => onSelectPaper(item.zotero_key));

    g.appendChild(
      createSvgEl("circle", {
        cx: x,
        cy: y,
        r: isSelected ? 13 : 11,
        class: "pf-rel-node-circle-spoke",
      })
    );
    const shortTag =
      item.citation_key ||
      (item.first_author
        ? item.first_author.split(",")[0].split(" ").pop()
        : "") ||
      item.zotero_key;
    const label = createSvgEl("text", {
      x,
      y: y + (y < cy ? -16 : 21),
      "text-anchor": "middle",
      class: "pf-rel-node-label",
    });
    label.textContent = truncateLabel(String(shortTag), 13);
    g.appendChild(label);
    svg.appendChild(g);
  }
}

export function renderRelatedPapersPanel(
  container: HTMLElement,
  opts: RenderRelatedPapersOptions
): void {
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
      data.summary.mode === "hybrid_centroid"
        ? t("rel_mode_hybrid")
        : t("rel_mode_bm25"),
  });

  // Hub-and-spoke SVG graph
  renderHubSpokeSvg(root, data, opts.selectedKey, opts.onSelectPaper);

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

    const header = card.createDiv({ cls: "pf-rel-card-head" });
    header.createSpan({
      cls: "pf-rel-score pf-tnum",
      text: item.score.toFixed(2),
    });
    const titleBtn = header.createEl("button", {
      cls: "pf-rel-title-btn",
      text: item.title || item.citation_key || item.zotero_key,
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

    // Top bridge evidence snippet
    const bridge = item.bridge_evidence?.[0];
    if (bridge) {
      const bridgeBox = card.createDiv({ cls: "pf-rel-bridge" });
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
      if (bridge.bridge_role) {
        bridgeHead.createSpan({
          cls: `pf-rel-role pf-rel-role-${bridge.bridge_role}`,
          text: bridgeRoleLabel(bridge.bridge_role),
        });
      }
      const tier = bridge.status?.localization_tier || "L0";
      bridgeHead.createSpan({
        cls: `pf-rel-tier pf-rel-tier-${tier.toLowerCase()} pf-tnum`,
        text: tier,
      });
      if (typeof bridge.pdf_anchor?.page === "number") {
        bridgeHead.createSpan({
          cls: "pf-rel-page pf-tnum",
          text: `p.${bridge.pdf_anchor.page}`,
        });
      }

      const snippetText = (bridge.text || bridge.caption_text || "").trim();
      if (snippetText) {
        bridgeBox.createDiv({
          cls: "pf-rel-bridge-snippet",
          text:
            snippetText.length > 180
              ? `${snippetText.slice(0, 177)}...`
              : snippetText,
        });
      }
    }

    const actions = card.createDiv({ cls: "pf-rel-actions" });
    const noteBtn = actions.createEl("button", {
      cls: "pf-rel-btn",
    });
    setPfIcon(noteBtn.createSpan({ cls: "pf-rel-btn-icon" }), "book-open", 12);
    noteBtn.createSpan({ text: t("rel_open_note") });
    noteBtn.addEventListener("click", () => opts.onOpenRelatedNote(item));

    if (bridge && typeof bridge.pdf_anchor?.page === "number") {
      const jumpBtn = actions.createEl("button", {
        cls: "pf-rel-btn",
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
