//! Pure-Rust, KB-level pure-learned L2 logistic PDF role classifier (`Main` vs `SI`).
//!
//! Enforces `SCHOLARLY-FIDELITY-CORE.md §三` (Anti-False-Positive & Classifier Discipline):
//! - Zero hardcoded SI/Main keyword walls: embeds the compact `pdf-role-v1.json` model
//!   (`~9 KB`, `kb-ngram-logreg-v2`) trained on real multi-publisher Open-Access PDFs.
//! - Extracts clean metadata (`/Title`, `/Subject`) and decompressed non-image/non-font
//!   content streams (`BT ... ET`, `TJ` kerning aware, printable-ratio filtered) so binary
//!   JPEG/font noise never pollutes `h1:*` features.
//! - Outputs a calibrated three-way decision: `main_candidate` / `uncertain` / `supplementary`.
//! - Optional calibrated weights can be loaded from `<engine>/models/pdf-role-v1.json`
//!   (`<= 256 KiB`, finite weights, `0 < main_threshold < si_threshold < 1`).

use flate2::read::ZlibDecoder;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::Path;

const BUILTIN_MODEL_JSON: &str = include_str!("models/pdf-role-v1.json");

const MAX_PDF_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_HEAD_READ_BYTES: usize = 2 * 1024 * 1024;
const MAX_MODEL_JSON_BYTES: u64 = 256 * 1024;
const MAX_EXTRACTED_CHARS: usize = 4096;
const MAX_STREAMS_SCANNED: usize = 24;
const MAX_FLATE_DECOMPRESSED_BYTES: usize = 65_536;
const MAX_BT_ET_BLOCK_BYTES: usize = 32_768;
const MAX_H1_WINDOW_CHARS: usize = 800;

const TITLE_STOPWORDS: &[&str] = &[
    "this", "that", "with", "from", "into", "study", "using", "analysis", "effect", "effects",
];

const LEXICAL_STOPWORDS: &[&str] = &[
    "and", "the", "for", "with", "from", "into", "that", "this", "are", "was", "were", "has",
    "have", "been", "not", "but", "can", "may", "pdf", "of", "in", "to", "on", "by", "at", "or",
    "as", "is", "be", "an", "it", "et", "al",
];

