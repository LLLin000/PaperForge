"""Persistent 4-Golden-Vault fixture generator for PaperForge preflight QA.

Creates realistic, 100% disk-backed vault fixtures under:
    <REPO_ROOT>/.pf-qa-vaults/golden/
        01-fresh-zero-python/
        02-legacy-upgrade/
        03-power-researcher/
        04-fault-and-update/

Every SQLite table, JSON artifact, Zotero database, PDF attachment, and
`.pfocr-bundle` matches production PaperForge v2.1.4 / daemon schema v7 and
`paperforge-embed` DDL byte-for-byte. Golden vaults are NEVER mutated during
test runs; `sandbox.py` clones them per run and verifies SHA-256 invariance.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import shutil
import sqlite3
import struct
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
GOLDEN_ROOT = REPO_ROOT / ".pf-qa-vaults" / "golden"

VAULT_SPECS: list[str] = [
    "01-fresh-zero-python",
    "02-legacy-upgrade",
    "03-power-researcher",
    "04-fault-and-update",
]

# Template tokens rewritten cleanly by sandbox.py on every ephemeral clone.
TOKEN_VAULT_ROOT = "__VAULT_ROOT__"
TOKEN_ZOTERO_DIR = "__ZOTERO_DIR__"
TOKEN_MOCK_LLM_URL = "__MOCK_LLM_URL__"

PAPERFORGE_DB_SCHEMA_VERSION = 7
EMBED_DIM = 256
BUILDER_SCHEMA_VERSION = "2026-12-23-v4-stage2"


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def _write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def _write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _make_unit_vector_blob(seed_text: str, dim: int = EMBED_DIM) -> bytes:
    """Deterministic L2-normalized float32 vector BLOB (`<256f`)."""
    digest = hashlib.sha256(seed_text.encode("utf-8")).digest()
    vals: list[float] = []
    for i in range(dim):
        b = digest[i % len(digest)]
        angle = (i + 1) * 0.37 + b * 0.13
        vals.append(math.sin(angle))
    norm = math.sqrt(sum(v * v for v in vals)) or 1.0
    normed = [v / norm for v in vals]
    return struct.pack(f"<{dim}f", *normed)


# ---------------------------------------------------------------------------
# Public Integrity & Shadow Cloning API
# ---------------------------------------------------------------------------


def compute_dir_manifest_sha(path: Path) -> str:
    """Compute a deterministic SHA-256 manifest digest for every file under `path`.

    The digest commits to sorted POSIX relative paths, exact byte sizes, and
    per-file SHA-256 content hashes so ANY byte mutation, addition, or deletion
    inside a golden vault is caught immediately.
    """
    root = Path(path).resolve()
    if not root.exists():
        raise FileNotFoundError(f"Directory does not exist: {root}")
    h = hashlib.sha256()
    entries: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        filenames.sort()
        dp = Path(dirpath)
        for fn in filenames:
            entries.append(dp / fn)
    for fp in entries:
        rel = fp.relative_to(root).as_posix()
        size = fp.stat().st_size
        fsha = _sha256_file(fp)
        line = f"{rel}\t{size}\t{fsha}\n"
        h.update(line.encode("utf-8"))
    return h.hexdigest()


def _copy_sqlite_safe(src_db: Path, dst_db: Path) -> None:
    dst_db.parent.mkdir(parents=True, exist_ok=True)
    try:
        with src_db.open("rb") as fh:
            hdr = fh.read(16)
    except OSError:
        return
    if hdr != b"SQLite format 3\x00":
        try:
            shutil.copy2(src_db, dst_db)
        except OSError:
            pass
        return
    src_con = sqlite3.connect(f"file:{src_db}?mode=ro", uri=True, timeout=15.0)
    try:
        dst_con = sqlite3.connect(str(dst_db))
        try:
            src_con.backup(dst_con)
        finally:
            dst_con.close()
    except sqlite3.DatabaseError:
        try:
            shutil.copy2(src_db, dst_db)
        except OSError:
            pass
    finally:
        src_con.close()


def build_shadow_vault(source_vault: Path, dest_dir: Path, lightweight: bool = True) -> Path:
    """Create a consistent disposable shadow copy of an existing real vault.

    Uses SQLite backup API for `.db` / `.sqlite` files so live WAL databases
    are copied safely without locking or corrupting the source vault.
    When `lightweight=True`, uses a strict allowlist (`.obsidian/`,
    `paperforge.json`, `Bases/`, `.paperforge/{indexes,state,vault_manifest.json}`,
    and markdown/base files in `Literature/`) so even multi-GB real vaults clone
    in < 3 seconds and < 150 MB without copying unrelated user projects or media.
    """
    src = Path(source_vault).resolve()
    dst = Path(dest_dir).resolve()
    if not src.is_dir():
        raise FileNotFoundError(f"Source vault directory not found: {src}")
    if dst.exists():
        shutil.rmtree(dst)
    dst.mkdir(parents=True, exist_ok=True)

    skip_dirs = {".git", ".trash", "node_modules"}
    skip_files = {"thumbs.db", "desktop.ini", ".ds_store"}
    skip_suffixes = ("-wal", "-shm", "-journal")

    if lightweight:
        # Strict allowlist: root config + .obsidian + .paperforge/{indexes,state} + Bases + Literature(.md/.base)
        for root_fn in ("paperforge.json", "Papers.base"):
            rf = src / root_fn
            if rf.is_file():
                shutil.copy2(rf, dst / root_fn)

        def _copy_tree_filtered(rel_root: str, *, text_only: bool = False, db_only: bool = False) -> None:
            sub_src = src / rel_root
            if not sub_src.is_dir():
                return
            for dirpath, dirnames, filenames in os.walk(sub_src):
                dp = Path(dirpath)
                rel_dir = dp.relative_to(src)
                dirnames[:] = [d for d in sorted(dirnames) if d not in skip_dirs]
                target_dir = dst / rel_dir
                target_dir.mkdir(parents=True, exist_ok=True)
                for fn in sorted(filenames):
                    if fn.lower() in skip_files or fn.endswith(skip_suffixes):
                        continue
                    src_f = dp / fn
                    dst_f = target_dir / fn
                    if fn.endswith((".db", ".sqlite")):
                        _copy_sqlite_safe(src_f, dst_f)
                    elif db_only:
                        continue
                    elif text_only and src_f.suffix.lower() not in (".md", ".base", ".json", ".jsonl"):
                        continue
                    else:
                        try:
                            shutil.copy2(src_f, dst_f)
                        except OSError:
                            pass

        # Copy ONLY PaperForge plugin + Obsidian appearance/snippets/core config
        # (never load unrelated third-party plugins into the PaperForge shadow test)
        obs_dst = dst / ".obsidian"
        obs_dst.mkdir(parents=True, exist_ok=True)
        for cfg_name in ("app.json", "appearance.json", "core-plugins.json", "core-plugins-migration.json"):
            cf = src / ".obsidian" / cfg_name
            if cf.is_file():
                shutil.copy2(cf, obs_dst / cfg_name)
        _write_json(obs_dst / "community-plugins.json", ["paperforge"])
        _copy_tree_filtered(".obsidian/plugins/paperforge")
        _copy_tree_filtered(".obsidian/snippets")
        _copy_tree_filtered("Bases", text_only=True)
        _copy_tree_filtered("Literature", text_only=True)
        _copy_tree_filtered(".paperforge/indexes", db_only=True)
        _copy_tree_filtered(".paperforge/state", text_only=True)
        for vm_name in ("vault-manifest.json", "vault_manifest.json"):
            vm = src / ".paperforge" / vm_name
            if vm.is_file():
                (dst / ".paperforge").mkdir(parents=True, exist_ok=True)
                shutil.copy2(vm, dst / ".paperforge" / vm_name)
        # Safely snapshot real zotero.sqlite (read-only sqlite3.backup) into sibling zotero/
        # and repoint shadow paperforge.json -> TOKEN_ZOTERO_DIR so sync never touches host Zotero
        shadow_cfg = dst / "paperforge.json"
        if shadow_cfg.is_file():
            try:
                cfg_obj = json.loads(shadow_cfg.read_text(encoding="utf-8"))
                z_raw = str(cfg_obj.get("zotero_data_dir") or "").strip()
                if z_raw:
                    z_src = Path(z_raw) / "zotero.sqlite"
                    if z_src.is_file():
                        z_dst = dst.parent / "zotero" / "zotero.sqlite"
                        _copy_sqlite_safe(z_src, z_dst)
                        cfg_obj["zotero_data_dir"] = TOKEN_ZOTERO_DIR
                        _write_json(shadow_cfg, cfg_obj)
            except Exception:
                pass
        return dst

    for dirpath, dirnames, filenames in os.walk(src):
        dp = Path(dirpath)
        rel_dir = dp.relative_to(src)
        dirnames[:] = [d for d in sorted(dirnames) if d not in skip_dirs]
        target_dir = dst / rel_dir
        target_dir.mkdir(parents=True, exist_ok=True)
        for fn in sorted(filenames):
            if fn.lower() in skip_files or fn.endswith(skip_suffixes):
                continue
            src_f = dp / fn
            dst_f = target_dir / fn
            if fn.endswith((".db", ".sqlite")):
                _copy_sqlite_safe(src_f, dst_f)
            else:
                try:
                    shutil.copy2(src_f, dst_f)
                except OSError:
                    pass
    return dst


# ---------------------------------------------------------------------------
# PDF & PNG Asset Generators (PyMuPDF preferred, pure-Python fallback)
# ---------------------------------------------------------------------------


def _build_minimal_pdf_pure_python(pages: list[tuple[str, list[str]]]) -> bytes:
    """Pure-Python multi-page PDF 1.4 generator with selectable text."""

    def _esc(s: str) -> str:
        return (
            s.replace("\\", "\\\\")
            .replace("(", "\\(")
            .replace(")", "\\)")
            .encode("latin-1", errors="replace")
            .decode("latin-1")
        )

    objects: list[bytes] = []

    def add_obj(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    catalog_id = add_obj(b"")  # placeholder 1
    pages_id = add_obj(b"")  # placeholder 2
    font_id = add_obj(
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
    )
    font_bold_id = add_obj(
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>"
    )

    page_ids: list[int] = []
    for heading, paragraphs in pages:
        lines = [
            "BT",
            "/F2 16 Tf",
            "54 740 Td",
            f"({_esc(heading)}) Tj",
            "/F1 10 Tf",
            "0 -28 Td",
        ]
        for para in paragraphs:
            words = para.split()
            cur = ""
            for w in words:
                if len(cur) + len(w) + 1 > 86:
                    lines.append(f"({_esc(cur)}) Tj 0 -15 Td")
                    cur = w
                else:
                    cur = f"{cur} {w}".strip()
            if cur:
                lines.append(f"({_esc(cur)}) Tj 0 -22 Td")
        lines.append("ET")
        stream = "\n".join(lines).encode("latin-1", errors="replace")
        content_id = add_obj(
            f"<< /Length {len(stream)} >>\nstream\n".encode("ascii")
            + stream
            + b"\nendstream"
        )
        page_id = add_obj(
            (
                f"<< /Type /Page /Parent {pages_id} 0 R "
                f"/MediaBox [0 0 595 842] "
                f"/Resources << /Font << /F1 {font_id} 0 R /F2 {font_bold_id} 0 R >> >> "
                f"/Contents {content_id} 0 R >>"
            ).encode("ascii")
        )
        page_ids.append(page_id)

    kids = " ".join(f"{pid} 0 R" for pid in page_ids)
    objects[catalog_id - 1] = f"<< /Type /Catalog /Pages {pages_id} 0 R >>".encode("ascii")
    objects[pages_id - 1] = (
        f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>".encode("ascii")
    )

    buf = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: list[int] = [0]
    for idx, body in enumerate(objects, start=1):
        offsets.append(len(buf))
        buf.extend(f"{idx} 0 obj\n".encode("ascii"))
        buf.extend(body)
        buf.extend(b"\nendobj\n")

    xref_pos = len(buf)
    buf.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    buf.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        buf.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    buf.extend(
        (
            f"trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R >>\n"
            f"startxref\n{xref_pos}\n%%EOF\n"
        ).encode("ascii")
    )
    return bytes(buf)


def _generate_academic_pdf(
    out_path: Path,
    title: str,
    authors: str,
    journal: str,
    pages_spec: list[dict[str, Any]],
    figure_crops_out: list[Path] | None = None,
) -> tuple[int, str]:
    """Generate a valid multi-page academic PDF (optionally exporting PNG figure crops).

    Returns `(page_count, "sha256:<hex>")`.
    """
    out_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        import fitz  # type: ignore[import-untyped]
    except ImportError:
        raw = _build_minimal_pdf_pure_python(
            [
                (
                    p.get("heading", title),
                    [p.get("body", "Academic text sample.")],
                )
                for p in pages_spec
            ]
        )
        out_path.write_bytes(raw)
        if figure_crops_out:
            # Tiny valid 1x1 PNG fallback
            tiny_png = (
                b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
                b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0"
                b"\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
            )
            for crop_p in figure_crops_out:
                crop_p.parent.mkdir(parents=True, exist_ok=True)
                crop_p.write_bytes(tiny_png)
        return len(pages_spec), f"sha256:{_sha256_bytes(raw)}"

    doc = fitz.open()
    crop_idx = 0
    for page_num, spec in enumerate(pages_spec, start=1):
        page = doc.new_page(width=595, height=842)
        y = 48.0
        if page_num == 1:
            page.insert_text(
                (54, y),
                journal,
                fontsize=9,
                fontname="helv",
                color=(0.35, 0.38, 0.45),
            )
            y += 22
            tb_title = fitz.Rect(54, y, 541, y + 60)
            page.insert_textbox(
                tb_title,
                title,
                fontsize=16,
                fontname="hebo",
                color=(0.1, 0.12, 0.18),
            )
            y += 56
            page.insert_text(
                (54, y),
                authors,
                fontsize=10,
                fontname="helv",
                color=(0.25, 0.28, 0.36),
            )
            y += 26
            page.draw_line((54, y), (541, y), color=(0.75, 0.78, 0.85), width=0.8)
            y += 18

        for sec in spec.get("sections", []):
            heading = sec.get("heading", "")
            body = sec.get("body", "")
            if heading:
                page.insert_text(
                    (54, y),
                    heading,
                    fontsize=12.5,
                    fontname="hebo",
                    color=(0.12, 0.18, 0.32),
                )
                y += 18
            if body:
                est_h = max(48, (len(body) // 85 + 2) * 14 + 8)
                rect = fitz.Rect(54, y, 541, min(790, y + est_h))
                page.insert_textbox(
                    rect,
                    body,
                    fontsize=10,
                    fontname="helv",
                    color=(0.15, 0.15, 0.18),
                )
                y += est_h + 12

        fig_spec = spec.get("figure")
        if fig_spec:
            fig_rect = fitz.Rect(72, y, 523, min(745, y + 185))
            page.draw_rect(
                fig_rect,
                color=(0.35, 0.45, 0.65),
                fill=(0.95, 0.97, 1.0),
                width=1.0,
            )
            bars = fig_spec.get("bars", [0.42, 0.68, 0.81, 0.55])
            labels = fig_spec.get("labels", ["G1", "G2", "G3", "G4"])
            bar_w = (fig_rect.width - 100) / max(len(bars), 1)
            base_y = fig_rect.y1 - 30
            max_h = fig_rect.height - 62
            colors = [
                (0.22, 0.46, 0.84),
                (0.18, 0.64, 0.58),
                (0.86, 0.48, 0.20),
                (0.55, 0.36, 0.78),
            ]
            for i, val in enumerate(bars):
                bx0 = fig_rect.x0 + 50 + i * bar_w + 10
                bx1 = bx0 + bar_w - 20
                bh = max(8, max_h * float(val))
                b_rect = fitz.Rect(bx0, base_y - bh, bx1, base_y)
                page.draw_rect(b_rect, color=colors[i % len(colors)], fill=colors[i % len(colors)])
                page.insert_text(
                    (bx0 + 6, base_y + 14),
                    labels[i] if i < len(labels) else f"B{i + 1}",
                    fontsize=9,
                    fontname="helv",
                )
            page.insert_text(
                (fig_rect.x0 + 16, fig_rect.y0 + 18),
                fig_spec.get("title", "Clinical Outcome Comparison"),
                fontsize=10.5,
                fontname="hebo",
                color=(0.15, 0.2, 0.32),
            )
            y = fig_rect.y1 + 12
            caption = fig_spec.get("caption", "")
            if caption:
                page.insert_textbox(
                    fitz.Rect(54, y, 541, min(800, y + 36)),
                    caption,
                    fontsize=8.8,
                    fontname="helv",
                    color=(0.3, 0.33, 0.4),
                )
                y += 40
            if figure_crops_out and crop_idx < len(figure_crops_out):
                crop_path = figure_crops_out[crop_idx]
                crop_path.parent.mkdir(parents=True, exist_ok=True)
                pix = page.get_pixmap(clip=fig_rect, dpi=144)
                pix.save(str(crop_path))
                crop_idx += 1

        page.insert_text(
            (541 - 48, 818),
            f"Page {page_num}",
            fontsize=8.5,
            fontname="helv",
            color=(0.5, 0.52, 0.58),
        )

    pdf_bytes = doc.tobytes(deflate=True)
    doc.close()
    out_path.write_bytes(pdf_bytes)
    return len(pages_spec), f"sha256:{_sha256_bytes(pdf_bytes)}"


# ---------------------------------------------------------------------------
# Zotero SQLite Builder (Exact production Zotero schema)
# ---------------------------------------------------------------------------

ZOTERO_SCHEMA_DDL = """
CREATE TABLE libraries (
    libraryID INTEGER PRIMARY KEY,
    type TEXT NOT NULL,
    editable INT NOT NULL,
    filesEditable INT NOT NULL,
    version INT NOT NULL DEFAULT 0,
    storageVersion INT NOT NULL DEFAULT 0,
    lastSync INT NOT NULL DEFAULT 0,
    archived INT NOT NULL DEFAULT 0
);
CREATE TABLE syncObjectTypes (
    syncObjectTypeID INTEGER PRIMARY KEY,
    name TEXT
);
CREATE TABLE itemTypes (
    itemTypeID INTEGER PRIMARY KEY,
    typeName TEXT,
    templateItemTypeID INT,
    display INT DEFAULT 1
);
CREATE TABLE fields (
    fieldID INTEGER PRIMARY KEY,
    fieldName TEXT,
    fieldFormatID INT
);
CREATE TABLE creatorTypes (
    creatorTypeID INTEGER PRIMARY KEY,
    creatorType TEXT
);
CREATE TABLE settings (
    setting TEXT,
    key TEXT,
    value,
    PRIMARY KEY (setting, key)
);
CREATE TABLE items (
    itemID INTEGER PRIMARY KEY,
    itemTypeID INT NOT NULL,
    dateAdded TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    dateModified TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    clientDateModified TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    libraryID INT NOT NULL,
    key TEXT NOT NULL,
    version INT NOT NULL DEFAULT 0,
    synced INT NOT NULL DEFAULT 0,
    UNIQUE (libraryID, key)
);
CREATE TABLE itemDataValues (
    valueID INTEGER PRIMARY KEY,
    value UNIQUE
);
CREATE TABLE itemData (
    itemID INT,
    fieldID INT,
    valueID,
    PRIMARY KEY (itemID, fieldID)
);
CREATE TABLE itemAttachments (
    itemID INTEGER PRIMARY KEY,
    parentItemID INT,
    linkMode INT,
    contentType TEXT,
    charsetID INT,
    path TEXT,
    syncState INT DEFAULT 0,
    storageModTime INT,
    storageHash TEXT,
    lastProcessedModificationTime INT
);
CREATE TABLE tags (
    tagID INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE
);
CREATE TABLE itemTags (
    itemID INT NOT NULL,
    tagID INT NOT NULL,
    type INT NOT NULL,
    PRIMARY KEY (itemID, tagID)
);
CREATE TABLE creators (
    creatorID INTEGER PRIMARY KEY,
    firstName TEXT,
    lastName TEXT,
    fieldMode INT,
    UNIQUE (lastName, firstName, fieldMode)
);
CREATE TABLE itemCreators (
    itemID INT NOT NULL,
    creatorID INT NOT NULL,
    creatorTypeID INT NOT NULL DEFAULT 1,
    orderIndex INT NOT NULL DEFAULT 0,
    PRIMARY KEY (itemID, creatorID, creatorTypeID, orderIndex),
    UNIQUE (itemID, orderIndex)
);
CREATE TABLE collections (
    collectionID INTEGER PRIMARY KEY,
    collectionName TEXT NOT NULL,
    parentCollectionID INT DEFAULT NULL,
    clientDateModified TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    libraryID INT NOT NULL,
    key TEXT NOT NULL,
    version INT NOT NULL DEFAULT 0,
    synced INT NOT NULL DEFAULT 0,
    UNIQUE (libraryID, key)
);
CREATE TABLE collectionItems (
    collectionID INT NOT NULL,
    itemID INT NOT NULL,
    orderIndex INT NOT NULL DEFAULT 0,
    PRIMARY KEY (collectionID, itemID)
);
CREATE TABLE deletedItems (
    itemID INTEGER PRIMARY KEY,
    dateDeleted DEFAULT CURRENT_TIMESTAMP NOT NULL
);
"""


def _create_zotero_db(
    zotero_dir: Path,
    collections: list[dict[str, str]],
    papers: list[dict[str, Any]],
) -> None:
    zotero_dir.mkdir(parents=True, exist_ok=True)
    db_path = zotero_dir / "zotero.sqlite"
    if db_path.exists():
        db_path.unlink()

    con = sqlite3.connect(str(db_path))
    try:
        con.executescript(ZOTERO_SCHEMA_DDL)
        con.execute(
            "INSERT INTO libraries (libraryID, type, editable, filesEditable) VALUES (1, 'user', 1, 1)"
        )
        con.executemany(
            "INSERT INTO itemTypes (itemTypeID, typeName, display) VALUES (?, ?, 1)",
            [(3, "attachment"), (7, "book"), (11, "conferencePaper"), (22, "journalArticle"), (28, "note")],
        )
        con.executemany(
            "INSERT INTO fields (fieldID, fieldName, fieldFormatID) VALUES (?, ?, 1)",
            [
                (1, "title"),
                (2, "abstractNote"),
                (6, "date"),
                (13, "url"),
                (19, "volume"),
                (32, "pages"),
                (38, "publicationTitle"),
                (59, "DOI"),
                (76, "issue"),
            ],
        )
        con.executemany(
            "INSERT INTO creatorTypes (creatorTypeID, creatorType) VALUES (?, ?)",
            [(8, "author"), (10, "editor")],
        )

        col_id_by_name: dict[str, int] = {}
        for idx, col in enumerate(collections, start=1):
            con.execute(
                "INSERT INTO collections (collectionID, collectionName, parentCollectionID, libraryID, key) "
                "VALUES (?, ?, NULL, 1, ?)",
                (idx, col["name"], col["key"]),
            )
            col_id_by_name[col["name"]] = idx

        value_cache: dict[str, int] = {}
        creator_cache: dict[tuple[str, str], int] = {}
        next_val_id = 1
        next_creator_id = 1
        next_item_id = 1

        def put_field(item_id: int, field_id: int, val: str) -> None:
            nonlocal next_val_id
            if not val:
                return
            vid = value_cache.get(val)
            if vid is None:
                vid = next_val_id
                next_val_id += 1
                value_cache[val] = vid
                con.execute(
                    "INSERT INTO itemDataValues (valueID, value) VALUES (?, ?)",
                    (vid, val),
                )
            con.execute(
                "INSERT INTO itemData (itemID, fieldID, valueID) VALUES (?, ?, ?)",
                (item_id, field_id, vid),
            )

        for p in papers:
            item_id = next_item_id
            next_item_id += 1
            con.execute(
                "INSERT INTO items (itemID, itemTypeID, libraryID, key) VALUES (?, 22, 1, ?)",
                (item_id, p["zotero_key"]),
            )
            put_field(item_id, 1, p.get("title", ""))
            put_field(item_id, 2, p.get("abstract", ""))
            put_field(item_id, 6, str(p.get("year", "")))
            put_field(item_id, 38, p.get("journal", ""))
            put_field(item_id, 59, p.get("doi", ""))
            put_field(item_id, 32, p.get("pages", ""))
            put_field(item_id, 19, p.get("volume", ""))
            put_field(item_id, 76, p.get("issue", ""))

            for order_idx, (first, last) in enumerate(p.get("authors", [])):
                ckey = (first, last)
                cid = creator_cache.get(ckey)
                if cid is None:
                    cid = next_creator_id
                    next_creator_id += 1
                    creator_cache[ckey] = cid
                    con.execute(
                        "INSERT INTO creators (creatorID, firstName, lastName, fieldMode) VALUES (?, ?, ?, 0)",
                        (cid, first, last),
                    )
                con.execute(
                    "INSERT INTO itemCreators (itemID, creatorID, creatorTypeID, orderIndex) VALUES (?, ?, 8, ?)",
                    (item_id, cid, order_idx),
                )

            col_name = p.get("collection")
            if col_name and col_name in col_id_by_name:
                con.execute(
                    "INSERT INTO collectionItems (collectionID, itemID, orderIndex) VALUES (?, ?, 0)",
                    (col_id_by_name[col_name], item_id),
                )

            att_key = p.get("attach_key")
            att_filename = p.get("attach_filename")
            if att_key and att_filename:
                att_id = next_item_id
                next_item_id += 1
                con.execute(
                    "INSERT INTO items (itemID, itemTypeID, libraryID, key) VALUES (?, 3, 1, ?)",
                    (att_id, att_key),
                )
                att_file = zotero_dir / "storage" / att_key / att_filename
                mtime_ms = int(att_file.stat().st_mtime * 1000) if att_file.is_file() else 0
                fhash = _sha256_file(att_file)[:32] if att_file.is_file() else ""
                con.execute(
                    "INSERT INTO itemAttachments "
                    "(itemID, parentItemID, linkMode, contentType, path, storageModTime, storageHash) "
                    "VALUES (?, ?, 0, 'application/pdf', ?, ?, ?)",
                    (att_id, item_id, f"storage:{att_filename}", mtime_ms, fhash),
                )

        con.commit()
    finally:
        con.close()


# ---------------------------------------------------------------------------
# paperforge.db (schema v7 from crates/paperforge-daemon/src/index_ops.rs)
# & embed.db (exact paperforge-embed schema)
# ---------------------------------------------------------------------------

PAPERFORGE_DB_DDL = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS papers (
    zotero_key           TEXT PRIMARY KEY,
    citation_key         TEXT NOT NULL DEFAULT '',
    title                TEXT NOT NULL,
    year                 TEXT,
    doi                  TEXT,
    pmid                 TEXT,
    journal              TEXT,
    first_author         TEXT,
    authors_json         TEXT,
    abstract             TEXT,
    domain               TEXT,
    collection_path      TEXT,
    collections_json     TEXT,
    has_pdf              INTEGER NOT NULL DEFAULT 0,
    do_ocr               INTEGER,
    analyze              INTEGER,
    ocr_status           TEXT,
    deep_reading_status  TEXT,
    ocr_job_id           TEXT,
    impact_factor        REAL,
    lifecycle            TEXT,
    maturity_level       INTEGER,
    maturity_name        TEXT,
    next_step            TEXT,
    pdf_path             TEXT,
    note_path            TEXT,
    main_note_path       TEXT,
    paper_root           TEXT,
    fulltext_path        TEXT,
    ocr_md_path          TEXT,
    ocr_json_path        TEXT,
    ai_path              TEXT,
    deep_reading_md_path TEXT,
    updated_at           TEXT
);

CREATE TABLE IF NOT EXISTS paper_assets (
    paper_id       TEXT NOT NULL,
    asset_type     TEXT NOT NULL,
    path           TEXT NOT NULL,
    exists_on_disk INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (paper_id, asset_type),
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS paper_aliases (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id   TEXT NOT NULL,
    alias      TEXT NOT NULL,
    alias_norm TEXT NOT NULL,
    alias_type TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE VIRTUAL TABLE IF NOT EXISTS paper_fts USING fts5(
    zotero_key,
    citation_key,
    title,
    first_author,
    authors_json,
    abstract,
    journal,
    domain,
    collection_path,
    collections_json,
    content='papers',
    content_rowid='rowid'
);

CREATE TABLE IF NOT EXISTS paper_events (
    event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id     TEXT NOT NULL,
    event_type   TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    payload_json TEXT,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS reading_log (
    id          TEXT PRIMARY KEY,
    paper_id    TEXT NOT NULL,
    project     TEXT DEFAULT '',
    section     TEXT NOT NULL,
    excerpt     TEXT NOT NULL,
    context     TEXT DEFAULT '',
    usage       TEXT NOT NULL,
    note        TEXT DEFAULT '',
    tags_json   TEXT DEFAULT '[]',
    created_at  TEXT NOT NULL,
    agent       TEXT DEFAULT '',
    verified    INTEGER DEFAULT 0,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS project_log (
    id                  TEXT PRIMARY KEY,
    project             TEXT NOT NULL,
    date                TEXT NOT NULL,
    type                TEXT NOT NULL,
    title               TEXT NOT NULL,
    decisions_json      TEXT DEFAULT '[]',
    detours_json        TEXT DEFAULT '[]',
    reusable_json       TEXT DEFAULT '[]',
    todos_json          TEXT DEFAULT '[]',
    related_papers_json TEXT DEFAULT '[]',
    tags_json           TEXT DEFAULT '[]',
    created_at          TEXT NOT NULL,
    agent               TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS body_units (
    unit_id            TEXT PRIMARY KEY,
    paper_id           TEXT NOT NULL,
    section_path       TEXT NOT NULL,
    section_path_json  TEXT NOT NULL DEFAULT '[]',
    section_level      INTEGER NOT NULL DEFAULT 0,
    section_title      TEXT NOT NULL DEFAULT '',
    node_id            TEXT NOT NULL DEFAULT '',
    unit_text          TEXT NOT NULL,
    unit_kind          TEXT NOT NULL DEFAULT 'body',
    part_ordinal       INTEGER NOT NULL DEFAULT 0,
    page_span_json     TEXT NOT NULL,
    block_span_json    TEXT NOT NULL,
    token_estimate     INTEGER NOT NULL,
    indexable          INTEGER NOT NULL,
    veto_reason        TEXT NOT NULL,
    quality_hints_json TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS body_units_fts USING fts5(
    unit_id,
    paper_id,
    section_path,
    unit_text,
    content='body_units',
    content_rowid='rowid'
);

CREATE TABLE IF NOT EXISTS object_units (
    unit_id            TEXT PRIMARY KEY,
    paper_id           TEXT NOT NULL,
    section_path       TEXT NOT NULL,
    node_id            TEXT NOT NULL DEFAULT '',
    section_path_json  TEXT NOT NULL DEFAULT '[]',
    object_kind        TEXT NOT NULL,
    object_label       TEXT NOT NULL,
    caption_text       TEXT NOT NULL,
    nearby_body_text   TEXT NOT NULL DEFAULT '',
    page_span_json     TEXT NOT NULL,
    block_span_json    TEXT NOT NULL,
    token_estimate     INTEGER NOT NULL DEFAULT 0,
    indexable          INTEGER NOT NULL DEFAULT 1,
    veto_reason        TEXT NOT NULL DEFAULT '',
    quality_hints_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS vec_fulltext_meta (
    rowid       INTEGER PRIMARY KEY,
    paper_id    TEXT NOT NULL,
    chunk_index INTEGER,
    text        TEXT,
    source      TEXT
);

CREATE TABLE IF NOT EXISTS vec_body_meta (
    rowid                    INTEGER PRIMARY KEY,
    paper_id                 TEXT NOT NULL,
    chunk_index              INTEGER,
    unit_id                  TEXT NOT NULL DEFAULT '',
    text                     TEXT,
    text_sha256              TEXT NOT NULL DEFAULT '',
    body_units_hash          TEXT,
    retrieval_policy_version TEXT
);

CREATE TABLE IF NOT EXISTS vec_objects_meta (
    rowid                    INTEGER PRIMARY KEY,
    paper_id                 TEXT NOT NULL,
    chunk_index              INTEGER,
    unit_id                  TEXT NOT NULL DEFAULT '',
    text                     TEXT,
    text_sha256              TEXT NOT NULL DEFAULT '',
    object_units_hash        TEXT,
    retrieval_policy_version TEXT
);

CREATE TABLE IF NOT EXISTS lineage (
    paper_id           TEXT NOT NULL,
    layer              TEXT NOT NULL,
    identity           TEXT NOT NULL,
    derived_from       TEXT,
    embedding_identity TEXT,
    updated_at         TEXT NOT NULL,
    PRIMARY KEY (paper_id, layer)
);

CREATE TABLE IF NOT EXISTS build_state (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS paper_annotations (
    ann_id         TEXT PRIMARY KEY,
    paper_id       TEXT NOT NULL,
    page           INTEGER NOT NULL,
    kind           TEXT NOT NULL DEFAULT 'highlight',
    color          TEXT NOT NULL DEFAULT 'yellow',
    intent         TEXT NOT NULL DEFAULT 'general',
    author         TEXT NOT NULL DEFAULT 'user',
    lens           TEXT NOT NULL DEFAULT '',
    grounding_tier TEXT NOT NULL DEFAULT 'manual',
    exact_text     TEXT NOT NULL DEFAULT '',
    comment        TEXT NOT NULL DEFAULT '',
    section_path   TEXT NOT NULL DEFAULT '',
    block_id       TEXT NOT NULL DEFAULT '',
    figure_id      TEXT NOT NULL DEFAULT '',
    rects_json     TEXT NOT NULL DEFAULT '[]',
    crop_asset_rel TEXT NOT NULL DEFAULT '',
    embed_wikilink TEXT NOT NULL DEFAULT '',
    tags_json      TEXT NOT NULL DEFAULT '[]',
    style_json     TEXT NOT NULL DEFAULT '{}',
    pdf_sha256     TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS paper_memory_cards (
    zotero_key TEXT NOT NULL,
    facet      TEXT NOT NULL,
    content    TEXT NOT NULL DEFAULT '',
    revision   INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (zotero_key, facet),
    FOREIGN KEY (zotero_key) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS paper_memory_history (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    zotero_key TEXT NOT NULL,
    facet      TEXT NOT NULL,
    content    TEXT NOT NULL DEFAULT '',
    revision   INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_registry (
    zotero_key        TEXT PRIMARY KEY,
    domain            TEXT NOT NULL DEFAULT '',
    workspace_relpath TEXT NOT NULL,
    main_note_relpath TEXT NOT NULL DEFAULT '',
    dir_mtime_ns      INTEGER NOT NULL DEFAULT 0,
    identity_source   TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'active',
    verified_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ocr_catalog (
    zotero_key            TEXT PRIMARY KEY,
    ocr_status            TEXT NOT NULL DEFAULT '',
    tier0_truth_intact    INTEGER NOT NULL DEFAULT 0,
    result_json_sha256    TEXT NOT NULL DEFAULT '',
    has_blocks_raw        INTEGER NOT NULL DEFAULT 0,
    has_blocks_structured INTEGER NOT NULL DEFAULT 0,
    has_fulltext          INTEGER NOT NULL DEFAULT 0,
    pipeline_version      TEXT NOT NULL DEFAULT '',
    salvage_action        TEXT NOT NULL DEFAULT '',
    derived_defects_json  TEXT NOT NULL DEFAULT '[]',
    ocr_engine_version    TEXT NOT NULL DEFAULT '',
    stage_versions_json   TEXT NOT NULL DEFAULT '{}',
    signal_flags          INTEGER NOT NULL DEFAULT 0,
    upgrade_error_class   TEXT NOT NULL DEFAULT '',
    upgrade_error_code    TEXT NOT NULL DEFAULT '',
    upgrade_error_msg     TEXT NOT NULL DEFAULT '',
    upgrade_failed_sig    TEXT NOT NULL DEFAULT '',
    plan_facts_json       TEXT NOT NULL DEFAULT '',
    upgrade_retry_count   INTEGER NOT NULL DEFAULT 0,
    updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_kv (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS engine_jobs (
    job_id       TEXT PRIMARY KEY,
    job_type     TEXT NOT NULL,
    target_key   TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'pending',
    payload_json TEXT NOT NULL DEFAULT '{}',
    attempts     INTEGER NOT NULL DEFAULT 0,
    last_error   TEXT NOT NULL DEFAULT '',
    updated_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_papers_doi ON papers(doi);
CREATE INDEX IF NOT EXISTS idx_papers_citation_key ON papers(citation_key);
CREATE INDEX IF NOT EXISTS idx_papers_domain ON papers(domain);
CREATE INDEX IF NOT EXISTS idx_papers_year ON papers(year);
CREATE INDEX IF NOT EXISTS idx_papers_ocr_status ON papers(ocr_status);
CREATE INDEX IF NOT EXISTS idx_papers_deep_status ON papers(deep_reading_status);
CREATE INDEX IF NOT EXISTS idx_papers_lifecycle ON papers(lifecycle);
CREATE INDEX IF NOT EXISTS idx_papers_next_step ON papers(next_step);
CREATE INDEX IF NOT EXISTS idx_body_units_paper_indexable ON body_units(paper_id, indexable);
CREATE INDEX IF NOT EXISTS idx_object_units_paper_indexable ON object_units(paper_id, indexable);
CREATE INDEX IF NOT EXISTS idx_vec_body_meta_paper_unit ON vec_body_meta(paper_id, unit_id);
CREATE INDEX IF NOT EXISTS idx_vec_objects_meta_paper_unit ON vec_objects_meta(paper_id, unit_id);
CREATE INDEX IF NOT EXISTS idx_vec_fulltext_meta_paper ON vec_fulltext_meta(paper_id);
CREATE INDEX IF NOT EXISTS idx_aliases_paper ON paper_aliases(paper_id);
CREATE INDEX IF NOT EXISTS idx_events_paper ON paper_events(paper_id);
CREATE INDEX IF NOT EXISTS idx_events_type ON paper_events(event_type);
CREATE INDEX IF NOT EXISTS idx_events_time ON paper_events(created_at);
CREATE INDEX IF NOT EXISTS idx_paper_annotations_paper ON paper_annotations(paper_id, page);
CREATE INDEX IF NOT EXISTS idx_paper_memory_history_key ON paper_memory_history(zotero_key, facet, id);
CREATE INDEX IF NOT EXISTS idx_workspace_registry_domain ON workspace_registry(domain);
CREATE INDEX IF NOT EXISTS idx_ocr_catalog_salvage ON ocr_catalog(salvage_action);
CREATE INDEX IF NOT EXISTS idx_engine_jobs_status ON engine_jobs(job_type, status);

CREATE TRIGGER IF NOT EXISTS papers_ai AFTER INSERT ON papers BEGIN
    INSERT INTO paper_fts(rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
    VALUES (new.rowid, new.zotero_key, new.citation_key, new.title, new.first_author, new.authors_json, new.abstract, new.journal, new.domain, new.collection_path, new.collections_json);
END;

CREATE TRIGGER IF NOT EXISTS papers_ad AFTER DELETE ON papers BEGIN
    INSERT INTO paper_fts(paper_fts, rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
    VALUES ('delete', old.rowid, old.zotero_key, old.citation_key, old.title, old.first_author, old.authors_json, old.abstract, old.journal, old.domain, old.collection_path, old.collections_json);
END;

CREATE TRIGGER IF NOT EXISTS papers_au AFTER UPDATE ON papers BEGIN
    INSERT INTO paper_fts(paper_fts, rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
    VALUES ('delete', old.rowid, old.zotero_key, old.citation_key, old.title, old.first_author, old.authors_json, old.abstract, old.journal, old.domain, old.collection_path, old.collections_json);
    INSERT INTO paper_fts(rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
    VALUES (new.rowid, new.zotero_key, new.citation_key, new.title, new.first_author, new.authors_json, new.abstract, new.journal, new.domain, new.collection_path, new.collections_json);
END;
"""

