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
use regex::Regex;
use std::sync::LazyLock;

static FIG_CAPTION_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(?:(?:supplementary|extended\s+data)\s+)?(?:fig(?:ure)?\.?|scheme|chart|plate)\s*[A-Za-z]?\d+[A-Za-z]?(?:\s*[:.\-—–])?\s*").unwrap()
});
static FIG_CAPTION_PREFIX_ZH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\s*(?:附|补充)?(?:图|图示|示意图|流程图)\s*[A-Za-z]?\d+[A-Za-z]?(?:\s*[：:.\-—–])?\s*",
    )
    .unwrap()
});

fn split_leading_fig_label(text: &str) -> Option<(&str, &str)> {
    if let Some(m) = FIG_CAPTION_PREFIX_RE.find(text) {
        return Some((m.as_str().trim(), &text[m.end()..]));
    }
    if let Some(m) = FIG_CAPTION_PREFIX_ZH_RE.find(text) {
        return Some((m.as_str().trim(), &text[m.end()..]));
    }
    None
}

fn format_caption_span_with_label(text: &str, fallback_label: &str) -> String {
    if let Some((prefix, rest)) = split_leading_fig_label(text) {
        if rest.is_empty() {
            format!(
                "<strong class=\"pf-fig-label\">{}</strong>",
                esc_html(prefix)
            )
        } else {
            format!(
                "<strong class=\"pf-fig-label\">{}</strong> {}",
                esc_html(prefix),
                render_inline_text(rest)
            )
        }
    } else if fallback_label.is_empty() {
        render_inline_text(text)
    } else {
        format!(
            "<strong class=\"pf-fig-label\">{}</strong> {}",
            esc_html(fallback_label),
            render_inline_text(text)
        )
    }
}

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

fn to_unicode_subscript(s: &str) -> Option<String> {
    if s.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(s.len() * 3);
    for ch in s.chars() {
        let mapped = match ch {
            '0' => '₀',
            '1' => '₁',
            '2' => '₂',
            '3' => '₃',
            '4' => '₄',
            '5' => '₅',
            '6' => '₆',
            '7' => '₇',
            '8' => '₈',
            '9' => '₉',
            '+' => '₊',
            '-' | '−' => '₋',
            '=' => '₌',
            '(' => '₍',
            ')' => '₎',
            _ => return None,
        };
        out.push(mapped);
    }
    Some(out)
}

fn to_unicode_superscript(s: &str) -> Option<String> {
    if s.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(s.len() * 3);
    for ch in s.chars() {
        let mapped = match ch {
            '0' => '⁰',
            '1' => '¹',
            '2' => '²',
            '3' => '³',
            '4' => '⁴',
            '5' => '⁵',
            '6' => '⁶',
            '7' => '⁷',
            '8' => '⁸',
            '9' => '⁹',
            '+' => '⁺',
            '-' | '−' => '⁻',
            '=' => '⁼',
            '(' => '⁽',
            ')' => '⁾',
            'n' => 'ⁿ',
            'i' => 'ⁱ',
            _ => return None,
        };
        out.push(mapped);
    }
    Some(out)
}

fn looks_like_citation_range(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return false;
    }
    let has_sep = trimmed.contains('-') || trimmed.contains('–') || trimmed.contains(',');
    let starts_digit = trimmed.chars().next().is_some_and(|c| c.is_ascii_digit());
    has_sep
        && starts_digit
        && trimmed
            .chars()
            .all(|c| c.is_ascii_digit() || matches!(c, '-' | '–' | ',' | ' '))
}

fn looks_like_inline_latex(inner: &str) -> bool {
    let t = inner.trim();
    if t.is_empty() {
        return false;
    }
    t.contains('_')
        || t.contains('^')
        || t.contains('\\')
        || t.contains('{')
        || t.contains('}')
        || t.contains('=')
        || t.contains('<')
        || t.contains('>')
}

fn find_matching_brace(s: &str, open_idx: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    if bytes.get(open_idx) != Some(&b'{') {
        return None;
    }
    let mut depth = 0usize;
    for (i, ch) in s[open_idx..].char_indices() {
        if ch == '{' {
            depth += 1;
        } else if ch == '}' {
            depth -= 1;
            if depth == 0 {
                return Some(open_idx + i);
            }
        }
    }
    None
}