const SKIP_STREAM_MARKERS: &[&[u8]] = &[
    b"/Image",
    b"/DCTDecode",
    b"/JPXDecode",
    b"/JBIG2Decode",
    b"/CCITTFaxDecode",
    b"/Length1",
    b"/Subtype/Font",
    b"/Subtype /Font",
    b"/ObjStm",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PdfRoleStructuralWeights {
    pub title_fn_overlap: f64,
    pub title_head_overlap: f64,
    pub head_has_doi: f64,
    pub head_has_text: f64,
    pub head_text_len_norm: f64,
    pub fn_len_norm: f64,
    pub pages_log: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PdfRoleModel {
    pub model_version: String,
    pub bias: f64,
    pub structural_weights: PdfRoleStructuralWeights,
    #[serde(default)]
    pub lexical_weights: HashMap<String, f64>,
    pub main_threshold: f64,
    pub si_threshold: f64,
}

#[derive(Debug, Clone)]
pub struct PdfRolePrediction {
    pub pdf_role: &'static str,
    pub is_supplementary: bool,
    pub si_probability: f64,
    pub role_confidence: f64,
    pub model_version: String,
}

impl PdfRoleModel {
    /// Load the embedded pure-learned `kb-ngram-logreg-v2` model compiled into the binary.
    pub fn builtin() -> Self {
        let parsed: Self = serde_json::from_str(BUILTIN_MODEL_JSON)
            .expect("embedded models/pdf-role-v1.json must be valid JSON");
        assert!(
            parsed.is_valid(),
            "embedded models/pdf-role-v1.json failed validation"
        );
        parsed
    }

    fn is_valid(&self) -> bool {
        let sw = &self.structural_weights;
        let struct_ok = [
            self.bias,
            sw.title_fn_overlap,
            sw.title_head_overlap,
            sw.head_has_doi,
            sw.head_has_text,
            sw.head_text_len_norm,
            sw.fn_len_norm,
            sw.pages_log,
            self.main_threshold,
            self.si_threshold,
        ]
        .iter()
        .all(|v| v.is_finite());
        let lex_ok = self.lexical_weights.values().all(|v| v.is_finite());
        struct_ok
            && lex_ok
            && !self.model_version.trim().is_empty()
            && self.main_threshold > 0.0
            && self.main_threshold < self.si_threshold
            && self.si_threshold < 1.0
    }

    /// Load optional calibrated weights from `<engine>/models/pdf-role-v1.json`.
    /// Fails closed to `builtin()` on missing, oversized, corrupt, or non-finite files.
    pub fn load_for_vault(vault: &Path) -> Self {
        let path = crate::query_ops::resolve_engine_dir(vault)
            .join("models")
            .join("pdf-role-v1.json");
        let Ok(meta) = fs::metadata(&path) else {
            return Self::builtin();
        };
        if !meta.is_file() || meta.len() > MAX_MODEL_JSON_BYTES {
            return Self::builtin();
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            return Self::builtin();
        };
        let Ok(parsed) = serde_json::from_str::<PdfRoleModel>(&raw) else {
            return Self::builtin();
        };
        if parsed.is_valid() {
            parsed
        } else {
            Self::builtin()
        }
    }

    pub fn score_features(
        &self,
        filename: &str,
        head_text: &str,
        paper_title: &str,
        paper_doi: &str,
        pages: i64,
    ) -> PdfRolePrediction {
        let title_tokens = tokenize_meaningful_title(paper_title);
        let title_set: HashSet<&str> = title_tokens.iter().map(String::as_str).collect();
        let fn_lower = filename.trim().to_lowercase();
        let head_lower = head_text.to_lowercase();

        let title_fn_overlap = token_overlap_ratio(&title_tokens, &fn_lower);
        let title_head_overlap = if head_lower.is_empty() {
            0.0
        } else {
            token_overlap_ratio(&title_tokens, &head_lower)
        };
        let doi_needle = normalize_doi_needle(paper_doi);
        let head_has_doi = if !doi_needle.is_empty() && head_lower.contains(&doi_needle) {
            1.0
        } else {
            0.0
        };
        let head_has_text = if head_text.trim().chars().count() >= 20 {
            1.0
        } else {
            0.0
        };
        let head_char_len = head_text.chars().count();
        let head_text_len_norm =
            (1.0 + head_char_len as f64).ln() / ((MAX_EXTRACTED_CHARS + 1) as f64).ln();
        let fn_char_len = filename.chars().count();
        let fn_len_norm = ((1.0 + fn_char_len as f64).ln() / 5.0).min(1.5);
        let pages_log = ((1.0 + pages.max(0) as f64).ln() / 5.0).min(1.5);

        let sw = &self.structural_weights;
        let mut z = self.bias
            + sw.title_fn_overlap * title_fn_overlap
            + sw.title_head_overlap * title_head_overlap
            + sw.head_has_doi * head_has_doi
            + sw.head_has_text * head_has_text
            + sw.head_text_len_norm * head_text_len_norm
            + sw.fn_len_norm * fn_len_norm
            + sw.pages_log * pages_log;

        // Residual filename unigrams + bigrams (title tokens excluded)
        let fn_trim = filename.trim();
        let fn_stem = fn_trim
            .rsplit_once('.')
            .map(|(stem, _)| stem)
            .unwrap_or(fn_trim);
        let fn_toks: Vec<String> = tokenize_lexical(fn_stem)
            .into_iter()
            .filter(|t| !title_set.contains(t.as_str()))
            .collect();
        let mut seen_lex: HashSet<String> = HashSet::new();
        for tok in &fn_toks {
            let key = format!("fn:{tok}");
            if seen_lex.insert(key.clone()) {
                if let Some(w) = self.lexical_weights.get(&key) {
                    z += *w;
                }
            }
        }
        for win in fn_toks.windows(2) {
            let key = format!("fn:{}_{}", win[0], win[1]);
            if seen_lex.insert(key.clone()) {
                if let Some(w) = self.lexical_weights.get(&key) {
                    z += *w;
                }
            }
        }

        // Residual leading 800-char page-1/metadata unigrams + bigrams (title tokens excluded)
        let h1_slice: String = head_text.chars().take(MAX_H1_WINDOW_CHARS).collect();
        let h1_toks: Vec<String> = tokenize_lexical(&h1_slice)
            .into_iter()
            .filter(|t| !title_set.contains(t.as_str()))
            .collect();
        for tok in &h1_toks {
            let key = format!("h1:{tok}");
            if seen_lex.insert(key.clone()) {
                if let Some(w) = self.lexical_weights.get(&key) {
                    z += *w;
                }
            }
        }
        for win in h1_toks.windows(2) {
            let key = format!("h1:{}_{}", win[0], win[1]);
            if seen_lex.insert(key.clone()) {
                if let Some(w) = self.lexical_weights.get(&key) {
                    z += *w;
                }
            }
        }

        let z_clamped = z.clamp(-30.0, 30.0);
        let p_si = 1.0 / (1.0 + (-z_clamped).exp());
        let (pdf_role, is_supplementary, role_confidence) = if p_si >= self.si_threshold {
            ("supplementary", true, p_si)
        } else if p_si <= self.main_threshold {
            ("main_candidate", false, 1.0 - p_si)
        } else {
            (
                "uncertain",
                false,
                (1.0 - (p_si - 0.5).abs() * 2.0).clamp(0.0, 1.0),
            )
        };
        PdfRolePrediction {
            pdf_role,
            is_supplementary,
            si_probability: p_si,
            role_confidence,
            model_version: self.model_version.clone(),
        }
    }

    pub fn classify_pdf(
        &self,
        path: &Path,
        filename: &str,
        paper_title: &str,
        paper_doi: &str,
        pages: i64,
    ) -> PdfRolePrediction {
        let (head_text, fast_pages) = extract_pdf_head_and_pages(path);
        let eff_pages = if pages > 0 { pages } else { fast_pages };
        self.score_features(filename, &head_text, paper_title, paper_doi, eff_pages)
    }
}

fn is_cjk(c: char) -> bool {
    matches!(
        c,
        '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}' | '\u{F900}'..='\u{FAFF}'
    )
}

fn is_clean_text_chunk(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let mut non_ws = 0usize;
    let mut alnum = 0usize;
    for ch in s.chars() {
        let o = ch as u32;
        if ch == '\u{FFFD}'
            || (o < 0x20 && !matches!(ch, '\t' | '\r' | '\n'))
            || (0x7F..=0x9F).contains(&o)
        {
            return false;
        }
        if !ch.is_whitespace() {
            non_ws += 1;
            if ch.is_alphanumeric() || is_cjk(ch) {
                alnum += 1;
            }
        }
    }
    if non_ws == 0 {
        return false;
    }
    if non_ws >= 8 && (alnum as f64 / non_ws as f64) < 0.5 {
        return false;
    }
    true
}

fn tokenize_meaningful_title(title: &str) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut tokens: Vec<String> = Vec::new();
    let mut ascii_buf = String::new();
    let mut cjk_buf: Vec<char> = Vec::new();

    let flush_ascii = |buf: &mut String, seen: &mut HashSet<String>, out: &mut Vec<String>| {
        if buf.len() >= 4 && !TITLE_STOPWORDS.contains(&buf.as_str()) && seen.insert(buf.clone()) {
            out.push(buf.clone());
        }
        buf.clear();
    };
    let flush_cjk = |buf: &mut Vec<char>, seen: &mut HashSet<String>, out: &mut Vec<String>| {
        if buf.len() >= 2 {
            for win in buf.windows(2) {
                let bg: String = win.iter().collect();
                if seen.insert(bg.clone()) {
                    out.push(bg);
                }
            }
        }
        buf.clear();
    };

    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_buf, &mut seen, &mut tokens);
            ascii_buf.push(ch.to_ascii_lowercase());
        } else if is_cjk(ch) {
            flush_ascii(&mut ascii_buf, &mut seen, &mut tokens);
            cjk_buf.push(ch);
        } else {
            flush_ascii(&mut ascii_buf, &mut seen, &mut tokens);
            flush_cjk(&mut cjk_buf, &mut seen, &mut tokens);
        }
    }
    flush_ascii(&mut ascii_buf, &mut seen, &mut tokens);
    flush_cjk(&mut cjk_buf, &mut seen, &mut tokens);
    tokens
}

