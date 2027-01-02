//! Unified OCR bundle artifact resolver supporting BOTH canonical
//! `paperforge-ocr-rs` v2 bundles (`bundle.manifest.json`, `exports/`, `derived/`,
//! `raw/raw_document.json`, root `result-hash.txt`) AND legacy Python layouts
//! (`meta.json`, `render/`, `structure/`, `index/`, `json/result.json`, root files).

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

/// Unified metadata parsed from `meta.json` and/or `bundle.manifest.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OcrManifestMeta {
    pub status: String,
    pub pdf_fingerprint: String,
    pub pipeline_version: String,
    pub engine_version: String,
    pub result_hash: String,
    pub provider: String,
    pub page_count: i64,
    pub derived_stale: bool,
    pub corrupt: bool,
    pub source: &'static str,
}

fn bundle_search_roots(ocr_dir: &Path) -> [PathBuf; 2] {
    [ocr_dir.to_path_buf(), ocr_dir.join(".pfocr-bundle")]
}

fn first_existing(ocr_dir: &Path, candidates: &[&str]) -> Option<PathBuf> {
    for root in bundle_search_roots(ocr_dir) {
        if !root.is_dir() {
            continue;
        }
        for rel in candidates {
            let p = root.join(rel);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// Resolve the derived/structure directory across both `<ocr_dir>/` and `<ocr_dir>/.pfocr-bundle/`:
/// `derived/` -> `structure/` -> `.pfocr-bundle/derived/` -> `.pfocr-bundle/structure/`.
pub fn resolve_derived_dir(ocr_dir: &Path) -> Option<PathBuf> {
    for root in bundle_search_roots(ocr_dir) {
        if !root.is_dir() {
            continue;
        }
        for rel in ["derived", "structure"] {
            let p = root.join(rel);
            if p.is_dir() {
                return Some(p);
            }
        }
    }
    None
}

/// Resolve rendered Markdown fulltext:
/// `exports/fulltext.md` -> `render/fulltext.md` -> `fulltext.md`
/// (probing both `<ocr_dir>/` and `<ocr_dir>/.pfocr-bundle/`).
pub fn resolve_fulltext_md(ocr_dir: &Path) -> Option<PathBuf> {
    first_existing(
        ocr_dir,
        &["exports/fulltext.md", "render/fulltext.md", "fulltext.md"],
    )
}

/// Return `true` if any recognized fulltext Markdown path exists and is non-empty
/// under `<ocr_dir>/` or `<ocr_dir>/.pfocr-bundle/`.
pub fn has_nonempty_fulltext(ocr_dir: &Path) -> bool {
    for root in bundle_search_roots(ocr_dir) {
        if !root.is_dir() {
            continue;
        }
        for rel in ["exports/fulltext.md", "render/fulltext.md", "fulltext.md"] {
            if fs::metadata(root.join(rel))
                .map(|m| m.is_file() && m.len() > 0)
                .unwrap_or(false)
            {
                return true;
            }
        }
    }
    false
}

/// Resolve structure tree JSON:
/// `exports/structure-tree.json` -> `index/structure-tree.json` -> `structure-tree.json`
/// (probing both `<ocr_dir>/` and `<ocr_dir>/.pfocr-bundle/`).
pub fn resolve_structure_tree(ocr_dir: &Path) -> Option<PathBuf> {
    first_existing(
        ocr_dir,
        &[
            "exports/structure-tree.json",
            "index/structure-tree.json",
            "structure-tree.json",
        ],
    )
}

/// Resolve structured blocks JSONL:
/// `derived/blocks.structured.jsonl` -> `structure/blocks.structured.jsonl` -> `blocks.structured.jsonl`
/// (probing both `<ocr_dir>/` and `<ocr_dir>/.pfocr-bundle/`).
pub fn resolve_structured_blocks(ocr_dir: &Path) -> Option<PathBuf> {
    first_existing(
        ocr_dir,
        &[
            "derived/blocks.structured.jsonl",
            "structure/blocks.structured.jsonl",
            "blocks.structured.jsonl",
        ],
    )
}

/// Resolve the directory containing a `paperforge-trans`-readable OCR bundle:
/// 1. `<ocr_dir>/.pfocr-bundle` when `<ocr_dir>/.pfocr-bundle/bundle.manifest.json` is a file
/// 2. `<ocr_dir>` when `<ocr_dir>/bundle.manifest.json` is a file
/// 3. `<ocr_dir>/.pfocr-bundle` or `<ocr_dir>` fallback when structured blocks JSONL exists (`resolve_structured_blocks`)
/// 4. `None` otherwise
pub fn resolve_trans_bundle_dir(ocr_dir: &Path) -> Option<PathBuf> {
    let nested = ocr_dir.join(".pfocr-bundle");
    if nested.join("bundle.manifest.json").is_file() {
        return Some(nested);
    }
    if ocr_dir.join("bundle.manifest.json").is_file() {
        return Some(ocr_dir.to_path_buf());
    }
    if let Some(blocks_path) = resolve_structured_blocks(ocr_dir) {
        if blocks_path.starts_with(&nested) {
            return Some(nested);
        }
        return Some(ocr_dir.to_path_buf());
    }
    None
}

/// True only when `dir` satisfies `paperforge-trans`'s strict `bundle_is_ready()` contract
/// (`derived/resolved_document.json` AND `bundle.manifest.json` both present).
pub fn is_trans_ready_bundle_dir(dir: &Path) -> bool {
    dir.join("derived").join("resolved_document.json").is_file()
        && dir.join("bundle.manifest.json").is_file()
}

/// Resolve a `paperforge-trans`-ready OCR bundle directory (`derived/resolved_document.json` +
/// `bundle.manifest.json`). Never returns a legacy `structure/blocks.structured.jsonl`-only dir
/// that would cause `paperforge-trans` to reject the bundle and invoke `paperforge-ocr` anew.
pub fn resolve_trans_ready_bundle_dir(ocr_dir: &Path) -> Option<PathBuf> {
    let nested = ocr_dir.join(".pfocr-bundle");
    if is_trans_ready_bundle_dir(&nested) {
        return Some(nested);
    }
    if is_trans_ready_bundle_dir(ocr_dir) {
        return Some(ocr_dir.to_path_buf());
    }
    None
}

/// Resolve figure inventory JSON:
/// `derived/figure_inventory.json` -> `structure/figure_inventory.json` -> `figure_inventory.json`
/// (probing both `<ocr_dir>/` and `<ocr_dir>/.pfocr-bundle/`).
pub fn resolve_figure_inventory(ocr_dir: &Path) -> Option<PathBuf> {
    first_existing(
        ocr_dir,
        &[
            "derived/figure_inventory.json",
            "structure/figure_inventory.json",
            "figure_inventory.json",
        ],
    )
}

/// Resolve table inventory JSON:
/// `derived/table_inventory.json` -> `structure/table_inventory.json` -> `table_inventory.json`
/// (probing both `<ocr_dir>/` and `<ocr_dir>/.pfocr-bundle/`).
pub fn resolve_table_inventory(ocr_dir: &Path) -> Option<PathBuf> {
    first_existing(
        ocr_dir,
        &[
            "derived/table_inventory.json",
            "structure/table_inventory.json",
            "table_inventory.json",
        ],
    )
}

/// Resolve published result hash file:
/// `result-hash.txt` -> `index/result-hash.txt`
/// (probing both `<ocr_dir>/` and `<ocr_dir>/.pfocr-bundle/`).
pub fn resolve_result_hash(ocr_dir: &Path) -> Option<PathBuf> {
    first_existing(ocr_dir, &["result-hash.txt", "index/result-hash.txt"])
}

/// Return `true` if a publisher commit marker (`result-hash.pending`) exists
/// at either v2 bundle root or legacy `index/` (under `<ocr_dir>/` or `<ocr_dir>/.pfocr-bundle/`).
pub fn is_result_hash_pending(ocr_dir: &Path) -> bool {
    for root in bundle_search_roots(ocr_dir) {
        if root.join("result-hash.pending").exists()
            || root.join("index").join("result-hash.pending").exists()
        {
            return true;
        }
    }
    false
}

/// Resolve tier-0 raw truth artifact:
/// `raw/raw_document.json` -> `json/result.json` -> `blocks.raw.jsonl`
/// (probing both `<ocr_dir>/` and `<ocr_dir>/.pfocr-bundle/`).
pub fn resolve_raw_truth(ocr_dir: &Path) -> Option<PathBuf> {
    first_existing(
        ocr_dir,
        &[
            "raw/raw_document.json",
            "json/result.json",
            "blocks.raw.jsonl",
        ],
    )
}

/// Generic OCR artifact resolver delegating known names to typed resolvers,
/// otherwise searching `derived/` -> `structure/` -> root
/// (probing both `<ocr_dir>/` and `<ocr_dir>/.pfocr-bundle/`).
pub fn resolve_ocr_artifact(ocr_dir: &Path, filename: &str) -> Option<PathBuf> {
    match filename {
        "fulltext.md" => resolve_fulltext_md(ocr_dir),
        "structure-tree.json" => resolve_structure_tree(ocr_dir),
        "blocks.structured.jsonl" => resolve_structured_blocks(ocr_dir),
        "figure_inventory.json" => resolve_figure_inventory(ocr_dir),
        "table_inventory.json" => resolve_table_inventory(ocr_dir),
        "result-hash.txt" => resolve_result_hash(ocr_dir),
        _ => first_existing(
            ocr_dir,
            &[
                &format!("derived/{filename}"),
                &format!("structure/{filename}"),
                &format!("exports/{filename}"),
                &format!("raw/{filename}"),
                filename,
            ],
        ),
    }
}

fn read_json_object(path: &Path) -> Option<Result<serde_json::Map<String, Value>, ()>> {
    match fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Object(map)) => Some(Ok(map)),
            _ => Some(Err(())),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => Some(Err(())),
    }
}

fn non_empty_str_field(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(s) = obj
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    None
}

fn extract_pdf_fingerprint(obj: &serde_json::Map<String, Value>) -> Option<String> {
    if let Some(fp) = obj
        .get("raw_version")
        .and_then(Value::as_object)
        .and_then(|rv| non_empty_str_field(rv, &["pdf_fingerprint"]))
    {
        return Some(fp);
    }
    non_empty_str_field(obj, &["pdf_fingerprint"])
}

/// Read and unify OCR bundle manifest metadata from explicit `meta.json` and/or
/// `bundle.manifest.json` paths without re-probing absent siblings.
pub(crate) fn read_ocr_manifest_from_paths(
    meta_path: Option<&Path>,
    manifest_path: Option<&Path>,
) -> Option<OcrManifestMeta> {
    let meta_res = meta_path.and_then(read_json_object);
    let manifest_res = manifest_path.and_then(read_json_object);

    let (meta_obj, meta_corrupt) = match meta_res {
        Some(Ok(m)) => (Some(m), false),
        Some(Err(())) => (None, true),
        None => (None, false),
    };
    let (manifest_obj, manifest_corrupt) = match manifest_res {
        Some(Ok(m)) => (Some(m), false),
        Some(Err(())) => (None, true),
        None => (None, false),
    };

    if meta_obj.is_none() && manifest_obj.is_none() {
        if meta_corrupt || manifest_corrupt {
            let source = match (meta_corrupt, manifest_corrupt) {
                (true, true) => "both",
                (true, false) => "meta.json",
                _ => "bundle.manifest.json",
            };
            return Some(OcrManifestMeta {
                corrupt: true,
                source,
                ..OcrManifestMeta::default()
            });
        }
        return None;
    }

    let source = match (&meta_obj, &manifest_obj) {
        (Some(_), Some(_)) => "both",
        (Some(_), None) => "meta.json",
        _ => "bundle.manifest.json",
    };

    let meta_status = meta_obj
        .as_ref()
        .and_then(|m| non_empty_str_field(m, &["ocr_status", "status"]))
        .map(|s| s.to_ascii_lowercase());
    let manifest_status = manifest_obj.as_ref().and_then(|m| {
        non_empty_str_field(m, &["ocr_status", "status"])
            .map(|s| s.to_ascii_lowercase())
            .or_else(|| {
                let has_hash = non_empty_str_field(m, &["result_hash"]).is_some();
                let has_schema = non_empty_str_field(m, &["schema_version"]).is_some()
                    || m.get("schema_version").and_then(Value::as_i64).is_some();
                if has_hash || has_schema {
                    Some("done".to_string())
                } else {
                    None
                }
            })
    });
    let status = meta_status.or(manifest_status).unwrap_or_default();

    let pdf_fingerprint = meta_obj
        .as_ref()
        .and_then(extract_pdf_fingerprint)
        .or_else(|| manifest_obj.as_ref().and_then(extract_pdf_fingerprint))
        .unwrap_or_default();

    let pipeline_version = meta_obj
        .as_ref()
        .and_then(|m| non_empty_str_field(m, &["pipeline_version"]))
        .or_else(|| {
            manifest_obj.as_ref().and_then(|m| {
                non_empty_str_field(
                    m,
                    &["pipeline_version", "ir_schema_version", "schema_version"],
                )
            })
        })
        .unwrap_or_default();

    let engine_version = meta_obj
        .as_ref()
        .and_then(|m| non_empty_str_field(m, &["ocr_engine_version", "engine_version"]))
        .or_else(|| {
            manifest_obj
                .as_ref()
                .and_then(|m| non_empty_str_field(m, &["engine_version", "ocr_engine_version"]))
        })
        .unwrap_or_default();

    let result_hash = meta_obj
        .as_ref()
        .and_then(|m| non_empty_str_field(m, &["result_hash"]))
        .or_else(|| {
            manifest_obj
                .as_ref()
                .and_then(|m| non_empty_str_field(m, &["result_hash"]))
        })
        .unwrap_or_default();

    let provider = meta_obj
        .as_ref()
        .and_then(|m| non_empty_str_field(m, &["provider", "provider_name"]))
        .or_else(|| {
            manifest_obj
                .as_ref()
                .and_then(|m| non_empty_str_field(m, &["provider_name", "provider"]))
        })
        .unwrap_or_default();

    let extract_pages = |m: &serde_json::Map<String, Value>| -> i64 {
        m.get("page_count")
            .or_else(|| m.get("total_pages"))
            .or_else(|| m.get("pages"))
            .and_then(Value::as_i64)
            .or_else(|| {
                m.get("summary")
                    .and_then(Value::as_object)
                    .and_then(|s| s.get("page_count").or_else(|| s.get("pages")))
                    .and_then(Value::as_i64)
            })
            .unwrap_or(0)
    };
    let meta_pages = meta_obj.as_ref().map(extract_pages).unwrap_or(0);
    let manifest_pages = manifest_obj.as_ref().map(extract_pages).unwrap_or(0);
    let page_count = if meta_pages > 0 {
        meta_pages
    } else {
        manifest_pages
    };

    let derived_stale = meta_obj
        .as_ref()
        .and_then(|m| m.get("derived_stale").and_then(Value::as_bool))
        .unwrap_or(false)
        || manifest_obj
            .as_ref()
            .and_then(|m| m.get("derived_stale").and_then(Value::as_bool))
            .unwrap_or(false);

    Some(OcrManifestMeta {
        status,
        pdf_fingerprint,
        pipeline_version,
        engine_version,
        result_hash,
        provider,
        page_count,
        derived_stale,
        corrupt: false,
        source,
    })
}

/// Read and unify OCR bundle manifest metadata from `meta.json` and/or
/// `bundle.manifest.json`.
///
/// - Returns `None` if neither file exists.
/// - Returns `Some(OcrManifestMeta { corrupt: true, .. })` if at least one file
///   exists and none parsed as a valid JSON object.
/// - When `bundle.manifest.json` is valid and omits explicit `status`/`ocr_status`,
///   infers `"done"` when `result_hash` or `schema_version` is present.
pub fn read_ocr_manifest(ocr_dir: &Path) -> Option<OcrManifestMeta> {
    let nested = ocr_dir.join(".pfocr-bundle");
    let root_meta = ocr_dir.join("meta.json");
    let nested_meta = nested.join("meta.json");
    let meta_path = if root_meta.is_file() {
        Some(root_meta.as_path())
    } else if nested_meta.is_file() {
        Some(nested_meta.as_path())
    } else {
        None
    };
    let root_manifest = ocr_dir.join("bundle.manifest.json");
    let nested_manifest = nested.join("bundle.manifest.json");
    let manifest_path = if root_manifest.is_file() {
        Some(root_manifest.as_path())
    } else if nested_manifest.is_file() {
        Some(nested_manifest.as_path())
    } else {
        None
    };
    read_ocr_manifest_from_paths(meta_path, manifest_path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "pf_ocr_artifact_{tag}_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolves_pure_v2_bundle_layout() {
        let dir = make_temp_dir("v2");
        for sub in ["exports", "derived", "raw"] {
            fs::create_dir_all(dir.join(sub)).unwrap();
        }
        fs::write(dir.join("exports/fulltext.md"), "# Title\n").unwrap();
        fs::write(dir.join("exports/structure-tree.json"), r#"{"nodes":[]}"#).unwrap();
        fs::write(dir.join("derived/blocks.structured.jsonl"), "{}\n").unwrap();
        fs::write(
            dir.join("derived/figure_inventory.json"),
            r#"{"matched_figures":[]}"#,
        )
        .unwrap();
        fs::write(dir.join("derived/table_inventory.json"), r#"{"tables":[]}"#).unwrap();
        fs::write(dir.join("raw/raw_document.json"), r#"{"pages":[]}"#).unwrap();
        fs::write(dir.join("result-hash.txt"), "deadbeef\n").unwrap();
        fs::write(
            dir.join("bundle.manifest.json"),
            r#"{
                "schema_version": "2.0.0",
                "ir_schema_version": "2.1.0",
                "engine": "paperforge-ocr-rust",
                "engine_version": "0.2.0",
                "provider_name": "native_pdf",
                "result_hash": "deadbeef",
                "page_count": 7
            }"#,
        )
        .unwrap();

        assert_eq!(
            resolve_fulltext_md(&dir),
            Some(dir.join("exports/fulltext.md"))
        );
        assert!(has_nonempty_fulltext(&dir));
        assert_eq!(
            resolve_structure_tree(&dir),
            Some(dir.join("exports/structure-tree.json"))
        );
        assert_eq!(
            resolve_structured_blocks(&dir),
            Some(dir.join("derived/blocks.structured.jsonl"))
        );
        assert_eq!(
            resolve_figure_inventory(&dir),
            Some(dir.join("derived/figure_inventory.json"))
        );
        assert_eq!(
            resolve_table_inventory(&dir),
            Some(dir.join("derived/table_inventory.json"))
        );
        assert_eq!(resolve_result_hash(&dir), Some(dir.join("result-hash.txt")));
        assert!(!is_result_hash_pending(&dir));
        assert_eq!(
            resolve_raw_truth(&dir),
            Some(dir.join("raw/raw_document.json"))
        );

        let meta = read_ocr_manifest(&dir).expect("manifest parsed");
        assert!(!meta.corrupt);
        assert_eq!(meta.source, "bundle.manifest.json");
        assert_eq!(meta.status, "done");
        assert_eq!(meta.pipeline_version, "2.1.0");
        assert_eq!(meta.engine_version, "0.2.0");
        assert_eq!(meta.result_hash, "deadbeef");
        assert_eq!(meta.provider, "native_pdf");
        assert_eq!(meta.page_count, 7);

        fs::write(dir.join("result-hash.pending"), "").unwrap();
        assert!(is_result_hash_pending(&dir));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_legacy_python_layout() {
        let dir = make_temp_dir("legacy");
        for sub in ["render", "structure", "index", "json"] {
            fs::create_dir_all(dir.join(sub)).unwrap();
        }
        fs::write(dir.join("render/fulltext.md"), "# Legacy\n").unwrap();
        fs::write(dir.join("index/structure-tree.json"), r#"{"nodes":[]}"#).unwrap();
        fs::write(dir.join("structure/blocks.structured.jsonl"), "{}\n").unwrap();
        fs::write(
            dir.join("structure/figure_inventory.json"),
            r#"{"matched_figures":[]}"#,
        )
        .unwrap();
        fs::write(
            dir.join("structure/table_inventory.json"),
            r#"{"matched_tables":[]}"#,
        )
        .unwrap();
        fs::write(dir.join("json/result.json"), r#"{"pages":[]}"#).unwrap();
        fs::write(dir.join("index/result-hash.txt"), "sha256:abc\n").unwrap();
        fs::write(
            dir.join("meta.json"),
            r#"{
                "ocr_status": "done",
                "pipeline_version": "1.5.0",
                "ocr_engine_version": "mineru-1.0",
                "provider": "mineru",
                "page_count": 12,
                "raw_version": { "pdf_fingerprint": "sha256:feedface" }
            }"#,
        )
        .unwrap();

        assert_eq!(
            resolve_fulltext_md(&dir),
            Some(dir.join("render/fulltext.md"))
        );
        assert!(has_nonempty_fulltext(&dir));
        assert_eq!(
            resolve_structure_tree(&dir),
            Some(dir.join("index/structure-tree.json"))
        );
        assert_eq!(
            resolve_structured_blocks(&dir),
            Some(dir.join("structure/blocks.structured.jsonl"))
        );
        assert_eq!(
            resolve_figure_inventory(&dir),
            Some(dir.join("structure/figure_inventory.json"))
        );
        assert_eq!(
            resolve_table_inventory(&dir),
            Some(dir.join("structure/table_inventory.json"))
        );
        assert_eq!(
            resolve_result_hash(&dir),
            Some(dir.join("index/result-hash.txt"))
        );
        assert_eq!(resolve_raw_truth(&dir), Some(dir.join("json/result.json")));

        let meta = read_ocr_manifest(&dir).expect("meta parsed");
        assert!(!meta.corrupt);
        assert_eq!(meta.source, "meta.json");
        assert_eq!(meta.status, "done");
        assert_eq!(meta.pipeline_version, "1.5.0");
        assert_eq!(meta.engine_version, "mineru-1.0");
        assert_eq!(meta.provider, "mineru");
        assert_eq!(meta.pdf_fingerprint, "sha256:feedface");
        assert_eq!(meta.page_count, 12);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prefers_v2_over_legacy_when_both_exist_and_merges_manifests() {
        let dir = make_temp_dir("precedence");
        for sub in [
            "exports",
            "render",
            "derived",
            "structure",
            "index",
            "raw",
            "json",
        ] {
            fs::create_dir_all(dir.join(sub)).unwrap();
        }
        fs::write(dir.join("exports/fulltext.md"), "v2").unwrap();
        fs::write(dir.join("render/fulltext.md"), "render").unwrap();
        fs::write(dir.join("fulltext.md"), "root").unwrap();
        fs::write(dir.join("derived/blocks.structured.jsonl"), "v2").unwrap();
        fs::write(dir.join("structure/blocks.structured.jsonl"), "legacy").unwrap();
        fs::write(dir.join("raw/raw_document.json"), "v2").unwrap();
        fs::write(dir.join("json/result.json"), "legacy").unwrap();
        fs::write(dir.join("result-hash.txt"), "v2").unwrap();
        fs::write(dir.join("index/result-hash.txt"), "legacy").unwrap();
        fs::write(dir.join("meta.json"), r#"{"ocr_status":"done"}"#).unwrap();
        fs::write(
            dir.join("bundle.manifest.json"),
            r#"{"schema_version":"2.0.0","result_hash":"abc","provider_name":"paddle","page_count":4}"#,
        )
        .unwrap();

        assert_eq!(
            resolve_fulltext_md(&dir),
            Some(dir.join("exports/fulltext.md"))
        );
        assert_eq!(
            resolve_structured_blocks(&dir),
            Some(dir.join("derived/blocks.structured.jsonl"))
        );
        assert_eq!(
            resolve_raw_truth(&dir),
            Some(dir.join("raw/raw_document.json"))
        );
        assert_eq!(resolve_result_hash(&dir), Some(dir.join("result-hash.txt")));

        let meta = read_ocr_manifest(&dir).unwrap();
        assert_eq!(meta.source, "both");
        assert_eq!(meta.status, "done");
        assert_eq!(meta.result_hash, "abc");
        assert_eq!(meta.provider, "paddle");
        assert_eq!(meta.page_count, 4);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reports_corrupt_manifest_and_missing_dir() {
        let dir = make_temp_dir("corrupt");
        assert!(read_ocr_manifest(&dir).is_none());

        fs::write(dir.join("meta.json"), "{broken").unwrap();
        let meta = read_ocr_manifest(&dir).unwrap();
        assert!(meta.corrupt);
        assert_eq!(meta.source, "meta.json");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_trans_bundle_dir_prefers_nested_then_flat_then_blocks() {
        let dir = make_temp_dir("trans_bundle");
        assert_eq!(resolve_trans_bundle_dir(&dir), None);

        // Fallback 3: legacy structured blocks only -> ocr_dir
        let legacy_dir = dir.join("structure");
        fs::create_dir_all(&legacy_dir).unwrap();
        fs::write(legacy_dir.join("blocks.structured.jsonl"), "{}\n").unwrap();
        assert_eq!(resolve_trans_bundle_dir(&dir), Some(dir.clone()));

        // Fallback 2: flat bundle.manifest.json -> ocr_dir
        fs::write(dir.join("bundle.manifest.json"), "{}").unwrap();
        assert_eq!(resolve_trans_bundle_dir(&dir), Some(dir.clone()));

        // Priority 1: nested .pfocr-bundle/bundle.manifest.json -> ocr_dir/.pfocr-bundle
        let nested = dir.join(".pfocr-bundle");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("bundle.manifest.json"), "{}").unwrap();
        assert_eq!(resolve_trans_bundle_dir(&dir), Some(nested));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn nested_pfocr_bundle_resolves_across_all_helpers() {
        let dir = make_temp_dir("nested_pfocr");
        let nested = dir.join(".pfocr-bundle");
        for sub in ["exports", "derived", "raw"] {
            fs::create_dir_all(nested.join(sub)).unwrap();
        }
        fs::write(nested.join("exports/fulltext.md"), "# Nested Title\n").unwrap();
        fs::write(
            nested.join("exports/structure-tree.json"),
            r#"{"nodes":[]}"#,
        )
        .unwrap();
        fs::write(nested.join("derived/blocks.structured.jsonl"), "{}\n").unwrap();
        fs::write(
            nested.join("derived/figure_inventory.json"),
            r#"{"matched_figures":[]}"#,
        )
        .unwrap();
        fs::write(
            nested.join("derived/table_inventory.json"),
            r#"{"tables":[]}"#,
        )
        .unwrap();
        fs::write(nested.join("raw/raw_document.json"), r#"{"pages":[]}"#).unwrap();
        fs::write(nested.join("result-hash.txt"), "cafebabe\n").unwrap();
        fs::write(
            nested.join("bundle.manifest.json"),
            r#"{
                "schema_version": 2,
                "engine_version": "0.3.1",
                "provider_name": "native_pdf",
                "result_hash": "cafebabe",
                "page_count": 9
            }"#,
        )
        .unwrap();

        assert_eq!(resolve_derived_dir(&dir), Some(nested.join("derived")));
        assert_eq!(
            resolve_fulltext_md(&dir),
            Some(nested.join("exports/fulltext.md"))
        );
        assert!(has_nonempty_fulltext(&dir));
        assert_eq!(
            resolve_structure_tree(&dir),
            Some(nested.join("exports/structure-tree.json"))
        );
        assert_eq!(
            resolve_structured_blocks(&dir),
            Some(nested.join("derived/blocks.structured.jsonl"))
        );
        assert_eq!(
            resolve_figure_inventory(&dir),
            Some(nested.join("derived/figure_inventory.json"))
        );
        assert_eq!(
            resolve_table_inventory(&dir),
            Some(nested.join("derived/table_inventory.json"))
        );
        assert_eq!(
            resolve_result_hash(&dir),
            Some(nested.join("result-hash.txt"))
        );
        assert_eq!(
            resolve_raw_truth(&dir),
            Some(nested.join("raw/raw_document.json"))
        );
        assert_eq!(
            resolve_ocr_artifact(&dir, "blocks.structured.jsonl"),
            Some(nested.join("derived/blocks.structured.jsonl"))
        );
        assert_eq!(resolve_trans_bundle_dir(&dir), Some(nested.clone()));

        let meta = read_ocr_manifest(&dir).expect("nested manifest parsed");
        assert!(!meta.corrupt);
        assert_eq!(meta.source, "bundle.manifest.json");
        assert_eq!(meta.status, "done");
        assert_eq!(meta.engine_version, "0.3.1");
        assert_eq!(meta.provider, "native_pdf");
        assert_eq!(meta.result_hash, "cafebabe");
        assert_eq!(meta.page_count, 9);

        fs::write(nested.join("result-hash.pending"), "").unwrap();
        assert!(is_result_hash_pending(&dir));

        let _ = fs::remove_dir_all(&dir);
    }
}
