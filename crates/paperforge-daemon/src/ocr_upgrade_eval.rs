//! Pure-Rust, zero-Python OCR engine upgrade evaluator.
//!
//! Reads the pinned/embedded `ocr-engine.lock.json` (or `<vault>/.paperforge/ocr-engine-manifest.json`),
//! queries `ocr_catalog` in `paperforge.db` with schema-tolerant `PRAGMA table_info`, and falls back
//! to reading `health/ocr_health.json` for veteran rows that predate `HAS_SIGNAL_FINGERPRINT` (bit 52).

use crate::query_ops::table_exists;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

const EMBEDDED_OCR_ENGINE_LOCK: &str =
    include_str!("../../../paperforge/integrations/pfocr/ocr-engine.lock.json");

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

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Clone, Serialize)]
pub struct OcrUpgradeStateCounts {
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

#[derive(Debug, Clone, Serialize)]
pub struct VaultOcrUpgradeReport {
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
            "文件或数据库短暂占用，将在下次扫描自动重试，也可手动点击重试。",
            "Temporary file/DB lock contention; will retry automatically or on manual retry.",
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
    serde_json::from_str::<EngineUpgradeManifest>(EMBEDDED_OCR_ENGINE_LOCK).unwrap_or(
        EngineUpgradeManifest {
            version: "0.1.2".to_string(),
            stage_versions: BTreeMap::new(),
            signal_bits: BTreeMap::new(),
            upgrade_rules: Vec::new(),
        },
    )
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
    let mut tier0_intact = ocr_dir
        .join("json")
        .join("result.json")
        .metadata()
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    let mut engine_ver = String::new();
    let mut stage_versions = BTreeMap::new();
    let mut signal_flags: u64 = 0;

    if let Some(c) = conn {
        if table_exists(c, "ocr_catalog") {
            let cols = ocr_catalog_columns(c);
            let has_v3_cols = cols.contains("ocr_engine_version")
                && cols.contains("stage_versions_json")
                && cols.contains("signal_flags");
            if has_v3_cols {
                if let Ok(mut st) = c.prepare(
                    "SELECT COALESCE(tier0_truth_intact, 0), COALESCE(ocr_engine_version, ''), COALESCE(stage_versions_json, '{}'), COALESCE(signal_flags, 0) FROM ocr_catalog WHERE zotero_key = ?1",
                ) {
                    if let Ok(row) = st.query_row([key], |r| {
                        Ok((
                            r.get::<_, i64>(0).unwrap_or(0) != 0,
                            r.get::<_, String>(1).unwrap_or_default(),
                            r.get::<_, String>(2).unwrap_or_default(),
                            r.get::<_, i64>(3).unwrap_or(0).max(0) as u64,
                        ))
                    }) {
                        tier0_intact = row.0;
                        engine_ver = row.1;
                        stage_versions = parse_stage_versions_str(&row.2);
                        signal_flags = row.3;
                    }
                }
            }
        }
    }

    enrich_from_disk_if_needed(
        ocr_dir,
        &manifest,
        &mut engine_ver,
        &mut stage_versions,
        &mut signal_flags,
    );

    let matched = match_rules_for_paper(&manifest, &stage_versions, signal_flags, tier0_intact);
    let available = !matched.is_empty();
    let target_sem = manifest.stage_versions.get("semantics").copied().unwrap_or(0);
    let current_sem = stage_versions.get("semantics").copied().unwrap_or(0);
    let lazy_structure_available = tier0_intact && target_sem > 0 && current_sem < target_sem;
    let cost = if !available {
        "none"
    } else if matched.iter().any(|r| r.cost == "cloud_ocr") {
        "cloud_ocr"
    } else {
        "derived_only"
    };