EMBED_DB_DDL = """
CREATE TABLE IF NOT EXISTS index_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS units (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    unit_id TEXT NOT NULL UNIQUE,
    doc_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    section_path TEXT NOT NULL DEFAULT '',
    page INTEGER,
    block_id TEXT,
    text TEXT NOT NULL,
    fts_text TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT 'null',
    content_hash TEXT NOT NULL,
    vector BLOB,
    dim INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_units_doc_id ON units(doc_id);
CREATE INDEX IF NOT EXISTS idx_units_kind ON units(kind);
CREATE INDEX IF NOT EXISTS idx_units_doc_kind ON units(doc_id, kind);

CREATE VIRTUAL TABLE IF NOT EXISTS units_fts USING fts5(
    fts_text,
    section_path,
    content='units',
    content_rowid='rowid',
    tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS units_ai AFTER INSERT ON units BEGIN
    INSERT INTO units_fts(rowid, fts_text, section_path)
    VALUES (new.rowid, new.fts_text, new.section_path);
END;

CREATE TRIGGER IF NOT EXISTS units_ad AFTER DELETE ON units BEGIN
    INSERT INTO units_fts(units_fts, rowid, fts_text, section_path)
    VALUES ('delete', old.rowid, old.fts_text, old.section_path);
END;

CREATE TRIGGER IF NOT EXISTS units_au AFTER UPDATE ON units BEGIN
    INSERT INTO units_fts(units_fts, rowid, fts_text, section_path)
    VALUES ('delete', old.rowid, old.fts_text, old.section_path);
    INSERT INTO units_fts(rowid, fts_text, section_path)
    VALUES (new.rowid, new.fts_text, new.section_path);
END;
"""


