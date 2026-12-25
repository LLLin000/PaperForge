from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
import struct
from dataclasses import dataclass
from pathlib import Path

from paperforge.embedding.dim_detect import ensure_vec_tables
from paperforge.embedding.providers import EmbeddingProvider, resolve_embedding_provider
from paperforge.embedding.providers.openai_compatible import OpenAICompatibleProvider
from paperforge.embedding.vectors import pack_float32_vector
from paperforge.memory.db import ensure_vec_extension, get_connection, get_memory_db_path, open_live_reader
from paperforge.memory.schema import ensure_schema
from paperforge.retrieval.manifest import RETRIEVAL_POLICY_VERSION, compute_body_units_hash, compute_object_units_hash

logger = logging.getLogger(__name__)

METADATA_ABSTRACT_SOURCE_KIND = "metadata_abstract"
METADATA_ABSTRACT_UNIT_SUFFIX = ":meta_abstract"


def metadata_abstract_unit_id(zotero_key: str) -> str:
    """Canonical synthetic unit_id for pre-OCR Title+Abstract vector chunks."""
    return f"{zotero_key}{METADATA_ABSTRACT_UNIT_SUFFIX}"


def is_metadata_abstract_unit_id(unit_id: str | None) -> bool:
    """Return True when *unit_id* identifies a pre-OCR metadata-abstract chunk."""
    return str(unit_id or "").endswith(METADATA_ABSTRACT_UNIT_SUFFIX)


def format_metadata_abstract_text(entry: dict) -> str:
    """Build clean ``Title + Authors + Journal + Abstract`` text for Day-1 ONNX search."""
    parts: list[str] = []
    title = str(entry.get("title") or "").strip()
    if title:
        parts.append(f"Title: {title}")

    authors_raw = entry.get("authors")
    if authors_raw is None:
        authors_raw = entry.get("authors_json")
    authors_list: list[str] = []
    if isinstance(authors_raw, str) and authors_raw.strip():
        try:
            parsed = json.loads(authors_raw)
            if isinstance(parsed, list):
                authors_list = [str(a).strip() for a in parsed if str(a).strip()]
            else:
                authors_list = [authors_raw.strip()]
        except ValueError:
            authors_list = [authors_raw.strip()]
    elif isinstance(authors_raw, (list, tuple)):
        authors_list = [str(a).strip() for a in authors_raw if str(a).strip()]
    if not authors_list:
        fa = str(entry.get("first_author") or "").strip()
        if fa:
            authors_list = [fa]
    if authors_list:
        parts.append(f"Authors: {', '.join(authors_list[:8])}")

    journal = str(entry.get("journal") or "").strip()
    year = str(entry.get("year") or "").strip()
    if journal and year:
        parts.append(f"Journal: {journal} ({year})")
    elif journal:
        parts.append(f"Journal: {journal}")
    elif year:
        parts.append(f"Year: {year}")

    abstract = str(entry.get("abstract") or "").strip()
    if abstract:
        parts.append(f"Abstract: {abstract}")

    return "\n".join(parts).strip()


def prepare_metadata_abstract_payload(zotero_key: str, entry: dict) -> EmbeddingPayload | None:
    """Emit a single ``metadata_abstract`` EmbeddingPayload for an un-OCR'd paper."""
    text = format_metadata_abstract_text(entry)
    if not text:
        return None
    uid = metadata_abstract_unit_id(zotero_key)
    text_sha = compute_text_sha256(text)
    return EmbeddingPayload(
        collection_name="paperforge_body",
        texts=[text],
        ids=[uid],
        metadatas=[
            {
                "paper_id": zotero_key,
                "section_path": "Title & Abstract",
                "unit_id": uid,
                "unit_kind": METADATA_ABSTRACT_SOURCE_KIND,
                "source_kind": METADATA_ABSTRACT_SOURCE_KIND,
                "body_units_hash": f"{METADATA_ABSTRACT_SOURCE_KIND}:{text_sha[:16]}",
                "retrieval_policy_version": RETRIEVAL_POLICY_VERSION,
                "token_estimate": max(1, len(text.split())),
            }
        ],
    )


def compute_text_sha256(text: str) -> str:
    """Deterministic SHA-256 hex digest of an outbound embedding text."""
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()


