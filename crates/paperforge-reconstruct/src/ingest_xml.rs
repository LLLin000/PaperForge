//! Native NISO JATS / NLM / PMC XML parser -> canonical `DocumentIr`.
//!
//! Zero heavy external XML dependencies — uses a clean, self-contained pure-Rust
//! XML DOM parser supporting processing instructions, comments, CDATA, DOCTYPE
//! internal subsets, namespaces, numeric/named character entities, nested `<sec>`
//! hierarchies (levels 1–3), `<boxed-text>` callouts, true `<table-wrap>` grids
//! (`<thead>`/`<tbody>`/`colspan`/`rowspan` + numeric detection + `<caption>` +
//! `<table-wrap-foot>`), `<fig>`, `<floats-group>`, `<back>/<ref-list>`, and
//! optional `trans-cache.<lang>.json` bilingual translation overlay.

use crate::loader::{load_translation_lookup, LoadOptions};
use crate::model::{
    AbstractSection, ArticleMeta, BilingualText, BodyElement, CalloutItem, DocumentIr, FigureNode,
    Provenance, ReconstructStats, ReferenceItem, SectionNode, TableCell, TableNode, TableRow,
};
use crate::table::{is_numeric_stat_text, TranslationLookup};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

#[derive(Clone, Debug)]
enum XmlNode {
    Element(XmlElem),
    Text(String),
}

#[derive(Clone, Debug)]
struct XmlElem {
    tag: String,
    attrs: Vec<(String, String)>,
    children: Vec<XmlNode>,
}

impl XmlElem {
    fn local_name(&self) -> &str {
        local_tag_name(&self.tag)
    }

    fn attr(&self, name: &str) -> Option<&str> {
        for (k, v) in &self.attrs {
            if k == name || local_tag_name(k) == name {
                return Some(v.as_str());
            }
        }
        None
    }

    fn child_elems(&self) -> impl Iterator<Item = &XmlElem> {
        self.children.iter().filter_map(|n| match n {
            XmlNode::Element(e) => Some(e),
            XmlNode::Text(_) => None,
        })
    }

    fn child(&self, local: &str) -> Option<&XmlElem> {
        self.child_elems().find(|e| e.local_name() == local)
    }

    fn children_named<'a>(&'a self, local: &'a str) -> impl Iterator<Item = &'a XmlElem> {
        self.child_elems().filter(move |e| e.local_name() == local)
    }

    fn find_first(&self, local: &str) -> Option<&XmlElem> {
        if self.local_name() == local {
            return Some(self);
        }
        for child in self.child_elems() {
            if let Some(found) = child.find_first(local) {
                return Some(found);
            }
        }
        None
    }

    fn find_all<'a>(&'a self, local: &str, out: &mut Vec<&'a XmlElem>) {
        if self.local_name() == local {
            out.push(self);
        }
        for child in self.child_elems() {
            child.find_all(local, out);
        }
    }

    fn text_content(&self) -> String {
        let mut buf = String::new();
        self.collect_text(&mut buf);
        normalize_ws(&buf)
    }

    fn collect_text(&self, out: &mut String) {
        for child in &self.children {
            match child {
                XmlNode::Text(t) => out.push_str(t),
                XmlNode::Element(e) => {
                    let lname = e.local_name();
                    if matches!(lname, "break" | "br") {
                        out.push(' ');
                        continue;
                    }
                    let block_sep = matches!(lname, "p" | "title" | "sec" | "list-item" | "fn");
                    if block_sep && !out.is_empty() && !out.ends_with(' ') {
                        out.push(' ');
                    }
                    e.collect_text(out);
                    if block_sep && !out.ends_with(' ') {
                        out.push(' ');
                    }
                }
            }
        }
    }

    fn text_excluding(&self, skip_tags: &[&str]) -> String {
        let mut buf = String::new();
        for child in &self.children {
            match child {
                XmlNode::Text(t) => buf.push_str(t),
                XmlNode::Element(e) => {
                    if !skip_tags.contains(&e.local_name()) {
                        e.collect_text(&mut buf);
                        if !buf.ends_with(' ') {
                            buf.push(' ');
                        }
                    }
                }
            }
        }
        normalize_ws(&buf)
    }
}

fn local_tag_name(raw: &str) -> &str {
    raw.rsplit(':').next().unwrap_or(raw)
}

