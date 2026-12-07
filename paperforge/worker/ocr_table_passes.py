from __future__ import annotations

from .ocr_pairing_types import ClaimProposal, PassReport, ResourceRef


class TableWeakCaptionRecoveryPass:
    name = "table_weak_caption_recovery"

    def run(self, state):
        from . import ocr_tables

        report = PassReport(pass_name=self.name)
        for record in state.candidate_index.caption_records:
            if not record["is_weak_truncated"]:
                continue
            caption = record["caption"]
            continuation = ocr_tables._find_table_caption_continuation(caption, state.corpus.blocks)
            materialized, continuation_ids = ocr_tables._materialize_table_caption(caption, continuation)
            record["caption"] = materialized
            record["caption_text"] = str(materialized.get("text", "") or "")
            record["continuation_ids"] = continuation_ids
            if record["is_validation_first_candidate"]:
                same_page_assets = state.candidate_index.assets_by_page.get(int(caption.get("page", 0) or 0), [])
                if not same_page_assets:
                    record["status"] = "held"
                    held_count = len([r for r in state.candidate_index.caption_records if r.get("status") == "held"])
                    record["held_table"] = {
                        "table_id": f"held_table_{held_count + 1:03d}",
                        "caption_block_id": record["caption_block_id"],
                        "page": caption.get("page", 0),
                        "caption_text": record["caption_text"],
                        "table_number": record["table_number"],
                        "formal_table_number": record["formal_table_number"],
                        "hold_reason": "insufficient_caption_evidence",
                        "zone": caption.get("zone", ""),
                        "style_family": caption.get("style_family", ""),
                        "marker_signature": caption.get("marker_signature", {}),
                    }
        return report


