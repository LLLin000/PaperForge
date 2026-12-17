from __future__ import annotations

from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SKILL_MD = REPO_ROOT / "paperforge" / "skills" / "paperforge" / "SKILL.md"
CLARIFY_MD = REPO_ROOT / "paperforge" / "skills" / "paperforge" / "atoms" / "clarify-user-intent.md"
RETRIEVAL_MD = REPO_ROOT / "paperforge" / "skills" / "paperforge" / "atoms" / "retrieval-routing.md"
DISCOVER_MD = REPO_ROOT / "paperforge" / "skills" / "paperforge" / "molecules" / "discover-papers.md"
EVIDENCE_MD = REPO_ROOT / "paperforge" / "skills" / "paperforge" / "molecules" / "find-supporting-evidence.md"


# --- Group 1: SKILL.md routing contracts ---

def test_skill_md_has_mechanical_routing() -> None:
    text = SKILL_MD.read_text(encoding="utf-8")
    assert "/pf-sync" in text and "/pf-ocr" in text and "/pf-status" in text


def test_skill_md_has_research_aliases() -> None:
    text = SKILL_MD.read_text(encoding="utf-8")
    assert "/pf-deep" in text and "/pf-paper" in text


def test_skill_md_refers_to_molecules_dir() -> None:
    text = SKILL_MD.read_text(encoding="utf-8")
    assert "molecules/" in text


def test_skill_md_refers_to_atoms_dir() -> None:
    text = SKILL_MD.read_text(encoding="utf-8")
    assert "atoms/" in text


# --- Group 2: Clarify intent atom contracts ---

def test_clarify_atom_has_trigger_conditions() -> None:
    text = CLARIFY_MD.read_text(encoding="utf-8")
    assert any(kw in text for kw in ["ambiguous", "short", "multi-intent", "multi"])


def test_clarify_atom_has_two_round_limit() -> None:
    text = CLARIFY_MD.read_text(encoding="utf-8")
    assert "两轮" in text or "2 轮" in text or "two rounds" in text or "2 rounds" in text


def test_clarify_atom_has_fixed_question_pattern() -> None:
    text = CLARIFY_MD.read_text(encoding="utf-8")
    assert "找某篇文章" in text or "找一篇" in text or "找一批" in text or "找支持" in text


# --- Group 3: Retrieval routing atom contracts ---

def test_retrieval_routing_has_fallback_ladder() -> None:
    text = RETRIEVAL_MD.read_text(encoding="utf-8")
    assert "metadata candidate generation" in text or "metadata" in text.lower()
    assert "rg" in text
    assert any(kw in text for kw in ["grep", "findstr", "fallback", "degrade"])


def test_retrieval_routing_has_semantic_optional_rule() -> None:
    text = RETRIEVAL_MD.read_text(encoding="utf-8")
    assert "可选" in text or "候选" in text or "optional" in text.lower()


def test_skill_md_has_intent_level_trigger_language() -> None:
    text = SKILL_MD.read_text(encoding="utf-8")
    assert "必须调用 paperforge skill" in text
    assert "collection / domain" in text or "正文内容" in text


# --- Group 4: Molecule output shape contracts ---

def test_discover_papers_output_is_paper_list() -> None:
    text = DISCOVER_MD.read_text(encoding="utf-8")
    assert "候选" in text or "检索论文" in text


def test_find_evidence_output_is_grouped_hits() -> None:
    text = EVIDENCE_MD.read_text(encoding="utf-8")
    assert "证据" in text or "group" in text.lower() or "evidence hit" in text.lower()


def test_molecules_reference_query_plan() -> None:
    discover_text = DISCOVER_MD.read_text(encoding="utf-8")
    evidence_text = EVIDENCE_MD.read_text(encoding="utf-8")
    assert "query-plan" in discover_text
    assert "query-plan" in evidence_text


# --- Group 5: Wave 0/1 v3 Skill Graph & MCP-First parity ---


def test_update_paper_memory_uses_plural_ids_for_pull() -> None:
    text = (REPO_ROOT / "paperforge" / "skills" / "paperforge" / "atoms" / "update-paper-memory.md").read_text(
        encoding="utf-8"
    )
    assert 'ids=["<facet>"]' in text
    assert 'id="<facet>"' not in text


def test_annotate_paper_pdf_uses_valid_kind_enum() -> None:
    text = (
        REPO_ROOT / "paperforge" / "skills" / "paperforge" / "molecules" / "annotate-paper-pdf.md"
    ).read_text(encoding="utf-8")
    for valid_kind in ('"highlight"', '"underline"', '"area"', '"margin"', '"visual"'):
        assert valid_kind in text
    assert '`kind`: `"highlight"` | `"note"`' not in text


def test_skill_md_lists_all_16_mcp_tools() -> None:
    text = SKILL_MD.read_text(encoding="utf-8")
    assert "16 个" in text
    expected_tools = (
        "paperforge_brief",
        "paperforge_library_query",
        "paperforge_paper_board",
        "paperforge_pull",
        "paperforge_search",
        "paperforge_retrieve",
        "paperforge_related",
        "paperforge_read_paper",
        "paperforge_view_pdf",
        "paperforge_paper_context",
        "paperforge_annotate_batch",
        "paperforge_annotations",
        "paperforge_memory_refine",
        "paperforge_log_write",
        "paperforge_deep_read",
        "paperforge_job",
    )
    for tool in expected_tools:
        assert tool in text, f"SKILL.md missing MCP tool {tool}"


def test_molecules_have_no_stale_section_1a_or_bootstrap_prereqs() -> None:
    molecules_dir = REPO_ROOT / "paperforge" / "skills" / "paperforge" / "molecules"
    for path in sorted(molecules_dir.glob("*.md")):
        text = path.read_text(encoding="utf-8")
        assert "Section 1a Pre-flight" not in text, f"{path.name} still references stale Section 1a"
        assert "已从 bootstrap 获取" not in text, f"{path.name} still requires legacy bootstrap"
    deep_text = (molecules_dir / "deep-analyze-paper.md").read_text(encoding="utf-8")
    assert "paperforge_deep_read" in deep_text


def test_command_files_have_no_dead_ld_deep_references() -> None:
    cmd_dir = REPO_ROOT / "paperforge" / "command_files"
    for name in ("pf-deep.md", "pf-paper.md"):
        text = (cmd_dir / name).read_text(encoding="utf-8")
        assert "ld_deep.py" not in text, f"{name} references nonexistent ld_deep.py"
        assert "prompt_deep_subagent.md" not in text, f"{name} references nonexistent prompt_deep_subagent.md"
        assert "Future**：计划支持" not in text, f"{name} has stale Future placeholder"
