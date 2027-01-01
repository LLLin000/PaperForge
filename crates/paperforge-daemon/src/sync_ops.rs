//! Native Rust `sync` fast-path for Zotero SQLite direct source mode.
//!
//! Uses `paperforge_zotero::discover` + `paperforge_zotero::sqlite` (lock-free
//! RAII temp snapshot!) so a running Zotero instance is never locked or mutated.
//!
//! Safety invariants:
//! - Writes `formal-library.json` atomically (`atomic_write_bytes`) under `.json.lock`
//! - Preserves existing PaperForge-owned fields (`ocr_status`, `deep_reading_status`,
//!   `do_ocr`, `analyze`, `ocr_job_id`, `ocr_md_path`, `ocr_json_path`, `ocr_time`,
//!   `ocr_redo`, `fulltext_path`, `deep_reading_md_path`, `notes`, custom keys)
//! - Creates missing Formal Note `.md` stubs matching Python's `frontmatter_note`
//!   template, and NEVER overwrites an existing Formal Note (user edits preserved!)
//! - Cleanly returns `None` (falls through to Python) on `--source-mode bbt`,
//!   `--zotero-source-mode bbt`, configured `zotero_source_mode == "bbt"`,
//!   `--prune`, `--prune-force`, or any unrecognized exotic flag.

use crate::config_ops::{
    load_canonical_config, pf_err, pf_ok, resolve_vault_paths, strip_verbatim_prefix, PF_VERSION,
};
use crate::mcp::{bump_vault_state_seq, format_unix_iso_utc};
use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use crate::query_ops::resolve_engine_dir;
use paperforge_zotero::discover::{
    detect_zotero_location, read_zotero_base_attachment_path, ZoteroLocationStatus,
};
use paperforge_zotero::paths::obsidian_wikilink_for_pdf;
use paperforge_zotero::{collection_fields, LibraryOptions, ScopeMode, ZoteroItem};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const INDEX_LOCK_TIMEOUT_MS: u64 = 10_000;

const PRESERVED_FIELDS: &[&str] = &[
    "ocr_status",
    "ocr_job_id",
    "ocr_md_path",
    "ocr_json_path",
    "ocr_time",
    "ocr_redo",
    "deep_reading_status",
    "deep_reading_md_path",
    "do_ocr",
    "analyze",
    "fulltext_path",
    "notes",
    "impact_factor",
    "impact_factor_source",
    "journal_partition",
];

fn now_utc_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs();
    format_unix_iso_utc(secs)
}

fn slugify_filename(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(120));
    let mut prev_space = true;
    for c in text.chars() {
        if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            continue;
        }
        if c.is_control() || c.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(c);
            prev_space = false;
        }
    }
    let trimmed = out.trim();
    let truncated: String = trimmed.chars().take(120).collect();
    let final_s = truncated.trim_end_matches(|c: char| c == ' ' || c == '.');
    if final_s.is_empty() {
        "untitled".to_string()
    } else {
        final_s.to_string()
    }
}

fn sanitize_single_line(s: &str) -> String {
    if !s.chars().any(char::is_control) {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut prev_space = true;
    for c in s.chars() {
        if matches!(c, '\r' | '\n' | '\t') {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else if c.is_control() {
            continue;
        } else if c == ' ' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(c);
            prev_space = false;
        }
    }
    out.trim_end().to_string()
}

fn yaml_quote(s: &str) -> String {
    let clean = sanitize_single_line(s);
    let escaped = clean.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

fn yaml_list(key: &str, items: &[String]) -> Vec<String> {
    if items.is_empty() {
        return vec![format!("{key}: []")];
    }
    let mut out = vec![format!("{key}:")];
    for item in items {
        out.push(format!("  - {}", yaml_quote(item)));
    }
    out
}

fn is_external_os_path(path: &str) -> bool {
    let p = path.trim();
    if p.starts_with('/') || p.starts_with('\\') {
        return true;
    }
    let bytes = p.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

fn normalize_pdf_path_for_vault(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(inner) = trimmed
        .strip_prefix("[[")
        .and_then(|s| s.strip_suffix("]]"))
    {
        let inner_trimmed = inner.trim();
        if is_external_os_path(inner_trimmed) {
            return inner_trimmed.replace('\\', "/");
        }
    }
    if is_external_os_path(trimmed) {
        return trimmed.replace('\\', "/");
    }
    trimmed.to_string()
}

fn yaml_impact_factor_line(entry: &Value) -> String {
    match entry.get("impact_factor") {
        Some(Value::Number(n)) => format!("impact_factor: {n}"),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                "impact_factor: null".to_string()
            } else if let Ok(v) = trimmed.parse::<f64>() {
                if v.is_finite() {
                    format!("impact_factor: {trimmed}")
                } else {
                    format!("impact_factor: {}", yaml_quote(trimmed))
                }
            } else {
                format!("impact_factor: {}", yaml_quote(trimmed))
            }
        }
        _ => "impact_factor: null".to_string(),
    }
}

fn yaml_tag_line(tag: &str) -> String {
    let cleaned = tag.split_whitespace().collect::<Vec<_>>().join("-");
    if cleaned.is_empty() {
        return "  - \"General\"".to_string();
    }
    if cleaned.chars().all(|c| c.is_ascii_digit()) {
        format!("  - {}", yaml_quote(&format!("col-{cleaned}")))
    } else {
        format!("  - {cleaned}")
    }
}

/// Surgically update ONLY `impact_factor`, `impact_factor_source`, and `journal_partition`
/// inside an existing note's leading YAML frontmatter (`--- ... ---`), preserving 100% of
/// user YAML keys, comments, line endings, and Markdown body.
/// Returns `None` when `entry` has no non-empty `impact_factor`, when no change is needed,
/// or when the note lacks valid leading YAML frontmatter.
fn update_frontmatter_journal_metrics(content: &str, entry: &Value) -> Option<String> {
    let has_if = match entry.get("impact_factor") {
        Some(Value::Number(_)) => true,
        Some(Value::String(s)) => !s.trim().is_empty(),
        _ => false,
    };
    if !has_if {
        return None;
    }

    let eol = if content.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let has_bom = content.starts_with('\u{feff}');
    let body_src = content.strip_prefix('\u{feff}').unwrap_or(content);

    let after_open = body_src
        .strip_prefix("---\r\n")
        .or_else(|| body_src.strip_prefix("---\n"))?;

    let mut fm_lines: Vec<&str> = Vec::new();
    let mut rest_start_byte: Option<usize> = None;
    let mut offset = 0usize;
    for chunk in after_open.split_inclusive('\n') {
        let stripped = chunk.trim_end_matches(['\r', '\n']);
        if stripped == "---" {
            rest_start_byte = Some(offset + chunk.len());
            break;
        }
        fm_lines.push(stripped);
        offset += chunk.len();
    }
    if rest_start_byte.is_none() && offset < after_open.len() {
        let tail = after_open[offset..].trim_end_matches(['\r', '\n']);
        if tail == "---" {
            rest_start_byte = Some(after_open.len());
        }
    }
    let rest_idx = rest_start_byte?;
    let trailing_body = &after_open[rest_idx..];

    let s = |k: &str| entry.get(k).and_then(Value::as_str).unwrap_or("");
    let if_line = yaml_impact_factor_line(entry);
    let src_line = format!(
        "impact_factor_source: {}",
        yaml_quote(s("impact_factor_source"))
    );
    let part_line = format!("journal_partition: {}", yaml_quote(s("journal_partition")));

    let mut new_fm_lines: Vec<String> = Vec::with_capacity(fm_lines.len() + 3);
    let mut saw_if = false;
    let mut saw_src = false;
    let mut saw_part = false;
    for line in fm_lines {
        let is_top_level = !line.starts_with(' ') && !line.starts_with('\t');
        if is_top_level && line.starts_with("impact_factor:") && !saw_if {
            saw_if = true;
            new_fm_lines.push(if_line.clone());
        } else if is_top_level && line.starts_with("impact_factor_source:") && !saw_src {
            saw_src = true;
            new_fm_lines.push(src_line.clone());
        } else if is_top_level && line.starts_with("journal_partition:") && !saw_part {
            saw_part = true;
            new_fm_lines.push(part_line.clone());
        } else {
            new_fm_lines.push(line.to_string());
        }
    }
    if !saw_if {
        new_fm_lines.push(if_line);
    }
    if !saw_src {
        new_fm_lines.push(src_line);
    }
    if !saw_part {
        new_fm_lines.push(part_line);
    }

    let mut rebuilt = String::with_capacity(content.len() + 64);
    if has_bom {
        rebuilt.push('\u{feff}');
    }
    rebuilt.push_str("---");
    rebuilt.push_str(eol);
    for l in &new_fm_lines {
        rebuilt.push_str(l);
        rebuilt.push_str(eol);
    }
    rebuilt.push_str("---");
    if !trailing_body.is_empty() || after_open[..rest_idx].ends_with('\n') {
        rebuilt.push_str(eol);
    }
    rebuilt.push_str(trailing_body);

    if rebuilt == content {
        None
    } else {
        Some(rebuilt)
    }
}

fn render_formal_note_stub(entry: &Value, org_projects: &[String]) -> String {
    let s = |k: &str| entry.get(k).and_then(Value::as_str).unwrap_or("");
    let b = |k: &str| entry.get(k).and_then(Value::as_bool).unwrap_or(false);
    let str_vec = |k: &str| -> Vec<String> {
        entry
            .get(k)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    };

    let title = sanitize_single_line(s("title"));
    let cite_key = s("citation_key");
    let mut aliases = Vec::new();
    if !title.is_empty() {
        aliases.push(yaml_quote(&title));
    }
    if !cite_key.is_empty() && cite_key != title {
        aliases.push(yaml_quote(cite_key));
    }
    let collections = str_vec("collections");
    let collection_tags = str_vec("collection_tags");
    let authors = str_vec("authors");
    let domain = s("domain");
    let abstract_txt = s("abstract");
    let year_val = match entry.get("year") {
        Some(Value::String(y)) => y.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    let ocr_status = {
        let v = s("ocr_status");
        if v.is_empty() {
            "pending"
        } else {
            v
        }
    };
    let deep_status = {
        let v = s("deep_reading_status");
        if v.is_empty() {
            "pending"
        } else {
            v
        }
    };
    let raw_ft = s("fulltext_path");
    let ft_link = if ocr_status == "done" && !raw_ft.is_empty() && !raw_ft.starts_with('.') {
        format!("[[{raw_ft}]]")
    } else {
        String::new()
    };

    let mut lines = vec![
        "---".to_string(),
        format!("title: {}", yaml_quote(&title)),
        format!("aliases: [{}]", aliases.join(", ")),
        format!("year: {year_val}"),
        format!("journal: {}", yaml_quote(s("journal"))),
        format!("first_author: {}", yaml_quote(s("first_author"))),
        format!("zotero_key: {}", yaml_quote(s("zotero_key"))),
        format!("citation_key: {}", yaml_quote(cite_key)),
        format!("domain: {}", yaml_quote(domain)),
        format!("doi: {}", yaml_quote(s("doi"))),
        format!("pmid: {}", yaml_quote(s("pmid"))),
    ];
    lines.extend(yaml_list("collection_path", &collections));
    lines.extend(yaml_list("collection_tags", &collection_tags));
    lines.extend(yaml_list("projects", org_projects));
    lines.push(yaml_impact_factor_line(entry));
    lines.push(format!(
        "impact_factor_source: {}",
        yaml_quote(s("impact_factor_source"))
    ));
    lines.push(format!(
        "journal_partition: {}",
        yaml_quote(s("journal_partition"))
    ));
    lines.extend([
        format!("has_pdf: {}", if b("has_pdf") { "true" } else { "false" }),
        format!("do_ocr: {}", if b("do_ocr") { "true" } else { "false" }),
        format!("analyze: {}", if b("analyze") { "true" } else { "false" }),
        format!("ocr_status: {}", yaml_quote(ocr_status)),
        format!("deep_reading_status: {}", yaml_quote(deep_status)),
        format!("pdf_path: {}", yaml_quote(s("pdf_path"))),
        format!("fulltext_md_path: {}", yaml_quote(&ft_link)),
        format!("ocr_redo: {}", if b("ocr_redo") { "true" } else { "false" }),
        format!("ocr_time: {}", yaml_quote(s("ocr_time"))),
        "tags:".to_string(),
        "  - 文献阅读".to_string(),
        yaml_tag_line(domain),
        "---".to_string(),
        String::new(),
        format!("# {title}"),
        String::new(),
        "## 📄 文献基本信息".to_string(),
        String::new(),
        format!("- Zotero Key: `{}`", s("zotero_key")),
        format!("- Collection: {}", collections.join(", ")),
        format!("- 作者：{}", authors.join(", ")),
        String::new(),
        "## 摘要".to_string(),
        String::new(),
        if abstract_txt.is_empty() {
            "暂无摘要".to_string()
        } else {
            abstract_txt.to_string()
        },
        String::new(),
    ]);
    lines.join("\n")
}

fn normalize_selected_collections(cols: Vec<String>) -> Vec<String> {
    if cols.iter().any(|s| s == "*") {
        Vec::new()
    } else {
        cols
    }
}

fn parse_selected_collections(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.starts_with('[') {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(trimmed) {
            return normalize_selected_collections(
                arr.into_iter()
                    .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect(),
            );
        }
    }
    normalize_selected_collections(
        trimmed
            .split([',', ';', '\n'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect(),
    )
}

pub(crate) fn parse_selected_collections_from_doc(doc: &Map<String, Value>) -> Vec<String> {
    doc.get("zotero_selected_collections")
        .map(|v| match v {
            Value::String(s) => parse_selected_collections(s),
            Value::Array(arr) => normalize_selected_collections(
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect(),
            ),
            _ => Vec::new(),
        })
        .unwrap_or_default()
}

/// Mirror Python's `SyncService._finish_post_upgrade_sync()`:
/// when `vault-manifest.json` has `post_upgrade_sync_pending == true`, project
/// the synced formal-library items into `paperforge.db` (without clobbering
/// `ocr_catalog` or unrelated rows) and ONLY THEN atomically clear
/// `post_upgrade_sync_pending` to `false`, preserving all other manifest keys.
/// Fail closed: if DB projection fails, `post_upgrade_sync_pending` stays `true`.
fn finish_post_upgrade_sync(
    vault: &Path,
    engine: &Path,
    synced_items: &[Value],
    prune_missing: bool,
    generated_at: &str,
) -> Result<bool, String> {
    let dot_pf_manifest = vault.join(".paperforge").join("vault-manifest.json");
    let manifest_path = if dot_pf_manifest.is_file() {
        dot_pf_manifest
    } else {
        engine.join("vault-manifest.json")
    };
    if !manifest_path.is_file() {
        return Ok(false);
    }
    let raw = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("Failed to read vault-manifest.json: {e}"))?;
    let mut doc: Map<String, Value> = match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Object(m)) => m,
        Ok(_) => return Err("vault-manifest.json is not a JSON object".to_string()),
        Err(e) => return Err(format!("Failed to parse vault-manifest.json: {e}")),
    };
    if doc
        .get("post_upgrade_sync_pending")
        .and_then(Value::as_bool)
        != Some(true)
    {
        return Ok(false);
    }

    let expected = synced_items
        .iter()
        .filter(|e| {
            e.get("zotero_key")
                .and_then(Value::as_str)
                .is_some_and(|k| !k.is_empty())
        })
        .count();
    let (projected, _) = crate::index_ops::refresh_papers_in_db_full(
        vault,
        synced_items,
        prune_missing,
        generated_at,
    )?;
    if projected != expected {
        return Err(format!(
            "First sync could not publish all papers to the search index ({projected}/{expected})."
        ));
    }

    doc.insert("post_upgrade_sync_pending".into(), json!(false));
    doc.insert("updated_at".into(), json!(now_utc_iso()));
    let out = serde_json::to_vec_pretty(&Value::Object(doc))
        .map_err(|e| format!("Failed to serialize vault-manifest.json: {e}"))?;
    atomic_write_bytes(&manifest_path, &out)
        .map_err(|e| format!("Failed to write vault-manifest.json: {e}"))?;
    Ok(true)
}

/// Resolve the vault-relative literature directory path (POSIX `/` separators),
/// defaulting to `"Resources/Literature"` when config is unavailable.
pub(crate) fn resolve_lit_dir_rel(vault: &Path) -> String {
    let clean_vault =
        strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let lit_abs = load_canonical_config(vault)
        .ok()
        .and_then(|cfg| {
            resolve_vault_paths(vault, &cfg.doc)
                .get("literature")
                .and_then(Value::as_str)
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| clean_vault.join("Resources").join("Literature"));
    lit_abs
        .strip_prefix(&clean_vault)
        .or_else(|_| lit_abs.strip_prefix(vault))
        .ok()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .map(|s| s.trim_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Resources/Literature".to_string())
}

/// Create `<vault>/<base_dir>/PaperForge Hub.base` (default `<vault>/Bases/PaperForge Hub.base`)
/// with the canonical Obsidian Bases YAML schema ONLY if it does not already exist.
pub(crate) fn is_broken_unindented_base_yaml(text: &str) -> bool {
    text.contains("\n- type: paperforge-table\nname: ")
        || text.contains("\r\n- type: paperforge-table\r\nname: ")
}

fn build_canonical_base_yaml(
    header_comments: &[String],
    folder_filter: &str,
    view_name: &str,
) -> String {
    let mut lines: Vec<String> = Vec::with_capacity(64);
    if header_comments.is_empty() {
        lines.push("# paperforge-base-schema: 2".to_string());
    } else {
        for c in header_comments {
            lines.push(c.clone());
        }
    }
    let clean_view = view_name.replace(['\r', '\n'], "").replace('"', "\\\"");
    let effective_view = if clean_view.trim().is_empty() {
        "文献库".to_string()
    } else {
        clean_view
    };
    lines.extend([
        "filters:".to_string(),
        "  and:".to_string(),
        format!("    - file.inFolder(\"{folder_filter}\")"),
        "    - file.ext == \"md\"".to_string(),
        "    - \"!zotero_key.isEmpty()\"".to_string(),
        "properties:".to_string(),
        "  zotero_key:".to_string(),
        "    displayName: \"Zotero Key\"".to_string(),
        "  title:".to_string(),
        "    displayName: \"标题\"".to_string(),
        "  year:".to_string(),
        "    displayName: \"年份\"".to_string(),
        "  first_author:".to_string(),
        "    displayName: \"第一作者\"".to_string(),
        "  journal:".to_string(),
        "    displayName: \"期刊\"".to_string(),
        "  impact_factor:".to_string(),
        "    displayName: \"IF\"".to_string(),
        "  projects:".to_string(),
        "    displayName: \"项目归属\"".to_string(),
        "  domain:".to_string(),
        "    displayName: \"领域\"".to_string(),
        "  has_pdf:".to_string(),
        "    displayName: \"附件\"".to_string(),
        "  do_ocr:".to_string(),
        "    displayName: \"OCR\"".to_string(),
        "  analyze:".to_string(),
        "    displayName: \"精读\"".to_string(),
        "  ocr_status:".to_string(),
        "    displayName: \"状态\"".to_string(),
        "  ocr_time:".to_string(),
        "    displayName: \"解析时间\"".to_string(),
        "  deep_reading_status:".to_string(),
        "    displayName: \"精读状态\"".to_string(),
        "  pdf_path:".to_string(),
        "    displayName: \"PDF 路径\"".to_string(),
        "views:".to_string(),
        format!("  # PAPERFORGE_VIEW: {effective_view}"),
        "  - type: paperforge-table".to_string(),
        format!("    name: \"{effective_view}\""),
        "    order:".to_string(),
        "      - title".to_string(),
        "      - first_author".to_string(),
        "      - year".to_string(),
        "      - journal".to_string(),
        "      - impact_factor".to_string(),
        "      - projects".to_string(),
        "      - domain".to_string(),
        "      - ocr_status".to_string(),
        String::new(),
    ]);
    lines.join("\n")
}

/// Auto-heal any existing `.base` file in `<vault>/Bases/` that was generated with
/// the broken unindented YAML from earlier Rust line-continuation builds (such as
/// `Bases/pf-inbox.base`, `Bases/PaperForge Hub.base`, or `Bases/Literature Hub.base`).
/// Never creates new files and never touches healthy or user-authored `.base` files.
pub(crate) fn heal_broken_paperforge_bases_in_vault(vault: &Path) -> usize {
    let base_dir = load_canonical_config(vault)
        .ok()
        .and_then(|cfg| {
            resolve_vault_paths(vault, &cfg.doc)
                .get("bases")
                .and_then(Value::as_str)
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| vault.join("Bases"));
    let Ok(entries) = fs::read_dir(&base_dir) else {
        return 0;
    };
    let mut healed = 0usize;
    for ent in entries.flatten() {
        let p = ent.path();
        if !p.is_file() {
            continue;
        }
        let is_base = p
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("base"));
        if !is_base {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        if !is_broken_unindented_base_yaml(&raw) {
            continue;
        }
        let mut headers: Vec<String> = Vec::new();
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with('#') {
                headers.push(trimmed.to_string());
            } else if !trimmed.is_empty() {
                break;
            }
        }
        let mut folder_filter = "Resources/Literature".to_string();
        let mut view_name = String::new();
        for line in raw.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("- file.inFolder(\"") {
                if let Some(end) = rest.find("\")") {
                    let f = rest[..end].trim();
                    if !f.is_empty() {
                        folder_filter = f.to_string();
                    }
                }
            } else if let Some(rest) = trimmed.strip_prefix("name: \"") {
                if let Some(end) = rest.rfind('"') {
                    let n = rest[..end].trim();
                    if !n.is_empty() {
                        view_name = n.to_string();
                    }
                }
            }
        }
        if view_name.is_empty() {
            view_name = p
                .file_stem()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty() && *s != "PaperForge Hub" && *s != "Literature Hub")
                .unwrap_or("文献库")
                .to_string();
        }
        let fixed = build_canonical_base_yaml(&headers, &folder_filter, &view_name);
        if atomic_write_bytes(&p, fixed.as_bytes()).is_ok() {
            healed += 1;
        }
    }
    healed
}

/// Atomic write; never overwrites user customizations.
pub(crate) fn ensure_literature_hub_base(vault: &Path, lit_dir_rel: &str) -> Result<bool, String> {
    let _ = heal_broken_paperforge_bases_in_vault(vault);
    let base_dir = load_canonical_config(vault)
        .ok()
        .and_then(|cfg| {
            resolve_vault_paths(vault, &cfg.doc)
                .get("bases")
                .and_then(Value::as_str)
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| vault.join("Bases"));
    let hub_path = base_dir.join("PaperForge Hub.base");
    if hub_path.exists() {
        let broken_unindented = fs::read_to_string(&hub_path)
            .ok()
            .is_some_and(|s| is_broken_unindented_base_yaml(&s));
        if !broken_unindented {
            return Ok(false);
        }
    }
    fs::create_dir_all(&base_dir).map_err(|e| format!("Failed to create bases directory: {e}"))?;
    let clean_filter = lit_dir_rel
        .replace(['\r', '\n'], "")
        .trim()
        .replace('\\', "/")
        .trim_matches('/')
        .replace('"', "\\\"");
    let folder_filter = if clean_filter.is_empty() {
        "Resources/Literature".to_string()
    } else {
        clean_filter
    };
    let content = build_canonical_base_yaml(&[], &folder_filter, "文献库");
    atomic_write_bytes(&hub_path, content.as_bytes())
        .map_err(|e| format!("Failed to write PaperForge Hub.base: {e}"))?;
    Ok(true)
}

/// Detect legacy v1.5 vault directories so fresh-v2 manifest initialization never
/// suppresses a genuine legacy vault upgrade prompt.
pub(crate) fn has_legacy_v15_vault_dirs(vault: &Path) -> bool {
    vault.join("System").join("PaperForge").is_dir()
        || vault.join("00_Control").is_dir()
        || vault.join("99_System").is_dir()
        || vault.join("99_System").join("PaperForge").is_dir()
        || vault.join("exports").is_dir()
}

/// Write canonical `.paperforge/vault-manifest.json` (`layout_version: 2`) for a
/// brand-new v2 vault when no manifest exists yet and no legacy v1.5 directories
/// or legacy config migration requirements are present. Never overwrites an
/// existing manifest.
pub(crate) fn ensure_canonical_v2_manifest_if_fresh(vault: &Path) -> Result<bool, String> {
    let dot_pf = vault.join(".paperforge");
    let manifest_path = dot_pf.join("vault-manifest.json");
    if manifest_path.exists() {
        return Ok(false);
    }
    let has_canonical_v2_db = dot_pf.join("indexes").join("paperforge.db").is_file();
    let has_active_legacy_engine = [
        vault.join("System").join("PaperForge"),
        vault.join("99_System").join("PaperForge"),
    ]
    .iter()
    .any(|p| p.is_dir() && crate::query_ops::has_legacy_engine_artifacts(p));
    if has_active_legacy_engine || (!has_canonical_v2_db && has_legacy_v15_vault_dirs(vault)) {
        return Ok(false);
    }
    if let Err(crate::config_ops::ConfigIssue::MigrationRequired(_)) = load_canonical_config(vault)
    {
        return Ok(false);
    }
    fs::create_dir_all(&dot_pf)
        .map_err(|e| format!("Failed to create .paperforge directory: {e}"))?;
    let now = now_utc_iso();
    let manifest = json!({
        "schema_version": 1,
        "layout_version": 2,
        "paperforge_version": PF_VERSION,
        "engine_ssot": "sqlite",
        "default_system_dir": ".paperforge",
        "heal_pending": false,
        "post_upgrade_sync_pending": false,
        "heavy_cutover_pending": false,
        "reconcile_epoch": 2,
        "created_at": now,
        "updated_at": now,
    });
    let bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|e| format!("Failed to serialize vault-manifest.json: {e}"))?;
    atomic_write_bytes(&manifest_path, &bytes)
        .map_err(|e| format!("Failed to write vault-manifest.json: {e}"))?;
    Ok(true)
}

pub(crate) fn resolve_zotero_dir_for_vault(
    vault: &Path,
    configured_raw: Option<&str>,
    explicitly_configured: bool,
) -> Option<PathBuf> {
    let cfg_path = configured_raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let located = match detect_zotero_location(vault, cfg_path.as_deref()) {
        ZoteroLocationStatus::InsideVault { zotero_dir }
        | ZoteroLocationStatus::OutsideWithJunction {
            target_dir: zotero_dir,
            ..
        }
        | ZoteroLocationStatus::OutsideNoJunction { zotero_dir } => Some(zotero_dir),
        ZoteroLocationStatus::Missing => None,
    };
    if let Some(p) = located.filter(|p| p.join("zotero.sqlite").is_file()) {
        return Some(p);
    }
    if explicitly_configured {
        // Fail closed when user explicitly configured zotero_data_dir: never
        // silently sync a different host Zotero library.
        return None;
    }
    crate::native_engines::env_or_auto_detect_zotero_data_dir()
        .filter(|p| p.join("zotero.sqlite").is_file())
}

fn read_domain_map(engine: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let cfg_path = engine.join("config").join("domain-collections.json");
    let Ok(raw) = fs::read_to_string(cfg_path) else {
        return map;
    };
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&raw) else {
        return map;
    };
    for (domain, val) in obj {
        if let Some(arr) = val.as_array() {
            for col in arr {
                if let Some(name) = col.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    map.insert(name.to_ascii_lowercase(), domain.clone());
                }
            }
        } else if let Some(cols) = val.get("collections").and_then(Value::as_array) {
            for col in cols {
                if let Some(name) = col.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    map.insert(name.to_ascii_lowercase(), domain.clone());
                }
            }
        }
    }
    map
}

