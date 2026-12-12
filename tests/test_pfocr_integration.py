"""Integration and host-consumer contract tests for the ``paperforge_ocr`` adapter."""

from __future__ import annotations

import json
import os
import re
import shutil
from pathlib import Path
from typing import Any

import pymupdf
import pytest

from tests.conftest import canonical_test_config

_REPO_ROOT = Path(__file__).resolve().parent.parent
_VAMSAZMG_DIR = _REPO_ROOT / "tests" / "fixtures" / "ocr_real_papers" / "VAMSAZMG"


def _resolve_local_vault() -> Path | None:
    env_vault = os.environ.get("PAPERFORGE_LOCAL_VAULT", "").strip()
    candidates = [Path(env_vault)] if env_vault else []
    candidates.append(Path(r"D:\Zotero-Vault"))
    for cand in candidates:
        if cand.exists() and cand.is_dir():
            return cand
    return None


_LOCAL_VAULT = _resolve_local_vault()


def _load_vamsazmg_payload() -> list[dict[str, Any]]:
    return json.loads((_VAMSAZMG_DIR / "ocr_payload.json").read_text(encoding="utf-8"))


def _load_vamsazmg_source_meta() -> dict[str, Any]:
    return json.loads((_VAMSAZMG_DIR / "source_metadata.json").read_text(encoding="utf-8"))


def _build_pdf_for_paddle_payload(payload: list[dict[str, Any]], pdf_path: Path) -> None:
    """Create a real multi-page PDF matching the PaddleOCR payload pages and blocks."""
    pages: list[dict[str, Any]] = []
    for chunk in payload:
        if isinstance(chunk, dict) and isinstance(chunk.get("layoutParsingResults"), list):
            pages.extend(chunk["layoutParsingResults"])
        elif isinstance(chunk, dict) and "prunedResult" in chunk:
            pages.append(chunk)

    doc = pymupdf.open()
    try:
        for pg in pages:
            pr = pg.get("prunedResult") or {}
            pw = float(pr.get("width") or 1224.0)
            ph = float(pr.get("height") or 1584.0)
            # Scale PaddleOCR pixel coordinates (typically ~150 DPI) to PDF points (72 DPI)
            scale_x = 612.0 / pw
            scale_y = 792.0 / ph
            pdf_page = doc.new_page(width=612.0, height=792.0)

            for blk in pr.get("parsing_res_list") or []:
                bbox = blk.get("block_bbox") or [40, 40, 200, 80]
                x0 = max(4.0, float(bbox[0]) * scale_x)
                y0 = max(4.0, float(bbox[1]) * scale_y)
                x1 = min(608.0, max(x0 + 12.0, float(bbox[2]) * scale_x))
                y1 = min(788.0, max(y0 + 12.0, float(bbox[3]) * scale_y))
                rect = pymupdf.Rect(x0, y0, x1, y1)
                label = str(blk.get("block_label") or "text")
                text = str(blk.get("block_content") or "").strip()

                if label in {"image", "table"}:
                    pdf_page.draw_rect(rect, color=(0.2, 0.2, 0.2), fill=(0.92, 0.94, 0.96), width=0.8)
                    if label == "table":
                        plain = re.sub(r"<[^>]+>", " ", text)
                        plain = " ".join(plain.split())[:240]
                        if plain:
                            pdf_page.insert_textbox(rect, plain, fontsize=7.5)
                elif text:
                    pdf_page.insert_textbox(rect, text, fontsize=8.0)

        pdf_path.parent.mkdir(parents=True, exist_ok=True)
        doc.save(str(pdf_path))
    finally:
        doc.close()


def _bootstrap_temp_vault(tmp_path: Path, key: str, pdf_src: Path, source_meta: dict[str, Any]) -> tuple[Path, Path]:
    vault = tmp_path / "vault"
    vault.mkdir(parents=True, exist_ok=True)
    canonical_test_config(vault, system_dir=".paperforge")

    pdf_dest = vault / "99_System" / "Zotero" / "storage" / key / f"{key}.pdf"
    pdf_dest.parent.mkdir(parents=True, exist_ok=True)
    if pdf_src != pdf_dest:
        shutil.copy2(pdf_src, pdf_dest)

    from paperforge.worker.ocr import ensure_ocr_meta

    meta = ensure_ocr_meta(
        vault,
        {
            "zotero_key": key,
            "has_pdf": True,
            "pdf_path": str(pdf_dest),
            "source_pdf": str(pdf_dest),
            "title": source_meta.get("title", ""),
            "authors": source_meta.get("authors", []),
            "year": source_meta.get("year", 0),
            "journal": source_meta.get("journal", ""),
            "doi": source_meta.get("doi", ""),
            "bbt_citekey": source_meta.get("bbt_citekey", ""),
        },
    )
    meta["source_pdf"] = str(pdf_dest)

    from paperforge.core.io import write_json

    write_json(vault / ".paperforge" / "ocr" / key / "meta.json", meta)
    # Canonical index entry so source_issue verifies against this PDF
    # (a vault without an entry is source_unknown = offline-only rebuild).
    write_json(
        vault / ".paperforge" / "indexes" / "formal-library.json",
        {"items": [{"zotero_key": key, "pdf_path": str(pdf_dest)}]},
    )
    return vault, pdf_dest


