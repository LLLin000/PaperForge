//! Clean academic HTML extractor + strict anti-snapshot quality gate -> canonical `DocumentIr`.
//!
//! Designed to accept genuine semantic academic HTML (ar5iv, Nature, eLife, PLOS,
//! Frontiers, PMC HTML, clean `<article>`/`<main>` with real headings, paragraphs,
//! tables, and figures) while **strictly rejecting** noisy Zotero/SingleFile web
//! snapshots, paywall/login walls, cookie walls, Cloudflare/bot checks, JS-only
//! SPA shells (`<div id="root"></div>`), and low-prose-density pages so the auto
//! router can safely fall back to PDF/`.pfocr-bundle`.

use crate::ingest_xml::decode_xml_entities;
use crate::loader::{load_translation_lookup, LoadOptions};
use crate::model::{
    AbstractSection, ArticleMeta, BilingualText, BodyElement, CalloutItem, DocumentIr, FigureNode,
    Provenance, ReconstructStats, ReferenceItem, SectionNode, TableCell, TableNode, TableRow,
};
use crate::table::{is_numeric_stat_text, TranslationLookup};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

static DOI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\b(10\.\d{4,9}/[^\s,;<>"']+)"#).unwrap());
static YEAR_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(19\d{2}|20\d{2})\b").unwrap());
static FIG_LABEL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*((?:fig(?:ure)?\.?)\s*\d+[a-z]?)\s*[:.\-—]?\s*(.*)$").unwrap()
});
static TBL_LABEL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*(table\s*\d+[a-z]?)\s*[:.\-—]?\s*(.*)$").unwrap());
static ABS_LEAD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(background|purpose|objective|objectives|aim|aims|methods|materials\s+and\s+methods|patients\s+and\s+methods|results|findings|conclusion|conclusions|summary|significance)\s*[:：\-—]\s*(.*)$").unwrap()
});

/// Structured verdict returned by `assess_html_quality`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HtmlQualityAssessment {
    pub accepted: bool,
    pub score: f64,
    pub reason: String,
    pub detected_source: Option<String>,
    pub prose_chars: usize,
    pub heading_count: usize,
    pub paragraph_count: usize,
    pub table_count: usize,
    pub figure_count: usize,
    pub prose_density: f64,
    pub noise_signals: Vec<String>,
}

#[derive(Clone, Debug)]
enum HtmlNode {
    Element(HtmlElem),
    Text(String),
}

#[derive(Clone, Debug)]
struct HtmlElem {
    tag: String, // always ASCII lowercase
    attrs: Vec<(String, String)>,
    children: Vec<HtmlNode>,
}

impl HtmlElem {
    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    fn id_str(&self) -> &str {
        self.attr("id").unwrap_or("")
    }

    fn class_str(&self) -> &str {
        self.attr("class").unwrap_or("")
    }

    fn child_elems(&self) -> impl Iterator<Item = &HtmlElem> {
        self.children.iter().filter_map(|n| match n {
            HtmlNode::Element(e) => Some(e),
            HtmlNode::Text(_) => None,
        })
    }

    fn find_first_tag(&self, tag: &str) -> Option<&HtmlElem> {
        if self.tag == tag {
            return Some(self);
        }
        for c in self.child_elems() {
            if let Some(found) = c.find_first_tag(tag) {
                return Some(found);
            }
        }
        None
    }

    fn find_all_tag<'a>(&'a self, tag: &str, out: &mut Vec<&'a HtmlElem>) {
        if self.tag == tag {
            out.push(self);
        }
        for c in self.child_elems() {
            c.find_all_tag(tag, out);
        }
    }

    fn text_content(&self) -> String {
        let mut buf = String::new();
        self.collect_text(&mut buf, false);
        normalize_ws(&buf)
    }

    fn text_content_no_chrome(&self) -> String {
        let mut buf = String::new();
        self.collect_text(&mut buf, true);
        normalize_ws(&buf)
    }

    fn collect_text(&self, out: &mut String, skip_chrome: bool) {
        if skip_chrome && is_chrome_subtree(self) {
            return;
        }
        if matches!(
            self.tag.as_str(),
            "script" | "style" | "noscript" | "template" | "svg"
        ) {
            return;
        }
        for child in &self.children {
            match child {
                HtmlNode::Text(t) => out.push_str(t),
                HtmlNode::Element(e) => {
                    if e.tag == "br" {
                        out.push(' ');
                        continue;
                    }
                    let block = matches!(
                        e.tag.as_str(),
                        "p" | "div"
                            | "section"
                            | "article"
                            | "li"
                            | "h1"
                            | "h2"
                            | "h3"
                            | "h4"
                            | "h5"
                            | "h6"
                            | "tr"
                            | "td"
                            | "th"
                            | "figcaption"
                            | "caption"
                            | "blockquote"
                    );
                    if block && !out.is_empty() && !out.ends_with(' ') {
                        out.push(' ');
                    }
                    e.collect_text(out, skip_chrome);
                    if block && !out.ends_with(' ') {
                        out.push(' ');
                    }
                }
            }
        }
    }
}

fn normalize_ws(raw: &str) -> String {
    raw.replace('\u{00a0}', " ")
        .replace('\u{0002}', "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn is_void_html_tag(tag: &str) -> bool {
    matches!(
        tag,
        "area"
            | "base"
            | "br"
            | "col"
            | "embed"
            | "hr"
            | "img"
            | "input"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
    )
}

fn is_raw_text_tag(tag: &str) -> bool {
    matches!(tag, "script" | "style" | "noscript" | "template" | "svg")
}

struct HtmlParseResult {
    root: HtmlElem,
    raw_non_content_bytes: usize,
    noscript_text: String,
}

struct HtmlParser<'a> {
    src: &'a str,
    pos: usize,
    raw_non_content_bytes: usize,
    noscript_text: String,
}

