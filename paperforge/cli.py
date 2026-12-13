"""paperforge.cli — PaperForge command-line interface.

Exposes machine-wide `paperforge runtime install|update|repair|status` plus
Vault-scoped commands including `paths`, `status`, `sync`, `ocr`,
`deep-reading`, `repair`, `doctor`, and `setup`.

Backward-compatible aliases (deprecated): `selection-sync`, `index-refresh`,
`ocr run`, `ocr doctor`.

Loads .env from the vault root and from <system_dir>/PaperForge/.env before
dispatching to worker functions, matching the legacy pipeline behavior.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

# Config / resolver
from paperforge.config import (
    AGENT_PLATFORM_IDS,
    ConfigError,
    load_config,
    load_vault_config,
    paperforge_paths,
    paths_as_strings,
    resolve_paths,
    resolve_vault,
)

# Logging
from paperforge.logging_config import configure_logging

# Worker function stubs — let tests patch cli.run_* directly
run_status = None
run_selection_sync = None
run_index_refresh = None
run_deep_reading = None
run_repair = None
run_ocr = None
ensure_base_views = None

PF_LITE_DIR = Path(__file__).resolve().parent


def _find_repo_root() -> Path:
    """Find the actual PaperForge repo root by scanning upward for pipeline/.

    Handles both cases:
    - Running from repo: cli.py is at <repo>/paperforge/cli.py
    - Deployed vault:   cli.py is at <vault>/PaperForge/paperforge/cli.py
                        and the actual repo is found by looking further up.
    """
    d = PF_LITE_DIR
    for _ in range(8):
        if (d / "pipeline").exists() and (d / "paperforge").exists():
            return d
        parent = d.parent
        if parent == d:
            break
    return PF_LITE_DIR.parent


REPO_ROOT = _find_repo_root()


def _resolve_pipeline():
    """Add repo root to sys.path so 'pipeline' package resolves."""
    repo_pipeline = REPO_ROOT / "pipeline"
    if repo_pipeline.exists():
        repo_root_str = str(REPO_ROOT)
        if repo_root_str not in sys.path:
            sys.path.insert(0, repo_root_str)
    else:
        pf_worker_pipeline = PF_LITE_DIR.parent.parent / "PaperForge" / "worker" / "pipeline"
        if pf_worker_pipeline.exists():
            pf_worker_str = str(pf_worker_pipeline.parent)
            if pf_worker_str not in sys.path:
                sys.path.insert(0, pf_worker_str)


def _import_worker_functions() -> None:
    """Import worker functions into module-level globals, skipping any that are already bound.

    Called after _resolve_pipeline() has added the repo root to sys.path.
    Idempotent: once a global is bound (by this function or by a test patch), it is
    not replaced. This allows tests to patch stubs before main() is called.
    """
    global run_status, run_selection_sync, run_index_refresh
    global run_deep_reading, run_repair, run_ocr, ensure_base_views

    from paperforge.worker.base_views import ensure_base_views as _ebu
    from paperforge.worker.deep_reading import run_deep_reading as _rdr
    from paperforge.worker.ocr import run_ocr as _ro
    from paperforge.worker.repair import run_repair as _rr
    from paperforge.worker.status import run_status as _rs
    from paperforge.worker.sync import run_index_refresh as _rir
    from paperforge.worker.sync import run_selection_sync as _rss

    if run_status is None:
        run_status = _rs
    if run_selection_sync is None:
        run_selection_sync = _rss
    if run_index_refresh is None:
        run_index_refresh = _rir
    if run_deep_reading is None:
        run_deep_reading = _rdr
    if run_repair is None:
        run_repair = _rr
    if run_ocr is None:
        run_ocr = _ro
    if ensure_base_views is None:
        ensure_base_views = _ebu


# ---------------------------------------------------------------------------
# Build parser
# ---------------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    from paperforge import __version__

    parser = argparse.ArgumentParser(
        prog="paperforge",
        description="PaperForge \u2014 Obsidian + Zotero literature pipeline CLI",
    )
    parser.add_argument("--version", action="version", version=f"paperforge {__version__}")
    parser.add_argument(
        "--vault",
        metavar="VAULT",
        help="Path to the Obsidian vault root (default: cwd or PAPERFORGE_VAULT env)",
    )
    parser.add_argument(
        "--verbose",
        "-v",
        action="store_true",
        help="Enable DEBUG-level diagnostic output on stderr",
    )
    parser.add_argument(
        "--no-progress",
        action="store_true",
        help="Disable progress bars (tqdm) for all commands",
    )

    sub = parser.add_subparsers(dest="command", required=True)

    # paths
    p_paths = sub.add_parser("paths", help="Print resolved vault paths")
    p_paths.add_argument(
        "--json",
        action="store_true",
        help="Output paths as JSON instead of human-readable text",
    )

    # status
    status_p = sub.add_parser("status", help="Run the literature pipeline status check")
    status_p.add_argument("--json", action="store_true", help="Output JSON")

    # sync (new unified command)
    p_sync = sub.add_parser("sync", help="Sync Zotero selection and refresh literature index")
    p_sync.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview changes without executing",
    )
    p_sync.add_argument(
        "--domain",
        metavar="DOMAIN",
        help="Filter by domain (future feature)",
    )
    p_sync.add_argument(
        "--selection",
        action="store_true",
        help="Run selection-sync only",
    )
    p_sync.add_argument(
        "--index",
        action="store_true",
        help="Run index-refresh only",
    )
    p_sync.add_argument(
        "--rebuild-index",
        action="store_true",
        help="Force full rebuild of the canonical asset index",
    )
    p_sync.add_argument(
        "--json",
        action="store_true",
        help="Output result as JSON (PFResult envelope)",
    )
    p_sync.add_argument("--prune", action="store_true", help="Preview orphan cleanup (dry-run)")
    p_sync.add_argument("--prune-force", action="store_true", help="Execute orphan cleanup")
    p_sync.add_argument(
        "--all-collections",
        action="store_true",
        help="Explicitly authorize syncing the entire Zotero SQLite library",
    )

    # selection-sync (backward compat)
    sub.add_parser("selection-sync", help="Sync Zotero selection to library records")

    # index-refresh (backward compat)
    sub.add_parser("index-refresh", help="Refresh formal literature notes from library records")

    # deep-reading
    p_dr = sub.add_parser("deep-reading", help="Check deep-reading queue status")
    p_dr.add_argument("--json", action="store_true", help="Output as PFResult JSON")

    # deep-finalize
    p_df = sub.add_parser("deep-finalize", help="Mark deep reading done and notify dashboard")
    p_df.add_argument("zotero_key", help="Zotero citation key")
    p_df.add_argument("--json", action="store_true", help="Output as PFResult JSON")

    # repair
    p_repair = sub.add_parser("repair", help="Repair divergent literature notes")
    p_repair.add_argument("--fix", action="store_true", help="Actually apply repairs instead of dry-run")
    p_repair.add_argument("--fix-paths", action="store_true", help="Re-resolve PDF paths for items with path_error")
    p_repair.add_argument("--json", action="store_true", help="Output result as JSON (PFResult envelope)")
    # ocr (unified)
    p_ocr = sub.add_parser("ocr", help="OCR operations")
    p_ocr.add_argument(
        "--diagnose",
        action="store_true",
        help="Diagnose OCR configuration without running",
    )
    p_ocr.add_argument(
        "--json",
        action="store_true",
        help="Output result as JSON (PFResult envelope)",
    )
    p_ocr.add_argument(
        "--stream",
        action="store_true",
        help="Emit #137 NDJSON progress stream even if --json is also supplied",
    )
    p_ocr.add_argument(
        "--key",
        metavar="KEY",
        help="Process specific Zotero key",
    )
    p_ocr.add_argument(
        "--keys",
        nargs="+",
        dest="opt_keys",
        default=None,
        metavar="KEY",
        help="Process specific Zotero keys",
    )
    p_ocr.add_argument("--collection", default="", metavar="PATH", help="Filter OCR targets by collection substring")
    p_ocr.add_argument("--domain", default="", metavar="DOMAIN", help="Filter OCR targets by domain")
    p_ocr.add_argument("--limit", type=int, default=None, metavar="N", help="Max number of papers to queue")
    p_ocr.add_argument("--force", action="store_true", help="Re-run OCR even for already-done papers")
    p_ocr.add_argument("--dry-run", action="store_true", help="Preview matched OCR targets without running")
    ocr_sub = p_ocr.add_subparsers(dest="ocr_action")
    p_ocr_versions = ocr_sub.add_parser(
        "pipeline-versions", help="Per-paper OCR pipeline versions (detail surface, #148)"
    )
    p_ocr_versions.add_argument("--json", action="store_true", default=argparse.SUPPRESS)
    p_ocr_status = ocr_sub.add_parser("status", help="Live provider status of active OCR jobs (no OCR loop)")
    p_ocr_status.add_argument("--json", action="store_true", default=argparse.SUPPRESS)
    p_ocr_status.add_argument("--batch", default=None, metavar="ID", help="Only show this batch (filter)")
    p_ocr_status.add_argument("--keys", nargs="+", dest="opt_keys", default=None, metavar="KEY", help="Filter status by keys")
    p_ocr_resume = ocr_sub.add_parser("resume", help="Re-attach an existing OCR execution (settle done / poll / retry)")
    p_ocr_resume.add_argument("--batch", required=True, metavar="ID", help="Batch id to re-attach (from ocr run / status)")
    p_ocr_resume.add_argument("--json", action="store_true", default=argparse.SUPPRESS)
    run_parser = ocr_sub.add_parser("run", help="Run OCR queue")
    run_parser.add_argument("keys", nargs="*", metavar="KEY", help="Paper keys to process (default: entire queue)")
    run_parser.add_argument("--keys", nargs="+", dest="opt_keys", default=None, metavar="KEY", help="Paper keys to process")
    run_parser.add_argument("--keys-file", default=None, metavar="PATH",
                            help="File of paper keys (CRLF/BOM tolerated, deduped — P0-4)")
    run_parser.add_argument("--collection", default="", metavar="PATH", help="Filter OCR targets by collection substring")
    run_parser.add_argument("--domain", default="", metavar="DOMAIN", help="Filter OCR targets by domain")
    run_parser.add_argument("--limit", type=int, default=None, metavar="N", help="Max number of papers to queue")
    run_parser.add_argument("--force", action="store_true", help="Re-run OCR even for already-done papers")
    run_parser.add_argument("--dry-run", action="store_true", help="Preview matched OCR targets without running")
    run_parser.add_argument("--stream", action="store_true", help="Emit #137 NDJSON progress stream")
    run_parser.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="Output JSON")
    doctor_parser = ocr_sub.add_parser("doctor", help="Diagnose OCR configuration and connectivity")
    doctor_parser.add_argument("--live", action="store_true", help="Run live PDF test (L4)")
    doctor_parser.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="Output JSON")
    ocr_test_parser = ocr_sub.add_parser("test-connection", help="Quick connectivity check for OCR key & URL")
    ocr_test_parser.add_argument("--json", action="store_true", default=argparse.SUPPRESS)
    redo_parser = ocr_sub.add_parser("redo", help="Re-run OCR for papers marked ocr_redo: true")
    redo_parser.add_argument("--dry-run", action="store_true", help="List papers that would be reset without making changes")
    redo_parser.add_argument("--stream", action="store_true", help="Emit #137 NDJSON progress stream")
    redo_parser.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="Output JSON")
    redo_parser.add_argument("keys", nargs="*", metavar="KEY",
        help="Paper keys to redo (all redoable if empty)")
    redo_parser.set_defaults(ocr_action="redo")
    list_parser = ocr_sub.add_parser("list", help="List all papers with OCR maintenance status")
    list_parser.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="Output as JSON")
    list_parser.add_argument("--output", metavar="PATH", help="Write JSON output to file")
    list_parser.add_argument("--manifest", action="store_true",
        help="Output key→sha256 manifest dict instead of full rows")
    list_parser.add_argument("--keys", nargs="*", metavar="KEY",
        help="Only output rows for these specific keys (with --json)")
    rebuild_parser = ocr_sub.add_parser("rebuild", help="Rebuild OCR-derived artifacts from existing raw blocks")
    rebuild_parser.add_argument("keys", nargs="*", metavar="KEY", help="Paper keys to rebuild")
    rebuild_parser.add_argument("--all", action="store_true", help="Rebuild all papers with existing OCR raw data")
    rebuild_parser.add_argument("--status", metavar="STATUS", help="Filter by OCR status (done, done_degraded, failed)")
    rebuild_parser.add_argument("--dry-run", action="store_true", help="List papers that would be rebuilt without executing")
    rebuild_parser.add_argument("--resume", action="store_true", help="Skip papers already in checkpoint")
    rebuild_parser.add_argument("--stream", action="store_true", help="Emit #137 NDJSON progress stream")
    rebuild_parser.add_argument("--structure-only", action="store_true", help="Fast rebuild skipping PDF rendering/asset cropping when assets exist")
    rebuild_parser.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="Output JSON")
    parallel_group = rebuild_parser.add_mutually_exclusive_group()
    parallel_group.add_argument("--parallel", type=int, nargs="?", const=4, default=4, metavar="N",
        help="Number of parallel workers (default: 4)")
    parallel_group.add_argument("--no-parallel", dest="parallel", action="store_const", const=0,
        help="Disable parallel processing (serial)")
    conflicts_parser = ocr_sub.add_parser("conflicts", help="Inspect OCR source conflicts with structured diagnostics")
    conflicts_parser.add_argument("keys", nargs="*", metavar="KEY", help="Optional paper keys filter")
    conflicts_parser.add_argument("--json", action="store_true", default=argparse.SUPPRESS)
    resolve_conflict_parser = ocr_sub.add_parser("resolve-conflict", help="Resolve an OCR source conflict for a paper")
    resolve_conflict_parser.add_argument("key", metavar="KEY", help="Paper zotero_key")
    resolve_conflict_parser.add_argument(
        "--action",
        required=True,
        choices=["accept_existing", "lock_pdf", "re_ocr"],
        help="Resolution action",
    )
    resolve_conflict_parser.add_argument("--locator", default="", help="Main-PDF locator for lock_pdf")
    resolve_conflict_parser.add_argument("--json", action="store_true", default=argparse.SUPPRESS)

    # context (Phase 26: traceable AI context packs)
    p_context = sub.add_parser("context", help="Generate traceable AI context pack for paper(s)")
    p_context.add_argument(
        "key",
        nargs="?",
        metavar="KEY",
        help="Zotero citation key for a single paper (outputs single JSON object)",
    )
    p_context.add_argument(
        "--domain",
        metavar="DOMAIN",
        help="Filter by domain (outputs JSON array)",
    )
    p_context.add_argument(
        "--collection",
        metavar="PATH",
        help="Filter by collection path (prefix match, outputs JSON array)",
    )
    p_context.add_argument(
        "--all",
        action="store_true",
        help="Output all entries in the canonical index (JSON array)",
    )

    # dashboard
    p_dash = sub.add_parser("dashboard", help="Aggregated stats and permissions for the plugin dashboard")
    p_dash.add_argument("--json", action="store_true", help="Output as PFResult JSON")

    # Vector DB
    p_embed = sub.add_parser("embed", help="Vector embedding operations")
    p_embed_sp = p_embed.add_subparsers(dest="embed_subcommand", required=True)
    p_embed_build = p_embed_sp.add_parser("build", help="Build vector index from OCR fulltext")
    p_embed_build.add_argument("--keys", nargs="+", default=None, metavar="KEY", help="Optional paper keys to embed")
    p_embed_build.add_argument("--json", action="store_true")
    p_embed_build.add_argument("--stream", action="store_true", help="Emit #137 NDJSON progress stream even with --json")
    # P0-2: --force and --resume are mutually exclusive — a force rebuild
    # clears the candidate's vector tables, so any resume hash-skip would
    # silently drop those papers' vectors from the published DB.
    _rebuild_mode = p_embed_build.add_mutually_exclusive_group()
    _rebuild_mode.add_argument("--force", action="store_true")
    _rebuild_mode.add_argument("--resume", action="store_true", help="Skip papers already in vector index")
    p_embed_rebuild = p_embed_sp.add_parser("rebuild", help="Rebuild vector index from scratch (--force alias)")
    p_embed_rebuild.add_argument("--keys", nargs="+", default=None, metavar="KEY", help="Optional paper keys to rebuild")
    p_embed_rebuild.add_argument("--json", action="store_true")
    p_embed_rebuild.add_argument("--stream", action="store_true", help="Emit #137 NDJSON progress stream even with --json")
    p_embed_status = p_embed_sp.add_parser("status", help="Check vector DB status")
    p_embed_status.add_argument("--json", action="store_true")
    p_embed_status.add_argument(
        "--probe",
        action="store_true",
        help="Run health probe (KNN query) — slower but verifies vector DB is functional",
    )
    # #137: `embed stop` control-plane retired — no parser; cancellation is
    # the unified token (stdin PAPERFORGE_STOP / SIGINT / SIGTERM).
    p_embed_migrate = p_embed_sp.add_parser("migrate", help="Migrate vectors from ChromaDB to vec0 tables")
    p_embed_migrate.add_argument("--json", action="store_true")
    p_embed_test = p_embed_sp.add_parser("test-connection", help="Test embedding provider connectivity and detect output dimension")
    p_embed_test.add_argument("--json", action="store_true")
    p_embed_models = p_embed_sp.add_parser("list-models", help="List available embedding models from provider or local Ollama")
    p_embed_models.add_argument("--base-url", help="Override endpoint base URL", default="")
    p_embed_models.add_argument("--json", action="store_true")

    p_embed_model = sub.add_parser("embed-model", help="Manage stock local ONNX embedding model")
    p_embed_model_sp = p_embed_model.add_subparsers(dest="embed_model_subcommand", required=True)
    p_em_status = p_embed_model_sp.add_parser("status", help="Inspect local ONNX model installation status")
    p_em_status.add_argument("--json", action="store_true")
    p_em_install = p_embed_model_sp.add_parser("install", help="Download stock local ONNX model in background")
    p_em_install.add_argument("--json", action="store_true")


    p_retrieve = sub.add_parser("retrieve", help="Semantic content retrieval across OCR fulltext")
    p_retrieve.add_argument("query", help="Search query")
    p_retrieve.add_argument("--json", action="store_true")
    p_retrieve.add_argument("--limit", type=int, default=5)
    p_retrieve.add_argument("--offset", type=int, default=0, help="Pagination offset into ranked results")
    p_retrieve.add_argument("--deep", action="store_true", help="Enable @ Deep Search mode with query rewrite + hybrid retrieval (BM25 + vec0)")
    p_retrieve.add_argument(
        "--expand", dest="expand", action="store_true", default=True, help="Enable context expansion (default: True)"
    )
    p_retrieve.add_argument("--no-expand", dest="expand", action="store_false", help="Disable context expansion")
    p_retrieve.add_argument("--paper", help="Scope retrieval to a single paper by zotero key")
    p_retrieve.add_argument("--domain", help="Scope retrieval to a single domain")
    p_retrieve.add_argument(
        "--evidence-type",
        choices=("all", "body", "object"),
        default="all",
        help="Filter whole-library retrieval to body passages, figure/table objects, or all",
    )

    # Render-layer consistency audit (read-only V1)
    p_render = sub.add_parser("render", help="Audit rendered paper artifacts")
    p_render_sp = p_render.add_subparsers(dest="render_subcommand", required=True)
    p_render_audit = p_render_sp.add_parser("audit", help="Audit render consistency and write each paper's render/render.consistency.json report (rendered artifacts are never changed)")
    p_render_audit.add_argument("keys", nargs="*", metavar="KEY", help="Paper keys (default: all OCR papers)")
    p_render_audit.add_argument("--json", action="store_true", help="Output JSON")
    p_render_reconcile = p_render_sp.add_parser("reconcile", help="Stage R/P reconciliation in isolated tmp (production write gated)")
    p_render_reconcile.add_argument("keys", nargs="*", metavar="KEY", help="Paper keys (default: all OCR papers)")
    p_render_reconcile.add_argument("--json", action="store_true", help="Output JSON")
    p_render_reconcile.add_argument("--include-pdf-media", action="store_true", help="Include PDF media validation")
    p_render_reconcile.add_argument("--apply-r", action="store_true", help="Apply verified R repairs to production (gated; currently staging-only)")
    p_render_promote = p_render_sp.add_parser(
        "promote-r",
        help="Promote verified R repair artifacts from isolated reconcile staging",
    )
    p_render_promote.add_argument("key", metavar="KEY", help="Paper key")
    p_render_promote.add_argument(
        "object_ids",
        nargs="*",
        metavar="OBJECT_ID",
        help="Canonical figure IDs (required unless --all is explicit)",
    )
    p_render_promote.add_argument(
        "--all",
        action="store_true",
        help="Explicitly promote all plans in the latest R staging",
    )
    p_render_promote.add_argument("--json", action="store_true", help="Output JSON")
    p_render_accept = p_render_sp.add_parser("accept-proposal", help="Promote a verified P proposal to canonical inventory (authority action)")
    p_render_accept.add_argument("key", metavar="KEY", help="Paper key")
    p_render_accept.add_argument("label", metavar="LABEL", help="Proposal label (e.g. 5)")
    p_render_accept.add_argument("--plan-hash", required=True, help="SHA-256 of the reviewed final-plan.json")
    p_render_accept.add_argument("--json", action="store_true", help="Output JSON")


    # prune
    p_prune = sub.add_parser("prune", help="Delete orphan paper artifacts (dry-run by default)")
    p_prune.add_argument("--force", action="store_true", help="Actually delete (default: dry-run)")
    p_prune.add_argument("--json", action="store_true", help="Output as JSON")
    p_prune.add_argument("keys", nargs="*", metavar="KEY", help="Only process these zotero keys")

    # trash (recoverable deletion — nothing is physically removed)
    p_trash = sub.add_parser("trash", help="Manage recoverable-deletion trash")
    p_trash_sp = p_trash.add_subparsers(dest="trash_subcommand", required=True)
    p_trash_list = p_trash_sp.add_parser("list", help="List trashed items")
    p_trash_restore = p_trash_sp.add_parser("restore", help="Restore a trashed item")
    p_trash_restore.add_argument("trash_id", help="Trash record id (from `paperforge trash list`)")
    p_trash_purge = p_trash_sp.add_parser("purge", help="Physically purge the trash (only trash-root paths)")
    p_trash_purge.add_argument("--older-than", type=int, default=None, metavar="DAYS",
                               help="Only purge items trashed more than DAYS ago")
    p_trash_purge.add_argument("--yes", action="store_true", help="Confirm permanent deletion of trashed items")
    p_trash_purge.add_argument("--confirm", action="store_true", help="Confirm permanent deletion of trashed items")

    # storage (explicit storage census, compaction, and trash/cache lifecycle)
    p_storage = sub.add_parser("storage", help="Storage composition, safe compaction, and trash lifecycle")
    p_storage_sp = p_storage.add_subparsers(dest="storage_subcommand", required=True)
    p_storage_report = p_storage_sp.add_parser("report", help="Report engine storage composition and paper states")
    p_storage_report.add_argument("--refresh", action="store_true", help="Force fresh scan instead of cached report")
    p_storage_report.add_argument("--json", action="store_true", help="Output as JSON")
    p_storage_compact = p_storage_sp.add_parser("compact", help="Compact paperforge.db safely via VACUUM INTO")
    p_storage_compact.add_argument("--apply", action="store_true", help="Actually compact (default: dry-run)")
    p_storage_compact.add_argument("--force", action="store_true", help="Compact even if below reclaim threshold")
    p_storage_compact.add_argument("--json", action="store_true", help="Output as JSON")
    p_storage_tpurge = p_storage_sp.add_parser("trash-purge", help="Permanently purge selected trash records")
    p_storage_tpurge.add_argument("--group", default=None, help="Trash operation group to purge")
    p_storage_tpurge.add_argument("--all", action="store_true", help="Purge all records in trash (Empty Trash)")
    p_storage_tpurge.add_argument("--trash-id", action="append", default=[], help="Specific trash_id to purge (repeatable)")
    p_storage_tpurge.add_argument("--yes", action="store_true", help="Confirm permanent deletion")
    p_storage_tpurge.add_argument("--confirm", action="store_true", help="Confirm permanent deletion")
    p_storage_tpurge.add_argument("--json", action="store_true", help="Output as JSON")
    p_storage_trestore = p_storage_sp.add_parser("trash-restore", help="Restore a trashed item by id")
    p_storage_trestore.add_argument("--trash-id", required=True, help="Trash record id to restore")
    p_storage_trestore.add_argument("--json", action="store_true", help="Output as JSON")
    p_storage_cq = p_storage_sp.add_parser("cache-quarantine", help="Preview or quarantine regenerable OCR page cache")
    p_storage_cq.add_argument("--apply", action="store_true", help="Actually quarantine (default: dry-run preview)")
    p_storage_cq.add_argument("--refresh", action="store_true", help="Force fresh scan")
    p_storage_cq.add_argument("--json", action="store_true", help="Output as JSON")
    p_storage_bq = p_storage_sp.add_parser(
        "backups-quarantine",
        help="Safely quarantine historical backups into Trash after migration settles",
    )
    p_storage_bq.add_argument("--apply", action="store_true", help="Actually move historical backups into Trash")
    p_storage_bq.add_argument("--json", action="store_true", help="Output as JSON")

    # Memory Layer commands
    p_memory = sub.add_parser("memory", help="Manage the Memory Layer")
    p_memory_sp = p_memory.add_subparsers(dest="memory_subcommand", required=True)
    p_memory_build = p_memory_sp.add_parser("build", help="Build the memory database from canonical index")
    p_memory_build.add_argument("--key", action="append", default=[], metavar="KEY",
                               help="Paper key to build (repeatable; papers scope)")
    p_memory_build.add_argument("--json", action="store_true", help="Output as JSON")
    p_memory_status = p_memory_sp.add_parser("status", help="Check memory database status")
    p_memory_status.add_argument("--json", action="store_true", help="Output as JSON")
    p_memory_restore = p_memory_sp.add_parser("restore-backup", help="Restore memory database from a verified backup")
    p_memory_restore.add_argument("--json", action="store_true", help="Output as JSON (PFResult envelope)")

    p_paper_status = sub.add_parser("paper-status", help="Look up a paper's status")
    p_paper_status.add_argument("query", nargs="?", default=None, help="Paper identifier (zotero_key, DOI, title, alias)")
    p_paper_status.add_argument("--keys", nargs="+", default=None, metavar="KEY", help="One or more canonical paper keys")
    p_paper_status.add_argument("--json", action="store_true", help="Output as JSON")

    p_inspect = sub.add_parser("inspect", help="Inspect end-to-end pipeline state and bottlenecks for one paper")
    p_inspect.add_argument("query", help="Paper identifier (zotero_key, citation_key, DOI, or title)")
    p_inspect.add_argument("--json", action="store_true", help="Output as JSON (PFResult envelope)")

    p_pc = sub.add_parser("paper-context", help="Get full context for a paper by zotero key, DOI, or citation key")
    p_pc.add_argument("key", help="Paper identifier (zotero key, DOI, or citation key)")
    p_pc.add_argument("--json", action="store_true", help="Output as JSON")
    p_pc.add_argument("--structure", action="store_true", help="Include compact document tree from OCR structure")

    p_read = sub.add_parser("read", help="Canonical local read of a paper (fulltext/PDF, search or page range)")
    p_read.add_argument("key", help="Paper identifier (zotero key, DOI, or citation key)")
    p_read.add_argument("--find", default="", help="Literal term to search (case-insensitive substring, not regex)")
    p_read.add_argument("--pages", default="", help="Page range to read when --find is omitted (e.g. '1-3', '2')")
    p_read.add_argument("--section", default="", help="Optional section heading filter")
    p_read.add_argument("--max-chars", type=int, default=40000, help="Max characters to return (0 for unlimited)")
    p_read.add_argument("--source", choices=("auto", "fulltext", "pdf"), default="auto",
                        help="Source to read (default auto = fulltext + canonical PDF)")
    p_read.add_argument("--anchors", action="store_true",
                        help="Emit lightweight [p.N·anchor_id] tags and figure/table object catalog")
    p_read.add_argument("--json", action="store_true", help="Output as JSON")

    p_vpdf = sub.add_parser("view-pdf", help="Render PDF page, bbox, or figure/table image on demand")
    p_vpdf.add_argument("key", help="Paper identifier (zotero key, DOI, or citation key)")
    p_vpdf.add_argument("--object-id", default="", help="Figure or table ID (e.g. figure_001, table_001)")
    p_vpdf.add_argument("--page", type=int, default=None, help="1-based page number")
    p_vpdf.add_argument("--bbox", default="", help="Optional normalized region x0,y0,x1,y1")
    p_vpdf.add_argument("--dpi", type=int, default=150, help="Render DPI (72..300)")
    p_vpdf.add_argument("--json", action="store_true", help="Output JSON with base64 PNG")

    p_rl = sub.add_parser("reading-log", help="Record or export reading notes")
    p_rl.add_argument("--write", dest="paper_id", help="Write note for this zotero_key")
    p_rl.add_argument("--input", default="", metavar="PATH", help="JSON file path or '-' for stdin when writing a reading note")
    p_rl.add_argument("--section", help="Section (e.g. Discussion P12)")
    p_rl.add_argument("--excerpt", help="Quoted excerpt")
    p_rl.add_argument("--usage", help="How this supports the current writing")
    p_rl.add_argument("--note", help="Optional cross-validation note")
    p_rl.add_argument("--context", help="Full paragraph containing excerpt")
    p_rl.add_argument("--tags", help="Comma-separated tags")
    p_rl.add_argument("--project", help="Associated project name")
    p_rl.add_argument("--render", action="store_true", help="Render reading-log.md for one or all projects")
    p_rl.add_argument("--correct", dest="correct_id", help="ID of prior reading note to correct")
    p_rl.add_argument("--correction", help="Correction text")
    p_rl.add_argument("--reason", help="Reason for correction (e.g. 'Rechecked figure legend')")
    p_rl.add_argument("--since", help="Export notes since date (YYYY-MM-DD)")
    p_rl.add_argument("--limit", type=int, help="Max records (search default 20, range 1..100; export default 50)")
    p_rl.add_argument("--output", help="Write markdown to file")
    p_rl.add_argument("--validate", help="Validate a reading-log.md file")
    p_rl.add_argument("--import", dest="import_file", help="Import reading-log.md into paper_events")
    p_rl.add_argument("--lookup", help="Look up all reading notes for a paper key")
    p_rl.add_argument("--search", help="Literal all-token research record search (not paper search)")
    p_rl.add_argument("--paper", help="Restrict record search/correction to this paper key")
    p_rl.add_argument("--include-history", action="store_true", help="Include corrected originals")
    p_rl.add_argument("--source-json", help="Optional local source object for a new reading record")
    p_rl.add_argument("--source-check", help="Revalidate record source before opening PDF/page")
    p_rl.add_argument("--json", action="store_true", help="Output as JSON")

    p_pl = sub.add_parser("project-log", help="Record or render project work logs")
    p_pl.add_argument("--write", action="store_true", help="Write a new project log entry")
    p_pl.add_argument("--write-methodology", action="store_true", help="Write a reusable methodology card")
    p_pl.add_argument("--input", default="", metavar="PATH", help="JSON file path or '-' for stdin")
    p_pl.add_argument("--payload", help="JSON payload for the entry")
    p_pl.add_argument("--project", help="Project name (required for write/list/render)")
    p_pl.add_argument("--title", default="", help="Title for methodology card")
    p_pl.add_argument("--list", action="store_true", help="List all entries for a project")
    p_pl.add_argument("--render", action="store_true", help="Render project-log.md")
    p_pl.add_argument("--limit", type=int, default=50, help="Max entries for --list")
    p_pl.add_argument("--json", action="store_true", help="Output as JSON")
    p_qp = sub.add_parser("query-plan", help="Classify a literature query and recommend the first retrieval command")
    p_qp.add_argument("query", help="User query to classify")
    p_qp.add_argument("--intent", choices=["discover", "locate", "content", "known-paper"], required=True, help="Retrieval intent (known-paper is an alias for locate)")
    p_qp.add_argument("--json", action="store_true", help="Output as JSON")

    p_rel = sub.add_parser("related", help="Find related papers (semantic centroid + citation + metadata) and bridge evidence")
    p_rel.add_argument("paper", help="Target paper zotero_key, citation_key, or DOI")
    p_rel.add_argument("--limit", type=int, default=10, help="Max related papers (1-30)")
    p_rel.add_argument("--min-score", type=float, default=0.15, help="Minimum relation score threshold")
    p_rel.add_argument("--mode", choices=["hybrid", "bm25"], default="hybrid", help="Relation scoring mode")
    p_rel.add_argument("--no-evidence", action="store_true", help="Skip DS-1B bridge_evidence attachment")
    p_rel.add_argument("--json", action="store_true", help="Output as JSON")

    p_search = sub.add_parser("search", help="Metadata FTS search across indexed paper fields")
    p_search.add_argument("query", help="Search query for title/abstract/author/journal/domain/collection metadata")
    p_search.add_argument("--json", action="store_true", help="Output as JSON")
    p_search.add_argument("--limit", type=int, default=20, help="Max results")
    p_search.add_argument("--domain", help="Filter by domain")
    p_search.add_argument("--year-from", type=int, help="Filter by year (inclusive)")
    p_search.add_argument("--year-to", type=int, help="Filter by year (inclusive)")
    p_search.add_argument("--ocr", choices=["done","done_incomplete","pending","failed","processing"], help="Filter by OCR status")
    p_search.add_argument("--deep", choices=["done","pending"], help="Filter by deep reading status")
    p_search.add_argument("--lifecycle", choices=["indexed","pdf_ready","fulltext_ready","deep_read_done"], help="Filter by lifecycle")
    p_search.add_argument("--next-step", choices=["sync","ocr","/pf-deep","ready"], help="Filter by next step")
    p_search.add_argument("--evidence", action="store_true", help="Evidence-mode: wrap results as metadata-only candidates")

    # agent-context
    p_ac = sub.add_parser("agent-context", help="Generate agent bootstrap context")
    p_ac.add_argument("--json", action="store_true", help="Output as JSON")

    # runtime-health
    p_rh = sub.add_parser("runtime-health", help="Check memory layer runtime health")
    p_rh.add_argument("--json", action="store_true", help="Output as JSON")

    # base-refresh
    p_base = sub.add_parser("base-refresh", help="Refresh Obsidian Base view files")
    p_base.add_argument(
        "--force",
        "-f",
        action="store_true",
        help="Force full regeneration (bypasses incremental merge, replaces all views including user views)",
    )

    # doctor
    doctor_p = sub.add_parser("doctor", help="Validate PaperForge setup and configuration")
    doctor_p.add_argument("--json", action="store_true", help="Output JSON")
    doctor_p.add_argument(
        "--reconcile",
        action="store_true",
        help="Run non-destructive upgrade/derived-state reconciliation",
    )
    doctor_p.add_argument(
        "--fix",
        action="store_true",
        help="Auto-heal derived vault state (includes --reconcile) before running checks",
    )
    doctor_p.add_argument(
        "--force",
        action="store_true",
        help="Force reconciliation even when reconcile_epoch is current",
    )


    # setup wizard
    p_setup = sub.add_parser("setup", help="Set up PaperForge in a vault (use --headless for non-interactive)")
    p_setup.add_argument(
        "--headless",
        action="store_true",
        help="Run setup non-interactively (for AI agents or scripts)",
    )
    p_setup.add_argument(
        "--agent",
        metavar="AGENT",
        default=None,
        choices=list(AGENT_PLATFORM_IDS),
        help="AI Agent platform (default: canonical agent_platform)",
    )
    p_setup.add_argument(
        "--system-dir",
        metavar="NAME",
        help="System directory name (default: System)",
    )
    p_setup.add_argument(
        "--resources-dir",
        metavar="NAME",
        help="Resources directory name (default: Resources)",
    )
    p_setup.add_argument(
        "--literature-dir",
        metavar="NAME",
        help="Literature directory name (default: Literature)",
    )
    p_setup.add_argument(
        "--base-dir",
        metavar="NAME",
        help="Base directory name (default: Bases)",
    )
    p_setup.add_argument(
        "--zotero-data",
        metavar="PATH",
        help="Zotero data directory (auto-detect if omitted)",
    )
    p_setup.add_argument(
        "--skip-checks",
        action="store_true",
        help="Skip environment checks (for testing/CI)",
    )
    p_setup.add_argument(
        "--json",
        action="store_true",
        help="Emit the #137 NDJSON machine stream (start/phase/item_result/terminal)",
    )
    p_setup.add_argument(
        "--stream",
        action="store_true",
        help="Explicitly enable #137 NDJSON machine stream",
    )
    p_setup.add_argument(
        "--modular",
        action="store_true",
        help="Use modular setup components (v2.1+)",
    )

    p_skill = sub.add_parser("skill", help="Manage the PaperForge agent skill")
    p_skill_sp = p_skill.add_subparsers(dest="skill_action", required=True)
    p_skill_deploy = p_skill_sp.add_parser("deploy", help="Deploy the paperforge skill into the vault")
    p_skill_deploy.add_argument(
        "--to",
        metavar="DIR",
        default=".agents/skills",
        help="Vault-relative skill directory to deploy into (default: .agents/skills). "
        "Agents choose their harness-native dir, e.g. --to .omp/skills",
    )
    p_skill_deploy.add_argument(
        "--overwrite",
        action="store_true",
        help="Replace an existing paperforge skill dir (used by update)",
    )
    p_skill_deploy.add_argument(
        "--json",
        action="store_true",
        help="Output as JSON",
    )
    p_skill_sync = p_skill_sp.add_parser(
        "sync", help="Safely auto-upgrade deployed paperforge skill if unmodified by user"
    )
    p_skill_sync.add_argument(
        "--to",
        metavar="DIR",
        default=".agents/skills",
        help="Vault-relative skill directory to sync (default: .agents/skills)",
    )
    p_skill_sync.add_argument(
        "--json",
        action="store_true",
        help="Output as JSON",
    )
    p_skill_hub = p_skill_sp.add_parser(
        "sync-hub",
        help="Sync machine-wide Skill Hub (~/.paperforge/skills/paperforge) and auto-update registered Agent installs",
    )
    p_skill_hub.add_argument(
        "--json",
        action="store_true",
        help="Output as JSON",
    )

    # Layer 4 gateway commands
    p_versions = sub.add_parser(
        "versions",
        help="Display-fulltext version authority (discovery/manifest/paths/restore)",
    )
    p_versions_sub = p_versions.add_subparsers(dest="versions_command", required=True)
    p_versions_list = p_versions_sub.add_parser("list", help="List every paper with version manifests")
    p_versions_list.add_argument("--json", action="store_true", help="Output JSON")
    p_versions_show = p_versions_sub.add_parser("show", help="Show one paper's version manifest")
    p_versions_show.add_argument("--key", required=True, metavar="KEY")
    p_versions_show.add_argument("--json", action="store_true", help="Output JSON")
    p_versions_backups = p_versions_sub.add_parser(
        "backups", help="Recognize legacy pre-rebuild backup artifacts"
    )
    p_versions_backups.add_argument("--key", required=True, metavar="KEY")
    p_versions_backups.add_argument("--json", action="store_true", help="Output JSON")
    p_versions_paths = p_versions_sub.add_parser(
        "paths", help="Canonical artifact paths for a version label"
    )
    p_versions_paths.add_argument("--key", required=True, metavar="KEY")
    p_versions_paths.add_argument("--label", default="", metavar="LABEL", help="Version label (default: current)")
    p_versions_paths.add_argument("--json", action="store_true", help="Output JSON")
    p_versions_restore = p_versions_sub.add_parser(
        "restore", help="Restore a version's display fulltext (canonical text untouched; records provenance)",
    )
    p_versions_restore.add_argument("--key", required=True, metavar="KEY")
    p_versions_restore.add_argument("--label", required=True, metavar="LABEL")
    p_versions_restore.add_argument("--json", action="store_true", help="Output JSON")
    p_versions_reset = p_versions_sub.add_parser(
        "reset-live",
        help="Reset display fulltext back to canonical fulltext and clear restore provenance",
    )
    p_versions_reset.add_argument("key_pos", nargs="?", default="", metavar="KEY")
    p_versions_reset.add_argument("--key", default="", metavar="KEY")
    p_versions_reset.add_argument("--json", action="store_true", help="Output JSON")

    p_note = sub.add_parser(
        "note",
        help="Python-authoritative note frontmatter mutation (workflow flags)",
    )
    p_note_sub = p_note.add_subparsers(dest="note_command", required=True)
    p_note_set = p_note_sub.add_parser(
        "set-flag",
        help="Set a boolean workflow flag (do_ocr/analyze) on the canonical note frontmatter",
    )
    p_note_set.add_argument("--key", required=True, metavar="KEY", help="Canonical zotero_key of the paper")
    # No argparse choices: the fail-closed field allowlist lives in the
    # command (own VALIDATION_ERROR), not the parser.
    p_note_set.add_argument("--field", required=True, metavar="FIELD", help="Workflow flag to set (do_ocr | analyze)")
    p_note_set.add_argument(
        "--value", required=True, choices=["true", "false"], help="Boolean value for the flag"
    )
    p_note_set.add_argument("--json", action="store_true", help="Output JSON")
    p_paper_lookup = sub.add_parser("paper-lookup", help="Locate a specific paper through the Layer 4 gateway")
    p_paper_lookup.add_argument(
        "query",
        nargs="?",
        default=None,
        help="Paper identifier, title fragment, author+year, DOI, or alias",
    )
    p_paper_lookup.add_argument("--json", action="store_true", help="Output JSON")
    p_paper_lookup.add_argument("--limit", type=int, default=5, help="Max results (default 5)")
    p_paper_lookup.add_argument(
        "--from-path",
        metavar="PATH",
        help="Resolve a vault-relative note/PDF/workspace path or Base basename to its canonical paper identity",
    )

    p_content_discovery = sub.add_parser("content-discovery", help="Discover content within vault through the Layer 4 gateway")
    p_content_discovery.add_argument("query", help="Topic, domain, or research question for content discovery")
    p_content_discovery.add_argument("--json", action="store_true", help="Output JSON")
    p_content_discovery.add_argument("--limit", type=int, default=5, help="Max results (default 5)")

    p_paper_navigation = sub.add_parser("paper-navigation", help="Navigate paper structure through the Layer 4 gateway")
    p_paper_navigation.add_argument("query", help="Paper identifier or DOI for structural navigation")
    p_paper_navigation.add_argument("--json", action="store_true", help="Output JSON")

    p_scoped_fetch = sub.add_parser("scoped-fetch", help="Fetch paper content scoped by query through the Layer 4 gateway")
    p_scoped_fetch.add_argument("query", help="Paper identifier, title, or scoped query for targeted fetch")
    p_scoped_fetch.add_argument("--json", action="store_true", help="Output JSON")
    p_scoped_fetch.add_argument("--limit", type=int, default=5, help="Max results (default 5)")

    # config (canonical configuration authority, #142)
    p_config = sub.add_parser("config", help="Canonical paperforge.json configuration (Python-owned)")
    p_config_sp = p_config.add_subparsers(dest="config_verb", required=True)
    p_config_list = p_config_sp.add_parser("list", help="List all canonical fields")
    p_config_list.add_argument("--json", action="store_true")
    p_config_get = p_config_sp.add_parser("get", help="Get one canonical field")
    p_config_get.add_argument("key", help="Field key")
    p_config_get.add_argument("--json", action="store_true")
    p_config_set = p_config_sp.add_parser("set", help="Atomically set one canonical field")
    p_config_set.add_argument("key", help="Field key")
    p_config_set.add_argument("value", help="Field value (validated by the field spec)")
    p_config_set.add_argument("--json", action="store_true")
    p_config_unset = p_config_sp.add_parser("unset", help="Atomically remove a stored field")
    p_config_unset.add_argument("key", help="Field key")
    p_config_unset.add_argument("--json", action="store_true")
    p_config_validate = p_config_sp.add_parser("validate", help="Classify configuration state")
    p_config_validate.add_argument("--json", action="store_true")
    p_config_paths = p_config_sp.add_parser("paths", help="Resolved path inventory")
    p_config_paths.add_argument("--json", action="store_true")
    p_config_init = p_config_sp.add_parser("init", help="Create canonical config from defaults (idempotent)")
    p_config_init.add_argument("--json", action="store_true")
    p_config_migrate = p_config_sp.add_parser("migrate", help="Explicit legacy migration")
    p_config_migrate.add_argument("--dry-run", action="store_true", help="Preview without writing")
    p_config_migrate.add_argument("--json", action="store_true")
    p_config_lock_set = p_config_sp.add_parser("main-pdf-set", help="Lock a paper's main-PDF locator (ocr_main_pdfs)")
    p_config_lock_set.add_argument("key", help="Paper (zotero) key")
    p_config_lock_set.add_argument("locator", help="Main-PDF locator, e.g. storage:ATTKEY/file.pdf")
    p_config_lock_set.add_argument("--json", action="store_true")
    p_config_lock_get = p_config_sp.add_parser("main-pdf-get", help="Read one paper's main-PDF lock")
    p_config_lock_get.add_argument("key", help="Paper (zotero) key")
    p_config_lock_get.add_argument("--json", action="store_true")
    p_config_lock_unset = p_config_sp.add_parser("main-pdf-unset", help="Remove a paper's main-PDF lock")
    p_config_lock_unset.add_argument("key", help="Paper (zotero) key")
    p_config_lock_unset.add_argument("--json", action="store_true")
    p_config_lock_list = p_config_sp.add_parser("main-pdf-list", help="List all main-PDF locks")
    p_config_lock_list.add_argument("--json", action="store_true")

    # probe
    # ── reconcile (#166 / T5) ──
    p_reconcile = sub.add_parser("reconcile", help="Deficit read model — pure derivation + next_actions channel (#159)")
    p_reconcile.add_argument("--scope", choices=["all", "papers"], default="all", help="Observe scope (papers needs --key)")
    p_reconcile.add_argument("--key", action="append", default=[], metavar="KEY", help="Paper key (repeatable)")
    p_reconcile.add_argument("--json", action="store_true", help="Output as JSON")

    # ── action family (#163 / T2) ──
    p_action = sub.add_parser("action", help="Declarative action registry + runner (#145)")
    action_sub = p_action.add_subparsers(dest="action_verb", required=True)
    p_action_list = action_sub.add_parser("list", help="List registered actions")
    p_action_list.add_argument("--json", action="store_true", help="Output as JSON")
    p_action_describe = action_sub.add_parser("describe", help="Current descriptor for one action (includes preflight)")
    p_action_describe.add_argument("action_id", help="Registered action id")
    p_action_describe.add_argument("--json", action="store_true", help="Output as JSON")
    p_action_run = action_sub.add_parser("run", help="Run one action (preflight + confirmation gate + handler)")
    p_action_run.add_argument("action_id", help="Registered action id")
    p_action_run.add_argument("--scope", choices=["all", "papers"], default="all", help="Request scope kind (papers needs --key)")
    p_action_run.add_argument("--key", action="append", default=[], metavar="KEY", help="Paper key (papers scope; repeatable)")
    p_action_run.add_argument("--keys-file", default=None, metavar="PATH",
                              help="File of paper keys (one per line / whitespace / comma separated; CRLF and BOM tolerated — P0-4)")
    p_action_run.add_argument("--confirm", default=None, help="Exact action id to confirm (confirmation-required actions)")
    p_action_run.add_argument("--redo", action="store_true", help="Replace OCR for explicitly selected papers (may incur provider charges)")
    p_action_run.add_argument("--plan-token", default=None, help="Optional plan authorization token from preflight/dry-run")
    # T2 shipped --follow none; T6 (#167) adds auto: automatic-local
    # descendants run inline, remote/destructive stay pending.
    p_action_run.add_argument("--follow", choices=["none", "auto"], default="none",
                              help="Follow-up mode: auto runs automatic-local descendants inline")
    p_action_run.add_argument("--json", action="store_true", help="Output as JSON")
    p_action_run.add_argument("--stream", action="store_true", help="Force #137 NDJSON machine stream")
    p_action_preflight = action_sub.add_parser(
        "preflight", help="Observe availability + per-paper applicability WITHOUT executing (M2-C)"
    )
    p_action_preflight.add_argument("action_id", help="Registered action id")
    p_action_preflight.add_argument("--scope", choices=["all", "papers"], default="all",
                                    help="Request scope kind (papers needs --key)")
    p_action_preflight.add_argument("--key", action="append", default=[], metavar="KEY",
                                    help="Paper key (papers scope; repeatable)")
    p_action_preflight.add_argument("--keys-file", default=None, metavar="PATH",
                                    help="File of paper keys (CRLF/BOM tolerated, deduped)")
    p_action_preflight.add_argument("--json", action="store_true", help="Output as JSON")

    # ── auth family (#173 / C1) ──
    p_auth = sub.add_parser("auth", help="Credential authority (keyring + canonical env)")
    auth_sub = p_auth.add_subparsers(dest="auth_verb", required=True)
    p_auth_status = auth_sub.add_parser("status", help="Report credential availability/source")
    p_auth_status.add_argument("kind", nargs="?", choices=["ocr", "embedding", "easyscholar"], help="Check one kind (default: vault profiles)")
    p_auth_status.add_argument("--profile", default=None, help="Profile id (default)")
    p_auth_status.add_argument("--json", action="store_true", help="Output as JSON")
    p_auth_set = auth_sub.add_parser("set", help="Store a secret in the keyring (never argv)")
    p_auth_set.add_argument("kind", choices=["ocr", "embedding", "easyscholar"])
    p_auth_set.add_argument("--profile", default=None, help="Profile id (default)")
    p_auth_set.add_argument("--stdin", action="store_true", help="Read the secret from stdin (non-TTY)")
    p_auth_set.add_argument("--replace", action="store_true", help="Replace an existing different value")
    p_auth_set.add_argument("--json", action="store_true", help="Output as JSON")
    p_auth_delete = auth_sub.add_parser("delete", help="Delete the keyring entry")
    p_auth_delete.add_argument("kind", choices=["ocr", "embedding", "easyscholar"])
    p_auth_delete.add_argument("--profile", default=None, help="Profile id (default)")
    p_auth_delete.add_argument("--yes", action="store_true", help="Confirm deletion (noninteractive)")
    p_auth_delete.add_argument("--json", action="store_true", help="Output as JSON")
    p_auth_migrate = auth_sub.add_parser("migrate", help="Migrate legacy credentials once (never a runtime fallback)")
    p_auth_migrate.add_argument("--from", dest="source", required=True,
                                choices=["dotenv", "environment", "windows-registry"],
                                help="Legacy source to read")
    p_auth_migrate.add_argument("--dry-run", action="store_true", help="Discover only; never store or scrub")
    p_auth_migrate.add_argument("--replace", action="store_true", help="Replace different existing values")
    p_auth_migrate.add_argument("--kind", choices=["ocr", "embedding"], default=None,
                                help="Force target kind for all discovered entries")
    p_auth_migrate.add_argument("--profile", default=None, help="Target profile (default)")
    p_auth_migrate.add_argument("--json", action="store_true", help="Output as JSON")

    p_probe = sub.add_parser("probe", help="Probe a module's capability state")
    p_probe.add_argument(
        "probe_module",
        choices=["installation", "help", "library", "ocr", "memory", "maintenance", "lineage", "all"],
        help="Module to probe (installation, library, ocr, memory, help, maintenance, or all)",
    )
    p_probe.add_argument(
        "--json",
        action="store_true",
        help="Output as schema-v1 capability envelope JSON",
    )
    p_probe.add_argument(
        "--last-operation-exit-code",
        type=int,
        default=None,
        metavar="CODE",
        help="Last operation exit code for library sync failure probe",
    )
    p_probe.add_argument(
        "--expected-version",
        help="Expected PaperForge package version; installation probe reports a mismatch",
    )
    p_probe.add_argument(
        "--min-engine-version",
        help="Minimum compatible PaperForge engine version declared by the client",
    )


    # Runtime lifecycle is independent of any Obsidian vault.
    p_runtime = sub.add_parser(
        "runtime",
        help="Install, update, repair, or inspect the managed PaperForge runtime",
    )
    runtime_sub = p_runtime.add_subparsers(dest="runtime_action", required=True)
    for action, description in (
        ("install", "Install the PaperForge runtime if it is not already ready"),
        ("update", "Install the version matching this PaperForge CLI"),
        ("repair", "Build and verify a fresh runtime without changing the active one on failure"),
    ):
        command = runtime_sub.add_parser(action, help=description)
        command.add_argument("--expected-version", metavar="VERSION")
        command.add_argument("--min-engine-version", metavar="VERSION")
        command.add_argument("--base-python", metavar="PYTHON")
        command.add_argument("--wheel", metavar="WHEEL", help="Install an explicit .whl file")
        command.add_argument("--json", action="store_true", help="Output result as JSON")

    p_runtime_status = runtime_sub.add_parser(
        "status", help="Report the active managed runtime without changing it"
    )
    p_runtime_status.add_argument("--expected-version", metavar="VERSION")
    p_runtime_status.add_argument("--min-engine-version", metavar="VERSION")
    p_runtime_status.add_argument("--base-python", metavar="PYTHON")
    p_runtime_status.add_argument("--json", action="store_true", help="Output result as JSON")

    p_zotero = sub.add_parser("zotero", help="Inspect Zotero data directory and collections directly from zotero.sqlite")
    zot_sub = p_zotero.add_subparsers(dest="zotero_action", required=True)
    p_zot_detect = zot_sub.add_parser("detect", help="Auto-detect Zotero data directory & list collections")
    p_zot_detect.add_argument("--path", default=None, help="Explicit Zotero data directory path")
    p_zot_detect.add_argument("--json", action="store_true", help="Output result as JSON")

    p_migrate_storage = sub.add_parser(
        "migrate-storage",
        help="Move engine data from System/PaperForge to hidden .paperforge/ and materialize per-paper assets",
    )
    p_migrate_storage.add_argument("--dry-run", action="store_true", help="Preview changes without modifying files")
    p_migrate_storage.add_argument("--json", action="store_true", help="Output JSON")

    p_upgrade = sub.add_parser(
        "upgrade",
        help="Inspect cross-version vault state (A/B/C), run <3s fast cutover, heal progressively, or rollback",
    )
    p_upgrade.add_argument("--plan", action="store_true", help="Read-only inspection plan (default)")
    p_upgrade.add_argument(
        "--fast-summary",
        action="store_true",
        help="With --plan, skip full note/OCR/cleanup directory walks for sub-second startup checks",
    )
    p_upgrade.add_argument("--dry-run", action="store_true", help="Preview upgrade plan without writing disk")
    p_upgrade.add_argument("--apply", action="store_true", help="Apply safe migrations with pre-flight backups")
    p_upgrade.add_argument("--fast-cutover", action="store_true", help="Perform O(1) <3s structural cutover and defer per-paper healing")
    p_upgrade.add_argument("--defer-heavy-dirs", action="store_true", help="Defer heavy indexed ocr/trash subdirs during Phase-1 fast cutover for zero UI freeze")
    p_upgrade.add_argument("--heal", action="store_true", help="Run background/JIT progressive healing batch")
    p_upgrade.add_argument("--refresh-assets", action="store_true", help="Run bounded low-priority local background asset maintenance with failure backoff (zero remote cost)")
    p_upgrade.add_argument("--reset-backoff", action="store_true", help="With --refresh-assets, clear previous background failure backoff and circuit breakers")
    p_upgrade.add_argument("--page-cache-audit-only", action="store_true", help="With --heal, prepare a page-cache cleanup preview without running other migrations")
    p_upgrade.add_argument("--priority-key", metavar="KEY", help="Prioritize one paper key for JIT healing")
    p_upgrade.add_argument("--limit", type=int, help="Max workspaces per progressive healing batch")
    p_upgrade.add_argument("--rollback", action="store_true", help="One-click rollback to pre-upgrade snapshot")
    p_upgrade.add_argument("--backfill-ocr", action="store_true", help="Locally rebuild derived OCR layers from intact result.json")
    p_upgrade.add_argument("--quarantine-residuals", action="store_true", help="Move all confirmed leftover candidates into .paperforge/trash/")
    p_upgrade.add_argument("--quarantine-ids", metavar="IDS", help="Comma-separated cleanup candidate IDs to quarantine")
    p_upgrade.add_argument("--quarantine-only", action="store_true", help="Quarantine selected residual items only without running storage cutover")
    p_upgrade.add_argument("--no-rebuild-db", action="store_true", help="Skip SQLite workspace_registry/ocr_catalog sync")
    p_upgrade.add_argument(
        "--zotero-source-mode",
        choices=["sqlite", "bbt"],
        default=None,
        help="Atomically commit Zotero source mode alongside vault cutover",
    )
    p_upgrade.add_argument(
        "--zotero-selected-collections",
        metavar="JSON",
        default=None,
        help="JSON list of Zotero collection keys (or '[\"*\"]') to commit alongside cutover",
    )
    p_upgrade.add_argument(
        "--zotero-data-dir",
        metavar="PATH",
        default=None,
        help="Zotero data directory path to commit alongside cutover",
    )
    p_upgrade.add_argument("--json", action="store_true", help="Output JSON")

    p_engine = sub.add_parser(
        "engine",
        help="Unified VaultEngine SQLite SSOT operations (status / sync-registry / rebuild-db)",
    )
    p_engine_sub = p_engine.add_subparsers(dest="engine_verb", required=True)
    for eng_verb, eng_help in (
        ("status", "Show vault-manifest and engine state"),
        ("sync-ocr-plan", "Refresh missing OCR source evidence without uploading PDFs"),
        ("sync-registry", "Sync workspace_registry and ocr_catalog tables in paperforge.db"),
        ("rebuild-db", "Rebuild paperforge.db from per-paper plaintext truths after backup"),
    ):
        p_ev = p_engine_sub.add_parser(eng_verb, help=eng_help)
        p_ev.add_argument("--json", action="store_true", help="Output JSON")

    p_ann = sub.add_parser("annotations", help="Non-destructive Zotero-style sidecar PDF annotations")
    p_ann_sub = p_ann.add_subparsers(dest="ann_verb", required=True)

    p_ann_info = p_ann_sub.add_parser("pdf-info", help="Get canonical PDF path, SHA-256, and annotations")
    p_ann_info.add_argument("key", help="Canonical Zotero paper key")
    p_ann_info.add_argument("--json", action="store_true", help="Output JSON")

    p_ann_list = p_ann_sub.add_parser("list", help="List active annotations for a paper")
    p_ann_list.add_argument("key", help="Canonical Zotero paper key")
    p_ann_list.add_argument("--json", action="store_true", help="Output JSON")

    p_ann_add = p_ann_sub.add_parser("add", help="Add a highlight/markup/area/note annotation")
    p_ann_add.add_argument("key", help="Canonical Zotero paper key")
    p_ann_add.add_argument("--page", type=int, required=True, help="1-based physical page number")
    p_ann_add.add_argument("--rects-json", required=True, help="JSON list of normalized [x0,y0,x1,y1] boxes")
    p_ann_add.add_argument(
        "--kind",
        default="highlight",
        choices=["highlight", "underline", "strikethrough", "area", "note", "textbox", "shape", "ink", "margin"],
    )
    p_ann_add.add_argument(
        "--color",
        default="yellow",
        choices=["yellow", "green", "blue", "pink", "red", "purple", "ink", "gray", "transparent"],
    )
    p_ann_add.add_argument("--intent", default="general", choices=["evidence", "question", "method", "quote", "general"])
    p_ann_add.add_argument("--exact-text", default="", help="Selected exact text")
    p_ann_add.add_argument("--comment", default="", help="Annotation comment")
    p_ann_add.add_argument("--tags-json", default="[]", help="JSON list of tags")
    p_ann_add.add_argument("--style-json", default="{}", help="JSON object describing markup style and geometry")
    p_ann_add.add_argument("--json", action="store_true", help="Output JSON")

    p_ann_upd = p_ann_sub.add_parser("update", help="Update an existing annotation")
    p_ann_upd.add_argument("key", help="Canonical Zotero paper key")
    p_ann_upd.add_argument("ann_id", help="Annotation ID")
    p_ann_upd.add_argument(
        "--color",
        default=None,
        choices=["yellow", "green", "blue", "pink", "red", "purple", "ink", "gray", "transparent"],
    )
    p_ann_upd.add_argument("--intent", default=None, choices=["evidence", "question", "method", "quote", "general"])
    p_ann_upd.add_argument("--comment", default=None, help="Updated comment")
    p_ann_upd.add_argument("--tags-json", default=None, help="JSON list of tags")
    p_ann_upd.add_argument("--style-json", default=None, help="JSON object describing updated markup style")
    p_ann_upd.add_argument("--rects-json", default=None, help="Updated JSON list of normalized [x0,y0,x1,y1] boxes")
    p_ann_upd.add_argument("--json", action="store_true", help="Output JSON")

    p_ann_del = p_ann_sub.add_parser("delete", help="Delete an annotation")
    p_ann_del.add_argument("key", help="Canonical Zotero paper key")
    p_ann_del.add_argument("ann_id", help="Annotation ID")
    p_ann_del.add_argument("--json", action="store_true", help="Output JSON")

    p_ann_pro = p_ann_sub.add_parser("promote", help="Promote an annotation into reading-log.jsonl")
    p_ann_pro.add_argument("key", help="Canonical Zotero paper key")
    p_ann_pro.add_argument("ann_id", help="Annotation ID")
    p_ann_pro.add_argument("--usage", default="evidence", help="Research usage category")
    p_ann_pro.add_argument("--project", default="", help="Optional project name")
    p_ann_pro.add_argument("--json", action="store_true", help="Output JSON")

    p_ann_prev = p_ann_sub.add_parser("fulltext-preview", help="Read internal OCR text for diagnostic preview")
    p_ann_prev.add_argument("key", help="Canonical Zotero paper key")
    p_ann_prev.add_argument("--max-chars", type=int, default=80000, help="Max characters to return")
    p_ann_prev.add_argument("--json", action="store_true", help="Output JSON")

    p_ann_am = p_ann_sub.add_parser("agent-mark", help="Ground quote/figure in PDF and create an AI annotation")
    p_ann_am.add_argument("key", help="Canonical Zotero paper key")
    p_ann_am.add_argument("--quote", default="", help="Verbatim sentence or phrase from the paper")
    p_ann_am.add_argument("--figure-id", default="", help="Optional OCR figure/table ID (e.g. figure_001)")
    p_ann_am.add_argument("--page-hint", type=int, default=None, help="Optional 1-based physical page hint")
    p_ann_am.add_argument("--section-hint", default="", help="Optional section title hint")
    p_ann_am.add_argument("--comment", default="", help="Insightful review comment or analytical note")
    p_ann_am.add_argument("--color", default="purple", choices=["yellow", "green", "blue", "red", "purple"])
    p_ann_am.add_argument("--lens", default="skeleton", help="Annotation lens (skeleton|methods|critique|custom)")
    p_ann_am.add_argument("--tags-json", default="[]", help="JSON list of tags")
    p_ann_am.add_argument("--json", action="store_true", help="Output JSON")

    p_ann_aa = p_ann_sub.add_parser("agent-apply", help="Batch-ground and apply AI annotations with quality & dedup guardrails")
    p_ann_aa.add_argument("key", help="Canonical Zotero paper key")
    p_ann_aa.add_argument("--items-json", default="", help="JSON array (or {items:[...]}) of annotation specs")
    p_ann_aa.add_argument("--input", default="", help="JSON file path or '-' for stdin")
    p_ann_aa.add_argument("--lens", default="skeleton", help="Default lens (skeleton|methods|critique|custom)")
    p_ann_aa.add_argument("--replace-lens", action="store_true", help="Clear existing AI annotations for this lens before applying")
    p_ann_aa.add_argument("--max-items", type=int, default=15, help="Max annotations to create in one batch (1..25)")
    p_ann_aa.add_argument("--dry-run", action="store_true", help="Pre-verify quotes/anchors without writing to disk or DB")
    p_ann_aa.add_argument("--strict", action="store_true", help="Reject ambiguous or unverified anchors instead of falling back")
    p_ann_aa.add_argument("--json", action="store_true", help="Output JSON")

    p_ann_adopt = p_ann_sub.add_parser("adopt", help="Adopt an agent annotation into user annotations")
    p_ann_adopt.add_argument("key", help="Canonical Zotero paper key")
    p_ann_adopt.add_argument("ann_id", help="Annotation ID")
    p_ann_adopt.add_argument("--json", action="store_true", help="Output JSON")

    p_ann_ca = p_ann_sub.add_parser("clear-agent", help="Clear agent review annotations while preserving user highlights")
    p_ann_ca.add_argument("key", help="Canonical Zotero paper key")
    p_ann_ca.add_argument("--lens", default="", help="Optional lens filter")
    p_ann_ca.add_argument("--json", action="store_true", help="Output JSON")

    p_mc = sub.add_parser("memory-card", help="Living Paper Memory Cards & Base table snapshots")
    p_mc_sub = p_mc.add_subparsers(dest="mc_verb", required=True)

    p_mc_get = p_mc_sub.add_parser("get", help="Read living memory card for a paper")
    p_mc_get.add_argument("key", help="Canonical Zotero paper key")
    p_mc_get.add_argument("--json", action="store_true", help="Output JSON")

    p_mc_ref = p_mc_sub.add_parser("refine", help="Synthesize/update one cognitive facet of a paper")
    p_mc_ref.add_argument("key", help="Canonical Zotero paper key")
    p_mc_ref.add_argument("--facet", default="", help="Facet slug (e.g. overview, idea_logic, methods_params, research_craft, critique_limits, my_connection)")
    p_mc_ref.add_argument("--content", default="", help="Synthesized refined memory text")
    p_mc_ref.add_argument("--input", default="", metavar="PATH", help="Read content or JSON {facet, content} from file path or '-' for stdin")
    p_mc_ref.add_argument("--json", action="store_true", help="Output JSON")

    p_mc_hist = p_mc_sub.add_parser("history", help="Inspect revision snapshots for a paper memory card")
    p_mc_hist.add_argument("key", help="Canonical Zotero paper key")
    p_mc_hist.add_argument("--facet", default="", help="Optional facet filter")
    p_mc_hist.add_argument("--json", action="store_true", help="Output JSON")

    p_mc_clr = p_mc_sub.add_parser("clear", help="Clear a facet (or all facets) from a paper memory card")
    p_mc_clr.add_argument("key", help="Canonical Zotero paper key")
    p_mc_clr.add_argument("--facet", default="", help="Optional facet filter")
    p_mc_clr.add_argument("--json", action="store_true", help="Output JSON")

    p_mc_snap = p_mc_sub.add_parser("base-snapshot", help="Fast read-only snapshot for Obsidian Base views")
    p_mc_snap.add_argument("--json", action="store_true", help="Output JSON")

    p_daemon = sub.add_parser("daemon", help="Run persistent stdio JSON-RPC daemon for low-latency IPC")
    p_daemon.add_argument("--stdio", action="store_true", default=True, help="Serve JSON-RPC over stdin/stdout")
    p_daemon.add_argument("--idle-timeout", type=int, default=300, metavar="SEC",
                          help="Auto-exit after SEC seconds idle (default: 300; 0 disables)")
    p_daemon.add_argument("--parent-pid", type=int, default=None, metavar="PID",
                          help="Optional host process PID to monitor (exits cleanly if parent dies)")

    # index (unified incremental OCR -> Memory -> Embedding)
    p_index = sub.add_parser("index", help="Unified incremental paper indexing (OCR + Memory + Embedding)")
    p_index.add_argument("--key", action="append", dest="keys", metavar="KEY", help="Target Zotero key (repeatable)")
    p_index.add_argument("--all", action="store_true", dest="index_all", help="Target all papers in the library")
    p_index.add_argument("--dry-run", action="store_true", help="Preview plan, OCR page count, and upload scope without executing")
    p_index.add_argument("--confirm", "--yes", action="store_true", dest="confirm", help="Confirm remote OCR/embedding upload execution")
    p_index.add_argument("--plan-token", default=None, help="Bind execution to a specific plan_token from --dry-run")
    p_index.add_argument("--json", action="store_true", help="Output PFResult JSON")
    return parser

# ---------------------------------------------------------------------------
# OCR doctor command (kept for backward compat / test patching)
# ---------------------------------------------------------------------------
def _cmd_ocr_doctor(vault: Path, args: argparse.Namespace) -> int:
    """Handle `paperforge ocr doctor` and `paperforge ocr doctor --live`."""
    import os as _os

    from paperforge import __version__ as _PF_VER
    from paperforge.core.errors import ErrorCode
    from paperforge.core.result import PFError, PFResult
    from paperforge.credentials import CredentialError
    from paperforge.ocr_diagnostics import ocr_doctor

    json_output = bool(getattr(args, "json", False))
    try:
        result = ocr_doctor(config=None, live=bool(getattr(args, "live", False)))
    except CredentialError as exc:
        _cred_code_map = {
            "credential.missing": ErrorCode.CREDENTIAL_MISSING,
            "credential.backend_unavailable": ErrorCode.CREDENTIAL_BACKEND_UNAVAILABLE,
            "credential.backend_locked": ErrorCode.CREDENTIAL_BACKEND_LOCKED,
            "credential.permission_denied": ErrorCode.CREDENTIAL_PERMISSION_DENIED,
            "credential.backend_error": ErrorCode.CREDENTIAL_BACKEND_ERROR,
        }
        failed = PFResult(
            ok=False,
            command="ocr.doctor",
            version=_PF_VER,
            error=PFError(
                code=_cred_code_map.get(exc.code, ErrorCode.CREDENTIAL_BACKEND_ERROR),
                message=str(exc),
                details=dict(exc.details),
            ),
        )
        if json_output:
            print(failed.to_json())
        else:
            print("OCR Doctor — Level 1 diagnostic")
            print("-" * 40)
            print(f"[FAIL] Level 1: {failed.error.message if failed.error else str(exc)}")
            fix_msg = "Set PAPERFORGE_CREDENTIAL_OCR__DEFAULT or configure an OS keyring backend (`paperforge auth status ocr`)."
            if _os.environ.get("PADDLEOCR_TOKEN") or _os.environ.get("PADDLEOCR_API_TOKEN"):
                fix_msg = (
                    "Canonical env var PAPERFORGE_CREDENTIAL_OCR__DEFAULT is used at runtime (not PADDLEOCR_TOKEN). "
                    + fix_msg
                )
            print(f"[FIX]  {fix_msg}")
        return 1

    level = result.get("level", 0)
    passed = bool(result.get("passed", False))

    if json_output:
        res = PFResult(
            ok=passed,
            command="ocr.doctor",
            version=_PF_VER,
            data=result,
            error=None
            if passed
            else PFError(
                code=ErrorCode.VALIDATION_ERROR,
                message=str(result.get("error") or "OCR check failed"),
            ),
        )
        print(res.to_json())
        return 0 if passed else 1

    print(f"OCR Doctor — Level {level} diagnostic")
    print("-" * 40)
    if passed:
        print(f"[PASS] {result.get('message', 'All checks passed')}")
        return 0
    else:
        print(f"[FAIL] Level {level}: {result.get('error', 'Unknown failure')}")
        print(f"[FIX]  {result.get('fix', 'No fix suggestion available')}")
        if result.get("raw_response"):
            print(f"[RAW]  {result['raw_response'][:200]}...")
        return 1


# ---------------------------------------------------------------------------
# Main entry point
# ---------------------------------------------------------------------------
def main(argv: list[str] | None = None) -> int:
    """CLI entry point with per-command phase timing (stderr only)."""
    for _stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(_stream, "reconfigure"):
            try:
                _stream.reconfigure(encoding="utf-8")
            except Exception:  # noqa: BLE001
                pass

    from paperforge.core import timing

    timing.reset()
    try:
        return _run_cli(argv)
    finally:
        timing.emit_total()


def _run_cli(argv: list[str] | None = None) -> int:
    """CLI entry point. Returns integer exit code (0 = success)."""
    if argv is None:
        argv = sys.argv[1:]

    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command is None:
        parser.print_help()
        return 1

    from paperforge.core import timing

    timing.set_command(str(args.command))
    if args.command == "daemon":
        from paperforge.commands.daemon import run as run_daemon

        configure_logging(verbose=getattr(args, "verbose", False))
        return run_daemon(args)

    if args.command == "runtime":
        configure_logging(verbose=getattr(args, "verbose", False))
        return _run_runtime_command(args)

    if args.command == "zotero":
        from paperforge import __version__ as _PF_VER
        from paperforge.adapters.zotero_sqlite import (
            auto_detect_zotero_data_dir,
            list_zotero_collections,
        )
        from paperforge.core.result import PFResult

        raw_path = getattr(args, "path", None)
        zdir = Path(raw_path).expanduser() if raw_path else auto_detect_zotero_data_dir()
        if zdir is None or not (zdir / "zotero.sqlite").is_file():
            payload = {
                "found": False,
                "zotero_dir": str(zdir) if zdir else "",
                "total_papers": 0,
                "collections": [],
            }
        else:
            payload = list_zotero_collections(zdir)
        res = PFResult(ok=True, command="zotero detect", version=_PF_VER, data=payload)
        if getattr(args, "json", False):
            print(res.to_json())
        else:
            print(f"found={payload['found']} dir={payload['zotero_dir']} papers={payload['total_papers']}")
        return 0

    # Resolve/import worker modules only for commands that actually need them.
    lightweight_commands = {
        "paths", "sync", "ocr", "status", "deep-reading", "deep-finalize",
        "context", "repair", "dashboard", "memory", "embed", "retrieve", "related",
        "query-plan", "prune", "paper-status", "paper-context", "reading-log",
        "project-log", "search", "agent-context", "runtime-health", "doctor",
        "setup", "selection-sync", "index-refresh", "base-refresh", "read",
        "paper-lookup", "content-discovery", "paper-navigation", "scoped-fetch",
        "probe", "inspect", "migrate-storage", "annotations", "memory-card", "view-pdf",
    }
    if args.command in lightweight_commands:
        _resolve_pipeline()
    worker_import_commands = {"status", "deep-reading", "ocr", "selection-sync", "index-refresh", "base-refresh"}
    if args.command in worker_import_commands:
        _import_worker_functions()

    # Resolve vault
    try:
        vault = resolve_vault(cli_vault=args.vault)
    except FileNotFoundError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    args.vault_path = vault

    # Fail-closed config loading: domain commands never operate on guessed
    # paths.  config/setup/probe/upgrade/engine handle their own missing-config states.
    config_tolerant_commands = frozenset({"config", "setup", "probe", "auth", "action", "skill", "upgrade", "engine"})
    try:
        snapshot = load_config(vault)
        args.cfg = {key: str(cv.value).lower() if isinstance(cv.value, bool) else str(cv.value)
                    for key, cv in snapshot.values.items()}
        args.paths = resolve_paths(vault, snapshot)
    except ConfigError as exc:
        if args.command in config_tolerant_commands:
            args.cfg = None
            args.paths = None
        else:
            from paperforge.core.errors import ErrorCode as _EC
            from paperforge.core.result import PFError as _PFE
            from paperforge.core.result import PFResult as _PFR

            message = exc.code
            suggestions = []
            if exc.code == "config.not_found":
                suggestions.append("run 'paperforge config init' or 'paperforge setup'")
            if exc.code == "config.migration_required":
                suggestions.append("run 'paperforge config migrate --dry-run' to preview")
            result = _PFR(
                ok=False,
                command=args.command,
                version=__import__("paperforge", fromlist=["__version__"]).__version__,
                error=_PFE(
                    code=_EC.VALIDATION_ERROR,
                    message=message,
                    details={"config_code": exc.code, **dict(exc.details)},
                    suggestions=suggestions,
                ),
            )
            # #137: stdout carries MACHINE output only - a JSON-mode caller
            # must receive the structured PFResult on stdout, never stderr.
            if getattr(args, "json", False):
                print(result.to_json())
            else:
                text = f"{message} ({'; '.join(suggestions)})" if suggestions else message
                print(text, file=sys.stderr)
            return 1

    # Configure logging before command dispatch
    configure_logging(verbose=getattr(args, "verbose", False))

    # -----------------------------------------------------------------------
    # Command dispatch
    # -----------------------------------------------------------------------
    if args.command == "paths":
        return _cmd_paths(vault, args)

    if args.command == "config":
        from paperforge.commands.config import run as run_config

        return run_config(args)

    # New unified commands
    if args.command == "sync":
        from paperforge.commands import sync

        return sync.run(args)

    # OCR — handle both new unified and old subcommand styles
    if args.command == "ocr":
        ocr_action = getattr(args, "ocr_action", None)
        if ocr_action == "doctor":
            # Backward compat: old ocr doctor subcommand
            return _cmd_ocr_doctor(vault, args)
        # New unified ocr (or ocr run)
        from paperforge.commands import ocr

        return ocr.run(args)

    # Backward compat: old selection-sync and index-refresh
    if args.command == "selection-sync":
        from paperforge.commands import sync

        args.selection = True
        args.index = False
        return sync.run(args)

    if args.command == "index-refresh":
        from paperforge.commands import sync

        args.selection = False
        args.index = True
        return sync.run(args)

    # Other commands delegate to their modules
    if args.command == "status":
        from paperforge.commands import status

        return status.run(args)

    if args.command == "deep-reading":
        from paperforge.commands import deep

        return deep.run(args)

    if args.command == "deep-finalize":
        from paperforge.commands import finalize

        return finalize.run(args)

    if args.command == "context":
        from paperforge.commands import context

        return context.run(args)

    if args.command == "repair":
        from paperforge.commands import repair

        return repair.run(args)

    if args.command == "dashboard":
        from paperforge.commands import dashboard

        return dashboard.run(args)

    if args.command == "index":
        from paperforge import __version__ as _PF_VER
        from paperforge.core.errors import ErrorCode
        from paperforge.core.result import PFError, PFResult
        from paperforge.services.index_pipeline import plan_index_run, run_index_pipeline

        req_keys = list(getattr(args, "keys", None) or [])
        use_all = bool(getattr(args, "index_all", False))
        dry_run = bool(getattr(args, "dry_run", False))
        confirmed = bool(getattr(args, "confirm", False))
        plan_token = getattr(args, "plan_token", None)
        as_json = bool(getattr(args, "json", False))

        if not dry_run and not use_all and not req_keys:
            msg = "Specify --key <KEY> or --all (or pass --dry-run to preview the library)."
            if as_json:
                print(
                    PFResult(
                        ok=False,
                        command="index",
                        version=_PF_VER,
                        error=PFError(code=ErrorCode.ACTION_SCOPE_INVALID, message=msg),
                    ).to_json()
                )
            else:
                print(msg, file=sys.stderr)
            return 2

        scope_keys = None if (use_all or not req_keys) else req_keys
        try:
            if dry_run:
                plan = plan_index_run(vault, keys=scope_keys)
                if as_json:
                    print(PFResult(ok=True, command="index", version=_PF_VER, data=plan).to_json())
                else:
                    print(
                        f"Index plan: selected={plan['total_selected']}, needs_ocr={len(plan['needs_ocr_keys'])} "
                        f"({plan['needs_ocr_pages']}p), skip_ocr={len(plan['skip_ocr_keys'])}, "
                        f"target={plan['target_label']}, plan_token={plan['plan_token']}"
                    )
                return 0

            plan_preview = plan_index_run(vault, keys=scope_keys)
            if plan_preview.get("requires_remote_upload") and not (
                confirmed and str(plan_token or "").strip()
            ):
                msg = (
                    f"Confirmation and plan_token required before remote upload: {plan_preview['upload_disclosure']} "
                    f"Re-run with --confirm --plan-token {plan_preview['plan_token']}."
                )
                if as_json:
                    print(
                        PFResult(
                            ok=False,
                            command="index",
                            version=_PF_VER,
                            data=plan_preview,
                            error=PFError(
                                code=ErrorCode.ACTION_CONFIRMATION_REQUIRED,
                                message=msg,
                                details={"plan_token": plan_preview["plan_token"]},
                            ),
                        ).to_json()
                    )
                else:
                    print(msg, file=sys.stderr)
                return 3

            outcome = run_index_pipeline(
                vault,
                keys=scope_keys,
                expected_plan_token=plan_token,
                require_plan_token_for_remote=True,
            )
            ok = bool(outcome.get("ok"))
            err_code_str = str(outcome.get("error_code") or "")
            code_map = {
                "credential.missing": ErrorCode.CREDENTIAL_MISSING,
                "action.cancelled": ErrorCode.ACTION_CANCELLED,
                "action.busy": ErrorCode.ACTION_BUSY,
                "action.confirmation_required": ErrorCode.ACTION_CONFIRMATION_REQUIRED,
                "precondition.failed": ErrorCode.PRECONDITION_FAILED,
            }
            if as_json:
                err = (
                    None
                    if ok
                    else PFError(
                        code=code_map.get(err_code_str, ErrorCode.PARTIAL_FAILURE),
                        message=str(outcome.get("message") or "Incremental index run incomplete"),
                    )
                )
                print(
                    PFResult(
                        ok=ok,
                        command="index",
                        version=_PF_VER,
                        data=outcome,
                        successful_keys=outcome.get("successful_keys", []),
                        error=err,
                    ).to_json()
                )
            else:
                print(
                    f"Index finished: ok={ok}, succeeded={len(outcome.get('successful_keys', []))}, "
                    f"failed={len(outcome.get('failed_keys', []))}"
                )
            if ok:
                return 0
            if err_code_str == "action.cancelled":
                return 130
            if err_code_str == "action.confirmation_required":
                return 3
            return 1
        except (FileNotFoundError, ValueError) as exc:
            if as_json:
                print(
                    PFResult(
                        ok=False,
                        command="index",
                        version=_PF_VER,
                        error=PFError(code=ErrorCode.ACTION_SCOPE_INVALID, message=str(exc)),
                    ).to_json()
                )
            else:
                print(str(exc), file=sys.stderr)
            return 2

    if args.command == "memory":
        from paperforge.commands.memory import run

        return run(args)

    if args.command == "embed":
        from paperforge.commands.embed import run

        return run(args)

    if args.command == "embed-model":
        from paperforge.embedding import LOCAL_FAST_MODEL_ID, LOCAL_ONNX_MODEL_ID, get_api_model, is_fast_local_model
        from paperforge.embedding.local_model_manager import get_local_model_status, install_local_model

        sub_em = getattr(args, "embed_model_subcommand", "status")
        vault_arg = getattr(args, "vault_path", None)
        target_mid = LOCAL_FAST_MODEL_ID
        if vault_arg is not None:
            try:
                cfg_m = get_api_model(Path(vault_arg))
                if cfg_m and not is_fast_local_model(cfg_m) and "gte" in cfg_m.lower():
                    target_mid = LOCAL_ONNX_MODEL_ID
            except Exception:  # noqa: BLE001
                pass
        if sub_em == "status":
            st = get_local_model_status(model_id=target_mid)
            if getattr(args, "json", False):
                print(json.dumps({"ok": True, "command": "embed-model.status", "data": st}, ensure_ascii=False))
            else:
                print(f"status={st['status']} model={st['model_id']} progress={st['progress_pct']}%")
            return 0
        if sub_em == "install":
            as_json = bool(getattr(args, "json", False))

            def _emit_ndjson(state: dict) -> None:
                if as_json:
                    print(
                        json.dumps({"event": "progress", "data": state}, ensure_ascii=False),
                        flush=True,
                    )

            try:
                res = install_local_model(model_id=target_mid, progress_cb=_emit_ndjson)
                if as_json:
                    print(
                        json.dumps(
                            {"event": "result", "ok": True, "command": "embed-model.install", "data": res},
                            ensure_ascii=False,
                        ),
                        flush=True,
                    )
                else:
                    print(f"Installed {res['model_id']} ({res['status']})")
                return 0
            except Exception as exc:  # noqa: BLE001
                if as_json:
                    print(
                        json.dumps(
                            {
                                "event": "error",
                                "ok": False,
                                "command": "embed-model.install",
                                "error": str(exc),
                            },
                            ensure_ascii=False,
                        ),
                        flush=True,
                    )
                else:
                    print(f"Failed to install local model: {exc}", file=sys.stderr)
                return 1

    if args.command == "render":
        from paperforge.commands.render import run

        return run(args)

    if args.command == "retrieve":
        from paperforge.commands.retrieve import run

        return run(args)

    if args.command == "query-plan":
        from paperforge.commands.query_plan import run

        return run(args)

    if args.command == "related":
        from paperforge.commands.related import run

        return run(args)

    if args.command == "prune":
        from paperforge.commands.prune import run

        return run(args)

    if args.command == "trash":
        from paperforge.commands.trash import run

        return run(args)

    if args.command == "storage":
        from paperforge.commands.storage import run

        return run(args)

    if args.command == "paper-status":
        from paperforge.commands.paper_status import run

        return run(args)

    if args.command == "inspect":
        from paperforge.commands.inspect_paper import run

        return run(args)

    if args.command == "paper-context":
        from paperforge.commands.paper_context import run

        return run(args)

    if args.command == "read":
        from paperforge.commands.read import run

        return run(args)

    if args.command == "view-pdf":
        from paperforge.commands.view_pdf import run

        return run(args)

    if args.command == "skill":
        return _run_skill(args)

    if args.command == "versions":
        from paperforge.commands.versions import run as _versions_run

        return _versions_run(args)
    if args.command == "note":
        from paperforge.commands.note import run as _note_run

        return _note_run(args)
    if args.command == "paper-lookup":
        from paperforge.commands import paper_lookup

        return paper_lookup.run(args)

    if args.command == "content-discovery":
        from paperforge.commands import content_discovery

        return content_discovery.run(args)

    if args.command == "paper-navigation":
        from paperforge.commands import paper_navigation

        return paper_navigation.run(args)

    if args.command == "scoped-fetch":
        from paperforge.commands import scoped_fetch

        return scoped_fetch.run(args)

    if args.command == "reading-log":
        from paperforge.commands.reading_log import run

        return run(args)

    if args.command == "project-log":
        from paperforge.commands.project_log import run

        return run(args)

    if args.command == "search":
        from paperforge.commands.search import run

        return run(args)

    if args.command == "agent-context":
        from paperforge.commands.agent_context import run

        return run(args)

    if args.command == "migrate-storage":
        from paperforge.commands.migrate_storage import run

        return run(args)

    if args.command == "upgrade":
        from paperforge.commands.upgrade import run

        return run(args)

    if args.command == "engine":
        from paperforge.commands.engine import run

        return run(args)

    if args.command == "annotations":
        from paperforge.commands.annotations import run

        return run(args)

    if args.command == "memory-card":
        from paperforge.commands.memory_card import run

        return run(args)

    if args.command == "runtime-health":
        from paperforge.commands.runtime_health import run

        return run(args)

    if args.command == "auth":
        from paperforge.commands.auth import run as run_auth

        return run_auth(args)

    if args.command == "action":
        from paperforge.commands.action import run as run_action

        return run_action(args)

    if args.command == "reconcile":
        from paperforge.commands.reconcile import run as run_reconcile

        return run_reconcile(args)

    if args.command == "base-refresh":
        force = getattr(args, "force", False)
        paths = args.paths
        logger = __import__("logging").getLogger("paperforge")
        logger.info(f"Refreshing Base views in {paths['bases']}")
        ensure_base_views(vault, paths, args.cfg, force=force)
        logger.info("Base refresh complete")
        return 0

    if args.command == "doctor":
        from paperforge.worker.status import run_doctor

        kw = {}
        if getattr(args, "verbose", False):
            kw["verbose"] = True
        if getattr(args, "json", False):
            kw["json_output"] = True
        if getattr(args, "reconcile", False):
            kw["reconcile"] = True
        if getattr(args, "fix", False):
            kw["fix"] = True
        if getattr(args, "force", False):
            kw["force"] = True
        return run_doctor(vault, **kw)


    if args.command == "setup":
        # Shared config builder: only EXPLICIT CLI args are written.  An
        # omitted flag stays None -> existing config keeps its value; a
        # fresh vault gets defaults from the canonical FIELD_SPECS (via
        # bootstrap_config).  Never fill defaults here (unspecified !=
        # default) — rerun must not clobber a custom layout.
        _cfg: dict = {}
        for _key in (
            "system_dir", "resources_dir", "literature_dir", "base_dir",
            "control_dir", "skill_dir", "command_dir",
        ):
            _val = getattr(args, _key, None)
            if _val is not None:
                _cfg[_key] = _val
        if (
            "system_dir" not in _cfg
            and not (vault / "paperforge.json").exists()
            and not (vault / "System" / "PaperForge").exists()
            and not (vault / ".paperforge").exists()
        ):
            _cfg["system_dir"] = ".paperforge"
        _zotero = getattr(args, "zotero_data", None)
        if _zotero is not None:
            # Persist the external locator in canonical config so probe and
            # library checks see it (junction alone is not authority).
            _cfg["zotero_data_dir"] = _zotero
        _agent = getattr(args, "agent", None)
        if _agent is not None:
            # Explicit --agent: record the platform identity in canonical
            # config.  Skill TARGET is NOT routed per platform anymore —
            # the agent deploys the skill itself with `paperforge skill
            # deploy --to <dir>` (it knows its harness); setup uses the
            # shared default only.
            _cfg["agent_platform"] = _agent
        _skip = getattr(args, "skip_checks", False)

        if getattr(args, "headless", False):
            print("DEPRECATED: paperforge setup --headless; use --modular instead.", file=sys.stderr)
        elif not getattr(args, "modular", False):
            print("DEPRECATED: bare 'paperforge setup'; use 'paperforge setup --modular' instead.", file=sys.stderr)

        from paperforge.setup.plan import SetupPlan

        plan = SetupPlan(
            vault=vault,
            config=_cfg,
            zotero_path=_zotero,
            agent_type=_agent,
            skip_checks=_skip,
        )
        return plan.execute(
            json_output=getattr(args, "json_output", False),
            ndjson=bool(getattr(args, "stream", False) or getattr(args, "json", False)),
        )

    if args.command == "probe":
        from paperforge.commands.probe import run as run_probe

        return run_probe(args)

    print(f"Error: unknown command {args.command}", file=sys.stderr)
    return 1

def _run_runtime_command(args: argparse.Namespace) -> int:
    """Manage only the pointer-owned machine runtime, outside any vault."""
    from paperforge import __version__
    from paperforge.runtime_installer import (
        RuntimeInstallError,
        append_installer_log,
        inspect_runtime,
        install_runtime,
    )

    action = args.runtime_action
    expected_version = args.expected_version or __version__
    min_engine_version = getattr(args, "min_engine_version", None)
    base_python = args.base_python
    json_output = bool(args.json)

    try:
        if action == "status":
            result = inspect_runtime(
                expected_version=expected_version,
                min_engine_version=min_engine_version,
                base_python=base_python,
            )
            if json_output:
                print(json.dumps(result, ensure_ascii=False, indent=2))
            else:
                print(f"runtime_ready: {result['runtime_ready']}")
                print(f"runtime_state: {result['runtime_state']}")
                print(f"pointer: {result['pointer_path']}")
                print(f"paperforge: {result['paperforge_version']}")
                print(f"python: {result['python_path']}")
            # Status is a successful inspection even when the runtime needs
            # user action; callers read the structured state to decide.
            return 0

        if not json_output:
            append_installer_log(
                f"[PaperForge] runtime {action} start: python={sys.executable} expected={expected_version}"
            )
        result = install_runtime(
            expected_version=expected_version,
            min_engine_version=min_engine_version,
            base_python=base_python,
            force=action == "repair",
            wheel=Path(args.wheel) if args.wheel else None,
        )
        if json_output:
            print(json.dumps(result.to_dict(), ensure_ascii=False, indent=2))
        else:
            print(result.message)
            print(f"python: {result.python_path}")
            print(f"paperforge: {result.paperforge_version}")
        return 0
    except RuntimeInstallError as exc:
        if action != "status" and not json_output:
            detail_tail = (exc.detail or "").strip()[-800:]
            append_installer_log(
                f"[PaperForge] runtime {action} failed ({exc.code}): {exc.message}"
                + (f"\n{detail_tail}" if detail_tail else "")
            )
        if json_output:
            print(json.dumps(exc.to_dict(), ensure_ascii=False, indent=2))
        else:
            print(f"Error: {exc.message}", file=sys.stderr)
            if exc.detail:
                print(exc.detail, file=sys.stderr)
        return 1
    except Exception:
        if action != "status" and not json_output:
            import traceback

            append_installer_log(
                f"[PaperForge] runtime {action} crashed:\n" + traceback.format_exc()[-800:]
            )
        raise


# ---------------------------------------------------------------------------
# paths command
# ---------------------------------------------------------------------------
def _run_skill(args: argparse.Namespace) -> int:
    """Handle `paperforge skill deploy|sync|sync-hub [--to DIR]`."""
    vault = args.vault_path
    skill_action = getattr(args, "skill_action", None)
    if skill_action == "sync-hub":
        from paperforge.services.skill_deploy import sync_machine_skill_hub

        res = sync_machine_skill_hub()
        if getattr(args, "json", False):
            print(json.dumps(res, ensure_ascii=False))
        else:
            print(
                f"skill sync-hub: hub_updated={res.get('hub_updated')} "
                f"updated={res.get('updated', 0)} up_to_date={res.get('up_to_date', 0)}"
            )
        return 0 if res.get("ok") else 1
    if skill_action == "sync":
        from paperforge.services.skill_deploy import sync_skills_if_unmodified

        res = sync_skills_if_unmodified(vault, target_dir=getattr(args, "to", None))
        if getattr(args, "json", False):
            print(json.dumps({"ok": not res["errors"], **res}, ensure_ascii=False))
        else:
            print(f"skill sync: {res['status']} ({vault / res['target_dir'] / 'paperforge'})")
            for err in res["errors"]:
                print(f"  error: {err}", file=sys.stderr)
        return 0 if not res["errors"] else 1
    if skill_action != "deploy":
        print(f"Error: unknown skill action {skill_action}", file=sys.stderr)
        return 2
    from paperforge.services.skill_deploy import deploy_skills

    result = deploy_skills(
        vault,
        overwrite=getattr(args, "overwrite", False),
        target_dir=getattr(args, "to", None),
    )
    if getattr(args, "json", False):
        print(json.dumps({"ok": not result["errors"], **result}, ensure_ascii=False))
    else:
        status = "ok" if not result["errors"] else "failed"
        print(f"skill deploy: {status} -> {vault / result['target_dir'] / 'paperforge'}")
        for err in result["errors"]:
            print(f"  error: {err}", file=sys.stderr)
    return 0 if not result["errors"] else 1


def _cmd_paths(vault: Path, args: argparse.Namespace) -> int:
    """Handle `paperforge paths` and `paperforge paths --json`."""
    cfg = load_vault_config(vault)
    paths = paperforge_paths(vault, cfg)
    all_paths = paths_as_strings(paths)

    if args.json:
        # Output only the keys required by D-Path Output contract
        output_keys = {"vault", "worker_script", "pf_deep_script"}
        filtered = {k: v for k, v in all_paths.items() if k in output_keys}
        filtered["vault"] = str(vault.resolve())
        filtered["worker_script"] = str(paths["worker_script"].resolve())
        filtered["pf_deep_script"] = str(paths["pf_deep_script"].resolve())
        filtered["ld_deep_script"] = filtered["pf_deep_script"]
        print(json.dumps(filtered, ensure_ascii=False, indent=2))
    else:
        for key, path_str in sorted(all_paths.items()):
            print(f"{key}: {path_str}")
    return 0
