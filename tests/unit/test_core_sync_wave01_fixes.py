"""Regression unit tests for Wave 0 + Wave 1 Core, Control Plane, Setup/Runtime,
Windows OneDrive Reparse-Point, Sync, Lineage, Repair & Storage fixes."""

from __future__ import annotations

import json
import os
import sqlite3
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from tests.conftest import canonical_test_config


# ---------------------------------------------------------------------------
# 1. Config: lazy filelock, citekey _is_secret_like, STO-015, machine-config
# ---------------------------------------------------------------------------


def test_config_import_does_not_eagerly_import_filelock() -> None:
    """P0: Importing paperforge.config must NOT eagerly load filelock or asyncio."""
    code = (
        "import sys, paperforge.config; "
        "assert 'filelock' not in sys.modules, 'filelock eagerly imported!'; "
        "assert 'asyncio' not in sys.modules, 'asyncio eagerly imported!'"
    )
    proc = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr


def test_config_main_pdf_locks_allow_token_and_secret_citekeys(tmp_path: Path) -> None:
    """P0: Medical/AI citekeys containing 'token'/'secret' must be allowed in ocr_main_pdfs."""
    from paperforge.config import (
        get_main_pdf_lock,
        load_config,
        set_main_pdf_lock,
        validate_config,
    )

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)

    for key in ("vaswani2017_tokenizer", "kim2024_insulin_secretion", "auth_password_study"):
        res = set_main_pdf_lock(vault, key, f"storage:ABCD1234/{key}.pdf")
        assert res.changed is True
        assert get_main_pdf_lock(vault, key) == f"storage:ABCD1234/{key}.pdf"

    assert validate_config(vault).state == "valid"
    load_config(vault)


def test_config_sto015_future_schema_refusal(tmp_path: Path) -> None:
    """P0 STO-015: schema_version > SUPPORTED_SCHEMA_VERSION (int or string) fails closed."""
    from paperforge.config import (
        SUPPORTED_SCHEMA_VERSION,
        ConfigError,
        load_config,
        migrate_config,
        validate_config,
    )

    for idx, raw_ver in enumerate((SUPPORTED_SCHEMA_VERSION + 1, str(SUPPORTED_SCHEMA_VERSION + 1))):
        vault = tmp_path / f"v_{idx}_{raw_ver}"
        vault.mkdir()
        (vault / "paperforge.json").write_text(
            json.dumps({"schema_version": raw_ver, "vault_config": {}}),
            encoding="utf-8",
        )
        val = validate_config(vault)
        assert val.state == "future_schema"
        assert val.errors[0].get("sto") == "STO-015"
        with pytest.raises(ConfigError) as exc:
            load_config(vault)
        assert exc.value.code == "config.future_schema"
        assert exc.value.details.get("sto") == "STO-015"
        with pytest.raises(ConfigError) as exc_mig:
            migrate_config(vault, dry_run=True)
        assert exc_mig.value.code == "config.future_schema"


def test_config_machine_overlay_honors_paperforge_home(tmp_path: Path) -> None:
    """P0: Optional ~/.paperforge/machine-config.json overlays machine-local fields cleanly."""
    from paperforge.config import (
        SOURCE_ENVIRONMENT,
        SOURCE_FILE,
        SOURCE_MACHINE,
        load_config,
        load_machine_config,
        save_machine_config,
    )

    pf_home = tmp_path / "pf_home"
    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault, zotero_data_dir="D:/SyncedWinZotero")

    env = {"PAPERFORGE_HOME": str(pf_home)}
    # Absent machine-config.json -> 100% backward compatible
    snap0 = load_config(vault, env=env)
    assert snap0.values["zotero_data_dir"].value == "D:/SyncedWinZotero"
    assert snap0.values["zotero_data_dir"].source == SOURCE_FILE

    # Global machine-config overlay
    save_machine_config(
        {"zotero_data_dir": "/Users/mac/Zotero", "prefer_cn_mirror": True, "proxy": "http://127.0.0.1:7890"},
        env=env,
    )
    snap1 = load_config(vault, env=env)
    assert snap1.values["zotero_data_dir"].value == "/Users/mac/Zotero"
    assert snap1.values["zotero_data_dir"].source == SOURCE_MACHINE
    mc = load_machine_config(vault, env=env)
    assert mc["prefer_cn_mirror"] is True
    assert mc["proxy"] == "http://127.0.0.1:7890"

    # Per-vault machine-config overlay beats global machine-config
    save_machine_config({"zotero_data_dir": "/Users/mac/VaultSpecificZotero"}, vault=vault, env=env)
    snap2 = load_config(vault, env=env)
    assert snap2.values["zotero_data_dir"].value == "/Users/mac/VaultSpecificZotero"
    assert snap2.values["zotero_data_dir"].source == SOURCE_MACHINE

    # Process env still beats machine-config overlay
    snap3 = load_config(vault, env={**env, "ZOTERO_DATA_DIR": "/env/Zotero"})
    assert snap3.values["zotero_data_dir"].value == "/env/Zotero"
    assert snap3.values["zotero_data_dir"].source == SOURCE_ENVIRONMENT