impl<'a> HtmlParser<'a> {
    fn new(src: &'a str) -> Self {
        let stripped = src.strip_prefix('\u{feff}').unwrap_or(src);
        Self {
            src: stripped,
            pos: 0,
            raw_non_content_bytes: 0,
            noscript_text: String::new(),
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

    fn parse(mut self) -> HtmlParseResult {
        let mut stack: Vec<HtmlElem> = vec![HtmlElem {
            tag: "document".to_string(),
            attrs: Vec::new(),
            children: Vec::new(),
        }];

        while self.pos < self.src.len() {
            if self.starts_with("<!--") {
                if let Some(end) = self.rest().find("-->") {
                    self.pos += end + 3;
                } else {
                    break;
                }
            } else if self.starts_with("<!") || self.starts_with("<?") {
                if let Some(gt) = self.rest().find('>') {
                    self.pos += gt + 1;
                } else {
                    break;
                }
            } else if self.starts_with("</") {
                self.pos += 2;
                let close_tag = self.read_tag_name().to_ascii_lowercase();
                if let Some(gt) = self.rest().find('>') {
                    self.pos += gt + 1;
                } else {
                    self.pos = self.src.len();
                }
                if !close_tag.is_empty() {
                    // Never pop the synthetic root at index 0
                    if let Some(idx) = stack[1..].iter().rposition(|e| e.tag == close_tag) {
                        let target = idx + 1;
                        while stack.len() > target {
                            let finished = stack.pop().unwrap();
                            stack
                                .last_mut()
                                .unwrap()
                                .children
                                .push(HtmlNode::Element(finished));
                        }
                    }
                }
            } else if self.starts_with("<") {
                let Some((elem, self_closing)) = self.read_open_tag() else {
                    // Stray '<' in text
                    stack
                        .last_mut()
                        .unwrap()
                        .children
                        .push(HtmlNode::Text("<".to_string()));
                    continue;
                };

                // Implicitly close optional-end HTML tags to keep trees clean
                auto_close_before(&mut stack, &elem.tag);

                if is_raw_text_tag(&elem.tag) && !self_closing {
                    let raw_body = self.consume_until_close(&elem.tag);
                    self.raw_non_content_bytes += raw_body.len();
                    if elem.tag == "noscript" {
                        if !self.noscript_text.is_empty() {
                            self.noscript_text.push(' ');
                        }
                        self.noscript_text.push_str(&raw_body);
                    }
                    // Keep element node (empty) so callers can still count `<script>`/`<style>`/`<noscript>`
                    stack
                        .last_mut()
                        .unwrap()
                        .children
                        .push(HtmlNode::Element(elem));
                } else if self_closing || is_void_html_tag(&elem.tag) {
                    stack
                        .last_mut()
                        .unwrap()
                        .children
                        .push(HtmlNode::Element(elem));
                } else {
                    stack.push(elem);
                }
            } else {
                let next_lt = self.rest().find('<').unwrap_or(self.rest().len());
                let raw = &self.rest()[..next_lt];
                self.pos += next_lt;
                if !raw.is_empty() {
                    stack
                        .last_mut()
                        .unwrap()
                        .children
                        .push(HtmlNode::Text(decode_xml_entities(raw)));
                }
            }
        }

        while stack.len() > 1 {
            let finished = stack.pop().unwrap();
            stack
                .last_mut()
                .unwrap()
                .children
                .push(HtmlNode::Element(finished));
        }

        HtmlParseResult {
            root: stack.pop().unwrap(),
            raw_non_content_bytes: self.raw_non_content_bytes,
            noscript_text: self.noscript_text,
        }
    }

    fn consume_until_close(&mut self, tag: &str) -> String {
        let start = self.pos;
        let close_needle = format!("</{tag}");
        let rest_lower = self.rest().to_ascii_lowercase();
        if let Some(rel) = rest_lower.find(&close_needle) {
            let body = self.src[start..start + rel].to_string();
            self.pos = start + rel + close_needle.len();
            if let Some(gt) = self.rest().find('>') {
                self.pos += gt + 1;
            }
            body
        } else {
            let body = self.rest().to_string();
            self.pos = self.src.len();
            body
        }
    }

    fn read_tag_name(&mut self) -> String {
        let start = self.pos;
        while let Some(ch) = self.rest().chars().next() {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | ':') {
                self.pos += ch.len_utf8();
            } else {
                break;
            }
        }
        self.src[start..self.pos].to_string()
    }

    fn read_open_tag(&mut self) -> Option<(HtmlElem, bool)> {
        self.pos += 1; // '<'
        let tag = self.read_tag_name().to_ascii_lowercase();
        if tag.is_empty() {
            return None;
        }
        let mut attrs: Vec<(String, String)> = Vec::new();
        loop {
            self.skip_ws();
            if self.pos >= self.src.len() {
                return Some((
                    HtmlElem {
                        tag,
                        attrs,
                        children: Vec::new(),
                    },
                    false,
                ));
            }
            if self.starts_with("/>") {
                self.pos += 2;
                return Some((
                    HtmlElem {
                        tag,
                        attrs,
                        children: Vec::new(),
                    },
                    true,
                ));
            }
            if self.starts_with(">") {
                self.pos += 1;
                return Some((
                    HtmlElem {
                        tag,
                        attrs,
                        children: Vec::new(),
                    },
                    false,
                ));
            }
            let attr_name = self.read_tag_name().to_ascii_lowercase();
            if attr_name.is_empty() {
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

fn auto_close_before(stack: &mut Vec<HtmlElem>, next_tag: &str) {
    let should_close_top = |top: &str| -> bool {
        match top {
            "p" => matches!(
                next_tag,
                "p" | "div"
                    | "section"
                    | "article"
                    | "main"
                    | "header"
                    | "footer"
                    | "nav"
                    | "aside"
                    | "h1"
                    | "h2"
                    | "h3"
                    | "h4"
                    | "h5"
                    | "h6"
                    | "ul"
                    | "ol"
                    | "table"
                    | "figure"
                    | "blockquote"
                    | "form"
            ),
            "li" => next_tag == "li",
            "td" | "th" => matches!(next_tag, "td" | "th" | "tr"),
            "tr" => matches!(next_tag, "tr" | "thead" | "tbody" | "tfoot"),
            "thead" | "tbody" => matches!(next_tag, "tbody" | "tfoot"),
            _ => false,
        }
    };
    while stack.len() > 1 && should_close_top(&stack.last().unwrap().tag) {
        let finished = stack.pop().unwrap();
        stack
            .last_mut()
            .unwrap()
            .children
            .push(HtmlNode::Element(finished));
    }
}

fn is_chrome_subtree(el: &HtmlElem) -> bool {
    if matches!(
        el.tag.as_str(),
        "nav" | "footer" | "form" | "script" | "style" | "noscript" | "template" | "iframe" | "svg"
    ) {
        return true;
    }
    if el.attr("aria-hidden") == Some("true") || el.attr("hidden").is_some() {
        return true;
    }
    let role = el.attr("role").unwrap_or("").to_ascii_lowercase();
    if matches!(
        role.as_str(),
        "navigation"
            | "banner"
            | "contentinfo"
            | "complementary"
            | "search"
            | "dialog"
            | "alertdialog"
    ) {
        return true;
    }
    if el.tag == "aside" {
        let cls = el.class_str().to_ascii_lowercase();
        let is_academic_callout = cls.contains("callout")
            || cls.contains("boxed")
            || cls.contains("highlight")
            || cls.contains("key-point")
            || cls.contains("summary-box");
        if !is_academic_callout {
            return true;
        }
    }
    let ident = format!("{} {}", el.id_str(), el.class_str()).to_ascii_lowercase();
    if ident.trim().is_empty() {
        return false;
    }
    // Never classify explicit article/abstract/table/figure containers as chrome
    if ident.contains("article-body")
        || ident.contains("ltx_document")
        || ident.contains("ltx_section")
        || ident.contains("c-article")
        || ident.contains("abstract")
        || ident.contains("table-wrap")
    {
        return false;
    }
    const CHROME_PATTERNS: &[&str] = &[
        "cookie",
        "consent",
        "onetrust",
        "paywall",
        "login-wall",
        "sign-in",
        "signin",
        "subscribe",
        "sidebar",
        "side-bar",
        "related-articles",
        "recommended-articles",
        "share-tools",
        "social-share",
        "breadcrumb",
        "navbar",
        "nav-bar",
        "site-header",
        "site-footer",
        "promo-banner",
        "ad-banner",
        "advert",
        "modal",
        "popup",
        "single-file-infobar",
        "zotero-snapshot",
    ];
    CHROME_PATTERNS.iter().any(|p| ident.contains(p))
}

fn detect_publisher_source(html_lower: &str, root: &HtmlElem) -> Option<String> {
    if html_lower.contains("ltx_document") || html_lower.contains("ar5iv.labs.arxiv.org") {
        return Some("ar5iv".to_string());
    }
    if html_lower.contains("c-article-body")
        || html_lower.contains("c-article-title")
        || html_lower.contains("nature.com/articles")
    {
        return Some("nature".to_string());
    }
    if html_lower.contains("elifesciences.org") || html_lower.contains("article-section__body") {
        return Some("elife".to_string());
    }
    if html_lower.contains("journals.plos.org") || html_lower.contains("id=\"arttext\"") {
        return Some("plos".to_string());
    }
    if html_lower.contains("frontiersin.org") || html_lower.contains("journalfulltext") {
        return Some("frontiers".to_string());
    }
    if html_lower.contains("pmc.ncbi.nlm.nih.gov")
        || html_lower.contains("ncbi.nlm.nih.gov/pmc")
        || html_lower.contains("jig-ncbi")
        || html_lower.contains("class=\"tsec")
    {
        return Some("pmc".to_string());
    }
    if root.find_first_tag("article").is_some() || root.find_first_tag("main").is_some() {
        return Some("semantic_article".to_string());
    }
    None
}

fn select_main_content_root<'a>(doc_root: &'a HtmlElem) -> (&'a HtmlElem, bool) {
    let mut candidates: Vec<&'a HtmlElem> = Vec::new();
    doc_root.find_all_tag("article", &mut candidates);
    if !candidates.is_empty() {
        let best = candidates
            .into_iter()
            .max_by_key(|el| el.text_content_no_chrome().len())
            .unwrap();
        return (best, true);
    }

    let mut mains: Vec<&'a HtmlElem> = Vec::new();
    doc_root.find_all_tag("main", &mut mains);
    if !mains.is_empty() {
        let best = mains
            .into_iter()
            .max_by_key(|el| el.text_content_no_chrome().len())
            .unwrap();
        return (best, true);
    }

    // Known publisher content containers or role="main"
    let mut publisher_roots: Vec<&'a HtmlElem> = Vec::new();
    collect_publisher_roots(doc_root, &mut publisher_roots);
    if !publisher_roots.is_empty() {
        let best = publisher_roots
            .into_iter()
            .max_by_key(|el| el.text_content_no_chrome().len())
            .unwrap();
        return (best, true);
    }

    if let Some(body) = doc_root.find_first_tag("body") {
        (body, false)
    } else {
        (doc_root, false)
    }
}

fn collect_publisher_roots<'a>(el: &'a HtmlElem, out: &mut Vec<&'a HtmlElem>) {
    let role = el.attr("role").unwrap_or("");
    let id = el.id_str().to_ascii_lowercase();
    let cls = el.class_str().to_ascii_lowercase();
    if role.eq_ignore_ascii_case("main")
        || cls.contains("ltx_document")
        || cls.contains("c-article-body")
        || cls.contains("article-body")
        || cls.contains("journalfulltext")
        || id == "arttext"
        || id == "main-content"
        || id == "mc"
    {
        out.push(el);
        return;
    }
    for c in el.child_elems() {
        collect_publisher_roots(c, out);
    }
}

#[derive(Default)]
struct MainMetrics {
    prose_chars: usize,
    total_main_chars: usize,
    link_chars: usize,
    paragraph_count: usize,
    heading_count: usize,
    has_h1: bool,
    table_count: usize,
    figure_count: usize,
}

fn measure_main_subtree(el: &HtmlElem, in_link: bool, out: &mut MainMetrics) {
    if is_chrome_subtree(el) {
        return;
    }
    match el.tag.as_str() {
        "h1" => {
            if !el.text_content().is_empty() {
                out.has_h1 = true;
            }
        }
        "h2" | "h3" | "h4" => {
            if el.text_content().len() >= 2 {
                out.heading_count += 1;
            }
        }
        "p" => {
            let txt = el.text_content_no_chrome();
            if txt.len() >= 30 {
                out.paragraph_count += 1;
                out.prose_chars += txt.len();
            } else if txt.len() >= 10 {
                out.prose_chars += txt.len();
            }
        }
        "blockquote" => {
            let txt = el.text_content_no_chrome();
            if txt.len() >= 30 {
                out.prose_chars += txt.len();
            }
        }
        "table" => {
            out.table_count += 1;
        }
        "figure" if el.find_first_tag("table").is_none() => {
            out.figure_count += 1;
        }
        _ => {}
    }

    let now_link = in_link || el.tag == "a";
    for child in &el.children {
        match child {
            HtmlNode::Text(t) => {
                let len = normalize_ws(t).len();
                out.total_main_chars += len;
                if now_link {
                    out.link_chars += len;
                }
            }
            HtmlNode::Element(c) => measure_main_subtree(c, now_link, out),
        }
    }
}

fn count_interactive_chrome(el: &HtmlElem) -> usize {
    let mut n = usize::from(matches!(
        el.tag.as_str(),
        "nav" | "form" | "input" | "select" | "button" | "iframe"
    ));
    for c in el.child_elems() {
        n += count_interactive_chrome(c);
    }
    n
}

fn has_spa_shell_root(el: &HtmlElem) -> bool {
    let id = el.id_str().to_ascii_lowercase();
    if matches!(
        id.as_str(),
        "root" | "app" | "__next" | "__nuxt" | "ember-application" | "svelte"
    ) && el.text_content().len() < 120
    {
        return true;
    }
    if matches!(el.tag.as_str(), "app-root" | "ng-view") && el.text_content().len() < 120 {
        return true;
    }
    el.child_elems().any(has_spa_shell_root)
}

/// Strictly assess whether an HTML document is clean academic HTML suitable for direct
/// semantic reconstruction, or noisy web/snapshot/wall junk that must fall back to PDF OCR.
pub fn assess_html_quality(html: &str) -> HtmlQualityAssessment {
    let raw_len = html.len();
    if raw_len < 150 || !html.contains('<') {
        return HtmlQualityAssessment {
            accepted: false,
            score: 0.0,
            reason: "HTML document is empty or too short (<150 bytes)".to_string(),
            detected_source: None,
            prose_chars: 0,
            heading_count: 0,
            paragraph_count: 0,
            table_count: 0,
            figure_count: 0,
            prose_density: 0.0,
            noise_signals: vec!["too_short".to_string()],
        };
    }

    let parsed = HtmlParser::new(html).parse();
    let html_lower = html.to_ascii_lowercase();
    let detected_source = detect_publisher_source(&html_lower, &parsed.root);
    let (main_root, has_semantic_root) = select_main_content_root(&parsed.root);

    let mut metrics = MainMetrics::default();
    measure_main_subtree(main_root, false, &mut metrics);

    let total_visible_text = parsed
        .root
        .find_first_tag("body")
        .unwrap_or(&parsed.root)
        .text_content();
    let total_visible_lower = total_visible_text.to_ascii_lowercase();
    let main_text_lower = main_root.text_content_no_chrome().to_ascii_lowercase();

    let total_visible_chars = total_visible_text.len().max(1);
    let prose_density = (metrics.prose_chars as f64 / total_visible_chars as f64).min(1.0);
    let raw_prose_ratio = metrics.prose_chars as f64 / raw_len.max(1) as f64;
    let link_density = if metrics.total_main_chars > 0 {
        metrics.link_chars as f64 / metrics.total_main_chars as f64
    } else {
        0.0
    };
    let non_content_ratio = parsed.raw_non_content_bytes as f64 / raw_len.max(1) as f64;
    let interactive_chrome = count_interactive_chrome(&parsed.root);

    let title_lower = parsed
        .root
        .find_first_tag("title")
        .map(HtmlElem::text_content)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let h1_lower = main_root
        .find_first_tag("h1")
        .or_else(|| parsed.root.find_first_tag("h1"))
        .map(HtmlElem::text_content)
        .unwrap_or_default()
        .to_ascii_lowercase();

    let mut noise_signals: Vec<String> = Vec::new();

    // 1. Bot / Cloudflare / HTTP error / Login page title gate
    const BLOCK_TITLES: &[&str] = &[
        "just a moment",
        "attention required",
        "access denied",
        "403 forbidden",
        "404 not found",
        "page not found",
        "checking your browser",
        "verify you are human",
        "captcha",
        "sign in",
        "log in",
        "login",
        "cookie settings",
        "cookie consent",
    ];
    for pat in BLOCK_TITLES {
        if title_lower.contains(pat) || h1_lower == *pat || h1_lower.starts_with(pat) {
            noise_signals.push(format!("block_page_title:{pat}"));
            return HtmlQualityAssessment {
                accepted: false,
                score: 0.0,
                reason: format!("blocked by error/login/bot-verification page ('{pat}')"),
                detected_source,
                prose_chars: metrics.prose_chars,
                heading_count: metrics.heading_count,
                paragraph_count: metrics.paragraph_count,
                table_count: metrics.table_count,
                figure_count: metrics.figure_count,
                prose_density,
                noise_signals,
            };
        }
    }

    // 2. JS-only SPA shell detection
    let noscript_lower = parsed.noscript_text.to_ascii_lowercase();
    let js_required = noscript_lower.contains("enable javascript")
        || noscript_lower.contains("javascript is required")
        || noscript_lower.contains("requires javascript")
        || total_visible_lower.contains("you need to enable javascript")
        || total_visible_lower.contains("please enable javascript");
    let spa_root = has_spa_shell_root(&parsed.root);
    if spa_root {
        noise_signals.push("spa_shell_root".to_string());
    }
    if js_required {
        noise_signals.push("js_required_wall".to_string());
    }
    if (spa_root || js_required) && (metrics.prose_chars < 600 || metrics.paragraph_count < 2) {
        return HtmlQualityAssessment {
            accepted: false,
            score: 0.05,
            reason:
                "JS-only SPA shell without rendered academic prose (falling back to OCR bundle)"
                    .to_string(),
            detected_source,
            prose_chars: metrics.prose_chars,
            heading_count: metrics.heading_count,
            paragraph_count: metrics.paragraph_count,
            table_count: metrics.table_count,
            figure_count: metrics.figure_count,
            prose_density,
            noise_signals,
        };
    }

    // 3. Zotero / SingleFile web snapshot detection
    let has_singlefile_or_zotero = html_lower.contains("page saved with singlefile")
        || html_lower.contains("data-singlefile")
        || html_lower.contains("single-file-infobar")
        || html_lower.contains("zotero-snapshot")
        || html_lower.contains("savepage-")
        || html_lower.contains("sf-hidden");
    let data_uri_count = html_lower.matches("data:image/").count();
    if has_singlefile_or_zotero {
        noise_signals.push("zotero_singlefile_snapshot".to_string());
    }
    if data_uri_count >= 8 {
        noise_signals.push(format!("inline_data_uris:{data_uri_count}"));
    }
    if non_content_ratio > 0.65 {
        noise_signals.push(format!("heavy_script_style_ratio:{non_content_ratio:.2}"));
    }

    // 4. Paywall / institutional login wall signals
    const PAYWALL_PHRASES: &[&str] = &[
        "sign in to access",
        "log in to view",
        "sign in via your institution",
        "access through your institution",
        "institutional login",
        "purchase pdf",
        "buy this article",
        "rent this article",
        "subscribe to read",
        "this article requires a subscription",
        "get full access",
        "get access to this article",
        "shibboleth",
        "openathens",
        "already a subscriber",
        "check institutional access",
    ];
    let paywall_hits: Vec<&str> = PAYWALL_PHRASES
        .iter()
        .copied()
        .filter(|p| total_visible_lower.contains(p))
        .collect();
    let paywall_in_main = PAYWALL_PHRASES.iter().any(|p| main_text_lower.contains(p));
    if !paywall_hits.is_empty() {
        noise_signals.push(format!("paywall_markers:{}", paywall_hits.join(",")));
    }

    // 5. Cookie / consent wall signals
    const COOKIE_PHRASES: &[&str] = &[
        "accept all cookies",
        "reject all cookies",
        "we use cookies",
        "manage cookie preferences",
        "cookie consent",
        "privacy preference center",
        "essential cookies",
        "your privacy choices",
    ];
    let cookie_hits: Vec<&str> = COOKIE_PHRASES
        .iter()
        .copied()
        .filter(|p| total_visible_lower.contains(p))
        .collect();
    if !cookie_hits.is_empty() {
        noise_signals.push(format!("cookie_wall_markers:{}", cookie_hits.join(",")));
    }

    if link_density > 0.42 {
        noise_signals.push(format!("high_link_density:{link_density:.2}"));
    }
    if prose_density < 0.30 {
        noise_signals.push(format!("low_prose_density:{prose_density:.2}"));
    }
    if interactive_chrome >= 12 && interactive_chrome > metrics.paragraph_count * 2 {
        noise_signals.push(format!("heavy_interactive_chrome:{interactive_chrome}"));
    }

    // Evaluate strict rejection gates
    if has_singlefile_or_zotero
        && (non_content_ratio > 0.45
            || prose_density < 0.60
            || raw_prose_ratio < 0.15
            || interactive_chrome >= 6
            || !paywall_hits.is_empty()
            || !cookie_hits.is_empty()
            || metrics.heading_count < 3)
    {
        return HtmlQualityAssessment {
            accepted: false,
            score: 0.15,
            reason: format!(
                "noisy Zotero/SingleFile web snapshot rejected (prose_density={:.0}%, raw_prose={:.1}%, signals={})",
                prose_density * 100.0,
                raw_prose_ratio * 100.0,
                noise_signals.join("; ")
            ),
            detected_source,
            prose_chars: metrics.prose_chars,
            heading_count: metrics.heading_count,
            paragraph_count: metrics.paragraph_count,
            table_count: metrics.table_count,
            figure_count: metrics.figure_count,
            prose_density,
            noise_signals,
        };
    }

    if !paywall_hits.is_empty()
        && (paywall_in_main
            || metrics.prose_chars < 2200
            || metrics.heading_count < 2
            || metrics.paragraph_count < 4)
    {
        return HtmlQualityAssessment {
            accepted: false,
            score: 0.10,
            reason: format!(
                "paywall or institutional login wall detected ({}) with insufficient full-text prose ({} chars)",
                paywall_hits.join(", "),
                metrics.prose_chars
            ),
            detected_source,
            prose_chars: metrics.prose_chars,
            heading_count: metrics.heading_count,
            paragraph_count: metrics.paragraph_count,
            table_count: metrics.table_count,
            figure_count: metrics.figure_count,
            prose_density,
            noise_signals,
        };
    }

    if !cookie_hits.is_empty()
        && (metrics.prose_chars < 2000
            || metrics.heading_count < 2
            || metrics.paragraph_count < 3
            || prose_density < 0.45)
    {
        return HtmlQualityAssessment {
            accepted: false,
            score: 0.15,
            reason: format!(
                "cookie/consent wall detected ({}) with insufficient full-text prose ({} chars, density={:.0}%)",
                cookie_hits.join(", "),
                metrics.prose_chars,
                prose_density * 100.0
            ),
            detected_source,
            prose_chars: metrics.prose_chars,
            heading_count: metrics.heading_count,
            paragraph_count: metrics.paragraph_count,
            table_count: metrics.table_count,
            figure_count: metrics.figure_count,
            prose_density,
            noise_signals,
        };
    }

    if link_density > 0.42 && metrics.prose_chars < 3000 {
        return HtmlQualityAssessment {
            accepted: false,
            score: 0.20,
            reason: format!(
                "high link density ({:.0}%) indicates navigation/portal page rather than clean academic article",
                link_density * 100.0
            ),
            detected_source,
            prose_chars: metrics.prose_chars,
            heading_count: metrics.heading_count,
            paragraph_count: metrics.paragraph_count,
            table_count: metrics.table_count,
            figure_count: metrics.figure_count,
            prose_density,
            noise_signals,
        };
    }

    if prose_density < 0.30 {
        return HtmlQualityAssessment {
            accepted: false,
            score: 0.20,
            reason: format!(
                "low prose density ({:.0}% of visible text is article prose; {} prose chars / {} total chars)",
                prose_density * 100.0,
                metrics.prose_chars,
                total_visible_chars
            ),
            detected_source,
            prose_chars: metrics.prose_chars,
            heading_count: metrics.heading_count,
            paragraph_count: metrics.paragraph_count,
            table_count: metrics.table_count,
            figure_count: metrics.figure_count,
            prose_density,
            noise_signals,
        };
    }

    if raw_len > 12_000 && raw_prose_ratio < 0.04 {
        return HtmlQualityAssessment {
            accepted: false,
            score: 0.20,
            reason: format!(
                "excessive HTML/CSS/JS snapshot boilerplate (prose is only {:.1}% of {} bytes)",
                raw_prose_ratio * 100.0,
                raw_len
            ),
            detected_source,
            prose_chars: metrics.prose_chars,
            heading_count: metrics.heading_count,
            paragraph_count: metrics.paragraph_count,
            table_count: metrics.table_count,
            figure_count: metrics.figure_count,
            prose_density,
            noise_signals,
        };
    }

    if interactive_chrome >= 12
        && interactive_chrome > metrics.paragraph_count * 2
        && metrics.prose_chars < 2500
    {
        return HtmlQualityAssessment {
            accepted: false,
            score: 0.25,
            reason: format!(
                "excessive interactive web chrome ({interactive_chrome} nav/form/button controls vs {} paragraphs)",
                metrics.paragraph_count
            ),
            detected_source,
            prose_chars: metrics.prose_chars,
            heading_count: metrics.heading_count,
            paragraph_count: metrics.paragraph_count,
            table_count: metrics.table_count,
            figure_count: metrics.figure_count,
            prose_density,
            noise_signals,
        };
    }

    if metrics.prose_chars < 220
        || metrics.paragraph_count < 2
        || (metrics.heading_count < 1 && !metrics.has_h1)
    {
        return HtmlQualityAssessment {
            accepted: false,
            score: 0.25,
            reason: format!(
                "insufficient academic article content (prose_chars={}, paragraphs={}, headings={})",
                metrics.prose_chars, metrics.paragraph_count, metrics.heading_count
            ),
            detected_source,
            prose_chars: metrics.prose_chars,
            heading_count: metrics.heading_count,
            paragraph_count: metrics.paragraph_count,
            table_count: metrics.table_count,
            figure_count: metrics.figure_count,
            prose_density,
            noise_signals,
        };
    }

    if !has_semantic_root && metrics.heading_count < 2 {
        return HtmlQualityAssessment {
            accepted: false,
            score: 0.35,
            reason:
                "missing semantic <article>/<main> container and multi-section academic headings"
                    .to_string(),
            detected_source,
            prose_chars: metrics.prose_chars,
            heading_count: metrics.heading_count,
            paragraph_count: metrics.paragraph_count,
            table_count: metrics.table_count,
            figure_count: metrics.figure_count,
            prose_density,
            noise_signals,
        };
    }

    // Accepted clean academic HTML!
    let mut score = 0.65_f64;
    if has_semantic_root {
        score += 0.12;
    }
    if detected_source
        .as_deref()
        .is_some_and(|s| s != "semantic_article")
    {
        score += 0.08;
    }
    if metrics.heading_count >= 2 {
        score += 0.05;
    }
    if metrics.table_count > 0 || metrics.figure_count > 0 {
        score += 0.05;
    }
    if prose_density >= 0.65 {
        score += 0.05;
    }
    score = score.min(1.0);

    let src_label = detected_source.as_deref().unwrap_or("academic_html");
    HtmlQualityAssessment {
        accepted: true,
        score,
        reason: format!(
            "clean academic HTML accepted (source={src_label}, prose={} chars, headings={}, paragraphs={}, tables={}, density={:.0}%)",
            metrics.prose_chars,
            metrics.heading_count,
            metrics.paragraph_count,
            metrics.table_count,
            prose_density * 100.0
        ),
        detected_source,
        prose_chars: metrics.prose_chars,
        heading_count: metrics.heading_count,
        paragraph_count: metrics.paragraph_count,
        table_count: metrics.table_count,
        figure_count: metrics.figure_count,
        prose_density,
        noise_signals,
    }
}

/// Load a clean academic HTML file from disk, run the strict quality gate, and convert into `DocumentIr`.
pub fn load_academic_html_file(path: &Path, opts: &LoadOptions) -> Result<DocumentIr, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let hint = path.file_stem().and_then(|s| s.to_str());
    parse_academic_html(&raw, hint, opts)
}

/// Parse clean academic HTML into canonical `DocumentIr` (enforcing `assess_html_quality`).
pub fn parse_academic_html(
    html: &str,
    doc_id_hint: Option<&str>,
    opts: &LoadOptions,
) -> Result<DocumentIr, String> {
    let assessment = assess_html_quality(html);
    if !assessment.accepted {
        return Err(format!(
            "HTML rejected by quality gate: {}",
            assessment.reason
        ));
    }

    let parsed = HtmlParser::new(html).parse();
    let (main_root, _) = select_main_content_root(&parsed.root);
    let (trans_lookup, detected_lang) = load_translation_lookup(opts);

    // === 1. Extract metadata from <meta> tags + <h1> + <title> ===
    let mut meta_title: Option<String> = None;
    let mut journal: Option<String> = None;
    let mut year: Option<String> = None;
    let mut doi: Option<String> = None;
    let mut authors: Vec<String> = Vec::new();
    let mut keywords: Vec<String> = Vec::new();

    let mut metas = Vec::new();
    parsed.root.find_all_tag("meta", &mut metas);
    for m in metas {
        let name = m
            .attr("name")
            .or_else(|| m.attr("property"))
            .unwrap_or("")
            .to_ascii_lowercase();
        let content = m.attr("content").map(normalize_ws).unwrap_or_default();
        if content.is_empty() {
            continue;
        }
        match name.as_str() {
            "citation_title" | "dc.title" | "og:title" => {
                if meta_title.is_none() || name == "citation_title" {
                    meta_title = Some(content);
                }
            }
            "citation_author" | "dc.creator" => {
                if !authors.contains(&content) {
                    authors.push(content);
                }
            }
            "citation_journal_title" | "prism.publicationname" => {
                if journal.is_none() {
                    journal = Some(content);
                }
            }
            "citation_publication_date" | "citation_date" | "dc.date" => {
                if year.is_none() {
                    if let Some(cap) = YEAR_RE.captures(&content) {
                        year = Some(cap[1].to_string());
                    }
                }
            }
            "citation_doi" | "dc.identifier" => {
                if doi.is_none() {
                    if let Some(cap) = DOI_RE.captures(&content) {
                        doi = Some(cap[1].trim_end_matches('.').to_string());
                    } else if name == "citation_doi" {
                        doi = Some(content);
                    }
                }
            }
            "citation_keywords" | "keywords" => {
                for kw in content.split([',', ';']) {
                    let k = kw.trim();
                    if !k.is_empty() && k.len() <= 64 && !keywords.contains(&k.to_string()) {
                        keywords.push(k.to_string());
                    }
                }
            }
            _ => {}
        }
    }

    let h1_title = main_root
        .find_first_tag("h1")
        .or_else(|| parsed.root.find_first_tag("h1"))
        .map(HtmlElem::text_content)
        .filter(|s| !s.is_empty());
    let doc_title = parsed
        .root
        .find_first_tag("title")
        .map(HtmlElem::text_content)
        .filter(|s| !s.is_empty());

    let title_src = h1_title
        .or(meta_title)
        .or(doc_title)
        .unwrap_or_else(|| doc_id_hint.unwrap_or("html_article").to_string());

    if doi.is_none() {
        let full_txt = main_root.text_content_no_chrome();
        if let Some(cap) = DOI_RE.captures(&full_txt) {
            doi = Some(cap[1].trim_end_matches('.').to_string());
        }
    }

    let doc_id = doc_id_hint
        .map(String::from)
        .or_else(|| doi.clone())
        .unwrap_or_else(|| "html_article".to_string());

    let mut ctx = HtmlBuildCtx {
        trans_lookup,
        sec_seq: 0,
        para_seq: 0,
        tbl_seq: 0,
        fig_seq: 0,
        translated_nodes: 0,
        abstract_sections: Vec::new(),
        sections: Vec::new(),
        all_tables: Vec::new(),
        all_figures: Vec::new(),
        references: Vec::new(),
        in_abstract: false,
        in_references: false,
    };

    let title_tr = ctx.lookup(&title_src, "title", "");
    if title_tr.is_some() {
        ctx.translated_nodes += 1;
    }

    // === 2. Walk main content root into Abstract, Sections, Tables, Figures, References ===
    walk_content_element(main_root, &mut ctx);

    let section_count = count_sections(&ctx.sections);
    let block_count = ctx.abstract_sections.len()
        + ctx.para_seq
        + ctx.all_tables.len()
        + ctx.all_figures.len()
        + ctx.references.len();

    let stats = ReconstructStats {
        page_count: 1,
        block_count,
        model_calibrated_roles: 0,
        model_merged_paragraphs: 0,
        section_count,
        paragraph_count: ctx.para_seq,
        table_count: ctx.all_tables.len(),
        figure_count: ctx.all_figures.len(),
        reference_count: ctx.references.len(),
        translated_nodes: ctx.translated_nodes,
    };

    Ok(DocumentIr {
        schema_version: 1,
        meta: ArticleMeta {
            doc_id,
            title: BilingualText::new(title_src, title_tr),
            authors,
            affiliations: Vec::new(),
            journal,
            year,
            doi,
            keywords,
            target_lang: detected_lang,
            source_kind: "clean_html".to_string(),
        },
        abstract_sections: ctx.abstract_sections,
        sections: ctx.sections,
        tables: ctx.all_tables,
        figures: ctx.all_figures,
        references: ctx.references,
        stats,
    })
}

struct HtmlBuildCtx {
    trans_lookup: TranslationLookup,
    sec_seq: usize,
    para_seq: usize,
    tbl_seq: usize,
    fig_seq: usize,
    translated_nodes: usize,
    abstract_sections: Vec<AbstractSection>,
    sections: Vec<SectionNode>,
    all_tables: Vec<TableNode>,
    all_figures: Vec<FigureNode>,
    references: Vec<ReferenceItem>,
    in_abstract: bool,
    in_references: bool,
}

impl HtmlBuildCtx {
    fn lookup(&self, src: &str, kind: &str, sec_ctx: &str) -> Option<String> {
        self.trans_lookup.lookup(src, kind, sec_ctx, "")
    }

    fn push_section(&mut self, level: u32, title_src: String, id_opt: Option<String>) {
        self.sec_seq += 1;
        let id = id_opt.unwrap_or_else(|| format!("sec-{}", self.sec_seq));
        let tr = self.lookup(&title_src, "heading", &title_src);
        if tr.is_some() {
            self.translated_nodes += 1;
        }
        let sec = SectionNode {
            id: id.clone(),
            level: level.clamp(1, 3),
            title: BilingualText::new(title_src, tr),
            provenance: Provenance {
                page: 1,
                block_ids: vec![id],
                bbox: [0.0; 4],
            },
            elements: Vec::new(),
            subsections: Vec::new(),
        };
        match level.clamp(1, 3) {
            1 => self.sections.push(sec),
            2 => {
                if let Some(parent) = self.sections.last_mut() {
                    parent.subsections.push(sec);
                } else {
                    self.sections.push(sec);
                }
            }
            _ => {
                if let Some(p1) = self.sections.last_mut() {
                    if let Some(p2) = p1.subsections.last_mut() {
                        p2.subsections.push(sec);
                        return;
                    }
                    p1.subsections.push(sec);
                } else {
                    self.sections.push(sec);
                }
            }
        }
    }

    fn current_section_mut(&mut self) -> &mut SectionNode {
        if self.sections.is_empty() {
            self.push_section(1, "Introduction".to_string(), None);
        }
        let p1 = self.sections.last_mut().unwrap();
        if !p1.subsections.is_empty() {
            let p2 = p1.subsections.last_mut().unwrap();
            if !p2.subsections.is_empty() {
                return p2.subsections.last_mut().unwrap();
            }
            return p2;
        }
        p1
    }

    fn current_section_title(&self) -> String {
        self.sections
            .last()
            .map(|s| s.title.source.clone())
            .unwrap_or_default()
    }
}

fn is_abstract_container(el: &HtmlElem) -> bool {
    let id = el.id_str().to_ascii_lowercase();
    let cls = el.class_str().to_ascii_lowercase();
    let data_title = el.attr("data-title").unwrap_or("").to_ascii_lowercase();
    id == "abstract"
        || id == "abs"
        || cls.contains("ltx_abstract")
        || cls.contains("article-abstract")
        || cls.split_whitespace().any(|c| c == "abstract")
        || data_title == "abstract"
}

fn is_references_container(el: &HtmlElem) -> bool {
    let id = el.id_str().to_ascii_lowercase();
    let cls = el.class_str().to_ascii_lowercase();
    let data_title = el.attr("data-title").unwrap_or("").to_ascii_lowercase();
    id == "references"
        || id == "bibliography"
        || cls.contains("ltx_bibliography")
        || cls.contains("c-article-references")
        || cls.contains("ref-list")
        || cls.contains("references")
        || data_title == "references"
}

fn walk_content_element(el: &HtmlElem, ctx: &mut HtmlBuildCtx) {
    if is_chrome_subtree(el) {
        return;
    }
    if el.tag == "h1" {
        return;
    }

    if is_abstract_container(el) {
        extract_html_abstract(el, ctx);
        return;
    }
    if is_references_container(el) {
        extract_html_references(el, ctx);
        return;
    }

    match el.tag.as_str() {
        "h2" | "h3" | "h4" => {
            let txt = el.text_content_no_chrome();
            if txt.is_empty() {
                return;
            }
            let lower = txt.to_ascii_lowercase();
            if lower == "abstract" {
                ctx.in_abstract = true;
                ctx.in_references = false;
                return;
            }
            if lower == "references" || lower == "bibliography" {
                ctx.in_references = true;
                ctx.in_abstract = false;
                return;
            }
            ctx.in_abstract = false;
            ctx.in_references = false;
            let level = match el.tag.as_str() {
                "h2" => 1,
                "h3" => 2,
                _ => 3,
            };
            let id_opt = el.attr("id").map(String::from).filter(|s| !s.is_empty());
            ctx.push_section(level, txt, id_opt);
        }
        "p" => {
            let txt = el.text_content_no_chrome();
            if txt.is_empty() {
                return;
            }
            if ctx.in_references {
                let idx = ctx.references.len() + 1;
                ctx.references.push(ReferenceItem {
                    id: format!("ref-{idx}"),
                    index: idx,
                    text: txt,
                    provenance: Provenance {
                        page: 1,
                        block_ids: vec![format!("ref-{idx}")],
                        bbox: [0.0; 4],
                    },
                });
                return;
            }
            if ctx.in_abstract {
                push_abstract_paragraph(&txt, None, ctx);
                return;
            }
            ctx.para_seq += 1;
            let id = el
                .attr("id")
                .map(String::from)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("p-{}", ctx.para_seq));
            let sec_title = ctx.current_section_title();
            let tr = ctx.lookup(&txt, "paragraph", &sec_title);
            if tr.is_some() {
                ctx.translated_nodes += 1;
            }
            ctx.current_section_mut()
                .elements
                .push(BodyElement::Paragraph {
                    id: id.clone(),
                    text: BilingualText::new(txt, tr),
                    provenance: Provenance {
                        page: 1,
                        block_ids: vec![id],
                        bbox: [0.0; 4],
                    },
                });
        }
        "blockquote" | "aside" => {
            let txt = el.text_content_no_chrome();
            if txt.len() < 12 {
                return;
            }
            ctx.para_seq += 1;
            let id = el
                .attr("id")
                .map(String::from)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("callout-{}", ctx.para_seq));
            let sec_title = ctx.current_section_title();
            let tr = ctx.lookup(&txt, "paragraph", &sec_title);
            if tr.is_some() {
                ctx.translated_nodes += 1;
            }
            ctx.current_section_mut()
                .elements
                .push(BodyElement::Callout {
                    id: id.clone(),
                    title: None,
                    items: vec![CalloutItem {
                        subheading: None,
                        text: BilingualText::new(txt, tr),
                        is_bullet: false,
                        provenance: Provenance {
                            page: 1,
                            block_ids: vec![id.clone()],
                            bbox: [0.0; 4],
                        },
                    }],
                    provenance: Provenance {
                        page: 1,
                        block_ids: vec![id],
                        bbox: [0.0; 4],
                    },
                });
        }
        "figure" => {
            if let Some(table_el) = el.find_first_tag("table") {
                let figcap = el
                    .find_first_tag("figcaption")
                    .map(HtmlElem::text_content_no_chrome)
                    .filter(|s| !s.is_empty());
                let tbl = parse_html_table(table_el, figcap, el.attr("id"), ctx);
                ctx.all_tables.push(tbl.clone());
                ctx.current_section_mut()
                    .elements
                    .push(BodyElement::Table(tbl));
            } else {
                let fig = parse_html_figure(el, ctx);
                ctx.all_figures.push(fig.clone());
                ctx.current_section_mut()
                    .elements
                    .push(BodyElement::Figure(fig));
            }
        }
        "table" => {
            let tbl = parse_html_table(el, None, el.attr("id"), ctx);
            ctx.all_tables.push(tbl.clone());
            ctx.current_section_mut()
                .elements
                .push(BodyElement::Table(tbl));
        }
        "ol" | "ul" if ctx.in_references => {
            extract_html_references(el, ctx);
        }
        _ => {
            for child in el.child_elems() {
                walk_content_element(child, ctx);
            }
        }
    }
}

