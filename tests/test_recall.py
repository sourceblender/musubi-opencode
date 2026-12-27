import json

from musubi_harness.plugin_mcp import PluginMcpFacade
from musubi_harness.plugin_runtime import RuntimeConfig

from musubi_opencode.continuity import OpenCodeContinuity
from musubi_opencode.mcp import facade

CFG = RuntimeConfig(actor="iris", presence="iris/agent", zone="home")
ROW = dict(
    plane="episodic",
    namespace=CFG.episodic_namespace,
    object_id="one",
    state="matured",
    content="abc",
    content_truncated=True,
    content_length=6,
)
FULL = dict(ROW, content="abcdef", content_truncated=False)


def reply(data):
    return {"structuredContent": {"result": data}, "isError": False}


def test_scoped_expansion(monkeypatch):
    def get(self, config, name, args):
        assert name == "musubi_get"
        assert args == {k: ROW[k] for k in ("object_id", "namespace", "plane")}
        return reply(FULL)

    monkeypatch.setattr(PluginMcpFacade, "call_tool", get)
    rows = [ROW, dict(ROW, namespace="iris/another/episodic"), dict(ROW, state="retracted")]
    expanded = facade.expand(CFG, rows)
    assert expanded[0]["content"] == "abcdef"
    assert expanded[0]["expanded"] and not expanded[0]["content_truncated"]
    assert all(x["preview_only"] for x in expanded[1:])
    assert ROW["content"] == "abc"
    monkeypatch.setattr(facade.runtime, "runtime_config", lambda: CFG)
    assert OpenCodeContinuity._rows({"results": [ROW]})[0]["expanded"]


def test_failed_or_mismatched_readback(monkeypatch):
    for patch in (
        {"object_id": "wrong"},
        {"namespace": "iris/wrong"},
        {"content": "xxxyyy"},
        {"state": "retracted"},
        {"content": "abcd"},
        {"content_truncated": True},
    ):
        monkeypatch.setattr(
            PluginMcpFacade, "call_tool", lambda *a, patch=patch: reply(dict(FULL, **patch))
        )
        assert facade.expand(CFG, [ROW])[0]["preview_only"]
    monkeypatch.setattr(PluginMcpFacade, "call_tool", lambda *a: {"isError": True})
    assert facade.expand(CFG, [ROW])[0]["preview_only"]


def test_matching_audit_first_with_original_retained(monkeypatch):
    def correction(scope, stamp, oid):
        return dict(
            FULL,
            object_id=oid,
            score=1798412738,
            content=f"Correction {stamp} | {scope} | Updated. Source: wiki/sources/a.md",
        )

    def serve(self, config, name, args):
        if name == "musubi_recent":
            assert args["tags"] == ["audit-correction"]
            return reply(
                {
                    "results": [
                        correction("Iris", "2026-02-01", "old"),
                        correction("Iris", "2026-03-01", "new"),
                        correction("Other", "2026-04-01", "wrong"),
                    ]
                }
            )
        assert name == "musubi_search"
        return reply({"results": [FULL]})

    monkeypatch.setattr(PluginMcpFacade, "call_tool", serve)

    def search(**kw):
        result = facade.call_tool(CFG, "musubi_search", kw)
        assert json.loads(result["content"][0]["text"]) == result["structuredContent"]["result"]
        rows = result["structuredContent"]["result"]["results"]
        if rows[0]["object_id"] == "new":
            assert "score" not in rows[0] and rows[0]["matched_correction"]
        return [r["object_id"] for r in rows]

    assert search(query="iris review") == ["new", "one"]
    assert search(query="iris review", limit=1) == ["new"]
    assert search(query="irises") == ["one"]
    assert search(query="iris", planes=["artifact"]) == ["one"]
    assert search(query="iris", namespace="iris/agent/curated") == ["one"]


def test_bounded_expansion(monkeypatch):
    calls = []

    def get(self, config, name, args):
        calls.append(name)
        return reply(dict(FULL, object_id=args["object_id"], content="abc" + "x" * 8997))

    monkeypatch.setattr(PluginMcpFacade, "call_tool", get)
    output = facade.expand(
        CFG, [dict(ROW, object_id=str(i), content_length=9000) for i in range(10)]
    )
    assert len(calls) == 5
    assert sum(bool(r.get("expanded")) for r in output) == 2
    assert all(r.get("preview_only") for r in output[2:])


def test_correction_keeps_search_score_and_source_identity(monkeypatch):
    item = dict(FULL, content="Correction 2026-12-27 | Iris | Grade. Source: wiki/sources/a.md")

    def serve(self, config, name, args):
        if name == "musubi_recent":
            return reply({"results": [dict(item, score=1798412738)]})
        return reply({"results": [dict(item, score=0.77)]})

    monkeypatch.setattr(PluginMcpFacade, "call_tool", serve)
    result = facade.call_tool(CFG, "musubi_search", {"query": "Iris grade"})
    rows = result["structuredContent"]["result"]["results"]
    assert len(rows) == 1 and rows[0]["matched_correction"] and rows[0]["score"] == 0.77
