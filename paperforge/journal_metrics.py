"""Multi-source journal impact factor & partition resolver.

Resolution precedence (fast-first, zero-config fallback):
1. Vault/Zotero local plugin caches (``zoterostyle.json`` in vault or ``zotero_dir``)
2. Explicit Zotero ``extra`` metadata (``影响因子:``, ``IF:``, ``JCR:``, ``中科院分区:``)
3. Persistent SQLite ``journal_metrics`` cache inside ``paperforge.db`` (90d hit TTL, 7d miss TTL)
4. Optional EasyScholar API (when ``easyscholar`` credential is configured) -> ``source="jcr"``
   - Protected by SQLite negative caching (7d TTL), per-request politeness throttle
     (``PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S``, default 0.35s), per-sync unique-journal cap
     (``PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC``, default 25), normalized-name in-memory dedup,
     and HTTP 429/403 + 3-consecutive-error circuit breaker with cooldown.
5. Free OpenAlex ``/sources`` open metrics (``2yr_mean_citedness``) -> ``source="openalex_2yr"``

Never raises during sync; offline failures fail soft and preserve empty or cached values.
"""

from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path

from paperforge.core.io import read_json

logger = logging.getLogger(__name__)

_CACHE_TTL_SECONDS = 90 * 86400
_MISS_CACHE_TTL_SECONDS = 7 * 86400
_EASYSCHOLAR_MISS_SOURCE = "easyscholar_miss"
_MISS_SOURCES = frozenset({_EASYSCHOLAR_MISS_SOURCE})

_DEFAULT_EASYSCHOLAR_MIN_INTERVAL_S = 0.35
_DEFAULT_EASYSCHOLAR_MAX_PER_SYNC = 25
_DEFAULT_EASYSCHOLAR_MAX_CONSECUTIVE_ERRORS = 3
_DEFAULT_EASYSCHOLAR_COOLDOWN_S = 900.0

_INMEM_CACHE: dict[str, dict[str, str]] = {}
_INMEM_MISS_OFFLINE: set[tuple[str, str]] = set()
_INMEM_MISS_NETWORK: set[tuple[str, str]] = set()
_LOCAL_DB_CACHE: dict[Path, tuple[int, dict, dict[str, dict]]] = {}
_PRELOADED_NORM_INDEX: dict[int, tuple[int, dict[str, dict]]] = {}
_MODE_CACHE: dict[str, tuple[int, str, str]] = {}
_OPENALEX_BACKOFF_UNTIL = 0.0
_OPENALEX_SEED_BY_NAME: dict[str, dict] | None = None
_OPENALEX_SEED_BY_ISSN: dict[str, dict] | None = None

_EASYSCHOLAR_LOCK = threading.Lock()
_EASYSCHOLAR_LAST_REQUEST_AT = 0.0
_EASYSCHOLAR_BATCH_QUERIED: set[str] = set()
_EASYSCHOLAR_BATCH_CAPPED: set[str] = set()
_EASYSCHOLAR_CONSECUTIVE_ERRORS = 0
_EASYSCHOLAR_BREAKER_TRIPPED = False
_EASYSCHOLAR_BREAKER_REASON = ""
_EASYSCHOLAR_COOLDOWN_UNTIL = 0.0


_ISSN_TO_EASYSCHOLAR_NAME: dict[str, str] = {
    "20751729": "Life-Basel",
    "20763417": "Applied Sciences-Basel",
    "20711050": "Sustainability-Basel",
    "22279032": "Healthcare-Basel",
    "22279067": "Children-Basel",
    "20797737": "Biology-Basel",
    "22237747": "Plants-Basel",
    "20762615": "Animals-Basel",
    "23065354": "Bioengineering-Basel",
    "20738994": "Symmetry-Basel",
    "16489144": "Medicina-Lithuania",
    "1010660X": "Medicina-Lithuania",
    "20734395": "Agronomy-Basel",
    "14242818": "Diversity-Basel",
    "10994300": "Entropy-Switz",
    "20734441": "Water-Sui",
}

_SHORT_NAME_EASYSCHOLAR_ALIASES: dict[str, tuple[str, ...]] = {
    "life": ("Life-Basel",),
    "biology": ("Biology-Basel",),
    "plants": ("Plants-Basel",),
    "animals": ("Animals-Basel",),
    "bioengineering": ("Bioengineering-Basel",),
    "healthcare": ("Healthcare-Basel",),
    "children": ("Children-Basel",),
    "symmetry": ("Symmetry-Basel",),
    "sustainability": ("Sustainability-Basel",),
    "applied sciences": ("Applied Sciences-Basel",),
    "medicina": ("Medicina-Lithuania",),
    "agronomy": ("Agronomy-Basel",),
    "diversity": ("Diversity-Basel",),
    "entropy": ("Entropy-Switz",),
    "water": ("Water-Sui",),
}