fn push_abstract_paragraph(raw_text: &str, explicit_head: Option<String>, ctx: &mut HtmlBuildCtx) {
    let mut heading_src = explicit_head;
    let mut body_src = raw_text.trim().to_string();
    if heading_src.is_none() {
        if let Some(cap) = ABS_LEAD_RE.captures(&body_src) {
            heading_src = Some(cap[1].trim().to_string());
            body_src = cap[2].trim().to_string();
        }
    }
    if body_src.is_empty() {
        return;
    }
    let heading = heading_src.map(|h| {
        let tr = ctx.lookup(&h, "heading", "Abstract");
        BilingualText::new(h, tr)
    });
    let tr = ctx.lookup(&body_src, "paragraph", "Abstract");
    if tr.is_some() {
        ctx.translated_nodes += 1;
    }
    let idx = ctx.abstract_sections.len() + 1;
    ctx.abstract_sections.push(AbstractSection {
        heading,
        text: BilingualText::new(body_src, tr),
        provenance: Provenance {
            page: 1,
            block_ids: vec![format!("abs-{idx}")],
            bbox: [0.0; 4],
        },
    });
}

fn extract_html_abstract(el: &HtmlElem, ctx: &mut HtmlBuildCtx) {
    let mut pending_head: Option<String> = None;
    let mut found_p = false;
    for child in el.child_elems() {
        if is_chrome_subtree(child) {
            continue;
        }
        match child.tag.as_str() {
            "h2" | "h3" | "h4" | "h5" | "h6" => {
                let h = child.text_content_no_chrome();
                if !h.is_empty() && !h.eq_ignore_ascii_case("abstract") {
                    pending_head = Some(h);
                }
            }
            "p" => {
                let txt = child.text_content_no_chrome();
                if !txt.is_empty() {
                    found_p = true;
                    push_abstract_paragraph(&txt, pending_head.take(), ctx);
                }
            }
            "section" | "div" => {
                let sub_head = child
                    .child_elems()
                    .find(|c| matches!(c.tag.as_str(), "h3" | "h4" | "h5" | "strong"))
                    .map(HtmlElem::text_content_no_chrome)
                    .filter(|h| !h.eq_ignore_ascii_case("abstract"));
                let mut ps = Vec::new();
                child.find_all_tag("p", &mut ps);
                for (i, p) in ps.into_iter().enumerate() {
                    let txt = p.text_content_no_chrome();
                    if !txt.is_empty() {
                        found_p = true;
                        let hd = if i == 0 { sub_head.clone() } else { None };
                        push_abstract_paragraph(&txt, hd, ctx);
                    }
                }
            }
            _ => {}
        }
    }
    if !found_p {
        let fallback = el.text_content_no_chrome();
        let trimmed = fallback
            .strip_prefix("Abstract")
            .or_else(|| fallback.strip_prefix("ABSTRACT"))
            .unwrap_or(&fallback)
            .trim();
        if trimmed.len() >= 20 {
            push_abstract_paragraph(trimmed, None, ctx);
        }
    }
}

