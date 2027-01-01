//! Native Rust batch AI annotation grounding & persistence (`paperforge_annotate_batch`
//! / `paperforge annotations agent-apply`).
//!
//! Uses in-process `paperforge_ground` (`GroundingIndex` built from OCR structured blocks
//! and figure/table inventories) to ground quotes/objects/anchors to verified `[0..1]` rects,
//! gracefully falling back to `margin_fallback` with `page_hint` when not exact.
//! Persists via the exact `annotations.jsonl` event log format, advisory lock, compaction,
//! `paper_annotations` SQLite sync, and `bump_vault_state_seq`.

use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_vault_paths, strip_verbatim_prefix};
use crate::mcp::{bump_vault_state_seq, format_unix_iso_utc};
use crate::ocr_artifact;
use crate::pdf_render_ops::crop_area_jpeg_native;
use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use crate::query_ops::{
    canonical_inside_root, is_symlink_or_reparse, open_readonly_db, resolve_pdf_for_key,
    sha256_file_hex, table_columns, table_exists,
};
use paperforge_ground::{
    load_blocks_jsonl, load_inventory_json, GroundRequest, GroundStatus, GroundingIndex, ObjectKind,
};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const VALID_COLORS: &[&str] = &[
    "yellow",
    "green",
    "blue",
    "pink",
    "red",
    "purple",
    "ink",
    "gray",
    "transparent",
];
const VALID_KINDS: &[&str] = &[
    "highlight",
    "underline",
    "strikethrough",
    "area",
    "note",
    "textbox",
    "shape",
    "ink",
    "margin",
    "visual",
];
const COMPACT_MIN_LINES: usize = 100;
const JSONL_LOCK_TIMEOUT_MS: u64 = 10_000;
const SQLITE_LOCK_TIMEOUT_MS: u64 = 2000;

static BATCH_ID_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
pub struct BatchApplyOptions {
    pub lens: String,
    pub replace_lens: bool,
    pub dry_run: bool,
    pub strict: bool,
    pub max_items: usize,
    pub min_comment_chars: usize,
    pub batch_id: Option<String>,
}

impl Default for BatchApplyOptions {
    fn default() -> Self {
        Self {
            lens: "skeleton".to_string(),
            replace_lens: false,
            dry_run: false,
            strict: false,
            max_items: 15,
            min_comment_chars: 8,
            batch_id: None,
        }
    }
}

fn utcnow_iso_micros() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO);
    let base = format_unix_iso_utc(dur.as_secs());
    let micros = dur.subsec_micros();
    if let Some(stripped) = base.strip_suffix('Z') {
        format!("{stripped}.{micros:06}+00:00")
    } else {
        base
    }
}

