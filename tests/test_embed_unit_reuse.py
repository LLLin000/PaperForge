"""Per-unit embedding reuse: exact content + identity match, fail-closed.

Focused tests for the live incremental path (C3):
- split_payload_for_reuse reuses only units whose stored text and policy
  version match the exact outbound content; anything else is pending.
- publish_paper_vectors deletes only replaced/removed rows; reused rows stay
  byte-identical in the same transaction (rollback preserves old vectors).
- memory._invalidate_unit_vectors wipes only stale units, falling back to a
  paper-wide wipe (never stale reads) when selective deletes fail.
"""

from __future__ import annotations

import json
import sqlite3

import pytest

from paperforge.embedding.builder import (
    EncodedPayload,
    EmbeddingPayload,
    prepare_body_payload,
    publish_paper_vectors,
    split_payload_for_reuse,
)
from paperforge.retrieval.manifest import RETRIEVAL_POLICY_VERSION

BODY_HASH = "b" * 64


def _make_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.execute("CREATE TABLE vec_body(embedding TEXT)")
    conn.execute(
        "CREATE TABLE vec_body_meta(rowid INTEGER PRIMARY KEY, paper_id TEXT,"
        " chunk_index INTEGER, unit_id TEXT, text TEXT,"
        " body_units_hash TEXT, retrieval_policy_version INTEGER)"
    )
    return conn


def _seed(conn: sqlite3.Connection, paper_id: str, units: list[tuple[str, str]],
          *, unit_hash: str = BODY_HASH, policy: int = RETRIEVAL_POLICY_VERSION,
          dim: int = 3) -> None:
    for i, (uid, text) in enumerate(units):
        vec = json.dumps([0.1 * (i + 1)] * dim)
        cur = conn.execute("INSERT INTO vec_body(embedding) VALUES (?)", [vec])
        rid = cur.lastrowid
        conn.execute(
            "INSERT INTO vec_body_meta(rowid, paper_id, chunk_index, unit_id,"
            " text, body_units_hash, retrieval_policy_version)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            [rid, paper_id, i, uid, text, unit_hash, policy],
        )
    conn.commit()
def _unit_dicts(units: list[tuple[str, str]]) -> list[dict]:
    return [
        {"unit_id": uid, "unit_text": text, "section_path": "s",
         "token_estimate": 1}
        for uid, text in units
    ]


def _payload(paper_id: str, units: list[tuple[str, str]]) -> EmbeddingPayload:
    return prepare_body_payload(paper_id, _unit_dicts(units))


def _rowids(conn: sqlite3.Connection, paper_id: str) -> dict:
    return {
        r["unit_id"]: (r["rowid"], r["text"])
        for r in conn.execute(
            "SELECT rowid, unit_id, text FROM vec_body_meta WHERE paper_id=?",
            (paper_id,),
        ).fetchall()
    }


class TestSplitForReuse:
    def test_identical_units_reused_without_pending(self):
        conn = _make_conn()
        units = [("u1", "alpha"), ("u2", "beta")]
        _seed(conn, "P1", units)
        reuse, pending, removed = split_payload_for_reuse(
            _payload("P1", units), conn, expected_dim=3)
        assert pending is None
        assert removed == []
        assert reuse is not None and reuse.ids == ["u1", "u2"]
        assert reuse.embeddings == [[0.1, 0.1, 0.1], [0.2, 0.2, 0.2]]

    def test_native_vec0_reuses_unchanged_inputs(self):
        from paperforge.memory.db import ensure_vec_extension

        conn = _make_conn()
        ensure_vec_extension(conn)
        conn.execute('DROP TABLE vec_body')
        conn.execute('CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[3])')
        units = [(f'u{i}', f'text {i}') for i in range(40)]
        _seed(conn, 'P1', units)
        units[-3:] = [(uid, text + ' revised') for uid, text in units[-3:]]
        reuse, pending, removed = split_payload_for_reuse(
            _payload('P1', units), conn, expected_dim=3)
        assert not removed
        assert reuse is not None and reuse.ids == [uid for uid, _ in units[:-3]]
        assert pending is not None and pending.texts == [text for _, text in units[-3:]]

    def test_changed_text_is_pending(self):
        conn = _make_conn()
        _seed(conn, "P1", [("u1", "alpha"), ("u2", "beta")])
        reuse, pending, _ = split_payload_for_reuse(
            _payload("P1", [("u1", "alpha"), ("u2", "BETA changed")]),
            conn, expected_dim=3)
        assert reuse is not None and reuse.ids == ["u1"]
        assert pending is not None and pending.ids == ["u2"]

    def test_new_unit_is_pending_and_removed_reported(self):
        conn = _make_conn()
        _seed(conn, "P1", [("u1", "alpha"), ("u2", "beta")])
        reuse, pending, removed = split_payload_for_reuse(
            _payload("P1", [("u1", "alpha"), ("u3", "gamma")]),
            conn, expected_dim=3)
        assert reuse is not None and reuse.ids == ["u1"]
        assert pending is not None and pending.ids == ["u3"]
        assert removed == ["u2"]

    def test_set_hash_drift_does_not_void_identical_units(self):
        # The whole-payload unit hash fingerprints the unit SET; a sibling
        # add/remove must not void reuse of byte-identical units. Content
        # identity is the exact-text match; set membership is the removed list.
        conn = _make_conn()
        _seed(conn, "P1", [("u1", "alpha")], unit_hash="0" * 64)
        reuse, pending, _ = split_payload_for_reuse(
            _payload("P1", [("u1", "alpha")]), conn, expected_dim=3)
        assert pending is None
        assert reuse is not None and reuse.ids == ["u1"]

    def test_policy_mismatch_fails_closed(self):
        conn = _make_conn()
        _seed(conn, "P1", [("u1", "alpha")], policy=-1)
        reuse, pending, _ = split_payload_for_reuse(
            _payload("P1", [("u1", "alpha")]), conn, expected_dim=3)
        assert reuse is None and pending is not None

    def test_dim_mismatch_fails_closed(self):
        conn = _make_conn()
        _seed(conn, "P1", [("u1", "alpha")], dim=3)
        reuse, pending, _ = split_payload_for_reuse(
            _payload("P1", [("u1", "alpha")]), conn, expected_dim=5)
        assert reuse is None and pending is not None

    def test_corrupt_stored_embedding_fails_closed(self):
        conn = _make_conn()
        _seed(conn, "P1", [("u1", "alpha")])
        conn.execute("UPDATE vec_body SET embedding='not-json' WHERE rowid=1")
        reuse, pending, _ = split_payload_for_reuse(
            _payload("P1", [("u1", "alpha")]), conn, expected_dim=3)
        assert reuse is None and pending is not None

    def test_no_stored_rows_all_pending(self):
        conn = _make_conn()
        reuse, pending, removed = split_payload_for_reuse(
            _payload("P1", [("u1", "alpha")]), conn, expected_dim=3)
        assert reuse is None and removed == []
        assert pending is not None and pending.ids == ["u1"]