fn extract_html_references(el: &HtmlElem, ctx: &mut HtmlBuildCtx) {
    let mut lis = Vec::new();
    el.find_all_tag("li", &mut lis);
    if !lis.is_empty() {
        for li in lis {
            let txt = li.text_content_no_chrome();
            if txt.len() < 8 {
                continue;
            }
            let idx = ctx.references.len() + 1;
            let id = li
                .attr("id")
                .map(String::from)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("ref-{idx}"));
            ctx.references.push(ReferenceItem {
                id: id.clone(),
                index: idx,
                text: txt,
                provenance: Provenance {
                    page: 1,
                    block_ids: vec![id],
                    bbox: [0.0; 4],
                },
            });
        }
        return;
    }
    let mut ps = Vec::new();
    el.find_all_tag("p", &mut ps);
    for p in ps {
        let txt = p.text_content_no_chrome();
        if txt.len() < 8 {
            continue;
        }
        let idx = ctx.references.len() + 1;
        ctx.references.push(ReferenceItem {
            id: format!("ref-{idx}"),
            index: idx,
            text: txt,
            provenance: Provenance {
                page: 1,
                block_ids: vec![format!("ref-{idx}")],
                bbox: [0.0; 4],
            },
        });
    }
}

fn parse_html_table(
    table_el: &HtmlElem,
    external_caption: Option<String>,
    container_id: Option<&str>,
    ctx: &mut HtmlBuildCtx,
) -> TableNode {
    ctx.tbl_seq += 1;
    let id = container_id
        .or_else(|| table_el.attr("id"))
        .map(String::from)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("tbl-{}", ctx.tbl_seq));

    let raw_cap = table_el
        .find_first_tag("caption")
        .map(HtmlElem::text_content_no_chrome)
        .filter(|s| !s.is_empty())
        .or(external_caption);

    let mut label = format!("Table {}", ctx.tbl_seq);
    let caption = raw_cap.map(|cap_txt| {
        if let Some(m) = TBL_LABEL_RE.captures(&cap_txt) {
            label = m[1].trim().to_string();
        }
        let tr = ctx.lookup(&cap_txt, "caption", "");
        if tr.is_some() {
            ctx.translated_nodes += 1;
        }
        BilingualText::new(cap_txt, tr)
    });

    let footnote = table_el
        .find_first_tag("tfoot")
        .map(HtmlElem::text_content_no_chrome)
        .filter(|s| !s.is_empty())
        .map(|s| {
            let tr = ctx.lookup(&s, "footnote", "");
            if tr.is_some() {
                ctx.translated_nodes += 1;
            }
            BilingualText::new(s, tr)
        });

    let mut raw_rows: Vec<(bool, &HtmlElem)> = Vec::new();
    for child in table_el.child_elems() {
        match child.tag.as_str() {
            "thead" => {
                for tr in child.child_elems().filter(|c| c.tag == "tr") {
                    raw_rows.push((true, tr));
                }
            }
            "tbody" => {
                for tr in child.child_elems().filter(|c| c.tag == "tr") {
                    raw_rows.push((false, tr));
                }
            }
            "tr" => {
                let all_th = child
                    .child_elems()
                    .filter(|c| matches!(c.tag.as_str(), "th" | "td"))
                    .all(|c| c.tag == "th");
                raw_rows.push((all_th, child));
            }
            _ => {}
        }
    }

    let mut active_rowspans: Vec<usize> = Vec::new();
    let mut rows: Vec<TableRow> = Vec::with_capacity(raw_rows.len());
    let mut max_cols = 0usize;

    for (in_thead, tr) in raw_rows {
        let cell_elems: Vec<&HtmlElem> = tr
            .child_elems()
            .filter(|c| matches!(c.tag.as_str(), "th" | "td"))
            .collect();
        if cell_elems.is_empty() {
            continue;
        }
        let is_header = in_thead || cell_elems.iter().all(|c| c.tag == "th");
        let mut cells: Vec<TableCell> = Vec::with_capacity(cell_elems.len());
        let mut col_cursor = 0usize;

        for c in &cell_elems {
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
            let txt = c.text_content_no_chrome();
            let is_num = !is_header && is_numeric_stat_text(&txt);
            let is_bold = is_header
                || c.tag == "th"
                || c.find_first_tag("strong").is_some()
                || c.find_first_tag("b").is_some();
            let tr_val = if is_num || txt.is_empty() {
                None
            } else {
                ctx.lookup(&txt, "table_cell", "")
            };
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

        let carried_end = active_rowspans
            .iter()
            .rposition(|&r| r > 0)
            .map(|idx| idx + 1)
            .unwrap_or(0);
        max_cols = max_cols.max(col_cursor).max(carried_end);
        for slot in &mut active_rowspans {
            *slot = slot.saturating_sub(1);
        }

        let is_group_row = !is_header
            && cells.len() == 1
            && cells[0].colspan >= 2
            && !cells[0].is_numeric
            && !cells[0].text.source.is_empty();
        rows.push(TableRow {
            cells,
            is_header,
            is_group_row,
        });
    }

    TableNode {
        id: id.clone(),
        label,
        caption,
        footnote,
        col_count: max_cols.max(1),
        rows,
        low_confidence: false,
        provenance: Provenance {
            page: 1,
            block_ids: vec![id],
            bbox: [0.0; 4],
        },
    }
}

