from __future__ import annotations

from paperforge.worker.ocr_figures import _extract_figure_marker, _extract_figure_number
from paperforge.worker.ocr_signatures import _extract_marker_signature


def test_roman_numeral_figure_caption_signature() -> None:
    sig = _extract_marker_signature(
        "Figure I Scheme of the synthesis antibacterial AMP@PDA@AgNPs."
    )
    assert sig["type"] == "figure_number"
    assert sig["kind"] == "figure"
    assert sig["number"] == 1


def test_roman_numeral_figure_number_and_marker() -> None:
    cap = "Figure I Scheme of the synthesis antibacterial AMP@PDA@AgNPs."
    assert _extract_figure_number(cap) == 1
    marker = _extract_figure_marker(cap)
    assert marker["number"] == 1
    assert marker["namespace"] == "main"

    assert _extract_figure_number("Figure IV. Confocal microscopy results.") == 4
    assert _extract_figure_number("Figure in the study shows") is None