def _assert_all_eight_host_consumers(
    vault: Path,
    key: str,
    pdf_path: Path,
    meta: dict[str, Any],
    *,
    require_objects: bool = True,
    quote_probe: str | None = None,
    object_ids_to_ground: list[str] | None = None,
) -> None:
    """Assert every PaperForge host downstream consumer validates ``ocr/<KEY>/``."""
    from paperforge import fulltext_reconciliation, render_audit
    from paperforge.core.io import read_json
    from paperforge.materialization import ocr as mat_ocr
    from paperforge.retrieval import units as retrieval_units
    from paperforge.services import pdf_grounding
    from paperforge.worker import ocr as worker_ocr
    from paperforge.worker import ocr_hash, ocr_versions

    ocr_parent = vault / ".paperforge" / "ocr"
    ocr_root = ocr_parent / key

    # 1. ocr_hash contract
    computed_hash = ocr_hash.compute_ocr_result_hash(ocr_root)
    assert computed_hash is not None and re.fullmatch(r"[0-9a-f]{64}", computed_hash)
    stored_hash = (ocr_root / "index" / "result-hash.txt").read_text(encoding="utf-8").strip()
    assert computed_hash == stored_hash
    assert ocr_hash.has_result_hash_pending(ocr_root) is False

    # 2. ocr_versions contract
    assert ocr_versions.is_derived_asset_stale(meta) is False
    ocr_model = str((meta.get("raw_version") or {}).get("ocr_model") or "PaddleOCR")
    ver_state = ocr_versions.classify_version_state(
        meta,
        expected_raw=ocr_versions.expected_raw_payload(ocr_model=ocr_model),
        expected_derived=ocr_versions.expected_derived_payload(),
    )
    assert ver_state["derived_stale"] is False, ver_state
    assert ver_state["raw_upgradable"] is False, ver_state
    assert ver_state["has_version_state"] is True
    legacy_state = ocr_versions.classify_legacy_ocr_state(meta, ocr_root)
    assert legacy_state["is_legacy"] is False
    assert legacy_state["ocr_status"] is True
    assert legacy_state["missing_keys"] == []

    # 3. materialization.ocr contract
    prov = mat_ocr.provenance_state(ocr_root, pdf_path, meta=meta)
    assert prov is None, f"unexpected provenance defect: {prov}"
    lc_detail, lc_state = mat_ocr.meta_lifecycle(ocr_root, meta=meta)
    assert (lc_detail, lc_state) == (None, None)
    assert meta.get("ocr_status") == "done"

    atoms = mat_ocr.assess_ocr_bundle_atoms(ocr_root)
    assert atoms["tier0_truth_intact"] is True
    assert atoms["has_blocks_raw"] is True
    assert atoms["has_blocks_structured"] is True
    assert atoms["has_fulltext"] is True
    assert atoms["meta_ok"] is True
    assert atoms["derived_defects"] == [], atoms["derived_defects"]
    assert atoms["salvage_action"] == "current"

    consistency = mat_ocr.tree_blocks_consistency(ocr_root)
    assert consistency is None, f"tree_blocks_consistency returned {consistency}"
    assert mat_ocr.top_state(ocr_root, meta=meta) is None
    assert mat_ocr.identity_state(ocr_root)[0] == "current"

    # 4. worker.ocr.validate_ocr_meta
    val_status, val_err = worker_ocr.validate_ocr_meta({"ocr": ocr_parent}, meta)
    assert val_status == "done", (val_status, val_err)
    assert val_err == ""

    # 5. render_audit.audit_paper
    audit = render_audit.audit_paper(ocr_parent, key, write_report=True)
    assert audit["state"] == "CLEAN", audit.get("issues")
    assert audit["summary"]["issues_found"] == 0, audit.get("issues")

    # 6. fulltext_reconciliation
    recon = fulltext_reconciliation.fulltext_reconcile(ocr_parent, key)
    classifications = {issue.get("classification") for issue in recon.get("issues", [])}
    assert "F0_FULLTEXT_UNREADABLE" not in classifications, recon
    assert "F0_CANONICAL_AUTHORITY_UNAVAILABLE" not in classifications, recon
    assert recon["mutation_blocked"] is False, recon

    # 7. retrieval.units
    tree = read_json(ocr_root / "index" / "structure-tree.json")
    role_index = read_json(ocr_root / "index" / "role-index.json")
    structured_blocks = [
        json.loads(line)
        for line in (ocr_root / "structure" / "blocks.structured.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    body_units = retrieval_units.build_body_units(tree=tree, structured_blocks=structured_blocks)
    object_units = retrieval_units.build_object_units(
        tree=tree,
        structured_blocks=structured_blocks,
        role_index=role_index,
    )
    assert len(body_units) > 0
    if require_objects:
        assert len(object_units) > 0

    # 8. services.pdf_grounding
    if quote_probe is None:
        for blk in structured_blocks:
            if blk.get("role") in {"body_paragraph", "abstract_body"} and len(str(blk.get("text") or "").strip()) >= 40:
                quote_probe = " ".join(str(blk["text"]).split()[:10])
                break
    assert quote_probe, "expected a body/abstract block for PDF quote grounding"
    quote_res = pdf_grounding.ground_target_in_pdf(vault, key, pdf_path, quote=quote_probe)
    assert quote_res["status"] == "exact", quote_res
    assert quote_res["rects"]

    if object_ids_to_ground:
        for obj_id in object_ids_to_ground:
            obj_res = pdf_grounding.ground_target_in_pdf(vault, key, pdf_path, figure_id=obj_id)
            assert obj_res["kind"] == "area", (obj_id, obj_res)
            assert obj_res["grounding_tier"] == "exact_object", (obj_id, obj_res)
            assert obj_res["rects"], (obj_id, obj_res)


# ---------------------------------------------------------------------------
# 1. Engine Isolation Seam Tests
# ---------------------------------------------------------------------------


def test_resolve_ocr_engine_seam(monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("paperforge_ocr")
    from paperforge.integrations.pfocr import engine

    monkeypatch.delenv("PAPERFORGE_OCR_ENGINE", raising=False)
    assert engine.is_pfocr_available() is True
    assert engine.resolve_ocr_engine() == "pfocr"

    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "auto")
    assert engine.resolve_ocr_engine() == "pfocr"

    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")
    assert engine.resolve_ocr_engine() == "legacy"

    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "pfocr")
    assert engine.resolve_ocr_engine() == "pfocr"

    monkeypatch.setattr(engine, "is_pfocr_available", lambda: False)
    with pytest.raises(RuntimeError, match="PAPERFORGE_OCR_ENGINE='pfocr'"):
        engine.resolve_ocr_engine()

    monkeypatch.delenv("PAPERFORGE_OCR_ENGINE", raising=False)
    assert engine.resolve_ocr_engine() == "legacy"

    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "invalid_engine")
    with pytest.raises(RuntimeError, match="Invalid PAPERFORGE_OCR_ENGINE"):
        engine.resolve_ocr_engine()


