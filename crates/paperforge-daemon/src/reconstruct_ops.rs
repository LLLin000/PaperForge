//! In-process native Rust academic reconstruction RPC handlers powered by
//! `paperforge-reconstruct`.
//!
//! Exposes two canonical daemon RPCs:
//! - `native.reconstruct.status`: zero-spawn discovery of Zotero XML/HTML
//!   attachments, `.pfocr-bundle` directories, translation caches, and cached
//!   reconstructed outputs.
//! - `native.reconstruct.render`: in-process reconstruction to reflowable
//!   bilingual HTML + canonical JATS 1.3 XML + `document.ir.json`, persisted
//!   atomically via `atomic_write_bytes` (Windows MAX_PATH safe) under
//!   `<engine_dir>/ocr/<KEY>/reconstruct/`.

use crate::board_ops::resolve_paper_native;
use crate::config_ops::{
    load_canonical_config, pf_err, pf_ok, resolve_field_payload, strip_verbatim_prefix, FIELD_SPECS,
};
use crate::native_engines::{env_or_auto_detect_zotero_data_dir, with_zotero_sqlite_readonly};
use crate::platform::atomic_write_bytes;
use crate::query_ops::resolve_engine_dir;
use paperforge_reconstruct::model::SectionNode;
use paperforge_reconstruct::{
    emit_html_with_options, emit_jats_xml, reconstruct_auto, select_best_source, DocumentIr,
    HtmlLayout, LoadOptions, SourceCandidates, SourceKind,
};
use paperforge_zotero::discover::{
    detect_zotero_location, read_zotero_base_attachment_path, ZoteroLocationStatus,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

const RECONSTRUCT_CACHE_SCHEMA_VERSION: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AttachmentKind {
    Xml,
    Html,
}

#[derive(Clone, Debug)]
struct DiscoveredSources {
    bundle_dir: Option<PathBuf>,
    translation_cache_path: Option<PathBuf>,
    xml_paths: Vec<PathBuf>,
    html_paths: Vec<PathBuf>,
    reconstruct_dir: PathBuf,
    cached_html_path: Option<PathBuf>,
    cached_jats_path: Option<PathBuf>,
}

#[derive(Clone, Debug)]
struct RouteSelection {
    preferred_source: Option<&'static str>,
    reason: String,
    chosen_path: Option<PathBuf>,
    chosen_xml: Option<PathBuf>,
    rejected_candidates: Vec<(String, String)>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct ReconstructCacheMeta {
    schema_version: u32,
    source_kind: String,
    route_reason: String,
    layout: String,
    target_lang: String,
    embed: bool,
    source_fingerprint: String,
    translation_fingerprint: String,
}

fn non_empty_str<'a>(params: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = params
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s);
        }
    }
    None
}

fn is_safe_segment(s: &str, max_len: usize) -> bool {
    !s.is_empty()
        && s.len() <= max_len
        && s != "."
        && s != ".."
        && !s.contains('/')
        && !s.contains('\\')
        && !s.contains('\0')
        && !s.contains("..")
}

fn is_safe_lang(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 16
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn resolve_default_target_lang(vault: &Path) -> String {
    if let Some(spec) = FIELD_SPECS.iter().find(|s| s.key == "trans_target_lang") {
        if let Ok(cfg) = load_canonical_config(vault) {
            if let Some(v) = resolve_field_payload(&cfg.doc, spec)["value"].as_str() {
                let trimmed = v.trim();
                if !trimmed.is_empty() && is_safe_lang(trimmed) {
                    return trimmed.to_string();
                }
            }
        }
        if let Some(env_name) = spec.env_var {
            if let Ok(raw) = env::var(env_name) {
                let trimmed = raw.trim();
                if !trimmed.is_empty() && is_safe_lang(trimmed) {
                    return trimmed.to_string();
                }
            }
        }
    }
    "zh".to_string()
}

fn is_nonempty_file(path: &Path) -> bool {
    fs::metadata(path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

fn normalize_path_key(path: &Path) -> String {
    let cleaned = fs::canonicalize(path)
        .map(|p| strip_verbatim_prefix(&p))
        .unwrap_or_else(|_| strip_verbatim_prefix(path));
    let s = cleaned.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s
    }
}

fn path_to_display_string(path: &Path) -> String {
    strip_verbatim_prefix(path).to_string_lossy().into_owned()
}

fn classify_xml_or_html(path: &Path) -> Option<AttachmentKind> {
    let name = path.file_name()?.to_str()?.to_ascii_lowercase();
    if name.starts_with('.') {
        return None;
    }
    if name.ends_with(".nxml") || name.ends_with(".jats.xml") || name.ends_with(".xml") {
        Some(AttachmentKind::Xml)
    } else if name.ends_with(".html") || name.ends_with(".htm") || name.ends_with(".xhtml") {
        Some(AttachmentKind::Html)
    } else {
        None
    }
}

fn xml_sort_rank(path: &Path) -> (u8, String) {
    let lower = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let rank = if lower.ends_with(".jats.xml") {
        0
    } else if lower.ends_with(".nxml") {
        1
    } else {
        2
    };
    (rank, path_to_display_string(path))
}

fn html_sort_rank(path: &Path) -> (u8, String) {
    let lower = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let rank = if lower.ends_with(".html") {
        0
    } else if lower.ends_with(".xhtml") {
        1
    } else {
        2
    };
    (rank, path_to_display_string(path))
}

fn safe_join_rel(base: &Path, rel: &str) -> Option<PathBuf> {
    let trimmed = rel.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return None;
    }
    let mut out = base.to_path_buf();
    for comp in Path::new(&trimmed).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(out)
}

fn resolve_zotero_dir_for_vault(vault: &Path, explicit_override: Option<&str>) -> Option<PathBuf> {
    let mut configured: Option<PathBuf> = explicit_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let mut explicitly_configured = configured.is_some();

    if configured.is_none() {
        if let Ok(loaded) = load_canonical_config(vault) {
            if let Some(raw) = loaded
                .doc
                .get("zotero_data_dir")
                .or_else(|| loaded.doc.get("zotero_dir"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                configured = Some(crate::config_ops::expand_tilde(raw));
                explicitly_configured = true;
            }
        }
    }

    let located = match detect_zotero_location(vault, configured.as_deref()) {
        ZoteroLocationStatus::InsideVault { zotero_dir }
        | ZoteroLocationStatus::OutsideWithJunction {
            target_dir: zotero_dir,
            ..
        }
        | ZoteroLocationStatus::OutsideNoJunction { zotero_dir } => Some(zotero_dir),
        ZoteroLocationStatus::Missing => None,
    };
    if let Some(dir) = located.filter(|d| d.join("zotero.sqlite").is_file()) {
        return Some(dir);
    }
    if explicitly_configured {
        return None;
    }
    env_or_auto_detect_zotero_data_dir().filter(|d| d.join("zotero.sqlite").is_file())
}

fn push_candidate_if_valid(
    path: PathBuf,
    reconstruct_dir_key: &str,
    seen: &mut BTreeSet<String>,
    xml_paths: &mut Vec<PathBuf>,
    html_paths: &mut Vec<PathBuf>,
) {
    if !is_nonempty_file(&path) {
        return;
    }
    let Some(kind) = classify_xml_or_html(&path) else {
        return;
    };
    let key = normalize_path_key(&path);
    // Never treat our own generated cache output inside `<ocr_dir>/reconstruct/` as input.
    if !reconstruct_dir_key.is_empty() && key.starts_with(reconstruct_dir_key) {
        return;
    }
    if !seen.insert(key) {
        return;
    }
    match kind {
        AttachmentKind::Xml => xml_paths.push(strip_verbatim_prefix(&path)),
        AttachmentKind::Html => html_paths.push(strip_verbatim_prefix(&path)),
    }
}

fn scan_dir_for_attachments(
    dir: &Path,
    reconstruct_dir_key: &str,
    seen: &mut BTreeSet<String>,
    xml_paths: &mut Vec<PathBuf>,
    html_paths: &mut Vec<PathBuf>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() {
            push_candidate_if_valid(p, reconstruct_dir_key, seen, xml_paths, html_paths);
        }
    }
}

fn discover_zotero_sqlite_attachments(
    zotero_dir: &Path,
    lookup_keys: &[String],
    reconstruct_dir_key: &str,
    seen: &mut BTreeSet<String>,
    xml_paths: &mut Vec<PathBuf>,
    html_paths: &mut Vec<PathBuf>,
) {
    if lookup_keys.is_empty() || !zotero_dir.join("zotero.sqlite").is_file() {
        return;
    }
    let base_attach = read_zotero_base_attachment_path(Some(zotero_dir));
    let rows_res = with_zotero_sqlite_readonly(zotero_dir, |conn| {
        let mut stmt = conn
            .prepare(
                "SELECT child.key, COALESCE(ia.linkMode, 0), COALESCE(ia.contentType, ''), COALESCE(ia.path, '') \
                 FROM items parent \
                 JOIN itemAttachments ia ON ia.parentItemID = parent.itemID \
                 JOIN items child ON child.itemID = ia.itemID \
                 LEFT JOIN deletedItems dp ON dp.itemID = parent.itemID \
                 LEFT JOIN deletedItems dc ON dc.itemID = child.itemID \
                 WHERE parent.key = ?1 \
                   AND dp.itemID IS NULL \
                   AND dc.itemID IS NULL",
            )
            .map_err(|e| format!("prepare zotero attachment query: {e}"))?;

        let mut out: Vec<(String, i64, String, String)> = Vec::new();
        for key in lookup_keys {
            let iter = stmt
                .query_map([key], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                })
                .map_err(|e| format!("query zotero attachments: {e}"))?;
            for row in iter.flatten() {
                out.push(row);
            }
        }
        Ok(out)
    });

    let Ok(rows) = rows_res else {
        return;
    };

    for (att_key, link_mode, content_type, raw_path) in rows {
        let storage_dir = zotero_dir.join("storage").join(&att_key);
        let trimmed = raw_path.trim();
        let mut resolved_direct: Option<PathBuf> = None;

        if let Some(rel) = trimmed.strip_prefix("storage:") {
            resolved_direct = safe_join_rel(&storage_dir, rel);
        } else if let Some(rel) = trimmed.strip_prefix("attachments:") {
            if let Some(ref base) = base_attach {
                resolved_direct = safe_join_rel(base, rel);
            }
        } else if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_absolute() {
                resolved_direct = Some(p);
            }
        }

        let mut matched_direct = false;
        if let Some(p) = resolved_direct {
            if is_nonempty_file(&p) && classify_xml_or_html(&p).is_some() {
                push_candidate_if_valid(p, reconstruct_dir_key, seen, xml_paths, html_paths);
                matched_direct = true;
            }
        }

        // For imported attachments (linkMode 0/1) or XML/HTML MIME types where the
        // filename in SQLite was empty or renamed, inspect `<zotero_dir>/storage/<att_key>/`.
        let ct_lower = content_type.to_ascii_lowercase();
        let is_xml_or_html_ct = ct_lower.contains("xml") || ct_lower.contains("html");
        if !matched_direct
            && (link_mode == 0 || link_mode == 1 || is_xml_or_html_ct)
            && storage_dir.is_dir()
        {
            scan_dir_for_attachments(
                &storage_dir,
                reconstruct_dir_key,
                seen,
                xml_paths,
                html_paths,
            );
        }
    }
}