fn unwrap_latex_wrapper(s: &str, wrapper: &str) -> String {
    let mut out = s.to_string();
    loop {
        let Some(pos) = out.find(wrapper) else {
            break;
        };
        let open_idx = pos + wrapper.len() - 1;
        let Some(close_idx) = find_matching_brace(&out, open_idx) else {
            break;
        };
        let content = out[open_idx + 1..close_idx].to_string();
        out.replace_range(pos..close_idx + 1, &content);
    }
    out
}

fn unwrap_latex_frac(s: &str) -> String {
    let mut out = s.to_string();
    let pat = "\\frac{";
    loop {
        let Some(pos) = out.find(pat) else {
            break;
        };
        let num_open = pos + pat.len() - 1;
        let Some(num_close) = find_matching_brace(&out, num_open) else {
            break;
        };
        let mut den_open = num_close + 1;
        while out.as_bytes().get(den_open).is_some_and(|b| b.is_ascii_whitespace()) {
            den_open += 1;
        }
        let Some(den_close) = find_matching_brace(&out, den_open) else {
            break;
        };
        let num = out[num_open + 1..num_close].trim();
        let den = out[den_open + 1..den_close].trim();
        let simple = |t: &str| {
            !t.is_empty()
                && t.chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '^' | '{' | '}'))
        };
        let replacement = if simple(num) && simple(den) {
            format!("{num}/{den}")
        } else {
            format!("({num})/({den})")
        };
        out.replace_range(pos..den_close + 1, &replacement);
    }
    out
}

fn replace_latex_cmd(s: &str, cmd: &str, rep: &str) -> String {
    if !s.contains(cmd) {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(pos) = rest.find(cmd) {
        out.push_str(&rest[..pos]);
        let after_idx = pos + cmd.len();
        let next_is_alpha = rest[after_idx..]
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic());
        if next_is_alpha {
            out.push_str(cmd);
        } else {
            out.push_str(rep);
        }
        rest = &rest[after_idx..];
    }
    out.push_str(rest);
    out
}

