"""Use isolated ledgers only. Never add fixtures to a real seat."""

import json
import sqlite3

import pytest
from musubi_harness.plugin_mcp import PluginMcpFacade
from musubi_harness.plugin_runtime import RuntimeConfig

from musubi_opencode.corrections import latest_address
from musubi_opencode.mcp import facade

CFG = RuntimeConfig(actor="iris", presence="iris/agent", zone="home")
TAG = "audit-correction"


def note(subject="Iris", stamp="2026-12-01"):
    return f"Correction {stamp} | {subject} | Reviewed. Source: wiki/sources/example.md"


def add(db, oid, text, when=1, *, presence=CFG.presence, tag=TAG, state="verified", manual=True):
    event = ("opencode:remember:" if manual else "opencode:") + oid
    db.execute(
        "INSERT INTO capture_events VALUES (?,?,?,?,?)",
        (event, CFG.actor, presence, CFG.zone, "opencode"),
    )
    db.execute(
        "INSERT INTO delivery_events VALUES (?,?,?,?,?,?,?)",
        (event, oid, presence + "/episodic", state, text, when, json.dumps([tag])),
    )


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    monkeypatch.setattr(facade.runtime, "data_root", lambda: tmp_path)
    path = tmp_path / CFG.actor / CFG.zone / "shadow.db"
    path.parent.mkdir(parents=True)
    db = sqlite3.connect(path)
    db.executescript("""
        CREATE TABLE capture_events (
            event_id TEXT PRIMARY KEY,actor TEXT,presence TEXT,zone TEXT,source TEXT);
        CREATE TABLE delivery_events (
            event_id TEXT PRIMARY KEY,object_id TEXT,namespace TEXT,state TEXT,
            content TEXT,verified_at REAL,tags_json TEXT);
    """)
    try:
        yield db
    finally:
        db.close()


def remote(monkeypatch, *, recent=None, patch=None, fail=False):
    calls = []

    def serve(self, config, name, args):
        if name == "musubi_get":
            calls.append(args)
            if fail:
                return {"isError": True}
            data = {**args, "state": "matured", "tags": [TAG], "content": note(), **(patch or {})}
        else:
            data = {"results": (recent or []) if name == "musubi_recent" else []}
        return {"structuredContent": {"result": data}}

    monkeypatch.setattr(PluginMcpFacade, "call_tool", serve)
    return calls


def search(query="IRIS framing", **kwargs):
    output = facade.call_tool(CFG, "musubi_search", {"query": query, "limit": 1, **kwargs})
    assert output["structuredContent"]["result"] == json.loads(output["content"][0]["text"])
    return output["structuredContent"]["result"]


def test_older_correction_survives_unrelated_growth(ledger, monkeypatch):
    add(ledger, "original", note() + " Local-only text.")
    for i in range(1000):
        add(ledger, str(i), note(f"Model {i}", "2026-12-15"), i + 2)
    ledger.commit()
    recent = [
        dict(
            object_id=str(i),
            plane="episodic",
            namespace=CFG.episodic_namespace,
            content=note(f"Model {i}", "2026-12-15"),
        )
        for i in range(999, 979, -1)
    ]
    calls = remote(monkeypatch, recent=recent)
    [row] = search()["results"]
    assert row["matched_correction"] and row["correction_lookup"] == "verified_history"
    assert row["content"] == note() and "score" not in row
    assert calls == [dict(object_id="original", namespace=CFG.episodic_namespace, plane="episodic")]
    assert ledger.total_changes == 2002


def test_latest_dated_then_verified_and_scope(ledger, tmp_path, monkeypatch):
    add(ledger, "a", note())
    add(ledger, "b", note(), 2)
    add(ledger, "backfill", note(stamp="2026-11-01"), 3)
    for i, args in enumerate(
        [dict(presence="iris/other"), dict(tag="other"), dict(manual=False), dict(state="pending")]
    ):
        add(ledger, "exclude" + str(i), note(), 4, **args)
    ledger.commit()
    assert latest_address(tmp_path, CFG, "Iris") == ("2026-12-01", "b")
    assert latest_address(tmp_path, CFG, "irises") is None
    calls = remote(monkeypatch)
    assert not search(planes=["artifact"])["results"]
    assert not search(namespace="iris/other")["results"]
    assert not calls
    assert search(namespace=CFG.episodic_namespace)["results"][0]["object_id"] == "b"
    add(ledger, "c", note(), 5)
    ledger.commit()
    assert search()["results"][0]["object_id"] == "c"


@pytest.mark.parametrize(
    "patch",
    [
        {"state": "retracted"},
        {"valid_until_epoch": 1},
        {"namespace": "iris/other/episodic"},
        {"superseded_by": "new"},
        {"object_id": "wrong"},
        {"tags": []},
        {"content": note("Other")},
        {"content": "Missing source"},
    ],
)
def test_never_promote_stale_or_unverified(ledger, monkeypatch, patch):
    add(ledger, "old", note())
    ledger.commit()
    remote(monkeypatch, patch=patch)
    assert not search()["results"]


def test_offline_never_returns_ledger_text(ledger, monkeypatch):
    add(ledger, "old", note())
    ledger.commit()
    remote(monkeypatch, fail=True)
    assert search() == {"results": [], "correction_lookup_unavailable": True}


def test_broken_ledger_preserves_remote_results(ledger, monkeypatch):
    ledger.execute("DROP TABLE delivery_events")
    ledger.commit()
    remote(
        monkeypatch,
        recent=[
            dict(
                object_id="new", plane="episodic", namespace=CFG.episodic_namespace, content=note()
            )
        ],
    )
    result = search()
    assert result["correction_lookup_unavailable"]
    assert result["results"][0]["object_id"] == "new"


def test_stale_semantic_duplicate_cannot_restore_withdrawn_correction(ledger, monkeypatch):
    add(ledger, "gone", note())
    ledger.commit()

    def serve(self, config, name, args):
        row = dict(
            plane="episodic",
            namespace=CFG.episodic_namespace,
            object_id="gone",
            content=note(),
            tags=[TAG],
            state="matured",
        )
        data = dict(row, state="retracted") if name == "musubi_get" else {"results": [row]}
        return {"structuredContent": {"result": data}}

    monkeypatch.setattr(PluginMcpFacade, "call_tool", serve)
    assert not search()["results"]


def test_newer_remote_record_wins(ledger, monkeypatch):
    add(ledger, "local", note())
    ledger.commit()
    calls = remote(
        monkeypatch,
        recent=[
            dict(
                plane="episodic",
                namespace=CFG.episodic_namespace,
                object_id="new",
                content=note(stamp="2026-12-02"),
            )
        ],
    )
    assert search()["results"][0]["object_id"] == "new"
    assert not calls