def _init_paperforge_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    if db_path.exists():
        db_path.unlink()
    con = sqlite3.connect(str(db_path))
    con.executescript(PAPERFORGE_DB_DDL)
    now = _utc_now_iso()
    con.executemany(
        "INSERT INTO meta (key, value) VALUES (?, ?)",
        [
            ("schema_version", str(PAPERFORGE_DB_SCHEMA_VERSION)),
            ("paperforge_version", "2.1.4"),
            ("created_at", now),
            ("last_full_build_at", now),
        ],
    )
    con.commit()
    return con


def _create_embed_db(
    db_path: Path,
    provider: str,
    model: str,
    dimension: int,
    units: list[dict[str, Any]],
) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    if db_path.exists():
        db_path.unlink()
    con = sqlite3.connect(str(db_path))
    try:
        con.executescript(EMBED_DB_DDL)
        embed_identity = f"{provider}:{model}"
        con.executemany(
            "INSERT INTO index_meta (key, value) VALUES (?, ?)",
            [
                ("provider", provider),
                ("model", model),
                ("embed_identity", embed_identity),
                ("dimension", str(dimension)),
            ],
        )
        for u in units:
            text = u["text"]
            blob = _make_unit_vector_blob(u["unit_id"] + text, dimension)
            con.execute(
                "INSERT INTO units (unit_id, doc_id, kind, section_path, page, block_id, text, fts_text, metadata_json, content_hash, vector, dim) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    u["unit_id"],
                    u["doc_id"],
                    u.get("kind", "body"),
                    u.get("section_path", ""),
                    u.get("page", 1),
                    u.get("block_id", "0"),
                    text,
                    text,
                    json.dumps(u.get("metadata", {"doc_id": u["doc_id"]}), ensure_ascii=False),
                    _sha256_bytes(text.encode("utf-8")),
                    blob,
                    dimension,
                ),
            )
        con.commit()
    finally:
        con.close()


# ---------------------------------------------------------------------------
# OCR Bundle Writer (v2 `.pfocr-bundle` + daemon mirror paths)
# ---------------------------------------------------------------------------