_MDPI_ISSN_PREFIXES = (
    "2075", "2076", "2079", "2227", "2306", "2223", "2073", "2071", "1424", "1660",
)


def _extract_issns(raw_issn: str) -> list[str]:
    """Extract normalized 8-char ISSNs (no hyphen, uppercase) from a raw ISSN string."""
    if not raw_issn:
        return []
    found = re.findall(r"[0-9]{4}-?[0-9]{3}[0-9Xx]", str(raw_issn))
    out: list[str] = []
    for tok in found:
        clean = tok.replace("-", "").upper()
        if len(clean) == 8 and clean not in out:
            out.append(clean)
    if not out:
        fallback = re.sub(r"[^0-9Xx]", "", str(raw_issn)).upper()
        if len(fallback) == 8:
            out.append(fallback)
    return out


def _easyscholar_query_candidates(journal_name: str, issn: str = "") -> list[str]:
    """Build ordered candidate publicationName strings for EasyScholar, including ISSN & Basel aliases."""
    raw_name = str(journal_name or "").strip()
    norm_name = _norm_journal_name(raw_name)
    candidates: list[str] = []

    def _add(name: str) -> None:
        val = str(name or "").strip()
        if val and val not in candidates:
            candidates.append(val)

    issns = _extract_issns(issn)
    issn_mapped = [_ISSN_TO_EASYSCHOLAR_NAME[i] for i in issns if i in _ISSN_TO_EASYSCHOLAR_NAME]

    # When an ISSN unambiguously maps a short generic name (e.g. "Life" + 2075-1729 -> "Life-Basel"),
    # try the canonical disambiguated JCR title FIRST so EasyScholar resolves on the 1st call.
    for mapped in issn_mapped:
        _add(mapped)

    _add(raw_name)
    # PubMed journals often carry ": ABBR" suffix (e.g. "Journal of intellectual disability research: JIDR").
    if ":" in raw_name:
        _add(raw_name.split(":", 1)[0].strip())

    for alias in _SHORT_NAME_EASYSCHOLAR_ALIASES.get(norm_name, ()):
        _add(alias)

    # Generic MDPI "-Basel" fallback when ISSN carries an MDPI prefix and title has no suffix yet.
    if (
        raw_name
        and "-" not in raw_name
        and any(i.startswith(_MDPI_ISSN_PREFIXES) for i in issns)
    ):
        _add(f"{raw_name}-Basel")

    return candidates


def _norm_journal_name(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(name or "").lower()).strip()


def get_journal_metrics_mode(vault: Path) -> str:
    env_mode = str(os.environ.get("PAPERFORGE_JOURNAL_METRICS_MODE", "") or "").strip()
    cfg_path = vault / "paperforge.json"
    try:
        cfg_mtime = cfg_path.stat().st_mtime_ns if cfg_path.is_file() else -1
    except OSError:
        cfg_mtime = -1
    vault_key = str(vault)
    cached = _MODE_CACHE.get(vault_key)
    if cached is not None and cached[0] == cfg_mtime and cached[1] == env_mode:
        return cached[2]
    mode = "auto"
    try:
        from paperforge.config import load_config

        snap = load_config(vault)
        mode = str(snap.values.get("journal_metrics_mode").value or "auto")
    except Exception:
        mode = env_mode or "auto"
    _MODE_CACHE[vault_key] = (cfg_mtime, env_mode, mode)
    return mode


_get_journal_metrics_mode = get_journal_metrics_mode


