#!/usr/bin/env python3
"""~60s Plugin-Only Pre-release Fast-Shipper (Zero master pollution, fail-closed).

Builds main.js / styles.css, projects manifest.json & versions.json ONLY in a
temporary staging directory (never mutating master or tracked git files), reuses
the 6 SHA-256 verified Rust paperforge-daemon binaries from --base-daemon-tag
(after asserting 0 diff under crates/), packages paperforge-skills-<tag>.tar.gz,
writes a fresh checksums.txt, and publishes an atomic GitHub Pre-release.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN_DIR = ROOT / "paperforge" / "plugin"
PRERELEASE_RE = re.compile(r"^\d+\.\d+\.\d+-(alpha|beta|rc)\.\d+$")
DAEMON_ASSETS = (
    "paperforge-daemon-aarch64-apple-darwin",
    "paperforge-daemon-aarch64-pc-windows-msvc.exe",
    "paperforge-daemon-aarch64-unknown-linux-gnu",
    "paperforge-daemon-x86_64-apple-darwin",
    "paperforge-daemon-x86_64-pc-windows-msvc.exe",
    "paperforge-daemon-x86_64-unknown-linux-gnu",
)


def run(argv: list[str], *, cwd: Path = ROOT, capture: bool = False) -> str:
    res = subprocess.run(
        argv,
        cwd=cwd,
        check=True,
        text=True,
        stdout=subprocess.PIPE if capture else None,
    )
    return res.stdout.strip() if capture and res.stdout else ""


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_checksums(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        parts = line.strip().split()
        if len(parts) >= 2:
            out[os.path.basename(parts[-1].lstrip("*"))] = parts[0].lower()
    return out


def verify_zero_crates_diff(base_tag: str) -> None:
    try:
        diff = run(["git", "diff", "--name-only", f"{base_tag}..HEAD", "--", "crates/"], capture=True)
    except subprocess.CalledProcessError as exc:
        raise SystemExit(
            f"Cannot diff crates/ against git tag {base_tag!r}. Run `git fetch --tags` first."
        ) from exc
    changed = [line.strip() for line in diff.splitlines() if line.strip()]
    if changed:
        preview = ", ".join(changed[:6])
        raise SystemExit(
            f"Fail-closed: crates/ changed since {base_tag} ({len(changed)} files: {preview}). "
            "Use full .github/workflows/publish.yml to rebuild native Rust daemon binaries."
        )


def package_skills(archive_path: Path, mtime: int) -> int:
    skills_root = ROOT / "paperforge" / "skills" / "paperforge"
    if not (skills_root / "SKILL.md").is_file():
        raise SystemExit(f"Missing {skills_root / 'SKILL.md'}")
    files = sorted(
        p
        for p in skills_root.rglob("*")
        if p.is_file()
        and "__pycache__" not in p.parts
        and not p.name.endswith((".pyc", ".pyo"))
    )
    if not files:
        raise SystemExit("No files found under paperforge/skills/paperforge")
    with gzip.GzipFile(archive_path, mode="wb", mtime=mtime) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tf:
            for f in files:
                rel = f.relative_to(ROOT / "paperforge" / "skills").as_posix()
                data = f.read_bytes()
                info = tarfile.TarInfo(name=rel)
                info.size = len(data)
                info.mtime = mtime
                info.mode = 0o755 if os.access(f, os.X_OK) else 0o644
                info.uid = 0
                info.gid = 0
                info.uname = ""
                info.gname = ""
                tf.addfile(info, fileobj=io.BytesIO(data))
    return len(files)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--tag", required=True, help="Prerelease SemVer tag, e.g. 2.1.14-beta.1")
    ap.add_argument("--base-daemon-tag", required=True, help="Published tag to reuse Rust daemon binaries from, e.g. 2.1.13")
    ap.add_argument("--notes", default="", help="Optional release notes body")
    ap.add_argument("--skip-build", action="store_true", help="Reuse already-built main.js/styles.css")
    ap.add_argument("--dry-run", action="store_true", help="Stage & verify everything without publishing to GitHub")
    args = ap.parse_args()

    tag = args.tag.strip()
    base_tag = args.base_daemon_tag.strip()
    if not PRERELEASE_RE.fullmatch(tag):
        raise SystemExit(
            f"Fail-closed: --tag {tag!r} must be a prerelease SemVer (X.Y.Z-{{alpha|beta|rc}}.N). "
            "Never use fast_prerelease.py for Stable releases."
        )

    head_sha = run(["git", "rev-parse", "HEAD"], capture=True)
    mtime = int(run(["git", "log", "-1", "--format=%ct"], capture=True))

    print(f"[1/6] Checking zero crates/ diff since {base_tag} & IPC route coverage...", flush=True)
    verify_zero_crates_diff(base_tag)
    run(["node", str(ROOT / "scripts" / "check_ipc_route_coverage.mjs")])

    if not args.skip_build:
        print("[2/6] Building Obsidian plugin bundle...", flush=True)
        npm = "npm.cmd" if sys.platform == "win32" else "npm"
        run([npm, "--prefix", str(PLUGIN_DIR), "run", "build"])
    else:
        print("[2/6] Reusing pre-built plugin bundle...", flush=True)

    main_js = PLUGIN_DIR / "main.js"
    styles_css = PLUGIN_DIR / "styles.css"
    if not main_js.is_file() or not styles_css.is_file():
        raise SystemExit("Missing paperforge/plugin/main.js or styles.css")
    main_kib = main_js.stat().st_size / 1024
    css_kib = styles_css.stat().st_size / 1024
    if main_kib >= 1500:
        raise SystemExit(f"Fail-closed: main.js ({main_kib:.2f} KiB) exceeds 1500 KiB budget")
    if css_kib >= 650:
        raise SystemExit(f"Fail-closed: styles.css ({css_kib:.2f} KiB) exceeds 650 KiB budget")
    print(f"      main.js={main_kib:.2f} KiB, styles.css={css_kib:.2f} KiB", flush=True)

    with tempfile.TemporaryDirectory(prefix=f"pf-fast-pre-{tag}-") as tmp:
        stage = Path(tmp) / "stage"
        base_dir = Path(tmp) / "base"
        stage.mkdir()
        base_dir.mkdir()

        print(f"[3/6] Staging plugin files & projecting prerelease metadata ({tag}) in temp dir...", flush=True)
        shutil.copy2(main_js, stage / "main.js")
        shutil.copy2(styles_css, stage / "styles.css")

        manifest = json.loads((PLUGIN_DIR / "manifest.json").read_text(encoding="utf-8"))
        manifest["version"] = tag
        (stage / "manifest.json").write_text(
            json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
        versions = json.loads((ROOT / "versions.json").read_text(encoding="utf-8"))
        versions[tag] = manifest["minAppVersion"]
        (stage / "versions.json").write_text(
            json.dumps(versions, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )

        skills_tar = stage / f"paperforge-skills-{tag}.tar.gz"
        skill_count = package_skills(skills_tar, mtime)
        print(f"      Packaged {skill_count} skill files -> {skills_tar.name}", flush=True)

        print(f"[4/6] Fetching & SHA-256 verifying 6 Rust daemon binaries from {base_tag}...", flush=True)
        run(
            [
                "gh",
                "release",
                "download",
                base_tag,
                "-D",
                str(base_dir),
                "-p",
                "checksums.txt",
                "-p",
                "paperforge-daemon-*",
            ]
        )
        base_sums = parse_checksums(base_dir / "checksums.txt")
        for asset in DAEMON_ASSETS:
            src = base_dir / asset
            if not src.is_file():
                raise SystemExit(f"Fail-closed: missing daemon binary {asset} in release {base_tag}")
            expected = base_sums.get(asset)
            actual = sha256_file(src)
            if not expected or actual != expected:
                raise SystemExit(
                    f"Fail-closed: SHA-256 mismatch for {asset} from {base_tag} "
                    f"(expected={expected}, actual={actual})"
                )
            shutil.copy2(src, stage / asset)

        print("[5/6] Generating fresh checksums.txt for all 11 staged assets...", flush=True)
        asset_files = sorted(stage.iterdir(), key=lambda p: p.name)
        checksum_lines = [f"{sha256_file(p)}  {p.name}" for p in asset_files]
        checksums_path = stage / "checksums.txt"
        checksums_path.write_text("\n".join(checksum_lines) + "\n", encoding="utf-8")
        print(f"      Total release assets ready: {len(asset_files) + 1} (incl. checksums.txt)", flush=True)

        if args.dry_run:
            print("[6/6] Dry-run complete — zero changes made to GitHub or git working tree.", flush=True)
            return 0

        print(f"[6/6] Atomically publishing GitHub Pre-release {tag} (target={head_sha[:8]})...", flush=True)
        exists = subprocess.run(
            ["gh", "release", "view", tag],
            cwd=ROOT,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        ).returncode == 0
        if exists:
            raise SystemExit(
                f"Fail-closed: release {tag!r} already exists. Bump beta number (e.g. -beta.2) instead of mutating."
            )

        notes = args.notes.strip() or (
            f"Fast plugin-only Pre-release `{tag}` for real-machine smoke testing.\n\n"
            f"- **Commit**: `{head_sha[:8]}`\n"
            f"- **Rust Daemon Base**: reused SHA-256 verified binaries from `{base_tag}` (0 changes under `crates/`)\n"
            f"- **Channel**: Pre-release only (does not affect `Latest` Stable or `master/manifest.json`)."
        )
        run(
            [
                "gh",
                "release",
                "create",
                tag,
                "--target",
                head_sha,
                "--title",
                f"{tag} (Fast Test Pre-release)",
                "--notes",
                notes,
                "--draft",
                "--prerelease",
            ]
        )
        run(["gh", "release", "upload", tag, str(checksums_path), *(str(p) for p in asset_files)])
        remote_assets = run(
            ["gh", "release", "view", tag, "--json", "assets", "--jq", ".assets | length"],
            capture=True,
        )
        if int(remote_assets) != len(asset_files) + 1:
            raise SystemExit(
                f"Fail-closed: expected {len(asset_files) + 1} remote assets on {tag}, got {remote_assets}"
            )
        run(["gh", "release", "edit", tag, "--draft=false", "--prerelease=true"])
        url = run(["gh", "release", "view", tag, "--json", "url", "--jq", ".url"], capture=True)
        print(f"Published Pre-release {tag} ({remote_assets} assets): {url}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
