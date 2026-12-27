"""Keep the harness's scoped recent lookup and delivery sweep, customize its preview."""

import json
from typing import Any

from musubi_harness.core import SECRET_RE
from musubi_harness.plugin_continuity import PluginContinuity


class OpenCodeContinuity(PluginContinuity):
    @staticmethod
    def _compact(row: dict[str, Any]) -> str:
        # Prefer the stored turn. A generated summary may omit a later correction.
        record = {}
        for key in ("content", "text", "summary", "headline", "title"):
            raw = row.get(key)
            if isinstance(raw, dict):
                raw = raw.get("text") or raw.get("content")
            if not isinstance(raw, str) or not raw.strip():
                continue
            text = " ".join(raw.split())
            if SECRET_RE.search(text) or "[no-memory" in text.lower():
                return "- [sensitive item omitted]"
            if len(text) > 640:
                text = text[:215] + " […] " + text[-420:]
            record[key] = text
            break
        for key in ("object_id", "namespace", "plane", "state", "importance", "score",
                    "created_at", "updated_at"):
            value = row.get(key)
            if isinstance(value, (int, float)):
                record[key] = value
            elif isinstance(value, str) and len(value) <= (512 if key == "object_id" else 128):
                if not SECRET_RE.search(value):
                    record[key] = value
        return "- " + json.dumps(record, ensure_ascii=False)