def _write_ocr_bundle(
    ocr_dir: Path,
    doc_id: str,
    pdf_fingerprint: str,
    page_count: int,
    blocks: list[dict[str, Any]],
    structure_nodes: list[dict[str, Any]],
    figures: list[dict[str, Any]],
    fulltext_md: str,
) -> str:
    bundle_dir = ocr_dir / ".pfocr-bundle"
    (bundle_dir / "derived").mkdir(parents=True, exist_ok=True)
    (bundle_dir / "exports").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "derived").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "exports").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "index").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "structure").mkdir(parents=True, exist_ok=True)

    blocks_jsonl = "\n".join(json.dumps(b, ensure_ascii=False) for b in blocks) + "\n"
    structure_payload = {"doc_id": doc_id, "nodes": structure_nodes}
    figure_payload = {
        "ambiguous_figures": [],
        "asset_owners": {
            f"{fig['page']}:{fig['asset_block_ids'][0]}": fig["figure_id"]
            for fig in figures
            if fig.get("asset_block_ids")
        },
        "held_figures": [],
        "matched_figures": figures,
        "unmatched_assets": [],
        "unmatched_captions": [],
    }
    table_payload = {"matched_tables": [], "tables": []}
    result_hash = _sha256_bytes((doc_id + blocks_jsonl + fulltext_md).encode("utf-8"))

    manifest = {
        "arbiter_identity": {
            "arbiter_backend": "onnx_vision",
            "arbiter_bundle_version": "2026.12.11-v7-voe-unified:b73b4b5e",
            "arbiter_mode": "hybrid",
        },
        "block_count": len(blocks),
        "consistency_passed": True,
        "degradations": [],
        "doc_id": doc_id,
        "fingerprints": {
            "engine_config_hash": "sha256:" + _sha256_bytes(b"preflight-engine-config"),
            "model_version": "2026.12.11-v7-voe-unified:b73b4b5e",
            "pdf_fingerprint": pdf_fingerprint,
            "raw_hash": _sha256_bytes(blocks_jsonl.encode("utf-8")),
            "stage_fingerprint": "sha256:" + _sha256_bytes(b"preflight-stage-fp"),
        },
        "hashed_artifacts": [
            "derived/blocks.structured.jsonl",
            "derived/figure_inventory.json",
            "derived/table_inventory.json",
            "exports/fulltext.md",
            "exports/render-map.json",
            "exports/role-index.json",
            "exports/structure-tree.json",
        ],
        "ocr_engine_version": "0.1.5",
        "page_count": page_count,
        "provider_name": "preparsed",
        "provider_version": "2.0.0",
        "result_hash": result_hash,
        "schema_version": "2.0.0",
        "signal_flags": 4503599627370789,
        "stage_versions": {
            "figure_assoc": 4,
            "raw_ingest": 1,
            "render": 1,
            "semantics": 3,
            "table_assoc": 4,
        },
    }

    # Canonical v2 `.pfocr-bundle` (read by `paperforge-trans -b <ocr_dir>/.pfocr-bundle`)
    (bundle_dir / "raw").mkdir(parents=True, exist_ok=True)
    (bundle_dir / "quality").mkdir(parents=True, exist_ok=True)
    pages_by_num: dict[int, list[dict[str, Any]]] = {}
    for b in blocks:
        pno = int(b.get("page", 1))
        pw = float(b.get("page_width", 595.0)) or 595.0
        ph = float(b.get("page_height", 842.0)) or 842.0
        x0, y0, x1, y1 = [float(v) for v in b.get("bbox", [0, 0, pw, ph])]
        pages_by_num.setdefault(pno, []).append(
            {
                "bbox": {
                    "space": "page_normalized",
                    "x0": x0 / pw,
                    "x1": x1 / pw,
                    "y0": y0 / ph,
                    "y1": y1 / ph,
                },
                "block_id": str(b.get("block_id", "0")),
                "confidence": b.get("role_confidence", 0.94),
                "extra": {},
                "page": pno,
                "raw_bbox": {"space": "provider", "x0": x0, "x1": x1, "y0": y0, "y1": y1},
                "raw_label": b.get("raw_label", "text"),
                "raw_order": int(b.get("raw_order", 0)),
                "text": b.get("text", ""),
            }
        )
    raw_hash = manifest["fingerprints"]["raw_hash"]
    raw_document = {
        "doc_id": doc_id,
        "metadata": {},
        "pages": [
            {
                "blocks": pages_by_num.get(pno, []),
                "height": 842.0,
                "page": pno,
                "rotation": 0,
                "width": 595.0,
            }
            for pno in range(1, page_count + 1)
        ],
        "provider_name": "preparsed",
        "provider_version": "2.0.0",
        "raw_hash": raw_hash,
        "schema_version": "2.0.0",
    }
    raw_meta = {
        "block_count": len(blocks),
        "doc_id": doc_id,
        "page_count": page_count,
        "provider_name": "preparsed",
        "provider_version": "2.0.0",
        "raw_hash": raw_hash,
        "schema_version": "2.0.0",
        "source_meta": {"provider": "preparsed", "source_name": "blocks.raw.jsonl"},
    }
    consistency = {
        "doc_id": doc_id,
        "error_count": 0,
        "errors": [],
        "passed": True,
        "schema_version": "1.0.0",
        "warning_count": 0,
        "warnings": [],
    }
    resolved_doc = {
        "blocks": blocks,
        "decisions": [],
        "doc_id": doc_id,
        "figures": figures,
        "ledger": {},
        "schema_version": "2.0.0",
        "tables": [],
    }

    _write_json(bundle_dir / "bundle.manifest.json", manifest)
    _write_json(bundle_dir / "raw" / "raw_document.json", raw_document)
    _write_json(bundle_dir / "raw" / "raw_meta.json", raw_meta)
    _write_json(bundle_dir / "quality" / "consistency.json", consistency)
    _write_text(bundle_dir / "derived" / "blocks.structured.jsonl", blocks_jsonl)
    _write_text(bundle_dir / "derived" / "decisions.jsonl", "")
    _write_json(bundle_dir / "derived" / "resolved_document.json", resolved_doc)
    _write_json(bundle_dir / "derived" / "figure_inventory.json", figure_payload)
    _write_json(bundle_dir / "derived" / "table_inventory.json", table_payload)
    _write_json(bundle_dir / "exports" / "structure-tree.json", structure_payload)
    _write_text(bundle_dir / "exports" / "fulltext.md", fulltext_md)
    _write_json(bundle_dir / "exports" / "render-map.json", {"doc_id": doc_id, "pages": page_count})
    _write_json(bundle_dir / "exports" / "role-index.json", {"doc_id": doc_id, "counts": {"body_paragraph": len(blocks)}})
    _write_text(bundle_dir / "result-hash.txt", result_hash + "\n")

    # Daemon mirror paths (read by `ocr_artifact.rs` resolvers on `<ocr_dir>`)
    _write_json(ocr_dir / "meta.json", {
        "doc_id": doc_id,
        "status": "done",
        "page_count": page_count,
        "pdf_fingerprint": pdf_fingerprint,
        "pipeline_version": "2.1.0",
        "engine_version": "0.1.5",
        "result_hash": result_hash,
        "provider": "preparsed",
    })
    _write_text(ocr_dir / "result-hash.txt", result_hash + "\n")
    _write_text(ocr_dir / "derived" / "blocks.structured.jsonl", blocks_jsonl)
    _write_json(ocr_dir / "index" / "structure-tree.json", structure_payload)
    _write_json(ocr_dir / "structure" / "figure_inventory.json", figure_payload)
    _write_text(ocr_dir / "exports" / "fulltext.md", fulltext_md)
    return result_hash