def test_ocr_engine_lock_matches_installed_package() -> None:
    paperforge_ocr = pytest.importorskip("paperforge_ocr")

    from paperforge.integrations.pfocr import load_ocr_engine_lock

    lock = load_ocr_engine_lock()
    assert lock["package"] == "paperforge-ocr"
    assert lock["version"] == paperforge_ocr.__version__
    bundled_models = Path(paperforge_ocr.__file__).parent / "arbiter" / "models" / "manifest.json"
    assert lock["model_bundle_version"] == json.loads(bundled_models.read_text(encoding="utf-8"))["bundle_version"]
    assert lock["compat_protocol"] == "v2"
    assert re.fullmatch(r"[0-9a-f]{40}", lock["commit_sha"])


# ---------------------------------------------------------------------------
# 2. Full Host-Consumer E2E (VAMSAZMG + Real 8-Page PDF + Rebuild + Drift)
# ---------------------------------------------------------------------------


def test_pfocr_full_host_consumers_e2e_and_rebuild_cache(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    paperforge_ocr = pytest.importorskip("paperforge_ocr")

    from paperforge.core.io import read_json
    from paperforge.integrations.pfocr import adapter
    from paperforge.worker.ocr import postprocess_ocr_result
    from paperforge.worker.ocr_rebuild import rebuild_derived_for_key

    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "pfocr")

    key = "VAMSAZMG"
    payload = _load_vamsazmg_payload()
    source_meta = _load_vamsazmg_source_meta()
    pdf_src = tmp_path / f"{key}.pdf"
    _build_pdf_for_paddle_payload(payload, pdf_src)

    vault, pdf_dest = _bootstrap_temp_vault(tmp_path, key, pdf_src, source_meta)
    ocr_root = vault / ".paperforge" / "ocr" / key
    initial_meta = read_json(ocr_root / "meta.json")

    page_num, md_path, json_path, fulltext_md_path, meta = postprocess_ocr_result(
        vault,
        key,
        payload,
        meta=initial_meta,
    )

    assert page_num == 8
    assert md_path == ".paperforge/ocr/VAMSAZMG/fulltext.md"
    assert json_path == ".paperforge/ocr/VAMSAZMG/json/result.json"
    assert Path(fulltext_md_path).is_file()
    assert meta["ocr_engine"] == "paperforge-ocr"
    assert meta["ocr_engine_version"] == paperforge_ocr.__version__
    assert meta["schema_version"] == 2
    assert meta["normalize_mode"] == "seed_only"
    # Cloud postprocess never carries a verified-rebuild quality signature.
    assert "quality_checked_sig" not in meta
    assert (ocr_root / ".pfocr-bundle" / "raw" / "raw_document.json").is_file()

    fig_inv = read_json(ocr_root / "structure" / "figure_inventory.json")
    tbl_inv = read_json(ocr_root / "structure" / "table_inventory.json")
    fig_ids = [r["figure_id"] for r in fig_inv.get("matched_figures", []) if r.get("figure_id")]
    tbl_ids = [r["table_id"] for r in tbl_inv.get("tables", []) if r.get("table_id")]
    assert fig_ids and tbl_ids

    _assert_all_eight_host_consumers(
        vault,
        key,
        pdf_dest,
        meta,
        require_objects=True,
        quote_probe="Background: The retear rate following rotator cuff repair",
        object_ids_to_ground=[fig_ids[0], tbl_ids[0]],
    )

    # Simulate user edit on root fulltext.md, then run rebuild_derived_for_key
    user_fulltext = ocr_root / "fulltext.md"
    user_edit_marker = "\n\n<!-- user-edit-drift-marker -->\n"
    user_fulltext.write_text(user_fulltext.read_text(encoding="utf-8") + user_edit_marker, encoding="utf-8")

    call_counts = {"derive": 0, "parse": 0}
    orig_derive = adapter.derive_document
    orig_parse = adapter.parse_document

    def _spy_derive(*args: Any, **kwargs: Any) -> Any:
        call_counts["derive"] += 1
        return orig_derive(*args, **kwargs)

    def _spy_parse(*args: Any, **kwargs: Any) -> Any:
        call_counts["parse"] += 1
        return orig_parse(*args, **kwargs)

    monkeypatch.setattr(adapter, "derive_document", _spy_derive)
    monkeypatch.setattr(adapter, "parse_document", _spy_parse)

    rebuild_res = rebuild_derived_for_key(vault, key)
    assert rebuild_res == {"key": key, "status": "ok"}
    assert call_counts["derive"] == 1
    assert call_counts["parse"] == 0

    rebuilt_meta = read_json(ocr_root / "meta.json")
    assert rebuilt_meta["rebuild_count"] == 1
    # Verified local rebuild stamps the quality signature for the planner.
    assert rebuilt_meta.get("quality_checked_sig")
    assert rebuilt_meta.get("last_backup_at")
    backup_rel = rebuilt_meta.get("last_backup_path")
    assert backup_rel and (ocr_root / backup_rel).is_file()
    assert user_edit_marker in (ocr_root / backup_rel).read_text(encoding="utf-8")
    # Drifted user edits are preserved in the root fulltext, never overwritten
    # by the new machine version (the backup above is a second copy).
    assert user_edit_marker in user_fulltext.read_text(encoding="utf-8")

    _assert_all_eight_host_consumers(
        vault,
        key,
        pdf_dest,
        rebuilt_meta,
        require_objects=True,
        quote_probe="Background: The retear rate following rotator cuff repair",
        object_ids_to_ground=[fig_ids[0], tbl_ids[0]],
    )