fn short_hex_id(prefix: &str, byte_len: usize, seed: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = BATCH_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut hasher = Sha256::new();
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(seq.to_le_bytes());
    hasher.update(seed.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(prefix.len() + byte_len * 2);
    out.push_str(prefix);
    for b in &digest[..byte_len.min(digest.len())] {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn round5(v: f64) -> f64 {
    (v * 100_000.0).round() / 100_000.0
}

fn clamp_norm_rect(r: [f64; 4]) -> [f64; 4] {
    let mut x0 = r[0].clamp(0.0, 1.0);
    let mut y0 = r[1].clamp(0.0, 1.0);
    let mut x1 = r[2].clamp(0.0, 1.0);
    let mut y1 = r[3].clamp(0.0, 1.0);
    if x1 < x0 {
        std::mem::swap(&mut x0, &mut x1);
    }
    if y1 < y0 {
        std::mem::swap(&mut y0, &mut y1);
    }
    [round5(x0), round5(y0), round5(x1), round5(y1)]
}

fn lens_default_color(lens: &str) -> &'static str {
    match lens {
        "skeleton" => "purple",
        "methods" => "blue",
        "critique" => "red",
        _ => "yellow",
    }
}

fn lens_to_intent(lens: &str) -> &'static str {
    match lens {
        "skeleton" => "evidence",
        "methods" => "method",
        "critique" => "question",
        _ => "evidence",
    }
}

fn norm_for_dedup(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut prev_space = true;
    for ch in text.chars() {
        let low = ch.to_ascii_lowercase();
        let is_cjk = ('\u{4e00}'..='\u{9fff}').contains(&ch);
        if low.is_ascii_alphanumeric() || is_cjk {
            out.push(low);
            prev_space = false;
        } else if !prev_space {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim().to_string()
}

fn is_paraphrase_comment(quote: &str, comment: &str) -> bool {
    let c_low = comment.to_ascii_lowercase();
    if c_low.contains("```mermaid") || c_low.contains("```svg") {
        return false;
    }
    let nq = norm_for_dedup(quote);
    let nc = norm_for_dedup(comment);
    if nq.is_empty() || nc.chars().count() < 8 {
        return false;
    }
    if nq.contains(&nc) {
        return true;
    }
    let qt: HashSet<&str> = nq.split_whitespace().collect();
    let ct: HashSet<&str> = nc.split_whitespace().collect();
    if qt.is_empty() || ct.is_empty() {
        return false;
    }
    let inter = qt.intersection(&ct).count() as f64;
    let dice = (2.0 * inter) / ((qt.len() + ct.len()) as f64);
    dice >= 0.85
}

fn rect_iou(a: [f64; 4], b: [f64; 4]) -> f64 {
    let ix0 = a[0].max(b[0]);
    let iy0 = a[1].max(b[1]);
    let ix1 = a[2].min(b[2]);
    let iy1 = a[3].min(b[3]);
    if ix1 <= ix0 || iy1 <= iy0 {
        return 0.0;
    }
    let inter = (ix1 - ix0) * (iy1 - iy0);
    let area_a = ((a[2] - a[0]) * (a[3] - a[1])).max(1e-9);
    let area_b = ((b[2] - b[0]) * (b[3] - b[1])).max(1e-9);
    inter / (area_a + area_b - inter).max(1e-9)
}

fn extract_rects_array(val: Option<&Value>) -> Vec<[f64; 4]> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        if let Some(coords) = item.as_array() {
            if coords.len() == 4 {
                if let (Some(x0), Some(y0), Some(x1), Some(y1)) = (
                    coords[0].as_f64(),
                    coords[1].as_f64(),
                    coords[2].as_f64(),
                    coords[3].as_f64(),
                ) {
                    out.push([x0, y0, x1, y1]);
                }
            }
        }
    }
    out
}

struct PaperBatchContext {
    vault_root: PathBuf,
    paths: Map<String, Value>,
    engine: PathBuf,
    ocr_dir: PathBuf,
    ws_dir: PathBuf,
    pdf_locator: String,
}

fn resolve_paper_batch_context(vault: &Path, paper_key: &str) -> Result<PaperBatchContext, String> {
    if paper_key.is_empty()
        || paper_key.contains('\0')
        || paper_key.contains('/')
        || paper_key.contains('\\')
        || paper_key == "."
        || paper_key == ".."
    {
        return Err(format!("Invalid paper_key '{paper_key}'"));
    }
    let vault_root = strip_verbatim_prefix(
        &fs::canonicalize(vault).map_err(|e| format!("Invalid vault path: {e}"))?,
    );
    let cfg = load_canonical_config(&vault_root)
        .map_err(|e| format!("Failed to load vault config: {}", e.code()))?;
    let paths = resolve_vault_paths(&vault_root, &cfg.doc);
    let engine = paths
        .get("paperforge")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| vault_root.join(".paperforge"));
    let ocr_root = paths
        .get("ocr")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| engine.join("ocr"));
    let ocr_dir = ocr_root.join(paper_key);

    let mut pdf_locator = String::new();
    let mut paper_root = String::new();
    let mut found = false;

    let db_path = engine.join("indexes").join("paperforge.db");
    if let Some(conn) = open_readonly_db(&db_path) {
        if table_exists(&conn, "papers") {
            let cols = table_columns(&conn, "papers");
            let has = |c: &str| cols.iter().any(|x| x == c);
            let sql = format!(
                "SELECT {}, {} FROM papers WHERE zotero_key = ?1 LIMIT 1",
                if has("pdf_path") { "COALESCE(CAST(pdf_path AS TEXT), '')" } else { "''" },
                if has("paper_root") { "COALESCE(CAST(paper_root AS TEXT), '')" } else { "''" },
            );
            if let Ok((pp, pr)) = conn.query_row(&sql, [paper_key], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                found = true;
                pdf_locator = pp.trim().to_string();
                paper_root = pr.trim().to_string();
            }
        }
        if paper_root.is_empty() && table_exists(&conn, "workspace_registry") {
            if let Ok(ws_rel) = conn.query_row(
                "SELECT COALESCE(workspace_relpath,'') FROM workspace_registry WHERE zotero_key = ?1 LIMIT 1",
                [paper_key],
                |r| r.get::<_, String>(0),
            ) {
                if !ws_rel.trim().is_empty() {
                    paper_root = ws_rel.trim().to_string();
                    found = true;
                }
            }
        }
    }

    if !found || pdf_locator.is_empty() || paper_root.is_empty() {
        if let Some(idx_str) = paths.get("index").and_then(Value::as_str) {
            if let Ok(raw) = fs::read_to_string(idx_str) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    let items: &[Value] = match &val {
                        Value::Object(m) => m
                            .get("items")
                            .and_then(Value::as_array)
                            .map(Vec::as_slice)
                            .unwrap_or(&[]),
                        Value::Array(a) => a.as_slice(),
                        _ => &[],
                    };
                    if let Some(obj) = items
                        .iter()
                        .filter_map(Value::as_object)
                        .find(|o| o.get("zotero_key").and_then(Value::as_str) == Some(paper_key))
                    {
                        found = true;
                        if pdf_locator.is_empty() {
                            if let Some(s) = obj.get("pdf_path").and_then(Value::as_str) {
                                pdf_locator = s.trim().to_string();
                            }
                        }
                        if paper_root.is_empty() {
                            if let Some(s) = obj.get("paper_root").and_then(Value::as_str) {
                                paper_root = s.trim().to_string();
                            }
                        }
                    }
                }
            }
        }
    }

    if !found || paper_root.is_empty() {
        return Err(format!("Paper workspace not found for {paper_key}"));
    }

    let ws_rel = paper_root.replace('\\', "/").trim_end_matches('/').to_string();
    if ws_rel.is_empty() || ws_rel.starts_with('/') {
        return Err(format!("Invalid paper workspace path for {paper_key}"));
    }
    let mut ws_dir = vault_root.clone();
    let mut comp_count = 0usize;
    for comp in Path::new(&ws_rel).components() {
        match comp {
            std::path::Component::Normal(seg) => {
                comp_count += 1;
                ws_dir = ws_dir.join(seg);
                if ws_dir.exists() && is_symlink_or_reparse(&ws_dir) {
                    return Err(format!("Refusing symlink workspace for {paper_key}"));
                }
            }
            _ => {
                return Err(format!("Paper workspace escapes vault root for {paper_key}"));
            }
        }
    }
    if comp_count == 0 {
        return Err(format!("Invalid paper workspace path for {paper_key}"));
    }
    if is_symlink_or_reparse(&ws_dir) {
        return Err(format!("Refusing symlink workspace for {paper_key}"));
    }
    let mut anc: Option<&Path> = Some(ws_dir.as_path());
    let mut checked_ancestor = false;
    while let Some(p) = anc {
        if fs::symlink_metadata(p).is_ok() {
            if is_symlink_or_reparse(p) || canonical_inside_root(p, &vault_root).is_none() {
                return Err(format!("Paper workspace escapes vault root for {paper_key}"));
            }
            checked_ancestor = true;
            break;
        }
        anc = p.parent();
    }
    if !checked_ancestor {
        return Err(format!("Paper workspace escapes vault root for {paper_key}"));
    }

    Ok(PaperBatchContext {
        vault_root,
        paths,
        engine,
        ocr_dir,
        ws_dir,
        pdf_locator,
    })
}

fn load_grounding_index(ocr_dir: &Path) -> GroundingIndex {
    let blocks = ocr_artifact::resolve_structured_blocks(ocr_dir)
        .and_then(|p| load_blocks_jsonl(&p).ok())
        .unwrap_or_default();
    let mut objects = Vec::new();
    if let Some(fp) = ocr_artifact::resolve_figure_inventory(ocr_dir) {
        if let Ok(v) = load_inventory_json(&fp, ObjectKind::Figure) {
            objects.extend(v);
        }
    }
    if let Some(tp) = ocr_artifact::resolve_table_inventory(ocr_dir) {
        if let Ok(v) = load_inventory_json(&tp, ObjectKind::Table) {
            objects.extend(v);
        }
    }
    GroundingIndex::build(blocks, objects)
}

fn scan_jsonl_state(jsonl_path: &Path) -> Result<(HashMap<String, Value>, usize, bool), String> {
    let bytes = match fs::read(jsonl_path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok((HashMap::new(), 0, false));
        }
        Err(e) => {
            return Err(format!("Failed to read annotations.jsonl (refusing overwrite): {e}"));
        }
    };
    let mut has_corrupt = false;
    let raw = match std::str::from_utf8(&bytes) {
        Ok(s) => std::borrow::Cow::Borrowed(s),
        Err(_) => {
            has_corrupt = true;
            String::from_utf8_lossy(&bytes)
        }
    };
    let mut state: HashMap<String, Value> = HashMap::new();
    let mut total_lines = 0usize;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        total_lines += 1;
        let Ok(ev) = serde_json::from_str::<Value>(trimmed) else {
            has_corrupt = true;
            continue;
        };
        if !ev.is_object() {
            has_corrupt = true;
            continue;
        }
        let op = ev.get("op").and_then(Value::as_str).unwrap_or("add");
        let Some(ann_id) = ev
            .get("ann_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        match op {
            "add" => {
                let mut rec = ev.get("record").cloned().unwrap_or_else(|| ev.clone());
                if let Some(obj) = rec.as_object_mut() {
                    obj.remove("op");
                }
                state.insert(ann_id, rec);
            }
            "update" => {
                if let Some(existing) = state.get_mut(&ann_id) {
                    if let (Some(target), Some(patch)) = (
                        existing.as_object_mut(),
                        ev.get("patch").and_then(Value::as_object),
                    ) {
                        for (k, v) in patch {
                            target.insert(k.clone(), v.clone());
                        }
                        if let Some(ua) = ev.get("updated_at") {
                            target.insert("updated_at".to_string(), ua.clone());
                        }
                    }
                }
            }
            "delete" => {
                state.remove(&ann_id);
            }
            _ => {}
        }
    }
    Ok((state, total_lines, has_corrupt))
}

