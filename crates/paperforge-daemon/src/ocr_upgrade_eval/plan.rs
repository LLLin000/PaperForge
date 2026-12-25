//! A single decision per library key. Evidence is persisted by the Python worker;
//! deciding what to offer must never hash PDFs or launch a worker on the read path.
use super::*;
use crate::query_ops::table_columns;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    NoPdf,
    PdfMissing,
    SourceConflict,
    SourceUnknown,
    CatalogRefreshPending,
    Unconfirmed,
    Submitted,
    Running,
    DownloadPending,
    Blocked,
    Failed,
    Quarantined,
    RetryPending,
    LocalRebuild,
    NeedsOcr,
    NeedsReOcr,
    QualityWarning,
    Current,
}

#[derive(Debug, Serialize)]
pub struct Decision {
    pub state: State,
    pub action: &'static str,
    pub reason: &'static str,
}

impl State {
    fn because(self, reason: &'static str) -> Decision {
        use State::*;
        let action = match self {
            NoPdf | PdfMissing => "resolve_pdf",
            SourceConflict | SourceUnknown => "review_source",
            CatalogRefreshPending => "refresh_catalog",
            Unconfirmed => "check_submission",
            Submitted | Running => "resume",
            DownloadPending => "download",
            RetryPending if reason == "transient_failure" => "rebuild",
            Quarantined | RetryPending | Failed => "retry",
            LocalRebuild => "rebuild",
            NeedsOcr | NeedsReOcr => "upload",
            Blocked | QualityWarning | Current => "none",
        };
        Decision {
            state: self,
            action,
            reason,
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Facts {
    source_issue: String,
    locator_hash: String,
    submission: String,
    has_job: bool,
    rate_limited: bool,
    error_stage: String,
    stale: bool,
    quality: String,
    quality_checked: bool,
}

pub(super) struct Paper {
    pub key: String,
    pub title: String,
    pub salvage: String,
    pub intact: bool,
    pub engine: String,
    pub stages: BTreeMap<String, u32>,
    pub flags: u64,
    pub error_class: String,
    pub error_code: String,
    pub error_msg: String,
    pub failed_sig: String,
    pub retries: u32,
    pub refresh: bool,
    pub rules: Vec<MatchedUpgradeRule>,
    status: String,
    has_pdf: Option<bool>,
    has_raw: bool,
    in_catalog: bool,
    facts: Facts,
}

impl Paper {
    pub fn decision(&self, sig: &str) -> Decision {
        use State::*;
        let f = &self.facts;
        let status = self.status.as_str();
        // A lost response never grants permission to make a second POST.
        if matches!(f.submission.as_str(), "submitting" | "unconfirmed") && !f.has_job {
            return Unconfirmed.because("submission_unconfirmed");
        }
        if self.has_pdf == Some(false) || f.source_issue == "no_pdf" {
            return NoPdf.because("no_pdf");
        }
        if self.refresh {
            return CatalogRefreshPending.because("catalog_refresh_needed");
        }
        match f.source_issue.as_str() {
            "source_conflict" => return SourceConflict.because("source_conflict"),
            "pdf_missing" => return PdfMissing.because("pdf_missing"),
            "" => (),
            _ => return SourceUnknown.because("source_unknown"),
        }
        if f.has_job
            && (status == "download_pending"
                || (matches!(
                    status,
                    "queued" | "running" | "error" | "retryable_error" | "fatal_error" | "pending"
                ) && matches!(
                    f.error_stage.as_str(),
                    "result" | "postprocess" | "download"
                )))
        {
            return DownloadPending.because("retrieve_existing_result");
        }
        if matches!(status, "queued" | "running" | "submitted") {
            return if !f.has_job {
                Unconfirmed.because("missing_job_id")
            } else if status == "running" {
                Running.because("provider_running")
            } else {
                Submitted.because("provider_submitted")
            };
        }
        if status == "blocked" {
            return Blocked.because("blocked");
        }
        if status == "pending" && f.rate_limited {
            return RetryPending.because("provider_rate_limit");
        }
        if status == "pending" && f.has_job {
            return Submitted.because("provider_submitted");
        }
        if status == "retryable_error" {
            return RetryPending.because("provider_retry");
        }
        if matches!(status, "failed" | "fatal_error" | "error") {
            return Failed.because("execution_failed");
        }
        if !self.failed_sig.is_empty() && self.failed_sig == sig {
            match self.error_class.as_str() {
                "blocked" => return Blocked.because("local_write_blocked"),
                "source_conflict" => return SourceConflict.because("source_conflict"),
                "source_unknown" => return SourceUnknown.because("source_unknown"),
                _ => (),
            }
            if self.retries >= 3
                || matches!(
                    self.error_class.as_str(),
                    "permanent" | "cache_corrupt" | "user_drift"
                )
            {
                return Quarantined.because("upgrade_quarantined");
            }
            if self.error_class == "transient" && self.retries > 0 && (self.intact || self.has_raw)
            {
                return RetryPending.because("transient_failure");
            }
        }
        if !self.intact && !self.has_raw {
            if self.has_pdf.is_none() {
                return SourceUnknown.because("no_library_evidence");
            }
            if f.has_job {
                return DownloadPending.because("retrieve_existing_result");
            }
            if !self.in_catalog || matches!(status, "nopdf" | "pending" | "not_started" | "") {
                return NeedsOcr.because("not_started");
            }
            return NeedsReOcr.because("tier0_missing");
        }
        if status == "done_incomplete"
            || f.stale
            || matches!(
                self.salvage.as_str(),
                "backfill_from_result_json" | "rebuild_derived_local"
            )
        {
            return LocalRebuild.because(if status == "done_incomplete" {
                "incomplete"
            } else if f.stale {
                "derived_stale"
            } else {
                "derived_missing"
            });
        }
        if self.rules.iter().any(|r| r.cost == "cloud_ocr") {
            return if self.has_pdf == Some(true) {
                NeedsReOcr.because("cloud_upgrade")
            } else {
                SourceUnknown.because("no_library_evidence")
            };
        }
        if !self.rules.is_empty() {
            return LocalRebuild.because("engine_upgrade");
        }
        if f.quality == "red" || status == "done_degraded" {
            return if f.quality_checked {
                QualityWarning.because("quality_persisted")
            } else {
                LocalRebuild.because("quality_red")
            };
        }
        if f.quality == "yellow" {
            return QualityWarning.because("quality_yellow");
        }
        Current.because("current")
    }
}

/// Use the same query for a paper and the vault. Drive from papers, not OCR
/// directories: new papers have no directory, retired ones may still have one.
pub(super) fn read(
    conn: &Connection,
    root: &Path,
    manifest: &EngineUpgradeManifest,
    key: Option<&str>,
    mut emit: impl FnMut(Paper),
) -> rusqlite::Result<()> {
    let cols = table_columns(conn, "ocr_catalog");
    let papers = table_columns(conn, "papers");
    let canonical = !papers.is_empty();
    if cols.is_empty()
        || !["zotero_key", "salvage_action", "tier0_truth_intact"]
            .iter()
            .all(|c| cols.iter().any(|v| v == c))
    {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let field = |alias: &str, names: &[String], name: &str, default: &str| {
        if names.iter().any(|c| c == name) {
            format!("COALESCE({alias}.{name},{default})")
        } else {
            default.to_owned()
        }
    };
    let mut fields = vec![];
    for (name, default) in [
        ("ocr_engine_version", "''"),
        ("stage_versions_json", "'{}'"),
        ("signal_flags", "0"),
        ("upgrade_error_class", "''"),
        ("upgrade_error_code", "''"),
        ("upgrade_error_msg", "''"),
        ("upgrade_failed_sig", "''"),
        ("upgrade_retry_count", "0"),
        ("ocr_status", "''"),
        ("has_blocks_raw", "0"),
        ("plan_facts_json", "''"),
    ] {
        fields.push(field("c", &cols, name, default));
    }
    for (name, default) in [
        ("has_pdf", "NULL"),
        ("pdf_path", "''"),
        ("ocr_status", "''"),
        ("ocr_job_id", "''"),
        ("title", "''"),
    ] {
        fields.push(field("p", &papers, name, default));
    }
    let (from, id) = if canonical {
        (
            "papers p LEFT JOIN ocr_catalog c ON p.zotero_key=c.zotero_key",
            "p.zotero_key",
        )
    } else {
        ("ocr_catalog c", "c.zotero_key")
    };
    let predicate = if key.is_some() {
        format!(" WHERE {id}=?1")
    } else {
        String::new()
    };
    let sql = format!("SELECT {id}, c.zotero_key IS NOT NULL, COALESCE(c.salvage_action,''), COALESCE(c.tier0_truth_intact,0), {} FROM {from}{predicate}",fields.join(","));
    let mut st = conn.prepare(&sql)?;
    let mut rows = st.query(rusqlite::params_from_iter(key))?;
    while let Some(r) = rows.next()? {
        let key: String = r.get(0)?;
        if key.is_empty() || key.contains(['/', '\\', ':']) || matches!(key.as_str(), "." | "..") {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let in_catalog: bool = r.get(1)?;
        let has_pdf: Option<bool> = r.get(15)?;
        let locator: String = r.get(16)?;
        let raw: String = r.get(14)?;
        let mut facts: Facts = if raw.is_empty() {
            Facts::default()
        } else {
            serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?
        };
        let mut status: String = r.get(12)?;
        if status.is_empty() {
            status = r.get(17)?;
        }
        if !in_catalog || r.get_ref(2)?.as_str().is_ok_and(str::is_empty) {
            facts.has_job |= !r.get::<_, String>(18)?.is_empty();
        }
        let intact: bool = r.get(3)?;
        let has_raw: bool = r.get(13)?;
        // Only papers already tracked in `ocr_catalog` (or with existing OCR evidence)
        // need a catalog refresh when `plan_facts_json` is empty/stale. Un-OCR'd PDFs
        // (`!in_catalog && !intact && !has_raw && status in pending/not_started/""`)
        // are simply `State::NeedsOcr` (`PI-07b`).
        let un_ocrd_pdf = !in_catalog
            && !intact
            && !has_raw
            && !facts.has_job
            && matches!(status.as_str(), "" | "pending" | "not_started" | "nopdf");
        let refresh = canonical
            && has_pdf != Some(false)
            && !un_ocrd_pdf
            && (raw.is_empty()
                || facts.locator_hash != format!("{:x}", Sha256::digest(locator.as_bytes())));
        let mut paper = Paper {
            key,
            title: r.get::<_, String>(19)?,
            in_catalog,
            salvage: r.get(2)?,
            intact,
            engine: r.get(4)?,
            stages: parse_stage_versions_str(&r.get::<_, String>(5)?),
            flags: r.get::<_, i64>(6)?.max(0) as u64,
            error_class: r.get(7)?,
            error_code: r.get(8)?,
            error_msg: r.get(9)?,
            failed_sig: r.get(10)?,
            retries: r.get(11)?,
            status,
            has_raw,
            has_pdf,
            facts,
            refresh,
            rules: vec![],
        };
        if !refresh
            && has_pdf != Some(false)
            && !paper.salvage.is_empty()
            && paper.facts.source_issue.is_empty()
        {
            if raw.is_empty() && paper.flags & HAS_SIGNAL_FINGERPRINT == 0 {
                enrich_from_disk_if_needed(
                    &root.join(&paper.key),
                    manifest,
                    &mut paper.engine,
                    &mut paper.stages,
                    &mut paper.flags,
                );
            }
            paper.rules = match_rules_for_paper(manifest, &paper.stages, paper.flags, paper.intact);
        }
        emit(paper);
    }
    Ok(())
}