fn tokenize_lexical(text: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut ascii_buf = String::new();
    let mut cjk_buf: Vec<char> = Vec::new();

    let flush_ascii = |buf: &mut String, out: &mut Vec<String>| {
        if buf.len() >= 2
            && !buf.bytes().all(|b| b.is_ascii_digit())
            && !LEXICAL_STOPWORDS.contains(&buf.as_str())
        {
            out.push(buf.clone());
        }
        buf.clear();
    };
    let flush_cjk = |buf: &mut Vec<char>, out: &mut Vec<String>| {
        if buf.len() >= 2 {
            for win in buf.windows(2) {
                let bg: String = win.iter().collect();
                out.push(bg);
            }
        }
        buf.clear();
    };

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_buf, &mut tokens);
            ascii_buf.push(ch.to_ascii_lowercase());
        } else if is_cjk(ch) {
            flush_ascii(&mut ascii_buf, &mut tokens);
            cjk_buf.push(ch);
        } else {
            flush_ascii(&mut ascii_buf, &mut tokens);
            flush_cjk(&mut cjk_buf, &mut tokens);
        }
    }
    flush_ascii(&mut ascii_buf, &mut tokens);
    flush_cjk(&mut cjk_buf, &mut tokens);
    tokens
}

fn token_overlap_ratio(title_tokens: &[String], haystack_lower: &str) -> f64 {
    if title_tokens.is_empty() || haystack_lower.trim().is_empty() {
        return 0.0;
    }
    let matched = title_tokens
        .iter()
        .filter(|tok| haystack_lower.contains(tok.as_str()))
        .count();
    matched as f64 / title_tokens.len() as f64
}