fn format_compacted_jsonl(state: &HashMap<String, Value>) -> String {
    let mut ordered: Vec<&Value> = state
        .values()
        .filter(|r| {
            r.get("ann_id")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
        })
        .collect();
    ordered.sort_by(|a, b| {
        let ca = a.get("created_at").and_then(Value::as_str).unwrap_or("");
        let cb = b.get("created_at").and_then(Value::as_str).unwrap_or("");
        let ia = a.get("ann_id").and_then(Value::as_str).unwrap_or("");
        let ib = b.get("ann_id").and_then(Value::as_str).unwrap_or("");
        ca.cmp(cb).then_with(|| ia.cmp(ib))
    });
    let mut payload = String::new();
    for rec in ordered {
        if let Some(ann_id) = rec.get("ann_id").and_then(Value::as_str) {
            let line = json!({ "op": "add", "ann_id": ann_id, "record": rec });
            if let Ok(s) = serde_json::to_string(&line) {
                payload.push_str(&s);
                payload.push('\n');
            }
        }
    }
    payload
}

fn write_jsonl_events_atomic(
    jsonl_path: &Path,
    events: &[Value],
    compact_state: Option<&HashMap<String, Value>>,
    prior_lines: usize,
    has_corrupt: bool,
) -> Result<(), String> {
    if let Some(parent) = jsonl_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create workspace dir: {e}"))?;
    }
    if let Some(state) = compact_state {
        let total = prior_lines + events.len();
        if !has_corrupt && total >= COMPACT_MIN_LINES && total > 2 * state.len() {
            let payload = format_compacted_jsonl(state);
            return atomic_write_bytes(jsonl_path, payload.as_bytes())
                .map_err(|e| format!("Failed to compact annotations.jsonl: {e}"));
        }
    }
    let mut content = match fs::read(jsonl_path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => {
            return Err(format!(
                "Failed to read existing annotations.jsonl (refusing overwrite): {e}"
            ));
        }
    };
    if !content.is_empty() && !content.ends_with(b"\n") && !content.ends_with(b"\r") {
        content.push(b'\n');
    }
    for ev in events {
        let s = serde_json::to_string(ev).map_err(|e| format!("Failed to encode event: {e}"))?;
        content.extend_from_slice(s.as_bytes());
        content.push(b'\n');
    }
    atomic_write_bytes(jsonl_path, &content)
        .map_err(|e| format!("Failed to write annotations.jsonl: {e}"))
}

fn sync_sqlite_batch(
    engine: &Path,
    created: &[Value],
    delete_ids: &[String],
) -> Result<(), String> {
    if created.is_empty() && delete_ids.is_empty() {
        return Ok(());
    }
    let db_path = engine.join("indexes").join("paperforge.db");
    if !db_path.is_file() {
        return Ok(());
    }
    let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
    let mut last_err = String::new();
    let mut guard_opt = None;
    for attempt in 0..2 {
        match acquire_advisory_lock(&lock_path, SQLITE_LOCK_TIMEOUT_MS) {
            Ok(g) => {
                guard_opt = Some(g);
                break;
            }
            Err(e) => {
                last_err = format!("paperforge.db.write.lock timed out: {e}");
                if attempt == 0 {
                    std::thread::sleep(Duration::from_millis(80));
                }
            }
        }
    }
    let Some(_guard) = guard_opt else {
        return Err(last_err);
    };
    let conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Failed to open paperforge.db for batch annotation sync: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_millis(2500));
    if !table_exists(&conn, "paper_annotations") {
        return Ok(());
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("Failed to begin batch annotation sync tx: {e}"))?;
    for did in delete_ids {
        tx.execute("DELETE FROM paper_annotations WHERE ann_id = ?1", [did])
            .map_err(|e| format!("Failed to delete paper_annotations row: {e}"))?;
    }
    for rec in created {
        let paper_id = rec.get("paper_id").and_then(Value::as_str).unwrap_or("");
        let has_paper = tx
            .query_row(
                "SELECT 1 FROM papers WHERE zotero_key = ?1 LIMIT 1",
                [paper_id],
                |_| Ok(()),
            )
            .is_ok();
        if !has_paper {
            continue;
        }
        let rects_json = serde_json::to_string(rec.get("rects").unwrap_or(&json!([])))
            .unwrap_or_else(|_| "[]".to_string());
        let tags_json = serde_json::to_string(rec.get("tags").unwrap_or(&json!([])))
            .unwrap_or_else(|_| "[]".to_string());
        let style_json = serde_json::to_string(rec.get("style").unwrap_or(&json!({})))
            .unwrap_or_else(|_| "{}".to_string());
        tx.execute(
            "INSERT OR REPLACE INTO paper_annotations (
                ann_id, paper_id, page, kind, color, intent, author, lens,
                grounding_tier, exact_text, comment, section_path, block_id,
                figure_id, rects_json, crop_asset_rel, embed_wikilink,
                tags_json, style_json, pdf_sha256, created_at, updated_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22)",
            params![
                rec.get("ann_id").and_then(Value::as_str).unwrap_or(""),
                paper_id,
                rec.get("page").and_then(Value::as_i64).unwrap_or(1),
                rec.get("kind").and_then(Value::as_str).unwrap_or("highlight"),
                rec.get("color").and_then(Value::as_str).unwrap_or("purple"),
                rec.get("intent").and_then(Value::as_str).unwrap_or("evidence"),
                rec.get("author").and_then(Value::as_str).unwrap_or("agent"),
                rec.get("lens").and_then(Value::as_str).unwrap_or(""),
                rec.get("grounding_tier").and_then(Value::as_str).unwrap_or("margin_fallback"),
                rec.get("exact_text").and_then(Value::as_str).unwrap_or(""),
                rec.get("comment").and_then(Value::as_str).unwrap_or(""),
                rec.get("section_path").and_then(Value::as_str).unwrap_or(""),
                rec.get("block_id").and_then(Value::as_str).unwrap_or(""),
                rec.get("figure_id").and_then(Value::as_str).unwrap_or(""),
                rects_json,
                rec.get("crop_asset_rel").and_then(Value::as_str).unwrap_or(""),
                rec.get("embed_wikilink").and_then(Value::as_str).unwrap_or(""),
                tags_json,
                style_json,
                rec.get("pdf_sha256").and_then(Value::as_str).unwrap_or(""),
                rec.get("created_at").and_then(Value::as_str).unwrap_or(""),
                rec.get("updated_at").and_then(Value::as_str).unwrap_or(""),
            ],
        )
        .map_err(|e| format!("Failed to upsert paper_annotations row: {e}"))?;
    }
    tx.commit()
        .map_err(|e| format!("Failed to commit batch annotation sync tx: {e}"))?;
    Ok(())
}