# ---------------------------------------------------------------------------
# 2. SetupChecker (seedless uv venv) & AgentInstaller (no repo AGENTS.md leak)
# ---------------------------------------------------------------------------


def test_setup_checker_passes_in_seedless_uv_venv_without_pip(tmp_path: Path, monkeypatch) -> None:
    """P0: Seedless uv venv (missing pip) must NOT fail SetupChecker."""
    from paperforge.setup.checker import SetupChecker

    monkeypatch.setattr(
        subprocess,
        "run",
        lambda *a, **kw: subprocess.CompletedProcess(a[0], 1, "", "No module named pip"),
    )
    res = SetupChecker(tmp_path).run()
    assert res.ok is True
    assert res.details["pip_found"] is False
    assert res.details["paperforge_importable"] is True


def test_setup_agent_uses_skill_deploy_ledger_and_never_leaks_repo_agents_md(tmp_path: Path) -> None:
    """P0: AgentInstaller tracks skill digest ledger and never leaks repo AGENTS.md."""
    from paperforge.setup.agent import AgentInstaller

    vault = tmp_path / "user_vault"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge")

    installer = AgentInstaller(vault, agent_type="opencode")
    results = installer.run_all()
    assert all(r.ok for r in results)
    assert (vault / ".agents" / "skills" / "paperforge" / "SKILL.md").is_file()
    assert not (vault / "AGENTS.md").exists(), "Repo-local AGENTS.md leaked into user vault!"

    state_file = vault / ".paperforge" / "indexes" / "skill-deploy-state.json"
    assert state_file.is_file()
    state = json.loads(state_file.read_text(encoding="utf-8"))
    assert state["targets"][".agents/skills"]["deployed_digest"]

    # User-authored AGENTS.md is preserved untouched
    (vault / "AGENTS.md").write_text("# My Personal Vault Guide\n", encoding="utf-8")
    res_cfg = installer.deploy_agent_config()
    assert res_cfg.ok is True
    assert (vault / "AGENTS.md").read_text(encoding="utf-8") == "# My Personal Vault Guide\n"


# ---------------------------------------------------------------------------
# 3. Actions Chain O2 invariant
# ---------------------------------------------------------------------------


def test_chain_o2_failed_papers_scope_without_successful_keys_returns_empty() -> None:
    """P0 O2: Failed PapersScope with successful_keys=None must return [] (not scope.keys)."""
    from paperforge.actions.chain import _successful_keys
    from paperforge.actions.types import PapersScope

    scope = PapersScope(("K1", "K2"))
    failed_none = SimpleNamespace(ok=False, successful_keys=None)
    assert _successful_keys(scope, failed_none) == []

    # Partial success still advances ONLY the explicitly succeeded keys
    partial_ok = SimpleNamespace(ok=False, successful_keys=["K1"])
    assert _successful_keys(scope, partial_ok) == ["K1"]

    # All-or-nothing success still advances full requested scope
    succeeded = SimpleNamespace(ok=True, successful_keys=None)
    assert _successful_keys(scope, succeeded) == ["K1", "K2"]


# ---------------------------------------------------------------------------
# 4. ControlDaemon Win64 ctypes & thread safety
# ---------------------------------------------------------------------------


def test_control_daemon_win64_rss_and_pid_alive() -> None:
    """P0: Win64 ctypes argtypes/restype yield real non-zero RSS and live PID detection."""
    from paperforge.services.control_daemon import get_process_rss_bytes, is_pid_alive

    assert is_pid_alive(os.getpid()) is True
    assert get_process_rss_bytes() > 0


# ---------------------------------------------------------------------------
# 5. core/io.py no os.umask() race
# ---------------------------------------------------------------------------


