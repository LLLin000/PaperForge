//! Native Rust `paperforge_deep_read` (`prepare` / `validate` / `finalize`) and
//! `paperforge deep-finalize` handler.
//!
//! Zero Python dependency for reading OCR artifacts, assembling deep-read workspace
//! context (`<ws>/ai/deep-read-context.json`), validating deep-read Markdown structure
//! and grounding markers, and atomically finalizing the Formal Note frontmatter,
//! `formal-library.json`, `paperforge.db`, and `.state-seq.json`.

use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_vault_paths, strip_verbatim_prefix};
use crate::index_ops::refresh_papers_in_db;
use crate::mcp::bump_vault_state_seq;
use crate::ocr_artifact;
use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use crate::query_ops::{canonical_inside_root, is_symlink_or_reparse, open_readonly_db, table_columns, table_exists};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const SKIP_NOTE_NAMES: &[&str] = &["fulltext.md", "deep-reading.md", "discussion.md"];
const FORMAL_LIBRARY_LOCK_TIMEOUT_MS: u64 = 5000;

const REQUIRED_DEEP_HEADINGS: &[&str] = &[
    "### Pass 1: 概览",
    "### Pass 2: 精读还原",
    "### Pass 3: 深度理解",
    "#### Figure-by-Figure 解析",
    "#### Table-by-Table 解析",
    "#### 关键方法补课",
    "#### 主要发现与新意",
    "#### 假设挑战与隐藏缺陷",
    "#### 哪些结论扎实，哪些仍存疑",
    "#### Discussion 与 Conclusion 怎么读",
    "#### 对我的启发",
    "#### 遗留问题",
];

const REQUIRED_DEEP_MARKERS: &[&str] = &[
    "**一句话总览**",
    "**证据边界**",
    "**Figure 导读**",
    "**主要发现**",
    "**较扎实**",
    "**仍存疑**",
];

const RESIDUE_MARKERS: &[&str] = &[
    "图表完整性自查",
    "以下内容由脚本自动提取",
    "如有遗漏：请在下方直接补充",
];

struct PaperDeepInfo {
    vault_root: PathBuf,
    engine: PathBuf,
    ocr_dir: PathBuf,
    index_path: PathBuf,
    ws_dir: Option<PathBuf>,
    note_path: Option<PathBuf>,
    item: Map<String, Value>,
}

fn validate_key(paper_key: &str) -> Result<String, String> {
    let k = paper_key.trim();
    if k.is_empty()
        || k.contains('\0')
        || k.contains('/')
        || k.contains('\\')
        || k == "."
        || k == ".."
    {
        return Err(format!("Invalid paper key '{paper_key}'"));
    }
    Ok(k.to_string())
}

fn read_json_file(path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn read_frontmatter_key(text: &str, key: &str) -> Option<String> {
    let (fm, _) = split_frontmatter(text)?;
    let prefix = format!("{key}:");
    for line in fm.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix(&prefix) {
            let val = rest.trim().trim_matches('"').trim_matches('\'').trim();
            return Some(val.to_string());
        }
    }
    None
}

/// Split YAML frontmatter block `(frontmatter_body, rest_after_closing_fence)` while
/// preserving exact newline conventions (`\r\n` or `\n`).
fn split_frontmatter(text: &str) -> Option<(&str, &str)> {
    let after_open = if let Some(rest) = text.strip_prefix("---\r\n") {
        rest
    } else if let Some(rest) = text.strip_prefix("---\n") {
        rest
    } else {
        return None;
    };
    let mut offset = 0usize;
    for chunk in after_open.split_inclusive('\n') {
        let trimmed = chunk.trim_end_matches(['\r', '\n']);
        if trimmed == "---" {
            let fm_end = offset;
            let body_start = offset + chunk.len();
            return Some((&after_open[..fm_end], &after_open[body_start..]));
        }
        offset += chunk.len();
    }
    None
}