fn resolve_bundle_dir(ocr_dir: &Path) -> Option<PathBuf> {
    let nested = ocr_dir.join(".pfocr-bundle");
    if nested
        .join("derived")
        .join("resolved_document.json")
        .is_file()
    {
        return Some(nested);
    }
    if ocr_dir
        .join("derived")
        .join("resolved_document.json")
        .is_file()
    {
        return Some(ocr_dir.to_path_buf());
    }
    None
}

fn resolve_translation_cache(
    engine_dir: &Path,
    ocr_dir: &Path,
    bundle_dir: Option<&Path>,
    paper_key: &str,
    target_lang: &str,
) -> Option<PathBuf> {
    let cache_name = format!("trans-cache.{target_lang}.json");
    let mut candidates = vec![
        ocr_dir.join("translations").join(&cache_name),
        ocr_dir.join("derived").join(&cache_name),
        ocr_dir.join(&cache_name),
        engine_dir.join("trans").join(paper_key).join(&cache_name),
        ocr_dir.join("translations").join("translation.json"),
        ocr_dir.join("derived").join("translation.json"),
        ocr_dir.join("translation.json"),
        engine_dir
            .join("trans")
            .join(paper_key)
            .join("translation.json"),
    ];
    if let Some(bdir) = bundle_dir {
        candidates.push(bdir.join(&cache_name));
        candidates.push(bdir.join("translation.json"));
    }
    candidates.into_iter().find(|p| {
        fs::metadata(p)
            .map(|m| m.is_file() && m.len() > 2)
            .unwrap_or(false)
    })
}