def test_atomic_io_never_calls_os_umask(tmp_path: Path, monkeypatch) -> None:
    """P0: write_text_atomic / write_bytes_atomic must not call process-global os.umask()."""
    from paperforge.core.io import write_bytes_atomic, write_text_atomic

    def _forbid_umask(_mask):
        raise AssertionError("os.umask() must never be called during atomic writes")

    if hasattr(os, "umask"):
        monkeypatch.setattr(os, "umask", _forbid_umask)

    p1 = tmp_path / "a.txt"
    p2 = tmp_path / "b.bin"
    write_text_atomic(p1, "hello")
    write_bytes_atomic(p2, b"\x00\x01\x02")
    assert p1.read_text(encoding="utf-8") == "hello"
    assert p2.read_bytes() == b"\x00\x01\x02"


# ---------------------------------------------------------------------------
# 6. core/stat_cache.py bounded LRU & dead-thread connection cleanup
# ---------------------------------------------------------------------------


def test_stat_cache_bounded_batch_and_connection_reap(tmp_path: Path, monkeypatch) -> None:
    """P0: batch_stat_cache bounds in-memory entries and reaps dead-thread SQLite connections."""
    from paperforge.core import stat_cache

    cache_dir = tmp_path / "cache"
    monkeypatch.setenv("PAPERFORGE_CACHE_DIR", str(cache_dir))
    stat_cache.reset_stat_cache_connections()
    stat_cache.clear_memory_cache()

    files = []
    old_ts = time.time() - 3600
    for i in range(6):
        f = tmp_path / f"f{i}.bin"
        f.write_bytes(f"payload-{i}".encode("utf-8"))
        os.utime(f, (old_ts, old_ts))
        files.append(f)

    # Populate from a short-lived worker thread to verify connection reaping
    worker_digests: list[str] = []

    def _worker() -> None:
        for f in files:
            worker_digests.append(stat_cache.cached_sha256_hex(f))

    t = threading.Thread(target=_worker)
    t.start()
    t.join(timeout=10)
    assert len(worker_digests) == 6

    stat_cache.clear_memory_cache()
    with stat_cache.batch_stat_cache(max_entries=3):
        bh = getattr(stat_cache._THREAD_STATE, "batch_hashes", None)
        assert bh is not None and len(bh) <= 3
        assert getattr(stat_cache._THREAD_STATE, "batch_hashes_complete", True) is False
        # All 6 entries still resolve cleanly (truncated preload falls back to indexed lookup)
        for idx, f in enumerate(files):
            assert stat_cache.cached_sha256_hex(f) == worker_digests[idx]
        # Dead worker thread's connection should have been reaped when main thread connected
        with stat_cache._LOCK:
            assert t.ident not in stat_cache._POOLED_CONNS_BY_TID

    stat_cache.reset_stat_cache_connections()


# ---------------------------------------------------------------------------
# 7. runtime_uv.py UV_INDEX_URL & runtime_installer.py rollback_runtime
# ---------------------------------------------------------------------------


def test_runtime_uv_honors_uv_index_url(tmp_path: Path, monkeypatch) -> None:
    """P0: uv_pip_install must honor UV_INDEX_URL without overriding with CN mirrors."""
    from paperforge.runtime_uv import uv_pip_install

    monkeypatch.setenv("UV_INDEX_URL", "https://corp.internal/pypi/simple")
    monkeypatch.delenv("PIP_INDEX_URL", raising=False)
    monkeypatch.delenv("PIP_FIND_LINKS", raising=False)

    seen_cmds: list[list[str]] = []

    def _fake_runner(cmd, *, runtime_dir, timeout, extra_env=None):
        seen_cmds.append(list(cmd))
        return subprocess.CompletedProcess(cmd, 0, "", "")

    res = uv_pip_install("uv", tmp_path / "python", "paperforge==2.0.37", runtime_dir=tmp_path, run_fn=_fake_runner)
    assert res.returncode == 0
    assert len(seen_cmds) == 1
    assert "--index-url" not in seen_cmds[0]


