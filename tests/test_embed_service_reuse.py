"""Service-level per-unit reuse: 40 units, 3 changed -> exactly 3 outbound inputs.

Helper-level split coverage lives in test_embed_unit_reuse.py; this module
drives the REAL run_embedding_build with a recording provider (no paid
endpoint, no authorized vault) and asserts the provider boundary, row
stability, and the legacy/missing-row/atomicity regressions of this slice.
"""

from __future__ import annotations

import json
import tempfile
from pathlib import Path
from unittest.mock import patch

import pytest

from tests.conftest import canonical_test_config


@pytest.fixture()
def body_vault(tmp_path: Path):
    """Live-shaped vault: 40 body_units + matching native vec0 rows."""
    from paperforge.embedding._config import get_api_model, get_effective_api_base_url
    from paperforge.memory.db import ensure_vec_extension, get_connection, get_memory_db_path
    from paperforge.memory.schema import ensure_schema
    from paperforge.retrieval.manifest import RETRIEVAL_POLICY_VERSION, compute_body_units_hash

    canonical_test_config(tmp_path, system_dir="System")
    db_path = get_memory_db_path(tmp_path)
    conn = get_connection(db_path)
    try:
        ensure_vec_extension(conn)
        ensure_schema(conn)
        for t in ("vec_fulltext", "vec_body", "vec_objects"):
            try:
                conn.execute(f'DROP TABLE IF EXISTS "{t}"')
            except Exception:
                pass
        conn.execute("CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[3])")
        conn.execute("CREATE VIRTUAL TABLE vec_fulltext USING vec0(embedding float[3])")
        conn.execute("CREATE VIRTUAL TABLE vec_objects USING vec0(embedding float[3])")
        conn.execute(
            "INSERT OR REPLACE INTO build_state (key, value) VALUES ('model', ?)",
            (get_api_model(tmp_path),),
        )
        conn.execute(
            "INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_provider_endpoint', ?)",
            (get_effective_api_base_url(tmp_path),),
        )
        conn.execute("INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_identity_version', '1')")
        conn.execute("INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_dimension', '3')")
        for i in range(40):
            conn.execute(
                "INSERT OR REPLACE INTO body_units (unit_id, paper_id, section_path, unit_text,"
                " page_span_json, block_span_json, token_estimate, indexable, veto_reason,"
                " quality_hints_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (f"u{i}", "P1", "s", f"text {i}", "[]", "[]", 5, 1, "", "[]"),
            )
        units = [
            {"unit_id": f"u{i}", "unit_text": f"text {i}", "section_path": "s", "token_estimate": 5}
            for i in range(40)
        ]
        h = compute_body_units_hash(units)
        for i, u in enumerate(units):
            cur = conn.execute(
                "INSERT INTO vec_body(embedding) VALUES (?)", (json.dumps([0.1 * (i + 1)] * 3),)
            )
            rid = cur.lastrowid
            conn.execute(
                "INSERT INTO vec_body_meta(rowid, paper_id, chunk_index, unit_id, text,"
                " body_units_hash, retrieval_policy_version) VALUES (?,?,?,?,?,?,?)",
                (rid, "P1", i, u["unit_id"], u["unit_text"], h, RETRIEVAL_POLICY_VERSION),
            )
        conn.commit()
    finally:
        conn.close()
    return tmp_path, db_path


class _RecordingProvider:
    calls: list = []

    def __init__(self, vault):
        self.vault = vault

    def encode(self, texts, **kwargs):
        _RecordingProvider.calls.extend(texts)
        return [[0.5] * 3 for _ in texts]

    def encode_single(self, text, **kwargs):
        _RecordingProvider.calls.append(text)
        return [0.5] * 3


def _run(tmp_path: Path, keys=("P1",), *, resume=False):
    import paperforge.embedding.builder as builder_mod
    from paperforge.services.embedding import run_embedding_build

    _RecordingProvider.calls = []
    with (
        patch.object(builder_mod, "OpenAICompatibleProvider", _RecordingProvider),
        patch("paperforge.services.embedding.ensure_vec_tables", return_value=3),
        patch(
            "paperforge.services.embedding.select_embedding_candidates",
            return_value={"eligible": list(keys), "no_content": [], "not_ready": []},
        ),
    ):
        rc = run_embedding_build(
            tmp_path,
            [{"zotero_key": k, "ocr_status": "done", "fulltext_path": f"{k}.pdf"} for k in keys],
            keys=list(keys),
            resume=resume,
            json=True,
        )
    return rc, list(_RecordingProvider.calls)