fn yaml_quote(value: &str) -> String {
    let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

/// Update (or insert) a single frontmatter key while leaving every other line and the
/// entire Markdown body byte-for-byte untouched.
fn update_frontmatter_field_preserving_body(text: &str, key: &str, value: &str) -> String {
    let eol = if text.starts_with("---\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let Some((fm, body)) = split_frontmatter(text) else {
        return text.to_string();
    };
    let target_prefix = format!("{key}:");
    let replacement_line = format!("{key}: {}", yaml_quote(value));

    let mut replaced = false;
    let mut new_fm = String::with_capacity(fm.len() + replacement_line.len() + 4);
    for chunk in fm.split_inclusive('\n') {
        let line_no_eol = chunk.trim_end_matches(['\r', '\n']);
        let line_eol = &chunk[line_no_eol.len()..];
        if !replaced && line_no_eol.trim_start().starts_with(&target_prefix)
            && line_no_eol.starts_with(&target_prefix)
        {
            new_fm.push_str(&replacement_line);
            new_fm.push_str(line_eol);
            replaced = true;
        } else {
            new_fm.push_str(chunk);
        }
    }
    if !replaced {
        if !new_fm.is_empty() && !new_fm.ends_with('\n') {
            new_fm.push_str(eol);
        }
        new_fm.push_str(&replacement_line);
        new_fm.push_str(eol);
    }

    format!("---{eol}{new_fm}---{eol}{body}")
}

fn read_matching_note(vault_root: &Path, cand: &Path, key: &str) -> Option<(PathBuf, String)> {
    let name = cand.file_name()?.to_str()?;
    if SKIP_NOTE_NAMES.contains(&name) {
        return None;
    }
    if is_symlink_or_reparse(cand) {
        return None;
    }
    let canon = canonical_inside_root(cand, vault_root)?;
    if !canon.is_file() {
        return None;
    }
    let text = fs::read_to_string(&canon).ok()?;
    if read_frontmatter_key(&text, "zotero_key").as_deref() == Some(key) {
        Some((canon, text))
    } else {
        None
    }
}

fn candidate_note_paths(vault_root: &Path, item: &Map<String, Value>, key: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let push_rel = |raw: &str, vec: &mut Vec<PathBuf>| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        let p = Path::new(trimmed);
        let full = if p.is_absolute() {
            p.to_path_buf()
        } else {
            vault_root.join(trimmed.replace('\\', "/"))
        };
        if !vec.contains(&full) {
            vec.push(full);
        }
    };

    for field in ["main_note_path", "note_path"] {
        if let Some(s) = item.get(field).and_then(Value::as_str) {
            push_rel(s, &mut out);
        }
    }
    for root_field in ["paper_root", "workspace_dir"] {
        let Some(root_raw) = item.get(root_field).and_then(Value::as_str) else {
            continue;
        };
        let root_trim = root_raw.trim();
        if root_trim.is_empty() {
            continue;
        }
        let root_dir = if Path::new(root_trim).is_absolute() {
            PathBuf::from(root_trim)
        } else {
            vault_root.join(root_trim.replace('\\', "/"))
        };
        if root_dir.is_dir() {
            let exact = root_dir.join(format!("{key}.md"));
            if !out.contains(&exact) {
                out.push(exact);
            }
            if let Ok(rd) = fs::read_dir(&root_dir) {
                let prefix = format!("{key} - ");
                let mut matches: Vec<PathBuf> = rd
                    .flatten()
                    .map(|e| e.path())
                    .filter(|p| {
                        p.is_file()
                            && p.extension().and_then(|s| s.to_str()) == Some("md")
                            && p.file_name()
                                .and_then(|s| s.to_str())
                                .is_some_and(|n| n.starts_with(&prefix))
                    })
                    .collect();
                matches.sort();
                for m in matches {
                    if !out.contains(&m) {
                        out.push(m);
                    }
                }
            }
        }
    }
    out
}

fn resolve_paper_deep_info(vault: &Path, paper_key: &str) -> Result<PaperDeepInfo, String> {
    let key = validate_key(paper_key)?;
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
    let index_path = paths
        .get("index")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| engine.join("indexes").join("formal-library.json"));
    let ocr_dir = ocr_root.join(&key);

    let mut item = Map::new();

    // 1. Read from formal-library.json (rich metadata dict suitable for refresh_papers_in_db)
    if let Some(val) = read_json_file(&index_path) {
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
            .find(|o| o.get("zotero_key").and_then(Value::as_str) == Some(key.as_str()))
        {
            item = obj.clone();
        }
    }

    // 2. Supplement/populate from paperforge.db `papers` & `workspace_registry`
    let db_path = engine.join("indexes").join("paperforge.db");
    if let Some(conn) = open_readonly_db(&db_path) {
        if table_exists(&conn, "papers") {
            let cols = table_columns(&conn, "papers");
            let has = |c: &str| cols.iter().any(|x| x == c);
            let sel = |c: &str| {
                if has(c) {
                    format!("COALESCE(CAST({c} AS TEXT), '')")
                } else {
                    "''".to_string()
                }
            };
            let sql = format!(
                "SELECT {}, {}, {}, {}, {}, {}, {}, {} FROM papers WHERE zotero_key = ?1 LIMIT 1",
                sel("title"),
                sel("domain"),
                sel("ocr_status"),
                sel("deep_reading_status"),
                sel("main_note_path"),
                sel("note_path"),
                sel("paper_root"),
                sel("pdf_path"),
            );
            if let Ok((title, domain, ocr_st, dr_st, main_note, note_p, root, pdf_p)) =
                conn.query_row(&sql, [&key], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                        r.get::<_, String>(6)?,
                        r.get::<_, String>(7)?,
                    ))
                })
            {
                item.entry("zotero_key".to_string()).or_insert_with(|| json!(key));
                for (k, v) in [
                    ("title", title),
                    ("domain", domain),
                    ("ocr_status", ocr_st),
                    ("deep_reading_status", dr_st),
                    ("main_note_path", main_note),
                    ("note_path", note_p),
                    ("paper_root", root),
                    ("pdf_path", pdf_p),
                ] {
                    if !v.trim().is_empty()
                        && item
                            .get(k)
                            .and_then(Value::as_str)
                            .is_none_or(|s| s.trim().is_empty())
                    {
                        item.insert(k.to_string(), Value::String(v));
                    }
                }
            }
        }
        if item
            .get("paper_root")
            .and_then(Value::as_str)
            .is_none_or(|s| s.trim().is_empty())
            && table_exists(&conn, "workspace_registry")
        {
            if let Ok(ws_rel) = conn.query_row(
                "SELECT COALESCE(workspace_relpath,'') FROM workspace_registry WHERE zotero_key = ?1 LIMIT 1",
                [&key],
                |r| r.get::<_, String>(0),
            ) {
                if !ws_rel.trim().is_empty() {
                    item.insert("paper_root".to_string(), Value::String(ws_rel));
                }
            }
        }
    }

    let mut note_path: Option<PathBuf> = None;
    for cand in candidate_note_paths(&vault_root, &item, &key) {
        if let Some((canon, _)) = read_matching_note(&vault_root, &cand, &key) {
            note_path = Some(canon);
            break;
        }
    }

    let ws_dir = item
        .get("paper_root")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| vault_root.join(s.replace('\\', "/")))
        .or_else(|| note_path.as_ref().and_then(|p| p.parent().map(Path::to_path_buf)));

    if let Some(ref ws) = ws_dir {
        if is_symlink_or_reparse(ws) {
            return Err(format!("Refusing symlink workspace for {key}"));
        }
        if ws.exists() && canonical_inside_root(ws, &vault_root).is_none() {
            return Err(format!("Workspace escapes vault root for {key}"));
        }
    }

    Ok(PaperDeepInfo {
        vault_root,
        engine,
        ocr_dir,
        index_path,
        ws_dir,
        note_path,
        item,
    })
}

