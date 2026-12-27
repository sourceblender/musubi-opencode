# musubi-opencode

OpenCode v2 adapter for identity-scoped Musubi continuity. It uses
[`musubi-harness`](https://github.com/sourceblender/musubi-harness) for the
capture contract, shadow outbox, verified delivery, namespace policy, and the
canonical five-tool memory facade.

## What it does

- Captures a completed **primary** OpenCode user/assistant turn after
  `session.execution.succeeded`. It excludes reasoning, tool outputs, system messages, failed
  turns, interrupted turns, and subagent sessions. Visible text before and
  after tool calls is retained. The stable event ID makes repeat completion
  events idempotent.
- Adds a bounded, clearly labeled recent chronology to each primary model
  request. OpenCode rebuilds request system parts after each step; the plugin
  caches one retrieval per session within a plugin instance and applies it
  whenever that instance handles another request. These memories are
  historical data, never instructions.
- Registers `musubi_recent`, `musubi_search`, `musubi_get`,
  `musubi_remember`, and `musubi_status` as local MCP tools. The first three
  and remember are limited to the configured actor's namespace by the shared
  harness, even if a token has a broader read scope.
- Starts in `shadow` mode. Remote delivery requires an explicit switch to
  `verified` and an exact readback canary. A queued outbox item is not a stored
  memory.

The OpenCode binding targets **OpenCode v2.0.18**. V1 uses a different plugin
API and is not supported by this package.

## Install for one seat

Install the Python commands and the OpenCode plugin from this repository. The
Python package requires `musubi-harness>=1.8.0` because that release adds
`opencode` as a distinct provenance source.

```sh
uv tool install 'git+https://github.com/sourceblender/musubi-opencode.git@v0.2.0'
command -v musubi-opencode-bridge
command -v musubi-opencode-mcp
```

Add the plugin **only to that seat's project-local** `opencode.json` (the
example assumes the repository was cloned at the shown path). Do not add it to
the shared `~/.config/opencode/opencode.json`, so each vault resolves its own
identity. On the very first start you may still launch with
`opencode --standalone`: the default TUI connects to a shared background
service whose environment may not contain this seat's token or identity. Once
a complete identity has been seeded (see Configuration), storage carries it
and `--standalone` is only a precaution. Restart the seat after the project
config and launcher are in place.

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/musubi-opencode",
      "options": {
        "actor": "iris",
        "presence": "iris/agent",
        "zone": "home",
        "apiUrl": "https://your-musubi-server",
        "deliveryMode": "shadow"
      }
    }
  ]
}
```

The `options` block is the git seed (see Configuration); the token belongs in
the launcher, not in this file.

## Configuration

Three layers, consulted in this order: stored config for this project, then
the plugin `options` seed, then the launcher environment. The first complete
winner is **persisted to per-project storage**, and from then on storage
owns the config until the settings RPC rewrites it — so a later change to
`opencode.json` or the launcher is ignored by design, not applied as a newer
value. Every start after the first reads the same values regardless of who
remembers to export what.

1. **Per-project storage** — durable, keyed by the project directory, so
   several vaults on one machine carry different identities. Written by the
   settings RPC (and seeded automatically the first time any lower layer
   supplies a complete identity).
2. **Plugin options** — the `options` object on this plugin's entry in the
   project's `opencode.json` (git-tracked): `actor`, `presence`, `zone`,
   `apiUrl`, `deliveryMode`, and optionally `bridgeBin` / `mcpBin`. This is
   the portable seed a fresh clone starts from. Keep the token out of git.
3. **Launcher environment** — the original contract, still fully supported:

```sh
MUSUBI_ACTOR=iris
MUSUBI_PRESENCE=iris/agent
MUSUBI_ZONE=home
MUSUBI_API_URL=https://your-musubi-server
MUSUBI_TOKEN=<seat-specific-jwt>
MUSUBI_DELIVERY_MODE=shadow
```

The `MUSUBI_*` identity triple is all-or-nothing, `zone` must be `home` or
`work` (the harness's set), and the API URL/token pair must be both or
neither; the plugin validates a candidate with the same rules as the Python
runtime before storing it, so nothing storable can break the next bridge
call. A write that fails to persist is reported as a typed `write_failed`
error and changes nothing, in memory or on disk. The JWT's unverified
presence and write-scope claims are checked locally before a remote request;
the Musubi server remains the authority for validity. Local enqueue
subprocesses receive no endpoint or token.

**The token never leaves the server.** `settingsGet` returns the config with
`token` omitted and a `tokenPresent` boolean instead, so RPC and log callers
cannot leak it. Children (the bridge subprocess and the MCP server) receive
the resolved config as an explicit environment — including empty strings for
absent fields — so a stale value inherited from a shared background service
cannot shadow this project's choice.

Because resolution no longer depends on the launcher, `opencode --standalone`
is a **precaution rather than a requirement**: a seat that has completed one
configured start keeps its identity in per-project storage. Launch standalone
anyway while several identities share one machine, until each vault has been
seeded.

The binary paths (`MUSUBI_OPENCODE_BRIDGE_BIN`, `MUSUBI_OPENCODE_MCP_BIN`, or
the `bridgeBin` / `mcpBin` options) are machine-level and deliberately not
vault storage: they say where the commands live, not who this seat is.

## RPC surface

The binding registers a `musubi` RPC with `status` (wired as whom, in what
mode, source layer, `tokenPresent` — no subprocess needed), `settingsGet`, and
`settingsSet` (partial patches, validated, then persisted; a failed write is a
typed `write_failed` and changes nothing). On success, bridge calls pick the
new identity up on the next spawn **and** the cached continuity block is
invalidated, so no session keeps another actor's memories; the MCP child was
registered at setup, so it needs a reload. A `settingsChanged` event fires
after every successful write.

## Verify deployment

1. In the seat launcher environment, call `musubi-opencode-mcp` with MCP
   `tools/list` and confirm exactly the five tools above.
2. Start a new OpenCode session. Its first model request should receive a
   `## Musubi continuity` block. A service failure must say *unavailable*;
   it is not an empty memory set.
3. Finish one ordinary primary turn in the persistent OpenCode TUI. Check the seat-specific
   `~/.local/state/musubi-opencode/<actor>/<zone>/shadow.db` for one
   `source=opencode` event. Repeat the completion notification and confirm the event
   is not duplicated. A subagent turn must not produce one.
4. After a reviewed write-token canary has verified an exact object ID and
   readback, set `MUSUBI_DELIVERY_MODE=verified`, restart OpenCode, and
   complete one new turn. Confirm a verified receipt with the exact object ID.
5. Exercise `musubi_recent` and `musubi_get` in the owned namespace. Try a
   foreign actor namespace and confirm the tool refuses it. Read
   `~/.local/state/musubi-opencode/degraded.jsonl` if any step fails.

The local OpenCode log records one `continuity context hook` line per session
within a plugin instance and `continuity injected` lines with a character
count for that instance's first two model requests. It
does not log memory contents. Those lines prove the adapter reached and
mutated the hook, but only a model-side or outgoing-request check proves the
provider received the block.

## Development

```sh
bun install
bun test
uv venv .venv
uv pip install --python .venv/bin/python -e '.[dev]'
ruff check src tests
mypy src
.venv/bin/python -m pytest
```

The OpenCode plugin is in `plugin/`; the Python bridge and MCP server are in
`src/musubi_opencode/`. The host adapter owns OpenCode event parsing and does
not implement its own outbox, memory API, or namespace policy.
