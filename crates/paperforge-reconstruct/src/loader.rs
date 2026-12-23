//! Bundle loader + KB-level layout understanding pass -> canonical `DocumentIr`.
//!
//! Shares the exact same 6.4 KB pure-Rust neural models (`BlockRoleModel` +
//! `FlowPairModel`) used in `PaperForge-trans`, so ONE lightweight zero-runtime
//! model serves both in-place PDF translation and XML/HTML semantic reconstruction.

use crate::layout_model::{
    extract_block_features, predict_block_role, predict_flow_merge_prob, LayoutRoleClass,
};
use crate::model::{
    AbstractSection, ArticleMeta, BilingualText, Block, BodyElement, CalloutItem, DocumentIr,
    FigureNode, Provenance, ReconstructStats, Rect, ReferenceItem, SectionNode, TableNode,
};
use crate::table::{reconstruct_table, TranslationLookup};
use regex::Regex;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

static DOI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(10\.\d{4,9}/[^\s,;<>]+)").unwrap());
static YEAR_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(19\d{2}|20\d{2})\b").unwrap());
static ABSTRACT_LEAD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(background|purpose|objective|objectives|aim|aims|methods|materials\s+and\s+methods|patients\s+and\s+methods|results|findings|conclusion|conclusions|discussion|summary|significance)\s*[:：\-—]\s*(.*)$").unwrap()
});
static ABSTRACT_SUBHEAD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(?:abstract|background|purpose|objective|objectives|aim|aims|methods|materials\s+and\s+methods|patients\s+and\s+methods|results|findings|conclusion|conclusions)\s*[:：]?\s*$").unwrap()
});
static SENTENCE_END_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:[.!?。！？]|(?i:<sup>\s*[0-9,\-–]+\s*</sup>))\s*$").unwrap());
static PMC_TITLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<article-title[^>]*>(.*?)</article-title>").unwrap());
static PMC_JOURNAL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<journal-title[^>]*>(.*?)</journal-title>").unwrap());
static PMC_DOI_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<article-id[^>]*pub-id-type=["']doi["'][^>]*>(.*?)</article-id>"#).unwrap()
});
static XML_TAG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());

fn read_json_opt(path: &Path) -> Option<Value> {
    let content = fs::read_to_string(path).ok()?;
    serde_json::from_str(&content).ok()
}