def _table_has_column(conn: sqlite3.Connection, table: str, column: str) -> bool:
    try:
        cols = {str(r[1]).lower() for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
        return column.lower() in cols
    except Exception:
        return False


def format_contextual_prefix(u: dict) -> str:
    """Build Anthropic-style Contextual Retrieval header ``[Title | Year | Section]``.

    Emitted whenever paper-level context (``paper_title`` or ``paper_year``) is
    attached to the unit; omitted cleanly for bare synthetic unit dicts that lack
    paper metadata so legacy unit fixtures stay unaffected.
    """
    title = str(u.get("paper_title") or u.get("title") or "").strip()
    year = str(u.get("paper_year") or u.get("year") or "").strip()
    if not title and not year:
        return ""
    section = str(u.get("section_path") or u.get("section_title") or "").strip()
    if len(title) > 160:
        title = title[:157].rstrip() + "..."
    parts = [p for p in (title, year, section) if p]
    if not parts:
        return ""
    return "[" + " | ".join(parts) + "]"


@dataclass
class EmbeddingPayload:
    """准备阶段产出的载荷：未 encode。"""

    collection_name: str
    texts: list[str]
    ids: list[str]
    metadatas: list[dict]


@dataclass
class EncodedPayload:
    """encode 后的载荷。必须带 texts（不可从 metadata 反推）。"""

    collection_name: str
    texts: list[str]
    ids: list[str]
    metadatas: list[dict]
    embeddings: list[list[float]]


@dataclass
class PaperEmbeddingJob:
    """一篇论文的所有载荷。"""

    paper_id: str
    payloads: list[EmbeddingPayload]


@dataclass
class PaperEncodedBundle:
    """一篇论文 encode 完成后的结果。"""

    paper_id: str
    payloads: list[EncodedPayload]
    chunk_count: int


def prepare_legacy_payload(zotero_key: str, chunks: list[dict]) -> EmbeddingPayload:
    texts = [c["text"] for c in chunks]
    ids = [f"{zotero_key}_{c['chunk_index']}" for c in chunks]
    metadatas = [
        {
            "paper_id": zotero_key,
            "section": c.get("section", ""),
            "page_number": c.get("page_number", 0),
            "chunk_index": c.get("chunk_index", i),
            "token_estimate": c.get("token_estimate", 0),
        }
        for i, c in enumerate(chunks)
    ]
    return EmbeddingPayload(
        collection_name="paperforge_fulltext",
        texts=texts,
        ids=ids,
        metadatas=metadatas,
    )


def prepare_body_payload(zotero_key: str, body_units: list[dict]) -> EmbeddingPayload:
    current_hash = compute_body_units_hash(body_units)
    texts = [body_outbound_text(u) for u in body_units]
    ids = [u["unit_id"] for u in body_units]
    metadatas = [
        {
            "paper_id": zotero_key,
            "section_path": u.get("section_path", ""),
            "unit_id": u["unit_id"],
            "unit_kind": "body",
            "body_units_hash": current_hash,
            "retrieval_policy_version": RETRIEVAL_POLICY_VERSION,
            "token_estimate": u.get("token_estimate", 0),
        }
        for u in body_units
    ]
    return EmbeddingPayload(
        collection_name="paperforge_body",
        texts=texts,
        ids=ids,
        metadatas=metadatas,
    )


def prepare_object_payload(zotero_key: str, object_units: list[dict]) -> EmbeddingPayload:
    current_hash = compute_object_units_hash(object_units)
    ids = [u["unit_id"] for u in object_units]
    texts = [object_outbound_text(u) for u in object_units]
    metadatas = [
        {
            "paper_id": zotero_key,
            "section_path": u.get("section_path", ""),
            "unit_id": u["unit_id"],
            "unit_kind": "object",
            "object_kind": u.get("object_kind", ""),
            "object_label": u.get("object_label", ""),
            "object_units_hash": current_hash,
            "retrieval_policy_version": RETRIEVAL_POLICY_VERSION,
            "token_estimate": u.get("token_estimate", 0),
        }
        for u in object_units
    ]
    return EmbeddingPayload(
        collection_name="paperforge_objects",
        texts=texts,
        ids=ids,
        metadatas=metadatas,
    )


def object_outbound_text(u: dict) -> str:
    """Exact outbound text sent to the provider for one object unit.

    Single source of truth shared by payload prep and reuse comparison —
    reuse compares stored text/hash against THIS, never a reconstruction.
    Prepends ``[Title | Year | Section]`` contextual retrieval prefix when
    paper metadata is attached.
    """
    prefix = format_contextual_prefix(u)
    body = "\n".join(
        x
        for x in [
            u.get("object_label", ""),
            u.get("caption_text", ""),
            u.get("nearby_body_text", ""),
        ]
        if x
    )
    if prefix and body:
        return f"{prefix}\n{body}"
    return body or prefix


def body_outbound_text(u: dict) -> str:
    """Exact outbound text sent to the provider for one body unit.

    Prepends ``[Title | Year | Section]`` contextual retrieval prefix when
    paper metadata is attached.
    """
    prefix = format_contextual_prefix(u)
    body = str(u.get("unit_text", "") or "")
    if prefix and body:
        return f"{prefix}\n{body}"
    return body or prefix


_REUSE_META_COLS = {
    "paperforge_fulltext": ("vec_fulltext_meta", None, None),
    "paperforge_body": ("vec_body_meta", "body_units_hash", "retrieval_policy_version"),
    "paperforge_objects": ("vec_objects_meta", "object_units_hash", "retrieval_policy_version"),
}


def read_stored_unit_rows(
    conn: sqlite3.Connection, collection_name: str, paper_id: str
) -> dict:
    """Stored vector rows for one paper+collection: payload-id -> row dict.

    Body/objects key by unit_id. Legacy fulltext has no unit_id column —
    key by f"{paper_id}_{chunk_index}", the exact id scheme
    prepare_legacy_payload emits. Fail-closed: unreadable layout
    returns {} (caller treats as no reuse).
    """
    if collection_name not in _REUSE_META_COLS:
        return {}
    meta_table, _, _ = _REUSE_META_COLS[collection_name]
    if collection_name == "paperforge_fulltext":
        try:
            rows = conn.execute(
                f"SELECT rowid, chunk_index, text FROM {meta_table}"
                " WHERE paper_id=?",
                (paper_id,),
            ).fetchall()
        except Exception:
            return {}
        out: dict = {}
        for r in rows:
            try:
                out[f"{paper_id}_{r['chunk_index']}"] = {
                    "rowid": r["rowid"],
                    "text": r["text"],
                    "retrieval_policy_version": None,
                }
            except Exception:
                continue
        return out
    has_sha = _table_has_column(conn, meta_table, "text_sha256")
    select_cols = (
        "rowid, unit_id, text, text_sha256, retrieval_policy_version"
        if has_sha
        else "rowid, unit_id, text, '' AS text_sha256, retrieval_policy_version"
    )
    try:
        rows = conn.execute(
            f"SELECT {select_cols} FROM {meta_table} WHERE paper_id=?",
            (paper_id,),
        ).fetchall()
    except Exception:
        return {}
    out: dict = {}
    for r in rows:
        try:
            out[str(r["unit_id"])] = {
                "rowid": r["rowid"],
                "text": r["text"],
                "text_sha256": r["text_sha256"] or "",
                "retrieval_policy_version": r["retrieval_policy_version"],
            }
        except Exception:
            continue
    return out


def _stored_embedding_valid_fast(
    conn: sqlite3.Connection, collection_name: str, rowid: int, expected_dim: int
) -> bool:
    """Check that a stored vector row exists with valid binary/JSON length without unpacking floats."""
    if collection_name not in _VEC_TABLE_MAP:
        return False
    vec_table, _ = _VEC_TABLE_MAP[collection_name]
    try:
        row = conn.execute(
            f'SELECT embedding FROM "{vec_table}" WHERE rowid=?', (rowid,)
        ).fetchone()
    except Exception:
        return False
    if not row or row[0] is None:
        return False
    raw = row[0]
    if isinstance(raw, (bytes, bytearray)):
        n_bytes = len(raw)
        if n_bytes == 0 or (n_bytes % 4) != 0:
            return False
        if expected_dim and n_bytes != expected_dim * 4:
            return False
        return True
    try:
        vec = json.loads(raw)
        if not isinstance(vec, list) or not vec:
            return False
        if expected_dim and len(vec) != expected_dim:
            return False
        return True
    except Exception:
        return False


def read_stored_embedding(
    conn: sqlite3.Connection, collection_name: str, rowid: int
) -> list[float] | None:
    """Fetch the stored embedding for one meta rowid. None = no reuse."""
    if collection_name not in _VEC_TABLE_MAP:
        return None
    vec_table, _ = _VEC_TABLE_MAP[collection_name]
    try:
        row = conn.execute(
            f'SELECT embedding FROM "{vec_table}" WHERE rowid=?', (rowid,)
        ).fetchone()
    except Exception:
        return None
    if not row:
        return None
    try:
        raw = row[0]
        # vec0 returns packed little-endian float32; plain tables store JSON.
        vec = [x for (x,) in struct.iter_unpack('<f', raw)] if isinstance(raw, bytes) else json.loads(raw)
    except Exception:
        return None
    if not isinstance(vec, list) or not vec:
        return None
    return vec


def split_payload_for_reuse(
    payload: EmbeddingPayload,
    conn: sqlite3.Connection,
    *,
    expected_dim: int = 0,
    decode_vectors: bool = True,
) -> tuple[EncodedPayload | None, EmbeddingPayload | None, list[str]]:
    """Split one payload into reusable vs must-encode units.

    Reuse requires ALL of: identical outbound text (via ``text_sha256`` or legacy
    ``text`` column), identical preprocessing policy version, finite stored
    embedding, matching dimension (when known). Anything else fails closed to
    must-encode. Pure function over the caller-owned connection — no commit, no
    delete.

    When ``decode_vectors=False``, callers that do not need ``reuse_encoded``
    avoid unpacking every unchanged float32 vector into Python lists.

    Returns (reuse_encoded, pending_payload, removed_unit_ids).
    """
    paper_id = payload.metadatas[0].get("paper_id", "") if payload.metadatas else ""
    stored = read_stored_unit_rows(conn, payload.collection_name, paper_id)
    live_ids = set(payload.ids)
    removed = [uid for uid in stored if uid not in live_ids]
    reuse_idx: list[int] = []
    reuse_vecs: list[list[float]] = []
    pending_idx: list[int] = []
    _, _, _policy_col = _REUSE_META_COLS.get(payload.collection_name, (None, None, None))
    for i, uid in enumerate(payload.ids):
        s = stored.get(str(uid))
        if s is None:
            pending_idx.append(i)
            continue
        meta = payload.metadatas[i]
        stored_sha = str(s.get("text_sha256") or "")
        if stored_sha:
            if stored_sha != compute_text_sha256(payload.texts[i]):
                pending_idx.append(i)
                continue
        elif s.get("text") != payload.texts[i]:
            pending_idx.append(i)
            continue
        # Legacy fulltext has no policy column (stored None): exact-text +
        # dim/validity checks below are the whole gate. Body/objects must
        # also match the preprocessing policy version.
        if _policy_col is not None and s.get("retrieval_policy_version") != meta.get("retrieval_policy_version"):
            pending_idx.append(i)
            continue
        if not decode_vectors:
            if not _stored_embedding_valid_fast(
                conn, payload.collection_name, s["rowid"], expected_dim
            ):
                pending_idx.append(i)
                continue
            reuse_idx.append(i)
            continue
        vec = read_stored_embedding(conn, payload.collection_name, s["rowid"])
        if vec is None:
            pending_idx.append(i)
            continue
        if expected_dim and len(vec) != expected_dim:
            pending_idx.append(i)
            continue
        try:
            _validate_embeddings([vec], [payload.texts[i]])
        except Exception:
            pending_idx.append(i)
            continue
        reuse_idx.append(i)
        reuse_vecs.append([float(x) for x in vec])
    reuse: EncodedPayload | None = None
    if reuse_idx and decode_vectors:
        reuse = EncodedPayload(
            collection_name=payload.collection_name,
            texts=[payload.texts[i] for i in reuse_idx],
            ids=[payload.ids[i] for i in reuse_idx],
            metadatas=[payload.metadatas[i] for i in reuse_idx],
            embeddings=reuse_vecs,
        )
    pending: EmbeddingPayload | None = None
    if pending_idx:
        pending = EmbeddingPayload(
            collection_name=payload.collection_name,
            texts=[payload.texts[i] for i in pending_idx],
            ids=[payload.ids[i] for i in pending_idx],
            metadatas=[payload.metadatas[i] for i in pending_idx],
        )
    return reuse, pending, removed


def _stored_key(meta_table: str, r: object, paper_id: str) -> str | None:
    """Payload-id key for one stored meta row: unit_id, or
    f"{paper_id}_{chunk_index}" for legacy fulltext (no unit_id column)."""
    try:
        if meta_table == "vec_fulltext_meta":
            return f"{paper_id}_{r['chunk_index']}"  # type: ignore[index]
        return str(r["unit_id"])  # type: ignore[index]
    except Exception:
        return None


def publish_paper_vectors(
    conn: sqlite3.Connection,
    paper_id: str,
    fresh: list[EncodedPayload],
    live_ids_by_collection: dict[str, set[str]],
) -> None:
    """Atomically publish one paper's fresh vectors; reuse rows untouched.

    Deletes only removed/changed rows (exact payload-id match — never a
    paper-wide wipe, so reused rows survive), inserts fresh rows,
    leaves reused rows byte-identical. No commit — caller owns the boundary.
    """
    ensure_vec_extension(conn)
    for payload in fresh:
        if payload.collection_name not in _VEC_TABLE_MAP:
            raise ValueError(f"Unknown collection name: {payload.collection_name}")
        vec_table, meta_table = _VEC_TABLE_MAP[payload.collection_name]
        # Payload-id -> chunk_index for legacy fulltext (ids are
        # f"{paper_id}_{chunk_index}"); body/objects match on unit_id.
        pending_chunk_idx = {
            payload.metadatas[k].get("chunk_index")
            for k in range(len(payload.ids))
        } if meta_table == "vec_fulltext_meta" else set()
        pending_ids = set(payload.ids)
        # Delete stale rows for units being replaced (exact id match —
        # never a paper-wide wipe, so reused rows survive).
        if meta_table == "vec_fulltext_meta":
            for ci in pending_chunk_idx:
                try:
                    rowids = [
                        r[0]
                        for r in conn.execute(
                            f"SELECT rowid FROM {meta_table} WHERE paper_id=? AND chunk_index=?",
                            (paper_id, ci),
                        ).fetchall()
                    ]
                except Exception:
                    rowids = []
                for (rid,) in [(r,) for r in rowids]:
                    conn.execute(f"DELETE FROM {meta_table} WHERE rowid=?", (rid,))
                    try:
                        conn.execute(f'DELETE FROM "{vec_table}" WHERE rowid=?', (rid,))
                    except Exception:
                        pass
        else:
            for uid in pending_ids:
                try:
                    rowids = [
                        r[0]
                        for r in conn.execute(
                            f"SELECT rowid FROM {meta_table} WHERE paper_id=? AND unit_id=?",
                            (paper_id, uid),
                        ).fetchall()
                    ]
                except Exception:
                    rowids = []
                for (rid,) in [(r,) for r in rowids]:
                    conn.execute(f"DELETE FROM {meta_table} WHERE rowid=?", (rid,))
                    try:
                        conn.execute(f'DELETE FROM "{vec_table}" WHERE rowid=?', (rid,))
                    except Exception:
                        pass
        write_encoded_payload_to_conn(conn, payload)
    # Delete vectors for units that no longer exist (per collection).
    for collection_name, live_ids in live_ids_by_collection.items():
        if collection_name not in _VEC_TABLE_MAP:
            continue
        vec_table, meta_table = _VEC_TABLE_MAP[collection_name]
        try:
            if meta_table == "vec_fulltext_meta":
                rows = conn.execute(
                    f"SELECT rowid, chunk_index FROM {meta_table} WHERE paper_id=?", (paper_id,)
                ).fetchall()
            else:
                rows = conn.execute(
                    f"SELECT rowid, unit_id FROM {meta_table} WHERE paper_id=?", (paper_id,)
                ).fetchall()
        except Exception:
            continue
        for r in rows:
            uid = _stored_key(meta_table, r, paper_id)
            if uid is None:
                continue
            rid = r["rowid"]
            if uid not in live_ids:
                conn.execute(f"DELETE FROM {meta_table} WHERE rowid=?", (rid,))
                try:
                    conn.execute(f'DELETE FROM "{vec_table}" WHERE rowid=?', (rid,))
                except Exception:
                    pass


def _validate_embeddings(embeddings: list, texts: list) -> None:
    """P0-C write-boundary gate (ADR-0002 §7 P0-C): corruption is refused
    at birth, not hunted per-probe.

    - shape: one embedding per text
    - values: numeric and finite (NaN/Inf would silently poison retrieval)
    Dimension mismatch is rejected by the vec0 DDL itself at insert time,
    so it needs no check here."""
    import math

    if not isinstance(embeddings, list) or len(embeddings) != len(texts):
        raise ValueError(
            f"embedding count {len(embeddings) if isinstance(embeddings, list) else type(embeddings).__name__} "
            f"!= text count {len(texts)}"
        )
    for i, vec in enumerate(embeddings):
        if not isinstance(vec, (list, tuple)) or not vec:
            raise ValueError(f"embedding {i} is not a non-empty list")
        if not all(
            isinstance(x, (int, float)) and not isinstance(x, bool) for x in vec
        ):
            raise ValueError(f"embedding {i} contains non-numeric values")
        if not all(math.isfinite(float(x)) for x in vec):
            raise ValueError(f"embedding {i} contains NaN/Inf values")


def encode_payload(
    vault: Path, payload: EmbeddingPayload, provider: EmbeddingProvider | None = None
) -> EncodedPayload:
    if provider is None:
        provider = resolve_embedding_provider(vault, default_cls=OpenAICompatibleProvider)
    embeddings = provider.encode(payload.texts)
    _validate_embeddings(embeddings, payload.texts)
    return EncodedPayload(
        collection_name=payload.collection_name,
        texts=payload.texts,
        ids=payload.ids,
        metadatas=payload.metadatas,
        embeddings=embeddings,
    )


def encode_paper_job(vault: Path, job: PaperEmbeddingJob) -> PaperEncodedBundle:
    provider = resolve_embedding_provider(vault, default_cls=OpenAICompatibleProvider)
    encoded_payloads: list[EncodedPayload] = []
    total_chunks = 0
    for payload in job.payloads:
        encoded = encode_payload(vault, payload, provider=provider)
        encoded_payloads.append(encoded)
        total_chunks += len(payload.ids)
    return PaperEncodedBundle(
        paper_id=job.paper_id,
        payloads=encoded_payloads,
        chunk_count=total_chunks,
    )


_VEC_TABLE_MAP = {
    "paperforge_fulltext": ("vec_fulltext", "vec_fulltext_meta"),
    "paperforge_body": ("vec_body", "vec_body_meta"),
    "paperforge_objects": ("vec_objects", "vec_objects_meta"),
}


def write_encoded_payload_to_conn(conn: sqlite3.Connection, encoded: EncodedPayload) -> None:
    """Write an encoded payload into the given connection. No commit/close.

    The caller owns the transaction boundary.  Used by the shadow build
    candidate connection and by the vault-based wrapper below.
    """
    name = encoded.collection_name
    if name not in _VEC_TABLE_MAP:
        raise ValueError(f"Unknown collection name: {name}")

    vec_table, meta_table = _VEC_TABLE_MAP[name]
    has_text_sha = (
        meta_table in ("vec_body_meta", "vec_objects_meta")
        and _table_has_column(conn, meta_table, "text_sha256")
    )

    for i, embedding in enumerate(encoded.embeddings):
        embedding_blob = pack_float32_vector(embedding)
        cur = conn.execute(f"INSERT INTO {vec_table}(embedding) VALUES (?)", [embedding_blob])
        rowid = cur.lastrowid
        meta = encoded.metadatas[i]
        if meta_table == "vec_body_meta":
            _uid = str(meta.get("unit_id", "") or "")
            _is_meta_abs = (
                is_metadata_abstract_unit_id(_uid)
                or meta.get("source_kind") == METADATA_ABSTRACT_SOURCE_KIND
            )
            if has_text_sha:
                conn.execute(
                    f"INSERT INTO {meta_table}(rowid, paper_id, chunk_index, unit_id, text, text_sha256, body_units_hash, retrieval_policy_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        rowid,
                        meta.get("paper_id", ""),
                        meta.get("chunk_index", i),
                        _uid,
                        encoded.texts[i] if _is_meta_abs else "",
                        compute_text_sha256(encoded.texts[i]),
                        meta.get("body_units_hash"),
                        meta.get("retrieval_policy_version"),
                    ],
                )
            else:
                conn.execute(
                    f"INSERT INTO {meta_table}(rowid, paper_id, chunk_index, unit_id, text, body_units_hash, retrieval_policy_version) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [
                        rowid,
                        meta.get("paper_id", ""),
                        meta.get("chunk_index", i),
                        _uid,
                        encoded.texts[i],
                        meta.get("body_units_hash"),
                        meta.get("retrieval_policy_version"),
                    ],
                )
        elif meta_table == "vec_objects_meta":
            if has_text_sha:
                conn.execute(
                    f"INSERT INTO {meta_table}(rowid, paper_id, chunk_index, unit_id, text, text_sha256, object_units_hash, retrieval_policy_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        rowid,
                        meta.get("paper_id", ""),
                        meta.get("chunk_index", i),
                        meta.get("unit_id", ""),
                        "",
                        compute_text_sha256(encoded.texts[i]),
                        meta.get("object_units_hash"),
                        meta.get("retrieval_policy_version"),
                    ],
                )
            else:
                conn.execute(
                    f"INSERT INTO {meta_table}(rowid, paper_id, chunk_index, unit_id, text, object_units_hash, retrieval_policy_version) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [
                        rowid,
                        meta.get("paper_id", ""),
                        meta.get("chunk_index", i),
                        meta.get("unit_id", ""),
                        encoded.texts[i],
                        meta.get("object_units_hash"),
                        meta.get("retrieval_policy_version"),
                    ],
                )
        else:
            conn.execute(
                f"INSERT INTO {meta_table}(rowid, paper_id, chunk_index, text) VALUES (?, ?, ?, ?)",
                [rowid, meta.get("paper_id", ""), meta.get("chunk_index", i), encoded.texts[i]],
            )


