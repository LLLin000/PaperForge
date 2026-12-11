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
    assert rebuilt_meta.get("last_backup_at")
    backup_rel = rebuilt_meta.get("last_backup_path")
    assert backup_rel and (ocr_root / backup_rel).is_file()
    assert user_edit_marker in (ocr_root / backup_rel).read_text(encoding="utf-8")
    assert user_edit_marker not in user_fulltext.read_text(encoding="utf-8")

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