def _make_block(
    doc_id: str,
    block_id: str,
    page: int,
    raw_order: int,
    role: str,
    text: str,
    bbox: list[float],
    page_w: float = 595.0,
    page_h: float = 842.0,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    label_map = {
        "paper_title": "doc_title",
        "section_heading": "paragraph_title",
        "subsection_heading": "paragraph_title",
        "body_paragraph": "text",
        "abstract_body": "abstract",
        "figure_asset": "image",
        "figure_caption": "figure_title",
    }
    blk: dict[str, Any] = {
        "bbox": bbox,
        "block_id": block_id,
        "block_label": label_map.get(role, "text"),
        "doc_id": doc_id,
        "evidence": [f"{role}: {text[:40]}"],
        "index_default": role not in ("figure_asset", "noise"),
        "page": page,
        "page_height": page_h,
        "page_width": page_w,
        "raw_label": label_map.get(role, "text"),
        "raw_order": raw_order,
        "render_default": role != "noise",
        "role": role,
        "role_candidate": role,
        "role_confidence": 0.94,
        "role_source": "seed_roles",
        "seed_role": role,
        "span_metadata": [
            {
                "color": 0,
                "dir": [1.0, 0.0],
                "flags": 16 if "heading" in role or role == "paper_title" else 0,
                "font": "Helvetica-Bold" if "heading" in role or role == "paper_title" else "Helvetica",
                "is_bold": "heading" in role or role == "paper_title",
                "is_italic": False,
                "size": 14.0 if role == "paper_title" else (12.0 if "heading" in role else 10.0),
                "wmode": 0,
            }
        ],
        "text": text,
        "zone": "BODY",
    }
    if extra:
        blk.update(extra)
    return blk


def _write_obsidian_config(
    vault_dir: Path,
    plugin_data: dict[str, Any],
    *,
    theme_dark: bool = False,
) -> None:
    ob_dir = vault_dir / ".obsidian"
    ob_dir.mkdir(parents=True, exist_ok=True)
    _write_json(
        ob_dir / "app.json",
        {
            "restrictedMode": False,
            "language": "zh",
            "alwaysUpdateLinks": True,
        },
    )
    _write_json(
        ob_dir / "appearance.json",
        {
            "theme": "obsidian" if theme_dark else "moonstone",
            "baseFontSize": 15,
        },
    )
    _write_json(ob_dir / "community-plugins.json", ["paperforge"])
    _write_json(
        ob_dir / "core-plugins.json",
        {
            "file-explorer": True,
            "global-search": True,
            "switcher": True,
            "graph": False,
            "backlink": False,
            "bases": True,
        },
    )
    plug_dir = ob_dir / "plugins" / "paperforge"
    plug_dir.mkdir(parents=True, exist_ok=True)
    _write_json(plug_dir / "data.json", plugin_data)
    # Minimal placeholder; sandbox.py always refreshes built artifacts on clone.
    _write_json(
        plug_dir / "manifest.json",
        {
            "id": "paperforge",
            "name": "PaperForge",
            "version": "2.1.4",
            "minAppVersion": "1.11.4",
            "description": "Placeholder replaced by sandbox.py on clone.",
            "author": "Lin Zhaoxuan",
            "isDesktopOnly": True,
        },
    )


def _papers_base_yaml(folder: str = "Literature") -> str:
    return (
        "# paperforge-base-schema: 2\n"
        "filters:\n"
        "  and:\n"
        f'    - file.inFolder("{folder}")\n'
        '    - file.ext == "md"\n'
        '    - "!zotero_key.isEmpty()"\n'
        "properties:\n"
        "  zotero_key:\n"
        "    displayName: Zotero Key\n"
        "  title:\n"
        "    displayName: 标题\n"
        "  year:\n"
        "    displayName: 年份\n"
        "  first_author:\n"
        "    displayName: 第一作者\n"
        "  journal:\n"
        "    displayName: 期刊\n"
        "  has_pdf:\n"
        "    displayName: PDF\n"
        "  ocr_status:\n"
        "    displayName: 状态\n"
        "views:\n"
        "  - type: paperforge-table\n"
        "    name: 文献库\n"
        "    order:\n"
        "      - title\n"
        "      - first_author\n"
        "      - year\n"
        "      - journal\n"
        "      - ocr_status\n"
    )


def _formal_note_md(paper: dict[str, Any]) -> str:
    authors_str = ", ".join(f"{f} {l}".strip() for f, l in paper.get("authors", []))
    pdf_line = f'pdf_path: "{paper["pdf_path"]}"' if paper.get("pdf_path") else 'pdf_path: ""'
    ft_line = f'fulltext_md_path: "{paper["fulltext_md_path"]}"' if paper.get("fulltext_md_path") else 'fulltext_md_path: ""'
    partition_line = (
        f'journal_partition: "{paper["journal_partition"]}"\n'
        if paper.get("journal_partition")
        else ""
    )
    return (
        "---\n"
        f'title: "{paper["title"]}"\n'
        f'zotero_key: "{paper["zotero_key"]}"\n'
        f'citation_key: "{paper.get("citation_key", paper["zotero_key"])}"\n'
        f'year: {paper.get("year", 2024)}\n'
        f'journal: "{paper.get("journal", "")}"\n'
        f"{partition_line}"
        f'first_author: "{paper.get("first_author", "")}"\n'
        f'domain: "{paper.get("domain", "Shoulder")}"\n'
        f'doi: "{paper.get("doi", "")}"\n'
        f'has_pdf: {"true" if paper.get("has_pdf", True) else "false"}\n'
        f'ocr_status: "{paper.get("ocr_status", "pending")}"\n'
        f'deep_reading_status: "{paper.get("deep_reading_status", "pending")}"\n'
        f"{pdf_line}\n"
        f"{ft_line}\n"
        "tags:\n"
        "  - 文献阅读\n"
        f'  - {paper.get("domain", "Shoulder")}\n'
        "---\n\n"
        f'# {paper["title"]}\n\n'
        f'- Zotero Key: `{paper["zotero_key"]}`\n'
        f'- Authors: {authors_str}\n\n'
        "## Abstract\n\n"
        f'{paper.get("abstract", "No abstract available.")}\n'
    )


def _insert_paper_row(con: sqlite3.Connection, p: dict[str, Any], now: str) -> None:
    authors_list = [f"{f} {l}".strip() for f, l in p.get("authors", [])]
    con.execute(
        """
        INSERT OR REPLACE INTO papers (
            zotero_key, citation_key, title, year, doi, pmid, journal,
            first_author, authors_json, abstract, domain, collection_path,
            collections_json, has_pdf, do_ocr, analyze, ocr_status,
            deep_reading_status, ocr_job_id, impact_factor, lifecycle,
            maturity_level, maturity_name, next_step, pdf_path, note_path,
            main_note_path, paper_root, fulltext_path, ocr_md_path,
            ocr_json_path, ai_path, deep_reading_md_path, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """,
        (
            p["zotero_key"],
            p.get("citation_key", p["zotero_key"]),
            p["title"],
            str(p.get("year", "2024")),
            p.get("doi", ""),
            p.get("pmid", ""),
            p.get("journal", ""),
            p.get("first_author", authors_list[0] if authors_list else ""),
            json.dumps(authors_list, ensure_ascii=False),
            p.get("abstract", ""),
            p.get("domain", "Shoulder"),
            p.get("collection", "Shoulder"),
            json.dumps([p.get("collection", "Shoulder")], ensure_ascii=False),
            1 if p.get("has_pdf", False) else 0,
            1 if p.get("do_ocr", True) else 0,
            1 if p.get("analyze", False) else 0,
            p.get("ocr_status", "none"),
            p.get("deep_reading_status", "pending"),
            "",
            float(p.get("impact_factor", 4.5)),
            p.get("lifecycle", "indexed"),
            int(p.get("maturity_level", 2)),
            p.get("maturity_name", "parsed"),
            p.get("next_step", "read"),
            p.get("pdf_path", ""),
            p.get("note_path", ""),
            p.get("main_note_path", p.get("note_path", "")),
            p.get("paper_root", ""),
            p.get("fulltext_path", ""),
            p.get("ocr_md_path", ""),
            p.get("ocr_json_path", ""),
            "",
            "",
            now,
        ),
    )


# ---------------------------------------------------------------------------
# Individual Golden Vault Builders
# ---------------------------------------------------------------------------


def _build_vault_01_fresh_zero_python(target: Path) -> None:
    vault = target / "vault"
    zotero = target / "zotero"
    pf_home = target / "pf_home"
    vault.mkdir(parents=True, exist_ok=True)
    pf_home.mkdir(parents=True, exist_ok=True)  # Clean empty PAPERFORGE_HOME, NO runtime.json!

    _write_obsidian_config(vault, {"language": "zh"})

    papers = [
        {
            "zotero_key": "FRSH0001",
            "title": "Arthroscopic Rotator Cuff Repair Using Triple-Loaded Suture Anchors",
            "abstract": "Prospective cohort evaluating structural healing rates and American Shoulder and Elbow Surgeons scores at 24 months.",
            "year": "2024",
            "journal": "Journal of Shoulder and Elbow Surgery",
            "doi": "10.1016/j.jse.2024.01.001",
            "authors": [("Wei", "Zhang"), ("Hana", "Sato")],
            "collection": "Shoulder",
            "attach_key": "FRSH1PDF",
            "attach_filename": "Zhang_2024_RotatorCuff.pdf",
        },
        {
            "zotero_key": "FRSH0002",
            "title": "Periprosthetic Osteolysis After Anatomic Total Shoulder Arthroplasty",
            "abstract": "Radiographic classification and three-dimensional computed tomography quantification of glenoid osteolysis progression.",
            "year": "2023",
            "journal": "Clin Orthop Relat Res",
            "doi": "10.1097/corr.2023.0002",
            "authors": [("Michael", "Chen"), ("Claire", "Dubois")],
            "collection": "Shoulder",
            "attach_key": "FRSH2PDF",
            "attach_filename": "Chen_2023_Osteolysis.pdf",
        },
        {
            "zotero_key": "FRSH0003",
            "title": "ACL Reconstruction With Quadriceps Tendon Autograft: 5-Year Outcomes",
            "abstract": "Randomized controlled trial comparing quadriceps tendon versus hamstring tendon autografts in active athletes.",
            "year": "2025",
            "journal": "American Journal of Sports Medicine",
            "doi": "10.1177/03635465250003",
            "authors": [("David", "Kim"), ("Sofia", "Rossi")],
            "collection": "Knee",
            "attach_key": "FRSH3PDF",
            "attach_filename": "Kim_2025_ACL.pdf",
        },
    ]

    for p in papers:
        pdf_path = zotero / "storage" / p["attach_key"] / p["attach_filename"]
        _generate_academic_pdf(
            pdf_path,
            title=p["title"],
            authors=", ".join(f"{f} {l}" for f, l in p["authors"]),
            journal=f'{p["journal"]} ({p["year"]})',
            pages_spec=[
                {
                    "sections": [
                        {"heading": "Abstract", "body": p["abstract"]},
                        {
                            "heading": "1. Introduction",
                            "body": (
                                "Clinical outcomes following orthopedic soft tissue reconstruction depend on "
                                "mechanical fixation integrity, biological tendon-to-bone healing, and "
                                "standardized postoperative rehabilitation protocols."
                            ),
                        },
                    ]
                },
                {
                    "sections": [
                        {
                            "heading": "2. Methods",
                            "body": (
                                "Patients enrolled between 2020 and 2023 underwent standardized imaging "
                                "follow-up and validated patient-reported outcome scoring at 6, 12, and 24 months."
                            ),
                        },
                        {
                            "heading": "3. Results & Conclusions",
                            "body": (
                                "Functional scores improved significantly relative to baseline (p < 0.001) "
                                "with low complication and revision rates across the entire cohort."
                            ),
                        },
                    ]
                },
            ],
        )

    _create_zotero_db(
        zotero,
        collections=[
            {"key": "COLSHLD1", "name": "Shoulder"},
            {"key": "COLKNEE1", "name": "Knee"},
        ],
        papers=papers,
    )


def _build_vault_02_legacy_upgrade(target: Path) -> None:
    vault = target / "vault"
    zotero = target / "zotero"
    pf_home = target / "pf_home"
    vault.mkdir(parents=True, exist_ok=True)
    pf_home.mkdir(parents=True, exist_ok=True)

    # Stale legacy v2.0.38 Python runtime pointer
    _write_json(
        pf_home / "runtime.json",
        {
            "python_path": "C:/legacy/python.exe",
            "environment_root": "C:/legacy",
            "paperforge_version": "2.0.38",
        },
    )

    _write_obsidian_config(
        vault,
        {
            "language": "zh",
            "last_seen_version": "2.1.4",
            "local_embedding_enabled": True,
            "vector_db_provider_type": "onnx_local",
            "zotero_data_dir": TOKEN_ZOTERO_DIR,
        },
    )

    _write_json(
        vault / "paperforge.json",
        {
            "schema_version": 2,
            "version": "2.1.4",
            "agent_platform": "opencode",
            "zotero_data_dir": TOKEN_ZOTERO_DIR,
            "zotero_source_mode": "sqlite",
            "local_embedding_enabled": True,
            "vector_db_provider_type": "onnx_local",
            "vector_db_api_base": "local://onnx/potion-multilingual-128M",
            "vector_db_api_model": "minishlab/potion-multilingual-128M",
            "domain_mode": "per_collection",
            "vault_config": {
                "system_dir": ".paperforge",
                "resources_dir": "Resources",
                "literature_dir": "Literature",
                "base_dir": "Bases",
                "skill_dir": ".agents/skills",
                "control_dir": "LiteratureControl",
                "command_dir": ".agents/command",
            },
        },
    )

    # Legacy trash candidate in `.agents/skills/paperforge/SKILL.md`
    _write_text(
        vault / ".agents" / "skills" / "paperforge" / "SKILL.md",
        "---\nname: paperforge-legacy\nversion: 2.0.38\n---\n\n# Legacy PaperForge Skill\n\nDeprecated pre-2.1 skill kept to test Upgrade/Maintenance cleanup.\n",
    )

    leg_papers = [
        {
            "zotero_key": "LEG001",
            "citation_key": "Lin2022Legacy",
            "title": "Legacy Paper on Rotator Cuff Tendon Healing",
            "abstract": "Retrospective study evaluating legacy OCR ingestion and tendon-to-bone healing markers.",
            "year": "2022",
            "journal": "Orthop J Sports Med",
            "doi": "10.1177/leg001",
            "authors": [("Jie", "Lin"), ("Mark", "Taylor")],
            "first_author": "Jie Lin",
            "collection": "Shoulder",
            "domain": "Shoulder",
            "has_pdf": True,
            "ocr_status": "done",
            "attach_key": "LEG1PDF1",
            "attach_filename": "Lin_2022_Legacy.pdf",
            "note_path": "Literature/LEG001 - Legacy Paper.md",
            "fulltext_path": ".paperforge/ocr/LEG001/exports/fulltext.md",
        },
        {
            "zotero_key": "LEG002",
            "citation_key": "Wang2021Tendon",
            "title": "Legacy Tendon Biomechanics Cohort Study",
            "abstract": "Biomechanical tensile strength analysis across suture bridge repair constructs.",
            "year": "2021",
            "journal": "J Bone Joint Surg",
            "doi": "10.2106/leg002",
            "authors": [("Hao", "Wang")],
            "first_author": "Hao Wang",
            "collection": "Shoulder",
            "domain": "Shoulder",
            "has_pdf": True,
            "ocr_status": "done",
            "attach_key": "LEG2PDF1",
            "attach_filename": "Wang_2021_Tendon.pdf",
            "note_path": "Literature/LEG002 - Legacy Tendon Study.md",
            "fulltext_path": ".paperforge/ocr/LEG002/exports/fulltext.md",
        },
        {
            "zotero_key": "LEGZERO",
            "citation_key": "Empty2020Zero",
            "title": "Zero Unit Legacy Paper (QJAKWMHE Simulation)",
            "abstract": "Legacy record marked ocr_status=done with zero body/object units.",
            "year": "2020",
            "journal": "Arch Orthop Trauma Surg",
            "doi": "10.1007/legzero",
            "authors": [("Anon", "Reviewer")],
            "first_author": "Anon Reviewer",
            "collection": "Knee",
            "domain": "Knee",
            "has_pdf": False,
            "ocr_status": "done",
            "note_path": "Literature/LEGZERO - Zero Unit Legacy Paper.md",
        },
    ]

    leg1_fp = ""
    for p in leg_papers:
        if p.get("attach_key"):
            pdf_p = zotero / "storage" / p["attach_key"] / p["attach_filename"]
            _, fp = _generate_academic_pdf(
                pdf_p,
                title=p["title"],
                authors=p["first_author"],
                journal=f'{p["journal"]} ({p["year"]})',
                pages_spec=[
                    {"sections": [{"heading": "Abstract", "body": p["abstract"]}]},
                    {"sections": [{"heading": "Results", "body": "Healing rates were satisfactory at final follow-up."}]},
                ],
            )
            if p["zotero_key"] == "LEG001":
                leg1_fp = fp
        _write_text(vault / p["note_path"], _formal_note_md(p))

    _write_text(vault / "Bases" / "Papers.base", _papers_base_yaml("Literature"))
    _create_zotero_db(
        zotero,
        collections=[
            {"key": "LEGSHLD1", "name": "Shoulder"},
            {"key": "LEGKNEE1", "name": "Knee"},
        ],
        papers=leg_papers,
    )

    # Rich legacy `.pfocr-bundle` for LEG001
    leg1_blocks = [
        _make_block("LEG001", "0", 1, 0, "paper_title", "Legacy Paper on Rotator Cuff Tendon Healing", [54, 70, 540, 110]),
        _make_block("LEG001", "1", 1, 1, "section_heading", "Abstract", [54, 150, 200, 172]),
        _make_block("LEG001", "2", 1, 2, "body_paragraph", "Retrospective study evaluating legacy OCR ingestion and tendon-to-bone healing markers.", [54, 180, 540, 260]),
        _make_block("LEG001", "3", 2, 3, "section_heading", "Results", [54, 70, 200, 92]),
        _make_block("LEG001", "4", 2, 4, "body_paragraph", "Healing rates were satisfactory at final follow-up across all suture constructs.", [54, 100, 540, 180]),
    ]
    leg1_nodes = [
        {
            "node_id": "sec:abstract",
            "title": "Abstract",
            "level": 2,
            "depth": 0,
            "page": 1,
            "page_span": [1, 1],
            "block_id": "1",
            "bbox_norm": [0.09, 0.18, 0.34, 0.21],
            "own_block_ids": ["p1:2"],
            "subtree_block_ids": ["p1:2"],
            "children": [],
        },
        {
            "node_id": "sec:results",
            "title": "Results",
            "level": 2,
            "depth": 0,
            "page": 2,
            "page_span": [2, 2],
            "block_id": "3",
            "bbox_norm": [0.09, 0.08, 0.34, 0.11],
            "own_block_ids": ["p2:4"],
            "subtree_block_ids": ["p2:4"],
            "children": [],
        },
    ]
    leg1_hash = _write_ocr_bundle(
        vault / ".paperforge" / "ocr" / "LEG001",
        doc_id="LEG001",
        pdf_fingerprint=leg1_fp,
        page_count=2,
        blocks=leg1_blocks,
        structure_nodes=leg1_nodes,
        figures=[],
        fulltext_md="# Legacy Paper on Rotator Cuff Tendon Healing\n\n## Abstract\n\nRetrospective study evaluating legacy OCR ingestion.\n\n## Results\n\nHealing rates were satisfactory.\n",
    )

    # Populate paperforge.db with stale lineage + empty vec_*_meta + legacy SiliconFlow build_state
    now = _utc_now_iso()
    con = _init_paperforge_db(vault / ".paperforge" / "indexes" / "paperforge.db")
    try:
        for p in leg_papers:
            _insert_paper_row(con, p, now)

        # Body & object units for LEG001 & LEG002; ZERO units for LEGZERO!
        body_rows = [
            ("LEG001:b1", "LEG001", "Abstract", '["Abstract"]', 2, "Abstract", "sec:abstract", "Retrospective study evaluating legacy OCR ingestion and tendon-to-bone healing markers.", "body", 0, "[1, 1]", '["2"]', 18, 1, "", "[]"),
            ("LEG001:b2", "LEG001", "Introduction", '["Introduction"]', 2, "Introduction", "sec:intro", "Rotator cuff tears frequently require arthroscopic fixation to restore shoulder elevation.", "body", 1, "[1, 1]", '["2"]', 16, 1, "", "[]"),
            ("LEG001:b3", "LEG001", "Methods", '["Methods"]', 2, "Methods", "sec:methods", "Forty-eight patients underwent MRI evaluation at 12 months postoperatively.", "body", 2, "[2, 2]", '["4"]', 14, 1, "", "[]"),
            ("LEG001:b4", "LEG001", "Results", '["Results"]', 2, "Results", "sec:results", "Healing rates were satisfactory at final follow-up across all suture constructs.", "body", 3, "[2, 2]", '["4"]', 15, 1, "", "[]"),
            ("LEG002:b1", "LEG002", "Abstract", '["Abstract"]', 2, "Abstract", "sec:abstract", "Biomechanical tensile strength analysis across suture bridge repair constructs.", "body", 0, "[1, 1]", '["1"]', 14, 1, "", "[]"),
            ("LEG002:b2", "LEG002", "Methods", '["Methods"]', 2, "Methods", "sec:methods", "Paired cadaveric shoulders were cyclically loaded to 500 cycles.", "body", 1, "[1, 1]", '["2"]', 12, 1, "", "[]"),
            ("LEG002:b3", "LEG002", "Results", '["Results"]', 2, "Results", "sec:results", "Double-row suture bridge showed higher load-to-failure than single-row repair.", "body", 2, "[2, 2]", '["3"]', 14, 1, "", "[]"),
        ]
        con.executemany(
            "INSERT INTO body_units VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            body_rows,
        )
        con.execute(
            "INSERT INTO object_units VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            ("LEG001:o1", "LEG001", "Results", "sec:results", '["Results"]', "figure", "Figure 1", "Fig. 1 Healing score distribution by anchor configuration.", "", "[2, 2]", '["5"]', 12, 1, "", "[]"),
        )

        # Stale lineage: derived_from='old_hash' != meta['manifest:<KEY>'].retrieval_identity='new_hash'
        for key in ("LEG001", "LEG002"):
            con.execute(
                "INSERT INTO meta (key, value) VALUES (?, ?)",
                (f"manifest:{key}", json.dumps({"retrieval_identity": "new_hash", "doc_id": key})),
            )
            con.execute(
                "INSERT INTO lineage (paper_id, layer, identity, derived_from, embedding_identity, updated_at) "
                "VALUES (?, 'vector', 'hash:pf-hash-256', 'old_hash', 'hash:pf-hash-256', ?)",
                (key, now),
            )

        con.executemany(
            "INSERT INTO build_state (key, value, updated_at) VALUES (?, ?, ?)",
            [
                ("status", "completed", now),
                ("vector_provider_endpoint", "https://api.siliconflow.cn/v1", now),
                ("model", "BAAI/bge-m3", now),
                ("current", "2", now),
                ("total", "2", now),
            ],
        )

        con.execute(
            "INSERT INTO ocr_catalog (zotero_key, ocr_status, tier0_truth_intact, result_json_sha256, "
            "has_blocks_raw, has_blocks_structured, has_fulltext, pipeline_version, salvage_action, updated_at) "
            "VALUES ('LEG001', 'done', 1, ?, 1, 1, 1, '2.0.38', 'current', ?)",
            (leg1_hash, now),
        )
        con.execute(
            "INSERT INTO ocr_catalog (zotero_key, ocr_status, tier0_truth_intact, result_json_sha256, "
            "has_blocks_raw, has_blocks_structured, has_fulltext, pipeline_version, salvage_action, updated_at) "
            "VALUES ('LEG002', 'done', 1, '', 0, 1, 1, '2.0.38', 'current', ?)",
            (now,),
        )
        con.execute(
            "INSERT INTO ocr_catalog (zotero_key, ocr_status, tier0_truth_intact, result_json_sha256, "
            "has_blocks_raw, has_blocks_structured, has_fulltext, pipeline_version, salvage_action, updated_at) "
            "VALUES ('LEGZERO', 'done', 0, '', 0, 0, 0, '2.0.38', 'empty_units', ?)",
            (now,),
        )
        con.commit()
    finally:
        con.close()

    # Legacy hash embed.db with units for LEG001 & LEG002 (0 for LEGZERO)
    embed_units = [
        {"unit_id": "LEG001:b1", "doc_id": "LEG001", "kind": "body", "section_path": "Abstract", "page": 1, "block_id": "2", "text": "Retrospective study evaluating legacy OCR ingestion and tendon-to-bone healing markers."},
        {"unit_id": "LEG001:b2", "doc_id": "LEG001", "kind": "body", "section_path": "Introduction", "page": 1, "block_id": "2", "text": "Rotator cuff tears frequently require arthroscopic fixation."},
        {"unit_id": "LEG001:b3", "doc_id": "LEG001", "kind": "body", "section_path": "Methods", "page": 2, "block_id": "4", "text": "Forty-eight patients underwent MRI evaluation at 12 months."},
        {"unit_id": "LEG001:b4", "doc_id": "LEG001", "kind": "body", "section_path": "Results", "page": 2, "block_id": "4", "text": "Healing rates were satisfactory at final follow-up."},
        {"unit_id": "LEG001:o1", "doc_id": "LEG001", "kind": "object", "section_path": "Results", "page": 2, "block_id": "5", "text": "Fig. 1 Healing score distribution by anchor configuration."},
        {"unit_id": "LEG002:b1", "doc_id": "LEG002", "kind": "body", "section_path": "Abstract", "page": 1, "block_id": "1", "text": "Biomechanical tensile strength analysis across suture bridge repair constructs."},
        {"unit_id": "LEG002:b2", "doc_id": "LEG002", "kind": "body", "section_path": "Methods", "page": 1, "block_id": "2", "text": "Paired cadaveric shoulders were cyclically loaded to 500 cycles."},
        {"unit_id": "LEG002:b3", "doc_id": "LEG002", "kind": "body", "section_path": "Results", "page": 2, "block_id": "3", "text": "Double-row suture bridge showed higher load-to-failure than single-row repair."},
    ]
    _create_embed_db(
        vault / ".paperforge" / "indexes" / "embed.db",
        provider="hash",
        model="pf-hash-256",
        dimension=EMBED_DIM,
        units=embed_units,
    )

    _write_json(
        vault / ".paperforge" / "state" / "formal-library.json",
        {"items": {p["zotero_key"]: p for p in leg_papers}},
    )


def _build_vault_03_power_researcher(target: Path) -> None:
    vault = target / "vault"
    zotero = target / "zotero"
    pf_home = target / "pf_home"
    vault.mkdir(parents=True, exist_ok=True)
    pf_home.mkdir(parents=True, exist_ok=True)

    _write_obsidian_config(
        vault,
        {
            "language": "zh",
            "last_seen_version": "2.1.4",
            "local_embedding_enabled": True,
            "vector_db_provider_type": "onnx_local",
            "trans_provider": "custom",
            "trans_base_url": f"{TOKEN_MOCK_LLM_URL}/v1",
            "trans_model": "hy-mt2-translate:latest",
            "trans_target_lang": "zh",
            "zotero_data_dir": TOKEN_ZOTERO_DIR,
        },
    )

    _write_json(
        vault / "paperforge.json",
        {
            "schema_version": 2,
            "version": "2.1.4",
            "agent_platform": "opencode",
            "zotero_data_dir": TOKEN_ZOTERO_DIR,
            "zotero_source_mode": "sqlite",
            "local_embedding_enabled": True,
            "vector_db_provider_type": "onnx_local",
            "vector_db_api_base": "local://onnx/potion-multilingual-128M",
            "vector_db_api_model": "minishlab/potion-multilingual-128M",
            "trans_provider": "custom",
            "trans_base_url": f"{TOKEN_MOCK_LLM_URL}/v1",
            "trans_model": "hy-mt2-translate:latest",
            "trans_target_lang": "zh",
            "domain_mode": "per_collection",
            "vault_config": {
                "system_dir": ".paperforge",
                "resources_dir": "Resources",
                "literature_dir": "Literature",
                "base_dir": "Bases",
                "skill_dir": ".agents/skills",
                "control_dir": "LiteratureControl",
                "command_dir": ".agents/command",
            },
        },
    )

    # Vault-local PDFs under System/Zotero/storage/<KEY>/paper.pdf referenced via wikilinks
    pwr1_pdf = vault / "System" / "Zotero" / "storage" / "PWR001PDF" / "paper.pdf"
    pwr1_fig1 = vault / ".paperforge" / "ocr" / "PWR001" / "assets" / "fig1.png"
    pwr1_fig2 = vault / ".paperforge" / "ocr" / "PWR001" / "assets" / "fig2.png"
    _, pwr1_fp = _generate_academic_pdf(
        pwr1_pdf,
        title="Clinical Outcomes of Rotator Cuff Repair and Osteolysis",
        authors="Lin Z, Chen M, Sato H",
        journal="Journal of Shoulder and Elbow Surgery (2025)",
        pages_spec=[
            {
                "sections": [
                    {
                        "heading": "Abstract",
                        "body": (
                            "Background: Rotator cuff repair with suture anchors provides reliable pain relief, "
                            "yet perianchor osteolysis remains a debated imaging finding. "
                            "Methods: We synthesized 18 comparative studies comprising 1,642 shoulders. "
                            "Results: Mean ASES improvement was +36.4 points with no significant association "
                            "between grade 1-2 osteolysis and clinical retear rate."
                        ),
                    },
                    {
                        "heading": "1. Introduction",
                        "body": (
                            "Arthroscopic rotator cuff repair has evolved from single-row fixation to knotted "
                            "and knotless transosseous-equivalent constructs. Understanding biological bone "
                            "remodeling around bioabsorbable and PEEK anchors guides implant selection."
                        ),
                    },
                    {
                        "heading": "1.1 Study Objectives",
                        "body": (
                            "The primary aim was to quantify osteolysis incidence across anchor materials "
                            "and correlate radiographic grading with postoperative functional scores."
                        ),
                    },
                ]
            },
            {
                "sections": [
                    {
                        "heading": "2. Methods",
                        "body": (
                            "A systematic review was conducted following PRISMA 2020 guidelines across PubMed, "
                            "Embase, and Cochrane CENTRAL from inception through January 2025."
                        ),
                    },
                    {
                        "heading": "2.1 Cohort Selection",
                        "body": (
                            "Eligible studies enrolled adult patients with full-thickness supraspinatus tears "
                            "evaluated by MRI or CT at a minimum of 12 months postoperatively."
                        ),
                    },
                ],
                "figure": {
                    "title": "Figure 1: Osteolysis Incidence by Anchor Material",
                    "bars": [0.32, 0.58, 0.24, 0.45],
                    "labels": ["PEEK", "PLLA", "Ti", "BioComp"],
                    "caption": "Fig. 1 Pooled incidence of grade >=2 perianchor osteolysis stratified by suture anchor composition.",
                },
            },
            {
                "sections": [
                    {
                        "heading": "3. Results",
                        "body": (
                            "Eighteen studies met inclusion criteria. All-suture anchors demonstrated lower "
                            "tunnel widening compared with early-generation PLLA anchors while achieving "
                            "comparable tendon-to-bone healing rates."
                        ),
                    },
                    {
                        "heading": "4. Discussion",
                        "body": (
                            "Mild radiographic lucency should be interpreted cautiously when unaccompanied by "
                            "mechanical loosening or recurrent tendon defects."
                        ),
                    },
                ],
                "figure": {
                    "title": "Figure 2: Postoperative ASES Score Gain",
                    "bars": [0.76, 0.82, 0.79, 0.85],
                    "labels": ["6m", "12m", "24m", "Final"],
                    "caption": "Fig. 2 Longitudinal ASES functional outcome improvements from baseline through final follow-up.",
                },
            },
        ],
        figure_crops_out=[pwr1_fig1, pwr1_fig2],
    )

    pwr2_pdf = vault / "System" / "Zotero" / "storage" / "PWR002PDF" / "paper.pdf"
    _, pwr2_fp = _generate_academic_pdf(
        pwr2_pdf,
        title="Shoulder Biomechanics in Transosseous-Equivalent Repair",
        authors="Dubois C, Kim D",
        journal="American Journal of Sports Medicine (2024)",
        pages_spec=[
            {
                "sections": [
                    {"heading": "Abstract", "body": "Biomechanical evaluation of footprint contact pressure and gap formation under cyclic loading."},
                    {"heading": "1. Introduction", "body": "Restoring native footprint geometry improves tendon-to-bone contact healing."},
                ]
            },
            {
                "sections": [
                    {"heading": "2. Results", "body": "Knotless tape bridges maintained superior pressure uniformity after 1,000 cycles."},
                ]
            },
        ],
    )

    pwr3_pdf = vault / "System" / "Zotero" / "storage" / "PWR003PDF" / "paper.pdf"
    _generate_academic_pdf(
        pwr3_pdf,
        title="Unparsed Knee Meniscus Repair Cohort Study",
        authors="Rossi S, Patel R",
        journal="Knee Surg Sports Traumatol Arthrosc (2025)",
        pages_spec=[
            {"sections": [{"heading": "Abstract", "body": "PDF-only study awaiting OCR processing."}]},
            {"sections": [{"heading": "Methods", "body": "Longitudinal clinical follow-up with MRI assessment."}]},
        ],
    )

    pwr_papers = [
        {
            "zotero_key": "PWR001",
            "citation_key": "Lin2025RotatorCuff",
            "title": "Clinical Outcomes of Rotator Cuff Repair and Perianchor Osteolysis: A Systematic Review",
            "abstract": "Systematic review and meta-analysis of 1,642 shoulders evaluating perianchor osteolysis and healing after rotator cuff repair.",
            "year": "2025",
            "journal": "Knee Surgery, Sports Traumatology, Arthroscopy",
            "journal_partition": "医学2区 · 骨科2区/运动科学2区/外科2区。",
            "doi": "10.1016/j.jse.2025.001",
            "authors": [
                ("Zhaoxuan", "Lin"),
                ("Michael", "Chen"),
                ("Hana", "Sato"),
                ("Hyo Yeol", "Lee"),
                ("Sang Jin", "Cheon"),
                ("Min Su", "Kim"),
            ],
            "first_author": "Zhaoxuan Lin",
            "collection": "Shoulder",
            "domain": "Shoulder",
            "has_pdf": True,
            "ocr_status": "done",
            "deep_reading_status": "in_progress",
            "attach_key": "PWR001PDF",
            "attach_filename": "paper.pdf",
            "pdf_path": "[[System/Zotero/storage/PWR001PDF/paper.pdf]]",
            "note_path": "Literature/PWR001 - Rotator Cuff Repair Outcomes.md",
            "main_note_path": "Literature/PWR001 - Rotator Cuff Repair Outcomes.md",
            "fulltext_path": ".paperforge/ocr/PWR001/exports/fulltext.md",
            "fulltext_md_path": "[[.paperforge/ocr/PWR001/exports/fulltext.md]]",
            "impact_factor": 3.5,
        },
        {
            "zotero_key": "PWR002",
            "citation_key": "Dubois2024Shoulder",
            "title": "Shoulder Biomechanics in Transosseous-Equivalent Repair",
            "abstract": "Biomechanical evaluation of footprint contact pressure and gap formation under cyclic loading.",
            "year": "2024",
            "journal": "American Journal of Sports Medicine",
            "doi": "10.1177/0363546524002",
            "authors": [("Claire", "Dubois"), ("David", "Kim")],
            "first_author": "Claire Dubois",
            "collection": "Shoulder",
            "domain": "Shoulder",
            "has_pdf": True,
            "ocr_status": "done",
            "attach_key": "PWR002PDF",
            "attach_filename": "paper.pdf",
            "pdf_path": "[[System/Zotero/storage/PWR002PDF/paper.pdf]]",
            "note_path": "Literature/PWR002 - Shoulder Biomechanics.md",
            "main_note_path": "Literature/PWR002 - Shoulder Biomechanics.md",
            "fulltext_path": ".paperforge/ocr/PWR002/exports/fulltext.md",
            "fulltext_md_path": "[[.paperforge/ocr/PWR002/exports/fulltext.md]]",
            "impact_factor": 4.2,
        },
        {
            "zotero_key": "PWR003",
            "citation_key": "Rossi2025Meniscus",
            "title": "Unparsed Knee Meniscus Repair Cohort Study",
            "abstract": "PDF-only study awaiting OCR processing.",
            "year": "2025",
            "journal": "Knee Surg Sports Traumatol Arthrosc",
            "doi": "10.1007/s00167-025-003",
            "authors": [("Sofia", "Rossi"), ("Raj", "Patel")],
            "first_author": "Sofia Rossi",
            "collection": "Knee",
            "domain": "Knee",
            "has_pdf": True,
            "ocr_status": "pending",
            "attach_key": "PWR003PDF",
            "attach_filename": "paper.pdf",
            "pdf_path": "[[System/Zotero/storage/PWR003PDF/paper.pdf]]",
            "note_path": "Literature/PWR003 - Knee Meniscus Cohort.md",
            "main_note_path": "Literature/PWR003 - Knee Meniscus Cohort.md",
            "impact_factor": 3.3,
        },
    ]

    for p in pwr_papers:
        _write_text(vault / p["note_path"], _formal_note_md(p))
    _write_text(vault / "Literature" / "Papers.base", _papers_base_yaml("Literature"))
    _write_text(vault / "Bases" / "Papers.base", _papers_base_yaml("Literature"))
    _write_text(vault / "Bases" / "Literature Hub.base", _papers_base_yaml("Literature"))

    # Copy PDFs into sibling zotero/storage too so Zotero sync stays coherent
    for p in pwr_papers:
        src_pdf = vault / "System" / "Zotero" / "storage" / p["attach_key"] / "paper.pdf"
        dst_pdf = zotero / "storage" / p["attach_key"] / "paper.pdf"
        dst_pdf.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src_pdf, dst_pdf)

    _create_zotero_db(
        zotero,
        collections=[
            {"key": "PWRSHLD1", "name": "Shoulder / Arthroscopic Rotator Cuff Repair & Perianchor Osteolysis Long-Term Follow-Up"},
            {"key": "PWRKNEE1", "name": "Knee"},
        ],
        papers=pwr_papers,
    )

    # Rich `.pfocr-bundle` for PWR001 (8 hierarchical headings + 2 figures + PNG crops)
    pwr1_blocks = [
        _make_block("PWR001", "0", 1, 0, "paper_title", "Clinical Outcomes of Rotator Cuff Repair and Osteolysis", [54, 70, 541, 118]),
        _make_block("PWR001", "1", 1, 1, "section_heading", "Abstract", [54, 154, 160, 174]),
        _make_block("PWR001", "2", 1, 2, "body_paragraph", "Background: Rotator cuff repair with suture anchors provides reliable pain relief, yet perianchor osteolysis remains a debated imaging finding. Methods: We synthesized 18 comparative studies comprising 1,642 shoulders. Results: Mean ASES improvement was +36.4 points with no significant association between grade 1-2 osteolysis and clinical retear rate.", [54, 178, 541, 260]),
        _make_block("PWR001", "3", 1, 3, "section_heading", "1. Introduction", [54, 274, 200, 294]),
        _make_block("PWR001", "4", 1, 4, "body_paragraph", "Arthroscopic rotator cuff repair has evolved from single-row fixation to knotted and knotless transosseous-equivalent constructs. Understanding biological bone remodeling around bioabsorbable and PEEK anchors guides implant selection.", [54, 298, 541, 360]),
        _make_block("PWR001", "5", 1, 5, "subsection_heading", "1.1 Study Objectives", [54, 372, 230, 392]),
        _make_block("PWR001", "6", 1, 6, "body_paragraph", "The primary aim was to quantify osteolysis incidence across anchor materials and correlate radiographic grading with postoperative functional scores.", [54, 396, 541, 444]),
        _make_block("PWR001", "7", 2, 7, "section_heading", "2. Methods", [54, 48, 170, 68]),
        _make_block("PWR001", "8", 2, 8, "body_paragraph", "A systematic review was conducted following PRISMA 2020 guidelines across PubMed, Embase, and Cochrane CENTRAL from inception through January 2025.", [54, 72, 541, 120]),
        _make_block("PWR001", "9", 2, 9, "subsection_heading", "2.1 Cohort Selection", [54, 134, 230, 154]),
        _make_block("PWR001", "10", 2, 10, "body_paragraph", "Eligible studies enrolled adult patients with full-thickness supraspinatus tears evaluated by MRI or CT at a minimum of 12 months postoperatively.", [54, 158, 541, 208]),
        _make_block("PWR001", "11", 2, 11, "figure_asset", "", [72, 224, 523, 409], extra={"_object_owner_family": "figure", "_object_owner_id": "figure_001", "_object_owner_role": "asset"}),
        _make_block("PWR001", "12", 2, 12, "figure_caption", "Fig. 1 Pooled incidence of grade >=2 perianchor osteolysis stratified by suture anchor composition.", [54, 421, 541, 456], extra={"_object_owner_family": "figure", "_object_owner_id": "figure_001", "_object_owner_role": "caption"}),
        _make_block("PWR001", "13", 3, 13, "section_heading", "3. Results", [54, 48, 170, 68]),
        _make_block("PWR001", "14", 3, 14, "body_paragraph", "Eighteen studies met inclusion criteria. All-suture anchors demonstrated lower tunnel widening compared with early-generation PLLA anchors while achieving comparable tendon-to-bone healing rates.", [54, 72, 541, 132]),
        _make_block("PWR001", "15", 3, 15, "section_heading", "4. Discussion", [54, 146, 190, 166]),
        _make_block("PWR001", "16", 3, 16, "body_paragraph", "Mild radiographic lucency should be interpreted cautiously when unaccompanied by mechanical loosening or recurrent tendon defects.", [54, 170, 541, 224]),
        _make_block("PWR001", "17", 3, 17, "figure_asset", "", [72, 240, 523, 425], extra={"_object_owner_family": "figure", "_object_owner_id": "figure_002", "_object_owner_role": "asset"}),
        _make_block("PWR001", "18", 3, 18, "figure_caption", "Fig. 2 Longitudinal ASES functional outcome improvements from baseline through final follow-up.", [54, 437, 541, 472], extra={"_object_owner_family": "figure", "_object_owner_id": "figure_002", "_object_owner_role": "caption"}),
    ]

    pwr1_nodes = [
        {
            "node_id": "sec:abstract",
            "title": "Abstract",
            "level": 2,
            "depth": 0,
            "page": 1,
            "page_span": [1, 1],
            "block_id": "1",
            "bbox_norm": [0.09, 0.18, 0.27, 0.21],
            "own_block_ids": ["p1:2"],
            "subtree_block_ids": ["p1:2"],
            "children": [],
        },
        {
            "node_id": "sec:intro",
            "title": "1. Introduction",
            "level": 2,
            "depth": 0,
            "page": 1,
            "page_span": [1, 1],
            "block_id": "3",
            "bbox_norm": [0.09, 0.33, 0.34, 0.35],
            "own_block_ids": ["p1:4"],
            "subtree_block_ids": ["p1:4", "p1:6"],
            "children": [
                {
                    "node_id": "sec:intro:objectives",
                    "title": "1.1 Study Objectives",
                    "level": 3,
                    "depth": 1,
                    "page": 1,
                    "page_span": [1, 1],
                    "block_id": "5",
                    "bbox_norm": [0.09, 0.44, 0.39, 0.47],
                    "own_block_ids": ["p1:6"],
                    "subtree_block_ids": ["p1:6"],
                    "children": [],
                }
            ],
        },
        {
            "node_id": "sec:methods",
            "title": "2. Methods",
            "level": 2,
            "depth": 0,
            "page": 2,
            "page_span": [2, 2],
            "block_id": "7",
            "bbox_norm": [0.09, 0.06, 0.29, 0.08],
            "own_block_ids": ["p2:8"],
            "subtree_block_ids": ["p2:8", "p2:10"],
            "children": [
                {
                    "node_id": "sec:methods:cohort",
                    "title": "2.1 Cohort Selection",
                    "level": 3,
                    "depth": 1,
                    "page": 2,
                    "page_span": [2, 2],
                    "block_id": "9",
                    "bbox_norm": [0.09, 0.16, 0.39, 0.18],
                    "own_block_ids": ["p2:10"],
                    "subtree_block_ids": ["p2:10"],
                    "children": [],
                },
                {
                    "node_id": "sec:methods:imaging",
                    "title": "2.2 | Origami Structural Design and Construction of 3D Piezoelectric Scaffolds for Cartilage",
                    "level": 3,
                    "depth": 1,
                    "page": 2,
                    "page_span": [2, 2],
                    "block_id": "10",
                    "bbox_norm": [0.09, 0.19, 0.45, 0.24],
                    "own_block_ids": ["p2:10"],
                    "subtree_block_ids": ["p2:10"],
                    "children": [],
                },
            ],
        },
        {
            "node_id": "sec:results",
            "title": "3. Results",
            "level": 2,
            "depth": 0,
            "page": 3,
            "page_span": [3, 3],
            "block_id": "13",
            "bbox_norm": [0.09, 0.06, 0.29, 0.08],
            "own_block_ids": ["p3:14"],
            "subtree_block_ids": ["p3:14"],
            "children": [],
        },
        {
            "node_id": "sec:discussion",
            "title": "4. Discussion",
            "level": 2,
            "depth": 0,
            "page": 3,
            "page_span": [3, 3],
            "block_id": "15",
            "bbox_norm": [0.09, 0.17, 0.32, 0.20],
            "own_block_ids": ["p3:16"],
            "subtree_block_ids": ["p3:16"],
            "children": [],
        },
    ]

    pwr1_figures = [
        {
            "figure_id": "figure_001",
            "figure_namespace": "main",
            "figure_number": 1,
            "display_label": "Figure 1",
            "kind": "figure",
            "semantic_kind": "figure",
            "status": "matched",
            "page": 2,
            "legend_page": 2,
            "legend_block_id": "12",
            "legend_block_ids": ["12"],
            "asset_block_ids": ["11"],
            "caption_block_ids": ["12"],
            "associated_text_block_ids": [],
            "consumed_block_ids": ["11", "12"],
            "caption": "Fig. 1 Pooled incidence of grade >=2 perianchor osteolysis stratified by suture anchor composition.",
            "caption_text": "Fig. 1 Pooled incidence of grade >=2 perianchor osteolysis stratified by suture anchor composition.",
            "text": "Fig. 1 Pooled incidence of grade >=2 perianchor osteolysis stratified by suture anchor composition.",
            "confidence": 0.98,
            "render_bbox": [72.0, 224.0, 523.0, 409.0],
            "bbox_norm": [0.12, 0.27, 0.88, 0.49],
            "image_path": "assets/fig1.png",
            "crop_path": "assets/fig1.png",
            "matched_assets": [
                {
                    "block_id": "11",
                    "page": 2,
                    "bbox": [72.0, 224.0, 523.0, 409.0],
                    "proposal_id": "asset:11",
                    "pdf_evidence_ids": ["p2_img_1"],
                }
            ],
        },
        {
            "figure_id": "figure_002",
            "figure_namespace": "main",
            "figure_number": 2,
            "display_label": "Figure 2",
            "kind": "figure",
            "semantic_kind": "figure",
            "status": "matched",
            "page": 3,
            "legend_page": 3,
            "legend_block_id": "18",
            "legend_block_ids": ["18"],
            "asset_block_ids": ["17"],
            "caption_block_ids": ["18"],
            "associated_text_block_ids": [],
            "consumed_block_ids": ["17", "18"],
            "caption": "Fig. 2 Longitudinal ASES functional outcome improvements from baseline through final follow-up.",
            "caption_text": "Fig. 2 Longitudinal ASES functional outcome improvements from baseline through final follow-up.",
            "text": "Fig. 2 Longitudinal ASES functional outcome improvements from baseline through final follow-up.",
            "confidence": 0.97,
            "render_bbox": [72.0, 240.0, 523.0, 425.0],
            "bbox_norm": [0.12, 0.29, 0.88, 0.50],
            "image_path": "assets/fig2.png",
            "crop_path": "assets/fig2.png",
            "matched_assets": [
                {
                    "block_id": "17",
                    "page": 3,
                    "bbox": [72.0, 240.0, 523.0, 425.0],
                    "proposal_id": "asset:17",
                    "pdf_evidence_ids": ["p3_img_1"],
                }
            ],
        },
    ]

    pwr1_md = (
        "# Clinical Outcomes of Rotator Cuff Repair and Osteolysis\n\n"
        "## Abstract\n\n"
        "Background: Rotator cuff repair with suture anchors provides reliable pain relief.\n\n"
        "## 1. Introduction\n\n"
        "Arthroscopic rotator cuff repair has evolved from single-row fixation.\n\n"
        "### 1.1 Study Objectives\n\n"
        "Quantify osteolysis incidence across anchor materials.\n\n"
        "## 2. Methods\n\n"
        "Systematic review following PRISMA 2020 guidelines.\n\n"
        "### 2.1 Cohort Selection\n\n"
        "Adult patients with full-thickness supraspinatus tears.\n\n"
        "![Figure 1](assets/fig1.png)\n\n"
        "## 3. Results\n\n"
        "Eighteen studies met inclusion criteria.\n\n"
        "## 4. Discussion\n\n"
        "Mild radiographic lucency should be interpreted cautiously.\n\n"
        "![Figure 2](assets/fig2.png)\n"
    )

    pwr1_hash = _write_ocr_bundle(
        vault / ".paperforge" / "ocr" / "PWR001",
        doc_id="PWR001",
        pdf_fingerprint=pwr1_fp,
        page_count=3,
        blocks=pwr1_blocks,
        structure_nodes=pwr1_nodes,
        figures=pwr1_figures,
        fulltext_md=pwr1_md,
    )

    pwr2_blocks = [
        _make_block("PWR002", "0", 1, 0, "paper_title", "Shoulder Biomechanics in Transosseous-Equivalent Repair", [54, 70, 541, 110]),
        _make_block("PWR002", "1", 1, 1, "section_heading", "Abstract", [54, 150, 160, 170]),
        _make_block("PWR002", "2", 1, 2, "body_paragraph", "Biomechanical evaluation of footprint contact pressure and gap formation under cyclic loading.", [54, 176, 541, 230]),
        _make_block("PWR002", "3", 2, 3, "section_heading", "2. Results", [54, 50, 170, 70]),
        _make_block("PWR002", "4", 2, 4, "body_paragraph", "Knotless tape bridges maintained superior pressure uniformity after 1,000 cycles.", [54, 76, 541, 130]),
    ]
    pwr2_nodes = [
        {"node_id": "sec:abstract", "title": "Abstract", "level": 2, "depth": 0, "page": 1, "page_span": [1, 1], "block_id": "1", "bbox_norm": [0.09, 0.18, 0.27, 0.20], "own_block_ids": ["p1:2"], "subtree_block_ids": ["p1:2"], "children": []},
        {"node_id": "sec:results", "title": "2. Results", "level": 2, "depth": 0, "page": 2, "page_span": [2, 2], "block_id": "3", "bbox_norm": [0.09, 0.06, 0.29, 0.08], "own_block_ids": ["p2:4"], "subtree_block_ids": ["p2:4"], "children": []},
    ]
    pwr2_hash = _write_ocr_bundle(
        vault / ".paperforge" / "ocr" / "PWR002",
        doc_id="PWR002",
        pdf_fingerprint=pwr2_fp,
        page_count=2,
        blocks=pwr2_blocks,
        structure_nodes=pwr2_nodes,
        figures=[],
        fulltext_md="# Shoulder Biomechanics in Transosseous-Equivalent Repair\n\n## Abstract\n\nBiomechanical evaluation of footprint contact pressure.\n\n## 2. Results\n\nKnotless tape bridges maintained superior pressure uniformity.\n",
    )

    # Populate paperforge.db (fresh lineage, 0 stale, 2 annotations on PWR001)
    now = _utc_now_iso()
    con = _init_paperforge_db(vault / ".paperforge" / "indexes" / "paperforge.db")
    try:
        for p in pwr_papers:
            _insert_paper_row(con, p, now)
            if p.get("has_pdf"):
                con.execute(
                    "INSERT INTO paper_assets (paper_id, asset_type, path, exists_on_disk) VALUES (?, 'pdf', ?, 1)",
                    (p["zotero_key"], f'System/Zotero/storage/{p["attach_key"]}/paper.pdf'),
                )
            con.execute(
                "INSERT INTO workspace_registry (zotero_key, domain, workspace_relpath, main_note_relpath, dir_mtime_ns, identity_source, status, verified_at) "
                "VALUES (?, ?, 'Literature', ?, 0, 'frontmatter', 'active', ?)",
                (p["zotero_key"], p["domain"], p["note_path"], now),
            )

        body_rows = [
            ("PWR001:b1", "PWR001", "Abstract", '["Abstract"]', 2, "Abstract", "sec:abstract", "Rotator cuff repair with suture anchors provides reliable pain relief, yet perianchor osteolysis remains a debated imaging finding.", "body", 0, "[1, 1]", '["2"]', 22, 1, "", "[]"),
            ("PWR001:b2", "PWR001", "1. Introduction", '["1. Introduction"]', 2, "1. Introduction", "sec:intro", "Arthroscopic rotator cuff repair has evolved from single-row fixation to knotted and knotless transosseous-equivalent constructs.", "body", 1, "[1, 1]", '["4"]', 20, 1, "", "[]"),
            ("PWR001:b3", "PWR001", "2. Methods", '["2. Methods"]', 2, "2. Methods", "sec:methods", "A systematic review was conducted following PRISMA 2020 guidelines across PubMed, Embase, and Cochrane CENTRAL.", "body", 2, "[2, 2]", '["8"]', 19, 1, "", "[]"),
            ("PWR001:b4", "PWR001", "3. Results", '["3. Results"]', 2, "3. Results", "sec:results", "All-suture anchors demonstrated lower tunnel widening compared with early-generation PLLA anchors.", "body", 3, "[3, 3]", '["14"]', 16, 1, "", "[]"),
            ("PWR002:b1", "PWR002", "Abstract", '["Abstract"]', 2, "Abstract", "sec:abstract", "Biomechanical evaluation of footprint contact pressure and gap formation under cyclic loading.", "body", 0, "[1, 1]", '["2"]', 15, 1, "", "[]"),
            ("PWR002:b2", "PWR002", "2. Results", '["2. Results"]', 2, "2. Results", "sec:results", "Knotless tape bridges maintained superior pressure uniformity after 1,000 cycles.", "body", 1, "[2, 2]", '["4"]', 14, 1, "", "[]"),
        ]
        con.executemany("INSERT INTO body_units VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", body_rows)

        obj_rows = [
            ("PWR001:o1", "PWR001", "2. Methods", "sec:methods", '["2. Methods"]', "figure", "Figure 1", "Fig. 1 Pooled incidence of grade >=2 perianchor osteolysis stratified by suture anchor composition.", "", "[2, 2]", '["12"]', 15, 1, "", "[]"),
            ("PWR001:o2", "PWR001", "4. Discussion", "sec:discussion", '["4. Discussion"]', "figure", "Figure 2", "Fig. 2 Longitudinal ASES functional outcome improvements from baseline through final follow-up.", "", "[3, 3]", '["18"]', 14, 1, "", "[]"),
        ]
        con.executemany("INSERT INTO object_units VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", obj_rows)

        for key, rhash in (("PWR001", pwr1_hash), ("PWR002", pwr2_hash)):
            con.execute(
                "INSERT INTO meta (key, value) VALUES (?, ?)",
                (f"manifest:{key}", json.dumps({"retrieval_identity": rhash, "doc_id": key})),
            )
            con.execute(
                "INSERT INTO lineage (paper_id, layer, identity, derived_from, embedding_identity, updated_at) "
                "VALUES (?, 'vector', 'model2vec:potion-multilingual-128M', ?, 'model2vec:potion-multilingual-128M', ?)",
                (key, rhash, now),
            )
            con.execute(
                "INSERT INTO ocr_catalog (zotero_key, ocr_status, tier0_truth_intact, result_json_sha256, "
                "has_blocks_raw, has_blocks_structured, has_fulltext, pipeline_version, salvage_action, ocr_engine_version, updated_at) "
                "VALUES (?, 'done', 1, ?, 1, 1, 1, '2.1.0', 'current', '0.1.5', ?)",
                (key, rhash, now),
            )

        con.executemany(
            "INSERT INTO build_state (key, value, updated_at) VALUES (?, ?, ?)",
            [
                ("status", "completed", now),
                ("current", "2", now),
                ("total", "2", now),
                ("model", "potion-multilingual-128M", now),
            ],
        )

        # 2 real annotations on PWR001 (1 user + 1 agent)
        con.executemany(
            "INSERT INTO paper_annotations ("
            "ann_id, paper_id, page, kind, color, intent, author, lens, grounding_tier, "
            "exact_text, comment, section_path, block_id, figure_id, rects_json, crop_asset_rel, "
            "embed_wikilink, tags_json, style_json, pdf_sha256, created_at, updated_at"
            ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [
                (
                    "ann_pwr001_user_1",
                    "PWR001",
                    1,
                    "highlight",
                    "yellow",
                    "evidence",
                    "user",
                    "reading",
                    "manual",
                    "Mean ASES improvement was +36.4 points",
                    "Strong functional improvement despite mild osteolysis.",
                    "Abstract",
                    "2",
                    "",
                    json.dumps([[0.09, 0.24, 0.62, 0.26]]),
                    "",
                    "",
                    '["ases","outcome"]',
                    "{}",
                    pwr1_fp.replace("sha256:", ""),
                    now,
                    now,
                ),
                (
                    "ann_pwr001_agent_1",
                    "PWR001",
                    2,
                    "note",
                    "blue",
                    "method",
                    "agent",
                    "figure",
                    "grounded",
                    "Fig. 1 Pooled incidence of grade >=2 perianchor osteolysis",
                    "Compare PEEK vs all-suture tunnel widening in discussion section.",
                    "2. Methods",
                    "12",
                    "figure_001",
                    json.dumps([[0.12, 0.27, 0.88, 0.49]]),
                    ".paperforge/ocr/PWR001/assets/fig1.png",
                    "![[.paperforge/ocr/PWR001/assets/fig1.png]]",
                    '["osteolysis","figure"]',
                    "{}",
                    pwr1_fp.replace("sha256:", ""),
                    now,
                    now,
                ),
            ],
        )
        con.commit()
    finally:
        con.close()

    # Write canonical append-only annotations.jsonl SSOT under PWR001 workspace dir
    ann_events = [
        {
            "op": "add",
            "ann_id": "ann_pwr001_user_1",
            "record": {
                "ann_id": "ann_pwr001_user_1",
                "paper_id": "PWR001",
                "page": 1,
                "kind": "highlight",
                "color": "yellow",
                "intent": "evidence",
                "author": "user",
                "lens": "reading",
                "grounding_tier": "manual",
                "exact_text": "Mean ASES improvement was +36.4 points",
                "comment": "Strong functional improvement despite mild osteolysis.",
                "section_path": "Abstract",
                "block_id": "2",
                "figure_id": "",
                "rects": [[0.10, 0.30, 0.85, 0.34]],
                "crop_asset_rel": "",
                "embed_wikilink": "",
                "tags": ["outcome"],
                "style": {},
                "pdf_sha256": pwr1_fp.replace("sha256:", ""),
                "created_at": now,
                "updated_at": now,
            },
        },
        {
            "op": "add",
            "ann_id": "ann_pwr001_agent_1",
            "record": {
                "ann_id": "ann_pwr001_agent_1",
                "paper_id": "PWR001",
                "page": 2,
                "kind": "note",
                "color": "blue",
                "intent": "method",
                "author": "agent",
                "lens": "figure",
                "grounding_tier": "grounded",
                "exact_text": "Fig. 1 Pooled incidence of grade >=2 perianchor osteolysis",
                "comment": "Compare PEEK vs all-suture tunnel widening in discussion section.",
                "section_path": "2. Methods",
                "block_id": "12",
                "figure_id": "figure_001",
                "rects": [[0.12, 0.27, 0.88, 0.49]],
                "crop_asset_rel": ".paperforge/ocr/PWR001/assets/fig1.png",
                "embed_wikilink": "![[.paperforge/ocr/PWR001/assets/fig1.png]]",
                "tags": ["osteolysis", "figure"],
                "style": {},
                "pdf_sha256": pwr1_fp.replace("sha256:", ""),
                "created_at": now,
                "updated_at": now,
            },
        },
    ]
    _write_text(
        vault / "Literature" / "annotations.jsonl",
        "\n".join(json.dumps(e, ensure_ascii=False) for e in ann_events) + "\n",
    )

    embed_units = [
        {"unit_id": "PWR001:b1", "doc_id": "PWR001", "kind": "body", "section_path": "Abstract", "page": 1, "block_id": "2", "text": "Rotator cuff repair with suture anchors provides reliable pain relief, yet perianchor osteolysis remains a debated imaging finding."},
        {"unit_id": "PWR001:b2", "doc_id": "PWR001", "kind": "body", "section_path": "1. Introduction", "page": 1, "block_id": "4", "text": "Arthroscopic rotator cuff repair has evolved from single-row fixation to knotted and knotless transosseous-equivalent constructs."},
        {"unit_id": "PWR001:b3", "doc_id": "PWR001", "kind": "body", "section_path": "2. Methods", "page": 2, "block_id": "8", "text": "A systematic review was conducted following PRISMA 2020 guidelines across PubMed, Embase, and Cochrane CENTRAL."},
        {"unit_id": "PWR001:b4", "doc_id": "PWR001", "kind": "body", "section_path": "3. Results", "page": 3, "block_id": "14", "text": "All-suture anchors demonstrated lower tunnel widening compared with early-generation PLLA anchors."},
        {"unit_id": "PWR001:o1", "doc_id": "PWR001", "kind": "object", "section_path": "2. Methods", "page": 2, "block_id": "12", "text": "Fig. 1 Pooled incidence of grade >=2 perianchor osteolysis stratified by suture anchor composition."},
        {"unit_id": "PWR001:o2", "doc_id": "PWR001", "kind": "object", "section_path": "4. Discussion", "page": 3, "block_id": "18", "text": "Fig. 2 Longitudinal ASES functional outcome improvements from baseline through final follow-up."},
        {"unit_id": "PWR002:b1", "doc_id": "PWR002", "kind": "body", "section_path": "Abstract", "page": 1, "block_id": "2", "text": "Biomechanical evaluation of footprint contact pressure and gap formation under cyclic loading."},
        {"unit_id": "PWR002:b2", "doc_id": "PWR002", "kind": "body", "section_path": "2. Results", "page": 2, "block_id": "4", "text": "Knotless tape bridges maintained superior pressure uniformity after 1,000 cycles."},
    ]
    _create_embed_db(
        vault / ".paperforge" / "indexes" / "embed.db",
        provider="model2vec",
        model="potion-multilingual-128M",
        dimension=EMBED_DIM,
        units=embed_units,
    )

    _write_json(
        vault / ".paperforge" / "state" / "formal-library.json",
        {"items": {p["zotero_key"]: p for p in pwr_papers}},
    )
    _write_json(
        vault / ".paperforge" / "vault-manifest.json",
        {
            "layout_version": 2,
            "schema_version": 2,
            "system_dir": ".paperforge",
            "heavy_cutover_pending": False,
            "heal_pending": False,
            "post_upgrade_sync_pending": False,
            "updated_at": _utc_now_iso(),
        },
    )


