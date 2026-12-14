from __future__ import annotations

from contextlib import closing

from paperforge.journal_metrics import _write_sqlite_cache, normalize_journal_key
from paperforge.memory.db import get_connection, get_memory_db_path
from tests.conftest import canonical_test_config


def test_write_sqlite_cache_persists_row(tmp_path):
    vault = tmp_path
    canonical_test_config(vault)
    db_path = get_memory_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with closing(get_connection(db_path)) as conn:
        conn.commit()

    key = normalize_journal_key("Nature", "1234-5678")
    _write_sqlite_cache(
        vault,
        key=key,
        journal_name="Nature",
        issn="1234-5678",
        metric={
            "impact_factor": "50.5",
            "impact_factor_source": "jcr",
            "journal_partition": "Q1",
        },
    )

    with closing(get_connection(db_path)) as conn:
        row = conn.execute(
            "SELECT impact_factor, impact_factor_source, journal_partition "
            "FROM journal_metrics WHERE journal_key = ?",
            (key,),
        ).fetchone()
    assert row is not None
    assert row[0] == "50.5"
    assert row[1] == "jcr"
    assert row[2] == "Q1"
