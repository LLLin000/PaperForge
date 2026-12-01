import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
PATH = ROOT / "scripts" / "dev" / "storage_census_sample.py"
SPEC = importlib.util.spec_from_file_location("storage_census_sample", PATH)
assert SPEC and SPEC.loader
SCS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SCS)


def _row(i, with_obs=True):
    row = {"paper_id": "P", "page": i, "block_id": f"b{i}",
           "text": "repetitive content " * 20}
    if with_obs:
        row["raw_observation"] = {"raw_label": "text", "blob": "x" * 200}
    return row


def _make_paper(ocr, key, nrows, scale=1):
    base = ocr / key
    (base / "json").mkdir(parents=True)
    (base / "canonical").mkdir(parents=True)
    (base / "structure").mkdir(parents=True)
    (base / "json" / "result.json").write_text(
        json.dumps({"key": key, "pages": [{"n": i} for i in range(nrows * scale)]}),
        encoding="utf-8")
    (base / "canonical" / "blocks.raw.jsonl").write_text(
        "\n".join(json.dumps(_row(i, with_obs=False)) for i in range(nrows)) + "\n",
        encoding="utf-8")
    (base / "structure" / "blocks.structured.jsonl").write_text(
        "\n".join(json.dumps(_row(i)) for i in range(nrows)) + "\n",
        encoding="utf-8")


def _fixture_engine(tmp_path):
    ocr = tmp_path / "engine" / "ocr"
    _make_paper(ocr, "AAA", 5)
    _make_paper(ocr, "MMM", 40)
    _make_paper(ocr, "ZZZ", 200)
    partial = ocr / "NOPART"
    (partial / "json").mkdir(parents=True)
    (partial / "json" / "result.json").write_text('{"key": "NOPART"}', encoding="utf-8")
    (ocr / "EMPTY").mkdir(parents=True)
    (ocr / "notes.txt").write_text("junk", encoding="utf-8")
    return tmp_path / "engine"


def _scrub(report):
    scrubbed = json.loads(json.dumps(report))

    def _drop(node):
        if isinstance(node, dict):
            for k in ("seconds",):
                node.pop(k, None)
            for v in node.values():
                _drop(v)
        elif isinstance(node, list):
            for v in node:
                _drop(v)

    _drop(scrubbed)
    return scrubbed


def test_sample_census_json_serializable_and_deterministic(tmp_path):
    engine = _fixture_engine(tmp_path)
    before = {str(p): (p.stat().st_mtime_ns, p.stat().st_size)
              for p in engine.rglob("*") if p.is_file()}
    first = SCS.sample_census(engine, 2)
    json.dumps(first)  # must not raise
    after = {str(p): (p.stat().st_mtime_ns, p.stat().st_size)
             for p in engine.rglob("*") if p.is_file()}
    assert before == after  # read-only: no writes into the engine
    second = SCS.sample_census(engine, 2)
    assert _scrub(first) == _scrub(second)
    assert first["available"] is True


def test_size_stratification_covers_extremes(tmp_path):
    engine = _fixture_engine(tmp_path)
    report = SCS.sample_census(engine, 2)
    assert report["papers_eligible"] == 4  # EMPTY + notes.txt excluded
    assert report["skipped_symlinks"] == []
    assert report["sampled_keys"][0] == "NOPART"  # smallest first
    assert report["sampled_keys"][-1] == "ZZZ"  # largest last
    full = SCS.sample_census(engine, 50)
    assert len(full["sampled_keys"]) == 4
    assert SCS.sample_census(engine, 0)["sampled_keys"] == []


def test_sample_size_one_picks_median(tmp_path):
    engine = _fixture_engine(tmp_path)
    report = SCS.sample_census(engine, 1)
    # size order: NOPART < AAA < MMM < ZZZ; n=4 -> idx 2 -> MMM
    assert report["sampled_keys"] == ["MMM"]
    assert report["strata"]["count"] == 1


def test_missing_ocr_dir_structured_unavailable(tmp_path):
    report = SCS.sample_census(tmp_path / "nope", 10)
    json.dumps(report)  # must not raise
    assert report["available"] is False
    assert report["ocr_root"] is None
    assert "no OCR root" in report["reason"]
    assert report["sampled_keys"] == []
    assert report["papers"] == []
    assert report["totals"]["zstd_l3_bytes"] is None
    assert report["totals"]["zstd_l6_bytes"] is None
    assert report["totals"]["original_bytes"] == 0


def test_symlink_papers_skipped(tmp_path):
    engine = _fixture_engine(tmp_path)
    link = engine / "ocr" / "AAAA_LINK"
    try:
        link.symlink_to(engine / "ocr" / "ZZZ", target_is_directory=True)
    except OSError:
        pytest.skip("symlinks unavailable")
    report = SCS.sample_census(engine, 50)
    assert "AAAA_LINK/" in report["skipped_symlinks"]
    assert "AAAA_LINK" not in report["sampled_keys"]
    assert report["papers_eligible"] == 4