class TableSamePagePass:
    name = "table_same_page"

    def _emit_match(self, state, report, record: dict, top_asset: dict, top_score: dict) -> bool:
        caption_page = int(record["caption"].get("page", 0) or 0)
        owner = ResourceRef(
            kind="legend",
            page=caption_page,
            block_id=record["caption_block_id"],
            figure_no=record["formal_table_number"],
        )
        asset_ref = ResourceRef(
            kind="asset", page=int(top_asset.get("page", 0) or 0), block_id=top_asset.get("block_id")
        )
        conflict = state.ledger.try_claim_assets([asset_ref], owner=owner, reason=self.name)
        if conflict is not None:
            report.conflicts.append(conflict)
            return False
        match_status = "matched" if top_score.get("score", 0.0) >= 0.6 else "matched_low_confidence"
        state.accept_match(
            ClaimProposal(
                pass_name=self.name,
                figure_no=record["formal_table_number"],
                claim_type="match",
                legends=[owner],
                assets=[asset_ref],
                groups=[],
                texts=[],
                confidence=float(top_score.get("score", 0.0)),
                evidence_rank=0,
                reason=self.name,
            ),
            {
                "caption_block_id": record["caption_block_id"],
                "page": caption_page,
                "caption_text": record["caption_text"],
                "table_number": record["table_number"],
                "formal_table_number": record["formal_table_number"],
                "asset_block_id": top_asset.get("block_id", ""),
                "asset_bbox": top_asset.get("bbox", [0, 0, 0, 0]),
                "assistive_text": str(top_asset.get("text", "") or ""),
                "truth_source": "image",
                "has_asset": True,
                "segments": [
                    {
                        "page": top_asset.get("page", 0),
                        "asset_block_id": top_asset.get("block_id", ""),
                        "asset_bbox": top_asset.get("bbox", [0, 0, 0, 0]),
                        "is_continuation": record["is_continuation"],
                    }
                ],
                "note_block_ids": [],
                "note_texts": [],
                "note_bboxes": [],
                "note_band_bbox": [],
                "note_match_reason": "",
                "note_confidence": 0.0,
                "bridge_block_ids": [],
                "consumed_block_ids": [
                    record["caption_block_id"],
                    top_asset.get("block_id", ""),
                    *record.get("continuation_ids", []),
                ],
                "is_continuation": record["is_continuation"],
                "continuation_of": None,
                "match_status": match_status,
                "candidate_assets": record["candidate_assets"],
                "match_score": top_score,
                "render_bbox": None,
                "render_rotation_deg": 0,
                "asset_family_hint": top_asset.get("asset_family_hint"),
                "asset_family_confidence": top_asset.get("asset_family_confidence"),
                "asset_family_evidence": top_asset.get("asset_family_evidence"),
            },
        )
        record["status"] = "matched"
        return True

    def run(self, state):
        from . import ocr_tables
        from .ocr_pairing_solver import solve_optimal_bipartite_assignment

        report = PassReport(pass_name=self.name)
        arbiter = getattr(state, "arbiter", None)
        arb_hybrid = arbiter is not None and getattr(arbiter, "mode", "off") == "hybrid"

        # Phase 2 global optimal bipartite assignment on multi-table pages (when hybrid arbiter active):
        # resolves the greedy <0.15 margin deadlock while keeping Layer 1 legacy parity untouched.
        pending_by_page: dict[int, list[dict]] = {}
        if arb_hybrid:
            for record in state.candidate_index.caption_records:
                if record.get("status") == "pending":
                    pg = int(record["caption"].get("page", 0) or 0)
                    pending_by_page.setdefault(pg, []).append(record)

        for pg, pg_records in pending_by_page.items():
            avail_assets = [
                (idx, asset)
                for idx, asset in state.candidate_index.assets_by_page.get(pg, [])
                if state.ledger.owner_of_asset(page=pg, block_id=asset.get("block_id")) is None
            ]
            if len(pg_records) < 2 or len(avail_assets) < 2:
                continue
            pg_records_sorted = sorted(
                pg_records,
                key=lambda r: float((r["caption"].get("bbox") or [0, 0, 0, 0])[1]),
            )
            weights: dict[tuple[int, int], float] = {}
            score_lookup: dict[tuple[int, int], dict] = {}
            for ci, rec in enumerate(pg_records_sorted):
                cap = rec["caption"]
                cbb = cap.get("bbox") or [0, 0, 0, 0]
                cap_y1 = float(cbb[3]) if len(cbb) >= 4 else 0.0
                next_cap_y0 = (
                    float((pg_records_sorted[ci + 1]["caption"].get("bbox") or [0, 0, 0, 0])[1])
                    if ci + 1 < len(pg_records_sorted)
                    else 1e9
                )
                scored = ocr_tables._score_candidate_assets(avail_assets, cap, is_continuation=rec["is_continuation"])
                scored_by_idx = {idx: sc for idx, _, sc in scored}
                scored_sorted = sorted(scored, key=lambda item: item[2].get("score", 0.0), reverse=True)
                rec["candidate_assets"] = [
                    {"asset_block_id": asset.get("block_id", ""), "match_score": sc}
                    for _, asset, sc in scored_sorted[:3]
                ]
                for ai, (orig_idx, asset) in enumerate(avail_assets):
                    sc = scored_by_idx.get(orig_idx)
                    if not sc:
                        continue
                    base = float(sc.get("score", 0.0))
                    if base < 0.4:
                        continue
                    abb = asset.get("bbox") or [0, 0, 0, 0]
                    ay0 = float(abb[1]) if len(abb) >= 4 else 0.0
                    in_own_band = (cap_y1 - 15.0) <= ay0 < (next_cap_y0 + 10.0)
                    weights[(ci, ai)] = base + (0.12 if in_own_band else 0.0)
                    score_lookup[(ci, ai)] = sc

            assignment = solve_optimal_bipartite_assignment(
                len(pg_records_sorted), len(avail_assets), weights, min_weight=0.40
            )
            for ci, ai, _w in assignment:
                rec = pg_records_sorted[ci]
                _, asset = avail_assets[ai]
                self._emit_match(state, report, rec, asset, score_lookup[(ci, ai)])

        # Standard single-table & residual same-page pass
        for record in state.candidate_index.caption_records:
            if record.get("status") != "pending":
                continue
            caption = record["caption"]
            caption_page = int(caption.get("page", 0) or 0)
            page_assets = [
                (idx, asset)
                for idx, asset in state.candidate_index.assets_by_page.get(caption_page, [])
                if state.ledger.owner_of_asset(page=caption_page, block_id=asset.get("block_id")) is None
            ]
            # Footer continuation pointer ("Table 1 (continued)" at bottom of page after Table 1 matched above)
            if arb_hybrid and not page_assets and record["is_continuation"] and record["formal_table_number"] is not None:
                same_pg_parent = next(
                    (
                        m for m in state.matches
                        if m.get("page") == caption_page
                        and m.get("formal_table_number") == record["formal_table_number"]
                        and m.get("has_asset")
                    ),
                    None,
                )
                if same_pg_parent is not None:
                    same_pg_parent.setdefault("consumed_block_ids", []).append(record["caption_block_id"])
                    record["status"] = "matched"
                    continue
            # Batch 3 Image-Table rescue: when a formal table caption has NO HTML table on its page,
            # inspect unowned image assets with PDF three-line vector rules + visual asset_is_table head.
            if arb_hybrid and not page_assets and record["formal_table_number"] is not None:
                from .ocr_blueprint import infer_page_dims, norm_box

                pg_all = [b for b in state.corpus.blocks if int(b.get("page", 0) or 0) == caption_page]
                cand_imgs = [
                    b for b in pg_all
                    if str(b.get("raw_label", "") or "").lower() in ("image", "figure", "chart")
                    and str(b.get("role", "") or "") in ("media_asset", "figure_asset")
                    and not b.get("_non_body_media")
                    and state.ledger.owner_of_asset(page=caption_page, block_id=b.get("block_id")) is None
                ]
                if cand_imgs:
                    get_vl = getattr(arbiter, "get_page_vector_layout", None)
                    vl = get_vl(caption_page) if callable(get_vl) else None
                    score_tbl_fn = getattr(arbiter, "score_assets_is_table_batch", None)
                    tbl_probs = score_tbl_fn(caption_page, cand_imgs, pg_all, vlayout=vl) if callable(score_tbl_fn) else None
                    fpw, fph = infer_page_dims(pg_all)
                    rescued_imgs: list[tuple[int, dict]] = []
                    for ci, img_blk in enumerate(cand_imgs):
                        p_tbl = float(tbl_probs[ci]) if (tbl_probs and ci < len(tbl_probs)) else 0.0
                        nb = norm_box(img_blk, fpw, fph)
                        has_vec_tbl = bool(vl is not None and (vl.overlaps_table_band(nb) or vl.count_h_rules_in_box(nb) >= 2))
                        # Avoid stealing an image already matched to a formal Figure N unless vector rules confirm table
                        if str(img_blk.get("role") or "") == "figure_asset" and not (has_vec_tbl and p_tbl >= 0.70):
                            continue
                        if p_tbl >= 0.72 or (has_vec_tbl and p_tbl >= 0.45):
                            img_blk["asset_family_hint"] = "table_like"
                            img_blk["asset_family_confidence"] = round(max(p_tbl, 0.75 if has_vec_tbl else p_tbl), 4)
                            img_blk["asset_family_evidence"] = ["arbiter_image_table"] + (["pdf_vector_table_band"] if has_vec_tbl else [])
                            rescued_imgs.append((-(ci + 1), img_blk))
                    if rescued_imgs:
                        page_assets = rescued_imgs
            scored = ocr_tables._score_candidate_assets(page_assets, caption, is_continuation=record["is_continuation"])
            scored.sort(key=lambda item: item[2].get("score", 0.0), reverse=True)
            record["candidate_assets"] = [
                {"asset_block_id": asset.get("block_id", ""), "match_score": score} for _, asset, score in scored[:3]
            ]
            if not scored:
                continue
            top_idx, top_asset, top_score = scored[0]
            second_score = scored[1][2].get("score", 0.0) if len(scored) > 1 else -1.0
            top_score_val = top_score.get("score", 0.0)
            if top_score_val < 0.4:
                continue
            if top_score_val - second_score < 0.15:
                if record.get("is_weak_explicit_caption") and len(scored) > 1:
                    scored.sort(
                        key=lambda item: ocr_tables._bare_table_tie_break(item[2], caption, item[1]),
                        reverse=True,
                    )
                    top_idx, top_asset, top_score = scored[0]
                    top_tie = ocr_tables._bare_table_tie_break(top_score, caption, top_asset)
                    second_tie = ocr_tables._bare_table_tie_break(scored[1][2], caption, scored[1][1])
                    if top_tie == second_tie:
                        record["status"] = "ambiguous"
                        continue
                else:
                    record["status"] = "ambiguous"
                    continue
            self._emit_match(state, report, record, top_asset, top_score)
        return report