def _load_openalex_seed() -> tuple[dict[str, dict], dict[str, dict]]:
    global _OPENALEX_SEED_BY_NAME, _OPENALEX_SEED_BY_ISSN
    if _OPENALEX_SEED_BY_NAME is not None and _OPENALEX_SEED_BY_ISSN is not None:
        return _OPENALEX_SEED_BY_NAME, _OPENALEX_SEED_BY_ISSN
    by_name: dict[str, dict] = {}
    by_issn: dict[str, dict] = {}
    seed_path = Path(__file__).resolve().parent / "data" / "openalex_journal_seed.json"
    if seed_path.is_file():
        try:
            raw = json.loads(seed_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                for name_key, info in raw.items():
                    if isinstance(info, dict) and info.get("if"):
                        norm_n = re.sub(r"[^a-z0-9]+", " ", name_key.lower()).strip()
                        by_name[norm_n] = info
                        issn_val = re.sub(r"[^0-9Xx]", "", str(info.get("issn") or "")).upper()
                        if issn_val:
                            by_issn[issn_val] = info
        except Exception:
            pass
    _OPENALEX_SEED_BY_NAME = by_name
    _OPENALEX_SEED_BY_ISSN = by_issn
    return by_name, by_issn


def _lookup_openalex_seed(journal_name: str, issn: str = "") -> dict[str, str] | None:
    by_name, by_issn = _load_openalex_seed()
    hit = None
    for clean_issn in _extract_issns(issn):
        hit = by_issn.get(clean_issn)
        if hit:
            break
    if not hit and journal_name:
        for cand in _easyscholar_query_candidates(journal_name, issn=issn):
            norm_n = re.sub(r"[^a-z0-9]+", " ", cand.lower()).strip()
            hit = by_name.get(norm_n)
            if hit:
                break
    if hit and hit.get("if"):
        return {
            "impact_factor": f"{float(hit['if']):.1f}",
            "impact_factor_source": "openalex_2yr",
            "journal_partition": "",
        }
    return None

CREATE_JOURNAL_METRICS_TABLE = """
CREATE TABLE IF NOT EXISTS journal_metrics (
    journal_key TEXT PRIMARY KEY,
    journal_name TEXT NOT NULL DEFAULT '',
    issn TEXT NOT NULL DEFAULT '',
    impact_factor TEXT NOT NULL DEFAULT '',
    impact_factor_source TEXT NOT NULL DEFAULT '',
    journal_partition TEXT NOT NULL DEFAULT '',
    fetched_at REAL NOT NULL DEFAULT 0
);
"""


def normalize_journal_key(name: str, issn: str = "") -> str:
    clean_issn = re.sub(r"[^0-9Xx]", "", str(issn or "")).upper()
    clean_name = re.sub(r"[^a-z0-9]+", " ", str(name or "").lower()).strip()
    if clean_issn:
        return f"issn:{clean_issn}|{clean_name}"
    return clean_name


def _ensure_journal_metrics_table(conn: sqlite3.Connection) -> None:
    conn.execute(CREATE_JOURNAL_METRICS_TABLE)


def _read_sqlite_cache(vault: Path, key: str, journal_name: str, issn: str) -> dict[str, str] | None:
    try:
        from paperforge.memory.db import get_memory_db_path, open_live_reader

        db_path = get_memory_db_path(vault)
        if not db_path.is_file():
            return None
        with open_live_reader(vault, db_path) as conn:
            has_tbl = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='journal_metrics'"
            ).fetchone()
            if not has_tbl:
                return None
            clean_name = normalize_journal_key(journal_name, "")
            row = conn.execute(
                """
                SELECT impact_factor, impact_factor_source, journal_partition, fetched_at
                FROM journal_metrics
                WHERE journal_key = ? OR journal_key = ?
                ORDER BY fetched_at DESC LIMIT 1
                """,
                (key, clean_name),
            ).fetchone()
            if not row:
                return None
            source = str(row[1] or "")
            ttl = _MISS_CACHE_TTL_SECONDS if source in _MISS_SOURCES else _CACHE_TTL_SECONDS
            if time.time() - float(row[3] or 0) > ttl:
                return None
            return {
                "impact_factor": str(row[0] or ""),
                "impact_factor_source": source,
                "journal_partition": str(row[2] or ""),
            }
    except Exception:
        return None


def _write_sqlite_cache(
    vault: Path,
    *,
    key: str,
    journal_name: str,
    issn: str,
    metric: dict[str, str],
) -> None:
    if not key:
        return
    if metric.get("impact_factor"):
        _INMEM_MISS_OFFLINE.discard((str(vault), key))
        _INMEM_MISS_NETWORK.discard((str(vault), key))
        norm = normalize_journal_key(journal_name, "")
        if norm:
            _INMEM_MISS_OFFLINE.discard((str(vault), norm))
            _INMEM_MISS_NETWORK.discard((str(vault), norm))
    try:
        if not vault.is_dir():
            return
        from paperforge.memory.db import WriterLock, get_connection, get_memory_db_path
        from paperforge.memory.schema import ensure_schema

        db_path = get_memory_db_path(vault)
        db_path.parent.mkdir(parents=True, exist_ok=True)
        existed = db_path.is_file()
        with WriterLock(vault, timeout=2.0), closing(get_connection(db_path)) as conn:
            if not existed:
                ensure_schema(conn)
            _ensure_journal_metrics_table(conn)
            now = time.time()
            for k in {key, normalize_journal_key(journal_name, "")} - {""}:
                conn.execute(
                    """
                    INSERT INTO journal_metrics(
                        journal_key, journal_name, issn,
                        impact_factor, impact_factor_source, journal_partition, fetched_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(journal_key) DO UPDATE SET
                        impact_factor=excluded.impact_factor,
                        impact_factor_source=excluded.impact_factor_source,
                        journal_partition=excluded.journal_partition,
                        fetched_at=excluded.fetched_at
                    """,
                    (
                        k,
                        journal_name,
                        issn,
                        metric.get("impact_factor", ""),
                        metric.get("impact_factor_source", ""),
                        metric.get("journal_partition", ""),
                        now,
                    ),
                )
            conn.commit()
    except Exception:
        pass