fn normalize_doi_needle(raw: &str) -> String {
    let mut s = raw.trim().to_ascii_lowercase();
    for pref in [
        "https://doi.org/",
        "http://doi.org/",
        "https://dx.doi.org/",
        "http://dx.doi.org/",
        "doi:",
    ] {
        if let Some(rest) = s.strip_prefix(pref) {
            s = rest.trim().to_string();
            break;
        }
    }
    if s.starts_with("10.") && s.contains('/') {
        s
    } else {
        String::new()
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8], start: usize) -> Option<usize> {
    if needle.is_empty() || start + needle.len() > haystack.len() {
        return None;
    }
    haystack[start..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|rel| start + rel)
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    find_subslice(haystack, needle, 0).is_some()
}

fn pdf_pages_fast_bytes(raw: &[u8]) -> i64 {
    let needle = b"/Type";
    let mut count = 0i64;
    let mut i = 0usize;
    while i + needle.len() < raw.len() {
        if &raw[i..i + needle.len()] == needle {
            let mut j = i + needle.len();
            while j < raw.len() && raw[j].is_ascii_whitespace() {
                j += 1;
            }
            if raw[j..].starts_with(b"/Page") {
                let after = j + 5;
                let next_is_word = raw
                    .get(after)
                    .map(|b| b.is_ascii_alphanumeric() || *b == b'_')
                    .unwrap_or(false);
                if !next_is_word {
                    count += 1;
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
    count
}

fn decode_pdf_bytes(out: &[u8]) -> String {
    match std::str::from_utf8(out) {
        Ok(s) => s.to_string(),
        Err(_) => out.iter().map(|&b| b as char).collect(),
    }
}

fn parse_pdf_literal(data: &[u8], open_paren_idx: usize) -> Option<(String, usize)> {
    if data.get(open_paren_idx) != Some(&b'(') {
        return None;
    }
    let mut out: Vec<u8> = Vec::new();
    let mut i = open_paren_idx + 1;
    let mut depth = 1usize;
    while i < data.len() && out.len() < 2048 {
        let b = data[i];
        if b == b'\\' {
            i += 1;
            if i >= data.len() {
                break;
            }
            let nb = data[i];
            match nb {
                b'n' => out.push(b'\n'),
                b'r' => out.push(b'\r'),
                b't' => out.push(b'\t'),
                b'(' | b')' | b'\\' => out.push(nb),
                b'0'..=b'7' => {
                    let mut val = (nb - b'0') as u32;
                    for _ in 0..2 {
                        if let Some(&ob) = data.get(i + 1) {
                            if (b'0'..=b'7').contains(&ob) {
                                i += 1;
                                val = (val << 3) + (ob - b'0') as u32;
                                continue;
                            }
                        }
                        break;
                    }
                    out.push((val & 0xFF) as u8);
                }
                other => out.push(other),
            }
            i += 1;
            continue;
        }
        if b == b'(' {
            depth += 1;
            out.push(b);
            i += 1;
            continue;
        }
        if b == b')' {
            depth -= 1;
            if depth == 0 {
                return Some((decode_pdf_bytes(&out), i + 1));
            }
            out.push(b);
            i += 1;
            continue;
        }
        out.push(b);
        i += 1;
    }
    None
}

fn collapse_ws(parts: &[String], max_chars: usize) -> String {
    let mut out = String::new();
    let mut prev_ws = true;
    let mut count = 0usize;
    for (pi, part) in parts.iter().enumerate() {
        if pi > 0 && !prev_ws && count < max_chars {
            out.push(' ');
            count += 1;
            prev_ws = true;
        }
        for ch in part.chars() {
            if count >= max_chars {
                return out.trim().to_string();
            }
            if ch.is_whitespace() {
                if !prev_ws {
                    out.push(' ');
                    count += 1;
                    prev_ws = true;
                }
            } else {
                out.push(ch);
                count += 1;
                prev_ws = false;
            }
        }
    }
    out.trim().to_string()
}

fn extract_bt_et_clean(stream: &[u8], max_chars: usize) -> String {
    if max_chars == 0 || !contains_subslice(stream, b"BT") {
        return String::new();
    }
    let mut out: Vec<String> = Vec::new();
    let mut total = 0usize;
    let mut pos = 0usize;
    let n = stream.len();
    while total < max_chars {
        let Some(bt) = find_subslice(stream, b"BT", pos) else {
            break;
        };
        if bt > 0 && stream[bt - 1].is_ascii_alphanumeric() {
            pos = bt + 2;
            continue;
        }
        let et = find_subslice(stream, b"ET", bt + 2)
            .map(|idx| idx.min(bt + 2 + MAX_BT_ET_BLOCK_BYTES))
            .unwrap_or_else(|| n.min(bt + 2 + MAX_BT_ET_BLOCK_BYTES));
        let blk = &stream[bt + 2..et];
        let mut i = 0usize;
        let bn = blk.len();
        let mut cur: Vec<String> = Vec::new();
        let mut in_arr = false;
        while i < bn && total < max_chars {
            let b = blk[i];
            if b == b'[' {
                in_arr = true;
                i += 1;
                continue;
            }
            if b == b']' {
                in_arr = false;
                if !cur.is_empty() {
                    let joined = cur.concat();
                    if is_clean_text_chunk(&joined) {
                        total += joined.chars().count() + 1;
                        out.push(joined);
                    }
                    cur.clear();
                }
                i += 1;
                continue;
            }
            if b == b'(' {
                if let Some((s, nxt)) = parse_pdf_literal(blk, i) {
                    if in_arr {
                        cur.push(s);
                    } else if is_clean_text_chunk(&s) {
                        total += s.chars().count() + 1;
                        out.push(s);
                    }
                    i = nxt;
                    continue;
                }
                break;
            }
            if in_arr && (b == b'-' || b.is_ascii_digit()) {
                let mut j = i + 1;
                while j < bn && (blk[j].is_ascii_digit() || blk[j] == b'.') {
                    j += 1;
                }
                if let Ok(num_str) = std::str::from_utf8(&blk[i..j]) {
                    if let Ok(val) = num_str.parse::<f64>() {
                        if val <= -120.0 {
                            if let Some(last) = cur.last() {
                                if !last.ends_with(' ') {
                                    cur.push(" ".to_string());
                                }
                            }
                        }
                    }
                }
                i = j;
                continue;
            }
            i += 1;
        }
        if !cur.is_empty() {
            let joined = cur.concat();
            if is_clean_text_chunk(&joined) {
                total += joined.chars().count() + 1;
                out.push(joined);
            }
        }
        pos = (et + 2).min(n);
    }
    collapse_ws(&out, max_chars)
}

/// Fast bounded extractor for clean PDF metadata (`/Title`, `/Subject`) and decompressed
/// non-image/non-font content streams (`BT ... ET`, `TJ` kerning aware), mirroring Python.
pub fn extract_pdf_head_and_pages(path: &Path) -> (String, i64) {
    let Ok(meta) = fs::metadata(path) else {
        return (String::new(), 0);
    };
    if !meta.is_file() || meta.len() > MAX_PDF_FILE_BYTES {
        return (String::new(), 0);
    }
    let Ok(file) = fs::File::open(path) else {
        return (String::new(), 0);
    };
    let mut raw = Vec::new();
    if file
        .take(MAX_HEAD_READ_BYTES as u64)
        .read_to_end(&mut raw)
        .is_err()
    {
        return (String::new(), 0);
    }
    if raw.len() < 5 || !raw.starts_with(b"%PDF-") {
        return (String::new(), 0);
    }
    let pages = pdf_pages_fast_bytes(&raw);

    let mut parts: Vec<String> = Vec::new();
    // Extract ONLY `/Title (...)` and `/Subject (...)` metadata literals from raw bytes
    for key in [b"/Title".as_slice(), b"/Subject".as_slice()] {
        let mut pos = 0usize;
        while let Some(idx) = find_subslice(&raw, key, pos) {
            let mut j = idx + key.len();
            while j < raw.len() && matches!(raw[j], b' ' | b'\t' | b'\r' | b'\n') {
                j += 1;
            }
            if raw.get(j) == Some(&b'(') {
                if let Some((s, nxt)) = parse_pdf_literal(&raw, j) {
                    let trimmed = s.trim();
                    if is_clean_text_chunk(trimmed) {
                        parts.push(trimmed.to_string());
                    }
                    pos = nxt;
                    continue;
                }
            }
            pos = j + 1;
        }
    }

    let mut total: usize = parts.iter().map(|s| s.chars().count()).sum();
    let mut pos = 0usize;
    let mut scanned = 0usize;
    while scanned < MAX_STREAMS_SCANNED && total < MAX_EXTRACTED_CHARS {
        let Some(st_idx) = find_subslice(&raw, b"stream", pos) else {
            break;
        };
        let mut data_start = st_idx + 6;
        if raw.get(data_start) == Some(&b'\r') && raw.get(data_start + 1) == Some(&b'\n') {
            data_start += 2;
        } else if raw.get(data_start) == Some(&b'\n') || raw.get(data_start) == Some(&b'\r') {
            data_start += 1;
        } else {
            pos = data_start;
            continue;
        }
        let Some(end_idx) = find_subslice(&raw, b"endstream", data_start) else {
            break;
        };
        let hdr = &raw[st_idx.saturating_sub(400)..st_idx];
        pos = end_idx + 9;
        if SKIP_STREAM_MARKERS.iter().any(|m| contains_subslice(hdr, m)) {
            continue;
        }
        scanned += 1;
        let slice = &raw[data_start..end_idx];
        let txt = if contains_subslice(hdr, b"/FlateDecode") {
            let mut decoder = ZlibDecoder::new(slice);
            let mut decompressed = Vec::new();
            let _ = decoder
                .by_ref()
                .take(MAX_FLATE_DECOMPRESSED_BYTES as u64)
                .read_to_end(&mut decompressed);
            if decompressed.is_empty() {
                continue;
            }
            extract_bt_et_clean(&decompressed, MAX_EXTRACTED_CHARS.saturating_sub(total))
        } else if contains_subslice(hdr, b"/Filter") {
            continue;
        } else {
            let cap = slice.len().min(MAX_FLATE_DECOMPRESSED_BYTES);
            extract_bt_et_clean(&slice[..cap], MAX_EXTRACTED_CHARS.saturating_sub(total))
        };
        if !txt.is_empty() {
            total += txt.chars().count() + 1;
            parts.push(txt);
        }
    }

    (collapse_ws(&parts, MAX_EXTRACTED_CHARS), pages)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    fn make_flate_pdf(stream_text: &str) -> Vec<u8> {
        let content = format!("BT ({stream_text}) Tj ET");
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(content.as_bytes()).unwrap();
        let compressed = enc.finish().unwrap();
        let mut pdf = Vec::new();
        pdf.extend_from_slice(
            b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Filter /FlateDecode >>\nstream\n",
        );
        pdf.extend_from_slice(&compressed);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");
        pdf
    }

    #[test]
    fn test_medical_false_positives_are_never_classified_as_si() {
        let model = PdfRoleModel::builtin();
        assert_eq!(model.model_version, "kb-ngram-logreg-v2");
        let missing = Path::new("does_not_exist.pdf");

        let cases = [
            (
                "Vitamin D supplementation in elderly patients.pdf",
                "Vitamin D supplementation in elderly patients",
            ),
            (
                "CT imaging of acute appendix perforation.pdf",
                "CT imaging of acute appendix perforation",
            ),
            ("卵巢附件囊肿的影像学诊断.pdf", "卵巢附件囊肿的影像学诊断"),
        ];
        for (filename, title) in cases {
            let pred = model.classify_pdf(missing, filename, title, "", 8);
            assert_eq!(
                pred.pdf_role, "main_candidate",
                "false positive on {filename}: {pred:?}"
            );
            assert!(!pred.is_supplementary, "must not flag {filename} as SI");
        }
    }

    #[test]
    fn test_opaque_filename_si_detected_via_flate_page1_text() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("pf_pdf_role_flate_{nanos}"));
        fs::create_dir_all(&dir).unwrap();

        let si_path = dir.join("media-1.pdf");
        fs::write(
            &si_path,
            make_flate_pdf("Supplementary Information - Table S1"),
        )
        .unwrap();

        let main_path = dir.join("1-s2.0-S0140673624001234.pdf");
        fs::write(
            &main_path,
            make_flate_pdf(
                "Piezo scaffold cartilage regeneration Abstract Introduction doi:10.1016/j.cell.2024.01.001",
            ),
        )
        .unwrap();

        let model = PdfRoleModel::builtin();
        let si_pred = model.classify_pdf(
            &si_path,
            "media-1.pdf",
            "Piezo scaffold cartilage regeneration",
            "10.1016/j.cell.2024.01.001",
            5,
        );
        assert_eq!(si_pred.pdf_role, "supplementary", "si_pred={si_pred:?}");
        assert!(si_pred.is_supplementary);
        assert!(si_pred.si_probability >= model.si_threshold);

        let main_pred = model.classify_pdf(
            &main_path,
            "1-s2.0-S0140673624001234.pdf",
            "Piezo scaffold cartilage regeneration",
            "10.1016/j.cell.2024.01.001",
            12,
        );
        assert_eq!(
            main_pred.pdf_role, "main_candidate",
            "main_pred={main_pred:?}"
        );
        assert!(!main_pred.is_supplementary);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_ambiguous_scanned_pdf_outputs_uncertain_never_falsely_demoted() {
        let model = PdfRoleModel::builtin();
        let pred = model.classify_pdf(
            Path::new("nonexistent_scan.pdf"),
            "scan_001.pdf",
            "Piezo scaffold cartilage regeneration",
            "10.1016/j.cell.2024.01.001",
            10,
        );
        assert_eq!(pred.pdf_role, "uncertain", "pred={pred:?}");
        assert!(!pred.is_supplementary);
    }

    #[test]
    fn test_custom_kb_model_json_override_loads_and_rejects_corrupt_weights() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let vault = std::env::temp_dir().join(format!("pf_pdf_role_override_{nanos}"));
        let models_dir = vault.join(".paperforge").join("models");
        fs::create_dir_all(&models_dir).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();

        let mut custom = PdfRoleModel::builtin();
        custom.model_version = "kb-ngram-custom-v3".to_string();
        fs::write(
            models_dir.join("pdf-role-v1.json"),
            serde_json::to_vec(&custom).unwrap(),
        )
        .unwrap();
        assert_eq!(
            PdfRoleModel::load_for_vault(&vault).model_version,
            "kb-ngram-custom-v3"
        );

        // Invalid thresholds MUST fall back safely to builtin()
        custom.main_threshold = 0.9;
        custom.si_threshold = 0.2;
        fs::write(
            models_dir.join("pdf-role-v1.json"),
            serde_json::to_vec(&custom).unwrap(),
        )
        .unwrap();
        assert_eq!(
            PdfRoleModel::load_for_vault(&vault).model_version,
            "kb-ngram-logreg-v2"
        );

        let _ = fs::remove_dir_all(&vault);
    }

    #[ignore]
    #[test]
    fn bench_real_zotero_corpus_rust_latency() {
        let Ok(zotero_env) = std::env::var("PF_BENCH_ZOTERO_DIR") else {
            println!("SKIP: set PF_BENCH_ZOTERO_DIR to run the Zotero corpus latency benchmark");
            return;
        };
        let zotero_dir = Path::new(&zotero_env);
        let db_path = zotero_dir.join("zotero.sqlite");
        if !db_path.is_file() {
            println!("SKIP: Zotero DB not present at {}", db_path.display());
            return;
        }
        let uri = format!(
            "file:{}?mode=ro&immutable=1",
            db_path.to_string_lossy().replace('\\', "/")
        );
        let conn = rusqlite::Connection::open_with_flags(
            uri,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_URI,
        )
        .expect("open zotero.sqlite read-only");
        let mut stmt = conn
            .prepare(
                "SELECT p.key,
                        COALESCE((SELECT v.value FROM itemData d JOIN fields f ON f.fieldID=d.fieldID JOIN itemDataValues v ON v.valueID=d.valueID WHERE d.itemID=p.itemID AND f.fieldName='title' LIMIT 1), ''),
                        COALESCE((SELECT v.value FROM itemData d JOIN fields f ON f.fieldID=d.fieldID JOIN itemDataValues v ON v.valueID=d.valueID WHERE d.itemID=p.itemID AND f.fieldName='DOI' LIMIT 1), ''),
                        a.key,
                        COALESCE(ia.path, '')
                 FROM itemAttachments ia
                 JOIN items p ON p.itemID = ia.parentItemID
                 JOIN items a ON a.itemID = ia.itemID
                 WHERE (ia.contentType = 'application/pdf' OR LOWER(COALESCE(ia.path,'')) LIKE '%.pdf')
                   AND ia.parentItemID IS NOT NULL
                   AND ia.itemID NOT IN (SELECT itemID FROM deletedItems)
                   AND p.itemID NOT IN (SELECT itemID FROM deletedItems)
                 ORDER BY p.key, a.key",
            )
            .unwrap();
        let rows: Vec<(String, String, String, String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        drop(stmt);
        drop(conn);

        let model = PdfRoleModel::builtin();
        let known_si: HashSet<&str> = [
            "13167_2023_333_MOESM1_ESM.pdf",
            "Supplementary Materials.pdf",
            "Supplemental Online Content.pdf",
            "TRIPOD Checklist Prediction Model Development.pdf",
        ]
        .into_iter()
        .collect();

        let mut latencies_ms: Vec<f64> = Vec::new();
        let mut cnt_main = 0usize;
        let mut cnt_unc = 0usize;
        let mut cnt_si = 0usize;
        let mut flagged_si: Vec<(String, f64, String)> = Vec::new();
        let mut known_si_out: Vec<(String, &'static str, f64, String)> = Vec::new();
        let mut topic_out: Vec<(String, &'static str, f64, String)> = Vec::new();
        let mut tpprevtu: Option<(String, &'static str, f64, String)> = None;

        let t_total = Instant::now();
        for (pk, title, doi, ak, ap) in rows {
            let (fn_name, full_path) = if let Some(rest) = ap.strip_prefix("storage:") {
                (
                    rest.to_string(),
                    zotero_dir.join("storage").join(&ak).join(rest),
                )
            } else {
                let p = Path::new(&ap);
                let name = p
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_default();
                (name, p.to_path_buf())
            };
            if !full_path.is_file() {
                continue;
            }
            let t0 = Instant::now();
            let pred = model.classify_pdf(&full_path, &fn_name, &title, &doi, 0);
            latencies_ms.push(t0.elapsed().as_secs_f64() * 1000.0);

            match pred.pdf_role {
                "main_candidate" => cnt_main += 1,
                "uncertain" => cnt_unc += 1,
                _ => {
                    cnt_si += 1;
                    flagged_si.push((pk.clone(), pred.si_probability, fn_name.clone()));
                }
            }
            if known_si.contains(fn_name.as_str()) {
                known_si_out.push((pk.clone(), pred.pdf_role, pred.si_probability, fn_name.clone()));
            }
            if pk == "TPPREVTU" {
                tpprevtu = Some((pk.clone(), pred.pdf_role, pred.si_probability, fn_name.clone()));
            }
            let tl = title.to_lowercase();
            if tl.contains("supplement")
                || tl.contains("appendix")
                || tl.contains("附件")
                || tl.contains("附录")
            {
                topic_out.push((
                    pk,
                    pred.pdf_role,
                    pred.si_probability,
                    fn_name.chars().take(50).collect(),
                ));
            }
        }
        let total_ms = t_total.elapsed().as_secs_f64() * 1000.0;
        latencies_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let n = latencies_ms.len();
        let mean = latencies_ms.iter().sum::<f64>() / n.max(1) as f64;
        let pct = |p: f64| latencies_ms[((n - 1) as f64 * p).round() as usize];
        println!("=== RUST RELEASE BENCHMARK ({} on-disk Zotero PDFs) ===", n);
        println!("Model: {} | json_bytes={}", model.model_version, BUILTIN_MODEL_JSON.len());
        println!("Total wall time: {:.1} ms", total_ms);
        println!(
            "Latency (ms): mean={:.3} p50={:.3} p95={:.3} p99={:.3} max={:.3}",
            mean,
            pct(0.50),
            pct(0.95),
            pct(0.99),
            latencies_ms[n - 1]
        );
        println!(
            "Role counts: main_candidate={} uncertain={} supplementary={}",
            cnt_main, cnt_unc, cnt_si
        );
        println!("Medical topic-word papers ({}):", topic_out.len());
        for r in topic_out {
            println!("  {} -> {} ({:.4}) | {}", r.0, r.1, r.2, r.3);
        }
        println!("Known 4 SI/Checklist PDFs:");
        for r in known_si_out {
            println!("  {} -> {} ({:.4}) | {}", r.0, r.1, r.2, r.3);
        }
        println!("TPPREVTU: {:?}", tpprevtu);
        println!("Flagged SUPPLEMENTARY ({}):", flagged_si.len());
        for r in flagged_si {
            println!("  {} -> {:.4} | {}", r.0, r.1, r.2);
        }
    }
}
