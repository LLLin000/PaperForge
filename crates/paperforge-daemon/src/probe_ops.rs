//! Native Rust probes, OCR list/test-connection, and embedding status/probe/list-models.
//!
//! Matches the wire contracts of:
//! - `paperforge/commands/ocr.py` (`ocr list --json`, `ocr test-connection --json`)
//! - `paperforge/commands/embed.py` (`embed status --json`, `embed test-connection --json`, `embed list-models --json`)
//! - `paperforge/probes/*.py` & `paperforge/plugin/src/client/probe-types.ts` (`probe <module|all> --json`)
//!
//! Zero Python requirement: uses `rusqlite`, `ureq` (with explicit timeouts),
//! `auth_ops::read_secret`, `config_ops::load_canonical_config`, and
//! `embed_bridge::resolve_embed_binary`.
//!
//! S12 parity rule: SQL literals ONLY reference canonical `paperforge.db` tables
//! declared in `paperforge/memory/schema.py`. Standalone `embed.db` is inspected
//! solely via filesystem metadata (`is_file()`, byte size).

use crate::auth_ops;
use crate::config_ops::{
    load_canonical_config, pf_err, pf_ok, resolve_field_payload, resolve_vault_paths, ConfigIssue,
    FIELD_SPECS, PF_VERSION, SCHEMA_VERSION,
};
use crate::embed_bridge::resolve_embed_binary;
use crate::query_ops::resolve_engine_dir;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const TTL_INSTALLATION: i64 = 3600;
const TTL_LIBRARY: i64 = 300;
const TTL_OCR: i64 = 60;
const TTL_MEMORY: i64 = 300;
const TTL_HELP: i64 = 3600;
const TTL_MAINTENANCE: i64 = 60;

const EMBED_MODEL_KEYWORDS: &[&str] = &[
    "embed",
    "bge",
    "bce",
    "m3",
    "nomic",
    "mxbai",
    "gte",
    "e5",
    "jina",
    "snowflake",
];

// ── Time & small helpers ───────────────────────────────────────────────────

fn utcnow_z() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    let hour = tod / 3600;
    let min = (tod % 3600) / 60;
    let sec = tod % 60;
    // Howard Hinnant civil-from-days algorithm (UTC, zero crate deps).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

fn cfg_str(doc: &Map<String, Value>, key: &str) -> String {
    let Some(spec) = FIELD_SPECS.iter().find(|s| s.key == key) else {
        return String::new();
    };
    resolve_field_payload(doc, spec)["value"]
        .as_str()
        .unwrap_or(spec.default_str)
        .trim()
        .to_string()
}

fn cfg_bool(doc: &Map<String, Value>, key: &str) -> bool {
    let Some(spec) = FIELD_SPECS.iter().find(|s| s.key == key) else {
        return false;
    };
    resolve_field_payload(doc, spec)["value"]
        .as_bool()
        .unwrap_or(spec.default_bool.unwrap_or(false))
}

fn open_ro(path: &Path) -> Option<Connection> {
    if !path.is_file() {
        return None;
    }
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()
}

fn table_cols(conn: &Connection, table: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let q = format!("PRAGMA table_info({table})");
    if let Ok(mut st) = conn.prepare(&q) {
        if let Ok(mut rows) = st.query([]) {
            while let Ok(Some(r)) = rows.next() {
                if let Ok(name) = r.get::<_, String>(1) {
                    out.insert(name);
                }
            }
        }
    }
    out
}

fn read_json_file(path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn is_embedding_model_id(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    EMBED_MODEL_KEYWORDS.iter().any(|kw| lower.contains(kw))
}

fn extract_host_port(url: &str) -> (String, String, Option<u16>) {
    let (scheme, rest) = url.split_once("://").unwrap_or(("http", url));
    let authority = rest.split('/').next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    if let Some((h, p)) = host_port.rsplit_once(':') {
        let port = p.parse::<u16>().ok();
        (scheme.to_ascii_lowercase(), h.to_ascii_lowercase(), port)
    } else {
        (
            scheme.to_ascii_lowercase(),
            host_port.to_ascii_lowercase(),
            None,
        )
    }
}

fn is_ollama_url(url: &str) -> bool {
    let (_scheme, host, port) = extract_host_port(url);
    matches!(host.as_str(), "127.0.0.1" | "localhost") && port == Some(11434)
}

fn ollama_origin(url: &str) -> String {
    let (scheme, rest) = url.split_once("://").unwrap_or(("http", url));
    let authority = rest.split('/').next().unwrap_or("");
    format!("{scheme}://{authority}")
}

pub(crate) fn default_models_dir() -> Option<PathBuf> {
    let home = env::var("PAPERFORGE_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env::var("HOME")
                .or_else(|_| env::var("USERPROFILE"))
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(|h| PathBuf::from(h).join(".paperforge"))
        })?;
    Some(home.join("models"))
}

pub(crate) fn has_local_model_files(models_dir: &Path) -> bool {
    let Ok(rd) = fs::read_dir(models_dir) else {
        return false;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            if let Ok(sub) = fs::read_dir(&p) {
                for se in sub.flatten() {
                    let name = se.file_name().to_string_lossy().to_ascii_lowercase();
                    if name.ends_with(".onnx")
                        || name.ends_with(".safetensors")
                        || name == "tokenizer.json"
                    {
                        return true;
                    }
                }
            }
        } else {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if name.ends_with(".onnx") || name.ends_with(".safetensors") {
                return true;
            }
        }
    }
    false
}

/// Shared predicate aligning `embed status`, `embed test-connection`, and `probe memory`
/// on whether embedding is configured in local ONNX mode vs remote HTTP API mode.
pub(crate) fn is_local_embedding_mode(
    provider_type: &str,
    api_base: &str,
    local_enabled: bool,
) -> bool {
    provider_type.eq_ignore_ascii_case("onnx_local")
        || api_base.trim().starts_with("local://")
        || (local_enabled && api_base.trim().is_empty())
}

fn parse_flag_value(argv: &[String], flag: &str) -> Option<String> {
    let mut i = 0;
    while i < argv.len() {
        if argv[i] == flag {
            return argv.get(i + 1).cloned();
        }
        if let Some(rest) = argv[i].strip_prefix(&format!("{flag}=")) {
            return Some(rest.to_string());
        }
        i += 1;
    }
    None
}

fn parse_keys_flag(argv: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < argv.len() {
        if argv[i] == "--keys" || argv[i] == "--key" {
            let mut j = i + 1;
            while j < argv.len() && !argv[j].starts_with('-') {
                for part in argv[j].split(',') {
                    let t = part.trim();
                    if !t.is_empty() {
                        out.push(t.to_string());
                    }
                }
                j += 1;
            }
            i = j;
            continue;
        }
        if let Some(rest) = argv[i].strip_prefix("--keys=") {
            for part in rest.split(',') {
                let t = part.trim();
                if !t.is_empty() {
                    out.push(t.to_string());
                }
            }
        }
        i += 1;
    }
    out
}

fn resolve_engine_and_ocr(vault: &Path) -> (PathBuf, PathBuf, PathBuf) {
    if let Ok(cfg) = load_canonical_config(vault) {
        let paths = resolve_vault_paths(vault, &cfg.doc);
        let engine = paths
            .get("paperforge")
            .and_then(|v| v.as_str())
            .map(PathBuf::from)
            .unwrap_or_else(|| resolve_engine_dir(vault));
        let ocr = paths
            .get("ocr")
            .and_then(|v| v.as_str())
            .map(PathBuf::from)
            .unwrap_or_else(|| engine.join("ocr"));
        let index = paths
            .get("index")
            .and_then(|v| v.as_str())
            .map(PathBuf::from)
            .unwrap_or_else(|| engine.join("indexes").join("formal-library.json"));
        (engine, ocr, index)
    } else {
        let engine = resolve_engine_dir(vault);
        let ocr = engine.join("ocr");
        let index = engine.join("indexes").join("formal-library.json");
        (engine, ocr, index)
    }
}

// ── Probe envelope builders (probe-types.ts parity) ────────────────────────

fn build_action(
    action_id: &str,
    verb: &str,
    label: &str,
    scope: &str,
    scope_count: usize,
) -> Value {
    let execution_mode = if verb == "setup" { "stream" } else { "result" };
    json!({
        "action_id": action_id,
        "verb": verb,
        "label": label,
        "availability": "available",
        "safety_class": "safe",
        "preservation_facts": [],
        "replacement_facts": [],
        "interruptible": true,
        "confirmation_required": false,
        "confirmation_prompt": Value::Null,
        "scope": scope,
        "scope_count": scope_count,
        "execution_mode": execution_mode,
    })
}

#[allow(clippy::too_many_arguments)]
fn build_envelope(
    module: &str,
    capability_state: &str,
    severity: &str,
    reason_code: &str,
    reason_text: &str,
    user_state: &str,
    capability_kind: &str,
    maintenance_eligible: bool,
    action_primary: Value,
    user_visible_failure: bool,
    user_impact: Option<&str>,
    ttl_seconds: i64,
    notices: Vec<Value>,
) -> Value {
    json!({
        "schema_version": SCHEMA_VERSION,
        "module": module,
        "capability_state": capability_state,
        "activity_state": "idle",
        "activity_label": Value::Null,
        "activity_progress": Value::Null,
        "severity": severity,
        "reason": {
            "code": reason_code,
            "text": reason_text,
        },
        "action": {
            "primary": action_primary,
        },
        "notices": notices,
        "user_state": user_state,
        "capability_kind": capability_kind,
        "maintenance_eligible": maintenance_eligible,
        "user_visible_failure": user_visible_failure,
        "user_impact": user_impact.map(Value::from).unwrap_or(Value::Null),
        "updated_at": utcnow_z(),
        "ttl_seconds": ttl_seconds,
        "pipeline_version": Value::Null,
    })
}

// ── OCR list & test-connection ─────────────────────────────────────────────

struct PaperDbInfo {
    title: String,
    ocr_status: String,
    has_pdf: bool,
    pdf_path: String,
    authors: String,
    year: String,
}

