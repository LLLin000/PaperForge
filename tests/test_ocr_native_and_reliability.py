"""Unit & integration tests for Wave 0+1 OCR reliability, NativePdfTextProvider,
clinical Table 1 preservation, streaming PDF hashing, in-memory live doctor, and
.pfocr-bundle storage deduplication.
"""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
import requests

from tests.conftest import canonical_test_config


def _create_born_digital_medical_pdf(path: Path, *, two_column: bool = False) -> Path:
    """Create a realistic born-digital multi-page medical PDF using pymupdf."""
    import pymupdf

    path.parent.mkdir(parents=True, exist_ok=True)
    doc = pymupdf.open()
    try:
        p1 = doc.new_page(width=612, height=792)
        p1.insert_text(
            (72, 72),
            "Randomized Clinical Trial of Early Statin Therapy in Acute Coronary Syndrome",
            fontsize=16,
        )
        if not two_column:
            p1.insert_text((72, 125), "Abstract", fontsize=13)
            p1.insert_text(
                (72, 148),
                "Background: Cardiovascular events remain a primary cause of morbidity and mortality",
                fontsize=10,
            )
            p1.insert_text(
                (72, 162),
                "among adults presenting with acute coronary syndrome across clinical centers.",
                fontsize=10,
            )
            p1.insert_text((72, 200), "Introduction", fontsize=13)
            p1.insert_text(
                (72, 224),
                "Intensive lipid lowering initiated within 24 hours of hospital admission may reduce",
                fontsize=10,
            )
            p1.insert_text(
                (72, 238),
                "recurrent ischemic events and improve 12-month survival outcomes in high-risk cohorts.",
                fontsize=10,
            )
            p1.insert_text((72, 280), "Methods", fontsize=13)
            p1.insert_text(
                (72, 304),
                "We enrolled 420 patients aged 40 to 80 years in a multicenter double-blind randomized",
                fontsize=10,
            )
            p1.insert_text(
                (72, 318),
                "controlled trial comparing early high-intensity atorvastatin against standard care.",
                fontsize=10,
            )
            p1.insert_text((72, 360), "Results", fontsize=13)
            p1.insert_text(
                (72, 384),
                "The primary composite endpoint occurred in 18 of 210 patients (8.6%) in the early",
                fontsize=10,
            )
            p1.insert_text(
                (72, 398),
                "intervention arm compared with 34 of 210 patients (16.2%) in the control arm (p=0.018).",
                fontsize=10,
            )
            p1.insert_text((72, 440), "Discussion", fontsize=13)
            p1.insert_text(
                (72, 464),
                "Early statin initiation produced a clinically meaningful reduction in major adverse",
                fontsize=10,
            )
            p1.insert_text(
                (72, 478),
                "cardiovascular events with an acceptable safety profile and low discontinuation rate.",
                fontsize=10,
            )
        else:
            # Two-column layout: left column lines then right column lines
            for i, line in enumerate([
                "LEFT_COL_LINE_1 clinical background text.",
                "LEFT_COL_LINE_2 cohort selection criteria.",
                "LEFT_COL_LINE_3 primary endpoint definition.",
                "LEFT_COL_LINE_4 follow-up schedule details.",
            ]):
                p1.insert_text((50, 150 + i * 18), line, fontsize=10)
            for i, line in enumerate([
                "RIGHT_COL_LINE_1 statistical analysis plan.",
                "RIGHT_COL_LINE_2 hazard ratio estimation.",
                "RIGHT_COL_LINE_3 sensitivity subgroup results.",
                "RIGHT_COL_LINE_4 safety adverse event rates.",
            ]):
                p1.insert_text((330, 150 + i * 18), line, fontsize=10)

        p2 = doc.new_page(width=612, height=792)
        p2.insert_text((72, 72), "Conclusions", fontsize=13)
        p2.insert_text(
            (72, 98),
            "Immediate initiation of high-intensity statin therapy improves clinical outcomes in",
            fontsize=10,
        )
        p2.insert_text(
            (72, 112),
            "patients hospitalized for acute coronary syndrome and should be adopted routinely.",
            fontsize=10,
        )
        p2.insert_text(
            (72, 160),
            "Table 1. Baseline clinical and demographic characteristics of enrolled patients.",
            fontsize=10,
        )
        p2.insert_text(
            (72, 200),
            "Figure 1. Kaplan-Meier survival curves for event-free survival through 12 months.",
            fontsize=10,
        )
        doc.save(str(path))
    finally:
        doc.close()
    return path