# ---------------------------------------------------------------------------
# 3. Optional Real Local-Vault Diverse Papers (skipped if absent)
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    _LOCAL_VAULT is None,
    reason="requires local production vault (D:/Zotero-Vault or PAPERFORGE_LOCAL_VAULT)",
)
@pytest.mark.parametrize("key", ["29RE4EMX", "7ZZN6PUW", "24A2QUAH"])
def test_pfocr_real_local_vault_papers_e2e(
    key: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from paperforge.core.io import read_json
    from paperforge.pdf_resolver import resolve_source_pdf
    from paperforge.worker.ocr import postprocess_ocr_result
    from paperforge.worker.ocr_rebuild import rebuild_derived_for_key

    assert _LOCAL_VAULT is not None
    src_ocr_root = None
    for rel in (Path(".paperforge") / "ocr" / key, Path("99_System") / "PaperForge" / "ocr" / key):
        cand = _LOCAL_VAULT / rel
        if (cand / "json" / "result.json").is_file():
            src_ocr_root = cand
            break
    if src_ocr_root is None:
        pytest.skip(f"paper {key} not found in local vault {_LOCAL_VAULT}")

    src_meta = read_json(src_ocr_root / "meta.json") if (src_ocr_root / "meta.json").is_file() else {}
    src_pdf = resolve_source_pdf(_LOCAL_VAULT, src_meta.get("source_pdf"))
    if src_pdf is None or not src_pdf.is_file():
        pytest.skip(f"source PDF for {key} not found in local vault {_LOCAL_VAULT}")

    payload = read_json(src_ocr_root / "json" / "result.json")
    source_meta = (
        read_json(src_ocr_root / "raw" / "source_metadata.json")
        if (src_ocr_root / "raw" / "source_metadata.json").is_file()
        else src_meta
    )

    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "pfocr")
    vault, pdf_dest = _bootstrap_temp_vault(tmp_path, key, src_pdf, source_meta)
    initial_meta = read_json(vault / ".paperforge" / "ocr" / key / "meta.json")

    _, _, _, _, meta = postprocess_ocr_result(vault, key, payload, meta=initial_meta)
    _assert_all_eight_host_consumers(vault, key, pdf_dest, meta, require_objects=False)

    rebuild_res = rebuild_derived_for_key(vault, key)
    assert rebuild_res["status"] == "ok"
    rebuilt_meta = read_json(vault / ".paperforge" / "ocr" / key / "meta.json")
    _assert_all_eight_host_consumers(vault, key, pdf_dest, rebuilt_meta, require_objects=False)


