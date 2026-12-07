from __future__ import annotations

from unittest.mock import MagicMock, patch

from tests.test_lineage import _make_vault


def _seed_units(vault, keys: tuple[str, ...]) -> None:
    from paperforge.memory.db import ensure_vec_extension, get_connection, get_memory_db_path
    from paperforge.memory.schema import ensure_schema

    conn = get_connection(get_memory_db_path(vault))
    try:
        ensure_vec_extension(conn)
        ensure_schema(conn)
        for k in keys:
            conn.execute(
                "INSERT OR IGNORE INTO body_units "
                "(unit_id, paper_id, section_path, unit_text, page_span_json, "
                "block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) "
                "VALUES (?, ?, '/', 'content', '[]', '[]', 1, 1, '', '{}')",
                (f"{k}-u1", k),
            )
        conn.commit()
    finally:
        conn.close()


def test_select_embedding_candidates_populates_current_vectors(tmp_path):
    from paperforge.services.embedding import select_embedding_candidates

    vault = _make_vault(tmp_path, keys=("CUR1", "STALE1", "MISS1"))
    _seed_units(vault, ("CUR1", "STALE1", "MISS1"))

    fake_envelope = {
        "papers": {
            "CUR1": {"ocr": "current", "retrieval": "current", "vector": "current"},
            "STALE1": {"ocr": "current", "retrieval": "current", "vector": "stale"},
            "MISS1": {"ocr": "current", "retrieval": "current", "vector": "missing"},
        }
    }
    with patch("paperforge.lineage.probe_lineage", return_value=fake_envelope):
        cand = select_embedding_candidates(vault)

    assert sorted(cand["eligible"]) == ["CUR1", "MISS1", "STALE1"]
    assert cand["current_vectors"] == ["CUR1"]


def test_run_embedding_build_resume_prefilters_current_vectors(tmp_path):
    from paperforge.embedding.builder import EncodedPayload, PaperEncodedBundle
    from paperforge.services.embedding import run_embedding_build

    vault = _make_vault(tmp_path, keys=("CUR1", "CUR2", "STALE1"))
    _seed_units(vault, ("CUR1", "CUR2", "STALE1"))
    items = [{"zotero_key": k} for k in ("CUR1", "CUR2", "STALE1")]

    fake_cand = {
        "eligible": ["CUR1", "CUR2", "STALE1"],
        "no_content": [],
        "not_ready": [],
        "current_vectors": ["CUR1", "CUR2"],
    }
    fake_substrate = MagicMock(
        db_exists=True,
        compatible=True,
        identity_changed=False,
        layout_incompatible=False,
        legacy_identity=False,
        has_any_rows=True,
        identity_version=1,
        stored_model="test-model",
        stored_endpoint="http://test",
        stored_dimension=4,
        current_model="test-model",
        current_endpoint="http://test",
    )

    progress_totals: list[int] = []
    seen_split_papers: list[str] = []

    def _fake_split(payload, conn, *, expected_dim=0):
        seen_split_papers.append(payload.metadatas[0]["paper_id"])
        return None, payload, []

    def _fake_encode(_vault, job):
        encoded = [
            EncodedPayload(
                collection_name=p.collection_name,
                texts=p.texts,
                ids=p.ids,
                metadatas=p.metadatas,
                embeddings=[[0.1, 0.2, 0.3, 0.4] for _ in p.ids],
            )
            for p in job.payloads
        ]
        return PaperEncodedBundle(paper_id=job.paper_id, payloads=encoded, chunk_count=1)

    sink: dict = {}
    with (
        patch("paperforge.services.embedding.select_embedding_candidates", return_value=fake_cand),
        patch("paperforge.services.embedding.assess_vector_substrate", return_value=fake_substrate),
        patch("paperforge.embedding._config.get_api_model", return_value="test-model"),
        patch("paperforge.services.embedding.get_embed_status", return_value={"mode": "api", "model": "test-model"}),
        patch("paperforge.services.embedding.split_payload_for_reuse", side_effect=_fake_split),
        patch("paperforge.services.embedding.encode_paper_job", side_effect=_fake_encode),
        patch("paperforge.services.embedding.publish_paper_vectors"),
        patch("paperforge.services.embedding.ensure_vec_tables", return_value=4),
        patch("paperforge.lineage.write_vector_lineage"),
        patch("paperforge.embedding.build_state.read_vector_build_state", return_value={"status": "completed"}),
        patch("paperforge.services.embedding.mark_vector_build_state"),
    ):
        rc = run_embedding_build(
            vault,
            items,
            resume=True,
            json=True,
            emit_events=False,
            on_progress=lambda cur, tot, _pid: progress_totals.append(tot),
            result_sink=sink,
        )

    assert rc == 0
    assert progress_totals == [1]
    assert set(seen_split_papers) == {"STALE1"}
    data = sink["result"].data
    assert data["papers_embedded"] == 1
    assert data["papers_skipped"] == 2


def test_run_embedding_build_force_does_not_prefilter_current_vectors(tmp_path):
    from paperforge.embedding.builder import EncodedPayload, PaperEncodedBundle
    from paperforge.services.embedding import run_embedding_build

    vault = _make_vault(tmp_path, keys=("CUR1", "STALE1"))
    _seed_units(vault, ("CUR1", "STALE1"))
    items = [{"zotero_key": k} for k in ("CUR1", "STALE1")]

    fake_cand = {
        "eligible": ["CUR1", "STALE1"],
        "no_content": [],
        "not_ready": [],
        "current_vectors": ["CUR1"],
    }
    fake_substrate = MagicMock(
        db_exists=False,
        compatible=True,
        identity_changed=False,
        layout_incompatible=False,
        legacy_identity=False,
        has_any_rows=False,
        identity_version=1,
        stored_model="test-model",
        stored_endpoint="http://test",
        stored_dimension=4,
        current_model="test-model",
        current_endpoint="http://test",
    )

    progress_totals: list[int] = []

    def _fake_encode(_vault, job):
        encoded = [
            EncodedPayload(
                collection_name=p.collection_name,
                texts=p.texts,
                ids=p.ids,
                metadatas=p.metadatas,
                embeddings=[[0.1, 0.2, 0.3, 0.4] for _ in p.ids],
            )
            for p in job.payloads
        ]
        return PaperEncodedBundle(paper_id=job.paper_id, payloads=encoded, chunk_count=1)

    sink: dict = {}
    with (
        patch("paperforge.services.embedding.select_embedding_candidates", return_value=fake_cand),
        patch("paperforge.services.embedding.assess_vector_substrate", return_value=fake_substrate),
        patch("paperforge.embedding._config.get_api_model", return_value="test-model"),
        patch("paperforge.services.embedding.get_embed_status", return_value={"mode": "api", "model": "test-model"}),
        patch("paperforge.services.embedding.encode_paper_job", side_effect=_fake_encode),
        patch("paperforge.services.embedding.publish_paper_vectors"),
        patch("paperforge.services.embedding.ensure_vec_tables", return_value=4),
        patch("paperforge.lineage.write_vector_lineage"),
        patch("paperforge.services.embedding.mark_vector_build_state"),
    ):
        rc = run_embedding_build(
            vault,
            items,
            force=True,
            json=True,
            emit_events=False,
            on_progress=lambda cur, tot, _pid: progress_totals.append(tot),
            result_sink=sink,
        )

    assert rc == 0
    assert progress_totals == [2, 2]
    assert sink["result"].data["papers_embedded"] == 2
    assert sink["result"].data["papers_skipped"] == 0
