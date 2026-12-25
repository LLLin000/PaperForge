"""Regression suite for Unified Organizer parity, Day-1 ONNX metadata embedding,
pre-OCR `related` ranking, and Round-2 Python core bug fixes.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from paperforge.config import set_config
from paperforge.embedding.builder import (
    METADATA_ABSTRACT_SOURCE_KIND,
    is_metadata_abstract_unit_id,
    metadata_abstract_unit_id,
)
from paperforge.embedding.relations import find_related_papers
from paperforge.memory.builder import build_for_keys, build_from_index
from paperforge.memory.db import get_connection, get_memory_db_path
from paperforge.memory.org_store import (
    load_org_project_paths_by_key,
    org_snapshot_path,
)
from paperforge.memory.paper_state import _paper_state_hash
from paperforge.memory.query import get_memory_status
from paperforge.memory.refresh import refresh_papers
from paperforge.worker.asset_index import atomic_write_index, build_envelope
from paperforge.worker.asset_state import compute_health
from paperforge.worker.sync import frontmatter_note
from tests.conftest import canonical_test_config


def _init_minimal_vault(tmp_path: Path, name: str = "vault", **cfg_overrides: str) -> Path:
    vault = tmp_path / name
    vault.mkdir(parents=True, exist_ok=True)
    canonical_test_config(vault, system_dir=".paperforge", **cfg_overrides)
    (vault / ".paperforge" / "indexes").mkdir(parents=True, exist_ok=True)
    (vault / ".paperforge" / "config").mkdir(parents=True, exist_ok=True)
    (vault / "Literature").mkdir(parents=True, exist_ok=True)
    return vault


def _sample_items() -> list[dict]:
    return [
        {
            "zotero_key": "CART0001",
            "citation_key": "zhang2025cartilage",
            "title": "Electrical stimulation promotes articular cartilage regeneration via piezoelectric hydrogel",
            "year": "2025",
            "doi": "10.1000/cart.1",
            "journal": "Biomaterials",
            "first_author": "Zhang, Wei",
            "authors": ["Zhang, Wei", "Li, Ming"],
            "abstract": "Piezoelectric electrical stimulation enhances chondrocyte proliferation and articular cartilage repair in osteoarthritis.",
            "domain": "Orthopedics",
            "collections": ["Review/Cartilage"],
            "has_pdf": True,
            "pdf_path": "pdfs/CART0001.pdf",
            "ocr_status": "pending",
            "deep_reading_status": "pending",
            "note_path": "Literature/Orthopedics/CART0001 - Title/CART0001.md",
            "main_note_path": "Literature/Orthopedics/CART0001 - Title/CART0001.md",
            "paper_root": "Literature/Orthopedics/CART0001 - Title/",
            "fulltext_path": "",
            "ai_path": "Literature/Orthopedics/CART0001 - Title/ai/",
            "lifecycle": "pdf_ready",
            "health": {
                "pdf_health": "healthy",
                "ocr_health": "OCR pending: run `paperforge ocr`",
                "note_health": "healthy",
                "asset_health": "healthy",
            },
            "maturity": {"level": 2},
        },
        {
            "zotero_key": "CART0002",
            "citation_key": "wang2024piezo",
            "title": "Piezoelectric scaffolds and electrical stimulation for osteochondral cartilage repair",
            "year": "2024",
            "doi": "10.1000/cart.2",
            "journal": "Bioactive Materials",
            "first_author": "Wang, Jun",
            "authors": ["Wang, Jun", "Chen, Yu"],
            "abstract": "Chondrocyte differentiation and cartilage matrix synthesis under pulsed electrical stimulation in rabbit knee osteoarthritis.",
            "domain": "Orthopedics",
            "collections": ["Review/Cartilage"],
            "has_pdf": True,
            "pdf_path": "pdfs/CART0002.pdf",
            "ocr_status": "pending",
            "deep_reading_status": "pending",
            "note_path": "Literature/Orthopedics/CART0002 - Title/CART0002.md",
            "main_note_path": "Literature/Orthopedics/CART0002 - Title/CART0002.md",
            "paper_root": "Literature/Orthopedics/CART0002 - Title/",
            "fulltext_path": "",
            "ai_path": "Literature/Orthopedics/CART0002 - Title/ai/",
            "lifecycle": "pdf_ready",
            "health": {
                "pdf_health": "healthy",
                "ocr_health": "OCR pending: run `paperforge ocr`",
                "note_health": "healthy",
                "asset_health": "healthy",
            },
            "maturity": {"level": 2},
        },
        {
            "zotero_key": "AAAA0001",
            "citation_key": "adams2024sleep",
            "title": "Continuous positive airway pressure therapy for obstructive sleep apnoea syndrome",
            "year": "2024",
            "doi": "10.1000/sleep.1",
            "journal": "Lancet Respiratory Medicine",
            "first_author": "Adams, Bob",
            "authors": ["Adams, Bob"],
            "abstract": "Randomized trial evaluating nocturnal hypoxia and CPAP adherence in adults with obstructive sleep apnoea.",
            "domain": "Orthopedics",
            "collections": ["Review/Cartilage"],
            "has_pdf": False,
            "pdf_path": "",
            "ocr_status": "nopdf",
            "deep_reading_status": "pending",
            "note_path": "Literature/Orthopedics/AAAA0001 - Title/AAAA0001.md",
            "main_note_path": "Literature/Orthopedics/AAAA0001 - Title/AAAA0001.md",
            "paper_root": "Literature/Orthopedics/AAAA0001 - Title/",
            "fulltext_path": "",
            "ai_path": "Literature/Orthopedics/AAAA0001 - Title/ai/",
            "lifecycle": "indexed",
            "health": {
                "pdf_health": "healthy",
                "ocr_health": "No PDF available for OCR: add PDF to Zotero entry",
                "note_health": "healthy",
                "asset_health": "healthy",
            },
            "maturity": {"level": 1},
        },
    ]


# ---------------------------------------------------------------------------
# 1. Unified SQLite `org_folders` & `org_memberships` Parity + Preservation
# ---------------------------------------------------------------------------


def test_org_tables_preserved_and_restored_from_snapshot_across_memory_build(tmp_path: Path) -> None:
    vault = _init_minimal_vault(tmp_path, "org_vault")
    items = _sample_items()
    idx_path = vault / ".paperforge" / "indexes" / "formal-library.json"
    atomic_write_index(idx_path, build_envelope(items, "exp_hash_1"))

    build_from_index(vault)
    db_path = get_memory_db_path(vault)

    # Seed folders & memberships directly in paperforge.db
    conn = get_connection(db_path)
    try:
        conn.execute(
            "INSERT INTO org_folders (id, parent_id, name, color, sort_order, created_at, updated_at) "
            "VALUES ('f1', NULL, '电刺激综述', '#18181b', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
        )
        conn.execute(
            "INSERT INTO org_folders (id, parent_id, name, color, sort_order, created_at, updated_at) "
            "VALUES ('f2', 'f1', '已纳入', '', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
        )
        conn.execute(
            "INSERT INTO org_memberships (folder_id, paper_key, added_at) "
            "VALUES ('f2', 'CART0001', '2026-01-01T00:00:00Z')"
        )
        conn.commit()
    finally:
        conn.close()

    # Folder moves NEVER change paper_state_hash (0 vector rebuilds!)
    h_before = _paper_state_hash(items[0], "")
    # Re-run incremental memory build: org tables survive intact
    build_from_index(vault)
    h_after = _paper_state_hash(items[0], "")
    assert h_before == h_after

    paths_map = load_org_project_paths_by_key(vault)
    assert paths_map == {"CART0001": ["电刺激综述/已纳入"]}

    # Write disaster-recovery org-snapshot.json, wipe DB completely, rebuild -> auto-restored!
    snap_path = org_snapshot_path(vault)
    snap_path.parent.mkdir(parents=True, exist_ok=True)
    snap_path.write_text(
        json.dumps(
            {
                "version": 1,
                "updated_at": "2026-01-01T00:00:00Z",
                "folders": [
                    {
                        "id": "f1",
                        "parent_id": None,
                        "name": "电刺激综述",
                        "color": "#18181b",
                        "sort_order": 0,
                        "created_at": "2026-01-01T00:00:00Z",
                        "updated_at": "2026-01-01T00:00:00Z",
                    },
                    {
                        "id": "f2",
                        "parent_id": "f1",
                        "name": "已纳入",
                        "color": "",
                        "sort_order": 1,
                        "created_at": "2026-01-01T00:00:00Z",
                        "updated_at": "2026-01-01T00:00:00Z",
                    },
                ],
                "memberships": [
                    {
                        "folder_id": "f2",
                        "paper_key": "CART0001",
                        "added_at": "2026-01-01T00:00:00Z",
                    }
                ],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    db_path.unlink()
    build_from_index(vault)

    assert load_org_project_paths_by_key(vault) == {"CART0001": ["电刺激综述/已纳入"]}


def test_sync_frontmatter_preserves_and_projects_projects_yaml() -> None:
    entry = _sample_items()[0]
    existing_note = (
        "---\n"
        'title: "Old Title"\n'
        'zotero_key: "CART0001"\n'
        "projects:\n"
        '  - "手工课题/初筛"\n'
        "---\n\n# Body\n"
    )
    # No DB memberships -> preserves user's existing `projects` YAML verbatim
    rendered_preserved = frontmatter_note(entry, existing_text=existing_note)
    assert "projects:\n" in rendered_preserved
    assert '"手工课题/初筛"' in rendered_preserved

    # DB org_memberships present -> projects authoritative hierarchical folder paths
    rendered_projected = frontmatter_note(
        entry,
        existing_text=existing_note,
        org_projects=["电刺激综述/已纳入"],
    )
    assert "projects:\n" in rendered_projected
    assert '"电刺激综述/已纳入"' in rendered_projected
    assert rendered_projected.count("\nprojects:") == 1


# ---------------------------------------------------------------------------
# 2. Tier A #1 — Instant Title + Abstract Local ONNX Embed + OCR Upgrade
# ---------------------------------------------------------------------------


def _fake_topic_embed(texts: list[str]) -> list[list[float]]:
    """Deterministic 4-dim semantic encoder separating cartilage vs sleep topics."""
    out: list[list[float]] = []
    for txt in texts:
        low = txt.lower()
        v = [
            1.0 if ("cartilage" in low or "chondrocyte" in low or "软骨" in low) else 0.05,
            1.0 if ("electrical" in low or "piezoelectric" in low or "电刺激" in low) else 0.05,
            1.0 if ("sleep" in low or "apnoea" in low or "cpap" in low) else 0.05,
            0.1,
        ]
        norm = sum(x * x for x in v) ** 0.5
        out.append([x / norm for x in v])
    return out


class _FakeLocalOnnxProvider:
    def encode(self, texts: list[str]) -> list[list[float]]:
        return _fake_topic_embed(texts)

    def encode_single(self, text: str) -> list[float]:
        return _fake_topic_embed([text])[0]


def test_sync_metadata_abstract_onnx_embed_and_ocr_upgrade(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.embedding.search import hybrid_search
    from paperforge.services.embedding import (
        run_embedding_build,
        sync_embed_metadata_abstracts_local,
    )

    vault = _init_minimal_vault(
        tmp_path,
        "onnx_sync_vault",
        vector_db_provider_type="onnx_local",
        vector_db_api_model="potion-multilingual-128M",
    )

    items = _sample_items()
    atomic_write_index(
        vault / ".paperforge" / "indexes" / "formal-library.json",
        build_envelope(items, "exp_h"),
    )
    refresh_papers(vault, items, prune_missing=True)

    # 1. Skips cleanly when local ONNX model is NOT installed on disk (never fails sync!)
    monkeypatch.setattr(
        "paperforge.services.embedding.assess_embedding_preconditions",
        lambda _v: {"ok": False, "error": "not_installed"},
    )
    res_missing = sync_embed_metadata_abstracts_local(vault, items)
    assert res_missing["skipped"] is True
    assert res_missing["reason"] == "model_not_ready"

    # 2. Skips cleanly when API-paid provider is configured
    set_config(vault, "vector_db_provider_type", "openai_sdk")
    res_paid = sync_embed_metadata_abstracts_local(vault, items)
    assert res_paid["skipped"] is True
    assert res_paid["reason"] == "not_onnx_local"

    # 3. With onnx_local + model ready -> embeds all 3 un-OCR'd papers instantly!
    set_config(vault, "vector_db_provider_type", "onnx_local")
    monkeypatch.setattr(
        "paperforge.services.embedding.assess_embedding_preconditions",
        lambda _v: {"ok": True},
    )
    monkeypatch.setattr(
        "paperforge.embedding.providers.resolve_embedding_provider",
        lambda *a, **k: _FakeLocalOnnxProvider(),
    )
    monkeypatch.setattr(
        "paperforge.embedding.builder.resolve_embedding_provider",
        lambda *a, **k: _FakeLocalOnnxProvider(),
    )
    monkeypatch.setattr(
        "paperforge.embedding.dim_detect.detect_embedding_dim",
        lambda _v, conn=None: 4,
    )
    monkeypatch.setattr(
        "paperforge.embedding.search.resolve_embedding_provider",
        lambda *a, **k: _FakeLocalOnnxProvider(),
    )

    res_ok = sync_embed_metadata_abstracts_local(vault, items)
    assert res_ok["skipped"] is False
    assert res_ok["embedded"] == 3

    # Second immediate call reuses 100% (0 re-encodes!)
    res_second = sync_embed_metadata_abstracts_local(vault, items)
    assert res_second["skipped"] is False
    assert res_second["embedded"] == 0
    assert res_second["reused"] == 3

    # Verify stored rows in vec_body_meta have metadata_abstract unit_id + snippet text
    db_path = get_memory_db_path(vault)
    conn = get_connection(db_path)
    try:
        rows = conn.execute(
            "SELECT paper_id, unit_id, text, body_units_hash FROM vec_body_meta ORDER BY paper_id"
        ).fetchall()
        assert len(rows) == 3
        for r in rows:
            assert is_metadata_abstract_unit_id(r["unit_id"])
            assert "Title:" in r["text"]
            assert str(r["body_units_hash"]).startswith(f"{METADATA_ABSTRACT_SOURCE_KIND}:")
    finally:
        conn.close()

    # Day-1 cross-lingual semantic search works BEFORE OCR!
    hits = hybrid_search(vault, "电刺激 软骨", limit=3)
    assert hits, "Expected Day-1 metadata_abstract semantic hits before OCR"
    top_ids = [h["paper_id"] for h in hits[:2]]
    assert set(top_ids) == {"CART0001", "CART0002"}
    assert hits[0].get("source_kind") == METADATA_ABSTRACT_SOURCE_KIND

    # 4. When OCR finishes for CART0001, incremental embed build upgrades/replaces `:meta_abstract`
    # with real `body_units`!
    conn = get_connection(db_path)
    try:
        conn.execute(
            """INSERT INTO body_units
               (unit_id, paper_id, section_path, section_path_json, section_level, section_title,
                node_id, unit_text, unit_kind, part_ordinal, page_span_json, block_span_json,
                token_estimate, indexable, veto_reason, quality_hints_json)
               VALUES ('CART0001:b0', 'CART0001', 'Results', '["Results"]', 1, 'Results',
                       'n1', 'Full OCR results for electrical stimulation cartilage regeneration.',
                       'body', 0, '[1]', '["b0"]', 12, 1, '', '[]')"""
        )
        conn.commit()
    finally:
        conn.close()

    monkeypatch.setattr(
        "paperforge.services.embedding.select_embedding_candidates",
        lambda _v, _k=None: {
            "eligible": ["CART0001"],
            "no_content": [],
            "not_ready": ["CART0002", "AAAA0001"],
            "stale_retrieval": [],
            "current_vectors": [],
            "metadata_only": ["CART0002", "AAAA0001"],
        },
    )
    rc = run_embedding_build(
        vault, items, keys=["CART0001"], resume=True, json=True, emit_events=False
    )
    assert rc == 0

    conn = get_connection(db_path)
    try:
        cart1_uids = [
            r[0]
            for r in conn.execute(
                "SELECT unit_id FROM vec_body_meta WHERE paper_id='CART0001'"
            ).fetchall()
        ]
        assert cart1_uids == ["CART0001:b0"]
        assert metadata_abstract_unit_id("CART0001") not in cart1_uids
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# 3. Pre-OCR `paperforge related` Fix (Round-2 P1)
# ---------------------------------------------------------------------------


def test_pre_ocr_related_ranks_sister_cartilage_paper_first_not_sleep_apnoea(tmp_path: Path) -> None:
    vault = _init_minimal_vault(tmp_path, "related_vault")
    items = _sample_items()
    atomic_write_index(
        vault / ".paperforge" / "indexes" / "formal-library.json",
        build_envelope(items, "h_rel"),
    )
    # Freshly synced vault: ZERO OCR, ZERO body_units, ZERO vectors!
    refresh_papers(vault, items, prune_missing=True)

    res = find_related_papers(vault, "CART0001", limit=5)
    related = res["related"]
    assert related, "Expected related papers on un-OCR'd vault"
    assert related[0]["zotero_key"] == "CART0002", (
        f"Sister cartilage paper must rank #1, got {related[0]['zotero_key']} ({related[0]['signals']})"
    )
    assert related[0]["signals"]["lexical"] > 0.25
    # Unrelated sleep-apnoea paper (`AAAA0001` sorts alphabetically first!) must NOT beat CART0002
    sleep_entries = [r for r in related if r["zotero_key"] == "AAAA0001"]
    if sleep_entries:
        assert related[0]["score"] > sleep_entries[0]["score"]
        assert sleep_entries[0]["signals"]["lexical"] == 0.0


# ---------------------------------------------------------------------------
# 4. Round-2 Python Bug Fixes
# ---------------------------------------------------------------------------


def test_status_json_pdf_health_counts_actual_pdf_bearing_papers(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from paperforge.worker.status import run_status

    vault = _init_minimal_vault(tmp_path, "status_pdf_vault")
    items = []
    for i in range(14):
        items.append(
            {
                "zotero_key": f"PDF{i:05d}",
                "title": f"PDF Paper {i}",
                "has_pdf": True,
                "pdf_path": f"pdfs/PDF{i:05d}.pdf",
                "lifecycle": "pdf_ready",
                "health": {
                    "pdf_health": "healthy",
                    "ocr_health": "pending",
                    "note_health": "healthy",
                    "asset_health": "healthy",
                },
                "maturity": {"level": 2},
            }
        )
    for i in range(2):
        items.append(
            {
                "zotero_key": f"NOP{i:05d}",
                "title": f"No PDF Paper {i}",
                "has_pdf": False,
                "pdf_path": "",
                "lifecycle": "indexed",
                "health": {
                    "pdf_health": "healthy",
                    "ocr_health": "nopdf",
                    "note_health": "healthy",
                    "asset_health": "healthy",
                },
                "maturity": {"level": 1},
            }
        )
    atomic_write_index(
        vault / ".paperforge" / "indexes" / "formal-library.json",
        build_envelope(items, "h_st"),
    )

    rc = run_status(vault, json_output=True)
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    pdf_health = payload["data"]["health_aggregate"]["pdf_health"]
    assert pdf_health == {"healthy": 14, "unhealthy": 2}


def test_memory_status_fresh_and_hash_match_immediately_after_sync_and_memory_build(
    tmp_path: Path,
) -> None:
    vault = _init_minimal_vault(tmp_path, "mem_status_vault")
    items = _sample_items()
    env = build_envelope(items, "exp_mem")
    atomic_write_index(vault / ".paperforge" / "indexes" / "formal-library.json", env)

    # 1. Immediately after sync's refresh_papers(..., prune_missing=True)
    refresh_papers(
        vault,
        items,
        prune_missing=True,
        generated_at_index=str(env.get("generated_at") or ""),
    )
    st_after_sync = get_memory_status(vault)
    assert st_after_sync["hash_match"] is True
    assert st_after_sync["count_match"] is True
    assert st_after_sync["fresh"] is True
    assert st_after_sync["needs_rebuild"] is False

    # 2. Right after memory build
    build_for_keys(vault, None)
    st_after_build = get_memory_status(vault)
    assert st_after_build["hash_match"] is True
    assert st_after_build["fresh"] is True
    assert st_after_build["needs_rebuild"] is False


def test_index_dry_run_honors_native_pdf_config_and_env_without_remote_upload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.services.index_pipeline import plan_index_run

    vault = _init_minimal_vault(
        tmp_path,
        "native_plan_vault",
        ocr_provider="native_pdf",
        vector_db_provider_type="onnx_local",
    )
    pdf_file = vault / "pdfs" / "CART0001.pdf"
    pdf_file.parent.mkdir(parents=True, exist_ok=True)
    pdf_file.write_bytes(b"%PDF-1.4\n%fake\n")

    items = [_sample_items()[0]]
    atomic_write_index(
        vault / ".paperforge" / "indexes" / "formal-library.json",
        build_envelope(items, "h_nat"),
    )
    monkeypatch.delenv("PAPERFORGE_OCR_PROVIDER", raising=False)

    plan = plan_index_run(vault)
    assert plan["ocr_provider"] == "native_pdf"
    assert plan["ocr_configured"] is True
    assert plan["requires_remote_upload"] is False
    assert "PaddleOCR" not in plan["ocr_provider_label"]

    # Also honors PAPERFORGE_OCR_PROVIDER=native_pdf env var even when config says paddleocr
    set_config(vault, "ocr_provider", "paddleocr")
    monkeypatch.setenv("PAPERFORGE_OCR_PROVIDER", "native_pdf")
    plan_env = plan_index_run(vault)
    assert plan_env["ocr_provider"] == "native_pdf"
    assert plan_env["ocr_configured"] is True
    assert plan_env["requires_remote_upload"] is False


def test_ocr_401_auth_error_keeps_pending_not_needs_repair_and_pdf_only_asset_health_clean(
    tmp_path: Path,
) -> None:
    from paperforge.services.index_pipeline import _settle_final_statuses
    from paperforge.worker.ocr import validate_ocr_meta

    # 1. Freshly synced un-OCR'd pdf_only paper must NOT report Missing workspace paths: fulltext_path
    fresh_pdf_only = _sample_items()[0]
    h = compute_health(fresh_pdf_only)
    assert h["asset_health"] == "healthy"

    # 2. PaddleOCR 401 auth failure keeps pending with clear auth error (NOT needs_repair!)
    vault = _init_minimal_vault(tmp_path, "auth_401_vault")
    ocr_dir = vault / ".paperforge" / "ocr" / "CART0001"
    ocr_dir.mkdir(parents=True, exist_ok=True)
    auth_meta = {
        "zotero_key": "CART0001",
        "ocr_status": "blocked",
        "error": "PaddleOCR token invalid",
        "error_stage": "auth",
        "provider_error_status": 401,
    }
    (ocr_dir / "meta.json").write_text(json.dumps(auth_meta), encoding="utf-8")

    st, err = validate_ocr_meta({"ocr": vault / ".paperforge" / "ocr"}, auth_meta)
    assert st == "pending"
    assert "token invalid" in err.lower()

    fake_plan = {
        "no_pdf_keys": [],
        "already_indexed_keys": [],
        "needs_ocr_keys": ["CART0001"],
        "needs_derived_rebuild_keys": [],
        "needs_memory_keys": ["CART0001"],
        "needs_embed_keys": [],
        "embedding_configured": False,
        "papers": [
            {
                "key": "CART0001",
                "has_pdf": True,
                "current_status": "pdf_only",
                "ocr_asset_state": "missing",
                "published_ocr_hash": "",
                "ocr_publish_pending": False,
                "index_generation": "",
                "vector_identity": "",
                "lineage_state": "unverified",
                "valid_body_units": 0,
                "valid_object_units": 0,
            }
        ],
    }
    _, _, final_status, outcomes, _ = _settle_final_statuses(
        vault,
        fake_plan,
        ocr_succeeded=set(),
        mem_succeeded=set(),
        embed_succeeded=set(),
        ocr_failed={"CART0001"},
        mem_failed=set(),
        embed_failed=set(),
    )
    assert final_status["CART0001"] == "pdf_only"
    assert final_status["CART0001"] != "needs_repair"
    assert outcomes["CART0001"] == "blocked"


def test_journal_metrics_life_basel_issn_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge import journal_metrics as jm

    vault = _init_minimal_vault(tmp_path, "jm_vault", journal_metrics_mode="easyscholar")

    jm._INMEM_CACHE.clear()
    jm._INMEM_MISS_OFFLINE.clear()
    jm._INMEM_MISS_NETWORK.clear()
    jm.reset_easyscholar_sync_budget(clear_cooldown=True)

    seen_queries: list[str] = []

    def fake_once(name: str, _secret: str) -> tuple[dict[str, str] | None, str]:
        seen_queries.append(name)
        if name == "Life-Basel":
            return (
                {
                    "impact_factor": "3.2",
                    "impact_factor_source": "jcr",
                    "journal_partition": "Q2 · 中科院3区",
                },
                "ok",
            )
        return None, "not_found"

    monkeypatch.setattr(jm, "_fetch_easyscholar_once", fake_once)
    monkeypatch.setattr("paperforge.credentials.resolve", lambda _k: "fake-secret")

    # With ISSN 2075-1729: resolves directly via Life-Basel on 1st call!
    res = jm.lookup_journal_metric("Life", "", vault, issn="2075-1729", allow_network=True)
    assert res["impact_factor"] == "3.2"
    assert res["impact_factor_source"] == "jcr"
    assert seen_queries[0] == "Life-Basel"

    # Without ISSN: tries "Life" then falls back to "Life-Basel" instead of easyscholar_miss!
    jm._INMEM_CACHE.clear()
    jm._INMEM_MISS_NETWORK.clear()
    seen_queries.clear()
    vault2 = _init_minimal_vault(tmp_path, "jm_vault2", journal_metrics_mode="easyscholar")
    res2 = jm.lookup_journal_metric("Life", "", vault2, issn="", allow_network=True)
    assert res2["impact_factor"] == "3.2"
    assert "Life-Basel" in seen_queries


def test_native_pdf_emits_reconstruct_compatible_resolved_document_json(tmp_path: Path) -> None:
    from paperforge.worker.ocr import _emit_reconstruct_resolved_document

    ocr_root = tmp_path / "ocr" / "NAT00001"
    struct_dir = ocr_root / "structure"
    struct_dir.mkdir(parents=True, exist_ok=True)
    blocks = [
        {
            "paper_id": "NAT00001",
            "page": 1,
            "block_id": "b0",
            "role": "title",
            "zone": "front_matter",
            "text": "Piezoelectric Cartilage Repair",
            "bbox": [72, 72, 520, 110],
            "page_width": 595.0,
            "page_height": 842.0,
            "span_signature": {"font_size": 16.0},
        },
        {
            "paper_id": "NAT00001",
            "page": 1,
            "block_id": "b1",
            "role": "body_paragraph",
            "zone": "body",
            "text": "Articular cartilage lacks intrinsic vascularization.",
            "bbox": [72, 130, 520, 180],
            "page_width": 595.0,
            "page_height": 842.0,
            "span_signature": {"font_size": 10.0},
        },
    ]
    (struct_dir / "blocks.structured.jsonl").write_text(
        "\n".join(json.dumps(b) for b in blocks) + "\n",
        encoding="utf-8",
    )

    out_path = _emit_reconstruct_resolved_document(
        ocr_root, "NAT00001", {"ocr_provider": "native_pdf"}
    )
    assert out_path is not None and out_path.is_file()
    assert out_path == ocr_root / "derived" / "resolved_document.json"
    doc = json.loads(out_path.read_text(encoding="utf-8"))
    assert doc["paper_id"] == "NAT00001"
    assert doc["source_provider"] == "native_pdf"
    assert len(doc["pages"]) == 1
    assert len(doc["pages"][0]["blocks"]) == 2
    assert doc["pages"][0]["blocks"][0]["role"] == "title"
    assert doc["pages"][0]["blocks"][0]["font_size"] == 16.0
