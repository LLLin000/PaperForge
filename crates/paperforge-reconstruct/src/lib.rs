//! `paperforge-reconstruct` — Standalone Rust SDK for reconstructing canonical
//! JATS 1.3 XML, publication-grade reflowable bilingual HTML, and structured
//! CSV/Markdown tables from `.pfocr-bundle` (+ optional `trans-cache.<lang>.json`
//! and PMC JATS XML).
//!
//! Strictly decoupled from `PaperForge-trans` (in-place PDF translation) and
//! Obsidian UI plugins, while sharing the exact same 6.4 KB pure-Rust neural
//! layout understanding engine (`layout_model.rs`) so one lightweight model
//! serves both PDF and XML/HTML outputs.

pub mod html;
pub mod ingest_html;
pub mod ingest_xml;
pub mod jats;
pub mod layout_model;
pub mod loader;
pub mod model;
pub mod router;
pub mod table;

pub use html::{emit_html, emit_html_with_layout, emit_html_with_options, HtmlLayout};
pub use ingest_html::{
    assess_html_quality, load_academic_html_file, parse_academic_html, HtmlQualityAssessment,
};
pub use ingest_xml::{load_jats_xml_file, parse_jats_xml, validate_jats_xml};
pub use jats::emit_jats_xml;
pub use loader::{load_and_reconstruct, LoadOptions};
pub use model::{DocumentIr, ReconstructStats, TableNode};
pub use router::{
    discover_candidates_in_dir, reconstruct_auto, select_best_source, AutoRouteDecision,
    SourceCandidates, SourceKind,
};
pub use table::{table_to_csv, table_to_markdown};

use std::fs;
use std::path::{Path, PathBuf};

/// Output artifact paths produced by `reconstruct_to_dir`.
#[derive(Clone, Debug)]
pub struct WrittenArtifacts {
    pub ir_json: PathBuf,
    pub jats_xml: Option<PathBuf>,
    pub html: Option<PathBuf>,
    pub table_files: Vec<PathBuf>,
    pub stats: ReconstructStats,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutputFormat {
    All,
    Jats,
    Html,
    Tables,
}

impl OutputFormat {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "all" => Ok(Self::All),
            "jats" | "xml" => Ok(Self::Jats),
            "html" => Ok(Self::Html),
            "tables" | "table" => Ok(Self::Tables),
            other => Err(format!(
                "unsupported format '{other}' (expected all|jats|html|tables)"
            )),
        }
    }
}

/// Reconstruct a bundle into `out_dir`, writing canonical IR JSON + requested formats.
pub fn reconstruct_to_dir(
    bundle_dir: &Path,
    out_dir: &Path,
    opts: &LoadOptions,
    format: OutputFormat,
) -> Result<WrittenArtifacts, String> {
    let doc = load_and_reconstruct(bundle_dir, opts)?;
    write_artifacts_to_dir(&doc, out_dir, opts, format)
}