def write_encoded_payload(vault: Path, encoded: EncodedPayload):
    """Vault-based wrapper (non-shadow path): own connection + commit."""
    if encoded.collection_name not in _VEC_TABLE_MAP:
        raise ValueError(f"Unknown collection name: {encoded.collection_name}")
    db_path = get_memory_db_path(vault)
    conn = get_connection(db_path)
    ensure_vec_extension(conn)
    # P0-3: the live incremental path must NEVER drop/recreate vec0 tables —
    # a dimension mismatch raises VectorRebuildRequired (route to shadow)
    # instead of destroying live vectors mid-write.
    ensure_vec_tables(conn, vault, allow_recreate=False)
    ensure_schema(conn)
    try:
        write_encoded_payload_to_conn(conn, encoded)
        conn.commit()
    finally:
        conn.close()

def prepare_payloads_for_entry(
    vault: Path,
    key: str,
    has_body: bool,
    has_object: bool,
    body_units: list,
    object_units: list,
    fulltext_rel: str = "",
    *,
    entry: dict | None = None,
) -> list[EmbeddingPayload] | None:
    payloads: list[EmbeddingPayload] = []
    if has_body and body_units:
        payloads.append(prepare_body_payload(key, body_units))
    if has_object and object_units:
        payloads.append(prepare_object_payload(key, object_units))
    if not has_body and not has_object and fulltext_rel:
        from paperforge.memory.chunker import chunk_fulltext

        fulltext_path = vault / fulltext_rel
        chunks = chunk_fulltext(fulltext_path)
        if chunks:
            payloads.append(prepare_legacy_payload(key, chunks))
    if not payloads and entry is not None:
        meta_payload = prepare_metadata_abstract_payload(key, entry)
        if meta_payload is not None:
            payloads.append(meta_payload)
    return payloads if payloads else None


