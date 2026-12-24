//! Obsidian-Ready Publication-Grade HTML5 Academic Reader (`article.html`).
//!
//! Designed around real Obsidian center-pane geometry (`650px–950px`) using CSS
//! Container Queries (`@container pf-reader`) rather than bloated fullscreen
//! website sidebars (which duplicate Obsidian's Companion Sidebar):
//!
//! - **`zen` (Default — 极简专注)**：Zero duplicate sidebars, 62ch golden measure,
//!   inline bold abstract run-in labels, classic academic three-line tables,
//!   ultra-calm Light/Dark palette inspired by Anomaly Darkline & iA Writer.
//! - **`journal` (期刊双栏)**：Container-query-aware two-column journal layout
//!   (`@container (inline-size >= 860px)` -> true `column-count: 2` with
//!   `column-span: all` for masthead, abstract, section headings & wide tables;
//!   gracefully adapts to single-column when the pane narrows).
//!
//! Coherent 3-mode bilingual strategy (`中文` | `双语` | `原文`):
//! - **`中文` (Default)**：100% clean Chinese prose; hold `Alt` or click any
//!   paragraph's subtle `EN` tag to peek the aligned English sentence in-place.
//! - **`双语`**：Quiet interleaved vertical pairing (primary Chinese + softer
//!   secondary English directly beneath, zero blockquote bars, hover-brighten).
//! - **`原文`**：100% pure English scholarly typography.

use crate::model::{
    AbstractSection, BilingualText, BodyElement, DocumentIr, FigureNode, SectionNode, TableNode,
};
use crate::table::{table_to_csv, table_to_markdown};

/// Reading layout mode (`zen` single-column focus default; `journal` responsive 2-column).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum HtmlLayout {
    #[default]
    Zen,
    Journal,
}

impl HtmlLayout {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Zen => "zen",
            Self::Journal => "journal",
        }
    }

    pub fn parse(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "zen" | "editorial" | "single" | "focus" => Ok(Self::Zen),
            "journal" | "two-column" | "2col" => Ok(Self::Journal),
            other => Err(format!(
                "unsupported layout '{other}' (expected zen|journal)"
            )),
        }
    }
}

fn esc_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn emit_bilingual_inline(bt: &BilingualText) -> String {
    let en = esc_html(&bt.source);
    if let Some(zh) = &bt.translated {
        format!(
            "<span class=\"pf-zh\">{}</span><span class=\"pf-en\">{en}</span>",
            esc_html(zh)
        )
    } else {
        format!("<span class=\"pf-only-en\">{en}</span>")
    }
}

fn emit_abstract_item(out: &mut String, idx: usize, abs: &AbstractSection) {
    let id = format!("abs-{}", idx + 1);
    let bids = abs.provenance.block_ids.join(",");
    let en_lead = abs
        .heading
        .as_ref()
        .map(|h| {
            format!(
                "<strong class=\"pf-runin\">{}: </strong>",
                esc_html(&h.source)
            )
        })
        .unwrap_or_default();
    let zh_lead = abs
        .heading
        .as_ref()
        .map(|h| {
            let lbl = h.translated.as_deref().unwrap_or(&h.source);
            format!("<strong class=\"pf-runin\">{}：</strong>", esc_html(lbl))
        })
        .unwrap_or_default();

    let en_body = esc_html(&abs.text.source);
    if let Some(zh_body) = &abs.text.translated {
        out.push_str(&format!(
            "      <div class=\"pf-bi-block pf-abs-item\" id=\"{}\" data-page=\"{}\" data-blocks=\"{}\">\n\
             <p class=\"pf-zh\">{zh_lead}{}<button type=\"button\" class=\"pf-peek-btn\" aria-label=\"查看英文原文\" title=\"查看/隐藏原文 (或按住 Alt)\">EN</button></p>\n\
             <p class=\"pf-en\">{en_lead}{en_body}</p>\n\
             </div>\n",
            esc_html(&id),
            abs.provenance.page,
            esc_html(&bids),
            esc_html(zh_body),
        ));
    } else {
        out.push_str(&format!(
            "      <div class=\"pf-bi-block pf-mono pf-abs-item\" id=\"{}\" data-page=\"{}\" data-blocks=\"{}\">\n\
             <p class=\"pf-only-en\">{en_lead}{en_body}</p>\n\
             </div>\n",
            esc_html(&id),
            abs.provenance.page,
            esc_html(&bids),
        ));
    }
}

fn emit_bilingual_block(
    id: &str,
    cls: &str,
    bt: &BilingualText,
    page: u32,
    bids: &[String],
) -> String {
    let data_attrs = format!(
        "id=\"{}\" data-page=\"{page}\" data-blocks=\"{}\"",
        esc_html(id),
        esc_html(&bids.join(","))
    );
    let en = esc_html(&bt.source);
    if let Some(zh) = &bt.translated {
        format!(
            "<div class=\"pf-bi-block {cls}\" {data_attrs}>\
             <p class=\"pf-zh\">{}<button type=\"button\" class=\"pf-peek-btn\" aria-label=\"查看英文原文\" title=\"查看/隐藏原文 (或按住 Alt)\">EN</button></p>\
             <p class=\"pf-en\">{en}</p>\
             </div>\n",
            esc_html(zh)
        )
    } else {
        format!(
            "<div class=\"pf-bi-block pf-mono {cls}\" {data_attrs}>\
             <p class=\"pf-only-en\">{en}</p>\
             </div>\n"
        )
    }
}