fn normalize_ws(raw: &str) -> String {
    raw.replace('\u{00a0}', " ")
        .replace('\u{0002}', "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn decode_xml_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(rel_semi) = input[i + 1..].find(';') {
                if rel_semi > 0 && rel_semi <= 16 {
                    let ent = &input[i + 1..i + 1 + rel_semi];
                    if let Some(decoded) = decode_single_entity(ent) {
                        out.push_str(&decoded);
                        i += rel_semi + 2;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn decode_single_entity(ent: &str) -> Option<String> {
    if let Some(hex) = ent.strip_prefix("#x").or_else(|| ent.strip_prefix("#X")) {
        return u32::from_str_radix(hex, 16)
            .ok()
            .and_then(char::from_u32)
            .map(|c| c.to_string());
    }
    if let Some(dec) = ent.strip_prefix('#') {
        return dec
            .parse::<u32>()
            .ok()
            .and_then(char::from_u32)
            .map(|c| c.to_string());
    }
    let s = match ent {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" | "thinsp" | "ensp" | "emsp" => " ",
        "ndash" => "–",
        "mdash" => "—",
        "minus" => "−",
        "plusmn" => "±",
        "times" => "×",
        "divide" => "÷",
        "le" | "leq" => "≤",
        "ge" | "geq" => "≥",
        "ne" | "neq" => "≠",
        "approx" => "≈",
        "alpha" => "α",
        "beta" => "β",
        "gamma" => "γ",
        "delta" => "δ",
        "Delta" => "Δ",
        "mu" | "micro" => "μ",
        "sigma" => "σ",
        "chi" => "χ",
        "kappa" => "κ",
        "lambda" => "λ",
        "deg" => "°",
        "hellip" => "…",
        "ldquo" => "“",
        "rdquo" => "”",
        "lsquo" => "‘",
        "rsquo" => "’",
        "copy" => "©",
        "reg" => "®",
        "trade" => "™",
        "dagger" => "†",
        "Dagger" => "‡",
        "sect" => "§",
        "bull" => "•",
        "middot" => "·",
        _ => return None,
    };
    Some(s.to_string())
}

struct XmlParser<'a> {
    src: &'a str,
    pos: usize,
}

impl<'a> XmlParser<'a> {
    fn new(src: &'a str) -> Self {
        let stripped = src.strip_prefix('\u{feff}').unwrap_or(src);
        Self {
            src: stripped,
            pos: 0,
        }
    }

    fn rest(&self) -> &'a str {
        &self.src[self.pos..]
    }

    fn starts_with(&self, pat: &str) -> bool {
        self.rest().starts_with(pat)
    }

    fn skip_ws(&mut self) {
        while let Some(ch) = self.rest().chars().next() {
            if ch.is_whitespace() {
                self.pos += ch.len_utf8();
            } else {
                break;
            }
        }
    }

    fn parse_root(mut self) -> Result<XmlElem, String> {
        let mut stack: Vec<XmlElem> = Vec::new();
        let mut root: Option<XmlElem> = None;

        while self.pos < self.src.len() {
            if self.starts_with("<!--") {
                if let Some(end) = self.rest().find("-->") {
                    self.pos += end + 3;
                } else {
                    break;
                }
            } else if self.starts_with("<![CDATA[") {
                self.pos += 9;
                let end = self
                    .rest()
                    .find("]]>")
                    .ok_or_else(|| "unterminated CDATA section in XML".to_string())?;
                let cdata = self.rest()[..end].to_string();
                self.pos += end + 3;
                if let Some(top) = stack.last_mut() {
                    top.children.push(XmlNode::Text(cdata));
                }
            } else if self.starts_with("<?") {
                if let Some(end) = self.rest().find("?>") {
                    self.pos += end + 2;
                } else {
                    return Err("unterminated XML processing instruction".to_string());
                }
            } else if self.starts_with("<!") {
                self.skip_doctype_or_decl()?;
            } else if self.starts_with("</") {
                self.pos += 2;
                let close_name = self.read_name();
                self.skip_ws();
                if self.starts_with(">") {
                    self.pos += 1;
                } else if let Some(gt) = self.rest().find('>') {
                    self.pos += gt + 1;
                }
                if let Some(idx) = stack
                    .iter()
                    .rposition(|el| el.tag == close_name || el.local_name() == close_name)
                {
                    while stack.len() > idx {
                        let finished = stack.pop().unwrap();
                        if let Some(parent) = stack.last_mut() {
                            parent.children.push(XmlNode::Element(finished));
                        } else if root.is_none() {
                            root = Some(finished);
                        }
                    }
                }
            } else if self.starts_with("<") {
                let (elem, self_closing) = self.read_open_tag()?;
                if self_closing {
                    if let Some(parent) = stack.last_mut() {
                        parent.children.push(XmlNode::Element(elem));
                    } else if root.is_none() {
                        root = Some(elem);
                    }
                } else {
                    stack.push(elem);
                }
            } else {
                let next_lt = self.rest().find('<').unwrap_or(self.rest().len());
                let raw_text = &self.rest()[..next_lt];
                self.pos += next_lt;
                if !raw_text.is_empty() {
                    if let Some(top) = stack.last_mut() {
                        top.children
                            .push(XmlNode::Text(decode_xml_entities(raw_text)));
                    }
                }
            }
        }

        while let Some(finished) = stack.pop() {
            if let Some(parent) = stack.last_mut() {
                parent.children.push(XmlNode::Element(finished));
            } else if root.is_none() {
                root = Some(finished);
            }
        }

        root.ok_or_else(|| "no root XML element found".to_string())
    }

    fn skip_doctype_or_decl(&mut self) -> Result<(), String> {
        let mut depth = 0usize;
        let mut quote: Option<char> = None;
        while let Some(ch) = self.rest().chars().next() {
            self.pos += ch.len_utf8();
            if let Some(q) = quote {
                if ch == q {
                    quote = None;
                }
                continue;
            }
            match ch {
                '"' | '\'' => quote = Some(ch),
                '<' | '[' => depth += 1,
                ']' => depth = depth.saturating_sub(1),
                '>' => {
                    if depth <= 1 {
                        return Ok(());
                    }
                    depth -= 1;
                }
                _ => {}
            }
        }
        Err("unterminated XML declaration / DOCTYPE".to_string())
    }

    fn read_name(&mut self) -> String {
        let start = self.pos;
        while let Some(ch) = self.rest().chars().next() {
            if ch.is_whitespace() || matches!(ch, '>' | '/' | '=' | '<') {
                break;
            }
            self.pos += ch.len_utf8();
        }
        self.src[start..self.pos].to_string()
    }

    fn read_open_tag(&mut self) -> Result<(XmlElem, bool), String> {
        self.pos += 1; // '<'
        let tag = self.read_name();
        if tag.is_empty() {
            return Err("malformed XML opening tag".to_string());
        }
        let mut attrs: Vec<(String, String)> = Vec::new();
        loop {
            self.skip_ws();
            if self.pos >= self.src.len() {
                return Err(format!("unterminated opening tag <{tag}>"));
            }
            if self.starts_with("/>") {
                self.pos += 2;
                return Ok((
                    XmlElem {
                        tag,
                        attrs,
                        children: Vec::new(),
                    },
                    true,
                ));
            }
            if self.starts_with(">") {
                self.pos += 1;
                return Ok((
                    XmlElem {
                        tag,
                        attrs,
                        children: Vec::new(),
                    },
                    false,
                ));
            }
            let attr_name = self.read_name();
            if attr_name.is_empty() {
                // Advance one char to guarantee termination on broken XML
                if let Some(ch) = self.rest().chars().next() {
                    self.pos += ch.len_utf8();
                }
                continue;
            }
            self.skip_ws();
            let val = if self.starts_with("=") {
                self.pos += 1;
                self.skip_ws();
                self.read_attr_value()
            } else {
                String::new()
            };
            attrs.push((attr_name, decode_xml_entities(&val)));
        }
    }

    fn read_attr_value(&mut self) -> String {
        if let Some(q @ ('"' | '\'')) = self.rest().chars().next() {
            self.pos += 1;
            let start = self.pos;
            if let Some(rel) = self.rest().find(q) {
                let val = &self.src[start..start + rel];
                self.pos = start + rel + 1;
                return val.to_string();
            }
            let val = self.rest().to_string();
            self.pos = self.src.len();
            return val;
        }
        let start = self.pos;
        while let Some(ch) = self.rest().chars().next() {
            if ch.is_whitespace() || matches!(ch, '>' | '/') {
                break;
            }
            self.pos += ch.len_utf8();
        }
        self.src[start..self.pos].to_string()
    }
}

fn find_article_root(root: &XmlElem) -> Option<&XmlElem> {
    match root.local_name() {
        "article" => Some(root),
        "pmc-articleset" | "OAI-PMH" | "PubmedArticleSet" => root.find_first("article"),
        _ => None,
    }
}

/// Validate that an XML payload is a genuine NISO JATS / NLM / PMC `<article>` document.
pub fn validate_jats_xml(xml: &str) -> Result<(), String> {
    let trimmed = xml.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Err("empty XML file".to_string());
    }
    if !trimmed.contains('<') {
        return Err("not an XML document".to_string());
    }
    let root = XmlParser::new(trimmed).parse_root()?;
    let article = find_article_root(&root).ok_or_else(|| {
        format!(
            "XML root <{}> is not a JATS/PMC <article> document",
            root.tag
        )
    })?;
    let has_front = article.child("front").is_some();
    let has_body = article.child("body").is_some();
    if !has_front && !has_body {
        return Err("JATS <article> missing both <front> and <body>".to_string());
    }
    let has_title = article
        .find_first("article-title")
        .is_some_and(|t| !t.text_content().is_empty());
    let has_body_content = article.child("body").is_some_and(|b| {
        !b.text_content().is_empty()
            || b.find_first("sec").is_some()
            || b.find_first("p").is_some()
            || b.find_first("table-wrap").is_some()
    });
    if !has_title && !has_body_content {
        return Err("JATS <article> contains neither <article-title> nor <body> text".to_string());
    }
    Ok(())
}

/// Load a NISO JATS / NLM / PMC XML file from disk and convert into canonical `DocumentIr`.
pub fn load_jats_xml_file(path: &Path, opts: &LoadOptions) -> Result<DocumentIr, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let hint = path.file_stem().and_then(|s| s.to_str());
    parse_jats_xml(&raw, hint, opts)
}