def _meta_texts(db_path: Path) -> dict:
    from paperforge.memory.db import ensure_vec_extension, get_connection

    conn = get_connection(db_path)
    try:
        ensure_vec_extension(conn)
        return {
            r["unit_id"]: (r["rowid"], r["text"])
            for r in conn.execute(
                "SELECT rowid, unit_id, text FROM vec_body_meta WHERE paper_id='P1'"
            ).fetchall()
        }
    finally:
        conn.close()


def test_service_40_to_3_sends_only_changed(body_vault) -> None:
    """40 stored units, 3 revised -> exactly those 3 outbound provider inputs."""
    from paperforge.memory.db import ensure_vec_extension, get_connection

    tmp_path, db_path = body_vault
    before = _meta_texts(db_path)
    conn = get_connection(db_path)
    try:
        ensure_vec_extension(conn)
        for i in (37, 38, 39):
            conn.execute(
                "UPDATE body_units SET unit_text=? WHERE unit_id=?", (f"text {i} revised", f"u{i}")
            )
        conn.commit()
    finally:
        conn.close()

    rc, calls = _run(tmp_path)
    assert rc == 0
    assert calls == ["text 37 revised", "text 38 revised", "text 39 revised"]

    from paperforge.embedding.builder import compute_text_sha256

    after = _meta_texts(db_path)
    assert len(after) == 40
    for uid in (f"u{i}" for i in range(37)):
        assert after[uid] == before[uid], f"reused row {uid} must stay byte-identical"
    # Freshly embedded rows deduplicate text (empty text + deterministic text_sha256)
    conn = get_connection(db_path)
    try:
        sha_map = {
            r["unit_id"]: (r["text"], r["text_sha256"])
            for r in conn.execute(
                "SELECT unit_id, text, text_sha256 FROM vec_body_meta WHERE paper_id='P1'"
            ).fetchall()
        }
    finally:
        conn.close()
    for i in (37, 38, 39):
        assert sha_map[f"u{i}"][0] == ""
        assert sha_map[f"u{i}"][1] == compute_text_sha256(f"text {i} revised")
    # Re-running with no further edits must reuse all 40 units via text_sha256 + legacy text
    rc2, calls2 = _run(tmp_path)
    assert rc2 == 0 and calls2 == []


def test_service_no_change_sends_zero_and_keeps_rowids(body_vault) -> None:
    tmp_path, db_path = body_vault
    rc, calls = _run(tmp_path)
    assert rc == 0 and calls == []
    first = _meta_texts(db_path)
    rc, calls = _run(tmp_path)
    assert rc == 0 and calls == []
    assert _meta_texts(db_path) == first


def test_service_resume_republishes_stale_lineage_without_encoding(body_vault) -> None:
    from paperforge.memory.db import get_connection

    tmp_path, db_path = body_vault
    before = _meta_texts(db_path)
    conn = get_connection(db_path)
    try:
        for generation in ("old", "current"):
            conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                         ("manifest:P1", json.dumps({"retrieval_identity": generation})))
            conn.commit()
            if generation == "old":
                assert _run(tmp_path) == (0, [])
        assert _run(tmp_path, resume=True) == (0, [])
        assert conn.execute("SELECT derived_from FROM lineage WHERE paper_id='P1' AND layer='vector'").fetchone()[0] == "current"
    finally:
        conn.close()
    assert _meta_texts(db_path) == before


def test_service_missing_vec_row_reencodes_one(body_vault) -> None:
    from paperforge.memory.db import ensure_vec_extension, get_connection

    tmp_path, db_path = body_vault
    conn = get_connection(db_path)
    try:
        ensure_vec_extension(conn)
        rid = conn.execute("SELECT rowid FROM vec_body_meta WHERE unit_id='u3'").fetchone()[0]
        conn.execute("DELETE FROM vec_body WHERE rowid=?", (rid,))
        conn.commit()
    finally:
        conn.close()
    rc, calls = _run(tmp_path, resume=True)
    assert rc == 0
    assert calls == ["text 3"]


