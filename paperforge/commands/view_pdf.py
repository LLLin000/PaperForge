"""``paperforge view-pdf`` — on-demand figure/table/page PNG rendering for AI agents."""

from __future__ import annotations

import argparse
import sys

from paperforge import __version__ as PF_VERSION
from paperforge.core.errors import ErrorCode
from paperforge.core.result import PFError, PFResult


def run(args: argparse.Namespace) -> int:
    json_output = bool(getattr(args, "json", False))
    try:
        from paperforge.services.pdf_vision import render_pdf_region_for_agent

        bbox_arg = str(getattr(args, "bbox", "") or "").strip()
        bbox_vals = None
        if bbox_arg:
            parts = [float(x.strip()) for x in bbox_arg.split(",") if x.strip()]
            if len(parts) != 4:
                raise ValueError("--bbox must be 4 comma-separated floats x0,y0,x1,y1")
            bbox_vals = parts

        data = render_pdf_region_for_agent(
            args.vault_path,
            str(args.key),
            object_id=str(getattr(args, "object_id", "") or ""),
            page=getattr(args, "page", None),
            bbox=bbox_vals,
            dpi=int(getattr(args, "dpi", 150) or 150),
        )
        res = PFResult(ok=True, command="view-pdf", version=PF_VERSION, data=data)
        if json_output:
            print(res.to_json())
        else:
            print(
                f"view-pdf: {data['paper_key']} source={data['source']} "
                f"page={data['page']} size={data['width']}x{data['height']}"
            )
        return 0
    except Exception as exc:  # noqa: BLE001
        res = PFResult(
            ok=False,
            command="view-pdf",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.VALIDATION_ERROR, message=str(exc)),
        )
        if json_output:
            print(res.to_json())
        else:
            print(f"Error: {exc}", file=sys.stderr)
        return 1