def test_runtime_installer_rollback_flips_pointer_to_previous_env(tmp_path: Path, monkeypatch) -> None:
    """P0: rollback_runtime flips pointer.json back to retained keep_previous=1 env after verify."""
    from paperforge import runtime_installer
    from paperforge.runtime_pointer import pointer_dir, publish_pointer, read_pointer

    rdir = pointer_dir(tmp_path)
    prev_env = rdir / ".venv-candidate-old"
    curr_env = rdir / ".venv-candidate-new"
    for env_dir in (prev_env, curr_env):
        py = runtime_installer._managed_python(env_dir)
        py.parent.mkdir(parents=True, exist_ok=True)
        py.write_text("", encoding="utf-8")

    publish_pointer(
        python_path=str(runtime_installer._managed_python(curr_env).resolve()),
        environment_root=str(curr_env.resolve()),
        paperforge_version="2.0.38",
        home=tmp_path,
    )

    monkeypatch.setattr(runtime_installer, "_fresh_verify", lambda py, cwd: (True, "2.0.37", None))
    monkeypatch.setattr(runtime_installer, "_vector_imports_ok", lambda py, cwd: True)
    monkeypatch.setattr(runtime_installer, "_probe_ocr_engine_version", lambda py, cwd: "0.1.5")
    monkeypatch.setattr(runtime_installer, "_sync_skill_hub_from_candidate", lambda cand, home: False)

    res = runtime_installer.rollback_runtime(home=tmp_path)
    assert res.ok is True
    assert res.code == "runtime.rolled_back"
    assert res.paperforge_version == "2.0.37"
    ptr = read_pointer(tmp_path)
    assert ptr is not None
    assert Path(ptr["environment_root"]).resolve() == prev_env.resolve()
    assert ptr.get("ocr_engine_version") == "0.1.5"


# ---------------------------------------------------------------------------
# 8. Windows OneDrive 0x0400 reparse-point & cloud placeholder guards
# ---------------------------------------------------------------------------


def test_onedrive_cloud_reparse_point_not_treated_as_symlink(tmp_path: Path, monkeypatch) -> None:
    """P0: OneDrive Files On-Demand (0x0400 + IO_REPARSE_TAG_CLOUD) must NOT be skipped as symlink."""
    from paperforge.core.fs_safe import (
        FILE_ATTRIBUTE_OFFLINE,
        FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
        FILE_ATTRIBUTE_REPARSE_POINT,
        IO_REPARSE_TAG_MOUNT_POINT,
        IO_REPARSE_TAG_SYMLINK,
        stat_is_cloud_placeholder,
        stat_is_symlink_or_junction,
    )
    from paperforge.pdf_resolver import is_valid_pdf
    from paperforge.services.identity_resolver import is_reparse_or_symlink
    from paperforge.services.storage_backups import _is_reparse as backups_is_reparse
    from paperforge.services.storage_report import _is_reparse as report_is_reparse
    from paperforge.worker.prune import _is_reparse_or_symlink as prune_is_reparse

    onedrive_dir_st = SimpleNamespace(
        st_mode=stat.S_IFDIR | 0o755,
        st_file_attributes=FILE_ATTRIBUTE_REPARSE_POINT,
        st_reparse_tag=0x9000101A,  # IO_REPARSE_TAG_CLOUD_1
        st_size=0,
    )
    junction_st = SimpleNamespace(
        st_mode=stat.S_IFDIR | 0o755,
        st_file_attributes=FILE_ATTRIBUTE_REPARSE_POINT,
        st_reparse_tag=IO_REPARSE_TAG_MOUNT_POINT,
        st_size=0,
    )
    symlink_st = SimpleNamespace(
        st_mode=stat.S_IFLNK | 0o777,
        st_file_attributes=FILE_ATTRIBUTE_REPARSE_POINT,
        st_reparse_tag=IO_REPARSE_TAG_SYMLINK,
        st_size=0,
    )
    cloud_pdf_st = SimpleNamespace(
        st_mode=stat.S_IFREG | 0o644,
        st_file_attributes=FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS | FILE_ATTRIBUTE_OFFLINE,
        st_reparse_tag=0x9000101A,
        st_size=12345,
    )

    assert stat_is_symlink_or_junction(onedrive_dir_st) is False
    assert report_is_reparse(onedrive_dir_st) is False
    assert stat_is_symlink_or_junction(junction_st) is True
    assert report_is_reparse(junction_st) is True
    assert stat_is_symlink_or_junction(symlink_st) is True
    assert stat_is_cloud_placeholder(cloud_pdf_st) is True
    assert stat_is_cloud_placeholder(onedrive_dir_st) is False

    dummy = tmp_path / "OneDriveFolder"
    dummy.mkdir()
    monkeypatch.setattr(os, "lstat", lambda _p: onedrive_dir_st)
    assert is_reparse_or_symlink(dummy) is False
    assert prune_is_reparse(dummy) is False
    assert backups_is_reparse(dummy) is False

    monkeypatch.setattr(os, "lstat", lambda _p: junction_st)
    assert is_reparse_or_symlink(dummy) is True
    assert prune_is_reparse(dummy) is True
    assert backups_is_reparse(dummy) is True

    fake_pdf = tmp_path / "cloud.pdf"
    fake_pdf.write_bytes(b"%PDF-1.4\n")
    monkeypatch.setattr(Path, "stat", lambda self, *a, **kw: cloud_pdf_st if self == fake_pdf else os.stat(self))
    assert is_valid_pdf(fake_pdf) is False


