//! Pure-Rust, zero-Python OCR engine upgrade evaluator.
//!
//! Reads the pinned/embedded `ocr-engine.lock.json` (or `<vault>/.paperforge/ocr-engine-manifest.json`),
//! queries `ocr_catalog` in `paperforge.db` with schema-tolerant `PRAGMA table_info`, and falls back
//! to reading `health/ocr_health.json` for veteran rows that predate `HAS_SIGNAL_FINGERPRINT` (bit 52).

mod plan;
use crate::query_ops::{resolve_engine_dir, table_exists};
use plan::State;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

const EMBEDDED_OCR_ENGINE_LOCK: &str =
    include_str!("../../../paperforge/integrations/pfocr/ocr-engine.lock.json");

/// Current shipped `paperforge-ocr-rs` engine version floor (`PI-07b`).
/// Ensures `target_engine_version` stays aligned with the current 0.2.2 engine
/// even if the embedded lock snapshot lags behind a patch release.
const CURRENT_OCR_ENGINE_VERSION: &str = "0.2.2";

pub const HAS_SIGNAL_FINGERPRINT: u64 = 1u64 << 52;
const MAX_HEALTH_JSON_BYTES: u64 = 512 * 1024;
const MAX_CANDIDATES_IN_PLAN: usize = 100;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct UpgradeRule {
    pub id: String,
    pub stage: String,
    pub target_version: u32,
    #[serde(default = "default_cost")]
    pub cost: String,
    #[serde(default = "default_true")]
    pub requires_tier0_truth: bool,
    #[serde(default = "default_predicate_mode")]
    pub predicate_mode: String,
    #[serde(default)]
    pub predicate_bits: Vec<String>,
    #[serde(default)]
    pub summary_zh: String,
    #[serde(default)]
    pub summary_en: String,
}

fn default_cost() -> String {
    "derived_only".to_string()
}

fn default_true() -> bool {
    true
}