class TableAdjacentPagePass:
    name = "table_adjacent_page"

    def run(self, state):
        from . import ocr_tables

        report = PassReport(pass_name=self.name)
        arbiter = getattr(state, "arbiter", None)
        arb_hybrid = arbiter is not None and getattr(arbiter, "mode", "off") == "hybrid"
        bp_obj = arbiter.get_blueprint() if (arb_hybrid and callable(getattr(arbiter, "get_blueprint", None))) else None
        pdf_tbl_anchors = getattr(bp_obj, "pdf_table_anchor_pages", None) or {}
        for record in state.candidate_index.caption_records:
            if record.get("status") != "pending":
                continue
            caption = record["caption"]
            caption_page = int(caption.get("page", 0) or 0)
            ftn = record.get("formal_table_number")
            anchor_pg = pdf_tbl_anchors.get(int(ftn)) if (ftn is not None and pdf_tbl_anchors) else None
            candidate_pages = [caption_page - 1, caption_page, caption_page + 1]
            if anchor_pg is not None and anchor_pg >= 1 and anchor_pg not in candidate_pages:
                candidate_pages.append(anchor_pg)
            all_candidates = []
            for page in candidate_pages:
                if page < 1:
                    continue
                page_assets = [
                    (idx, asset)
                    for idx, asset in state.candidate_index.assets_by_page.get(page, [])
                    if state.ledger.owner_of_asset(page=page, block_id=asset.get("block_id")) is None
                ]
                all_candidates.extend(
                    ocr_tables._score_candidate_assets(page_assets, caption, is_continuation=record["is_continuation"])
                )

            for _, asset, score_dict in all_candidates:
                a_page = int(asset.get("page", 0) or 0)
                if anchor_pg is not None and a_page == anchor_pg:
                    score_dict["score"] = min(score_dict.get("score", 0.0) + 0.12, 1.0)
                    score_dict.setdefault("evidence", []).append("pdf_named_dest_table_anchor")
                if a_page == caption_page - 1:
                    ab = asset.get("bbox") or [0, 0, 0, 0]
                    cb = caption.get("bbox") or [0, 0, 0, 0]
                    if len(ab) >= 4 and len(cb) >= 4:
                        x_ratio = (min(cb[2], ab[2]) - max(cb[0], ab[0])) / max(1.0, min(cb[2] - cb[0], ab[2] - ab[0]))
                        page_h = max(state.corpus.page_max_y.values()) if state.corpus.page_max_y else 1.0
                        if x_ratio >= 0.5 and float(ab[3]) >= page_h * 0.85 and float(cb[1]) <= page_h * 0.15:
                            score_dict["score"] = min(score_dict.get("score", 0.0) + 0.15, 1.0)
                            score_dict.setdefault("evidence", []).append("continuation_geometry_elevation")

            all_candidates.sort(key=lambda item: item[2].get("score", 0.0), reverse=True)
            record["candidate_assets"] = [
                {"asset_block_id": asset.get("block_id", ""), "match_score": score}
                for _, asset, score in all_candidates[:3]
            ]
            if not all_candidates:
                record["status"] = "unmatched_caption"
                continue
            top_idx, top_asset, top_score = all_candidates[0]
            second_score = all_candidates[1][2].get("score", 0.0) if len(all_candidates) > 1 else -1.0
            if top_score.get("score", 0.0) < 0.4:
                record["status"] = "unmatched_caption"
                continue
            if top_score.get("score", 0.0) - second_score < 0.15:
                record["status"] = "ambiguous"
                continue
            owner = ResourceRef(
                kind="legend",
                page=caption_page,
                block_id=record["caption_block_id"],
                figure_no=record["formal_table_number"],
            )
            asset_ref = ResourceRef(
                kind="asset", page=int(top_asset.get("page", 0) or 0), block_id=top_asset.get("block_id")
            )
            conflict = state.ledger.try_claim_assets([asset_ref], owner=owner, reason=self.name)
            if conflict is not None:
                report.conflicts.append(conflict)
                continue
            match_status = "matched" if top_score.get("score", 0.0) >= 0.6 else "matched_low_confidence"
            continuation_of = None
            if record["is_continuation"] and record["formal_table_number"] is not None:
                for existing in state.matches:
                    if existing.get("formal_table_number") == record["formal_table_number"] and not existing.get(
                        "is_continuation"
                    ):
                        continuation_of = record["formal_table_number"]
                        break
            state.accept_match(
                ClaimProposal(
                    pass_name=self.name,
                    figure_no=record["formal_table_number"],
                    claim_type="match",
                    legends=[owner],
                    assets=[asset_ref],
                    groups=[],
                    texts=[],
                    confidence=float(top_score.get("score", 0.0)),
                    evidence_rank=1,
                    reason=self.name,
                ),
                {
                    "caption_block_id": record["caption_block_id"],
                    "page": caption_page,
                    "caption_text": record["caption_text"],
                    "table_number": record["table_number"],
                    "formal_table_number": record["formal_table_number"],
                    "asset_block_id": top_asset.get("block_id", ""),
                    "asset_bbox": top_asset.get("bbox", [0, 0, 0, 0]),
                    "assistive_text": str(top_asset.get("text", "") or ""),
                    "truth_source": "image",
                    "has_asset": True,
                    "segments": [
                        {
                            "page": top_asset.get("page", 0),
                            "asset_block_id": top_asset.get("block_id", ""),
                            "asset_bbox": top_asset.get("bbox", [0, 0, 0, 0]),
                            "is_continuation": record["is_continuation"],
                        }
                    ],
                    "note_block_ids": [],
                    "note_texts": [],
                    "note_bboxes": [],
                    "note_band_bbox": [],
                    "note_match_reason": "",
                    "note_confidence": 0.0,
                    "bridge_block_ids": [],
                    "consumed_block_ids": [
                        record["caption_block_id"],
                        top_asset.get("block_id", ""),
                        *record.get("continuation_ids", []),
                    ],
                    "is_continuation": record["is_continuation"],
                    "continuation_of": continuation_of,
                    "match_status": match_status,
                    "candidate_assets": record["candidate_assets"],
                    "match_score": top_score,
                    "render_bbox": None,
                    "render_rotation_deg": 0,
                    "asset_family_hint": top_asset.get("asset_family_hint"),
                    "asset_family_confidence": top_asset.get("asset_family_confidence"),
                    "asset_family_evidence": top_asset.get("asset_family_evidence"),
                },
            )
            record["status"] = "matched"
        return report