def _create_blank_scanned_pdf(path: Path) -> Path:
    """Create a 1-page image/blank PDF with zero embedded text."""
    import pymupdf

    path.parent.mkdir(parents=True, exist_ok=True)
    doc = pymupdf.open()
    try:
        doc.new_page(width=612, height=792)
        doc.save(str(path))
    finally:
        doc.close()
    return path


# ---------------------------------------------------------------------------
# 1. HTTP 429 Retry-After + Exponential Backoff & Pooled Session / No Dead Batch Poll
# ---------------------------------------------------------------------------


def test_parse_retry_after_and_exponential_backoff() -> None:
    from paperforge.worker.ocr import (
        _compute_rate_limit_backoff,
        _is_quota_exhausted_429,
        _parse_retry_after_seconds,
    )

    assert _parse_retry_after_seconds({"Retry-After": "7"}) == 7.0
    assert _parse_retry_after_seconds({"retry-after": "12.5"}) == 12.5
    assert _parse_retry_after_seconds({"Retry-After": "9999"}, max_wait=120.0) == 120.0
    assert _parse_retry_after_seconds({}) == 0.0
    assert _parse_retry_after_seconds({"Retry-After": "not-a-date"}) == 0.0

    # Exponential backoff progression when Retry-After is absent
    assert _compute_rate_limit_backoff(1, 0.0, base_interval=2.0) == 2.0
    assert _compute_rate_limit_backoff(2, 0.0, base_interval=2.0) == 4.0
    assert _compute_rate_limit_backoff(3, 0.0, base_interval=2.0) == 8.0
    # Retry-After takes precedence when larger than exponential delay
    assert _compute_rate_limit_backoff(1, 15.0, base_interval=2.0) == 15.0
    # Zero base interval still honors explicit Retry-After
    assert _compute_rate_limit_backoff(1, 5.0, base_interval=0.0) == 5.0

    # Transient rate limit vs hard quota exhaustion
    assert _is_quota_exhausted_429("Too Many Requests", 0.0) is False
    assert _is_quota_exhausted_429('{"error":"quota"}', 5.0) is False  # Retry-After present -> transient
    assert _is_quota_exhausted_429('{"error":"quota"}', 0.0) is True