def test_service_provider_failure_leaves_vectors_intact(body_vault) -> None:
    import paperforge.embedding.builder as builder_mod
    from paperforge.memory.db import ensure_vec_extension, get_connection
    from paperforge.services.embedding import run_embedding_build

    tmp_path, db_path = body_vault
    before = _meta_texts(db_path)
    conn = get_connection(db_path)
    try:
        ensure_vec_extension(conn)
        conn.execute("UPDATE body_units SET unit_text='text 0 REVISED' WHERE unit_id='u0'")
        conn.commit()
    finally:
        conn.close()

    class _Boom:
        def __init__(self, vault):
            pass

        def encode(self, texts, **kwargs):
            raise RuntimeError("provider down")

        def encode_single(self, text, **kwargs):
            raise RuntimeError("provider down")

    with (
        patch.object(builder_mod, "OpenAICompatibleProvider", _Boom),
        patch("paperforge.services.embedding.ensure_vec_tables", return_value=3),
        patch(
            "paperforge.services.embedding.select_embedding_candidates",
            return_value={"eligible": ["P1"], "no_content": [], "not_ready": []},
        ),
    ):
        rc = run_embedding_build(
            tmp_path,
            [{"zotero_key": "P1", "ocr_status": "done", "fulltext_path": "P1.pdf"}],
            keys=["P1"],
            json=True,
        )
    assert rc == 1
    assert _meta_texts(db_path) == before


def test_service_legacy_no_change_sends_zero_without_duplicates(tmp_path: Path) -> None:
    """Legacy fulltext (no unit_id column): rerun resends nothing, rows stay 1."""
    import paperforge.embedding.builder as builder_mod
    from paperforge.embedding._config import get_api_model, get_effective_api_base_url
    from paperforge.memory.db import ensure_vec_extension, get_connection, get_memory_db_path
    from paperforge.memory.schema import ensure_schema
    from paperforge.services.embedding import run_embedding_build

    canonical_test_config(tmp_path, system_dir="System")
    db_path = get_memory_db_path(tmp_path)
    conn = get_connection(db_path)
    try:
        ensure_vec_extension(conn)
        ensure_schema(conn)
        for t in ("vec_fulltext", "vec_body", "vec_objects"):
            try:
                conn.execute(f'DROP TABLE IF EXISTS "{t}"')
            except Exception:
                pass
        conn.execute("CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[3])")
        conn.execute("CREATE VIRTUAL TABLE vec_fulltext USING vec0(embedding float[3])")
        conn.execute("CREATE VIRTUAL TABLE vec_objects USING vec0(embedding float[3])")
        conn.execute(
            "INSERT OR REPLACE INTO build_state (key, value) VALUES ('model', ?)",
            (get_api_model(tmp_path),),
        )
        conn.execute(
            "INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_provider_endpoint', ?)",
            (get_effective_api_base_url(tmp_path),),
        )
        conn.execute("INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_identity_version', '1')")
        conn.execute("INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_dimension', '3')")
        conn.commit()
    finally:
        conn.close()
    (tmp_path / "P9.pdf").write_text("legacy fulltext content. " * 50, encoding="utf-8")

    def _once():
        _RecordingProvider.calls = []
        with (
            patch.object(builder_mod, "OpenAICompatibleProvider", _RecordingProvider),
            patch("paperforge.services.embedding.ensure_vec_tables", return_value=3),
            patch(
                "paperforge.services.embedding.select_embedding_candidates",
                return_value={"eligible": ["P9"], "no_content": [], "not_ready": []},
            ),
        ):
            rc = run_embedding_build(
                tmp_path,
                [{"zotero_key": "P9", "ocr_status": "done", "fulltext_path": "P9.pdf"}],
                keys=["P9"],
                json=True,
            )
        return rc, list(_RecordingProvider.calls)

    rc, calls = _once()
    assert rc == 0 and len(calls) == 1
    rc, calls = _once()
    assert rc == 0 and calls == []

    conn = get_connection(db_path)
    try:
        ensure_vec_extension(conn)
        n = conn.execute(
            "SELECT COUNT(*) FROM vec_fulltext_meta WHERE paper_id='P9'"
        ).fetchone()[0]
    finally:
        conn.close()
    assert n == 1, "legacy republish must replace, never duplicate"