fn default_predicate_mode() -> String {
    "any".to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct EngineUpgradeManifest {
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub stage_versions: BTreeMap<String, u32>,
    #[serde(default)]
    pub signal_bits: BTreeMap<String, u32>,
    #[serde(default)]
    pub upgrade_rules: Vec<UpgradeRule>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MatchedUpgradeRule {
    pub id: String,
    pub stage: String,
    pub current_version: u32,
    pub target_version: u32,
    pub cost: String,
    pub summary_zh: String,
    pub summary_en: String,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct OcrAtomCounts {
    pub total: usize,
    pub current: usize,
    pub rebuild_derived_local: usize,
    pub backfill_from_result_json: usize,
    pub re_ocr_needed: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpgradeCandidateItem {
    pub zotero_key: String,
    pub cost: String,
    pub current_engine_version: String,
    pub rule_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RuleUpgradeSummary {
    pub id: String,
    pub stage: String,
    pub target_version: u32,
    pub cost: String,
    pub summary_zh: String,
    pub summary_en: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct OcrUpgradeStateCounts {
    #[serde(flatten)]
    pub other: BTreeMap<State, usize>,
    pub up_to_date: usize,
    pub upgradeable_local: usize,
    pub retry_pending: usize,
    pub quarantined: usize,
    pub needs_re_ocr: usize,
    pub cloud_upgrade_available: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct QuarantinedPaperItem {
    pub zotero_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub error_class: String,
    pub error_code: String,
    pub error_msg: String,
    pub retry_count: u32,
    pub failed_sig: String,
    pub remediation_zh: String,
    pub remediation_en: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct NeedsReOcrItem {
    pub zotero_key: String,
    pub reason_code: String,
}

#[derive(Debug, Serialize, Default)]
pub struct VaultOcrUpgradeReport {
    pub plan_complete: bool,
    pub catalog_refresh_needed: bool,
    pub paper_states: BTreeMap<String, plan::Decision>,
    pub ocr_atoms: OcrAtomCounts,
    pub target_engine_version: String,
    pub target_sig: String,
    pub target_stage_versions: BTreeMap<String, u32>,
    pub evaluated_papers: usize,
    pub upgradeable_count: usize,
    pub derived_only_count: usize,
    pub cloud_ocr_count: usize,
    pub quarantined_count: usize,
    pub needs_re_ocr_count: usize,
    pub retry_pending_count: usize,
    pub state_counts: OcrUpgradeStateCounts,
    pub by_rule: BTreeMap<String, usize>,
    pub rule_summaries: BTreeMap<String, RuleUpgradeSummary>,
    pub derived_only_keys: Vec<String>,
    pub quarantined_items: Vec<QuarantinedPaperItem>,
    pub needs_re_ocr_items: Vec<NeedsReOcrItem>,
    pub candidates: Vec<UpgradeCandidateItem>,
}

pub fn compute_target_upgrade_sig(manifest: &EngineUpgradeManifest) -> String {
    let parts: Vec<String> = manifest
        .stage_versions
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect();
    format!("{}:{}", manifest.version.trim(), parts.join(","))
}

fn remediation_for_error_class(error_class: &str) -> (&'static str, &'static str) {
    match error_class {
        "transient" => (
            "文件或数据库暂时被占用。解除占用后再手动重试。",
            "Close the process holding the file or database, then retry.",
        ),
        "cache_corrupt" => (
            "中间派生缓存损坏，清理 .pfocr-bundle 后可从本地原始块恢复重建。",
            "Derived bundle cache was corrupt; clear quarantine and rebuild from local raw blocks.",
        ),
        "source_missing" => (
            "缺少原始 OCR 真相（blocks.raw / result.json），需重新执行 OCR 解析。",
            "Missing raw OCR source truth (blocks.raw / result.json); re-run OCR parsing.",
        ),
        "user_drift" => (
            "检测到用户手动修改过正文，已保护原文并跳过自动覆盖。",
            "User edits detected on fulltext.md; auto-overwrite skipped to preserve manual edits.",
        ),
        _ => (
            "该文献版式触发结构重建异常，已隔离以免阻塞队列；可展开详情或等引擎新版发布后自动重跑。",
            "Structural rebuild error quarantined to keep queue moving; inspect details or wait for next engine release.",
        ),
    }
}

fn parse_semver_triple(v: &str) -> Option<(u64, u64, u64)> {
    let mut parts = v.trim().trim_start_matches(['v', 'V']).split('.');
    let maj = parts.next()?.parse().ok()?;
    let min = parts.next()?.parse().ok()?;
    let pat = parts
        .next()?
        .split(|c: char| !c.is_ascii_digit())
        .next()?
        .parse()
        .ok()?;
    Some((maj, min, pat))
}

pub fn load_engine_upgrade_manifest(vault: Option<&Path>) -> EngineUpgradeManifest {
    if let Some(v) = vault {
        let override_path = v.join(".paperforge").join("ocr-engine-manifest.json");
        if override_path.is_file() {
            if let Ok(raw) = fs::read_to_string(&override_path) {
                if let Ok(parsed) = serde_json::from_str::<EngineUpgradeManifest>(&raw) {
                    if !parsed.upgrade_rules.is_empty() {
                        return parsed;
                    }
                }
            }
        }
    }
    let mut manifest = serde_json::from_str::<EngineUpgradeManifest>(EMBEDDED_OCR_ENGINE_LOCK)
        .unwrap_or(EngineUpgradeManifest {
            version: CURRENT_OCR_ENGINE_VERSION.to_string(),
            stage_versions: BTreeMap::new(),
            signal_bits: BTreeMap::new(),
            upgrade_rules: Vec::new(),
        });
    if let (Some(cur), Some(floor)) = (
        parse_semver_triple(&manifest.version),
        parse_semver_triple(CURRENT_OCR_ENGINE_VERSION),
    ) {
        if cur < floor {
            manifest.version = CURRENT_OCR_ENGINE_VERSION.to_string();
        }
    }
    manifest
}

fn bit_mask(manifest: &EngineUpgradeManifest, name: &str, default_bit: u32) -> u64 {
    let bit = manifest
        .signal_bits
        .get(name)
        .copied()
        .unwrap_or(default_bit);
    if bit <= 52 {
        1u64 << bit
    } else {
        0
    }
}

fn val_i64(val: &Value, key: &str) -> i64 {
    val.get(key).and_then(|v| v.as_i64()).unwrap_or(0)
}

pub fn derive_signal_flags_from_health_json(
    health: &Value,
    manifest: &EngineUpgradeManifest,
) -> u64 {
    let mut flags = bit_mask(manifest, "HAS_SIGNAL_FINGERPRINT", 52);

    if val_i64(health, "caption_without_media_count") > 0
        || val_i64(health, "media_without_caption_count") > 0
        || val_i64(health, "unresolved_cluster_count") > 0
        || val_i64(health, "figure_legend_completeness_gap_count") > 0
    {
        flags |= bit_mask(manifest, "HAS_UNMATCHED_FIG_LEGEND", 0);
    }
    if val_i64(health, "held_figure_count") > 0 {
        flags |= bit_mask(manifest, "HAS_HELD_FIGURE", 1);
    }

    let table_cap = val_i64(health, "table_caption_count");
    let formal_tbl = val_i64(health, "formal_table_count");
    let table_ast = val_i64(health, "table_asset_count");
    if table_cap > formal_tbl || val_i64(health, "empty_table_count") > 0 {
        flags |= bit_mask(manifest, "HAS_UNMATCHED_TABLE_CAPTION", 2);
    }
    if val_i64(health, "held_table_count") > 0 {
        flags |= bit_mask(manifest, "HAS_HELD_TABLE", 3);
    }
    if val_i64(health, "ambiguous_table_match_count") > 0
        || val_i64(health, "low_confidence_table_match_count") > 0
    {
        flags |= bit_mask(manifest, "HAS_LOW_CONF_TABLE", 4);
    }
    if table_cap >= 2 || table_ast >= 2 {
        flags |= bit_mask(manifest, "HAS_MULTI_TABLE_PAGE", 5);
    }
    if val_i64(health, "figure_legend_completeness_gap_count") > 0
        || val_i64(health, "rendered_text_gap_count") > 0
    {
        flags |= bit_mask(manifest, "HAS_CAPTION_GAP", 7);
    }
    if val_i64(health, "layout_anomaly_count") > 0
        || health
            .get("degraded_mode_active")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    {
        flags |= bit_mask(manifest, "HAS_LAYOUT_ANOMALY", 8);
    }
    if !health
        .get("abstract_found")
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
        || val_i64(health, "abstract_island_count") > 1
    {
        flags |= bit_mask(manifest, "HAS_ABSTRACT_GAP", 9);
    }

    flags
}

fn parse_stage_versions_map(val: Option<&Value>) -> BTreeMap<String, u32> {
    let mut out = BTreeMap::new();
    if let Some(Value::Object(map)) = val {
        for (k, v) in map {
            if let Some(num) = v.as_u64() {
                out.insert(k.clone(), num as u32);
            }
        }
    }
    out
}

fn parse_stage_versions_str(raw: &str) -> BTreeMap<String, u32> {
    if raw.trim().is_empty() || raw.trim() == "{}" {
        return BTreeMap::new();
    }
    serde_json::from_str::<Value>(raw)
        .ok()
        .map(|v| parse_stage_versions_map(Some(&v)))
        .unwrap_or_default()
}

fn read_small_json(path: &Path) -> Option<Value> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_HEALTH_JSON_BYTES {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<Value>(&raw).ok()
}

fn rule_mask(manifest: &EngineUpgradeManifest, rule: &UpgradeRule) -> u64 {
    let mut mask = 0u64;
    for name in &rule.predicate_bits {
        if let Some(&bit) = manifest.signal_bits.get(name) {
            if bit <= 52 {
                mask |= 1u64 << bit;
            }
        }
    }
    mask
}

pub fn match_rules_for_paper(
    manifest: &EngineUpgradeManifest,
    stage_versions: &BTreeMap<String, u32>,
    signal_flags: u64,
    tier0_truth_intact: bool,
) -> Vec<MatchedUpgradeRule> {
    let mut matched = Vec::new();
    for rule in &manifest.upgrade_rules {
        let current_ver = stage_versions.get(&rule.stage).copied().unwrap_or(0);
        if current_ver >= rule.target_version {
            continue;
        }
        if rule.requires_tier0_truth && !tier0_truth_intact {
            continue;
        }
        let mask = rule_mask(manifest, rule);
        let pred_ok = match rule.predicate_mode.as_str() {
            "always" => true,
            "all" => mask != 0 && (signal_flags & mask) == mask,
            _ => (signal_flags & mask) != 0,
        };
        if pred_ok {
            matched.push(MatchedUpgradeRule {
                id: rule.id.clone(),
                stage: rule.stage.clone(),
                current_version: current_ver,
                target_version: rule.target_version,
                cost: rule.cost.clone(),
                summary_zh: rule.summary_zh.clone(),
                summary_en: rule.summary_en.clone(),
            });
        }
    }
    matched
}

fn enrich_from_disk_if_needed(
    ocr_dir: &Path,
    manifest: &EngineUpgradeManifest,
    engine_ver: &mut String,
    stage_versions: &mut BTreeMap<String, u32>,
    signal_flags: &mut u64,
) {
    if (*signal_flags & HAS_SIGNAL_FINGERPRINT) != 0 {
        return;
    }
    if let Some(health) = read_small_json(&ocr_dir.join("health").join("ocr_health.json")) {
        if engine_ver.is_empty() {
            if let Some(ev) = health.get("ocr_engine_version").and_then(|v| v.as_str()) {
                *engine_ver = ev.to_string();
            }
        }
        if stage_versions.is_empty() {
            let parsed = parse_stage_versions_map(health.get("stage_versions"));
            if !parsed.is_empty() {
                *stage_versions = parsed;
            }
        }
        if (*signal_flags & HAS_SIGNAL_FINGERPRINT) == 0 {
            if let Some(sf) = health.get("signal_flags").and_then(|v| v.as_u64()) {
                if (sf & HAS_SIGNAL_FINGERPRINT) != 0 {
                    *signal_flags = sf;
                    return;
                }
            }
            *signal_flags = derive_signal_flags_from_health_json(&health, manifest);
        }
    }
}

fn ocr_catalog_columns(conn: &Connection) -> BTreeSet<String> {
    let mut cols = BTreeSet::new();
    if let Ok(mut stmt) = conn.prepare("PRAGMA table_info(ocr_catalog)") {
        if let Ok(mut rows) = stmt.query([]) {
            while let Ok(Some(row)) = rows.next() {
                if let Ok(name) = row.get::<_, String>(1) {
                    cols.insert(name);
                }
            }
        }
    }
    cols
}

pub fn evaluate_paper_for_board(
    conn: Option<&Connection>,
    key: &str,
    ocr_dir: &Path,
    vault: Option<&Path>,
) -> Value {
    let manifest = load_engine_upgrade_manifest(vault);
    let mut paper = None;
    let ok = conn.is_some_and(|db| {
        plan::read(
            db,
            ocr_dir.parent().unwrap_or(ocr_dir),
            &manifest,
            Some(key),
            |p| paper = Some(p),
        )
        .is_ok()
    });
    let (decision, engine, stages, rules, intact, complete) = if let Some(p) = paper {
        (
            p.decision(&compute_target_upgrade_sig(&manifest)),
            p.engine,
            p.stages,
            p.rules,
            p.intact,
            ok && !p.refresh,
        )
    } else {
        // Standalone legacy preview is informative only; without a catalog
        // snapshot it must not dispatch a job against a live vault.
        let mut engine = String::new();
        let mut stages = BTreeMap::new();
        let mut flags = 0;
        let intact = ocr_dir
            .join("json/result.json")
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() > 0);
        enrich_from_disk_if_needed(ocr_dir, &manifest, &mut engine, &mut stages, &mut flags);
        let rules = match_rules_for_paper(&manifest, &stages, flags, intact);
        let decision = plan::Decision {
            state: State::SourceUnknown,
            action: "review_source",
            reason: "catalog_unavailable",
        };
        (decision, engine, stages, rules, intact, false)
    };
    let lazy = intact
        && manifest
            .stage_versions
            .get("semantics")
            .copied()
            .unwrap_or(0)
            > stages.get("semantics").copied().unwrap_or(0)
        && ((complete
            && matches!(
                decision.state,
                State::Current | State::LocalRebuild | State::QualityWarning
            ))
            || vault.is_none());
    let cost = match decision.state {
        State::LocalRebuild if complete => "derived_only",
        State::NeedsReOcr if complete => "cloud_ocr",
        _ => "none",
    };
    json!({
        "plan_complete": complete, "state":decision.state, "action":decision.action, "reason":decision.reason,
        "available": cost != "none", "lazy_structure_available": lazy, "cost": cost,
        "current_engine_version":engine, "target_engine_version":manifest.version,
        "current_stage_versions":stages, "target_stage_versions":manifest.stage_versions,
        "matched_rules":rules,
    })
}

impl VaultOcrUpgradeReport {
    fn record(&mut self, p: plan::Paper) {
        use State::*;
        let d = p.decision(&self.target_sig);
        self.catalog_refresh_needed |= p.refresh;
        let atoms = &mut self.ocr_atoms;
        if !p.salvage.is_empty()
            && !matches!(
                d.state,
                NoPdf
                    | PdfMissing
                    | SourceUnknown
                    | CatalogRefreshPending
                    | SourceConflict
                    | NeedsOcr
            )
        {
            atoms.total += 1;
            match p.salvage.as_str() {
                "current" => atoms.current += 1,
                "rebuild_derived_local" => atoms.rebuild_derived_local += 1,
                "backfill_from_result_json" => atoms.backfill_from_result_json += 1,
                "re_ocr_needed" => atoms.re_ocr_needed += 1,
                _ => (),
            }
        }
        let counts = &mut self.state_counts;
        let cloud = d.reason == "cloud_upgrade";
        match d.state {
            Current => counts.up_to_date += 1,
            LocalRebuild => {
                counts.upgradeable_local += 1;
                self.derived_only_keys.push(p.key.clone());
            }
            RetryPending => counts.retry_pending += 1,
            Quarantined => {
                counts.quarantined += 1;
                let (zh, en) = remediation_for_error_class(&p.error_class);
                let title = {
                    let t = p.title.trim();
                    if t.is_empty() {
                        None
                    } else {
                        Some(t.to_string())
                    }
                };
                self.quarantined_items.push(QuarantinedPaperItem {
                    zotero_key: p.key.clone(),
                    title,
                    error_class: p.error_class,
                    error_code: p.error_code,
                    error_msg: p.error_msg,
                    retry_count: p.retries,
                    failed_sig: p.failed_sig,
                    remediation_zh: zh.to_owned(),
                    remediation_en: en.to_owned(),
                });
            }
            NeedsReOcr => {
                if cloud {
                    counts.cloud_upgrade_available += 1;
                } else {
                    counts.needs_re_ocr += 1;
                }
                self.needs_re_ocr_items.push(NeedsReOcrItem {
                    zotero_key: p.key.clone(),
                    reason_code: d.reason.into(),
                });
            }
            other => *counts.other.entry(other).or_default() += 1,
        }
        if d.state == LocalRebuild || cloud {
            for r in &p.rules {
                *self.by_rule.entry(r.id.clone()).or_default() += 1;
            }
            if self.candidates.len() < MAX_CANDIDATES_IN_PLAN {
                self.candidates.push(UpgradeCandidateItem {
                    zotero_key: p.key.clone(),
                    cost: if cloud { "cloud_ocr" } else { "derived_only" }.into(),
                    current_engine_version: p.engine,
                    rule_ids: p.rules.into_iter().map(|r| r.id).collect(),
                });
            }
        }
        self.paper_states.insert(p.key, d);
    }
}

pub fn evaluate_vault_ocr_upgrades(
    vault: &Path,
    conn: Option<&Connection>,
    manifest: &EngineUpgradeManifest,
) -> VaultOcrUpgradeReport {
    let empty = || VaultOcrUpgradeReport {
        target_engine_version: manifest.version.clone(),
        target_sig: compute_target_upgrade_sig(manifest),
        target_stage_versions: manifest.stage_versions.clone(),
        ..Default::default()
    };
    let mut report = empty();
    let Some(db) = conn else { return report };
    let root = resolve_engine_dir(vault).join("ocr");
    if plan::read(db, &root, manifest, None, |p| report.record(p)).is_err() {
        return empty();
    }
    report.evaluated_papers = report.paper_states.len();
    report.plan_complete = !report.catalog_refresh_needed;
    if !report.plan_complete {
        report.derived_only_keys.clear();
        report.needs_re_ocr_items.clear();
        report.candidates.clear();
        report.by_rule.clear();
    } else {
        report.cloud_ocr_count = report.state_counts.cloud_upgrade_available;
    }
    report.derived_only_keys.sort_unstable();
    report
        .needs_re_ocr_items
        .sort_unstable_by(|a, b| a.zotero_key.cmp(&b.zotero_key));
    report
        .quarantined_items
        .sort_unstable_by(|a, b| a.zotero_key.cmp(&b.zotero_key));
    if report.quarantined_items.iter().any(|it| it.title.is_none()) {
        populate_quarantined_titles(vault, conn, &mut report.quarantined_items);
    }
    report.derived_only_count = report.derived_only_keys.len();
    report.needs_re_ocr_count = report.needs_re_ocr_items.len();
    report.quarantined_count = report.quarantined_items.len();
    report.retry_pending_count = report.state_counts.retry_pending;
    report.upgradeable_count = report.derived_only_count + report.cloud_ocr_count;
    let by_rule = &report.by_rule;
    let mut rule_summaries: BTreeMap<String, RuleUpgradeSummary> = BTreeMap::new();
    for rule in &manifest.upgrade_rules {
        let count = by_rule.get(&rule.id).copied().unwrap_or(0);
        if count > 0 {
            rule_summaries.insert(
                rule.id.clone(),
                RuleUpgradeSummary {
                    id: rule.id.clone(),
                    stage: rule.stage.clone(),
                    target_version: rule.target_version,
                    cost: rule.cost.clone(),
                    summary_zh: rule.summary_zh.clone(),
                    summary_en: rule.summary_en.clone(),
                    count,
                },
            );
        }
    }

    report.rule_summaries = rule_summaries;
    report
}

fn extract_frontmatter_title(note_text: &str) -> Option<String> {
    let mut lines = note_text.lines();
    let first = lines.next()?.trim_start_matches('\u{feff}').trim();
    if first != "---" {
        return None;
    }
    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" || trimmed == "..." {
            break;
        }
        if let Some(rest) = trimmed.strip_prefix("title:") {
            let val = rest.trim();
            if val.is_empty() || val == "null" || val == "~" {
                return None;
            }
            let unquoted = if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
                || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
            {
                &val[1..val.len() - 1]
            } else {
                val
            };
            let cleaned = unquoted.trim();
            if !cleaned.is_empty() {
                return Some(cleaned.to_string());
            }
        }
    }
    None
}

fn read_note_title_from_dir(dir: &Path) -> Option<String> {
    let rd = fs::read_dir(dir).ok()?;
    for ent in rd.flatten() {
        let p = ent.path();
        if !p.is_file() {
            continue;
        }
        let name = ent.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".md")
            || matches!(name.as_str(), "fulltext.md" | "deep-reading.md" | "discussion.md")
        {
            continue;
        }
        if let Ok(text) = fs::read_to_string(&p) {
            if let Some(t) = extract_frontmatter_title(&text) {
                return Some(t);
            }
        }
    }
    None
}

fn populate_quarantined_titles(
    vault: &Path,
    conn: Option<&Connection>,
    items: &mut [QuarantinedPaperItem],
) {
    let eng = resolve_engine_dir(vault);
    let mut index_titles: BTreeMap<String, String> = BTreeMap::new();
    let mut index_notes: BTreeMap<String, String> = BTreeMap::new();

    // 1. Try formal-library.json
    let formal_idx = eng.join("indexes").join("formal-library.json");
    if let Ok(raw) = fs::read_to_string(&formal_idx) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            let arr = val
                .get("items")
                .and_then(|v| v.as_array())
                .or_else(|| val.as_array());
            if let Some(entries) = arr {
                for entry in entries {
                    let Some(k) = entry.get("zotero_key").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    if let Some(t) = entry
                        .get("title")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        index_titles.insert(k.to_string(), t.to_string());
                    }
                    if let Some(np) = entry
                        .get("main_note_path")
                        .or_else(|| entry.get("note_path"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        index_notes.insert(k.to_string(), np.to_string());
                    }
                }
            }
        }
    }

    // 2. Fill from formal-library.json titles or note frontmatter
    for item in items.iter_mut() {
        if item.title.is_some() {
            continue;
        }
        if let Some(t) = index_titles.get(&item.zotero_key) {
            item.title = Some(t.clone());
            continue;
        }
        if let Some(note_rel) = index_notes.get(&item.zotero_key) {
            let note_abs = vault.join(note_rel);
            if let Ok(text) = fs::read_to_string(&note_abs) {
                if let Some(t) = extract_frontmatter_title(&text) {
                    item.title = Some(t);
                    continue;
                }
            }
        }
        // 3. Fallback: workspace_registry -> workspace note frontmatter
        if let Some(db) = conn {
            if table_exists(db, "workspace_registry") {
                if let Ok(ws_rel) = db.query_row(
                    "SELECT COALESCE(workspace_relpath, '') FROM workspace_registry WHERE zotero_key = ?1 LIMIT 1",
                    [item.zotero_key.as_str()],
                    |r| r.get::<_, String>(0),
                ) {
                    let ws_rel = ws_rel.trim();
                    if !ws_rel.is_empty() {
                        if let Some(t) = read_note_title_from_dir(&vault.join(ws_rel)) {
                            item.title = Some(t);
                            continue;
                        }
                    }
                }
            }
        }
    }
}

pub fn handle_ocr_upgrades_native(vault: &Path, key: Option<&str>) -> Value {
    let root = resolve_engine_dir(vault);
    let db_path = root.join("indexes/paperforge.db");
    let conn_opt = crate::query_ops::open_readonly_db(&db_path);
    if let Some(k) = key.map(str::trim).filter(|s| !s.is_empty()) {
        if k.contains(['/', '\\', ':']) || matches!(k, "." | "..") {
            return json!({"scope":"paper","plan_complete":false,"error":"invalid_key"});
        }
        let ocr_dir = root.join("ocr").join(k);
        return json!({
            "native_rust": true,
            "scope": "paper",
            "zotero_key": k,
            "ocr_upgrade": evaluate_paper_for_board(conn_opt.as_ref(), k, &ocr_dir, Some(vault)),
        });
    }
    let manifest = load_engine_upgrade_manifest(Some(vault));
    let report = evaluate_vault_ocr_upgrades(vault, conn_opt.as_ref(), &manifest);
    let mut val = serde_json::to_value(report).unwrap_or_else(|_| json!({}));
    if let Value::Object(ref mut map) = val {
        map.insert("native_rust".to_string(), json!(true));
        map.insert("scope".to_string(), json!("vault"));
    }
    val
}

pub fn clear_ocr_upgrade_quarantine_native(vault: &Path, keys: Option<&[String]>) -> Value {
    let db_path = resolve_engine_dir(vault).join("indexes/paperforge.db");
    let lock_path = std::path::PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
    let Ok(_guard) = crate::platform::acquire_advisory_lock(&lock_path, 5000) else {
        return json!({ "native_rust": true, "cleared": 0, "error": "lock_timeout" });
    };
    let Ok(conn) =
        Connection::open_with_flags(&db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
    else {
        return json!({ "native_rust": true, "cleared": 0 });
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(5000));
    if !table_exists(&conn, "ocr_catalog") {
        return json!({ "native_rust": true, "cleared": 0 });
    }
    let cols = ocr_catalog_columns(&conn);
    if !cols.contains("upgrade_error_class") || !cols.contains("upgrade_failed_sig") {
        return json!({ "native_rust": true, "cleared": 0 });
    }
    let mut cleared = 0usize;
    let mut changed_keys: Vec<String> = Vec::new();
    if let Some(target_keys) = keys {
        for k in target_keys {
            if let Ok(n) = conn.execute(
                "UPDATE ocr_catalog SET upgrade_error_class='', upgrade_error_code='', upgrade_error_msg='', upgrade_failed_sig='', upgrade_retry_count=0 WHERE zotero_key = ?1 AND (upgrade_error_class <> '' OR upgrade_failed_sig <> '')",
                [k.as_str()],
            ) {
                if n > 0 {
                    cleared += n;
                    changed_keys.push(k.clone());
                }
            }
        }
    } else {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT zotero_key FROM ocr_catalog WHERE upgrade_error_class <> '' OR upgrade_failed_sig <> ''",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                changed_keys.extend(rows.flatten());
            }
        }
        if let Ok(n) = conn.execute(
            "UPDATE ocr_catalog SET upgrade_error_class='', upgrade_error_code='', upgrade_error_msg='', upgrade_failed_sig='', upgrade_retry_count=0 WHERE upgrade_error_class <> '' OR upgrade_failed_sig <> ''",
            [],
        ) {
            cleared = n;
        }
    }
    drop(conn);
    drop(_guard);
    if cleared > 0 {
        let changed_refs: Vec<&str> = changed_keys.iter().map(String::as_str).collect();
        let _ = crate::mcp::bump_vault_state_seq(
            vault,
            "ocr.upgrade_clear_quarantine",
            &changed_refs,
        );
    }
    json!({ "native_rust": true, "cleared": cleared })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_manifest() -> EngineUpgradeManifest {
        load_engine_upgrade_manifest(None)
    }

    #[test]
    fn matches_table_and_figure_defects() {
        let m = test_manifest();
        // D3QUAEJW-like: unmatched table caption + multi-table page
        let d3_flags = derive_signal_flags_from_health_json(
            &json!({
                "table_caption_count": 2,
                "formal_table_count": 1,
                "table_asset_count": 1,
                "media_without_caption_count": 1,
            }),
            &m,
        );
        let d3_matched = match_rules_for_paper(&m, &BTreeMap::new(), d3_flags, true);
        let d3_ids: Vec<&str> = d3_matched.iter().map(|r| r.id.as_str()).collect();
        assert!(d3_ids.contains(&"table_assoc_v2_page_aware_family"));
        assert!(d3_ids.contains(&"figure_assoc_v2_roman_numeral"));
    }

    #[test]
    fn actions_follow_evidence_not_directory_count_or_display_limit() {
        use rusqlite::params;
        use sha2::{Digest, Sha256};
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE papers(zotero_key TEXT PRIMARY KEY, has_pdf INTEGER, pdf_path TEXT);
            CREATE TABLE ocr_catalog(zotero_key TEXT PRIMARY KEY, salvage_action TEXT, tier0_truth_intact INTEGER,
              ocr_status TEXT, plan_facts_json TEXT, upgrade_error_class TEXT, upgrade_failed_sig TEXT);
            INSERT INTO papers VALUES ('NO',0,''),('NEW',1,'pdf'),('STALE',1,'pdf');
            INSERT INTO ocr_catalog VALUES('ORPHAN','re_ocr_needed',0,'done','','',''),('STALE','current',1,'done','','','');").unwrap();
        let m = test_manifest();
        let sig = compute_target_upgrade_sig(&m);
        let root = Path::new(".");
        let snapshot = || evaluate_vault_ocr_upgrades(root, Some(&db), &m);
        let incomplete = snapshot();
        assert!(incomplete.catalog_refresh_needed && !incomplete.plan_complete);
        assert_eq!(incomplete.paper_states["NEW"].state, State::NeedsOcr);
        assert_eq!(
            incomplete.paper_states["STALE"].state,
            State::CatalogRefreshPending
        );
        db.execute("DELETE FROM papers WHERE zotero_key='STALE'", [])
            .unwrap();
        db.execute("DELETE FROM ocr_catalog WHERE zotero_key='STALE'", [])
            .unwrap();
        let hash = format!("{:x}", Sha256::digest(b"pdf"));
        let add = |key: &str, status: &str, intact: bool, mut facts: Value, error: &str| {
            db.execute("INSERT OR IGNORE INTO papers VALUES(?1,1,'pdf')", [key])
                .unwrap();
            facts["locator_hash"] = json!(hash);
            db.execute(
                "INSERT INTO ocr_catalog VALUES(?1,?2,?3,?4,?5,?6,?7)",
                params![
                    key,
                    if intact { "current" } else { "re_ocr_needed" },
                    intact,
                    status,
                    facts.to_string(),
                    error,
                    sig
                ],
            )
            .unwrap();
        };
        add("NEW", "", false, json!({}), "");
        add(
            "LOST",
            "done",
            false,
            json!({"source_issue":"pdf_missing"}),
            "",
        );
        add(
            "WRONG",
            "done_incomplete",
            true,
            json!({"source_issue":"source_conflict"}),
            "",
        );
        add(
            "UNKNOWN",
            "done",
            true,
            json!({"source_issue":"source_unknown"}),
            "",
        );
        add(
            "AWAIT",
            "queued",
            false,
            json!({"submission":"submitting"}),
            "",
        );
        add("RUN", "running", false, json!({"has_job":true}), "");
        add(
            "GET",
            "queued",
            false,
            json!({"has_job":true,"error_stage":"result"}),
            "",
        );
        add("BAD", "done", true, json!({}), "permanent");
        add("DISK", "done_incomplete", true, json!({}), "blocked");
        add("WARN", "done", true, json!({"quality":"yellow"}), "");
        add("RED", "done", true, json!({"quality":"red"}), "");
        add(
            "CHECKED",
            "done",
            true,
            json!({"quality":"red","quality_checked":true}),
            "",
        );
        add("RATE", "pending", false, json!({"rate_limited":true}), "");
        add(
            "FETCH",
            "queued",
            false,
            json!({"has_job":true,"error_stage":"result"}),
            "",
        );
        add("FIX", "done_incomplete", true, json!({}), "");
        for i in 0..105 {
            add(&format!("REDO{i}"), "done", false, json!({}), "");
        }
        let plan = snapshot();
        assert!(plan.plan_complete);
        assert_eq!(plan.evaluated_papers, 121);
        assert_eq!(plan.derived_only_keys, ["FIX", "RED"]);
        assert_eq!(plan.needs_re_ocr_items.len(), 105);
        assert!(plan
            .needs_re_ocr_items
            .iter()
            .all(|x| x.zotero_key.starts_with("REDO")));
        let v = serde_json::to_value(&plan).unwrap();
        assert_eq!(v["state_counts"]["no_pdf"], 1);
        for (k, s) in [
            ("NO", "no_pdf"),
            ("LOST", "pdf_missing"),
            ("NEW", "needs_ocr"),
            ("WRONG", "source_conflict"),
            ("UNKNOWN", "source_unknown"),
            ("GET", "download_pending"),
            ("RUN", "running"),
            ("AWAIT", "unconfirmed"),
            ("BAD", "quarantined"),
            ("DISK", "blocked"),
            ("WARN", "quality_warning"),
            ("RED", "local_rebuild"),
            ("CHECKED", "quality_warning"),
            ("RATE", "retry_pending"),
            ("FETCH", "download_pending"),
            ("FIX", "local_rebuild"),
        ] {
            assert_eq!(v["paper_states"][k]["state"], s);
            let one = evaluate_paper_for_board(Some(&db), k, &root.join(k), None);
            assert_eq!(one["state"], s);
            assert_eq!(one["action"], v["paper_states"][k]["action"]);
        }
        db.execute(
            "UPDATE papers SET pdf_path='other' WHERE zotero_key='WARN'",
            [],
        )
        .unwrap();
        let stale = snapshot();
        assert!(
            !stale.plan_complete
                && stale.derived_only_keys.is_empty()
                && stale.needs_re_ocr_items.is_empty()
        );
        db.execute(
            "UPDATE ocr_catalog SET plan_facts_json='{' WHERE zotero_key='REDO99'",
            [],
        )
        .unwrap();
        let broken = snapshot();
        assert!(
            !broken.plan_complete
                && broken.paper_states.is_empty()
                && broken.derived_only_keys.is_empty()
        );
    }

    #[test]
    fn clean_paper_has_zero_false_positives() {
        let m = test_manifest();
        let flags = derive_signal_flags_from_health_json(
            &json!({
                "abstract_found": true,
                "abstract_island_count": 1,
                "table_caption_count": 1,
                "formal_table_count": 1,
                "table_asset_count": 1,
                "caption_without_media_count": 0,
                "media_without_caption_count": 0,
                "held_figure_count": 0,
                "held_table_count": 0,
                "layout_anomaly_count": 0,
            }),
            &m,
        );
        assert_eq!(flags, HAS_SIGNAL_FINGERPRINT);
        let matched = match_rules_for_paper(&m, &BTreeMap::new(), flags, true);
        assert!(matched.is_empty());
    }

    #[test]
    fn strict_idempotency_after_stage_upgrade() {
        let m = test_manifest();
        // Even with HAS_MULTI_TABLE_PAGE set, once table_assoc == 2 it MUST NOT re-flag!
        let flags = derive_signal_flags_from_health_json(
            &json!({
                "table_caption_count": 2,
                "formal_table_count": 2,
                "table_asset_count": 2,
            }),
            &m,
        );
        let mut stages = BTreeMap::new();
        stages.insert("table_assoc".to_string(), 2);
        stages.insert("figure_assoc".to_string(), 2);
        let matched = match_rules_for_paper(&m, &stages, flags, true);
        assert!(matched.is_empty());
    }

    #[test]
    fn unrelated_stage_bump_does_not_trigger() {
        let mut m = test_manifest();
        m.upgrade_rules.push(UpgradeRule {
            id: "render_v2_only".to_string(),
            stage: "render".to_string(),
            target_version: 2,
            cost: "derived_only".to_string(),
            requires_tier0_truth: true,
            predicate_mode: "any".to_string(),
            predicate_bits: vec!["HAS_ABSTRACT_GAP".to_string()],
            summary_zh: String::new(),
            summary_en: String::new(),
        });
        let flags = HAS_SIGNAL_FINGERPRINT; // no defect bits set
        let matched = match_rules_for_paper(&m, &BTreeMap::new(), flags, true);
        assert!(matched.is_empty());
    }

    #[test]
    fn tier0_missing_blocks_derived_only_rule() {
        let m = test_manifest();
        let flags = derive_signal_flags_from_health_json(
            &json!({"table_caption_count": 2, "formal_table_count": 1}),
            &m,
        );
        let matched = match_rules_for_paper(&m, &BTreeMap::new(), flags, false);
        assert!(matched.is_empty());
    }

    #[test]
    fn veteran_db_without_new_columns_falls_back_to_ocr_health_json() {
        let tmp = std::env::temp_dir().join(format!("pf-rust-ocr-eval-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let health_dir = tmp
            .join(".paperforge")
            .join("ocr")
            .join("VET1")
            .join("health");
        let json_dir = tmp
            .join(".paperforge")
            .join("ocr")
            .join("VET1")
            .join("json");
        fs::create_dir_all(&health_dir).unwrap();
        fs::create_dir_all(&json_dir).unwrap();
        fs::write(json_dir.join("result.json"), r#"{"pages":[{}]}"#).unwrap();
        fs::write(
            health_dir.join("ocr_health.json"),
            r#"{"table_caption_count": 2, "formal_table_count": 1, "table_asset_count": 1}"#,
        )
        .unwrap();

        let conn = Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE ocr_catalog (zotero_key TEXT PRIMARY KEY, salvage_action TEXT, tier0_truth_intact INTEGER);",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO ocr_catalog (zotero_key, salvage_action, tier0_truth_intact) VALUES ('VET1', 'current', 1);",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO ocr_catalog (zotero_key, salvage_action, tier0_truth_intact) VALUES ('VET2', 're_ocr_needed', 0);",
            [],
        )
        .unwrap();

        let m = test_manifest();
        let report = evaluate_vault_ocr_upgrades(&tmp, Some(&conn), &m);
        assert_eq!(report.evaluated_papers, 2);
        assert_eq!(report.ocr_atoms.total, 1); // No source evidence for VET2.
        assert_eq!(report.ocr_atoms.current, 1);
        assert_eq!(report.upgradeable_count, 1);
        assert_eq!(report.derived_only_count, 1);
        assert_eq!(report.candidates.len(), 1);
        assert_eq!(report.candidates[0].zotero_key, "VET1");
        assert_eq!(report.derived_only_keys, vec!["VET1".to_string()]);
        assert_eq!(report.needs_re_ocr_count, 0);
        assert_eq!(report.paper_states["VET2"].state, State::SourceUnknown);
        assert!(report
            .rule_summaries
            .contains_key("table_assoc_v2_page_aware_family"));

        // Verify handle_ocr_upgrades_native works in both vault and paper scopes
        let vault_val = handle_ocr_upgrades_native(&tmp, None);
        assert_eq!(vault_val["native_rust"], true);
        assert_eq!(vault_val["scope"], "vault");

        let paper_val = handle_ocr_upgrades_native(&tmp, Some("VET1"));
        assert_eq!(paper_val["native_rust"], true);
        assert_eq!(paper_val["scope"], "paper");
        assert_eq!(paper_val["ocr_upgrade"]["plan_complete"], false);
        assert_eq!(paper_val["ocr_upgrade"]["available"], false);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn fingerprinted_legacy_row_with_empty_stage_versions_skips_disk() {
        let tmp = std::env::temp_dir().join(format!("pf-rust-ocr-fast-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let health_dir = tmp
            .join(".paperforge")
            .join("ocr")
            .join("FAST1")
            .join("health");
        fs::create_dir_all(&health_dir).unwrap();
        // Disk file has defects, but SQLite row has clean HAS_SIGNAL_FINGERPRINT only -> disk must NOT be read
        fs::write(
            health_dir.join("ocr_health.json"),
            r#"{"table_caption_count": 3, "formal_table_count": 1}"#,
        )
        .unwrap();

        let conn = Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE ocr_catalog (zotero_key TEXT PRIMARY KEY, salvage_action TEXT, tier0_truth_intact INTEGER, ocr_engine_version TEXT, stage_versions_json TEXT, signal_flags INTEGER);",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO ocr_catalog (zotero_key, salvage_action, tier0_truth_intact, ocr_engine_version, stage_versions_json, signal_flags) VALUES (?1, 'current', 1, '', '{}', ?2);",
            rusqlite::params!["FAST1", HAS_SIGNAL_FINGERPRINT as i64],
        )
        .unwrap();

        let m = test_manifest();
        let report = evaluate_vault_ocr_upgrades(&tmp, Some(&conn), &m);
        assert_eq!(report.evaluated_papers, 1);
        assert_eq!(report.upgradeable_count, 0);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn quarantine_excludes_paper_at_same_sig_and_clears_on_bump_or_reset() {
        let tmp =
            std::env::temp_dir().join(format!("pf-rust-ocr-quarantine-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let db_dir = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&db_dir).unwrap();
        let conn = Connection::open(db_dir.join("paperforge.db")).unwrap();
        conn.execute(
            "CREATE TABLE ocr_catalog (zotero_key TEXT PRIMARY KEY, salvage_action TEXT, tier0_truth_intact INTEGER, ocr_engine_version TEXT, stage_versions_json TEXT, signal_flags INTEGER, upgrade_error_class TEXT, upgrade_error_code TEXT, upgrade_error_msg TEXT, upgrade_failed_sig TEXT, upgrade_retry_count INTEGER);",
            [],
        )
        .unwrap();
        let m = test_manifest();
        let sig = compute_target_upgrade_sig(&m);
        let flags = derive_signal_flags_from_health_json(
            &json!({"table_caption_count": 2, "formal_table_count": 1}),
            &m,
        );
        conn.execute(
            "INSERT INTO ocr_catalog VALUES ('Q1', 'current', 1, '', '{}', ?1, 'permanent', 'layout_err', 'bad bbox', ?2, 1);",
            rusqlite::params![flags as i64, sig],
        )
        .unwrap();

        let rep = evaluate_vault_ocr_upgrades(&tmp, Some(&conn), &m);
        assert_eq!(rep.quarantined_count, 1);
        assert_eq!(rep.derived_only_count, 0);
        assert!(rep.derived_only_keys.is_empty());
        assert_eq!(rep.quarantined_items[0].zotero_key, "Q1");

        // Engine version bump automatically expires old quarantine
        let mut bumped = m.clone();
        bumped.version = "0.1.3".to_string();
        let rep_bumped = evaluate_vault_ocr_upgrades(&tmp, Some(&conn), &bumped);
        assert_eq!(rep_bumped.quarantined_count, 0);
        assert_eq!(rep_bumped.derived_only_keys, vec!["Q1".to_string()]);
        drop(conn);

        // Manual quarantine clear restores paper immediately at current version
        let clr = clear_ocr_upgrade_quarantine_native(&tmp, Some(&["Q1".to_string()]));
        assert_eq!(clr["cleared"], 1);
        let conn2 = Connection::open(db_dir.join("paperforge.db")).unwrap();
        let rep_cleared = evaluate_vault_ocr_upgrades(&tmp, Some(&conn2), &m);
        assert_eq!(rep_cleared.quarantined_count, 0);
        assert_eq!(rep_cleared.derived_only_keys, vec!["Q1".to_string()]);
        drop(conn2);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn lazy_structure_available_tracks_semantics_stage_without_triggering_vault_upgrade() {
        let tmp = std::env::temp_dir().join(format!(
            "pf_test_lazy_sem_{}_{}",
            std::process::id(),
            crate::platform::now_unix_secs() as u64
        ));
        let ocr_dir = tmp.join(".paperforge").join("ocr").join("L1");
        fs::create_dir_all(ocr_dir.join("json")).unwrap();
        fs::create_dir_all(ocr_dir.join("health")).unwrap();
        fs::write(ocr_dir.join("json").join("result.json"), b"{}").unwrap();
        fs::write(
            ocr_dir.join("health").join("ocr_health.json"),
            br#"{"ocr_engine_version":"0.1.1","stage_versions":{"raw_ingest":1,"semantics":1,"figure_assoc":2,"table_assoc":2,"render":1},"signal_flags":0}"#,
        )
        .unwrap();

        let board_eval = evaluate_paper_for_board(None, "L1", &ocr_dir, None);
        assert_eq!(board_eval["available"], false);
        assert_eq!(board_eval["lazy_structure_available"], true);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn missing_plan_facts_column_reports_catalog_refresh_pending_not_source_unknown() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, has_pdf INTEGER, pdf_path TEXT);
             CREATE TABLE ocr_catalog (zotero_key TEXT PRIMARY KEY, salvage_action TEXT, tier0_truth_intact INTEGER, ocr_status TEXT);
             INSERT INTO papers VALUES ('P1', 1, 'a.pdf'), ('P2', 1, 'b.pdf'), ('NOPDF', 0, '');
             INSERT INTO ocr_catalog VALUES ('P1', 'current', 1, 'done'), ('P2', 'current', 1, 'done');",
        )
        .unwrap();
        let m = test_manifest();
        let report = evaluate_vault_ocr_upgrades(Path::new("."), Some(&db), &m);
        assert!(report.catalog_refresh_needed);
        assert!(!report.plan_complete);
        assert_eq!(report.paper_states["P1"].state, State::CatalogRefreshPending);
        assert_eq!(report.paper_states["P2"].state, State::CatalogRefreshPending);
        assert_eq!(report.paper_states["NOPDF"].state, State::NoPdf);
        assert_eq!(
            report.state_counts.other.get(&State::CatalogRefreshPending).copied().unwrap_or(0),
            2
        );
        assert_eq!(
            report.state_counts.other.get(&State::SourceUnknown).copied().unwrap_or(0),
            0
        );
    }

    #[test]
    fn quarantined_paper_item_populates_title_from_db_formal_library_and_frontmatter() {
        use sha2::{Digest, Sha256};
        let tmp = std::env::temp_dir().join(format!(
            "pf_test_quarantine_titles_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        let idx_dir = tmp.join(".paperforge").join("indexes");
        let ws_dir = tmp.join("Resources").join("Literature").join("Bio").join("Q_FM");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&ws_dir).unwrap();

        fs::write(
            idx_dir.join("formal-library.json"),
            json!({
                "items": [
                    { "zotero_key": "Q_IDX", "title": "Title From Formal Index" },
                    { "zotero_key": "Q_FM", "title": "", "main_note_path": "Resources/Literature/Bio/Q_FM/Q_FM.md" }
                ]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            ws_dir.join("Q_FM.md"),
            "---\nzotero_key: Q_FM\ntitle: \"Title From Frontmatter\"\n---\nBody\n",
        )
        .unwrap();

        let db = Connection::open_in_memory().unwrap();
        let m = test_manifest();
        let sig = compute_target_upgrade_sig(&m);
        let hash = format!("{:x}", Sha256::digest(b"p.pdf"));
        let facts = json!({"locator_hash": hash}).to_string();
        db.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT, has_pdf INTEGER, pdf_path TEXT);
             CREATE TABLE ocr_catalog (
                zotero_key TEXT PRIMARY KEY, salvage_action TEXT, tier0_truth_intact INTEGER,
                ocr_status TEXT, plan_facts_json TEXT, upgrade_error_class TEXT,
                upgrade_error_code TEXT, upgrade_error_msg TEXT, upgrade_failed_sig TEXT,
                upgrade_retry_count INTEGER
             );",
        )
        .unwrap();
        for (k, title) in [("Q_DB", "Title From SQLite"), ("Q_IDX", ""), ("Q_FM", "")] {
            db.execute(
                "INSERT INTO papers VALUES (?1, ?2, 1, 'p.pdf')",
                rusqlite::params![k, title],
            )
            .unwrap();
            db.execute(
                "INSERT INTO ocr_catalog VALUES (?1, 'rebuild_derived_local', 1, 'done', ?2, 'cache_corrupt', 'ERR', 'boom', ?3, 3)",
                rusqlite::params![k, facts, sig],
            )
            .unwrap();
        }

        let report = evaluate_vault_ocr_upgrades(&tmp, Some(&db), &m);
        assert_eq!(report.quarantined_items.len(), 3);
        let by_key: BTreeMap<String, Option<String>> = report
            .quarantined_items
            .iter()
            .map(|it| (it.zotero_key.clone(), it.title.clone()))
            .collect();
        assert_eq!(by_key["Q_DB"].as_deref(), Some("Title From SQLite"));
        assert_eq!(by_key["Q_IDX"].as_deref(), Some("Title From Formal Index"));
        assert_eq!(by_key["Q_FM"].as_deref(), Some("Title From Frontmatter"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn un_ocrd_pdfs_report_needs_ocr_not_catalog_refresh_pending_and_target_version_is_0_2_2() {
        let manifest = load_engine_upgrade_manifest(None);
        assert_eq!(manifest.version, "0.2.2");

        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, has_pdf INTEGER, pdf_path TEXT, ocr_status TEXT);
             CREATE TABLE ocr_catalog (zotero_key TEXT PRIMARY KEY, salvage_action TEXT, tier0_truth_intact INTEGER, ocr_status TEXT, plan_facts_json TEXT);
             INSERT INTO papers VALUES
               ('UNOCR1', 1, 'a.pdf', 'pending'),
               ('UNOCR2', 1, 'b.pdf', ''),
               ('NOPDF1', 0, '', 'pending');",
        )
        .unwrap();

        let report = evaluate_vault_ocr_upgrades(Path::new("."), Some(&db), &manifest);
        assert_eq!(report.target_engine_version, "0.2.2");
        assert!(!report.catalog_refresh_needed);
        assert!(report.plan_complete);
        assert_eq!(report.paper_states["UNOCR1"].state, State::NeedsOcr);
        assert_eq!(report.paper_states["UNOCR2"].state, State::NeedsOcr);
        assert_eq!(report.paper_states["NOPDF1"].state, State::NoPdf);
        assert_eq!(
            report
                .state_counts
                .other
                .get(&State::CatalogRefreshPending)
                .copied()
                .unwrap_or(0),
            0
        );
    }

    #[test]
    fn clear_ocr_upgrade_quarantine_acquires_lock_and_bumps_vault_state_seq() {
        let tmp = std::env::temp_dir().join(format!("pf-clear-quar-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let idx = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();
        let db_path = idx.join("paperforge.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE ocr_catalog (
                    zotero_key TEXT PRIMARY KEY,
                    upgrade_error_class TEXT DEFAULT '',
                    upgrade_error_code TEXT DEFAULT '',
                    upgrade_error_msg TEXT DEFAULT '',
                    upgrade_failed_sig TEXT DEFAULT '',
                    upgrade_retry_count INTEGER DEFAULT 0
                );
                INSERT INTO ocr_catalog VALUES ('Q1', 'fatal', 'ERR', 'bad pdf', 'sig1', 3);",
            )
            .unwrap();
        }
        let res = clear_ocr_upgrade_quarantine_native(&tmp, Some(&["Q1".to_string()]));
        assert_eq!(res["cleared"], 1);
        let state_seq_path = tmp.join(".paperforge").join("indexes").join(".state-seq.json");
        assert!(
            state_seq_path.is_file(),
            "clearing quarantine must bump .state-seq.json"
        );
        let raw = fs::read_to_string(&state_seq_path).unwrap();
        assert!(raw.contains("ocr.upgrade_clear_quarantine"), "{raw}");
        let _ = fs::remove_dir_all(&tmp);
    }
}
