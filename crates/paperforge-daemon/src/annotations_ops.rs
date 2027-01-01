//! Native Rust PDF annotations sidecar CRUD & diagnostic fulltext preview.
//!
//! 100% interoperable with `paperforge/services/annotations_service.py`:
//! - Same `<workspace>/annotations.jsonl` append-only event log format
//!   (`{"op":"add","ann_id":...,"record":...}`, `update`, `delete`)
//! - Same `ann_<12 hex>` ID format, field names, rect/style normalization,
//!   `provenance_status` (`verified` | `changed` | `unknown`), and validation sets
//! - Same `<workspace>/annotations.jsonl.lock` advisory lock + atomic writes
//!   (`atomic_write_bytes` / compaction when >=100 lines and >2x active)
//! - Same best-effort `paper_annotations` SQLite sync under bounded `paperforge.db.write.lock`
//! - Same `.state-seq.json` bump via `mcp::bump_vault_state_seq`
//! - Falls through (`None`) to Python for `promote`, `agent-mark`, `agent-apply`,
//!   and `add --kind area` when a PDF exists (requires PyMuPDF crop rendering).

use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_vault_paths, strip_verbatim_prefix};
use crate::mcp::{bump_vault_state_seq, format_unix_iso_utc};
use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use crate::query_ops::{
    canonical_inside_root, is_symlink_or_reparse, open_readonly_db, resolve_pdf_for_key,
    sha256_file_hex, table_columns, table_exists,
};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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
const VALID_INTENTS: &[&str] = &["evidence", "question", "method", "quote", "general"];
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
const COMPACT_MIN_LINES: usize = 100;
const SQLITE_LOCK_TIMEOUT_MS: u64 = 2000;
const JSONL_LOCK_TIMEOUT_MS: u64 = 10_000;

static ANN_ID_COUNTER: AtomicU64 = AtomicU64::new(1);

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

