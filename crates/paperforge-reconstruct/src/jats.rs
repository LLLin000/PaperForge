//! Canonical JATS 1.3 XML emitter (`article.jats.xml`).
//!
//! Produces standards-compliant NISO JATS XML with `<front>`, `<body>`, `<back>`,
//! true `<table-wrap>` grids (`colspan`, `<thead>`, `<tbody>`), `<fig>` elements,
//! optional bilingual `<trans-title>` / `<p xml:lang="...">` elements, and
//! `specific-use` / custom provenance attributes linking every node back to its
//! source PDF page and block IDs.

use crate::model::{
    BilingualText, BodyElement, DocumentIr, FigureNode, Provenance, SectionNode, TableNode,
};

fn esc_xml(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if c.is_control() && !matches!(c, '\n' | '\r' | '\t') => {}
            c => out.push(c),
        }
    }
    out
}

fn prov_attrs(p: &Provenance) -> String {
    let bids = p.block_ids.join(",");
    format!(
        " data-page=\"{}\" data-blocks=\"{}\" data-bbox=\"{:.1},{:.1},{:.1},{:.1}\"",
        p.page,
        esc_xml(&bids),
        p.bbox[0],
        p.bbox[1],
        p.bbox[2],
        p.bbox[3]
    )
}

fn emit_bilingual_p(
    out: &mut String,
    indent: &str,
    id: &str,
    bt: &BilingualText,
    prov: &Provenance,
    target_lang: &str,
) {
    out.push_str(&format!(
        "{indent}<p id=\"{}\" xml:lang=\"en\"{}>{}</p>\n",
        esc_xml(id),
        prov_attrs(prov),
        esc_xml(&bt.source)
    ));
    if let Some(tr) = &bt.translated {
        out.push_str(&format!(
            "{indent}<p id=\"{}-{}\" xml:lang=\"{}\" content-type=\"translation\"{}>{}</p>\n",
            esc_xml(id),
            esc_xml(target_lang),
            esc_xml(target_lang),
            prov_attrs(prov),
            esc_xml(tr)
        ));
    }
}

fn emit_table_wrap(out: &mut String, indent: &str, tbl: &TableNode, target_lang: &str) {
    out.push_str(&format!(
        "{indent}<table-wrap id=\"{}\"{}>\n",
        esc_xml(&tbl.id),
        prov_attrs(&tbl.provenance)
    ));
    if !tbl.label.is_empty() {
        out.push_str(&format!(
            "{indent}  <label>{}</label>\n",
            esc_xml(&tbl.label)
        ));
    }
    if let Some(cap) = &tbl.caption {
        out.push_str(&format!("{indent}  <caption>\n"));
        out.push_str(&format!(
            "{indent}    <title xml:lang=\"en\">{}</title>\n",
            esc_xml(&cap.source)
        ));
        if let Some(tr) = &cap.translated {
            out.push_str(&format!(
                "{indent}    <p xml:lang=\"{}\" content-type=\"translation\">{}</p>\n",
                esc_xml(target_lang),
                esc_xml(tr)
            ));
        }
        out.push_str(&format!("{indent}  </caption>\n"));
    }
    out.push_str(&format!("{indent}  <table>\n"));
    let header_rows: Vec<_> = tbl.rows.iter().filter(|r| r.is_header).collect();
    let body_rows: Vec<_> = tbl.rows.iter().filter(|r| !r.is_header).collect();
    if !header_rows.is_empty() {
        out.push_str(&format!("{indent}    <thead>\n"));
        for row in header_rows {
            out.push_str(&format!("{indent}      <tr>\n"));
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
                let tr_attr = cell
                    .text
                    .translated
                    .as_ref()
                    .map(|t| format!(" data-trans=\"{}\"", esc_xml(t)))
                    .unwrap_or_default();
                out.push_str(&format!(
                    "{indent}        <th{cs}{rs}{tr_attr}>{}</th>\n",
                    esc_xml(&cell.text.source)
                ));
            }
            out.push_str(&format!("{indent}      </tr>\n"));
        }
        out.push_str(&format!("{indent}    </thead>\n"));
    }
    out.push_str(&format!("{indent}    <tbody>\n"));
    for row in body_rows {
        let cls = if row.is_group_row {
            " content-type=\"group-header\""
        } else {
            ""
        };
        out.push_str(&format!("{indent}      <tr{cls}>\n"));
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
            let align = if cell.is_numeric {
                " align=\"right\""
            } else {
                " align=\"left\""
            };
            let tr_attr = cell
                .text
                .translated
                .as_ref()
                .map(|t| format!(" data-trans=\"{}\"", esc_xml(t)))
                .unwrap_or_default();
            out.push_str(&format!(
                "{indent}        <td{cs}{rs}{align}{tr_attr}>{}</td>\n",
                esc_xml(&cell.text.source)
            ));
        }
        out.push_str(&format!("{indent}      </tr>\n"));
    }
    out.push_str(&format!("{indent}    </tbody>\n"));
    out.push_str(&format!("{indent}  </table>\n"));
    if let Some(fn_txt) = &tbl.footnote {
        out.push_str(&format!("{indent}  <table-wrap-foot>\n"));
        out.push_str(&format!(
            "{indent}    <fn><p xml:lang=\"en\">{}</p>",
            esc_xml(&fn_txt.source)
        ));
        if let Some(tr) = &fn_txt.translated {
            out.push_str(&format!(
                "<p xml:lang=\"{}\" content-type=\"translation\">{}</p>",
                esc_xml(target_lang),
                esc_xml(tr)
            ));
        }
        out.push_str("</fn>\n");
        out.push_str(&format!("{indent}  </table-wrap-foot>\n"));
    }
    out.push_str(&format!("{indent}</table-wrap>\n"));
}