fn format_latex_math_body(inner: &str) -> String {
    let mut s = inner.trim().to_string();
    // Replace LaTeX commands BEFORE unwrapping `\mathrm{...}` / `\text{...}` so
    // `\mu\mathrm{M}` sees the backslash boundary (`\` after `\mu`) and turns
    // cleanly into `μM` instead of `\muM`.
    s = unwrap_latex_frac(&s);
    // Replace LaTeX commands with strict ASCII-word-boundary matching so
    // `\left(` never corrupts into `≤ft(` and `\neg` never corrupts into `≠g`.
    for (pat, rep) in [
        ("^{\\circ}", "°"),
        ("^\\circ", "°"),
        ("\\left", ""),
        ("\\right", ""),
        ("\\leqslant", "≤"),
        ("\\geqslant", "≥"),
        ("\\textmu", "μ"),
        ("\\micro", "μ"),
        ("\\approx", "≈"),
        ("\\simeq", "≃"),
        ("\\infty", "∞"),
        ("\\alpha", "α"),
        ("\\delta", "δ"),
        ("\\Delta", "Δ"),
        ("\\lambda", "λ"),
        ("\\omega", "ω"),
        ("\\Omega", "Ω"),
        ("\\sigma", "σ"),
        ("\\gamma", "γ"),
        ("\\times", "×"),
        ("\\cdot", "·"),
        ("\\circ", "°"),
        ("\\beta", "β"),
        ("\\leq", "≤"),
        ("\\geq", "≥"),
        ("\\neq", "≠"),
        ("\\sim", "~"),
        ("\\tau", "τ"),
        ("\\pm", "±"),
        ("\\mp", "∓"),
        ("\\mu", "μ"),
        ("\\pi", "π"),
        ("\\le", "≤"),
        ("\\ge", "≥"),
        ("\\ne", "≠"),
    ] {
        if pat.starts_with('^') {
            if s.contains(pat) {
                s = s.replace(pat, rep);
            }
        } else {
            s = replace_latex_cmd(&s, pat, rep);
        }
    }
    // Unwrap balanced text/roman wrappers: `\text{IC_{50}}` -> `IC_{50}`
    for wrapper in [
        "\\mathrm{",
        "\\text{",
        "\\mathbf{",
        "\\mathit{",
        "\\operatorname{",
    ] {
        s = unwrap_latex_wrapper(&s, wrapper);
    }
    for (pat, rep) in [
        ("\\,", " "),
        ("\\;", " "),
        ("\\:", " "),
        ("\\ ", " "),
    ] {
        if s.contains(pat) {
            s = s.replace(pat, rep);
        }
    }

    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len() + 16);
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if (ch == '_' || ch == '^') && i + 1 < chars.len() {
            let is_sup = ch == '^';
            let has_base = !out.trim().is_empty();
            let (arg, next_i) = if chars[i + 1] == '{' {
                let mut depth = 1usize;
                let mut j = i + 2;
                while j < chars.len() && depth > 0 {
                    if chars[j] == '{' {
                        depth += 1;
                    } else if chars[j] == '}' {
                        depth -= 1;
                    }
                    j += 1;
                }
                if depth == 0 {
                    let inner_arg: String = chars[i + 2..j - 1].iter().collect();
                    (inner_arg, j)
                } else {
                    (chars[i + 1].to_string(), i + 2)
                }
            } else if matches!(chars[i + 1], '-' | '+' | '−')
                && i + 2 < chars.len()
                && chars[i + 2].is_ascii_digit()
            {
                let mut j = i + 2;
                while j < chars.len() && chars[j].is_ascii_digit() {
                    j += 1;
                }
                let signed_arg: String = chars[i + 1..j].iter().collect();
                (signed_arg, j)
            } else {
                (chars[i + 1].to_string(), i + 2)
            };
            let trimmed_arg = arg.trim();
            if is_sup {
                if !has_base || looks_like_citation_range(trimmed_arg) {
                    out.push_str(&format!("<sup>{}</sup>", esc_html(trimmed_arg)));
                } else if let Some(uni) = to_unicode_superscript(trimmed_arg) {
                    out.push_str(&uni);
                } else {
                    out.push_str(&format!("<sup>{}</sup>", esc_html(trimmed_arg)));
                }
            } else if let Some(uni) = to_unicode_subscript(trimmed_arg) {
                out.push_str(&uni);
            } else {
                out.push_str(&format!("<sub>{}</sub>", esc_html(trimmed_arg)));
            }
            i = next_i;
            continue;
        }
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
        i += 1;
    }
    out
}

