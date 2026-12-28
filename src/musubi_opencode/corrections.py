"""Find verified correction addresses. The ledger is never a source of returned text."""

from __future__ import annotations

import json
import re
import sqlite3
from contextlib import closing
from datetime import date
from pathlib import Path

from musubi_harness.plugin_runtime import RuntimeConfig

HEADER = re.compile(r"^Correction (\d{4}-\d\d-\d\d) \| ([^|\n]{2,64}) \| ")


def subject_date(text: str, query: str) -> str:
    match = HEADER.match(text)
    if not match:
        return ""
    stamp, subject = match.groups()
    if subject.casefold() not in query.casefold():
        return ""
    try:
        date.fromisoformat(stamp)
    except ValueError:
        return ""
    return stamp if re.search(r"(?<!\w)" + re.escape(subject) + r"(?!\w)", query, re.I) else ""


def latest_address(root: Path, config: RuntimeConfig, query: str) -> tuple[str, str] | None:
    """Match before limiting. A same-day revision wins by verification time."""
    db = root / config.actor / config.zone / "shadow.db"
    if not db.is_file():
        return None
    # Select only deliberate saves and their short headers. Restrict the
    # event_id range before joining so automatic chat history stays out.
    sql = """
        WITH manual AS MATERIALIZED (
            SELECT rowid AS id FROM delivery_events
            WHERE event_id GLOB 'opencode:remember:*'
        )
        SELECT d.object_id, substr(d.content, 1, 96), d.verified_at, d.tags_json
        FROM manual AS m
        CROSS JOIN delivery_events AS d ON d.rowid = m.id
        CROSS JOIN capture_events AS c ON c.event_id = d.event_id
        WHERE c.actor = ? AND c.presence = ? AND c.zone = ? AND c.source = 'opencode'
          AND d.namespace = ? AND d.state = 'verified' AND d.object_id IS NOT NULL
          AND d.tags_json LIKE '%"audit-correction"%'
    """
    params = (config.actor, config.presence, config.zone, config.episodic_namespace)
    newest: tuple[str, float, str] | None = None
    uri = db.resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=0.15)) as conn:
        for oid, header, verified, tags in conn.execute(sql, params):
            if not isinstance(header, str) or not isinstance(oid, str) or not 0 < len(oid) <= 512:
                continue
            stamp = subject_date(header, query)
            if not stamp:
                continue
            topics = json.loads(tags)
            if not isinstance(topics, list) or "audit-correction" not in topics:
                continue
            candidate = (stamp, float(verified or 0), oid)
            if newest is None or candidate > newest:
                newest = candidate
    return (newest[0], newest[2]) if newest else None
