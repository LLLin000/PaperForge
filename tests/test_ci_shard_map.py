"""The CI shard map must stay a partition of the suite.

`scripts/ci_shard.py` splits the full-suite job; if a new test file is added
without regenerating `tests/ci-shards.json`, that file is collected by no CI
job and gating silently stops. This test is the guard: it fails with the exact
command to run.
"""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MAP_PATH = REPO_ROOT / "tests" / "ci-shards.json"


def _tracked() -> set[str] | None:
    proc = subprocess.run(
        ["git", "-C", str(REPO_ROOT), "ls-files", "-z", "--", "tests"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return None
    return {path for path in proc.stdout.split("\0") if path}


def _suite_files() -> set[str]:
    tracked = _tracked()
    return {
        p.relative_to(REPO_ROOT).as_posix()
        for p in (REPO_ROOT / "tests").rglob("test_*.py")
        if "__pycache__" not in p.parts
        and (tracked is None or p.relative_to(REPO_ROOT).as_posix() in tracked)
        and not p.relative_to(REPO_ROOT).as_posix().startswith(
            ("tests/e2e/", "tests/audit/", "tests/chaos/", "tests/harness/")
        )
    }


def _map() -> dict[str, int]:
    return json.loads(MAP_PATH.read_text(encoding="utf-8"))["files"]


def test_map_covers_every_suite_file() -> None:
    mapping = _map()
    missing = sorted(_suite_files() - set(mapping))
    assert not missing, (
        "tests/ci-shards.json does not assign these files to a shard; run "
        "`python scripts/ci_shard.py --write` and commit the result:\n  "
        + "\n  ".join(missing)
    )


def test_map_names_no_stale_file() -> None:
    stale = sorted(set(_map()) - _suite_files())
    assert not stale, (
        "tests/ci-shards.json lists files that no longer exist; run "
        "`python scripts/ci_shard.py --write`:\n  " + "\n  ".join(stale)
    )


def test_shard_indices_are_in_range() -> None:
    data = json.loads(MAP_PATH.read_text(encoding="utf-8"))
    shard_count = int(data["shards"])
    expected = set(range(shard_count))
    indices = set(data["files"].values())
    assert indices <= expected, f"unexpected shard indices: {sorted(indices)}"
    assert indices == expected, "one or more shards are empty; rebalance the map"


def test_shards_are_balanced_by_file_count() -> None:
    data = json.loads(MAP_PATH.read_text(encoding="utf-8"))
    shard_count = int(data["shards"])
    counts = {i: 0 for i in range(shard_count)}
    for shard in data["files"].values():
        counts[shard] += 1
    small, large = min(counts.values()), max(counts.values())
    assert large - small <= max(10, large * 0.1), (
        f"shards are lopsided: {counts}; regenerate with `--write --of {shard_count}`"
    )


def test_shard_count_matches_ci_workflow() -> None:
    import re
    import yaml

    workflow = yaml.safe_load((REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8"))
    job = workflow["jobs"]["python-suite"]
    matrix_shards = list(job["strategy"]["matrix"]["shard"])
    data = json.loads(MAP_PATH.read_text(encoding="utf-8"))
    map_shards = int(data["shards"])
    assert map_shards == len(matrix_shards), (
        f"tests/ci-shards.json has shards={map_shards}, but ci.yml python-suite matrix has "
        f"{len(matrix_shards)} shards ({matrix_shards})"
    )
    scripts = "\n".join(str(step.get("run") or "") for step in job.get("steps") or [])
    of_matches = [int(m) for m in re.findall(r"scripts/ci_shard\.py\b[^\n]*--of\s+(\d+)", scripts)]
    assert of_matches and all(n == map_shards for n in of_matches), (
        f"ci.yml --of values {of_matches} disagree with tests/ci-shards.json shards={map_shards}"
    )


def test_ci_shard_select_honors_of_and_rejects_mismatch(tmp_path: Path, capsys) -> None:
    import importlib.util

    spec = importlib.util.spec_from_file_location("ci_shard", REPO_ROOT / "scripts" / "ci_shard.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    data = json.loads(MAP_PATH.read_text(encoding="utf-8"))
    map_shards = int(data["shards"])
    assert mod.DEFAULT_SHARDS == map_shards

    # Mismatched --of must fail closed (never write an empty argfile).
    bad_file = tmp_path / "bad.txt"
    rc = mod.select(0, map_shards + 1, str(bad_file))
    assert rc == 2
    assert not bad_file.exists()
    assert "--of" in capsys.readouterr().err

    # Out-of-range shard index must fail closed.
    assert mod.select(map_shards, map_shards, str(bad_file)) == 2
    assert mod.select(-1, map_shards, str(bad_file)) == 2
    assert not bad_file.exists()

    # Valid shards partition the full suite cleanly with non-empty argfiles.
    seen: list[str] = []
    for idx in range(map_shards):
        argfile = tmp_path / f"shard-{idx}.txt"
        assert mod.select(idx, map_shards, str(argfile)) == 0
        lines = [line.strip() for line in argfile.read_text(encoding="utf-8").splitlines() if line.strip()]
        assert lines, f"shard {idx} produced empty argfile"
        seen.extend(lines)
    assert len(seen) == len(set(seen))
    assert set(seen) == set(data["files"])


def test_ci_jobs_wire_companion_paperforge_ocr_wheel() -> None:
    import yaml

    workflow = yaml.safe_load((REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8"))
    jobs = workflow["jobs"]
    expected_jobs = (
        "j-matrix",
        "python-suite",
        "e2e-tests",
        "obsidian-e2e",
        "obsidian-settings-matrix",
        "cli-acceptance",
        "cli-acceptance-heavy",
    )
    for name in expected_jobs:
        scripts = "\n".join(str(step.get("run") or "") for step in jobs[name].get("steps") or [])
        assert "ocr-engine.lock.json" in scripts, (
            f"CI job {name!r} does not install the locked companion paperforge-ocr wheel"
        )