# ---------------------------------------------------------------------------
# 9. repair.py: O(1) single index parse, workspace domain, bare YAML bool
# ---------------------------------------------------------------------------


def test_repair_single_index_parse_workspace_domain_and_bare_yaml_bool(tmp_path: Path, monkeypatch) -> None:
    """P0: repair parses formal-library.json once, resolves workspace domain, writes bare do_ocr: true."""
    import paperforge.worker.repair as repair_mod
    from paperforge.worker._utils import pipeline_paths

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge")
    paths = pipeline_paths(vault)

    # Create 3 workspace notes (<lit>/<domain>/<KEY> - <slug>/<KEY>.md)
    for i in range(3):
        key = f"KEY0000{i}"
        ws = paths["literature"] / "Cardiology" / f"{key} - Study {i}"
        ws.mkdir(parents=True, exist_ok=True)
        (ws / f"{key}.md").write_text(
            f'---\nzotero_key: "{key}"\ndomain: "Cardiology"\nocr_status: "done"\ndo_ocr: false\n---\n\nBody\n',
            encoding="utf-8",
        )

    paths["index"].parent.mkdir(parents=True, exist_ok=True)
    paths["index"].write_text(
        json.dumps({"schema_version": 2, "items": [{"zotero_key": "KEY00000", "ocr_status": "done"}]}),
        encoding="utf-8",
    )

    real_read_json = repair_mod.read_json
    index_reads = {"count": 0}

    def _counting_read_json(p: Path):
        if Path(p) == paths["index"]:
            index_reads["count"] += 1
        return real_read_json(p)

    monkeypatch.setattr(repair_mod, "read_json", _counting_read_json)
    res = repair_mod.run_repair(vault, paths, fix=False)
    assert index_reads["count"] == 1
    assert res["scanned"] == 3
    assert all(d["domain"] == "Cardiology" for d in res["divergent"])

    # Run --fix (mock build_index/refresh_index_entry so we isolate frontmatter write)
    monkeypatch.setattr(repair_mod, "refresh_index_entry", lambda *_a, **_kw: True)
    import paperforge.worker.asset_index as ai_mod

    monkeypatch.setattr(ai_mod, "build_index", lambda *_a, **_kw: 3)
    repair_mod.run_repair(vault, paths, fix=True)

    fixed_text = (paths["literature"] / "Cardiology" / "KEY00000 - Study 0" / "KEY00000.md").read_text(encoding="utf-8")
    assert "\ndo_ocr: true\n" in fixed_text
    assert 'do_ocr: "true"' not in fixed_text


# ---------------------------------------------------------------------------
# 10. lineage.py: no SELECT * FROM body_units / object_units bulk RAM spike
# ---------------------------------------------------------------------------