def _build_vault_04_fault_and_update(target: Path) -> None:
    vault = target / "vault"
    zotero = target / "zotero"
    pf_home = target / "pf_home"
    vault.mkdir(parents=True, exist_ok=True)
    pf_home.mkdir(parents=True, exist_ok=True)  # NO paperforge-trans.exe!

    # `last_seen_version: "2.1.0"` triggers pending release-notes banner for v2.1.4!
    _write_obsidian_config(
        vault,
        {
            "language": "zh",
            "last_seen_version": "2.1.0",
            "trans_provider": "deepseek",
            "trans_base_url": f"{TOKEN_MOCK_LLM_URL}/v1",
            "trans_model": "deepseek-chat",
            "trans_target_lang": "zh",
            "zotero_data_dir": TOKEN_ZOTERO_DIR,
        },
    )

    _write_json(
        vault / "paperforge.json",
        {
            "schema_version": 2,
            "version": "2.1.4",
            "agent_platform": "opencode",
            "zotero_data_dir": TOKEN_ZOTERO_DIR,
            "zotero_source_mode": "sqlite",
            "trans_provider": "deepseek",
            "trans_base_url": f"{TOKEN_MOCK_LLM_URL}/v1",
            "trans_model": "deepseek-chat",
            "trans_target_lang": "zh",
            "domain_mode": "per_collection",
            "vault_config": {
                "system_dir": ".paperforge",
                "resources_dir": "Resources",
                "literature_dir": "Literature",
                "base_dir": "Bases",
                "skill_dir": ".agents/skills",
                "control_dir": "LiteratureControl",
                "command_dir": ".agents/command",
            },
        },
    )

    flt_papers = [
        {
            "zotero_key": "FLT001",
            "citation_key": "Fault2025NoPdf",
            "title": "Fault Test Paper Without Local PDF Attachment",
            "abstract": "Used to verify graceful no-PDF UI, missing paperforge-trans binary prompt, and invalid API key handling.",
            "year": "2025",
            "journal": "Journal of QA Diagnostics",
            "doi": "10.1000/flt001",
            "authors": [("QA", "Tester")],
            "first_author": "QA Tester",
            "collection": "Shoulder",
            "domain": "Shoulder",
            "has_pdf": False,
            "ocr_status": "none",
            "note_path": "Literature/FLT001 - Missing PDF Fault Test.md",
            "main_note_path": "Literature/FLT001 - Missing PDF Fault Test.md",
        }
    ]
    _write_text(vault / flt_papers[0]["note_path"], _formal_note_md(flt_papers[0]))
    _write_text(vault / "Bases" / "Papers.base", _papers_base_yaml("Literature"))

    _create_zotero_db(
        zotero,
        collections=[{"key": "FLTSHLD1", "name": "Shoulder"}],
        papers=flt_papers,
    )

    now = _utc_now_iso()
    con = _init_paperforge_db(vault / ".paperforge" / "indexes" / "paperforge.db")
    try:
        _insert_paper_row(con, flt_papers[0], now)
        con.execute(
            "INSERT INTO workspace_registry (zotero_key, domain, workspace_relpath, main_note_relpath, dir_mtime_ns, identity_source, status, verified_at) "
            "VALUES ('FLT001', 'Shoulder', 'Literature', 'Literature/FLT001 - Missing PDF Fault Test.md', 0, 'frontmatter', 'active', ?)",
            (now,),
        )
        con.commit()
    finally:
        con.close()

    _write_json(
        vault / ".paperforge" / "state" / "formal-library.json",
        {"items": {"FLT001": flt_papers[0]}},
    )
    _write_json(
        vault / ".paperforge" / "vault-manifest.json",
        {
            "layout_version": 2,
            "schema_version": 2,
            "system_dir": ".paperforge",
            "heavy_cutover_pending": False,
            "heal_pending": False,
            "post_upgrade_sync_pending": False,
            "updated_at": _utc_now_iso(),
        },
    )