/// Parse a NISO JATS / NLM / PMC XML string into canonical `DocumentIr` with optional
/// `trans-cache.<lang>.json` translation overlay.
pub fn parse_jats_xml(
    xml: &str,
    doc_id_hint: Option<&str>,
    opts: &LoadOptions,
) -> Result<DocumentIr, String> {
    validate_jats_xml(xml)?;
    let root = XmlParser::new(xml).parse_root()?;
    let article = find_article_root(&root)
        .ok_or_else(|| "JATS <article> root element not found".to_string())?;

    let (trans_lookup, mut detected_lang) = load_translation_lookup(opts);
    let mut ctx = JatsBuildCtx {
        trans_lookup,
        sec_seq: 0,
        para_seq: 0,
        tbl_seq: 0,
        fig_seq: 0,
        translated_nodes: 0,
        max_page: 1,
        all_tables: Vec::new(),
        all_figures: Vec::new(),
        seen_table_ids: HashSet::new(),
        seen_fig_ids: HashSet::new(),
    };

    // === 1. Extract <front> metadata & structured <abstract> ===
    let front = article.child("front");
    let journal = front
        .and_then(|f| f.child("journal-meta"))
        .and_then(|jm| {
            jm.child("journal-title-group")
                .and_then(|g| g.child("journal-title"))
                .or_else(|| jm.child("journal-title"))
                .or_else(|| jm.child("journal-id"))
        })
        .map(XmlElem::text_content)
        .filter(|s| !s.is_empty());

    let article_meta = front.and_then(|f| f.child("article-meta"));
    let mut doc_id: Option<String> = None;
    let mut doi: Option<String> = None;
    let mut pmc_id: Option<String> = None;
    let mut pmid: Option<String> = None;
    if let Some(am) = article_meta {
        for aid in am.children_named("article-id") {
            let txt = aid.text_content();
            if txt.is_empty() {
                continue;
            }
            match aid.attr("pub-id-type").unwrap_or("") {
                "paperforge" => doc_id = Some(txt),
                "doi" => doi = Some(txt),
                "pmc" | "pmcid" => pmc_id = Some(txt),
                "pmid" => pmid = Some(txt),
                _ => {
                    if doc_id.is_none() {
                        doc_id = Some(txt);
                    }
                }
            }
        }
    }
    let doc_id = doc_id
        .or(pmc_id)
        .or(pmid)
        .or_else(|| doc_id_hint.map(String::from))
        .or_else(|| doi.clone())
        .unwrap_or_else(|| "jats_article".to_string());

    // Title (+ optional <trans-title-group> or translation cache overlay)
    let title_group = article_meta.and_then(|am| am.child("title-group"));
    let title_src = title_group
        .and_then(|tg| tg.child("article-title"))
        .map(XmlElem::text_content)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| doc_id.clone());
    let embedded_title_tr = title_group
        .and_then(|tg| tg.child("trans-title-group"))
        .and_then(|ttg| {
            if detected_lang.is_none() {
                if let Some(lang) = ttg.attr("lang") {
                    detected_lang = Some(lang.to_string());
                }
            }
            ttg.child("trans-title")
        })
        .map(XmlElem::text_content)
        .filter(|s| !s.is_empty());
    let title_tr = embedded_title_tr.or_else(|| ctx.lookup(&title_src, "title", ""));
    if title_tr.is_some() {
        ctx.translated_nodes += 1;
    }

    // Authors & affiliations
    let mut authors: Vec<String> = Vec::new();
    let mut affiliations: Vec<String> = Vec::new();
    if let Some(am) = article_meta {
        let mut contrib_nodes = Vec::new();
        am.find_all("contrib", &mut contrib_nodes);
        for c in contrib_nodes {
            let ctype = c.attr("contrib-type").unwrap_or("author");
            if ctype != "author" {
                continue;
            }
            let author_name = if let Some(name) = c.child("name") {
                let given = name
                    .child("given-names")
                    .map(XmlElem::text_content)
                    .unwrap_or_default();
                let surname = name
                    .child("surname")
                    .map(XmlElem::text_content)
                    .unwrap_or_default();
                let combined = format!("{given} {surname}").trim().to_string();
                if combined.is_empty() {
                    name.text_content()
                } else {
                    combined
                }
            } else if let Some(sn) = c.child("string-name") {
                sn.text_content()
            } else if let Some(collab) = c.child("collab") {
                collab.text_content()
            } else {
                String::new()
            };
            if !author_name.is_empty() && !authors.contains(&author_name) {
                authors.push(author_name);
            }
        }
        let mut aff_nodes = Vec::new();
        am.find_all("aff", &mut aff_nodes);
        for aff in aff_nodes {
            let t = aff.text_excluding(&["label"]);
            if !t.is_empty() && !affiliations.contains(&t) {
                affiliations.push(t);
            }
        }
    }

    // Publication year
    let year = article_meta.and_then(|am| {
        let dates: Vec<&XmlElem> = am.children_named("pub-date").collect();
        let preferred = dates
            .iter()
            .find(|d| {
                matches!(
                    d.attr("pub-type").or_else(|| d.attr("date-type")),
                    Some("epub" | "ppub" | "collection" | "pub")
                )
            })
            .or_else(|| dates.first());
        preferred
            .and_then(|d| d.child("year"))
            .map(XmlElem::text_content)
            .filter(|y| !y.is_empty())
    });

    // Keywords
    let mut keywords: Vec<String> = Vec::new();
    if let Some(am) = article_meta {
        let mut kwd_nodes = Vec::new();
        am.find_all("kwd", &mut kwd_nodes);
        for k in kwd_nodes {
            let t = k.text_content();
            if !t.is_empty() && !keywords.contains(&t) {
                keywords.push(t);
            }
        }
    }

    // Structured <abstract>
    let mut abstract_sections: Vec<AbstractSection> = Vec::new();
    if let Some(am) = article_meta {
        let abstracts: Vec<&XmlElem> = am.children_named("abstract").collect();
        let chosen_abs = abstracts
            .iter()
            .find(|a| {
                !matches!(
                    a.attr("abstract-type"),
                    Some("graphical" | "toc" | "teaser" | "key-points")
                )
            })
            .or_else(|| abstracts.first());
        if let Some(abs) = chosen_abs {
            extract_abstract(abs, &mut abstract_sections, &mut ctx, &mut detected_lang);
        }
    }

    // === 2. Extract <body> (nested <sec> 1..=3, <p>, <boxed-text>, <table-wrap>, <fig>) ===
    let mut sections: Vec<SectionNode> = Vec::new();
    if let Some(body) = article.child("body") {
        let mut pending_elements: Vec<BodyElement> = Vec::new();
        let mut prev_body_p_idx: Option<usize> = None;

        for child in body.child_elems() {
            match child.local_name() {
                "sec" => {
                    if !pending_elements.is_empty() {
                        ctx.sec_seq += 1;
                        sections.push(SectionNode {
                            id: format!("sec-{}", ctx.sec_seq),
                            level: 1,
                            title: BilingualText::new("Introduction", Some("引言".to_string())),
                            provenance: Provenance {
                                page: 1,
                                block_ids: vec![],
                                bbox: [0.0; 4],
                            },
                            elements: std::mem::take(&mut pending_elements),
                            subsections: Vec::new(),
                        });
                        prev_body_p_idx = None;
                    }
                    let sec = parse_section(child, 1, &mut ctx, &mut detected_lang);
                    sections.push(sec);
                }
                _ => {
                    append_body_child(
                        child,
                        "",
                        &mut pending_elements,
                        &mut prev_body_p_idx,
                        &mut ctx,
                        &mut detected_lang,
                    );
                }
            }
        }
        if !pending_elements.is_empty() {
            ctx.sec_seq += 1;
            sections.push(SectionNode {
                id: format!("sec-{}", ctx.sec_seq),
                level: 1,
                title: BilingualText::new("Body", Some("正文".to_string())),
                provenance: Provenance {
                    page: 1,
                    block_ids: vec![],
                    bbox: [0.0; 4],
                },
                elements: pending_elements,
                subsections: Vec::new(),
            });
        }
    }

    // Handle <floats-group> (common in PMC XML when tables/figures live outside <body>)
    if let Some(fg) = article.child("floats-group") {
        let mut float_elements: Vec<BodyElement> = Vec::new();
        for child in fg.child_elems() {
            match child.local_name() {
                "table-wrap" => {
                    if let Some(id) = child.attr("id") {
                        if ctx.seen_table_ids.contains(id) {
                            continue;
                        }
                    }
                    let tbl = parse_table_wrap(child, &mut ctx, &mut detected_lang);
                    ctx.seen_table_ids.insert(tbl.id.clone());
                    ctx.all_tables.push(tbl.clone());
                    float_elements.push(BodyElement::Table(tbl));
                }
                "fig" => {
                    if let Some(id) = child.attr("id") {
                        if ctx.seen_fig_ids.contains(id) {
                            continue;
                        }
                    }
                    let fig = parse_fig(child, &mut ctx, &mut detected_lang);
                    ctx.seen_fig_ids.insert(fig.id.clone());
                    ctx.all_figures.push(fig.clone());
                    float_elements.push(BodyElement::Figure(fig));
                }
                _ => {}
            }
        }
        if !float_elements.is_empty() {
            ctx.sec_seq += 1;
            sections.push(SectionNode {
                id: format!("sec-{}", ctx.sec_seq),
                level: 1,
                title: BilingualText::new("Figures and Tables", Some("图表".to_string())),
                provenance: Provenance {
                    page: ctx.max_page,
                    block_ids: vec![],
                    bbox: [0.0; 4],
                },
                elements: float_elements,
                subsections: Vec::new(),
            });
        }
    }

    // === 3. Extract <back>/<ref-list> ===
    let mut references: Vec<ReferenceItem> = Vec::new();
    if let Some(back) = article.child("back") {
        let mut ref_lists = Vec::new();
        back.find_all("ref-list", &mut ref_lists);
        for rl in ref_lists {
            for r in rl.children_named("ref") {
                let idx = references.len() + 1;
                let id = r
                    .attr("id")
                    .map(String::from)
                    .unwrap_or_else(|| format!("ref-{idx}"));
                let text = extract_reference_text(r);
                if text.is_empty() {
                    continue;
                }
                let prov = provenance_from_elem(r, &mut ctx.max_page);
                references.push(ReferenceItem {
                    id,
                    index: idx,
                    text,
                    provenance: prov,
                });
            }
        }
    }

    let section_count = count_sections(&sections);
    let block_count = abstract_sections.len()
        + ctx.para_seq
        + ctx.all_tables.len()
        + ctx.all_figures.len()
        + references.len();

    let stats = ReconstructStats {
        page_count: ctx.max_page,
        block_count,
        model_calibrated_roles: 0,
        model_merged_paragraphs: 0,
        section_count,
        paragraph_count: ctx.para_seq,
        table_count: ctx.all_tables.len(),
        figure_count: ctx.all_figures.len(),
        reference_count: references.len(),
        translated_nodes: ctx.translated_nodes,
    };

    Ok(DocumentIr {
        schema_version: 1,
        meta: ArticleMeta {
            doc_id,
            title: BilingualText::new(title_src, title_tr),
            authors,
            affiliations,
            journal,
            year,
            doi,
            keywords,
            target_lang: detected_lang,
            source_kind: "jats_xml".to_string(),
        },
        abstract_sections,
        sections,
        tables: ctx.all_tables,
        figures: ctx.all_figures,
        references,
        stats,
    })
}