class TableNotesAttachmentPass:
    name = "table_notes_attachment"

    def run(self, state):
        from . import ocr_tables

        report = PassReport(pass_name=self.name)
        for table in state.matches:
            if not table.get("has_asset"):
                table.setdefault("note_block_ids", [])
                table.setdefault("note_texts", [])
                table.setdefault("note_bboxes", [])
                table.setdefault("note_band_bbox", [])
                table.setdefault("note_match_reason", "")
                table.setdefault("note_confidence", 0.0)
                table.setdefault("bridge_block_ids", [])
                continue

            asset_page = int(table.get("page", 0) or 0)
            asset_bbox = table.get("asset_bbox", [0, 0, 0, 0])
            asset_bottom = asset_bbox[3] if len(asset_bbox) >= 4 else 0

            candidates = []
            note_match_reason = ""
            for block in state.corpus.blocks:
                if int(block.get("page", 0) or 0) != asset_page:
                    continue
                brole = str(block.get("role", "") or "")
                braw_label = str(block.get("raw_label", "") or "").strip()
                btext = str(block.get("text", "") or "").strip()
                is_note = (
                    brole == "footnote"
                    or braw_label == "vision_footnote"
                    or (
                        0 < len(btext) < 120
                        and brole
                        not in {
                            "noise",
                            "page_footer",
                            "page_header",
                            "frontmatter_noise",
                            "table_caption",
                            "table_caption_candidate",
                            "table_asset",
                            "media_asset",
                            "figure_caption",
                            "section_heading",
                            "subsection_heading",
                            "reference_heading",
                        }
                    )
                )
                if not is_note:
                    continue
                bbbox = block.get("bbox") or [0, 0, 0, 0]
                if len(bbbox) < 4:
                    note_match_reason = "invalid_bbox"
                    continue
                if bbbox[1] < asset_bottom or bbbox[1] > asset_bottom + 100:
                    note_match_reason = "outside_vertical_range"
                    continue
                if ocr_tables._table_note_falls_into_page_footnote_prior(
                    bbbox, asset_page, state.corpus.page_footnote_prior
                ):
                    note_match_reason = "page_footnote_prior_rejected"
                    continue
                if ocr_tables._looks_like_body_text_below_table(block, asset_bbox):
                    note_match_reason = "body_text_like_excluded"
                    continue
                candidates.append(block)

            if candidates:
                candidates.sort(key=lambda b: (b.get("bbox") or [0, 0, 0, 0])[1])
                table["note_block_ids"] = [str(b.get("block_id", "")) for b in candidates if b.get("block_id")]
                table["note_texts"] = [
                    str(b.get("text", "") or "").strip() for b in candidates if str(b.get("text", "") or "").strip()
                ]
                table["note_bboxes"] = [b.get("bbox", [0, 0, 0, 0]) for b in candidates]
                table["note_band_bbox"] = [
                    min(bb[0] for bb in table["note_bboxes"]),
                    min(bb[1] for bb in table["note_bboxes"]),
                    max(bb[2] for bb in table["note_bboxes"]),
                    max(bb[3] for bb in table["note_bboxes"]),
                ]
                table["note_match_reason"] = "note_band_geometry_match"
                table["note_confidence"] = 0.85
            else:
                table.setdefault("note_block_ids", [])
                table.setdefault("note_texts", [])
                table.setdefault("note_bboxes", [])
                table.setdefault("note_band_bbox", [])
                table["note_match_reason"] = note_match_reason or "no_footnote_role"
                table.setdefault("note_confidence", 0.0)

            asset_block = next(
                (
                    a
                    for a in state.corpus.raw_assets
                    if str(a.get("block_id", "")) == str(table.get("asset_block_id", ""))
                    and int(a.get("page", 0) or 0) == asset_page
                ),
                None,
            )
            if asset_block is not None:
                rot = ocr_tables._table_has_rotated_content(asset_block)
                if rot:
                    ab = table.get("asset_bbox", [])
                    caption = next(
                        (
                            r["caption"]
                            for r in state.candidate_index.caption_records
                            if r["caption_block_id"] == table.get("caption_block_id")
                            and int(r["caption"].get("page", 0) or 0) == int(table.get("page", 0) or 0)
                        ),
                        None,
                    )
                    cb = (caption.get("bbox") or caption.get("block_bbox") or []) if caption else []
                    if len(ab) >= 4 and len(cb) >= 4:
                        table["render_bbox"] = [
                            min(cb[0], ab[0]),
                            min(cb[1], ab[1]),
                            max(cb[2], ab[2]),
                            max(cb[3], ab[3]),
                        ]
                        table["render_rotation_deg"] = rot

            # Bridge block detection
            table["bridge_block_ids"] = [
                str(block.get("block_id") or "")
                for block in state.corpus.blocks
                if int(block.get("page", 0) or 0) == asset_page
                and block.get("bridge_eligible")
                and str(block.get("layout_region") or "") == "display_zone"
                and block.get("block_id")
            ]

            # Consumed block IDs include notes
            existing_ids = set(table.get("consumed_block_ids") or [])
            for bid in table.get("note_block_ids", []):
                if bid not in existing_ids:
                    table.setdefault("consumed_block_ids", []).append(bid)
        return report


class TableFinalAccountingPass:
    name = "table_final_accounting"

    def run(self, state):
        report = PassReport(pass_name=self.name)
        state.completeness = {
            "total_numbered_tables": len(
                [r for r in state.candidate_index.caption_records if r.get("formal_table_number") is not None]
            ),
            "accounted_for": len(
                [r for r in state.candidate_index.caption_records if r.get("status") in {"matched", "held"}]
            ),
            "details": [
                {"caption_block_id": r["caption_block_id"], "status": r.get("status", "pending")}
                for r in state.candidate_index.caption_records
            ],
        }
        return report