fn collect_ocr_rows(vault: &Path, filter_keys: Option<&HashSet<String>>) -> Vec<Value> {
    let (engine_dir, ocr_root, index_path) = resolve_engine_and_ocr(vault);
    let db_path = engine_dir.join("indexes").join("paperforge.db");

    let mut papers: HashMap<String, PaperDbInfo> = HashMap::new();
    let mut unit_counts: HashMap<String, i64> = HashMap::new();
    let mut catalog_salvage: HashMap<String, (String, bool, bool)> = HashMap::new();

    if let Some(conn) = open_ro(&db_path) {
        let pcols = table_cols(&conn, "papers");
        if !pcols.is_empty() && pcols.contains("zotero_key") {
            let sel_title = if pcols.contains("title") {
                "COALESCE(title,'')"
            } else {
                "''"
            };
            let sel_ocr = if pcols.contains("ocr_status") {
                "COALESCE(ocr_status,'')"
            } else {
                "''"
            };
            let sel_pdf = if pcols.contains("has_pdf") {
                "COALESCE(has_pdf,1)"
            } else {
                "1"
            };
            let sel_pdf_path = if pcols.contains("pdf_path") {
                "COALESCE(pdf_path,'')"
            } else {
                "''"
            };
            let sel_authors = if pcols.contains("authors") {
                "COALESCE(authors,'')"
            } else {
                "''"
            };
            let sel_year = if pcols.contains("year") {
                "COALESCE(CAST(year AS TEXT),'')"
            } else {
                "''"
            };
            let q = format!(
                "SELECT zotero_key, {sel_title}, {sel_ocr}, {sel_pdf}, {sel_pdf_path}, {sel_authors}, {sel_year} FROM papers"
            );
            if let Ok(mut st) = conn.prepare(&q) {
                if let Ok(mut rows) = st.query([]) {
                    while let Ok(Some(r)) = rows.next() {
                        let key: String = r.get(0).unwrap_or_default();
                        if key.is_empty() {
                            continue;
                        }
                        if filter_keys.is_some_and(|fk| !fk.contains(&key)) {
                            continue;
                        }
                        papers.insert(
                            key,
                            PaperDbInfo {
                                title: r.get(1).unwrap_or_default(),
                                ocr_status: r.get(2).unwrap_or_default(),
                                has_pdf: r.get::<_, i64>(3).unwrap_or(1) != 0,
                                pdf_path: r.get(4).unwrap_or_default(),
                                authors: r.get(5).unwrap_or_default(),
                                year: r.get(6).unwrap_or_default(),
                            },
                        );
                    }
                }
            }
        }

        let bu_cols = table_cols(&conn, "body_units");
        let bu_key = if bu_cols.contains("paper_id") {
            Some("paper_id")
        } else if bu_cols.contains("zotero_key") {
            Some("zotero_key")
        } else {
            None
        };
        if let Some(kc) = bu_key {
            let q = format!("SELECT {kc}, COUNT(*) FROM body_units GROUP BY {kc}");
            if let Ok(mut st) = conn.prepare(&q) {
                if let Ok(mut rows) = st.query([]) {
                    while let Ok(Some(r)) = rows.next() {
                        if let (Ok(k), Ok(c)) = (r.get::<_, String>(0), r.get::<_, i64>(1)) {
                            unit_counts.insert(k, c);
                        }
                    }
                }
            }
        }

        let cat_cols = table_cols(&conn, "ocr_catalog");
        if cat_cols.contains("zotero_key") {
            let sel_salv = if cat_cols.contains("salvage_action") {
                "COALESCE(salvage_action,'')"
            } else {
                "''"
            };
            let sel_qc = if cat_cols.contains("quality_checked") {
                "COALESCE(quality_checked,0)"
            } else {
                "0"
            };
            let sel_iso = if cat_cols.contains("upgrade_isolated") {
                "COALESCE(upgrade_isolated,0)"
            } else {
                "0"
            };
            let q = format!("SELECT zotero_key, {sel_salv}, {sel_qc}, {sel_iso} FROM ocr_catalog");
            if let Ok(mut st) = conn.prepare(&q) {
                if let Ok(mut rows) = st.query([]) {
                    while let Ok(Some(r)) = rows.next() {
                        let k: String = r.get(0).unwrap_or_default();
                        if !k.is_empty() {
                            catalog_salvage.insert(
                                k,
                                (
                                    r.get(1).unwrap_or_default(),
                                    r.get::<_, i64>(2).unwrap_or(0) != 0,
                                    r.get::<_, i64>(3).unwrap_or(0) != 0,
                                ),
                            );
                        }
                    }
                }
            }
        }
    }

    // Backfill from formal-library.json when paperforge.db has no rows for a paper.
    if let Some(idx) = read_json_file(&index_path) {
        let items_opt = idx
            .get("items")
            .and_then(|v| v.as_array())
            .or_else(|| idx.as_array());
        if let Some(items) = items_opt {
            for item in items {
                let key = item
                    .get("key")
                    .or_else(|| item.get("zotero_key"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if key.is_empty() {
                    continue;
                }
                if filter_keys.is_some_and(|fk| !fk.contains(key)) {
                    continue;
                }
                papers.entry(key.to_string()).or_insert_with(|| {
                    let has_pdf = item
                        .get("has_pdf")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                    let pdf_path = item
                        .get("pdf_path")
                        .or_else(|| item.get("pdf"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let authors = match item.get("authors") {
                        Some(Value::String(s)) => s.clone(),
                        Some(Value::Array(arr)) => arr
                            .iter()
                            .filter_map(|v| v.as_str())
                            .collect::<Vec<_>>()
                            .join(", "),
                        _ => String::new(),
                    };
                    let year = match item.get("year") {
                        Some(Value::String(s)) => s.clone(),
                        Some(Value::Number(n)) => n.to_string(),
                        _ => String::new(),
                    };
                    PaperDbInfo {
                        title: item
                            .get("title")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        ocr_status: String::new(),
                        has_pdf,
                        pdf_path,
                        authors,
                        year,
                    }
                });
            }
        }
    }

    let mut all_keys: Vec<String> = papers.keys().cloned().collect();
    if let Ok(rd) = fs::read_dir(&ocr_root) {
        for entry in rd.flatten() {
            if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name.starts_with('_') {
                continue;
            }
            if filter_keys.is_some_and(|fk| !fk.contains(&name)) {
                continue;
            }
            if !papers.contains_key(&name) {
                all_keys.push(name);
            }
        }
    }
    all_keys.sort();
    all_keys.dedup();

    let mut out = Vec::with_capacity(all_keys.len());
    for key in all_keys {
        let pinfo = papers.get(&key);
        let in_library = pinfo.is_some();
        let pdir = ocr_root.join(&key);
        let meta = read_json_file(&pdir.join("meta.json"));
        let manifest = read_json_file(&pdir.join("bundle.manifest.json"))
            .or_else(|| read_json_file(&pdir.join(".pfocr-bundle").join("bundle.manifest.json")));
        let has_meta = meta.is_some();
        let meta_obj = meta.as_ref().and_then(|v| v.as_object());

        let has_raw = crate::ocr_artifact::resolve_raw_truth(&pdir).is_some()
            || pdir.join("raw").join("blocks_raw.json").is_file()
            || pdir.join("blocks_raw.json").is_file()
            || pdir
                .join(".pfocr-bundle")
                .join("raw")
                .join("blocks_raw.json")
                .is_file();
        let has_result_json = pdir.join("raw").join("result.json").is_file()
            || pdir.join("json").join("result.json").is_file()
            || pdir.join("result.json").is_file()
            || pdir.join("raw").join("raw_document.json").is_file()
            || pdir
                .join(".pfocr-bundle")
                .join("raw")
                .join("raw_document.json")
                .is_file()
            || pdir
                .join(".pfocr-bundle")
                .join("raw")
                .join("result.json")
                .is_file()
            || pdir
                .join(".pfocr-bundle")
                .join("json")
                .join("result.json")
                .is_file()
            || pdir.join(".pfocr-bundle").join("result.json").is_file();
        let has_structured = crate::ocr_artifact::resolve_structured_blocks(&pdir).is_some()
            || pdir
                .join("derived")
                .join("resolved_document.json")
                .is_file()
            || pdir
                .join(".pfocr-bundle")
                .join("derived")
                .join("resolved_document.json")
                .is_file()
            || pdir
                .join("structure")
                .join("blocks_structured.json")
                .is_file()
            || pdir
                .join("derived")
                .join("blocks_structured.json")
                .is_file()
            || pdir.join("blocks_structured.json").is_file();
        let fulltext_rel = if let Some(ft_path) = crate::ocr_artifact::resolve_fulltext_md(&pdir) {
            let rel = ft_path
                .strip_prefix(&pdir)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| "fulltext.md".into());
            format!(".paperforge/ocr/{key}/{rel}")
        } else if pdir.join("derived").join("fulltext.md").is_file() {
            format!(".paperforge/ocr/{key}/derived/fulltext.md")
        } else {
            String::new()
        };

        let status = meta_obj
            .and_then(|m| m.get("ocr_status").and_then(|v| v.as_str()))
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.trim().to_ascii_lowercase())
            .or_else(|| {
                pinfo
                    .map(|p| p.ocr_status.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_else(|| {
                if has_structured || !fulltext_rel.is_empty() {
                    "done".into()
                } else if pinfo.is_some_and(|p| !p.has_pdf) {
                    "nopdf".into()
                } else {
                    "pending".into()
                }
            });

        let health = meta_obj
            .and_then(|m| {
                m.get("health")
                    .and_then(|h| h.get("overall").or(Some(h)))
                    .and_then(|v| v.as_str())
            })
            .unwrap_or(if status == "done" {
                "green"
            } else if status == "done_degraded" {
                "yellow"
            } else if matches!(status.as_str(), "failed" | "error" | "fatal_error") {
                "red"
            } else {
                ""
            })
            .to_string();

        let version = meta_obj
            .and_then(|m| m.get("ocr_version").or_else(|| m.get("version")))
            .and_then(|v| v.as_str())
            .or_else(|| {
                manifest
                    .as_ref()
                    .and_then(|m| m.get("version").and_then(|v| v.as_str()))
            })
            .unwrap_or("")
            .to_string();

        let finished_at = meta_obj
            .and_then(|m| m.get("ocr_finished_at").or_else(|| m.get("finished_at")))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let rebuild_finished_at = meta_obj
            .and_then(|m| m.get("rebuild_finished_at"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let model = meta_obj
            .and_then(|m| m.get("ocr_model").or_else(|| m.get("model")))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let pages = meta_obj
            .and_then(|m| m.get("pages").or_else(|| m.get("page_count")))
            .and_then(|v| v.as_i64())
            .or_else(|| {
                manifest.as_ref().and_then(|m| {
                    m.get("page_count")
                        .or_else(|| m.get("pages"))
                        .and_then(|v| v.as_i64())
                })
            })
            .unwrap_or(0);
        let blocks = meta_obj
            .and_then(|m| m.get("blocks").or_else(|| m.get("block_count")))
            .and_then(|v| v.as_i64())
            .unwrap_or_else(|| unit_counts.get(&key).copied().unwrap_or(0));
        let figures = meta_obj
            .and_then(|m| m.get("figures").or_else(|| m.get("figure_count")))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let tables = meta_obj
            .and_then(|m| m.get("tables").or_else(|| m.get("table_count")))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let structured_content_hash = meta_obj
            .and_then(|m| m.get("structured_content_hash"))
            .and_then(|v| v.as_str())
            .or_else(|| {
                manifest
                    .as_ref()
                    .and_then(|m| m.get("structured_content_hash").and_then(|v| v.as_str()))
            })
            .unwrap_or("")
            .to_string();
        let pipeline_version = meta_obj
            .and_then(|m| m.get("ocr_pipeline_version"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let error_summary = meta_obj
            .and_then(|m| m.get("error_summary").or_else(|| m.get("error")))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let error_stage = meta_obj
            .and_then(|m| m.get("error_stage"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let degraded_reasons: Vec<Value> = meta_obj
            .and_then(|m| m.get("degraded_reasons").and_then(|v| v.as_array()))
            .cloned()
            .unwrap_or_default();

        let source_issue = if let Some(p) = pinfo {
            if !p.has_pdf || status == "nopdf" {
                "no_pdf"
            } else if !p.pdf_path.trim().is_empty() && !has_meta {
                let pp = Path::new(p.pdf_path.trim());
                if pp.is_absolute() && !pp.is_file() {
                    "pdf_missing"
                } else {
                    ""
                }
            } else {
                ""
            }
        } else {
            ""
        };

        let (salvage_action, quality_checked, upgrade_isolated) =
            catalog_salvage.get(&key).cloned().unwrap_or_default();
        let can_rebuild = has_raw || has_result_json;
        let can_redo = pinfo.is_some_and(|p| p.has_pdf);
        let has_ft = crate::ocr_artifact::has_nonempty_fulltext(&pdir);
        let has_sb = crate::ocr_artifact::resolve_structured_blocks(&pdir).is_some();
        let pdf_abs_opt = pinfo
            .map(|p| p.pdf_path.trim())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && p.is_file());
        let has_unit_rows = unit_counts.get(&key).copied().unwrap_or(0) > 0;
        let has_any_ocr_artifact = has_raw || has_result_json || has_sb || has_ft;
        let asset_validity = if pdir.is_dir()
            && (has_any_ocr_artifact || !has_unit_rows)
            && (crate::board_ops::is_ocr_claimed_complete(&status) || status == "done_incomplete")
        {
            Some(crate::board_ops::inspect_ocr_asset_validity(
                &pdir,
                pdf_abs_opt.as_deref(),
                &status,
                false,
            ))
        } else {
            None
        };
        let asset_broken = asset_validity.as_ref().is_some_and(|v| !v.usable);
        let ocr_asset_state = asset_validity
            .as_ref()
            .map(|v| v.state)
            .unwrap_or("unverified");

        let mut eff_status = status.clone();
        let mut eff_health = health.clone();
        let mut eff_error_summary = error_summary.clone();
        if asset_broken {
            let mut missing_parts: Vec<&str> = Vec::new();
            if !has_sb {
                missing_parts.push("blocks.structured.jsonl");
            }
            if !has_ft {
                missing_parts.push("fulltext.md");
            }
            if eff_status == "done" || eff_status == "done_degraded" {
                eff_status = "done_incomplete".to_string();
            }
            eff_health = match ocr_asset_state {
                "pdf_replaced" => "source_conflict".to_string(),
                "corrupt" => "red".to_string(),
                _ => "incomplete".to_string(),
            };
            if eff_error_summary.is_empty() {
                eff_error_summary = match ocr_asset_state {
                    "pdf_replaced" => {
                        "PDF 源文件已被替换或更新，现有 OCR 产物与当前 PDF 不一致。".to_string()
                    }
                    "corrupt" => "本地 OCR 产物损坏或格式无效，需本地重建或重新解析。".to_string(),
                    "missing" if !missing_parts.is_empty() => format!(
                        "缺少必要的本地派生产物（{}），无法进入完整检索。",
                        missing_parts.join("、")
                    ),
                    _ => "OCR 派生结构与数据库状态未同步，建议本地重建或重新解析。".to_string(),
                };
            }
        }

        let derived_stale = (can_rebuild && (!has_structured || !has_ft))
            || asset_validity.as_ref().is_some_and(|v| v.derived_stale);
        let needs_derived_rebuild = derived_stale;

        let display_action = if source_issue == "no_pdf" || source_issue == "pdf_missing" {
            "add_pdf"
        } else if upgrade_isolated || ocr_asset_state == "pdf_replaced" {
            "review_source"
        } else if matches!(
            eff_status.as_str(),
            "failed" | "error" | "fatal_error" | "retryable_error"
        ) && can_redo
        {
            "retry_ocr"
        } else if (eff_status == "done_degraded" || eff_status == "done_incomplete" || asset_broken)
            && can_rebuild
        {
            "rebuild_result"
        } else if (eff_status == "done_incomplete" || asset_broken) && can_redo {
            "retry_ocr"
        } else {
            "none"
        };

        let title_full = pinfo
            .map(|p| p.title.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                meta_obj
                    .and_then(|m| m.get("title").and_then(|v| v.as_str()))
                    .map(String::from)
            })
            .unwrap_or_else(|| key.clone());
        let title_short = if title_full.chars().count() > 40 {
            let s: String = title_full.chars().take(40).collect();
            format!("{s}...")
        } else {
            title_full.clone()
        };

        let visible_in_maintenance = matches!(
            display_action,
            "retry_ocr" | "rebuild_result" | "review_source"
        ) || source_issue == "pdf_missing";

        out.push(json!({
            "key": key,
            "title": title_short,
            "title_full": title_full,
            "status": eff_status,
            "health": eff_health,
            "ocr_asset_state": ocr_asset_state,
            "version": version,
            "pipeline_version": pipeline_version,
            "finished_at": finished_at,
            "rebuild_finished_at": rebuild_finished_at,
            "pages": pages,
            "blocks": blocks,
            "figures": figures,
            "tables": tables,
            "model": model,
            "degraded_reasons": degraded_reasons,
            "error_summary": eff_error_summary,
            "error_stage": error_stage,
            "can_redo": can_redo,
            "can_rebuild": can_rebuild,
            "recommended_action": display_action,
            "display_action": display_action,
            "display_severity": if visible_in_maintenance { "actionable" } else { "normal" },
            "visible_in_maintenance": visible_in_maintenance,
            "show_in_base": true,
            "fulltext_path": fulltext_rel,
            "structured_content_hash": structured_content_hash,
            "derived_stale": derived_stale,
            "needs_derived_rebuild": needs_derived_rebuild,
            "in_library": in_library,
            "source_issue": source_issue,
            "salvage_action": salvage_action,
            "quality_checked": quality_checked,
            "upgrade_isolated": upgrade_isolated,
            "has_raw": has_raw,
            "has_result_json": has_result_json,
            "authors": pinfo.map(|p| p.authors.as_str()).unwrap_or(""),
            "year": pinfo.map(|p| p.year.as_str()).unwrap_or(""),
        }));
    }

    out
}

pub(crate) fn resolve_mineru_probe_endpoint(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return "https://mineru.net/api/v4/extract/task".into();
    }
    if trimmed.ends_with("/extract/task") || trimmed.ends_with("/file-urls/batch") {
        trimmed.to_string()
    } else if trimmed.ends_with("/v4") {
        format!("{trimmed}/extract/task")
    } else {
        format!("{trimmed}/v4/extract/task")
    }
}

fn handle_ocr_test_connection(vault: &Path) -> (i32, String, String) {
    let (ocr_provider_raw, ocr_profile, job_url, ocr_model, mineru_url_cfg) =
        match load_canonical_config(vault) {
            Ok(cfg) => (
                cfg_str(&cfg.doc, "ocr_provider"),
                cfg_str(&cfg.doc, "ocr_profile"),
                cfg_str(&cfg.doc, "paddleocr_job_url"),
                cfg_str(&cfg.doc, "paddleocr_model"),
                cfg_str(&cfg.doc, "mineru_api_url"),
            ),
            Err(_) => (
                env::var("PAPERFORGE_OCR_PROVIDER")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "paddleocr".into()),
                "default".to_string(),
                env::var("PADDLEOCR_JOB_URL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs".into()),
                env::var("PADDLEOCR_MODEL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "PaddleOCR-VL-1.6".into()),
                String::new(),
            ),
        };

    let ocr_provider = {
        let p = ocr_provider_raw.trim().to_ascii_lowercase();
        if p.is_empty() {
            "paddleocr".to_string()
        } else {
            p
        }
    };

    if ocr_provider == "native_pdf" {
        let ocr_bin = crate::tool_bridges::resolve_sibling_ocr_rs_bin(None);
        return if let Some(bin_path) = ocr_bin {
            let out = pf_ok(
                "ocr test-connection",
                json!({
                    "level": 3,
                    "passed": true,
                    "provider": "native_pdf",
                    "binary": bin_path.to_string_lossy(),
                    "message": "Local native PDF extraction binary ready — no cloud API key needed",
                }),
            );
            (0, format!("{out}\n"), String::new())
        } else {
            let msg = "Local native_pdf OCR selected, but paperforge-ocr-rs binary was not found";
            let diag = json!({
                "level": 1,
                "passed": false,
                "provider": "native_pdf",
                "error": msg,
                "fix": "Install paperforge-ocr-rs or set PAPERFORGE_OCR_BIN",
            });
            let out = json!({
                "ok": false,
                "command": "ocr test-connection",
                "version": PF_VERSION,
                "data": diag,
                "error": {
                    "code": "VALIDATION_ERROR",
                    "message": msg,
                    "details": {},
                },
            });
            (1, format!("{out}\n"), String::new())
        };
    }

    let offline = env::var("PAPERFORGE_OFFLINE")
        .ok()
        .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);

    if ocr_provider == "mineru" {
        let token = ["MINERU_API_KEY", "MINERU_TOKEN", "PAPERFORGE_OCR_API_KEY"]
            .iter()
            .find_map(|k| {
                env::var(k)
                    .ok()
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty())
            })
            .or_else(|| auth_ops::read_secret_with_fallback("ocr", Some(&ocr_profile)));
        let Some(token) = token else {
            let diag = json!({
                "level": 1,
                "passed": false,
                "provider": "mineru",
                "error": "MinerU OCR credential not found",
                "fix": "Set MinerU API Key in PaperForge Settings or run `paperforge auth set ocr --stdin`",
            });
            let out = json!({
                "ok": false,
                "command": "ocr test-connection",
                "version": PF_VERSION,
                "data": diag,
                "error": {
                    "code": "VALIDATION_ERROR",
                    "message": "MinerU OCR credential not found",
                    "details": {},
                },
            });
            return (1, format!("{out}\n"), String::new());
        };

        let raw_mineru_url = if !mineru_url_cfg.trim().is_empty() {
            mineru_url_cfg
        } else {
            env::var("MINERU_API_URL")
                .or_else(|_| env::var("MINERU_API_BASE_URL"))
                .unwrap_or_default()
        };
        let mineru_endpoint = resolve_mineru_probe_endpoint(&raw_mineru_url);

        if offline {
            let out = pf_ok(
                "ocr test-connection",
                json!({
                    "level": 3,
                    "passed": true,
                    "provider": "mineru",
                    "endpoint": mineru_endpoint,
                    "message": "Offline mode: remote MinerU reachability check skipped.",
                }),
            );
            return (0, format!("{out}\n"), String::new());
        }

        let agent = crate::platform::http_agent_builder(Duration::from_secs(10), Some(&mineru_endpoint))
            .build();
        let resp = agent
            .post(&mineru_endpoint)
            .set("Authorization", &format!("Bearer {token}"))
            .set("Content-Type", "application/json")
            .send_string("{}");

        let (status, body_text) = match resp {
            Ok(r) => (r.status(), r.into_string().unwrap_or_default()),
            Err(ureq::Error::Status(code, r)) => (code, r.into_string().unwrap_or_default()),
            Err(ureq::Error::Transport(t)) => {
                let msg = format!("Failed to reach MinerU OCR URL: {t}");
                let diag = json!({
                    "level": 2,
                    "passed": false,
                    "provider": "mineru",
                    "endpoint": mineru_endpoint,
                    "error": msg,
                    "fix": "Check network connection and MinerU API URL in PaperForge Settings",
                });
                let out = json!({
                    "ok": false,
                    "command": "ocr test-connection",
                    "version": PF_VERSION,
                    "data": diag,
                    "error": {
                        "code": "VALIDATION_ERROR",
                        "message": msg,
                        "details": {},
                    },
                });
                return (1, format!("{out}\n"), String::new());
            }
        };

        let (passed, diag) = match status {
            401 | 403 => (
                false,
                json!({
                    "level": 2,
                    "passed": false,
                    "provider": "mineru",
                    "endpoint": mineru_endpoint,
                    "error": format!("MinerU API returned {status} Unauthorized"),
                    "fix": "MinerU API token is invalid. Update OCR API Key in PaperForge Settings or run `paperforge auth set ocr --stdin --replace`",
                }),
            ),
            s if s >= 500 => (
                false,
                json!({
                    "level": 2,
                    "passed": false,
                    "provider": "mineru",
                    "endpoint": mineru_endpoint,
                    "error": format!("MinerU API returned {s}"),
                    "fix": "MinerU OCR provider is experiencing issues. Retry later.",
                }),
            ),
            400 | 422 => (
                false,
                json!({
                    "level": 2,
                    "passed": false,
                    "provider": "mineru",
                    "endpoint": mineru_endpoint,
                    "status": status,
                    "error": format!("MinerU API returned HTTP {status} on probe request"),
                    "fix": "Verify MinerU API URL and token with a live probe request.",
                }),
            ),
            200 => {
                let parsed = serde_json::from_str::<Value>(&body_text).ok();
                let api_code = parsed
                    .as_ref()
                    .and_then(|v| v.get("code"))
                    .and_then(Value::as_i64);
                let api_msg = parsed
                    .as_ref()
                    .and_then(|v| v.get("msg").or_else(|| v.get("message")))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if parsed.is_none() {
                    (
                        false,
                        json!({
                            "level": 2,
                            "passed": false,
                            "provider": "mineru",
                            "endpoint": mineru_endpoint,
                            "error": "MinerU API returned non-JSON HTTP 200 response",
                            "fix": "Check MinerU API URL in PaperForge Settings.",
                        }),
                    )
                } else if !matches!(api_code, Some(0) | Some(200)) {
                    (
                        false,
                        json!({
                            "level": 2,
                            "passed": false,
                            "provider": "mineru",
                            "endpoint": mineru_endpoint,
                            "api_code": api_code,
                            "error": format!(
                                "MinerU API error (code {:?}): {}",
                                api_code,
                                if api_msg.is_empty() { "rejected request" } else { api_msg }
                            ),
                            "fix": "MinerU API token or endpoint rejected the probe. Update OCR API Key in PaperForge Settings.",
                        }),
                    )
                } else {
                    (
                        true,
                        json!({
                            "level": 3,
                            "passed": true,
                            "provider": "mineru",
                            "endpoint": mineru_endpoint,
                            "message": "All diagnostics passed. MinerU OCR is ready.",
                        }),
                    )
                }
            }
            other => (
                false,
                json!({
                    "level": 2,
                    "passed": false,
                    "provider": "mineru",
                    "endpoint": mineru_endpoint,
                    "error": format!("MinerU API returned {other}"),
                    "fix": "Check MinerU API URL and token in PaperForge Settings.",
                }),
            ),
        };

        return if passed {
            let out = pf_ok("ocr test-connection", diag);
            (0, format!("{out}\n"), String::new())
        } else {
            let msg = diag["error"]
                .as_str()
                .unwrap_or("MinerU OCR check failed")
                .to_string();
            let out = json!({
                "ok": false,
                "command": "ocr test-connection",
                "version": PF_VERSION,
                "data": diag,
                "error": {
                    "code": "VALIDATION_ERROR",
                    "message": msg,
                    "details": {},
                },
            });
            (1, format!("{out}\n"), String::new())
        };
    }

    let Some(token) = auth_ops::read_secret_with_fallback("ocr", Some(&ocr_profile)) else {
        let diag = json!({
            "level": 1,
            "passed": false,
            "provider": ocr_provider,
            "error": "OCR credential not found",
            "fix": "Run `paperforge auth set ocr --stdin` or supply PAPERFORGE_CREDENTIAL_OCR__DEFAULT, then re-run `paperforge ocr --diagnose`",
        });
        let out = json!({
            "ok": false,
            "command": "ocr test-connection",
            "version": PF_VERSION,
            "data": diag,
            "error": {
                "code": "VALIDATION_ERROR",
                "message": "OCR credential not found",
                "details": {},
            },
        });
        return (1, format!("{out}\n"), String::new());
    };

    if offline {
        let out = pf_ok(
            "ocr test-connection",
            json!({
                "level": 3,
                "passed": true,
                "provider": ocr_provider,
                "message": "Offline mode: remote reachability check skipped.",
            }),
        );
        return (0, format!("{out}\n"), String::new());
    }

    let agent = crate::platform::http_agent_builder(Duration::from_secs(10), Some(&job_url)).build();
    let body = json!({ "model": ocr_model }).to_string();
    let resp = agent
        .post(&job_url)
        .set("Authorization", &format!("bearer {token}"))
        .set("Content-Type", "application/json")
        .send_string(&body);

    let (status, body_text) = match resp {
        Ok(r) => (r.status(), r.into_string().unwrap_or_default()),
        Err(ureq::Error::Status(code, r)) => (code, r.into_string().unwrap_or_default()),
        Err(ureq::Error::Transport(t)) => {
            let msg = format!("Failed to reach OCR URL: {t}");
            let diag = json!({
                "level": 2,
                "passed": false,
                "provider": ocr_provider,
                "error": msg,
                "fix": "Check network connection and PaddleOCR Job URL in PaperForge Settings",
            });
            let out = json!({
                "ok": false,
                "command": "ocr test-connection",
                "version": PF_VERSION,
                "data": diag,
                "error": {
                    "code": "VALIDATION_ERROR",
                    "message": msg,
                    "details": {},
                },
            });
            return (1, format!("{out}\n"), String::new());
        }
    };

    let (passed, diag) = match status {
        401 | 403 => (
            false,
            json!({
                "level": 2,
                "passed": false,
                "provider": ocr_provider,
                "error": format!("URL returned {status} Unauthorized"),
                "fix": "PaddleOCR API token is invalid or forbidden. Update OCR API Key in PaperForge Settings or run `paperforge auth set ocr --stdin --replace`",
            }),
        ),
        s if s >= 500 => (
            false,
            json!({
                "level": 2,
                "passed": false,
                "provider": ocr_provider,
                "error": format!("URL returned {s}"),
                "fix": "OCR provider is experiencing issues. Retry later with `paperforge ocr --diagnose`",
            }),
        ),
        400 | 422 => (
            false,
            json!({
                "level": 2,
                "passed": false,
                "provider": ocr_provider,
                "status": status,
                "error": format!("OCR endpoint returned HTTP {status} on probe request"),
                "fix": "Check PaddleOCR Job URL and token in PaperForge Settings, or run `paperforge ocr --diagnose --live`.",
            }),
        ),
        200 => {
            let parsed = serde_json::from_str::<Value>(&body_text).ok();
            let api_code = parsed
                .as_ref()
                .and_then(|v| v.get("code").or_else(|| v.get("errorCode")))
                .and_then(Value::as_i64);
            let error_field = parsed
                .as_ref()
                .and_then(|v| v.get("error").or_else(|| v.get("errorMsg")))
                .and_then(Value::as_str)
                .unwrap_or("");
            let is_ok_msg = matches!(
                error_field.trim().to_ascii_lowercase().as_str(),
                "" | "ok" | "success"
            );
            if parsed.is_none() {
                (
                    false,
                    json!({
                        "level": 2,
                        "passed": false,
                        "provider": ocr_provider,
                        "error": "OCR endpoint returned non-JSON HTTP 200 response",
                        "fix": "Check PaddleOCR Job URL in PaperForge Settings.",
                    }),
                )
            } else if api_code.is_some_and(|c| c != 0 && c != 200)
                || (api_code.is_none() && !is_ok_msg)
            {
                (
                    false,
                    json!({
                        "level": 2,
                        "passed": false,
                        "provider": ocr_provider,
                        "api_code": api_code,
                        "error": format!("OCR API error (code {:?}): {error_field}", api_code),
                        "fix": "PaddleOCR API rejected the probe request. Verify your token and URL.",
                    }),
                )
            } else {
                (
                    true,
                    json!({
                        "level": 3,
                        "passed": true,
                        "provider": ocr_provider,
                        "message": "All diagnostics passed. OCR is ready.",
                    }),
                )
            }
        }
        other => (
            false,
            json!({
                "level": 2,
                "passed": false,
                "provider": ocr_provider,
                "error": format!("URL returned {other}"),
                "fix": "Check PaddleOCR Job URL in PaperForge Settings (or run `paperforge config set paddleocr_job_url <URL>`)",
            }),
        ),
    };

    if passed {
        let out = pf_ok("ocr test-connection", diag);
        (0, format!("{out}\n"), String::new())
    } else {
        let msg = diag["error"]
            .as_str()
            .unwrap_or("OCR check failed")
            .to_string();
        let out = json!({
            "ok": false,
            "command": "ocr test-connection",
            "version": PF_VERSION,
            "data": diag,
            "error": {
                "code": "VALIDATION_ERROR",
                "message": msg,
                "details": {},
            },
        });
        (1, format!("{out}\n"), String::new())
    }
}

// ── Embed status, test-connection, list-models ─────────────────────────────

fn read_build_state(conn: &Connection) -> Value {
    let cols = table_cols(conn, "build_state");
    if cols.is_empty() {
        return json!({"status": "idle", "current": 0, "total": 0});
    }
    if cols.contains("key") && cols.contains("value") {
        let mut map: HashMap<String, String> = HashMap::new();
        if let Ok(mut st) = conn.prepare("SELECT key, value FROM build_state") {
            if let Ok(mut rows) = st.query([]) {
                while let Ok(Some(r)) = rows.next() {
                    if let (Ok(k), Ok(v)) = (r.get::<_, String>(0), r.get::<_, String>(1)) {
                        map.insert(k, v);
                    }
                }
            }
        }
        let status = map.get("status").cloned().unwrap_or_else(|| "idle".into());
        let current = map
            .get("current")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let total = map
            .get("total")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let mut obj = Map::new();
        obj.insert("status".into(), Value::String(status));
        obj.insert("current".into(), json!(current));
        obj.insert("total".into(), json!(total));
        if let Some(m) = map.get("message") {
            obj.insert("message".into(), Value::String(m.clone()));
        }
        if let Some(pid) = map.get("pid").and_then(|s| s.parse::<i64>().ok()) {
            obj.insert("pid".into(), json!(pid));
        }
        return Value::Object(obj);
    }
    json!({"status": "idle", "current": 0, "total": 0})
}

fn extract_vec_dimension(conn: &Connection) -> i64 {
    let Ok(sql) = conn.query_row(
        "SELECT sql FROM sqlite_master WHERE name='vec_body' AND type='table'",
        [],
        |r| r.get::<_, String>(0),
    ) else {
        return 0;
    };
    if let Some(idx) = sql.to_ascii_lowercase().find("float[") {
        let rest = &sql[idx + 6..];
        if let Some(end) = rest.find(']') {
            return rest[..end].trim().parse::<i64>().unwrap_or(0);
        }
    }
    0
}

fn compute_embed_status(vault: &Path) -> Value {
    let (engine_dir, _ocr, _idx) = resolve_engine_and_ocr(vault);
    let db_path = engine_dir.join("indexes").join("paperforge.db");
    let embed_db_path = engine_dir.join("indexes").join("embed.db");
    let db_exists = db_path.is_file();
    let embed_snap = crate::embed_bridge::read_embed_db_coverage_from_path(&embed_db_path);
    let embed_db_exists = embed_snap.has_vectors() || embed_snap.size_bytes > 4096;
    let embed_db_size_bytes = embed_snap.size_bytes;

    let (vault_configured, provider_type, mut model, local_enabled, api_base, emb_profile) =
        match load_canonical_config(vault) {
            Ok(cfg) => (
                true,
                cfg_str(&cfg.doc, "vector_db_provider_type"),
                cfg_str(&cfg.doc, "vector_db_api_model"),
                cfg_bool(&cfg.doc, "local_embedding_enabled"),
                cfg_str(&cfg.doc, "vector_db_api_base"),
                cfg_str(&cfg.doc, "embedding_profile"),
            ),
            Err(_) => (
                false,
                "onnx_local".to_string(),
                "potion-multilingual-128M".to_string(),
                true,
                String::new(),
                "default".to_string(),
            ),
        };

    let mut chunk_count = 0i64;
    let mut body_chunk_count = 0i64;
    let mut object_chunk_count = 0i64;
    let mut valid_body = 0i64;
    let mut valid_object = 0i64;
    let mut dimension = 0i64;
    let mut healthy = true;
    let mut corrupted = false;
    let mut error = String::new();
    let mut build_state = json!({"status": "idle", "current": 0, "total": 0});

    if let Some(conn) = open_ro(&db_path) {
        build_state = read_build_state(&conn);
        if embed_snap.has_vectors() {
            body_chunk_count = embed_snap.body_units;
            object_chunk_count = embed_snap.object_units;
            valid_body = embed_snap.body_units;
            valid_object = embed_snap.object_units;
            dimension = if embed_snap.dimension > 0 {
                embed_snap.dimension
            } else {
                extract_vec_dimension(&conn)
            };
            if !embed_snap.model.is_empty() {
                model = embed_snap.model.clone();
            }
        } else {
            if !table_cols(&conn, "vec_fulltext_meta").is_empty() {
                chunk_count = conn
                    .query_row("SELECT COUNT(*) FROM vec_fulltext_meta", [], |r| r.get(0))
                    .unwrap_or(0);
            }
            if !table_cols(&conn, "vec_body_meta").is_empty() {
                body_chunk_count = conn
                    .query_row("SELECT COUNT(*) FROM vec_body_meta", [], |r| r.get(0))
                    .unwrap_or(0);
                valid_body = conn
                    .query_row(
                        "SELECT COUNT(*) FROM vec_body_meta WHERE unit_id <> ''",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
            }
            if !table_cols(&conn, "vec_objects_meta").is_empty() {
                object_chunk_count = conn
                    .query_row("SELECT COUNT(*) FROM vec_objects_meta", [], |r| r.get(0))
                    .unwrap_or(0);
                valid_object = conn
                    .query_row(
                        "SELECT COUNT(*) FROM vec_objects_meta WHERE unit_id <> ''",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
            }
            dimension = extract_vec_dimension(&conn);
        }
    } else if embed_snap.has_vectors() {
        body_chunk_count = embed_snap.body_units;
        object_chunk_count = embed_snap.object_units;
        valid_body = embed_snap.body_units;
        valid_object = embed_snap.object_units;
        dimension = embed_snap.dimension;
        if !embed_snap.model.is_empty() {
            model = embed_snap.model.clone();
        }
    } else if db_path.exists() {
        healthy = false;
        corrupted = true;
        error = "unable to open paperforge.db read-only".into();
    }

    let raw_total = body_chunk_count + object_chunk_count;
    let total_valid = valid_body + valid_object;
    let bs_status = build_state["status"].as_str().unwrap_or("idle");
    let vector_state = if corrupted {
        "stale"
    } else if total_valid > 0 || embed_db_exists {
        "ready"
    } else if raw_total > 0 {
        "stale"
    } else if matches!(bs_status, "running" | "interrupted" | "failed") {
        "stale"
    } else if bs_status == "completed" {
        "ready"
    } else {
        "not_built"
    };

    let is_local = is_local_embedding_mode(&provider_type, &api_base, local_enabled);
    if is_local
        && embed_snap.model.is_empty()
        && (model.is_empty() || model == "text-embedding-3-small")
    {
        model = "potion-multilingual-128M".to_string();
    }
    let embed_bin = resolve_embed_binary();
    let models_dir = default_models_dir();
    let local_model_ready = models_dir.as_deref().is_some_and(has_local_model_files);
    let api_ready = is_ollama_url(&api_base)
        || auth_ops::read_secret_with_fallback("embedding", Some(&emb_profile)).is_some();
    let vector_available = if !vault_configured {
        false
    } else if is_local {
        embed_bin.is_some() && local_model_ready
    } else {
        api_ready
    };
    if !vault_configured {
        healthy = false;
        if error.is_empty() {
            error = "vault not initialized (paperforge.json not found or invalid)".into();
        }
    } else if !corrupted
        && !embed_db_exists
        && total_valid == 0
        && bs_status != "completed"
        && embed_bin.is_none()
        && !api_ready
    {
        healthy = false;
        if error.is_empty() {
            error =
                "embedding runtime unavailable (no paperforge-embed binary, embed.db, or API key)"
                    .into();
        }
    }

    json!({
        "db_exists": db_exists,
        "embed_db_exists": embed_db_exists,
        "embed_db_size_bytes": embed_db_size_bytes,
        "chunk_count": chunk_count,
        "body_chunk_count": body_chunk_count,
        "object_chunk_count": object_chunk_count,
        "total_chunks": raw_total,
        "dimension": dimension,
        "model": model,
        "mode": if is_local { "local_onnx" } else { "api" },
        "provider_type": provider_type,
        "local_embedding_enabled": local_enabled,
        "local_model_ready": local_model_ready,
        "embed_binary_available": embed_bin.is_some(),
        "healthy": healthy,
        "corrupted": corrupted,
        "error": error,
        "valid_body_chunk_count": valid_body,
        "valid_object_chunk_count": valid_object,
        "valid_total_chunks": total_valid,
        "vector_state": vector_state,
        "identity_changed": false,
        "vector_available": vector_available,
        "build_state": build_state,
    })
}

fn handle_embed_test_connection(vault: &Path) -> (i32, String, String) {
    let t0 = Instant::now();
    let (provider_type, model, api_base, emb_profile, local_enabled) =
        match load_canonical_config(vault) {
            Ok(cfg) => (
                cfg_str(&cfg.doc, "vector_db_provider_type"),
                cfg_str(&cfg.doc, "vector_db_api_model"),
                cfg_str(&cfg.doc, "vector_db_api_base"),
                cfg_str(&cfg.doc, "embedding_profile"),
                cfg_bool(&cfg.doc, "local_embedding_enabled"),
            ),
            Err(issue) => {
                return (
                    1,
                    format!("{}\n", issue.to_pf_error("embed test-connection")),
                    String::new(),
                );
            }
        };

    let is_local = is_local_embedding_mode(&provider_type, &api_base, local_enabled);
    if is_local {
        let local_model = if model.is_empty() || model == "text-embedding-3-small" {
            "potion-multilingual-128M".to_string()
        } else {
            model
        };
        let bin = resolve_embed_binary();
        let models_dir = default_models_dir();
        let has_model = models_dir.as_deref().is_some_and(has_local_model_files);
        let latency_ms = (t0.elapsed().as_secs_f64() * 10000.0).round() / 10.0;
        if bin.is_some() && has_model {
            let out = pf_ok(
                "embed test-connection",
                json!({
                    "model": local_model,
                    "base_url": if api_base.is_empty() { "local://model2vec".into() } else { api_base },
                    "dimension": 0,
                    "latency_ms": latency_ms,
                    "local_ready": true,
                }),
            );
            return (0, format!("{out}\n"), String::new());
        }
        let msg = if bin.is_none() {
            "paperforge-embed binary not found for local embedding".to_string()
        } else {
            "local embedding model files not found under ~/.paperforge/models".to_string()
        };
        let out = pf_err(
            "embed test-connection",
            "VALIDATION_ERROR",
            &msg,
            json!({}),
            &[],
        );
        return (1, format!("{out}\n"), String::new());
    }

    let base_trimmed = api_base.trim().trim_end_matches('/');
    let effective_base = if base_trimmed.is_empty() {
        "https://api.openai.com/v1"
    } else {
        base_trimmed
    };
    let endpoint = if effective_base.to_ascii_lowercase().ends_with("/embeddings") {
        effective_base.to_string()
    } else {
        format!("{effective_base}/embeddings")
    };

    let api_key = auth_ops::read_secret_with_fallback("embedding", Some(&emb_profile));
    let body = json!({
        "model": model,
        "input": "paperforge connection probe",
    })
    .to_string();

    let agent =
        crate::platform::http_agent_builder(Duration::from_secs(15), Some(&endpoint)).build();
    let mut req = agent
        .post(&endpoint)
        .set("Content-Type", "application/json")
        .set("Accept", "application/json");
    if let Some(ref key) = api_key {
        req = req.set("Authorization", &format!("Bearer {key}"));
    }

    let resp = req.send_string(&body);
    let latency_ms = (t0.elapsed().as_secs_f64() * 10000.0).round() / 10.0;

    let resp_text = match resp {
        Ok(r) => match r.into_string() {
            Ok(s) => s,
            Err(e) => {
                let out = pf_err(
                    "embed test-connection",
                    "VALIDATION_ERROR",
                    &format!("Failed to read embedding response: {e}"),
                    json!({}),
                    &[],
                );
                return (1, format!("{out}\n"), String::new());
            }
        },
        Err(ureq::Error::Status(code, r)) => {
            let err_body = r.into_string().unwrap_or_default();
            let snippet: String = err_body.chars().take(160).collect();
            let out = pf_err(
                "embed test-connection",
                "VALIDATION_ERROR",
                &format!("Embedding endpoint returned HTTP {code}: {snippet}"),
                json!({"status": code, "base_url": effective_base}),
                &[],
            );
            return (1, format!("{out}\n"), String::new());
        }
        Err(ureq::Error::Transport(t)) => {
            let out = pf_err(
                "embed test-connection",
                "VALIDATION_ERROR",
                &format!("Embedding connection failed: {t}"),
                json!({"base_url": effective_base}),
                &[],
            );
            return (1, format!("{out}\n"), String::new());
        }
    };

    let parsed: Value = match serde_json::from_str(&resp_text) {
        Ok(v) => v,
        Err(e) => {
            let out = pf_err(
                "embed test-connection",
                "VALIDATION_ERROR",
                &format!("Invalid JSON from embedding endpoint: {e}"),
                json!({}),
                &[],
            );
            return (1, format!("{out}\n"), String::new());
        }
    };

    let dim = parsed
        .get("data")
        .and_then(|d| d.as_array())
        .and_then(|arr| arr.first())
        .and_then(|it| it.get("embedding"))
        .and_then(|e| e.as_array())
        .map(|arr| arr.len())
        .unwrap_or(0);

    let data = json!({
        "model": model,
        "base_url": effective_base,
        "dimension": dim,
        "latency_ms": latency_ms,
    });
    if dim > 0 {
        let out = pf_ok("embed test-connection", data);
        (0, format!("{out}\n"), String::new())
    } else {
        let out = json!({
            "ok": false,
            "command": "embed test-connection",
            "version": PF_VERSION,
            "data": data,
            "error": {
                "code": "VALIDATION_ERROR",
                "message": "Embedding provider returned empty vector.",
                "details": {},
            },
        });
        (1, format!("{out}\n"), String::new())
    }
}

fn handle_embed_list_models(vault: &Path, base_override: Option<&str>) -> (i32, String, String) {
    let (cfg_base, emb_profile) = match load_canonical_config(vault) {
        Ok(cfg) => (
            cfg_str(&cfg.doc, "vector_db_api_base"),
            cfg_str(&cfg.doc, "embedding_profile"),
        ),
        Err(_) => (String::new(), "default".to_string()),
    };
    let mut raw = base_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&cfg_base)
        .trim_end_matches('/')
        .to_string();
    if raw.to_ascii_lowercase().ends_with("/embeddings") {
        let new_len = raw.len() - "/embeddings".len();
        raw.truncate(new_len);
        raw = raw.trim_end_matches('/').to_string();
    }

    if is_ollama_url(&raw) {
        let tags_url = format!("{}/api/tags", ollama_origin(&raw));
        let agent =
            crate::platform::http_agent_builder(Duration::from_secs(5), Some(&tags_url)).build();
        let data = match agent
            .get(&tags_url)
            .set("Accept", "application/json")
            .call()
        {
            Ok(resp) => {
                let text = resp.into_string().unwrap_or_default();
                match serde_json::from_str::<Value>(&text) {
                    Ok(payload) => {
                        let names: Vec<String> = payload
                            .get("models")
                            .and_then(|m| m.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|it| it.get("name").and_then(|n| n.as_str()))
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(String::from)
                                    .collect()
                            })
                            .unwrap_or_default();
                        let emb: Vec<String> = names
                            .iter()
                            .filter(|n| is_embedding_model_id(n))
                            .cloned()
                            .collect();
                        json!({
                            "source": "ollama",
                            "base_url": raw,
                            "reachable": true,
                            "models": names,
                            "embedding_models": emb,
                        })
                    }
                    Err(e) => {
                        let msg: String =
                            format!("ollama_offline: {e}").chars().take(136).collect();
                        json!({
                            "source": "ollama",
                            "base_url": raw,
                            "reachable": false,
                            "models": [],
                            "embedding_models": [],
                            "error": msg,
                        })
                    }
                }
            }
            Err(e) => {
                let msg: String = format!("ollama_offline: {e}").chars().take(136).collect();
                json!({
                    "source": "ollama",
                    "base_url": raw,
                    "reachable": false,
                    "models": [],
                    "embedding_models": [],
                    "error": msg,
                })
            }
        };
        let out = pf_ok("embed list-models", data);
        return (0, format!("{out}\n"), String::new());
    }

    if raw.is_empty() {
        let out = pf_ok(
            "embed list-models",
            json!({
                "source": "openai_compatible",
                "base_url": raw,
                "reachable": false,
                "models": [],
                "embedding_models": [],
                "error": "missing_base_url",
            }),
        );
        return (0, format!("{out}\n"), String::new());
    }

    let models_url = format!("{raw}/models");
    let agent =
        crate::platform::http_agent_builder(Duration::from_secs(8), Some(&models_url)).build();
    let mut req = agent.get(&models_url).set("Accept", "application/json");
    if let Some(key) = auth_ops::read_secret_with_fallback("embedding", Some(&emb_profile)) {
        req = req.set("Authorization", &format!("Bearer {key}"));
    }

    let data = match req.call() {
        Ok(resp) => {
            let text = resp.into_string().unwrap_or_default();
            match serde_json::from_str::<Value>(&text) {
                Ok(payload) => {
                    let mut set: Vec<String> = payload
                        .get("data")
                        .and_then(|d| d.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|it| it.get("id").and_then(|n| n.as_str()))
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(String::from)
                                .collect()
                        })
                        .unwrap_or_default();
                    set.sort();
                    set.dedup();
                    let emb: Vec<String> = set
                        .iter()
                        .filter(|n| is_embedding_model_id(n))
                        .cloned()
                        .collect();
                    let limited: Vec<String> = set.into_iter().take(100).collect();
                    json!({
                        "source": "openai_compatible",
                        "base_url": raw,
                        "reachable": true,
                        "models": limited,
                        "embedding_models": emb,
                    })
                }
                Err(e) => {
                    let msg: String = e.to_string().chars().take(160).collect();
                    json!({
                        "source": "openai_compatible",
                        "base_url": raw,
                        "reachable": false,
                        "models": [],
                        "embedding_models": [],
                        "error": msg,
                    })
                }
            }
        }
        Err(e) => {
            let msg: String = e.to_string().chars().take(160).collect();
            json!({
                "source": "openai_compatible",
                "base_url": raw,
                "reachable": false,
                "models": [],
                "embedding_models": [],
                "error": msg,
            })
        }
    };
    let out = pf_ok("embed list-models", data);
    (0, format!("{out}\n"), String::new())
}

// ── Native capability probes (`probe <module|all> --json`) ─────────────────

fn probe_installation_native(python_available: bool) -> Value {
    let embed_bin = resolve_embed_binary();
    let mut env = build_envelope(
        "installation",
        "ready",
        "ok",
        "installation.ready",
        &format!("PaperForge native daemon v{PF_VERSION} is active"),
        "ready",
        "required",
        false,
        Value::Null,
        false,
        None,
        TTL_INSTALLATION,
        vec![],
    );
    if let Some(m) = env.as_object_mut() {
        m.insert(
            "details".into(),
            json!({
                "engine": "rust_native",
                "daemon_version": PF_VERSION,
                "python_available": python_available,
                "embed_binary_available": embed_bin.is_some(),
            }),
        );
    }
    env
}

fn has_zotero_scope(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || matches!(trimmed.to_ascii_lowercase().as_str(), "null" | "none") {
        return false;
    }
    if trimmed.starts_with('[') {
        return serde_json::from_str::<Value>(trimmed)
            .ok()
            .and_then(|v| v.as_array().cloned())
            .is_some_and(|arr| {
                arr.iter()
                    .any(|x| x.as_str().is_some_and(|s| !s.trim().is_empty()))
            });
    }
    trimmed.split(',').any(|s| !s.trim().is_empty())
}

fn probe_library_native(vault: &Path, last_exit_code: Option<i32>) -> Value {
    let cfg = match load_canonical_config(vault) {
        Ok(c) => c,
        Err(ConfigIssue::NotFound(_)) => {
            return build_envelope(
                "library",
                "missing_input",
                "warning",
                "library.config_missing",
                "paperforge.json not found — cannot check library configuration",
                "setup_required",
                "required",
                false,
                build_action("library.configure", "set_config", "Set config", "module", 1),
                false,
                None,
                TTL_LIBRARY,
                vec![],
            );
        }
        Err(ConfigIssue::MigrationRequired(keys)) => {
            return build_envelope(
                "library",
                "needs_action",
                "warning",
                "library.config_migration_required",
                &format!(
                    "paperforge.json requires schema v2 migration (legacy keys: {})",
                    keys.join(", ")
                ),
                "setup_required",
                "required",
                true,
                build_action("library.setup", "setup", "Migrate config", "module", 1),
                false,
                None,
                TTL_LIBRARY,
                vec![],
            );
        }
        Err(_) => {
            return build_envelope(
                "library",
                "unavailable",
                "error",
                "library.config_corrupt",
                "paperforge.json is corrupt — library sync cannot proceed",
                "setup_required",
                "required",
                true,
                build_action("library.setup", "setup", "Setup", "module", 1),
                false,
                None,
                TTL_LIBRARY,
                vec![],
            );
        }
    };

    let zotero_dir = cfg_str(&cfg.doc, "zotero_data_dir");
    if zotero_dir.is_empty() {
        return build_envelope(
            "library",
            "missing_input",
            "warning",
            "library.zotero_missing",
            "Zotero data directory not configured",
            "setup_required",
            "required",
            false,
            build_action(
                "library.configure",
                "set_config",
                "Configure Zotero",
                "module",
                1,
            ),
            false,
            None,
            TTL_LIBRARY,
            vec![],
        );
    }
    let zp = crate::config_ops::expand_tilde(&zotero_dir);
    let zotero_path = if zp.is_absolute() { zp } else { vault.join(zp) };
    if !zotero_path.exists() {
        return build_envelope(
            "library",
            "missing_input",
            "error",
            "library.zotero_not_found",
            &format!("Zotero data directory not found: {zotero_dir}"),
            "setup_required",
            "required",
            true,
            build_action(
                "library.configure",
                "set_config",
                "Configure Zotero",
                "module",
                1,
            ),
            false,
            None,
            TTL_LIBRARY,
            vec![],
        );
    }

    if let Some(code) = last_exit_code {
        if code != 0 {
            return build_envelope(
                "library",
                "needs_action",
                "error",
                "library.sync_failed",
                &format!("Library sync failed (exit code {code}) — re-run or check logs"),
                "action_required",
                "required",
                true,
                build_action("library.sync", "sync", "Sync library", "module", 1),
                false,
                None,
                TTL_LIBRARY,
                vec![],
            );
        }
    }

    let zmode = cfg_str(&cfg.doc, "zotero_source_mode").to_ascii_lowercase();
    if zmode == "sqlite" && zotero_path.join("zotero.sqlite").is_file() {
        let sel = cfg_str(&cfg.doc, "zotero_selected_collections");
        if !has_zotero_scope(&sel) {
            return build_envelope(
                "library",
                "missing_input",
                "warning",
                "library.zotero_scope_required",
                "Zotero directory is connected, but no collection scope or full-library authorization is selected",
                "setup_required",
                "required",
                false,
                build_action("library.configure", "set_config", "Select Zotero folders", "module", 1),
                false,
                None,
                TTL_LIBRARY,
                vec![],
            );
        }
    }

    let (_engine_dir, _ocr_root, index_path) = resolve_engine_and_ocr(vault);
    if !index_path.is_file() {
        return build_envelope(
            "library",
            "needs_action",
            "warning",
            "library.index_missing",
            "Canonical index has not been built — run sync",
            "action_required",
            "required",
            false,
            build_action("library.sync", "sync", "Sync library", "module", 1),
            false,
            None,
            TTL_LIBRARY,
            vec![],
        );
    }

    let Some(envelope_val) = read_json_file(&index_path) else {
        return build_envelope(
            "library",
            "unknown",
            "unknown",
            "library.index_validation_failed",
            "Library index validation failed — probe to retry",
            "detection_failed",
            "required",
            false,
            build_action("library.probe", "probe", "Retry", "module", 1),
            false,
            None,
            TTL_LIBRARY,
            vec![],
        );
    };

    if envelope_val.is_array() {
        return build_envelope(
            "library",
            "needs_action",
            "warning",
            "library.index_legacy",
            "Canonical index is in legacy format — run sync to migrate",
            "action_required",
            "required",
            true,
            build_action("library.sync", "sync", "Sync library", "module", 1),
            false,
            None,
            TTL_LIBRARY,
            vec![],
        );
    }

    let paper_count = envelope_val
        .get("paper_count")
        .and_then(|v| v.as_i64())
        .or_else(|| {
            envelope_val
                .get("items")
                .and_then(|v| v.as_array())
                .map(|a| a.len() as i64)
        })
        .unwrap_or(0);

    let mut env = build_envelope(
        "library",
        "ready",
        "ok",
        "library.ready",
        &format!("Library synced and index is available ({paper_count} papers)"),
        "ready",
        "required",
        false,
        Value::Null,
        false,
        None,
        TTL_LIBRARY,
        vec![],
    );
    if let Some(m) = env.as_object_mut() {
        m.insert("details".into(), json!({ "paper_count": paper_count }));
    }
    env
}

fn probe_ocr_native(vault: &Path) -> Value {
    let cfg = match load_canonical_config(vault) {
        Ok(c) => c,
        Err(ConfigIssue::NotFound(_)) | Err(ConfigIssue::MigrationRequired(_)) => {
            return build_envelope(
                "ocr",
                "missing_input",
                "warning",
                "ocr.config_missing",
                "paperforge.json not found — cannot check OCR configuration",
                "not_enabled",
                "optional",
                false,
                build_action("ocr.enable", "set_config", "Enable OCR", "module", 1),
                false,
                None,
                TTL_OCR,
                vec![],
            );
        }
        Err(_) => {
            return build_envelope(
                "ocr",
                "unavailable",
                "error",
                "ocr.config_corrupt",
                "paperforge.json is corrupt — OCR cannot proceed",
                "setup_required",
                "optional",
                true,
                build_action("ocr.setup", "setup", "Setup", "module", 1),
                false,
                None,
                TTL_OCR,
                vec![],
            );
        }
    };

    let ocr_provider = cfg_str(&cfg.doc, "ocr_provider").to_ascii_lowercase();
    let is_local_native_pdf = ocr_provider == "native_pdf";
    let ocr_rs_bin = crate::tool_bridges::resolve_sibling_ocr_rs_bin(None);
    let ocr_profile = cfg_str(&cfg.doc, "ocr_profile");
    let has_key = (ocr_provider == "mineru"
        && ["MINERU_API_KEY", "MINERU_TOKEN", "PAPERFORGE_OCR_API_KEY"]
            .iter()
            .any(|k| env::var(k).ok().is_some_and(|v| !v.trim().is_empty())))
        || auth_ops::read_secret_with_fallback("ocr", Some(&ocr_profile)).is_some();

    let rows = collect_ocr_rows(vault, None);
    let mut total_rows = 0usize;
    let mut with_pdf = 0usize;
    let mut no_pdf = 0usize;
    let mut pdf_missing = 0usize;
    let mut parsed = 0usize;
    let mut pending = 0usize;
    let mut failed = 0usize;
    let mut local_rebuildable = 0usize;
    for r in &rows {
        if r.get("in_library").and_then(|v| v.as_bool()) == Some(false) {
            continue;
        }
        total_rows += 1;
        let status = r.get("status").and_then(|v| v.as_str()).unwrap_or("");
        let issue = r.get("source_issue").and_then(|v| v.as_str()).unwrap_or("");
        if r.get("derived_stale").and_then(|v| v.as_bool()) == Some(true) {
            local_rebuildable += 1;
        }
        if issue == "no_pdf" || status == "nopdf" {
            no_pdf += 1;
            continue;
        }
        if issue == "pdf_missing" {
            pdf_missing += 1;
            continue;
        }
        with_pdf += 1;
        if matches!(status, "done" | "done_degraded") {
            parsed += 1;
        } else if matches!(
            status,
            "failed" | "error" | "fatal_error" | "retryable_error"
        ) {
            failed += 1;
        } else if status == "pending" {
            pending += 1;
        }
    }

    let ocr_counts = json!({
        "total_rows": total_rows,
        "with_pdf": with_pdf,
        "no_pdf": no_pdf,
        "pdf_missing": pdf_missing,
        "parsed": parsed,
        "pending": pending,
        "failed": failed,
        "local_rebuildable": local_rebuildable,
    });

    let mut env = if failed > 0 {
        build_envelope(
            "ocr",
            "needs_action",
            "warning",
            "ocr.failed",
            &format!("OCR failed for {failed} paper(s) — re-run to process"),
            "action_required",
            "optional",
            true,
            build_action("ocr.run", "run", "Run OCR", "module", 1),
            true,
            Some("Failed OCR papers cannot be read or searched until reprocessed"),
            TTL_OCR,
            vec![],
        )
    } else if is_local_native_pdf && ocr_rs_bin.is_none() {
        build_envelope(
            "ocr",
            "missing_input",
            "warning",
            "ocr.binary_missing",
            "Local native_pdf OCR selected, but paperforge-ocr-rs binary was not found",
            "not_enabled",
            "optional",
            false,
            build_action("ocr.configure", "set_config", "Configure OCR", "module", 1),
            false,
            None,
            TTL_OCR,
            vec![],
        )
    } else if !is_local_native_pdf && !has_key {
        build_envelope(
            "ocr",
            "missing_input",
            "warning",
            "ocr.api_key_missing",
            "OCR credential missing — run `paperforge auth set ocr --stdin` or set PAPERFORGE_CREDENTIAL_OCR__DEFAULT",
            "not_enabled",
            "optional",
            false,
            build_action("ocr.configure", "set_config", "Configure API key", "module", 1),
            false,
            None,
            TTL_OCR,
            vec![],
        )
    } else if pending > 0 {
        let msg = format!("{pending} of {with_pdf} papers have no OCR output yet — run OCR when you want them processed");
        build_envelope(
            "ocr",
            "ready",
            "ok",
            "ocr.pending",
            &msg,
            "ready",
            "optional",
            false,
            Value::Null,
            false,
            None,
            TTL_OCR,
            vec![json!({"level": "info", "message": msg})],
        )
    } else {
        build_envelope(
            "ocr",
            "ready",
            "ok",
            "ocr.ready",
            &format!("OCR pipeline functional ({parsed} papers processed)"),
            "ready",
            "optional",
            false,
            Value::Null,
            false,
            None,
            TTL_OCR,
            vec![],
        )
    };

    if let Some(m) = env.as_object_mut() {
        m.insert("ocr_counts".into(), ocr_counts);
        m.insert(
            "details".into(),
            json!({
                "api_key_configured": has_key,
                "ocr_provider": ocr_provider,
                "ocr_binary_available": ocr_rs_bin.is_some(),
            }),
        );
    }
    env
}

fn probe_memory_native(vault: &Path) -> Value {
    let cfg = match load_canonical_config(vault) {
        Ok(c) => c,
        Err(issue) => {
            return build_envelope(
                "memory",
                "missing_input",
                "warning",
                "memory.config_missing",
                &format!(
                    "paperforge.json unavailable ({}) — run config init/setup",
                    issue.code()
                ),
                "setup_required",
                "optional",
                false,
                build_action("foundation.setup", "setup", "Setup PaperForge", "module", 1),
                false,
                None,
                TTL_MEMORY,
                vec![],
            );
        }
    };

    let emb_profile = cfg_str(&cfg.doc, "embedding_profile");
    let api_key_configured =
        auth_ops::read_secret_with_fallback("embedding", Some(&emb_profile)).is_some();
    let provider_type = cfg_str(&cfg.doc, "vector_db_provider_type");
    let api_base = cfg_str(&cfg.doc, "vector_db_api_base");
    let local_enabled = cfg_bool(&cfg.doc, "local_embedding_enabled");
    let is_local = is_local_embedding_mode(&provider_type, &api_base, local_enabled);
    let embed_bin = resolve_embed_binary();
    let local_model_ready = default_models_dir()
        .as_deref()
        .is_some_and(has_local_model_files);
    let api_ready = is_ollama_url(&api_base) || api_key_configured;
    let provider_ready = if is_local {
        embed_bin.is_some() && local_model_ready
    } else {
        api_ready
    };

    let (engine_dir, _ocr_root, index_path) = resolve_engine_and_ocr(vault);
    let db_path = engine_dir.join("indexes").join("paperforge.db");
    let embed_db_path = engine_dir.join("indexes").join("embed.db");

    let paper_count_index = read_json_file(&index_path)
        .and_then(|v| {
            v.get("paper_count").and_then(|c| c.as_i64()).or_else(|| {
                v.get("items")
                    .and_then(|a| a.as_array())
                    .map(|a| a.len() as i64)
            })
        })
        .unwrap_or(0);

    if !db_path.is_file() {
        let mut env = build_envelope(
            "memory",
            "needs_action",
            "warning",
            "memory.db_missing",
            "Memory database has not been built yet",
            "action_required",
            "optional",
            false,
            build_action("memory.build", "run", "Build memory", "module", 1),
            false,
            None,
            TTL_MEMORY,
            vec![],
        );
        if let Some(m) = env.as_object_mut() {
            m.insert(
                "details".into(),
                json!({
                    "api_key_configured": api_key_configured,
                    "paper_count_db": 0,
                    "paper_count_index": paper_count_index,
                    "vector_count": 0,
                    "embed_db_exists": embed_db_path.is_file(),
                    "local_model_ready": local_model_ready,
                    "provider_ready": provider_ready,
                    "build_state": {"status": "idle", "current": 0, "total": 0},
                }),
            );
        }
        return env;
    }

    let Some(conn) = open_ro(&db_path) else {
        return build_envelope(
            "memory",
            "unavailable",
            "error",
            "memory.db_corrupt",
            "Memory database is corrupted or unreadable — rebuild required",
            "action_required",
            "optional",
            true,
            build_action("memory.rebuild", "run", "Rebuild memory", "module", 1),
            true,
            Some("Search and retrieval are unavailable until the database is rebuilt"),
            TTL_MEMORY,
            vec![],
        );
    };

    let paper_count_db: i64 = if !table_cols(&conn, "papers").is_empty() {
        conn.query_row("SELECT COUNT(*) FROM papers", [], |r| r.get(0))
            .unwrap_or(0)
    } else {
        0
    };
    let build_state = read_build_state(&conn);
    let embed_snap = crate::embed_bridge::read_embed_db_coverage_from_path(&embed_db_path);
    let vec_body_count: i64 = if embed_snap.has_vectors() {
        embed_snap.body_units
    } else if !table_cols(&conn, "vec_body_meta").is_empty() {
        conn.query_row(
            "SELECT COUNT(*) FROM vec_body_meta WHERE unit_id <> ''",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0)
    } else {
        0
    };
    let vec_ready = embed_snap.has_vectors() || vec_body_count > 0;
    let bs_status = build_state["status"].as_str().unwrap_or("idle");

    let mut env = if vec_ready || (bs_status == "completed" && provider_ready) {
        let mut notices = Vec::new();
        if !api_key_configured && !local_enabled {
            notices.push(json!({
                "level": "warning",
                "message": "API key not configured — search works, but the next rebuild needs one",
            }));
        }
        build_envelope(
            "memory",
            "ready",
            "ok",
            "memory.ready",
            &format!(
                "Memory database healthy ({paper_count_db} papers, {paper_count_index} indexed)"
            ),
            "ready",
            "optional",
            false,
            Value::Null,
            false,
            None,
            TTL_MEMORY,
            notices,
        )
    } else if bs_status == "failed" {
        build_envelope(
            "memory",
            "needs_action",
            "warning",
            "memory.vector_build_failed",
            "Last embedding attempt failed — resume to continue or rebuild",
            "action_required",
            "optional",
            false,
            build_action("embed.resume", "run", "Resume vector build", "module", 1),
            false,
            None,
            TTL_MEMORY,
            vec![],
        )
    } else if !provider_ready {
        build_envelope(
            "memory",
            "missing_input",
            "warning",
            "memory.unconfigured",
            &format!(
                "Semantic vector index not configured ({paper_count_db} papers, 0 vectors; configure embedding API key or local ONNX model)"
            ),
            "not_enabled",
            "optional",
            false,
            build_action("memory.configure", "set_config", "Configure embedding", "module", 1),
            false,
            None,
            TTL_MEMORY,
            vec![],
        )
    } else {
        build_envelope(
            "memory",
            "ready",
            "ok",
            "memory.ready",
            &format!(
                "Memory database healthy ({paper_count_db} papers, FTS5 ready; vectors not built)"
            ),
            "ready",
            "optional",
            false,
            Value::Null,
            false,
            None,
            TTL_MEMORY,
            vec![json!({
                "level": "info",
                "message": "Vector index has not been built yet — build to enable semantic search",
            })],
        )
    };

    if let Some(m) = env.as_object_mut() {
        m.insert(
            "details".into(),
            json!({
                "api_key_configured": api_key_configured,
                "paper_count_db": paper_count_db,
                "paper_count_index": paper_count_index,
                "vector_count": vec_body_count + embed_snap.object_units,
                "embed_db_exists": embed_db_path.is_file(),
                "local_model_ready": local_model_ready,
                "provider_ready": provider_ready,
                "build_state": build_state,
            }),
        );
    }
    env
}

fn probe_help_native(vault: &Path) -> Value {
    let skill_dir = load_canonical_config(vault)
        .ok()
        .map(|c| cfg_str(&c.doc, "skill_dir"))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| ".agents/skills".into());
    let skill_md = vault.join(&skill_dir).join("paperforge").join("SKILL.md");
    let alt_skill_md = vault
        .join(".agents")
        .join("skills")
        .join("paperforge")
        .join("SKILL.md");
    if skill_md.is_file() || alt_skill_md.is_file() {
        build_envelope(
            "help",
            "ready",
            "ok",
            "help.ready",
            "Help and skill documentation available",
            "ready",
            "optional",
            false,
            Value::Null,
            false,
            None,
            TTL_HELP,
            vec![],
        )
    } else {
        build_envelope(
            "help",
            "limited",
            "warning",
            "help.docs_missing",
            "Packaged help source not found",
            "detection_failed",
            "optional",
            false,
            build_action("help.restore", "setup", "Restore help", "module", 1),
            false,
            None,
            TTL_HELP,
            vec![],
        )
    }
}

fn worst_severity(sevs: &[&str]) -> &'static str {
    let rank = |s: &str| match s {
        "error" => 3,
        "warning" => 2,
        "unknown" => 1,
        _ => 0,
    };
    let mut best = "ok";
    for &s in sevs {
        if rank(s) > rank(best) {
            best = match s {
                "error" => "error",
                "warning" => "warning",
                "unknown" => "unknown",
                _ => "ok",
            };
        }
    }
    best
}

fn derive_maintenance_native(modules: &Map<String, Value>) -> Value {
    let order = ["installation", "library", "ocr", "memory", "help"];
    let mut items = Vec::new();
    let mut sevs = Vec::new();
    for mod_name in order {
        let Some(env) = modules.get(mod_name) else {
            continue;
        };
        if env.get("maintenance_eligible").and_then(|v| v.as_bool()) != Some(true) {
            continue;
        }
        let sev = env
            .get("severity")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        sevs.push(sev);
        items.push(json!({
            "module": mod_name,
            "capability_state": env["capability_state"],
            "severity": env["severity"],
            "activity_state": env["activity_state"],
            "activity_label": env["activity_label"],
            "activity_progress": env["activity_progress"],
            "reason_code": env["reason"]["code"],
            "reason_text": env["reason"]["text"],
            "action": env["action"]["primary"],
            "user_state": env["user_state"],
            "user_impact": env["user_impact"],
            "maintenance_eligible": true,
        }));
    }

    let mut env = if items.is_empty() {
        build_envelope(
            "maintenance",
            "ready",
            "ok",
            "maintenance.no_items",
            "No maintenance items — check each module state for readiness",
            "ready",
            "required",
            false,
            Value::Null,
            false,
            None,
            TTL_MAINTENANCE,
            vec![],
        )
    } else {
        let n = items.len();
        build_envelope(
            "maintenance",
            "needs_action",
            worst_severity(&sevs),
            "maintenance.items_present",
            &format!("{n} module(s) need attention"),
            "action_required",
            "required",
            true,
            Value::Null,
            false,
            Some(&format!(
                "{n} problem(s) require action to restore full PaperForge functionality"
            )),
            TTL_MAINTENANCE,
            vec![],
        )
    };
    if let Some(m) = env.as_object_mut() {
        m.insert("items".into(), Value::Array(items));
    }
    env
}

/// Native `probe lineage --json`: reports orphan residual papers (if any) in
/// the same envelope shape expected by `checkOrphanState` (`residuals.papers`).
fn probe_lineage_native(vault: &Path) -> Value {
    let mut active_keys: std::collections::HashSet<String> = std::collections::HashSet::new();
    let cfg_doc = load_canonical_config(vault)
        .map(|c| c.doc)
        .unwrap_or_default();
    let engine_dir = resolve_vault_paths(vault, &cfg_doc)
        .get("engine_dir")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| vault.join(".paperforge"));
    let v2_lib_path = engine_dir.join("indexes").join("formal-library.json");
    let legacy_lib_path = engine_dir.join("formal-library.json");
    let lib_path = if v2_lib_path.is_file() {
        v2_lib_path
    } else {
        legacy_lib_path
    };
    if let Ok(raw) = fs::read_to_string(&lib_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(items) = val.get("items").and_then(Value::as_object) {
                for k in items.keys() {
                    active_keys.insert(k.clone());
                }
            } else if let Some(arr) = val.get("items").and_then(Value::as_array) {
                for p in arr {
                    if let Some(k) = p
                        .get("zotero_key")
                        .or_else(|| p.get("key"))
                        .and_then(Value::as_str)
                    {
                        active_keys.insert(k.to_string());
                    }
                }
            } else if let Some(arr) = val.get("papers").and_then(Value::as_array) {
                for p in arr {
                    if let Some(k) = p
                        .get("zotero_key")
                        .or_else(|| p.get("key"))
                        .and_then(Value::as_str)
                    {
                        active_keys.insert(k.to_string());
                    }
                }
            }
        }
    }
    let mut orphans: Vec<Value> = Vec::new();
    if !active_keys.is_empty() {
        let ocr_dir = engine_dir.join("ocr");
        if let Ok(rd) = fs::read_dir(&ocr_dir) {
            for ent in rd.flatten() {
                if !ent.path().is_dir() {
                    continue;
                }
                let key = ent.file_name().to_string_lossy().to_string();
                if !key.is_empty() && !key.starts_with('.') && !active_keys.contains(&key) {
                    orphans.push(json!({ "key": key, "title": key }));
                }
            }
        }
    }
    let severity = if orphans.is_empty() { "ok" } else { "warning" };
    let state = if orphans.is_empty() {
        "ready"
    } else {
        "needs_action"
    };
    let mut env = build_envelope(
        "lineage",
        state,
        severity,
        if orphans.is_empty() {
            "library.no_orphans"
        } else {
            "library.orphans_present"
        },
        if orphans.is_empty() {
            "No orphaned library artifacts detected."
        } else {
            "Orphaned OCR artifacts detected."
        },
        state,
        "core",
        !orphans.is_empty(),
        Value::Null,
        false,
        None,
        TTL_LIBRARY,
        vec![],
    );
    if let Some(m) = env.as_object_mut() {
        m.insert("residuals".into(), json!({ "papers": orphans }));
    }
    env
}

