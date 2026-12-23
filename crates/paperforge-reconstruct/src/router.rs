//! Automatic highest-fidelity source routing engine (`JatsXml > CleanHtml > PfocrBundle`).
//!
//! Evaluates candidate files in strict fidelity order:
//! 1. Valid NISO JATS / NLM / PMC XML (`SourceKind::JatsXml`)
//! 2. Clean semantic academic HTML passing `assess_html_quality` (`SourceKind::CleanHtml`)
//! 3. PaperForge OCR bundle `.pfocr-bundle` (`SourceKind::PfocrBundle`)
//!
//! Every rejected higher-priority candidate is recorded in `AutoRouteDecision::rejected_candidates`
//! with an explicit human-readable reason so callers and UIs can explain fallback decisions.

use crate::ingest_html::{assess_html_quality, load_academic_html_file};
use crate::ingest_xml::{load_jats_xml_file, validate_jats_xml};
use crate::loader::{load_and_reconstruct, LoadOptions};
use crate::model::DocumentIr;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// Selected source tier in descending fidelity order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    JatsXml,
    CleanHtml,
    PfocrBundle,
}

impl SourceKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::JatsXml => "jats_xml",
            Self::CleanHtml => "clean_html",
            Self::PfocrBundle => "pfocr_bundle",
        }
    }
}

/// Candidate input sources discovered for a single paper.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceCandidates {
    pub xml_paths: Vec<PathBuf>,
    pub html_paths: Vec<PathBuf>,
    pub bundle_dir: Option<PathBuf>,
}

/// Deterministic routing decision explaining which source won and why others were rejected.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutoRouteDecision {
    pub kind: SourceKind,
    pub chosen_path: PathBuf,
    pub reason: String,
    pub rejected_candidates: Vec<(PathBuf, String)>,
}

/// Inspect candidates in priority order (`JatsXml > CleanHtml > PfocrBundle`) and return the
/// highest-fidelity valid source along with rejection reasons for skipped candidates.
pub fn select_best_source(candidates: &SourceCandidates) -> Result<AutoRouteDecision, String> {
    let mut rejected: Vec<(PathBuf, String)> = Vec::new();

    // Tier 1: Native NISO JATS / NLM / PMC XML
    for xml_path in &candidates.xml_paths {
        match fs::read_to_string(xml_path) {
            Ok(content) => match validate_jats_xml(&content) {
                Ok(()) => {
                    return Ok(AutoRouteDecision {
                        kind: SourceKind::JatsXml,
                        chosen_path: xml_path.clone(),
                        reason: "selected native NISO JATS/PMC XML (highest structural fidelity)"
                            .to_string(),
                        rejected_candidates: rejected,
                    });
                }
                Err(why) => rejected.push((xml_path.clone(), format!("invalid JATS XML: {why}"))),
            },
            Err(e) => rejected.push((xml_path.clone(), format!("unreadable XML file: {e}"))),
        }
    }

    // Tier 2: Clean semantic academic HTML passing strict anti-snapshot quality gate
    for html_path in &candidates.html_paths {
        match fs::read_to_string(html_path) {
            Ok(content) => {
                let assessment = assess_html_quality(&content);
                if assessment.accepted {
                    return Ok(AutoRouteDecision {
                        kind: SourceKind::CleanHtml,
                        chosen_path: html_path.clone(),
                        reason: format!(
                            "selected clean academic HTML (score={:.2}; {})",
                            assessment.score, assessment.reason
                        ),
                        rejected_candidates: rejected,
                    });
                }
                rejected.push((html_path.clone(), assessment.reason));
            }
            Err(e) => rejected.push((html_path.clone(), format!("unreadable HTML file: {e}"))),
        }
    }

    // Tier 3: PaperForge OCR bundle (.pfocr-bundle)
    if let Some(bundle_dir) = &candidates.bundle_dir {
        let resolved = bundle_dir.join("derived").join("resolved_document.json");
        if resolved.is_file() {
            let reason = if rejected.is_empty() {
                "selected PaperForge OCR bundle (.pfocr-bundle)".to_string()
            } else {
                format!(
                    "fell back to PaperForge OCR bundle after rejecting {} higher-priority candidate(s)",
                    rejected.len()
                )
            };
            return Ok(AutoRouteDecision {
                kind: SourceKind::PfocrBundle,
                chosen_path: bundle_dir.clone(),
                reason,
                rejected_candidates: rejected,
            });
        }
        rejected.push((
            bundle_dir.clone(),
            "missing derived/resolved_document.json in OCR bundle".to_string(),
        ));
    }

    if rejected.is_empty() {
        Err("no reconstructable sources provided (xml_paths, html_paths, and bundle_dir are all empty)".to_string())
    } else {
        let details: Vec<String> = rejected
            .iter()
            .map(|(p, r)| format!("{}: {r}", p.display()))
            .collect();
        Err(format!(
            "all candidate sources were rejected: {}",
            details.join(" | ")
        ))
    }
}