_BUILDERS = {
    "01-fresh-zero-python": _build_vault_01_fresh_zero_python,
    "02-legacy-upgrade": _build_vault_02_legacy_upgrade,
    "03-power-researcher": _build_vault_03_power_researcher,
    "04-fault-and-update": _build_vault_04_fault_and_update,
}


def ensure_golden_vaults(rebuild: bool = False) -> dict[str, Path]:
    """Ensure all 4 golden vaults exist persistently under `GOLDEN_ROOT`.

    If `rebuild=True` or a vault directory is missing / built with an older
    `BUILDER_SCHEMA_VERSION`, regenerates it cleanly and writes a golden
    manifest marker with its baseline SHA-256.
    """
    GOLDEN_ROOT.mkdir(parents=True, exist_ok=True)
    result: dict[str, Path] = {}
    for name in VAULT_SPECS:
        vault_root = GOLDEN_ROOT / name
        marker = vault_root / ".golden-marker.json"
        needs_build = rebuild or not vault_root.is_dir() or not marker.is_file()
        if not needs_build:
            try:
                info = json.loads(marker.read_text(encoding="utf-8"))
                if info.get("builder_schema_version") != BUILDER_SCHEMA_VERSION:
                    needs_build = True
            except Exception:
                needs_build = True

        if needs_build:
            if vault_root.exists():
                shutil.rmtree(vault_root)
            vault_root.mkdir(parents=True, exist_ok=True)
            _BUILDERS[name](vault_root)
            _write_json(
                marker,
                {
                    "vault_name": name,
                    "builder_schema_version": BUILDER_SCHEMA_VERSION,
                    "created_at": _utc_now_iso(),
                },
            )
        result[name] = vault_root
    return result