struct JatsBuildCtx {
    trans_lookup: TranslationLookup,
    sec_seq: usize,
    para_seq: usize,
    tbl_seq: usize,
    fig_seq: usize,
    translated_nodes: usize,
    max_page: u32,
    all_tables: Vec<TableNode>,
    all_figures: Vec<FigureNode>,
    seen_table_ids: HashSet<String>,
    seen_fig_ids: HashSet<String>,
}

impl JatsBuildCtx {
    fn lookup(&self, src: &str, kind: &str, ctx: &str) -> Option<String> {
        self.trans_lookup.lookup(src, kind, ctx, "")
    }
}

fn provenance_from_elem(elem: &XmlElem, max_page: &mut u32) -> Provenance {
    let page = elem
        .attr("data-page")
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(1);
    *max_page = (*max_page).max(page);
    let block_ids = elem
        .attr("data-blocks")
        .map(|s| {
            s.split(',')
                .map(str::trim)
                .filter(|b| !b.is_empty())
                .map(String::from)
                .collect::<Vec<_>>()
        })
        .unwrap_or_else(|| {
            elem.attr("id")
                .map(|id| vec![id.to_string()])
                .unwrap_or_default()
        });
    let mut bbox = [0.0; 4];
    if let Some(bb) = elem.attr("data-bbox") {
        let vals: Vec<f64> = bb
            .split(',')
            .filter_map(|p| p.trim().parse::<f64>().ok())
            .collect();
        if vals.len() >= 4 {
            bbox = [vals[0], vals[1], vals[2], vals[3]];
        }
    }
    Provenance {
        page,
        block_ids,
        bbox,
    }
}

fn is_translation_p(elem: &XmlElem) -> bool {
    elem.attr("content-type") == Some("translation")
}

fn extract_abstract(
    abs: &XmlElem,
    out: &mut Vec<AbstractSection>,
    ctx: &mut JatsBuildCtx,
    detected_lang: &mut Option<String>,
) {
    let secs: Vec<&XmlElem> = abs.children_named("sec").collect();
    if !secs.is_empty() {
        for sec in secs {
            let title_elem = sec.child("title");
            let heading = title_elem
                .map(|t| {
                    let src = t.text_content();
                    let tr = t
                        .attr("data-trans")
                        .map(String::from)
                        .or_else(|| ctx.lookup(&src, "heading", "Abstract"));
                    BilingualText::new(src, tr)
                })
                .filter(|bt| !bt.source.is_empty());

            let (src_text, emb_tr) = collect_bilingual_paragraphs(sec, detected_lang);
            if src_text.is_empty() {
                continue;
            }
            let tr = emb_tr.or_else(|| ctx.lookup(&src_text, "paragraph", "Abstract"));
            if tr.is_some() {
                ctx.translated_nodes += 1;
            }
            let prov = provenance_from_elem(sec, &mut ctx.max_page);
            out.push(AbstractSection {
                heading,
                text: BilingualText::new(src_text, tr),
                provenance: prov,
            });
        }
        return;
    }

    // Flat <p> children inside <abstract>
    let mut last_idx: Option<usize> = None;
    for p in abs.children_named("p") {
        let txt = p.text_content();
        if txt.is_empty() {
            continue;
        }
        if is_translation_p(p) {
            if let Some(lang) = p.attr("lang") {
                if detected_lang.is_none() {
                    *detected_lang = Some(lang.to_string());
                }
            }
            if let Some(i) = last_idx {
                if out[i].text.translated.is_none() {
                    ctx.translated_nodes += 1;
                }
                out[i].text.translated = Some(txt);
            }
            continue;
        }
        let tr = ctx.lookup(&txt, "paragraph", "Abstract");
        if tr.is_some() {
            ctx.translated_nodes += 1;
        }
        let prov = provenance_from_elem(p, &mut ctx.max_page);
        out.push(AbstractSection {
            heading: None,
            text: BilingualText::new(txt, tr),
            provenance: prov,
        });
        last_idx = Some(out.len() - 1);
    }
}

fn collect_bilingual_paragraphs(
    parent: &XmlElem,
    detected_lang: &mut Option<String>,
) -> (String, Option<String>) {
    let mut src_parts: Vec<String> = Vec::new();
    let mut tr_parts: Vec<String> = Vec::new();
    for p in parent.children_named("p") {
        let txt = p.text_content();
        if txt.is_empty() {
            continue;
        }
        if is_translation_p(p) {
            if let Some(lang) = p.attr("lang") {
                if detected_lang.is_none() {
                    *detected_lang = Some(lang.to_string());
                }
            }
            tr_parts.push(txt);
        } else {
            src_parts.push(txt);
        }
    }
    let src = src_parts.join(" ");
    let tr = if tr_parts.is_empty() {
        None
    } else {
        Some(tr_parts.join(" "))
    };
    (src, tr)
}

fn parse_section(
    elem: &XmlElem,
    level: u32,
    ctx: &mut JatsBuildCtx,
    detected_lang: &mut Option<String>,
) -> SectionNode {
    ctx.sec_seq += 1;
    let id = elem
        .attr("id")
        .map(String::from)
        .unwrap_or_else(|| format!("sec-{}", ctx.sec_seq));
    let title_elem = elem.child("title");
    let title_src = title_elem.map(XmlElem::text_content).unwrap_or_default();
    let title_tr = title_elem
        .and_then(|t| t.attr("data-trans").map(String::from))
        .or_else(|| {
            if title_src.is_empty() {
                None
            } else {
                ctx.lookup(&title_src, "heading", &title_src)
            }
        });
    if title_tr.is_some() {
        ctx.translated_nodes += 1;
    }

    let prov = provenance_from_elem(elem, &mut ctx.max_page);
    let mut elements: Vec<BodyElement> = Vec::new();
    let mut subsections: Vec<SectionNode> = Vec::new();
    let mut prev_p_idx: Option<usize> = None;

    for child in elem.child_elems() {
        match child.local_name() {
            "title" | "label" => {}
            "sec" => {
                prev_p_idx = None;
                let sub = parse_section(child, (level + 1).min(3), ctx, detected_lang);
                subsections.push(sub);
            }
            _ => {
                append_body_child(
                    child,
                    &title_src,
                    &mut elements,
                    &mut prev_p_idx,
                    ctx,
                    detected_lang,
                );
            }
        }
    }

    SectionNode {
        id,
        level: level.clamp(1, 3),
        title: BilingualText::new(title_src, title_tr),
        provenance: prov,
        elements,
        subsections,
    }
}