fn discover_sources(
    vault: &Path,
    paper_key: &str,
    target_lang: &str,
    zotero_override: Option<&str>,
) -> DiscoveredSources {
    let engine_dir = resolve_engine_dir(vault);
    let default_ocr_dir = engine_dir.join("ocr").join(paper_key);
    let resolved_paper = resolve_paper_native(vault, paper_key).ok();

    let ocr_dir = match &resolved_paper {
        Some(rp) if !default_ocr_dir.is_dir() && rp.ocr_dir.is_dir() => rp.ocr_dir.clone(),
        _ => default_ocr_dir,
    };

    let mut zotero_keys: Vec<String> = Vec::new();
    if let Some(ref rp) = resolved_paper {
        let zk = rp.zotero_key.trim();
        if !zk.is_empty() && !zotero_keys.iter().any(|k| k == zk) {
            zotero_keys.push(zk.to_string());
        }
    }
    if !zotero_keys.iter().any(|k| k == paper_key) {
        zotero_keys.push(paper_key.to_string());
    }

    let reconstruct_dir = ocr_dir.join("reconstruct");
    let reconstruct_dir_key = {
        let mut k = normalize_path_key(&reconstruct_dir);
        if !k.ends_with('/') {
            k.push('/');
        }
        k
    };

    let bundle_dir = resolve_bundle_dir(&ocr_dir);
    let translation_cache_path = resolve_translation_cache(
        &engine_dir,
        &ocr_dir,
        bundle_dir.as_deref(),
        paper_key,
        target_lang,
    );

    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut xml_paths: Vec<PathBuf> = Vec::new();
    let mut html_paths: Vec<PathBuf> = Vec::new();

    // 1. Inspect `<ocr_dir>/meta.json` for zotero_key and explicit xml/html paths
    if let Ok(raw) = fs::read_to_string(ocr_dir.join("meta.json")) {
        if let Ok(meta) = serde_json::from_str::<Value>(&raw) {
            if let Some(zk) = meta
                .get("zotero_key")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !zotero_keys.iter().any(|k| k == zk) {
                    zotero_keys.push(zk.to_string());
                }
            }
            for field in ["xml_path", "jats_path", "pmc_xml_path", "html_path"] {
                if let Some(raw_p) = meta
                    .get(field)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let p = PathBuf::from(raw_p);
                    let abs = if p.is_absolute() { p } else { ocr_dir.join(p) };
                    push_candidate_if_valid(
                        abs,
                        &reconstruct_dir_key,
                        &mut seen,
                        &mut xml_paths,
                        &mut html_paths,
                    );
                }
            }
        }
    }

    // 2. Zotero SQLite safe read-only attachment discovery
    if let Some(zotero_dir) = resolve_zotero_dir_for_vault(vault, zotero_override) {
        discover_zotero_sqlite_attachments(
            &zotero_dir,
            &zotero_keys,
            &reconstruct_dir_key,
            &mut seen,
            &mut xml_paths,
            &mut html_paths,
        );
    }

    // 3. Local OCR source directory & paper workspace directory
    let source_dir = ocr_dir.join("source");
    if source_dir.is_dir() {
        scan_dir_for_attachments(
            &source_dir,
            &reconstruct_dir_key,
            &mut seen,
            &mut xml_paths,
            &mut html_paths,
        );
    }
    if ocr_dir.is_dir() {
        scan_dir_for_attachments(
            &ocr_dir,
            &reconstruct_dir_key,
            &mut seen,
            &mut xml_paths,
            &mut html_paths,
        );
    }
    if let Some(ref rp) = resolved_paper {
        if let Some(ref ws) = rp.ws_dir {
            if ws.is_dir() {
                scan_dir_for_attachments(
                    ws,
                    &reconstruct_dir_key,
                    &mut seen,
                    &mut xml_paths,
                    &mut html_paths,
                );
            }
        }
        // Check same-stem sibling files next to source PDF (avoids leaking unrelated papers in a shared folder)
        if let Some(ref pdf) = rp.pdf_path {
            if let (Some(parent), Some(stem)) =
                (pdf.parent(), pdf.file_stem().and_then(|s| s.to_str()))
            {
                for ext in [".jats.xml", ".nxml", ".xml", ".html", ".htm"] {
                    let sib = parent.join(format!("{stem}{ext}"));
                    push_candidate_if_valid(
                        sib,
                        &reconstruct_dir_key,
                        &mut seen,
                        &mut xml_paths,
                        &mut html_paths,
                    );
                }
            }
        }
    }

    xml_paths.sort_by_key(|p| xml_sort_rank(p));
    html_paths.sort_by_key(|p| html_sort_rank(p));

    let html_cache = reconstruct_dir.join("article.html");
    let jats_cache = reconstruct_dir.join("article.jats.xml");

    DiscoveredSources {
        bundle_dir,
        translation_cache_path,
        xml_paths,
        html_paths,
        reconstruct_dir,
        cached_html_path: is_nonempty_file(&html_cache).then_some(html_cache),
        cached_jats_path: is_nonempty_file(&jats_cache).then_some(jats_cache),
    }
}

fn to_source_candidates(discovered: &DiscoveredSources) -> SourceCandidates {
    SourceCandidates {
        xml_paths: discovered.xml_paths.clone(),
        html_paths: discovered.html_paths.clone(),
        bundle_dir: discovered.bundle_dir.clone(),
    }
}

/// Select the preferred reconstruction source in canonical fidelity priority
/// (`jats_xml > clean_html > pfocr_bundle`) via `paperforge_reconstruct::select_best_source`.
/// Noisy Zotero web snapshots / paywalls are rejected by the HTML quality gate and fall back
/// cleanly to `.pfocr-bundle`.
fn select_preferred_source(discovered: &DiscoveredSources) -> RouteSelection {
    let candidates = to_source_candidates(discovered);
    match select_best_source(&candidates) {
        Ok(decision) => {
            let chosen_xml = if decision.kind == SourceKind::JatsXml {
                Some(decision.chosen_path.clone())
            } else {
                None
            };
            let rejected_candidates = decision
                .rejected_candidates
                .into_iter()
                .map(|(p, why)| (path_to_display_string(&p), why))
                .collect();
            RouteSelection {
                preferred_source: Some(decision.kind.as_str()),
                reason: decision.reason,
                chosen_path: Some(decision.chosen_path),
                chosen_xml,
                rejected_candidates,
            }
        }
        Err(why) => RouteSelection {
            preferred_source: None,
            reason: why,
            chosen_path: None,
            chosen_xml: None,
            rejected_candidates: Vec::new(),
        },
    }
}

/// Reconstruct a canonical `DocumentIr` using the located sources via
/// `paperforge_reconstruct::reconstruct_auto` (`JatsXml > CleanHtml > PfocrBundle`).
/// Standalone JATS XML and clean academic HTML papers reconstruct directly without
/// requiring a `.pfocr-bundle`.
fn reconstruct_document_from_discovered(
    discovered: &DiscoveredSources,
    opts: &LoadOptions,
) -> Result<(DocumentIr, &'static str, String), String> {
    let candidates = to_source_candidates(discovered);
    let (doc, decision) = reconstruct_auto(&candidates, opts)?;
    Ok((doc, decision.kind.as_str(), decision.reason))
}

fn file_stat_fingerprint(path: &Path) -> String {
    match fs::metadata(path) {
        Ok(m) if m.is_file() => {
            let mtime_ns = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            format!("{}|{}|{}", normalize_path_key(path), m.len(), mtime_ns)
        }
        _ => String::new(),
    }
}

fn compute_source_fingerprint(discovered: &DiscoveredSources, route: &RouteSelection) -> String {
    let mut parts = vec![format!("tier:{}", route.preferred_source.unwrap_or("none"))];
    if let Some(ref chosen) = route.chosen_path {
        let cf = file_stat_fingerprint(chosen);
        if !cf.is_empty() {
            parts.push(cf);
        }
    }
    if route.preferred_source == Some("pfocr_bundle") {
        if let Some(ref bdir) = discovered.bundle_dir {
            parts.push(file_stat_fingerprint(
                &bdir.join("derived").join("resolved_document.json"),
            ));
            let ev = file_stat_fingerprint(&bdir.join("evidence").join("document_evidence.json"));
            if !ev.is_empty() {
                parts.push(ev);
            }
            let fig = file_stat_fingerprint(&bdir.join("derived").join("figure_inventory.json"));
            if !fig.is_empty() {
                parts.push(fig);
            }
            let tbl = file_stat_fingerprint(&bdir.join("derived").join("table_inventory.json"));
            if !tbl.is_empty() {
                parts.push(tbl);
            }
        }
    }
    if let Some(ref xml) = route.chosen_xml {
        let xf = file_stat_fingerprint(xml);
        if !xf.is_empty() && !parts.contains(&xf) {
            parts.push(xf);
        }
    }
    parts.join(";")
}