fn emit_fig(out: &mut String, indent: &str, fig: &FigureNode, target_lang: &str) {
    out.push_str(&format!(
        "{indent}<fig id=\"{}\"{}>\n",
        esc_xml(&fig.id),
        prov_attrs(&fig.provenance)
    ));
    if !fig.label.is_empty() {
        out.push_str(&format!(
            "{indent}  <label>{}</label>\n",
            esc_xml(&fig.label)
        ));
    }
    if let Some(cap) = &fig.caption {
        out.push_str(&format!("{indent}  <caption>\n"));
        out.push_str(&format!(
            "{indent}    <p xml:lang=\"en\">{}</p>\n",
            esc_xml(&cap.source)
        ));
        if let Some(tr) = &cap.translated {
            out.push_str(&format!(
                "{indent}    <p xml:lang=\"{}\" content-type=\"translation\">{}</p>\n",
                esc_xml(target_lang),
                esc_xml(tr)
            ));
        }
        out.push_str(&format!("{indent}  </caption>\n"));
    }
    if let Some(img) = &fig.image_path {
        out.push_str(&format!(
            "{indent}  <graphic xlink:href=\"{}\"/>\n",
            esc_xml(img)
        ));
    }
    out.push_str(&format!("{indent}</fig>\n"));
}

fn emit_section(out: &mut String, indent: &str, sec: &SectionNode, target_lang: &str) {
    out.push_str(&format!(
        "{indent}<sec id=\"{}\"{}>\n",
        esc_xml(&sec.id),
        prov_attrs(&sec.provenance)
    ));
    if !sec.title.source.is_empty() {
        let tr_attr = sec
            .title
            .translated
            .as_ref()
            .map(|t| format!(" data-trans=\"{}\"", esc_xml(t)))
            .unwrap_or_default();
        out.push_str(&format!(
            "{indent}  <title{tr_attr}>{}</title>\n",
            esc_xml(&sec.title.source)
        ));
    }
    let child_indent = format!("{indent}  ");
    for el in &sec.elements {
        match el {
            BodyElement::Paragraph {
                id,
                text,
                provenance,
            } => emit_bilingual_p(out, &child_indent, id, text, provenance, target_lang),
            BodyElement::Callout {
                id, title, items, ..
            } => {
                out.push_str(&format!(
                    "{child_indent}<boxed-text id=\"{}\">\n",
                    esc_xml(id)
                ));
                if let Some(t) = title {
                    out.push_str(&format!(
                        "{child_indent}  <caption xml:lang=\"en\"><title>{}</title></caption>\n",
                        esc_xml(&t.source)
                    ));
                }
                for (i, item) in items.iter().enumerate() {
                    if let Some(sh) = &item.subheading {
                        out.push_str(&format!(
                            "{child_indent}  <sec><title>{}</title>\n",
                            esc_xml(&sh.source)
                        ));
                    }
                    emit_bilingual_p(
                        out,
                        &format!("{child_indent}  "),
                        &format!("{id}-p{}", i + 1),
                        &item.text,
                        &item.provenance,
                        target_lang,
                    );
                    if item.subheading.is_some() {
                        out.push_str(&format!("{child_indent}  </sec>\n"));
                    }
                }
                out.push_str(&format!("{child_indent}</boxed-text>\n"));
            }
            BodyElement::Table(tbl) => emit_table_wrap(out, &child_indent, tbl, target_lang),
            BodyElement::Figure(fig) => emit_fig(out, &child_indent, fig, target_lang),
            BodyElement::Footnote {
                id,
                text,
                provenance,
            } => {
                out.push_str(&format!("{child_indent}<fn id=\"{}\">\n", esc_xml(id)));
                emit_bilingual_p(
                    out,
                    &format!("{child_indent}  "),
                    &format!("{id}-p"),
                    text,
                    provenance,
                    target_lang,
                );
                out.push_str(&format!("{child_indent}</fn>\n"));
            }
        }
    }
    for sub in &sec.subsections {
        emit_section(out, &child_indent, sub, target_lang);
    }
    out.push_str(&format!("{indent}</sec>\n"));
}