def parse_extra_journal_metric(extra: str) -> dict[str, str]:
    """Extract IF and CAS/JCR partitions from Zotero Extra text lines."""
    if not extra:
        return {"impact_factor": "", "impact_factor_source": "", "journal_partition": ""}
    if_val = ""
    m_if = re.search(
        r"(?:影响因子|SCI(?:影响因子)?|IF)\s*[:：]\s*([0-9]+(?:\.[0-9]+)?)",
        extra,
        re.IGNORECASE,
    )
    if m_if:
        if_val = m_if.group(1)

    parts: list[str] = []
    m_jcr = re.search(r"JCR(?:分区)?\s*[:：]\s*(Q[1-4])", extra, re.IGNORECASE)
    if m_jcr:
        parts.append(m_jcr.group(1).upper())
    m_cas = re.search(r"中科院(?:分区(?:升级版|基础版)?)?\s*[:：]\s*([^\r\n;]+)", extra)
    if m_cas:
        cas_text = m_cas.group(1).strip()
        if cas_text and cas_text not in parts:
            parts.append(cas_text)

    return {
        "impact_factor": if_val,
        "impact_factor_source": "extra" if if_val else "",
        "journal_partition": " · ".join(parts),
    }


def _find_zotero_plugin_db_candidates(vault: Path, zotero_dir: Path | None) -> list[Path]:
    candidates: list[Path] = []
    try:
        from paperforge.config import load_vault_config

        candidates.append(vault / load_vault_config(vault)["system_dir"] / "Zotero" / "zoterostyle.json")
    except Exception:
        pass
    if zotero_dir is not None and zotero_dir.is_dir():
        for name in (
            "zoterostyle.json",
            "journal-tags-cache.json",
            "easyscholar.json",
            "if_cache.json",
        ):
            candidates.append(zotero_dir / name)
            candidates.append(zotero_dir / "zoterostyle" / name)
            candidates.append(zotero_dir / "journal-tags" / name)
    return candidates


def _get_cached_local_db(path: Path) -> tuple[dict, dict[str, dict]] | None:
    try:
        mtime_ns = path.stat().st_mtime_ns if path.is_file() else -1
    except OSError:
        return None
    if mtime_ns < 0:
        return None
    cached = _LOCAL_DB_CACHE.get(path)
    if cached is not None and cached[0] == mtime_ns:
        return cached[1], cached[2]
    try:
        loaded = read_json(path)
    except Exception:
        return None
    if not isinstance(loaded, dict):
        return None
    norm_index: dict[str, dict] = {}
    for k, v in loaded.items():
        if isinstance(k, str) and isinstance(v, dict):
            norm_index.setdefault(_norm_journal_name(k), v)
    _LOCAL_DB_CACHE[path] = (mtime_ns, loaded, norm_index)
    return loaded, norm_index


def _lookup_local_zoterostyle(
    journal_name: str,
    vault: Path,
    zotero_dir: Path | None,
    preloaded_db: dict | None = None,
) -> dict[str, str] | None:
    dbs: list[tuple[dict, dict[str, dict]]] = []
    if preloaded_db:
        db_id = id(preloaded_db)
        db_len = len(preloaded_db)
        cached_pre = _PRELOADED_NORM_INDEX.get(db_id)
        if cached_pre is not None and cached_pre[0] == db_len:
            norm_pre = cached_pre[1]
        else:
            norm_pre = {}
            for k, v in preloaded_db.items():
                if isinstance(k, str) and isinstance(v, dict):
                    norm_pre.setdefault(_norm_journal_name(k), v)
            _PRELOADED_NORM_INDEX[db_id] = (db_len, norm_pre)
        dbs.append((preloaded_db, norm_pre))
    for path in _find_zotero_plugin_db_candidates(vault, zotero_dir):
        pair = _get_cached_local_db(path)
        if pair is not None:
            dbs.append(pair)

    norm_target = _norm_journal_name(journal_name)
    for db, norm_index in dbs:
        entry = db.get(journal_name)
        if not isinstance(entry, dict):
            entry = norm_index.get(norm_target)
        if not isinstance(entry, dict):
            continue
        rank = entry.get("rank", entry)
        if not isinstance(rank, dict):
            continue
        sciif = rank.get("sciif", "") or rank.get("sci", "") or ""
        jcr = str(rank.get("sciUp") or rank.get("jcr") or "").strip()
        cas = str(rank.get("sciUpSmall") or rank.get("cas") or "").strip()
        parts = [p for p in (jcr, cas) if p]
        if sciif:
            return {
                "impact_factor": str(sciif),
                "impact_factor_source": "zotero_plugin",
                "journal_partition": " · ".join(parts),
            }
    return None


def _easyscholar_endpoint() -> str:
    override = os.environ.get("PAPERFORGE_EASYSCHOLAR_BASE_URL", "").strip()
    if override:
        return override
    return "https://www.easyscholar.cc/open/getPublicationRank"


