"""Unit tests verifying vector builds bump .state-seq.json only when vectors publish."""
from __future__ import annotations

from unittest.mock import MagicMock, patch

from paperforge.services.state_signal import read_state_seq
from tests.test_embed_incremental_prefilter import _seed_units
from tests.test_lineage import _make_vault


def _mock_substrate():
    return MagicMock(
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


def test_run_embedding_build_bumps_state_seq_when_papers_embedded(tmp_path):
    from paperforge.embedding.builder import EncodedPayload, PaperEncodedBundle
    from paperforge.services.embedding import run_embedding_build

    vault = _make_vault(tmp_path, keys=("CUR1", "STALE1"))
    _seed_units(vault, ("CUR1", "STALE1"))
    items = [{"zotero_key": "CUR1"}, {"zotero_key": "STALE1"}]
    seq_before = read_state_seq(vault)["seq"]

    fake_cand = {
        "eligible": ["CUR1", "STALE1"],
        "no_content": [],
        "not_ready": [],
        "current_vectors": ["CUR1"],
    }

    def _fake_split(payload, _conn, *, expected_dim=0):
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

    with (
        patch("paperforge.services.embedding.select_embedding_candidates", return_value=fake_cand),
        patch("paperforge.services.embedding.assess_vector_substrate", return_value=_mock_substrate()),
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
        rc = run_embedding_build(vault, items, resume=True, json=True, emit_events=False)

    assert rc == 0
    seq_after = read_state_seq(vault)
    assert seq_after["seq"] == seq_before + 1
    assert seq_after["reason"] == "embed.build"
    assert seq_after["changed_keys"] == ["STALE1"]


def test_run_embedding_build_skips_state_seq_bump_on_noop(tmp_path):
    from paperforge.services.embedding import run_embedding_build

    vault = _make_vault(tmp_path, keys=("CUR1",))
    _seed_units(vault, ("CUR1",))
    items = [{"zotero_key": "CUR1"}]
    seq_before = read_state_seq(vault)["seq"]

    fake_cand = {
        "eligible": ["CUR1"],
        "no_content": [],
        "not_ready": [],
        "current_vectors": ["CUR1"],
    }

    with (
        patch("paperforge.services.embedding.select_embedding_candidates", return_value=fake_cand),
        patch("paperforge.services.embedding.assess_vector_substrate", return_value=_mock_substrate()),
        patch("paperforge.embedding._config.get_api_model", return_value="test-model"),
        patch("paperforge.services.embedding.get_embed_status", return_value={"mode": "api", "model": "test-model"}),
        patch("paperforge.embedding.build_state.read_vector_build_state", return_value={"status": "completed"}),
        patch("paperforge.services.embedding.mark_vector_build_state"),
    ):
        rc = run_embedding_build(vault, items, resume=True, json=True, emit_events=False)

    assert rc == 0
    assert read_state_seq(vault)["seq"] == seq_before