fn clean_text(raw: &str) -> String {
    raw.replace('\u{0002}', "")
        .replace('\u{00a0}', " ")
        .replace("ﬁ", "fi")
        .replace("ﬂ", "fl")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn parse_bbox(v: Option<&Value>, page_w: f64, page_h: f64) -> Rect {
    let Some(v) = v else {
        return Rect::default();
    };
    if let Some(obj) = v.as_object() {
        let x0 = obj.get("x0").and_then(Value::as_f64).unwrap_or(0.0);
        let y0 = obj.get("y0").and_then(Value::as_f64).unwrap_or(0.0);
        let x1 = obj.get("x1").and_then(Value::as_f64).unwrap_or(0.0);
        let y1 = obj.get("y1").and_then(Value::as_f64).unwrap_or(0.0);
        let space = obj.get("space").and_then(Value::as_str).unwrap_or("");
        if space == "page_normalized" || (x1 <= 1.05 && y1 <= 1.05 && x1 > x0) {
            return Rect::new(x0 * page_w, y0 * page_h, x1 * page_w, y1 * page_h);
        }
        return Rect::new(x0, y0, x1, y1);
    }
    if let Some(arr) = v.as_array() {
        if arr.len() >= 4 {
            let x0 = arr[0].as_f64().unwrap_or(0.0);
            let y0 = arr[1].as_f64().unwrap_or(0.0);
            let x1 = arr[2].as_f64().unwrap_or(0.0);
            let y1 = arr[3].as_f64().unwrap_or(0.0);
            if x1 <= 1.05 && y1 <= 1.05 && x1 > x0 {
                return Rect::new(x0 * page_w, y0 * page_h, x1 * page_w, y1 * page_h);
            }
            return Rect::new(x0, y0, x1, y1);
        }
    }
    Rect::default()
}

fn bare_id_of(raw: &str) -> String {
    raw.rsplit(':').next().unwrap_or(raw).to_string()
}

fn qualified_id(page: u32, raw: &str) -> String {
    if raw.contains(':') {
        raw.to_string()
    } else {
        format!("p{page}:{raw}")
    }
}

/// Optional configuration for `reconstruct_document`.
#[derive(Clone, Debug, Default)]
pub struct LoadOptions {
    pub cache_path: Option<std::path::PathBuf>,
    pub pmc_xml_path: Option<std::path::PathBuf>,
    pub target_lang: Option<String>,
    pub layout: crate::html::HtmlLayout,
    pub embed_obsidian: bool,
}

/// Load optional `trans-cache.<lang>.json` (and sibling `translation.json`) for bilingual overlay.
pub(crate) fn load_translation_lookup(opts: &LoadOptions) -> (TranslationLookup, Option<String>) {
    let mut trans_lookup = TranslationLookup::default();
    let mut detected_lang = opts.target_lang.clone();
    if let Some(cp) = &opts.cache_path {
        if let Some(cache_val) = read_json_opt(cp) {
            trans_lookup = TranslationLookup::from_json(&cache_val);
            if detected_lang.is_none() {
                detected_lang = cache_val
                    .get("target_lang")
                    .and_then(Value::as_str)
                    .map(String::from);
            }
        }
        // Auto-load sibling `translation.json` if present next to `trans-cache.<lang>.json`
        // for 100% exact block-ID + source-text bilingual matching.
        if let Some(parent) = cp.parent() {
            let sibling = parent.join("translation.json");
            if sibling != *cp {
                if let Some(sib_val) = read_json_opt(&sibling) {
                    trans_lookup.merge_from_json(&sib_val);
                }
            }
        }
    }
    (trans_lookup, detected_lang)
}

/// Load a `.pfocr-bundle` (+ optional `trans-cache` + optional PMC XML) into canonical `DocumentIr`.
pub fn load_and_reconstruct(bundle_dir: &Path, opts: &LoadOptions) -> Result<DocumentIr, String> {
    if !bundle_dir.is_dir() {
        return Err(format!(
            "OCR bundle directory not found: {}",
            bundle_dir.display()
        ));
    }

    let resolved = read_json_opt(&bundle_dir.join("derived").join("resolved_document.json"))
        .ok_or_else(|| {
            format!(
                "missing derived/resolved_document.json in {}",
                bundle_dir.display()
            )
        })?;
    let evidence = read_json_opt(&bundle_dir.join("evidence").join("document_evidence.json"));
    let fig_inv = read_json_opt(&bundle_dir.join("derived").join("figure_inventory.json"));
    let tbl_inv = read_json_opt(&bundle_dir.join("derived").join("table_inventory.json"));
    let struct_tree = read_json_opt(&bundle_dir.join("exports").join("structure-tree.json"));

    // Extract per-block `section_context` paths from `exports/structure-tree.json` so
    // SHA-256 cache keys from `paperforge-trans` match body paragraphs & table cells!
    let mut section_ctx_by_block: HashMap<(u32, String), String> = HashMap::new();
    fn walk_tree(
        nodes: Option<&Value>,
        parent_path: &[String],
        out: &mut HashMap<(u32, String), String>,
    ) {
        let Some(arr) = nodes.and_then(Value::as_array) else {
            return;
        };
        for node in arr {
            let title = node
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let pno = node.get("page").and_then(Value::as_u64).unwrap_or(0) as u32;
            let mut cur = parent_path.to_vec();
            if !title.is_empty() {
                cur.push(title);
            }
            let joined = cur.join(" > ");
            if !joined.is_empty() {
                for key in ["own_block_ids", "subtree_block_ids"] {
                    if let Some(bids) = node.get(key).and_then(Value::as_array) {
                        for b in bids {
                            if let Some(s) = b.as_str() {
                                let (bp, bare) = if let Some((p, id)) = s.split_once(':') {
                                    let pn =
                                        p.trim_start_matches('p').parse::<u32>().unwrap_or(pno);
                                    (pn, id.to_string())
                                } else {
                                    (pno, s.to_string())
                                };
                                out.entry((bp, bare)).or_insert_with(|| joined.clone());
                            }
                        }
                    }
                }
            }
            walk_tree(node.get("children"), &cur, out);
        }
    }
    if let Some(st) = &struct_tree {
        walk_tree(st.get("nodes"), &[], &mut section_ctx_by_block);
    }
    let all_contexts: Vec<String> = {
        let mut set: HashSet<String> = section_ctx_by_block.values().cloned().collect();
        set.insert(String::new());
        set.into_iter().collect()
    };

    let (trans_lookup, detected_lang) = load_translation_lookup(opts);

    let lookup_with_ctx =
        |src: &str, kind: &str, ctx: &str, cap_lbl: &str, bids: &[String]| -> Option<String> {
            if let Some(hit) = trans_lookup.lookup_block_ids(bids) {
                return Some(hit);
            }
            if let Some(hit) = trans_lookup.lookup(src, kind, ctx, cap_lbl) {
                return Some(hit);
            }
            for c in &all_contexts {
                if c != ctx {
                    if let Some(hit) = trans_lookup.lookup(src, kind, c, cap_lbl) {
                        return Some(hit);
                    }
                }
            }
            None
        };
    let lookup_trans = |src: &str| -> Option<String> { lookup_with_ctx(src, "", "", "", &[]) };

    // Page geometries & L2 span map from document_evidence.json
    let mut page_sizes: HashMap<u32, (f64, f64)> = HashMap::new();
    let mut spans_by_page_block: HashMap<(u32, String), Vec<Value>> = HashMap::new();
    if let Some(ev) = &evidence {
        if let Some(pages) = ev.get("pages").and_then(Value::as_array) {
            for p in pages {
                let pno = p
                    .get("page")
                    .or_else(|| p.get("page_no"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                if pno == 0 {
                    continue;
                }
                let pw = p
                    .get("page_width_pt")
                    .or_else(|| p.get("width"))
                    .and_then(Value::as_f64)
                    .unwrap_or(595.276);
                let ph = p
                    .get("page_height_pt")
                    .or_else(|| p.get("height"))
                    .and_then(Value::as_f64)
                    .unwrap_or(790.866);
                page_sizes.insert(pno, (pw, ph));
                if let Some(smap) = p.get("spans_by_block").and_then(Value::as_object) {
                    for (bid, arr) in smap {
                        if let Some(v) = arr.as_array() {
                            spans_by_page_block.insert((pno, bare_id_of(bid)), v.clone());
                        }
                    }
                }
            }
        }
    }

    // Collect figure & table caption/image associations from resolved + inventories
    let mut caption_by_owner: HashMap<String, Vec<String>> = HashMap::new();
    let mut owner_by_block: HashMap<(u32, String), String> = HashMap::new();
    let mut label_by_owner: HashMap<String, String> = HashMap::new();
    let mut figure_image_by_owner: HashMap<String, String> = HashMap::new();
    let mut inner_text_blocks: HashSet<(u32, String)> = HashSet::new();

    let mut register_float = |kind: &str, item: &Value, idx: usize| {
        let pno = item.get("page").and_then(Value::as_u64).unwrap_or(0) as u32;
        let oid = item
            .get("figure_id")
            .or_else(|| item.get("table_id"))
            .or_else(|| item.get("id"))
            .and_then(Value::as_str)
            .map(String::from)
            .unwrap_or_else(|| format!("{kind}_{}", idx + 1));
        if let Some(lbl) = item
            .get("label")
            .or_else(|| item.get("display_label"))
            .and_then(Value::as_str)
        {
            if !lbl.trim().is_empty() {
                label_by_owner
                    .entry(oid.clone())
                    .or_insert_with(|| lbl.trim().to_string());
            }
        }
        if let Some(img) = item
            .get("image_path")
            .or_else(|| item.get("crop_path"))
            .or_else(|| item.get("asset_path"))
            .and_then(Value::as_str)
        {
            if !img.trim().is_empty() {
                figure_image_by_owner
                    .entry(oid.clone())
                    .or_insert_with(|| img.trim().to_string());
            }
        }
        for key in ["asset_block_ids", "caption_block_ids"] {
            if let Some(arr) = item.get(key).and_then(Value::as_array) {
                for b in arr {
                    if let Some(s) = b.as_str() {
                        let q = qualified_id(pno, s);
                        owner_by_block.insert((pno, bare_id_of(s)), oid.clone());
                        if key == "caption_block_ids" {
                            caption_by_owner.entry(oid.clone()).or_default().push(q);
                        }
                    }
                }
            }
        }
        if let Some(arr) = item.get("inner_text_block_ids").and_then(Value::as_array) {
            for b in arr {
                if let Some(s) = b.as_str() {
                    inner_text_blocks.insert((pno, bare_id_of(s)));
                }
            }
        }
    };

    if let Some(figs) = resolved.get("figures").and_then(Value::as_array) {
        for (i, f) in figs.iter().enumerate() {
            register_float("fig", f, i);
        }
    }
    if let Some(tbls) = resolved.get("tables").and_then(Value::as_array) {
        for (i, t) in tbls.iter().enumerate() {
            register_float("tbl", t, i);
        }
    }
    if let Some(fi) = &fig_inv {
        if let Some(arr) = fi.get("matched_figures").and_then(Value::as_array) {
            for (i, f) in arr.iter().enumerate() {
                register_float("fig", f, i);
            }
        }
    }
    if let Some(ti) = &tbl_inv {
        if let Some(arr) = ti.get("tables").and_then(Value::as_array) {
            for (i, t) in arr.iter().enumerate() {
                register_float("tbl", t, i);
            }
        }
    }

    // Parse blocks from `resolved_document.json` (both flat `blocks` and nested `pages[].blocks`).
    let mut raw_blocks: Vec<Value> = Vec::new();
    if let Some(arr) = resolved.get("blocks").and_then(Value::as_array) {
        raw_blocks.extend(arr.iter().cloned());
    } else if let Some(pages) = resolved.get("pages").and_then(Value::as_array) {
        for p in pages {
            let pno = p.get("page").and_then(Value::as_u64).unwrap_or(1) as u32;
            let pw = p.get("width").and_then(Value::as_f64).unwrap_or(595.276);
            let ph = p.get("height").and_then(Value::as_f64).unwrap_or(790.866);
            page_sizes.entry(pno).or_insert((pw, ph));
            if let Some(blks) = p.get("blocks").and_then(Value::as_array) {
                for mut b in blks.iter().cloned() {
                    if let Some(obj) = b.as_object_mut() {
                        obj.entry("page").or_insert(Value::from(pno));
                    }
                    raw_blocks.push(b);
                }
            }
        }
    }

    let mut blocks: Vec<Block> = Vec::with_capacity(raw_blocks.len());
    let mut max_page: u32 = 1;
    for (idx, raw) in raw_blocks.iter().enumerate() {
        let page = raw.get("page").and_then(Value::as_u64).unwrap_or(1) as u32;
        max_page = max_page.max(page);
        let (pw, ph) = page_sizes.get(&page).copied().unwrap_or((595.276, 790.866));
        let raw_id = raw
            .get("block_id")
            .and_then(Value::as_str)
            .map(String::from)
            .unwrap_or_else(|| format!("b{idx}"));
        let bare = bare_id_of(&raw_id);
        let block_id = qualified_id(page, &raw_id);
        let mut role = raw
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        if inner_text_blocks.contains(&(page, bare.clone()))
            && !matches!(
                role.as_str(),
                "figure_caption" | "table_caption" | "table_asset" | "figure_asset"
            )
        {
            role = "figure_inner_text".to_string();
        }
        let zone = raw
            .get("zone")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mut text = clean_text(raw.get("text").and_then(Value::as_str).unwrap_or(""));
        // Compute font_size from L2 spans when available; also fill missing text from L2 spans.
        let mut font_size = raw.get("font_size").and_then(Value::as_f64).unwrap_or(0.0);
        if let Some(ev_spans) = spans_by_page_block.get(&(page, bare.clone())) {
            if font_size <= 0.0 {
                let mut sizes: Vec<f64> = ev_spans
                    .iter()
                    .filter_map(|s| s.get("size").and_then(Value::as_f64))
                    .filter(|&s| s > 0.0)
                    .collect();
                sizes.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                if !sizes.is_empty() {
                    font_size = sizes[sizes.len() / 2];
                }
            }
            if text.is_empty() {
                let joined: String = ev_spans
                    .iter()
                    .filter_map(|s| s.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join(" ");
                text = clean_text(&joined);
            }
        }
        if font_size <= 0.0 {
            font_size = 9.5;
        }
        let rect = parse_bbox(raw.get("bbox"), pw, ph);
        let reading_order = raw
            .get("reading_order")
            .and_then(Value::as_i64)
            .unwrap_or(idx as i64);
        let heading_level = raw
            .get("heading_level")
            .and_then(Value::as_u64)
            .map(|h| h as u32);
        let owner_id = raw
            .get("owner_id")
            .and_then(Value::as_str)
            .map(String::from)
            .or_else(|| owner_by_block.get(&(page, bare.clone())).cloned())
            .unwrap_or_default();

        let section_context = section_ctx_by_block
            .get(&(page, bare.clone()))
            .cloned()
            .unwrap_or_default();
        blocks.push(Block {
            block_id,
            bare_id: bare,
            page,
            role,
            zone,
            text,
            rect,
            reading_order,
            heading_level,
            font_size,
            owner_id,
            caption_label: String::new(),
            section_context,
        });
    }

    blocks.sort_by(|a, b| {
        a.page
            .cmp(&b.page)
            .then(a.reading_order.cmp(&b.reading_order))
            .then_with(|| {
                a.rect
                    .y0
                    .partial_cmp(&b.rect.y0)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });

    // Repair vertical order inside contiguous same-column callout/highlight clusters
    // (e.g. RSNA Page 2 where OCR ordered `Summary` before `AST = ...` despite `y0` being lower).
    let is_callout_cluster_member = |b: &Block| -> bool {
        if b.role == "callout_box" {
            return true;
        }
        if matches!(b.role.as_str(), "section_heading" | "subsection_heading") {
            let l = b.text.trim().to_ascii_lowercase();
            return matches!(
                l.as_str(),
                "abbreviations"
                    | "summary"
                    | "key results"
                    | "key points"
                    | "highlights"
                    | "research in context"
                    | "take-home points"
                    | "essentials"
            );
        }
        false
    };
    let mut ci = 0usize;
    while ci < blocks.len() {
        if is_callout_cluster_member(&blocks[ci]) {
            let start = ci;
            let page = blocks[start].page;
            let base_x0 = blocks[start].rect.x0;
            ci += 1;
            while ci < blocks.len()
                && blocks[ci].page == page
                && is_callout_cluster_member(&blocks[ci])
                && (blocks[ci].rect.x0 - base_x0).abs() <= 45.0
            {
                ci += 1;
            }
            if ci - start >= 2 {
                blocks[start..ci].sort_by(|a, b| {
                    a.rect
                        .y0
                        .partial_cmp(&b.rect.y0)
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
            }
        } else {
            ci += 1;
        }
    }

    // Compute body median font size for KB-level layout model normalization.
    let mut body_sizes: Vec<f64> = blocks
        .iter()
        .filter(|b| b.role == "body_paragraph" && b.font_size > 4.0)
        .map(|b| b.font_size)
        .collect();
    body_sizes.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let body_median = if body_sizes.is_empty() {
        9.5
    } else {
        body_sizes[body_sizes.len() / 2]
    };

    // === Shared KB-Level Layout Understanding Pass (BlockRoleModel) ===
    let mut stats = ReconstructStats {
        page_count: max_page,
        block_count: blocks.len(),
        ..Default::default()
    };
    let mut page_indices: BTreeMap<u32, Vec<usize>> = BTreeMap::new();
    for (idx, b) in blocks.iter().enumerate() {
        if !b.text.is_empty() {
            page_indices.entry(b.page).or_default().push(idx);
        }
    }
    let mut role_updates: Vec<(usize, String)> = Vec::new();
    for (pno, mut idxs) in page_indices {
        idxs.sort_by(|&a, &b| {
            blocks[a]
                .rect
                .y0
                .partial_cmp(&blocks[b].rect.y0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(
                    blocks[a]
                        .rect
                        .x0
                        .partial_cmp(&blocks[b].rect.x0)
                        .unwrap_or(std::cmp::Ordering::Equal),
                )
        });
        let (pw, ph) = page_sizes.get(&pno).copied().unwrap_or((595.276, 790.866));
        for (pos, &idx) in idxs.iter().enumerate() {
            let b = &blocks[idx];
            if b.page > 2 {
                continue;
            }
            let eligible = matches!(
                b.role.as_str(),
                "callout_box" | "unknown" | "frontmatter_noise"
            ) || (b.page == 1
                && matches!(b.role.as_str(), "body_paragraph" | "section_heading")
                && b.rect.y0 < ph * 0.65);
            if !eligible {
                continue;
            }
            let prev_rect = pos.checked_sub(1).map(|p| blocks[idxs[p]].rect);
            let next_rect = idxs.get(pos + 1).map(|&n| blocks[n].rect);
            let feats = extract_block_features(b, prev_rect, next_rect, pw, ph, body_median);
            let (pred, conf) = predict_block_role(&feats);
            if conf < 0.85 {
                continue;
            }
            let nr = match pred {
                LayoutRoleClass::PaperTitle
                    if b.role == "frontmatter_noise"
                        && b.font_size >= 1.25 * body_median
                        && b.text.chars().count() <= 300 =>
                {
                    Some("paper_title")
                }
                LayoutRoleClass::AbstractHeading
                    if matches!(b.role.as_str(), "section_heading" | "callout_box")
                        && ABSTRACT_SUBHEAD_RE.is_match(&b.text) =>
                {
                    Some("abstract_heading")
                }
                LayoutRoleClass::AbstractBody
                    if matches!(b.role.as_str(), "callout_box" | "unknown") =>
                {
                    Some("abstract_body")
                }
                LayoutRoleClass::ProtectChrome
                    if matches!(b.role.as_str(), "callout_box" | "body_paragraph")
                        && b.text.chars().count() <= 140 =>
                {
                    Some("frontmatter_noise")
                }
                _ => None,
            };
            if let Some(new_role) = nr {
                if new_role != b.role {
                    role_updates.push((idx, new_role.to_string()));
                }
            }
        }
    }
    for (idx, nr) in role_updates {
        blocks[idx].role = nr;
        stats.model_calibrated_roles += 1;
    }

    // === Extract Metadata (from bundle + optional PMC JATS XML override) ===
    let doc_id = resolved
        .get("doc_id")
        .and_then(Value::as_str)
        .map(String::from)
        .unwrap_or_else(|| {
            bundle_dir
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("paper")
                .to_string()
        });
    let mut title_src = blocks
        .iter()
        .find(|b| b.role == "paper_title")
        .map(|b| b.text.clone())
        .unwrap_or_else(|| doc_id.clone());
    let mut doi: Option<String> = None;
    let mut year: Option<String> = None;
    let mut journal: Option<String> = None;
    let mut authors: Vec<String> = Vec::new();
    let mut keywords: Vec<String> = Vec::new();

    for b in blocks.iter().filter(|b| b.page == 1) {
        if doi.is_none() {
            if let Some(cap) = DOI_RE.captures(&b.text) {
                doi = Some(cap[1].trim_end_matches('.').to_string());
            }
        }
        if year.is_none() && b.role == "frontmatter_noise" {
            if let Some(cap) = YEAR_RE.captures(&b.text) {
                year = Some(cap[1].to_string());
            }
        }
        if b.role == "frontmatter_noise" && b.text.to_ascii_lowercase().starts_with("keywords:") {
            let rest = &b.text[9..];
            for kw in rest.split([',', ';', '|', '•']) {
                let k = kw.trim();
                if !k.is_empty() && k.len() <= 60 {
                    keywords.push(k.to_string());
                }
            }
        } else if matches!(b.role.as_str(), "author_block" | "frontmatter_noise")
            && authors.is_empty()
            && (b.text.contains("MD") || b.text.contains("PhD") || b.text.contains('•'))
            && b.text.len() < 360
        {
            for part in b.text.split(['•', '|']) {
                let p = part.trim();
                if !p.is_empty() && !p.to_ascii_lowercase().contains("doi") && p.len() < 80 {
                    authors.push(p.to_string());
                }
            }
        }
    }

    // Optional PMC JATS XML metadata fusion (high-fidelity publisher metadata when available)
    let mut source_kind = "pfocr_bundle".to_string();
    if let Some(pmc_path) = &opts.pmc_xml_path {
        if let Ok(xml_str) = fs::read_to_string(pmc_path) {
            source_kind = "pfocr_bundle+pmc_jats".to_string();
            if let Some(cap) = PMC_TITLE_RE.captures(&xml_str) {
                let t = clean_text(&XML_TAG_RE.replace_all(&cap[1], ""));
                if !t.is_empty() {
                    title_src = t;
                }
            }
            if let Some(cap) = PMC_JOURNAL_RE.captures(&xml_str) {
                let j = clean_text(&XML_TAG_RE.replace_all(&cap[1], ""));
                if !j.is_empty() {
                    journal = Some(j);
                }
            }
            if let Some(cap) = PMC_DOI_RE.captures(&xml_str) {
                let d = clean_text(&XML_TAG_RE.replace_all(&cap[1], ""));
                if !d.is_empty() {
                    doi = Some(d);
                }
            }
        }
    }

    let title_trans = lookup_trans(&title_src);
    if title_trans.is_some() {
        stats.translated_nodes += 1;
    }

    // === Build Structured Abstract ===
    static ZH_ABS_LEAD_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*(背景|目的|目标|材料与方法|患者与方法|方法|结果|发现|结论|讨论|摘要|意义)\s*[:：]\s*(.*)$").unwrap()
    });
    let mut abstract_sections: Vec<AbstractSection> = Vec::new();
    let mut pending_abs_head: Option<BilingualText> = None;
    for b in &blocks {
        if b.role == "abstract_heading" {
            let h = b.text.trim().trim_end_matches(':');
            if !h.eq_ignore_ascii_case("abstract") {
                pending_abs_head = Some(BilingualText::new(
                    h,
                    lookup_with_ctx(
                        h,
                        "heading",
                        &b.section_context,
                        "",
                        std::slice::from_ref(&b.block_id),
                    ),
                ));
            }
        } else if b.role == "abstract_body" {
            let mut heading = pending_abs_head.take();
            let raw_trans = lookup_with_ctx(
                &b.text,
                "paragraph",
                &b.section_context,
                "",
                std::slice::from_ref(&b.block_id),
            );
            if raw_trans.is_some() {
                stats.translated_nodes += 1;
            }
            // Split inline lead-in labels cleanly on BOTH English (`Background: ...`) and
            // Chinese (`背景：...`) so heading + body NEVER duplicate!
            let mut body_src = b.text.clone();
            let mut body_zh = raw_trans;
            if heading.is_none() {
                let en_lbl = ABSTRACT_LEAD_RE.captures(&b.text).map(|cap| {
                    body_src = cap[2].trim().to_string();
                    cap[1].trim().to_string()
                });
                let zh_lbl = body_zh.as_ref().and_then(|z| {
                    ZH_ABS_LEAD_RE
                        .captures(z)
                        .map(|cap| (cap[1].trim().to_string(), cap[2].trim().to_string()))
                });
                if let Some((zl, zrest)) = zh_lbl {
                    body_zh = Some(zrest);
                    if let Some(el) = en_lbl {
                        heading = Some(BilingualText::new(el, Some(zl)));
                    } else {
                        heading = Some(BilingualText::new(zl.clone(), Some(zl)));
                    }
                } else if let Some(el) = en_lbl {
                    let mapped_zh = match el.to_ascii_lowercase().as_str() {
                        "background" => Some("背景".to_string()),
                        "purpose" | "objective" | "objectives" | "aim" | "aims" => {
                            Some("目的".to_string())
                        }
                        "materials and methods" | "patients and methods" => {
                            Some("材料与方法".to_string())
                        }
                        "methods" => Some("方法".to_string()),
                        "results" | "findings" => Some("结果".to_string()),
                        "conclusion" | "conclusions" => Some("结论".to_string()),
                        _ => lookup_trans(&el),
                    };
                    heading = Some(BilingualText::new(el, mapped_zh));
                }
            } else if let Some(z) = body_zh.as_ref() {
                if let Some(cap) = ZH_ABS_LEAD_RE.captures(z) {
                    body_zh = Some(cap[2].trim().to_string());
                }
            }
            abstract_sections.push(AbstractSection {
                heading,
                text: BilingualText::new(body_src, body_zh),
                provenance: Provenance {
                    page: b.page,
                    block_ids: vec![b.block_id.clone()],
                    bbox: b.rect.as_array(),
                },
            });
        }
    }

    // === Build Tables & Figures Maps ===
    let caption_text_by_block: HashMap<String, &Block> = blocks
        .iter()
        .filter(|b| matches!(b.role.as_str(), "table_caption" | "figure_caption"))
        .map(|b| (b.block_id.clone(), b))
        .collect();

    let mut tables_by_block: HashMap<String, TableNode> = HashMap::new();
    let mut all_tables: Vec<TableNode> = Vec::new();
    let mut tbl_seq = 0usize;
    for (idx, b) in blocks.iter().enumerate() {
        if b.role != "table_asset" {
            continue;
        }
        tbl_seq += 1;
        let tid = if b.owner_id.is_empty() {
            format!("tbl-{tbl_seq}")
        } else {
            b.owner_id.clone()
        };
        let label = label_by_owner
            .get(&tid)
            .cloned()
            .unwrap_or_else(|| format!("Table {tbl_seq}"));
        let cap_src = caption_by_owner
            .get(&tid)
            .and_then(|bids| {
                let parts: Vec<&str> = bids
                    .iter()
                    .filter_map(|id| caption_text_by_block.get(id).map(|cb| cb.text.as_str()))
                    .collect();
                if parts.is_empty() {
                    None
                } else {
                    Some(parts.join(" "))
                }
            })
            .or_else(|| {
                // Fallback: immediately preceding `table_caption` on the same page
                idx.checked_sub(1)
                    .and_then(|p| blocks.get(p))
                    .filter(|pb| pb.page == b.page && pb.role == "table_caption")
                    .map(|pb| pb.text.clone())
            });
        let caption = cap_src.map(|s| {
            let tr = lookup_trans(&s);
            if tr.is_some() {
                stats.translated_nodes += 1;
            }
            BilingualText::new(s, tr)
        });
        // Check immediately following footnote on same page
        let footnote = blocks
            .get(idx + 1)
            .filter(|nb| {
                nb.page == b.page
                    && matches!(nb.role.as_str(), "footnote" | "table_caption")
                    && (nb.text.starts_with("Note")
                        || nb.text.starts_with('*')
                        || nb.text.starts_with('†'))
            })
            .map(|nb| BilingualText::new(nb.text.clone(), lookup_trans(&nb.text)));

        let raw_spans = spans_by_page_block
            .get(&(b.page, b.bare_id.clone()))
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let tbl = reconstruct_table(tid, label, b, raw_spans, caption, footnote, &lookup_trans);
        tables_by_block.insert(b.block_id.clone(), tbl.clone());
        all_tables.push(tbl);
    }

    let mut figures_by_block: HashMap<String, FigureNode> = HashMap::new();
    let mut all_figures: Vec<FigureNode> = Vec::new();
    let mut seen_figure_ids: HashSet<String> = HashSet::new();
    let mut fig_seq = 0usize;
    for (idx, b) in blocks.iter().enumerate() {
        if b.role != "figure_asset" {
            continue;
        }
        let fid = if b.owner_id.is_empty() {
            fig_seq += 1;
            format!("fig-{fig_seq}")
        } else {
            b.owner_id.clone()
        };
        // Deduplicate multi-panel figure_asset blocks sharing the same figure owner ID
        if !seen_figure_ids.insert(fid.clone()) {
            continue;
        }
        if !b.owner_id.is_empty() {
            fig_seq += 1;
        }
        let label = label_by_owner
            .get(&fid)
            .cloned()
            .unwrap_or_else(|| format!("Figure {fig_seq}"));
        let cap_src = caption_by_owner
            .get(&fid)
            .and_then(|bids| {
                let parts: Vec<&str> = bids
                    .iter()
                    .filter_map(|id| caption_text_by_block.get(id).map(|cb| cb.text.as_str()))
                    .collect();
                if parts.is_empty() {
                    None
                } else {
                    Some(parts.join(" "))
                }
            })
            .or_else(|| {
                blocks
                    .get(idx + 1)
                    .filter(|nb| nb.page == b.page && nb.role == "figure_caption")
                    .map(|nb| nb.text.clone())
            });
        let caption = cap_src.map(|s| {
            let tr = lookup_trans(&s);
            if tr.is_some() {
                stats.translated_nodes += 1;
            }
            BilingualText::new(s, tr)
        });
        let fig = FigureNode {
            id: fid.clone(),
            label,
            caption,
            image_path: figure_image_by_owner.get(&fid).cloned(),
            provenance: Provenance {
                page: b.page,
                block_ids: vec![b.block_id.clone()],
                bbox: b.rect.as_array(),
            },
        };
        figures_by_block.insert(b.block_id.clone(), fig.clone());
        all_figures.push(fig);
    }

    // === Build Hierarchical Sections + KB-Model Paragraph Stitching (FlowPairModel) ===
    let mut sections: Vec<SectionNode> = Vec::new();
    let mut references: Vec<ReferenceItem> = Vec::new();
    let mut in_references = false;
    let mut sec_seq = 0usize;
    let mut para_seq = 0usize;

    let ensure_section = |secs: &mut Vec<SectionNode>, seq: &mut usize, page: u32, rect: Rect| {
        if secs.is_empty() {
            *seq += 1;
            secs.push(SectionNode {
                id: format!("sec-{seq}"),
                level: 1,
                title: BilingualText::new("Introduction", Some("引言".to_string())),
                provenance: Provenance {
                    page,
                    block_ids: vec![],
                    bbox: rect.as_array(),
                },
                elements: Vec::new(),
                subsections: Vec::new(),
            });
        }
    };

    let is_editorial_box_heading = |txt: &str| -> Option<(&'static str, &'static str)> {
        match txt.trim().to_ascii_lowercase().as_str() {
            "abbreviations" => Some(("Abbreviations", "缩略语")),
            "summary" => Some(("Summary", "研究要点")),
            "key results" => Some(("Key Results", "核心结果")),
            "key points" => Some(("Key Points", "核心要点")),
            "highlights" => Some(("Highlights", "研究亮点")),
            "essentials" => Some(("Essentials", "要点精粹")),
            "research in context" => Some(("Research in Context", "研究背景与意义")),
            "take-home points" => Some(("Take-Home Points", "临床启示")),
            _ => None,
        }
    };

    let mut last_body_block: Option<Block> = None;
    let mut pending_callout_subhead: Option<BilingualText> = None;
    let mut active_callout_kind: Option<&'static str> = None;
    let mut in_callout_bullets = false;

    for (bi, b) in blocks.iter().enumerate() {
        let next_is_callout = blocks
            .get(bi + 1)
            .is_some_and(|nb| nb.page == b.page && nb.role == "callout_box");

        match b.role.as_str() {
            "section_heading" | "subsection_heading" | "subsubsection_heading" => {
                last_body_block = None;
                let lower = b.text.to_ascii_lowercase();
                if lower.contains("reference") || lower == "bibliography" {
                    in_references = true;
                    active_callout_kind = None;
                    pending_callout_subhead = None;
                    continue;
                }
                if let Some((en_lbl, zh_lbl)) = is_editorial_box_heading(&b.text) {
                    if next_is_callout || active_callout_kind.is_some() {
                        let new_kind = if en_lbl == "Abbreviations" {
                            "abbrev"
                        } else {
                            "highlight"
                        };
                        if active_callout_kind != Some(new_kind) {
                            active_callout_kind = Some(new_kind);
                            ensure_section(&mut sections, &mut sec_seq, b.page, b.rect);
                            para_seq += 1;
                            sections
                                .last_mut()
                                .unwrap()
                                .elements
                                .push(BodyElement::Callout {
                                    id: format!("callout-{para_seq}"),
                                    title: Some(BilingualText::new(
                                        en_lbl,
                                        Some(zh_lbl.to_string()),
                                    )),
                                    items: Vec::new(),
                                    provenance: Provenance {
                                        page: b.page,
                                        block_ids: vec![b.block_id.clone()],
                                        bbox: b.rect.as_array(),
                                    },
                                });
                            pending_callout_subhead = None;
                        } else {
                            in_callout_bullets = matches!(
                                en_lbl,
                                "Key Results"
                                    | "Key Points"
                                    | "Highlights"
                                    | "Essentials"
                                    | "Take-Home Points"
                            );
                            pending_callout_subhead =
                                Some(BilingualText::new(en_lbl, Some(zh_lbl.to_string())));
                        }
                        continue;
                    }
                }

                active_callout_kind = None;
                pending_callout_subhead = None;
                in_callout_bullets = false;
                in_references = false;
                sec_seq += 1;
                let default_lvl = match b.role.as_str() {
                    "subsection_heading" => 2,
                    "subsubsection_heading" => 3,
                    _ => 1,
                };
                let tr = lookup_with_ctx(
                    &b.text,
                    "heading",
                    &b.section_context,
                    "",
                    std::slice::from_ref(&b.block_id),
                );
                if tr.is_some() {
                    stats.translated_nodes += 1;
                }
                sections.push(SectionNode {
                    id: format!("sec-{sec_seq}"),
                    level: b.heading_level.unwrap_or(default_lvl).clamp(1, 3),
                    title: BilingualText::new(b.text.clone(), tr),
                    provenance: Provenance {
                        page: b.page,
                        block_ids: vec![b.block_id.clone()],
                        bbox: b.rect.as_array(),
                    },
                    elements: Vec::new(),
                    subsections: Vec::new(),
                });
            }
            "reference_item" | "reference_entry" => {
                last_body_block = None;
                active_callout_kind = None;
                let idx = references.len() + 1;
                references.push(ReferenceItem {
                    id: format!("ref-{idx}"),
                    index: idx,
                    text: b.text.clone(),
                    provenance: Provenance {
                        page: b.page,
                        block_ids: vec![b.block_id.clone()],
                        bbox: b.rect.as_array(),
                    },
                });
            }
            "body_paragraph" if in_references => {
                last_body_block = None;
                active_callout_kind = None;
                let idx = references.len() + 1;
                references.push(ReferenceItem {
                    id: format!("ref-{idx}"),
                    index: idx,
                    text: b.text.clone(),
                    provenance: Provenance {
                        page: b.page,
                        block_ids: vec![b.block_id.clone()],
                        bbox: b.rect.as_array(),
                    },
                });
            }
            "body_paragraph" => {
                active_callout_kind = None;
                pending_callout_subhead = None;
                in_callout_bullets = false;
                ensure_section(&mut sections, &mut sec_seq, b.page, b.rect);
                let cur_sec = sections.last_mut().unwrap();

                let mut should_stitch = false;
                if let Some(prev) = &last_body_block {
                    let prev_ends = SENTENCE_END_RE.is_match(&prev.text);
                    if !prev_ends {
                        if prev.page == b.page {
                            let (pw, ph) = page_sizes
                                .get(&b.page)
                                .copied()
                                .unwrap_or((595.276, 790.866));
                            let prob = predict_flow_merge_prob(
                                prev.rect,
                                b.rect,
                                prev.font_size,
                                b.font_size,
                                false,
                                false,
                                false,
                                false,
                                true,
                                false,
                                false,
                                false,
                                b.page == 1,
                                false,
                                pw,
                                ph,
                            );
                            let cross_col =
                                b.rect.x0 > prev.rect.x1 + 8.0 && b.rect.y0 < prev.rect.y1;
                            should_stitch = prob >= 0.50 || cross_col;
                        } else if b.page == prev.page + 1 {
                            should_stitch = true;
                        }
                    }
                }

                if should_stitch {
                    if let Some(BodyElement::Paragraph {
                        text, provenance, ..
                    }) = cur_sec.elements.last_mut()
                    {
                        if text.source.ends_with('-') {
                            text.source.pop();
                            text.source.push_str(&b.text);
                        } else {
                            text.source.push(' ');
                            text.source.push_str(&b.text);
                        }
                        if let Some(merged_tr) = lookup_trans(&text.source) {
                            text.translated = Some(merged_tr);
                        } else if let Some(part_tr) = lookup_trans(&b.text) {
                            match &mut text.translated {
                                Some(existing) => existing.push_str(&part_tr),
                                None => text.translated = Some(part_tr),
                            }
                        }
                        provenance.block_ids.push(b.block_id.clone());
                        if provenance.page == b.page {
                            let old_r = Rect::new(
                                provenance.bbox[0],
                                provenance.bbox[1],
                                provenance.bbox[2],
                                provenance.bbox[3],
                            );
                            provenance.bbox = old_r.union(&b.rect).as_array();
                        }
                        stats.model_merged_paragraphs += 1;
                        last_body_block = Some(b.clone());
                        continue;
                    }
                }

                para_seq += 1;
                let tr = lookup_with_ctx(
                    &b.text,
                    "paragraph",
                    &b.section_context,
                    "",
                    std::slice::from_ref(&b.block_id),
                );
                if tr.is_some() {
                    stats.translated_nodes += 1;
                }
                cur_sec.elements.push(BodyElement::Paragraph {
                    id: format!("p-{para_seq}"),
                    text: BilingualText::new(b.text.clone(), tr),
                    provenance: Provenance {
                        page: b.page,
                        block_ids: vec![b.block_id.clone()],
                        bbox: b.rect.as_array(),
                    },
                });
                last_body_block = Some(b.clone());
            }
            "callout_box" => {
                last_body_block = None;
                let trimmed = b.text.trim();
                let lower = trimmed.to_ascii_lowercase();
                if lower.contains("supplemental material is available")
                    || lower.starts_with("©")
                    || trimmed.len() < 12
                {
                    continue;
                }
                if let Some((en_lbl, zh_lbl)) = is_editorial_box_heading(trimmed) {
                    let new_kind = if en_lbl == "Abbreviations" {
                        "abbrev"
                    } else {
                        "highlight"
                    };
                    active_callout_kind = Some(new_kind);
                    ensure_section(&mut sections, &mut sec_seq, b.page, b.rect);
                    para_seq += 1;
                    sections
                        .last_mut()
                        .unwrap()
                        .elements
                        .push(BodyElement::Callout {
                            id: format!("callout-{para_seq}"),
                            title: Some(BilingualText::new(en_lbl, Some(zh_lbl.to_string()))),
                            items: Vec::new(),
                            provenance: Provenance {
                                page: b.page,
                                block_ids: vec![b.block_id.clone()],
                                bbox: b.rect.as_array(),
                            },
                        });
                    pending_callout_subhead = None;
                    continue;
                }

                ensure_section(&mut sections, &mut sec_seq, b.page, b.rect);
                let is_bullet = in_callout_bullets
                    || trimmed.starts_with('■')
                    || trimmed.starts_with('•')
                    || trimmed.starts_with('▪');
                let clean_src = trimmed.trim_start_matches(['■', '•', '▪', ' ']).to_string();
                let tr = lookup_with_ctx(
                    &b.text,
                    "paragraph",
                    &b.section_context,
                    "",
                    std::slice::from_ref(&b.block_id),
                )
                .map(|s| s.trim_start_matches(['■', '•', '▪', ' ']).to_string());
                if tr.is_some() {
                    stats.translated_nodes += 1;
                }
                let item = CalloutItem {
                    subheading: pending_callout_subhead.take(),
                    text: BilingualText::new(clean_src, tr),
                    is_bullet,
                    provenance: Provenance {
                        page: b.page,
                        block_ids: vec![b.block_id.clone()],
                        bbox: b.rect.as_array(),
                    },
                };
                let cur_sec = sections.last_mut().unwrap();
                if let Some(BodyElement::Callout {
                    items, provenance, ..
                }) = cur_sec.elements.last_mut()
                {
                    if provenance.page == b.page {
                        provenance.block_ids.push(b.block_id.clone());
                        items.push(item);
                        continue;
                    }
                }
                para_seq += 1;
                cur_sec.elements.push(BodyElement::Callout {
                    id: format!("callout-{para_seq}"),
                    title: None,
                    items: vec![item],
                    provenance: Provenance {
                        page: b.page,
                        block_ids: vec![b.block_id.clone()],
                        bbox: b.rect.as_array(),
                    },
                });
            }
            "table_asset" => {
                last_body_block = None;
                active_callout_kind = None;
                pending_callout_subhead = None;
                if let Some(tbl) = tables_by_block.get(&b.block_id) {
                    ensure_section(&mut sections, &mut sec_seq, b.page, b.rect);
                    sections
                        .last_mut()
                        .unwrap()
                        .elements
                        .push(BodyElement::Table(tbl.clone()));
                }
            }
            "figure_asset" => {
                last_body_block = None;
                if let Some(fig) = figures_by_block.get(&b.block_id) {
                    ensure_section(&mut sections, &mut sec_seq, b.page, b.rect);
                    sections
                        .last_mut()
                        .unwrap()
                        .elements
                        .push(BodyElement::Figure(fig.clone()));
                }
            }
            _ => {}
        }
    }

    stats.section_count = sections.len();
    stats.paragraph_count = para_seq;
    stats.table_count = all_tables.len();
    stats.figure_count = all_figures.len();
    stats.reference_count = references.len();

    Ok(DocumentIr {
        schema_version: 1,
        meta: ArticleMeta {
            doc_id,
            title: BilingualText::new(title_src, title_trans),
            authors,
            affiliations: Vec::new(),
            journal,
            year,
            doi,
            keywords,
            target_lang: detected_lang,
            source_kind,
        },
        abstract_sections,
        sections,
        tables: all_tables,
        figures: all_figures,
        references,
        stats,
    })
}