fn emit_table_html(out: &mut String, tbl: &TableNode) {
    let cap_id = format!("{}-cap", tbl.id);
    let csv_en = table_to_csv(tbl, false);
    let csv_zh = table_to_csv(tbl, true);
    let md_zh = table_to_markdown(tbl, true);

    out.push_str(&format!(
        "<figure class=\"pf-table-wrap\" id=\"{}\" data-page=\"{}\" data-blocks=\"{}\">\n",
        esc_html(&tbl.id),
        tbl.provenance.page,
        esc_html(&tbl.provenance.block_ids.join(","))
    ));
    out.push_str("  <figcaption class=\"pf-table-cap\">\n");
    out.push_str(&format!(
        "    <div class=\"pf-table-title\" id=\"{}\">",
        esc_html(&cap_id)
    ));
    if let Some(cap) = &tbl.caption {
        out.push_str(&emit_bilingual_inline(cap));
    } else {
        out.push_str(&esc_html(&tbl.label));
    }
    out.push_str("</div>\n");
    out.push_str(&format!(
        "    <div class=\"pf-table-tools\">\
         <button type=\"button\" class=\"pf-micro-btn\" data-copy=\"{}\">CSV</button>\
         <button type=\"button\" class=\"pf-micro-btn\" data-copy=\"{}\">MD</button>\
         <button type=\"button\" class=\"pf-micro-btn\" data-copy=\"{}\">EN</button>\
         </div>\n",
        esc_html(&csv_zh),
        esc_html(&md_zh),
        esc_html(&csv_en),
    ));
    out.push_str("  </figcaption>\n");
    out.push_str(&format!(
        "  <div class=\"pf-table-scroll\" tabindex=\"0\" role=\"region\" aria-labelledby=\"{}\">\n    <table class=\"pf-table\">\n",
        esc_html(&cap_id)
    ));

    let header_rows: Vec<_> = tbl.rows.iter().filter(|r| r.is_header).collect();
    let body_rows: Vec<_> = tbl.rows.iter().filter(|r| !r.is_header).collect();
    if !header_rows.is_empty() {
        out.push_str("      <thead>\n");
        for row in header_rows {
            out.push_str("        <tr>");
            for cell in &row.cells {
                let cs = if cell.colspan > 1 {
                    format!(" colspan=\"{}\"", cell.colspan)
                } else {
                    String::new()
                };
                let rs = if cell.rowspan > 1 {
                    format!(" rowspan=\"{}\"", cell.rowspan)
                } else {
                    String::new()
                };
                out.push_str(&format!(
                    "<th scope=\"col\"{cs}{rs}>{}</th>",
                    emit_bilingual_inline(&cell.text)
                ));
            }
            out.push_str("</tr>\n");
        }
        out.push_str("      </thead>\n");
    }
    out.push_str("      <tbody>\n");
    for row in body_rows {
        let cls = if row.is_group_row {
            " class=\"pf-group-row\""
        } else {
            ""
        };
        out.push_str(&format!("        <tr{cls}>"));
        for (ci, cell) in row.cells.iter().enumerate() {
            let cs = if cell.colspan > 1 {
                format!(" colspan=\"{}\"", cell.colspan)
            } else {
                String::new()
            };
            let rs = if cell.rowspan > 1 {
                format!(" rowspan=\"{}\"", cell.rowspan)
            } else {
                String::new()
            };
            if ci == 0 && !row.is_group_row && !cell.is_numeric {
                let th_cls = if cell.is_bold {
                    " class=\"lbl bold\""
                } else {
                    " class=\"lbl\""
                };
                out.push_str(&format!(
                    "<th scope=\"row\"{cs}{rs}{th_cls}>{}</th>",
                    emit_bilingual_inline(&cell.text)
                ));
            } else {
                let td_cls = if cell.is_numeric {
                    " class=\"num\""
                } else if cell.is_bold {
                    " class=\"lbl bold\""
                } else {
                    " class=\"lbl\""
                };
                out.push_str(&format!(
                    "<td{cs}{rs}{td_cls}>{}</td>",
                    emit_bilingual_inline(&cell.text)
                ));
            }
        }
        out.push_str("</tr>\n");
    }
    out.push_str("      </tbody>\n    </table>\n  </div>\n");
    if let Some(fn_txt) = &tbl.footnote {
        out.push_str(&format!(
            "  <div class=\"pf-table-foot\">{}</div>\n",
            emit_bilingual_inline(fn_txt)
        ));
    }
    out.push_str("</figure>\n");
}

fn emit_figure_html(out: &mut String, fig: &FigureNode) {
    out.push_str(&format!(
        "<figure class=\"pf-fig-wrap\" id=\"{}\" data-page=\"{}\">\n",
        esc_html(&fig.id),
        fig.provenance.page
    ));
    if let Some(img) = &fig.image_path {
        out.push_str(&format!(
            "  <img src=\"{}\" alt=\"{}\" loading=\"lazy\"/>\n",
            esc_html(img),
            esc_html(&fig.label)
        ));
    }
    out.push_str("  <figcaption>");
    out.push_str(&format!(
        "<strong class=\"pf-fig-label\">{}</strong> ",
        esc_html(&fig.label)
    ));
    if let Some(cap) = &fig.caption {
        out.push_str(&emit_bilingual_inline(cap));
    }
    out.push_str("</figcaption>\n</figure>\n");
}

fn emit_section_html(out: &mut String, sec: &SectionNode) {
    let htag = match sec.level {
        1 => "h2",
        2 => "h3",
        _ => "h4",
    };
    out.push_str(&format!(
        "<section class=\"pf-sec\" id=\"{}\" data-page=\"{}\">\n",
        esc_html(&sec.id),
        sec.provenance.page
    ));
    out.push_str(&format!(
        "  <{htag} class=\"pf-sec-title\">{}</{htag}>\n",
        emit_bilingual_inline(&sec.title)
    ));
    for el in &sec.elements {
        match el {
            BodyElement::Paragraph {
                id,
                text,
                provenance,
            } => out.push_str(&emit_bilingual_block(
                id,
                "pf-para",
                text,
                provenance.page,
                &provenance.block_ids,
            )),
            BodyElement::Callout {
                id,
                title,
                items,
                provenance,
            } => {
                if items.is_empty() {
                    continue;
                }
                out.push_str(&format!(
                    "<aside class=\"pf-callout-card\" id=\"{}\" data-page=\"{}\">\n",
                    esc_html(id),
                    provenance.page
                ));
                if let Some(t) = title {
                    out.push_str(&format!(
                        "  <div class=\"pf-callout-title\">{}</div>\n",
                        emit_bilingual_inline(t)
                    ));
                }
                for (i, item) in items.iter().enumerate() {
                    if let Some(sh) = &item.subheading {
                        out.push_str(&format!(
                            "  <div class=\"pf-callout-sub\">{}</div>\n",
                            emit_bilingual_inline(sh)
                        ));
                    }
                    let cls = if item.is_bullet {
                        "pf-callout-item pf-callout-bullet"
                    } else {
                        "pf-callout-item"
                    };
                    out.push_str(&emit_bilingual_block(
                        &format!("{id}-{}", i + 1),
                        cls,
                        &item.text,
                        item.provenance.page,
                        &item.provenance.block_ids,
                    ));
                }
                out.push_str("</aside>\n");
            }
            BodyElement::Table(tbl) => emit_table_html(out, tbl),
            BodyElement::Figure(fig) => emit_figure_html(out, fig),
            BodyElement::Footnote {
                id,
                text,
                provenance,
            } => out.push_str(&emit_bilingual_block(
                id,
                "pf-footnote",
                text,
                provenance.page,
                &provenance.block_ids,
            )),
        }
    }
    for sub in &sec.subsections {
        emit_section_html(out, sub);
    }
    out.push_str("</section>\n");
}

