from __future__ import annotations

import argparse
import sys

from paperforge import __version__ as PF_VERSION
from paperforge.core.errors import ErrorCode
from paperforge.core.result import PFError, PFResult
from paperforge.embedding.relations import find_related_papers


def run(args: argparse.Namespace) -> int:
    try:
        data = find_related_papers(
            args.vault_path,
            args.paper,
            limit=getattr(args, "limit", 10),
            min_score=getattr(args, "min_score", 0.15),
            mode=getattr(args, "mode", "hybrid"),
            include_evidence=not getattr(args, "no_evidence", False),
        )
        result = PFResult(ok=True, command="related", version=PF_VERSION, data=data)
    except LookupError as exc:
        result = PFResult(
            ok=False,
            command="related",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.VALIDATION_ERROR, message=str(exc)),
        )
    except FileNotFoundError as exc:
        result = PFResult(
            ok=False,
            command="related",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.VAULT_NOT_FOUND, message=str(exc)),
        )
    except Exception as exc:
        result = PFResult(
            ok=False,
            command="related",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(exc)),
        )

    if getattr(args, "json", False):
        print(result.to_json())
    else:
        if result.ok:
            center = result.data.get("center", {})
            related = result.data.get("related", [])
            print(
                f"Related papers for [{center.get('citation_key') or center.get('zotero_key')}] "
                f"({center.get('title', '')[:60]}): {len(related)} found"
            )
            for idx, item in enumerate(related, start=1):
                types = ", ".join(item.get("relation_types") or [])
                print(
                    f"  {idx:2d}. [{item.get('score', 0):.3f}] "
                    f"{item.get('citation_key') or item.get('zotero_key')} "
                    f"({item.get('year') or '?'}) [{types}] — {item.get('title', '')[:70]}"
                )
        else:
            print(f"Error: {result.error.message}", file=sys.stderr)

    return 0 if result.ok else 1
