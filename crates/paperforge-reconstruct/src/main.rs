//! Standalone CLI for `paperforge-reconstruct`.
//!
//! Usage:
//!   paperforge-reconstruct (--bundle <DIR> | --input-xml <FILE> | --input-html <FILE> | --auto-dir <DIR>)
//!     --out-dir <DIR>
//!     [--cache <trans-cache.zh.json>] [--pmc-xml <article.xml>]
//!     [--format all|jats|html|tables] [--layout zen|journal] [--embed-obsidian] [--json]

use paperforge_reconstruct::{
    discover_candidates_in_dir, load_academic_html_file, load_and_reconstruct, load_jats_xml_file,
    reconstruct_auto, write_artifacts_to_dir, AutoRouteDecision, HtmlLayout, LoadOptions,
    OutputFormat,
};
use serde_json::json;
use std::env;
use std::path::PathBuf;
use std::process;

fn print_usage() {
    eprintln!(
        "paperforge-reconstruct {}\n\n\
         Usage:\n  \
           paperforge-reconstruct (--bundle <DIR> | --input-xml <FILE> | --input-html <FILE> | --auto-dir <DIR>) --out-dir <OUT_DIR> [OPTIONS]\n\n\
         Inputs (choose one):\n  \
           --bundle <DIR>       PaperForge-ocr bundle directory (.pfocr-bundle)\n  \
           --input-xml <FILE>   Native NISO JATS / NLM / PMC XML file\n  \
           --input-html <FILE>  Clean academic HTML file (validated by anti-snapshot quality gate)\n  \
           --auto-dir <DIR>     Auto-discover XML/HTML/.pfocr-bundle in <DIR> and route highest-fidelity source\n\n\
         Options:\n  \
           --out-dir <DIR>      Output directory for article.jats.xml, article.html, tables/\n  \
           --cache <JSON>       Optional paperforge-trans trans-cache.<lang>.json for bilingual output\n  \
           --pmc-xml <XML>      Optional publisher/PMC JATS XML for high-fidelity metadata fusion (with --bundle)\n  \
           --format <FMT>       all (default) | jats | html | tables\n  \
           --layout <NAME>      Initial HTML layout: zen (default, Obsidian focus) | journal (2-col >=860px)\n  \
           --lang <CODE>        Target language hint (default: auto from cache or zh)\n  \
           --embed-obsidian     Emit data-embed=\"obsidian\" and host postMessage bridge mode\n  \
           --json               Print machine-readable JSON summary to stdout\n  \
           -h, --help           Show help",
        env!("CARGO_PKG_VERSION")
    );
}

enum InputMode {
    Bundle(PathBuf),
    Xml(PathBuf),
    Html(PathBuf),
    AutoDir(PathBuf),
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        print_usage();
        process::exit(0);
    }

    let mut input_mode: Option<InputMode> = None;
    let mut out_dir: Option<PathBuf> = None;
    let mut cache_path: Option<PathBuf> = None;
    let mut pmc_xml_path: Option<PathBuf> = None;
    let mut format = OutputFormat::All;
    let mut layout = HtmlLayout::Zen;
    let mut target_lang: Option<String> = None;
    let mut embed_obsidian = false;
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
            "--bundle" | "-b" => {
                input_mode = Some(InputMode::Bundle(PathBuf::from(next(&mut i, a))))
            }
            "--input-xml" => input_mode = Some(InputMode::Xml(PathBuf::from(next(&mut i, a)))),
            "--input-html" => input_mode = Some(InputMode::Html(PathBuf::from(next(&mut i, a)))),
            "--auto-dir" => input_mode = Some(InputMode::AutoDir(PathBuf::from(next(&mut i, a)))),
            "--out-dir" | "-o" => out_dir = Some(PathBuf::from(next(&mut i, a))),
            "--cache" => cache_path = Some(PathBuf::from(next(&mut i, a))),
            "--pmc-xml" => pmc_xml_path = Some(PathBuf::from(next(&mut i, a))),
            "--lang" => target_lang = Some(next(&mut i, a)),
            "--embed-obsidian" => embed_obsidian = true,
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

    let Some(input_mode) = input_mode else {
        eprintln!("error: one of --bundle, --input-xml, --input-html, or --auto-dir is required");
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
        embed_obsidian,
    };

    let mut route_decision: Option<AutoRouteDecision> = None;
    let doc_res = match input_mode {
        InputMode::Bundle(dir) => load_and_reconstruct(&dir, &opts),
        InputMode::Xml(file) => load_jats_xml_file(&file, &opts),
        InputMode::Html(file) => load_academic_html_file(&file, &opts),
        InputMode::AutoDir(dir) => {
            let candidates = discover_candidates_in_dir(&dir);
            reconstruct_auto(&candidates, &opts).map(|(doc, dec)| {
                route_decision = Some(dec);
                doc
            })
        }
    };

    let doc = match doc_res {
        Ok(d) => d,
        Err(e) => {
            eprintln!("error: {e}");
            process::exit(1);
        }
    };

    match write_artifacts_to_dir(&doc, &out_dir, &opts, format) {
        Ok(art) => {
            if json_out {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "ok": true,
                        "source_kind": doc.meta.source_kind,
                        "route_decision": route_decision,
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
                    "reconstructed source={} pages={} sections={} paragraphs={} tables={} figures={} model_roles={} model_merges={} translated={} out={}",
                    doc.meta.source_kind,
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