# ---------------------------------------------------------------------------
# 4. Legacy Isolation Smoke
# ---------------------------------------------------------------------------


def test_legacy_engine_isolation_smoke(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pytest.importorskip("paperforge_ocr")
    from paperforge.core.io import read_json
    from paperforge.integrations.pfocr import adapter
    from paperforge.worker import ocr as worker_ocr
    from paperforge.worker import ocr_rebuild

    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")

    def _forbid(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("pfocr adapter must not be invoked under PAPERFORGE_OCR_ENGINE=legacy")

    monkeypatch.setattr(adapter, "postprocess_with_pfocr", _forbid)
    monkeypatch.setattr(adapter, "rebuild_derived_with_pfocr", _forbid)

    key = "VAMSAZMG"
    payload = _load_vamsazmg_payload()
    source_meta = _load_vamsazmg_source_meta()
    pdf_src = tmp_path / f"{key}.pdf"
    _build_pdf_for_paddle_payload(payload, pdf_src)

    vault, _ = _bootstrap_temp_vault(tmp_path, key, pdf_src, source_meta)
    ocr_parent = vault / ".paperforge" / "ocr"
    ocr_root = ocr_parent / key
    initial_meta = read_json(ocr_root / "meta.json")

    page_num, _, _, _, meta = worker_ocr.postprocess_ocr_result(
        vault,
        key,
        payload,
        meta=initial_meta,
    )
    assert page_num == 8
    assert not (ocr_root / ".pfocr-bundle").exists()
    meta["page_count"] = page_num
    meta["ocr_status"] = "done"
    from paperforge.core.io import write_json

    write_json(ocr_root / "meta.json", meta)
    assert worker_ocr.validate_ocr_meta({"ocr": ocr_parent}, meta) == ("done", "")

    rebuild_res = ocr_rebuild.rebuild_derived_for_key(vault, key)
    assert rebuild_res["status"] == "ok"
    assert not (ocr_root / ".pfocr-bundle").exists()
    rebuilt_meta = read_json(ocr_root / "meta.json")
    assert worker_ocr.validate_ocr_meta({"ocr": ocr_parent}, rebuilt_meta) == ("done", "")


# ---------------------------------------------------------------------------
# 5. Rebuild acceptance gates (false-success / transaction regressions)
# ---------------------------------------------------------------------------


def _stub_rebuild_gates(monkeypatch: pytest.MonkeyPatch, issue: str = "") -> Any:
    from paperforge.worker import ocr_rebuild

    monkeypatch.setattr(ocr_rebuild, "_source_issue", lambda vault, key: issue)
    monkeypatch.setattr(ocr_rebuild, "_require_free_space", lambda path: None)
    monkeypatch.setattr(
        "paperforge.worker._utils.pipeline_paths", lambda vault: {"ocr": Path(vault)}
    )
    return ocr_rebuild


def test_classify_recursively_unwraps_wrapped_winerror_and_enospc() -> None:
    from paperforge.worker.ocr_rebuild import classify_rebuild_failure

    inner = OSError("sharing violation")
    inner.winerror = 32  # type: ignore[attr-defined]
    wrapped = RuntimeError("engine failed")
    wrapped.__cause__ = inner
    assert classify_rebuild_failure(wrapped)[:2] == ("transient", "io_or_lock_busy")

    # Message-only wrap (no errno/winerror attributes anywhere).
    assert classify_rebuild_failure(RuntimeError("parse failed [WinError 5] Access is denied"))[0] == "transient"

    enospc = RuntimeError("write failed")
    enospc.__cause__ = OSError(28, "No space left on device")
    assert classify_rebuild_failure(enospc)[:2] == ("blocked", "enospc")

    class BundleCorruptionError(Exception):
        pass

    corrupt = RuntimeError("derive failed")
    corrupt.__cause__ = BundleCorruptionError("bad bundle")
    assert classify_rebuild_failure(corrupt)[0] == "cache_corrupt"

    assert classify_rebuild_failure({"reason": "source_conflict"})[:2] == ("source_conflict", "source_conflict")
    assert classify_rebuild_failure({"reason": "enospc"})[0] == "blocked"


def test_rebuild_entry_rejects_source_conflict_without_touching_legacy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ocr_rebuild = _stub_rebuild_gates(monkeypatch, issue="source_conflict")
    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")
    called: list[int] = []
    monkeypatch.setattr(
        ocr_rebuild,
        "_rebuild_one_paper_legacy",
        lambda *a, **k: called.append(1) or {"key": "X", "status": "ok"},
    )
    res = ocr_rebuild._rebuild_one_paper(tmp_path, "CONFLICT1")
    assert res["status"] == "failed"
    assert res["reason"] == "source_conflict"
    assert not called


def test_rebuild_entry_allows_no_pdf_but_blocks_enospc(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ocr_rebuild = _stub_rebuild_gates(monkeypatch, issue="no_pdf")
    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")
    monkeypatch.setattr(
        ocr_rebuild,
        "_rebuild_one_paper_legacy",
        lambda *a, **k: {"key": a[1] if len(a) > 1 else "X", "status": "ok"},
    )
    assert ocr_rebuild._rebuild_one_paper(tmp_path, "NOPDF001")["status"] == "ok"

    # Absent-from-index legacy papers are source_unknown: still rebuildable
    # from existing raw blocks (only positive conflict evidence blocks).
    monkeypatch.setattr(ocr_rebuild, "_source_issue", lambda vault, key: "source_unknown")
    assert ocr_rebuild._rebuild_one_paper(tmp_path, "NOPDF001")["status"] == "ok"

    def _enospc(path: Path) -> None:
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(ocr_rebuild, "_require_free_space", _enospc)
    res = ocr_rebuild._rebuild_one_paper(tmp_path, "NOPDF001")
    assert res["status"] == "failed"
    assert res["error_class"] == "blocked"
    assert res["error_code"] == "enospc"


def test_pfocr_rebuild_io_error_preserves_bundle_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pytest.importorskip("paperforge_ocr")
    from paperforge.integrations.pfocr import adapter
    from paperforge.worker import ocr as worker_ocr

    monkeypatch.setattr(adapter, "_require_free_space", lambda path: None)
    key = "VAMSAZMG"
    payload = _load_vamsazmg_payload()
    source_meta = _load_vamsazmg_source_meta()
    pdf_src = tmp_path / f"{key}.pdf"
    _build_pdf_for_paddle_payload(payload, pdf_src)
    vault, _ = _bootstrap_temp_vault(tmp_path, key, pdf_src, source_meta)
    ocr_root = vault / ".paperforge" / "ocr" / key

    (ocr_root / "canonical").mkdir(parents=True, exist_ok=True)
    (ocr_root / "canonical" / "blocks.raw.jsonl").write_text('{"paper_id": "x"}\n', encoding="utf-8")
    bundle_raw = ocr_root / ".pfocr-bundle" / "raw"
    bundle_raw.mkdir(parents=True, exist_ok=True)
    (bundle_raw / "raw_document.json").write_text("{}", encoding="utf-8")

    def _derive_boom(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("derive failed") from OSError(32, "sharing violation")

    parse_calls: list[int] = []
    monkeypatch.setattr(adapter, "derive_document", _derive_boom)
    monkeypatch.setattr(adapter, "parse_document", lambda *a, **k: parse_calls.append(1))

    with pytest.raises(RuntimeError):
        adapter.rebuild_derived_with_pfocr(vault, key)
    # A sharing violation is not bundle corruption: cache intact, no reparse.
    assert (bundle_raw / "raw_document.json").is_file()
    assert not parse_calls
    assert worker_ocr is not None


def test_pfocr_rebuild_validation_failure_rolls_back_previous_version(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pytest.importorskip("paperforge_ocr")
    from paperforge.core.io import read_json
    from paperforge.integrations.pfocr import adapter
    from paperforge.worker import ocr as worker_ocr
    from paperforge.worker.ocr import postprocess_ocr_result

    ocr_rebuild = _stub_rebuild_gates(monkeypatch)
    monkeypatch.setattr(adapter, "_require_free_space", lambda path: None)
    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "pfocr")

    key = "VAMSAZMG"
    payload = _load_vamsazmg_payload()
    source_meta = _load_vamsazmg_source_meta()
    pdf_src = tmp_path / f"{key}.pdf"
    _build_pdf_for_paddle_payload(payload, pdf_src)
    vault, _pdf_dest = _bootstrap_temp_vault(tmp_path, key, pdf_src, source_meta)
    ocr_root = vault / ".paperforge" / "ocr" / key
    _, _, _, _, _meta = postprocess_ocr_result(vault, key, payload, meta=read_json(ocr_root / "meta.json"))

    fulltext_before = (ocr_root / "fulltext.md").read_bytes()
    structured_before = (ocr_root / "structure" / "blocks.structured.jsonl").read_bytes()
    hash_before = (ocr_root / "index" / "result-hash.txt").read_bytes()
    meta_before = (ocr_root / "meta.json").read_bytes()

    monkeypatch.setattr(worker_ocr, "validate_ocr_meta", lambda paths, meta: ("done_incomplete", "forced failure"))
    res = ocr_rebuild.rebuild_derived_for_key(vault, key)

    assert res["status"] == "failed"
    assert res["reason"] == "validation_failed"
    assert (ocr_root / "fulltext.md").read_bytes() == fulltext_before
    assert (ocr_root / "structure" / "blocks.structured.jsonl").read_bytes() == structured_before
    assert (ocr_root / "index" / "result-hash.txt").read_bytes() == hash_before
    assert (ocr_root / "meta.json").read_bytes() == meta_before
    # Isolation marker stays: no hash publish, no pending clear, no downstream.
    assert (ocr_root / "index" / "result-hash.pending").exists()
    # Live bundle cache untouched: the staged copy was discarded, not swapped.
    assert (ocr_root / ".pfocr-bundle" / "raw" / "raw_document.json").is_file()
    assert not list(ocr_root.glob(".pfocr-bundle-stage-*"))
    assert not list(ocr_root.glob(".pfocr-bundle-old-*"))
    assert not list(ocr_root.glob(".pfocr-snap-*"))


def test_pfocr_postprocess_parse_failure_rolls_back_result_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Failure injection: parse_document blows up mid-postprocess. The old
    result.json, bundle cache, and fulltext must survive byte-identical,
    with no staged/snapshot leftovers (explicit cleanup, no GC reliance)."""
    pytest.importorskip("paperforge_ocr")
    from paperforge.core.io import read_json
    from paperforge.integrations.pfocr import adapter
    from paperforge.worker.ocr import postprocess_ocr_result

    monkeypatch.setattr(adapter, "_require_free_space", lambda path: None)
    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "pfocr")

    key = "VAMSAZMG"
    payload = _load_vamsazmg_payload()
    source_meta = _load_vamsazmg_source_meta()
    pdf_src = tmp_path / f"{key}.pdf"
    _build_pdf_for_paddle_payload(payload, pdf_src)
    vault, _ = _bootstrap_temp_vault(tmp_path, key, pdf_src, source_meta)
    ocr_root = vault / ".paperforge" / "ocr" / key
    postprocess_ocr_result(vault, key, payload, meta=read_json(ocr_root / "meta.json"))

    result_before = (ocr_root / "json" / "result.json").read_bytes()
    bundle_before = (ocr_root / ".pfocr-bundle" / "raw" / "raw_document.json").read_bytes()
    fulltext_before = (ocr_root / "fulltext.md").read_bytes()
    meta_before = (ocr_root / "meta.json").read_bytes()

    def _parse_boom(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("injected parse failure")

    monkeypatch.setattr(adapter, "parse_document", _parse_boom)
    with pytest.raises(RuntimeError, match="injected parse failure"):
        adapter.postprocess_with_pfocr(vault, key, payload, meta=read_json(ocr_root / "meta.json"))

    assert (ocr_root / "json" / "result.json").read_bytes() == result_before
    assert (ocr_root / ".pfocr-bundle" / "raw" / "raw_document.json").read_bytes() == bundle_before
    assert (ocr_root / "fulltext.md").read_bytes() == fulltext_before
    assert (ocr_root / "meta.json").read_bytes() == meta_before
    assert not list(ocr_root.glob(".pfocr-bundle-stage-*"))
    assert not list(ocr_root.glob(".pfocr-bundle-old-*"))
    assert not list(ocr_root.glob(".pfocr-snap-*"))
    assert not list((ocr_root / "json").glob(".pfocr-snap-*"))
    # Isolation marker stays so the memory layer never consumes the old
    # artifacts as if this failed run had published them.
    assert (ocr_root / "index" / "result-hash.pending").exists()


def test_run_derived_rebuild_salvages_result_only_paper(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Rust salvage_action=backfill_from_result_json: a paper with only
    result.json (no canonical raw blocks) must rebuild through
    run_derived_rebuild_for_keys via backfill, leaving result.json intact."""
    pytest.importorskip("paperforge_ocr")
    from paperforge.core.io import read_json
    from paperforge.integrations.pfocr import adapter
    from paperforge.worker import ocr_rebuild
    from paperforge.worker.ocr import postprocess_ocr_result

    monkeypatch.setattr(adapter, "_require_free_space", lambda path: None)
    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "pfocr")
    monkeypatch.setattr(
        "paperforge.services.vault_engine.sync_ocr_catalog", lambda *a, **k: None
    )
    monkeypatch.setattr("paperforge.memory.builder.build_for_keys", lambda *a, **k: None)

    key = "VAMSAZMG"
    payload = _load_vamsazmg_payload()
    source_meta = _load_vamsazmg_source_meta()
    pdf_src = tmp_path / f"{key}.pdf"
    _build_pdf_for_paddle_payload(payload, pdf_src)
    vault, _ = _bootstrap_temp_vault(tmp_path, key, pdf_src, source_meta)
    ocr_root = vault / ".paperforge" / "ocr" / key
    postprocess_ocr_result(vault, key, payload, meta=read_json(ocr_root / "meta.json"))

    result_before = (ocr_root / "json" / "result.json").read_bytes()
    (ocr_root / "canonical" / "blocks.raw.jsonl").unlink()
    assert not (ocr_root / "canonical" / "blocks.raw.jsonl").exists()

    agg = ocr_rebuild.run_derived_rebuild_for_keys(vault, [key], parallel=0)

    assert agg["success_keys"] == [key], agg
    assert (ocr_root / "canonical" / "blocks.raw.jsonl").is_file()
    assert (ocr_root / "json" / "result.json").read_bytes() == result_before


def test_pfocr_rebuild_page_count_mismatch_rejected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Recorded meta page_count contradicting the bundle's actual pages
    blocks publication (actual len(bundle pages) is authoritative)."""
    pytest.importorskip("paperforge_ocr")
    from paperforge.core.io import read_json, write_json
    from paperforge.integrations.pfocr import adapter
    from paperforge.worker.ocr import postprocess_ocr_result

    ocr_rebuild = _stub_rebuild_gates(monkeypatch)
    monkeypatch.setattr(adapter, "_require_free_space", lambda path: None)
    monkeypatch.setattr(adapter, "_source_issue_for", lambda vault, key: "")
    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "pfocr")

    key = "VAMSAZMG"
    payload = _load_vamsazmg_payload()
    source_meta = _load_vamsazmg_source_meta()
    pdf_src = tmp_path / f"{key}.pdf"
    _build_pdf_for_paddle_payload(payload, pdf_src)
    vault, _ = _bootstrap_temp_vault(tmp_path, key, pdf_src, source_meta)
    ocr_root = vault / ".paperforge" / "ocr" / key
    postprocess_ocr_result(vault, key, payload, meta=read_json(ocr_root / "meta.json"))

    meta = read_json(ocr_root / "meta.json")
    meta["page_count"] = 99
    write_json(ocr_root / "meta.json", meta)
    fulltext_before = (ocr_root / "fulltext.md").read_bytes()

    res = ocr_rebuild.rebuild_derived_for_key(vault, key)

    assert res["status"] == "failed"
    assert res["reason"] == "validation_failed"
    assert "page_count mismatch" in res["error"]
    assert (ocr_root / "fulltext.md").read_bytes() == fulltext_before
    assert not list(ocr_root.glob(".pfocr-bundle-stage-*"))


def test_run_derived_rebuild_reports_catalog_sync_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """sync_ocr_catalog failure must surface as catalog_stale + a blocked
    failure record (prevents silent repeat auto-runs), not be swallowed."""
    from paperforge.worker import ocr_rebuild

    monkeypatch.setattr(
        ocr_rebuild, "_rebuild_one_paper", lambda vault, key: {"key": key, "status": "ok"}
    )
    monkeypatch.setattr(ocr_rebuild, "_source_issue", lambda vault, key: "")
    monkeypatch.setattr(ocr_rebuild, "_require_free_space", lambda path: None)

    def _catalog_boom(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("catalog db locked")

    monkeypatch.setattr("paperforge.services.vault_engine.sync_ocr_catalog", _catalog_boom)
    monkeypatch.setattr("paperforge.memory.builder.build_for_keys", lambda *a, **k: None)
    monkeypatch.setattr(
        "paperforge.services.vault_engine.record_ocr_upgrade_failures", lambda *a, **k: None
    )

    agg = ocr_rebuild.run_derived_rebuild_for_keys(tmp_path, ["CATKEY1"], parallel=0)

    assert agg["success_keys"] == ["CATKEY1"]
    assert agg["catalog_stale"] is True
    assert agg["catalog_stale_keys"] == ["CATKEY1"]
    assert "catalog db locked" in agg["catalog_sync_error"]
    catalog_failures = [d for d in agg["failure_details"] if d["error_code"] == "catalog_sync_failed"]
    assert catalog_failures and catalog_failures[0]["error_class"] == "blocked"