fn parse_html_figure(fig_el: &HtmlElem, ctx: &mut HtmlBuildCtx) -> FigureNode {
    ctx.fig_seq += 1;
    let id = fig_el
        .attr("id")
        .map(String::from)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("fig-{}", ctx.fig_seq));
    let raw_cap = fig_el
        .find_first_tag("figcaption")
        .map(HtmlElem::text_content_no_chrome)
        .filter(|s| !s.is_empty());

    let mut label = format!("Figure {}", ctx.fig_seq);
    let caption = raw_cap.map(|cap_txt| {
        let body = if let Some(m) = FIG_LABEL_RE.captures(&cap_txt) {
            label = m[1].trim().to_string();
            let rest = m[2].trim();
            if rest.is_empty() {
                cap_txt
            } else {
                rest.to_string()
            }
        } else {
            cap_txt
        };
        let tr = ctx.lookup(&body, "caption", "");
        if tr.is_some() {
            ctx.translated_nodes += 1;
        }
        BilingualText::new(body, tr)
    });

    let image_path = fig_el
        .find_first_tag("img")
        .and_then(|img| img.attr("src").or_else(|| img.attr("data-src")))
        .and_then(sanitize_html_asset_url);

    FigureNode {
        id: id.clone(),
        label,
        caption,
        image_path,
        provenance: Provenance {
            page: 1,
            block_ids: vec![id],
            bbox: [0.0; 4],
        },
    }
}

