from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import pytest

from paperforge.adapters.zotero_paths import (
    absolutize_vault_path,
    obsidian_wikilink_for_path,
    obsidian_wikilink_for_pdf,
)


class TestObsidianWikilinkForPdf:
    """Tests for obsidian_wikilink_for_pdf path resolution."""

    def test_empty_path_returns_empty(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        assert obsidian_wikilink_for_pdf("", vault) == ""
        assert obsidian_wikilink_for_pdf(None, vault) == ""
        assert obsidian_wikilink_for_pdf("  ", vault) == ""

    def test_storage_prefix_resolves_through_zotero_dir(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        zotero = tmp_path / "zotero_data"
        zotero.mkdir()
        result = obsidian_wikilink_for_pdf("storage:ABCD1234/paper.pdf", vault, zotero)
        assert result == (zotero / "storage" / "ABCD1234" / "paper.pdf").as_posix()
        assert not result.startswith("[[")

    def test_absolute_windows_path_outside_vault(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        abs_path = tmp_path / "outside" / "file.pdf"
        abs_path.parent.mkdir(parents=True)
        abs_path.write_text("content")
        result = obsidian_wikilink_for_pdf(str(abs_path), vault)
        assert "outside" in result
        assert "file.pdf" in result
        assert not result.startswith("[[")
        assert not result.endswith("]]")

    def test_cjk_filename_with_spaces(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        zotero = tmp_path / "zotero_data"
        zotero.mkdir()
        result = obsidian_wikilink_for_pdf("storage:KEY/中文 文件.pdf", vault, zotero)
        assert "中文" in result
        assert "文件" in result

    def test_bare_key_no_prefix_resolves_relative_to_vault(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        result = obsidian_wikilink_for_pdf("ABCD1234/paper.pdf", vault)
        assert result == "[[ABCD1234/paper.pdf]]"

    def test_storage_prefix_without_zotero_dir_falls_back(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        result = obsidian_wikilink_for_pdf("storage:ABCD/paper.pdf", vault)
        assert "ABCD" in result


class TestAbsolutizeVaultPath:
    """Tests for absolutize_vault_path."""

    def test_empty_path_returns_empty(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        assert absolutize_vault_path(vault, "") == ""
        assert absolutize_vault_path(vault, "  ") == ""

    def test_relative_path_resolution(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        result = absolutize_vault_path(vault, "subdir/file.pdf")
        expected = str((vault / "subdir" / "file.pdf").resolve())
        assert result == expected

    def test_relative_with_backslashes(self, tmp_path: Path) -> None:
        """Backslash path separators are normalised. Only applies on Windows."""
        import sys
        if sys.platform != "win32":
            pytest.skip("Backslash-as-separator is Windows-only behaviour")
        vault = tmp_path / "vault"
        vault.mkdir()
        result = absolutize_vault_path(vault, "subdir\\file.pdf")
        expected = str((vault / "subdir" / "file.pdf").resolve())
        assert result == expected

    def test_absolute_path_passthrough(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        abs_path = str(tmp_path / "outside" / "file.pdf")
        result = absolutize_vault_path(vault, abs_path)
        assert result == abs_path

    def test_junction_resolution_applied_when_flag_set(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        with patch("paperforge.pdf_resolver.resolve_junction") as mock_resolve:
            mock_resolve.return_value = tmp_path / "resolved" / "file.pdf"
            result = absolutize_vault_path(vault, "sub/file.pdf", resolve_junction=True)
            assert "resolved" in result

    def test_junction_not_applied_when_flag_false(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        with patch("paperforge.pdf_resolver.resolve_junction") as mock_resolve:
            result = absolutize_vault_path(vault, "sub/file.pdf", resolve_junction=False)
            mock_resolve.assert_not_called()


class TestObsidianWikilinkForPath:
    """Tests for obsidian_wikilink_for_path."""

    def test_empty_path_returns_empty(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        assert obsidian_wikilink_for_path(vault, "") == ""
        assert obsidian_wikilink_for_path(vault, "  ") == ""

    def test_relative_path_to_wikilink(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        result = obsidian_wikilink_for_path(vault, "subdir/paper.pdf")
        assert result == "[[subdir/paper.pdf]]"

    def test_absolute_path_outside_vault(self, tmp_path: Path) -> None:
        vault = tmp_path / "vault"
        vault.mkdir()
        abs_path = tmp_path / "outside" / "file.pdf"
        abs_path.parent.mkdir(parents=True)
        abs_path.write_text("content")
        result = obsidian_wikilink_for_path(vault, str(abs_path))
        assert result == abs_path.as_posix()


def test_external_linked_pdf_absolute_prefix_resolves_cleanly(tmp_path: Path) -> None:
    """PF-MIG-005 / PF-P1-14: external linked PDFs with `absolute:` prefix produce plain paths (no phantom [[...]]) and resolve on disk."""
    from paperforge.pdf_resolver import resolve_pdf_path

    vault = tmp_path / "vault"
    vault.mkdir()
    ext_pdf = tmp_path / "ExternalPDFs" / "tendon_external.pdf"
    ext_pdf.parent.mkdir(parents=True)
    ext_pdf.write_bytes(b"%PDF-1.4\nexternal\n")

    tagged = f"absolute:{ext_pdf}"
    wikilink = obsidian_wikilink_for_pdf(tagged, vault)
    assert "absolute:" not in wikilink
    assert wikilink == ext_pdf.as_posix()
    assert not wikilink.startswith("[[")

    assert Path(resolve_pdf_path(tagged, True, vault)).resolve() == ext_pdf.resolve()
    assert Path(resolve_pdf_path(f"[[{tagged}]]", True, vault)).resolve() == ext_pdf.resolve()
    assert Path(resolve_pdf_path(wikilink, True, vault)).resolve() == ext_pdf.resolve()


def test_storage_prefix_routes_through_in_vault_dot_paperforge_junction(tmp_path: Path, monkeypatch) -> None:
    """When zotero_dir is external but vault has .paperforge/Zotero junction, output vault-relative wikilink."""
    vault = tmp_path / "vault"
    junction = vault / ".paperforge" / "Zotero"
    junction.mkdir(parents=True)
    ext_zotero = tmp_path / "ext_zotero"
    (ext_zotero / "storage" / "KEY12345").mkdir(parents=True)
    (ext_zotero / "storage" / "KEY12345" / "paper.pdf").write_bytes(b"%PDF-1.4\nok\n")

    def _mock_resolve_junction(p: Path) -> Path:
        if p == junction:
            return ext_zotero
        return p

    monkeypatch.setattr("paperforge.pdf_resolver.resolve_junction", _mock_resolve_junction)
    result = obsidian_wikilink_for_pdf("storage:KEY12345/paper.pdf", vault, ext_zotero)
    assert result == "[[.paperforge/Zotero/storage/KEY12345/paper.pdf]]"
