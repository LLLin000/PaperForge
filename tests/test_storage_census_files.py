"""Portable tests for scripts/dev/storage_census_files.py (read-only W0 census)."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from scripts.dev.storage_census_files import DEDUP_SCOPE, classify_family, files_census


def _write(path: Path, data: bytes) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def _engine_with_duplicates(engine: Path) -> None:
    payload = {
        "ocr/ABC123/pages/p001.png": b"page-bytes",
        "ocr/ABC123/structure/document_structure.json": b"{}",
        "ocr/ABC123/health/decision_log.jsonl": b"{}",
        "ocr/ABC123/assets/fig1.png": b"img",
        "ocr/ABC123/images/old.png": b"img",
        "ocr/ABC123/index/role-figure.json": b"[]",
        "ocr/ABC123/meta.json": b"{}",
        "ocr/ABC123/source.pdf": b"%PDF",
        "ocr/ABC123/backups/fulltext.pre-rebuild.20240101T000000Z.md": b"SAME",
        "ocr/ABC123/versions/v1/fulltext.md": b"SAME",
        "ocr/ABC123/render/fulltext.md.bak": b"SAME",
        "ocr/ABC123/stray.json": b"{}",
        "backups/snap1.db": b"SAME",
        "trash/20240101T000000Z/deadbeef/fulltext.md": b"SAME",
        "indexes/paperforge.db": b"db-bytes",
        "indexes/paperforge.db.bak-recovery-xyz": b"SAME",
        "indexes/formal-library.json": b"[]",
        "config/domain-collections.json": b"{}",
        "mystery/odd.bin": b"?",
    }
    for rel, data in payload.items():
        _write(engine / rel, data)


class TestClassifyFamily:
    @pytest.mark.parametrize(
        ("rel", "family"),
        [
            ("ocr/K/structure/document_structure.json", "ocr.diagnostics"),
            ("ocr/K/health/decision_log.jsonl", "ocr.diagnostics"),
            ("ocr/K/assets/fig1.png", "ocr.assets"),
            ("ocr/K/images/old.png", "ocr.images_legacy"),
            ("ocr/K/index/role-figure.json", "ocr.index"),
            ("ocr/K/index/result-hash.pending", "ocr.index"),
            ("ocr/K/meta.json", "ocr.metadata"),
            ("ocr/K/raw/source_metadata.json", "ocr.metadata"),
            ("ocr/K/metadata/resolved_metadata.json", "ocr.metadata"),
            ("ocr/K/source.pdf", "ocr.source"),
            ("ocr/K/versions/v1/fulltext.md", "ocr.versions"),
            ("ocr/K/backups/fulltext.pre-rebuild.20240101T000000Z.md", "ocr.backups"),
            ("ocr/K/render/fulltext.md.bak", "ocr.bak"),
            ("ocr/K/stray.json", "unknown"),
            ("backups/snap.db", "global_backups"),
            ("trash/t/id/manifest.json", "trash"),
            ("config/domain-collections.json", "config"),
            ("exports/q.json", "exports"),
            ("indexes/.state-seq.json", "state"),
            ("vault-manifest.json", "state"),
            ("state/reconcile-last-attempts.json", "state"),
            ("indexes/paperforge.db", "indexes.sqlite"),
            ("indexes/paperforge.db-wal", "indexes.sqlite"),
            ("indexes/paperforge.db.bak-recovery-1", "indexes.recovery"),
            ("indexes/formal-library.json", "indexes.other"),
            ("mystery/odd.bin", "unknown"),
        ],
    )
    def test_mapping(self, rel: str, family: str) -> None:
        assert classify_family(rel) == family


class TestFilesCensus:
    def test_detail_families_and_unknown(self, tmp_path: Path) -> None:
        engine = tmp_path / ".paperforge"
        _engine_with_duplicates(engine)
        report = files_census(engine)
        json.dumps(report)  # must stay JSON-serializable
        fams = report["families"]
        assert fams["ocr.versions"] == {"files": 1, "bytes": 4}
        assert fams["ocr.backups"] == {"files": 1, "bytes": 4}
        assert fams["ocr.bak"] == {"files": 1, "bytes": 4}
        assert fams["ocr.assets"] == {"files": 1, "bytes": 3}
        assert fams["ocr.images_legacy"] == {"files": 1, "bytes": 3}
        assert fams["ocr.diagnostics"]["files"] == 2
        assert fams["ocr.source"] == {"files": 1, "bytes": 4}
        assert fams["indexes.sqlite"]["files"] == 1
        assert fams["indexes.other"] == {"files": 1, "bytes": 2}
        assert report["unknown"]["files"] == 2  # stray.json + mystery/odd.bin
        assert report["totals"]["files"] == sum(v["files"] for v in fams.values())

    def test_dedup_theoretical_only(self, tmp_path: Path) -> None:
        engine = tmp_path / ".paperforge"
        _engine_with_duplicates(engine)
        dedup = files_census(engine)["dedup"]
        assert dedup["scope_families"] == list(DEDUP_SCOPE)
        assert dedup["logical_files"] == 6
        assert dedup["unique_files"] == 1
        assert dedup["theoretical_savings_bytes"] == 5 * 4
        assert dedup["files_changed"] == 0
        top = dedup["duplicate_groups"][0]
        assert top["files"] == 6 and top["bytes_each"] == 4
        blob = json.dumps(dedup).lower()
        assert "recoverable" not in blob and "safe to delete" not in blob

    def test_read_only_never_writes(self, tmp_path: Path) -> None:
        engine = tmp_path / ".paperforge"
        _engine_with_duplicates(engine)
        before = {str(p): p.stat().st_size for p in engine.rglob("*") if p.is_file()}
        files_census(engine)
        after = {str(p): p.stat().st_size for p in engine.rglob("*") if p.is_file()}
        assert before == after

    def test_symlink_targets_are_skipped_not_followed(self, tmp_path: Path) -> None:
        engine = tmp_path / ".paperforge"
        _write(engine / "ocr" / "K" / "meta.json", b"{}")
        outside = tmp_path / "outside.bin"
        outside.write_bytes(b"x" * 4096)
        link = engine / "backups" / "evil.bin"
        link.parent.mkdir(parents=True, exist_ok=True)
        try:
            link.symlink_to(outside)
        except OSError:
            pytest.skip("symlinks need privileges on this machine")
        report = files_census(engine)
        assert report["skipped"]["symlinks"] == 1
        assert report["totals"] == {"files": 1, "bytes": 2}

    def test_empty_engine_closes(self, tmp_path: Path) -> None:
        engine = tmp_path / ".paperforge"
        engine.mkdir()
        report = files_census(engine)
        assert report["totals"] == {"files": 0, "bytes": 0}
        assert report["dedup"]["theoretical_savings_bytes"] == 0
        assert report["unknown"] == {"files": 0, "bytes": 0, "examples": []}
        assert os.listdir(engine) == []