/// Escape HTML while normalizing inline LaTeX `$ ... $` expressions into clean
/// Unicode sub/superscripts (`$ Fe_{3}O_{4} $` -> `Fe₃O₄`, `$ kg^{-1} $` -> `kg⁻¹`)
/// or semantic `<sup>`/`<sub>` tags (`$ ^{1-4} $` -> `<sup>1-4</sup>`) (`TC-09`).
/// Preserves ordinary currency strings like `$50` or `$5 to $10` untouched.
pub(crate) fn render_inline_text(s: &str) -> String {
    if !s.contains('$') {
        return esc_html(s);
    }
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + 16);
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'$' {
            // Skip escaped `\$`.
            if i > 0 && bytes[i - 1] == b'\\' {
                out.push('$');
                i += 1;
                continue;
            }
            // Support display math `$$ ... $$` without leaving stray `$` delimiters.
            if i + 1 < bytes.len() && bytes[i + 1] == b'$' {
                if let Some(rel_end) = s[i + 2..].find("$$") {
                    let end = i + 2 + rel_end;
                    let inner = s[i + 2..end].trim();
                    if !inner.is_empty() && !inner.contains("\n\n") {
                        out.push_str(&format_latex_math_body(inner));
                        i = end + 2;
                        continue;
                    }
                }
            }
            if let Some(rel_end) = s[i + 1..].find('$') {
                let end = i + 1 + rel_end;
                let inner = &s[i + 1..end];
                if !inner.contains('\n') && looks_like_inline_latex(inner) {
                    out.push_str(&format_latex_math_body(inner));
                    i = end + 1;
                    continue;
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
        i += ch.len_utf8();
    }
    out
}

fn emit_bilingual_inline(bt: &BilingualText) -> String {
    let en = render_inline_text(&bt.source);
    if let Some(zh) = &bt.translated {
        format!(
            "<span class=\"pf-zh\">{}</span><span class=\"pf-en\">{en}</span>",
            render_inline_text(zh)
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

    let en_body = render_inline_text(&abs.text.source);
    if let Some(zh_body) = &abs.text.translated {
        out.push_str(&format!(
            "      <div class=\"pf-bi-block pf-abs-item\" id=\"{}\" data-page=\"{}\" data-blocks=\"{}\">\n\
             <p class=\"pf-zh\">{zh_lead}{}<button type=\"button\" class=\"pf-peek-btn\" aria-label=\"查看英文原文\" title=\"查看/隐藏原文 (或按住 Alt)\">EN</button></p>\n\
             <p class=\"pf-en\">{en_lead}{en_body}</p>\n\
             </div>\n",
            esc_html(&id),
            abs.provenance.page,
            esc_html(&bids),
            render_inline_text(zh_body),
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
    let en = render_inline_text(&bt.source);
    if let Some(zh) = &bt.translated {
        format!(
            "<div class=\"pf-bi-block {cls}\" {data_attrs}>\
             <p class=\"pf-zh\">{}<button type=\"button\" class=\"pf-peek-btn\" aria-label=\"查看英文原文\" title=\"查看/隐藏原文 (或按住 Alt)\">EN</button></p>\
             <p class=\"pf-en\">{en}</p>\
             </div>\n",
            render_inline_text(zh)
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

    let fidelity_attr = if tbl.low_confidence {
        " data-fidelity=\"fallback\""
    } else {
        ""
    };
    out.push_str(&format!(
        "<figure class=\"pf-table-wrap\" id=\"{}\" data-page=\"{}\" data-blocks=\"{}\"{fidelity_attr}>\n",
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
    if tbl.low_confidence {
        out.push_str(
            "  <div class=\"pf-table-foot pf-table-fidelity-note\"><span class=\"pf-zh\">原始 PDF 表格结构坐标缺失，已完整保留原文，请对照原 PDF 核对数值。</span><span class=\"pf-en\">Source PDF table geometry unavailable; raw text preserved — verify values against source PDF.</span></div>\n",
        );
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
    if let Some(cap) = &fig.caption {
        let en_html = format_caption_span_with_label(&cap.source, &fig.label);
        if let Some(zh) = &cap.translated {
            // Avoid double prefix like `Figure 1 图1.` when the translated caption
            // already starts with `图1.` / `Figure 1.`.
            let zh_html = format_caption_span_with_label(zh, &fig.label);
            out.push_str(&format!(
                "<span class=\"pf-zh\">{zh_html}</span><span class=\"pf-en\">{en_html}</span>"
            ));
        } else {
            out.push_str(&format!("<span class=\"pf-only-en\">{en_html}</span>"));
        }
    } else {
        out.push_str(&format!(
            "<strong class=\"pf-fig-label\">{}</strong>",
            esc_html(&fig.label)
        ));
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
    out.push_str("<script>try{var s=localStorage.getItem('pf-color-scheme');var m=document.querySelector('meta[name=\"color-scheme\"]');if(s==='light'||s==='dark'){m.content=s;document.documentElement.setAttribute('data-theme',s);}else if(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches){document.documentElement.setAttribute('data-theme','dark');}else{document.documentElement.setAttribute('data-theme','light');}}catch(e){}</script>\n");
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
                render_inline_text(&r.text)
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
  --pf-font-scale: 1;
  --bg: light-dark(#faf9f6, #141517);
  --surface: light-dark(#ffffff, #1b1d21);
  --surface-subtle: light-dark(#f3f3ef, #1e2025);
  --abstract-bg: light-dark(#f1f5f4, #182122);
  --ink: light-dark(#1a1b1e, #e4e5e8);
  --ink-secondary: light-dark(#4e545e, #b8c0ce);
  --ink-muted: light-dark(#646b76, #a0a8b6);
  --hairline: light-dark(#e6e5e0, #343844);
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
  font-size: calc(1rem * var(--pf-font-scale, 1));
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
  font-family: var(--sans); font-size: calc(0.75rem * var(--pf-font-scale, 1)); color: var(--ink-muted);
  margin-bottom: 14px;
}
.pf-journal { color: var(--accent); font-weight: 650; }
.pf-meta-row a { color: var(--ink-muted); text-decoration: none; }
.pf-meta-row a:hover { color: var(--accent); text-decoration: underline; }
.pf-meta-stat { margin-left: auto; font-variant-numeric: tabular-nums; }
.pf-title {
  font-size: clamp(calc(1.375rem * var(--pf-font-scale, 1)), 3.2cqi, calc(1.8125rem * var(--pf-font-scale, 1)));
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
  font-size: calc(0.78125rem * var(--pf-font-scale, 1));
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
.pf-abs-item p { font-size: calc(0.925rem * var(--pf-font-scale, 1)); line-height: 1.76; }
.pf-runin { font-family: var(--sans); font-weight: 700; font-size: 0.94em; color: var(--ink); }

/* === Section Headings (Editorial Spacing Rhythm, No Clunky Underlines) === */
.pf-sec { margin-top: 38px; content-visibility: auto; contain-intrinsic-size: auto 340px; }
.pf-refs { content-visibility: auto; contain-intrinsic-size: auto 420px; }
.pf-sec-title {
  font-family: var(--sans);
  font-size: calc(1.09375rem * var(--pf-font-scale, 1));
  font-weight: 700;
  letter-spacing: -0.012em;
  color: var(--ink);
  margin: 0 0 12px;
  text-wrap: balance;
}
.pf-sec-title .pf-en {
  font-weight: 500; font-size: calc(0.8125rem * var(--pf-font-scale, 1)); color: var(--ink-muted); margin-left: 8px;
}
h3.pf-sec-title { font-size: calc(0.96875rem * var(--pf-font-scale, 1)); margin-top: 26px; }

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
  font-size: calc(0.8625rem * var(--pf-font-scale, 1));
  line-height: 1.62;
  color: var(--ink-secondary);
}

/* Mode 2: Interleaved Bilingual (`bilingual`) — zero blockquote bars, quiet typographic hierarchy */
html[data-mode="bilingual"] .pf-bi-block:not(.pf-mono) { margin-bottom: 22px; }
html[data-mode="bilingual"] .pf-bi-block:not(.pf-mono) .pf-en {
  display: block;
  margin-top: 5px;
  font-size: calc(0.8625rem * var(--pf-font-scale, 1));
  line-height: 1.62;
  color: var(--ink-muted);
  transition: color 160ms ease;
}
html[data-mode="bilingual"] .pf-bi-block:not(.pf-mono):hover .pf-en { color: var(--ink-secondary); }
html[data-mode="bilingual"] .pf-abs-item .pf-en { font-size: calc(0.825rem * var(--pf-font-scale, 1)); }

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
  font-size: calc(0.8125rem * var(--pf-font-scale, 1));
  font-weight: 700;
  color: var(--accent);
  margin: 0 0 8px;
}
.pf-callout-title .pf-en { font-weight: 500; color: var(--ink-muted); margin-left: 6px; font-size: calc(0.75rem * var(--pf-font-scale, 1)); }
.pf-callout-sub {
  font-family: var(--sans);
  font-size: calc(0.78125rem * var(--pf-font-scale, 1));
  font-weight: 700;
  color: var(--ink);
  margin: 12px 0 6px;
  padding-top: 10px;
  border-top: 1px solid var(--hairline);
}
.pf-callout-sub .pf-en { font-weight: 500; color: var(--ink-muted); margin-left: 6px; font-size: calc(0.71875rem * var(--pf-font-scale, 1)); }
.pf-callout-item { margin: 0 0 8px; font-size: calc(0.90625rem * var(--pf-font-scale, 1)); line-height: 1.72; }
.pf-callout-item:last-child { margin-bottom: 0; }
.pf-callout-bullet { padding-left: 14px; position: relative; }
.pf-callout-bullet::before {
  content: "";
  position: absolute; left: 2px; top: 0.72em;
  width: 5px; height: 5px; border-radius: 1px;
  background: var(--accent);
}

/* === Publication-Grade Academic Three-Line Tables (三线表, Zero Heavy Cards) === */
.pf-table-wrap { margin: 30px 0; max-inline-size: 100%; }
.pf-table-cap {
  display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
  margin-bottom: 8px;
  font-family: var(--sans);
}
.pf-table-title { font-size: calc(0.84375rem * var(--pf-font-scale, 1)); font-weight: 650; color: var(--ink); line-height: 1.45; }
.pf-table-title .pf-en { display: block; font-size: calc(0.71875rem * var(--pf-font-scale, 1)); font-weight: 400; color: var(--ink-muted); margin-top: 2px; }
.pf-table-tools {
  display: inline-flex; gap: 4px; flex-shrink: 0;
  opacity: 0.78; transition: opacity 150ms ease;
}
.pf-table-wrap:hover .pf-table-tools,
.pf-table-wrap:focus-within .pf-table-tools { opacity: 1; }
.pf-micro-btn {
  border: 1px solid color-mix(in srgb, var(--ink-muted) 45%, var(--hairline));
  background: var(--surface-subtle);
  color: var(--ink-secondary);
  font-family: var(--sans); font-size: 10.5px; font-weight: 600;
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
  font-family: var(--sans); font-size: calc(0.75rem * var(--pf-font-scale, 1)); font-variant-numeric: tabular-nums;
}
.pf-table thead th {
  background: var(--bg); color: var(--ink);
  border-bottom: 1px solid var(--rule-strong);
  padding: 6.5px 7px; text-align: left; font-weight: 650; line-height: 1.32;
}
.pf-table thead th .pf-en { display: block; font-size: calc(0.65625rem * var(--pf-font-scale, 1)); font-weight: 400; color: var(--ink-muted); }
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
  text-align: right; white-space: nowrap; font-family: var(--mono); font-size: calc(0.7375rem * var(--pf-font-scale, 1));
}
.pf-table tbody th .pf-en, .pf-table tbody td.lbl .pf-en {
  display: block; font-size: calc(0.65625rem * var(--pf-font-scale, 1)); color: var(--ink-muted);
}
.pf-table tbody .bold { font-weight: 650; }
.pf-table tbody tr.pf-group-row td {
  background: var(--accent-soft); color: var(--accent); font-weight: 650;
  padding: 5.5px 9px;
}
.pf-table-foot {
  margin-top: 8px; font-family: var(--sans); font-size: calc(0.75rem * var(--pf-font-scale, 1));
  color: var(--ink-muted); line-height: 1.58;
}
.pf-table-foot .pf-en { display: block; margin-top: 3px; }

/* === Figures & References (AsterLab #8 Darkroom Figure Dimming) === */
.pf-fig-wrap { margin: 28px 0; }
.pf-fig-wrap img { max-width: 100%; height: auto; display: block; margin: 0 auto 10px; border-radius: 4px; }
html[data-theme="dark"] figure img,
html[data-theme="dark"] .pf-fig-wrap img {
  opacity: 0.86;
  transition: opacity 150ms ease;
  background: #0b0c0e;
  border: 1px solid rgba(255, 255, 255, 0.08);
  padding: 6px;
}
html[data-theme="dark"] figure img:hover,
html[data-theme="dark"] .pf-fig-wrap img:hover {
  opacity: 1;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) figure img,
  :root:not([data-theme="light"]) .pf-fig-wrap img {
    opacity: 0.86;
    transition: opacity 150ms ease;
    background: #0b0c0e;
    border: 1px solid rgba(255, 255, 255, 0.08);
    padding: 6px;
  }
  :root:not([data-theme="light"]) figure img:hover,
  :root:not([data-theme="light"]) .pf-fig-wrap img:hover {
    opacity: 1;
  }
}
.pf-fig-wrap figcaption { font-family: var(--sans); font-size: calc(0.78125rem * var(--pf-font-scale, 1)); color: var(--ink-secondary); line-height: 1.6; }
.pf-refs { margin-top: 48px; padding-top: 20px; border-top: 1px solid var(--hairline); }
.pf-refs h2 { font-family: var(--sans); font-size: calc(0.96875rem * var(--pf-font-scale, 1)); font-weight: 700; margin: 0 0 12px; }
.pf-refs ol { padding-left: 20px; font-family: var(--sans); font-size: calc(0.75rem * var(--pf-font-scale, 1)); color: var(--ink-muted); line-height: 1.62; }
.pf-refs li { margin-bottom: 5px; }

/* === Container-Query Responsive Journal Two-Column (`journal` >= 860px) === */
/* Section-scoped 2-col flow with `column-fill: auto` avoids 3,000px vertical zig-zag across pages. */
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
    font-size: calc(0.925rem * var(--pf-font-scale, 1));
    line-height: 1.72;
  }
  html[data-layout="journal"] .pf-sec {
    margin-top: 24px;
    column-count: 2;
    column-fill: auto;
    column-gap: 2.4rem;
    column-rule: 1px solid var(--hairline);
  }
  html[data-layout="journal"] .pf-sec:first-child { margin-top: 0; }
  html[data-layout="journal"] .pf-sec-title {
    column-span: all;
    margin: 0 0 12px;
    padding-bottom: 5px;
    border-bottom: 1px solid var(--hairline);
    font-size: calc(1.03125rem * var(--pf-font-scale, 1));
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
  html[data-layout="journal"] .pf-refs ol { column-count: 2; column-fill: auto; column-gap: 2.2rem; }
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
.pf-hl-mark[data-hl-color="red"] { background: light-dark(rgba(252, 165, 165, 0.48), rgba(239, 68, 68, 0.32)); }
.pf-hl-mark[data-hl-color="ink"] { background: light-dark(rgba(51, 65, 85, 0.22), rgba(148, 163, 184, 0.28)); }
.pf-hl-mark[data-hl-color="gray"] { background: light-dark(rgba(156, 163, 175, 0.36), rgba(156, 163, 175, 0.26)); }
.pf-hl-mark[data-hl-color="transparent"] { background: transparent; }
.pf-hl-mark.pf-hl-underline {
  background: transparent;
  border-radius: 0;
  padding: 0;
  text-decoration-line: underline;
  text-decoration-style: solid;
  text-decoration-thickness: 2px;
  text-underline-offset: 3px;
  text-decoration-color: light-dark(#ca8a04, #facc15);
}
.pf-hl-mark.pf-hl-underline[data-hl-color="yellow"] { text-decoration-color: light-dark(#ca8a04, #facc15); }
.pf-hl-mark.pf-hl-underline[data-hl-color="green"] { text-decoration-color: light-dark(#16a34a, #4ade80); }
.pf-hl-mark.pf-hl-underline[data-hl-color="blue"] { text-decoration-color: light-dark(#2563eb, #60a5fa); }
.pf-hl-mark.pf-hl-underline[data-hl-color="pink"] { text-decoration-color: light-dark(#db2777, #f472b6); }
.pf-hl-mark.pf-hl-underline[data-hl-color="purple"] { text-decoration-color: light-dark(#9333ea, #c084fc); }
.pf-hl-mark.pf-hl-underline[data-hl-color="red"] { text-decoration-color: light-dark(#dc2626, #f87171); }
.pf-hl-mark.pf-hl-underline[data-hl-color="ink"] { text-decoration-color: light-dark(#1e293b, #cbd5e1); }
.pf-hl-mark.pf-hl-underline[data-hl-color="gray"] { text-decoration-color: light-dark(#6b7280, #9ca3af); }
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
      root.setAttribute('data-theme', theme);
      try { localStorage.setItem('pf-color-scheme', theme); } catch (_) {}
    } else if (theme === 'system') {
      meta.content = 'light dark';
      root.setAttribute('data-theme', mqDark.matches ? 'dark' : 'light');
      try { localStorage.removeItem('pf-color-scheme'); } catch (_) {}
    }
  }
  if (mqDark && typeof mqDark.addEventListener === 'function') {
    mqDark.addEventListener('change', (ev) => {
      if (meta && meta.content === 'light dark') {
        root.setAttribute('data-theme', ev.matches ? 'dark' : 'light');
      }
    });
  }

  function applyFontScale(scale) {
    const n = Number(scale);
    if (!Number.isFinite(n)) return;
    const s = Math.max(0.75, Math.min(1.6, Math.round(n * 100) / 100));
    root.style.setProperty('--pf-font-scale', String(s));
    if (root.style.fontSize) root.style.fontSize = '';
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

  function wrapQuoteInElement(container, quote, id, color, kind) {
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
    const normKind = String(kind || 'highlight').trim().toLowerCase();
    const makeMark = () => {
      const mark = document.createElement('mark');
      mark.className = normKind === 'underline' ? 'pf-hl-mark pf-hl-underline' : 'pf-hl-mark';
      if (id) mark.setAttribute('data-hl-id', String(id));
      if (color) mark.setAttribute('data-hl-color', String(color));
      if (normKind) mark.setAttribute('data-hl-kind', normKind);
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
      const kind = String(h.kind || 'highlight').trim().toLowerCase();
      const hlId = h.id || h.annotation_id || '';
      const target = blockId ? lookupBlockEl(blockId) : null;
      if (target) {
        const langRoot = lang === 'zh'
          ? target.querySelector('.pf-zh')
          : lang === 'en'
            ? (target.querySelector('.pf-en') || target.querySelector('.pf-only-en'))
            : null;
        if (langRoot && wrapQuoteInElement(langRoot, quote, hlId, color, kind)) continue;
        if (wrapQuoteInElement(target, quote, hlId, color, kind)) continue;
      }
      const article = document.querySelector('.pf-article');
      if (article) wrapQuoteInElement(article, quote, hlId, color, kind);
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
      case 'pf:set-font-scale':
        applyFontScale(msg.scale);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_latex_normalizes_sub_and_superscripts_without_touching_currency() {
        assert_eq!(
            render_inline_text("$ Fe_{3}O_{4} $ nanoparticles"),
            "Fe₃O₄ nanoparticles"
        );
        assert_eq!(
            render_inline_text("prior studies$ ^{1-4} $"),
            "prior studies<sup>1-4</sup>"
        );
        assert_eq!(
            render_inline_text("dose 5 mg $ kg^{-1} $"),
            "dose 5 mg kg⁻¹"
        );
        assert_eq!(
            render_inline_text("$ Ca^{2+} $ at $ 37^{\\circ}C $"),
            "Ca²⁺ at 37°C"
        );
        assert_eq!(
            render_inline_text("Costs $50 to $100 per kit"),
            "Costs $50 to $100 per kit"
        );
    }

    #[test]
    fn zen_table_css_has_no_negative_margin_clipping_and_readable_dark_tools() {
        assert!(
            !HTML_CSS.contains("margin-inline: -36px"),
            "zen table CSS must not use negative -36px margin that clips left edge"
        );
        assert!(
            !HTML_CSS.contains("opacity: 0.35"),
            "table tools opacity must not be dim 0.35"
        );
        assert!(HTML_CSS.contains("--ink-muted: light-dark(#646b76, #a0a8b6);"));
    }

    #[test]
    fn font_scale_and_underline_highlight_colors_emitted_in_html() {
        let xml = r#"<?xml version="1.0"?>
<article>
  <front><article-meta><title-group><article-title>Font Scale Check</article-title></title-group></article-meta></front>
  <body><sec id="s1"><title>Intro</title><p id="p1">Sample text.</p></sec></body>
</article>"#;
        let doc = crate::ingest_xml::parse_jats_xml(
            xml,
            Some("FONT_TEST"),
            &crate::LoadOptions::default(),
        )
        .unwrap();
        let html = emit_html_with_options(&doc, HtmlLayout::Zen, true);
        assert!(html.contains("--pf-font-scale: 1;"));
        assert!(html.contains("var(--pf-font-scale, 1)"));
        assert!(html.contains("case 'pf:set-font-scale':"));
        assert!(html.contains("setProperty('--pf-font-scale'"));
        assert!(html.contains("pf-hl-underline"));
        assert!(html.contains(r#"[data-hl-color="red"]"#));
        assert!(html.contains(r#"[data-hl-color="ink"]"#));
        assert!(html.contains(r#"[data-hl-color="gray"]"#));
    }

    #[test]
    fn test_sch001_latex_word_boundary_and_display_math() {
        assert_eq!(
            render_inline_text(r#"$\left( p < 0.001 \right)$"#),
            "( p &lt; 0.001 )"
        );
        assert!(
            !render_inline_text(r#"$\left( p < 0.001 \right)$"#).contains('≤'),
            "must never corrupt \\left into ≤ft"
        );
        assert_eq!(render_inline_text(r#"$$10^{-6}\ \mathrm{\mu M}$$"#), "10⁻⁶ μ M");
        assert_eq!(render_inline_text(r#"$10^-6$"#), "10⁻⁶");
        assert_eq!(
            render_inline_text(r#"$\text{IC_{50}} = 2.5 \pm 0.3\ \mu\mathrm{M}$"#),
            "IC₅₀ = 2.5 ± 0.3 μM"
        );
        assert_eq!(render_inline_text(r#"$\frac{a}{b}$"#), "a/b");
        assert_eq!(render_inline_text(r#"$50 to $100"#), "$50 to $100");
    }
}