fn compute_translation_fingerprint(discovered: &DiscoveredSources, target_lang: &str) -> String {
    let Some(ref cp) = discovered.translation_cache_path else {
        return String::new();
    };
    let mut parts = vec![file_stat_fingerprint(cp)];
    if let Some(parent) = cp.parent() {
        for name in [
            format!("translation.{target_lang}.json"),
            "translation.json".to_string(),
        ] {
            let sib = parent.join(name);
            if sib != *cp {
                let sf = file_stat_fingerprint(&sib);
                if !sf.is_empty() {
                    parts.push(sf);
                }
            }
        }
    }
    parts.join(";")
}

/// Zero-LLM best-effort materializer for pre-existing `trans-cache.<lang>.json` files
/// that predate `translation.<lang>.json` persistence: invokes `paperforge-trans translate
/// --layout-only --cache-in <cache_path>` pointed at a closed loopback sink so a 100% cache hit
/// emits exact `(block_ids, source_text, target_text)` alignment in ~150ms with zero network calls.
fn maybe_materialize_translation_alignment(
    vault: &Path,
    paper_key: &str,
    target_lang: &str,
    bundle_dir: Option<&Path>,
    cache_path: Option<&Path>,
) {
    let (Some(bdir), Some(cp)) = (bundle_dir, cache_path) else {
        return;
    };
    let fname = cp.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if !fname.starts_with("trans-cache.") {
        return;
    }
    let Some(parent) = cp.parent() else {
        return;
    };
    let lang_align = parent.join(format!("translation.{target_lang}.json"));
    let cache_mtime = fs::metadata(cp).and_then(|m| m.modified()).ok();
    let align_fresh = lang_align.is_file()
        && fs::metadata(&lang_align)
            .map(|m| m.len() > 20)
            .unwrap_or(false)
        && match (
            cache_mtime,
            fs::metadata(&lang_align).and_then(|m| m.modified()).ok(),
        ) {
            (Some(cm), Some(am)) => am >= cm,
            _ => true,
        };
    if align_fresh {
        return;
    }
    let Some(bin) = crate::tool_bridges::resolve_trans_binary() else {
        return;
    };
    let Some(source_pdf) = crate::board_ops::resolve_paper_native(vault, paper_key)
        .ok()
        .and_then(|r| r.pdf_path)
        .filter(|p| p.is_file())
    else {
        return;
    };
    let Ok(raw_cache) = fs::read_to_string(cp) else {
        return;
    };
    let Ok(cache_json) = serde_json::from_str::<Value>(&raw_cache) else {
        return;
    };
    let src_lang = cache_json
        .get("source_lang")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("en");
    let raw_prov = cache_json
        .get("provider")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let (prov_cli, model_opt) = if let Some((family, model)) = raw_prov.split_once(':') {
        let fam = match family.trim().to_ascii_lowercase().as_str() {
            "ollama" => "ollama",
            "mock" => "mock",
            _ => "openai",
        };
        let m = model.trim();
        (fam, (!m.is_empty()).then_some(m.to_string()))
    } else if raw_prov.eq_ignore_ascii_case("mock") {
        ("mock", None)
    } else if raw_prov.eq_ignore_ascii_case("ollama") {
        (
            "ollama",
            cache_json
                .get("model")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
        )
    } else {
        (
            "openai",
            cache_json
                .get("model")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
        )
    };
    let nanos = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_dir = std::env::temp_dir().join(format!(
        "pf-reconstruct-align-{}-{nanos}",
        std::process::id()
    ));
    if fs::create_dir_all(&tmp_dir).is_err() {
        return;
    }
    let mut cmd = std::process::Command::new(&bin);
    cmd.arg("translate")
        .arg(&source_pdf)
        .arg("-b")
        .arg(bdir)
        .arg("-o")
        .arg(&tmp_dir)
        .arg("--layout-only")
        .arg("--no-preview")
        .arg("--cache-in")
        .arg(cp)
        .arg("--from")
        .arg(src_lang)
        .arg("--to")
        .arg(target_lang)
        .arg("--provider")
        .arg(prov_cli);
    if let Some(m) = model_opt {
        cmd.arg("--model").arg(m);
    }
    if prov_cli != "mock" {
        cmd.arg("--base-url")
            .arg("http://127.0.0.1:9/v1")
            .env("PAPERFORGE_TRANS_API_KEY", "cache-only")
            .env("OPENAI_API_KEY", "cache-only")
            .env("NO_PROXY", "127.0.0.1,localhost,::1")
            .env("no_proxy", "127.0.0.1,localhost,::1");
        for pv in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ] {
            cmd.env_remove(pv);
        }
    }
    cmd.env("PAPERFORGE_TRANS_NO_PROMPT", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    crate::tool_bridges::inject_trans_companion_env(&mut cmd, &bin);
    let ok = matches!(
        crate::tool_bridges::run_command_with_timeout(&mut cmd, std::time::Duration::from_secs(15)),
        Ok(crate::tool_bridges::BoundedCommandResult::Exited { status, .. }) if status.success()
    );
    let out_tr = tmp_dir.join("translation.json");
    if ok && out_tr.is_file() && fs::metadata(&out_tr).map(|m| m.len() > 20).unwrap_or(false) {
        if let Ok(bytes) = fs::read(&out_tr) {
            let _ = atomic_write_bytes(&lang_align, &bytes);
            let _ = atomic_write_bytes(&parent.join("translation.json"), &bytes);
        }
    }
    let _ = fs::remove_dir_all(&tmp_dir);
}

fn flatten_sections(sections: &[SectionNode], out: &mut Vec<Value>) {
    for sec in sections {
        out.push(json!({
            "id": sec.id,
            "level": sec.level,
            "title": sec.title.source,
            "title_zh": sec.title.translated,
            "page": sec.provenance.page,
        }));
        flatten_sections(&sec.subsections, out);
    }
}

fn build_outline_json(doc: &DocumentIr) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(first_abs) = doc.abstract_sections.first() {
        out.push(json!({
            "id": "abstract",
            "level": 1,
            "title": "Abstract",
            "title_zh": "摘要",
            "page": first_abs.provenance.page,
        }));
    }
    flatten_sections(&doc.sections, &mut out);
    if let Some(first_ref) = doc.references.first() {
        out.push(json!({
            "id": "references",
            "level": 1,
            "title": "References",
            "title_zh": "参考文献",
            "page": first_ref.provenance.page,
        }));
    }
    out
}

fn build_tables_json(doc: &DocumentIr) -> Vec<Value> {
    doc.tables
        .iter()
        .map(|tbl| {
            json!({
                "id": tbl.id,
                "label": tbl.label,
                "caption": tbl.caption.as_ref().map(|c| c.source.as_str()),
                "caption_zh": tbl.caption.as_ref().and_then(|c| c.translated.as_deref()),
                "page": tbl.provenance.page,
                "row_count": tbl.rows.len(),
                "col_count": tbl.col_count,
                "low_confidence": tbl.low_confidence,
            })
        })
        .collect()
}

fn build_figures_json(doc: &DocumentIr) -> Vec<Value> {
    doc.figures
        .iter()
        .map(|fig| {
            json!({
                "id": fig.id,
                "label": fig.label,
                "caption": fig.caption.as_ref().map(|c| c.source.as_str()),
                "caption_zh": fig.caption.as_ref().and_then(|c| c.translated.as_deref()),
                "image_path": fig.image_path,
                "page": fig.provenance.page,
            })
        })
        .collect()
}