fn append_body_child(
    child: &XmlElem,
    sec_ctx: &str,
    elements: &mut Vec<BodyElement>,
    prev_p_idx: &mut Option<usize>,
    ctx: &mut JatsBuildCtx,
    detected_lang: &mut Option<String>,
) {
    match child.local_name() {
        "p" => {
            let txt = child.text_content();
            if txt.is_empty() {
                return;
            }
            if is_translation_p(child) {
                if let Some(lang) = child.attr("lang") {
                    if detected_lang.is_none() {
                        *detected_lang = Some(lang.to_string());
                    }
                }
                if let Some(idx) = *prev_p_idx {
                    if let Some(BodyElement::Paragraph { text, .. }) = elements.get_mut(idx) {
                        if text.translated.is_none() {
                            ctx.translated_nodes += 1;
                        }
                        text.translated = Some(txt);
                    }
                }
                return;
            }
            ctx.para_seq += 1;
            let id = child
                .attr("id")
                .map(String::from)
                .unwrap_or_else(|| format!("p-{}", ctx.para_seq));
            let tr = ctx.lookup(&txt, "paragraph", sec_ctx);
            if tr.is_some() {
                ctx.translated_nodes += 1;
            }
            let prov = provenance_from_elem(child, &mut ctx.max_page);
            elements.push(BodyElement::Paragraph {
                id,
                text: BilingualText::new(txt, tr),
                provenance: prov,
            });
            *prev_p_idx = Some(elements.len() - 1);
        }
        "boxed-text" => {
            *prev_p_idx = None;
            let callout = parse_boxed_text(child, sec_ctx, ctx, detected_lang);
            elements.push(callout);
        }
        "list" => {
            *prev_p_idx = None;
            let mut items: Vec<CalloutItem> = Vec::new();
            for li in child.children_named("list-item") {
                let txt = li.text_content();
                if txt.is_empty() {
                    continue;
                }
                let tr = ctx.lookup(&txt, "paragraph", sec_ctx);
                if tr.is_some() {
                    ctx.translated_nodes += 1;
                }
                let prov = provenance_from_elem(li, &mut ctx.max_page);
                items.push(CalloutItem {
                    subheading: None,
                    text: BilingualText::new(txt, tr),
                    is_bullet: true,
                    provenance: prov,
                });
            }
            if !items.is_empty() {
                ctx.para_seq += 1;
                let id = child
                    .attr("id")
                    .map(String::from)
                    .unwrap_or_else(|| format!("callout-{}", ctx.para_seq));
                let title = child
                    .child("title")
                    .map(|t| {
                        let s = t.text_content();
                        let tr = ctx.lookup(&s, "heading", sec_ctx);
                        BilingualText::new(s, tr)
                    })
                    .filter(|b| !b.source.is_empty());
                let prov = provenance_from_elem(child, &mut ctx.max_page);
                elements.push(BodyElement::Callout {
                    id,
                    title,
                    items,
                    provenance: prov,
                });
            }
        }
        "table-wrap" => {
            *prev_p_idx = None;
            let tbl = parse_table_wrap(child, ctx, detected_lang);
            ctx.seen_table_ids.insert(tbl.id.clone());
            ctx.all_tables.push(tbl.clone());
            elements.push(BodyElement::Table(tbl));
        }
        "fig" => {
            *prev_p_idx = None;
            let fig = parse_fig(child, ctx, detected_lang);
            ctx.seen_fig_ids.insert(fig.id.clone());
            ctx.all_figures.push(fig.clone());
            elements.push(BodyElement::Figure(fig));
        }
        "fn" => {
            *prev_p_idx = None;
            let (src, emb_tr) = collect_bilingual_paragraphs(child, detected_lang);
            let src = if src.is_empty() {
                child.text_content()
            } else {
                src
            };
            if !src.is_empty() {
                ctx.para_seq += 1;
                let id = child
                    .attr("id")
                    .map(String::from)
                    .unwrap_or_else(|| format!("fn-{}", ctx.para_seq));
                let tr = emb_tr.or_else(|| ctx.lookup(&src, "footnote", sec_ctx));
                if tr.is_some() {
                    ctx.translated_nodes += 1;
                }
                let prov = provenance_from_elem(child, &mut ctx.max_page);
                elements.push(BodyElement::Footnote {
                    id,
                    text: BilingualText::new(src, tr),
                    provenance: prov,
                });
            }
        }
        _ => {}
    }
}

fn parse_boxed_text(
    elem: &XmlElem,
    sec_ctx: &str,
    ctx: &mut JatsBuildCtx,
    detected_lang: &mut Option<String>,
) -> BodyElement {
    ctx.para_seq += 1;
    let id = elem
        .attr("id")
        .map(String::from)
        .unwrap_or_else(|| format!("callout-{}", ctx.para_seq));
    let title_src = elem
        .child("caption")
        .and_then(|c| c.child("title"))
        .or_else(|| elem.child("title"))
        .or_else(|| elem.child("label"))
        .map(XmlElem::text_content)
        .filter(|s| !s.is_empty());
    let title = title_src.map(|s| {
        let tr = ctx.lookup(&s, "heading", sec_ctx);
        if tr.is_some() {
            ctx.translated_nodes += 1;
        }
        BilingualText::new(s, tr)
    });

    let mut items: Vec<CalloutItem> = Vec::new();
    for child in elem.child_elems() {
        match child.local_name() {
            "p" => {
                let txt = child.text_content();
                if txt.is_empty() {
                    continue;
                }
                if is_translation_p(child) {
                    if let Some(last) = items.last_mut() {
                        if last.text.translated.is_none() {
                            ctx.translated_nodes += 1;
                        }
                        last.text.translated = Some(txt);
                    }
                    continue;
                }
                let tr = ctx.lookup(&txt, "paragraph", sec_ctx);
                if tr.is_some() {
                    ctx.translated_nodes += 1;
                }
                items.push(CalloutItem {
                    subheading: None,
                    text: BilingualText::new(txt, tr),
                    is_bullet: false,
                    provenance: provenance_from_elem(child, &mut ctx.max_page),
                });
            }
            "sec" => {
                let sub_t = child
                    .child("title")
                    .map(|t| {
                        let s = t.text_content();
                        let tr = ctx.lookup(&s, "heading", sec_ctx);
                        BilingualText::new(s, tr)
                    })
                    .filter(|b| !b.source.is_empty());
                let (src, emb_tr) = collect_bilingual_paragraphs(child, detected_lang);
                if !src.is_empty() {
                    let tr = emb_tr.or_else(|| ctx.lookup(&src, "paragraph", sec_ctx));
                    if tr.is_some() {
                        ctx.translated_nodes += 1;
                    }
                    items.push(CalloutItem {
                        subheading: sub_t,
                        text: BilingualText::new(src, tr),
                        is_bullet: false,
                        provenance: provenance_from_elem(child, &mut ctx.max_page),
                    });
                }
            }
            "list" => {
                for li in child.children_named("list-item") {
                    let txt = li.text_content();
                    if txt.is_empty() {
                        continue;
                    }
                    let tr = ctx.lookup(&txt, "paragraph", sec_ctx);
                    if tr.is_some() {
                        ctx.translated_nodes += 1;
                    }
                    items.push(CalloutItem {
                        subheading: None,
                        text: BilingualText::new(txt, tr),
                        is_bullet: true,
                        provenance: provenance_from_elem(li, &mut ctx.max_page),
                    });
                }
            }
            _ => {}
        }
    }

    let prov = provenance_from_elem(elem, &mut ctx.max_page);
    BodyElement::Callout {
        id,
        title,
        items,
        provenance: prov,
    }
}