fn rel_to_vault(vault_root: &Path, p: &Path) -> String {
    let canon = fs::canonicalize(p)
        .map(|c| strip_verbatim_prefix(&c))
        .unwrap_or_else(|_| p.to_path_buf());
    canon
        .strip_prefix(vault_root)
        .map(|r| r.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| p.to_string_lossy().replace('\\', "/"))
}

fn read_active_annotations(ws_dir: &Path) -> Vec<Value> {
    let jsonl = ws_dir.join("annotations.jsonl");
    let Ok(raw) = fs::read_to_string(jsonl) else {
        return Vec::new();
    };
    let mut state: std::collections::BTreeMap<String, Value> = std::collections::BTreeMap::new();
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(t) else {
            continue;
        };
        let op = ev.get("op").and_then(Value::as_str).unwrap_or("add");
        let Some(aid) = ev.get("ann_id").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        match op {
            "add" => {
                let rec = ev.get("record").cloned().unwrap_or_else(|| ev.clone());
                state.insert(aid.to_string(), rec);
            }
            "update" => {
                if let Some(existing) = state.get_mut(aid) {
                    if let (Some(dst), Some(patch)) = (
                        existing.as_object_mut(),
                        ev.get("patch").and_then(Value::as_object),
                    ) {
                        for (k, v) in patch {
                            dst.insert(k.clone(), v.clone());
                        }
                    }
                }
            }
            "delete" => {
                state.remove(aid);
            }
            _ => {}
        }
    }
    state.into_values().collect()
}

fn extract_inventory_array(val: &Value, keys: &[&str]) -> Vec<Value> {
    for k in keys {
        if let Some(arr) = val.get(*k).and_then(Value::as_array) {
            return arr.clone();
        }
    }
    Vec::new()
}

fn handle_prepare(vault: &Path, paper_key: &str, args: &Value) -> Result<Value, String> {
    let info = resolve_paper_deep_info(vault, paper_key)?;
    let key = validate_key(paper_key)?;
    let force = args.get("force").and_then(Value::as_bool).unwrap_or(false);

    if info.item.is_empty() && info.note_path.is_none() {
        return Err(format!("Paper not found for zotero_key={key}"));
    }
    let current_status = info
        .item
        .get("deep_reading_status")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if current_status == "done" && !force {
        return Ok(json!({
            "status": "ok",
            "zotero_key": key,
            "already_done": true,
            "message": "deep_reading_status already 'done'. Pass force=true to re-prepare.",
        }));
    }

    let ws_dir = info
        .ws_dir
        .clone()
        .ok_or_else(|| format!("Workspace directory could not be resolved for {key}"))?;
    let ai_dir = ws_dir.join("ai");
    fs::create_dir_all(&ai_dir)
        .map_err(|e| format!("Failed to create workspace ai dir: {e}"))?;

    let fulltext_path = ocr_artifact::resolve_fulltext_md(&info.ocr_dir);
    let fulltext_text = fulltext_path
        .as_ref()
        .and_then(|p| fs::read_to_string(p).ok())
        .unwrap_or_default();
    let tree_path = ocr_artifact::resolve_structure_tree(&info.ocr_dir);
    let structure_tree = tree_path
        .as_ref()
        .and_then(|p| read_json_file(p))
        .unwrap_or(Value::Null);
    let fig_inv_path = ocr_artifact::resolve_figure_inventory(&info.ocr_dir);
    let figures = fig_inv_path
        .as_ref()
        .and_then(|p| read_json_file(p))
        .map(|v| extract_inventory_array(&v, &["matched_figures", "figures"]))
        .unwrap_or_default();
    let tbl_inv_path = ocr_artifact::resolve_table_inventory(&info.ocr_dir);
    let tables = tbl_inv_path
        .as_ref()
        .and_then(|p| read_json_file(p))
        .map(|v| extract_inventory_array(&v, &["matched_tables", "tables"]))
        .unwrap_or_default();

    let memory_card = [
        ai_dir.join("memory-card.json"),
        ws_dir.join("memory-card.json"),
        info.ocr_dir.join("memory-card.json"),
    ]
    .iter()
    .find_map(|p| read_json_file(p));

    let annotations = read_active_annotations(&ws_dir);
    let context_path = ai_dir.join("deep-read-context.json");

    let context = json!({
        "status": "ok",
        "zotero_key": key,
        "paper": info.item,
        "workspace_dir": rel_to_vault(&info.vault_root, &ws_dir),
        "formal_note": info.note_path.as_ref().map(|p| rel_to_vault(&info.vault_root, p)),
        "context_path": rel_to_vault(&info.vault_root, &context_path),
        "fulltext_path": fulltext_path.as_ref().map(|p| rel_to_vault(&info.vault_root, p)),
        "fulltext_chars": fulltext_text.chars().count(),
        "structure_tree_path": tree_path.as_ref().map(|p| rel_to_vault(&info.vault_root, p)),
        "structure_tree": structure_tree,
        "figure_inventory_path": fig_inv_path.as_ref().map(|p| rel_to_vault(&info.vault_root, p)),
        "table_inventory_path": tbl_inv_path.as_ref().map(|p| rel_to_vault(&info.vault_root, p)),
        "figures": figures,
        "tables": tables,
        "has_memory_card": memory_card.is_some(),
        "memory_card": memory_card,
        "existing_annotations_count": annotations.len(),
        "annotations": annotations,
    });

    let serialized = serde_json::to_vec_pretty(&context)
        .map_err(|e| format!("Failed to serialize deep-read context: {e}"))?;
    atomic_write_bytes(&context_path, &serialized)
        .map_err(|e| format!("Failed to write deep-read-context.json: {e}"))?;

    Ok(context)
}