fn is_same_dir_name(lit_dir: &Path, name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return false;
    }
    lit_dir
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|base| base.eq_ignore_ascii_case(trimmed))
}

struct WorkspaceDirIndex {
    flat: HashMap<String, PathBuf>,
    by_parent: HashMap<(String, String), PathBuf>,
    any_domain: HashMap<String, PathBuf>,
    lit_dir_canon: PathBuf,
    vault_clean: String,
}

fn extract_ws_key_from_dir_name(name: &str) -> Option<String> {
    let key_part = name
        .split_once(" - ")
        .map(|(k, _)| k)
        .unwrap_or(name)
        .trim();
    if !key_part.is_empty()
        && key_part.len() == 8
        && key_part.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        Some(key_part.to_ascii_uppercase())
    } else {
        None
    }
}

fn clean_path_str(p: &Path) -> String {
    let c = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = c.to_string_lossy().replace('\\', "/");
    s.strip_prefix("//?/").map(ToOwned::to_owned).unwrap_or(s)
}

impl WorkspaceDirIndex {
    /// Scan `lit_dir` and its immediate non-nested domain subdirectories ONCE
    /// so per-paper workspace lookups are O(1) instead of O(N * M) `read_dir` calls.
    fn build(vault: &Path, lit_dir: &Path) -> Self {
        let mut flat = HashMap::new();
        let mut by_parent = HashMap::new();
        let mut any_domain = HashMap::new();
        let lit_dir_canon = fs::canonicalize(lit_dir).unwrap_or_else(|_| lit_dir.to_path_buf());
        let vault_clean = clean_path_str(vault);

        if let Ok(rd) = fs::read_dir(lit_dir) {
            let mut domain_dirs: Vec<(String, PathBuf)> = Vec::new();
            for ent in rd.flatten() {
                let p = ent.path();
                if !p.is_dir() {
                    continue;
                }
                let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if is_same_dir_name(lit_dir, name) {
                    continue;
                }
                if let Some(k) = extract_ws_key_from_dir_name(name) {
                    flat.entry(k).or_insert_with(|| p.clone());
                } else {
                    domain_dirs.push((name.to_ascii_lowercase(), p));
                }
            }
            domain_dirs.sort_by(|a, b| a.0.cmp(&b.0));
            for (dom_lower, dom_path) in domain_dirs {
                if let Ok(sub_rd) = fs::read_dir(&dom_path) {
                    for sub in sub_rd.flatten() {
                        let sp = sub.path();
                        if !sp.is_dir() {
                            continue;
                        }
                        let Some(sname) = sp.file_name().and_then(|n| n.to_str()) else {
                            continue;
                        };
                        if let Some(k) = extract_ws_key_from_dir_name(sname) {
                            by_parent
                                .entry((dom_lower.clone(), k.clone()))
                                .or_insert_with(|| sp.clone());
                            any_domain.entry(k).or_insert(sp);
                        }
                    }
                }
            }
        }

        Self {
            flat,
            by_parent,
            any_domain,
            lit_dir_canon,
            vault_clean,
        }
    }

    fn find_in_parent(&self, lit_dir: &Path, parent: &Path, key: &str) -> Option<PathBuf> {
        let ku = key.to_ascii_uppercase();
        if parent == lit_dir {
            return self.flat.get(&ku).cloned();
        }
        let dom_lower = parent
            .file_name()
            .and_then(|n| n.to_str())
            .map(|s| s.to_ascii_lowercase())?;
        self.by_parent.get(&(dom_lower, ku)).cloned()
    }
}

fn is_under_stale_nested_dir(lit_dir: &Path, lit_dir_canon: &Path, candidate: &Path) -> bool {
    let cand_canon = fs::canonicalize(candidate).unwrap_or_else(|_| candidate.to_path_buf());
    let rel = cand_canon
        .strip_prefix(lit_dir_canon)
        .or_else(|_| candidate.strip_prefix(lit_dir));
    let Ok(rel) = rel else {
        return false;
    };
    let mut comps = rel.components();
    let Some(std::path::Component::Normal(first)) = comps.next() else {
        return false;
    };
    first
        .to_str()
        .is_some_and(|name| is_same_dir_name(lit_dir, name))
}

fn workspace_parent_dir(lit_dir: &Path, domain: &str, domain_mode: &str) -> PathBuf {
    if domain_mode.eq_ignore_ascii_case("unified")
        || domain.trim().is_empty()
        || is_same_dir_name(lit_dir, domain)
    {
        lit_dir.to_path_buf()
    } else {
        lit_dir.join(domain)
    }
}