def test_intermediate_dir_symlink_not_followed(tmp_path):
    engine = _fixture_engine(tmp_path)
    paper = engine / "ocr" / "AAA"
    real_json = paper / "json"
    staged = tmp_path / "staged_json"
    staged.mkdir()
    (staged / "result.json").write_text('{"key": "AAA", "evil": true}', encoding="utf-8")
    backup = tmp_path / "json_backup"
    real_json.rename(backup)
    try:
        (paper / "json").symlink_to(staged, target_is_directory=True)
    except OSError:
        backup.rename(real_json)
        pytest.skip("symlinks unavailable")
    report = SCS.sample_census(engine, 50)
    row = {r["key"]: r for r in report["papers"]}["AAA"]
    # result.json under the linked parent dir must not be followed or measured
    assert row["artifacts"]["json/result.json"] == {"present": False}
    assert "AAA/json/result.json" in report["skipped_symlinks"]
    # sibling artifacts under real dirs are still censused
    assert row["artifacts"]["canonical/blocks.raw.jsonl"]["present"] is True
    assert row["artifacts"]["structure/blocks.structured.jsonl"]["present"] is True


def test_symlinked_ocr_root_passed_directly_is_exempt(tmp_path):
    engine = _fixture_engine(tmp_path)
    alias = tmp_path / "ocr"
    try:
        alias.symlink_to(engine / "ocr", target_is_directory=True)
    except OSError:
        pytest.skip("symlinks unavailable")
    report = SCS.sample_census(alias, 50)
    assert report["available"] is True
    assert report["papers_eligible"] == 4


def test_artifact_benchmark_and_strip_model(tmp_path):
    engine = _fixture_engine(tmp_path)
    report = SCS.sample_census(engine, 50)
    by_key = {r["key"]: r for r in report["papers"]}
    struct = by_key["AAA"]["artifacts"]["structure/blocks.structured.jsonl"]
    assert struct["present"] is True
    assert struct["original_bytes"] > 0
    assert len(struct["sha256"]) == 71
    assert struct["parse_plaintext"]["ok"] is True
    strip = struct["raw_observation_strip"]
    assert strip["rows"] == 5 and strip["rows_with_raw_observation"] == 5
    assert strip["stripped_bytes"] < struct["original_bytes"]
    assert report["totals"]["stripped_bytes"] < report["totals"]["original_bytes"]
    assert struct["parse_plaintext"]["rows"] == 5
    nopart = by_key["NOPART"]["artifacts"]
    assert nopart["structure/blocks.structured.jsonl"] == {"present": False}
    assert nopart["json/result.json"]["present"] is True
    if report["zstd"]["available"]:
        for row in report["papers"]:
            for art in row["artifacts"].values():
                if not art.get("present"):
                    continue
                assert art["zstd"]["ok"] is True
                assert art["zstd"]["l3"]["bytes"] is not None
                assert art["zstd"]["l6"]["bytes"] is not None
                if art["original_bytes"] >= 1024:
                    assert art["zstd"]["l3"]["bytes"] <= art["original_bytes"]
                    assert art["zstd"]["l6"]["bytes"] <= art["original_bytes"]
                stream = art["zstd"]["parse_zstd_stream"]
                assert stream["ok"] is True
                assert stream["rows"] == art["parse_plaintext"]["rows"]
        assert report["totals"]["zstd_l3_bytes"] is not None
        assert report["totals"]["zstd_l3_unmeasured"] == {"artifacts": 0, "original_bytes": 0}
    else:
        assert report["zstd"]["backend"] is None
        assert report["totals"]["zstd_l3_bytes"] is None
        assert report["totals"]["zstd_l6_bytes"] is None
        assert report["totals"]["zstd_l3_unmeasured"]["artifacts"] > 0
        for row in report["papers"]:
            for art in row["artifacts"].values():
                if art.get("present"):
                    assert art["zstd"] == {"ok": False,
                                           "reason": report["zstd"]["detail"],
                                           "l3": None, "l6": None,
                                           "parse_zstd_stream": None}


def test_engine_resolution_forms(tmp_path):
    engine = _fixture_engine(tmp_path)
    via_engine = SCS.sample_census(engine, 50)
    via_ocr = SCS.sample_census(engine / "ocr", 50)
    assert via_engine["sampled_keys"] == via_ocr["sampled_keys"]
    vault = tmp_path / "vault"
    (vault / ".paperforge" / "ocr").mkdir(parents=True)
    _make_paper(vault / ".paperforge" / "ocr", "ONLY", 10)
    assert SCS.sample_census(vault, 50)["sampled_keys"] == ["ONLY"]
