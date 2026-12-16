from __future__ import annotations

import argparse
import json
from pathlib import Path

from paperforge.worker._utils import pipeline_paths
from tests.conftest import canonical_test_config

KEY = "FINAL123"


def _note_text(*, complete: bool) -> str:
    deep = (
        "## 🔍 精读\n\n"
        "- **Clarity**（清晰度）：方法和结论清楚。\n\n"
        "**Figure 导读**\n"
        "- Figure 1：展示研究流程。\n\n"
        "**遗留问题**\n"
        "- 外部队列验证仍需补充。\n"
        if complete
        else "## 🔍 精读\n\n（待补充）\n"
    )
    return (
        "---\n"
        f'zotero_key: "{KEY}"\n'
        'deep_reading_status: "pending"\n'
        "---\n\n"
        "# Finalize test\n\n"
        + deep
    )


def _make_vault(tmp_path: Path, *, complete: bool) -> tuple[Path, Path]:
    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault, system_dir="CustomSystem")
    literature = pipeline_paths(vault)["literature"]
    note = literature / "domain" / f"{KEY} - Finalize test.md"
    note.parent.mkdir(parents=True)
    note.write_text(_note_text(complete=complete), encoding="utf-8")
    return vault, note


def _args(vault: Path) -> argparse.Namespace:
    return argparse.Namespace(
        vault=str(vault),
        vault_path=vault,
        zotero_key=KEY,
        json=True,
    )


def test_deep_finalize_updates_note_and_emits_one_json_result(tmp_path, monkeypatch, capsys):
    from paperforge.commands.finalize import run

    vault, note = _make_vault(tmp_path, complete=True)
    monkeypatch.setattr(
        "paperforge.worker.asset_index.refresh_index_entry",
        lambda _vault, _key: True,
    )

    assert run(_args(vault)) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["data"]["content_validated"] is True
    assert payload["data"]["note_updated"] is True
    assert payload["data"]["index_refreshed"] is True
    assert 'deep_reading_status: "done"' in note.read_text(encoding="utf-8")


def test_deep_finalize_cli_dispatches_real_command(tmp_path, monkeypatch, capsys):
    from paperforge.cli import main

    vault, note = _make_vault(tmp_path, complete=True)
    monkeypatch.setattr(
        "paperforge.worker.asset_index.refresh_index_entry",
        lambda _vault, _key: True,
    )

    assert main(["--vault", str(vault), "deep-finalize", KEY, "--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["command"] == "deep-finalize"
    assert payload["data"]["note_path"] == str(note.relative_to(vault)).replace("\\", "/")


def test_deep_finalize_refuses_incomplete_content_without_writing(tmp_path, monkeypatch, capsys):
    from paperforge.commands.finalize import run

    vault, note = _make_vault(tmp_path, complete=False)
    before = note.read_bytes()
    monkeypatch.setattr(
        "paperforge.worker.asset_index.refresh_index_entry",
        lambda _vault, _key: (_ for _ in ()).throw(AssertionError("index must not refresh")),
    )

    assert run(_args(vault)) == 1
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is False
    assert "incomplete" in payload["error"]["message"]
    assert note.read_bytes() == before


def test_deep_finalize_resolves_note_in_o1_via_formal_library_without_rglob(
    tmp_path, monkeypatch, capsys
):
    from paperforge.commands.finalize import run
    from paperforge.worker.asset_index import atomic_write_index, build_envelope, get_index_path

    vault, note = _make_vault(tmp_path, complete=True)
    rel_note = str(note.relative_to(vault)).replace("\\", "/")
    atomic_write_index(
        get_index_path(vault),
        build_envelope([{"zotero_key": KEY, "main_note_path": rel_note}]),
    )

    monkeypatch.setattr(
        "paperforge.core.fs_safe.safe_rglob",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            AssertionError("safe_rglob must not run when formal-library.json resolves the note")
        ),
    )
    monkeypatch.setattr(
        "paperforge.worker.asset_index.refresh_index_entry",
        lambda _vault, _key: True,
    )

    assert run(_args(vault)) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["data"]["note_path"] == rel_note
    assert 'deep_reading_status: "done"' in note.read_text(encoding="utf-8")


def test_deep_finalize_resolves_note_in_o1_via_sqlite_without_rglob(
    tmp_path, monkeypatch, capsys
):
    from paperforge.commands.finalize import run
    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.memory.schema import CREATE_PAPERS

    vault, note = _make_vault(tmp_path, complete=True)
    rel_note = str(note.relative_to(vault)).replace("\\", "/")
    db_path = get_memory_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = get_connection(db_path)
    try:
        conn.execute(CREATE_PAPERS)
        conn.execute(
            "INSERT INTO papers (zotero_key, title, main_note_path) VALUES (?, ?, ?)",
            (KEY, "Finalize test", rel_note),
        )
        conn.commit()
    finally:
        conn.close()

    monkeypatch.setattr(
        "paperforge.core.fs_safe.safe_rglob",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            AssertionError("safe_rglob must not run when SQLite resolves the note")
        ),
    )
    monkeypatch.setattr(
        "paperforge.worker.asset_index.refresh_index_entry",
        lambda _vault, _key: True,
    )

    assert run(_args(vault)) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["data"]["note_path"] == rel_note


def test_deep_finalize_ignores_vault_escaping_index_path_and_falls_back(
    tmp_path, monkeypatch, capsys
):
    from paperforge.commands.finalize import run
    from paperforge.worker.asset_index import atomic_write_index, build_envelope, get_index_path

    vault, note = _make_vault(tmp_path, complete=True)
    outside = tmp_path / "outside.md"
    outside.write_text(_note_text(complete=True), encoding="utf-8")
    atomic_write_index(
        get_index_path(vault),
        build_envelope([{"zotero_key": KEY, "main_note_path": "../outside.md"}]),
    )
    monkeypatch.setattr(
        "paperforge.worker.asset_index.refresh_index_entry",
        lambda _vault, _key: True,
    )

    assert run(_args(vault)) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["data"]["note_path"] == str(note.relative_to(vault)).replace("\\", "/")
    assert 'deep_reading_status: "pending"' in outside.read_text(encoding="utf-8")