fn build_margin_fallback_result(page_hint: Option<u32>, quote: &str, section_hint: &str) -> (u32, String, Vec<[f64; 4]>, String, String, String, String) {
    let page = page_hint.unwrap_or(1).max(1);
    let rects = vec![[0.02, 0.08, 0.06, 0.16]];
    (
        page,
        "margin".to_string(),
        rects,
        "margin_fallback".to_string(),
        "margin_fallback".to_string(),
        quote.to_string(),
        section_hint.to_string(),
    )
}

/// Core batch implementation with full options (used by both the public helper and CLI).
pub fn apply_agent_annotations_batch_with_options(
    vault: &Path,
    paper_key: &str,
    annotations: &[Value],
    opts: &BatchApplyOptions,
) -> Result<Value, String> {
    if annotations.is_empty() {
        return Err("annotations must be a non-empty array".to_string());
    }
    let ctx = resolve_paper_batch_context(vault, paper_key)?;
    let default_lens = {
        let l = opts.lens.trim().to_ascii_lowercase();
        if l.is_empty() {
            "skeleton".to_string()
        } else {
            l
        }
    };
    let effective_max = opts.max_items.clamp(1, 25);
    let batch_id = opts
        .batch_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| short_hex_id("batch_", 4, paper_key));

    let jsonl_path = ctx.ws_dir.join("annotations.jsonl");
    let lock_path = PathBuf::from(format!("{}.lock", jsonl_path.to_string_lossy()));
    let _write_lock = if !opts.dry_run {
        if let Some(parent) = jsonl_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create workspace dir: {e}"))?;
        }
        Some(
            acquire_advisory_lock(&lock_path, JSONL_LOCK_TIMEOUT_MS)
                .map_err(|e| format!("Failed to acquire annotations lock: {e}"))?,
        )
    } else {
        None
    };
    let (existing_map, locked_prior_lines, locked_has_corrupt) = scan_jsonl_state(&jsonl_path)?;
    let mut active: Vec<Value> = existing_map
        .values()
        .cloned()
        .filter(|ex| {
            !(opts.replace_lens
                && ex.get("author").and_then(Value::as_str) == Some("agent")
                && (default_lens.is_empty()
                    || ex.get("lens").and_then(Value::as_str).unwrap_or("") == default_lens))
        })
        .collect();

    let grounding = load_grounding_index(&ctx.ocr_dir);
    let pdf_opt = resolve_pdf_for_key(&ctx.vault_root, &ctx.paths, paper_key, &ctx.pdf_locator)
        .ok()
        .flatten()
        .map(|(p, _, _, _)| p);

    let mut staged: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut rejected: Vec<Value> = Vec::new();
    let mut grounding_summary: Map<String, Value> = Map::new();
    let mut verified_count = 0usize;
    let mut margin_fallback_count = 0usize;

    for (idx, entry) in annotations.iter().enumerate() {
        let Some(obj) = entry.as_object() else {
            rejected.push(json!({ "index": idx, "reason": "invalid_item", "detail": "item must be an object" }));
            continue;
        };
        if staged.len() >= effective_max {
            rejected.push(json!({
                "index": idx,
                "reason": "batch_limit_exceeded",
                "detail": format!("Exceeded batch cap ({effective_max})"),
            }));
            continue;
        }

        let quote = obj
            .get("quote")
            .or_else(|| obj.get("exact_text"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let figure_id = obj
            .get("figure_id")
            .or_else(|| obj.get("table_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let anchor_id = obj
            .get("anchor_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let comment = obj
            .get("comment")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let requested_kind = obj
            .get("kind")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let visual_placement = obj
            .get("visual_placement")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let item_lens = obj
            .get("lens")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default_lens.clone());
        let color = obj
            .get("color")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| lens_default_color(&item_lens).to_string());
        if !VALID_COLORS.contains(&color.as_str()) {
            rejected.push(json!({
                "index": idx,
                "reason": "invalid_color",
                "detail": format!("Unsupported color '{color}'"),
            }));
            continue;
        }

        let page_hint: Option<u32> = match obj.get("page_hint").or_else(|| obj.get("page")) {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if s.trim().is_empty() => None,
            Some(Value::Number(n)) => match n.as_u64() {
                Some(p) if p >= 1 => Some(p as u32),
                _ => {
                    rejected.push(json!({ "index": idx, "reason": "invalid_page_hint", "detail": "page_hint must be >= 1" }));
                    continue;
                }
            },
            Some(Value::String(s)) => match s.trim().parse::<u32>() {
                Ok(p) if p >= 1 => Some(p),
                _ => {
                    rejected.push(json!({ "index": idx, "reason": "invalid_page_hint", "detail": "page_hint must be an integer >= 1" }));
                    continue;
                }
            },
            _ => {
                rejected.push(json!({ "index": idx, "reason": "invalid_page_hint", "detail": "page_hint must be an integer >= 1" }));
                continue;
            }
        };

        let section_hint = obj
            .get("section_hint")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let tags: Vec<Value> = match obj.get("tags") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::String(s)) if s.trim().is_empty() => Vec::new(),
            Some(Value::String(s)) => vec![Value::String(s.trim().to_string())],
            Some(Value::Array(arr)) => arr
                .iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(|s| Value::String(s.to_string()))
                .collect(),
            _ => {
                rejected.push(json!({ "index": idx, "reason": "invalid_tags", "detail": "tags must be a list of strings" }));
                continue;
            }
        };

        let raw_visual_rect = obj.get("visual_rect").and_then(|v| {
            let a = v.as_array()?;
            if a.len() != 4 {
                return None;
            }
            Some(clamp_norm_rect([
                a[0].as_f64()?,
                a[1].as_f64()?,
                a[2].as_f64()?,
                a[3].as_f64()?,
            ]))
        });

        let is_pure_visual = (requested_kind == "visual" || visual_placement == "inline")
            && quote.is_empty()
            && figure_id.is_empty()
            && anchor_id.is_empty();

        if quote.is_empty() && figure_id.is_empty() && anchor_id.is_empty() && !is_pure_visual {
            rejected.push(json!({
                "index": idx,
                "reason": "missing_target",
                "detail": "Provide quote, anchor_id, figure_id, or visual_placement='inline' with page_hint",
            }));
            continue;
        }
        if comment.chars().count() < opts.min_comment_chars {
            rejected.push(json!({
                "index": idx,
                "reason": "comment_too_short",
                "detail": format!("Comment must be at least {} characters", opts.min_comment_chars),
            }));
            continue;
        }
        if !quote.is_empty() && is_paraphrase_comment(quote, comment) {
            rejected.push(json!({
                "index": idx,
                "reason": "comment_paraphrases_quote",
                "detail": "Comment appears to paraphrase the quote instead of adding analytical insight",
            }));
            continue;
        }

        let (g_page, mut g_kind, g_rects, g_status_s, g_tier, g_text, g_section, g_fig, g_anchor) =
            if is_pure_visual {
                let Some(p) = page_hint else {
                    rejected.push(json!({
                        "index": idx,
                        "reason": "invalid_page_hint",
                        "detail": "Inline visual card requires a valid page_hint >= 1",
                    }));
                    continue;
                };
                let vr = raw_visual_rect.unwrap_or([0.54, 0.14, 0.96, 0.42]);
                (
                    p,
                    "visual".to_string(),
                    vec![vr],
                    "exact".to_string(),
                    "exact_visual".to_string(),
                    String::new(),
                    section_hint.to_string(),
                    figure_id.to_string(),
                    anchor_id.to_string(),
                )
            } else {
                let mut req = GroundRequest {
                    quote: quote.to_string(),
                    figure_id: figure_id.to_string(),
                    anchor_id: anchor_id.to_string(),
                    page_hint,
                    section_hint: section_hint.to_string(),
                    strict_verify: opts.strict || opts.dry_run,
                };
                if req.page_hint.is_none() && !quote.is_empty() {
                    req.page_hint = None;
                }
                match grounding.ground(&req) {
                    Ok(gr) => {
                        match gr.status {
                            GroundStatus::Exact => {
                                let rects: Vec<[f64; 4]> = gr
                                    .rects
                                    .into_iter()
                                    .map(clamp_norm_rect)
                                    .collect();
                                if rects.is_empty() {
                                    let (p, k, rs, st, tr, mt, sec) =
                                        build_margin_fallback_result(Some(gr.page), quote, section_hint);
                                    (p, k, rs, st, tr, mt, sec, figure_id.to_string(), anchor_id.to_string())
                                } else {
                                    (
                                        gr.page.max(1),
                                        gr.kind,
                                        rects,
                                        "exact".to_string(),
                                        gr.grounding_tier,
                                        if gr.matched_text.is_empty() {
                                            quote.to_string()
                                        } else {
                                            gr.matched_text
                                        },
                                        if gr.section_path.is_empty() {
                                            section_hint.to_string()
                                        } else {
                                            gr.section_path
                                        },
                                        if gr.figure_id.is_empty() {
                                            figure_id.to_string()
                                        } else {
                                            gr.figure_id
                                        },
                                        if gr.anchor_id.is_empty() {
                                            anchor_id.to_string()
                                        } else {
                                            gr.anchor_id
                                        },
                                    )
                                }
                            }
                            GroundStatus::MarginFallback => {
                                if opts.strict {
                                    rejected.push(json!({
                                        "index": idx,
                                        "reason": "unmatched",
                                        "detail": gr.detail.unwrap_or_else(|| "Exact match required in strict mode".to_string()),
                                        "candidates": gr.candidates,
                                    }));
                                    continue;
                                }
                                let rects: Vec<[f64; 4]> = if gr.rects.is_empty() {
                                    vec![[0.02, 0.08, 0.06, 0.16]]
                                } else {
                                    gr.rects.into_iter().map(clamp_norm_rect).collect()
                                };
                                (
                                    if gr.page >= 1 {
                                        gr.page
                                    } else {
                                        page_hint.unwrap_or(1).max(1)
                                    },
                                    "margin".to_string(),
                                    rects,
                                    "margin_fallback".to_string(),
                                    "margin_fallback".to_string(),
                                    quote.to_string(),
                                    if gr.section_path.is_empty() {
                                        section_hint.to_string()
                                    } else {
                                        gr.section_path
                                    },
                                    figure_id.to_string(),
                                    anchor_id.to_string(),
                                )
                            }
                            GroundStatus::Ambiguous | GroundStatus::Unmatched => {
                                if opts.strict {
                                    rejected.push(json!({
                                        "index": idx,
                                        "reason": gr.status.as_str(),
                                        "detail": gr.detail.unwrap_or_else(|| gr.status.as_str().to_string()),
                                        "candidates": gr.candidates,
                                    }));
                                    continue;
                                }
                                let (p, k, rs, st, tr, mt, sec) =
                                    build_margin_fallback_result(page_hint, quote, section_hint);
                                (p, k, rs, st, tr, mt, sec, figure_id.to_string(), anchor_id.to_string())
                            }
                        }
                    }
                    Err(e) => {
                        if opts.strict {
                            rejected.push(json!({
                                "index": idx,
                                "reason": "grounding_failed",
                                "detail": e.to_string(),
                            }));
                            continue;
                        }
                        let (p, k, rs, st, tr, mt, sec) =
                            build_margin_fallback_result(page_hint, quote, section_hint);
                        (p, k, rs, st, tr, mt, sec, figure_id.to_string(), anchor_id.to_string())
                    }
                }
            };

        if !requested_kind.is_empty() && VALID_KINDS.contains(&requested_kind.as_str()) {
            g_kind = requested_kind;
        }
        if !VALID_KINDS.contains(&g_kind.as_str()) {
            g_kind = "margin".to_string();
        }

        // Deduplicate against active annotations and previously staged items in this batch.
        let norm_g_text = norm_for_dedup(&g_text);
        let mut dup_reason: Option<&str> = None;
        let mut existing_ann_id = String::new();
        if g_kind != "visual" {
            for ex in &active {
                if ex.get("page").and_then(Value::as_u64).unwrap_or(0) as u32 != g_page {
                    continue;
                }
                if !g_fig.is_empty()
                    && ex.get("author").and_then(Value::as_str) == Some("agent")
                    && ex.get("figure_id").and_then(Value::as_str).unwrap_or("").trim() == g_fig
                {
                    dup_reason = Some("duplicate_figure");
                    existing_ann_id = ex.get("ann_id").and_then(Value::as_str).unwrap_or("").to_string();
                    break;
                }
                let ex_text = norm_for_dedup(ex.get("exact_text").and_then(Value::as_str).unwrap_or(""));
                if !norm_g_text.is_empty() && !ex_text.is_empty() && norm_g_text == ex_text {
                    dup_reason = Some("duplicate_target");
                    existing_ann_id = ex.get("ann_id").and_then(Value::as_str).unwrap_or("").to_string();
                    break;
                }
                let ex_rects = extract_rects_array(ex.get("rects"));
                if !g_rects.is_empty() && !ex_rects.is_empty() {
                    let hit = g_rects
                        .iter()
                        .any(|r1| ex_rects.iter().any(|r2| rect_iou(*r1, *r2) >= 0.60));
                    if hit {
                        dup_reason = Some("duplicate_target");
                        existing_ann_id = ex.get("ann_id").and_then(Value::as_str).unwrap_or("").to_string();
                        break;
                    }
                }
            }
        }
        if let Some(reason) = dup_reason {
            skipped.push(json!({
                "index": idx,
                "reason": reason,
                "existing_ann_id": existing_ann_id,
            }));
            continue;
        }

        let mut style = Map::new();
        style.insert("verification_status".to_string(), Value::String(g_status_s.clone()));
        if matches!(visual_placement.as_str(), "card" | "inline") {
            style.insert("visual_placement".to_string(), Value::String(visual_placement));
        }
        if let Some(vr) = raw_visual_rect {
            style.insert("visual_rect".to_string(), json!(vr));
        }

        let rects_json_val: Vec<Value> = g_rects.iter().map(|r| json!(r)).collect();
        let tier_count = grounding_summary
            .get(&g_tier)
            .and_then(Value::as_u64)
            .unwrap_or(0)
            + 1;
        grounding_summary.insert(g_tier.clone(), json!(tier_count));
        if g_status_s == "exact" {
            verified_count += 1;
        } else {
            margin_fallback_count += 1;
        }

        let staged_item = json!({
            "index": idx,
            "status": g_status_s,
            "page": g_page,
            "rects": rects_json_val,
            "kind": g_kind,
            "color": color,
            "intent": lens_to_intent(&item_lens),
            "author": "agent",
            "lens": item_lens,
            "grounding_tier": g_tier,
            "exact_text": g_text,
            "matched_text": g_text,
            "anchor_id": g_anchor,
            "comment": comment,
            "tags": tags,
            "style": style,
            "section_path": g_section,
            "block_id": g_anchor,
            "figure_id": g_fig,
            "batch_id": batch_id,
        });
        active.push(json!({
            "ann_id": format!("_staged_{idx}"),
            "page": g_page,
            "rects": rects_json_val,
            "author": "agent",
            "figure_id": g_fig,
            "exact_text": g_text,
        }));
        staged.push(staged_item);
    }

    if opts.dry_run {
        return Ok(json!({
            "dry_run": true,
            "paper_key": paper_key,
            "paper_id": paper_key,
            "batch_id": batch_id,
            "lens": default_lens,
            "verified_count": verified_count,
            "margin_fallback_count": margin_fallback_count,
            "skipped_count": skipped.len(),
            "rejected_count": rejected.len(),
            "grounding_summary": grounding_summary,
            "staged": staged,
            "skipped": skipped,
            "rejected": rejected,
        }));
    }

    let mut created: Vec<Value> = Vec::new();
    let mut replaced_count = 0usize;
    let mut sqlite_warn: Option<String> = None;

    if !staged.is_empty() {
        fs::create_dir_all(&ctx.ws_dir)
            .map_err(|e| format!("Failed to create workspace dir: {e}"))?;
        let pdf_sha = pdf_opt
            .as_ref()
            .filter(|p| p.is_file())
            .map(|p| sha256_file_hex(p))
            .unwrap_or_default();
        let now = utcnow_iso_micros();

        for spec in &staged {
            let page = spec.get("page").and_then(Value::as_u64).unwrap_or(1) as u32;
            let kind = spec.get("kind").and_then(Value::as_str).unwrap_or("margin");
            let ann_id = short_hex_id(
                "ann_",
                6,
                &format!(
                    "{paper_key}:{page}:{}",
                    spec.get("exact_text").and_then(Value::as_str).unwrap_or("")
                ),
            );
            let mut crop_asset_rel = String::new();
            let mut embed_wikilink = String::new();
            if kind == "area" {
                if let Some(ref pdf_abs) = pdf_opt {
                    if let Some(first_rect) = extract_rects_array(spec.get("rects")).first().copied()
                    {
                        let assets_dir = ctx.ws_dir.join("assets");
                        let img_name = format!("{paper_key}_{}.jpg", &ann_id[..ann_id.len().min(12)]);
                        let img_path = assets_dir.join(&img_name);
                        if crop_area_jpeg_native(pdf_abs, page, first_rect, &img_path).is_ok() {
                            if let Ok(rel) = img_path.strip_prefix(&ctx.vault_root) {
                                crop_asset_rel = rel.to_string_lossy().replace('\\', "/");
                                embed_wikilink = format!("![[{img_name}]]");
                            }
                        }
                    }
                }
            }

            let record = json!({
                "ann_id": ann_id,
                "paper_id": paper_key,
                "page": page,
                "kind": kind,
                "color": spec.get("color").cloned().unwrap_or(json!("purple")),
                "intent": spec.get("intent").cloned().unwrap_or(json!("evidence")),
                "author": "agent",
                "lens": spec.get("lens").cloned().unwrap_or(json!(default_lens)),
                "grounding_tier": spec.get("grounding_tier").cloned().unwrap_or(json!("margin_fallback")),
                "exact_text": spec.get("exact_text").cloned().unwrap_or(json!("")),
                "comment": spec.get("comment").cloned().unwrap_or(json!("")),
                "tags": spec.get("tags").cloned().unwrap_or(json!([])),
                "rects": spec.get("rects").cloned().unwrap_or(json!([])),
                "style": spec.get("style").cloned().unwrap_or(json!({})),
                "section_path": spec.get("section_path").cloned().unwrap_or(json!("")),
                "block_id": spec.get("block_id").cloned().unwrap_or(json!("")),
                "figure_id": spec.get("figure_id").cloned().unwrap_or(json!("")),
                "crop_asset_rel": crop_asset_rel,
                "embed_wikilink": embed_wikilink,
                "pdf_sha256": pdf_sha,
                "created_at": now,
                "updated_at": now,
                "batch_id": batch_id,
            });
            created.push(record);
        }

        let mut state = existing_map.clone();
        let prior_lines = locked_prior_lines;
        let has_corrupt = locked_has_corrupt;
        let mut events: Vec<Value> = Vec::new();
        let mut delete_ids: Vec<String> = Vec::new();

        if opts.replace_lens {
            let targets: Vec<String> = state
                .iter()
                .filter(|(_, rec)| {
                    rec.get("author").and_then(Value::as_str) == Some("agent")
                        && (default_lens.is_empty()
                            || rec.get("lens").and_then(Value::as_str).unwrap_or("") == default_lens)
                })
                .map(|(aid, _)| aid.clone())
                .collect();
            for aid in targets {
                events.push(json!({ "op": "delete", "ann_id": aid, "updated_at": now }));
                state.remove(&aid);
                delete_ids.push(aid);
            }
        }
        for rec in &created {
            let aid = rec.get("ann_id").and_then(Value::as_str).unwrap_or("");
            events.push(json!({ "op": "add", "ann_id": aid, "record": rec }));
            state.insert(aid.to_string(), rec.clone());
        }
        write_jsonl_events_atomic(&jsonl_path, &events, Some(&state), prior_lines, has_corrupt)?;
        drop(_write_lock);

        replaced_count = delete_ids.len();
        sqlite_warn = sync_sqlite_batch(&ctx.engine, &created, &delete_ids).err();
        let _ = bump_vault_state_seq(&ctx.vault_root, "annotations.agent_apply", &[paper_key]);

        let prov = if pdf_sha.is_empty() { "unknown" } else { "verified" };
        for rec in &mut created {
            if let Some(obj) = rec.as_object_mut() {
                obj.insert("provenance_status".to_string(), Value::String(prov.to_string()));
            }
        }
    }

    let mut out = json!({
        "paper_key": paper_key,
        "paper_id": paper_key,
        "batch_id": batch_id,
        "lens": default_lens,
        "replaced_count": replaced_count,
        "created_count": created.len(),
        "verified_count": verified_count,
        "margin_fallback_count": margin_fallback_count,
        "skipped_count": skipped.len(),
        "rejected_count": rejected.len(),
        "grounding_summary": grounding_summary,
        "annotations": created,
        "created": created,
        "skipped": skipped,
        "rejected": rejected,
    });
    if let (Some(w), Some(obj)) = (sqlite_warn, out.as_object_mut()) {
        obj.insert("sqlite_sync_warning".to_string(), Value::String(w));
    }
    Ok(out)
}

