//! Core canonical document IR and geometry primitives for `paperforge-reconstruct`.

use serde::{Deserialize, Serialize};

/// Axis-aligned rectangle in PDF displayed-page top-left user coordinates (points).
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
}

impl Rect {
    pub fn new(x0: f64, y0: f64, x1: f64, y1: f64) -> Self {
        Self { x0, y0, x1, y1 }
    }

    pub fn width(&self) -> f64 {
        (self.x1 - self.x0).max(0.0)
    }

    pub fn height(&self) -> f64 {
        (self.y1 - self.y0).max(0.0)
    }

    pub fn center_x(&self) -> f64 {
        0.5 * (self.x0 + self.x1)
    }

    pub fn center_y(&self) -> f64 {
        0.5 * (self.y0 + self.y1)
    }

    pub fn horizontal_overlap(&self, other: &Rect) -> f64 {
        (self.x1.min(other.x1) - self.x0.max(other.x0)).max(0.0)
    }

    pub fn union(&self, other: &Rect) -> Rect {
        Rect {
            x0: self.x0.min(other.x0),
            y0: self.y0.min(other.y0),
            x1: self.x1.max(other.x1),
            y1: self.y1.max(other.y1),
        }
    }

    pub fn as_array(&self) -> [f64; 4] {
        [self.x0, self.y0, self.x1, self.y1]
    }
}

/// Normalized OCR block fed into the shared KB-level layout model and IR builder.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Block {
    pub block_id: String,
    pub bare_id: String,
    pub page: u32,
    pub role: String,
    pub zone: String,
    pub text: String,
    pub rect: Rect,
    pub reading_order: i64,
    pub heading_level: Option<u32>,
    pub font_size: f64,
    pub owner_id: String,
    pub caption_label: String,
    pub section_context: String,
}

/// Source PDF provenance attached to every reconstructed XML/HTML node.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Provenance {
    pub page: u32,
    pub block_ids: Vec<String>,
    pub bbox: [f64; 4],
}

/// Bilingual text payload (`en` source + optional translated `zh` or target language).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct BilingualText {
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub translated: Option<String>,
}

impl BilingualText {
    pub fn new(source: impl Into<String>, translated: Option<String>) -> Self {
        Self {
            source: source.into(),
            translated: translated.filter(|s| !s.trim().is_empty()),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ArticleMeta {
    pub doc_id: String,
    pub title: BilingualText,
    pub authors: Vec<String>,
    pub affiliations: Vec<String>,
    pub journal: Option<String>,
    pub year: Option<String>,
    pub doi: Option<String>,
    pub keywords: Vec<String>,
    pub target_lang: Option<String>,
    pub source_kind: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AbstractSection {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heading: Option<BilingualText>,
    pub text: BilingualText,
    pub provenance: Provenance,
}

fn default_span_one() -> usize {
    1
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TableCell {
    pub text: BilingualText,
    pub colspan: usize,
    #[serde(default = "default_span_one")]
    pub rowspan: usize,
    pub is_header: bool,
    pub is_numeric: bool,
    pub is_bold: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TableRow {
    pub cells: Vec<TableCell>,
    pub is_header: bool,
    pub is_group_row: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TableNode {
    pub id: String,
    pub label: String,
    pub caption: Option<BilingualText>,
    pub footnote: Option<BilingualText>,
    pub col_count: usize,
    pub rows: Vec<TableRow>,
    #[serde(default)]
    pub low_confidence: bool,
    pub provenance: Provenance,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FigureNode {
    pub id: String,
    pub label: String,
    pub caption: Option<BilingualText>,
    /// Relative or file path to extracted figure image if present in bundle.
    pub image_path: Option<String>,
    pub provenance: Provenance,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CalloutItem {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subheading: Option<BilingualText>,
    pub text: BilingualText,
    pub is_bullet: bool,
    pub provenance: Provenance,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BodyElement {
    Paragraph {
        id: String,
        text: BilingualText,
        provenance: Provenance,
    },
    Callout {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<BilingualText>,
        items: Vec<CalloutItem>,
        provenance: Provenance,
    },
    Table(TableNode),
    Figure(FigureNode),
    Footnote {
        id: String,
        text: BilingualText,
        provenance: Provenance,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SectionNode {
    pub id: String,
    pub level: u32,
    pub title: BilingualText,
    pub provenance: Provenance,
    pub elements: Vec<BodyElement>,
    pub subsections: Vec<SectionNode>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ReferenceItem {
    pub id: String,
    pub index: usize,
    pub text: String,
    pub provenance: Provenance,
}

/// Complete canonical reconstructed document IR shared by JATS XML, HTML, and Table emitters.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DocumentIr {
    pub schema_version: u32,
    pub meta: ArticleMeta,
    pub abstract_sections: Vec<AbstractSection>,
    pub sections: Vec<SectionNode>,
    pub tables: Vec<TableNode>,
    pub figures: Vec<FigureNode>,
    pub references: Vec<ReferenceItem>,
    pub stats: ReconstructStats,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ReconstructStats {
    pub page_count: u32,
    pub block_count: usize,
    pub model_calibrated_roles: usize,
    pub model_merged_paragraphs: usize,
    pub section_count: usize,
    pub paragraph_count: usize,
    pub table_count: usize,
    pub figure_count: usize,
    pub reference_count: usize,
    pub translated_nodes: usize,
}
