//! Structured Table Reconstructor from `.pfocr-bundle` L2 PDF spans.
//!
//! Converts raw `spans_by_block` coordinates for a `table_asset` into a clean
//! rectangular `TableNode` with:
//! - Visual row clustering
//! - Leftmost numeric-column detection + glued trailing statistical value splitting
//!   (e.g. `Peritumoral arterial hyperenhancement 1.64 (0.83, 3.22)` -> 2 cells)
//! - Column center clustering + multi-column header `colspan` inference
//! - Group subheader row detection (`Clinical features`, `MRI features`)
//! - Optional bilingual translation overlay from `trans-cache.<lang>.json`
//!   (natural-language headers/labels only; numeric cells stay 100% lossless)
//! - CSV and GitHub-Flavored Markdown exporters.

use crate::model::{BilingualText, Block, Provenance, TableCell, TableNode, TableRow};
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::LazyLock;

#[derive(Clone, Debug)]
struct RawSpan {
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    fs: f64,
    bold: bool,
    text: String,
}

static TRAILING_STAT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\s+([<>≤≥+\-−±]?\d+(?:\.\d+)?(?:\s*\([^)]*\))?(?:\s*[†‡*])?)\s*$").unwrap()
});

static NUMERIC_UNIT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[+\-−±<>≤≥]?\s*\d+(?:\.\d+)?(?:\s*[×x]\s*10\^\{?[+\-−]?\d+\}?)?\s*(?:%|°C|℃|K|mg/mL|μg/mL|µg/mL|ng/mL|pg/mL|g/L|mg/L|mmol/L|μmol/L|µmol/L|nmol/L|mM|μM|µM|nM|pM|fM|M|mL|μL|µL|nL|L|kg|mg|μg|µg|ng|g|mm|μm|µm|nm|cm|m|ms|min|hr|h|s|d|bp|kb|Mb|kDa|Da|Gy|Hz|kHz|MHz|V|mV|W|mW|rpm|U/mL|IU/mL)(?:\s*[†‡*])?$").unwrap()
});

static COMPACT_STAT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:p|q|r|r²|r2|n|hr|ahr|or|aor|rr|auc|auroc|auprc|ic50|ec50|sd|se|sem|iqr|ci|df|t|f|z|χ²|chi2)\s*[=<>≤≥≈]\s*[+\-−±]?\d+(?:\.\d+)?(?:\s*\([^)]*\))?(?:\s*[†‡*])?$").unwrap()
});

pub fn is_numeric_stat_text(s: &str) -> bool {
    let t = s.trim();
    if t.is_empty() {
        return false;
    }
    let first = t.chars().next().unwrap_or(' ');
    if first.is_ascii_digit()
        || first == '…'
        || t == "..."
        || t.eq_ignore_ascii_case("NA")
        || t.eq_ignore_ascii_case("N/A")
        || t == "-"
        || t == "—"
        || t == "–"
        || t == "−"
    {
        return true;
    }
    if matches!(first, '.' | '<' | '>' | '≤' | '≥' | '+' | '-' | '−' | '±') {
        let rest = t[first.len_utf8()..].trim_start();
        if rest
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_digit() || c == '.')
        {
            return true;
        }
    }
    if NUMERIC_UNIT_RE.is_match(t) || COMPACT_STAT_RE.is_match(t) {
        return true;
    }
    let non_ws: Vec<char> = t.chars().filter(|c| !c.is_whitespace()).collect();
    if non_ws.is_empty() {
        return false;
    }
    let digits = non_ws.iter().filter(|c| c.is_ascii_digit()).count();
    let letters = non_ws.iter().filter(|c| c.is_ascii_alphabetic()).count();
    letters == 0 || (digits > 0 && (digits as f64) / (non_ws.len() as f64) > 0.45)
}