def test_lineage_bulk_caches_avoid_full_table_unit_load(tmp_path: Path) -> None:
    """P0: _load_lineage_bulk_caches uses SQLite aggregates, never loads full unit tables into RAM."""
    from paperforge.lineage import _load_lineage_bulk_caches, _retrieval_integrity_facts
    from paperforge.retrieval.manifest import (
        HASH_ALGO_VERSION,
        RETRIEVAL_POLICY_VERSION,
        compute_body_units_hash,
    )

    db = tmp_path / "pf.db"
    conn = sqlite3.connect(str(db))
    conn.row_factory = sqlite3.Row
    conn.executescript(
        """
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE body_units (
            unit_id TEXT, paper_id TEXT, node_id TEXT, section_path TEXT,
            section_path_json TEXT, section_level INTEGER, section_title TEXT,
            unit_kind TEXT, part_ordinal INTEGER, unit_text TEXT
        );
        CREATE TABLE object_units (
            unit_id TEXT, paper_id TEXT, node_id TEXT, section_path TEXT,
            section_path_json TEXT, object_kind TEXT, object_label TEXT,
            caption_text TEXT, nearby_body_text TEXT
        );
        """
    )
    keys = [f"PAPER{i:03d}" for i in range(25)]
    unit = {
        "unit_id": "u1",
        "node_id": "n1",
        "section_path": "Intro",
        "section_path_json": '["Intro"]',
        "section_level": 1,
        "section_title": "Intro",
        "unit_kind": "body",
        "part_ordinal": 0,
        "unit_text": "Clinical trial results.",
    }
    b_hash = compute_body_units_hash([unit], RETRIEVAL_POLICY_VERSION)
    for k in keys:
        conn.execute(
            "INSERT INTO body_units VALUES (?,?,?,?,?,?,?,?,?,?)",
            (
                unit["unit_id"], k, unit["node_id"], unit["section_path"],
                unit["section_path_json"], unit["section_level"], unit["section_title"],
                unit["unit_kind"], unit["part_ordinal"], unit["unit_text"],
            ),
        )
        manifest = {
            "body_unit_count": 1,
            "object_unit_count": 0,
            "body_units_hash": b_hash,
            "object_units_hash": "",
            "retrieval_policy_version": RETRIEVAL_POLICY_VERSION,
            "hash_algo_version": HASH_ALGO_VERSION,
            "retrieval_identity": "rid-1",
        }
        conn.execute("INSERT INTO meta VALUES (?, ?)", (f"manifest:{k}", json.dumps(manifest)))
    conn.commit()

    bulk = _load_lineage_bulk_caches(conn, keys, has_lineage_table=False)
    assert bulk["body_units_map"] is None
    assert bulk["object_units_map"] is None
    assert bulk["body_stats_map"]["PAPER000"] == (1, 1)

    facts = _retrieval_integrity_facts(
        conn,
        "PAPER000",
        "current",
        "current",
        "rid-1",
        _manifest_map=bulk["manifest_map"],
        _body_stats_map=bulk["body_stats_map"],
        _object_stats_map=bulk["object_stats_map"],
        _body_hash_cols=bulk["body_hash_cols"],
        _object_hash_cols=bulk["object_hash_cols"],
    )
    assert facts["snapshot_integrity"] == "verified"

    # Tamper count -> fast aggregate pre-check rejects as corrupt
    conn.execute("DELETE FROM body_units WHERE paper_id = 'PAPER001'")
    conn.commit()
    bulk2 = _load_lineage_bulk_caches(conn, keys, has_lineage_table=False)
    facts2 = _retrieval_integrity_facts(
        conn,
        "PAPER001",
        "current",
        "current",
        "rid-1",
        _manifest_map=bulk2["manifest_map"],
        _body_stats_map=bulk2["body_stats_map"],
        _object_stats_map=bulk2["object_stats_map"],
    )
    assert facts2["snapshot_integrity"] == "corrupt"
    conn.close()


# ---------------------------------------------------------------------------
# 11. storage_backups.py real VaultOperationLock & pdf_resolver auto_detect
# ---------------------------------------------------------------------------


def test_storage_backups_acquires_real_vault_operation_lock(tmp_path: Path, monkeypatch) -> None:
    """P0: storage_backups.quarantine_historical_backups uses real VaultOperationLock."""
    from paperforge.services.storage_backups import quarantine_historical_backups
    from paperforge.services.vault_engine import VaultOperationConflictError
    from tests.unit.test_storage_backups_cleanup import _make_healthy_migrated_vault

    vault = tmp_path / "vault_locked"
    _make_healthy_migrated_vault(vault)

    class _BusyLock:
        def __init__(self, *a, **kw):
            pass

        def __enter__(self):
            raise VaultOperationConflictError("locked by sync", operation="sync", holder_pid=99999)

        def __exit__(self, *a):
            return False

    monkeypatch.setattr("paperforge.services.vault_engine.VaultOperationLock", _BusyLock)
    res = quarantine_historical_backups(vault)
    assert res["applied"] is False
    assert res["blocked_code"] == "backup_cleanup.vault_busy"


def test_pdf_resolver_local_zotero_autodetect_uses_real_symbol(tmp_path: Path, monkeypatch) -> None:
    """P0: pdf_resolver._cached_local_zotero_dir calls auto_detect_zotero_data_dir cleanly."""
    from paperforge import pdf_resolver

    pdf_resolver._cached_local_zotero_dir.cache_clear()
    monkeypatch.setattr(
        "paperforge.adapters.zotero_sqlite.auto_detect_zotero_data_dir",
        lambda: tmp_path,
    )
    assert pdf_resolver._cached_local_zotero_dir() == tmp_path
    pdf_resolver._cached_local_zotero_dir.cache_clear()


# ---------------------------------------------------------------------------
# 12. zotero_sqlite.py libraryID isolation (exclude Group Libraries & RSS Feeds)
# ---------------------------------------------------------------------------