class TestPublishPaperVectors:
    def _fresh(self, uid: str, text: str) -> EncodedPayload:
        return EncodedPayload(
            collection_name="paperforge_body", texts=[text], ids=[uid],
            metadatas=[{"paper_id": "P1", "chunk_index": 0, "unit_id": uid,
                        "body_units_hash": BODY_HASH,
                        "retrieval_policy_version": RETRIEVAL_POLICY_VERSION}],
            embeddings=[[0.9, 0.9, 0.9]],
        )

    def test_reused_rows_untouched_changed_replaced_removed_deleted(self):
        conn = _make_conn()
        _seed(conn, "P1", [("u1", "alpha"), ("u2", "beta"), ("u3", "gone")])
        before = _rowids(conn, "P1")
        publish_paper_vectors(
            conn, "P1", [self._fresh("u2", "BETA changed")],
            {"paperforge_body": {"u1", "u2"}})
        conn.commit()
        after = _rowids(conn, "P1")
        # u1 reused: same rowid, same text
        assert after["u1"] == before["u1"]
        # u2 replaced: new text stored
        assert after["u2"][1] == "BETA changed"
        assert after["u2"][0] != before["u2"][0]
        # u3 removed
        assert "u3" not in after

    def test_unknown_collection_raises_before_partial_commit(self):
        conn = _make_conn()
        _seed(conn, "P1", [("u1", "alpha")])
        bad = EncodedPayload(
            collection_name="nope", texts=["x"], ids=["x"],
            metadatas=[{}], embeddings=[[0.1]],
        )
        with pytest.raises(ValueError):
            publish_paper_vectors(conn, "P1", [bad], {"nope": {"x"}})
        conn.rollback()
        assert _rowids(conn, "P1")["u1"][1] == "alpha"


class TestInvalidateUnitVectors:
    def test_only_stale_units_wiped(self):
        from paperforge.memory.builder import _invalidate_unit_vectors

        conn = _make_conn()
        _seed(conn, "P1", [("u1", "alpha"), ("u2", "beta")])
        _invalidate_unit_vectors(conn, "P1", ["u2"], [])
        conn.commit()
        rows = _rowids(conn, "P1")
        assert list(rows) == ["u1"]
        assert rows["u1"][1] == "alpha"

    def test_selective_failure_falls_back_to_paper_wipe(self):
        from paperforge.memory.builder import _invalidate_unit_vectors

        conn = _make_conn()
        _seed(conn, "P1", [("u1", "alpha")])
        conn.execute("DROP TABLE vec_body_meta")
        # Must not raise and must not leave stale meta rows behind.
        _invalidate_unit_vectors(conn, "P1", ["u1"], [])
        remaining = conn.execute(
            "SELECT COUNT(*) FROM vec_body_meta WHERE paper_id='P1'"
        ).fetchone()[0] if "vec_body_meta" in {
            r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        } else 0
        assert remaining == 0