fn generate_ann_id(paper_key: &str, page: i64, rects_json: &str, exact_text: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = ANN_ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut hasher = Sha256::new();
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(seq.to_le_bytes());
    hasher.update(paper_key.as_bytes());
    hasher.update(page.to_le_bytes());
    hasher.update(rects_json.as_bytes());
    hasher.update(exact_text.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    hex.push_str("ann_");
    for b in &digest[..6] {
        use std::fmt::Write as _;
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

fn round_n(v: f64, decimals: i32) -> f64 {
    let factor = 10_f64.powi(decimals);
    (v * factor).round() / factor
}

fn normalize_rects(raw: &Value) -> Result<Vec<Value>, String> {
    let arr = raw
        .as_array()
        .ok_or_else(|| "rects must be a JSON array of [x0, y0, x1, y1] boxes".to_string())?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let coords = item
            .as_array()
            .ok_or_else(|| "Each rect must be [x0, y0, x1, y1]".to_string())?;
        if coords.len() != 4 {
            return Err("Each rect must be [x0, y0, x1, y1]".to_string());
        }
        let mut vals = [0.0_f64; 4];
        for (i, c) in coords.iter().enumerate() {
            let f = c
                .as_f64()
                .ok_or_else(|| "Each rect coordinate must be numeric".to_string())?;
            if !f.is_finite() {
                return Err("Each rect coordinate must be finite".to_string());
            }
            vals[i] = f.clamp(0.0, 1.0);
        }
        let (mut x0, mut y0, mut x1, mut y1) = (vals[0], vals[1], vals[2], vals[3]);
        if x1 < x0 {
            std::mem::swap(&mut x0, &mut x1);
        }
        if y1 < y0 {
            std::mem::swap(&mut y0, &mut y1);
        }
        out.push(json!([
            round_n(x0, 5),
            round_n(y0, 5),
            round_n(x1, 5),
            round_n(y1, 5),
        ]));
    }
    Ok(out)
}

fn normalize_style(raw: Option<&Value>) -> Result<Map<String, Value>, String> {
    let mut out = Map::new();
    let Some(val) = raw else {
        return Ok(out);
    };
    if val.is_null() {
        return Ok(out);
    }
    let obj = val
        .as_object()
        .ok_or_else(|| "style must be a JSON object".to_string())?;
    if let Some(st_v) = obj.get("shape_type").filter(|v| !v.is_null()) {
        let st = st_v
            .as_str()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !matches!(st.as_str(), "rect" | "ellipse" | "arrow" | "line") {
            return Err(format!("Unsupported shape_type '{st}'"));
        }
        out.insert("shape_type".to_string(), Value::String(st));
    }
    for color_key in ["stroke_color", "fill_color"] {
        if let Some(cv) = obj.get(color_key).filter(|v| !v.is_null()) {
            let s = match cv {
                Value::String(s) => s.trim().to_string(),
                other => other.to_string(),
            };
            out.insert(color_key.to_string(), Value::String(s));
        }
    }
    if let Some(sw) = obj.get("stroke_width").filter(|v| !v.is_null()) {
        let f = sw
            .as_f64()
            .ok_or_else(|| "style.stroke_width must be numeric".to_string())?;
        out.insert(
            "stroke_width".to_string(),
            json!(round_n(f.clamp(0.5, 16.0), 2)),
        );
    }
    if let Some(fs_v) = obj.get("font_size").filter(|v| !v.is_null()) {
        let f = fs_v
            .as_f64()
            .ok_or_else(|| "style.font_size must be numeric".to_string())?;
        out.insert(
            "font_size".to_string(),
            json!(f.round().clamp(8.0, 48.0) as i64),
        );
    }
    if let Some(op_v) = obj.get("opacity").filter(|v| !v.is_null()) {
        let f = op_v
            .as_f64()
            .ok_or_else(|| "style.opacity must be numeric".to_string())?;
        out.insert("opacity".to_string(), json!(round_n(f.clamp(0.05, 1.0), 3)));
    }
    if let Some(pts_v) = obj.get("points").filter(|v| !v.is_null()) {
        let pts_arr = pts_v
            .as_array()
            .ok_or_else(|| "style.points must be a list of [x, y] pairs".to_string())?;
        let mut norm_pts = Vec::with_capacity(pts_arr.len());
        for pt in pts_arr {
            let pair = pt
                .as_array()
                .ok_or_else(|| "Each point in style.points must be [x, y]".to_string())?;
            if pair.len() != 2 {
                return Err("Each point in style.points must be [x, y]".to_string());
            }
            let px = pair[0]
                .as_f64()
                .ok_or_else(|| "style.points coordinates must be numeric".to_string())?
                .clamp(0.0, 1.0);
            let py = pair[1]
                .as_f64()
                .ok_or_else(|| "style.points coordinates must be numeric".to_string())?
                .clamp(0.0, 1.0);
            norm_pts.push(json!([round_n(px, 5), round_n(py, 5)]));
        }
        out.insert("points".to_string(), Value::Array(norm_pts));
    }
    if let Some(al_v) = obj.get("anchor_lang").filter(|v| !v.is_null()) {
        if let Some(raw_al) = al_v.as_str() {
            let trimmed = raw_al.trim().to_ascii_lowercase();
            if !trimmed.is_empty()
                && trimmed.len() <= 16
                && trimmed
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                out.insert("anchor_lang".to_string(), Value::String(trimmed));
            }
        }
    }
    if let Some(ak_v) = obj.get("anchor_kind").filter(|v| !v.is_null()) {
        if let Some(raw_ak) = ak_v.as_str() {
            let trimmed = raw_ak.trim().to_ascii_lowercase();
            if matches!(trimmed.as_str(), "block_text" | "pdf_rect") {
                out.insert("anchor_kind".to_string(), Value::String(trimmed));
            }
        }
    }
    if let Some(bid_v) = obj.get("block_id").filter(|v| !v.is_null()) {
        if let Some(raw_bid) = bid_v.as_str() {
            let trimmed = raw_bid.trim();
            if !trimmed.is_empty()
                && trimmed.len() <= 128
                && trimmed.chars().all(|c| {
                    c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.')
                })
            {
                out.insert("block_id".to_string(), Value::String(trimmed.to_string()));
            }
        }
    }
    if let Some(la_v) = obj.get("linked_anchors").filter(|v| !v.is_null()) {
        let arr = la_v
            .as_array()
            .ok_or_else(|| "style.linked_anchors must be an array".to_string())?;
        let mut kept: Vec<Value> = Vec::with_capacity(arr.len().min(32));
        for item in arr.iter().take(32) {
            if item.is_object() || item.is_string() {
                kept.push(item.clone());
            }
        }
        out.insert("linked_anchors".to_string(), Value::Array(kept));
    }
    if let Some(vs_v) = obj.get("verification_status").filter(|v| !v.is_null()) {
        if let Some(raw_vs) = vs_v.as_str() {
            let trimmed = raw_vs.trim().to_ascii_lowercase();
            if !trimmed.is_empty()
                && trimmed.len() <= 32
                && trimmed
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
            {
                out.insert("verification_status".to_string(), Value::String(trimmed));
            }
        }
    }
    if let Some(vp_v) = obj.get("visual_placement").filter(|v| !v.is_null()) {
        if let Some(raw_vp) = vp_v.as_str() {
            let trimmed = raw_vp.trim().to_ascii_lowercase();
            if !trimmed.is_empty()
                && trimmed.len() <= 32
                && trimmed
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
            {
                out.insert("visual_placement".to_string(), Value::String(trimmed));
            }
        }
    }
    if let Some(vr_v) = obj.get("visual_rect").filter(|v| !v.is_null()) {
        if let Some(arr) = vr_v.as_array() {
            if arr.len() == 4 {
                let mut norm = Vec::with_capacity(4);
                let mut all_num = true;
                for n in arr {
                    if let Some(f) = n.as_f64() {
                        norm.push(json!(round_n(f.clamp(0.0, 1.0), 5)));
                    } else {
                        all_num = false;
                        break;
                    }
                }
                if all_num {
                    out.insert("visual_rect".to_string(), Value::Array(norm));
                }
            }
        } else if vr_v.is_object() {
            out.insert("visual_rect".to_string(), vr_v.clone());
        }
    }
    Ok(out)
}

fn err_code_resp(code: &str, msg: &str) -> (i32, String, String) {
    let out = pf_err("annotations", code, msg, json!({}), &[]);
    (1, format!("{out}\n"), String::new())
}

fn err_resp(msg: &str) -> (i32, String, String) {
    err_code_resp("VALIDATION_ERROR", msg)
}

fn ok_resp(data: Value) -> (i32, String, String) {
    let out = pf_ok("annotations", data);
    (0, format!("{out}\n"), String::new())
}

fn parse_flag_value(argv: &[String], start_idx: usize, flag: &str) -> Option<String> {
    let mut i = start_idx;
    while i < argv.len() {
        let a = &argv[i];
        if a == flag {
            return argv.get(i + 1).cloned();
        }
        if let Some(rest) = a.strip_prefix(&format!("{flag}=")) {
            return Some(rest.to_string());
        }
        i += 1;
    }
    None
}

fn parse_positional_args(argv: &[String], start_idx: usize) -> Vec<String> {
    let flags_with_val = [
        "--page",
        "--rects-json",
        "--kind",
        "--color",
        "--intent",
        "--exact-text",
        "--comment",
        "--tags-json",
        "--style-json",
        "--lens",
        "--max-chars",
        "--vault",
        "--vault-path",
    ];
    let mut pos = Vec::new();
    let mut i = start_idx;
    while i < argv.len() {
        let a = &argv[i];
        if flags_with_val.iter().any(|f| a == f) {
            i += 2;
            continue;
        }
        if a.starts_with('-') {
            i += 1;
            continue;
        }
        pos.push(a.clone());
        i += 1;
    }
    pos
}

struct PaperContext {
    vault_root: PathBuf,
    paths: Map<String, Value>,
    engine: PathBuf,
    ws_dir: PathBuf,
    pdf_locator: String,
}

fn validate_paper_key(paper_key: &str) -> Result<(), (&'static str, String)> {
    if paper_key.is_empty()
        || paper_key.contains('\0')
        || paper_key.contains('/')
        || paper_key.contains('\\')
        || paper_key == "."
        || paper_key == ".."
        || paper_key.contains("..")
    {
        return Err((
            "VALIDATION_ERROR",
            format!("Invalid paper key '{paper_key}'"),
        ));
    }
    Ok(())
}

fn resolve_paper_context(
    vault: &Path,
    paper_key: &str,
) -> Result<PaperContext, (&'static str, String)> {
    validate_paper_key(paper_key)?;
    let canon = fs::canonicalize(vault).map_err(|e| {
        (
            "VALIDATION_ERROR",
            format!("Invalid vault path {}: {e}", vault.display()),
        )
    })?;
    let vault_root = strip_verbatim_prefix(&canon);
    let cfg = load_canonical_config(&vault_root).map_err(|e| {
        (
            "CONFIG_ERROR",
            format!("Vault config error ({}): paperforge.json missing or invalid", e.code()),
        )
    })?;
    let paths = resolve_vault_paths(&vault_root, &cfg.doc);
    let engine = paths
        .get("paperforge")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .ok_or_else(|| {
            (
                "CONFIG_ERROR",
                "Could not resolve PaperForge engine directory from vault config".to_string(),
            )
        })?;

    let mut pdf_locator = String::new();
    let mut paper_root = String::new();
    let mut found_item = false;

    let db_path = engine.join("indexes").join("paperforge.db");
    if let Some(conn) = open_readonly_db(&db_path) {
        if table_exists(&conn, "papers") {
            let cols = table_columns(&conn, "papers");
            let has = |c: &str| cols.iter().any(|x| x == c);
            let col_or = |c: &str| -> String {
                if has(c) {
                    format!("COALESCE(CAST({c} AS TEXT), '')")
                } else {
                    "''".to_string()
                }
            };
            let sql = format!(
                "SELECT {}, {} FROM papers WHERE zotero_key = ?1 LIMIT 1",
                col_or("pdf_path"),
                col_or("paper_root"),
            );
            if let Ok((pp, pr)) = conn.query_row(&sql, [paper_key], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                found_item = true;
                if !pp.is_empty() {
                    pdf_locator = pp;
                }
                if !pr.is_empty() {
                    paper_root = pr;
                }
            }
        }
        if paper_root.is_empty() && table_exists(&conn, "workspace_registry") {
            if let Ok(ws_rel) = conn.query_row(
                "SELECT COALESCE(workspace_relpath,'') FROM workspace_registry WHERE zotero_key = ?1 LIMIT 1",
                [paper_key],
                |r| r.get::<_, String>(0),
            ) {
                if !ws_rel.is_empty() {
                    paper_root = ws_rel;
                    found_item = true;
                }
            }
        }
    }

    if pdf_locator.is_empty() || paper_root.is_empty() {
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
                        found_item = true;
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

    if !found_item || paper_root.is_empty() {
        return Err(("PAPER_NOT_FOUND", format!("Paper not found: {paper_key}")));
    }

    let ws_rel = paper_root.replace('\\', "/").trim_end_matches('/').to_string();
    if ws_rel.is_empty() || ws_rel.starts_with('/') {
        return Err((
            "VALIDATION_ERROR",
            format!("Invalid paper workspace path for '{paper_key}'"),
        ));
    }
    let mut ws_dir = vault_root.clone();
    let mut comp_count = 0usize;
    for comp in Path::new(&ws_rel).components() {
        match comp {
            std::path::Component::Normal(seg) => {
                comp_count += 1;
                ws_dir = ws_dir.join(seg);
                if ws_dir.exists() && is_symlink_or_reparse(&ws_dir) {
                    return Err((
                        "VALIDATION_ERROR",
                        format!("Paper workspace contains a symlink or reparse point for '{paper_key}'"),
                    ));
                }
            }
            _ => {
                return Err((
                    "VALIDATION_ERROR",
                    format!("Paper workspace escapes vault boundary for '{paper_key}'"),
                ));
            }
        }
    }
    if comp_count == 0 {
        return Err((
            "VALIDATION_ERROR",
            format!("Invalid paper workspace path for '{paper_key}'"),
        ));
    }
    if is_symlink_or_reparse(&ws_dir) {
        return Err((
            "VALIDATION_ERROR",
            format!("Paper workspace is a symlink or reparse point for '{paper_key}'"),
        ));
    }
    let mut anc: Option<&Path> = Some(ws_dir.as_path());
    let mut checked_ancestor = false;
    while let Some(p) = anc {
        if fs::symlink_metadata(p).is_ok() {
            if is_symlink_or_reparse(p) || canonical_inside_root(p, &vault_root).is_none() {
                return Err((
                    "VALIDATION_ERROR",
                    format!("Paper workspace escapes vault boundary for '{paper_key}'"),
                ));
            }
            checked_ancestor = true;
            break;
        }
        anc = p.parent();
    }
    if !checked_ancestor {
        return Err((
            "VALIDATION_ERROR",
            format!("Paper workspace escapes vault boundary for '{paper_key}'"),
        ));
    }

    Ok(PaperContext {
        vault_root,
        paths,
        engine,
        ws_dir,
        pdf_locator,
    })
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

/// Atomically append JSONL events to `jsonl_path` under caller's advisory lock.
/// When `compact_state` is provided and line bloat hits `>= 100` and `> 2 * active`,
/// writes a compacted snapshot atomically instead (only when `!has_corrupt`).
/// Fails closed on any non-NotFound read error to prevent wiping existing annotations.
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

fn attach_live_provenance(mut rec: Value, current_sha: &str) -> Value {
    let stored_sha = rec
        .get("pdf_sha256")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let prov = if current_sha.is_empty() || stored_sha.is_empty() {
        "unknown"
    } else if stored_sha == current_sha {
        "verified"
    } else {
        "changed"
    };
    if let Some(obj) = rec.as_object_mut() {
        obj.insert(
            "provenance_status".to_string(),
            Value::String(prov.to_string()),
        );
    }
    rec
}

fn sync_sqlite_annotation(
    engine: &Path,
    record: Option<&Value>,
    delete_ids: &[String],
) -> Result<(), String> {
    if record.is_none() && delete_ids.is_empty() {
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
    .map_err(|e| format!("Failed to open paperforge.db for annotation sync: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_millis(2500));
    if !table_exists(&conn, "paper_annotations") {
        return Ok(());
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("Failed to begin annotation sync tx: {e}"))?;
    for did in delete_ids {
        tx.execute("DELETE FROM paper_annotations WHERE ann_id = ?1", [did])
            .map_err(|e| format!("Failed to delete paper_annotations row: {e}"))?;
    }
    if let Some(rec) = record {
        let paper_id = rec.get("paper_id").and_then(Value::as_str).unwrap_or("");
        let has_paper = tx
            .query_row(
                "SELECT 1 FROM papers WHERE zotero_key = ?1 LIMIT 1",
                [paper_id],
                |_| Ok(()),
            )
            .is_ok();
        if has_paper {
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
                    rec.get("color").and_then(Value::as_str).unwrap_or("yellow"),
                    rec.get("intent").and_then(Value::as_str).unwrap_or("general"),
                    rec.get("author").and_then(Value::as_str).unwrap_or("user"),
                    rec.get("lens").and_then(Value::as_str).unwrap_or(""),
                    rec.get("grounding_tier").and_then(Value::as_str).unwrap_or("manual"),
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
    }
    tx.commit()
        .map_err(|e| format!("Failed to commit annotation sync tx: {e}"))?;
    Ok(())
}

fn tree_block_to_section_path(node: &Value, ancestors: &[String], out: &mut HashMap<String, String>) {
    let title = node
        .get("title")
        .or_else(|| node.get("section_title"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let mut trail = ancestors.to_vec();
    if !title.is_empty() {
        trail.push(title.to_string());
    }
    let path_str = trail.join(" > ");
    if !path_str.is_empty() {
        if let Some(arr) = node.get("own_block_ids").and_then(Value::as_array) {
            for bid in arr {
                if let Some(s) = bid.as_str() {
                    out.insert(s.to_string(), path_str.clone());
                } else if let Some(n) = bid.as_i64() {
                    out.insert(n.to_string(), path_str.clone());
                }
            }
        }
    }
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for ch in children {
            tree_block_to_section_path(ch, &trail, out);
        }
    }
    if !path_str.is_empty() {
        if let Some(arr) = node.get("subtree_block_ids").and_then(Value::as_array) {
            for bid in arr {
                let k = if let Some(s) = bid.as_str() {
                    s.to_string()
                } else if let Some(n) = bid.as_i64() {
                    n.to_string()
                } else {
                    continue;
                };
                out.entry(k).or_insert_with(|| path_str.clone());
            }
        }
    }
}

fn bbox_value_to_norm(bbox_val: Option<&Value>, pw: f64, ph: f64) -> Option<[f64; 4]> {
    let v = bbox_val?;
    let (x0, y0, x1, y1) = if let Some(arr) = v.as_array() {
        if arr.len() < 4 {
            return None;
        }
        (
            arr[0].as_f64()?,
            arr[1].as_f64()?,
            arr[2].as_f64()?,
            arr[3].as_f64()?,
        )
    } else if let Some(obj) = v.as_object() {
        (
            obj.get("x0")?.as_f64()?,
            obj.get("y0")?.as_f64()?,
            obj.get("x1")?.as_f64()?,
            obj.get("y1")?.as_f64()?,
        )
    } else {
        return None;
    };
    let max_c = x0.max(y0).max(x1).max(y1);
    if max_c <= 1.0 {
        return Some([x0, y0, x1, y1]);
    }
    if pw <= 0.0 || ph <= 0.0 {
        return None;
    }
    Some([x0 / pw, y0 / ph, x1 / pw, y1 / ph])
}

fn rect_iou_and_overlap(a: [f64; 4], b: [f64; 4]) -> (f64, f64) {
    let ix0 = a[0].max(b[0]);
    let iy0 = a[1].max(b[1]);
    let ix1 = a[2].min(b[2]);
    let iy1 = a[3].min(b[3]);
    if ix1 <= ix0 || iy1 <= iy0 {
        return (0.0, 0.0);
    }
    let inter = (ix1 - ix0) * (iy1 - iy0);
    let area_a = ((a[2] - a[0]) * (a[3] - a[1])).max(1e-9);
    let area_b = ((b[2] - b[0]) * (b[3] - b[1])).max(1e-9);
    let iou = inter / (area_a + area_b - inter).max(1e-9);
    let frac_a = inter / area_a;
    (iou, frac_a)
}

fn bind_ocr_structure(paths: &Map<String, Value>, paper_key: &str, page: i64, rects: &[Value]) -> (String, String, String) {
    let Some(first) = rects.first().and_then(Value::as_array) else {
        return (String::new(), String::new(), String::new());
    };
    if first.len() != 4 {
        return (String::new(), String::new(), String::new());
    }
    let target = [
        first[0].as_f64().unwrap_or(0.0),
        first[1].as_f64().unwrap_or(0.0),
        first[2].as_f64().unwrap_or(0.0),
        first[3].as_f64().unwrap_or(0.0),
    ];
    let Some(ocr_root) = paths.get("ocr").and_then(Value::as_str) else {
        return (String::new(), String::new(), String::new());
    };
    let ocr_dir = Path::new(ocr_root).join(paper_key);
    if !ocr_dir.is_dir() {
        return (String::new(), String::new(), String::new());
    }

    let mut block_to_section: HashMap<String, String> = HashMap::new();
    if let Some(tree_path) = crate::ocr_artifact::resolve_structure_tree(&ocr_dir) {
        if let Ok(raw) = fs::read_to_string(&tree_path) {
            if let Ok(tree) = serde_json::from_str::<Value>(&raw) {
                if let Some(nodes) = tree.get("nodes").and_then(Value::as_array) {
                    for n in nodes {
                        tree_block_to_section_path(n, &[], &mut block_to_section);
                    }
                }
            }
        }
    }

    let mut inferred_pw = 0.0_f64;
    let mut inferred_ph = 0.0_f64;
    let mut page_blocks: Vec<Value> = Vec::new();
    if let Some(blocks_path) = crate::ocr_artifact::resolve_structured_blocks(&ocr_dir) {
        if let Ok(raw) = fs::read_to_string(blocks_path) {
            for line in raw.lines() {
                let t = line.trim();
                if t.is_empty() {
                    continue;
                }
                let Ok(b) = serde_json::from_str::<Value>(t) else {
                    continue;
                };
                if b.get("page").and_then(Value::as_i64).unwrap_or(0) != page {
                    continue;
                }
                if inferred_pw <= 0.0 || inferred_ph <= 0.0 {
                    let pw = b.get("page_width").and_then(Value::as_f64).unwrap_or(0.0);
                    let ph = b.get("page_height").and_then(Value::as_f64).unwrap_or(0.0);
                    if pw > 0.0 && ph > 0.0 {
                        inferred_pw = pw;
                        inferred_ph = ph;
                    }
                }
                page_blocks.push(b);
            }
        }
    }

    let mut best_score = -1.0_f64;
    let mut best_block: Option<&Value> = None;
    for b in &page_blocks {
        let pw = b.get("page_width").and_then(Value::as_f64).unwrap_or(inferred_pw);
        let ph = b.get("page_height").and_then(Value::as_f64).unwrap_or(inferred_ph);
        let Some(norm) = bbox_value_to_norm(b.get("bbox"), pw, ph) else {
            continue;
        };
        let (iou, frac_a) = rect_iou_and_overlap(target, norm);
        let score = frac_a * 2.0 + iou;
        if score > 0.0 && score > best_score {
            best_score = score;
            best_block = Some(b);
        }
    }

    let mut block_id = String::new();
    let mut section_path = String::new();
    if let Some(bb) = best_block {
        block_id = bb
            .get("block_id")
            .map(|v| match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .unwrap_or_default();
        section_path = block_to_section
            .get(&block_id)
            .cloned()
            .or_else(|| {
                bb.get("section_path")
                    .or_else(|| bb.get("section_title"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_default();
    }

    let mut figure_id = String::new();
    if let Some(fig_path) = crate::ocr_artifact::resolve_figure_inventory(&ocr_dir) {
        if let Ok(raw) = fs::read_to_string(fig_path) {
            if let Ok(inv) = serde_json::from_str::<Value>(&raw) {
                if let Some(figs) = inv.get("matched_figures").and_then(Value::as_array) {
                    let mut best_overlap = 0.0_f64;
                    for f in figs {
                        if f.get("page").and_then(Value::as_i64).unwrap_or(0) != page {
                            continue;
                        }
                        let bbox_v = f.get("cluster_bbox").or_else(|| f.get("crop_bbox"));
                        if let Some(norm_fig) = bbox_value_to_norm(bbox_v, inferred_pw, inferred_ph) {
                            let (_, frac_a) = rect_iou_and_overlap(target, norm_fig);
                            if frac_a > best_overlap {
                                best_overlap = frac_a;
                                figure_id = f
                                    .get("figure_id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                            }
                        }
                    }
                    if figure_id.is_empty() && !block_id.is_empty() {
                        for f in figs {
                            if f.get("page").and_then(Value::as_i64).unwrap_or(0) != page {
                                continue;
                            }
                            let mut owned = HashSet::new();
                            for field in ["associated_text_block_ids", "asset_block_ids"] {
                                if let Some(arr) = f.get(field).and_then(Value::as_array) {
                                    for x in arr {
                                        owned.insert(match x {
                                            Value::String(s) => s.clone(),
                                            other => other.to_string(),
                                        });
                                    }
                                }
                            }
                            let cap_id = f
                                .get("caption_block_id")
                                .or_else(|| f.get("legend_block_id"))
                                .map(|v| match v {
                                    Value::String(s) => s.clone(),
                                    other => other.to_string(),
                                })
                                .unwrap_or_default();
                            if owned.contains(&block_id) || cap_id == block_id {
                                figure_id = f
                                    .get("figure_id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    (block_id, section_path, figure_id)
}

fn current_pdf_sha(ctx: &PaperContext, paper_key: &str) -> Result<String, ()> {
    let opt = resolve_pdf_for_key(&ctx.vault_root, &ctx.paths, paper_key, &ctx.pdf_locator)?;
    Ok(match opt {
        Some((abs_p, _, _, _)) => sha256_file_hex(&abs_p),
        None => String::new(),
    })
}

/// Handle `annotations add|update|delete|adopt|clear-agent|promote|fulltext-preview ... --json`.
/// Returns `None` when the verb or case requires Python fallback (e.g.
/// `agent-mark`, `agent-apply`, `attachments:` Zotero locator, or `add --kind area`
/// with a live PDF when dynamic PDFium is unavailable and Python IS available).
pub fn try_handle_annotations_mutation_cli(
    vault: &Path,
    argv: &[String],
) -> Option<(i32, String, String)> {
    let verb = argv.get(1)?.as_str();
    match verb {
        "fulltext-preview" => handle_fulltext_preview(vault, argv),
        "add" => handle_add(vault, argv),
        "update" => handle_update(vault, argv),
        "delete" => handle_delete(vault, argv),
        "adopt" => handle_adopt(vault, argv),
        "clear-agent" => handle_clear_agent(vault, argv),
        "promote" => handle_promote(vault, argv),
        _ => None,
    }
}

fn handle_promote(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let pos = parse_positional_args(argv, 2);
    let Some(paper_key) = pos.first().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Some(err_code_resp("VALIDATION_ERROR", "paper_key is required"));
    };
    if let Err((code, msg)) = validate_paper_key(paper_key) {
        return Some(err_code_resp(code, &msg));
    }
    let Some(ann_id) = pos.get(1).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Some(err_code_resp("VALIDATION_ERROR", "ann_id is required"));
    };
    let usage = parse_flag_value(argv, 2, "--usage");
    let project = parse_flag_value(argv, 2, "--project");
    match crate::memory_log_ops::promote_annotation_native(
        vault,
        paper_key,
        ann_id,
        usage.as_deref(),
        project.as_deref(),
    ) {
        Ok(data) => Some(ok_resp(data)),
        Err(msg) => Some(err_resp(&msg)),
    }
}

fn handle_fulltext_preview(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let pos = parse_positional_args(argv, 2);
    let Some(paper_key) = pos.first().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Some(err_code_resp("VALIDATION_ERROR", "paper_key is required"));
    };
    if let Err((code, msg)) = validate_paper_key(paper_key) {
        return Some(err_code_resp(code, &msg));
    }
    let canon = match fs::canonicalize(vault) {
        Ok(p) => p,
        Err(e) => {
            return Some(err_code_resp(
                "VALIDATION_ERROR",
                &format!("Invalid vault path {}: {e}", vault.display()),
            ))
        }
    };
    let vault_root = strip_verbatim_prefix(&canon);
    let cfg = match load_canonical_config(&vault_root) {
        Ok(c) => c,
        Err(e) => {
            return Some(err_code_resp(
                "CONFIG_ERROR",
                &format!("Vault config error ({})", e.code()),
            ))
        }
    };
    let paths = resolve_vault_paths(&vault_root, &cfg.doc);
    let Some(ocr_root) = paths.get("ocr").and_then(Value::as_str).map(PathBuf::from) else {
        return Some(err_code_resp("CONFIG_ERROR", "Could not resolve OCR path"));
    };
    let Some(ft_path) = crate::ocr_artifact::resolve_fulltext_md(&ocr_root.join(paper_key)) else {
        return Some(err_code_resp(
            "PAPER_NOT_FOUND",
            &format!("OCR markdown not found for {paper_key}"),
        ));
    };
    let raw = match fs::read_to_string(&ft_path) {
        Ok(s) => s,
        Err(e) => return Some(err_resp(&format!("Failed to read OCR markdown for {paper_key}: {e}"))),
    };
    let max_chars_raw = parse_flag_value(argv, 2, "--max-chars")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(80_000);
    let limit = max_chars_raw.max(1000) as usize;
    let total_chars = raw.chars().count();
    let total_lines = raw.lines().count();
    let truncated = total_chars > limit;
    let content = if truncated {
        raw.chars().take(limit).collect::<String>()
    } else {
        raw
    };
    Some(ok_resp(json!({
        "paper_id": paper_key,
        "content": content,
        "truncated": truncated,
        "total_lines": total_lines,
        "total_chars": total_chars,
    })))
}

fn handle_add(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let pos = parse_positional_args(argv, 2);
    let Some(paper_key) = pos.first().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Some(err_code_resp("VALIDATION_ERROR", "paper_key is required"));
    };
    let ctx = match resolve_paper_context(vault, paper_key) {
        Ok(c) => c,
        Err((code, msg)) => return Some(err_code_resp(code, &msg)),
    };

    let page_raw = match parse_flag_value(argv, 2, "--page") {
        Some(s) => s,
        None => return Some(err_resp("page is required")),
    };
    let page = match page_raw.trim().parse::<i64>() {
        Ok(p) if p >= 1 => p,
        _ => return Some(err_resp("page must be an integer >= 1")),
    };

    let kind = parse_flag_value(argv, 2, "--kind").unwrap_or_else(|| "highlight".to_string());
    if !VALID_KINDS.contains(&kind.as_str()) {
        return Some(err_resp(&format!("Unsupported kind '{kind}'")));
    }
    let color = parse_flag_value(argv, 2, "--color").unwrap_or_else(|| "yellow".to_string());
    if !VALID_COLORS.contains(&color.as_str()) {
        return Some(err_resp(&format!("Unsupported color '{color}'")));
    }
    let intent = parse_flag_value(argv, 2, "--intent").unwrap_or_else(|| "general".to_string());
    if !VALID_INTENTS.contains(&intent.as_str()) {
        return Some(err_resp(&format!("Unsupported intent '{intent}'")));
    }

    let rects_raw = match parse_flag_value(argv, 2, "--rects-json") {
        Some(s) => s,
        None => return Some(err_resp("rects-json is required")),
    };
    let rects_val: Value = match serde_json::from_str(&rects_raw) {
        Ok(v) => v,
        Err(e) => return Some(err_resp(&format!("Invalid rects-json: {e}"))),
    };
    let norm_rects = match normalize_rects(&rects_val) {
        Ok(r) if !r.is_empty() => r,
        Ok(_) => return Some(err_resp("rects must contain at least one [x0, y0, x1, y1] box")),
        Err(e) => return Some(err_resp(&e)),
    };

    let tags_raw = parse_flag_value(argv, 2, "--tags-json").unwrap_or_else(|| "[]".to_string());
    let tags: Vec<Value> = match serde_json::from_str::<Value>(&tags_raw) {
        Ok(Value::Array(arr)) => arr,
        Ok(_) => return Some(err_resp("tags-json must be a JSON array")),
        Err(e) => return Some(err_resp(&format!("Invalid tags-json: {e}"))),
    };

    let style_raw = parse_flag_value(argv, 2, "--style-json").unwrap_or_else(|| "{}".to_string());
    let style_val: Value = match serde_json::from_str(&style_raw) {
        Ok(v) => v,
        Err(e) => return Some(err_resp(&format!("Invalid style-json: {e}"))),
    };
    let norm_style = match normalize_style(Some(&style_val)) {
        Ok(m) => m,
        Err(e) => return Some(err_resp(&e)),
    };

    let exact_text = parse_flag_value(argv, 2, "--exact-text").unwrap_or_default();
    let comment = parse_flag_value(argv, 2, "--comment").unwrap_or_default();

    let pdf_opt = match resolve_pdf_for_key(&ctx.vault_root, &ctx.paths, paper_key, &ctx.pdf_locator) {
        Ok(o) => o,
        Err(()) => {
            return Some(err_code_resp(
                "VALIDATION_ERROR",
                &format!("PDF locator could not be resolved safely for '{paper_key}'"),
            ))
        }
    };

    let pdf_sha = match pdf_opt {
        Some((ref abs_p, _, _, _)) => sha256_file_hex(abs_p),
        None => String::new(),
    };

    let rects_json_str = serde_json::to_string(&norm_rects).unwrap_or_else(|_| "[]".to_string());
    let ann_id = generate_ann_id(paper_key, page, &rects_json_str, &exact_text);
    let now = utcnow_iso_micros();
    let (bound_block_id, section_path, figure_id) =
        bind_ocr_structure(&ctx.paths, paper_key, page, &norm_rects);
    let block_id = norm_style
        .get("block_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(bound_block_id);

    let mut crop_asset_rel = String::new();
    let mut embed_wikilink = String::new();
    if kind == "area" {
        if let Some((ref abs_p, _, _, _)) = pdf_opt {
            if let Some(first_arr) = norm_rects.first().and_then(Value::as_array) {
                if first_arr.len() == 4 {
                    let rect = [
                        first_arr[0].as_f64().unwrap_or(0.0),
                        first_arr[1].as_f64().unwrap_or(0.0),
                        first_arr[2].as_f64().unwrap_or(0.0),
                        first_arr[3].as_f64().unwrap_or(0.0),
                    ];
                    let assets_dir = ctx.ws_dir.join("assets");
                    let img_name = format!("{paper_key}_{}.jpg", &ann_id[..ann_id.len().min(12)]);
                    let img_path = assets_dir.join(&img_name);
                    match crate::pdf_render_ops::crop_area_jpeg_native(
                        abs_p,
                        page as u32,
                        rect,
                        &img_path,
                    ) {
                        Ok(_) => {
                            if let Ok(rel) = img_path.strip_prefix(&ctx.vault_root) {
                                crop_asset_rel = rel.to_string_lossy().replace('\\', "/");
                                embed_wikilink = format!("![[{img_name}]]");
                            }
                        }
                        Err(_) => {
                            // Zero-Python: keep the annotation record cleanly even if PDFium crop is unavailable.
                        }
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
        "color": color,
        "intent": intent,
        "author": "user",
        "lens": "",
        "grounding_tier": "manual",
        "exact_text": exact_text,
        "comment": comment,
        "tags": tags,
        "rects": norm_rects,
        "style": Value::Object(norm_style),
        "section_path": section_path,
        "block_id": block_id,
        "figure_id": figure_id,
        "crop_asset_rel": crop_asset_rel,
        "embed_wikilink": embed_wikilink,
        "pdf_sha256": pdf_sha,
        "created_at": now,
        "updated_at": now,
    });

    if let Err(e) = fs::create_dir_all(&ctx.ws_dir) {
        return Some(err_resp(&format!("Failed to create workspace dir: {e}")));
    }
    let jsonl_path = ctx.ws_dir.join("annotations.jsonl");
    let lock_path = ctx.ws_dir.join("annotations.jsonl.lock");
    let _guard = match acquire_advisory_lock(&lock_path, JSONL_LOCK_TIMEOUT_MS) {
        Ok(g) => g,
        Err(e) => return Some(err_resp(&format!("Failed to lock annotations.jsonl: {e}"))),
    };
    let (mut state, prior_lines, has_corrupt) = match scan_jsonl_state(&jsonl_path) {
        Ok(s) => s,
        Err(e) => return Some(err_resp(&e)),
    };
    state.insert(ann_id.clone(), record.clone());
    let ev = json!({ "op": "add", "ann_id": ann_id, "record": record });
    if let Err(e) =
        write_jsonl_events_atomic(&jsonl_path, &[ev], Some(&state), prior_lines, has_corrupt)
    {
        return Some(err_resp(&e));
    }
    drop(_guard);

    let sqlite_warn = sync_sqlite_annotation(&ctx.engine, Some(&record), &[]).err();
    let _ = bump_vault_state_seq(&ctx.vault_root, "annotations.add", &[paper_key]);

    let prov = if pdf_sha.is_empty() { "unknown" } else { "verified" };
    let mut resp = record;
    if let Some(obj) = resp.as_object_mut() {
        obj.insert("provenance_status".to_string(), Value::String(prov.to_string()));
        if let Some(w) = sqlite_warn {
            obj.insert("sqlite_sync_warning".to_string(), Value::String(w));
        }
    }
    Some(ok_resp(resp))
}

fn handle_update(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let pos = parse_positional_args(argv, 2);
    let Some(paper_key) = pos.first().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Some(err_code_resp("VALIDATION_ERROR", "paper_key is required"));
    };
    let Some(ann_id) = pos.get(1).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Some(err_code_resp("VALIDATION_ERROR", "ann_id is required"));
    };
    let ctx = match resolve_paper_context(vault, paper_key) {
        Ok(c) => c,
        Err((code, msg)) => return Some(err_code_resp(code, &msg)),
    };

    let mut patch = Map::new();
    if let Some(color) = parse_flag_value(argv, 2, "--color") {
        if !VALID_COLORS.contains(&color.as_str()) {
            return Some(err_resp(&format!("Unsupported color '{color}'")));
        }
        patch.insert("color".to_string(), Value::String(color));
    }
    if let Some(intent) = parse_flag_value(argv, 2, "--intent") {
        if !VALID_INTENTS.contains(&intent.as_str()) {
            return Some(err_resp(&format!("Unsupported intent '{intent}'")));
        }
        patch.insert("intent".to_string(), Value::String(intent));
    }
    if let Some(comment) = parse_flag_value(argv, 2, "--comment") {
        patch.insert("comment".to_string(), Value::String(comment));
    }
    if let Some(tags_raw) = parse_flag_value(argv, 2, "--tags-json") {
        let tags = match serde_json::from_str::<Value>(&tags_raw) {
            Ok(Value::Array(arr)) => arr,
            Ok(_) => return Some(err_resp("tags-json must be a JSON array")),
            Err(e) => return Some(err_resp(&format!("Invalid tags-json: {e}"))),
        };
        patch.insert("tags".to_string(), Value::Array(tags));
    }
    if let Some(rects_raw) = parse_flag_value(argv, 2, "--rects-json") {
        let val: Value = match serde_json::from_str(&rects_raw) {
            Ok(v) => v,
            Err(e) => return Some(err_resp(&format!("Invalid rects-json: {e}"))),
        };
        let norm_rects = match normalize_rects(&val) {
            Ok(r) if !r.is_empty() => r,
            Ok(_) => return Some(err_resp("rects must contain at least one [x0, y0, x1, y1] box")),
            Err(e) => return Some(err_resp(&e)),
        };
        patch.insert("rects".to_string(), Value::Array(norm_rects));
    }
    let style_patch = if let Some(style_raw) = parse_flag_value(argv, 2, "--style-json") {
        let val: Value = match serde_json::from_str(&style_raw) {
            Ok(v) => v,
            Err(e) => return Some(err_resp(&format!("Invalid style-json: {e}"))),
        };
        match normalize_style(Some(&val)) {
            Ok(m) => Some(m),
            Err(e) => return Some(err_resp(&e)),
        }
    } else {
        None
    };

    let pdf_sha = match current_pdf_sha(&ctx, paper_key) {
        Ok(s) => s,
        Err(()) => {
            return Some(err_code_resp(
                "VALIDATION_ERROR",
                &format!("PDF locator could not be resolved safely for '{paper_key}'"),
            ))
        }
    };

    let jsonl_path = ctx.ws_dir.join("annotations.jsonl");
    let lock_path = ctx.ws_dir.join("annotations.jsonl.lock");
    let _guard = match acquire_advisory_lock(&lock_path, JSONL_LOCK_TIMEOUT_MS) {
        Ok(g) => g,
        Err(e) => return Some(err_resp(&format!("Failed to lock annotations.jsonl: {e}"))),
    };
    let (mut state, prior_lines, has_corrupt) = match scan_jsonl_state(&jsonl_path) {
        Ok(s) => s,
        Err(e) => return Some(err_resp(&e)),
    };
    let Some(existing) = state.get_mut(ann_id) else {
        return Some(err_resp(&format!("Annotation not found: {ann_id}")));
    };
    if let Some(sp) = style_patch {
        let mut merged = existing
            .get("style")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (k, v) in sp {
            merged.insert(k, v);
        }
        patch.insert("style".to_string(), Value::Object(merged));
    }
    let now = utcnow_iso_micros();
    if let Some(obj) = existing.as_object_mut() {
        for (k, v) in &patch {
            obj.insert(k.clone(), v.clone());
        }
        obj.insert("updated_at".to_string(), Value::String(now.clone()));
    }
    let updated_rec = existing.clone();
    let ev = json!({
        "op": "update",
        "ann_id": ann_id,
        "patch": Value::Object(patch),
        "updated_at": now,
    });
    if let Err(e) = write_jsonl_events_atomic(&jsonl_path, &[ev], Some(&state), prior_lines, has_corrupt) {
        return Some(err_resp(&e));
    }
    drop(_guard);

    let sqlite_warn = sync_sqlite_annotation(&ctx.engine, Some(&updated_rec), &[]).err();
    let _ = bump_vault_state_seq(&ctx.vault_root, "annotations.update", &[paper_key]);
    let mut resp = attach_live_provenance(updated_rec, &pdf_sha);
    if let (Some(w), Some(obj)) = (sqlite_warn, resp.as_object_mut()) {
        obj.insert("sqlite_sync_warning".to_string(), Value::String(w));
    }
    Some(ok_resp(resp))
}

fn handle_delete(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let pos = parse_positional_args(argv, 2);
    let Some(paper_key) = pos.first().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Some(err_code_resp("VALIDATION_ERROR", "paper_key is required"));
    };
    let Some(ann_id) = pos.get(1).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Some(err_code_resp("VALIDATION_ERROR", "ann_id is required"));
    };
    let ctx = match resolve_paper_context(vault, paper_key) {
        Ok(c) => c,
        Err((code, msg)) => return Some(err_code_resp(code, &msg)),
    };

    let jsonl_path = ctx.ws_dir.join("annotations.jsonl");
    let lock_path = ctx.ws_dir.join("annotations.jsonl.lock");
    let _guard = match acquire_advisory_lock(&lock_path, JSONL_LOCK_TIMEOUT_MS) {
        Ok(g) => g,
        Err(e) => return Some(err_resp(&format!("Failed to lock annotations.jsonl: {e}"))),
    };
    let (mut state, prior_lines, has_corrupt) = match scan_jsonl_state(&jsonl_path) {
        Ok(s) => s,
        Err(e) => return Some(err_resp(&e)),
    };
    if state.remove(ann_id).is_none() {
        return Some(err_resp(&format!("Annotation not found: {ann_id}")));
    }
    let now = utcnow_iso_micros();
    let ev = json!({ "op": "delete", "ann_id": ann_id, "updated_at": now });
    if let Err(e) = write_jsonl_events_atomic(&jsonl_path, &[ev], Some(&state), prior_lines, has_corrupt) {
        return Some(err_resp(&e));
    }
    drop(_guard);

    let sqlite_warn = sync_sqlite_annotation(&ctx.engine, None, &[ann_id.to_string()]).err();
    let _ = bump_vault_state_seq(&ctx.vault_root, "annotations.delete", &[paper_key]);
    let mut resp = json!({
        "deleted": true,
        "ann_id": ann_id,
        "paper_id": paper_key,
    });
    if let (Some(w), Some(obj)) = (sqlite_warn, resp.as_object_mut()) {
        obj.insert("sqlite_sync_warning".to_string(), Value::String(w));
    }
    Some(ok_resp(resp))
}

fn handle_adopt(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let pos = parse_positional_args(argv, 2);
    let Some(paper_key) = pos.first().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Some(err_code_resp("VALIDATION_ERROR", "paper_key is required"));
    };
    let Some(ann_id) = pos.get(1).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Some(err_code_resp("VALIDATION_ERROR", "ann_id is required"));
    };
    let ctx = match resolve_paper_context(vault, paper_key) {
        Ok(c) => c,
        Err((code, msg)) => return Some(err_code_resp(code, &msg)),
    };
    let pdf_sha = match current_pdf_sha(&ctx, paper_key) {
        Ok(s) => s,
        Err(()) => {
            return Some(err_code_resp(
                "VALIDATION_ERROR",
                &format!("PDF locator could not be resolved safely for '{paper_key}'"),
            ))
        }
    };

    let jsonl_path = ctx.ws_dir.join("annotations.jsonl");
    let lock_path = ctx.ws_dir.join("annotations.jsonl.lock");
    let _guard = match acquire_advisory_lock(&lock_path, JSONL_LOCK_TIMEOUT_MS) {
        Ok(g) => g,
        Err(e) => return Some(err_resp(&format!("Failed to lock annotations.jsonl: {e}"))),
    };
    let (mut state, prior_lines, has_corrupt) = match scan_jsonl_state(&jsonl_path) {
        Ok(s) => s,
        Err(e) => return Some(err_resp(&e)),
    };
    let Some(existing) = state.get_mut(ann_id) else {
        return Some(err_resp(&format!("Annotation not found: {ann_id}")));
    };
    let now = utcnow_iso_micros();
    if let Some(obj) = existing.as_object_mut() {
        obj.insert("author".to_string(), Value::String("user".to_string()));
        obj.insert("updated_at".to_string(), Value::String(now.clone()));
    }
    let updated_rec = existing.clone();
    let ev = json!({
        "op": "update",
        "ann_id": ann_id,
        "patch": { "author": "user" },
        "updated_at": now,
    });
    if let Err(e) = write_jsonl_events_atomic(&jsonl_path, &[ev], Some(&state), prior_lines, has_corrupt) {
        return Some(err_resp(&e));
    }
    drop(_guard);

    let sqlite_warn = sync_sqlite_annotation(&ctx.engine, Some(&updated_rec), &[]).err();
    let _ = bump_vault_state_seq(&ctx.vault_root, "annotations.adopt", &[paper_key]);
    let mut resp = attach_live_provenance(updated_rec, &pdf_sha);
    if let (Some(w), Some(obj)) = (sqlite_warn, resp.as_object_mut()) {
        obj.insert("sqlite_sync_warning".to_string(), Value::String(w));
    }
    Some(ok_resp(resp))
}

fn handle_clear_agent(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let pos = parse_positional_args(argv, 2);
    let Some(paper_key) = pos.first().map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Some(err_code_resp("VALIDATION_ERROR", "paper_key is required"));
    };
    let ctx = match resolve_paper_context(vault, paper_key) {
        Ok(c) => c,
        Err((code, msg)) => return Some(err_code_resp(code, &msg)),
    };
    let lens_filter = parse_flag_value(argv, 2, "--lens")
        .unwrap_or_default()
        .trim()
        .to_string();

    let jsonl_path = ctx.ws_dir.join("annotations.jsonl");
    if !jsonl_path.is_file() {
        return Some(ok_resp(json!({
            "paper_id": paper_key,
            "deleted_count": 0,
            "deleted_ids": [],
        })));
    }

    let lock_path = ctx.ws_dir.join("annotations.jsonl.lock");
    let _guard = match acquire_advisory_lock(&lock_path, JSONL_LOCK_TIMEOUT_MS) {
        Ok(g) => g,
        Err(e) => return Some(err_resp(&format!("Failed to lock annotations.jsonl: {e}"))),
    };
    let (mut state, prior_lines, has_corrupt) = match scan_jsonl_state(&jsonl_path) {
        Ok(s) => s,
        Err(e) => return Some(err_resp(&e)),
    };
    let mut targets: Vec<String> = state
        .iter()
        .filter(|(_, rec)| {
            rec.get("author").and_then(Value::as_str) == Some("agent")
                && (lens_filter.is_empty()
                    || rec.get("lens").and_then(Value::as_str).unwrap_or("") == lens_filter)
        })
        .map(|(aid, _)| aid.clone())
        .collect();
    targets.sort();

    if !targets.is_empty() {
        let now = utcnow_iso_micros();
        let events: Vec<Value> = targets
            .iter()
            .map(|aid| json!({ "op": "delete", "ann_id": aid, "updated_at": now }))
            .collect();
        for aid in &targets {
            state.remove(aid);
        }
        if let Err(e) =
            write_jsonl_events_atomic(&jsonl_path, &events, Some(&state), prior_lines, has_corrupt)
        {
            return Some(err_resp(&e));
        }
    }
    drop(_guard);

    let mut sqlite_warn: Option<String> = None;
    if !targets.is_empty() {
        sqlite_warn = sync_sqlite_annotation(&ctx.engine, None, &targets).err();
        let _ = bump_vault_state_seq(&ctx.vault_root, "annotations.clear_agent", &[paper_key]);
    }
    let mut resp = json!({
        "paper_id": paper_key,
        "deleted_count": targets.len(),
        "deleted_ids": targets,
    });
    if let (Some(w), Some(obj)) = (sqlite_warn, resp.as_object_mut()) {
        obj.insert("sqlite_sync_warning".to_string(), Value::String(w));
    }
    Some(ok_resp(resp))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::query_ops::{replay_active_annotations, try_handle_annotations_cli};

    fn mk_vault_with_paper(tag: &str, with_pdf: bool) -> (PathBuf, PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let vault = std::env::temp_dir().join(format!(
            "pf_ann_ops_{tag}_{}_{nanos}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&vault);
        let ws = vault.join("Literature/General/KEY1 - Test");
        fs::create_dir_all(&ws).unwrap();
        let idx_dir = vault.join(".paperforge/indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        let ocr_dir = vault.join(".paperforge/ocr/KEY1");
        fs::create_dir_all(ocr_dir.join("derived")).unwrap();
        fs::write(
            ocr_dir.join("fulltext.md"),
            "# Title\nLine two\nLine three\nHello native preview!",
        )
        .unwrap();
        fs::write(
            ocr_dir.join("derived/blocks.structured.jsonl"),
            format!(
                "{}\n",
                json!({
                    "block_id": "b1",
                    "page": 1,
                    "text": "Sample text",
                    "bbox": { "x0": 0.1, "y0": 0.1, "x1": 0.9, "y1": 0.3, "space": "normalized" },
                    "section_path": "Methods"
                })
            ),
        )
        .unwrap();

        let pdf_rel = if with_pdf {
            let pdf_path = ws.join("paper.pdf");
            fs::write(&pdf_path, b"%PDF-1.4\n%test\n").unwrap();
            "Literature/General/KEY1 - Test/paper.pdf"
        } else {
            ""
        };

        let db_path = idx_dir.join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                title TEXT,
                pdf_path TEXT,
                main_note_path TEXT,
                paper_root TEXT
            );
            CREATE TABLE paper_annotations (
                ann_id         TEXT PRIMARY KEY,
                paper_id       TEXT NOT NULL,
                page           INTEGER NOT NULL,
                kind           TEXT NOT NULL DEFAULT 'highlight',
                color          TEXT NOT NULL DEFAULT 'yellow',
                intent         TEXT NOT NULL DEFAULT 'general',
                author         TEXT NOT NULL DEFAULT 'user',
                lens           TEXT NOT NULL DEFAULT '',
                grounding_tier TEXT NOT NULL DEFAULT 'manual',
                exact_text     TEXT NOT NULL DEFAULT '',
                comment        TEXT NOT NULL DEFAULT '',
                section_path   TEXT NOT NULL DEFAULT '',
                block_id       TEXT NOT NULL DEFAULT '',
                figure_id      TEXT NOT NULL DEFAULT '',
                rects_json     TEXT NOT NULL DEFAULT '[]',
                crop_asset_rel TEXT NOT NULL DEFAULT '',
                embed_wikilink TEXT NOT NULL DEFAULT '',
                tags_json      TEXT NOT NULL DEFAULT '[]',
                style_json     TEXT NOT NULL DEFAULT '{}',
                pdf_sha256     TEXT NOT NULL DEFAULT '',
                created_at     TEXT NOT NULL,
                updated_at     TEXT NOT NULL
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                "KEY1",
                "Native Annotation Paper",
                pdf_rel,
                "Literature/General/KEY1 - Test/KEY1.md",
                "Literature/General/KEY1 - Test",
            ],
        )
        .unwrap();
        drop(conn);

        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                }
            })
            .to_string(),
        )
        .unwrap();
        (vault, ws)
    }

    fn run_cli(vault: &Path, args: &[&str]) -> Option<(i32, Value)> {
        let argv: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        let (rc, out, _err) = try_handle_annotations_cli(vault, &argv)?;
        let val: Value = serde_json::from_str(&out).expect("valid JSON envelope");
        Some((rc, val))
    }

    #[test]
    fn annotations_crud_roundtrip_and_fulltext_preview_match_python_contract() {
        let (vault, ws) = mk_vault_with_paper("roundtrip", true);

        // 1. Add user highlight
        let (rc, add_resp) = run_cli(
            &vault,
            &[
                "annotations",
                "add",
                "KEY1",
                "--page",
                "1",
                "--rects-json",
                "[[0.12,0.14,0.82,0.22]]",
                "--kind",
                "highlight",
                "--color",
                "yellow",
                "--intent",
                "evidence",
                "--exact-text",
                "Mean AUC was 0.94",
                "--comment",
                "Key metric",
                "--tags-json",
                r#"["auc","validation"]"#,
                "--style-json",
                r#"{"opacity":0.6}"#,
                "--json",
            ],
        )
        .expect("native add");
        assert_eq!(rc, 0, "add_resp={add_resp}");
        assert_eq!(add_resp["ok"], true);
        let ann_id = add_resp["data"]["ann_id"].as_str().unwrap().to_string();
        assert!(ann_id.starts_with("ann_") && ann_id.len() == 16, "ann_id={ann_id}");
        assert_eq!(add_resp["data"]["provenance_status"], "verified");
        assert_eq!(add_resp["data"]["block_id"], "b1");
        assert_eq!(add_resp["data"]["section_path"], "Methods");

        // 2. List & pdf-info see the exact same annotation
        let (rc_l, list_resp) = run_cli(&vault, &["annotations", "list", "KEY1", "--json"]).unwrap();
        assert_eq!(rc_l, 0);
        assert_eq!(list_resp["data"]["annotations"].as_array().unwrap().len(), 1);
        assert_eq!(list_resp["data"]["annotations"][0]["ann_id"], ann_id);
        assert_eq!(list_resp["data"]["annotations"][0]["provenance_status"], "verified");

        let (rc_p, info_resp) =
            run_cli(&vault, &["annotations", "pdf-info", "KEY1", "--json"]).unwrap();
        assert_eq!(rc_p, 0);
        assert_eq!(info_resp["data"]["annotations"].as_array().unwrap().len(), 1);

        // 3. Update color, comment, style merge
        let (rc_u, upd_resp) = run_cli(
            &vault,
            &[
                "annotations",
                "update",
                "KEY1",
                &ann_id,
                "--color",
                "green",
                "--comment",
                "Updated metric",
                "--style-json",
                r#"{"stroke_width":2.5}"#,
                "--json",
            ],
        )
        .unwrap();
        assert_eq!(rc_u, 0, "upd_resp={upd_resp}");
        assert_eq!(upd_resp["data"]["color"], "green");
        assert_eq!(upd_resp["data"]["comment"], "Updated metric");
        assert_eq!(upd_resp["data"]["style"]["opacity"], 0.6);
        assert_eq!(upd_resp["data"]["style"]["stroke_width"], 2.5);

        // 4. Seed two agent annotations (lens=skeleton and lens=methods), adopt one, clear remaining
        let jsonl = ws.join("annotations.jsonl");
        let mut raw = fs::read_to_string(&jsonl).unwrap();
        for (aid, lens) in [("ann_agent0000001", "skeleton"), ("ann_agent0000002", "methods")] {
            raw.push_str(&format!(
                "{}\n",
                json!({
                    "op": "add",
                    "ann_id": aid,
                    "record": {
                        "ann_id": aid,
                        "paper_id": "KEY1",
                        "page": 1,
                        "kind": "highlight",
                        "color": "purple",
                        "intent": "general",
                        "author": "agent",
                        "lens": lens,
                        "grounding_tier": "exact",
                        "exact_text": "Agent note",
                        "comment": "",
                        "tags": [],
                        "rects": [[0.2, 0.3, 0.6, 0.35]],
                        "style": {},
                        "section_path": "",
                        "block_id": "",
                        "figure_id": "",
                        "crop_asset_rel": "",
                        "embed_wikilink": "",
                        "pdf_sha256": add_resp["data"]["pdf_sha256"],
                        "created_at": "2026-12-21T00:00:00+00:00",
                        "updated_at": "2026-12-21T00:00:00+00:00"
                    }
                })
            ));
        }
        fs::write(&jsonl, raw).unwrap();

        let (rc_a, adopt_resp) =
            run_cli(&vault, &["annotations", "adopt", "KEY1", "ann_agent0000001", "--json"])
                .unwrap();
        assert_eq!(rc_a, 0, "adopt_resp={adopt_resp}");
        assert_eq!(adopt_resp["data"]["author"], "user");

        let (rc_c, clear_resp) =
            run_cli(&vault, &["annotations", "clear-agent", "KEY1", "--json"]).unwrap();
        assert_eq!(rc_c, 0, "clear_resp={clear_resp}");
        assert_eq!(clear_resp["data"]["deleted_count"], 1);
        assert_eq!(clear_resp["data"]["deleted_ids"], json!(["ann_agent0000002"]));

        // 5. Delete adopted annotation and verify SQLite stays in sync
        let (rc_d, del_resp) =
            run_cli(&vault, &["annotations", "delete", "KEY1", "ann_agent0000001", "--json"])
                .unwrap();
        assert_eq!(rc_d, 0, "del_resp={del_resp}");
        assert_eq!(del_resp["data"]["deleted"], true);

        let conn = Connection::open(vault.join(".paperforge/indexes/paperforge.db")).unwrap();
        let cnt: i64 = conn
            .query_row("SELECT COUNT(*) FROM paper_annotations WHERE paper_id='KEY1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(cnt, 1, "only original highlight should remain in SQLite");
        drop(conn);

        // 6. Fulltext preview
        let (rc_ft, ft_resp) = run_cli(
            &vault,
            &["annotations", "fulltext-preview", "KEY1", "--max-chars", "80000", "--json"],
        )
        .unwrap();
        assert_eq!(rc_ft, 0, "ft_resp={ft_resp}");
        assert_eq!(ft_resp["data"]["truncated"], false);
        assert_eq!(ft_resp["data"]["total_lines"], 4);
        assert!(ft_resp["data"]["content"]
            .as_str()
            .unwrap()
            .contains("Hello native preview!"));

        // 7. `promote` is now handled natively by `memory_log_ops::promote_annotation_native`.
        let (rc_prom, prom_resp) = run_cli(
            &vault,
            &["annotations", "promote", "KEY1", &ann_id, "--json"],
        )
        .unwrap();
        assert_eq!(rc_prom, 0, "prom_resp={prom_resp}");
        assert_eq!(prom_resp["ok"], true);

        // 8. `add --kind area` is always handled natively in Zero-Python mode (with or without PDFium).
        let area_res = try_handle_annotations_cli(
            &vault,
            &[
                "annotations".into(),
                "add".into(),
                "KEY1".into(),
                "--page".into(),
                "1".into(),
                "--rects-json".into(),
                "[[0.1,0.1,0.5,0.5]]".into(),
                "--kind".into(),
                "area".into(),
                "--json".into(),
            ],
        );
        assert!(area_res.is_some());

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn replay_matches_live_annotations_after_rust_mutations() {
        let (vault, ws) = mk_vault_with_paper("replay", false);
        let (_, r) = run_cli(
            &vault,
            &[
                "annotations",
                "add",
                "KEY1",
                "--page",
                "2",
                "--rects-json",
                "[[0.5,0.6,0.1,0.2]]",
                "--exact-text",
                "Swapped rect",
                "--json",
            ],
        )
        .unwrap();
        assert_eq!(r["data"]["rects"], json!([[0.1, 0.2, 0.5, 0.6]]));
        assert_eq!(r["data"]["provenance_status"], "unknown");
        let active = replay_active_annotations(&ws, "");
        assert_eq!(active.len(), 1);
        assert_eq!(active[0]["ann_id"], r["data"]["ann_id"]);
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn annotations_invalid_key_and_missing_paper_return_domain_errors() {
        let (vault, _ws) = mk_vault_with_paper("domain_err", false);

        // Path traversal key -> VALIDATION_ERROR (never None / UNSUPPORTED_COMMAND)
        let (rc_v, out_v, _) = try_handle_annotations_mutation_cli(
            &vault,
            &[
                "annotations".into(),
                "add".into(),
                "../escape".into(),
                "--page".into(),
                "1".into(),
                "--rects-json".into(),
                "[[0.1,0.1,0.2,0.2]]".into(),
                "--json".into(),
            ],
        )
        .expect("path traversal key must return Some(VALIDATION_ERROR)");
        assert_eq!(rc_v, 1);
        let vv: Value = serde_json::from_str(&out_v).unwrap();
        assert_eq!(vv["error"]["code"], "VALIDATION_ERROR", "{vv}");

        // Non-existent paper -> PAPER_NOT_FOUND (never None / UNSUPPORTED_COMMAND)
        let (rc_m, out_m, _) = try_handle_annotations_mutation_cli(
            &vault,
            &[
                "annotations".into(),
                "delete".into(),
                "MISSING99".into(),
                "ann_123456789012".into(),
                "--json".into(),
            ],
        )
        .expect("missing paper must return Some(PAPER_NOT_FOUND)");
        assert_eq!(rc_m, 1);
        let vm: Value = serde_json::from_str(&out_m).unwrap();
        assert_eq!(vm["error"]["code"], "PAPER_NOT_FOUND", "{vm}");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn resolve_paper_context_rejects_traversal_even_when_ws_dir_missing() {
        let vault = std::env::temp_dir().join(format!("pf-ann-trav-{}", std::process::id()));
        let _ = fs::remove_dir_all(&vault);
        let idx_dir = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            json!({ "schema_version": 2, "vault_config": { "system_dir": ".paperforge" } })
                .to_string(),
        )
        .unwrap();
        fs::write(
            idx_dir.join("formal-library.json"),
            json!({
                "items": [{
                    "zotero_key": "EVIL01",
                    "paper_root": "../../nonexistent_outside_dir",
                    "pdf_path": ""
                }]
            })
            .to_string(),
        )
        .unwrap();

        let err = resolve_paper_context(&vault, "EVIL01")
            .err()
            .expect("traversal paper_root must be rejected even when dir does not exist");
        assert_eq!(err.0, "VALIDATION_ERROR");
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn fault_injection_corrupt_jsonl_invalid_utf8_and_traversal_fail_closed() {
        let (vault, ws) = mk_vault_with_paper("fault_inject", false);
        let jsonl = ws.join("annotations.jsonl");

        // 1. Seed valid annotation + corrupt JSON line + raw invalid UTF-8 bytes.
        let valid_line = serde_json::to_string(&json!({
            "op": "add",
            "ann_id": "ann_valid0000001",
            "record": {
                "ann_id": "ann_valid0000001",
                "paper_id": "KEY1",
                "page": 1,
                "kind": "highlight",
                "color": "yellow",
                "intent": "evidence",
                "author": "user",
                "exact_text": "Surviving annotation",
                "comment": "",
                "tags": [],
                "rects": [[0.1, 0.1, 0.5, 0.2]],
                "style": {},
                "pdf_sha256": "",
                "created_at": "2026-12-21T00:00:00+00:00",
                "updated_at": "2026-12-21T00:00:00+00:00"
            }
        }))
        .unwrap();
        let mut raw_bytes = Vec::new();
        raw_bytes.extend_from_slice(valid_line.as_bytes());
        raw_bytes.push(b'\n');
        raw_bytes.extend_from_slice(b"{broken-json-line\n");
        raw_bytes.extend_from_slice(&[0xff, 0xfe, 0xfd, b'\n']);
        fs::write(&jsonl, &raw_bytes).unwrap();

        let (state, _total_lines, has_corrupt) =
            scan_jsonl_state(&jsonl).expect("scan must not panic on invalid UTF-8 / corrupt JSONL");
        assert!(has_corrupt, "corrupt JSONL and invalid UTF-8 must set has_corrupt=true");
        assert!(
            state.contains_key("ann_valid0000001"),
            "valid annotation must still be recovered alongside corrupt lines"
        );

        // 2. Append under bloat threshold with has_corrupt=true: MUST refuse compaction
        //    so original corrupt/invalid-UTF-8 bytes are preserved rather than silently wiped.
        let extra_ev = json!({
            "op": "add",
            "ann_id": "ann_extra0000002",
            "record": {
                "ann_id": "ann_extra0000002",
                "paper_id": "KEY1",
                "page": 1,
                "kind": "note",
                "color": "blue",
                "intent": "general",
                "author": "user",
                "exact_text": "After corrupt",
                "comment": "",
                "tags": [],
                "rects": [[0.2, 0.2, 0.4, 0.3]],
                "style": {},
                "pdf_sha256": "",
                "created_at": "2026-12-22T00:00:00+00:00",
                "updated_at": "2026-12-22T00:00:00+00:00"
            }
        });
        write_jsonl_events_atomic(
            &jsonl,
            &[extra_ev],
            Some(&state),
            COMPACT_MIN_LINES + 50,
            has_corrupt,
        )
        .expect("append must succeed without compacting corrupt log");
        let after_bytes = fs::read(&jsonl).unwrap();
        assert!(
            after_bytes.starts_with(&raw_bytes),
            "existing bytes (including invalid UTF-8 & corrupt line) must remain intact when has_corrupt=true"
        );
        let (state2, _, has_corrupt2) = scan_jsonl_state(&jsonl).unwrap();
        assert!(has_corrupt2);
        assert!(state2.contains_key("ann_valid0000001"));
        assert!(state2.contains_key("ann_extra0000002"));

        // 3. Path traversal / separator / null-byte keys fail closed with VALIDATION_ERROR.
        for bad_key in ["..", "../outside", "a/b", "a\\b", "bad\0key"] {
            let err = validate_paper_key(bad_key)
                .err()
                .expect("invalid key must be rejected");
            assert_eq!(err.0, "VALIDATION_ERROR", "bad_key={bad_key:?}");
        }
        let (rc, out, _) = try_handle_annotations_cli(
            &vault,
            &[
                "annotations".into(),
                "add".into(),
                "..\\escape".into(),
                "--page".into(),
                "1".into(),
                "--rects-json".into(),
                "[[0.1,0.1,0.2,0.2]]".into(),
                "--json".into(),
            ],
        )
        .expect("traversal add must return structured VALIDATION_ERROR");
        assert_eq!(rc, 1);
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["error"]["code"], "VALIDATION_ERROR", "{v}");

        let _ = fs::remove_dir_all(&vault);
    }
}
