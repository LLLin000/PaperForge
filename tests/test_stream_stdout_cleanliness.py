"""Regression tests for Bug #3: NDJSON stdout cleanliness & no bare `import fitz`."""

from __future__ import annotations

import io
import json
import re
import sys
from pathlib import Path

from paperforge.core.ndjson import emit_start, emit_terminal, isolate_ndjson_stdout


def test_no_bare_import_fitz_in_paperforge_package():
    root = Path(__file__).resolve().parents[1] / "paperforge"
    bare_hits: list[str] = []
    for py_file in root.rglob("*.py"):
        lines = py_file.read_text(encoding="utf-8", errors="replace").splitlines()
        for idx, line in enumerate(lines, start=1):
            stripped = line.strip()
            if re.match(r"^import\s+fitz\b", stripped):
                # Allowed only inside an explicit `except ImportError:` fallback
                prev_block = "\n".join(lines[max(0, idx - 4) : idx - 1])
                if "ImportError" not in prev_block:
                    bare_hits.append(f"{py_file.relative_to(root)}:{idx}: {stripped}")
    assert not bare_hits, f"Found bare `import fitz` without ImportError fallback:\n" + "\n".join(bare_hits)


def test_isolate_ndjson_stdout_redirects_stray_prints_to_stderr(monkeypatch):
    fake_out = io.StringIO()
    fake_err = io.StringIO()
    monkeypatch.setattr(sys, "stdout", fake_out)
    monkeypatch.setattr(sys, "stderr", fake_err)

    with isolate_ndjson_stdout():
        emit_start("ocr.run", total=1, scope="papers")
        print("warning: stray third-party stdout noise")
        emit_terminal("result", "ocr.run", {"ok": True})

    out_lines = [line for line in fake_out.getvalue().splitlines() if line.strip()]
    assert len(out_lines) == 2
    parsed = [json.loads(line) for line in out_lines]
    assert parsed[0]["event"] == "start"
    assert parsed[1]["event"] == "result"
    assert "stray third-party stdout noise" in fake_err.getvalue()
