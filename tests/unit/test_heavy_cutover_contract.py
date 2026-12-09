from __future__ import annotations

import json
from pathlib import Path

from paperforge.services.vault_upgrade import detect_vault_provenance


def test_detect_vault_provenance_emits_legacy_dir_and_light_flag(tmp_path: Path) -> None:
    vault = tmp_path / "vault_light"
    ocr = vault / "System" / "PaperForge" / "ocr"
    for i in range(10):
        (ocr / f"KEY_{i:03d}").mkdir(parents=True, exist_ok=True)
    (vault / "paperforge.json").write_text(
        json.dumps({"version": "1.5.0", "vault_config": {"system_dir": "System"}}),
        encoding="utf-8",
    )

    prov = detect_vault_provenance(vault)
    assert prov["state"] == "veteran_legacy"
    assert prov["needs_upgrade"] is True
    assert prov["legacy_engine_dir"] == "System/PaperForge"
    assert prov["is_heavy_cutover"] is False
    assert prov["heavy_dir_entries"] == 10


def test_detect_vault_provenance_flags_heavy_cutover_at_threshold(tmp_path: Path) -> None:
    vault = tmp_path / "vault_heavy"
    ocr = vault / "System" / "PaperForge" / "ocr"
    for i in range(60):
        (ocr / f"KEY_{i:03d}").mkdir(parents=True, exist_ok=True)

    prov = detect_vault_provenance(vault)
    assert prov["state"] == "veteran_legacy"
    assert prov["needs_upgrade"] is True
    assert prov["legacy_engine_dir"] == "System/PaperForge"
    assert prov["is_heavy_cutover"] is True
    assert prov["heavy_dir_entries"] >= 50


def test_detect_vault_provenance_clears_heavy_when_standard_current(tmp_path: Path) -> None:
    vault = tmp_path / "vault_current"
    pf = vault / ".paperforge"
    (pf / "indexes").mkdir(parents=True, exist_ok=True)
    (pf / "vault-manifest.json").write_text(
        json.dumps({"layout_version": 2, "heavy_cutover_pending": False}),
        encoding="utf-8",
    )
    (vault / "paperforge.json").write_text(
        json.dumps({"vault_config": {"system_dir": ".paperforge"}}),
        encoding="utf-8",
    )

    prov = detect_vault_provenance(vault)
    assert prov["state"] == "standard_current"
    assert prov["needs_upgrade"] is False
    assert prov["legacy_engine_dir"] is None
    assert prov["is_heavy_cutover"] is False