def test_zotero_sqlite_filters_out_group_libraries_and_rss_feeds(tmp_path: Path) -> None:
    """P0: Group Libraries and RSS Feeds must not bleed into Personal Library sync."""
    from paperforge.adapters.zotero_sqlite import (
        build_bbt_export_documents_from_sqlite,
        list_zotero_collections,
    )

    zdir = tmp_path / "ZoteroLib"
    zdir.mkdir()
    conn = sqlite3.connect(str(zdir / "zotero.sqlite"))
    conn.executescript(
        """
        CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT NOT NULL);
        CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
        CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, libraryID INTEGER, key TEXT);
        CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
        CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
        CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
        CREATE TABLE itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER);
        CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER);
        CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT);
        CREATE TABLE itemCreators (itemID INTEGER, creatorID INTEGER, creatorTypeID INTEGER, orderIndex INTEGER);
        CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT, parentCollectionID INTEGER, libraryID INTEGER, key TEXT);
        CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY);
        CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER);
        CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);

        INSERT INTO libraries VALUES (1, 'user'), (2, 'group'), (3, 'feed');
        INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'webpage');
        INSERT INTO items VALUES
            (10, 1, 1, 'USERKEY1'),
            (20, 1, 2, 'GRPKEY01'),
            (30, 2, 3, 'FEEDKEY1');
        INSERT INTO fields VALUES (1, 'title');
        INSERT INTO itemDataValues VALUES (1, 'My Personal Paper'), (2, 'Shared Group Paper'), (3, 'RSS Feed Post');
        INSERT INTO itemData VALUES (10, 1, 1), (20, 1, 2), (30, 1, 3);
        INSERT INTO collections VALUES
            (100, 'PersonalCol', NULL, 1, 'COLUSER1'),
            (200, 'GroupCol', NULL, 2, 'COLGRP01');
        INSERT INTO collectionItems VALUES (100, 10), (200, 20);
        """
    )
    conn.commit()
    conn.close()

    listed = list_zotero_collections(zdir)
    assert listed["total_papers"] == 1
    assert [c["key"] for c in listed["collections"]] == ["COLUSER1"]

    docs = build_bbt_export_documents_from_sqlite(zdir, selected_collections=["*"], domain_mode="unified")
    keys = [it["key"] for it in docs["Literature"]["items"]]
    assert keys == ["USERKEY1"]


# ---------------------------------------------------------------------------
# 13. asset_index.py: broken fence fail-closed, export_hash preserved, multi-collection
# ---------------------------------------------------------------------------


def test_asset_index_broken_frontmatter_preserves_body_and_multi_collection_and_export_hash(tmp_path: Path) -> None:
    """P0: Broken frontmatter preserves body, multi-collection aggregates, refresh keeps export_hash."""
    from paperforge.worker import asset_index
    from paperforge.worker._utils import pipeline_paths

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge", zotero_source_mode="bbt")
    paths = pipeline_paths(vault)
    paths["exports"].mkdir(parents=True, exist_ok=True)

    # Same paper in two domain exports (Cardiology & AI)
    for dom, col_key, col_name in (("AI", "COLAI001", "AI"), ("Cardiology", "COLCA001", "Cardiology")):
        doc = {
            "collections": {col_key: {"key": col_key, "name": col_name, "items": ["MULTI001"], "collections": []}},
            "items": [
                {
                    "key": "MULTI001",
                    "itemType": "journalArticle",
                    "title": "AI in Cardiology",
                    "creators": [{"creatorType": "author", "firstName": "A", "lastName": "Lin"}],
                    "date": "2025",
                    "collections": [col_key],
                    "attachments": [],
                }
            ],
        }
        (paths["exports"] / f"{dom}.json").write_text(json.dumps(doc), encoding="utf-8")

    # Pre-create workspace note with BROKEN frontmatter fence and valuable user prose
    ws = paths["literature"] / "AI" / "MULTI001 - AI in Cardiology"
    ws.mkdir(parents=True, exist_ok=True)
    note_path = ws / "MULTI001.md"
    broken_user_text = "---\nzotero_key: MULTI001\ntitle: broken fence without closing dashes\n\nMy precious clinical notes must NEVER be wiped!\n"
    note_path.write_text(broken_user_text, encoding="utf-8")

    count = asset_index.build_index(vault, force_rebuild=True)
    assert count == 1

    # 1. Broken frontmatter fence: user note preserved verbatim!
    assert note_path.read_text(encoding="utf-8") == broken_user_text

    # 2. Multi-collection membership aggregated from BOTH exports
    env = asset_index.read_index(vault)
    assert env is not None
    orig_hash = env["export_hash"]
    assert orig_hash
    entry = env["items"][0]
    assert set(entry["collections"]) >= {"AI", "Cardiology"}
    assert "broken_frontmatter_fence" in (entry.get("health", {}).get("warnings") or [])

    # 3. refresh_index_entry preserves export_hash!
    assert asset_index.refresh_index_entry(vault, "MULTI001") is True
    env_after = asset_index.read_index(vault)
    assert env_after is not None
    assert env_after["export_hash"] == orig_hash
    assert set(env_after["items"][0]["collections"]) >= {"AI", "Cardiology"}


