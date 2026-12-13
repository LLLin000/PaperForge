from __future__ import annotations

from pathlib import Path


def _write_pdf(path: Path, pages: list[str]) -> None:
    import pypdfium2 as pdfium

    path.parent.mkdir(parents=True, exist_ok=True)
    # Build minimal valid PDFs using pypdfium2 + raw PDF bytes if needed;
    # simplest cross-platform valid multi-page PDF writer with embedded text:
    objects: list[bytes] = []
    # 1: Catalog, 2: Pages
    page_refs = []
    font_obj_num = 3 + len(pages) * 2
    for idx, text in enumerate(pages):
        page_num = 3 + idx * 2
        content_num = page_num + 1
        page_refs.append(f"{page_num} 0 R")
        escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        stream = f"BT /F1 12 Tf 40 720 Td ({escaped}) Tj ET".encode("latin-1", "replace")
        objects.append(
            f"{page_num} 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 {font_obj_num} 0 R >> >> /MediaBox [0 0 612 792] /Contents {content_num} 0 R >>\nendobj\n".encode("ascii")
        )
        objects.append(
            f"{content_num} 0 obj\n<< /Length {len(stream)} >>\nstream\n".encode("ascii")
            + stream
            + b"\nendstream\nendobj\n"
        )
    catalog = b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n"
    pages_obj = f"2 0 obj\n<< /Type /Pages /Kids [{' '.join(page_refs)}] /Count {len(pages)} >>\nendobj\n".encode("ascii")
    font_obj = f"{font_obj_num} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".encode("ascii")

    all_objs = [catalog, pages_obj] + objects + [font_obj]
    buf = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in all_objs:
        offsets.append(len(buf))
        buf.extend(obj)
    xref_pos = len(buf)
    buf.extend(f"xref\n0 {len(all_objs) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        buf.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    buf.extend(
        f"trailer\n<< /Size {len(all_objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii")
    )
    path.write_bytes(bytes(buf))
    doc = pdfium.PdfDocument(str(path))
    assert len(doc) == len(pages)
    doc.close()


def test_select_main_pdf_exact_duplicate_prefers_existing_ocr(tmp_path: Path) -> None:
    from paperforge.worker.pdf_selector import select_main_pdf

    vault = tmp_path / "vault"
    zdir = tmp_path / "Zotero"
    _write_pdf(zdir / "storage" / "AAA11111" / "paper.pdf", ["Main title page", "Page 2"])
    _write_pdf(zdir / "storage" / "BBB22222" / "paper.pdf", ["Main title page", "Page 2"])

    atts = [
        {"path": "storage:AAA11111/paper.pdf", "contentType": "application/pdf", "title": "PDF", "zotero_storage_key": "AAA11111"},
        {"path": "storage:BBB22222/paper.pdf", "contentType": "application/pdf", "title": "PDF", "zotero_storage_key": "BBB22222"},
    ]
    main, supp, ambig, reason = select_main_pdf(
        atts,
        title="Main title page",
        vault=vault,
        zotero_dir=zdir,
        existing_ocr_meta={"source_pdf": "storage:BBB22222/paper.pdf"},
    )
    assert ambig is False
    assert reason == "exact_dup_deduped"
    assert main is not None and main["zotero_storage_key"] == "BBB22222"
    assert len(supp) == 1


def test_select_main_pdf_filters_supplementary(tmp_path: Path) -> None:
    from paperforge.worker.pdf_selector import select_main_pdf

    vault = tmp_path / "vault"
    zdir = tmp_path / "Zotero"
    _write_pdf(zdir / "storage" / "MAIN1111" / "article.pdf", ["Main article", "Methods", "Results"])
    _write_pdf(zdir / "storage" / "SUPP2222" / "Supplemental_Online_Content.pdf", ["Table S1"])

    atts = [
        {"path": "storage:SUPP2222/Supplemental_Online_Content.pdf", "contentType": "application/pdf", "title": "Supplemental Online Content"},
        {"path": "storage:MAIN1111/article.pdf", "contentType": "application/pdf", "title": "Full Text"},
    ]
    main, _supp, ambig, reason = select_main_pdf(atts, title="Main article", vault=vault, zotero_dir=zdir)
    assert ambig is False
    assert reason == "supp_filtered"
    assert main is not None and "article.pdf" in main["path"]


def test_select_main_pdf_prefers_publisher_over_nihms_manuscript(tmp_path: Path) -> None:
    from paperforge.worker.pdf_selector import select_main_pdf

    vault = tmp_path / "vault"
    zdir = tmp_path / "Zotero"
    _write_pdf(
        zdir / "storage" / "MANU1111" / "author_version.pdf",
        ["HHS Public Access Author manuscript Published in final edited form Nicotinamide mononucleotide muscle insulin", "Body", "Discussion"],
    )
    _write_pdf(
        zdir / "storage" / "PUB22222" / "published_version.pdf",
        ["Science 2021 Nicotinamide mononucleotide increases muscle insulin sensitivity doi:10.1126/science.abe9985", "Body", "Discussion"],
    )

    atts = [
        {"path": "storage:MANU1111/author_version.pdf", "contentType": "application/pdf", "title": "PDF"},
        {"path": "storage:PUB22222/published_version.pdf", "contentType": "application/pdf", "title": "PDF"},
    ]
    main, _supp, ambig, reason = select_main_pdf(
        atts,
        title="Nicotinamide mononucleotide increases muscle insulin sensitivity",
        doi="10.1126/science.abe9985",
        vault=vault,
        zotero_dir=zdir,
    )
    assert ambig is False
    assert reason == "content_scored"
    assert main is not None and "published_version.pdf" in main["path"]