fn sanitize_html_asset_url(raw: &str) -> Option<String> {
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
        || scheme_probe.starts_with("data:image/svg")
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

fn count_sections(secs: &[SectionNode]) -> usize {
    secs.iter()
        .map(|s| 1 + count_sections(&s.subsections))
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const CLEAN_ACADEMIC_HTML: &str = r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Transformer Models for Clinical Radiology</title>
  <meta name="citation_title" content="Transformer Models for Clinical Radiology">
  <meta name="citation_author" content="Alice Zhang">
  <meta name="citation_author" content="Bob Li">
  <meta name="citation_journal_title" content="Nature Medicine">
  <meta name="citation_publication_date" content="2024/05/12">
  <meta name="citation_doi" content="10.1038/s41591-024-00001-x">
  <meta name="citation_keywords" content="Radiology, Transformer, Deep Learning">
</head>
<body>
  <article class="c-article-body">
    <h1 class="c-article-title">Transformer Models for Clinical Radiology</h1>
    <section id="abstract">
      <h2>Abstract</h2>
      <p><strong>Background:</strong> Automated radiology interpretation requires calibrated uncertainty estimation across multi-center cohorts.</p>
      <p><strong>Results:</strong> Our vision-language architecture improved diagnostic AUROC from 0.84 to 0.92 across four independent hospital systems.</p>
    </section>
    <section id="sec-intro">
      <h2>Introduction</h2>
      <p>Modern clinical imaging workflows generate thousands of cross-sectional studies daily, placing severe cognitive load on subspecialty radiologists across tertiary centers.</p>
      <h3>Clinical Motivation</h3>
      <p>Prior convolutional architectures struggled to generalize across scanner vendors and acquisition protocols without extensive local fine-tuning.</p>
    </section>
    <section id="sec-results">
      <h2>Results</h2>
      <p>Across the prospective external test set of 1,842 patients, the model demonstrated consistent sensitivity and specificity across scanner field strengths.</p>
      <figure id="tbl-1">
        <figcaption>Table 1: External Validation Performance Across Cohorts</figcaption>
        <table>
          <thead>
            <tr>
              <th rowspan="2">Metric</th>
              <th colspan="2">Cohort</th>
            </tr>
            <tr>
              <th>Internal</th>
              <th>External</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>AUROC</td>
              <td>0.94</td>
              <td>0.92</td>
            </tr>
            <tr>
              <td>Sensitivity</td>
              <td>0.89</td>
              <td>0.87</td>
            </tr>
          </tbody>
          <tfoot>
            <tr><td colspan="3">Values are point estimates across held-out patients.</td></tr>
          </tfoot>
        </table>
      </figure>
      <figure id="fig-1">
        <img src="images/roc_curve.png" alt="ROC Curve">
        <figcaption>Figure 1: Receiver operating characteristic curves on external validation.</figcaption>
      </figure>
    </section>
    <section id="references">
      <h2>References</h2>
      <ol>
        <li id="ref-1">Vaswani A, et al. Attention is all you need. NeurIPS 2017.</li>
        <li id="ref-2">Litjens G, et al. A survey on deep learning in medical image analysis. Med Image Anal 2017.</li>
      </ol>
    </section>
  </article>
</body>
</html>"#;

    #[test]
    fn accepts_and_reconstructs_clean_academic_html_with_translation_overlay() {
        let assessment = assess_html_quality(CLEAN_ACADEMIC_HTML);
        assert!(
            assessment.accepted,
            "expected acceptance, got: {assessment:?}"
        );
        assert_eq!(assessment.detected_source.as_deref(), Some("nature"));
        assert!(assessment.score >= 0.8);
        assert_eq!(assessment.table_count, 1);
        assert_eq!(assessment.figure_count, 1);

        let tmp = std::env::temp_dir().join(format!("pf_html_ingest_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let cache_path = tmp.join("trans-cache.zh.json");
        let cache = json!({
            "target_lang": "zh",
            "entries": {
                "k1": {"source": "Transformer Models for Clinical Radiology", "target": "临床放射学中的 Transformer 模型"},
                "k2": {"source": "Sensitivity", "target": "敏感度"}
            }
        });
        fs::write(&cache_path, serde_json::to_string(&cache).unwrap()).unwrap();

        let opts = LoadOptions {
            cache_path: Some(cache_path),
            target_lang: Some("zh".into()),
            ..Default::default()
        };
        let doc = parse_academic_html(CLEAN_ACADEMIC_HTML, Some("NAT2024"), &opts).unwrap();

        assert_eq!(doc.meta.source_kind, "clean_html");
        assert_eq!(doc.meta.journal.as_deref(), Some("Nature Medicine"));
        assert_eq!(doc.meta.year.as_deref(), Some("2024"));
        assert_eq!(doc.meta.doi.as_deref(), Some("10.1038/s41591-024-00001-x"));
        assert_eq!(doc.meta.authors, vec!["Alice Zhang", "Bob Li"]);
        assert_eq!(
            doc.meta.title.translated.as_deref(),
            Some("临床放射学中的 Transformer 模型")
        );
        assert_eq!(doc.abstract_sections.len(), 2);
        assert_eq!(doc.sections.len(), 2);
        assert_eq!(doc.sections[0].subsections.len(), 1);
        assert_eq!(doc.tables.len(), 1);
        assert_eq!(doc.tables[0].col_count, 3);
        assert_eq!(doc.tables[0].rows[0].cells[0].rowspan, 2);
        assert_eq!(doc.tables[0].rows[0].cells[1].colspan, 2);
        assert_eq!(
            doc.tables[0].rows[3].cells[0].text.translated.as_deref(),
            Some("敏感度")
        );
        assert!(doc.tables[0].rows[3].cells[1].is_numeric);
        assert_eq!(doc.figures.len(), 1);
        assert_eq!(
            doc.figures[0].image_path.as_deref(),
            Some("images/roc_curve.png")
        );
        assert_eq!(doc.references.len(), 2);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn rejects_noisy_zotero_snapshot_paywall_cookie_wall_and_spa_shell() {
        // 1. JS-only SPA shell
        let spa = r#"<!DOCTYPE html><html><head><title>Journal Platform</title></head>
            <body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript>
            <script src="/bundle.js"></script></body></html>"#;
        let a_spa = assess_html_quality(spa);
        assert!(!a_spa.accepted);
        assert!(
            a_spa.reason.to_ascii_lowercase().contains("spa")
                || a_spa.reason.to_ascii_lowercase().contains("javascript"),
            "unexpected reason: {}",
            a_spa.reason
        );

        // 2. Paywall / Institutional login wall
        let paywall = r#"<!DOCTYPE html><html><head><title>Radiology Article</title></head>
            <body><main><h1>MRI Study</h1>
            <p>Access through your institution or sign in to access the full text of this article. Purchase PDF for $39.95.</p>
            <p>Already a subscriber? Institutional login via Shibboleth or OpenAthens.</p>
            </main></body></html>"#;
        let a_pay = assess_html_quality(paywall);
        assert!(!a_pay.accepted);
        assert!(
            a_pay.reason.to_ascii_lowercase().contains("paywall")
                || a_pay.reason.to_ascii_lowercase().contains("login"),
            "unexpected reason: {}",
            a_pay.reason
        );

        // 3. Cookie / Consent wall
        let cookie = r#"<!DOCTYPE html><html><head><title>ScienceDirect</title></head>
            <body><div class="cookie-banner">
            <h2>Your privacy choices</h2>
            <p>We use cookies to enhance your browsing experience and serve personalized content.</p>
            <p>Click Accept All Cookies or Manage Cookie Preferences in our Privacy Preference Center.</p>
            <button>Accept All Cookies</button><button>Reject All Cookies</button>
            </div></body></html>"#;
        let a_cookie = assess_html_quality(cookie);
        assert!(!a_cookie.accepted);
        assert!(
            a_cookie.reason.to_ascii_lowercase().contains("cookie"),
            "unexpected reason: {}",
            a_cookie.reason
        );

        // 4. Noisy Zotero SingleFile web snapshot with heavy CSS bloat + nav/sidebar + abstract only
        let css_bloat = "body{color:#000;} ".repeat(400);
        let zotero_snap = format!(
            r#"<!DOCTYPE html><!-- Page saved with SingleFile url: https://publisher.example/article -->
            <html><head><title>Publisher Landing</title><style>{css_bloat}</style></head>
            <body>
              <nav><a href="/home">Home</a><a href="/issues">Issues</a><a href="/submit">Submit</a><a href="/about">About</a></nav>
              <aside class="sidebar"><a href="/r1">Related Article 1</a><a href="/r2">Related Article 2</a><button>Metrics</button><button>Share</button></aside>
              <div class="cookie-notice">We use cookies on this site.</div>
              <article>
                <h1>Short Abstract Snapshot</h1>
                <h2>Abstract</h2>
                <p>This is only the abstract captured in a Zotero web snapshot without the full manuscript body or results.</p>
                <p>Sign in via your institution to download the full PDF version of this publication.</p>
              </article>
            </body></html>"#
        );
        let a_zot = assess_html_quality(&zotero_snap);
        assert!(!a_zot.accepted);
        assert!(
            a_zot.reason.to_ascii_lowercase().contains("zotero")
                || a_zot.reason.to_ascii_lowercase().contains("singlefile")
                || a_zot.reason.to_ascii_lowercase().contains("paywall"),
            "unexpected reason: {}",
            a_zot.reason
        );

        // 5. Low-prose-density portal page
        let portal = r#"<!DOCTYPE html><html><head><title>Medical Journal Portal</title></head>
            <body>
              <header>Browse thousands of articles, editorials, news updates, podcasts, CME credits, and archive issues across radiology and oncology.</header>
              <nav>Menu Home Archive Latest Issues Authors Reviewers Editors About Subscribe Contact Careers Advertising Permissions Reprints</nav>
              <main>
                <h1>Latest Highlights</h1>
                <p><a href="/a">Article A</a> | <a href="/b">Article B</a> | <a href="/c">Article C</a></p>
                <p><a href="/d">Article D</a> | <a href="/e">Article E</a> | <a href="/f">Article F</a></p>
              </main>
            </body></html>"#;
        let a_portal = assess_html_quality(portal);
        assert!(!a_portal.accepted);
        assert!(!a_portal.reason.is_empty());

        // 6. Cloudflare / bot check page
        let cf = r#"<!DOCTYPE html><html><head><title>Just a moment...</title></head>
            <body><main><h1>Checking your browser before accessing</h1>
            <p>Please complete the security check to verify you are human before continuing to the publication.</p>
            </main></body></html>"#;
        let a_cf = assess_html_quality(cf);
        assert!(!a_cf.accepted);
        assert!(a_cf.reason.contains("just a moment"));
    }

    #[test]
    fn accepts_ar5iv_semantic_html_and_strips_chrome() {
        let ar5iv = r#"<!DOCTYPE html><html><head><title>Foundation Models in MRI</title></head>
            <body>
              <nav class="navbar"><a href="/">ar5iv</a><a href="/about">About</a></nav>
              <article class="ltx_document">
                <h1 class="ltx_title">Foundation Models in MRI</h1>
                <div class="ltx_abstract">
                  <p>Self-supervised pretraining on multi-sequence magnetic resonance imaging improves downstream tumor grading with limited labeled cohorts.</p>
                </div>
                <section class="ltx_section">
                  <h2>1 Introduction</h2>
                  <p>Medical imaging datasets are notoriously scarce compared to natural image corpora, motivating masked image modeling tailored to volumetric scans.</p>
                </section>
                <section class="ltx_section">
                  <h2>2 Methods</h2>
                  <p>We trained a hierarchical 3D vision encoder using contrastive and masked reconstruction objectives across 45,000 de-identified clinical studies.</p>
                </section>
              </article>
              <footer class="site-footer">Generated by LaTeXML</footer>
            </body></html>"#;
        let assessment = assess_html_quality(ar5iv);
        assert!(
            assessment.accepted,
            "expected ar5iv acceptance: {assessment:?}"
        );
        assert_eq!(assessment.detected_source.as_deref(), Some("ar5iv"));
        let doc = parse_academic_html(ar5iv, Some("ARXIV_2025"), &LoadOptions::default()).unwrap();
        assert_eq!(doc.meta.title.source, "Foundation Models in MRI");
        assert_eq!(doc.abstract_sections.len(), 1);
        assert_eq!(doc.sections.len(), 2);
    }

    #[test]
    fn sanitize_html_asset_url_rejects_unsafe_schemes_and_normalizes_backslashes() {
        assert_eq!(sanitize_html_asset_url("javascript:alert(1)"), None);
        assert_eq!(sanitize_html_asset_url("  JaVa\tScRiPt:void(0)"), None);
        assert_eq!(sanitize_html_asset_url("vbscript:msgbox(1)"), None);
        assert_eq!(
            sanitize_html_asset_url("data:text/html,<script>x</script>"),
            None
        );
        assert_eq!(sanitize_html_asset_url("data:image/svg+xml,<svg/>"), None);
        assert_eq!(
            sanitize_html_asset_url(r"figures\sub\roc_curve.png"),
            Some("figures/sub/roc_curve.png".to_string())
        );
        assert_eq!(
            sanitize_html_asset_url("https://example.org/fig1.png"),
            Some("https://example.org/fig1.png".to_string())
        );
    }
}