def embed_paper(vault: Path, zotero_key: str, chunks: list[dict]) -> int:
    """Embed chunks for one paper using API and insert into vector DB. Returns count."""
    payload = prepare_legacy_payload(zotero_key, chunks)
    encoded = encode_payload(vault, payload)
    write_encoded_payload(vault, encoded)
    return len(chunks)


def embed_body_units(vault: Path, zotero_key: str, body_units: list[dict]) -> int:
    """Embed body units into the paperforge_body collection. Returns count."""
    if not body_units:
        return 0
    payload = prepare_body_payload(zotero_key, body_units)
    encoded = encode_payload(vault, payload)
    write_encoded_payload(vault, encoded)
    return len(body_units)


def _query_body_units_for_embedding(conn: sqlite3.Connection, key: str) -> list[dict]:
    try:
        rows = conn.execute(
            """SELECT bu.unit_id, bu.paper_id, bu.section_path, bu.section_level,
                      bu.section_title, bu.unit_text, bu.unit_kind, bu.part_ordinal,
                      bu.page_span_json, bu.token_estimate,
                      COALESCE(p.title, '') AS paper_title,
                      COALESCE(p.year, '') AS paper_year
               FROM body_units bu
               LEFT JOIN papers p ON p.zotero_key = bu.paper_id
               WHERE bu.paper_id=? AND bu.indexable=1
               ORDER BY bu.unit_id""",
            (key,),
        ).fetchall()
    except sqlite3.OperationalError:
        rows = conn.execute(
            """SELECT unit_id, paper_id, section_path, section_level,
                      section_title, unit_text, unit_kind, part_ordinal,
                      page_span_json, token_estimate
               FROM body_units
               WHERE paper_id=? AND indexable=1
               ORDER BY unit_id""",
            (key,),
        ).fetchall()
    return [dict(r) for r in rows]


