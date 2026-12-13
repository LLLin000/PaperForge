from __future__ import annotations

import errno
import json
import shutil
from types import SimpleNamespace

import pytest

from paperforge.core.io import (
    MIN_FREE_SPACE_HEADROOM_BYTES,
    read_json,
    require_free_space,
    write_bytes_atomic,
    write_json,
    write_json_atomic,
    write_text_atomic,
)


def _fake_disk_usage(free: int):
    def _usage(path):
        return SimpleNamespace(total=free, used=0, free=free)

    return _usage


def test_write_json_atomic_creates_parent_dirs(tmp_path):
    path = tmp_path / "nested" / "state.json"

    write_json_atomic(path, {"ok": True})

    assert path.exists()
    assert read_json(path) == {"ok": True}


def test_write_json_atomic_replaces_existing_file(tmp_path):
    path = tmp_path / "state.json"
    path.write_text(json.dumps({"old": True}), encoding="utf-8")

    write_json_atomic(path, {"new": True})

    assert read_json(path) == {"new": True}
    assert not path.with_suffix(".json.tmp").exists()


def test_write_json_uses_atomic_writer(tmp_path):
    path = tmp_path / "state.json"

    write_json(path, {"value": 1})

    assert read_json(path) == {"value": 1}
    assert not path.with_suffix(".json.tmp").exists()


def test_require_free_space_raises_enospc_when_low(monkeypatch, tmp_path):
    monkeypatch.setattr(shutil, "disk_usage", _fake_disk_usage(10))

    with pytest.raises(OSError) as excinfo:
        require_free_space(tmp_path / "out.bin", required_bytes=100)

    assert excinfo.value.errno == errno.ENOSPC
    assert "No space left" in str(excinfo.value)


def test_require_free_space_passes_at_exact_boundary(monkeypatch, tmp_path):
    exact = 100 + MIN_FREE_SPACE_HEADROOM_BYTES
    monkeypatch.setattr(shutil, "disk_usage", _fake_disk_usage(exact))

    require_free_space(tmp_path / "out.bin", required_bytes=100)
    require_free_space(tmp_path, required_bytes=0)


def test_require_free_space_zero_free_fails_even_for_zero_required(monkeypatch, tmp_path):
    monkeypatch.setattr(shutil, "disk_usage", _fake_disk_usage(0))

    with pytest.raises(OSError) as excinfo:
        require_free_space(tmp_path / "out.bin", required_bytes=0)

    assert excinfo.value.errno == errno.ENOSPC


def test_tiny_atomic_write_still_lands_when_payload_fits(monkeypatch, tmp_path):
    # Below the bulk headroom but at/above payload size: recovery writes pass.
    monkeypatch.setattr(
        shutil, "disk_usage", _fake_disk_usage(MIN_FREE_SPACE_HEADROOM_BYTES - 1)
    )
    path = tmp_path / "cfg.json"

    write_text_atomic(path, "{}")

    assert path.read_text(encoding="utf-8") == "{}"


def test_require_free_space_uses_nearest_existing_ancestor(monkeypatch, tmp_path):
    seen = []

    def _usage(path):
        seen.append(str(path))
        return SimpleNamespace(total=0, used=0, free=5)

    monkeypatch.setattr(shutil, "disk_usage", _usage)

    with pytest.raises(OSError):
        require_free_space(tmp_path / "a" / "b" / "c.json", required_bytes=50)

    assert seen == [str(tmp_path)]


def test_write_text_atomic_refuses_before_creating_anything(monkeypatch, tmp_path):
    monkeypatch.setattr(shutil, "disk_usage", _fake_disk_usage(1))
    path = tmp_path / "nested" / "note.md"

    with pytest.raises(OSError) as excinfo:
        write_text_atomic(path, "hello world, needs more than one byte")

    assert excinfo.value.errno == errno.ENOSPC
    assert not path.exists()
    assert not (tmp_path / "nested").exists()


def test_write_bytes_atomic_preserves_existing_file_when_low(monkeypatch, tmp_path):
    monkeypatch.setattr(shutil, "disk_usage", _fake_disk_usage(1))
    path = tmp_path / "data.bin"
    path.write_bytes(b"old-content")

    with pytest.raises(OSError):
        write_bytes_atomic(path, b"x" * 100)

    assert path.read_bytes() == b"old-content"
    assert list(tmp_path.glob("*.tmp")) == []