/// Handle `native.reconstruct.status`:
/// `{ vault, paper_key, target_lang?: "zh", zotero_data_dir?: "..." }`.
pub fn reconstruct_status(params: &Value) -> Value {
    let Some(vault_str) = non_empty_str(params, &["vault"]) else {
        return pf_err(
            "native.reconstruct.status",
            "VALIDATION_ERROR",
            "native.reconstruct.status requires 'vault'",
            json!({}),
            &[],
        );
    };
    let paper_key = non_empty_str(params, &["paper_key", "key"]).unwrap_or("");
    if !is_safe_segment(paper_key, 160) {
        return pf_err(
            "native.reconstruct.status",
            "VALIDATION_ERROR",
            "invalid or missing 'paper_key'",
            json!({ "paper_key": paper_key }),
            &[],
        );
    }

    let vault = Path::new(vault_str);
    let default_lang = resolve_default_target_lang(vault);
    let target_lang = non_empty_str(params, &["target_lang"]).unwrap_or(&default_lang);
    if !is_safe_lang(target_lang) {
        return pf_err(
            "native.reconstruct.status",
            "VALIDATION_ERROR",
            "invalid 'target_lang'",
            json!({ "target_lang": target_lang }),
            &[],
        );
    }

    let zotero_override = non_empty_str(params, &["zotero_data_dir", "zotero_dir"]);
    let discovered = discover_sources(vault, paper_key, target_lang, zotero_override);
    let route = select_preferred_source(&discovered);

    let xml_paths: Vec<String> = discovered
        .xml_paths
        .iter()
        .map(|p| path_to_display_string(p))
        .collect();
    let html_paths: Vec<String> = discovered
        .html_paths
        .iter()
        .map(|p| path_to_display_string(p))
        .collect();

    pf_ok(
        "native.reconstruct.status",
        json!({
            "available": route.preferred_source.is_some(),
            "paper_key": paper_key,
            "preferred_source": route.preferred_source,
            "has_xml": !xml_paths.is_empty(),
            "has_html": !html_paths.is_empty(),
            "has_bundle": discovered.bundle_dir.is_some(),
            "has_translation_cache": discovered.translation_cache_path.is_some(),
            "cached_html_path": discovered.cached_html_path.as_deref().map(path_to_display_string),
            "cached_jats_path": discovered.cached_jats_path.as_deref().map(path_to_display_string),
            "xml_paths": xml_paths,
            "html_paths": html_paths,
            "rejected_candidates": route
                .rejected_candidates
                .iter()
                .map(|(path, why)| json!({ "path": path, "reason": why }))
                .collect::<Vec<_>>(),
            "reason": route.reason,
        }),
    )
}