fn parse_table_wrap(
    elem: &XmlElem,
    ctx: &mut JatsBuildCtx,
    detected_lang: &mut Option<String>,
) -> TableNode {
    ctx.tbl_seq += 1;
    let id = elem
        .attr("id")
        .map(String::from)
        .unwrap_or_else(|| format!("tbl-{}", ctx.tbl_seq));
    let label = elem
        .child("label")
        .map(XmlElem::text_content)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("Table {}", ctx.tbl_seq));

    let caption = elem.child("caption").and_then(|cap| {
        let mut src_parts: Vec<String> = Vec::new();
        let mut tr_parts: Vec<String> = Vec::new();
        for c in cap.child_elems() {
            let txt = c.text_content();
            if txt.is_empty() {
                continue;
            }
            if is_translation_p(c) {
                if let Some(lang) = c.attr("lang") {
                    if detected_lang.is_none() {
                        *detected_lang = Some(lang.to_string());
                    }
                }
                tr_parts.push(txt);
            } else {
                src_parts.push(txt);
            }
        }
        let src = if src_parts.is_empty() {
            cap.text_content()
        } else {
            src_parts.join(" ")
        };
        if src.is_empty() {
            return None;
        }
        let emb_tr = if tr_parts.is_empty() {
            None
        } else {
            Some(tr_parts.join(" "))
        };
        let tr = emb_tr.or_else(|| ctx.lookup(&src, "caption", ""));
        if tr.is_some() {
            ctx.translated_nodes += 1;
        }
        Some(BilingualText::new(src, tr))
    });

    let footnote = elem.child("table-wrap-foot").and_then(|foot| {
        let mut src_parts: Vec<String> = Vec::new();
        let mut tr_parts: Vec<String> = Vec::new();
        let mut p_nodes = Vec::new();
        foot.find_all("p", &mut p_nodes);
        for p in p_nodes {
            let txt = p.text_content();
            if txt.is_empty() {
                continue;
            }
            if is_translation_p(p) {
                tr_parts.push(txt);
            } else {
                src_parts.push(txt);
            }
        }
        let src = if src_parts.is_empty() {
            foot.text_content()
        } else {
            src_parts.join(" ")
        };
        if src.is_empty() {
            return None;
        }
        let emb_tr = if tr_parts.is_empty() {
            None
        } else {
            Some(tr_parts.join(" "))
        };
        let tr = emb_tr.or_else(|| ctx.lookup(&src, "footnote", ""));
        if tr.is_some() {
            ctx.translated_nodes += 1;
        }
        Some(BilingualText::new(src, tr))
    });

    let table_elem = elem
        .child("table")
        .or_else(|| elem.child("alternatives").and_then(|a| a.child("table")))
        .or_else(|| elem.find_first("table"));

    let mut raw_rows: Vec<(bool, &XmlElem)> = Vec::new();
    if let Some(tbl) = table_elem {
        for child in tbl.child_elems() {
            match child.local_name() {
                "thead" => {
                    for tr in child.children_named("tr") {
                        raw_rows.push((true, tr));
                    }
                }
                "tbody" => {
                    for tr in child.children_named("tr") {
                        raw_rows.push((false, tr));
                    }
                }
                "tr" => {
                    let all_th = child
                        .child_elems()
                        .filter(|c| matches!(c.local_name(), "th" | "td"))
                        .all(|c| c.local_name() == "th");
                    raw_rows.push((all_th, child));
                }
                _ => {}
            }
        }
    }

    let mut active_rowspans: Vec<usize> = Vec::new();
    let mut rows: Vec<TableRow> = Vec::with_capacity(raw_rows.len());
    let mut max_cols = 0usize;

    for (in_thead, tr) in raw_rows {
        let mut cells: Vec<TableCell> = Vec::new();
        let mut col_cursor = 0usize;

        let cell_elems: Vec<&XmlElem> = tr
            .child_elems()
            .filter(|c| matches!(c.local_name(), "th" | "td"))
            .collect();
        let is_header = in_thead
            || (!cell_elems.is_empty() && cell_elems.iter().all(|c| c.local_name() == "th"));

        for c in &cell_elems {
            // Skip slots already occupied by a previous row's rowspan
            while col_cursor < active_rowspans.len() && active_rowspans[col_cursor] > 0 {
                col_cursor += 1;
            }
            let colspan = c
                .attr("colspan")
                .and_then(|s| s.trim().parse::<usize>().ok())
                .unwrap_or(1)
                .max(1);
            let rowspan = c
                .attr("rowspan")
                .and_then(|s| s.trim().parse::<usize>().ok())
                .unwrap_or(1)
                .max(1);
            let txt = c.text_content();
            let is_num = !is_header && is_numeric_stat_text(&txt);
            let is_bold = is_header
                || c.local_name() == "th"
                || c.child("bold").is_some()
                || c.child("b").is_some();
            let tr_val = c.attr("data-trans").map(String::from).or_else(|| {
                if is_num || txt.is_empty() {
                    None
                } else {
                    ctx.lookup(&txt, "table_cell", "")
                }
            });
            if tr_val.is_some() {
                ctx.translated_nodes += 1;
            }

            if col_cursor + colspan > active_rowspans.len() {
                active_rowspans.resize(col_cursor + colspan, 0);
            }
            if rowspan > 1 {
                for slot in &mut active_rowspans[col_cursor..col_cursor + colspan] {
                    *slot = (*slot).max(rowspan);
                }
            }
            col_cursor += colspan;

            cells.push(TableCell {
                text: BilingualText::new(txt, tr_val),
                colspan,
                rowspan,
                is_header,
                is_numeric: is_num,
                is_bold,
            });
        }

        // Account for any trailing carried-over rowspans in this row's column width
        let carried_end = active_rowspans
            .iter()
            .rposition(|&r| r > 0)
            .map(|idx| idx + 1)
            .unwrap_or(0);
        max_cols = max_cols.max(col_cursor).max(carried_end);

        // Decrement active rowspans as we finish this row
        for slot in &mut active_rowspans {
            *slot = slot.saturating_sub(1);
        }

        if cells.is_empty() {
            continue;
        }
        let explicit_group = tr.attr("content-type") == Some("group-header");
        let inferred_group = !is_header
            && cells.len() == 1
            && cells[0].colspan >= 2
            && !cells[0].is_numeric
            && !cells[0].text.source.is_empty();
        rows.push(TableRow {
            cells,
            is_header,
            is_group_row: explicit_group || inferred_group,
        });
    }

    let col_count = max_cols.max(1);
    let prov = provenance_from_elem(elem, &mut ctx.max_page);
    TableNode {
        id,
        label,
        caption,
        footnote,
        col_count,
        rows,
        low_confidence: false,
        provenance: prov,
    }
}

fn parse_fig(
    elem: &XmlElem,
    ctx: &mut JatsBuildCtx,
    detected_lang: &mut Option<String>,
) -> FigureNode {
    ctx.fig_seq += 1;
    let id = elem
        .attr("id")
        .map(String::from)
        .unwrap_or_else(|| format!("fig-{}", ctx.fig_seq));
    let label = elem
        .child("label")
        .map(XmlElem::text_content)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("Figure {}", ctx.fig_seq));
    let caption = elem.child("caption").and_then(|cap| {
        let mut src_parts: Vec<String> = Vec::new();
        let mut tr_parts: Vec<String> = Vec::new();
        for c in cap.child_elems() {
            let txt = c.text_content();
            if txt.is_empty() {
                continue;
            }
            if is_translation_p(c) {
                if let Some(lang) = c.attr("lang") {
                    if detected_lang.is_none() {
                        *detected_lang = Some(lang.to_string());
                    }
                }
                tr_parts.push(txt);
            } else {
                src_parts.push(txt);
            }
        }
        let src = if src_parts.is_empty() {
            cap.text_content()
        } else {
            src_parts.join(" ")
        };
        if src.is_empty() {
            return None;
        }
        let emb_tr = if tr_parts.is_empty() {
            None
        } else {
            Some(tr_parts.join(" "))
        };
        let tr = emb_tr.or_else(|| ctx.lookup(&src, "caption", ""));
        if tr.is_some() {
            ctx.translated_nodes += 1;
        }
        Some(BilingualText::new(src, tr))
    });
    let image_path = elem
        .find_first("graphic")
        .and_then(|g| g.attr("xlink:href").or_else(|| g.attr("href")))
        .and_then(sanitize_xml_asset_url);

    let prov = provenance_from_elem(elem, &mut ctx.max_page);
    FigureNode {
        id,
        label,
        caption,
        image_path,
        provenance: prov,
    }
}