/// Public batch entry point matching the Wave 2 Track B contract.
pub fn apply_agent_annotations_batch(
    vault: &Path,
    paper_key: &str,
    lens: &str,
    annotations: &[Value],
    replace_lens: bool,
) -> Result<Value, String> {
    let opts = BatchApplyOptions {
        lens: lens.to_string(),
        replace_lens,
        ..BatchApplyOptions::default()
    };
    apply_agent_annotations_batch_with_options(vault, paper_key, annotations, &opts)
}

/// CLI handler for `paperforge annotations agent-apply ...`.
pub fn try_handle_annotations_agent_apply_cli(
    vault: &Path,
    argv: &[String],
    stdin_text: Option<&str>,
) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("annotations")
        || argv.get(1).map(String::as_str) != Some("agent-apply")
    {
        return None;
    }

    let mut opts = BatchApplyOptions::default();
    let mut input_arg: Option<String> = None;
    let mut paper_key: Option<String> = None;

    let mut i = 2usize;
    let mut after_dd = false;
    while i < argv.len() {
        let a = &argv[i];
        if !after_dd && a == "--" {
            after_dd = true;
            i += 1;
            continue;
        }
        if !after_dd {
            if a == "--replace-lens" {
                opts.replace_lens = true;
                i += 1;
                continue;
            }
            if a == "--dry-run" {
                opts.dry_run = true;
                i += 1;
                continue;
            }
            if a == "--strict" {
                opts.strict = true;
                i += 1;
                continue;
            }
            if a == "--json" {
                i += 1;
                continue;
            }
            if a == "--input" {
                input_arg = argv.get(i + 1).cloned();
                i += 2;
                continue;
            }
            if let Some(rest) = a.strip_prefix("--input=") {
                input_arg = Some(rest.to_string());
                i += 1;
                continue;
            }
            if a == "--lens" {
                if let Some(v) = argv.get(i + 1) {
                    opts.lens = v.clone();
                }
                i += 2;
                continue;
            }
            if let Some(rest) = a.strip_prefix("--lens=") {
                opts.lens = rest.to_string();
                i += 1;
                continue;
            }
            if a == "--max-items" {
                if let Some(v) = argv.get(i + 1) {
                    opts.max_items = v.trim().parse::<usize>().unwrap_or(15);
                }
                i += 2;
                continue;
            }
            if let Some(rest) = a.strip_prefix("--max-items=") {
                opts.max_items = rest.trim().parse::<usize>().unwrap_or(15);
                i += 1;
                continue;
            }
            if a == "--batch-id" {
                opts.batch_id = argv.get(i + 1).cloned();
                i += 2;
                continue;
            }
            if a == "--vault" || a == "--vault-path" {
                i += 2;
                continue;
            }
            if a.starts_with('-') {
                i += 1;
                continue;
            }
        }
        if paper_key.is_none() {
            paper_key = Some(a.clone());
        }
        i += 1;
    }

    let Some(key) = paper_key.filter(|s| !s.trim().is_empty()) else {
        let out = pf_err("annotations", "VALIDATION_ERROR", "paper_key is required", json!({}), &[]);
        return Some((1, format!("{out}\n"), String::new()));
    };

    let raw_json = match input_arg.as_deref() {
        Some("-") | None => stdin_text.unwrap_or("").to_string(),
        Some(path_s) => match fs::read_to_string(path_s) {
            Ok(s) => s,
            Err(e) => {
                let out = pf_err(
                    "annotations",
                    "PATH_NOT_FOUND",
                    &format!("Failed to read --input file '{path_s}': {e}"),
                    json!({}),
                    &[],
                );
                return Some((1, format!("{out}\n"), String::new()));
            }
        },
    };
    let parsed: Value = match serde_json::from_str(raw_json.trim()) {
        Ok(v) => v,
        Err(e) => {
            let out = pf_err(
                "annotations",
                "VALIDATION_ERROR",
                &format!("Invalid JSON payload for agent-apply: {e}"),
                json!({}),
                &[],
            );
            return Some((1, format!("{out}\n"), String::new()));
        }
    };

    let items: Vec<Value> = match &parsed {
        Value::Array(arr) => arr.clone(),
        Value::Object(obj) => {
            if let Some(l) = obj.get("lens").and_then(Value::as_str) {
                if !l.trim().is_empty() && opts.lens == "skeleton" {
                    opts.lens = l.trim().to_string();
                }
            }
            if let Some(rl) = obj.get("replace_lens").and_then(Value::as_bool) {
                opts.replace_lens = opts.replace_lens || rl;
            }
            if let Some(dr) = obj.get("dry_run").and_then(Value::as_bool) {
                opts.dry_run = opts.dry_run || dr;
            }
            if let Some(st) = obj.get("strict").and_then(Value::as_bool) {
                opts.strict = opts.strict || st;
            }
            obj.get("items")
                .or_else(|| obj.get("annotations"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        }
        _ => Vec::new(),
    };

    match apply_agent_annotations_batch_with_options(vault, &key, &items, &opts) {
        Ok(data) => {
            let out = pf_ok("annotations", data);
            Some((0, format!("{out}\n"), String::new()))
        }
        Err(e) => {
            let out = pf_err("annotations", "VALIDATION_ERROR", &e, json!({}), &[]);
            Some((1, format!("{out}\n"), String::new()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_apply_agent_annotations_batch_grounds_fallback_and_replaces_lens() {
        let tmp = std::env::temp_dir().join(format!(
            "pf_ann_batch_test_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let engine = tmp.join(".paperforge");
        let indexes = engine.join("indexes");
        let ws = tmp.join("Literature").join("Cardiology").join("KEYBATCH1");
        let ocr_derived = engine.join("ocr").join("KEYBATCH1").join("derived");
        fs::create_dir_all(&indexes).unwrap();
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&ocr_derived).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();

        let formal = json!({
            "items": [{
                "zotero_key": "KEYBATCH1",
                "title": "Sample Study",
                "paper_root": "Literature/Cardiology/KEYBATCH1",
                "pdf_path": ""
            }]
        });
        fs::write(
            indexes.join("formal-library.json"),
            serde_json::to_string_pretty(&formal).unwrap(),
        )
        .unwrap();

        let blk = json!({
            "block_id": "b1",
            "page": 2,
            "text": "Randomized trial demonstrated a significant reduction in major adverse cardiovascular events.",
            "bbox": [0.1, 0.2, 0.9, 0.28],
            "section_path": "Results > Primary Outcome"
        });
        fs::write(
            ocr_derived.join("blocks.structured.jsonl"),
            format!("{}\n", serde_json::to_string(&blk).unwrap()),
        )
        .unwrap();

        let batch = vec![
            json!({
                "quote": "significant reduction in major adverse cardiovascular events",
                "comment": "Primary endpoint effect size anchors the clinical efficacy claim.",
                "page_hint": 2
            }),
            json!({
                "quote": "Nonexistent sentence absent from OCR blocks",
                "comment": "Should gracefully fall back to a margin note on page 4.",
                "page_hint": 4
            }),
        ];

        let res = apply_agent_annotations_batch(&tmp, "KEYBATCH1", "skeleton", &batch, false)
            .expect("batch apply ok");
        assert_eq!(res["paper_key"], "KEYBATCH1");
        assert_eq!(res["lens"], "skeleton");
        assert_eq!(res["created_count"], 2);
        assert_eq!(res["verified_count"], 1);
        assert_eq!(res["margin_fallback_count"], 1);
        assert_eq!(res["annotations"].as_array().unwrap().len(), 2);

        // Verify JSONL persisted on disk
        let (state, lines, corrupt) = scan_jsonl_state(&ws.join("annotations.jsonl")).unwrap();
        assert!(!corrupt);
        assert_eq!(lines, 2);
        assert_eq!(state.len(), 2);

        // Re-apply with replace_lens = true -> old 2 replaced by 1 new
        let batch2 = vec![json!({
            "quote": "significant reduction in major adverse cardiovascular events",
            "comment": "Updated analytical lens note replacing the prior skeleton mark.",
            "page_hint": 2
        })];
        let res2 = apply_agent_annotations_batch(&tmp, "KEYBATCH1", "skeleton", &batch2, true)
            .expect("replace lens ok");
        assert_eq!(res2["replaced_count"], 2);
        assert_eq!(res2["created_count"], 1);

        let (state2, _, _) = scan_jsonl_state(&ws.join("annotations.jsonl")).unwrap();
        assert_eq!(state2.len(), 1);

        // CLI wrapper check (dry-run replacing the active skeleton lens)
        let argv = vec![
            "annotations".to_string(),
            "agent-apply".to_string(),
            "--input".to_string(),
            "-".to_string(),
            "--lens".to_string(),
            "skeleton".to_string(),
            "--replace-lens".to_string(),
            "--dry-run".to_string(),
            "--json".to_string(),
            "--".to_string(),
            "KEYBATCH1".to_string(),
        ];
        let payload = json!({
            "items": [{
                "quote": "significant reduction in major adverse cardiovascular events",
                "comment": "Methods check: verify whether endpoint adjudication was blinded."
            }]
        })
        .to_string();
        let (rc, stdout, _stderr) =
            try_handle_annotations_agent_apply_cli(&tmp, &argv, Some(&payload)).expect("handled");
        assert_eq!(rc, 0, "stdout={stdout}");
        let parsed: Value = serde_json::from_str(stdout.trim()).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["dry_run"], true);
        assert_eq!(parsed["data"]["verified_count"], 1);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_agent_batch_preserves_non_visual_item_kinds() {
        let tmp = std::env::temp_dir().join(format!(
            "pf_ann_kinds_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let ocr_derived = tmp.join(".paperforge").join("ocr").join("KINDKEY1").join("derived");
        let ws = tmp.join("Literature").join("AI").join("KINDKEY1");
        let indexes = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&ocr_derived).unwrap();
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&indexes).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();
        fs::write(
            indexes.join("formal-library.json"),
            serde_json::to_string(&json!({
                "items": [{
                    "zotero_key": "KINDKEY1",
                    "paper_root": "Literature/AI/KINDKEY1"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        let blocks = [
            json!({
                "block_id": "b1",
                "page": 1,
                "role": "paragraph",
                "text": "First exact grounded claim about model calibration accuracy.",
                "bbox": [0.10, 0.10, 0.85, 0.16]
            }),
            json!({
                "block_id": "b2",
                "page": 1,
                "role": "paragraph",
                "text": "Second exact grounded claim about subgroup sensitivity analysis.",
                "bbox": [0.10, 0.25, 0.85, 0.31]
            }),
            json!({
                "block_id": "b3",
                "page": 1,
                "role": "paragraph",
                "text": "Third exact grounded claim about external cohort replication.",
                "bbox": [0.10, 0.40, 0.85, 0.46]
            }),
            json!({
                "block_id": "b4",
                "page": 1,
                "role": "paragraph",
                "text": "Fourth exact grounded claim about baseline covariate balance.",
                "bbox": [0.10, 0.55, 0.85, 0.61]
            }),
        ];
        let jsonl = blocks
            .iter()
            .map(|b| b.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(ocr_derived.join("blocks.structured.jsonl"), jsonl).unwrap();

        let batch = vec![
            json!({
                "quote": "First exact grounded claim about model calibration accuracy.",
                "kind": "underline",
                "comment": "Verify calibration slope and intercept on external validation set.",
                "page_hint": 1
            }),
            json!({
                "quote": "Second exact grounded claim about subgroup sensitivity analysis.",
                "kind": "area",
                "comment": "Check whether interaction p-values were adjusted for multiplicity.",
                "page_hint": 1
            }),
            json!({
                "quote": "Third exact grounded claim about external cohort replication.",
                "kind": "margin",
                "comment": "Assess temporal drift between derivation and replication cohorts.",
                "page_hint": 1
            }),
            json!({
                "quote": "Fourth exact grounded claim about baseline covariate balance.",
                "kind": "highlight",
                "comment": "Confirm standardized mean differences remain below 0.10 threshold.",
                "page_hint": 1
            }),
        ];
        let res = apply_agent_annotations_batch(&tmp, "KINDKEY1", "methods", &batch, false)
            .expect("batch apply ok");
        let anns = res["annotations"].as_array().unwrap();
        assert_eq!(anns.len(), 4);
        assert_eq!(anns[0]["kind"], "underline");
        assert_eq!(anns[1]["kind"], "area");
        assert_eq!(anns[2]["kind"], "margin");
        assert_eq!(anns[3]["kind"], "highlight");

        let _ = fs::remove_dir_all(&tmp);
    }
}