fn sanitize_span(raw: &str) -> String {
    raw.replace('\u{0002}', "")
        .replace('\u{00a0}', " ")
        .replace("ﬁ", "fi")
        .replace("ﬂ", "fl")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn f64_or(v: Option<&Value>, default: f64) -> f64 {
    v.and_then(|x| x.as_f64()).unwrap_or(default)
}

/// Reconstruct a full semantic `TableNode` from a `table_asset` block and its L2 evidence spans.
pub fn reconstruct_table(
    id: String,
    label: String,
    table_block: &Block,
    raw_spans: &[Value],
    caption: Option<BilingualText>,
    footnote: Option<BilingualText>,
    lookup_translation: &dyn Fn(&str) -> Option<String>,
) -> TableNode {
    let mut spans: Vec<RawSpan> = Vec::new();
    for sp in raw_spans {
        let text = sanitize_span(sp.get("text").and_then(Value::as_str).unwrap_or(""));
        if text.is_empty() {
            continue;
        }
        let Some(bb) = sp.get("bbox") else {
            continue;
        };
        let x0 = f64_or(bb.get("x0"), 0.0);
        let y0 = f64_or(bb.get("y0"), 0.0);
        let x1 = f64_or(bb.get("x1"), 0.0);
        let y1 = f64_or(bb.get("y1"), 0.0);
        if x1 <= x0 || y1 <= y0 {
            continue;
        }
        let fs = f64_or(sp.get("size"), 8.5).clamp(5.0, 20.0);
        let bold = sp.get("is_bold").and_then(Value::as_bool).unwrap_or(false);
        spans.push(RawSpan {
            x0,
            y0,
            x1,
            y1,
            fs,
            bold,
            text,
        });
    }

    if spans.is_empty() {
        let raw_txt = table_block.text.trim();
        let is_num = is_numeric_stat_text(raw_txt);
        return TableNode {
            id,
            label,
            caption,
            footnote,
            col_count: 1,
            rows: vec![TableRow {
                is_header: false,
                is_group_row: false,
                cells: vec![TableCell {
                    text: BilingualText::new(
                        raw_txt,
                        if is_num {
                            None
                        } else {
                            lookup_translation(raw_txt)
                        },
                    ),
                    colspan: 1,
                    rowspan: 1,
                    is_header: false,
                    is_numeric: is_num,
                    is_bold: false,
                }],
            }],
            low_confidence: true,
            provenance: Provenance {
                page: table_block.page,
                block_ids: vec![table_block.block_id.clone()],
                bbox: table_block.rect.as_array(),
            },
        };
    }

    // Step 1: Detect leftmost numeric column boundary and split PyMuPDF-glued trailing stats.
    let mut num_x0s: Vec<f64> = spans
        .iter()
        .filter(|s| is_numeric_stat_text(&s.text))
        .map(|s| s.x0)
        .collect();
    num_x0s.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let first_num_x0 = if num_x0s.len() >= 3 {
        let idx = ((num_x0s.len() as f64) * 0.10).floor() as usize;
        Some(num_x0s[idx.min(num_x0s.len() - 1)])
    } else {
        None
    };

    if let Some(nx) = first_num_x0 {
        let mut extra: Vec<RawSpan> = Vec::new();
        for sp in &mut spans {
            if sp.x0 < nx - 20.0 && sp.x1 > nx + 8.0 {
                if let Some(cap) = TRAILING_STAT_RE.captures(&sp.text) {
                    let full = cap.get(0).unwrap();
                    let stat = cap.get(1).unwrap().as_str().trim().to_string();
                    let prefix = sp.text[..full.start()].trim_end();
                    if prefix.chars().filter(|c| c.is_ascii_alphabetic()).count() >= 4 {
                        let orig_x1 = sp.x1;
                        sp.text = prefix.to_string();
                        sp.x1 = (nx - 3.0).max(sp.x0 + 10.0);
                        extra.push(RawSpan {
                            x0: nx,
                            y0: sp.y0,
                            x1: orig_x1,
                            y1: sp.y1,
                            fs: sp.fs,
                            bold: sp.bold,
                            text: stat,
                        });
                    }
                }
            }
        }
        spans.extend(extra);
    }

    // Step 2: Cluster into visual rows.
    spans.sort_by(|a, b| {
        a.y0.partial_cmp(&b.y0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.x0.partial_cmp(&b.x0).unwrap_or(std::cmp::Ordering::Equal))
    });
    let mut raw_rows: Vec<Vec<RawSpan>> = Vec::new();
    for sp in spans {
        let cy = 0.5 * (sp.y0 + sp.y1);
        let same_row = raw_rows.last().is_some_and(|last| {
            let row_cy =
                last.iter().map(|s| 0.5 * (s.y0 + s.y1)).sum::<f64>() / (last.len() as f64);
            let row_fs = last[0].fs;
            (cy - row_cy).abs() <= (row_fs * 0.50).max(4.0)
        });
        if same_row {
            raw_rows.last_mut().unwrap().push(sp);
        } else {
            raw_rows.push(vec![sp]);
        }
    }

    // Step 3: Merge horizontally adjacent spans belonging to the same cell.
    let mut merged_rows: Vec<Vec<RawSpan>> = Vec::with_capacity(raw_rows.len());
    for mut row in raw_rows {
        row.sort_by(|a, b| a.x0.partial_cmp(&b.x0).unwrap_or(std::cmp::Ordering::Equal));
        let mut cells: Vec<RawSpan> = Vec::new();
        for sp in row {
            let merge = cells.last().is_some_and(|prev| {
                let gap = sp.x0 - prev.x1;
                let same_num_kind =
                    is_numeric_stat_text(&sp.text) == is_numeric_stat_text(&prev.text);
                gap >= -2.0 && gap <= (prev.fs * 0.65).max(4.5) && same_num_kind
            });
            if merge {
                let prev = cells.last_mut().unwrap();
                if !prev.text.ends_with(' ') && !sp.text.starts_with(' ') {
                    prev.text.push(' ');
                }
                prev.text.push_str(&sp.text);
                prev.x0 = prev.x0.min(sp.x0);
                prev.y0 = prev.y0.min(sp.y0);
                prev.x1 = prev.x1.max(sp.x1);
                prev.y1 = prev.y1.max(sp.y1);
                prev.bold = prev.bold || sp.bold;
                prev.fs = prev.fs.max(sp.fs);
            } else {
                cells.push(sp);
            }
        }
        if !cells.is_empty() {
            merged_rows.push(cells);
        }
    }

    // Step 4: Infer canonical column x0 anchors across all rows, keeping clusters
    // supported by >= 25% of rows (eliminates stray superscripts like `9 /L)`).
    let mut col_anchors: Vec<f64> = Vec::new();
    let mut candidate_x0s: Vec<f64> = Vec::new();
    for row in &merged_rows {
        for c in row {
            candidate_x0s.push(c.x0);
        }
    }
    candidate_x0s.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mut clusters: Vec<Vec<f64>> = Vec::new();
    for x in candidate_x0s {
        if let Some(last) = clusters.last_mut() {
            let mean = last.iter().sum::<f64>() / (last.len() as f64);
            if (x - mean).abs() <= 22.0 {
                last.push(x);
                continue;
            }
        }
        clusters.push(vec![x]);
    }
    let min_cluster_support = ((merged_rows.len() as f64) * 0.25).ceil().max(2.0) as usize;
    for cl in clusters {
        if cl.len() >= min_cluster_support || merged_rows.len() <= 3 {
            let mean = cl.iter().sum::<f64>() / (cl.len() as f64);
            col_anchors.push(mean);
        }
    }
    if col_anchors.is_empty() {
        col_anchors.push(table_block.rect.x0);
    }
    let col_count = col_anchors.len().max(1);

    // Step 5: Detect header rows (rows before the first row containing >= 2 numeric cells,
    // stopping before any solo group-header row like `Clinical features` that follows a
    // multi-column column-name row).
    let mut first_data_row = merged_rows
        .iter()
        .position(|r| r.iter().filter(|c| is_numeric_stat_text(&c.text)).count() >= 2)
        .unwrap_or(1)
        .min(3);
    if first_data_row >= 2
        && merged_rows[first_data_row - 1].len() == 1
        && merged_rows[first_data_row - 2].len() >= 2
    {
        first_data_row -= 1;
    }

    // Step 6: Project each visual row onto the canonical column grid, preserving `colspan`.
    let mut out_rows: Vec<TableRow> = Vec::with_capacity(merged_rows.len());
    for (row_idx, row) in merged_rows.iter().enumerate() {
        let is_header = row_idx < first_data_row;
        let is_group_row = !is_header
            && row.len() == 1
            && !is_numeric_stat_text(&row[0].text)
            && (row[0].bold || col_count >= 3);

        if is_group_row {
            let txt = row[0].text.trim();
            out_rows.push(TableRow {
                is_header: false,
                is_group_row: true,
                cells: vec![TableCell {
                    text: BilingualText::new(txt, lookup_translation(txt)),
                    colspan: col_count,
                    rowspan: 1,
                    is_header: false,
                    is_numeric: false,
                    is_bold: true,
                }],
            });
            continue;
        }

        // Map each cell to its best column index by nearest anchor.
        let mut grid: Vec<Option<RawSpan>> = vec![None; col_count];
        for sp in row {
            let mut best_ci = 0usize;
            let mut best_dist = f64::INFINITY;
            for (ci, &ax) in col_anchors.iter().enumerate() {
                let d = (sp.x0 - ax).abs();
                if d < best_dist {
                    best_dist = d;
                    best_ci = ci;
                }
            }
            if let Some(existing) = &mut grid[best_ci] {
                existing.text.push(' ');
                existing.text.push_str(&sp.text);
                existing.x1 = existing.x1.max(sp.x1);
                existing.bold = existing.bold || sp.bold;
            } else {
                grid[best_ci] = Some(sp.clone());
            }
        }

        // Build row cells; for spanning top headers (`row_idx == 0` with fewer cells than cols),
        // absorb subsequent empty slots right up to the next occupied column as `colspan`.
        let mut row_cells: Vec<TableCell> = Vec::new();
        let mut ci = 0usize;
        while ci < col_count {
            if let Some(sp) = &grid[ci] {
                let mut span = 1usize;
                if is_header && row.len() < col_count {
                    // Check if this header sits above empty right-adjacent slots before next cell.
                    let mut next_ci = ci + 1;
                    while next_ci < col_count && grid[next_ci].is_none() {
                        // Only absorb if `row_idx == 0` (top super-header) or span physically overlaps.
                        if row_idx == 0 || sp.x1 >= col_anchors[next_ci] - 10.0 {
                            span += 1;
                            next_ci += 1;
                        } else {
                            break;
                        }
                    }
                }
                let txt = sp.text.trim();
                let is_num = !is_header && is_numeric_stat_text(txt);
                let trans = if is_num {
                    None
                } else {
                    lookup_translation(txt)
                };
                row_cells.push(TableCell {
                    text: BilingualText::new(txt, trans),
                    colspan: span,
                    rowspan: 1,
                    is_header,
                    is_numeric: is_num,
                    is_bold: sp.bold || is_header,
                });
                ci += span;
            } else {
                row_cells.push(TableCell {
                    text: BilingualText::new("", None),
                    colspan: 1,
                    rowspan: 1,
                    is_header,
                    is_numeric: false,
                    is_bold: false,
                });
                ci += 1;
            }
        }

        out_rows.push(TableRow {
            is_header,
            is_group_row: false,
            cells: row_cells,
        });
    }

    TableNode {
        id,
        label,
        caption,
        footnote,
        col_count,
        rows: out_rows,
        low_confidence: false,
        provenance: Provenance {
            page: table_block.page,
            block_ids: vec![table_block.block_id.clone()],
            bbox: table_block.rect.as_array(),
        },
    }
}

/// Export a reconstructed table to RFC 4180 CSV (optionally preferring translated headers/labels).
pub fn table_to_csv(table: &TableNode, prefer_translated: bool) -> String {
    let mut out = String::new();
    let cols = table.col_count.max(1);
    let mut active_rowspans: Vec<usize> = vec![0; cols];

    for row in &table.rows {
        let mut fields: Vec<String> = Vec::with_capacity(cols);
        let mut col_idx = 0usize;
        let mut cell_iter = row.cells.iter();

        while col_idx < cols {
            if active_rowspans[col_idx] > 0 {
                active_rowspans[col_idx] -= 1;
                fields.push(String::new());
                col_idx += 1;
                continue;
            }
            let Some(cell) = cell_iter.next() else {
                break;
            };
            let val = if prefer_translated {
                cell.text.translated.as_deref().unwrap_or(&cell.text.source)
            } else {
                &cell.text.source
            };
            let escaped = if val.contains(',') || val.contains('"') || val.contains('\n') {
                format!("\"{}\"", val.replace('"', "\"\""))
            } else {
                val.to_string()
            };
            let cs = cell.colspan.max(1);
            let rs = cell.rowspan.max(1);
            fields.push(escaped);
            for offset in 0..cs {
                if col_idx + offset < active_rowspans.len() && rs > 1 {
                    active_rowspans[col_idx + offset] = rs - 1;
                }
                if offset > 0 {
                    fields.push(String::new());
                }
            }
            col_idx += cs;
        }
        // Any remaining cells beyond declared col_count
        for cell in cell_iter {
            let val = if prefer_translated {
                cell.text.translated.as_deref().unwrap_or(&cell.text.source)
            } else {
                &cell.text.source
            };
            let escaped = if val.contains(',') || val.contains('"') || val.contains('\n') {
                format!("\"{}\"", val.replace('"', "\"\""))
            } else {
                val.to_string()
            };
            fields.push(escaped);
            for _ in 1..cell.colspan {
                fields.push(String::new());
            }
        }
        out.push_str(&fields.join(","));
        out.push('\n');
    }
    out
}

/// Export a reconstructed table to GitHub-Flavored Markdown.
pub fn table_to_markdown(table: &TableNode, prefer_translated: bool) -> String {
    let mut out = String::new();
    if let Some(cap) = &table.caption {
        let title = if prefer_translated {
            cap.translated.as_deref().unwrap_or(&cap.source)
        } else {
            &cap.source
        };
        out.push_str(&format!("**{}**\n\n", title.trim()));
    }
    let cols = table.col_count.max(1);
    let mut active_rowspans: Vec<usize> = vec![0; cols];
    let mut emitted_sep = false;
    for (idx, row) in table.rows.iter().enumerate() {
        let mut cells_str: Vec<String> = Vec::with_capacity(cols);
        let mut col_idx = 0usize;
        let mut cell_iter = row.cells.iter();
        while col_idx < cols {
            if active_rowspans[col_idx] > 0 {
                active_rowspans[col_idx] -= 1;
                cells_str.push(String::new());
                col_idx += 1;
                continue;
            }
            let Some(cell) = cell_iter.next() else {
                cells_str.push(String::new());
                col_idx += 1;
                continue;
            };
            let val = if prefer_translated {
                cell.text.translated.as_deref().unwrap_or(&cell.text.source)
            } else {
                &cell.text.source
            };
            let clean = val.replace('|', "\\|").replace('\n', " ");
            let formatted = if row.is_group_row && !clean.is_empty() {
                format!("**{clean}**")
            } else {
                clean
            };
            let cs = cell.colspan.max(1);
            let rs = cell.rowspan.max(1);
            cells_str.push(formatted);
            for offset in 0..cs {
                if col_idx + offset < active_rowspans.len() && rs > 1 {
                    active_rowspans[col_idx + offset] = rs - 1;
                }
                if offset > 0 {
                    cells_str.push(String::new());
                }
            }
            col_idx += cs;
        }
        while cells_str.len() < cols {
            cells_str.push(String::new());
        }
        out.push_str("| ");
        out.push_str(&cells_str.join(" | "));
        out.push_str(" |\n");
        let next_is_header = table.rows.get(idx + 1).is_some_and(|r| r.is_header);
        if !emitted_sep && (!next_is_header || idx == 0 && !row.is_header) {
            out.push('|');
            for _ in 0..cols {
                out.push_str(" --- |");
            }
            out.push('\n');
            emitted_sep = true;
        }
    }
    if let Some(fn_txt) = &table.footnote {
        let note = if prefer_translated {
            fn_txt.translated.as_deref().unwrap_or(&fn_txt.source)
        } else {
            &fn_txt.source
        };
        out.push_str(&format!("\n*{}*\n", note.trim()));
    }
    out
}

/// Lookup resolver supporting BOTH:
/// 1) Plain-text normalized maps (`{ "entries": { k: { "source", "target" } } }` / `translation.json`), AND
/// 2) Canonical `paperforge-trans` SHA-256 `trans-cache.<lang>.json` envelopes (`cache_version = 5`).
#[derive(Clone, Debug, Default)]
pub struct TranslationLookup {
    by_norm_text: HashMap<String, String>,
    by_block_id: HashMap<String, String>,
    by_sha256: HashMap<String, String>,
    provider: String,
    source_lang: String,
    target_lang: String,
}

impl TranslationLookup {
    pub fn from_json(cache: &Value) -> Self {
        let mut out = Self {
            provider: cache
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            source_lang: cache
                .get("source_lang")
                .and_then(Value::as_str)
                .unwrap_or("en")
                .to_string(),
            target_lang: cache
                .get("target_lang")
                .and_then(Value::as_str)
                .unwrap_or("zh")
                .to_string(),
            ..Default::default()
        };
        if let Some(entries) = cache.get("entries").and_then(Value::as_object) {
            for (k, v) in entries {
                if let Some(s) = v.as_str() {
                    if !s.trim().is_empty() {
                        out.by_sha256.insert(k.clone(), s.trim().to_string());
                    }
                } else if let (Some(src), Some(tgt)) = (
                    v.get("source")
                        .or_else(|| v.get("source_text"))
                        .and_then(Value::as_str),
                    v.get("target")
                        .or_else(|| v.get("translated_text"))
                        .or_else(|| v.get("text"))
                        .and_then(Value::as_str),
                ) {
                    let nk = normalize_lookup_key(src);
                    if !nk.is_empty() && !tgt.trim().is_empty() {
                        out.by_norm_text.insert(nk, tgt.trim().to_string());
                    }
                }
            }
        }
        if let Some(units) = cache.get("units").and_then(Value::as_array) {
            for u in units {
                let tgt = u
                    .get("target_text")
                    .or_else(|| u.get("translated_text"))
                    .or_else(|| u.get("translated"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let Some(tgt) = tgt else {
                    continue;
                };
                if let Some(src) = u
                    .get("source_text")
                    .or_else(|| u.get("text"))
                    .and_then(Value::as_str)
                {
                    let nk = normalize_lookup_key(src);
                    if !nk.is_empty() {
                        out.by_norm_text.insert(nk, tgt.to_string());
                    }
                    let stripped_src = clean_cached_markup(src);
                    let nk_clean = normalize_lookup_key(&stripped_src);
                    if !nk_clean.is_empty() {
                        out.by_norm_text
                            .entry(nk_clean)
                            .or_insert_with(|| tgt.to_string());
                    }
                }
                if let Some(bids) = u.get("block_ids").and_then(Value::as_array) {
                    // Index every constituent block_id (qualified + bare) AND full joined key
                    // so both single-block and multi-block stitched paragraphs hit 100% cleanly.
                    let ids: Vec<&str> = bids.iter().filter_map(Value::as_str).collect();
                    if ids.len() > 1 {
                        out.by_block_id.insert(ids.join("+"), tgt.to_string());
                    }
                    for &id in &ids {
                        out.by_block_id
                            .entry(id.to_string())
                            .or_insert_with(|| tgt.to_string());
                        if let Some((_, bare)) = id.split_once(':') {
                            if !bare.is_empty() {
                                out.by_block_id
                                    .entry(bare.to_string())
                                    .or_insert_with(|| tgt.to_string());
                            }
                        }
                    }
                }
            }
        }
        out
    }

    pub fn is_empty(&self) -> bool {
        self.by_norm_text.is_empty() && self.by_block_id.is_empty() && self.by_sha256.is_empty()
    }

    pub fn lookup_block_ids(&self, block_ids: &[String]) -> Option<String> {
        if self.by_block_id.is_empty() || block_ids.is_empty() {
            return None;
        }
        if block_ids.len() > 1 {
            if let Some(hit) = self.by_block_id.get(&block_ids.join("+")) {
                return Some(clean_cached_markup(hit));
            }
        }
        let mut parts: Vec<String> = Vec::new();
        for bid in block_ids {
            let hit = self.by_block_id.get(bid).or_else(|| {
                bid.split_once(':')
                    .and_then(|(_, bare)| self.by_block_id.get(bare))
            });
            if let Some(raw) = hit {
                let cleaned = clean_cached_markup(raw);
                if !cleaned.is_empty() && !parts.iter().any(|p| p == &cleaned) {
                    parts.push(cleaned);
                }
            }
        }
        if parts.is_empty() {
            None
        } else if parts.len() == 1 {
            parts.into_iter().next()
        } else {
            let has_cjk = parts
                .iter()
                .any(|p| p.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c)));
            Some(parts.join(if has_cjk { "" } else { " " }))
        }
    }

    /// Merge another cache/translation JSON (e.g. sibling `translation.json`) into this lookup.
    pub fn merge_from_json(&mut self, other_val: &Value) {
        let other = Self::from_json(other_val);
        for (k, v) in other.by_norm_text {
            self.by_norm_text.entry(k).or_insert(v);
        }
        for (k, v) in other.by_block_id {
            self.by_block_id.entry(k).or_insert(v);
        }
        for (k, v) in other.by_sha256 {
            self.by_sha256.entry(k).or_insert(v);
        }
    }

    fn sha256_probe(
        &self,
        kind: &str,
        context: &str,
        caption_label: &str,
        text: &str,
    ) -> Option<String> {
        use sha2::{Digest, Sha256};
        let js = |s: &str| serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string());
        let payload = format!(
            "{{\"cache_version\": 5, \"caption_label\": {}, \"context\": {}, \"glossary\": [], \"kind\": {}, \"provider\": {}, \"source_lang\": {}, \"target_lang\": {}, \"text\": {}}}",
            js(caption_label),
            js(context),
            js(kind),
            js(&self.provider),
            js(&self.source_lang),
            js(&self.target_lang),
            js(text),
        );
        let digest = Sha256::digest(payload.as_bytes());
        let mut hex = String::with_capacity(64);
        for b in digest {
            hex.push_str(&format!("{b:02x}"));
        }
        self.by_sha256.get(&hex).cloned()
    }

    /// Look up translation by normalized source text first, then exact SHA-256 cache key.
    pub fn lookup(
        &self,
        src: &str,
        kind_hint: &str,
        context_hint: &str,
        caption_label: &str,
    ) -> Option<String> {
        if self.is_empty() {
            return None;
        }
        let nk = normalize_lookup_key(src);
        if let Some(hit) = self.by_norm_text.get(&nk) {
            return Some(clean_cached_markup(hit));
        }
        let stripped = nk.trim_end_matches(['.', ':', ';', ' ']);
        if let Some(hit) = self.by_norm_text.get(stripped) {
            return Some(clean_cached_markup(hit));
        }
        if !self.by_sha256.is_empty() {
            let trimmed = src.trim();
            let kinds = if kind_hint.is_empty() {
                vec![
                    "paragraph",
                    "table_cell",
                    "title",
                    "heading",
                    "caption",
                    "footnote",
                ]
            } else {
                vec![
                    kind_hint,
                    "paragraph",
                    "table_cell",
                    "title",
                    "heading",
                    "caption",
                ]
            };
            let mut contexts: Vec<&str> = Vec::new();
            if !context_hint.is_empty() {
                contexts.push(context_hint);
            }
            contexts.push("");
            let mut labels: Vec<&str> = Vec::new();
            if !caption_label.is_empty() {
                labels.push(caption_label);
            }
            labels.push("");
            for &k in &kinds {
                for &ctx in &contexts {
                    for &lbl in &labels {
                        if let Some(hit) = self.sha256_probe(k, ctx, lbl, trimmed) {
                            return Some(clean_cached_markup(&hit));
                        }
                    }
                }
            }
        }
        None
    }

    /// Probe `paperforge-trans` batched paragraph cache entries (`<p>seg1</p>\n<p>seg2</p>`).
    /// Returns one cleaned translation per input segment when the batch key hits.
    pub fn lookup_batch_chunk(&self, segments: &[&str], contexts: &[&str]) -> Option<Vec<String>> {
        if self.by_sha256.is_empty() || segments.len() < 2 {
            return None;
        }
        let chunk = segments
            .iter()
            .map(|s| format!("<p>{}</p>", s.trim()))
            .collect::<Vec<_>>()
            .join("\n");
        let mut raw_hit: Option<String> = None;
        for &ctx in contexts {
            if let Some(h) = self.sha256_probe("paragraph", ctx, "", &chunk) {
                raw_hit = Some(h);
                break;
            }
        }
        if raw_hit.is_none() {
            raw_hit = self.sha256_probe("paragraph", "", "", &chunk);
        }
        let raw = raw_hit?;
        parse_batch_segments(&raw, segments.len())
    }
}