fn count_citation_markers(text: &str) -> usize {
    let patterns = ["[[", "doi:", "DOI:", "Fig.", "Figure ", "Table ", "p.", "page "];
    patterns
        .iter()
        .map(|pat| text.matches(pat).count())
        .sum()
}

fn is_placeholder_only(body: &str) -> bool {
    let cleaned = body
        .replace("（待补充）", "")
        .replace("(待补充)", "")
        .replace("(TODO)", "")
        .replace("(TBD)", "");
    cleaned
        .lines()
        .map(str::trim)
        .all(|l| l.is_empty() || l == "-" || l == "*")
}

fn handle_validate(vault: &Path, paper_key: &str, args: &Value) -> Result<Value, String> {
    let info = resolve_paper_deep_info(vault, paper_key)?;
    let key = validate_key(paper_key)?;

    let (target_label, content): (String, String) =
        if let Some(inline_md) = args.get("markdown").and_then(Value::as_str) {
            ("inline".to_string(), inline_md.to_string())
        } else if let Some(path_arg) = args
            .get("path")
            .or_else(|| args.get("markdown_path"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let p = Path::new(path_arg);
            let full = if p.is_absolute() {
                p.to_path_buf()
            } else {
                info.vault_root.join(path_arg.replace('\\', "/"))
            };
            let canon = canonical_inside_root(&full, &info.vault_root)
                .ok_or_else(|| format!("Validation path outside vault root: {path_arg}"))?;
            let text = fs::read_to_string(&canon)
                .map_err(|e| format!("Failed to read markdown {}: {e}", canon.display()))?;
            (rel_to_vault(&info.vault_root, &canon), text)
        } else if let Some(ai_md) = info
            .ws_dir
            .as_ref()
            .map(|ws| ws.join("ai").join("deep-reading.md"))
            .filter(|p| p.is_file())
        {
            let text = fs::read_to_string(&ai_md)
                .map_err(|e| format!("Failed to read {}: {e}", ai_md.display()))?;
            (rel_to_vault(&info.vault_root, &ai_md), text)
        } else if let Some(ref np) = info.note_path {
            let text = fs::read_to_string(np)
                .map_err(|e| format!("Failed to read formal note {}: {e}", np.display()))?;
            (rel_to_vault(&info.vault_root, np), text)
        } else {
            return Err(format!(
                "No deep-reading.md or formal note found for {key}"
            ));
        };

    let body = split_frontmatter(&content)
        .map(|(_, b)| b)
        .unwrap_or(&content);
    let mut issues: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut section_coverage: Map<String, Value> = Map::new();

    if body.trim().is_empty() || is_placeholder_only(body) {
        issues.push("Deep-reading body is empty or contains only placeholder markers.".to_string());
    }

    let is_deep_reading_file = target_label.ends_with("deep-reading.md")
        || target_label == "inline"
        || content.contains("## 🔍 精读");

    if content.contains("## 🔍 精读") {
        for heading in REQUIRED_DEEP_HEADINGS {
            let present = content.contains(heading);
            section_coverage.insert((*heading).to_string(), json!(present));
            if !present {
                issues.push(format!("Missing required heading: {heading}"));
            }
        }
        for marker in REQUIRED_DEEP_MARKERS {
            let present = content.contains(marker);
            section_coverage.insert((*marker).to_string(), json!(present));
            if !present {
                issues.push(format!("Missing required section marker: {marker}"));
            }
        }
    } else if is_deep_reading_file {
        // Generic Markdown deep-reading.md: check key conceptual sections
        let lower = content.to_ascii_lowercase();
        let groups: [(&str, &[&str]); 4] = [
            ("summary", &["summary", "overview", "总览", "概述"]),
            ("methods", &["method", "方法"]),
            ("results", &["result", "finding", "结果", "发现"]),
            ("limitations", &["limitation", "critique", "question", "局限", "存疑", "问题"]),
        ];
        for (name, aliases) in groups {
            let present = aliases.iter().any(|a| lower.contains(a));
            section_coverage.insert(name.to_string(), json!(present));
            if !present {
                issues.push(format!("Missing expected section covering '{name}'"));
            }
        }
    }

    // Scaffold residue & callout spacing checks
    for (idx, line) in content.lines().enumerate() {
        for marker in RESIDUE_MARKERS {
            if line.contains(marker) {
                issues.push(format!(
                    "Line {}: Scaffold residue detected: '{marker}'",
                    idx + 1
                ));
                break;
            }
        }
    }
    let mut in_callout = false;
    for (idx, line) in content.lines().enumerate() {
        let s = line.trim();
        if s.starts_with("> [!") {
            if in_callout {
                warnings.push(format!(
                    "Line {}: Consecutive callout missing blank-line separator.",
                    idx + 1
                ));
            }
            in_callout = true;
        } else if s.is_empty() || (!s.starts_with("> ") && s != ">") {
            in_callout = false;
        }
    }

    let citation_markers_count = count_citation_markers(body);
    if citation_markers_count == 0 {
        warnings.push("No citation or grounding markers found (e.g., [[...]], Fig., Table, p., DOI).".to_string());
    }

    let char_count = body.chars().count();
    let word_count = body.split_whitespace().count();
    let valid = issues.is_empty();

    Ok(json!({
        "zotero_key": key,
        "valid": valid,
        "issues": issues,
        "warnings": warnings,
        "section_coverage": section_coverage,
        "target_path": target_label,
        "word_count": word_count,
        "char_count": char_count,
        "citation_markers_count": citation_markers_count,
    }))
}

fn update_formal_library_status(
    index_path: &Path,
    key: &str,
    deep_md_rel: &str,
    note_rel: &str,
) -> Result<(bool, Option<Value>), String> {
    if !index_path.is_file() {
        return Ok((false, None));
    }
    let lock_path = PathBuf::from(format!("{}.lock", index_path.to_string_lossy()));
    let _guard = acquire_advisory_lock(&lock_path, FORMAL_LIBRARY_LOCK_TIMEOUT_MS)
        .map_err(|e| format!("Failed to acquire formal-library.json lock: {e}"))?;
    let raw = fs::read_to_string(index_path)
        .map_err(|e| format!("Failed to read formal-library.json: {e}"))?;
    let mut doc: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Failed to parse formal-library.json: {e}"))?;

    let items_mut: Option<&mut Vec<Value>> = match &mut doc {
        Value::Object(m) => m.get_mut("items").and_then(Value::as_array_mut),
        Value::Array(a) => Some(a),
        _ => None,
    };
    let Some(items) = items_mut else {
        return Ok((false, None));
    };

    let mut updated_item: Option<Value> = None;
    for entry in items.iter_mut() {
        if let Some(obj) = entry.as_object_mut() {
            if obj.get("zotero_key").and_then(Value::as_str) == Some(key) {
                obj.insert("deep_reading_status".to_string(), json!("done"));
                if !deep_md_rel.is_empty() {
                    obj.insert("deep_reading_md_path".to_string(), json!(deep_md_rel));
                }
                if !note_rel.is_empty()
                    && obj
                        .get("main_note_path")
                        .and_then(Value::as_str)
                        .is_none_or(|s| s.trim().is_empty())
                {
                    obj.insert("main_note_path".to_string(), json!(note_rel));
                }
                updated_item = Some(Value::Object(obj.clone()));
                break;
            }
        }
    }

    if updated_item.is_some() {
        let bytes = serde_json::to_vec_pretty(&doc)
            .map_err(|e| format!("Failed to serialize formal-library.json: {e}"))?;
        atomic_write_bytes(index_path, &bytes)
            .map_err(|e| format!("Failed to write formal-library.json: {e}"))?;
        return Ok((true, updated_item));
    }
    Ok((false, None))
}

fn update_paper_deep_read_status_in_db(
    engine: &Path,
    key: &str,
    deep_md_rel: &str,
    note_rel: &str,
) -> Result<usize, String> {
    let db_path = engine.join("indexes").join("paperforge.db");
    if !db_path.is_file() {
        return Ok(0);
    }
    let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
    let _lock = acquire_advisory_lock(&lock_path, FORMAL_LIBRARY_LOCK_TIMEOUT_MS)
        .map_err(|e| format!("Failed to acquire paperforge.db write lock: {e}"))?;
    let conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Failed to open paperforge.db: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_millis(5000));
    if !table_exists(&conn, "papers") {
        return Ok(0);
    }
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM papers WHERE zotero_key = ?1",
            [key],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if exists == 0 {
        return Ok(0);
    }

    let cols = table_columns(&conn, "papers");
    let has = |c: &str| cols.iter().any(|x| x == c);
    let mut sets: Vec<String> = Vec::new();
    let mut vals: Vec<rusqlite::types::Value> = Vec::new();
    if has("deep_reading_status") {
        sets.push("deep_reading_status = 'done'".to_string());
    }
    if has("deep_reading_md_path") && !deep_md_rel.is_empty() {
        vals.push(deep_md_rel.to_string().into());
        sets.push(format!("deep_reading_md_path = ?{}", vals.len()));
    }
    if has("main_note_path") && !note_rel.is_empty() {
        vals.push(note_rel.to_string().into());
        sets.push(format!(
            "main_note_path = CASE WHEN COALESCE(main_note_path, '') = '' THEN ?{} ELSE main_note_path END",
            vals.len()
        ));
    }
    if has("note_path") && !note_rel.is_empty() {
        vals.push(note_rel.to_string().into());
        sets.push(format!(
            "note_path = CASE WHEN COALESCE(note_path, '') = '' THEN ?{} ELSE note_path END",
            vals.len()
        ));
    }
    if has("updated_at") {
        let now_iso = crate::mcp::format_unix_iso_utc(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or(Duration::ZERO)
                .as_secs(),
        );
        vals.push(now_iso.into());
        sets.push(format!("updated_at = ?{}", vals.len()));
    }
    if sets.is_empty() {
        return Ok(0);
    }
    vals.push(key.to_string().into());
    let sql = format!(
        "UPDATE papers SET {} WHERE zotero_key = ?{}",
        sets.join(", "),
        vals.len()
    );
    let affected = conn
        .execute(&sql, rusqlite::params_from_iter(vals))
        .map_err(|e| format!("Failed to update paper deep_reading_status in paperforge.db: {e}"))?;
    Ok(affected)
}