// ── `probe all` TTL cache ──────────────────────────────────────────────────

const PROBE_ALL_CACHE_TTL: Duration = Duration::from_secs(20);
const PROBE_ALL_CACHE_CAP: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProbeAllCacheKey {
    python_available: bool,
    last_exit_code: Option<i32>,
    state_seq: i64,
    cfg_sig: (u64, u64, [u8; 32]),
    db_sig: (u64, u64, u64, u64),
    emb_sig: (u64, u64, u64, u64),
    json_sig: (u64, u64),
    ocr_root_mtime: u64,
    companion_sigs: Vec<(String, u64, u64)>,
}

struct CachedProbeAll {
    key: ProbeAllCacheKey,
    built_at: Instant,
    payload: String,
}

fn probe_all_cache() -> &'static std::sync::Mutex<HashMap<PathBuf, CachedProbeAll>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<PathBuf, CachedProbeAll>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn path_mtime_len(path: &Path) -> (u64, u64) {
    let Ok(meta) = fs::metadata(path) else {
        return (0, 0);
    };
    let ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    (ns, meta.len())
}

fn build_probe_all_cache_key(
    vault: &Path,
    python_available: bool,
    last_exit_code: Option<i32>,
) -> ProbeAllCacheKey {
    use sha2::{Digest, Sha256};

    let (engine, ocr_root, index_path) = resolve_engine_and_ocr(vault);
    let idx = engine.join("indexes");
    let (state_seq, _) = crate::query_ops::read_state_seq(vault);

    let cfg_path = vault.join(crate::config_ops::CONFIG_FILE);
    let (cm, cl) = path_mtime_len(&cfg_path);
    let cfg_hash = match fs::read(&cfg_path) {
        Ok(bytes) => {
            let d = Sha256::digest(&bytes);
            let mut out = [0u8; 32];
            out.copy_from_slice(&d);
            out
        }
        Err(_) => [0u8; 32],
    };

    let (db_m, db_l) = path_mtime_len(&idx.join("paperforge.db"));
    let (wal_m, wal_l) = path_mtime_len(&idx.join("paperforge.db-wal"));
    let (emb_m, emb_l) = path_mtime_len(&idx.join("embed.db"));
    let (ewal_m, ewal_l) = path_mtime_len(&idx.join("embed.db-wal"));
    let json_sig = path_mtime_len(&index_path);
    let (ocr_root_mtime, _) = path_mtime_len(&ocr_root);

    let mut companion_sigs = Vec::with_capacity(6);
    if let Some(ocr_bin) = crate::tool_bridges::resolve_sibling_ocr_rs_bin(None) {
        let (m, l) = path_mtime_len(&ocr_bin);
        companion_sigs.push((format!("ocr:{}", ocr_bin.display()), m, l));
    }
    if let Some(embed_bin) = resolve_embed_binary() {
        let (m, l) = path_mtime_len(&embed_bin);
        companion_sigs.push((format!("embed:{}", embed_bin.display()), m, l));
    }
    if let Some(exe_dir) = env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from)) {
        for name in [
            "paperforge-trans.exe",
            "paperforge-trans",
            "paperforge-fetch.exe",
            "paperforge-fetch",
        ] {
            let cand = exe_dir.join(name);
            let (m, l) = path_mtime_len(&cand);
            if m != 0 || l != 0 {
                companion_sigs.push((format!("sib:{name}"), m, l));
            }
        }
    }

    ProbeAllCacheKey {
        python_available,
        last_exit_code,
        state_seq,
        cfg_sig: (cm, cl, cfg_hash),
        db_sig: (db_m, db_l, wal_m, wal_l),
        emb_sig: (emb_m, emb_l, ewal_m, ewal_l),
        json_sig,
        ocr_root_mtime,
        companion_sigs,
    }
}

