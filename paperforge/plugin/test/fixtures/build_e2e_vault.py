#!/usr/bin/env python3
"""Build the disposable e2e vault (real content, deterministic).

`npm run test:e2e` invokes this first. The vault is generated from the
repo's own fixtures (BBT export + OCR outputs) and then put through the REAL
`paperforge sync`, so the e2e specs exercise the frontend against a genuine
canonical index, workspace, and OCR lineage — not hand-written stubs.

Seeded content:
- paperforge.json (canonical schema via bootstrap_config)
- System/PaperForge/exports/骨科.json  (BBT export fixture)
- System/Zotero/storage/TSTONE001/TSTONE001.pdf  (the canonical PDF the
  index advertises; OCR provenance verifies against its bytes)
- System/PaperForge/ocr/TSTONE001/     (completed OCR fixture)
- after sync: canonical index, migrated workspace, per-paper notes
- versions/v1 + v2 + manifest, one legacy pre-rebuild backup
- test/vaults/empty/  (clean vault for the first-use journey gate, #263)
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]
PLUGIN_DIR = Path(__file__).resolve().parents[2]
VAULT = PLUGIN_DIR / "test" / "vaults" / "e2e"
DEFAULT_VAULT = VAULT  # the e2e path; fixtures that override VAULT (X13) are not the e2e sandbox
EMPTY_VAULT = PLUGIN_DIR / "test" / "vaults" / "empty"
EXPORT_FIXTURE = REPO_ROOT / "tests" / "sandbox" / "exports" / "骨科.json"
OCR_FIXTURE = REPO_ROOT / "tests" / "sandbox" / "ocr-complete" / "TSTONE001"
# The canonical index advertises this PDF (BBT storage wikilink body), so the
# vault must ship it: OCR provenance verifies the raw OCR against the
# canonical PDF BYTES, and a vault without the file can never verify.
PDF_FIXTURE = (
    REPO_ROOT
    / "tests"
    / "sandbox"
    / "TestZoteroData"
    / "storage"
    / "TSTONE001"
    / "TSTONE001.pdf"
)
KEY = "TSTONE001"


def _run(*args: str) -> None:
    result = subprocess.run(
        [sys.executable, "-m", "paperforge", "--vault", str(VAULT), *args],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise SystemExit(
            f"paperforge {' '.join(args)} failed ({result.returncode}):\n"
            f"{result.stdout[-800:]}\n{result.stderr[-800:]}"
        )


def _restore_canonical_fulltext() -> None:
    """Restore the canonical OCR fulltext the legacy backfill overwrote (#219).

    The first sync on a vault whose OCR artifacts predate the derived layout
    renders from raw and writes the rendered markdown over
    ``ocr/<key>/fulltext.md``, while ``meta.page_count`` keeps the original
    value. ``validate_ocr_meta`` then rejects the artifact the pipeline just
    produced, so the paper silently degrades to ``done_incomplete``. Re-seed
    the canonical artifact and make ``meta`` agree with it, so the fixture is a
    valid baseline — and, verified below, a sync fixed point.
    """
    canonical = (OCR_FIXTURE / "fulltext.md").read_text(encoding="utf-8")
    target = VAULT / ".paperforge" / "ocr" / KEY / "fulltext.md"
    target.write_text(canonical, encoding="utf-8")

    import json as _json  # noqa: PLC0415

    from paperforge.worker.ocr_fulltext_state import (  # noqa: PLC0415
        compute_disk_fulltext_hash,
    )

    meta_path = target.parent / "meta.json"
    meta = _json.loads(meta_path.read_text(encoding="utf-8"))
    meta["machine_fulltext_hash"] = compute_disk_fulltext_hash(target)
    meta_path.write_text(
        _json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8"
    )


def _restamp_provenance() -> None:
    """Stamp the built vault's provenance claim with ITS OWN bytes.

    The tracked fixture meta is stamped against the fixture's revision, but
    the vault does not ship that revision verbatim: the builder's first sync
    runs the legacy backfill (#219), which rewrites
    ``canonical/blocks.raw.jsonl``, and the repo fixture copy is itself
    rewritten by other suite runs. A recorded hash that describes some other
    revision makes provenance fail closed (`provenance_raw_mismatch`) and the
    paper silently drops out of the embed candidates — E03/C03 then build
    zero units against a fixture that "shipped OCR".
    """
    import hashlib as _hashlib  # noqa: PLC0415

    from paperforge.worker.ocr_artifacts import (  # noqa: PLC0415
        compute_pdf_fingerprint,
    )

    paper_root = VAULT / ".paperforge" / "ocr" / KEY
    meta_path = paper_root / "meta.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    raw_version = meta.setdefault("raw_version", {})
    raw_version["raw_blocks_hash"] = (
        "sha256:"
        + _hashlib.sha256(
            (paper_root / "canonical" / "blocks.raw.jsonl").read_bytes()
        ).hexdigest()
    )
    result_json = paper_root / "json" / "result.json"
    if result_json.exists():
        raw_version["result_json_hash"] = (
            "sha256:" + _hashlib.sha256(result_json.read_bytes()).hexdigest()
        )
    fingerprint = compute_pdf_fingerprint(
        VAULT / ".paperforge" / "Zotero" / "storage" / "TSTONE001" / "TSTONE001.pdf"
    )
    if fingerprint != "unknown":
        raw_version["pdf_fingerprint"] = fingerprint
    meta_path.write_text(
        json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8"
    )

    raw_meta_path = paper_root / "raw" / "raw_meta.json"
    if raw_meta_path.exists():
        raw_meta = json.loads(raw_meta_path.read_text(encoding="utf-8"))
        if fingerprint != "unknown":
            raw_meta["pdf_fingerprint"] = fingerprint
        raw_meta_path.write_text(
            json.dumps(raw_meta, ensure_ascii=False, indent=1), encoding="utf-8"
        )

    # Checked-in result-hash.txt reflects the author's line endings; restamp
    # against this vault's actual checkout bytes so identity_state() verifies
    # across Windows (CRLF), Linux (LF), and macOS (LF).
    from paperforge.worker.ocr_hash import publish_ocr_result_hash  # noqa: PLC0415

    publish_ocr_result_hash(paper_root)


def _assert_ocr_invariant() -> None:
    """The fixture must ship a VALID completed OCR state, not an assumed one.

    A hand-written stub that claims ``done`` while the artifacts fail the
    pipeline's own validator is what let #219 hide behind a green suite.
    """
    from paperforge.config import resolve_paths  # noqa: PLC0415
    from paperforge.worker.ocr import validate_ocr_meta  # noqa: PLC0415

    meta_path = VAULT / ".paperforge" / "ocr" / KEY / "meta.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    status, reason = validate_ocr_meta(resolve_paths(VAULT), meta)
    if status != "done":
        raise SystemExit(
            f"e2e fixture OCR invariant violated for {KEY}: "
            f"validate_ocr_meta -> {status!r} ({reason})"
        )

    # D06 asserts the rebuild ADDS a fulltext.pre-rebuild backup. A rebuild
    # also prunes to ocr_fulltext_state.prune_pre_rebuild_backups' keep (5),
    # so a fixture carrying >= keep backups prunes as many as it adds and the
    # count never grows. The tracked fixture was polluted this way by e2e /
    # rebuild runs against it; fail the build instead of the spec.
    from paperforge.worker.ocr_fulltext_state import (  # noqa: PLC0415
        parse_pre_rebuild_backup_name,
    )

    shipped = [
        p
        for p in (OCR_FIXTURE / "backups").glob("fulltext.pre-rebuild.*.md")
        if parse_pre_rebuild_backup_name(p.name) is not None
    ]
    if len(shipped) >= 5:
        raise SystemExit(
            f"OCR fixture ships {len(shipped)} pre-rebuild backups "
            f"({OCR_FIXTURE / 'backups'}); a rebuild prunes to 5 so D06's "
            "backup-count-grew precondition can never hold. Delete the junk "
            "backups (keep the intentional 20260909T123456Z one)."
        )
    stale_pointer = meta.get("last_backup_path")
    if stale_pointer and not (OCR_FIXTURE / str(stale_pointer)).exists():
        raise SystemExit(
            f"OCR fixture meta.last_backup_path points at a missing file: "
            f"{stale_pointer!r} — clear the field in {meta_path}"
        )

    # Provenance must VERIFY inside the vault: the canonical index advertises
    # the PDF and the recorded `raw_version.pdf_fingerprint` must be that
    # file's bytes. A missing PDF or a fingerprint stamped from another
    # revision of the fixture degrades the paper to `provenance_unknown` /
    # `provenance_pdf_changed` — and it silently drops out of the embed
    # candidates (the E03/C03 vector case then builds zero units).
    from paperforge.lineage import _resolve_canonical_pdf  # noqa: PLC0415
    from paperforge.materialization.ocr import provenance_state  # noqa: PLC0415

    canonical_pdf = _resolve_canonical_pdf(VAULT, meta_path.parent)
    provenance = provenance_state(meta_path.parent, canonical_pdf, meta=meta)
    if provenance is not None:
        raise SystemExit(
            f"e2e fixture provenance violated for {KEY}: {provenance}\n"
            f"  canonical PDF resolved to: {canonical_pdf}\n"
            f"  vault PDF: {VAULT / '.paperforge' / 'Zotero' / 'storage' / 'TSTONE001' / 'TSTONE001.pdf'}"
            f" (exists={(VAULT / '.paperforge' / 'Zotero' / 'storage' / 'TSTONE001' / 'TSTONE001.pdf').exists()})\n"
            f"  recorded fingerprint: "
            f"{(meta.get('raw_version') or {}).get('pdf_fingerprint')!r} — "
            f"re-stamp it with the sha256 of {PDF_FIXTURE} "
            f"(paperforge.worker.ocr_artifacts.compute_pdf_fingerprint)."
        )


def _assert_embed_eligible() -> None:
    if VAULT != DEFAULT_VAULT:
        # Fixtures that rebuild into their own tmp vault (X13) are not the
        # e2e sandbox and may run with a mutated repo fixture; eligibility is
        # an e2e-sandbox requirement, so it is asserted only there.
        print("e2e vault override detected: skipping the embed-eligibility assert")
        return
    """The fixture hands the vector/retrieval specs an EMBEDDABLE paper.

    E03 (build) and C03 (@deep retrieve) only exercise anything if the paper
    is eligible at sandbox start; asserting it here turns a broken fixture
    into a fast, named failure instead of a 60s e2e timeout."""
    from paperforge.services.embedding import (  # noqa: PLC0415
        select_embedding_candidates,
    )

    candidates = select_embedding_candidates(VAULT)
    if KEY not in candidates["eligible"]:
        raise SystemExit(
            f"e2e fixture: {KEY} is not embed-eligible at sandbox build "
            f"({candidates}); E03/C03 have nothing to build or retrieve."
        )


def build() -> None:
    # First-use journey fixture (#263): the gate reloads into a CLEAN vault,
    # so a clean checkout must always have one; it is generated here rather
    # than tracked.
    if EMPTY_VAULT.exists():
        shutil.rmtree(EMPTY_VAULT)
    (EMPTY_VAULT / ".obsidian").mkdir(parents=True)
    (EMPTY_VAULT / "Welcome.md").write_text(
        "# Empty vault\n\nThe first-use journey starts here.\n", encoding="utf-8"
    )

    if VAULT.exists():
        shutil.rmtree(VAULT)
    VAULT.mkdir(parents=True)

    sys.path.insert(0, str(REPO_ROOT))
    from paperforge.config import bootstrap_config, set_config  # noqa: PLC0415
    from paperforge.services.vault_engine import ensure_current_vault_manifest  # noqa: PLC0415

    bootstrap_config(VAULT)
    for key, value in {
        "system_dir": ".paperforge",
        "resources_dir": "Resources",
        "literature_dir": "Literature",
        "control_dir": "LiteratureControl",
        "base_dir": "Bases",
        "skill_dir": ".opencode/skills",
    }.items():
        set_config(VAULT, key, value)
    ensure_current_vault_manifest(VAULT)

    exports_dir = VAULT / ".paperforge" / "exports"
    exports_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(EXPORT_FIXTURE, exports_dir / EXPORT_FIXTURE.name)

    ocr_target = VAULT / ".paperforge" / "ocr" / KEY
    shutil.copytree(OCR_FIXTURE, ocr_target, dirs_exist_ok=True)

    # Ship the PDF the canonical index advertises. Only the OCR specs used to
    # copy it (prepareOcrSandbox); every other case ran against a vault whose
    # advertised PDF did not exist, so OCR provenance resolved `unknown` and
    # the paper was `not_ready` for the vector build (E03/C03).
    # Computed from the CURRENT VAULT at call time: the X13 fixture reloads
    # this module with builder.VAULT overridden, so a module-level path would
    # copy the PDF (and later check it) in the wrong vault.
    vault_pdf = VAULT / ".paperforge" / "Zotero" / "storage" / "TSTONE001" / "TSTONE001.pdf"
    vault_pdf.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PDF_FIXTURE, vault_pdf)
    # Also place at legacy source_pdf location referenced by TSTONE001 fixture meta.json
    legacy_pdf = VAULT / "System" / "Zotero" / "storage" / "TSTONE001" / "TSTONE001.pdf"
    legacy_pdf.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PDF_FIXTURE, legacy_pdf)

    # REAL sync: selection → index → workspace migration. On this first pass
    # the legacy backfill rewrites the canonical fulltext (see #219).
    _run("sync", "--json")

    # Version authority reads the OCR root (System/PaperForge/ocr/<key>/),
    # so seed the version artifacts there — not in the workspace.
    paper_root = VAULT / ".paperforge" / "ocr" / KEY
    (paper_root / "render").mkdir(parents=True, exist_ok=True)
    (paper_root / "render" / "fulltext.md").write_text(
        "# Current render\n\ncurrent body\n", encoding="utf-8"
    )
    versions = paper_root / "versions"
    (versions / "v1").mkdir(parents=True, exist_ok=True)
    (versions / "v2").mkdir(parents=True, exist_ok=True)
    (versions / "v1" / "fulltext.md").write_text(
        "# Version one\n\nfirst body\n", encoding="utf-8"
    )
    (versions / "v2" / "fulltext.md").write_text(
        "# Version two\n\nsecond body\n", encoding="utf-8"
    )
    (versions / "manifest.json").write_text(
        json.dumps(
            {
                "versions": [
                    {
                        "label": "v1",
                        "created_at": "2026-01-01T00:00:00Z",
                        "source": "pre-rebuild",
                        "fulltext_size": 24,
                    },
                    {
                        "label": "v2",
                        "created_at": "2026-01-02T00:00:00Z",
                        "source": "pre-rebuild",
                        "fulltext_size": 24,
                    },
                ],
                "current": {"label": "v2"},
            }
        ),
        encoding="utf-8",
    )
    backups = paper_root / "backups"
    backups.mkdir(parents=True, exist_ok=True)
    (backups / "fulltext.pre-rebuild.20260909T123456Z.md").write_text(
        "# Legacy backup\n\nlegacy body\n", encoding="utf-8"
    )

    # Restore the canonical artifact, then sync again: this second pass is
    # stable (no derived rebuild), so the fixture ends as a sync fixed point.
    _restore_canonical_fulltext()
    _run("sync", "--json")

    # No writer of the vault's raw OCR runs after this point: make the vault's
    # own meta describe the artifacts it actually ships, before anything
    # (memory index included) reads them and before the invariants verify.
    _restamp_provenance()

    # REAL memory build last, so FTS reflects the final state.
    _run("memory", "build", "--json")

    # Synthetic PDF-annotation CSS fixture (PDF-005/006/007): the real-host
    # computed-style smoke in paperforge.e2e.ts reads this matrix and builds
    # overlay elements with the live plugin class names from it. Synthetic
    # names only -- never a user paper.
    (VAULT / ".paperforge" / "pdf-annotation-css-fixture.json").write_text(
        json.dumps(
            {
                "colors": ["yellow", "green", "blue", "pink", "red", "purple"],
                "kinds": [
                    "highlight",
                    "underline",
                    "strikethrough",
                    "area",
                    "textbox",
                    "note",
                    "margin",
                ],
                "agent": True,
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    # Synthetic CITE-008 note (real-editor Tab acceptance): the spec opens
    # this note, places the cursor after "See " (line 2, ch 4) and types a
    # real `[@...` query. Synthetic content only -- never a user note.
    cite_note_dir = VAULT / "PaperForge E2E"
    cite_note_dir.mkdir(parents=True, exist_ok=True)
    (cite_note_dir / "CITE-008 Citation.md").write_text(
        "# CITE-008 citation acceptance\n\nSee ", encoding="utf-8"
    )

    # Synthetic agent overlay for PDF-007 real-host display/toggle/hover smoke.
    from paperforge.services.annotations_service import add_annotation  # noqa: PLC0415

    add_annotation(
        VAULT,
        KEY,
        page=1,
        rects=[[0.2, 0.3, 0.7, 0.36]],
        kind="highlight",
        color="purple",
        intent="method",
        author="agent",
        lens="skeleton",
        exact_text="",
        comment="E2E synthetic agent annotation",
    )

    _assert_ocr_invariant()
    _assert_embed_eligible()

    print(f"e2e vault ready: {VAULT}")


if __name__ == "__main__":
    build()
