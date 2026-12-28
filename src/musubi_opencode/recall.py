"""Expand scoped previews before OpenCode chooses excerpts. No writes or model calls."""

from __future__ import annotations

import json
import re
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from time import time
from typing import Any

from musubi_harness.plugin_mcp import PluginMcpFacade
from musubi_harness.plugin_runtime import RuntimeConfig

from .corrections import latest_address, subject_date

Row = dict[str, Any]
VALID_STATES = {"provisional", "matured", "promoted"}
MAX_GETS = 5
MAX_CHARS = 24000


def payload(reply: Row) -> Row:
    if reply.get("isError"):
        return {}
    data = reply.get("structuredContent", {}).get("result")
    return data if isinstance(data, dict) else {}


def owned(config: RuntimeConfig, row: Row) -> bool:
    plane = row.get("plane")
    oid = row.get("object_id")
    return (
        plane in ("episodic", "curated", "concept", "artifact")
        and row.get("namespace") == f"{config.presence}/{plane}"
        and isinstance(oid, str)
        and 0 < len(oid) <= 512
        and row.get("state", "provisional") in VALID_STATES
    )


def truncated(row: Row) -> bool:
    length = row.get("content_length")
    return row.get("content_truncated") is True or (
        row.get("content_truncated") is not False
        and isinstance(length, int)
        and length > len(str(row.get("content", "")))
    )


def audit_date(row: Row, query: str) -> str:
    # Match deliberately filed corrections only. A transcript starts with User:.
    text = row.get("content")
    if not isinstance(text, str) or row.get("plane") != "episodic":
        return ""
    if not re.search(r"Source: wiki/[\w/-]+\.md\b", text):
        return ""
    return subject_date(text, query)