    json!({
        "available": available,
        "lazy_structure_available": lazy_structure_available,
        "cost": cost,
        "current_engine_version": engine_ver,
        "target_engine_version": manifest.version,
        "current_stage_versions": stage_versions,
        "target_stage_versions": manifest.stage_versions,
        "matched_rules": matched,
    })
}

pub fn evaluate_vault_ocr_upgrades(
    vault: &Path,
    conn: Option<&Connection>,
    manifest: &EngineUpgradeManifest,
) -> VaultOcrUpgradeReport {
    let mut atoms = OcrAtomCounts {
        total: 0,
        current: 0,
        rebuild_derived_local: 0,
        backfill_from_result_json: 0,
        re_ocr_needed: 0,
    };
    let mut evaluated_papers = 0usize;
    let mut upgradeable_count = 0usize;
    let mut derived_only_count = 0usize;
    let mut cloud_ocr_count = 0usize;
    let mut by_rule: BTreeMap<String, usize> = BTreeMap::new();
    let mut derived_only_keys: Vec<String> = Vec::new();
    let mut quarantined_items: Vec<QuarantinedPaperItem> = Vec::new();
    let mut needs_re_ocr_items: Vec<NeedsReOcrItem> = Vec::new();
    let mut candidates: Vec<UpgradeCandidateItem> = Vec::new();
    let mut state_counts = OcrUpgradeStateCounts {
        up_to_date: 0,
        upgradeable_local: 0,
        retry_pending: 0,
        quarantined: 0,
        needs_re_ocr: 0,
        cloud_upgrade_available: 0,
    };
    let target_sig = compute_target_upgrade_sig(manifest);

    let ocr_root = vault.join(".paperforge").join("ocr");

    if let Some(c) = conn {
        if table_exists(c, "ocr_catalog") {
            let cols = ocr_catalog_columns(c);
            let has_v3_cols = cols.contains("ocr_engine_version")
                && cols.contains("stage_versions_json")
                && cols.contains("signal_flags");
            let has_err_cols = cols.contains("upgrade_error_class")
                && cols.contains("upgrade_error_code")
                && cols.contains("upgrade_error_msg")
                && cols.contains("upgrade_failed_sig")
                && cols.contains("upgrade_retry_count");
            let sql = match (has_v3_cols, has_err_cols) {
                (true, true) => "SELECT zotero_key, COALESCE(salvage_action, ''), COALESCE(tier0_truth_intact, 0), COALESCE(ocr_engine_version, ''), COALESCE(stage_versions_json, '{}'), COALESCE(signal_flags, 0), COALESCE(upgrade_error_class, ''), COALESCE(upgrade_error_code, ''), COALESCE(upgrade_error_msg, ''), COALESCE(upgrade_failed_sig, ''), COALESCE(upgrade_retry_count, 0) FROM ocr_catalog",
                (true, false) => "SELECT zotero_key, COALESCE(salvage_action, ''), COALESCE(tier0_truth_intact, 0), COALESCE(ocr_engine_version, ''), COALESCE(stage_versions_json, '{}'), COALESCE(signal_flags, 0), '', '', '', '', 0 FROM ocr_catalog",
                (false, _) => "SELECT zotero_key, COALESCE(salvage_action, ''), COALESCE(tier0_truth_intact, 0), '', '{}', 0, '', '', '', '', 0 FROM ocr_catalog",
            };

            struct CatalogRow {
                key: String,
                action: String,
                tier0_intact: bool,
                engine_ver: String,
                stage_versions: BTreeMap<String, u32>,
                signal_flags: u64,
                err_class: String,
                err_code: String,
                err_msg: String,
                failed_sig: String,
                retry_count: u32,
            }
            let mut cold_inputs: Vec<CatalogRow> = Vec::new();
            let mut record_paper = |row_info: &CatalogRow, matched: Vec<MatchedUpgradeRule>| {
                if !row_info.tier0_intact
                    || row_info.action == "re_ocr_needed"
                    || row_info.err_class == "source_missing"
                {
                    state_counts.needs_re_ocr += 1;
                    if needs_re_ocr_items.len() < MAX_CANDIDATES_IN_PLAN {
                        let reason_code = if row_info.err_class == "source_missing" {
                            "source_missing"
                        } else if !row_info.tier0_intact {
                            "tier0_missing"
                        } else {
                            "re_ocr_needed"
                        };
                        needs_re_ocr_items.push(NeedsReOcrItem {
                            zotero_key: row_info.key.clone(),
                            reason_code: reason_code.to_string(),
                        });
                    }
                    return;
                }
                if matched.is_empty() {
                    state_counts.up_to_date += 1;
                    return;
                }
                let is_cloud = matched.iter().any(|r| r.cost == "cloud_ocr");
                if is_cloud {
                    state_counts.cloud_upgrade_available += 1;
                    upgradeable_count += 1;
                    cloud_ocr_count += 1;
                    let mut rule_ids = Vec::with_capacity(matched.len());
                    for m in &matched {
                        *by_rule.entry(m.id.clone()).or_insert(0) += 1;
                        rule_ids.push(m.id.clone());
                    }
                    candidates.push(UpgradeCandidateItem {
                        zotero_key: row_info.key.clone(),
                        cost: "cloud_ocr".to_string(),
                        current_engine_version: row_info.engine_ver.clone(),
                        rule_ids,
                    });
                    return;
                }

                let sig_matches = !row_info.failed_sig.is_empty() && row_info.failed_sig == target_sig;
                let is_quarantined = sig_matches
                    && (matches!(
                        row_info.err_class.as_str(),
                        "permanent" | "cache_corrupt" | "user_drift"
                    ) || row_info.retry_count >= 3);
                if is_quarantined {
                    state_counts.quarantined += 1;
                    if quarantined_items.len() < MAX_CANDIDATES_IN_PLAN {
                        let (rem_zh, rem_en) = remediation_for_error_class(&row_info.err_class);
                        quarantined_items.push(QuarantinedPaperItem {
                            zotero_key: row_info.key.clone(),
                            error_class: row_info.err_class.clone(),
                            error_code: row_info.err_code.clone(),
                            error_msg: row_info.err_msg.clone(),
                            retry_count: row_info.retry_count,
                            failed_sig: row_info.failed_sig.clone(),
                            remediation_zh: rem_zh.to_string(),
                            remediation_en: rem_en.to_string(),
                        });
                    }
                    return;
                }

                if sig_matches && row_info.err_class == "transient" && row_info.retry_count > 0 {
                    state_counts.retry_pending += 1;
                } else {
                    state_counts.upgradeable_local += 1;
                }

                upgradeable_count += 1;
                derived_only_count += 1;
                derived_only_keys.push(row_info.key.clone());
                let mut rule_ids = Vec::with_capacity(matched.len());
                for m in &matched {
                    *by_rule.entry(m.id.clone()).or_insert(0) += 1;
                    rule_ids.push(m.id.clone());
                }
                candidates.push(UpgradeCandidateItem {
                    zotero_key: row_info.key.clone(),
                    cost: "derived_only".to_string(),
                    current_engine_version: row_info.engine_ver.clone(),
                    rule_ids,
                });
            };

            if let Ok(mut stmt) = c.prepare(sql) {
                if let Ok(mut rows) = stmt.query([]) {
                    while let Ok(Some(row)) = rows.next() {
                        let key = row.get::<_, String>(0).unwrap_or_default();
                        if key.is_empty() {
                            continue;
                        }
                        let action = row.get::<_, String>(1).unwrap_or_default();
                        let tier0_intact = row.get::<_, i64>(2).unwrap_or(0) != 0;
                        let engine_ver = row.get::<_, String>(3).unwrap_or_default();
                        let stage_raw = row.get::<_, String>(4).unwrap_or_default();
                        let signal_flags = row.get::<_, i64>(5).unwrap_or(0).max(0) as u64;
                        let err_class = row.get::<_, String>(6).unwrap_or_default();
                        let err_code = row.get::<_, String>(7).unwrap_or_default();
                        let err_msg = row.get::<_, String>(8).unwrap_or_default();
                        let failed_sig = row.get::<_, String>(9).unwrap_or_default();
                        let retry_count = row.get::<_, i64>(10).unwrap_or(0).max(0) as u32;

                        atoms.total += 1;
                        match action.as_str() {
                            "current" => atoms.current += 1,
                            "rebuild_derived_local" => atoms.rebuild_derived_local += 1,
                            "backfill_from_result_json" => atoms.backfill_from_result_json += 1,
                            "re_ocr_needed" => atoms.re_ocr_needed += 1,
                            _ => {}
                        }

                        let stage_versions = parse_stage_versions_str(&stage_raw);
                        let row_info = CatalogRow {
                            key,
                            action,
                            tier0_intact,
                            engine_ver,
                            stage_versions,
                            signal_flags,
                            err_class,
                            err_code,
                            err_msg,
                            failed_sig,
                            retry_count,
                        };
                        if (row_info.signal_flags & HAS_SIGNAL_FINGERPRINT) != 0 {
                            evaluated_papers += 1;
                            let matched = match_rules_for_paper(
                                manifest,
                                &row_info.stage_versions,
                                row_info.signal_flags,
                                row_info.tier0_intact,
                            );
                            record_paper(&row_info, matched);
                        } else {
                            cold_inputs.push(row_info);
                        }
                    }
                }
            }

            if !cold_inputs.is_empty() {
                let workers = std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(4)
                    .clamp(2, 8)
                    .min(cold_inputs.len());
                let chunk_size = (cold_inputs.len() + workers - 1) / workers;
                let worker_results: Vec<Vec<(CatalogRow, Vec<MatchedUpgradeRule>)>> =
                    std::thread::scope(|s| {
                        let mut handles = Vec::with_capacity(workers);
                        for chunk in cold_inputs.chunks(chunk_size) {
                            let ocr_root_ref = &ocr_root;
                            handles.push(s.spawn(move || {
                                let mut local = Vec::with_capacity(chunk.len());
                                for item in chunk {
                                    let pdir = ocr_root_ref.join(&item.key);
                                    let mut ev = item.engine_ver.clone();
                                    let mut sv = item.stage_versions.clone();
                                    let mut sf = 0u64;
                                    enrich_from_disk_if_needed(
                                        &pdir,
                                        manifest,
                                        &mut ev,
                                        &mut sv,
                                        &mut sf,
                                    );
                                    let matched = match_rules_for_paper(
                                        manifest,
                                        &sv,
                                        sf,
                                        item.tier0_intact,
                                    );
                                    let updated = CatalogRow {
                                        key: item.key.clone(),
                                        action: item.action.clone(),
                                        tier0_intact: item.tier0_intact,
                                        engine_ver: ev,
                                        stage_versions: sv,
                                        signal_flags: sf,
                                        err_class: item.err_class.clone(),
                                        err_code: item.err_code.clone(),
                                        err_msg: item.err_msg.clone(),
                                        failed_sig: item.failed_sig.clone(),
                                        retry_count: item.retry_count,
                                    };
                                    local.push((updated, matched));
                                }
                                local
                            }));
                        }
                        handles
                            .into_iter()
                            .filter_map(|h| h.join().ok())
                            .collect()
                    });

                for batch in worker_results {
                    for (row_info, matched) in batch {
                        evaluated_papers += 1;
                        record_paper(&row_info, matched);
                    }
                }
            }

            derived_only_keys.sort();
            quarantined_items.sort_by(|a, b| a.zotero_key.cmp(&b.zotero_key));
            needs_re_ocr_items.sort_by(|a, b| a.zotero_key.cmp(&b.zotero_key));
            candidates.sort_by(|a, b| a.zotero_key.cmp(&b.zotero_key));
            if candidates.len() > MAX_CANDIDATES_IN_PLAN {
                candidates.truncate(MAX_CANDIDATES_IN_PLAN);
            }
        }
    }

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

    VaultOcrUpgradeReport {
        ocr_atoms: atoms,
        target_engine_version: manifest.version.clone(),
        target_sig,
        target_stage_versions: manifest.stage_versions.clone(),
        evaluated_papers,
        upgradeable_count,
        derived_only_count,
        cloud_ocr_count,
        quarantined_count: state_counts.quarantined,
        needs_re_ocr_count: state_counts.needs_re_ocr,
        retry_pending_count: state_counts.retry_pending,
        state_counts,
        by_rule,
        rule_summaries,
        derived_only_keys,
        quarantined_items,
        needs_re_ocr_items,
        candidates,
    }
}

pub fn handle_ocr_upgrades_native(vault: &Path, key: Option<&str>) -> Value {
    let db_path = vault.join(".paperforge").join("indexes").join("paperforge.db");
    let conn_opt = crate::query_ops::open_readonly_db(&db_path);
    if let Some(k) = key.map(str::trim).filter(|s| !s.is_empty()) {
        let ocr_dir = vault.join(".paperforge").join("ocr").join(k);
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
    let db_path = vault.join(".paperforge").join("indexes").join("paperforge.db");
    let Ok(conn) = Connection::open(&db_path) else {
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
    if let Some(target_keys) = keys.filter(|k| !k.is_empty()) {
        for k in target_keys {
            if let Ok(n) = conn.execute(
                "UPDATE ocr_catalog SET upgrade_error_class='', upgrade_error_code='', upgrade_error_msg='', upgrade_failed_sig='', upgrade_retry_count=0 WHERE zotero_key = ?1",
                [k.as_str()],
            ) {
                cleared += n;
            }
        }
    } else if let Ok(n) = conn.execute(
        "UPDATE ocr_catalog SET upgrade_error_class='', upgrade_error_code='', upgrade_error_msg='', upgrade_failed_sig='', upgrade_retry_count=0 WHERE upgrade_error_class <> '' OR upgrade_failed_sig <> ''",
        [],
    ) {
        cleared = n;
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
        let health_dir = tmp.join(".paperforge").join("ocr").join("VET1").join("health");
        let json_dir = tmp.join(".paperforge").join("ocr").join("VET1").join("json");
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
        assert_eq!(report.ocr_atoms.total, 2);
        assert_eq!(report.ocr_atoms.current, 1);
        assert_eq!(report.upgradeable_count, 1);
        assert_eq!(report.derived_only_count, 1);
        assert_eq!(report.candidates.len(), 1);
        assert_eq!(report.candidates[0].zotero_key, "VET1");
        assert_eq!(report.derived_only_keys, vec!["VET1".to_string()]);
        assert_eq!(report.needs_re_ocr_count, 1);
        assert_eq!(report.needs_re_ocr_items.len(), 1);
        assert_eq!(report.needs_re_ocr_items[0].zotero_key, "VET2");
        assert_eq!(report.needs_re_ocr_items[0].reason_code, "tier0_missing");
        assert!(report.rule_summaries.contains_key("table_assoc_v2_page_aware_family"));

        // Verify handle_ocr_upgrades_native works in both vault and paper scopes
        let vault_val = handle_ocr_upgrades_native(&tmp, None);
        assert_eq!(vault_val["native_rust"], true);
        assert_eq!(vault_val["scope"], "vault");

        let paper_val = handle_ocr_upgrades_native(&tmp, Some("VET1"));
        assert_eq!(paper_val["native_rust"], true);
        assert_eq!(paper_val["scope"], "paper");
        assert_eq!(paper_val["ocr_upgrade"]["available"], true);
        assert_eq!(paper_val["ocr_upgrade"]["cost"], "derived_only");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn fingerprinted_legacy_row_with_empty_stage_versions_skips_disk() {
        let tmp = std::env::temp_dir().join(format!("pf-rust-ocr-fast-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let health_dir = tmp.join(".paperforge").join("ocr").join("FAST1").join("health");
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
        let tmp = std::env::temp_dir().join(format!("pf-rust-ocr-quarantine-{}", std::process::id()));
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
}