/// Emit canonical JATS 1.3 XML string from a `DocumentIr`.
pub fn emit_jats_xml(doc: &DocumentIr) -> String {
    let target_lang = doc.meta.target_lang.as_deref().unwrap_or("zh");
    let mut out = String::with_capacity(64 * 1024);
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str(
        "<article xmlns:xlink=\"http://www.w3.org/1999/xlink\" dtd-version=\"1.3\" article-type=\"research-article\" xml:lang=\"en\">\n",
    );

    // <front>
    out.push_str("  <front>\n");
    if let Some(j) = &doc.meta.journal {
        out.push_str("    <journal-meta>\n");
        out.push_str("      <journal-title-group>\n");
        out.push_str(&format!(
            "        <journal-title>{}</journal-title>\n",
            esc_xml(j)
        ));
        out.push_str("      </journal-title-group>\n");
        out.push_str("    </journal-meta>\n");
    }
    out.push_str("    <article-meta>\n");
    out.push_str(&format!(
        "      <article-id pub-id-type=\"paperforge\">{}</article-id>\n",
        esc_xml(&doc.meta.doc_id)
    ));
    if let Some(doi) = &doc.meta.doi {
        out.push_str(&format!(
            "      <article-id pub-id-type=\"doi\">{}</article-id>\n",
            esc_xml(doi)
        ));
    }
    out.push_str("      <title-group>\n");
    out.push_str(&format!(
        "        <article-title>{}</article-title>\n",
        esc_xml(&doc.meta.title.source)
    ));
    if let Some(tr) = &doc.meta.title.translated {
        out.push_str(&format!(
            "        <trans-title-group xml:lang=\"{}\">\n",
            esc_xml(target_lang)
        ));
        out.push_str(&format!(
            "          <trans-title>{}</trans-title>\n",
            esc_xml(tr)
        ));
        out.push_str("        </trans-title-group>\n");
    }
    out.push_str("      </title-group>\n");

    if !doc.meta.authors.is_empty() {
        out.push_str("      <contrib-group>\n");
        for a in &doc.meta.authors {
            out.push_str("        <contrib contrib-type=\"author\"><string-name>");
            out.push_str(&esc_xml(a));
            out.push_str("</string-name></contrib>\n");
        }
        out.push_str("      </contrib-group>\n");
    }
    if let Some(year) = &doc.meta.year {
        out.push_str(&format!(
            "      <pub-date><year>{}</year></pub-date>\n",
            esc_xml(year)
        ));
    }

    if !doc.abstract_sections.is_empty() {
        out.push_str("      <abstract>\n");
        for (i, abs) in doc.abstract_sections.iter().enumerate() {
            out.push_str(&format!(
                "        <sec id=\"abs-{}\"{}>\n",
                i + 1,
                prov_attrs(&abs.provenance)
            ));
            if let Some(h) = &abs.heading {
                let tr_attr = h
                    .translated
                    .as_ref()
                    .map(|t| format!(" data-trans=\"{}\"", esc_xml(t)))
                    .unwrap_or_default();
                out.push_str(&format!(
                    "          <title{tr_attr}>{}</title>\n",
                    esc_xml(&h.source)
                ));
            }
            emit_bilingual_p(
                &mut out,
                "          ",
                &format!("abs-p-{}", i + 1),
                &abs.text,
                &abs.provenance,
                target_lang,
            );
            out.push_str("        </sec>\n");
        }
        out.push_str("      </abstract>\n");
    }
    if !doc.meta.keywords.is_empty() {
        out.push_str("      <kwd-group>\n");
        for kw in &doc.meta.keywords {
            out.push_str(&format!("        <kwd>{}</kwd>\n", esc_xml(kw)));
        }
        out.push_str("      </kwd-group>\n");
    }
    out.push_str("    </article-meta>\n");
    out.push_str("  </front>\n");

    // <body>
    out.push_str("  <body>\n");
    for sec in &doc.sections {
        emit_section(&mut out, "    ", sec, target_lang);
    }
    out.push_str("  </body>\n");

    // <back>
    if !doc.references.is_empty() {
        out.push_str("  <back>\n");
        out.push_str("    <ref-list>\n");
        out.push_str("      <title>References</title>\n");
        for r in &doc.references {
            out.push_str(&format!(
                "      <ref id=\"{}\"{}><label>{}</label><mixed-citation>{}</mixed-citation></ref>\n",
                esc_xml(&r.id),
                prov_attrs(&r.provenance),
                r.index,
                esc_xml(&r.text)
            ));
        }
        out.push_str("    </ref-list>\n");
        out.push_str("  </back>\n");
    }

    out.push_str("</article>\n");
    out
}
