"""Read-only W0 storage audit for an existing PaperForge engine directory.

Run: python -m scripts.dev.storage_census <vault>/.paperforge --sample-size 50
The report goes to stdout. No cleanup, database maintenance, or migration runs.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from scripts.dev.storage_census_files import files_census
from scripts.dev.storage_census_sample import sample_census
from scripts.dev.storage_census_sqlite import sqlite_census


def main() -> None:
    parser = argparse.ArgumentParser(description="Read-only W0 storage audit for a PaperForge engine.")
    parser.add_argument("engine", type=Path, help="existing engine directory, e.g. <vault>/.paperforge")
    parser.add_argument("--sample-size", type=int, default=50, help="papers to benchmark (default: 50)")
    args = parser.parse_args()
    if args.sample_size < 1:
        parser.error("--sample-size must be positive")
    engine = args.engine.resolve()
    if not (engine / "ocr").is_dir() and not (engine / "indexes" / "paperforge.db").is_file():
        parser.error("expected an existing PaperForge engine containing ocr/ or indexes/paperforge.db")
    report = {
        "engine": str(engine),
        "files": files_census(engine),
        "sqlite": sqlite_census(engine / "indexes" / "paperforge.db"),
        "compression": sample_census(engine, args.sample_size),
    }
    print(json.dumps(report, ensure_ascii=True, indent=2))


if __name__ == "__main__":
    main()
