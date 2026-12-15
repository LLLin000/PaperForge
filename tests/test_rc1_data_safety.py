"""RC-1 high-risk data safety acceptance: state-seq writer, prune, runtime install/upgrade invariants."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from paperforge import runtime_installer
from paperforge.runtime_pointer import pointer_dir, publish_pointer, read_pointer
from paperforge.services.state_signal import bump_state_seq_in_dir
from paperforge.worker.prune import prune_orphan_papers
from paperforge.worker.trash import list_trash, restore_trash
from tests.conftest import canonical_test_config

REPO_ROOT = Path(__file__).resolve().parents[1]


def _tree_digest(root: Path) -> dict[str, str]:
    return {
        p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted(root.rglob("*"))
        if p.is_file()
    }


# ── STO-009: state-seq writer monotonic / concurrent / fault-safe ─────────────

def test_state_seq_replace_failure_preserves_previous_file_and_cleans_temp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    idx = tmp_path / "indexes"
    idx.mkdir()
    seq_file = idx / ".state-seq.json"
    previous = {
        "seq": 7,
        "updated_at": "2026-12-15T00:00:00+00:00",
        "reason": "seed",
        "changed_keys": ["K1"],
    }
    seq_file.write_text(json.dumps(previous), encoding="utf-8")
    before = seq_file.read_bytes()

    def fail_replace(_src: str, _dst: str) -> None:
        raise OSError("disk full (injected)")

    monkeypatch.setattr("paperforge.services.state_signal.os.replace", fail_replace)
    with pytest.raises(OSError, match="disk full"):
        bump_state_seq_in_dir(idx, reason="fault-injected", changed_keys=["K2"])

    assert seq_file.read_bytes() == before
    assert list(idx.glob(".state-seq-*.tmp")) == []


def test_state_seq_recovers_from_corrupt_file_with_valid_json(tmp_path: Path) -> None:
    idx = tmp_path / "indexes"
    idx.mkdir()
    seq_file = idx / ".state-seq.json"
    seq_file.write_text("{not-json", encoding="utf-8")

    payload = bump_state_seq_in_dir(idx, reason="recover", changed_keys=["K1"])

    assert payload["seq"] == 1
    parsed = json.loads(seq_file.read_text(encoding="utf-8"))
    assert parsed["seq"] == 1
    assert parsed["reason"] == "recover"
    assert list(idx.glob(".state-seq-*.tmp")) == []


def test_state_seq_is_monotonic_and_valid_across_concurrent_subprocesses(
    tmp_path: Path,
) -> None:
    idx = tmp_path / "indexes"
    idx.mkdir()
    worker = (
        "import sys; from pathlib import Path; "
        "from paperforge.services.state_signal import bump_state_seq_in_dir; "
        "d = Path(sys.argv[1]); "
        "[bump_state_seq_in_dir(d, reason=sys.argv[2], changed_keys=[sys.argv[2]]) for _ in range(8)]"
    )
    env = {**os.environ, "PYTHONPATH": str(REPO_ROOT) + os.pathsep + os.environ.get("PYTHONPATH", "")}
    procs = [
        subprocess.Popen(
            [sys.executable, "-c", worker, str(idx), f"w{i}"],
            cwd=str(REPO_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for i in range(4)
    ]
    for proc in procs:
        stdout, stderr = proc.communicate(timeout=60)
        assert proc.returncode == 0, (stdout, stderr)

    raw = (idx / ".state-seq.json").read_text(encoding="utf-8")
    parsed = json.loads(raw)
    assert parsed["seq"] == 32
    assert parsed["changed_keys"]
    assert list(idx.glob(".state-seq-*.tmp")) == []


# ── LIB-010: prune only proven orphan workspaces, recoverable via trash ──────

def test_prune_keeps_active_and_user_owned_folders_and_trashes_only_orphan(
    tmp_path: Path,
) -> None:
    canonical_test_config(tmp_path)
    lit = tmp_path / "Resources" / "Literature" / "Ortho"
    active = lit / "ACTIVE1 - Active Study"
    orphan = lit / "ORPHAN1 - Orphan Study"
    user_notes = lit / "USRNOTE1 - My own folder"
    for d in (active, orphan, user_notes):
        d.mkdir(parents=True)
    (active / "ACTIVE1.md").write_text("---\nzotero_key: ACTIVE1\n---\n", encoding="utf-8")
    (orphan / "ORPHAN1.md").write_text("---\nzotero_key: ORPHAN1\n---\n", encoding="utf-8")
    (user_notes / "notes.md").write_text("# Personal notes without PaperForge metadata\n", encoding="utf-8")

    result = prune_orphan_papers(
        tmp_path, fresh_keys={"ACTIVE1"}, dry_run=False, allow_empty_keys=False
    )

    assert result["deleted"] == ["ORPHAN1"]
    assert active.is_dir() and (active / "ACTIVE1.md").is_file()
    assert user_notes.is_dir() and (user_notes / "notes.md").is_file()
    assert not orphan.exists()

    records = list_trash(tmp_path)
    assert len(records) == 1
    assert records[0]["paper_key"] == "ORPHAN1"
    restore_trash(tmp_path, records[0]["trash_id"])
    assert orphan.is_dir() and (orphan / "ORPHAN1.md").is_file()


def test_prune_trash_failure_keeps_workspace_in_place(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    canonical_test_config(tmp_path)
    orphan = tmp_path / "Resources" / "Literature" / "Ortho" / "ORPHAN2 - Locked Study"
    orphan.mkdir(parents=True)
    (orphan / "ORPHAN2.md").write_text("---\nzotero_key: ORPHAN2\n---\n", encoding="utf-8")

    def fail_move(*_args, **_kwargs) -> None:
        raise PermissionError("file in use (injected)")

    monkeypatch.setattr("paperforge.worker.trash.move_to_trash_atomic", fail_move)
    result = prune_orphan_papers(tmp_path, fresh_keys={"OTHER"}, dry_run=False)

    assert "ORPHAN2" in result["failed_keys"]
    assert result["deleted"] == []
    assert orphan.is_dir() and (orphan / "ORPHAN2.md").is_file()
    assert list_trash(tmp_path) == []


def test_prune_refuses_empty_key_set_without_deleting(tmp_path: Path) -> None:
    canonical_test_config(tmp_path)
    orphan = tmp_path / "Resources" / "Literature" / "Ortho" / "ORPHAN3 - Unsafe Study"
    orphan.mkdir(parents=True)
    (orphan / "ORPHAN3.md").write_text("---\nzotero_key: ORPHAN3\n---\n", encoding="utf-8")

    result = prune_orphan_papers(tmp_path, fresh_keys=set(), dry_run=False)

    assert result.get("blocked_reason") == "empty_or_incomplete_zotero_keys"
    assert orphan.is_dir()


# ── RT-016 / RT-014: runtime install/reinstall/failure never touches vault ───

def _fake_venv_run(command: list[str], *, cwd: Path | None = None, timeout: int = 300):
    del timeout
    if command[-1] == "--version":
        return subprocess.CompletedProcess(command, 0, "Python 3.12.4\n", "")
    if command[1:3] == ["-m", "venv"]:
        venv_dir = Path(command[-1])
        python = venv_dir / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        python.parent.mkdir(parents=True, exist_ok=True)
        python.write_bytes(b"test interpreter")
        return subprocess.CompletedProcess(command, 0, "", "")
    raise AssertionError(f"unexpected child process: {command!r}")


def _installable(monkeypatch: pytest.MonkeyPatch, version: str = "2.0.37") -> None:
    monkeypatch.setattr(runtime_installer, "_run", _fake_venv_run)
    monkeypatch.setattr(
        runtime_installer,
        "_pip_install",
        lambda python, spec, *, cwd: subprocess.CompletedProcess([str(python)], 0, "", ""),
    )
    monkeypatch.setattr(
        runtime_installer,
        "_fresh_verify",
        lambda python, *, cwd=None: (True, version, None),
    )
    monkeypatch.setattr(runtime_installer, "_vector_imports_ok", lambda python, *, cwd=None: True)
    monkeypatch.setattr(runtime_installer, "_sync_skill_hub_from_candidate", lambda *a, **k: False)


def _seed_user_vault(root: Path) -> Path:
    vault = root / "vault"
    (vault / ".obsidian" / "plugins" / "paperforge").mkdir(parents=True)
    (vault / ".paperforge" / "backups" / "keep-me").mkdir(parents=True)
    (vault / "Resources" / "Literature" / "Ortho" / "K1 - Study").mkdir(parents=True)
    (vault / ".obsidian" / "plugins" / "paperforge" / "data.json").write_text(
        '{"language":"zh","custom_key":42}', encoding="utf-8"
    )
    (vault / ".paperforge" / "paperforge.json").write_text('{"resources_dir":"Resources"}', encoding="utf-8")
    (vault / "Resources" / "Literature" / "Ortho" / "K1 - Study" / "K1.md").write_text(
        "---\nzotero_key: K1\ntags: [user]\n---\nHand-written note\n", encoding="utf-8"
    )
    (vault / ".paperforge" / "backups" / "keep-me" / "backup.txt").write_text("backup", encoding="utf-8")
    return vault


def test_runtime_install_and_reinstall_leave_vault_data_config_backups_intact(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _installable(monkeypatch)
    home = tmp_path / "home"
    vault = _seed_user_vault(tmp_path)
    before = _tree_digest(vault)

    first = runtime_installer.install_runtime(
        expected_version="2.0.37", home=home, base_python="python-test"
    )
    second = runtime_installer.install_runtime(
        expected_version="2.0.37", home=home, base_python="python-test", force=True
    )

    assert first.ok and second.ok
    assert _tree_digest(vault) == before
    pointer = read_pointer(home=home)
    assert pointer is not None
    assert pointer["paperforge_version"] == "2.0.37"


def test_runtime_install_failure_preserves_pointer_and_vault(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _installable(monkeypatch)
    home = tmp_path / "home"
    vault = _seed_user_vault(tmp_path)
    before_vault = _tree_digest(vault)
    old_python = (home / "old-runtime" / ("python.exe" if os.name == "nt" else "bin/python")).resolve()
    old_root = old_python.parent.parent if os.name != "nt" else old_python.parent
    publish_pointer(
        python_path=str(old_python),
        environment_root=str(old_root),
        paperforge_version="2.0.36",
        home=home,
    )
    old_pointer = read_pointer(home=home)

    def fail_publish(**_kwargs):
        raise OSError("disk full while publishing pointer (injected)")

    monkeypatch.setattr(runtime_installer, "publish_pointer", fail_publish)
    with pytest.raises(runtime_installer.RuntimeInstallError) as exc_info:
        runtime_installer.install_runtime(
            expected_version="2.0.37", home=home, base_python="python-test"
        )

    assert exc_info.value.code == "runtime.install_failed"
    assert read_pointer(home=home) == old_pointer
    assert _tree_digest(vault) == before_vault
    leftovers = [p for p in pointer_dir(home).iterdir() if p.name.startswith(".venv-candidate-")]
    assert leftovers == []


def test_runtime_install_reports_directory_error_when_runtime_path_is_blocked(
    tmp_path: Path,
) -> None:
    home = tmp_path / "blocked-home"
    home.mkdir()
    (home / ".paperforge").write_text("not a directory", encoding="utf-8")
    with pytest.raises(runtime_installer.RuntimeInstallError) as exc_info:
        runtime_installer.install_runtime(
            expected_version="2.0.37", home=home, base_python="python-test"
        )
    assert exc_info.value.code == "runtime.directory_failed"


# ── RT-009 / STO-003: legacy vault upgrade preserves user config/library ─────

def test_legacy_vault_upgrade_preserves_user_config_library_annotations_backup(
    tmp_path: Path,
) -> None:
    import sqlite3

    from paperforge.config import load_config
    from paperforge.memory.schema import ensure_schema
    from paperforge.services.vault_upgrade import (
        detect_vault_provenance,
        execute_vault_upgrade,
        rollback_vault_upgrade,
    )

    vault = tmp_path / "legacy_vault"
    legacy_db = vault / "System" / "PaperForge" / "indexes" / "paperforge.db"
    legacy_db.parent.mkdir(parents=True)
    conn = sqlite3.connect(str(legacy_db))
    ensure_schema(conn)
    conn.commit()
    conn.close()
    (vault / "paperforge.json").write_text(
        json.dumps(
            {
                "system_dir": "System",
                "resources_dir": "Resources",
                "base_dir": "Bases",
                "zotero_source_mode": "bbt",
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    user_note = vault / "Resources" / "Literature" / "Ortho" / "KEEP1 - User Study" / "KEEP1.md"
    user_note.parent.mkdir(parents=True)
    user_note_text = "---\nzotero_key: KEEP1\ntags: [important]\n---\n\n## My hand-written synthesis\nKeep me.\n"
    user_note.write_text(user_note_text, encoding="utf-8")
    annotations = user_note.parent / "annotations.jsonl"
    annotations_text = '{"ann_id":"a1","page":1,"comment":"keep annotation"}\n'
    annotations.write_text(annotations_text, encoding="utf-8")
    reading_log = user_note.parent / "reading-log.jsonl"
    reading_log_text = '{"id":"r1","excerpt":"keep reading log"}\n'
    reading_log.write_text(reading_log_text, encoding="utf-8")
    plugin_data = vault / ".obsidian" / "plugins" / "paperforge" / "data.json"
    plugin_data.parent.mkdir(parents=True)
    plugin_data_text = '{"language":"zh","custom_unknown_key":"preserve"}'
    plugin_data.write_text(plugin_data_text, encoding="utf-8")
    backup = vault / "System" / "PaperForge" / "backups" / "user-backup.txt"
    backup.parent.mkdir(parents=True)
    backup.write_text("user backup bytes", encoding="utf-8")

    assert detect_vault_provenance(vault)["needs_upgrade"] is True
    result = execute_vault_upgrade(vault, dry_run=False, fast_cutover=True)
    assert result["applied"] is True, result.get("errors")
    assert load_config(vault).values["system_dir"].value == ".paperforge"

    assert user_note.read_text(encoding="utf-8") == user_note_text
    assert annotations.read_text(encoding="utf-8") == annotations_text
    assert reading_log.read_text(encoding="utf-8") == reading_log_text
    assert plugin_data.read_text(encoding="utf-8") == plugin_data_text
    matches = [p for p in vault.rglob("user-backup.txt") if p.is_file()]
    assert len(matches) == 1
    assert matches[0].read_text(encoding="utf-8") == "user backup bytes"

    rolled_back = rollback_vault_upgrade(vault)
    assert rolled_back is not None
    assert user_note.read_text(encoding="utf-8") == user_note_text
    assert annotations.read_text(encoding="utf-8") == annotations_text
    assert reading_log.read_text(encoding="utf-8") == reading_log_text
    assert plugin_data.read_text(encoding="utf-8") == plugin_data_text