fn parse_batch_segments(raw: &str, expected: usize) -> Option<Vec<String>> {
    static P_TAG_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)<p[^>]*>(.*?)</p>").unwrap());
    let parts: Vec<String> = P_TAG_RE
        .captures_iter(raw)
        .map(|cap| clean_cached_markup(&cap[1]))
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() == expected {
        return Some(parts);
    }
    if !raw.to_ascii_lowercase().contains("<p") && expected > 1 {
        let alt: Vec<String> = raw
            .split("\n\n")
            .map(clean_cached_markup)
            .filter(|s| !s.is_empty())
            .collect();
        if alt.len() == expected {
            return Some(alt);
        }
    }
    None
}

fn clean_cached_markup(raw: &str) -> String {
    static TAG_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)</?(?:p|b|strong|em|i|sup|sub|span)[^>]*>").unwrap());
    TAG_RE.replace_all(raw, "").trim().to_string()
}

pub fn normalize_lookup_key(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

#[cfg(test)]
mod sch001_tests {
    use super::*;
    use crate::model::{ArticleMeta, Block, DocumentIr, ReconstructStats, Rect};

    #[test]
    fn test_sch001_numeric_and_unit_cells_never_translated() {
        for num in [
            "-0.42",
            "−1.25",
            "± 0.05",
            "< 0.001",
            "5 mg/mL",
            "-1.2 µM",
            "10 μM",
            "37 °C",
            "HR = 1.42",
            "OR = 0.83",
            "p < 0.001",
            "AUC = 0.91",
            "n = 48",
        ] {
            assert!(
                is_numeric_stat_text(num),
                "expected numeric/stat cell to be protected: {num:?}"
            );
        }
        for label in ["Overall survival", "Age, years", "Baseline characteristics"] {
            assert!(
                !is_numeric_stat_text(label),
                "expected prose label to remain translatable: {label:?}"
            );
        }
    }

    #[test]
    fn test_sch001_empty_spans_fallback_marks_low_confidence_and_protects_numbers() {
        let blk = Block {
            block_id: "t1".into(),
            role: "table_asset".into(),
            page: 2,
            rect: Rect {
                x0: 10.0,
                y0: 20.0,
                x1: 200.0,
                y1: 120.0,
            },
            text: "5 mg/mL".into(),
            ..Default::default()
        };
        let tbl = reconstruct_table(
            "table-1".into(),
            "Table 1".into(),
            &blk,
            &[],
            None,
            None,
            &|_| Some("被误译文本".into()),
        );
        assert!(
            tbl.low_confidence,
            "empty-spans table must be marked low_confidence"
        );
        assert!(tbl.rows[0].cells[0].is_numeric);
        assert!(
            tbl.rows[0].cells[0].text.translated.is_none(),
            "numeric fallback text must never be overwritten by translation"
        );

        let doc = DocumentIr {
            schema_version: 1,
            meta: ArticleMeta {
                doc_id: "SCH001".into(),
                title: BilingualText::new("Fallback Table Test", None),
                source_kind: "bundle".into(),
                ..Default::default()
            },
            abstract_sections: vec![],
            sections: vec![crate::model::SectionNode {
                id: "sec-1".into(),
                level: 1,
                title: BilingualText::new("Results", None),
                provenance: Provenance::default(),
                elements: vec![crate::model::BodyElement::Table(tbl.clone())],
                subsections: vec![],
            }],
            tables: vec![tbl],
            figures: vec![],
            references: vec![],
            stats: ReconstructStats::default(),
        };
        let html = crate::html::emit_html(&doc);
        assert!(html.contains(r#"data-fidelity="fallback""#));
        assert!(html.contains("pf-table-fidelity-note"));
    }
}