def _easyscholar_min_interval_s() -> float:
    raw = os.environ.get("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "").strip()
    if not raw:
        return _DEFAULT_EASYSCHOLAR_MIN_INTERVAL_S
    try:
        return max(0.0, float(raw))
    except ValueError:
        return _DEFAULT_EASYSCHOLAR_MIN_INTERVAL_S


def _easyscholar_max_per_sync() -> int:
    raw = os.environ.get("PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC", "").strip()
    if not raw:
        return _DEFAULT_EASYSCHOLAR_MAX_PER_SYNC
    try:
        return max(0, int(raw))
    except ValueError:
        return _DEFAULT_EASYSCHOLAR_MAX_PER_SYNC


def _easyscholar_max_consecutive_errors() -> int:
    raw = os.environ.get("PAPERFORGE_EASYSCHOLAR_MAX_CONSECUTIVE_ERRORS", "").strip()
    if not raw:
        return _DEFAULT_EASYSCHOLAR_MAX_CONSECUTIVE_ERRORS
    try:
        return max(1, int(raw))
    except ValueError:
        return _DEFAULT_EASYSCHOLAR_MAX_CONSECUTIVE_ERRORS


def _easyscholar_cooldown_s() -> float:
    raw = os.environ.get("PAPERFORGE_EASYSCHOLAR_COOLDOWN_S", "").strip()
    if not raw:
        return _DEFAULT_EASYSCHOLAR_COOLDOWN_S
    try:
        return max(0.0, float(raw))
    except ValueError:
        return _DEFAULT_EASYSCHOLAR_COOLDOWN_S


def reset_easyscholar_sync_budget(*, clear_cooldown: bool = False) -> None:
    """Reset per-sync EasyScholar lookup counter & batch breaker state.

    When *clear_cooldown* is False (default for production syncs), an active
    429/403 cooldown timestamp is preserved across back-to-back syncs.
    """
    global _EASYSCHOLAR_CONSECUTIVE_ERRORS, _EASYSCHOLAR_BREAKER_TRIPPED
    global _EASYSCHOLAR_BREAKER_REASON, _EASYSCHOLAR_COOLDOWN_UNTIL
    global _EASYSCHOLAR_LAST_REQUEST_AT
    with _EASYSCHOLAR_LOCK:
        _EASYSCHOLAR_BATCH_QUERIED.clear()
        _EASYSCHOLAR_BATCH_CAPPED.clear()
        _EASYSCHOLAR_CONSECUTIVE_ERRORS = 0
        _EASYSCHOLAR_BREAKER_TRIPPED = False
        _EASYSCHOLAR_BREAKER_REASON = ""
        if clear_cooldown:
            _EASYSCHOLAR_COOLDOWN_UNTIL = 0.0
            _EASYSCHOLAR_LAST_REQUEST_AT = 0.0


def get_easyscholar_guard_stats() -> dict[str, object]:
    """Return a snapshot of EasyScholar anti-ban guard state for diagnostics & tests."""
    with _EASYSCHOLAR_LOCK:
        now = time.time()
        return {
            "live_queries": len(_EASYSCHOLAR_BATCH_QUERIED),
            "capped_journals": len(_EASYSCHOLAR_BATCH_CAPPED),
            "max_per_sync": _easyscholar_max_per_sync(),
            "consecutive_errors": _EASYSCHOLAR_CONSECUTIVE_ERRORS,
            "breaker_tripped": _EASYSCHOLAR_BREAKER_TRIPPED or (now < _EASYSCHOLAR_COOLDOWN_UNTIL),
            "breaker_reason": _EASYSCHOLAR_BREAKER_REASON,
            "cooldown_until": _EASYSCHOLAR_COOLDOWN_UNTIL,
        }


@contextmanager
def easyscholar_sync_batch() -> Iterator[None]:
    """Scope per-sync EasyScholar budget & circuit-breaker logging around a sync pass."""
    reset_easyscholar_sync_budget(clear_cooldown=False)
    try:
        yield
    finally:
        stats = get_easyscholar_guard_stats()
        if stats["breaker_tripped"]:
            logger.warning(
                "EasyScholar circuit breaker tripped (%s); deferred remaining journal lookups to protect rate limit.",
                stats["breaker_reason"] or "cooldown",
            )
        elif int(stats["capped_journals"]) > 0:
            logger.info(
                "EasyScholar per-sync cap reached (%s/%s unique live journals); %s uncached journals will backfill on subsequent syncs.",
                stats["live_queries"],
                stats["max_per_sync"],
                stats["capped_journals"],
            )


def _is_easyscholar_breaker_open_locked() -> bool:
    return _EASYSCHOLAR_BREAKER_TRIPPED or (time.time() < _EASYSCHOLAR_COOLDOWN_UNTIL)


def _trip_easyscholar_breaker(reason: str) -> None:
    global _EASYSCHOLAR_BREAKER_TRIPPED, _EASYSCHOLAR_BREAKER_REASON, _EASYSCHOLAR_COOLDOWN_UNTIL
    cooldown = _easyscholar_cooldown_s()
    with _EASYSCHOLAR_LOCK:
        _EASYSCHOLAR_BREAKER_TRIPPED = True
        _EASYSCHOLAR_BREAKER_REASON = reason
        _EASYSCHOLAR_COOLDOWN_UNTIL = max(_EASYSCHOLAR_COOLDOWN_UNTIL, time.time() + cooldown)


def _record_easyscholar_error(reason: str) -> bool:
    """Increment consecutive-error counter; trips circuit breaker at threshold."""
    global _EASYSCHOLAR_CONSECUTIVE_ERRORS
    threshold = _easyscholar_max_consecutive_errors()
    with _EASYSCHOLAR_LOCK:
        _EASYSCHOLAR_CONSECUTIVE_ERRORS += 1
        err_count = _EASYSCHOLAR_CONSECUTIVE_ERRORS
    if err_count >= threshold:
        _trip_easyscholar_breaker(f"consecutive_errors:{reason}")
        return True
    return False


def _reset_easyscholar_consecutive_errors() -> None:
    global _EASYSCHOLAR_CONSECUTIVE_ERRORS
    with _EASYSCHOLAR_LOCK:
        _EASYSCHOLAR_CONSECUTIVE_ERRORS = 0


def _throttle_easyscholar() -> None:
    global _EASYSCHOLAR_LAST_REQUEST_AT
    min_interval = _easyscholar_min_interval_s()
    with _EASYSCHOLAR_LOCK:
        now = time.monotonic()
        if min_interval > 0 and _EASYSCHOLAR_LAST_REQUEST_AT > 0:
            wait = min_interval - (now - _EASYSCHOLAR_LAST_REQUEST_AT)
            if wait > 0:
                time.sleep(wait)
                now = time.monotonic()
        _EASYSCHOLAR_LAST_REQUEST_AT = now


def _fetch_easyscholar_once(journal_name: str, secret_key: str) -> tuple[dict[str, str] | None, str]:
    with _EASYSCHOLAR_LOCK:
        if _is_easyscholar_breaker_open_locked():
            return None, "breaker_open"

    _throttle_easyscholar()

    url = (
        f"{_easyscholar_endpoint()}?"
        + urllib.parse.urlencode({"secretKey": secret_key, "publicationName": journal_name})
    )
    req = urllib.request.Request(url, headers={"User-Agent": "PaperForge/2.0"})
    try:
        with urllib.request.urlopen(req, timeout=3.5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        api_code = int(payload.get("code", -1))
        if api_code in (429, 403):
            _trip_easyscholar_breaker(f"api_code_{api_code}")
            return None, "rate_limited"
        if api_code != 200:
            _record_easyscholar_error(f"api_code_{api_code}")
            return None, "error"
        _reset_easyscholar_consecutive_errors()
        data = payload.get("data") or {}
        official = data.get("officialRank", {}) if isinstance(data, dict) else {}
        all_rank = (official.get("all") or official.get("select") or {}) if isinstance(official, dict) else {}
        if_val = str(all_rank.get("sciif") or all_rank.get("ssciif") or "").strip()
        if not if_val:
            return None, "not_found"
        jcr = str(all_rank.get("sci") or all_rank.get("ssci") or "").strip()
        cas = str(all_rank.get("sciUp") or all_rank.get("sciUpTop") or all_rank.get("sciUpSmall") or "").strip()
        parts = [p for p in (jcr, f"中科院{cas}" if cas and "区" not in cas else cas) if p]
        return {
            "impact_factor": if_val,
            "impact_factor_source": "jcr",
            "journal_partition": " · ".join(parts),
        }, "ok"
    except urllib.error.HTTPError as exc:
        logger.debug("EasyScholar HTTP %s for %s: %s", exc.code, journal_name, exc)
        if exc.code in (429, 403):
            _trip_easyscholar_breaker(f"http_{exc.code}")
            return None, "rate_limited"
        _record_easyscholar_error(f"http_{exc.code}")
        return None, "error"
    except Exception as exc:
        logger.debug("EasyScholar lookup failed for %s: %s", journal_name, exc)
        _record_easyscholar_error(type(exc).__name__)
        return None, "error"


def _fetch_easyscholar_guarded(journal_name: str, *, issn: str = "") -> tuple[dict[str, str] | None, str]:
    try:
        from paperforge.credentials import CredentialKey, resolve

        secret_key = resolve(CredentialKey("easyscholar"))
    except Exception:
        return None, "no_key"
    if not secret_key:
        return None, "no_key"

    norm_name = _norm_journal_name(journal_name)
    with _EASYSCHOLAR_LOCK:
        if _is_easyscholar_breaker_open_locked():
            return None, "breaker_open"
        max_per_sync = _easyscholar_max_per_sync()
        if norm_name not in _EASYSCHOLAR_BATCH_QUERIED:
            if len(_EASYSCHOLAR_BATCH_QUERIED) >= max_per_sync:
                _EASYSCHOLAR_BATCH_CAPPED.add(norm_name)
                return None, "capped"
            _EASYSCHOLAR_BATCH_QUERIED.add(norm_name)

    candidates = _easyscholar_query_candidates(journal_name, issn=issn)

    saw_error = False
    for cand in candidates:
        res, status = _fetch_easyscholar_once(cand, secret_key)
        if status == "ok" and res and res.get("impact_factor"):
            return res, "ok"
        if status in ("rate_limited", "breaker_open"):
            return None, status
        if status == "error":
            saw_error = True
            with _EASYSCHOLAR_LOCK:
                if _is_easyscholar_breaker_open_locked():
                    return None, "breaker_open"
    if saw_error:
        return None, "error"
    return None, "not_found"


def _fetch_easyscholar(journal_name: str, *, issn: str = "") -> dict[str, str] | None:
    res, _status = _fetch_easyscholar_guarded(journal_name, issn=issn)
    return res


def _fetch_openalex_source(journal_name: str, issn: str = "") -> dict[str, str] | None:
    global _OPENALEX_BACKOFF_UNTIL
    if time.time() < _OPENALEX_BACKOFF_UNTIL:
        return None

    clean_issn = re.sub(r"[^0-9Xx-]", "", str(issn or "")).strip()
    if clean_issn and "-" not in clean_issn and len(clean_issn) == 8:
        clean_issn = f"{clean_issn[:4]}-{clean_issn[4:]}"

    urls: list[str] = []
    if clean_issn:
        urls.append(f"https://api.openalex.org/sources/issn:{urllib.parse.quote(clean_issn)}?select=display_name,summary_stats")
    urls.append(
        "https://api.openalex.org/sources?"
        + urllib.parse.urlencode(
            {"search": journal_name, "per-page": "1", "select": "display_name,summary_stats"}
        )
    )

    for url in urls:
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "PaperForge/2.0 (mailto:support@paperforge.local)"},
        )
        try:
            with urllib.request.urlopen(req, timeout=3.0) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            src = data if "summary_stats" in data else ((data.get("results") or [None])[0])
            if not isinstance(src, dict):
                continue
            cited = (src.get("summary_stats") or {}).get("2yr_mean_citedness")
            if cited is None:
                continue
            val = float(cited)
            if val <= 0:
                continue
            return {
                "impact_factor": f"{val:.1f}",
                "impact_factor_source": "openalex_2yr",
                "journal_partition": "",
            }
        except Exception as exc:
            logger.debug("OpenAlex lookup skipped for %s: %s", journal_name, exc)
            _OPENALEX_BACKOFF_UNTIL = time.time() + 120.0
            return None
    return None