# ---------------------------------------------------------------------------
# 14. paper_meta.py diff-guard avoids unchanged rewrites
# ---------------------------------------------------------------------------


def test_paper_meta_diff_guard_skips_unchanged_rewrite(tmp_path: Path, monkeypatch) -> None:
    """P0: write_paper_meta skips disk write & fsync when semantic fields are unchanged."""
    from paperforge.core import io as core_io
    from paperforge.worker.paper_meta import write_paper_meta

    ws = tmp_path / "ws"
    entry = {"zotero_key": "K1", "ocr_status": "pending", "lifecycle": "indexed", "next_step": "ocr"}
    p = write_paper_meta(ws, entry, paperforge_version="2.0.37")
    first_text = p.read_text(encoding="utf-8")

    writes = {"count": 0}
    real_write = core_io.write_json_atomic

    def _counting_write(path, data):
        writes["count"] += 1
        return real_write(path, data)

    monkeypatch.setattr(core_io, "write_json_atomic", _counting_write)
    write_paper_meta(ws, entry, paperforge_version="2.0.37")
    assert writes["count"] == 0
    assert p.read_text(encoding="utf-8") == first_text

    # Semantic change triggers rewrite
    write_paper_meta(ws, {**entry, "ocr_status": "done"}, paperforge_version="2.0.37")
    assert writes["count"] == 1


# ---------------------------------------------------------------------------
# 15. sync_service.py: 0 snapshots on clean fastpath hit, 1 snapshot on miss
# ---------------------------------------------------------------------------


def test_sync_service_single_snapshot_and_zero_backup_fastpath(tmp_path: Path, monkeypatch) -> None:
    """P1: Sync takes 1 SQLite snapshot on full run and 0 snapshots on clean fastpath hit."""
    from paperforge.adapters import zotero_sqlite
    from paperforge.services.sync_service import SyncService
    from paperforge.services.vault_engine import ensure_current_vault_manifest
    from tests.unit.test_zotero_sqlite_and_journal_metrics import _create_mock_zotero_dir

    zdir = _create_mock_zotero_dir(tmp_path)
    vault = tmp_path / "vault_fp"
    vault.mkdir()
    canonical_test_config(
        vault,
        system_dir=".paperforge",
        zotero_data_dir=str(zdir),
        zotero_source_mode="sqlite",
        domain_mode="per_collection",
        zotero_selected_collections='["COLTOP01"]',
    )
    ensure_current_vault_manifest(vault)

    snap_calls = {"count": 0}
    real_open_snap = zotero_sqlite.open_zotero_snapshot_ro

    def _counting_snap(d: Path):
        snap_calls["count"] += 1
        return real_open_snap(d)

    monkeypatch.setattr(zotero_sqlite, "open_zotero_snapshot_ro", _counting_snap)

    svc = SyncService(vault)
    # Full sync (fastpath miss): MUST take at most 1 snapshot (down from 3x!)
    r1 = svc.run(json_output=True)
    assert r1.ok is True
    assert snap_calls["count"] == 1

    # Clean second sync (fastpath hit): MUST take 0 snapshots and NOT scandir zotero_dir/storage/*/*
    snap_calls["count"] = 0
    storage_dir = (zdir / "storage").resolve()
    real_scandir = os.scandir

    def _guard_scandir(path="."):
        p = Path(path).resolve()
        if p == storage_dir or storage_dir in p.parents:
            raise AssertionError(f"Unexpected recursive scandir inside Zotero storage on clean fastpath: {p}")
        return real_scandir(path)

    monkeypatch.setattr(os, "scandir", _guard_scandir)
    r2 = svc.run(json_output=True)
    assert r2.ok is True
    assert snap_calls["count"] == 0