class OpenCodeFacade(PluginMcpFacade):
    def _get(self, config: RuntimeConfig, row: Row) -> Row | None:
        address = {key: row[key] for key in ("namespace", "plane", "object_id")}
        record = payload(super().call_tool(config, "musubi_get", address))
        if not record or record.get("content_truncated") or record.get("state") not in VALID_STATES:
            return None
        if any(
            record.get(k, row["plane"] if k == "plane" else None) != v for k, v in address.items()
        ):
            return None
        body, preview = record.get("content"), row.get("content")
        if (
            not isinstance(body, str)
            or not isinstance(preview, str)
            or not body.startswith(preview)
        ):
            return None
        if len(body) <= len(preview) or (
            row.get("content_length")
            and row["content_length"] not in (len(body), len(body.encode("utf-8")))
        ):
            return None
        return {
            **row,
            "content": body,
            "content_truncated": False,
            "expanded": True,
            "state": record["state"],
            "created_at": record.get("created_at", row.get("created_at")),
        }

    def expand(self, config: RuntimeConfig, rows: list[Row]) -> list[Row]:
        targets = [
            i
            for i, row in enumerate(rows)
            if truncated(row) and owned(config, row) and not row.get("preview_only")
        ][:MAX_GETS]
        output = list(rows)
        remaining = MAX_CHARS - sum(
            len(r["content"]) for r in rows if r.get("correction_lookup") and r.get("expanded")
        )
        if targets:
            with ThreadPoolExecutor(max_workers=MAX_GETS) as pool:
                jobs = {i: pool.submit(self._get, config, rows[i]) for i in targets}
                for i, job in jobs.items():
                    try:
                        full = job.result()
                    except (OSError, TypeError, ValueError, RuntimeError, KeyError):
                        continue
                    if full and len(full["content"]) <= remaining:
                        output[i] = full
                        remaining -= len(full["content"])
        for i, row in enumerate(output):
            if truncated(row):
                output[i] = {**row, "content_truncated": True, "preview_only": True}
        return output

    def _correction(
        self, config: RuntimeConfig, query: str, data: Row, namespace: str
    ) -> Row | None:
        # Remote recent is supplemental for other clients and fresh installs.
        recent = payload(
            super().call_tool(
                config,
                "musubi_recent",
                {"tags": ["audit-correction"], "limit": 20, "namespace": namespace},
            )
        )
        candidates = recent.get("results")
        if not isinstance(candidates, list):
            data["correction_lookup_unavailable"] = True
            candidates = []
        matches = [
            r
            for r in candidates
            if isinstance(r, dict) and owned(config, r) and audit_date(r, query)
        ]
        selected = max(matches, key=lambda r: audit_date(r, query), default=None)
        try:
            address = latest_address(self.runtime.data_root(), config, query)
        except (sqlite3.Error, OSError, TypeError, ValueError):
            data["correction_lookup_unavailable"] = True
            return selected
        if not address:
            return selected
        stamp, oid = address
        if selected and (
            audit_date(selected, query) > stamp
            or (audit_date(selected, query) == stamp and selected["object_id"] != oid)
        ):
            return selected
        # Re-read even when the recent preview contains the same ID. A local
        # receipt proves past delivery, never current validity or permission.
        key = {"object_id": oid, "namespace": config.episodic_namespace, "plane": "episodic"}
        record = payload(super().call_tool(config, "musubi_get", key))

        def reject() -> None:
            # Do not re-promote this ID through a stale semantic hit.
            data["results"][:] = [r for r in data["results"] if r.get("object_id") != oid]

        if not record:
            reject()
            data["correction_lookup_unavailable"] = True
            return None
        until = record.get("valid_until_epoch")
        start = record.get("valid_from_epoch")
        if (
            record.get("namespace") != key["namespace"]
            or record.get("object_id") != oid
            or record.get("plane", "episodic") != "episodic"
            or record.get("state") not in VALID_STATES
            or record.get("superseded_by")
            or not isinstance(record.get("tags"), list)
            or "audit-correction" not in record["tags"]
            or (isinstance(until, (float, int)) and until <= time())
            or (isinstance(start, (float, int)) and start > time())
            or record.get("content_truncated")
        ):
            reject()
            return None
        current = {
            **key,
            "content": record.get("content"),
            "state": record["state"],
            "created_at": record.get("created_at"),
            "updated_at": record.get("updated_at"),
        }
        if audit_date(current, query) != stamp:
            reject()
            return None
        text = current["content"]
        current.update(
            content_length=len(text),
            content_truncated=False,
            expanded=True,
            correction_lookup="verified_history",
        )
        if len(text) > MAX_CHARS:
            current.update(
                content=text[:300], content_truncated=True, expanded=False, preview_only=True
            )
        return current

    def call_tool(self, config: RuntimeConfig, name: str, arguments: Row) -> Row:
        reply = super().call_tool(config, name, arguments)
        if name not in ("musubi_search", "musubi_recent") or reply.get("isError"):
            return reply
        data = payload(reply)
        rows = data.get("results")
        if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows):
            return reply
        query = arguments.get("query", "") if name == "musubi_search" else ""
        # Never widen an explicitly narrowed plane or namespace.
        if (
            query
            and arguments.get("namespace", config.presence)
            in (config.presence, config.episodic_namespace)
            and (not arguments.get("planes") or "episodic" in arguments["planes"])
        ):
            selected = self._correction(
                config, query, data, arguments.get("namespace", config.presence)
            )
            if selected:

                def same_record(r: Row) -> bool:
                    return all(r.get(k) == selected[k] for k in ("object_id", "namespace", "plane"))

                ranked = next((r for r in rows if same_record(r)), None)
                top = dict(selected)
                if "score" in top:
                    top["recent_score"] = top.pop("score")
                    top.pop("score_kind", None)
                if ranked is not None:
                    # Keep the semantic score, but prefer freshly confirmed text.
                    if not top.get("correction_lookup"):
                        top = dict(ranked)
                    else:
                        for field in ("score", "score_kind", "extra"):
                            if field in ranked:
                                top[field] = ranked[field]
                top["matched_correction"] = True
                rows = [top] + [r for r in rows if not same_record(r)]
                rows = rows[: arguments.get("limit", 5)]
        rows = self.expand(config, rows)
        if query:
            rows.sort(key=lambda r: audit_date(r, query) if owned(config, r) else "", reverse=True)
        data["results"] = rows
        reply["content"] = [{"type": "text", "text": json.dumps(data, sort_keys=True)}]
        return reply