def _cache_inmem_hit(cache_key: str, norm_name: str, metric: dict[str, str]) -> None:
    _INMEM_CACHE[cache_key] = dict(metric)
    if norm_name:
        _INMEM_CACHE[norm_name] = dict(metric)


def _lookup_inmem_hit(cache_key: str, norm_name: str) -> dict[str, str] | None:
    hit = _INMEM_CACHE.get(cache_key)
    if hit is not None:
        return hit
    if norm_name:
        return _INMEM_CACHE.get(norm_name)
    return None


def _is_inmem_miss(miss_set: set[tuple[str, str]], vault_key: str, cache_key: str, norm_name: str) -> bool:
    return (vault_key, cache_key) in miss_set or (bool(norm_name) and (vault_key, norm_name) in miss_set)


def _record_inmem_miss(miss_set: set[tuple[str, str]], vault_key: str, cache_key: str, norm_name: str) -> None:
    miss_set.add((vault_key, cache_key))
    if norm_name:
        miss_set.add((vault_key, norm_name))


def lookup_journal_metric(
    journal_name: str,
    extra: str,
    vault: Path,
    *,
    issn: str = "",
    zotero_dir: Path | None = None,
    preloaded_db: dict | None = None,
    allow_network: bool = False,
) -> dict[str, str]:
    """Resolve journal IF, source provenance, and partition without breaking sync offline."""
    empty = {"impact_factor": "", "impact_factor_source": "", "journal_partition": ""}
    if not journal_name:
        return empty

    cache_key = normalize_journal_key(journal_name, issn)
    norm_name = _norm_journal_name(journal_name)
    mode = get_journal_metrics_mode(vault)
    vault_key = str(vault)
    sqlite_checked = False
    cached_sqlite: dict[str, str] | None = None
    es_negative_cached = False
    es_attempted = False

    def _get_sqlite_once() -> dict[str, str] | None:
        nonlocal sqlite_checked, cached_sqlite, es_negative_cached
        if not sqlite_checked:
            sqlite_checked = True
            cached_sqlite = _read_sqlite_cache(vault, cache_key, journal_name, issn)
            if cached_sqlite and cached_sqlite.get("impact_factor_source") == _EASYSCHOLAR_MISS_SOURCE:
                es_negative_cached = True
        return cached_sqlite

    # When journal_metrics_mode == "easyscholar", fresh EasyScholar cache/API takes
    # precedence over potentially stale Zotero `extra` text.
    if mode == "easyscholar":
        inmem_hit = _lookup_inmem_hit(cache_key, norm_name)
        if inmem_hit and inmem_hit.get("impact_factor_source") == "jcr":
            return dict(inmem_hit)
        if not _is_inmem_miss(_INMEM_MISS_NETWORK, vault_key, cache_key, norm_name):
            cached_es = _get_sqlite_once()
            if cached_es and cached_es.get("impact_factor") and cached_es.get("impact_factor_source") == "jcr":
                _cache_inmem_hit(cache_key, norm_name, cached_es)
                return dict(cached_es)
            if es_negative_cached:
                _record_inmem_miss(_INMEM_MISS_NETWORK, vault_key, cache_key, norm_name)
            elif allow_network:
                es_attempted = True
                es, es_status = _fetch_easyscholar_guarded(journal_name, issn=issn)
                if es and es.get("impact_factor"):
                    _cache_inmem_hit(cache_key, norm_name, es)
                    _write_sqlite_cache(vault, key=cache_key, journal_name=journal_name, issn=issn, metric=es)
                    return es
                if es_status == "not_found":
                    es_negative_cached = True
                    _record_inmem_miss(_INMEM_MISS_NETWORK, vault_key, cache_key, norm_name)
                    _write_sqlite_cache(
                        vault,
                        key=cache_key,
                        journal_name=journal_name,
                        issn=issn,
                        metric={
                            "impact_factor": "",
                            "impact_factor_source": _EASYSCHOLAR_MISS_SOURCE,
                            "journal_partition": "",
                        },
                    )

    # 1. Local zoterostyle / plugin DB
    local = _lookup_local_zoterostyle(journal_name, vault, zotero_dir, preloaded_db=preloaded_db)
    if local and local.get("impact_factor"):
        return local

    # 2. Extra field explicit IF/partition
    extra_m = parse_extra_journal_metric(extra)
    if extra_m.get("impact_factor"):
        return extra_m

    # 3. In-memory or SQLite cached metric (covers EasyScholar & OpenAlex from earlier runs)
    inmem_hit = _lookup_inmem_hit(cache_key, norm_name)
    if inmem_hit and inmem_hit.get("impact_factor"):
        return dict(inmem_hit)

    if (allow_network and _is_inmem_miss(_INMEM_MISS_NETWORK, vault_key, cache_key, norm_name)) or (
        not allow_network and _is_inmem_miss(_INMEM_MISS_OFFLINE, vault_key, cache_key, norm_name)
    ):
        return empty

    cached = _get_sqlite_once()
    if cached and cached.get("impact_factor"):
        _cache_inmem_hit(cache_key, norm_name, cached)
        return dict(cached)

    if mode == "local_only":
        _record_inmem_miss(_INMEM_MISS_OFFLINE, vault_key, cache_key, norm_name)
        _record_inmem_miss(_INMEM_MISS_NETWORK, vault_key, cache_key, norm_name)
        return empty

    # 3.5 Bundled CC0 OpenAlex top-journals offline seed (instant 0ms hit, zero HTTP)
    if mode != "easyscholar":
        seed_hit = _lookup_openalex_seed(journal_name, issn=issn)
        if seed_hit and seed_hit.get("impact_factor"):
            _cache_inmem_hit(cache_key, norm_name, seed_hit)
            return seed_hit

    if not allow_network:
        _record_inmem_miss(_INMEM_MISS_OFFLINE, vault_key, cache_key, norm_name)
        return empty

    # 4. EasyScholar official JCR + CAS if secretKey is saved
    if not es_attempted and not es_negative_cached:
        es, es_status = _fetch_easyscholar_guarded(journal_name, issn=issn)
        if es and es.get("impact_factor"):
            _cache_inmem_hit(cache_key, norm_name, es)
            _write_sqlite_cache(vault, key=cache_key, journal_name=journal_name, issn=issn, metric=es)
            return es
        if es_status == "not_found":
            es_negative_cached = True
            _write_sqlite_cache(
                vault,
                key=cache_key,
                journal_name=journal_name,
                issn=issn,
                metric={
                    "impact_factor": "",
                    "impact_factor_source": _EASYSCHOLAR_MISS_SOURCE,
                    "journal_partition": "",
                },
            )

    if mode == "easyscholar":
        return empty

    # 5. OpenAlex free open 2-year citation proxy
    oa = _fetch_openalex_source(journal_name, issn=issn)
    if oa and oa.get("impact_factor"):
        _cache_inmem_hit(cache_key, norm_name, oa)
        _write_sqlite_cache(vault, key=cache_key, journal_name=journal_name, issn=issn, metric=oa)
        return oa

    _record_inmem_miss(_INMEM_MISS_NETWORK, vault_key, cache_key, norm_name)
    return empty