fn resolve_domain(
    item: &ZoteroItem,
    existing: Option<&Value>,
    domain_map: &HashMap<String, String>,
    lit_dir: &Path,
    _domain_mode: &str,
) -> String {
    if let Some(prev) = existing
        .and_then(|e| e.get("domain"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        // Ignore legacy self-nested domain tags (e.g. `"Literature"` under `Resources/Literature`)
        // so upgraded vaults re-resolve to the active collection domain.
        if !is_same_dir_name(lit_dir, prev) {
            return prev.to_string();
        }
    }
    for col in &item.collections {
        let lower = col.to_ascii_lowercase();
        if let Some(d) = domain_map.get(&lower) {
            return d.clone();
        }
        if let Some(seg) = col
            .split('/')
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(d) = domain_map.get(&seg.to_ascii_lowercase()) {
                return d.clone();
            }
        }
    }
    item.collections
        .first()
        .and_then(|c| c.split('/').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("General")
        .to_string()
}

fn find_workspace_in_dir(dir: &Path, key: &str) -> Option<PathBuf> {
    let prefix = format!("{key} - ");
    let rd = fs::read_dir(dir).ok()?;
    for ent in rd.flatten() {
        let p = ent.path();
        if p.is_dir() {
            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                if name.starts_with(&prefix) || name == key {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn find_existing_workspace(
    vault: &Path,
    lit_dir: &Path,
    domain: &str,
    domain_mode: &str,
    key: &str,
    existing: Option<&Value>,
    ws_index: &WorkspaceDirIndex,
) -> Option<PathBuf> {
    // 1. Preferred parent directory (flat `lit_dir` in unified mode, `lit_dir/<domain>` otherwise).
    let preferred_parent = workspace_parent_dir(lit_dir, domain, domain_mode);
    if let Some(p) = ws_index.find_in_parent(lit_dir, &preferred_parent, key) {
        return Some(p);
    }
    // 2. Existing index entry's paper_root / main_note_path parent if still present on disk,
    //    skipping stale self-nested dirs (e.g. `Resources/Literature/Literature/...`).
    if let Some(prev) = existing {
        if let Some(pr) = prev
            .get("paper_root")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let cand = vault.join(pr.trim_end_matches('/'));
            if cand.is_dir()
                && cand != lit_dir
                && !is_under_stale_nested_dir(lit_dir, &ws_index.lit_dir_canon, &cand)
            {
                return Some(cand);
            }
        }
        if let Some(np) = prev
            .get("main_note_path")
            .or_else(|| prev.get("note_path"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let note_abs = vault.join(np);
            if let Some(parent) = note_abs.parent().filter(|p| p.is_dir()) {
                if parent != lit_dir
                    && !is_under_stale_nested_dir(lit_dir, &ws_index.lit_dir_canon, parent)
                {
                    return Some(parent.to_path_buf());
                }
            }
        }
    }
    // 3. Fallback across `lit_dir` (in unified mode) and sibling domain directories so changing
    //    domain/collection formatting never creates duplicate workspaces, while always skipping
    //    stale self-nested directories such as `Resources/Literature/Literature/`.
    let ku = key.to_ascii_uppercase();
    if !domain_mode.eq_ignore_ascii_case("unified") {
        if let Some(found) = ws_index.flat.get(&ku) {
            return Some(found.clone());
        }
    }
    if let Some(found) = ws_index.any_domain.get(&ku) {
        return Some(found.clone());
    }
    // Handle non-8-char legacy keys only as a rare fallback without scanning on normal keys.
    if extract_ws_key_from_dir_name(key).is_none() {
        if let Some(found) = find_workspace_in_dir(&preferred_parent, key) {
            return Some(found);
        }
        if !domain_mode.eq_ignore_ascii_case("unified") {
            if let Some(found) = find_workspace_in_dir(lit_dir, key) {
                return Some(found);
            }
        }
    }
    None
}

/// Self-heal a legacy `<KEY> - <Title>.md` formal note inside a workspace dir to
/// the canonical `<KEY>.md` filename (matching Python `sync.py`), preserving user edits.
fn heal_legacy_workspace_note(ws_dir: &Path, key: &str, main_note_path: &Path) {
    if main_note_path.exists() || !ws_dir.is_dir() {
        return;
    }
    let prefix = format!("{key} - ");
    let Ok(rd) = fs::read_dir(ws_dir) else {
        return;
    };
    for ent in rd.flatten() {
        let p = ent.path();
        if !p.is_file() {
            continue;
        }
        if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
            if name.starts_with(&prefix)
                && name.ends_with(".md")
                && fs::rename(&p, main_note_path).is_ok()
            {
                break;
            }
        }
    }
}

fn normalize_rel_fast(vault: &Path, vault_clean: &str, path: &Path) -> String {
    if let Ok(rel) = path.strip_prefix(vault) {
        return rel.to_string_lossy().replace('\\', "/");
    }
    let p_s = clean_path_str(path);
    let v_prefix = format!("{}/", vault_clean.trim_end_matches('/'));
    if let Some(rest) = p_s.strip_prefix(&v_prefix) {
        return rest.to_string();
    }
    if cfg!(windows)
        && p_s
            .get(..v_prefix.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(&v_prefix))
    {
        return p_s[v_prefix.len()..].to_string();
    }
    p_s
}

pub(crate) fn classify_publication_status(
    item_type: &str,
    journal: &str,
    doi: &str,
) -> &'static str {
    if item_type.trim().eq_ignore_ascii_case("preprint") {
        return "preprint";
    }
    let mut doi_norm = doi.trim().to_ascii_lowercase();
    for pref in ["https://doi.org/", "http://doi.org/", "doi:"] {
        if let Some(rest) = doi_norm.strip_prefix(pref) {
            doi_norm = rest.trim().to_string();
            break;
        }
    }
    for prefix in [
        "10.1101/",
        "10.48550/arxiv.",
        "10.21203/rs.",
        "10.26434/chemrxiv",
        "10.2139/ssrn.",
    ] {
        if doi_norm.starts_with(prefix) {
            return "preprint";
        }
    }
    let j_norm = journal.trim().to_ascii_lowercase();
    for marker in [
        "arxiv",
        "biorxiv",
        "medrxiv",
        "chemrxiv",
        "research square",
        "ssrn",
        "preprints.org",
        "osf preprints",
    ] {
        if j_norm.contains(marker) {
            return "preprint";
        }
    }
    "peer_reviewed"
}

#[allow(clippy::too_many_arguments)]
fn build_synced_entry(
    vault: &Path,
    engine: &Path,
    lit_dir: &Path,
    ocr_root: &Path,
    zotero_dir: &Path,
    base_att_dir: Option<&Path>,
    item: &ZoteroItem,
    existing: Option<&Value>,
    domain_map: &HashMap<String, String>,
    domain_mode: &str,
    journal_metrics_mode: &str,
    allow_journal_network: bool,
    ws_index: &WorkspaceDirIndex,
) -> (Value, PathBuf, PathBuf) {
    let domain = resolve_domain(item, existing, domain_map, lit_dir, domain_mode);
    let authors = item.authors();
    let first_author = authors.first().cloned().unwrap_or_default();
    let col_meta = collection_fields(&item.collections);
    let mut has_pdf = item.attachments.iter().any(|a| {
        a.content_type == "application/pdf" || a.path.to_ascii_lowercase().ends_with(".pdf")
    });
    let mut pdf_path = item
        .main_pdf
        .as_deref()
        .map(|p| {
            normalize_pdf_path_for_vault(&obsidian_wikilink_for_pdf(
                p,
                vault,
                Some(zotero_dir),
                base_att_dir,
            ))
        })
        .unwrap_or_default();

    // Offline fetched-PDF fallback: when Zotero SQLite has no readable PDF on disk,
    // check `<engine_dir>/fetched-pdfs/<zotero_key>.pdf`.
    let zotero_pdf_exists = !pdf_path.trim().is_empty() && {
        let stripped = pdf_path
            .trim()
            .strip_prefix("[[")
            .and_then(|s| s.strip_suffix("]]"))
            .unwrap_or(pdf_path.trim());
        let p = Path::new(stripped);
        if p.is_absolute() {
            p.is_file()
        } else {
            vault.join(p).is_file()
        }
    };
    if !zotero_pdf_exists {
        let local_fetched = engine
            .join("fetched-pdfs")
            .join(format!("{}.pdf", item.key));
        if local_fetched
            .metadata()
            .map(|m| m.is_file() && m.len() > 0)
            .unwrap_or(false)
        {
            has_pdf = true;
            pdf_path = normalize_rel_fast(vault, &ws_index.vault_clean, &local_fetched);
        }
    }

    let ws_dir = find_existing_workspace(
        vault,
        lit_dir,
        &domain,
        domain_mode,
        &item.key,
        existing,
        ws_index,
    )
    .unwrap_or_else(|| {
        let slug = slugify_filename(&item.title);
        workspace_parent_dir(lit_dir, &domain, domain_mode).join(format!("{} - {slug}", item.key))
    });
    // Canonical formal note filename shared with Python sync: `<ws_dir>/<KEY>.md`
    let main_note_path = ws_dir.join(format!("{}.md", item.key));
    let paper_root_rel = format!("{}/", normalize_rel_fast(vault, &ws_index.vault_clean, &ws_dir));
    let main_note_rel = normalize_rel_fast(vault, &ws_index.vault_clean, &main_note_path);
    let ai_rel = format!(
        "{}/",
        normalize_rel_fast(vault, &ws_index.vault_clean, &ws_dir.join("ai"))
    );

    // Discover OCR artifacts on disk (including v2 bundles and legacy/moved bundles without meta.json).
    let ocr_dir = ocr_root.join(&item.key);
    let meta_ocr_status = crate::ocr_artifact::read_ocr_manifest(&ocr_dir)
        .filter(|m| !m.corrupt && !m.status.is_empty())
        .map(|m| m.status);
    let disk_fulltext = crate::ocr_artifact::resolve_fulltext_md(&ocr_dir)
        .map(|p| normalize_rel_fast(vault, &ws_index.vault_clean, &p))
        .unwrap_or_default();
    let disk_ocr_json = crate::ocr_artifact::resolve_raw_truth(&ocr_dir)
        .or_else(|| crate::ocr_artifact::resolve_structured_blocks(&ocr_dir))
        .map(|p| normalize_rel_fast(vault, &ws_index.vault_clean, &p))
        .unwrap_or_default();
    let disk_ocr_status = meta_ocr_status.as_deref().unwrap_or(
        if !disk_fulltext.is_empty() || !disk_ocr_json.is_empty() {
            "done"
        } else {
            "pending"
        },
    );

    let publication_status = classify_publication_status(
        &item.item_type,
        item.publication_title.as_deref().unwrap_or(""),
        item.doi.as_deref().unwrap_or(""),
    );
    // Resolve journal metrics (EasyScholar `.cc` 4-layer anti-ban, SQLite cache, Zotero extra/plugin).
    // Preprints are strictly isolated and never inherit spurious journal IF or burn EasyScholar quota.
    let resolved_jm = if publication_status == "preprint" {
        crate::journal_metrics::JournalMetric::default()
    } else {
        crate::journal_metrics::lookup_journal_metric(
            item.publication_title.as_deref().unwrap_or(""),
            item.extra.as_deref().unwrap_or(""),
            vault,
            item.issn.as_deref().unwrap_or(""),
            Some(zotero_dir),
            journal_metrics_mode,
            allow_journal_network,
        )
    };

    let mut obj = Map::new();
    obj.insert("zotero_key".into(), json!(item.key));
    obj.insert(
        "citation_key".into(),
        json!(item.cite_key.as_deref().unwrap_or("")),
    );
    obj.insert("domain".into(), json!(domain));
    obj.insert("title".into(), json!(item.title));
    obj.insert("authors".into(), json!(authors));
    obj.insert("first_author".into(), json!(first_author));
    obj.insert(
        "abstract".into(),
        json!(item.abstract_text.as_deref().unwrap_or("")),
    );
    obj.insert(
        "journal".into(),
        json!(item.publication_title.as_deref().unwrap_or("")),
    );
    obj.insert(
        "year".into(),
        json!(item.year.map(|y| y.to_string()).unwrap_or_default()),
    );
    obj.insert("doi".into(), json!(item.doi.as_deref().unwrap_or("")));
    obj.insert("pmid".into(), json!(item.pmid.as_deref().unwrap_or("")));
    obj.insert(
        "collection_path".into(),
        json!(col_meta.collections.join(" | ")),
    );
    obj.insert("collections".into(), json!(col_meta.collections));
    obj.insert("collection_tags".into(), json!(col_meta.collection_tags));
    obj.insert("collection_group".into(), json!(col_meta.collection_group));
    obj.insert("zotero_out_of_scope".into(), json!(false));
    obj.insert("has_pdf".into(), json!(has_pdf));
    let effective_pdf_selection_conflict = if item.pdf_selection_conflict {
        crate::ocr_conflicts_ops::has_distinct_zotero_pdf_attachments(zotero_dir, &item.key)
            .unwrap_or(true)
    } else {
        false
    };
    obj.insert(
        "pdf_selection_conflict".into(),
        json!(effective_pdf_selection_conflict),
    );
    obj.insert("pdf_path".into(), json!(pdf_path));
    obj.insert("ocr_status".into(), json!(disk_ocr_status));
    obj.insert("deep_reading_status".into(), json!("pending"));
    obj.insert("do_ocr".into(), json!(false));
    obj.insert("analyze".into(), json!(false));
    obj.insert("ocr_job_id".into(), json!(""));
    obj.insert("ocr_md_path".into(), json!(disk_fulltext));
    obj.insert("ocr_json_path".into(), json!(disk_ocr_json));
    obj.insert("ocr_redo".into(), json!(false));
    obj.insert("ocr_time".into(), json!(""));
    obj.insert("impact_factor".into(), json!(resolved_jm.impact_factor));
    obj.insert(
        "impact_factor_source".into(),
        json!(resolved_jm.impact_factor_source),
    );
    obj.insert(
        "impact_factor_year".into(),
        json!(resolved_jm.impact_factor_year),
    );
    obj.insert("publication_status".into(), json!(publication_status));
    obj.insert(
        "journal_partition".into(),
        json!(resolved_jm.journal_partition),
    );
    obj.insert("note_path".into(), json!(main_note_rel));
    obj.insert("main_note_path".into(), json!(main_note_rel));
    obj.insert("paper_root".into(), json!(paper_root_rel));
    obj.insert("fulltext_path".into(), json!(disk_fulltext));
    obj.insert("deep_reading_md_path".into(), json!(""));
    obj.insert("deep_reading_path".into(), json!(""));
    obj.insert("ai_path".into(), json!(ai_rel));

    // Preserve PaperForge-owned and custom fields from the existing entry!
    if let Some(Value::Object(prev)) = existing {
        for field in PRESERVED_FIELDS {
            if let Some(v) = prev.get(*field) {
                if v.is_null() {
                    continue;
                }
                if matches!(
                    *field,
                    "impact_factor" | "impact_factor_source" | "journal_partition"
                ) {
                    // Fresh resolved metrics always take precedence over stale/empty previous values;
                    // also never preserve internal `easyscholar_miss` sentinel.
                    if resolved_jm.is_hit() {
                        continue;
                    }
                    if *field == "impact_factor_source"
                        && v.as_str() == Some(crate::journal_metrics::EASYSCHOLAR_MISS_SOURCE)
                    {
                        continue;
                    }
                    let prev_has_if = prev
                        .get("impact_factor")
                        .and_then(|iv| match iv {
                            Value::String(s) => Some(!s.trim().is_empty()),
                            Value::Number(_) => Some(true),
                            _ => None,
                        })
                        .unwrap_or(false);
                    if !prev_has_if {
                        continue;
                    }
                }
                if matches!(*field, "fulltext_path" | "ocr_md_path" | "ocr_json_path") {
                    let prev_empty = v.as_str().map(str::trim).unwrap_or("").is_empty();
                    let discovered_non_empty = obj
                        .get(*field)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .is_some_and(|s| !s.is_empty());
                    if prev_empty && discovered_non_empty {
                        continue;
                    }
                }
                if *field == "ocr_status" {
                    let prev_s = v.as_str().map(str::trim).unwrap_or("");
                    let cur_s = obj.get("ocr_status").and_then(Value::as_str).unwrap_or("");
                    if cur_s == "done" && (prev_s.is_empty() || prev_s == "pending") {
                        continue;
                    }
                }
                obj.insert((*field).to_string(), v.clone());
            }
        }
        // Keep any custom/extension fields not produced by Zotero sync.
        for (k, v) in prev {
            if !obj.contains_key(k) {
                obj.insert(k.clone(), v.clone());
            }
        }
    }

    (Value::Object(obj), ws_dir, main_note_path)
}

#[derive(Default)]
struct SyncFlags {
    json_out: bool,
    dry_run: bool,
    all_collections: bool,
    index_only: bool,
    rebuild_index: bool,
    selection_only: bool,
    explicit_sqlite: bool,
}

fn parse_sync_argv(argv: &[String]) -> Option<SyncFlags> {
    if argv.first().map(String::as_str) != Some("sync") {
        return None;
    }
    let mut flags = SyncFlags::default();
    let mut i = 1;
    while i < argv.len() {
        let arg = argv[i].as_str();
        match arg {
            "--json" => flags.json_out = true,
            "--dry-run" => flags.dry_run = true,
            "--all-collections" => flags.all_collections = true,
            "--index" => flags.index_only = true,
            "--rebuild-index" => flags.rebuild_index = true,
            "--selection" => flags.selection_only = true,
            "--source-mode" | "--zotero-source-mode" => {
                let mode = argv.get(i + 1)?.trim().to_ascii_lowercase();
                if mode == "sqlite" {
                    flags.explicit_sqlite = true;
                } else {
                    // BBT or unknown mode falls through to Python.
                    return None;
                }
                i += 1;
            }
            s if s.starts_with("--source-mode=") || s.starts_with("--zotero-source-mode=") => {
                let mode = s.split_once('=')?.1.trim().to_ascii_lowercase();
                if mode == "sqlite" {
                    flags.explicit_sqlite = true;
                } else {
                    return None;
                }
            }
            // `--prune`, `--prune-force`, and any exotic flag fall through to Python.
            _ => return None,
        }
        i += 1;
    }
    Some(flags)
}

/// CLI fast-path for `paperforge sync` in Zotero SQLite direct mode.
/// Returns `None` for BBT mode, `--prune`, missing `zotero.sqlite` (when Python is
/// available), or any unrecognized flag so Python keeps working unchanged.
pub fn try_handle_sync_cli(
    vault: &Path,
    argv: &[String],
    python_available: bool,
) -> Option<(i32, String, String)> {
    let mut noop = |_cur: usize, _tot: usize, _phase: &str, _item: &str| {};
    try_handle_sync_cli_with_progress(vault, argv, python_available, &mut noop)
}

/// Progress-reporting native SQLite sync used by background `NativeJobRoute::Sync`.
pub fn try_handle_sync_cli_with_progress(
    vault: &Path,
    argv: &[String],
    python_available: bool,
    on_progress: &mut dyn FnMut(usize, usize, &str, &str),
) -> Option<(i32, String, String)> {
    try_handle_sync_cli_with_progress_and_cancel(vault, argv, python_available, on_progress, None)
}

/// Progress-reporting, cancellable native SQLite sync used by background `NativeJobRoute::Sync`.
pub fn try_handle_sync_cli_with_progress_and_cancel(
    vault: &Path,
    argv: &[String],
    python_available: bool,
    on_progress: &mut dyn FnMut(usize, usize, &str, &str),
    cancel_flag: Option<&std::sync::atomic::AtomicBool>,
) -> Option<(i32, String, String)> {
    let flags = parse_sync_argv(argv)?;

    let is_cancelled = || cancel_flag.is_some_and(|f| f.load(std::sync::atomic::Ordering::Relaxed));
    let cancelled_resp = || {
        let err = pf_err(
            "sync",
            "CANCELLED",
            "Sync cancelled",
            json!({ "cancelled": true }),
            &[],
        );
        Some((130, format!("{err}\n"), String::new()))
    };

    if is_cancelled() {
        return cancelled_resp();
    }

    if flags.dry_run {
        if flags.json_out {
            let out = pf_ok(
                "sync",
                json!({
                    "dry_run": true,
                    "selection": !flags.index_only,
                    "index": !flags.selection_only,
                    "source_mode": "sqlite",
                    "engine": "rust-native",
                }),
            );
            return Some((0, format!("{out}\n"), String::new()));
        }
        return Some((
            0,
            "[DRY-RUN] Would run native SQLite sync operations\n".to_string(),
            String::new(),
        ));
    }

    on_progress(1, 5, "read_zotero", "");

    let cfg = match load_canonical_config(vault) {
        Ok(c) => c,
        Err(e) => {
            if python_available {
                return None;
            }
            let err = e.to_pf_error("sync");
            return Some((1, format!("{err}\n"), String::new()));
        }
    };
    let cfg_source_mode = cfg
        .doc
        .get("zotero_source_mode")
        .and_then(Value::as_str)
        .unwrap_or("sqlite")
        .trim()
        .to_ascii_lowercase();
    if cfg_source_mode == "bbt" && !flags.explicit_sqlite {
        return None;
    }

    if is_cancelled() {
        return cancelled_resp();
    }

    let engine = resolve_engine_dir(vault);
    let paths = resolve_vault_paths(vault, &cfg.doc);
    let lit_dir = paths
        .get("literature")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| vault.join("Resources").join("Literature"));
    let ocr_root = engine.join("ocr");
    let explicit_zdir_raw = cfg
        .doc
        .get("zotero_data_dir")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let configured_zdir = paths.get("zotero_dir").and_then(Value::as_str);

    let Some(zotero_dir) =
        resolve_zotero_dir_for_vault(vault, configured_zdir, explicit_zdir_raw.is_some())
    else {
        if python_available {
            return None;
        }
        let err = pf_err(
            "sync",
            "ZOTERO_NOT_FOUND",
            "Could not find zotero.sqlite for native SQLite sync.",
            json!({ "configured_zotero_dir": configured_zdir }),
            &["Configure `zotero_data_dir` via `paperforge config set zotero_data_dir <path>`."],
        );
        return Some((1, format!("{err}\n"), String::new()));
    };

    if is_cancelled() {
        return cancelled_resp();
    }

    let selected_cols = if flags.all_collections {
        Vec::new()
    } else {
        parse_selected_collections_from_doc(&cfg.doc)
    };
    let mut zotero_session = crate::native_engines::ZoteroSyncSession::new(&zotero_dir);
    let live_zotero_cols = zotero_session
        .list_collections(None)
        .ok()
        .filter(|listing| listing.found)
        .map(|listing| {
            listing
                .collections
                .into_iter()
                .map(|c| crate::org_ops::LiveZoteroCol {
                    key: c.key,
                    name: c.name,
                    path: c.path,
                    parent_key: c.parent_key,
                })
                .collect::<Vec<_>>()
        });
    if is_cancelled() {
        return cancelled_resp();
    }
    let inbox_state =
        crate::org_ops::reconcile_inbox_state(vault, &cfg.doc, live_zotero_cols.as_deref());
    let effective_selected_cols = if selected_cols.is_empty() {
        Vec::new()
    } else {
        let mut cols = selected_cols.clone();
        if let Some(all_cols) = live_zotero_cols.as_deref() {
            if let Some(root_inbox) =
                crate::org_ops::find_managed_inbox_live_col(all_cols, &inbox_state)
            {
                let root_path = if !root_inbox.path.trim().is_empty() {
                    root_inbox.path.trim()
                } else {
                    root_inbox.name.trim()
                };
                for c in all_cols {
                    let is_root = c.key.eq_ignore_ascii_case(&root_inbox.key);
                    let is_descendant = !root_path.is_empty()
                        && c.path
                            .trim()
                            .strip_prefix(root_path)
                            .is_some_and(|rest| rest.starts_with('/'));
                    if is_root || is_descendant {
                        if !cols.iter().any(|x| x.eq_ignore_ascii_case(&c.key)) {
                            cols.push(c.key.clone());
                        }
                    }
                }
            }
        }
        cols
    };

    let opts = LibraryOptions {
        scope: if effective_selected_cols.is_empty() {
            ScopeMode::AllowAll
        } else {
            ScopeMode::Selected(effective_selected_cols.clone())
        },
        ..LibraryOptions::default()
    };

    if is_cancelled() {
        return cancelled_resp();
    }

    let library = match zotero_session.read_library(&opts) {
        Ok(lib) => lib,
        Err(e) => {
            if python_available {
                return None;
            }
            let err = pf_err(
                "sync",
                "ZOTERO_READ_FAILED",
                &format!("Failed to read Zotero SQLite snapshot: {e}"),
                json!({ "zotero_data_dir": zotero_dir.to_string_lossy() }),
                &[],
            );
            return Some((1, format!("{err}\n"), String::new()));
        }
    };
    if is_cancelled() {
        return cancelled_resp();
    }
    on_progress(2, 5, "sync_notes", "");

    let base_att_dir = read_zotero_base_attachment_path(Some(&zotero_dir));
    let idx_dir = engine.join("indexes");
    if let Err(e) = fs::create_dir_all(&idx_dir) {
        let err = pf_err(
            "sync",
            "SYNC_FAILED",
            &format!("Failed to create indexes directory: {e}"),
            json!({}),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }
    let idx_path = idx_dir.join("formal-library.json");
    let lock_path = idx_dir.join("formal-library.json.lock");
    let _guard = match acquire_advisory_lock(&lock_path, INDEX_LOCK_TIMEOUT_MS) {
        Ok(g) => g,
        Err(e) => {
            let err = pf_err(
                "sync",
                "SYNC_FAILED",
                &format!("Failed to lock formal-library.json: {e}"),
                json!({}),
                &[],
            );
            return Some((1, format!("{err}\n"), String::new()));
        }
    };

    if is_cancelled() {
        return cancelled_resp();
    }

    let existing_items: Vec<Value> = fs::read_to_string(&idx_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .map(|val| match val {
            Value::Array(arr) => arr,
            Value::Object(obj) => obj
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
            _ => Vec::new(),
        })
        .unwrap_or_default();

    let mut existing_map: HashMap<String, Value> = HashMap::new();
    for item in existing_items {
        if let Some(k) = item.get("zotero_key").and_then(Value::as_str) {
            if !k.is_empty() {
                existing_map.insert(k.to_string(), item);
            }
        }
    }

    let domain_map = read_domain_map(&engine);
    let ws_index = WorkspaceDirIndex::build(vault, &lit_dir);
    let mut synced_items = Vec::with_capacity(library.items.len());
    let mut added = 0usize;
    let mut updated = 0usize;
    let mut skipped = 0usize;
    let mut notes_created = 0usize;
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut changed_keys: Vec<String> = Vec::new();

    // Read organizer memberships from `paperforge.db` once so newly created note stubs
    // emit the exact same `projects:` frontmatter field as `org.*` RPCs (zero race condition).
    let org_projects_map: HashMap<String, Vec<String>> = {
        let db_path = resolve_engine_dir(vault)
            .join("indexes")
            .join("paperforge.db");
        crate::query_ops::open_readonly_db(&db_path)
            .map(|conn| {
                crate::org_ops::read_all_org_project_paths(&conn)
                    .into_iter()
                    .map(|(k, (paths, _))| (k, paths))
                    .collect()
            })
            .unwrap_or_default()
    };

    let cfg_val = Value::Object(cfg.doc.clone());
    let domain_mode = cfg
        .doc
        .get("domain_mode")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.eq_ignore_ascii_case("unified"))
        .unwrap_or("per_collection");
    let journal_metrics_mode = crate::journal_metrics::resolve_journal_metrics_mode(&cfg_val);
    let allow_journal_network = journal_metrics_mode == "easyscholar"
        && crate::auth_ops::read_secret("easyscholar", None).is_some();

    let mut pruned_deleted_in_scoped = false;
    {
        let _es_batch = crate::journal_metrics::begin_easyscholar_sync_batch();
        for zitem in &library.items {
            if is_cancelled() {
                return cancelled_resp();
            }
            if zitem.key.is_empty() || !seen_keys.insert(zitem.key.clone()) {
                skipped += 1;
                continue;
            }
            let prev = existing_map.get(&zitem.key);
            let (mut entry, ws_dir, main_note_path) = build_synced_entry(
                vault,
                &engine,
                &lit_dir,
                &ocr_root,
                &zotero_dir,
                base_att_dir.as_deref(),
                zitem,
                prev,
                &domain_map,
                domain_mode,
                &journal_metrics_mode,
                allow_journal_network,
                &ws_index,
            );
            if let Some(obj) = entry.as_object_mut() {
                obj.insert("zotero_out_of_scope".into(), json!(false));
            }
            match prev {
                None => {
                    added += 1;
                    changed_keys.push(zitem.key.clone());
                }
                Some(p) if p != &entry => {
                    updated += 1;
                    changed_keys.push(zitem.key.clone());
                }
                Some(_) => {
                    skipped += 1;
                }
            }

            // Self-heal legacy `<KEY> - *.md` -> `<KEY>.md`, create Formal Note ONLY if missing,
            // and surgically enrich `impact_factor`/`impact_factor_source`/`journal_partition`
            // on existing notes when fresh metrics arrive (preserving 100% of user edits).
            if !flags.selection_only {
                heal_legacy_workspace_note(&ws_dir, &zitem.key, &main_note_path);
                if !main_note_path.exists() {
                    if fs::create_dir_all(ws_dir.join("ai")).is_ok() {
                        let projects = org_projects_map
                            .get(&zitem.key)
                            .map(Vec::as_slice)
                            .unwrap_or(&[]);
                        let md = render_formal_note_stub(&entry, projects);
                        if atomic_write_bytes(&main_note_path, md.as_bytes()).is_ok() {
                            notes_created += 1;
                        }
                    }
                } else if let Ok(existing_md) = fs::read_to_string(&main_note_path) {
                    if let Some(updated_md) =
                        update_frontmatter_journal_metrics(&existing_md, &entry)
                    {
                        let _ = atomic_write_bytes(&main_note_path, updated_md.as_bytes());
                    }
                }
            }

            synced_items.push(entry);
        }

        // Zero-loss out-of-scope Zotero tracking during selective sync:
        // For previously synced keys not in the selected scope, inspect the full
        // non-trashed Zotero library once:
        //   - Alive in Zotero -> keep (never drop user's notes/OCR/org_memberships!),
        //     refresh metadata & live `collections`, and mark `zotero_out_of_scope: true`.
        //   - Absent from Zotero (truly deleted or trashed) -> prune cleanly.
        if !effective_selected_cols.is_empty() {
            let missing_existing: Vec<String> = existing_map
                .keys()
                .filter(|k| !seen_keys.contains(*k))
                .cloned()
                .collect();
            if !missing_existing.is_empty() {
                if is_cancelled() {
                    return cancelled_resp();
                }
                let full_opts = LibraryOptions {
                    scope: ScopeMode::AllowAll,
                    ..LibraryOptions::default()
                };
                match zotero_session.read_library(&full_opts) {
                    Ok(full_lib) => {
                        let full_by_key: HashMap<&str, &ZoteroItem> = full_lib
                            .items
                            .iter()
                            .filter(|it| !it.key.is_empty())
                            .map(|it| (it.key.as_str(), it))
                            .collect();
                        for k in missing_existing {
                            if is_cancelled() {
                                return cancelled_resp();
                            }
                            if let Some(live_zitem) = full_by_key.get(k.as_str()) {
                                let prev = existing_map.get(&k);
                                // Out-of-scope papers are not note-enriched during selective sync,
                                // so pass `allow_journal_network = false` to preserve EasyScholar's
                                // 25-journal per-sync network budget for in-scope papers.
                                let (mut entry, _ws_dir, _main_note_path) = build_synced_entry(
                                    vault,
                                    &engine,
                                    &lit_dir,
                                    &ocr_root,
                                    &zotero_dir,
                                    base_att_dir.as_deref(),
                                    live_zitem,
                                    prev,
                                    &domain_map,
                                    domain_mode,
                                    &journal_metrics_mode,
                                    false,
                                    &ws_index,
                                );
                                if let Some(obj) = entry.as_object_mut() {
                                    obj.insert("zotero_out_of_scope".into(), json!(true));
                                }
                                if prev != Some(&entry) {
                                    updated += 1;
                                    changed_keys.push(k.clone());
                                } else {
                                    skipped += 1;
                                }
                                synced_items.push(entry);
                            } else {
                                pruned_deleted_in_scoped = true;
                                changed_keys.push(k);
                            }
                        }
                    }
                    Err(_) => {
                        // Fail-safe: never drop previously tracked papers if full snapshot read fails.
                        for k in missing_existing {
                            if let Some(v) = existing_map.get(&k) {
                                synced_items.push(v.clone());
                            }
                        }
                    }
                }
            }
        } else {
            // Full sync: record deleted keys (`existing_map \ seen_keys`) in `changed_keys`
            // so downstream state-seq invalidation & caches observe deletions.
            for k in existing_map.keys() {
                if !seen_keys.contains(k) {
                    changed_keys.push(k.clone());
                }
            }
        }
    }

    if is_cancelled() {
        return cancelled_resp();
    }

    synced_items.sort_by(|a, b| {
        let ka = a.get("zotero_key").and_then(Value::as_str).unwrap_or("");
        let kb = b.get("zotero_key").and_then(Value::as_str).unwrap_or("");
        ka.cmp(kb)
    });

    let total_papers = synced_items.len();
    let generated_at = now_utc_iso();
    let envelope = json!({
        "schema_version": "2",
        "generated_at": &generated_at,
        "paper_count": total_papers,
        "paperforge_version": PF_VERSION,
        "export_hash": "",
        "items": &synced_items,
    });
    let payload_bytes = match serde_json::to_vec_pretty(&envelope) {
        Ok(b) => b,
        Err(e) => {
            let err = pf_err(
                "sync",
                "SYNC_FAILED",
                &format!("Failed to serialize formal-library.json: {e}"),
                json!({}),
                &[],
            );
            return Some((1, format!("{err}\n"), String::new()));
        }
    };
    if is_cancelled() {
        return cancelled_resp();
    }
    if let Err(e) = atomic_write_bytes(&idx_path, &payload_bytes) {
        let err = pf_err(
            "sync",
            "SYNC_FAILED",
            &format!("Failed to write formal-library.json: {e}"),
            json!({ "index_path": idx_path.to_string_lossy() }),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }

    let mut metadata_embed = json!({
        "skipped": true,
        "reason": "partial_sync",
        "embedded": 0,
        "reused": 0,
    });
    let prune_missing = effective_selected_cols.is_empty() || pruned_deleted_in_scoped;
    if !flags.selection_only && (!flags.index_only || flags.rebuild_index) {
        if is_cancelled() {
            return cancelled_resp();
        }
        on_progress(3, 5, "build_index", "");
        match finish_post_upgrade_sync(vault, &engine, &synced_items, prune_missing, &generated_at)
        {
            Ok(true) => {}
            Ok(false) => {
                // Keep paperforge.db (`papers` + `paper_fts`) continuously synced on
                // every normal native sync (including empty Zotero libraries) so
                // `search`, `memory status`, and `base-snapshot` work immediately.
                if let Err(e) = crate::index_ops::refresh_papers_in_db_full(
                    vault,
                    &synced_items,
                    prune_missing,
                    &generated_at,
                ) {
                    let err = pf_err(
                        "sync",
                        "SYNC_FAILED",
                        &e,
                        json!({ "phase": "db_projection" }),
                        &[],
                    );
                    return Some((1, format!("{err}\n"), String::new()));
                }
            }
            Err(e) => {
                let err = pf_err(
                    "sync",
                    "SYNC_FAILED",
                    &e,
                    json!({ "phase": "post_upgrade_sync" }),
                    &[],
                );
                return Some((1, format!("{err}\n"), String::new()));
            }
        }

        if is_cancelled() {
            return cancelled_resp();
        }

        // Day-1 fail-soft local ONNX `:meta_abstract` embedding hook (ADR-021 / D-6):
        // evaluates cheap preconditions synchronously and runs pending local ONNX
        // embedding in a background thread so `sync` never blocks on model load/CPU inference.
        metadata_embed = crate::embed_bridge::spawn_background_metadata_embed_fail_soft(
            vault,
            &cfg_val,
            synced_items.clone(),
        );
    }

    if is_cancelled() {
        return cancelled_resp();
    }

    on_progress(4, 5, "reconcile", "");
    let lit_dir_rel = resolve_lit_dir_rel(vault);
    let _ = ensure_literature_hub_base(vault, &lit_dir_rel);
    let _ = ensure_canonical_v2_manifest_if_fresh(vault);

    let key_refs: Vec<&str> = changed_keys.iter().map(String::as_str).collect();
    bump_vault_state_seq(vault, "sync.sqlite", &key_refs);
    on_progress(5, 5, "done", "");

    let data = json!({
        "synced": added + updated,
        "added": added,
        "updated": updated,
        "skipped": skipped,
        "notes_created": notes_created,
        "total_papers": total_papers,
        "index_path": idx_path.to_string_lossy(),
        "zotero_data_dir": zotero_dir.to_string_lossy(),
        "source_mode": "sqlite",
        "engine": "rust-native",
        "inbox_state": inbox_state,
        "metadata_embed": metadata_embed,
    });
    if flags.json_out {
        let out = pf_ok("sync", data);
        Some((0, format!("{out}\n"), String::new()))
    } else {
        Some((
            0,
            format!(
                "Synced {total_papers} papers (added={added}, updated={updated}, skipped={skipped}, notes_created={notes_created})\n"
            ),
            String::new(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf-sync-ops-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seed_minimal_zotero(zdir: &Path) {
        fs::create_dir_all(zdir.join("storage").join("ATT00001")).unwrap();
        let pdf_path = zdir.join("storage").join("ATT00001").join("paper.pdf");
        fs::write(&pdf_path, b"%PDF-1.4\n").unwrap();

        let conn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT NOT NULL);
             CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT NOT NULL);
             CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER NOT NULL, key TEXT NOT NULL, libraryID INTEGER NOT NULL);
             CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
             CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT NOT NULL, parentCollectionID INTEGER, key TEXT NOT NULL, libraryID INTEGER NOT NULL);
             CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY);
             CREATE TABLE collectionItems (collectionID INTEGER NOT NULL, itemID INTEGER NOT NULL);
             CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT NOT NULL);
             CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE itemData (itemID INTEGER NOT NULL, fieldID INTEGER NOT NULL, valueID INTEGER NOT NULL);
             CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT NOT NULL);
             CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER DEFAULT 0);
             CREATE TABLE itemCreators (itemID INTEGER NOT NULL, creatorID INTEGER NOT NULL, creatorTypeID INTEGER NOT NULL, orderIndex INTEGER NOT NULL);
             CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
             CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT NOT NULL);
             CREATE TABLE itemTags (itemID INTEGER NOT NULL, tagID INTEGER NOT NULL);

             INSERT INTO libraries VALUES (1, 'user');
             INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment');
             INSERT INTO collections VALUES (10, 'Radiology', NULL, 'COLRAD01', 1), (11, 'Cardiology', NULL, 'COLCARD1', 1);
             INSERT INTO items VALUES (100, 1, 'ZOTKEY01', 1), (101, 2, 'ATT00001', 1), (200, 1, 'ZOTKEY02', 1);
             INSERT INTO collectionItems VALUES (10, 100), (11, 200);

             INSERT INTO fields VALUES (1, 'title'), (2, 'date'), (3, 'DOI'), (4, 'abstractNote'), (5, 'publicationTitle');
             INSERT INTO itemDataValues VALUES
               (1, 'Cardiac MRI Prognosis'),
               (2, '2026-03-10'),
               (3, '10.1000/cmri.2026'),
               (4, 'Prospective multicenter cohort study.'),
               (5, 'Radiology'),
               (6, 'Filtered Out Cardiology Paper');
             INSERT INTO itemData VALUES
               (100, 1, 1), (100, 2, 2), (100, 3, 3), (100, 4, 4), (100, 5, 5),
               (200, 1, 6);

             INSERT INTO creatorTypes VALUES (1, 'author');
             INSERT INTO creators VALUES (1, 'Jane', 'Doe', 0);
             INSERT INTO itemCreators VALUES (100, 1, 1, 0);

             INSERT INTO itemAttachments VALUES (101, 100, 0, 'application/pdf', 'storage:paper.pdf');
            ",
        )
        .unwrap();
    }

    #[test]
    fn sync_creates_index_and_note_then_preserves_user_edits_and_pf_fields() {
        let root = make_temp_dir("roundtrip");
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        seed_minimal_zotero(&zdir);

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": "Radiology"
            }))
            .unwrap(),
        )
        .unwrap();

        // 1. Initial sync creates formal-library.json + Formal Note stub (filtered to Radiology only).
        let (rc, out, err) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let resp: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(resp["ok"], true);
        assert_eq!(resp["command"], "sync");
        assert_eq!(resp["data"]["added"], 1);
        assert_eq!(resp["data"]["notes_created"], 1);
        assert_eq!(resp["data"]["total_papers"], 1);

        let idx_path = vault
            .join(".paperforge")
            .join("indexes")
            .join("formal-library.json");
        let mut idx: Value = serde_json::from_str(&fs::read_to_string(&idx_path).unwrap()).unwrap();
        let entry = &mut idx["items"][0];
        assert_eq!(entry["zotero_key"], "ZOTKEY01");
        assert_eq!(entry["has_pdf"], true);
        let note_rel = entry["main_note_path"].as_str().unwrap().to_string();
        let note_abs = vault.join(&note_rel);
        assert!(note_abs.is_file());

        // Simulate user edit in Formal Note and PaperForge-owned fields in formal-library.json.
        let edited_note = format!(
            "{}\n## My User Notes\nNever overwrite this line!\n",
            fs::read_to_string(&note_abs).unwrap()
        );
        fs::write(&note_abs, &edited_note).unwrap();
        entry["ocr_status"] = json!("done");
        entry["deep_reading_status"] = json!("done");
        entry["notes"] = json!("important baseline");
        fs::write(&idx_path, serde_json::to_string_pretty(&idx).unwrap()).unwrap();

        // 2. Second sync MUST preserve both user note edits and PaperForge-owned fields.
        let (rc2, out2, _) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc2, 0);
        let resp2: Value = serde_json::from_str(&out2).unwrap();
        assert_eq!(resp2["data"]["notes_created"], 0);
        assert_eq!(resp2["data"]["added"], 0);
        assert_eq!(fs::read_to_string(&note_abs).unwrap(), edited_note);

        let idx2: Value = serde_json::from_str(&fs::read_to_string(&idx_path).unwrap()).unwrap();
        assert_eq!(idx2["items"][0]["ocr_status"], "done");
        assert_eq!(idx2["items"][0]["deep_reading_status"], "done");
        assert_eq!(idx2["items"][0]["notes"], "important baseline");

        // 3. BBT mode falls through cleanly to Python.
        assert!(try_handle_sync_cli(
            &vault,
            &[
                "sync".into(),
                "--zotero-source-mode".into(),
                "bbt".into(),
                "--json".into(),
            ],
            true,
        )
        .is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_selected_collections_normalizes_wildcard_to_allow_all() {
        assert!(parse_selected_collections("[\"*\"]").is_empty());
        assert!(parse_selected_collections("[\" * \"]").is_empty());
        assert!(parse_selected_collections("*").is_empty());
        assert!(parse_selected_collections("Radiology, *").is_empty());
        assert_eq!(parse_selected_collections("Radiology"), vec!["Radiology"]);
        assert_eq!(
            parse_selected_collections("[\"COL1\",\"COL2\"]"),
            vec!["COL1", "COL2"]
        );
    }

    #[test]
    fn sync_post_upgrade_pending_projects_db_preserves_catalog_and_clears_flag() {
        let root = make_temp_dir("post-upgrade-sync");
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        let indexes_dir = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes_dir).unwrap();
        let ocr_zot_dir = vault.join(".paperforge").join("ocr").join("ZOTKEY01");
        fs::create_dir_all(ocr_zot_dir.join("json")).unwrap();
        fs::write(
            ocr_zot_dir.join("fulltext.md"),
            "Preserved migration fixture text.\n",
        )
        .unwrap();
        fs::write(
            ocr_zot_dir.join("json").join("result.json"),
            r#"{"pages":[]}"#,
        )
        .unwrap();
        seed_minimal_zotero(&zdir);

        // Give ZOTKEY01 searchable title matching windows_migration_runner.py semantics.
        {
            let zconn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            zconn
                .execute(
                    "UPDATE itemDataValues SET value = 'Cartilage Hydrogel Scaffolds' WHERE valueID = 1",
                    [],
                )
                .unwrap();
        }

        // Pre-seed paperforge.db with ocr_catalog rows populated by heal (including a non-Zotero key).
        let db_path = indexes_dir.join("paperforge.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            crate::index_ops::ensure_schema(&conn).unwrap();
            conn.execute(
                "INSERT INTO ocr_catalog (zotero_key, ocr_status, tier0_truth_intact, salvage_action, stage_versions_json, updated_at)
                 VALUES ('ZOTKEY01', 'done', 1, 'ok', '{\"layout\":\"v2\"}', '2026-01-01T00:00:00Z'),
                        ('MIG0002', 'done', 1, 'ok', '{}', '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
        }

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": "[\"*\"]"
            }))
            .unwrap(),
        )
        .unwrap();

        let manifest_path = vault.join(".paperforge").join("vault-manifest.json");
        let initial_manifest = json!({
            "schema_version": 1,
            "layout_version": 2,
            "paperforge_version": "2.0.41",
            "engine_ssot": "sqlite",
            "default_system_dir": ".paperforge",
            "heal_pending": false,
            "post_upgrade_sync_pending": true,
            "heavy_cutover_pending": false,
            "migration_history": [{
                "timestamp": "20260101T000000Z",
                "mode": "fast_cutover",
                "status": "partial_success"
            }]
        });
        fs::write(
            &manifest_path,
            serde_json::to_string_pretty(&initial_manifest).unwrap(),
        )
        .unwrap();

        // --selection and --index must NOT clear post_upgrade_sync_pending.
        for extra in ["--selection", "--index"] {
            let (rc_partial, out_partial, err_partial) = try_handle_sync_cli(
                &vault,
                &["sync".into(), extra.into(), "--json".into()],
                false,
            )
            .unwrap();
            assert_eq!(rc_partial, 0, "stderr={err_partial} stdout={out_partial}");
            let m_still: Value =
                serde_json::from_str(&fs::read_to_string(&manifest_path).unwrap()).unwrap();
            assert_eq!(m_still["post_upgrade_sync_pending"], true);
        }

        // Full sync with ["*"] syncs ALL items (both ZOTKEY01 and ZOTKEY02),
        // projects into paperforge.db, preserves ocr_catalog, and clears flag.
        let (rc, out, err) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let resp: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(resp["ok"], true);
        assert_eq!(resp["data"]["total_papers"], 2);

        let updated_manifest_raw = fs::read_to_string(&manifest_path).unwrap();
        let updated_manifest: Value = serde_json::from_str(&updated_manifest_raw).unwrap();
        assert_eq!(updated_manifest["post_upgrade_sync_pending"], false);
        assert_eq!(updated_manifest["heal_pending"], false);
        assert_eq!(updated_manifest["heavy_cutover_pending"], false);
        assert_eq!(updated_manifest["schema_version"], 1);
        assert_eq!(updated_manifest["layout_version"], 2);
        assert_eq!(
            updated_manifest["migration_history"],
            initial_manifest["migration_history"]
        );

        // Verify moved OCR fulltext/json paths (no meta.json) were discovered in both formal-library.json and paperforge.db.
        let idx: Value = serde_json::from_str(
            &fs::read_to_string(indexes_dir.join("formal-library.json")).unwrap(),
        )
        .unwrap();
        let zot_item = idx["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["zotero_key"] == "ZOTKEY01")
            .unwrap();
        assert_eq!(zot_item["ocr_status"], "done");
        assert_eq!(
            zot_item["fulltext_path"],
            ".paperforge/ocr/ZOTKEY01/fulltext.md"
        );
        assert_eq!(
            zot_item["ocr_md_path"],
            ".paperforge/ocr/ZOTKEY01/fulltext.md"
        );
        assert_eq!(
            zot_item["ocr_json_path"],
            ".paperforge/ocr/ZOTKEY01/json/result.json"
        );

        // Verify ocr_catalog rows were preserved untouched and papers row carries discovered paths.
        {
            let conn = Connection::open(&db_path).unwrap();
            let (p_status, p_ft, p_json): (String, String, String) = conn
                .query_row(
                    "SELECT ocr_status, fulltext_path, ocr_json_path FROM papers WHERE zotero_key = 'ZOTKEY01'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert_eq!(p_status, "done");
            assert_eq!(p_ft, ".paperforge/ocr/ZOTKEY01/fulltext.md");
            assert_eq!(p_json, ".paperforge/ocr/ZOTKEY01/json/result.json");
            let cat_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM ocr_catalog", [], |r| r.get(0))
                .unwrap();
            assert_eq!(cat_count, 2);
            let zot_stage: String = conn
                .query_row(
                    "SELECT stage_versions_json FROM ocr_catalog WHERE zotero_key = 'ZOTKEY01'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(zot_stage, "{\"layout\":\"v2\"}");
        }

        // Verify search immediately finds the newly synced paper via paper_fts.
        let (s_rc, s_out, s_err) = crate::query_ops::try_handle_search_cli(
            &vault,
            &[
                "search".into(),
                "Cartilage Hydrogel".into(),
                "--json".into(),
            ],
            false,
        )
        .unwrap();
        assert_eq!(s_rc, 0, "stderr={s_err} stdout={s_out}");
        assert!(
            s_out.contains("ZOTKEY01"),
            "search output missing ZOTKEY01: {s_out}"
        );

        // Subsequent sync with post_upgrade_sync_pending == false must NOT rewrite vault-manifest.json.
        let (rc2, out2, err2) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc2, 0, "stderr={err2} stdout={out2}");
        assert_eq!(
            fs::read_to_string(&manifest_path).unwrap(),
            updated_manifest_raw
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_post_upgrade_pending_fails_closed_when_db_projection_fails() {
        let root = make_temp_dir("post-upgrade-fail-closed");
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        let indexes_dir = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(indexes_dir.join("paperforge.db")).unwrap(); // directory blocks SQLite open
        seed_minimal_zotero(&zdir);

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": "[\"*\"]"
            }))
            .unwrap(),
        )
        .unwrap();

        let manifest_path = vault.join(".paperforge").join("vault-manifest.json");
        fs::write(
            &manifest_path,
            serde_json::to_string_pretty(&json!({
                "schema_version": 1,
                "layout_version": 2,
                "heal_pending": false,
                "post_upgrade_sync_pending": true
            }))
            .unwrap(),
        )
        .unwrap();

        let (rc, out, _err) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc, 1, "expected failure stdout={out}");
        let resp: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(resp["ok"], false);

        let after: Value =
            serde_json::from_str(&fs::read_to_string(&manifest_path).unwrap()).unwrap();
        assert_eq!(after["post_upgrade_sync_pending"], true);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_uses_canonical_key_filename_preserves_hierarchy_and_heals_legacy_note() {
        let root = make_temp_dir("canonical-filename-parity");
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        seed_minimal_zotero(&zdir);

        // Give ZOTKEY01 a 3-level nested Zotero collection path: 骨科/电刺激软骨修复综述/1
        {
            let zconn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            zconn
                .execute_batch(
                    "DELETE FROM collectionItems;
                     DELETE FROM collections;
                     INSERT INTO collections VALUES
                       (20, '骨科', NULL, 'COLROOT1', 1),
                       (21, '电刺激软骨修复综述', 20, 'COLMID01', 1),
                       (22, '1', 21, 'RNXWR5WV', 1);
                     INSERT INTO collectionItems VALUES (22, 100);",
                )
                .unwrap();
        }

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": "[\"RNXWR5WV\"]"
            }))
            .unwrap(),
        )
        .unwrap();

        // Pre-seed a legacy `<KEY> - <Title>.md` note with user edits inside the workspace.
        let legacy_ws = vault
            .join("Resources")
            .join("Literature")
            .join("骨科")
            .join("ZOTKEY01 - Cardiac MRI Prognosis");
        fs::create_dir_all(&legacy_ws).unwrap();
        let legacy_note = legacy_ws.join("ZOTKEY01 - Cardiac MRI Prognosis.md");
        fs::write(
            &legacy_note,
            "---\nzotero_key: \"ZOTKEY01\"\n---\nUser legacy edit\n",
        )
        .unwrap();

        let (rc, out, err) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let resp: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(resp["ok"], true);
        assert_eq!(
            resp["data"]["notes_created"], 0,
            "should heal legacy note, not create duplicate"
        );

        let canonical_note = legacy_ws.join("ZOTKEY01.md");
        assert!(canonical_note.is_file(), "canonical <KEY>.md must exist");
        assert!(
            !legacy_note.exists(),
            "legacy <KEY> - <Title>.md must be renamed, not duplicated"
        );
        assert!(fs::read_to_string(&canonical_note)
            .unwrap()
            .contains("User legacy edit"));

        let idx: Value = serde_json::from_str(
            &fs::read_to_string(
                vault
                    .join(".paperforge")
                    .join("indexes")
                    .join("formal-library.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let entry = &idx["items"][0];
        assert_eq!(entry["domain"], "骨科");
        assert_eq!(entry["collection_path"], "骨科/电刺激软骨修复综述/1");
        assert!(
            entry["main_note_path"]
                .as_str()
                .unwrap()
                .ends_with("/ZOTKEY01.md"),
            "main_note_path must end with /<KEY>.md: {:?}",
            entry["main_note_path"]
        );
        let pdf_p = entry["pdf_path"].as_str().unwrap();
        assert!(
            !pdf_p.starts_with("[["),
            "external OS pdf_path must not be wrapped in wikilinks: {pdf_p}"
        );

        // Verify paperforge.db was populated immediately on normal sync (PF-P0-01 parity).
        let (s_rc, s_out, _) = crate::query_ops::try_handle_search_cli(
            &vault,
            &["search".into(), "Cardiac MRI".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(s_rc, 0);
        assert!(
            s_out.contains("ZOTKEY01"),
            "immediate search must hit: {s_out}"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_enriches_journal_metrics_in_sqlite_and_frontmatter_with_easyscholar_precedence() {
        let _env_guard = crate::platform::env_test_lock();
        crate::journal_metrics::clear_inmem_caches();
        crate::journal_metrics::reset_easyscholar_sync_budget(true);

        let root = make_temp_dir("jm-sync-enrich");
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        let idx_dir = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        seed_minimal_zotero(&zdir);

        // Add stale Zotero `extra` IF (3.2) and ISSN to ZOTKEY01.
        {
            let zconn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            zconn
                .execute_batch(
                    "INSERT INTO fields VALUES (6, 'extra'), (7, 'ISSN');
                     INSERT INTO itemDataValues VALUES
                       (7, '影响因子: 3.2\nJCR: Q3'),
                       (8, '0033-8419');
                     INSERT INTO itemData VALUES (100, 6, 7), (100, 7, 8);",
                )
                .unwrap();
        }

        // First sync in local_only mode: picks up Zotero `extra` (IF=3.2, source=extra, Q3).
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": "Radiology",
                "journal_metrics_mode": "local_only",
                "vector_db_provider_type": "openai_sdk"
            }))
            .unwrap(),
        )
        .unwrap();

        let (rc1, out1, err1) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc1, 0, "stderr={err1} stdout={out1}");
        let resp1: Value = serde_json::from_str(&out1).unwrap();
        assert_eq!(resp1["data"]["metadata_embed"]["skipped"], true);
        assert_eq!(resp1["data"]["metadata_embed"]["reason"], "not_onnx_local");

        let idx1: Value =
            serde_json::from_str(&fs::read_to_string(idx_dir.join("formal-library.json")).unwrap())
                .unwrap();
        let entry1 = &idx1["items"][0];
        assert_eq!(entry1["impact_factor"], "3.2");
        assert_eq!(entry1["impact_factor_source"], "extra");
        assert_eq!(entry1["journal_partition"], "Q3");

        let note_abs = vault.join(entry1["main_note_path"].as_str().unwrap());
        let note_txt1 = fs::read_to_string(&note_abs).unwrap();
        assert!(note_txt1.contains("impact_factor: 3.2"));
        assert!(note_txt1.contains("impact_factor_source: \"extra\""));
        assert!(note_txt1.contains("journal_partition: \"Q3\""));
        // D-6 parity: YAML omits duplicate `abstract:`, body keeps `## 摘要`.
        assert!(!note_txt1.contains("\nabstract: |-"));
        assert!(note_txt1.contains("## 摘要\n\nProspective multicenter cohort study."));

        // Append user edit to note to verify surgical frontmatter enrichment preserves body 100%.
        let edited = format!("{note_txt1}\n## My User Reflections\nKeep this untouched!\n");
        fs::write(&note_abs, &edited).unwrap();

        // Seed fresh EasyScholar JCR cache row in paperforge.db and switch mode -> "easyscholar".
        let db_path = idx_dir.join("paperforge.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            let now_s = crate::platform::now_unix_secs();
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS journal_metrics (
                    journal_key TEXT PRIMARY KEY,
                    journal_name TEXT NOT NULL DEFAULT '',
                    issn TEXT NOT NULL DEFAULT '',
                    impact_factor TEXT NOT NULL DEFAULT '',
                    impact_factor_source TEXT NOT NULL DEFAULT '',
                    journal_partition TEXT NOT NULL DEFAULT '',
                    fetched_at REAL NOT NULL DEFAULT 0
                 );",
            )
            .unwrap();
            let jk = crate::journal_metrics::normalize_journal_key("Radiology", "0033-8419");
            conn.execute(
                "INSERT OR REPLACE INTO journal_metrics VALUES (?1, 'Radiology', '0033-8419', '12.1', 'jcr', 'Q1 · 医学1区', ?2)",
                rusqlite::params![jk, now_s],
            )
            .unwrap();
        }
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": "Radiology",
                "journal_metrics_mode": "easyscholar",
                "vector_db_provider_type": "openai_sdk"
            }))
            .unwrap(),
        )
        .unwrap();

        crate::journal_metrics::clear_inmem_caches();
        let (rc2, out2, err2) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc2, 0, "stderr={err2} stdout={out2}");

        // Fresh EasyScholar ("jcr", 12.1) MUST override stale Zotero extra ("extra", 3.2) in
        // formal-library.json, SQLite `papers`, AND existing note frontmatter without losing user edits!
        let idx2: Value =
            serde_json::from_str(&fs::read_to_string(idx_dir.join("formal-library.json")).unwrap())
                .unwrap();
        assert_eq!(idx2["items"][0]["impact_factor"], "12.1");
        assert_eq!(idx2["items"][0]["impact_factor_source"], "jcr");
        assert_eq!(idx2["items"][0]["journal_partition"], "Q1 · 医学1区");

        {
            let conn = Connection::open(&db_path).unwrap();
            let (imp, src, part): (f64, String, String) = conn
                .query_row(
                    "SELECT impact_factor, impact_factor_source, journal_partition FROM papers WHERE zotero_key = 'ZOTKEY01'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert!((imp - 12.1).abs() < 1e-6);
            assert_eq!(src, "jcr");
            assert_eq!(part, "Q1 · 医学1区");
        }

        let note_txt2 = fs::read_to_string(&note_abs).unwrap();
        assert!(
            note_txt2.contains("impact_factor: 12.1"),
            "note={note_txt2}"
        );
        assert!(
            note_txt2.contains("impact_factor_source: \"jcr\""),
            "note={note_txt2}"
        );
        assert!(
            note_txt2.contains("journal_partition: \"Q1 · 医学1区\""),
            "note={note_txt2}"
        );
        assert!(
            note_txt2.contains("Keep this untouched!"),
            "user edits must be preserved verbatim!"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_sanitizes_multiline_titles_hyphenates_tags_prunes_deleted_and_handles_empty_db() {
        // Pure helper checks (P1-4 & P3)
        assert_eq!(
            slugify_filename("Line 1\r\nLine 2\tTab: Bad?/Name*"),
            "Line 1 Line 2 Tab BadName"
        );
        assert_eq!(yaml_quote("Hello\r\nWorld\tTab"), "\"Hello World Tab\"");
        assert_eq!(yaml_tag_line("Clinical Medicine"), "  - Clinical-Medicine");
        assert_eq!(
            yaml_tag_line("  Clinical   Medicine\t2 "),
            "  - Clinical-Medicine-2"
        );

        let root = make_temp_dir("hotfix-sync-suite");
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        seed_minimal_zotero(&zdir);

        // Give ZOTKEY01 a multiline title and a collection name with spaces
        {
            let zconn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            zconn
                .execute_batch(
                    "UPDATE collections SET collectionName = 'Clinical Medicine' WHERE collectionID = 10;
                     UPDATE itemDataValues SET value = 'Multiline\r\nTitle\tWith Controls' WHERE valueID = 1;",
                )
                .unwrap();
        }

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": ""
            }))
            .unwrap(),
        )
        .unwrap();

        // 1. Full sync imports both ZOTKEY01 and ZOTKEY02, sanitizes multiline title & spaces in tag,
        //    and leaves `memory status` immediately fresh (`fresh: true, hash_match: true`).
        let (rc1, out1, err1) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc1, 0, "stderr={err1} stdout={out1}");
        let idx1: Value = serde_json::from_str(
            &fs::read_to_string(
                vault
                    .join(".paperforge")
                    .join("indexes")
                    .join("formal-library.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let z1 = idx1["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["zotero_key"] == "ZOTKEY01")
            .unwrap();
        let note_rel = z1["main_note_path"].as_str().unwrap();
        assert!(!note_rel.contains('\n') && !note_rel.contains('\r') && !note_rel.contains('\t'));
        let note_txt = fs::read_to_string(vault.join(note_rel)).unwrap();
        assert!(note_txt.contains("title: \"Multiline Title With Controls\""));
        assert!(note_txt.contains("# Multiline Title With Controls\n"));
        assert!(note_txt.contains("  - Clinical-Medicine\n"));

        let (_, mem_st) = crate::index_ops::get_memory_status(&vault);
        assert_eq!(mem_st["data"]["fresh"], true, "{mem_st}");
        assert_eq!(mem_st["data"]["hash_match"], true, "{mem_st}");
        assert_eq!(mem_st["data"]["needs_rebuild"], false, "{mem_st}");

        // Create an org folder so we verify full-sync pruning respects org_folders.
        let org_res =
            crate::org_ops::handle_org_folder_create(&vault, &json!({ "name": "KeepFolder" }));
        assert_eq!(org_res["ok"], true);

        // 2. Delete ZOTKEY02 in Zotero -> full sync must prune it from papers, paper_fts,
        //    paper_aliases, and paper_assets while preserving org_folders!
        {
            let zconn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            zconn
                .execute("INSERT INTO deletedItems VALUES (200)", [])
                .unwrap();
        }
        let (rc2, out2, err2) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc2, 0, "stderr={err2} stdout={out2}");
        {
            let db_path = vault
                .join(".paperforge")
                .join("indexes")
                .join("paperforge.db");
            let conn = Connection::open(&db_path).unwrap();
            let cnt_papers: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM papers WHERE zotero_key = 'ZOTKEY02'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(cnt_papers, 0);
            let cnt_aliases: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM paper_aliases WHERE paper_id = 'ZOTKEY02'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(cnt_aliases, 0);
            let cnt_assets: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM paper_assets WHERE paper_id = 'ZOTKEY02'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(cnt_assets, 0);
            let cnt_fts: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM paper_fts WHERE zotero_key = 'ZOTKEY02'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(cnt_fts, 0);
            let cnt_org: i64 = conn
                .query_row("SELECT COUNT(*) FROM org_folders", [], |r| r.get(0))
                .unwrap();
            assert_eq!(cnt_org, 1);
        }

        // 3. Empty Zotero DB (0 papers) on a brand new vault must still initialize paperforge.db
        //    so `search` returns empty matches instead of PATH_NOT_FOUND!
        let empty_vault = root.join("empty_vault");
        let empty_zdir = root.join("empty_zotero");
        fs::create_dir_all(empty_vault.join(".paperforge").join("indexes")).unwrap();
        seed_minimal_zotero(&empty_zdir);
        {
            let zconn = Connection::open(empty_zdir.join("zotero.sqlite")).unwrap();
            zconn
                .execute_batch("DELETE FROM collectionItems; DELETE FROM itemAttachments; DELETE FROM itemCreators; DELETE FROM itemData; DELETE FROM items;")
                .unwrap();
        }
        fs::write(
            empty_vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": empty_zdir.to_string_lossy()
            }))
            .unwrap(),
        )
        .unwrap();
        let (rc_e, out_e, err_e) =
            try_handle_sync_cli(&empty_vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc_e, 0, "stderr={err_e} stdout={out_e}");
        assert!(empty_vault
            .join(".paperforge")
            .join("indexes")
            .join("paperforge.db")
            .is_file());
        let (s_rc, s_out, _) = crate::query_ops::try_handle_search_cli(
            &empty_vault,
            &["search".into(), "anything".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(s_rc, 0, "{s_out}");
        let s_json: Value = serde_json::from_str(&s_out).unwrap();
        assert_eq!(s_json["ok"], true);
        assert_eq!(s_json["data"]["count"], 0);
        let (_, empty_st) = crate::index_ops::get_memory_status(&empty_vault);
        assert_eq!(empty_st["data"]["fresh"], true, "{empty_st}");
        assert_eq!(empty_st["data"]["hash_match"], true, "{empty_st}");

        // 4. DB projection failure on normal sync must NOT be swallowed (P1-2).
        let fail_vault = root.join("fail_vault");
        let fail_idx = fail_vault.join(".paperforge").join("indexes");
        fs::create_dir_all(fail_idx.join("paperforge.db")).unwrap(); // directory blocks SQLite open
        fs::write(
            fail_vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy()
            }))
            .unwrap(),
        )
        .unwrap();
        let (rc_f, out_f, _) =
            try_handle_sync_cli(&fail_vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc_f, 1, "DB projection error must be surfaced: {out_f}");
        let fail_json: Value = serde_json::from_str(&out_f).unwrap();
        assert_eq!(fail_json["ok"], false);
        assert_eq!(fail_json["error"]["code"], "SYNC_FAILED");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_creates_literature_hub_base_and_v2_manifest_without_overwriting_custom_base() {
        let root = make_temp_dir("hub-base-and-manifest");
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        fs::create_dir_all(&vault).unwrap();
        seed_minimal_zotero(&zdir);

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature",
                    "base_dir": "Bases"
                },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": "[\"*\"]"
            }))
            .unwrap(),
        )
        .unwrap();

        let (rc, out, err) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc, 0, "stderr={err} stdout={out}");

        // G-P0-1: Bases/PaperForge Hub.base created with canonical schema.
        let hub_path = vault.join("Bases").join("PaperForge Hub.base");
        assert!(
            hub_path.is_file(),
            "PaperForge Hub.base must be created on sync"
        );
        let base_yaml = fs::read_to_string(&hub_path).unwrap();
        assert!(base_yaml.starts_with("# paperforge-base-schema: 2\n"));
        assert!(base_yaml.contains("file.inFolder(\"Resources/Literature\")"));
        assert!(base_yaml.contains(
            "\n  - type: paperforge-table\n    name: \"文献库\"\n    order:\n      - title\n"
        ));
        assert!(
            base_yaml.contains("\nproperties:\n  zotero_key:\n    displayName: \"Zotero Key\"\n")
        );
        for col in [
            "- title",
            "- first_author",
            "- year",
            "- journal",
            "- impact_factor",
            "- projects",
            "- domain",
            "- ocr_status",
        ] {
            assert!(
                base_yaml.contains(col),
                "missing column {col} in {base_yaml}"
            );
        }

        // G-P1-1: canonical .paperforge/vault-manifest.json written -> upgrade --plan reports standard_current, needs_upgrade=false.
        let manifest_path = vault.join(".paperforge").join("vault-manifest.json");
        assert!(
            manifest_path.is_file(),
            "vault-manifest.json must be written on fresh v2 sync"
        );
        let manifest: Value =
            serde_json::from_str(&fs::read_to_string(&manifest_path).unwrap()).unwrap();
        assert_eq!(manifest["layout_version"], 2);
        assert_eq!(manifest["heavy_cutover_pending"], false);
        assert_eq!(manifest["post_upgrade_sync_pending"], false);

        let (prc, pout, _) = crate::query_ops::handle_zero_python_upgrade_plan(&vault);
        assert_eq!(prc, 0);
        let plan: Value = serde_json::from_str(&pout).unwrap();
        assert_eq!(plan["data"]["provenance"]["state"], "standard_current");
        assert_eq!(plan["data"]["provenance"]["needs_upgrade"], false);

        // User edits to Literature Hub.base must NEVER be overwritten on subsequent sync or helper calls.
        let custom_base = "# user custom base\nviews:\n  - type: table\n    name: \"My Custom\"\n";
        fs::write(&hub_path, custom_base).unwrap();
        assert!(!ensure_literature_hub_base(&vault, "Resources/Literature").unwrap());
        let (rc2, out2, err2) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc2, 0, "stderr={err2} stdout={out2}");
        assert_eq!(fs::read_to_string(&hub_path).unwrap(), custom_base);

        // Legacy v1.5 vault must NOT get a synthetic v2 manifest from ensure_canonical_v2_manifest_if_fresh.
        let legacy_vault = root.join("legacy_vault");
        fs::create_dir_all(
            legacy_vault
                .join("System")
                .join("PaperForge")
                .join("indexes"),
        )
        .unwrap();
        assert!(!ensure_canonical_v2_manifest_if_fresh(&legacy_vault).unwrap());
        assert!(!legacy_vault
            .join(".paperforge")
            .join("vault-manifest.json")
            .exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_auto_includes_inbox_tracks_out_of_scope_prunes_deleted_uses_fetched_pdf_and_creates_inbox_base(
    ) {
        let root = make_temp_dir("inbox-out-of-scope-fetched-pdf");
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        fs::create_dir_all(vault.join(".paperforge").join("fetched-pdfs")).unwrap();
        fs::create_dir_all(&zdir).unwrap();

        // Offline local fetched PDF for MOVE01 (no Zotero attachment!).
        fs::write(
            vault
                .join(".paperforge")
                .join("fetched-pdfs")
                .join("MOVE01.pdf"),
            b"%PDF-1.4\n1 0 obj << >> endobj\n",
        )
        .unwrap();

        let zdb = zdir.join("zotero.sqlite");
        {
            let conn = Connection::open(&zdb).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT NOT NULL);
                 CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT NOT NULL);
                 CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER NOT NULL, key TEXT NOT NULL, libraryID INTEGER NOT NULL);
                 CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
                 CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT NOT NULL, parentCollectionID INTEGER, key TEXT NOT NULL, libraryID INTEGER NOT NULL);
                 CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY);
                 CREATE TABLE collectionItems (collectionID INTEGER NOT NULL, itemID INTEGER NOT NULL);
                 CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT NOT NULL);
                 CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE itemData (itemID INTEGER NOT NULL, fieldID INTEGER NOT NULL, valueID INTEGER NOT NULL);
                 CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT NOT NULL);
                 CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER DEFAULT 0);
                 CREATE TABLE itemCreators (itemID INTEGER NOT NULL, creatorID INTEGER NOT NULL, creatorTypeID INTEGER NOT NULL, orderIndex INTEGER NOT NULL);
                 CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
                 CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT NOT NULL);
                 CREATE TABLE itemTags (itemID INTEGER NOT NULL, tagID INTEGER NOT NULL);

                 INSERT INTO libraries VALUES (1, 'user');
                 INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment');
                 INSERT INTO collections VALUES
                   (10, 'Radiology', NULL, 'COLRAD01', 1),
                   (30, '神经外科', NULL, 'COLNEUR1', 1);
                 INSERT INTO items VALUES
                   (200, 1, 'MOVE01', 1),
                   (300, 1, 'DEL01', 1);
                 INSERT INTO collectionItems VALUES
                   (10, 200),
                   (10, 300);
                 INSERT INTO fields VALUES (1, 'title');
                 INSERT INTO itemDataValues VALUES
                   (1, 'Inbox Auto Paper'),
                   (2, 'Paper Moving Out Of Scope'),
                   (3, 'Paper To Be Trashed');
                 INSERT INTO itemData VALUES
                   (200, 1, 2),
                   (300, 1, 3);",
            )
            .unwrap();
        }

        // Selective sync ONLY selects "Radiology" (NOT "pf-inbox" and NOT "神经外科").
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature",
                    "base_dir": "Bases"
                },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": "[\"Radiology\"]"
            }))
            .unwrap(),
        )
        .unwrap();

        // Sync 0: reserves `pf-inbox` in unified org_engine_state and creates Bases/pf-inbox.base.
        let (rc0, out0, err0) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc0, 0, "stderr={err0} stdout={out0}");

        // Now `pf-inbox/2026` is created in Zotero (e.g. via fetch) with INBOX01.
        {
            let conn = Connection::open(&zdb).unwrap();
            conn.execute_batch(
                "INSERT INTO collections VALUES
                   (20, 'pf-inbox', NULL, 'COLPF001', 1),
                   (21, '2026', 20, 'COLPF002', 1);
                 INSERT INTO items VALUES (100, 1, 'INBOX01', 1);
                 INSERT INTO collectionItems VALUES (21, 100);
                 INSERT INTO itemData VALUES (100, 1, 1);",
            )
            .unwrap();
        }

        // Sync 1: INBOX01 (in pf-inbox/2026) auto-included via bound key COLPF001! MOVE01 gets local fetched PDF!
        let (rc1, out1, err1) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc1, 0, "stderr={err1} stdout={out1}");
        let idx1: Value = serde_json::from_str(
            &fs::read_to_string(vault.join(".paperforge/indexes/formal-library.json")).unwrap(),
        )
        .unwrap();
        let items1 = idx1["items"].as_array().unwrap();
        assert_eq!(items1.len(), 3, "{idx1}");
        let inbox1 = items1
            .iter()
            .find(|i| i["zotero_key"] == "INBOX01")
            .unwrap();
        assert_eq!(inbox1["zotero_out_of_scope"], false);
        assert_eq!(inbox1["collections"], json!(["pf-inbox/2026"]));

        let move1 = items1.iter().find(|i| i["zotero_key"] == "MOVE01").unwrap();
        assert_eq!(move1["has_pdf"], true, "{move1}");
        assert_eq!(move1["pdf_path"], ".paperforge/fetched-pdfs/MOVE01.pdf");
        assert_eq!(move1["zotero_out_of_scope"], false);

        // Unified single-Base design: PaperForge Hub.base serves all views including Inbox without redundant pf-inbox.base.
        let hub_base_path = vault.join("Bases").join("PaperForge Hub.base");
        assert!(
            hub_base_path.is_file(),
            "Bases/PaperForge Hub.base must be created on sync"
        );
        let inbox_base_path = vault.join("Bases").join("pf-inbox.base");
        assert!(
            !inbox_base_path.exists(),
            "single unified Base design must not create redundant Bases/pf-inbox.base"
        );

        // Now move MOVE01 out of Radiology into unselected "神经外科", and trash DEL01!
        {
            let conn = Connection::open(&zdb).unwrap();
            conn.execute_batch(
                "DELETE FROM collectionItems WHERE itemID = 200;
                 INSERT INTO collectionItems VALUES (30, 200);
                 INSERT INTO deletedItems VALUES (300);",
            )
            .unwrap();
        }

        // Sync 2: MOVE01 is KEPT with updated collections=["神经外科"] and zotero_out_of_scope=true;
        // DEL01 is PRUNED from both formal-library.json and paperforge.db!
        let (rc2, out2, err2) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc2, 0, "stderr={err2} stdout={out2}");
        assert!(!inbox_base_path.exists());

        let idx2: Value = serde_json::from_str(
            &fs::read_to_string(vault.join(".paperforge/indexes/formal-library.json")).unwrap(),
        )
        .unwrap();
        let items2 = idx2["items"].as_array().unwrap();
        assert_eq!(
            items2.len(),
            2,
            "DEL01 must be pruned, MOVE01 & INBOX01 kept: {idx2}"
        );
        assert!(items2.iter().all(|i| i["zotero_key"] != "DEL01"));

        let move2 = items2.iter().find(|i| i["zotero_key"] == "MOVE01").unwrap();
        assert_eq!(move2["collections"], json!(["神经外科"]), "{move2}");
        assert_eq!(move2["zotero_out_of_scope"], true, "{move2}");
        assert_eq!(move2["has_pdf"], true);
        assert_eq!(move2["pdf_path"], ".paperforge/fetched-pdfs/MOVE01.pdf");

        // Verify SQLite paperforge.db also pruned DEL01 while retaining MOVE01 with updated collections_json.
        {
            let conn = Connection::open(vault.join(".paperforge/indexes/paperforge.db")).unwrap();
            let del_cnt: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM papers WHERE zotero_key = 'DEL01'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(del_cnt, 0);
            let move_cols: String = conn
                .query_row(
                    "SELECT COALESCE(collections_json, '') FROM papers WHERE zotero_key = 'MOVE01'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(move_cols.contains("神经外科"), "move_cols={move_cols}");
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_rebuild_index_refreshes_paperforge_db_and_sanitizes_hub_base() {
        let root = std::env::temp_dir().join(format!(
            "pf_sync_rebuild_db_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&zdir).unwrap();
        let zdb = zdir.join("zotero.sqlite");
        {
            let conn = Connection::open(&zdb).unwrap();
            conn.execute_batch(
                "CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT NOT NULL);
                 CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT NOT NULL);
                 CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER NOT NULL, key TEXT NOT NULL, libraryID INTEGER NOT NULL);
                 CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
                 CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT NOT NULL, parentCollectionID INTEGER, key TEXT NOT NULL, libraryID INTEGER NOT NULL);
                 CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY);
                 CREATE TABLE collectionItems (collectionID INTEGER NOT NULL, itemID INTEGER NOT NULL);
                 CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT NOT NULL);
                 CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE itemData (itemID INTEGER NOT NULL, fieldID INTEGER NOT NULL, valueID INTEGER NOT NULL);
                 CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT NOT NULL);
                 CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER DEFAULT 0);
                 CREATE TABLE itemCreators (itemID INTEGER NOT NULL, creatorID INTEGER NOT NULL, creatorTypeID INTEGER NOT NULL, orderIndex INTEGER NOT NULL);
                 CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
                 CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT NOT NULL);
                 CREATE TABLE itemTags (itemID INTEGER NOT NULL, tagID INTEGER NOT NULL);
                 INSERT INTO libraries VALUES (1, 'user');
                 INSERT INTO itemTypes VALUES (1, 'journalArticle');
                 INSERT INTO items VALUES (10, 1, 'RBLD0001', 1);
                 INSERT INTO fields VALUES (1, 'title');
                 INSERT INTO itemDataValues VALUES (1, 'Rebuild Index Paper');
                 INSERT INTO itemData VALUES (10, 1, 1);",
            )
            .unwrap();
        }
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy()
            }))
            .unwrap(),
        )
        .unwrap();

        let (rc, out, err) = try_handle_sync_cli(
            &vault,
            &["sync".into(), "--rebuild-index".into(), "--json".into()],
            false,
        )
        .expect("sync --rebuild-index handled");
        assert_eq!(rc, 0, "stderr={err} stdout={out}");

        let db_path = vault.join(".paperforge/indexes/paperforge.db");
        assert!(
            db_path.is_file(),
            "paperforge.db must be created/updated on --rebuild-index"
        );
        let conn = Connection::open(&db_path).unwrap();
        let title: String = conn
            .query_row(
                "SELECT title FROM papers WHERE zotero_key = 'RBLD0001'",
                [],
                |r| r.get(0),
            )
            .expect("RBLD0001 must be projected into paperforge.db on --rebuild-index");
        assert_eq!(title, "Rebuild Index Paper");

        // Verify CR/LF injection sanitization in ensure_literature_hub_base
        let vault2 = root.join("vault_hub_crlf");
        fs::create_dir_all(&vault2).unwrap();
        fs::write(
            vault2.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge","base_dir":"Bases"}}"#,
        )
        .unwrap();
        let created = ensure_literature_hub_base(&vault2, "Resources/Lit\r\n  - injected").unwrap();
        assert!(created);
        let hub_txt = fs::read_to_string(vault2.join("Bases/PaperForge Hub.base")).unwrap();
        assert!(!hub_txt.contains("\n  - injected"));
        assert!(hub_txt.contains("file.inFolder(\"Resources/Lit  - injected\")"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_handles_wal_mode_new_paper_emits_5_phases_and_bounds_locked_backup_timeout() {
        let _env_lock = crate::platform::env_test_lock();
        let root = std::env::temp_dir().join(format!(
            "pf_sync_wal_lock_test_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&zdir).unwrap();

        let zdb = zdir.join("zotero.sqlite");
        {
            let conn = Connection::open(&zdb).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT NOT NULL);
                 CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT NOT NULL);
                 CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER NOT NULL, key TEXT NOT NULL, libraryID INTEGER NOT NULL);
                 CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
                 CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT NOT NULL);
                 CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
                 CREATE TABLE itemData (itemID INTEGER NOT NULL, fieldID INTEGER NOT NULL, valueID INTEGER NOT NULL);
                 CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT NOT NULL, parentCollectionID INTEGER, key TEXT NOT NULL, libraryID INTEGER NOT NULL);
                 CREATE TABLE collectionItems (collectionID INTEGER NOT NULL, itemID INTEGER NOT NULL);
                 CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER DEFAULT 0);
                 CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT);
                 CREATE TABLE itemCreators (itemID INTEGER NOT NULL, creatorID INTEGER NOT NULL, creatorTypeID INTEGER NOT NULL, orderIndex INTEGER NOT NULL);
                 CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
                 CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT NOT NULL);
                 CREATE TABLE itemTags (itemID INTEGER NOT NULL, tagID INTEGER NOT NULL);
                 INSERT INTO libraries VALUES (1, 'user');
                 INSERT INTO itemTypes VALUES (1, 'journalArticle');
                 INSERT INTO items VALUES (10, 1, 'SYNCWAL1', 1);
                 INSERT INTO fields VALUES (1, 'title');
                 INSERT INTO itemDataValues VALUES (1, 'Initial WAL Paper');
                 INSERT INTO itemData VALUES (10, 1, 1);",
            )
            .unwrap();
        }
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy()
            }))
            .unwrap(),
        )
        .unwrap();

        // 1. Initial sync emits all 5 localized progress phases in order
        let mut phases: Vec<String> = Vec::new();
        let (rc1, out1, err1) = try_handle_sync_cli_with_progress(
            &vault,
            &["sync".into(), "--json".into()],
            false,
            &mut |_cur, _tot, phase, _item| phases.push(phase.to_string()),
        )
        .expect("sync handled");
        assert_eq!(rc1, 0, "stderr={err1} stdout={out1}");
        assert_eq!(
            phases,
            vec![
                "read_zotero",
                "sync_notes",
                "build_index",
                "reconcile",
                "done"
            ]
        );
        let parsed1: Value = serde_json::from_str(out1.trim()).unwrap();
        assert_eq!(parsed1["data"]["total_papers"], 1);

        // 2a. WAL-mode concurrent writer: capture_zotero_backup_snapshot succeeds cleanly without hanging
        {
            let wal_writer = Connection::open(&zdb).unwrap();
            wal_writer
                .execute_batch(
                    "BEGIN IMMEDIATE;
                     INSERT INTO items VALUES (20, 1, 'SYNCWAL2', 1);
                     INSERT INTO itemDataValues VALUES (2, 'Newly Added Zotero Paper');
                     INSERT INTO itemData VALUES (20, 1, 2);",
                )
                .unwrap();
            let started = std::time::Instant::now();
            let snap = crate::native_engines::capture_zotero_backup_snapshot(&zdir)
                .expect("WAL concurrent reader backup must succeed without blocking");
            assert!(
                started.elapsed() < std::time::Duration::from_secs(3),
                "WAL backup took too long: {:?}",
                started.elapsed()
            );
            drop(snap);
            wal_writer.execute_batch("COMMIT;").unwrap();
        }

        // 2b. Exclusive OS lock (simulated rollback-journal/Windows lock): bounded timeout must NEVER loop forever
        let locked_dir = root.join("zotero_locked");
        fs::create_dir_all(&locked_dir).unwrap();
        let locked_db = locked_dir.join("zotero.sqlite");
        let old_timeout = std::env::var_os("PF_ZOTERO_BACKUP_TIMEOUT_MS");
        std::env::set_var("PF_ZOTERO_BACKUP_TIMEOUT_MS", "250");
        {
            let lock_conn = Connection::open(&locked_db).unwrap();
            lock_conn
                .execute_batch(
                    "PRAGMA journal_mode=DELETE;
                     PRAGMA locking_mode=EXCLUSIVE;
                     CREATE TABLE t (id INTEGER PRIMARY KEY);
                     BEGIN EXCLUSIVE;
                     INSERT INTO t VALUES (1);",
                )
                .unwrap();
            let started = std::time::Instant::now();
            let res = crate::native_engines::capture_zotero_backup_snapshot(&locked_dir);
            let elapsed = started.elapsed();
            assert!(
                res.is_err(),
                "exclusive lock must fail cleanly with bounded timeout"
            );
            assert!(
                elapsed < std::time::Duration::from_secs(3),
                "backup snapshot hung instead of timing out cleanly: elapsed={elapsed:?}"
            );
            let _ = lock_conn.execute_batch("COMMIT;");
        }
        if let Some(v) = old_timeout {
            std::env::set_var("PF_ZOTERO_BACKUP_TIMEOUT_MS", v);
        } else {
            std::env::remove_var("PF_ZOTERO_BACKUP_TIMEOUT_MS");
        }

        // 3. After Zotero commits the new paper, sync picks it up immediately & projects into DB
        let (rc2, out2, err2) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false)
                .expect("second sync handled");
        assert_eq!(rc2, 0, "stderr={err2} stdout={out2}");
        let parsed2: Value = serde_json::from_str(out2.trim()).unwrap();
        assert_eq!(parsed2["data"]["added"], 1);
        assert_eq!(parsed2["data"]["total_papers"], 2);

        let conn = Connection::open(vault.join(".paperforge/indexes/paperforge.db")).unwrap();
        let title2: String = conn
            .query_row(
                "SELECT title FROM papers WHERE zotero_key = 'SYNCWAL2'",
                [],
                |r| r.get(0),
            )
            .expect("newly added Zotero paper must be in paperforge.db");
        assert_eq!(title2, "Newly Added Zotero Paper");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_heal_broken_paperforge_bases_in_vault_repairs_legacy_pf_inbox_and_preserves_healthy() {
        let root = std::env::temp_dir().join(format!(
            "pf_heal_base_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let bases = root.join("Bases");
        fs::create_dir_all(&bases).unwrap();

        let broken_inbox = bases.join("pf-inbox.base");
        fs::write(
            &broken_inbox,
            "# paperforge-managed: __pf_managed_inbox_v1__\nfilters:\nand:\n- file.inFolder(\"Resources/Literature\")\nviews:\n- type: paperforge-table\nname: \"pf-inbox\"\norder:\n- title\n",
        )
        .unwrap();

        let healthy_user = bases.join("custom-user.base");
        let healthy_src = "views:\n  - type: table\n    name: \"My Reading List\"\n";
        fs::write(&healthy_user, healthy_src).unwrap();

        let healed = heal_broken_paperforge_bases_in_vault(&root);
        assert_eq!(
            healed, 1,
            "exactly one broken PaperForge .base should be healed"
        );

        let fixed = fs::read_to_string(&broken_inbox).unwrap();
        assert!(
            fixed.starts_with("# paperforge-managed: __pf_managed_inbox_v1__\n"),
            "must preserve managed header comment: {fixed}"
        );
        assert!(
            fixed.contains("  - type: paperforge-table\n    name: \"pf-inbox\"\n"),
            "must indent view block properly for Obsidian Bases parser: {fixed}"
        );
        assert!(
            !is_broken_unindented_base_yaml(&fixed),
            "repaired file must no longer trigger broken detector"
        );
        assert_eq!(
            fs::read_to_string(&healthy_user).unwrap(),
            healthy_src,
            "healthy user .base file must remain untouched"
        );
        // Idempotent second pass
        assert_eq!(heal_broken_paperforge_bases_in_vault(&root), 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_cancel_flag_aborts_cleanly_without_writing_outputs() {
        let root = make_temp_dir("cancel-flag");
        let zdir = root.join("zotero");
        let vault = root.join("vault");
        fs::create_dir_all(&zdir).unwrap();
        fs::create_dir_all(&vault).unwrap();
        seed_minimal_zotero(&zdir);
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_vec_pretty(&json!({
                "schema_version": 2,
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_source_mode": "sqlite",
            }))
            .unwrap(),
        )
        .unwrap();

        // 1. Pre-cancelled flag aborts immediately with rc=130 and CANCELLED error code.
        let pre_cancel = std::sync::atomic::AtomicBool::new(true);
        let mut noop = |_c: usize, _t: usize, _p: &str, _i: &str| {};
        let (rc1, out1, _err1) = try_handle_sync_cli_with_progress_and_cancel(
            &vault,
            &["sync".into(), "--json".into()],
            false,
            &mut noop,
            Some(&pre_cancel),
        )
        .expect("sync handled");
        assert_eq!(rc1, 130);
        let parsed1: Value = serde_json::from_str(out1.trim()).unwrap();
        assert_eq!(parsed1["ok"], false);
        assert_eq!(parsed1["error"]["code"], "CANCELLED");
        assert_eq!(parsed1["error"]["details"]["cancelled"], true);
        assert!(
            !vault
                .join(".paperforge")
                .join("indexes")
                .join("formal-library.json")
                .exists(),
            "cancelled sync must not write formal-library.json"
        );

        // 2. Mid-sync cancellation triggered during `sync_notes` phase aborts before writing DB/JSON.
        let mid_cancel = std::sync::atomic::AtomicBool::new(false);
        let mut cancel_on_notes = |_c: usize, _t: usize, phase: &str, _i: &str| {
            if phase == "sync_notes" {
                mid_cancel.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        };
        let (rc2, out2, _err2) = try_handle_sync_cli_with_progress_and_cancel(
            &vault,
            &["sync".into(), "--json".into()],
            false,
            &mut cancel_on_notes,
            Some(&mid_cancel),
        )
        .expect("sync handled");
        assert_eq!(rc2, 130);
        let parsed2: Value = serde_json::from_str(out2.trim()).unwrap();
        assert_eq!(parsed2["error"]["code"], "CANCELLED");
        assert!(
            !vault
                .join(".paperforge")
                .join("indexes")
                .join("formal-library.json")
                .exists(),
            "mid-sync cancel must not write formal-library.json"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_sch004_preprint_isolated_from_peer_reviewed_and_never_assigned_if() {
        assert_eq!(
            classify_publication_status("preprint", "Some Venue", ""),
            "preprint"
        );
        assert_eq!(
            classify_publication_status("journalArticle", "bioRxiv", "10.1101/2025.01.01"),
            "preprint"
        );
        assert_eq!(
            classify_publication_status("journalArticle", "arXiv preprint", ""),
            "preprint"
        );
        assert_eq!(
            classify_publication_status("journalArticle", "Nature", "10.1038/s41586-025-0001-x"),
            "peer_reviewed"
        );

        let root = make_temp_dir("sch004-preprint-iso");
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        let idx_dir = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        seed_minimal_zotero(&zdir);
        {
            let zconn = Connection::open(zdir.join("zotero.sqlite")).unwrap();
            zconn
                .execute_batch(
                    "INSERT INTO itemTypes VALUES (3, 'preprint');
                     INSERT INTO fields VALUES (6, 'extra');
                     INSERT INTO items VALUES (300, 3, 'PREKEY01', 1);
                     INSERT INTO collectionItems VALUES (10, 300);
                     INSERT INTO itemDataValues VALUES
                       (10, 'Preprint Study on Piezo Cartilage'),
                       (11, 'bioRxiv'),
                       (12, '2025'),
                       (13, '10.1101/2025.01.01.999999'),
                       (14, '影响因子: 9.9'),
                       (15, '影响因子: 12.1');
                     INSERT INTO itemData VALUES
                       (300, 1, 10), (300, 5, 11), (300, 2, 12), (300, 3, 13), (300, 6, 14),
                       (100, 6, 15);",
                )
                .unwrap();
        }
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature" },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": "Radiology",
                "journal_metrics_mode": "local_only",
                "vector_db_provider_type": "openai_sdk"
            }))
            .unwrap(),
        )
        .unwrap();

        let (rc, out, err) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let idx: Value =
            serde_json::from_str(&fs::read_to_string(idx_dir.join("formal-library.json")).unwrap())
                .unwrap();
        let items = idx["items"].as_array().unwrap();
        let preprint = items
            .iter()
            .find(|i| i["zotero_key"] == "PREKEY01")
            .unwrap();
        let peer = items
            .iter()
            .find(|i| i["zotero_key"] == "ZOTKEY01")
            .unwrap();
        assert_eq!(preprint["publication_status"], "preprint");
        assert_eq!(preprint["impact_factor"], "");
        assert_eq!(peer["publication_status"], "peer_reviewed");
        assert_eq!(peer["impact_factor"], "12.1");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn unified_mode_places_workspaces_directly_under_lit_dir_without_double_nesting() {
        let root = make_temp_dir("domain-mode-unified");
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        let lit_dir = vault.join("Resources").join("Literature");
        let idx_dir = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        seed_minimal_zotero(&zdir);

        // Seed a stale legacy entry tagged with domain: "Literature"
        fs::write(
            idx_dir.join("formal-library.json"),
            serde_json::to_string_pretty(&json!({
                "items": [{
                    "zotero_key": "ZOTKEY01",
                    "domain": "Literature",
                    "paper_root": "Resources/Literature/Literature/ZOTKEY01 - Old/"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        fs::create_dir_all(lit_dir.join("Literature").join("ZOTKEY01 - Old")).unwrap();

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature" },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": "Radiology",
                "domain_mode": "unified",
                "journal_metrics_mode": "local_only",
                "vector_db_provider_type": "openai_sdk"
            }))
            .unwrap(),
        )
        .unwrap();

        let (rc, out, err) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let idx: Value =
            serde_json::from_str(&fs::read_to_string(idx_dir.join("formal-library.json")).unwrap())
                .unwrap();
        let entry = idx["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["zotero_key"] == "ZOTKEY01")
            .unwrap();
        let paper_root = entry["paper_root"].as_str().unwrap();
        assert!(
            paper_root.starts_with("Resources/Literature/ZOTKEY01 - "),
            "unified mode must place workspace directly under Resources/Literature/, got {paper_root}"
        );
        assert!(
            !paper_root.contains("Resources/Literature/Literature/"),
            "unified mode must never double-nest Literature/Literature/: {paper_root}"
        );
        assert_ne!(
            entry["domain"].as_str().unwrap_or(""),
            "Literature",
            "legacy self-nested domain tag should re-resolve to active collection"
        );
        assert!(vault.join(paper_root).join("ZOTKEY01.md").is_file());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn per_collection_mode_never_double_nests_or_picks_stale_literature_dir() {
        let root = make_temp_dir("domain-mode-per-col-anti-nest");
        let vault = root.join("vault");
        let zdir = root.join("zotero");
        let lit_dir = vault.join("Resources").join("Literature");
        let idx_dir = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        seed_minimal_zotero(&zdir);

        // Pre-create a decoy stale `Resources/Literature/Literature/ZOTKEY01 - Old/`
        // AND an existing index entry pointing at it with `domain: "Literature"`.
        fs::create_dir_all(lit_dir.join("Literature").join("ZOTKEY01 - Old")).unwrap();
        fs::write(
            idx_dir.join("formal-library.json"),
            serde_json::to_string_pretty(&json!({
                "items": [{
                    "zotero_key": "ZOTKEY01",
                    "domain": "Literature",
                    "paper_root": "Resources/Literature/Literature/ZOTKEY01 - Old/"
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature" },
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": zdir.to_string_lossy(),
                "zotero_selected_collections": "Radiology",
                "domain_mode": "per_collection",
                "journal_metrics_mode": "local_only",
                "vector_db_provider_type": "openai_sdk"
            }))
            .unwrap(),
        )
        .unwrap();

        let (rc, out, err) =
            try_handle_sync_cli(&vault, &["sync".into(), "--json".into()], false).unwrap();
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let idx: Value =
            serde_json::from_str(&fs::read_to_string(idx_dir.join("formal-library.json")).unwrap())
                .unwrap();
        let entry = idx["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["zotero_key"] == "ZOTKEY01")
            .unwrap();
        let paper_root = entry["paper_root"].as_str().unwrap();
        assert!(
            paper_root.starts_with("Resources/Literature/Radiology/ZOTKEY01 - "),
            "per_collection mode must re-resolve to active collection dir, got {paper_root}"
        );
        assert!(
            !paper_root.contains("Resources/Literature/Literature/"),
            "per_collection mode must never pick stale Literature/Literature/: {paper_root}"
        );
        assert_eq!(entry["domain"], "Radiology");
        assert!(vault.join(paper_root).join("ZOTKEY01.md").is_file());

        let _ = fs::remove_dir_all(&root);
    }
}