/// Automatically select the highest-fidelity valid source and reconstruct it into canonical `DocumentIr`.
pub fn reconstruct_auto(
    candidates: &SourceCandidates,
    opts: &LoadOptions,
) -> Result<(DocumentIr, AutoRouteDecision), String> {
    let decision = select_best_source(candidates)?;
    let doc = match decision.kind {
        SourceKind::JatsXml => load_jats_xml_file(&decision.chosen_path, opts)?,
        SourceKind::CleanHtml => load_academic_html_file(&decision.chosen_path, opts)?,
        SourceKind::PfocrBundle => load_and_reconstruct(&decision.chosen_path, opts)?,
    };
    Ok((doc, decision))
}

/// Discover XML, HTML, and `.pfocr-bundle` candidates inside a directory (used by `--auto-dir`).
pub fn discover_candidates_in_dir(dir: &Path) -> SourceCandidates {
    let mut xml_paths: Vec<PathBuf> = Vec::new();
    let mut html_paths: Vec<PathBuf> = Vec::new();
    let mut bundle_dir: Option<PathBuf> = None;

    if dir.join("derived").join("resolved_document.json").is_file() {
        bundle_dir = Some(dir.to_path_buf());
    } else if dir
        .join(".pfocr-bundle")
        .join("derived")
        .join("resolved_document.json")
        .is_file()
    {
        bundle_dir = Some(dir.join(".pfocr-bundle"));
    }

    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if bundle_dir.is_none()
                    && path
                        .join("derived")
                        .join("resolved_document.json")
                        .is_file()
                {
                    bundle_dir = Some(path);
                }
                continue;
            }
            let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            match ext.to_ascii_lowercase().as_str() {
                "nxml" | "xml" => xml_paths.push(path),
                "html" | "htm" => html_paths.push(path),
                _ => {}
            }
        }
    }

    // Prefer `.nxml` and `.jats.xml` ahead of generic `.xml`, deterministically sorted
    xml_paths.sort_by(|a, b| {
        let rank = |p: &Path| -> u8 {
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if name.ends_with(".nxml") {
                0
            } else if name.ends_with(".jats.xml") {
                1
            } else {
                2
            }
        };
        rank(a).cmp(&rank(b)).then_with(|| a.cmp(b))
    });
    html_paths.sort();

    SourceCandidates {
        xml_paths,
        html_paths,
        bundle_dir,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_minimal_bundle(bundle_dir: &Path) {
        fs::create_dir_all(bundle_dir.join("derived")).unwrap();
        let resolved = json!({
            "doc_id": "FALLBACK_OCR",
            "blocks": [
                {
                    "block_id": "1",
                    "page": 1,
                    "role": "paper_title",
                    "text": "Fallback OCR Reconstructed Paper",
                    "bbox": {"x0": 50.0, "y0": 60.0, "x1": 500.0, "y1": 90.0},
                    "reading_order": 1,
                    "font_size": 16.0
                },
                {
                    "block_id": "2",
                    "page": 1,
                    "role": "body_paragraph",
                    "text": "This paragraph was reconstructed from the OCR bundle fallback.",
                    "bbox": {"x0": 50.0, "y0": 120.0, "x1": 500.0, "y1": 160.0},
                    "reading_order": 2,
                    "font_size": 10.0
                }
            ]
        });
        fs::write(
            bundle_dir.join("derived").join("resolved_document.json"),
            serde_json::to_string(&resolved).unwrap(),
        )
        .unwrap();
    }

    const VALID_JATS: &str = r#"<?xml version="1.0"?>
<article>
  <front><article-meta><title-group><article-title>JATS Priority Article</article-title></title-group></article-meta></front>
  <body><sec><title>Introduction</title><p>High fidelity JATS XML paragraph.</p></sec></body>
</article>"#;

    const VALID_HTML: &str = r#"<!DOCTYPE html>
<html><head><title>Clean HTML Article</title></head>
<body><article>
  <h1>Clean HTML Article</h1>
  <section><h2>Introduction</h2><p>This is a clean semantic academic HTML paragraph with substantial scholarly prose discussing multi-center validation outcomes.</p></section>
  <section><h2>Methods</h2><p>Patients were enrolled prospectively across three academic radiology departments with standardized MRI acquisition parameters.</p></section>
</article></body></html>"#;

    const NOISY_SNAPSHOT: &str = r#"<!DOCTYPE html><!-- Page saved with SingleFile -->
<html><head><title>Sign in</title></head>
<body><div id="root"></div><noscript>Please enable JavaScript</noscript></body></html>"#;

    #[test]
    fn routes_by_priority_jats_over_html_over_bundle_and_falls_back_cleanly() {
        let tmp = std::env::temp_dir().join(format!("pf_router_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let jats_path = tmp.join("paper.nxml");
        let bad_xml_path = tmp.join("broken.xml");
        let clean_html_path = tmp.join("clean.html");
        let noisy_html_path = tmp.join("zotero_snapshot.html");
        let bundle_dir = tmp.join(".pfocr-bundle");

        fs::write(&jats_path, VALID_JATS).unwrap();
        fs::write(
            &bad_xml_path,
            "<rss><channel><title>Not JATS</title></channel></rss>",
        )
        .unwrap();
        fs::write(&clean_html_path, VALID_HTML).unwrap();
        fs::write(&noisy_html_path, NOISY_SNAPSHOT).unwrap();
        write_minimal_bundle(&bundle_dir);

        // 1. All 3 valid -> picks JatsXml
        let c1 = SourceCandidates {
            xml_paths: vec![jats_path.clone()],
            html_paths: vec![clean_html_path.clone()],
            bundle_dir: Some(bundle_dir.clone()),
        };
        let (doc1, d1) = reconstruct_auto(&c1, &LoadOptions::default()).unwrap();
        assert_eq!(d1.kind, SourceKind::JatsXml);
        assert_eq!(d1.chosen_path, jats_path);
        assert!(d1.rejected_candidates.is_empty());
        assert_eq!(doc1.meta.title.source, "JATS Priority Article");

        // 2. Invalid XML + noisy HTML + clean HTML + bundle -> rejects bad XML & noisy HTML, picks CleanHtml
        let c2 = SourceCandidates {
            xml_paths: vec![bad_xml_path.clone()],
            html_paths: vec![noisy_html_path.clone(), clean_html_path.clone()],
            bundle_dir: Some(bundle_dir.clone()),
        };
        let (doc2, d2) = reconstruct_auto(&c2, &LoadOptions::default()).unwrap();
        assert_eq!(d2.kind, SourceKind::CleanHtml);
        assert_eq!(d2.chosen_path, clean_html_path);
        assert_eq!(d2.rejected_candidates.len(), 2);
        assert_eq!(doc2.meta.title.source, "Clean HTML Article");

        // 3. Invalid XML + noisy Zotero snapshot + bundle -> safely falls back to PfocrBundle
        let c3 = SourceCandidates {
            xml_paths: vec![bad_xml_path.clone()],
            html_paths: vec![noisy_html_path.clone()],
            bundle_dir: Some(bundle_dir.clone()),
        };
        let (doc3, d3) = reconstruct_auto(&c3, &LoadOptions::default()).unwrap();
        assert_eq!(d3.kind, SourceKind::PfocrBundle);
        assert_eq!(d3.chosen_path, bundle_dir);
        assert_eq!(d3.rejected_candidates.len(), 2);
        assert!(d3.reason.contains("fell back"));
        assert_eq!(doc3.meta.title.source, "Fallback OCR Reconstructed Paper");

        // 4. Directory discovery finds XML (.nxml first), HTML, and .pfocr-bundle
        let discovered = discover_candidates_in_dir(&tmp);
        assert_eq!(discovered.xml_paths[0], jats_path);
        assert_eq!(discovered.bundle_dir.as_deref(), Some(bundle_dir.as_path()));

        // 5. Empty or all-invalid candidates return clear Err
        assert!(select_best_source(&SourceCandidates::default()).is_err());
        let all_bad = SourceCandidates {
            xml_paths: vec![bad_xml_path],
            html_paths: vec![noisy_html_path],
            bundle_dir: Some(tmp.join("nonexistent-bundle")),
        };
        let err = select_best_source(&all_bad).unwrap_err();
        assert!(err.contains("all candidate sources were rejected"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