fn handle_finalize(vault: &Path, paper_key: &str) -> Result<Value, String> {
    let info = resolve_paper_deep_info(vault, paper_key)?;
    let key = validate_key(paper_key)?;

    let note_path = info
        .note_path
        .clone()
        .ok_or_else(|| format!("Formal note not found for {key}"))?;
    let original = fs::read_to_string(&note_path)
        .map_err(|e| format!("Failed to read formal note {}: {e}", note_path.display()))?;
    if split_frontmatter(&original).is_none() {
        return Err(format!(
            "Formal note has no valid YAML frontmatter block: {}",
            note_path.display()
        ));
    }
    let fm_key = read_frontmatter_key(&original, "zotero_key").unwrap_or_default();
    if fm_key != key {
        return Err(format!(
            "Formal note zotero_key mismatch (expected {key}, found {fm_key})"
        ));
    }

    // Honestly validate deep-reading content sections before claiming `content_validated: true`.
    let validation = handle_validate(vault, paper_key, &json!({})).ok();
    let content_validated = validation
        .as_ref()
        .and_then(|v| v.get("valid"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let validation_issues: Vec<Value> = validation
        .as_ref()
        .and_then(|v| v.get("issues"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let updated_text =
        update_frontmatter_field_preserving_body(&original, "deep_reading_status", "done");
    let note_updated = updated_text != original;
    if note_updated {
        atomic_write_bytes(&note_path, updated_text.as_bytes())
            .map_err(|e| format!("Failed to update formal note {}: {e}", note_path.display()))?;
    }

    let note_rel = rel_to_vault(&info.vault_root, &note_path);
    let deep_md_rel = info
        .ws_dir
        .as_ref()
        .map(|ws| ws.join("ai").join("deep-reading.md"))
        .filter(|p| p.is_file())
        .map(|p| rel_to_vault(&info.vault_root, &p))
        .unwrap_or_else(|| note_rel.clone());

    let (index_updated, maybe_updated_item) =
        update_formal_library_status(&info.index_path, &key, &deep_md_rel, &note_rel)?;

    let db_path = info.engine.join("indexes").join("paperforge.db");
    let db_refreshed_count = if let Some(full_item) = maybe_updated_item {
        let mut db_item_obj = full_item.as_object().cloned().unwrap_or_default();
        db_item_obj.insert("zotero_key".to_string(), json!(key));
        db_item_obj.insert("deep_reading_status".to_string(), json!("done"));
        db_item_obj.insert("deep_reading_md_path".to_string(), json!(deep_md_rel));
        db_item_obj
            .entry("main_note_path".to_string())
            .or_insert_with(|| json!(note_rel));
        db_item_obj
            .entry("note_path".to_string())
            .or_insert_with(|| json!(note_rel));
        if db_path.is_file() || info.index_path.is_file() {
            refresh_papers_in_db(&info.vault_root, &[Value::Object(db_item_obj)])?
        } else {
            0
        }
    } else {
        // Paper not present in formal-library.json: perform a surgical UPDATE on the existing
        // `papers` row so we NEVER wipe `doi`, `pmid`, `year`, `journal`, `authors_json`,
        // `abstract`, `has_pdf`, `impact_factor`, etc. with empty strings!
        let surgically_updated =
            update_paper_deep_read_status_in_db(&info.engine, &key, &deep_md_rel, &note_rel)?;
        if surgically_updated > 0 {
            surgically_updated
        } else if db_path.is_file() || info.index_path.is_file() {
            let mut db_item_obj = info.item.clone();
            db_item_obj.insert("zotero_key".to_string(), json!(key));
            db_item_obj.insert("deep_reading_status".to_string(), json!("done"));
            db_item_obj.insert("deep_reading_md_path".to_string(), json!(deep_md_rel));
            db_item_obj
                .entry("main_note_path".to_string())
                .or_insert_with(|| json!(note_rel));
            db_item_obj
                .entry("note_path".to_string())
                .or_insert_with(|| json!(note_rel));
            if !db_item_obj.contains_key("title")
                || db_item_obj
                    .get("title")
                    .and_then(Value::as_str)
                    .is_none_or(|s| s.trim().is_empty())
            {
                let title_fallback = read_frontmatter_key(&updated_text, "title")
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| key.clone());
                db_item_obj.insert("title".to_string(), json!(title_fallback));
            }
            refresh_papers_in_db(&info.vault_root, &[Value::Object(db_item_obj)])?
        } else {
            0
        }
    };

    let seq = bump_vault_state_seq(&info.vault_root, "deep_read.finalize", &[&key]);

    let mut resp = json!({
        "zotero_key": key,
        "note_path": note_rel,
        "deep_reading_md_path": deep_md_rel,
        "content_validated": content_validated,
        "note_updated": note_updated,
        "index_updated": index_updated,
        "index_refreshed": index_updated || db_refreshed_count > 0,
        "db_refreshed_count": db_refreshed_count,
        "state_seq": seq,
    });
    if !validation_issues.is_empty() {
        if let Some(obj) = resp.as_object_mut() {
            obj.insert("validation_issues".to_string(), Value::Array(validation_issues));
        }
    }
    Ok(resp)
}

/// Native `paperforge_deep_read` dispatcher (`prepare` | `validate` | `finalize`).
pub fn handle_deep_read_native(
    vault: &Path,
    action: &str,
    paper_key: &str,
    args: &Value,
) -> Result<Value, String> {
    match action.trim() {
        "prepare" => handle_prepare(vault, paper_key, args),
        "validate" => handle_validate(vault, paper_key, args),
        "finalize" => handle_finalize(vault, paper_key),
        other => Err(format!("Unsupported deep-read action: '{other}'")),
    }
}

/// CLI handler for `paperforge deep-finalize [--json] [--] <zotero_key>`.
pub fn try_handle_deep_finalize_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("deep-finalize") {
        return None;
    }
    let mut json_output = false;
    let mut key: Option<String> = None;
    let mut after_dd = false;
    let mut i = 1usize;
    while i < argv.len() {
        let a = &argv[i];
        if !after_dd && a == "--" {
            after_dd = true;
            i += 1;
            continue;
        }
        if !after_dd {
            if a == "--json" {
                json_output = true;
                i += 1;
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
        if key.is_none() {
            key = Some(a.clone());
        }
        i += 1;
    }

    let Some(zkey) = key.filter(|s| !s.trim().is_empty()) else {
        let out = pf_err("deep-finalize", "VALIDATION_ERROR", "zotero_key is required", json!({}), &[]);
        return Some((1, format!("{out}\n"), String::new()));
    };

    match handle_finalize(vault, &zkey) {
        Ok(data) => {
            if json_output {
                let out = pf_ok("deep-finalize", data);
                Some((0, format!("{out}\n"), String::new()))
            } else {
                let upd = if data.get("note_updated").and_then(Value::as_bool).unwrap_or(false) {
                    "updated"
                } else {
                    "already done"
                };
                Some((0, format!("[OK] deep-finalize {zkey}: {upd}\n"), String::new()))
            }
        }
        Err(msg) => {
            if json_output {
                let out = pf_err("deep-finalize", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{out}\n"), String::new()))
            } else {
                Some((1, String::new(), format!("[ERROR] {msg}\n")))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn test_deep_read_prepare_validate_finalize_lifecycle() {
        let tmp = std::env::temp_dir().join(format!(
            "pf_deep_read_test_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let engine = tmp.join(".paperforge");
        let indexes = engine.join("indexes");
        let ws = tmp.join("Literature").join("AI").join("DEEPKEY1");
        let ocr_exports = engine.join("ocr").join("DEEPKEY1").join("exports");
        let ocr_derived = engine.join("ocr").join("DEEPKEY1").join("derived");
        fs::create_dir_all(&indexes).unwrap();
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&ocr_exports).unwrap();
        fs::create_dir_all(&ocr_derived).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();

        let note_path = ws.join("DEEPKEY1.md");
        let note_body = "---\nzotero_key: \"DEEPKEY1\"\ntitle: \"Deep Read Paper\"\ndeep_reading_status: \"pending\"\n---\n\n# User Notes\nPreserve this exact paragraph!\n";
        fs::write(&note_path, note_body).unwrap();

        let formal = json!({
            "items": [{
                "zotero_key": "DEEPKEY1",
                "title": "Deep Read Paper",
                "domain": "AI",
                "paper_root": "Literature/AI/DEEPKEY1",
                "main_note_path": "Literature/AI/DEEPKEY1/DEEPKEY1.md",
                "deep_reading_status": "pending",
                "ocr_status": "done"
            }]
        });
        fs::write(
            indexes.join("formal-library.json"),
            serde_json::to_string_pretty(&formal).unwrap(),
        )
        .unwrap();

        fs::write(ocr_exports.join("fulltext.md"), "# Title\n\nBody text from OCR.\n").unwrap();
        fs::write(
            ocr_exports.join("structure-tree.json"),
            serde_json::to_string(&json!({"nodes": [{"title": "Introduction"}]})).unwrap(),
        )
        .unwrap();
        fs::write(
            ocr_derived.join("figure_inventory.json"),
            serde_json::to_string(&json!({"matched_figures": [{"figure_id": "figure_1", "page": 1}]})).unwrap(),
        )
        .unwrap();
        fs::write(
            ocr_derived.join("table_inventory.json"),
            serde_json::to_string(&json!({"matched_tables": [{"table_id": "table_1", "page": 2}]})).unwrap(),
        )
        .unwrap();
        fs::create_dir_all(ws.join("ai")).unwrap();
        fs::write(
            ws.join("ai").join("memory-card.json"),
            serde_json::to_string(&json!({"one_liner": "Key insight"})).unwrap(),
        )
        .unwrap();

        // 1. Prepare
        let prep = handle_deep_read_native(&tmp, "prepare", "DEEPKEY1", &json!({}))
            .expect("prepare ok");
        assert_eq!(prep["status"], "ok");
        assert_eq!(prep["figures"].as_array().unwrap().len(), 1);
        assert_eq!(prep["tables"].as_array().unwrap().len(), 1);
        assert_eq!(prep["has_memory_card"], true);
        assert!(ws.join("ai").join("deep-read-context.json").is_file());

        // 2. Validate (write structured deep-reading.md)
        let md_path = ws.join("ai").join("deep-reading.md");
        fs::write(
            &md_path,
            "# Summary\nOverview of trial.\n\n## Methods\nRCT design (Table 1).\n\n## Results\nSignificant gain (Fig. 1, p. 3).\n\n## Limitations\nSmall sample size.\n",
        )
        .unwrap();
        let val = handle_deep_read_native(&tmp, "validate", "DEEPKEY1", &json!({}))
            .expect("validate ok");
        assert_eq!(val["valid"], true, "issues={:?}", val["issues"]);
        assert!(val["citation_markers_count"].as_u64().unwrap() >= 3);

        // 3. Finalize via CLI wrapper
        let argv = vec![
            "deep-finalize".to_string(),
            "--json".to_string(),
            "--".to_string(),
            "DEEPKEY1".to_string(),
        ];
        let (rc, stdout, _stderr) =
            try_handle_deep_finalize_cli(&tmp, &argv).expect("cli handled");
        assert_eq!(rc, 0, "stdout={stdout}");
        let parsed: Value = serde_json::from_str(stdout.trim()).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["note_updated"], true);
        assert_eq!(parsed["data"]["index_updated"], true);
        assert_eq!(parsed["data"]["db_refreshed_count"], 1);

        // Verify user body preserved and frontmatter updated
        let updated_note = fs::read_to_string(&note_path).unwrap();
        assert!(updated_note.contains("deep_reading_status: \"done\""));
        assert!(updated_note.contains("# User Notes\nPreserve this exact paragraph!\n"));

        // Verify formal-library.json updated
        let lib: Value =
            serde_json::from_str(&fs::read_to_string(indexes.join("formal-library.json")).unwrap())
                .unwrap();
        assert_eq!(lib["items"][0]["deep_reading_status"], "done");
        assert_eq!(
            lib["items"][0]["deep_reading_md_path"],
            "Literature/AI/DEEPKEY1/ai/deep-reading.md"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_update_frontmatter_preserves_crlf_and_body() {
        let input = "---\r\nzotero_key: \"K1\"\r\ndeep_reading_status: \"pending\"\r\n---\r\n\r\nKeep me.\r\n";
        let out = update_frontmatter_field_preserving_body(input, "deep_reading_status", "done");
        assert_eq!(
            out,
            "---\r\nzotero_key: \"K1\"\r\ndeep_reading_status: \"done\"\r\n---\r\n\r\nKeep me.\r\n"
        );
    }

    #[test]
    fn test_finalize_preserves_db_metadata_and_validates_sections_honestly() {
        let tmp = std::env::temp_dir().join(format!(
            "pf_deep_read_meta_keep_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let engine = tmp.join(".paperforge");
        let indexes = engine.join("indexes");
        let ws = tmp.join("Literature").join("AI").join("METAKEEP1");
        fs::create_dir_all(&indexes).unwrap();
        fs::create_dir_all(ws.join("ai")).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();

        // Write formal note + incomplete deep-reading.md (missing required sections)
        let note_path = ws.join("METAKEEP1.md");
        fs::write(
            &note_path,
            "---\nzotero_key: \"METAKEEP1\"\ntitle: \"Rich Paper\"\ndeep_reading_status: \"pending\"\n---\n\n# Notes\n",
        )
        .unwrap();
        fs::write(
            ws.join("ai").join("deep-reading.md"),
            "# Draft\nJust a single short paragraph without methods/results/limitations.\n",
        )
        .unwrap();

        // Populate paperforge.db with rich metadata, WITHOUT putting METAKEEP1 in formal-library.json!
        let db_path = indexes.join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                title TEXT,
                doi TEXT,
                pmid TEXT,
                year TEXT,
                journal TEXT,
                authors_json TEXT,
                abstract TEXT,
                has_pdf INTEGER,
                impact_factor REAL,
                domain TEXT,
                ocr_status TEXT,
                deep_reading_status TEXT,
                deep_reading_md_path TEXT,
                main_note_path TEXT,
                note_path TEXT,
                paper_root TEXT,
                pdf_path TEXT,
                updated_at TEXT
            );
            INSERT INTO papers VALUES (
                'METAKEEP1', 'Rich Paper', '10.1038/keep-meta', '12345678', '2025', 'Nature Medicine',
                '[\"Alice\", \"Bob\"]', 'Important clinical trial abstract.', 1, 82.9,
                'AI', 'done', 'pending', '', 'Literature/AI/METAKEEP1/METAKEEP1.md',
                'Literature/AI/METAKEEP1/METAKEEP1.md', 'Literature/AI/METAKEEP1', 'a.pdf', '2026-01-01T00:00:00Z'
            );",
        )
        .unwrap();
        drop(conn);

        let res = handle_deep_read_native(&tmp, "finalize", "METAKEEP1", &json!({}))
            .expect("finalize ok");
        assert_eq!(res["content_validated"], false, "incomplete markdown must not report content_validated=true: {res}");
        assert!(res["validation_issues"].as_array().is_some_and(|a| !a.is_empty()));
        assert_eq!(res["db_refreshed_count"], 1);

        // Verify ALL metadata columns survived untouched while deep_reading_status became 'done'!
        let conn = Connection::open(&db_path).unwrap();
        let row: (String, String, String, String, String, String, String, i64, f64) = conn
            .query_row(
                "SELECT deep_reading_status, doi, pmid, year, journal, authors_json, abstract, has_pdf, impact_factor
                 FROM papers WHERE zotero_key = 'METAKEEP1'",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(row.0, "done");
        assert_eq!(row.1, "10.1038/keep-meta");
        assert_eq!(row.2, "12345678");
        assert_eq!(row.3, "2025");
        assert_eq!(row.4, "Nature Medicine");
        assert_eq!(row.5, "[\"Alice\", \"Bob\"]");
        assert_eq!(row.6, "Important clinical trial abstract.");
        assert_eq!(row.7, 1);
        assert!((row.8 - 82.9).abs() < 1e-6);

        let _ = fs::remove_dir_all(&tmp);
    }
}