/// Write a reconstructed `DocumentIr` (from JATS XML, clean HTML, or OCR bundle) to `out_dir`.
pub fn write_artifacts_to_dir(
    doc: &DocumentIr,
    out_dir: &Path,
    opts: &LoadOptions,
    format: OutputFormat,
) -> Result<WrittenArtifacts, String> {
    fs::create_dir_all(out_dir).map_err(|e| format!("{}: {e}", out_dir.display()))?;

    let ir_json = out_dir.join("document.ir.json");
    fs::write(
        &ir_json,
        serde_json::to_string_pretty(doc).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("{}: {e}", ir_json.display()))?;

    let jats_xml = if matches!(format, OutputFormat::All | OutputFormat::Jats) {
        let p = out_dir.join("article.jats.xml");
        fs::write(&p, emit_jats_xml(doc)).map_err(|e| format!("{}: {e}", p.display()))?;
        Some(p)
    } else {
        None
    };

    let html_path = if matches!(format, OutputFormat::All | OutputFormat::Html) {
        let p = out_dir.join("article.html");
        fs::write(
            &p,
            emit_html_with_options(doc, opts.layout, opts.embed_obsidian),
        )
        .map_err(|e| format!("{}: {e}", p.display()))?;
        Some(p)
    } else {
        None
    };

    let mut table_files = Vec::new();
    if matches!(format, OutputFormat::All | OutputFormat::Tables) && !doc.tables.is_empty() {
        let tdir = out_dir.join("tables");
        fs::create_dir_all(&tdir).map_err(|e| format!("{}: {e}", tdir.display()))?;
        let prefer_zh = doc.stats.translated_nodes > 0;
        for (idx, tbl) in doc.tables.iter().enumerate() {
            let stem = format!("table_{}", idx + 1);
            let csv_p = tdir.join(format!("{stem}.csv"));
            let md_p = tdir.join(format!("{stem}.md"));
            fs::write(&csv_p, table_to_csv(tbl, prefer_zh))
                .map_err(|e| format!("{}: {e}", csv_p.display()))?;
            fs::write(&md_p, table_to_markdown(tbl, prefer_zh))
                .map_err(|e| format!("{}: {e}", md_p.display()))?;
            table_files.push(csv_p);
            table_files.push(md_p);
        }
    }

    Ok(WrittenArtifacts {
        ir_json,
        jats_xml,
        html: html_path,
        table_files,
        stats: doc.stats.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Block, Rect};
    use serde_json::json;

    #[test]
    fn reconstructs_table_grid_jats_and_bilingual_html_end_to_end() {
        let tmp =
            std::env::temp_dir().join(format!("paperforge_reconstruct_e2e_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("derived")).unwrap();
        fs::create_dir_all(tmp.join("evidence")).unwrap();

        let resolved = json!({
            "doc_id": "SAMPLE_RSNA",
            "blocks": [
                {
                    "block_id": "1",
                    "page": 1,
                    "role": "paper_title",
                    "text": "MRI-based Risk Scoring System",
                    "bbox": {"space": "pdf_user", "x0": 54.0, "y0": 80.0, "x1": 540.0, "y1": 115.0},
                    "reading_order": 1,
                    "font_size": 18.0
                },
                {
                    "block_id": "2",
                    "page": 1,
                    "role": "abstract_body",
                    "text": "Purpose: To evaluate MERIS for early recurrence.",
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
                    "text": "Table 2: Cox Regression Analysis",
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
            tmp.join("derived").join("resolved_document.json"),
            serde_json::to_string_pretty(&resolved).unwrap(),
        )
        .unwrap();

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
                        {"text": "Clinical features", "size": 9.0, "is_bold": true, "bbox": {"x0": 60.9, "y0": 300.0, "x1": 132.0, "y1": 308.0}},
                        {"text": "Age", "size": 9.0, "is_bold": false, "bbox": {"x0": 71.5, "y0": 314.0, "x1": 84.8, "y1": 322.0}},
                        {"text": "1.03 (1.00, 1.07)", "size": 9.0, "is_bold": false, "bbox": {"x0": 211.5, "y0": 314.0, "x1": 269.6, "y1": 322.0}},
                        {"text": ".07", "size": 9.0, "is_bold": false, "bbox": {"x0": 300.5, "y0": 314.0, "x1": 315.0, "y1": 322.0}},
                        {"text": "Peritumoral arterial hyperenhancement 1.64 (0.83, 3.22)", "size": 9.0, "is_bold": false, "bbox": {"x0": 72.1, "y0": 328.0, "x1": 269.6, "y1": 336.0}},
                        {"text": ".15", "size": 9.0, "is_bold": false, "bbox": {"x0": 300.5, "y0": 328.0, "x1": 315.0, "y1": 336.0}}
                    ]
                }
            }]
        });
        fs::write(
            tmp.join("evidence").join("document_evidence.json"),
            serde_json::to_string_pretty(&evidence).unwrap(),
        )
        .unwrap();

        let cache = json!({
            "target_lang": "zh",
            "entries": {
                "k1": {"source": "MRI-based Risk Scoring System", "target": "基于 MRI 的风险评分系统"},
                "k2": {"source": "Age", "target": "年龄"},
                "k3": {"source": "Peritumoral arterial hyperenhancement", "target": "肿瘤周围动脉过度增强"}
            }
        });
        let cache_path = tmp.join("trans-cache.zh.json");
        fs::write(&cache_path, serde_json::to_string_pretty(&cache).unwrap()).unwrap();

        let out_dir = tmp.join("out");
        let opts = LoadOptions {
            cache_path: Some(cache_path),
            pmc_xml_path: None,
            target_lang: Some("zh".into()),
            layout: HtmlLayout::Zen,
            embed_obsidian: false,
        };
        let art = reconstruct_to_dir(&tmp, &out_dir, &opts, OutputFormat::All).unwrap();
        assert_eq!(art.stats.table_count, 1);

        let xml = fs::read_to_string(art.jats_xml.unwrap()).unwrap();
        assert!(xml.contains("<trans-title>基于 MRI 的风险评分系统</trans-title>"));
        assert!(xml.contains("1.64 (0.83, 3.22)"));
        assert!(xml.contains("data-trans=\"肿瘤周围动脉过度增强\""));

        let html = fs::read_to_string(art.html.unwrap()).unwrap();
        assert!(html.contains("专注"));
        assert!(html.contains("期刊双栏"));
        assert!(html.contains("container-name: pf-reader"));
        assert!(html.contains("1.03 (1.00, 1.07)"));

        let csv = fs::read_to_string(out_dir.join("tables").join("table_1.csv")).unwrap();
        assert!(csv.contains("肿瘤周围动脉过度增强,\"1.64 (0.83, 3.22)\",.15"));

        // Ensure shared KB layout model works cleanly inside this crate
        let _ = Block {
            rect: Rect::new(0.0, 0.0, 10.0, 10.0),
            ..Default::default()
        };
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn embed_obsidian_emits_attribute_and_postmessage_bridge() {
        let xml = r#"<?xml version="1.0"?>
<article>
  <front><article-meta><title-group><article-title>Obsidian Bridge Check</article-title></title-group></article-meta></front>
  <body><sec id="s1"><title>Results</title><p id="p1">Calibrated survival risk stratification improved concordance.</p></sec></body>
</article>"#;
        let doc = parse_jats_xml(xml, Some("OBS_TEST"), &LoadOptions::default()).unwrap();

        let standalone = emit_html_with_options(&doc, HtmlLayout::Zen, false);
        let standalone_html_tag = standalone.lines().nth(1).unwrap_or("");
        assert!(standalone_html_tag.starts_with("<html "));
        assert!(!standalone_html_tag.contains("data-embed=\"obsidian\""));

        let embedded = emit_html_with_options(&doc, HtmlLayout::Journal, true);
        let embedded_html_tag = embedded.lines().nth(1).unwrap_or("");
        assert!(embedded_html_tag.starts_with("<html "));
        assert!(embedded_html_tag.contains("data-embed=\"obsidian\""));
        assert!(embedded_html_tag.contains("data-layout=\"journal\""));
        assert!(embedded.contains("window.addEventListener('message'"));
        assert!(embedded.contains("'pf:set-layout'"));
        assert!(embedded.contains("'pf:set-mode'"));
        assert!(embedded.contains("'pf:set-theme'"));
        assert!(embedded.contains("'pf:scroll-to'"));
        assert!(embedded.contains("'pf:apply-highlights'"));
        assert!(embedded.contains("type: 'pf:selection'"));
        assert!(embedded.contains("anchor_lang"));
    }

    #[test]
    fn rowspan_and_colspan_align_cleanly_in_csv_markdown_and_html() {
        let xml = r#"<?xml version="1.0"?>
<article>
  <front><article-meta><title-group><article-title>Span Alignment Study</article-title></title-group></article-meta></front>
  <body>
    <sec id="s1">
      <title>Results</title>
      <table-wrap id="t1">
        <label>Table 1</label>
        <caption><title>Cohort Metrics</title></caption>
        <table>
          <thead>
            <tr><th rowspan="2">Metric</th><th colspan="2">Cohort</th></tr>
            <tr><th>Train</th><th>Test</th></tr>
          </thead>
          <tbody>
            <tr><td>AUC</td><td>0.91</td><td>0.88</td></tr>
          </tbody>
        </table>
      </table-wrap>
    </sec>
  </body>
</article>"#;
        let doc = parse_jats_xml(xml, Some("SPAN_TEST"), &LoadOptions::default()).unwrap();
        let tbl = &doc.tables[0];
        assert_eq!(tbl.col_count, 3);

        let csv = table_to_csv(tbl, false);
        let csv_lines: Vec<&str> = csv.lines().collect();
        assert_eq!(csv_lines[0], "Metric,Cohort,");
        assert_eq!(csv_lines[1], ",Train,Test");
        assert_eq!(csv_lines[2], "AUC,0.91,0.88");

        let md = table_to_markdown(tbl, false);
        assert!(md.contains("| Metric | Cohort |  |"));
        assert!(md.contains("|  | Train | Test |"));
        assert!(md.contains("| AUC | 0.91 | 0.88 |"));

        let html = emit_html(&doc);
        assert!(html.contains("rowspan=\"2\""));
        assert!(html.contains("colspan=\"2\""));
    }

    #[test]
    fn merged_paragraph_translation_and_title_fallback_and_latex_normalize() {
        use sha2::{Digest, Sha256};

        let tmp = std::env::temp_dir().join(format!("repro_ocr016_hang_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("derived")).unwrap();

        // Simulate a 2-column OCR bundle where:
        // - Title has `role: "doc_title"` (or prominent page-1 title) and `doc_id` is omitted
        //   so naive code fell back to folder name `repro_ocr016_hang_...`
        // - Intro paragraph spans 2 blocks (`b1` -> `b2`, cross-column stitch -> `model_merged_paragraphs == 1`)
        // - `trans-cache.zh.json` holds SHA-256 cache_version 5 entries for the individual segments
        //   inside a `<p>...</p>\n<p>...</p>` batch task under section context `"1. Introduction"`.
        let seg1 = "Magnetic $ Fe_{3}O_{4} $ hydrogels promote osteochondral";
        let seg2 = "regeneration at 5 mg $ kg^{-1} $ in prior models$ ^{1-4} $.";
        let resolved = json!({
            "pages": [{
                "page": 1,
                "width": 595.0,
                "height": 791.0,
                "blocks": [
                    {
                        "block_id": "b0",
                        "role": "frontmatter_noise",
                        "text": "ORIGINAL ARTICLE",
                        "font_size": 9.0,
                        "bbox": [40.0, 30.0, 200.0, 44.0],
                        "reading_order": 0
                    },
                    {
                        "block_id": "b_title",
                        "role": "section_heading",
                        "text": "Magnetic Hydrogel Scaffolds for Cartilage Regeneration",
                        "font_size": 18.0,
                        "bbox": [40.0, 60.0, 550.0, 95.0],
                        "reading_order": 1
                    },
                    {
                        "block_id": "b_sec",
                        "role": "section_heading",
                        "text": "1. Introduction",
                        "font_size": 12.0,
                        "bbox": [40.0, 150.0, 260.0, 166.0],
                        "reading_order": 2
                    },
                    {
                        "block_id": "b1",
                        "role": "body_paragraph",
                        "text": seg1,
                        "font_size": 9.5,
                        "bbox": [40.0, 180.0, 280.0, 240.0],
                        "reading_order": 3
                    },
                    {
                        "block_id": "b2",
                        "role": "body_paragraph",
                        "text": seg2,
                        "font_size": 9.5,
                        "bbox": [310.0, 150.0, 550.0, 210.0],
                        "reading_order": 4
                    }
                ]
            }]
        });
        fs::write(
            tmp.join("derived").join("resolved_document.json"),
            serde_json::to_string_pretty(&resolved).unwrap(),
        )
        .unwrap();

        let batch_chunk = format!("<p>{seg1}</p>\n<p>{seg2}</p>");
        let payload = format!(
            "{{\"cache_version\": 5, \"caption_label\": \"\", \"context\": \"1. Introduction\", \"glossary\": [], \"kind\": \"paragraph\", \"provider\": \"ollama\", \"source_lang\": \"en\", \"target_lang\": \"zh\", \"text\": {}}}",
            serde_json::to_string(&batch_chunk).unwrap()
        );
        let digest = Sha256::digest(payload.as_bytes());
        let mut hex = String::with_capacity(64);
        for b in digest {
            hex.push_str(&format!("{b:02x}"));
        }

        let cache = json!({
            "provider": "ollama",
            "source_lang": "en",
            "target_lang": "zh",
            "entries": {
                hex: "<p>磁性 $ Fe_{3}O_{4} $ 水凝胶可促进骨软骨</p>\n<p>在 5 mg $ kg^{-1} $ 剂量下实现再生$ ^{1-4} $。</p>"
            }
        });
        let cache_path = tmp.join("trans-cache.zh.json");
        fs::write(&cache_path, serde_json::to_string_pretty(&cache).unwrap()).unwrap();

        let opts = LoadOptions {
            cache_path: Some(cache_path),
            pmc_xml_path: None,
            target_lang: Some("zh".into()),
            layout: HtmlLayout::Zen,
            embed_obsidian: false,
        };
        let doc = load_and_reconstruct(&tmp, &opts).unwrap();

        // 1. Title must be extracted from OCR page-1 title block, NEVER folder name `repro_ocr016_hang_*`
        assert_eq!(
            doc.meta.title.source,
            "Magnetic Hydrogel Scaffolds for Cartilage Regeneration"
        );
        assert!(!doc.meta.title.source.contains("repro_ocr016_hang"));

        // 2. Merged paragraph must be stitched (`model_merged_paragraphs == 1`) AND translated!
        assert_eq!(doc.stats.model_merged_paragraphs, 1);
        let intro_sec = doc
            .sections
            .iter()
            .find(|s| s.title.source == "1. Introduction")
            .expect("Introduction section");
        let crate::model::BodyElement::Paragraph { text, .. } = &intro_sec.elements[0] else {
            panic!("expected merged paragraph");
        };
        let zh = text
            .translated
            .as_deref()
            .expect("merged paragraph MUST have Chinese translation");
        assert!(zh.contains("磁性") && zh.contains("实现再生"), "zh={zh}");

        // 3. HTML normalizes inline LaTeX sub/superscripts cleanly
        let html = emit_html(&doc);
        assert!(html.contains("Fe₃O₄"), "missing normalized Fe₃O₄");
        assert!(html.contains("kg⁻¹"), "missing normalized kg⁻¹");
        assert!(
            html.contains("<sup>1-4</sup>"),
            "missing normalized <sup>1-4</sup>"
        );
        assert!(!html.contains("$ Fe_{3}O_{4} $"), "raw LaTeX must not leak");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn round2_fixes_title_author_bleed_duplicate_fig_caption_duplicate_intro_and_darkroom_journal_css(
    ) {
        let tmp = std::env::temp_dir().join(format!(
            "paperforge_reconstruct_round2_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("derived")).unwrap();

        let authors_13 = "Wei Zhang 1,2, Li Wang 1, Ming Chen 2, Hao Liu 1, Yan Sun 3, \
            Jie Zhou 2, Fang Wu 1, Peng Xu 3, Na Ma 2, Lei Gao 1, Hui Lin 3, Qiang He 2, Tao Yang 1*";
        let resolved = json!({
            "doc_id": "CARTILAGE_2025",
            "blocks": [
                {
                    "block_id": "b1",
                    "page": 1,
                    "role": "paper_title",
                    "text": "Electrical Stimulation Promotes Articular Cartilage Repair",
                    "bbox": {"space": "pdf_user", "x0": 54.0, "y0": 68.0, "x1": 540.0, "y1": 100.0},
                    "reading_order": 1,
                    "font_size": 17.0
                },
                {
                    "block_id": "b2",
                    "page": 1,
                    "role": "paper_title",
                    "text": authors_13,
                    "bbox": {"space": "pdf_user", "x0": 54.0, "y0": 106.0, "x1": 540.0, "y1": 134.0},
                    "reading_order": 2,
                    "font_size": 10.0
                },
                {
                    "block_id": "b3",
                    "page": 1,
                    "role": "section_heading",
                    "text": "Highlights",
                    "bbox": {"space": "pdf_user", "x0": 54.0, "y0": 150.0, "x1": 220.0, "y1": 164.0},
                    "reading_order": 3,
                    "font_size": 11.0
                },
                {
                    "block_id": "b4",
                    "page": 1,
                    "role": "callout_box",
                    "text": "Piezoelectric scaffolds restore hyaline cartilage matrix.",
                    "bbox": {"space": "pdf_user", "x0": 54.0, "y0": 168.0, "x1": 540.0, "y1": 190.0},
                    "reading_order": 4,
                    "font_size": 9.5
                },
                {
                    "block_id": "b5",
                    "page": 1,
                    "role": "section_heading",
                    "text": "1. Introduction",
                    "bbox": {"space": "pdf_user", "x0": 54.0, "y0": 210.0, "x1": 220.0, "y1": 226.0},
                    "reading_order": 5,
                    "heading_level": 1,
                    "font_size": 12.0
                },
                {
                    "block_id": "b6",
                    "page": 1,
                    "role": "body_paragraph",
                    "text": "Osteoarthritis leads to progressive cartilage degeneration.",
                    "bbox": {"space": "pdf_user", "x0": 54.0, "y0": 234.0, "x1": 540.0, "y1": 265.0},
                    "reading_order": 6,
                    "font_size": 10.0
                },
                {
                    "block_id": "b7",
                    "page": 2,
                    "role": "figure_asset",
                    "text": "",
                    "owner_id": "fig_1",
                    "bbox": {"space": "pdf_user", "x0": 60.0, "y0": 100.0, "x1": 520.0, "y1": 340.0},
                    "reading_order": 7
                },
                {
                    "block_id": "b8",
                    "page": 2,
                    "role": "figure_caption",
                    "text": "Figure 1. Electrical stimulation bioreactor architecture.",
                    "owner_id": "fig_1",
                    "bbox": {"space": "pdf_user", "x0": 60.0, "y0": 350.0, "x1": 520.0, "y1": 376.0},
                    "reading_order": 8
                }
            ]
        });
        fs::write(
            tmp.join("derived").join("resolved_document.json"),
            serde_json::to_string_pretty(&resolved).unwrap(),
        )
        .unwrap();

        let fig_inv = json!([
            {
                "figure_id": "fig_1",
                "page": 2,
                "label": "Figure 1",
                "image_path": "figures/fig_1.png",
                "asset_block_ids": ["b7"],
                "caption_block_ids": ["b8"]
            }
        ]);
        fs::write(
            tmp.join("derived").join("figure_inventory.json"),
            serde_json::to_string_pretty(&fig_inv).unwrap(),
        )
        .unwrap();

        let cache = json!({
            "target_lang": "zh",
            "entries": {
                "t1": {"source": "Electrical Stimulation Promotes Articular Cartilage Repair", "target": "电刺激促进关节软骨修复"},
                "h1": {"source": "1. Introduction", "target": "1. 引言"},
                "c1": {"source": "Figure 1. Electrical stimulation bioreactor architecture.", "target": "图1. 电刺激生物反应器结构示意图。"}
            }
        });
        let cache_path = tmp.join("trans-cache.zh.json");
        fs::write(&cache_path, serde_json::to_string_pretty(&cache).unwrap()).unwrap();

        let opts = LoadOptions {
            cache_path: Some(cache_path),
            pmc_xml_path: None,
            target_lang: Some("zh".into()),
            layout: HtmlLayout::Journal,
            embed_obsidian: true,
        };
        let doc = load_and_reconstruct(&tmp, &opts).unwrap();

        // 1. Title NEVER concatenates author list, and authors are preserved cleanly in `meta.authors`.
        assert_eq!(
            doc.meta.title.source,
            "Electrical Stimulation Promotes Articular Cartilage Repair"
        );
        assert!(
            !doc.meta.title.source.contains("Wei Zhang"),
            "h1 must not absorb authors: {}",
            doc.meta.title.source
        );
        assert!(
            doc.meta.authors.len() >= 10,
            "demoted authors should populate meta.authors: {:?}",
            doc.meta.authors
        );

        // 2. Duplicate synthetic `引言` + `1. 引言` collapsed into single section.
        assert_eq!(
            doc.sections.len(),
            1,
            "sections should not duplicate Introduction + 1. Introduction: {:?}",
            doc.sections
                .iter()
                .map(|s| &s.title.source)
                .collect::<Vec<_>>()
        );
        assert_eq!(doc.sections[0].title.source, "1. Introduction");

        // 3. Rendered HTML checks: no `Figure 1 图1.`, AsterLab #8 Darkroom CSS, section-scoped Journal 2-col CSS.
        let html = emit_html_with_options(&doc, HtmlLayout::Journal, true);
        assert!(
            !html.contains(
                "Figure 1</strong> <span class=\"pf-zh\"><strong class=\"pf-fig-label\">图1."
            ) && !html.contains("Figure 1 图1."),
            "figure caption must not double-prefix `Figure 1 图1.`"
        );
        assert!(
            html.contains("<strong class=\"pf-fig-label\">图1.</strong>"),
            "zh figure caption should cleanly bold single 图1. prefix"
        );
        assert!(
            html.contains("html[data-theme=\"dark\"] figure img")
                && html.contains("opacity: 0.86")
                && html.contains("transition: opacity 150ms ease")
                && html.contains("#0b0c0e"),
            "missing AsterLab #8 Darkroom figure dimming CSS"
        );
        assert!(
            html.contains("html[data-layout=\"journal\"] .pf-sec")
                && html.contains("column-fill: auto"),
            "Journal 2-Col CSS must use section-scoped column-fill: auto"
        );
        assert!(
            !html.contains("html[data-layout=\"journal\"] .pf-body-flow {\n    column-count: 2;"),
            "Journal 2-Col CSS must NOT span column-count: 2 across entire body-flow"
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