fn sanitize_xml_asset_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let scheme_probe: String = trimmed
        .chars()
        .filter(|c| !c.is_ascii_control() && !c.is_ascii_whitespace())
        .collect::<String>()
        .to_ascii_lowercase();
    if scheme_probe.starts_with("javascript:")
        || scheme_probe.starts_with("vbscript:")
        || scheme_probe.starts_with("data:text/html")
    {
        return None;
    }
    if scheme_probe.starts_with("http://")
        || scheme_probe.starts_with("https://")
        || scheme_probe.starts_with("data:")
        || scheme_probe.starts_with("mailto:")
    {
        Some(trimmed.to_string())
    } else {
        Some(trimmed.replace('\\', "/"))
    }
}

fn extract_reference_text(ref_elem: &XmlElem) -> String {
    if let Some(mc) = ref_elem.child("mixed-citation") {
        let t = mc.text_content();
        if !t.is_empty() {
            return t;
        }
    }
    if let Some(ec) = ref_elem.child("element-citation") {
        let formatted = format_element_citation(ec);
        if !formatted.is_empty() {
            return formatted;
        }
    }
    if let Some(c) = ref_elem.child("citation") {
        let t = c.text_content();
        if !t.is_empty() {
            return t;
        }
    }
    ref_elem.text_excluding(&["label"])
}

fn format_element_citation(ec: &XmlElem) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut authors: Vec<String> = Vec::new();
    if let Some(pg) = ec.child("person-group") {
        for name in pg.children_named("name") {
            let sur = name
                .child("surname")
                .map(XmlElem::text_content)
                .unwrap_or_default();
            let giv = name
                .child("given-names")
                .map(XmlElem::text_content)
                .unwrap_or_default();
            let s = format!("{sur} {giv}").trim().to_string();
            if !s.is_empty() {
                authors.push(s);
            }
        }
        for sn in pg.children_named("string-name") {
            let s = sn.text_content();
            if !s.is_empty() {
                authors.push(s);
            }
        }
    }
    if !authors.is_empty() {
        parts.push(format!("{}.", authors.join(", ")));
    }
    if let Some(title) = ec.child("article-title").map(XmlElem::text_content) {
        if !title.is_empty() {
            parts.push(if title.ends_with('.') {
                title
            } else {
                format!("{title}.")
            });
        }
    }
    let source = ec
        .child("source")
        .map(XmlElem::text_content)
        .unwrap_or_default();
    let year = ec
        .child("year")
        .map(XmlElem::text_content)
        .unwrap_or_default();
    let volume = ec
        .child("volume")
        .map(XmlElem::text_content)
        .unwrap_or_default();
    let fpage = ec
        .child("fpage")
        .map(XmlElem::text_content)
        .unwrap_or_default();
    let lpage = ec
        .child("lpage")
        .map(XmlElem::text_content)
        .unwrap_or_default();
    let mut venue = String::new();
    if !source.is_empty() {
        venue.push_str(&source);
    }
    if !year.is_empty() {
        if !venue.is_empty() {
            venue.push(' ');
        }
        venue.push_str(&year);
    }
    if !volume.is_empty() {
        venue.push(';');
        venue.push_str(&volume);
    }
    if !fpage.is_empty() {
        venue.push(':');
        venue.push_str(&fpage);
        if !lpage.is_empty() {
            venue.push('–');
            venue.push_str(&lpage);
        }
    }
    if !venue.is_empty() {
        parts.push(venue);
    }
    if parts.is_empty() {
        ec.text_content()
    } else {
        parts.join(" ")
    }
}