/// Handle `native.reconstruct.render`:
/// `{ vault, paper_key, layout?: "zen"|"journal", target_lang?: "zh", force?: false, embed?: true }`.
pub fn reconstruct_render(params: &Value) -> Value {
    let Some(vault_str) = non_empty_str(params, &["vault"]) else {
        return pf_err(
            "native.reconstruct.render",
            "VALIDATION_ERROR",
            "native.reconstruct.render requires 'vault'",
            json!({}),
            &[],
        );
    };
    let paper_key = non_empty_str(params, &["paper_key", "key"]).unwrap_or("");
    if !is_safe_segment(paper_key, 160) {
        return pf_err(
            "native.reconstruct.render",
            "VALIDATION_ERROR",
            "invalid or missing 'paper_key'",
            json!({ "paper_key": paper_key }),
            &[],
        );
    }

    let vault = Path::new(vault_str);
    let default_lang = resolve_default_target_lang(vault);
    let target_lang = non_empty_str(params, &["target_lang"]).unwrap_or(&default_lang);
    if !is_safe_lang(target_lang) {
        return pf_err(
            "native.reconstruct.render",
            "VALIDATION_ERROR",
            "invalid 'target_lang'",
            json!({ "target_lang": target_lang }),
            &[],
        );
    }

    let layout_raw = non_empty_str(params, &["layout"]).unwrap_or("zen");
    let layout = match HtmlLayout::parse(layout_raw) {
        Ok(l) => l,
        Err(msg) => {
            return pf_err(
                "native.reconstruct.render",
                "VALIDATION_ERROR",
                &msg,
                json!({ "layout": layout_raw }),
                &[],
            );
        }
    };

    let force = params
        .get("force")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let embed = params.get("embed").and_then(Value::as_bool).unwrap_or(true);
    let zotero_override = non_empty_str(params, &["zotero_data_dir", "zotero_dir"]);

    let discovered = discover_sources(vault, paper_key, target_lang, zotero_override);
    let route = select_preferred_source(&discovered);
    maybe_materialize_translation_alignment(
        vault,
        paper_key,
        target_lang,
        discovered.bundle_dir.as_deref(),
        discovered.translation_cache_path.as_deref(),
    );
    let source_fp = compute_source_fingerprint(&discovered, &route);
    let trans_fp = compute_translation_fingerprint(&discovered, target_lang);

    let html_path = discovered.reconstruct_dir.join("article.html");
    let jats_path = discovered.reconstruct_dir.join("article.jats.xml");
    let ir_path = discovered.reconstruct_dir.join("document.ir.json");
    let meta_path = discovered.reconstruct_dir.join("cache.meta.json");
    let assets_base_dir = match route.preferred_source {
        Some("jats_xml") | Some("clean_html") => route
            .chosen_path
            .as_deref()
            .and_then(Path::parent)
            .map(path_to_display_string)
            .or_else(|| discovered.bundle_dir.as_deref().map(path_to_display_string)),
        _ => discovered.bundle_dir.as_deref().map(path_to_display_string),
    };

    // Fast cache hit path when `!force` and fingerprints + options match.
    if !force
        && is_nonempty_file(&html_path)
        && is_nonempty_file(&jats_path)
        && is_nonempty_file(&ir_path)
        && is_nonempty_file(&meta_path)
    {
        if let Ok(meta_bytes) = fs::read(&meta_path) {
            if let Ok(meta) = serde_json::from_slice::<ReconstructCacheMeta>(&meta_bytes) {
                if meta.schema_version == RECONSTRUCT_CACHE_SCHEMA_VERSION
                    && meta.layout == layout.as_str()
                    && meta.target_lang == target_lang
                    && meta.embed == embed
                    && meta.source_fingerprint == source_fp
                    && meta.translation_fingerprint == trans_fp
                {
                    if let (Ok(html), Ok(ir_bytes)) =
                        (fs::read_to_string(&html_path), fs::read(&ir_path))
                    {
                        if let Ok(doc) = serde_json::from_slice::<DocumentIr>(&ir_bytes) {
                            return pf_ok(
                                "native.reconstruct.render",
                                json!({
                                    "paper_key": paper_key,
                                    "source_kind": meta.source_kind,
                                    "route_reason": meta.route_reason,
                                    "cached": true,
                                    "layout": layout.as_str(),
                                    "target_lang": target_lang,
                                    "embed": embed,
                                    "html": html,
                                    "html_path": path_to_display_string(&html_path),
                                    "jats_path": path_to_display_string(&jats_path),
                                    "ir_path": path_to_display_string(&ir_path),
                                    "assets_base_dir": assets_base_dir,
                                    "has_translation": doc.stats.translated_nodes > 0,
                                    "outline": build_outline_json(&doc),
                                    "tables": build_tables_json(&doc),
                                    "figures": build_figures_json(&doc),
                                    "stats": serde_json::to_value(&doc.stats).unwrap_or_else(|_| json!({})),
                                }),
                            );
                        }
                    }
                }
            }
        }
    }

    let opts = LoadOptions {
        cache_path: discovered.translation_cache_path.clone(),
        pmc_xml_path: route.chosen_xml.clone(),
        target_lang: Some(target_lang.to_string()),
        layout,
        embed_obsidian: embed,
    };

    let (doc, source_kind, route_reason) =
        match reconstruct_document_from_discovered(&discovered, &opts) {
            Ok(res) => res,
            Err(msg) => {
                return pf_err(
                    "native.reconstruct.render",
                    "RECONSTRUCT_FAILED",
                    &msg,
                    json!({
                        "paper_key": paper_key,
                        "preferred_source": route.preferred_source,
                        "has_bundle": discovered.bundle_dir.is_some(),
                    }),
                    &["Run OCR to generate a .pfocr-bundle or attach a valid JATS XML source."],
                );
            }
        };

    let html = emit_html_with_options(&doc, layout, embed);
    let jats_xml = emit_jats_xml(&doc);
    let ir_json = match serde_json::to_vec_pretty(&doc) {
        Ok(b) => b,
        Err(e) => {
            return pf_err(
                "native.reconstruct.render",
                "RECONSTRUCT_SERIALIZE_FAILED",
                &format!("failed to serialize document IR: {e}"),
                json!({ "paper_key": paper_key }),
                &[],
            );
        }
    };

    let cache_meta = ReconstructCacheMeta {
        schema_version: RECONSTRUCT_CACHE_SCHEMA_VERSION,
        source_kind: source_kind.to_string(),
        route_reason: route_reason.clone(),
        layout: layout.as_str().to_string(),
        target_lang: target_lang.to_string(),
        embed,
        source_fingerprint: source_fp,
        translation_fingerprint: trans_fp,
    };
    let meta_bytes = serde_json::to_vec_pretty(&cache_meta).unwrap_or_default();

    for (path, bytes, label) in [
        (&html_path, html.as_bytes(), "article.html"),
        (&jats_path, jats_xml.as_bytes(), "article.jats.xml"),
        (&ir_path, ir_json.as_slice(), "document.ir.json"),
        (&meta_path, meta_bytes.as_slice(), "cache.meta.json"),
    ] {
        if let Err(e) = atomic_write_bytes(path, bytes) {
            return pf_err(
                "native.reconstruct.render",
                "RECONSTRUCT_WRITE_FAILED",
                &format!("failed to atomically write {label}: {e}"),
                json!({
                    "paper_key": paper_key,
                    "path": path_to_display_string(path),
                }),
                &["Verify vault write permissions and available disk space."],
            );
        }
    }

    pf_ok(
        "native.reconstruct.render",
        json!({
            "paper_key": paper_key,
            "source_kind": source_kind,
            "route_reason": route_reason,
            "cached": false,
            "layout": layout.as_str(),
            "target_lang": target_lang,
            "embed": embed,
            "html": html,
            "html_path": path_to_display_string(&html_path),
            "jats_path": path_to_display_string(&jats_path),
            "ir_path": path_to_display_string(&ir_path),
            "assets_base_dir": assets_base_dir,
            "has_translation": doc.stats.translated_nodes > 0,
            "outline": build_outline_json(&doc),
            "tables": build_tables_json(&doc),
            "figures": build_figures_json(&doc),
            "stats": serde_json::to_value(&doc.stats).unwrap_or_else(|_| json!({})),
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_vault(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf_reconstruct_ops_{tag}_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp vault");
        dir
    }

    fn seed_synthetic_bundle(vault: &Path, paper_key: &str, with_translation: bool) -> PathBuf {
        let ocr_dir = vault.join(".paperforge").join("ocr").join(paper_key);
        let bundle = ocr_dir.join(".pfocr-bundle");
        fs::create_dir_all(bundle.join("derived")).expect("create derived");
        fs::create_dir_all(bundle.join("evidence")).expect("create evidence");

        let resolved = json!({
            "doc_id": paper_key,
            "blocks": [
                {
                    "block_id": "1",
                    "page": 1,
                    "role": "paper_title",
                    "text": "MRI-based Risk Scoring System for Early Recurrence",
                    "bbox": {"space": "pdf_user", "x0": 54.0, "y0": 80.0, "x1": 540.0, "y1": 115.0},
                    "reading_order": 1,
                    "font_size": 18.0
                },
                {
                    "block_id": "2",
                    "page": 1,
                    "role": "abstract_body",
                    "text": "Purpose: To evaluate MRI risk scores for early recurrence.",
                    "bbox": {"space": "pdf_user", "x0": 60.0, "y0": 180.0, "x1": 540.0, "y1": 210.0},
                    "reading_order": 2,
                    "font_size": 9.0
                },
                {
                    "block_id": "3",
                    "page": 1,
                    "role": "section_heading",
                    "text": "Results",
                    "bbox": {"space": "pdf_user", "x0": 54.0, "y0": 240.0, "x1": 200.0, "y1": 255.0},
                    "reading_order": 3,
                    "heading_level": 1,
                    "font_size": 11.0
                },
                {
                    "block_id": "4",
                    "page": 1,
                    "role": "table_caption",
                    "text": "Table 1: Cox Regression Analysis",
                    "bbox": {"space": "pdf_user", "x0": 60.0, "y0": 265.0, "x1": 450.0, "y1": 276.0},
                    "reading_order": 4
                },
                {
                    "block_id": "5",
                    "page": 1,
                    "role": "table_asset",
                    "text": "Variable HR P Value",
                    "bbox": {"space": "pdf_user", "x0": 60.0, "y0": 280.0, "x1": 540.0, "y1": 380.0},
                    "reading_order": 5
                }
            ]
        });
        fs::write(
            bundle.join("derived").join("resolved_document.json"),
            serde_json::to_string_pretty(&resolved).unwrap(),
        )
        .expect("write resolved_document.json");

        let evidence = json!({
            "pages": [{
                "page": 1,
                "page_width_pt": 595.0,
                "page_height_pt": 790.0,
                "spans_by_block": {
                    "5": [
                        {"text": "Variable", "size": 9.0, "is_bold": true, "bbox": {"x0": 60.5, "y0": 285.0, "x1": 100.0, "y1": 293.0}},
                        {"text": "HR", "size": 9.0, "is_bold": true, "bbox": {"x0": 211.5, "y0": 285.0, "x1": 228.0, "y1": 293.0}},
                        {"text": "P Value", "size": 9.0, "is_bold": true, "bbox": {"x0": 300.5, "y0": 285.0, "x1": 335.0, "y1": 293.0}},
                        {"text": "Age", "size": 9.0, "is_bold": false, "bbox": {"x0": 71.5, "y0": 314.0, "x1": 84.8, "y1": 322.0}},
                        {"text": "1.03 (1.00, 1.07)", "size": 9.0, "is_bold": false, "bbox": {"x0": 211.5, "y0": 314.0, "x1": 269.6, "y1": 322.0}},
                        {"text": ".07", "size": 9.0, "is_bold": false, "bbox": {"x0": 300.5, "y0": 314.0, "x1": 315.0, "y1": 322.0}}
                    ]
                }
            }]
        });
        fs::write(
            bundle.join("evidence").join("document_evidence.json"),
            serde_json::to_string_pretty(&evidence).unwrap(),
        )
        .expect("write document_evidence.json");

        if with_translation {
            let trans_dir = ocr_dir.join("translations");
            fs::create_dir_all(&trans_dir).expect("create translations dir");
            let cache = json!({
                "target_lang": "zh",
                "entries": {
                    "k1": {
                        "source": "MRI-based Risk Scoring System for Early Recurrence",
                        "target": "基于 MRI 的早期复发风险评分系统"
                    },
                    "k2": {"source": "Results", "target": "结果"},
                    "k3": {"source": "Age", "target": "年龄"}
                }
            });
            fs::write(
                trans_dir.join("trans-cache.zh.json"),
                serde_json::to_string_pretty(&cache).unwrap(),
            )
            .expect("write trans-cache.zh.json");
        }

        ocr_dir
    }

    #[test]
    fn reconstruct_status_and_render_synthetic_bundle_with_cache_hit() {
        let vault = make_temp_vault("bundle_e2e");
        // Pin an empty zotero_data_dir so host Zotero DB is never touched during test.
        let cfg = json!({
            "schema_version": 2,
            "zotero_data_dir": vault.join("no_zotero").to_string_lossy(),
            "vault_config": {
                "system_dir": ".paperforge",
                "literature_dir": "Papers",
                "bases_dir": "Bases",
                "control_dir": "Control",
                "skill_dir": ".agents/skills"
            }
        });
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&cfg).unwrap(),
        )
        .unwrap();

        seed_synthetic_bundle(&vault, "SYN001", true);

        // 1. Pre-render status
        let st_before = reconstruct_status(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "SYN001"
        }));
        assert_eq!(st_before["ok"], true, "st_before={st_before}");
        assert_eq!(st_before["command"], "native.reconstruct.status");
        assert_eq!(st_before["data"]["available"], true);
        assert_eq!(st_before["data"]["paper_key"], "SYN001");
        assert_eq!(st_before["data"]["preferred_source"], "pfocr_bundle");
        assert_eq!(st_before["data"]["has_bundle"], true);
        assert_eq!(st_before["data"]["has_xml"], false);
        assert_eq!(st_before["data"]["has_html"], false);
        assert_eq!(st_before["data"]["has_translation_cache"], true);
        assert!(st_before["data"]["cached_html_path"].is_null());
        assert!(st_before["data"]["cached_jats_path"].is_null());

        // 2. First render (cold cache -> writes article.html, article.jats.xml, document.ir.json)
        let first = reconstruct_render(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "SYN001",
            "layout": "zen",
            "target_lang": "zh",
            "embed": true
        }));
        assert_eq!(first["ok"], true, "first={first}");
        assert_eq!(first["command"], "native.reconstruct.render");
        let d1 = &first["data"];
        assert_eq!(d1["paper_key"], "SYN001");
        assert_eq!(d1["source_kind"], "pfocr_bundle");
        assert_eq!(d1["cached"], false);
        assert_eq!(d1["has_translation"], true);

        let html = d1["html"].as_str().expect("html string");
        assert!(html.contains("data-embed=\"obsidian\""));
        assert!(html.contains("pf:set-layout"));
        assert!(html.contains("基于 MRI 的早期复发风险评分系统"));
        assert!(html.contains("1.03 (1.00, 1.07)"));

        let html_path = PathBuf::from(d1["html_path"].as_str().expect("html_path"));
        let jats_path = PathBuf::from(d1["jats_path"].as_str().expect("jats_path"));
        let ir_path = PathBuf::from(d1["ir_path"].as_str().expect("ir_path"));
        assert!(html_path.is_file());
        assert!(jats_path.is_file());
        assert!(ir_path.is_file());

        let jats_text = fs::read_to_string(&jats_path).expect("read jats");
        assert!(jats_text.contains("<trans-title>基于 MRI 的早期复发风险评分系统</trans-title>"));

        let outline = d1["outline"].as_array().expect("outline array");
        assert!(outline.iter().any(|o| o["id"] == "abstract"));
        assert!(outline.iter().any(|o| o["title"] == "Results"));

        let tables = d1["tables"].as_array().expect("tables array");
        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0]["col_count"], 3);

        assert_eq!(d1["stats"]["table_count"], 1);
        assert!(d1["stats"]["translated_nodes"].as_u64().unwrap_or(0) >= 2);

        // 3. Post-render status reports cached paths (and does NOT treat reconstruct/ as input xml/html!)
        let st_after = reconstruct_status(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "SYN001"
        }));
        assert_eq!(st_after["data"]["has_xml"], false);
        assert_eq!(st_after["data"]["has_html"], false);
        assert!(st_after["data"]["cached_html_path"].is_string());
        assert!(st_after["data"]["cached_jats_path"].is_string());

        // 4. Second render hits cache immediately (`cached == true`)
        let second = reconstruct_render(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "SYN001",
            "layout": "zen",
            "target_lang": "zh",
            "embed": true
        }));
        assert_eq!(second["ok"], true, "second={second}");
        assert_eq!(second["data"]["cached"], true);
        assert_eq!(second["data"]["html"], d1["html"]);
        assert_eq!(second["data"]["tables"], d1["tables"]);
        assert_eq!(second["data"]["outline"], d1["outline"]);

        // 5. Changing layout or setting `force: true` bypasses cache
        let journal = reconstruct_render(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "SYN001",
            "layout": "journal",
            "target_lang": "zh",
            "embed": false
        }));
        assert_eq!(journal["ok"], true, "journal={journal}");
        assert_eq!(journal["data"]["cached"], false);
        assert!(journal["data"]["html"]
            .as_str()
            .unwrap()
            .contains("data-layout=\"journal\""));
        let html_tag_line = journal["data"]["html"]
            .as_str()
            .unwrap()
            .lines()
            .find(|l| l.starts_with("<html"))
            .unwrap_or("");
        assert!(!html_tag_line.contains("data-embed=\"obsidian\""));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn discovers_zotero_xml_and_html_attachments_read_only() {
        let vault = make_temp_vault("zotero_attachments");
        let zot_dir = vault.join(".paperforge").join("Zotero");
        let att_xml_dir = zot_dir.join("storage").join("ATTXML01");
        let att_html_dir = zot_dir.join("storage").join("ATTHTM01");
        fs::create_dir_all(&att_xml_dir).unwrap();
        fs::create_dir_all(&att_html_dir).unwrap();

        let xml_file = att_xml_dir.join("article.nxml");
        fs::write(
            &xml_file,
            "<article><front><article-meta><title-group><article-title>Sample JATS</article-title></title-group></article-meta></front><body><p>Hello</p></body></article>",
        )
        .unwrap();
        let html_file = att_html_dir.join("paper.html");
        fs::write(
            &html_file,
            "<html><body><article><h1>Sample</h1><p>Body</p></article></body></html>",
        )
        .unwrap();

        let conn = Connection::open(zot_dir.join("zotero.sqlite")).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE items (itemID INTEGER PRIMARY KEY, key TEXT NOT NULL);
             CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
             CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
             INSERT INTO items VALUES (1, 'ZOTKEY01'), (2, 'ATTXML01'), (3, 'ATTHTM01');
             INSERT INTO itemAttachments VALUES (2, 1, 0, 'application/xml', 'storage:article.nxml');
             INSERT INTO itemAttachments VALUES (3, 1, 0, 'text/html', 'storage:paper.html');",
        )
        .unwrap();
        drop(conn);

        let st = reconstruct_status(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "ZOTKEY01",
            "zotero_data_dir": zot_dir.to_string_lossy()
        }));
        assert_eq!(st["ok"], true, "st={st}");
        assert_eq!(st["data"]["available"], true);
        assert_eq!(st["data"]["preferred_source"], "jats_xml");
        assert_eq!(st["data"]["has_xml"], true);
        assert_eq!(st["data"]["has_html"], true);
        assert_eq!(st["data"]["has_bundle"], false);
        assert_eq!(st["data"]["xml_paths"].as_array().unwrap().len(), 1);
        assert_eq!(st["data"]["html_paths"].as_array().unwrap().len(), 1);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn rejects_path_traversal_and_invalid_layout() {
        let vault = make_temp_vault("validation");
        let bad_key = reconstruct_status(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "../escape"
        }));
        assert_eq!(bad_key["ok"], false);
        assert_eq!(bad_key["error"]["code"], "VALIDATION_ERROR");

        let bad_layout = reconstruct_render(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "KEY001",
            "layout": "magazine"
        }));
        assert_eq!(bad_layout["ok"], false);
        assert_eq!(bad_layout["error"]["code"], "VALIDATION_ERROR");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn reconstruct_standalone_jats_xml_without_ocr_bundle() {
        let vault = make_temp_vault("standalone_jats");
        let zot_dir = vault.join(".paperforge").join("Zotero");
        let att_xml_dir = zot_dir.join("storage").join("JATS0001");
        fs::create_dir_all(&att_xml_dir).unwrap();

        let jats_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<article article-type="research-article">
  <front>
    <journal-meta><journal-title-group><journal-title>Radiology</journal-title></journal-title-group></journal-meta>
    <article-meta>
      <article-id pub-id-type="doi">10.1148/radiol.20260001</article-id>
      <title-group><article-title>Native JATS Reconstruction Test Study</article-title></title-group>
      <contrib-group>
        <contrib contrib-type="author"><name><surname>Lin</surname><given-names>Wei</given-names></name></contrib>
      </contrib-group>
      <pub-date pub-type="epub"><year>2026</year></pub-date>
      <abstract>
        <sec><title>Purpose</title><p>To verify native JATS XML reconstruction without OCR.</p></sec>
      </abstract>
    </article-meta>
  </front>
  <body>
    <sec id="s1">
      <title>Methods</title>
      <p>Patients underwent standardized multiparametric MRI scanning across three centers.</p>
      <table-wrap id="t1">
        <label>Table 1</label>
        <caption><p>Cohort Demographics</p></caption>
        <table>
          <thead><tr><th>Group</th><th>N</th><th>Age</th></tr></thead>
          <tbody><tr><td>Training</td><td>204</td><td>59.0</td></tr></tbody>
        </table>
      </table-wrap>
    </sec>
  </body>
</article>"#;
        fs::write(att_xml_dir.join("article.nxml"), jats_xml).unwrap();

        let conn = Connection::open(zot_dir.join("zotero.sqlite")).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE items (itemID INTEGER PRIMARY KEY, key TEXT NOT NULL);
             CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
             CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
             INSERT INTO items VALUES (1, 'XMLONLY1'), (2, 'JATS0001');
             INSERT INTO itemAttachments VALUES (2, 1, 0, 'application/xml', 'storage:article.nxml');",
        )
        .unwrap();
        drop(conn);

        let st = reconstruct_status(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "XMLONLY1",
            "zotero_data_dir": zot_dir.to_string_lossy()
        }));
        assert_eq!(st["ok"], true, "st={st}");
        assert_eq!(st["data"]["available"], true);
        assert_eq!(st["data"]["preferred_source"], "jats_xml");
        assert_eq!(st["data"]["has_bundle"], false);

        let rendered = reconstruct_render(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "XMLONLY1",
            "layout": "zen",
            "embed": true,
            "zotero_data_dir": zot_dir.to_string_lossy()
        }));
        assert_eq!(rendered["ok"], true, "rendered={rendered}");
        assert_eq!(rendered["data"]["source_kind"], "jats_xml");
        assert_eq!(rendered["data"]["cached"], false);
        let html = rendered["data"]["html"].as_str().unwrap();
        assert!(html.contains("data-embed=\"obsidian\""));
        assert!(html.contains("Native JATS Reconstruction Test Study"));
        assert!(html.contains("Cohort Demographics"));
        assert_eq!(rendered["data"]["tables"].as_array().unwrap().len(), 1);

        // Second call must hit cache cleanly
        let hit = reconstruct_render(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "XMLONLY1",
            "layout": "zen",
            "embed": true,
            "zotero_data_dir": zot_dir.to_string_lossy()
        }));
        assert_eq!(hit["ok"], true);
        assert_eq!(hit["data"]["cached"], true);
        assert_eq!(hit["data"]["source_kind"], "jats_xml");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn reconstruct_rejects_noisy_zotero_snapshot_and_falls_back_to_ocr_bundle() {
        let vault = make_temp_vault("snapshot_fallback");
        let zot_dir = vault.join(".paperforge").join("Zotero");
        let att_html_dir = zot_dir.join("storage").join("SNAP0001");
        fs::create_dir_all(&att_html_dir).unwrap();

        let noisy_snapshot = r#"<!DOCTYPE html>
<html><head><title>Sign in - Publisher</title></head>
<body>
  <nav><a href="/home">Home</a><a href="/login">Sign in</a><a href="/subscribe">Subscribe</a></nav>
  <div class="cookie-banner">We use cookies to improve your experience. Accept all cookies.</div>
  <main><h1>Access through your institution</h1><p>Purchase PDF or sign in to view full text.</p></main>
</body></html>"#;
        fs::write(att_html_dir.join("snapshot.html"), noisy_snapshot).unwrap();

        let conn = Connection::open(zot_dir.join("zotero.sqlite")).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE items (itemID INTEGER PRIMARY KEY, key TEXT NOT NULL);
             CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
             CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
             INSERT INTO items VALUES (1, 'SNAPFALL'), (2, 'SNAP0001');
             INSERT INTO itemAttachments VALUES (2, 1, 0, 'text/html', 'storage:snapshot.html');",
        )
        .unwrap();
        drop(conn);

        seed_synthetic_bundle(&vault, "SNAPFALL", true);

        let st = reconstruct_status(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "SNAPFALL",
            "zotero_data_dir": zot_dir.to_string_lossy()
        }));
        assert_eq!(st["ok"], true, "st={st}");
        assert_eq!(st["data"]["available"], true);
        assert_eq!(st["data"]["preferred_source"], "pfocr_bundle");
        assert_eq!(st["data"]["has_html"], true);
        assert_eq!(st["data"]["has_bundle"], true);
        assert!(
            !st["data"]["rejected_candidates"]
                .as_array()
                .unwrap()
                .is_empty(),
            "noisy snapshot must be listed in rejected_candidates: {st}"
        );

        let rendered = reconstruct_render(&json!({
            "vault": vault.to_string_lossy(),
            "paper_key": "SNAPFALL",
            "layout": "zen",
            "embed": true,
            "zotero_data_dir": zot_dir.to_string_lossy()
        }));
        assert_eq!(rendered["ok"], true, "rendered={rendered}");
        assert_eq!(rendered["data"]["source_kind"], "pfocr_bundle");
        assert!(rendered["data"]["html"]
            .as_str()
            .unwrap()
            .contains("基于 MRI 的早期复发风险评分系统"));

        let _ = fs::remove_dir_all(&vault);
    }
}