fn build_probe_all_json(
    vault: &Path,
    python_available: bool,
    last_exit_code: Option<i32>,
) -> String {
    let key = build_probe_all_cache_key(vault, python_available, last_exit_code);
    if let Ok(g) = probe_all_cache().lock() {
        if let Some(entry) = g.get(vault) {
            if entry.built_at.elapsed() < PROBE_ALL_CACHE_TTL && entry.key == key {
                return entry.payload.clone();
            }
        }
    }

    let mut modules = Map::new();
    modules.insert(
        "installation".into(),
        probe_installation_native(python_available),
    );
    modules.insert(
        "library".into(),
        probe_library_native(vault, last_exit_code),
    );
    modules.insert("ocr".into(), probe_ocr_native(vault));
    modules.insert("memory".into(), probe_memory_native(vault));
    modules.insert("help".into(), probe_help_native(vault));
    let maint = derive_maintenance_native(&modules);
    modules.insert("maintenance".into(), maint);
    let env = json!({
        "schema_version": SCHEMA_VERSION,
        "module": "all",
        "updated_at": utcnow_z(),
        "modules": modules,
    });
    let pretty = serde_json::to_string_pretty(&env).unwrap_or_else(|_| env.to_string());
    if let Ok(mut g) = probe_all_cache().lock() {
        if g.len() >= PROBE_ALL_CACHE_CAP && !g.contains_key(vault) {
            g.clear();
        }
        g.insert(
            vault.to_path_buf(),
            CachedProbeAll {
                key,
                built_at: Instant::now(),
                payload: pretty.clone(),
            },
        );
    }
    pretty
}