/// Emit standalone HTML5 with the default layout (`Zen` minimalist focus).
pub fn emit_html(doc: &DocumentIr) -> String {
    emit_html_with_options(doc, HtmlLayout::Zen, false)
}

/// Emit standalone HTML5 pinned to an initial layout (`zen` | `journal`).
pub fn emit_html_with_layout(doc: &DocumentIr, initial_layout: HtmlLayout) -> String {
    emit_html_with_options(doc, initial_layout, false)
}

/// Emit HTML5 with explicit initial layout and optional Obsidian iframe embed mode
/// (`data-embed="obsidian"` + bidirectional `postMessage` host bridge).
pub fn emit_html_with_options(
    doc: &DocumentIr,
    initial_layout: HtmlLayout,
    embed_obsidian: bool,
) -> String {
    let has_trans = doc.stats.translated_nodes > 0;
    let default_mode = if has_trans { "zh" } else { "en" };
    let mut out = String::with_capacity(110 * 1024);

    out.push_str("<!DOCTYPE html>\n<html lang=\"zh-CN\" data-layout=\"");
    out.push_str(initial_layout.as_str());
    out.push_str("\" data-mode=\"");
    out.push_str(default_mode);
    out.push('"');
    if embed_obsidian {
        out.push_str(" data-embed=\"obsidian\"");
    }
    out.push_str(">\n<head>\n<meta charset=\"UTF-8\">\n");
    out.push_str("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">\n");
    out.push_str("<meta name=\"color-scheme\" content=\"light dark\">\n");
    out.push_str("<script>try{var s=localStorage.getItem('pf-color-scheme');if(s==='light'||s==='dark'){document.querySelector('meta[name=\"color-scheme\"]').content=s;}}catch(e){}</script>\n");
    out.push_str(&format!(
        "<title>{}</title>\n",
        esc_html(
            doc.meta
                .title
                .translated
                .as_deref()
                .unwrap_or(&doc.meta.title.source)
        )
    ));
    out.push_str(HTML_CSS);
    out.push_str("</head>\n<body>\n");

    // Whisper-quiet floating capsule controls (no full-width heavy navbar; hidden automatically when `data-embed="obsidian"`)
    out.push_str("<div class=\"pf-float-bar\" role=\"toolbar\" aria-label=\"阅读视图控制\">\n");
    out.push_str("  <div class=\"pf-pill-group\" role=\"tablist\" aria-label=\"版式\">\n");
    for (key, label) in [("zen", "专注"), ("journal", "期刊双栏")] {
        let act = if key == initial_layout.as_str() {
            " class=\"active\" aria-selected=\"true\""
        } else {
            " aria-selected=\"false\""
        };
        out.push_str(&format!(
            "    <button type=\"button\" role=\"tab\" data-set-layout=\"{key}\"{act}>{label}</button>\n"
        ));
    }
    out.push_str("  </div>\n");
    if has_trans {
        out.push_str("  <span class=\"pf-sep\" aria-hidden=\"true\"></span>\n");
        out.push_str("  <div class=\"pf-pill-group\" role=\"tablist\" aria-label=\"语言\">\n");
        for (key, label) in [("zh", "中文"), ("bilingual", "双语"), ("en", "原文")] {
            let act = if key == default_mode {
                " class=\"active\" aria-selected=\"true\""
            } else {
                " aria-selected=\"false\""
            };
            out.push_str(&format!(
                "    <button type=\"button\" role=\"tab\" data-set-mode=\"{key}\"{act}>{label}</button>\n"
            ));
        }
        out.push_str("  </div>\n");
    }
    out.push_str("  <span class=\"pf-sep\" aria-hidden=\"true\"></span>\n");
    out.push_str(
        "  <button type=\"button\" id=\"pf-theme-btn\" class=\"pf-icon-btn\" aria-label=\"切换浅色或深色\" title=\"浅色 / 深色\">\n\
         <svg class=\"pf-ico-sun\" width=\"14\" height=\"14\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.5\" stroke-linecap=\"round\"><circle cx=\"8\" cy=\"8\" r=\"3\"/><path d=\"M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1\"/></svg>\n\
         <svg class=\"pf-ico-moon\" width=\"14\" height=\"14\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.5\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M13.2 10.2A5.6 5.6 0 0 1 5.8 2.8a5.6 5.6 0 1 0 7.4 7.4Z\"/></svg>\n\
         </button>\n",
    );
    out.push_str("</div>\n");

    // Container-query root (`container-name: pf-reader`) — adapts seamlessly to Obsidian center pane!
    out.push_str("<div class=\"pf-reader-host\">\n");
    out.push_str("  <article class=\"pf-article\">\n");

    // Clean Editorial Masthead & Title
    out.push_str("    <header class=\"pf-header\">\n");
    out.push_str("      <div class=\"pf-meta-row\">");
    if let Some(j) = &doc.meta.journal {
        out.push_str(&format!(
            "<span class=\"pf-journal\">{}</span>",
            esc_html(j)
        ));
    }
    if let Some(y) = &doc.meta.year {
        out.push_str(&format!("<span>{}</span>", esc_html(y)));
    }
    if let Some(d) = &doc.meta.doi {
        out.push_str(&format!(
            "<a href=\"https://doi.org/{}\" target=\"_blank\" rel=\"noopener\">{}</a>",
            esc_html(d),
            esc_html(d)
        ));
    }
    out.push_str(&format!(
        "<span class=\"pf-meta-stat\">{} 页 · {} 表</span>",
        doc.stats.page_count, doc.stats.table_count
    ));
    out.push_str("</div>\n");

    out.push_str(&format!(
        "      <h1 class=\"pf-title\">{}</h1>\n",
        emit_bilingual_inline(&doc.meta.title)
    ));
    if !doc.meta.authors.is_empty() {
        out.push_str(&format!(
            "      <div class=\"pf-authors\">{}</div>\n",
            esc_html(&doc.meta.authors.join(" · "))
        ));
    }
    out.push_str("    </header>\n");

    // Structured Abstract (inline bold run-in labels — zero duplicate English+Chinese labels!)
    if !doc.abstract_sections.is_empty() {
        out.push_str("    <section class=\"pf-abstract\" id=\"abstract\" aria-label=\"摘要\">\n");
        for (i, abs) in doc.abstract_sections.iter().enumerate() {
            emit_abstract_item(&mut out, i, abs);
        }
        out.push_str("    </section>\n");
    }

    // Body prose + tables + figures (responsive 2-column in `journal` when container >= 860px)
    out.push_str("    <div class=\"pf-body-flow\">\n");
    for sec in &doc.sections {
        emit_section_html(&mut out, sec);
    }
    out.push_str("    </div>\n");

    // References
    if !doc.references.is_empty() {
        out.push_str("    <section class=\"pf-refs\" id=\"references\">\n      <h2><span class=\"pf-zh\">参考文献</span><span class=\"pf-en\">References</span></h2>\n      <ol>\n");
        for r in &doc.references {
            out.push_str(&format!(
                "        <li id=\"{}\" data-page=\"{}\">{}</li>\n",
                esc_html(&r.id),
                r.provenance.page,
                esc_html(&r.text)
            ));
        }
        out.push_str("      </ol>\n    </section>\n");
    }

    out.push_str("  </article>\n</div>\n");
    out.push_str(HTML_JS);
    out.push_str("</body>\n</html>\n");
    out
}

const HTML_CSS: &str = r#"<style>
:root {
  color-scheme: light dark;
  --bg: light-dark(#faf9f6, #141517);
  --surface: light-dark(#ffffff, #1b1d21);
  --surface-subtle: light-dark(#f3f3ef, #1e2025);
  --abstract-bg: light-dark(#f1f5f4, #182122);
  --ink: light-dark(#1a1b1e, #e4e5e8);
  --ink-secondary: light-dark(#4e545e, #9ca3af);
  --ink-muted: light-dark(#767d88, #707784);
  --hairline: light-dark(#e6e5e0, #282b32);
  --rule-strong: light-dark(#24272c, #c8cdd6);
  --accent: light-dark(#0f6d66, #3eb4aa);
  --accent-soft: light-dark(#e6f3f1, #162928);
  --selection-bg: light-dark(#cdeae6, #1e4b47);
  --serif-zh: "Source Han Serif SC", "Noto Serif SC", "Songti SC", "STSong", Georgia, serif;
  --serif-en: "Charter", "Newsreader", Georgia, "Times New Roman", serif;
  --sans: "Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
  --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
  accent-color: var(--accent);
  scrollbar-color: light-dark(#d0cfc9, #353942) transparent;
}
:root:has(> head > meta[name="color-scheme"][content="dark"]) { color-scheme: dark; }
:root:has(> head > meta[name="color-scheme"][content="light"]) { color-scheme: light; }

* { box-sizing: border-box; }
::selection { background: var(--selection-bg); color: var(--ink); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
a { color: var(--accent); text-underline-offset: 3px; text-decoration-thickness: 1px; }

body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--serif-zh);
  font-size: 16px;
  line-height: 1.84;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

/* === Theme icon visibility synced with effective color-scheme === */
.pf-ico-sun { display: none; }
.pf-ico-moon { display: block; }
@media (prefers-color-scheme: dark) {
  :root:not(:has(> head > meta[name="color-scheme"][content="light"])) .pf-ico-sun { display: block; }
  :root:not(:has(> head > meta[name="color-scheme"][content="light"])) .pf-ico-moon { display: none; }
}
:root:has(> head > meta[name="color-scheme"][content="dark"]) .pf-ico-sun { display: block; }
:root:has(> head > meta[name="color-scheme"][content="dark"]) .pf-ico-moon { display: none; }

/* === Whisper-Quiet Floating Capsule Bar (bottom-right, never overlaps titles/tables; hidden in Obsidian) === */
html[data-embed="obsidian"] .pf-float-bar { display: none; }
.pf-float-bar {
  position: fixed; bottom: 18px; right: 20px; z-index: 50;
  display: inline-flex; align-items: center; gap: 6px;
  padding: 4px 6px;
  background: color-mix(in srgb, var(--surface) 88%, transparent);
  backdrop-filter: blur(14px);
  border: 1px solid var(--hairline);
  border-radius: 999px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.08);
  font-family: var(--sans);
  opacity: 0.82;
  transition: opacity 160ms ease;
}
.pf-float-bar:hover, .pf-float-bar:focus-within { opacity: 1; }
.pf-pill-group { display: inline-flex; align-items: center; gap: 1px; }
.pf-pill-group button {
  border: 0; background: transparent; color: var(--ink-muted);
  font-family: var(--sans); font-size: 11.5px; font-weight: 500;
  padding: 4px 9px; border-radius: 999px; cursor: pointer;
  transition: color 120ms ease, background-color 120ms ease;
}
.pf-pill-group button:hover { color: var(--ink); }
.pf-pill-group button.active {
  background: var(--surface-subtle); color: var(--ink); font-weight: 600;
}
.pf-sep { width: 1px; height: 14px; background: var(--hairline); }
.pf-icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 26px; height: 26px; border: 0; border-radius: 999px;
  background: transparent; color: var(--ink-muted); cursor: pointer;
}
.pf-icon-btn:hover { background: var(--surface-subtle); color: var(--ink); }

/* === Container-Query Reader Host (Adapts natively to Obsidian 650-950px pane!) === */
.pf-reader-host {
  container-name: pf-reader;
  container-type: inline-size;
  width: 100%;
  min-height: 100vh;
}
.pf-article {
  max-width: 660px;
  margin: 0 auto;
  padding: 54px 32px 96px;
}

/* === Article Header === */
.pf-header { margin-bottom: 28px; }
.pf-meta-row {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px;
  font-family: var(--sans); font-size: 12px; color: var(--ink-muted);
  margin-bottom: 14px;
}
.pf-journal { color: var(--accent); font-weight: 650; }
.pf-meta-row a { color: var(--ink-muted); text-decoration: none; }
.pf-meta-row a:hover { color: var(--accent); text-decoration: underline; }
.pf-meta-stat { margin-left: auto; font-variant-numeric: tabular-nums; }
.pf-title {
  font-size: clamp(22px, 3.2cqi, 29px);
  line-height: 1.34;
  font-weight: 700;
  letter-spacing: -0.018em;
  margin: 0 0 12px;
  text-wrap: balance;
}
.pf-title .pf-en {
  display: block;
  font-family: var(--serif-en);
  font-size: 0.6em;
  font-weight: 500;
  line-height: 1.44;
  color: var(--ink-secondary);
  margin-top: 8px;
  letter-spacing: -0.005em;
}
.pf-authors {
  font-family: var(--sans);
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--ink-muted);
  padding-bottom: 18px;
  border-bottom: 1px solid var(--hairline);
}

/* === Structured Abstract (Inline Bold Run-In Labels, Zero Redundancy) === */
.pf-abstract {
  background: var(--abstract-bg);
  border-radius: 8px;
  padding: 18px 22px;
  margin: 0 0 34px;
}
.pf-abs-item { margin-bottom: 11px; }
.pf-abs-item:last-child { margin-bottom: 0; }
.pf-abs-item p { font-size: 14.8px; line-height: 1.76; }
.pf-runin { font-family: var(--sans); font-weight: 700; font-size: 0.94em; color: var(--ink); }

/* === Section Headings (Editorial Spacing Rhythm, No Clunky Underlines) === */
.pf-sec { margin-top: 38px; content-visibility: auto; contain-intrinsic-size: auto 340px; }
.pf-refs { content-visibility: auto; contain-intrinsic-size: auto 420px; }
.pf-sec-title {
  font-family: var(--sans);
  font-size: 17.5px;
  font-weight: 700;
  letter-spacing: -0.012em;
  color: var(--ink);
  margin: 0 0 12px;
  text-wrap: balance;
}
.pf-sec-title .pf-en {
  font-weight: 500; font-size: 13px; color: var(--ink-muted); margin-left: 8px;
}
h3.pf-sec-title { font-size: 15.5px; margin-top: 26px; }

/* === Paragraphs & Coherent 3-Mode Bilingual Strategy === */
.pf-bi-block { position: relative; margin: 0 0 18px; contain: layout style; }
.pf-bi-block p { margin: 0; text-wrap: pretty; }
.pf-bi-block p.pf-zh {
  font-family: var(--serif-zh);
  letter-spacing: 0.012em;
  text-align: justify;
}
.pf-bi-block p.pf-en,
.pf-bi-block p.pf-only-en {
  font-family: var(--serif-en);
  line-height: 1.72;
  hyphens: auto;
}

/* Subtle inline EN peek trigger inside Chinese paragraphs */
.pf-peek-btn {
  display: none;
  margin-left: 6px;
  padding: 0 5px;
  border: 1px solid var(--hairline);
  border-radius: 4px;
  background: transparent;
  color: var(--ink-muted);
  font-family: var(--sans);
  font-size: 10px;
  font-weight: 600;
  line-height: 1.55;
  vertical-align: 1px;
  cursor: pointer;
  opacity: 0;
  transition: opacity 140ms ease, color 120ms ease, border-color 120ms ease;
}
html[data-mode="zh"] .pf-peek-btn { display: inline-block; }
html[data-mode="zh"] .pf-bi-block:hover .pf-peek-btn,
html[data-mode="zh"] .pf-bi-block.pf-peek-open .pf-peek-btn { opacity: 0.9; }
.pf-peek-btn:hover,
.pf-bi-block.pf-peek-open .pf-peek-btn {
  color: var(--accent);
  border-color: var(--accent);
}

/* Mode 1: Pure Chinese (`zh`) — clean prose & tables; Alt-hold or click EN reveals aligned original */
html[data-mode="zh"] .pf-en { display: none !important; }
html[data-mode="zh"] .pf-bi-block.pf-peek-open .pf-en,
html[data-mode="zh"].pf-alt-peek .pf-bi-block:hover .pf-en {
  display: block !important;
  margin-top: 7px;
  padding: 8px 12px;
  border-radius: 6px;
  background: var(--surface-subtle);
  font-size: 13.8px;
  line-height: 1.62;
  color: var(--ink-secondary);
}

/* Mode 2: Interleaved Bilingual (`bilingual`) — zero blockquote bars, quiet typographic hierarchy */
html[data-mode="bilingual"] .pf-bi-block:not(.pf-mono) { margin-bottom: 22px; }
html[data-mode="bilingual"] .pf-bi-block:not(.pf-mono) .pf-en {
  display: block;
  margin-top: 5px;
  font-size: 13.8px;
  line-height: 1.62;
  color: var(--ink-muted);
  transition: color 160ms ease;
}
html[data-mode="bilingual"] .pf-bi-block:not(.pf-mono):hover .pf-en { color: var(--ink-secondary); }
html[data-mode="bilingual"] .pf-abs-item .pf-en { font-size: 13.2px; }

/* Mode 3: Pure English (`en`) — classic scholarly serif */
html[data-mode="en"] .pf-zh { display: none !important; }
html[data-mode="en"] .pf-title .pf-en {
  font-size: 1em; font-weight: 700; color: var(--ink); margin-top: 0; line-height: 1.28;
}
html[data-mode="en"] .pf-sec-title .pf-en {
  font-size: 1em; font-weight: 700; color: var(--ink); margin-left: 0;
}

.pf-callout-card {
  background: var(--surface-subtle);
  border: 1px solid var(--hairline);
  border-radius: 8px;
  padding: 16px 20px;
  margin: 22px 0;
}
.pf-callout-title {
  font-family: var(--sans);
  font-size: 13px;
  font-weight: 700;
  color: var(--accent);
  margin: 0 0 8px;
}
.pf-callout-title .pf-en { font-weight: 500; color: var(--ink-muted); margin-left: 6px; font-size: 12px; }
.pf-callout-sub {
  font-family: var(--sans);
  font-size: 12.5px;
  font-weight: 700;
  color: var(--ink);
  margin: 12px 0 6px;
  padding-top: 10px;
  border-top: 1px solid var(--hairline);
}
.pf-callout-sub .pf-en { font-weight: 500; color: var(--ink-muted); margin-left: 6px; font-size: 11.5px; }
.pf-callout-item { margin: 0 0 8px; font-size: 14.5px; line-height: 1.72; }
.pf-callout-item:last-child { margin-bottom: 0; }
.pf-callout-bullet { padding-left: 14px; position: relative; }
.pf-callout-bullet::before {
  content: "";
  position: absolute; left: 2px; top: 0.72em;
  width: 5px; height: 5px; border-radius: 1px;
  background: var(--accent);
}

/* === Publication-Grade Academic Three-Line Tables (三线表, Zero Heavy Cards) === */
.pf-table-wrap { margin: 30px 0; }
@container pf-reader (inline-size >= 760px) {
  html[data-layout="zen"] .pf-table-wrap {
    margin-inline: -36px;
  }
}
.pf-table-cap {
  display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
  margin-bottom: 8px;
  font-family: var(--sans);
}
.pf-table-title { font-size: 13.5px; font-weight: 650; color: var(--ink); line-height: 1.45; }
.pf-table-title .pf-en { display: block; font-size: 11.5px; font-weight: 400; color: var(--ink-muted); margin-top: 2px; }
.pf-table-tools {
  display: inline-flex; gap: 4px; flex-shrink: 0;
  opacity: 0.35; transition: opacity 150ms ease;
}
.pf-table-wrap:hover .pf-table-tools,
.pf-table-wrap:focus-within .pf-table-tools { opacity: 1; }
.pf-micro-btn {
  border: 1px solid var(--hairline); background: transparent; color: var(--ink-muted);
  font-family: var(--sans); font-size: 10.5px; font-weight: 500;
  padding: 2px 7px; border-radius: 4px; cursor: pointer;
}
.pf-micro-btn:hover { border-color: var(--accent); color: var(--accent); }
.pf-table-scroll {
  overflow-x: auto; max-inline-size: 100%;
  border-top: 1.5px solid var(--rule-strong);
  border-bottom: 1.5px solid var(--rule-strong);
}
.pf-table {
  width: 100%; border-collapse: separate; border-spacing: 0;
  font-family: var(--sans); font-size: 12px; font-variant-numeric: tabular-nums;
}
.pf-table thead th {
  background: var(--bg); color: var(--ink);
  border-bottom: 1px solid var(--rule-strong);
  padding: 6.5px 7px; text-align: left; font-weight: 650; line-height: 1.32;
}
.pf-table thead th .pf-en { display: block; font-size: 10.5px; font-weight: 400; color: var(--ink-muted); }
.pf-table tbody th, .pf-table tbody td {
  padding: 5.5px 7px; border-bottom: 1px solid color-mix(in srgb, var(--hairline) 75%, transparent);
  vertical-align: top; text-align: left; font-weight: 400;
}
.pf-table tbody tr:last-child th,
.pf-table tbody tr:last-child td { border-bottom: 0; }
.pf-table tbody th[scope="row"] {
  position: sticky; inset-inline-start: 0; z-index: 1;
  background: var(--bg); color: var(--ink);
}
.pf-table tbody td.num {
  text-align: right; white-space: nowrap; font-family: var(--mono); font-size: 11.8px;
}
.pf-table tbody th .pf-en, .pf-table tbody td.lbl .pf-en {
  display: block; font-size: 10.5px; color: var(--ink-muted);
}
.pf-table tbody .bold { font-weight: 650; }
.pf-table tbody tr.pf-group-row td {
  background: var(--accent-soft); color: var(--accent); font-weight: 650;
  padding: 5.5px 9px;
}
.pf-table-foot {
  margin-top: 8px; font-family: var(--sans); font-size: 12px;
  color: var(--ink-muted); line-height: 1.58;
}
.pf-table-foot .pf-en { display: block; margin-top: 3px; }

/* === Figures & References === */
.pf-fig-wrap { margin: 28px 0; }
.pf-fig-wrap img { max-width: 100%; height: auto; display: block; margin: 0 auto 10px; border-radius: 4px; }
.pf-fig-wrap figcaption { font-family: var(--sans); font-size: 12.5px; color: var(--ink-secondary); line-height: 1.6; }
.pf-refs { margin-top: 48px; padding-top: 20px; border-top: 1px solid var(--hairline); }
.pf-refs h2 { font-family: var(--sans); font-size: 15.5px; font-weight: 700; margin: 0 0 12px; }
.pf-refs ol { padding-left: 20px; font-family: var(--sans); font-size: 12px; color: var(--ink-muted); line-height: 1.62; }
.pf-refs li { margin-bottom: 5px; }

/* === Container-Query Responsive Journal Two-Column (`journal` >= 860px) === */
html[data-layout="journal"] .pf-article { max-width: 1060px; }
@container pf-reader (inline-size >= 860px) {
  html[data-layout="journal"] .pf-article {
    padding: 46px 52px 84px;
  }
  html[data-layout="journal"] .pf-header {
    border-top: 2px solid var(--rule-strong);
    padding-top: 14px;
  }
  html[data-layout="journal"] .pf-body-flow {
    column-count: 2;
    column-gap: 2.4rem;
    column-rule: 1px solid var(--hairline);
    font-size: 14.8px;
    line-height: 1.72;
  }
  html[data-layout="journal"] .pf-sec { margin-top: 0; }
  html[data-layout="journal"] .pf-sec-title {
    column-span: all;
    margin: 26px 0 12px;
    padding-bottom: 5px;
    border-bottom: 1px solid var(--hairline);
    font-size: 16.5px;
  }
  html[data-layout="journal"] .pf-table-wrap,
  html[data-layout="journal"] .pf-fig-wrap,
  html[data-layout="journal"] .pf-callout-card {
    column-span: all;
    break-inside: avoid;
    margin: 24px 0;
  }
  html[data-layout="journal"] .pf-bi-block {
    break-inside: avoid;
    margin-bottom: 12px;
  }
  html[data-layout="journal"] .pf-bi-block.pf-para p.pf-zh { text-indent: 2em; }
  html[data-layout="journal"] .pf-refs ol { column-count: 2; column-gap: 2.2rem; }
}

@container pf-reader (inline-size < 540px) {
  .pf-article { padding: 48px 18px 72px; }
  .pf-abstract { padding: 14px 16px; }
}

/* === Embedded Obsidian Highlight Overlays & Scroll Flash === */
.pf-hl-mark {
  background: light-dark(rgba(255, 224, 102, 0.55), rgba(212, 175, 55, 0.34));
  color: inherit;
  border-radius: 2px;
  padding: 0 1px;
}
.pf-hl-mark[data-hl-color="green"] { background: light-dark(rgba(134, 239, 172, 0.45), rgba(34, 197, 94, 0.30)); }
.pf-hl-mark[data-hl-color="blue"] { background: light-dark(rgba(147, 197, 253, 0.45), rgba(59, 130, 246, 0.32)); }
.pf-hl-mark[data-hl-color="pink"] { background: light-dark(rgba(249, 168, 212, 0.45), rgba(236, 72, 153, 0.30)); }
.pf-hl-mark[data-hl-color="purple"] { background: light-dark(rgba(216, 180, 254, 0.45), rgba(168, 85, 247, 0.32)); }
.pf-scroll-flash {
  background: var(--accent-soft);
  box-shadow: inset 3px 0 0 var(--accent);
  border-radius: 4px;
  padding-inline: 8px;
}
</style>
"#;

const HTML_JS: &str = r#"<script>
(() => {
  const root = document.documentElement;
  const meta = document.querySelector('meta[name="color-scheme"]');
  const mqDark = window.matchMedia('(prefers-color-scheme: dark)');

  function applyLayout(layout) {
    if (layout !== 'zen' && layout !== 'journal') return;
    root.setAttribute('data-layout', layout);
    document.querySelectorAll('[data-set-layout]').forEach(b => {
      const on = b.dataset.setLayout === layout;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function applyMode(mode) {
    if (mode !== 'zh' && mode !== 'bilingual' && mode !== 'en') return;
    root.setAttribute('data-mode', mode);
    document.querySelectorAll('[data-set-mode]').forEach(b => {
      const on = b.dataset.setMode === mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function applyTheme(theme) {
    if (!meta) return;
    if (theme === 'light' || theme === 'dark') {
      meta.content = theme;
      try { localStorage.setItem('pf-color-scheme', theme); } catch (_) {}
    } else if (theme === 'system') {
      meta.content = 'light dark';
      try { localStorage.removeItem('pf-color-scheme'); } catch (_) {}
    }
  }

  function clearHighlights() {
    document.querySelectorAll('mark.pf-hl-mark').forEach(mark => {
      const parent = mark.parentNode;
      if (!parent) return;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      parent.normalize();
    });
  }

  function wrapQuoteInElement(container, quote, id, color) {
    if (!container || !quote) return false;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (p && (p.closest('.pf-peek-btn') || p.closest('mark.pf-hl-mark'))) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) nodes.push(n);
    const makeMark = () => {
      const mark = document.createElement('mark');
      mark.className = 'pf-hl-mark';
      if (id) mark.setAttribute('data-hl-id', String(id));
      if (color) mark.setAttribute('data-hl-color', String(color));
      return mark;
    };
    for (const textNode of nodes) {
      const val = textNode.nodeValue || '';
      const idx = val.indexOf(quote);
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(textNode, idx);
        range.setEnd(textNode, idx + quote.length);
        range.surroundContents(makeMark());
        return true;
      }
    }
    // Cross-inline-tag fallback (e.g. quotes spanning <em>, <sup>, <a>)
    let full = '';
    const segs = [];
    for (const textNode of nodes) {
      const val = textNode.nodeValue || '';
      const start = full.length;
      full += val;
      segs.push({ node: textNode, start, end: full.length });
    }
    const crossIdx = full.indexOf(quote);
    if (crossIdx < 0) return false;
    const crossEnd = crossIdx + quote.length;
    const hits = segs.filter(s => s.end > crossIdx && s.start < crossEnd);
    if (hits.length === 0) return false;
    for (let i = hits.length - 1; i >= 0; i--) {
      const s = hits[i];
      const localStart = Math.max(0, crossIdx - s.start);
      const localEnd = Math.min(s.end - s.start, crossEnd - s.start);
      if (localEnd <= localStart) continue;
      const range = document.createRange();
      range.setStart(s.node, localStart);
      range.setEnd(s.node, localEnd);
      range.surroundContents(makeMark());
    }
    return true;
  }

  let _blockMap = null;
  function lookupBlockEl(id) {
    if (!id) return null;
    const direct = document.getElementById(id);
    if (direct) return direct;
    if (!_blockMap) {
      _blockMap = new Map();
      document.querySelectorAll('[data-blocks]').forEach(el => {
        const raw = el.getAttribute('data-blocks') || '';
        for (const part of raw.split(',')) {
          const k = part.trim();
          if (k && !_blockMap.has(k)) _blockMap.set(k, el);
        }
      });
    }
    return _blockMap.get(id) || null;
  }

  function applyHighlights(highlights) {
    clearHighlights();
    if (!Array.isArray(highlights)) return;
    for (const h of highlights) {
      if (!h || typeof h !== 'object') continue;
      const quote = String(h.quote || h.text || '').trim();
      if (!quote) continue;
      const blockId = String(h.block_id || h.blockId || '').trim();
      const lang = String(h.anchor_lang || h.lang || '').trim();
      const color = String(h.color || 'yellow').trim();
      const hlId = h.id || h.annotation_id || '';
      const target = blockId ? lookupBlockEl(blockId) : null;
      if (target) {
        const langRoot = lang === 'zh'
          ? target.querySelector('.pf-zh')
          : lang === 'en'
            ? (target.querySelector('.pf-en') || target.querySelector('.pf-only-en'))
            : null;
        if (langRoot && wrapQuoteInElement(langRoot, quote, hlId, color)) continue;
        if (wrapQuoteInElement(target, quote, hlId, color)) continue;
      }
      const article = document.querySelector('.pf-article');
      if (article) wrapQuoteInElement(article, quote, hlId, color);
    }
  }

  function scrollToId(id) {
    if (!id) return;
    const target = lookupBlockEl(String(id));
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const flashEl = target.matches('section')
      ? (target.querySelector(':scope > h2, :scope > h3, :scope > h4') || target)
      : target;
    flashEl.classList.add('pf-scroll-flash');
    setTimeout(() => flashEl.classList.remove('pf-scroll-flash'), 1200);
  }

  // Layout switcher (`zen` | `journal`)
  document.querySelectorAll('[data-set-layout]').forEach(btn => {
    btn.addEventListener('click', () => applyLayout(btn.dataset.setLayout));
  });

  // Language mode switcher (`zh` | `bilingual` | `en`)
  document.querySelectorAll('[data-set-mode]').forEach(btn => {
    btn.addEventListener('click', () => applyMode(btn.dataset.setMode));
  });

  // Per-paragraph EN peek in pure Chinese mode (click `EN` micro-badge or hold `Alt` + hover)
  document.querySelectorAll('.pf-peek-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const blk = btn.closest('.pf-bi-block');
      if (blk) blk.classList.toggle('pf-peek-open');
    });
  });
  window.addEventListener('keydown', (e) => { if (e.key === 'Alt') root.classList.add('pf-alt-peek'); });
  window.addEventListener('keyup', (e) => { if (e.key === 'Alt') root.classList.remove('pf-alt-peek'); });
  window.addEventListener('blur', () => root.classList.remove('pf-alt-peek'));

  // Modern 2-state color-scheme toggle (reverts to system when matching OS preference)
  const themeBtn = document.getElementById('pf-theme-btn');
  if (themeBtn && meta) {
    themeBtn.addEventListener('click', () => {
      const cur = meta.content === 'dark' ? 'dark' : meta.content === 'light' ? 'light' : (mqDark.matches ? 'dark' : 'light');
      const target = cur === 'dark' ? 'light' : 'dark';
      const sys = mqDark.matches ? 'dark' : 'light';
      applyTheme(target === sys ? 'system' : target);
    });
  }

  // Host <-> Iframe postMessage bridge for Obsidian embedded reader
  window.addEventListener('message', (event) => {
    const msg = event && event.data;
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'pf:set-layout':
        applyLayout(msg.layout);
        break;
      case 'pf:set-mode':
        applyMode(msg.mode);
        break;
      case 'pf:set-theme':
        applyTheme(msg.theme);
        break;
      case 'pf:scroll-to':
        scrollToId(msg.id);
        break;
      case 'pf:apply-highlights':
        applyHighlights(msg.highlights);
        break;
      default:
        break;
    }
  });

  // Emit text selection (and dismissal) to Obsidian host for unified native annotations
  let selectionActive = false;
  let selectionScrollY = 0;
  function clearHostSelection() {
    if (!selectionActive) return;
    selectionActive = false;
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'pf:selection', quote: '' }, '*');
    }
  }
  document.addEventListener('mousedown', (e) => {
    const t = e.target;
    if (t && t.closest && t.closest('.pf-float-bar')) return;
    clearHostSelection();
  });
  window.addEventListener('scroll', () => {
    if (selectionActive && Math.abs(window.scrollY - selectionScrollY) > 12) {
      clearHostSelection();
    }
  }, { passive: true });
  document.addEventListener('mouseup', () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      clearHostSelection();
      return;
    }
    const quote = sel.toString().trim();
    if (quote.length < 2) {
      clearHostSelection();
      return;
    }
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || el.closest('.pf-float-bar')) return;
    const blk = el.closest('[data-blocks], [id]');
    const rawBlocks = blk && blk.getAttribute('data-blocks')
      ? blk.getAttribute('data-blocks').split(',')[0].trim()
      : '';
    const block_id = rawBlocks || (blk && blk.id) || '';
    const pageAttr = blk ? parseInt(blk.getAttribute('data-page') || '1', 10) : 1;
    const page = Number.isFinite(pageAttr) && pageAttr > 0 ? pageAttr : 1;
    const inZh = !!el.closest('.pf-zh');
    const inEn = !!(el.closest('.pf-en') || el.closest('.pf-only-en'));
    const anchor_lang = inZh ? 'zh' : inEn ? 'en' : (root.getAttribute('data-mode') === 'en' ? 'en' : 'zh');
    const r = range.getBoundingClientRect();
    const rect = { left: r.left, top: r.top, x: r.left, y: r.top, width: r.width, height: r.height };
    selectionActive = true;
    selectionScrollY = window.scrollY;
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({
        type: 'pf:selection',
        block_id,
        page,
        quote,
        anchor_lang,
        rect,
      }, '*');
    }
  });

  // Copy CSV / Markdown buttons
  document.querySelectorAll('[data-copy]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copy || '');
        const old = btn.textContent;
        btn.textContent = '✓';
        setTimeout(() => { btn.textContent = old; }, 1100);
      } catch (_) {}
    });
  });
})();
</script>
"#;
