//! Standalone CLI for `paperforge-reconstruct`.
//!
//! Usage:
//!   paperforge-reconstruct --bundle <DIR> --out-dir <DIR>
//!     [--cache <trans-cache.zh.json>] [--pmc-xml <article.xml>]
//!     [--format all|jats|html|tables] [--json]

use paperforge_reconstruct::{reconstruct_to_dir, HtmlLayout, LoadOptions, OutputFormat};
use serde_json::json;
use std::env;
use std::path::PathBuf;
use std::process;

fn print_usage() {
    eprintln!(
        "paperforge-reconstruct {}\n\n\
         Usage:\n  \
           paperforge-reconstruct --bundle <OCR_BUNDLE_DIR> --out-dir <OUT_DIR> [OPTIONS]\n\n\
         Options:\n  \
           --bundle <DIR>       PaperForge-ocr bundle directory (.pfocr-bundle)\n  \
           --out-dir <DIR>      Output directory for article.jats.xml, article.html, tables/\n  \
           --cache <JSON>       Optional paperforge-trans trans-cache.<lang>.json for bilingual output\n  \
           --pmc-xml <XML>      Optional publisher/PMC JATS XML for high-fidelity metadata fusion\n  \
           --format <FMT>       all (default) | jats | html | tables\n  \
           --layout <NAME>      Initial HTML layout: zen (default, Obsidian focus) | journal (2-col >=860px)\n  \
           --lang <CODE>        Target language hint (default: auto from cache or zh)\n  \
           --json               Print machine-readable JSON summary to stdout\n  \
           -h, --help           Show help",
        env!("CARGO_PKG_VERSION")
    );
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        print_usage();
        process::exit(0);
    }

    let mut bundle: Option<PathBuf> = None;
    let mut out_dir: Option<PathBuf> = None;
    let mut cache_path: Option<PathBuf> = None;
    let mut pmc_xml_path: Option<PathBuf> = None;
    let mut format = OutputFormat::All;
    let mut layout = HtmlLayout::Zen;
    let mut target_lang: Option<String> = None;
    let mut json_out = false;

    let mut i = 0usize;
    while i < args.len() {
        let a = args[i].as_str();
        let next = |idx: &mut usize, flag: &str| -> String {
            *idx += 1;
            args.get(*idx).cloned().unwrap_or_else(|| {
                eprintln!("error: missing value for {flag}");
                process::exit(2);
            })
        };
        match a {
            "--bundle" | "-b" => bundle = Some(PathBuf::from(next(&mut i, a))),
            "--out-dir" | "-o" => out_dir = Some(PathBuf::from(next(&mut i, a))),
            "--cache" => cache_path = Some(PathBuf::from(next(&mut i, a))),
            "--pmc-xml" => pmc_xml_path = Some(PathBuf::from(next(&mut i, a))),
            "--lang" => target_lang = Some(next(&mut i, a)),
            "--format" => {
                let raw = next(&mut i, a);
                format = OutputFormat::parse(&raw).unwrap_or_else(|e| {
                    eprintln!("error: {e}");
                    process::exit(2);
                });
            }
            "--layout" => {
                let raw = next(&mut i, a);
                layout = HtmlLayout::parse(&raw).unwrap_or_else(|e| {
                    eprintln!("error: {e}");
                    process::exit(2);
                });
            }
            "--json" => json_out = true,
            other => {
                eprintln!("error: unexpected argument '{other}'");
                process::exit(2);
            }
        }
        i += 1;
    }

    let Some(bundle) = bundle else {
        eprintln!("error: --bundle <DIR> is required");
        process::exit(2);
    };
    let Some(out_dir) = out_dir else {
        eprintln!("error: --out-dir <DIR> is required");
        process::exit(2);
    };

    let opts = LoadOptions {
        cache_path,
        pmc_xml_path,
        target_lang,
        layout,
    };

    match reconstruct_to_dir(&bundle, &out_dir, &opts, format) {
        Ok(art) => {
            if json_out {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "ok": true,
                        "ir_json": art.ir_json,
                        "jats_xml": art.jats_xml,
                        "html": art.html,
                        "tables": art.table_files,
                        "stats": art.stats,
                    }))
                    .unwrap()
                );
            } else {
                println!(
                    "reconstructed pages={} sections={} paragraphs={} tables={} figures={} model_roles={} model_merges={} translated={} out={}",
                    art.stats.page_count,
                    art.stats.section_count,
                    art.stats.paragraph_count,
                    art.stats.table_count,
                    art.stats.figure_count,
                    art.stats.model_calibrated_roles,
                    art.stats.model_merged_paragraphs,
                    art.stats.translated_nodes,
                    out_dir.display()
                );
            }
        }
        Err(e) => {
            eprintln!("error: {e}");
            process::exit(1);
        }
    }
}