// ── Unified CLI dispatcher ─────────────────────────────────────────────────

/// Handle `probe`, `ocr list|test-connection`, and `embed status|test-connection|list-models`
/// natively when `--json` is passed.
pub fn try_handle_probe_cli(
    vault: &Path,
    argv: &[String],
    python_available: bool,
) -> Option<(i32, String, String)> {
    let is_json = argv.iter().any(|a| a == "--json");
    if !is_json {
        return None;
    }
    let first = argv.first()?.as_str();

    match first {
        "ocr" => {
            let sub = argv.get(1).map(|s| s.as_str()).unwrap_or("");
            match sub {
                "list" => {
                    let keys_vec = parse_keys_flag(&argv[2..]);
                    let filter = if keys_vec.is_empty() {
                        None
                    } else {
                        Some(keys_vec.into_iter().collect::<HashSet<String>>())
                    };
                    let rows = collect_ocr_rows(vault, filter.as_ref());
                    let is_manifest = argv[2..].iter().any(|a| a == "--manifest");
                    let output_file = parse_flag_value(&argv[2..], "--output");
                    let payload_val = if is_manifest {
                        let mut m = Map::new();
                        for r in &rows {
                            if let Some(k) = r.get("key").and_then(|v| v.as_str()) {
                                m.insert(
                                    k.to_string(),
                                    json!({
                                        "structured_content_hash": r["structured_content_hash"],
                                        "status": r["status"],
                                        "derived_stale": r["derived_stale"],
                                    }),
                                );
                            }
                        }
                        Value::Object(m)
                    } else {
                        Value::Array(rows)
                    };
                    let serialized =
                        serde_json::to_string(&payload_val).unwrap_or_else(|_| "[]".into());
                    if let Some(ref out_path) = output_file {
                        if let Err(e) = fs::write(out_path, &serialized) {
                            return Some((
                                1,
                                String::new(),
                                format!("Failed to write {out_path}: {e}\n"),
                            ));
                        }
                        let count = payload_val
                            .as_array()
                            .map(|a| a.len())
                            .or_else(|| payload_val.as_object().map(|o| o.len()))
                            .unwrap_or(0);
                        return Some((
                            0,
                            format!("Wrote {count} rows to {out_path}\n"),
                            String::new(),
                        ));
                    }
                    Some((0, format!("{serialized}\n"), String::new()))
                }
                "test-connection" => Some(handle_ocr_test_connection(vault)),
                _ => None,
            }
        }
        "embed" => {
            let sub = argv.get(1).map(|s| s.as_str()).unwrap_or("");
            match sub {
                "status" => {
                    let st = compute_embed_status(vault);
                    let out = pf_ok("embed status", st);
                    Some((0, format!("{out}\n"), String::new()))
                }
                "test-connection" => Some(handle_embed_test_connection(vault)),
                "list-models" => {
                    let base = parse_flag_value(&argv[2..], "--base-url");
                    Some(handle_embed_list_models(vault, base.as_deref()))
                }
                _ => None,
            }
        }
        "probe" => {
            let module = argv.get(1).map(|s| s.as_str()).unwrap_or("all");
            let last_exit_code = parse_flag_value(&argv[2..], "--last-operation-exit-code")
                .and_then(|s| s.parse::<i32>().ok());
            if module == "all" {
                let pretty = build_probe_all_json(vault, python_available, last_exit_code);
                return Some((0, format!("{pretty}\n"), String::new()));
            }
            let env = match module {
                "installation" => probe_installation_native(python_available),
                "library" => probe_library_native(vault, last_exit_code),
                "lineage" => probe_lineage_native(vault),
                "ocr" => probe_ocr_native(vault),
                "memory" => probe_memory_native(vault),
                "help" => probe_help_native(vault),
                "maintenance" => {
                    let mut modules = Map::new();
                    modules.insert(
                        "installation".into(),
                        probe_installation_native(python_available),
                    );
                    modules.insert(
                        "library".into(),
                        probe_library_native(vault, last_exit_code),
                    );
                    modules.insert("ocr".into(), probe_ocr_native(vault));
                    modules.insert("memory".into(), probe_memory_native(vault));
                    modules.insert("help".into(), probe_help_native(vault));
                    derive_maintenance_native(&modules)
                }
                _ => return None,
            };
            let pretty = serde_json::to_string_pretty(&env).unwrap_or_else(|_| env.to_string());
            Some((0, format!("{pretty}\n"), String::new()))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Mutex;
    use std::thread;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn spawn_mock_http(status_line: &'static str, body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut req = Vec::new();
                let mut buf = [0u8; 4096];
                let mut header_end = None;
                let mut content_len = 0usize;
                loop {
                    match stream.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            req.extend_from_slice(&buf[..n]);
                            if header_end.is_none() {
                                if let Some(pos) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                                    let end = pos + 4;
                                    header_end = Some(end);
                                    let hdr = String::from_utf8_lossy(&req[..pos]);
                                    for line in hdr.lines() {
                                        if let Some((k, v)) = line.split_once(':') {
                                            if k.trim().eq_ignore_ascii_case("content-length") {
                                                content_len = v.trim().parse().unwrap_or(0);
                                            }
                                        }
                                    }
                                }
                            }
                            if let Some(end) = header_end {
                                if req.len() >= end + content_len {
                                    break;
                                }
                            }
                        }
                    }
                }
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
                let _ = stream.shutdown(std::net::Shutdown::Write);
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    fn setup_vault(name: &str, extra_cfg: Value) -> PathBuf {
        let dir = env::temp_dir().join(format!("pf-probe-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(dir.join(".paperforge").join("ocr").join("K1")).unwrap();
        fs::create_dir_all(dir.join("Zotero")).unwrap();
        fs::create_dir_all(dir.join(".agents").join("skills").join("paperforge")).unwrap();
        fs::write(
            dir.join(".agents")
                .join("skills")
                .join("paperforge")
                .join("SKILL.md"),
            "# PaperForge\n",
        )
        .unwrap();

        let mut cfg = json!({
            "schema_version": 2,
            "vault_config": {
                "system_dir": ".paperforge"
            },
            "zotero_data_dir": dir.join("Zotero").to_string_lossy().to_string(),
        });
        if let (Some(dst), Some(src)) = (cfg.as_object_mut(), extra_cfg.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        fs::write(
            dir.join("paperforge.json"),
            serde_json::to_string_pretty(&cfg).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.join(".paperforge")
                .join("indexes")
                .join("formal-library.json"),
            json!({"paper_count": 1, "items": [{"key": "K1", "title": "Sample Paper"}]})
                .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join(".paperforge")
                .join("ocr")
                .join("K1")
                .join("meta.json"),
            json!({"ocr_status": "done", "pages": 5, "blocks": 20, "figures": 2, "tables": 1})
                .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join(".paperforge")
                .join("ocr")
                .join("K1")
                .join("fulltext.md"),
            "# Sample\n",
        )
        .unwrap();
        fs::write(
            dir.join(".paperforge")
                .join("ocr")
                .join("K1")
                .join("blocks.structured.jsonl"),
            "{\"block_id\":\"p1:b0\",\"text\":\"Sample\"}\n",
        )
        .unwrap();

        let conn = Connection::open(
            dir.join(".paperforge")
                .join("indexes")
                .join("paperforge.db"),
        )
        .unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT, ocr_status TEXT, has_pdf INTEGER);
             INSERT INTO papers VALUES ('K1', 'Sample Paper', 'done', 1);
             CREATE TABLE body_units (paper_id TEXT, unit_id TEXT);
             INSERT INTO body_units VALUES ('K1', 'u1');
             CREATE TABLE vec_body_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT NOT NULL, unit_id TEXT NOT NULL DEFAULT '');
             INSERT INTO vec_body_meta (paper_id, unit_id) VALUES ('K1', 'u1');
             CREATE TABLE vec_objects_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT NOT NULL, unit_id TEXT NOT NULL DEFAULT '');
             CREATE TABLE vec_fulltext_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT NOT NULL);
             CREATE TABLE build_state (key TEXT PRIMARY KEY, value TEXT);
             INSERT INTO build_state VALUES ('status', 'completed');",
        )
        .unwrap();
        dir
    }

    #[test]
    fn probe_all_ttl_cache_hits_and_invalidates_on_config_change() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = setup_vault("probe-ttl-cache", json!({ "ocr_provider": "mineru" }));
        let (rc1, out1, _) = try_handle_probe_cli(
            &dir,
            &["probe".into(), "all".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc1, 0);
        let (rc2, out2, _) = try_handle_probe_cli(
            &dir,
            &["probe".into(), "all".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc2, 0);
        // Exact same payload proves TTL cache hit (including identical `updated_at`).
        assert_eq!(out1, out2);

        // Changing paperforge.json invalidates immediately.
        fs::write(
            dir.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "zotero_data_dir": dir.join("Zotero").to_string_lossy(),
                "ocr_provider": "native_pdf"
            }))
            .unwrap(),
        )
        .unwrap();
        let (rc3, out3, _) = try_handle_probe_cli(
            &dir,
            &["probe".into(), "all".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc3, 0);
        let p3: Value = serde_json::from_str(&out3).unwrap();
        assert_eq!(p3["modules"]["ocr"]["details"]["ocr_provider"], "native_pdf");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn probe_all_and_ocr_list_and_embed_status_work_without_python() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = setup_vault("all", json!({}));

        let (rc, out, _) = try_handle_probe_cli(
            &dir,
            &["probe".into(), "all".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc, 0, "{out}");
        let p: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(p["schema_version"], 2);
        assert_eq!(p["module"], "all");
        assert_eq!(p["modules"]["installation"]["capability_state"], "ready");
        assert_eq!(
            p["modules"]["installation"]["details"]["python_available"],
            false
        );
        assert_eq!(p["modules"]["library"]["capability_state"], "ready");
        assert_eq!(p["modules"]["memory"]["capability_state"], "ready");
        assert_eq!(p["modules"]["help"]["capability_state"], "ready");
        assert_eq!(p["modules"]["maintenance"]["capability_state"], "ready");

        let (rc_l, out_l, _) =
            try_handle_probe_cli(&dir, &["ocr".into(), "list".into(), "--json".into()], false)
                .unwrap();
        assert_eq!(rc_l, 0, "{out_l}");
        let rows: Vec<Value> = serde_json::from_str(&out_l).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["key"], "K1");
        assert_eq!(rows[0]["status"], "done");
        assert_eq!(rows[0]["pages"], 5);
        assert_eq!(rows[0]["figures"], 2);

        let (rc_e, out_e, _) = try_handle_probe_cli(
            &dir,
            &["embed".into(), "status".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc_e, 0, "{out_e}");
        let est: Value = serde_json::from_str(&out_e).unwrap();
        assert_eq!(est["ok"], true);
        assert_eq!(est["data"]["valid_body_chunk_count"], 1);
        assert_eq!(est["data"]["vector_state"], "ready");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mock_http_ocr_and_embed_test_connection_and_list_models() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let ocr_base = spawn_mock_http("400 Bad Request", r#"{"error":"missing file"}"#);
        let emb_base = spawn_mock_http("200 OK", r#"{"data":[{"embedding":[0.1,0.2,0.3,0.4]}]}"#);
        let mdl_base = spawn_mock_http(
            "200 OK",
            r#"{"data":[{"id":"gpt-4o"},{"id":"text-embedding-3-small"},{"id":"bge-m3"}]}"#,
        );

        let dir = setup_vault(
            "http",
            json!({
                "paddleocr_job_url": format!("{ocr_base}/api/v2/ocr/jobs"),
                "vector_db_api_base": format!("{emb_base}/v1"),
                "vector_db_api_model": "text-embedding-3-small",
            }),
        );
        env::set_var("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "test_ocr_tok");
        env::set_var("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "test_emb_tok");

        // HTTP 400 on PaddleOCR probe must fail honestly (GAP-SET-02: no fake green).
        let (rc_o, out_o, _) = try_handle_probe_cli(
            &dir,
            &["ocr".into(), "test-connection".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc_o, 1, "HTTP 400 must fail honestly: {out_o}");
        let ojson: Value = serde_json::from_str(&out_o).unwrap();
        assert_eq!(ojson["ok"], false);
        assert_eq!(ojson["data"]["passed"], false);
        assert_eq!(ojson["data"]["level"], 2);

        // HTTP 200 valid JSON on PaddleOCR probe passes.
        let ocr_ok_base = spawn_mock_http("200 OK", r#"{"code":0,"result":{}}"#);
        let dir_ocr_ok = setup_vault(
            "http-ocr-ok",
            json!({
                "paddleocr_job_url": format!("{ocr_ok_base}/api/v2/ocr/jobs"),
            }),
        );
        let (rc_ok, out_ok, _) = try_handle_probe_cli(
            &dir_ocr_ok,
            &["ocr".into(), "test-connection".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc_ok, 0, "HTTP 200 valid JSON must pass: {out_ok}");
        let okjson: Value = serde_json::from_str(&out_ok).unwrap();
        assert_eq!(okjson["ok"], true);
        assert_eq!(okjson["data"]["passed"], true);
        assert_eq!(okjson["data"]["level"], 3);
        let _ = fs::remove_dir_all(&dir_ocr_ok);

        let (rc_e, out_e, _) = try_handle_probe_cli(
            &dir,
            &["embed".into(), "test-connection".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc_e, 0, "{out_e}");
        let ejson: Value = serde_json::from_str(&out_e).unwrap();
        assert_eq!(ejson["ok"], true);
        assert_eq!(ejson["data"]["dimension"], 4);

        let (rc_m, out_m, _) = try_handle_probe_cli(
            &dir,
            &[
                "embed".into(),
                "list-models".into(),
                "--base-url".into(),
                format!("{mdl_base}/v1"),
                "--json".into(),
            ],
            false,
        )
        .unwrap();
        assert_eq!(rc_m, 0, "{out_m}");
        let mjson: Value = serde_json::from_str(&out_m).unwrap();
        assert_eq!(mjson["ok"], true);
        assert_eq!(mjson["data"]["reachable"], true);
        let emb_models = mjson["data"]["embedding_models"].as_array().unwrap();
        assert_eq!(emb_models.len(), 2);

        env::remove_var("PAPERFORGE_CREDENTIAL_OCR__DEFAULT");
        env::remove_var("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn embed_status_blank_vault_is_not_healthy_and_local_onnx_reports_potion_model() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let old_emb_bin = env::var_os("PAPERFORGE_EMBED_BIN");
        let old_emb_cred = env::var_os("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT");
        env::remove_var("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT");

        let blank = env::temp_dir().join(format!("pf-probe-blank-{}", std::process::id()));
        let _ = fs::remove_dir_all(&blank);
        fs::create_dir_all(&blank).unwrap();

        let (rc_b, out_b, _) = try_handle_probe_cli(
            &blank,
            &["embed".into(), "status".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc_b, 0, "{out_b}");
        let bval: Value = serde_json::from_str(&out_b).unwrap();
        assert_eq!(bval["data"]["healthy"], false, "{bval}");
        assert_eq!(bval["data"]["vector_available"], false, "{bval}");
        assert_eq!(bval["data"]["mode"], "local_onnx", "{bval}");
        assert_eq!(bval["data"]["model"], "potion-multilingual-128M", "{bval}");

        // Configured local_onnx vault with default API model must report potion-multilingual-128M
        let local_vault = setup_vault(
            "local-onnx",
            json!({
                "vector_db_provider_type": "onnx_local",
                "local_embedding_enabled": true,
            }),
        );
        let (rc_l, out_l, _) = try_handle_probe_cli(
            &local_vault,
            &["embed".into(), "status".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc_l, 0, "{out_l}");
        let lval: Value = serde_json::from_str(&out_l).unwrap();
        assert_eq!(lval["data"]["mode"], "local_onnx", "{lval}");
        assert_eq!(lval["data"]["model"], "potion-multilingual-128M", "{lval}");

        if let Some(v) = old_emb_bin {
            env::set_var("PAPERFORGE_EMBED_BIN", v);
        }
        if let Some(v) = old_emb_cred {
            env::set_var("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", v);
        }
        let _ = fs::remove_dir_all(&blank);
        let _ = fs::remove_dir_all(&local_vault);
    }

    #[test]
    fn probe_all_honesty_zero_vector_memory_and_native_pdf_ocr() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let old_pf_home = env::var_os("PAPERFORGE_HOME");
        let old_ocr_cred = env::var_os("PAPERFORGE_CREDENTIAL_OCR__DEFAULT");
        let old_emb_cred = env::var_os("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT");
        let old_ocr_bin = env::var_os("PAPERFORGE_OCR_BIN");
        let old_ocr_prov = env::var_os("PAPERFORGE_OCR_PROVIDER");
        env::remove_var("PAPERFORGE_CREDENTIAL_OCR__DEFAULT");
        env::remove_var("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT");
        env::remove_var("PAPERFORGE_OCR_BIN");
        env::remove_var("PAPERFORGE_OCR_PROVIDER");

        let root = env::temp_dir().join(format!("pf-probe-honesty-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let fake_home = root.join("pf_home");
        fs::create_dir_all(&fake_home).unwrap();
        env::set_var("PAPERFORGE_HOME", &fake_home);

        // 1. Fresh vault with paperforge.db (0 vectors, no embed.db), default paddleocr (no key), no embedding key.
        let vault = root.join("vault");
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(vault.join("Zotero")).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "zotero_data_dir": vault.join("Zotero").to_string_lossy(),
                "ocr_provider": "paddleocr",
                "vector_db_provider_type": "openai_sdk",
                "local_embedding_enabled": false
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            vault
                .join(".paperforge")
                .join("indexes")
                .join("formal-library.json"),
            json!({"paper_count": 1, "items": [{"key": "K1", "title": "Sample Paper"}]})
                .to_string(),
        )
        .unwrap();
        {
            let conn = Connection::open(
                vault
                    .join(".paperforge")
                    .join("indexes")
                    .join("paperforge.db"),
            )
            .unwrap();
            conn.execute_batch(
                "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT, ocr_status TEXT, has_pdf INTEGER);
                 INSERT INTO papers VALUES ('K1', 'Sample Paper', 'pending', 1);
                 CREATE TABLE vec_body_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT NOT NULL, unit_id TEXT NOT NULL DEFAULT '');
                 CREATE TABLE build_state (key TEXT PRIMARY KEY, value TEXT);",
            )
            .unwrap();
        }

        let (rc, out, _) = try_handle_probe_cli(
            &vault,
            &["probe".into(), "all".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc, 0, "{out}");
        let p: Value = serde_json::from_str(&out).unwrap();
        assert_ne!(
            p["modules"]["memory"]["user_state"], "ready",
            "0-vector unconfigured vault must NOT report memory ready: {p}"
        );
        assert_eq!(p["modules"]["memory"]["user_state"], "not_enabled");
        assert_eq!(p["modules"]["memory"]["capability_state"], "missing_input");
        assert_eq!(
            p["modules"]["memory"]["reason"]["code"],
            "memory.unconfigured"
        );
        assert_eq!(p["modules"]["ocr"]["user_state"], "not_enabled");
        assert_eq!(p["modules"]["ocr"]["capability_state"], "missing_input");

        // 2. Switching to native_pdf with paperforge-ocr-rs binary available -> ocr.user_state == "ready" (no cloud key needed).
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let fake_ocr = root.join("paperforge-ocr-rs");
            fs::write(&fake_ocr, "#!/bin/sh\nexit 0\n").unwrap();
            let mut perms = fs::metadata(&fake_ocr).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&fake_ocr, perms).unwrap();
            env::set_var("PAPERFORGE_OCR_BIN", &fake_ocr);
            fs::write(
                vault.join("paperforge.json"),
                serde_json::to_string_pretty(&json!({
                    "schema_version": 2,
                    "vault_config": { "system_dir": ".paperforge" },
                    "zotero_data_dir": vault.join("Zotero").to_string_lossy(),
                    "ocr_provider": "native_pdf",
                    "vector_db_provider_type": "openai_sdk",
                    "local_embedding_enabled": false
                }))
                .unwrap(),
            )
            .unwrap();

            let (rc2, out2, _) = try_handle_probe_cli(
                &vault,
                &["probe".into(), "all".into(), "--json".into()],
                false,
            )
            .unwrap();
            assert_eq!(rc2, 0, "{out2}");
            let p2: Value = serde_json::from_str(&out2).unwrap();
            assert_eq!(
                p2["modules"]["ocr"]["user_state"], "ready",
                "native_pdf + available paperforge-ocr-rs must report ready: {p2}"
            );
            assert_eq!(p2["modules"]["ocr"]["capability_state"], "ready");
            assert_eq!(
                p2["modules"]["ocr"]["details"]["ocr_provider"],
                "native_pdf"
            );
            assert_eq!(
                p2["modules"]["ocr"]["details"]["ocr_binary_available"],
                true
            );
        }

        if let Some(v) = old_pf_home {
            env::set_var("PAPERFORGE_HOME", v);
        } else {
            env::remove_var("PAPERFORGE_HOME");
        }
        if let Some(v) = old_ocr_cred {
            env::set_var("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", v);
        }
        if let Some(v) = old_emb_cred {
            env::set_var("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", v);
        }
        if let Some(v) = old_ocr_bin {
            env::set_var("PAPERFORGE_OCR_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_OCR_BIN");
        }
        if let Some(v) = old_ocr_prov {
            env::set_var("PAPERFORGE_OCR_PROVIDER", v);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ocr_test_connection_dispatches_by_provider() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let old_pf_home = env::var_os("PAPERFORGE_HOME");
        let old_ocr_cred = env::var_os("PAPERFORGE_CREDENTIAL_OCR__DEFAULT");
        let old_mineru_key = env::var_os("MINERU_API_KEY");
        let old_mineru_tok = env::var_os("MINERU_TOKEN");
        let old_ocr_api = env::var_os("PAPERFORGE_OCR_API_KEY");
        let old_offline = env::var_os("PAPERFORGE_OFFLINE");
        let old_provider = env::var_os("PAPERFORGE_OCR_PROVIDER");
        let old_ocr_bin = env::var_os("PAPERFORGE_OCR_BIN");

        let root =
            env::temp_dir().join(format!("pf-ocr-test-conn-provider-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let fake_home = root.join("pf_home");
        let vault = root.join("vault");
        fs::create_dir_all(&fake_home).unwrap();
        fs::create_dir_all(&vault).unwrap();

        env::set_var("PAPERFORGE_HOME", &fake_home);
        env::remove_var("PAPERFORGE_CREDENTIAL_OCR__DEFAULT");
        env::remove_var("MINERU_API_KEY");
        env::remove_var("MINERU_TOKEN");
        env::remove_var("PAPERFORGE_OCR_API_KEY");
        env::remove_var("PAPERFORGE_OCR_PROVIDER");
        env::remove_var("PAPERFORGE_OFFLINE");
        env::remove_var("PAPERFORGE_OCR_BIN");

        // 1a. native_pdf without paperforge-ocr-rs binary -> must fail honestly (no fake green)
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "ocr_provider": "native_pdf"
            })
            .to_string(),
        )
        .unwrap();
        let (rc_missing, out_missing, _) = handle_ocr_test_connection(&vault);
        assert_eq!(rc_missing, 1, "native_pdf without binary must fail: {out_missing}");
        let v_missing: Value = serde_json::from_str(&out_missing).unwrap();
        assert_eq!(v_missing["ok"], false);
        assert_eq!(v_missing["data"]["passed"], false);

        // 1b. native_pdf with paperforge-ocr-rs binary present -> ok: true even with ZERO cloud API keys
        let fake_ocr_bin = fake_home.join(if cfg!(windows) {
            "paperforge-ocr-rs.exe"
        } else {
            "paperforge-ocr-rs"
        });
        fs::write(&fake_ocr_bin, b"dummy").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&fake_ocr_bin).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&fake_ocr_bin, perms).unwrap();
        }
        env::set_var("PAPERFORGE_OCR_BIN", &fake_ocr_bin);
        let (rc_native, out_native, _) = handle_ocr_test_connection(&vault);
        assert_eq!(rc_native, 0, "native_pdf with binary should succeed: {out_native}");
        let v_native: Value = serde_json::from_str(&out_native).unwrap();
        assert_eq!(v_native["ok"], true);
        assert_eq!(v_native["data"]["passed"], true);
        assert_eq!(v_native["data"]["provider"], "native_pdf");

        // 2. mineru without token -> reports MinerU credential missing (not PaddleOCR)
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "ocr_provider": "mineru"
            })
            .to_string(),
        )
        .unwrap();
        let (rc_mineru_nokey, out_mineru_nokey, _) = handle_ocr_test_connection(&vault);
        assert_eq!(
            rc_mineru_nokey, 1,
            "mineru without token must fail: {out_mineru_nokey}"
        );
        let v_mineru_nokey: Value = serde_json::from_str(&out_mineru_nokey).unwrap();
        assert_eq!(v_mineru_nokey["ok"], false);
        assert_eq!(v_mineru_nokey["data"]["provider"], "mineru");
        assert!(v_mineru_nokey["data"]["error"]
            .as_str()
            .unwrap_or("")
            .contains("MinerU"));

        // 3. mineru with token in offline mode -> dispatches to MinerU endpoint (not PaddleOCR)
        env::set_var("MINERU_API_KEY", "test-mineru-token");
        env::set_var("PAPERFORGE_OFFLINE", "1");
        let (rc_mineru_ok, out_mineru_ok, _) = handle_ocr_test_connection(&vault);
        assert_eq!(
            rc_mineru_ok, 0,
            "mineru offline should pass: {out_mineru_ok}"
        );
        let v_mineru_ok: Value = serde_json::from_str(&out_mineru_ok).unwrap();
        assert_eq!(v_mineru_ok["ok"], true);
        assert_eq!(v_mineru_ok["data"]["provider"], "mineru");
        assert!(v_mineru_ok["data"]["endpoint"]
            .as_str()
            .unwrap_or("")
            .contains("mineru.net"));

        // Restore env
        for (k, old) in [
            ("PAPERFORGE_HOME", old_pf_home),
            ("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", old_ocr_cred),
            ("MINERU_API_KEY", old_mineru_key),
            ("MINERU_TOKEN", old_mineru_tok),
            ("PAPERFORGE_OCR_API_KEY", old_ocr_api),
            ("PAPERFORGE_OFFLINE", old_offline),
            ("PAPERFORGE_OCR_PROVIDER", old_provider),
            ("PAPERFORGE_OCR_BIN", old_ocr_bin),
        ] {
            if let Some(v) = old {
                env::set_var(k, v);
            } else {
                env::remove_var(k);
            }
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn probe_lineage_native_v2_path_detects_orphans() {
        let root = env::temp_dir().join(format!("pf-lineage-v2-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let idx = root.join(".paperforge").join("indexes");
        let ocr = root.join(".paperforge").join("ocr");
        fs::create_dir_all(&idx).unwrap();
        fs::create_dir_all(ocr.join("KEEP1234")).unwrap();
        fs::create_dir_all(ocr.join("ORPH9999")).unwrap();
        fs::write(
            root.join("paperforge.json"),
            json!({ "schema_version": 2, "vault_config": { "system_dir": ".paperforge" } })
                .to_string(),
        )
        .unwrap();
        fs::write(
            idx.join("formal-library.json"),
            json!({ "items": [{ "key": "KEEP1234", "title": "Kept" }] }).to_string(),
        )
        .unwrap();
        let res = probe_lineage_native(&root);
        let papers = res["residuals"]["papers"].as_array().unwrap();
        assert_eq!(papers.len(), 1, "expected 1 orphan in v2 layout: {res}");
        assert_eq!(papers[0]["key"], "ORPH9999");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ocr_list_recognizes_v2_ocr_rs_bundle_paths() {
        let root = env::temp_dir().join(format!("pf-ocr-list-v2-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let vault = root.join("vault");
        let ocr_root = vault.join(".paperforge").join("ocr");
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" }
            })
            .to_string(),
        )
        .unwrap();

        // Direct v2 bundle layout: raw/raw_document.json, derived/blocks.structured.jsonl, exports/fulltext.md
        let k1 = ocr_root.join("V2DIRECT");
        fs::create_dir_all(k1.join("raw")).unwrap();
        fs::create_dir_all(k1.join("derived")).unwrap();
        fs::create_dir_all(k1.join("exports")).unwrap();
        fs::write(
            k1.join("bundle.manifest.json"),
            r#"{"version":"2.0","page_count":8}"#,
        )
        .unwrap();
        fs::write(k1.join("raw").join("raw_document.json"), "{}").unwrap();
        fs::write(k1.join("derived").join("blocks.structured.jsonl"), "{}\n").unwrap();
        fs::write(k1.join("exports").join("fulltext.md"), "# Paper\n").unwrap();

        // Nested .pfocr-bundle layout
        let k2 = ocr_root.join("V2NESTED");
        let nested = k2.join(".pfocr-bundle");
        fs::create_dir_all(nested.join("raw")).unwrap();
        fs::create_dir_all(nested.join("derived")).unwrap();
        fs::create_dir_all(nested.join("exports")).unwrap();
        fs::write(
            nested.join("bundle.manifest.json"),
            r#"{"version":"2.0","page_count":5}"#,
        )
        .unwrap();
        fs::write(nested.join("raw").join("raw_document.json"), "{}").unwrap();
        fs::write(
            nested.join("derived").join("blocks.structured.jsonl"),
            "{}\n",
        )
        .unwrap();
        fs::write(nested.join("exports").join("fulltext.md"), "# Nested\n").unwrap();

        let items = collect_ocr_rows(&vault, None);
        let m1 = items
            .iter()
            .find(|v| v["key"] == "V2DIRECT")
            .expect("V2DIRECT in ocr list");
        assert_eq!(m1["has_raw"], true);
        assert_eq!(m1["has_result_json"], true);
        assert_eq!(m1["can_rebuild"], true);
        assert_eq!(m1["status"], "done");
        assert_eq!(m1["pages"], 8);
        assert_eq!(
            m1["fulltext_path"],
            ".paperforge/ocr/V2DIRECT/exports/fulltext.md"
        );

        let m2 = items
            .iter()
            .find(|v| v["key"] == "V2NESTED")
            .expect("V2NESTED in ocr list");
        assert_eq!(m2["has_raw"], true);
        assert_eq!(m2["has_result_json"], true);
        assert_eq!(m2["can_rebuild"], true);
        assert_eq!(m2["status"], "done");
        assert_eq!(m2["pages"], 5);
        assert_eq!(
            m2["fulltext_path"],
            ".paperforge/ocr/V2NESTED/.pfocr-bundle/exports/fulltext.md"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