fn count_sections(secs: &[SectionNode]) -> usize {
    secs.iter()
        .map(|s| 1 + count_sections(&s.subsections))
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jats::emit_jats_xml;
    use serde_json::json;

    const SAMPLE_JATS: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE article PUBLIC "-//NLM//DTD JATS (Z39.96) Journal Archiving and Interchange DTD v1.3 20210610//EN" "JATS-archivearticle1-3.dtd" [
  <!ENTITY custom "test">
]>
<article xmlns:xlink="http://www.w3.org/1999/xlink" article-type="research-article">
  <front>
    <journal-meta>
      <journal-title-group>
        <journal-title>Radiology</journal-title>
      </journal-title-group>
    </journal-meta>
    <article-meta>
      <article-id pub-id-type="pmc">PMC9876543</article-id>
      <article-id pub-id-type="doi">10.1148/radiol.2024231234</article-id>
      <title-group>
        <article-title>Deep Learning MRI Biomarkers for Early Recurrence</article-title>
      </title-group>
      <contrib-group>
        <contrib contrib-type="author">
          <name><surname>Chen</surname><given-names>Wei</given-names></name>
        </contrib>
        <contrib contrib-type="author">
          <string-name>Jane Doe</string-name>
        </contrib>
      </contrib-group>
      <pub-date pub-type="epub"><year>2024</year></pub-date>
      <abstract>
        <sec>
          <title>Purpose</title>
          <p>To evaluate deep learning MRI biomarkers for predicting early recurrence.</p>
        </sec>
        <sec>
          <title>Results</title>
          <p>The model achieved an AUC of 0.89 (&lt;0.001) across external cohorts.</p>
        </sec>
      </abstract>
      <kwd-group>
        <kwd>MRI</kwd>
        <kwd>Hepatocellular carcinoma</kwd>
      </kwd-group>
    </article-meta>
  </front>
  <body>
    <sec id="s1">
      <title>Introduction</title>
      <p>Early recurrence remains a major clinical challenge after curative resection.</p>
      <boxed-text id="box-1">
        <caption><title>Key Points</title></caption>
        <p>External validation confirmed robust calibration across three centers.</p>
      </boxed-text>
      <sec id="s1-1">
        <title>Study Rationale</title>
        <p>Standard staging captures tumor size but misses microvascular invasion.</p>
        <sec id="s1-1-1">
          <title>Radiomic Hypothesis</title>
          <p>Peritumoral enhancement reflects angiogenesis and tumor aggressiveness.</p>
        </sec>
      </sec>
    </sec>
    <sec id="s2">
      <title>Results</title>
      <table-wrap id="tbl-1">
        <label>Table 1</label>
        <caption><title>Multivariable Cox Regression Analysis</title></caption>
        <table>
          <thead>
            <tr>
              <th rowspan="2">Variable</th>
              <th colspan="2">External Cohort</th>
            </tr>
            <tr>
              <th>Hazard Ratio</th>
              <th>P Value</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td colspan="3">Clinical Features</td>
            </tr>
            <tr>
              <td>Age</td>
              <td>1.04 (1.01, 1.08)</td>
              <td>.02</td>
            </tr>
            <tr>
              <td>Peritumoral enhancement</td>
              <td>2.15 (1.30, 3.55)</td>
              <td>&lt;.001</td>
            </tr>
          </tbody>
        </table>
        <table-wrap-foot>
          <fn><p>Data in parentheses are 95% CIs.</p></fn>
        </table-wrap-foot>
      </table-wrap>
      <fig id="fig-1">
        <label>Figure 1</label>
        <caption><p>Kaplan-Meier recurrence-free survival curves stratified by risk score.</p></caption>
        <graphic xlink:href="fig1_km.png"/>
      </fig>
    </sec>
  </body>
  <back>
    <ref-list>
      <title>References</title>
      <ref id="ref-1">
        <label>1</label>
        <mixed-citation>Smith J, Lee K. Advances in liver MRI. Radiology 2022;304:12-20.</mixed-citation>
      </ref>
      <ref id="ref-2">
        <label>2</label>
        <element-citation>
          <person-group>
            <name><surname>Wang</surname><given-names>L</given-names></name>
          </person-group>
          <article-title>Radiomics in oncology</article-title>
          <source>Nature Medicine</source>
          <year>2023</year>
          <volume>29</volume>
          <fpage>100</fpage>
          <lpage>110</lpage>
        </element-citation>
      </ref>
    </ref-list>
  </back>
</article>"#;

    #[test]
    fn parses_real_jats_xml_with_nested_sections_colspan_rowspan_and_translation_overlay() {
        let tmp = std::env::temp_dir().join(format!("pf_jats_ingest_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let cache_path = tmp.join("trans-cache.zh.json");
        let cache = json!({
            "target_lang": "zh",
            "entries": {
                "k1": {"source": "Deep Learning MRI Biomarkers for Early Recurrence", "target": "用于早期复发的深度学习 MRI 生物标志物"},
                "k2": {"source": "Age", "target": "年龄"},
                "k3": {"source": "Early recurrence remains a major clinical challenge after curative resection.", "target": "根治性切除术后早期复发仍是重大临床挑战。"}
            }
        });
        fs::write(&cache_path, serde_json::to_string(&cache).unwrap()).unwrap();

        let opts = LoadOptions {
            cache_path: Some(cache_path),
            target_lang: Some("zh".into()),
            ..Default::default()
        };
        let doc = parse_jats_xml(SAMPLE_JATS, None, &opts).unwrap();

        assert_eq!(doc.meta.source_kind, "jats_xml");
        assert_eq!(doc.meta.doc_id, "PMC9876543");
        assert_eq!(doc.meta.journal.as_deref(), Some("Radiology"));
        assert_eq!(doc.meta.year.as_deref(), Some("2024"));
        assert_eq!(doc.meta.doi.as_deref(), Some("10.1148/radiol.2024231234"));
        assert_eq!(doc.meta.authors, vec!["Wei Chen", "Jane Doe"]);
        assert_eq!(doc.meta.keywords, vec!["MRI", "Hepatocellular carcinoma"]);
        assert_eq!(
            doc.meta.title.translated.as_deref(),
            Some("用于早期复发的深度学习 MRI 生物标志物")
        );

        assert_eq!(doc.abstract_sections.len(), 2);
        assert_eq!(
            doc.abstract_sections[0].heading.as_ref().unwrap().source,
            "Purpose"
        );
        assert!(doc.abstract_sections[1].text.source.contains("<0.001"));

        // Nested sections level 1 -> 2 -> 3
        assert_eq!(doc.sections.len(), 2);
        assert_eq!(doc.sections[0].level, 1);
        assert_eq!(doc.sections[0].subsections.len(), 1);
        assert_eq!(doc.sections[0].subsections[0].level, 2);
        assert_eq!(doc.sections[0].subsections[0].subsections.len(), 1);
        assert_eq!(doc.sections[0].subsections[0].subsections[0].level, 3);
        assert_eq!(doc.stats.section_count, 4);

        // Callout from <boxed-text>
        assert!(doc.sections[0]
            .elements
            .iter()
            .any(|e| matches!(e, BodyElement::Callout { .. })));

        // Table with colspan + rowspan + numeric detection + footnote + translation overlay
        assert_eq!(doc.tables.len(), 1);
        let tbl = &doc.tables[0];
        assert_eq!(tbl.col_count, 3);
        assert_eq!(tbl.rows.len(), 5);
        assert!(tbl.rows[0].is_header);
        assert_eq!(tbl.rows[0].cells[0].rowspan, 2);
        assert_eq!(tbl.rows[0].cells[1].colspan, 2);
        assert!(tbl.rows[1].is_header);
        assert!(tbl.rows[2].is_group_row);
        assert_eq!(
            tbl.rows[3].cells[0].text.translated.as_deref(),
            Some("年龄")
        );
        assert!(tbl.rows[3].cells[1].is_numeric);
        assert!(tbl.rows[3].cells[2].is_numeric);
        assert!(tbl.rows[4].cells[2].text.source.contains("<.001"));
        assert_eq!(
            tbl.footnote.as_ref().unwrap().source,
            "Data in parentheses are 95% CIs."
        );

        // Figure
        assert_eq!(doc.figures.len(), 1);
        assert_eq!(doc.figures[0].image_path.as_deref(), Some("fig1_km.png"));

        // References (<mixed-citation> and <element-citation>)
        assert_eq!(doc.references.len(), 2);
        assert!(doc.references[0].text.contains("Smith J"));
        assert!(doc.references[1].text.contains("Wang L."));
        assert!(doc.references[1]
            .text
            .contains("Nature Medicine 2023;29:100–110"));

        // Round-trip emitted JATS XML preserves bilingual title & table spans
        let re_emitted = emit_jats_xml(&doc);
        assert!(re_emitted.contains("rowspan=\"2\""));
        assert!(re_emitted.contains("colspan=\"2\""));
        let round_trip = parse_jats_xml(&re_emitted, None, &LoadOptions::default()).unwrap();
        assert_eq!(
            round_trip.meta.title.translated.as_deref(),
            Some("用于早期复发的深度学习 MRI 生物标志物")
        );
        assert_eq!(round_trip.tables[0].col_count, 3);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn rejects_non_jats_xml() {
        let rss = r#"<?xml version="1.0"?><rss><channel><title>Feed</title></channel></rss>"#;
        let err = validate_jats_xml(rss).unwrap_err();
        assert!(err.contains("not a JATS/PMC <article>"));

        let empty_art = r#"<article></article>"#;
        let err2 = validate_jats_xml(empty_art).unwrap_err();
        assert!(err2.contains("missing both <front> and <body>"));
    }

    #[test]
    fn parses_pmc_articleset_wrapper_and_floats_group() {
        let pmc_wrapped = r#"<?xml version="1.0" encoding="UTF-8"?>
<pmc-articleset>
  <article>
    <front>
      <article-meta>
        <article-id pub-id-type="pmc">PMC112233</article-id>
        <title-group><article-title>Wrapped PMC Article</article-title></title-group>
      </article-meta>
    </front>
    <body>
      <p>Lead-in paragraph before sections.</p>
      <sec id="s1">
        <title>Methods</title>
        <list>
          <list-item><p>First inclusion criterion.</p></list-item>
          <list-item><p>Second inclusion criterion.</p></list-item>
        </list>
      </sec>
    </body>
    <floats-group>
      <fig id="fg-1">
        <label>Figure 1</label>
        <caption><p>Floats-group schematic diagram.</p></caption>
        <graphic xlink:href="scheme.jpg"/>
      </fig>
    </floats-group>
  </article>
</pmc-articleset>"#;

        let doc = parse_jats_xml(pmc_wrapped, None, &LoadOptions::default()).unwrap();
        assert_eq!(doc.meta.doc_id, "PMC112233");
        assert_eq!(doc.meta.title.source, "Wrapped PMC Article");
        assert_eq!(doc.figures.len(), 1);
        assert_eq!(doc.figures[0].image_path.as_deref(), Some("scheme.jpg"));
        assert!(doc.sections.len() >= 2);
    }

    #[test]
    fn sanitize_xml_asset_url_rejects_unsafe_schemes_and_normalizes_backslashes() {
        assert_eq!(sanitize_xml_asset_url("javascript:alert(1)"), None);
        assert_eq!(sanitize_xml_asset_url("VbScRiPt:foo"), None);
        assert_eq!(sanitize_xml_asset_url("data:text/html;base64,abc"), None);
        assert_eq!(
            sanitize_xml_asset_url(r"media\fig1_km.png"),
            Some("media/fig1_km.png".to_string())
        );
        assert_eq!(
            sanitize_xml_asset_url("https://cdn.example.org/fig.png"),
            Some("https://cdn.example.org/fig.png".to_string())
        );
    }
}