def get_body_units_for_embedding(
    vault: Path, key: str, *, conn: sqlite3.Connection | None = None
) -> list[dict]:
    """Read indexable body_units from paperforge.db for a paper (with paper title/year context)."""
    if conn is not None:
        return _query_body_units_for_embedding(conn, key)
    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return []
    with open_live_reader(vault, db_path) as rconn:
        return _query_body_units_for_embedding(rconn, key)


def _query_object_units_for_embedding(conn: sqlite3.Connection, key: str) -> list[dict]:
    try:
        rows = conn.execute(
            """SELECT ou.unit_id, ou.paper_id, ou.section_path,
                      ou.object_kind, ou.object_label, ou.caption_text, ou.nearby_body_text,
                      ou.page_span_json, ou.token_estimate,
                      COALESCE(p.title, '') AS paper_title,
                      COALESCE(p.year, '') AS paper_year
               FROM object_units ou
               LEFT JOIN papers p ON p.zotero_key = ou.paper_id
               WHERE ou.paper_id=? AND ou.indexable=1
               ORDER BY ou.unit_id""",
            (key,),
        ).fetchall()
    except sqlite3.OperationalError:
        rows = conn.execute(
            """SELECT unit_id, paper_id, section_path,
                      object_kind, object_label, caption_text, nearby_body_text,
                      page_span_json, token_estimate
               FROM object_units
               WHERE paper_id=? AND indexable=1
               ORDER BY unit_id""",
            (key,),
        ).fetchall()
    return [dict(r) for r in rows]


def get_object_units_for_embedding(
    vault: Path, key: str, *, conn: sqlite3.Connection | None = None
) -> list[dict]:
    """Fetch object_units from the memory DB for a given paper (with paper title/year context)."""
    if conn is not None:
        return _query_object_units_for_embedding(conn, key)
    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return []
    with open_live_reader(vault, db_path) as rconn:
        return _query_object_units_for_embedding(rconn, key)


def embed_object_units(vault: Path, zotero_key: str, object_units: list[dict]) -> int:
    """Embed object_units into paperforge_objects collection."""
    if not object_units:
        return 0
    payload = prepare_object_payload(zotero_key, object_units)
    encoded = encode_payload(vault, payload)
    write_encoded_payload(vault, encoded)
    return len(object_units)