def test_http_429_retries_with_retry_after_and_succeeds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Transient HTTP 429 must back off (honoring Retry-After) and retry instead of settling as error."""
    from paperforge.worker import ocr as ocr_mod
    from paperforge.worker._utils import pipeline_paths
    from paperforge.worker.asset_index import build_envelope, get_index_path

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    paths = pipeline_paths(vault)
    for d in (paths["ocr"], paths["exports"], paths["literature"]):
        d.mkdir(parents=True, exist_ok=True)
    pdf = _create_born_digital_medical_pdf(vault / "pdfs" / "RL429KEY.pdf")
    (paths["exports"] / "lib.json").write_text(
        json.dumps([{"key": "RL429KEY", "title": "Rate Limited Paper", "attachments": [{"contentType": "application/pdf", "path": "pdfs/RL429KEY.pdf"}]}]),
        encoding="utf-8",
    )
    idx = get_index_path(vault)
    idx.parent.mkdir(parents=True, exist_ok=True)
    idx.write_text(
        json.dumps(build_envelope([{"zotero_key": "RL429KEY", "title": "Rate Limited Paper", "has_pdf": True, "pdf_path": "pdfs/RL429KEY.pdf"}])),
        encoding="utf-8",
    )

    monkeypatch.setenv("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "tok-429")
    monkeypatch.setenv("PAPERFORGE_POLL_INTERVAL", "0")
    monkeypatch.setenv("PAPERFORGE_POLL_MAX_CYCLES", "10")
    monkeypatch.setenv("PAPERFORGE_OCR_429_MAX_RETRIES", "3")
    monkeypatch.setattr(ocr_mod._sync, "run_selection_sync", lambda *a, **k: None)
    monkeypatch.setattr(ocr_mod._sync, "run_index_refresh", lambda *a, **k: None)
    monkeypatch.setattr(ocr_mod, "refresh_index_entry", lambda *a, **k: None)

    sleeps: list[float] = []
    monkeypatch.setattr("time.sleep", lambda s: sleeps.append(float(s)))

    # Ensure dead get_batch_status is NEVER called during run_ocr
    monkeypatch.setattr(
        "paperforge.providers.paddleocr.PaddleOCRProvider.get_batch_status",
        lambda self, bid: (_ for _ in ()).throw(AssertionError("redundant get_batch_status called!")),
    )

    post_attempts = {"count": 0}

    class _FakeResp:
        def __init__(self, status_code: int, json_data: dict | None = None, text: str = "", headers: dict | None = None):
            self.status_code = status_code
            self._json = json_data or {}
            self.text = text
            self.headers = headers or {}

        def json(self) -> dict:
            return self._json

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                err = requests.exceptions.HTTPError(f"HTTP {self.status_code}", response=self)
                raise err

    def _fake_post(*args, **kwargs):
        post_attempts["count"] += 1
        if post_attempts["count"] <= 2:
            return _FakeResp(429, text="Too Many Requests", headers={"Retry-After": "3"})
        return _FakeResp(200, json_data={"data": {"jobId": "job-rl-ok"}})

    def _fake_get(url: str, *args, **kwargs):
        if "result.local" in url:
            payload = {
                "result": {
                    "layoutParsingResults": [
                        {
                            "prunedResult": {
                                "page_count": 2,
                                "width": 1000,
                                "height": 1400,
                                "parsing_res_list": [
                                    {
                                        "block_label": "doc_title",
                                        "block_content": "Rate Limit Recovery Title",
                                        "block_bbox": [80, 60, 900, 120],
                                        "block_id": 0,
                                    },
                                    *[
                                        {
                                            "block_label": "text",
                                            "block_content": " ".join(
                                                f"Clinical cohort evaluation segment {j} on page {p}."
                                                for j in range(i * 6, (i + 1) * 6)
                                            ),
                                            "block_bbox": [90, 220 + i * 250, 470, 380 + i * 250],
                                            "block_id": i + 1,
                                        }
                                        for i in range(3)
                                    ],
                                ],
                            }
                        }
                        for p in (1, 2)
                    ]
                }
            }
            return _FakeResp(200, text=json.dumps(payload))
        return _FakeResp(200, json_data={"data": {"state": "done", "resultUrl": {"jsonUrl": "http://result.local/RL429KEY"}}})

    monkeypatch.setattr(ocr_mod.requests, "post", _fake_post)
    monkeypatch.setattr(ocr_mod.requests, "get", _fake_get)
    monkeypatch.setattr(ocr_mod, "retry_with_meta", lambda fn, _m, *a, **k: fn(*a, **k))

    sink: dict[str, Any] = {}
    rc = ocr_mod.run_ocr(vault, no_progress=True, selected_keys={"RL429KEY"}, result_sink=sink)
    assert rc == 0, sink
    assert post_attempts["count"] == 3
    assert "RL429KEY" in sink["rate_limited_keys"]
    assert sink["per_key"]["RL429KEY"] in ("done", "done_degraded")
    assert sum(sleeps) >= 3.0, f"expected Retry-After sleep >= 3s, got {sleeps}"
    assert pdf.is_file()


def test_paddleocr_provider_context_manager_closes_session() -> None:
    from paperforge.providers.paddleocr import PaddleOCRProvider

    prov = PaddleOCRProvider("tok-close-test")
    closed = {"called": False}
    orig_close = prov._session.close

    def _track_close() -> None:
        closed["called"] = True
        orig_close()

    prov._session.close = _track_close  # type: ignore[method-assign]
    with prov as ctx:
        assert ctx is prov
        assert closed["called"] is False
    assert closed["called"] is True


# ---------------------------------------------------------------------------
# 2. _extract_hard_degraded_reasons() propagates pfocr degradations
# ---------------------------------------------------------------------------


def test_extract_hard_degraded_reasons_propagates_pfocr_degradations() -> None:
    from paperforge.worker.ocr import _extract_hard_degraded_reasons

    # pfocr report: no hard_degraded_reasons key, degradations populated
    assert _extract_hard_degraded_reasons(
        {"degradations": ["pdf_missing", "arbiter_degraded"], "degraded_reasons": ["pdf_missing", "arbiter_degraded"]}
    ) == ["pdf_missing", "arbiter_degraded"]

    # pfocr report with empty hard_degraded_reasons still propagates degradations
    assert _extract_hard_degraded_reasons(
        {"hard_degraded_reasons": [], "degradations": ["pdf_missing"]}
    ) == ["pdf_missing"]

    # Both present -> merged & deduplicated preserving order
    assert _extract_hard_degraded_reasons(
        {"hard_degraded_reasons": ["rendered text gaps (2)"], "degradations": ["pdf_missing", "rendered text gaps (2)"]}
    ) == ["rendered text gaps (2)", "pdf_missing"]

    # Ancient legacy report without hard_degraded_reasons or degradations keeps prefix filter
    assert _extract_hard_degraded_reasons(
        {"degraded_reasons": ["weak span coverage (10%)", "rendered text gaps (1 segment)"]}
    ) == ["rendered text gaps (1 segment)"]

    # Clean report -> empty
    assert _extract_hard_degraded_reasons({"hard_degraded_reasons": [], "degradations": []}) == []


# ---------------------------------------------------------------------------
# 3. Streaming PDF fingerprint (64 KB chunks, no read_bytes)
# ---------------------------------------------------------------------------


def test_compute_pdf_fingerprint_streams_in_64kb_chunks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

    big_file = tmp_path / "large.pdf"
    payload = b"%PDF-1.4\n" + (b"0123456789abcdef" * 16384)  # >256 KB
    big_file.write_bytes(payload)
    expected = "sha256:" + hashlib.sha256(payload).hexdigest()

    # Forbid full-file read_bytes() allocation
    monkeypatch.setattr(
        Path,
        "read_bytes",
        lambda self: (_ for _ in ()).throw(AssertionError("compute_pdf_fingerprint must stream, not call read_bytes()")),
    )

    assert compute_pdf_fingerprint(big_file) == expected
    assert compute_pdf_fingerprint(tmp_path / "nonexistent.pdf") == "unknown"


# ---------------------------------------------------------------------------
# 4. In-memory 1-page blank PDF for ocr --diagnose --live
# ---------------------------------------------------------------------------


def test_minimal_blank_pdf_bytes_valid_and_live_doctor_works_without_fixture(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import pymupdf
    import pypdfium2 as pdfium

    from paperforge.ocr_diagnostics import _build_minimal_blank_pdf_bytes, classify_error, ocr_doctor

    pdf_bytes = _build_minimal_blank_pdf_bytes()
    assert pdf_bytes.startswith(b"%PDF-1.4")
    assert b"%%EOF" in pdf_bytes

    # Readable by BOTH pypdfium2 and pymupdf
    pdoc = pdfium.PdfDocument(pdf_bytes)
    try:
        assert len(pdoc) == 1
    finally:
        pdoc.close()
    mdoc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        assert mdoc.page_count == 1
    finally:
        mdoc.close()

    # Installed-wheel simulation: fixture file does NOT exist on disk
    monkeypatch.setattr("paperforge.ocr_diagnostics._find_live_fixture_pdf", lambda: None)
    monkeypatch.setenv("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "tok-live-mem")

    uploaded_payloads: list[bytes] = []

    def _fake_post(*args, **kwargs):
        files = kwargs.get("files")
        if files and "file" in files:
            fobj = files["file"]
            stream = fobj[1] if isinstance(fobj, tuple) else fobj
            uploaded_payloads.append(stream.read())
        resp = MagicMock()
        resp.status_code = 200
        resp.text = json.dumps({"data": {"jobId": "live-job-1"}})
        resp.json.return_value = {"data": {"jobId": "live-job-1"}}
        return resp

    poll_resp = MagicMock()
    poll_resp.status_code = 200
    poll_resp.json.return_value = {"data": {"state": "done"}}

    with (
        patch("paperforge.ocr_diagnostics.requests.post", side_effect=_fake_post),
        patch("paperforge.ocr_diagnostics.requests.get", return_value=poll_resp),
        patch("paperforge.ocr_diagnostics.requests.delete"),
        patch("paperforge.ocr_diagnostics.time.sleep"),
    ):
        res = ocr_doctor(config=None, live=True)

    assert res["level"] == 4
    assert res["passed"] is True
    assert len(uploaded_payloads) == 1
    assert uploaded_payloads[0].startswith(b"%PDF-1.4")

    # ConnectionError remediation no longer points to removed .env file
    state, suggestion = classify_error(requests.exceptions.ConnectionError("refused"), None)
    assert state == "blocked"
    assert ".env" not in suggestion


# ---------------------------------------------------------------------------
# 5. Tier-1 NativePdfTextProvider (pypdfium2) & Offline Pipeline Wiring
# ---------------------------------------------------------------------------


def test_native_pdf_provider_protocol_lazy_imports_and_extraction(tmp_path: Path) -> None:
    from paperforge.providers import (
        NativePdfTextProvider,
        OCRProvider,
        ProviderStatus,
        is_born_digital_pdf,
        resolve_ocr_provider,
    )

    provider = resolve_ocr_provider("native_pdf")
    assert isinstance(provider, NativePdfTextProvider)
    assert isinstance(provider, OCRProvider)

    # Lazy import guard: importing paperforge.providers must NOT pull pypdfium2 or pymupdf
    code = (
        "import sys, paperforge.providers, paperforge.providers.native_pdf; "
        "heavy = [m for m in ('pypdfium2', 'pymupdf', 'fitz', 'PIL', 'torch') if m in sys.modules]; "
        "assert not heavy, f'eager heavy imports: {heavy}'"
    )
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    assert proc.returncode == 0, proc.stderr

    # Born-digital vs blank/scanned triage
    digital_pdf = _create_born_digital_medical_pdf(tmp_path / "trial.pdf")
    blank_pdf = _create_blank_scanned_pdf(tmp_path / "scanned_empty.pdf")

    is_bd, stats = is_born_digital_pdf(digital_pdf)
    assert is_bd is True, stats
    assert stats["page_count"] == 2
    assert stats["avg_chars_per_page"] > 80

    is_bd_blank, blank_stats = is_born_digital_pdf(blank_pdf)
    assert is_bd_blank is False, blank_stats

    # Submit + status + canonical raw block parsing
    job_id = provider.submit(digital_pdf, batch_id="b-native-1")
    status, payload = provider.get_job_status(job_id)
    assert status == ProviderStatus.DONE
    assert payload["provider"] == "native_pdf"
    assert job_id in provider.get_batch_status("b-native-1")

    results = provider.get_result(job_id)
    raw_blocks = provider.parse_raw_blocks("TRIAL001", results)
    assert len(raw_blocks) >= 6
    assert all(b["source"] == "ocr_raw" for b in raw_blocks)
    assert all(b["paper_id"] == "TRIAL001" for b in raw_blocks)
    assert all(len(b["bbox"]) == 4 and b["bbox"][2] > b["bbox"][0] and b["bbox"][3] > b["bbox"][1] for b in raw_blocks)
    labels = {b["raw_label"] for b in raw_blocks}
    assert "doc_title" in labels
    assert "paragraph_title" in labels
    assert "figure_title" in labels
    assert "table_title" in labels

    # Two-column reading order: all LEFT_COL lines appear before RIGHT_COL lines
    two_col_pdf = _create_born_digital_medical_pdf(tmp_path / "twocol.pdf", two_column=True)
    two_col_blocks = provider.parse_raw_blocks("TWOCOL01", provider.extract_pdf(two_col_pdf))
    page1_texts = [b["text"] for b in two_col_blocks if b["page"] == 1]
    joined = "\n".join(page1_texts)
    assert joined.index("LEFT_COL_LINE_4") < joined.index("RIGHT_COL_LINE_1"), page1_texts


def test_run_ocr_native_pdf_zero_api_end_to_end_publishes_body_units_and_result_hash(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Zero-API offline run_ocr (both explicit native_pdf and keyless auto on born-digital PDF)
    must produce canonical blocks, structured blocks, body_units, and published result-hash.txt."""
    from paperforge.core.io import read_json
    from paperforge.retrieval import units as retrieval_units
    from paperforge.worker import ocr as ocr_mod
    from paperforge.worker._utils import pipeline_paths
    from paperforge.worker.asset_index import build_envelope, get_index_path
    from paperforge.worker.ocr_hash import compute_ocr_result_hash

    vault = tmp_path / "vault_offline"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge")
    paths = pipeline_paths(vault)
    for d in (paths["ocr"], paths["exports"], paths["literature"]):
        d.mkdir(parents=True, exist_ok=True)

    _create_born_digital_medical_pdf(vault / "pdfs" / "OFFLINE1.pdf")
    (paths["exports"] / "lib.json").write_text(
        json.dumps([{"key": "OFFLINE1", "title": "Offline Trial", "attachments": [{"contentType": "application/pdf", "path": "pdfs/OFFLINE1.pdf"}]}]),
        encoding="utf-8",
    )
    idx = get_index_path(vault)
    idx.parent.mkdir(parents=True, exist_ok=True)
    idx.write_text(
        json.dumps(build_envelope([{"zotero_key": "OFFLINE1", "title": "Offline Trial", "has_pdf": True, "pdf_path": "pdfs/OFFLINE1.pdf"}])),
        encoding="utf-8",
    )

    # Zero API keys AND hard-forbid any cloud network calls
    monkeypatch.setattr(ocr_mod, "_resolve_paddleocr_token", lambda _v: "")
    monkeypatch.setattr(
        ocr_mod.requests,
        "post",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("cloud POST must not happen in offline native_pdf mode")),
    )
    monkeypatch.setattr(
        ocr_mod.requests,
        "get",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("cloud GET must not happen in offline native_pdf mode")),
    )
    monkeypatch.setattr(ocr_mod._sync, "run_selection_sync", lambda *a, **k: None)
    monkeypatch.setattr(ocr_mod._sync, "run_index_refresh", lambda *a, **k: None)
    monkeypatch.setattr(ocr_mod, "refresh_index_entry", lambda *a, **k: None)

    sink: dict[str, Any] = {}
    rc = ocr_mod.run_ocr(
        vault,
        no_progress=True,
        selected_keys={"OFFLINE1"},
        result_sink=sink,
        ocr_provider="native_pdf",
    )
    assert rc == 0, sink
    assert sink["per_key"]["OFFLINE1"] in ("done", "done_degraded")

    ocr_root = paths["ocr"] / "OFFLINE1"
    meta = read_json(ocr_root / "meta.json")
    assert meta["ocr_provider"] == "native_pdf"
    assert meta["mode"] == "local"
    assert meta["page_count"] == 2
    assert (ocr_root / "canonical" / "blocks.raw.jsonl").is_file()
    assert (ocr_root / "structure" / "blocks.structured.jsonl").is_file()
    assert (ocr_root / "render" / "fulltext.md").is_file()

    # Published atomic result-hash.txt
    stored_hash = (ocr_root / "index" / "result-hash.txt").read_text(encoding="utf-8").strip()
    assert stored_hash == compute_ocr_result_hash(ocr_root)

    # Retrieval body_units can be built directly from offline output
    tree = read_json(ocr_root / "index" / "structure-tree.json")
    structured_blocks = [
        json.loads(line)
        for line in (ocr_root / "structure" / "blocks.structured.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    body_units = retrieval_units.build_body_units(tree=tree, structured_blocks=structured_blocks)
    assert len(body_units) > 0


def test_run_ocr_auto_offline_fallback_on_born_digital_pdf_when_token_absent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When no PaddleOCR API token is configured, auto mode extracts born-digital PDFs
    offline via NativePdfTextProvider while blocking scanned/blank PDFs."""
    from paperforge.worker import ocr as ocr_mod
    from paperforge.worker._utils import pipeline_paths
    from paperforge.worker.asset_index import build_envelope, get_index_path

    vault = tmp_path / "vault_auto"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge")
    paths = pipeline_paths(vault)
    for d in (paths["ocr"], paths["exports"], paths["literature"]):
        d.mkdir(parents=True, exist_ok=True)

    _create_born_digital_medical_pdf(vault / "pdfs" / "AUTOBD01.pdf")
    _create_blank_scanned_pdf(vault / "pdfs" / "SCAN0001.pdf")
    (paths["exports"] / "lib.json").write_text(
        json.dumps([
            {"key": "AUTOBD01", "title": "Born Digital Auto", "attachments": [{"contentType": "application/pdf", "path": "pdfs/AUTOBD01.pdf"}]},
            {"key": "SCAN0001", "title": "Scanned Blank", "attachments": [{"contentType": "application/pdf", "path": "pdfs/SCAN0001.pdf"}]},
        ]),
        encoding="utf-8",
    )
    idx = get_index_path(vault)
    idx.parent.mkdir(parents=True, exist_ok=True)
    idx.write_text(
        json.dumps(build_envelope([
            {"zotero_key": "AUTOBD01", "title": "Born Digital Auto", "has_pdf": True, "pdf_path": "pdfs/AUTOBD01.pdf"},
            {"zotero_key": "SCAN0001", "title": "Scanned Blank", "has_pdf": True, "pdf_path": "pdfs/SCAN0001.pdf"},
        ])),
        encoding="utf-8",
    )

    monkeypatch.setattr(ocr_mod, "_resolve_paddleocr_token", lambda _v: "")
    monkeypatch.setattr(ocr_mod._sync, "run_selection_sync", lambda *a, **k: None)
    monkeypatch.setattr(ocr_mod._sync, "run_index_refresh", lambda *a, **k: None)
    monkeypatch.setattr(ocr_mod, "refresh_index_entry", lambda *a, **k: None)

    sink: dict[str, Any] = {}
    rc = ocr_mod.run_ocr(vault, no_progress=True, selected_keys={"AUTOBD01", "SCAN0001"}, result_sink=sink)
    assert rc == 1  # SCAN0001 is blocked without cloud OCR key
    assert sink["per_key"]["AUTOBD01"] in ("done", "done_degraded")
    assert sink["per_key"]["SCAN0001"] == "blocked"


def test_configured_paddleocr_error_is_never_silently_swallowed_by_native_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When PaddleOCR API key is configured, an explicit PaddleOCR error must NOT fall back silently to native_pdf."""
    from paperforge.worker import ocr as ocr_mod
    from paperforge.worker._utils import pipeline_paths
    from paperforge.worker.asset_index import build_envelope, get_index_path

    vault = tmp_path / "vault_cloud_err"
    vault.mkdir()
    canonical_test_config(vault)
    paths = pipeline_paths(vault)
    for d in (paths["ocr"], paths["exports"], paths["literature"]):
        d.mkdir(parents=True, exist_ok=True)
    _create_born_digital_medical_pdf(vault / "pdfs" / "CLDERR01.pdf")
    (paths["exports"] / "lib.json").write_text(
        json.dumps([{"key": "CLDERR01", "title": "Cloud Error Paper", "attachments": [{"contentType": "application/pdf", "path": "pdfs/CLDERR01.pdf"}]}]),
        encoding="utf-8",
    )
    idx = get_index_path(vault)
    idx.parent.mkdir(parents=True, exist_ok=True)
    idx.write_text(
        json.dumps(build_envelope([{"zotero_key": "CLDERR01", "title": "Cloud Error Paper", "has_pdf": True, "pdf_path": "pdfs/CLDERR01.pdf"}])),
        encoding="utf-8",
    )

    monkeypatch.setenv("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "real-configured-key")
    monkeypatch.setenv("PAPERFORGE_POLL_INTERVAL", "0")
    monkeypatch.setenv("PAPERFORGE_POLL_MAX_CYCLES", "3")
    monkeypatch.setattr(ocr_mod._sync, "run_selection_sync", lambda *a, **k: None)
    monkeypatch.setattr(ocr_mod._sync, "run_index_refresh", lambda *a, **k: None)

    class _Resp401:
        status_code = 401
        text = "Unauthorized"
        headers: dict[str, str] = {}

        def raise_for_status(self) -> None:
            raise requests.exceptions.HTTPError("401", response=self)

    monkeypatch.setattr(ocr_mod.requests, "post", lambda *a, **k: _Resp401())

    sink: dict[str, Any] = {}
    rc = ocr_mod.run_ocr(vault, no_progress=True, selected_keys={"CLDERR01"}, result_sink=sink)
    assert rc == 1
    assert sink["per_key"]["CLDERR01"] == "blocked"


# ---------------------------------------------------------------------------
# 6. Clinical Table 1 Preservation (colspan / rowspan + cropped image)
# ---------------------------------------------------------------------------


def test_table1_html_parser_preserves_colspan_rowspan_and_cropped_markdown() -> None:
    from paperforge.worker.ocr_objects import render_table_object_markdown
    from paperforge.worker.ocr_render import table_html_to_markdown_lines

    clinical_table_1 = """
    <table>
      <thead>
        <tr>
          <th rowspan="2">Characteristic</th>
          <th colspan="2">Treatment Arm</th>
          <th rowspan="2">P-value</th>
        </tr>
        <tr>
          <th>Intervention (n=50)</th>
          <th>Control (n=50)</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>Age, years, mean &plusmn; SD</td>
          <td>62.4 &plusmn; 8.1</td>
          <td>61.9 &plusmn; 7.8</td>
          <td>0.75</td>
        </tr>
        <tr>
          <td>Female sex, n (%)</td>
          <td>24 (48.0)</td>
          <td>26 (52.0)</td>
          <td>0.69</td>
        </tr>
      </tbody>
    </table>
    """

    lines = table_html_to_markdown_lines(clinical_table_1)
    assert len(lines) == 5  # header + separator + subheader + 2 data rows
    assert lines[0] == "| Characteristic | Treatment Arm |  | P-value |"
    assert lines[1] == "| --- | --- | --- | --- |"
    assert lines[2] == "|  | Intervention (n=50) | Control (n=50) |  |"
    assert "62.4 ± 8.1" in lines[3]
    assert "| 0.75 |" in lines[3]
    assert "| Female sex, n (%) | 24 (48.0) | 26 (52.0) | 0.69 |" == lines[4]

    # When cropped=True AND assistive_text is present, BOTH image AND ## Table Data appear!
    md = render_table_object_markdown({
        "table_id": "table_001",
        "formal_table_number": 1,
        "page": 3,
        "caption": "Table 1. Baseline patient characteristics.",
        "image_relpath": "assets/tables/table_001.jpg",
        "was_cropped": True,
        "assistive_text": clinical_table_1,
        "note_texts": ["Data are mean ± SD or n (%)."],
    })
    assert "![](../../assets/tables/table_001.jpg)" in md
    assert "## Caption" in md
    assert "## Notes" in md
    assert "## Table Data" in md
    assert "| Characteristic | Treatment Arm |  | P-value |" in md
    assert "| Female sex, n (%) | 24 (48.0) | 26 (52.0) | 0.69 |" in md
    assert "Table image unavailable" not in md


# ---------------------------------------------------------------------------
# 7. .pfocr-bundle Storage Deduplication
# ---------------------------------------------------------------------------


def test_prune_pfocr_bundle_duplicates_preserves_rebuild_truth_and_reclaims_space(
    tmp_path: Path,
) -> None:
    from paperforge.worker.ocr_artifacts import cleanup_ocr_artifact_cache, prune_pfocr_bundle_duplicates

    paper_root = tmp_path / "DUP001"
    bundle = paper_root / ".pfocr-bundle"
    (bundle / "raw").mkdir(parents=True)
    (bundle / "evidence").mkdir(parents=True)
    (bundle / "assets" / "figures").mkdir(parents=True)
    (bundle / "exports").mkdir(parents=True)
    (bundle / "derived").mkdir(parents=True)
    (bundle / "quality").mkdir(parents=True)

    (bundle / "raw" / "raw_document.json").write_text('{"doc_id":"DUP001"}', encoding="utf-8")
    (bundle / "evidence" / "evidence_cache.json").write_text('{"cache_key":{}}', encoding="utf-8")
    (bundle / "bundle.manifest.json").write_text('{"schema_version":1}', encoding="utf-8")
    (bundle / "result-hash.txt").write_text("abc123\n", encoding="utf-8")
    (bundle / "assets" / "figures" / "figure_001.jpg").write_bytes(b"\xff\xd8" + b"X" * 4096)
    (bundle / "exports" / "fulltext.md").write_text("# Duplicate fulltext\n" * 50, encoding="utf-8")
    (bundle / "derived" / "blocks.structured.jsonl").write_text('{"b":1}\n' * 50, encoding="utf-8")
    (bundle / "quality" / "health.json").write_text('{"overall":"green"}', encoding="utf-8")
    (bundle / "quality" / "feedback.json").write_text('{"user_notes":[]}', encoding="utf-8")

    # Safety gate: refuses to prune before live canonical truth is published
    skipped = prune_pfocr_bundle_duplicates(paper_root)
    assert skipped["skipped_reason"] == "live_truth_incomplete"
    assert (bundle / "assets" / "figures" / "figure_001.jpg").is_file()

    # Publish live canonical truth
    (paper_root / "structure").mkdir(parents=True)
    (paper_root / "render").mkdir(parents=True)
    (paper_root / "index").mkdir(parents=True)
    (paper_root / "structure" / "blocks.structured.jsonl").write_text('{"b":1}\n', encoding="utf-8")
    (paper_root / "render" / "fulltext.md").write_text("# Live fulltext\n", encoding="utf-8")
    (paper_root / "index" / "result-hash.txt").write_text("abc123\n", encoding="utf-8")

    # Dry-run reports reclaimable bytes without deleting
    dry = prune_pfocr_bundle_duplicates(paper_root, dry_run=True)
    assert dry["bytes_reclaimed"] > 4096
    assert (bundle / "assets" / "figures" / "figure_001.jpg").is_file()

    # Real cleanup removes redundant copies and preserves rebuild essentials + feedback
    res = cleanup_ocr_artifact_cache(paper_root)
    assert res["bytes_reclaimed"] > 4096
    assert ".pfocr-bundle/assets" in res["pfocr_bundle_pruned"]
    assert ".pfocr-bundle/exports" in res["pfocr_bundle_pruned"]
    assert ".pfocr-bundle/derived" in res["pfocr_bundle_pruned"]
    assert not (bundle / "assets").exists()
    assert not (bundle / "exports").exists()
    assert not (bundle / "derived").exists()
    assert not (bundle / "quality" / "health.json").exists()
    # Preserved essentials
    assert (bundle / "raw" / "raw_document.json").is_file()
    assert (bundle / "evidence" / "evidence_cache.json").is_file()
    assert (bundle / "bundle.manifest.json").is_file()
    assert (bundle / "result-hash.txt").is_file()
    assert (bundle / "quality" / "feedback.json").is_file()
