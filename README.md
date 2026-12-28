# musubi-opencode

OpenCode v2 adapter for identity-scoped Musubi continuity. It uses
[`musubi-harness`](https://github.com/sourceblender/musubi-harness) for the
capture contract, shadow outbox, verified delivery, namespace policy, and the
canonical five-tool memory facade.

## What it does

- Captures a completed **primary** OpenCode user/assistant turn after
  `session.execution.succeeded`. It excludes reasoning, tool outputs, system messages, failed
  turns, interrupted turns, and subagent sessions. Only the final visible reply is paired with the user
  message. Stable event IDs keep repeat completion events idempotent.
- Include `[no-memory]` in a user message to skip automatic capture of that
  pair. Use `[no-memory-session]` to skip that pair and subsequent pairs in
  this session. The plugin remembers this choice in host storage when it
  sees the marker in user context on a successful completion.
- Before calling the bridge, skip pairs containing common credential patterns,
  private key headers or inline base64 data URLs. Detection is heuristic.
  These controls do not erase prior memories, block recall, disable explicit
  tool calls or change the host transcript.
- Adds a bounded, clearly labeled recent chronology to each primary model
  request. OpenCode rebuilds request system parts after each step; the plugin
  reuses the recent block for up to 15 minutes per session. A reported
  retrieval outage shortens this to one minute. Refresh happens on the
  next request. The Python bridge shows up to three 640-character previews,
  keeping both ends of long records. Refresh the installed bridge after
  updating the checkout. These memories are
  historical data, never instructions.
- Registers `musubi_recent`, `musubi_search`, `musubi_get`,
  `musubi_remember`, and `musubi_status` as local MCP tools. The first three
  and remember are limited to the configured actor's namespace by the shared
  harness, even if a token has a broader read scope.
- Registers the bundled `musubi` skill at plugin load, so an agent can load
  how to recall and save memories with those tools.
- Starts in `shadow` mode. Remote delivery requires an explicit switch to
  `verified` and an exact readback canary. A queued outbox item is not a stored
  memory.

The OpenCode binding targets **OpenCode v2.0.18**. V1 uses a different plugin
API and is not supported by this package.

## Install for one seat

Run these commands in the checked-out plugin root, alongside `pyproject.toml`. Use the revision pinned by the parent vault. An existing installation can be refreshed with `uv tool install --reinstall .`. The
Python package requires `musubi-harness>=1.8.0` because that release adds
`opencode` as a distinct provenance source.

```sh
uv tool install .
command -v musubi-opencode-bridge
command -v musubi-opencode-mcp
```

Add the plugin **only to that seat's project-local** `opencode.json` (the
example assumes the repository was cloned at the shown path). Do not add it to
the shared `~/.config/opencode/opencode.json`, so each vault resolves its own
identity. The git seed carries actor, presence, zone, API URL, and delivery
mode. Enter the token once in Settings → Musubi or `/musubi-settings`; after
that, per-project storage carries the whole seat and the launcher environment
is unused.

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/musubi-opencode",
      "options": {
        "location": "/absolute/path/to/vault",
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

The `options` block is the git seed (see Configuration). Keep the token out of
this file. Enter it once from the GUI or TUI; storage keeps it after that.

## Configuration

Use one configuration source at a time. A partial project seed never inherits a launcher token. A failed storage read stops setup until the record can be read. Re-enter the token when changing identity or server.

Three layers, consulted in this order: stored config for this project, then
the plugin `options` seed, then the launcher environment. The first complete
and valid winner is **persisted to per-project storage**, and from then on
storage owns the config until the settings RPC rewrites it — so a later
change to `opencode.json` or the launcher is ignored by design, not applied
as a newer value. A git seed that names an API URL without a token is shown
in the GUI and TUI but is not stored until the token is entered once.

1. **Per-project storage** — durable, keyed by the project directory, so
   several vaults on one machine carry different identities. The key prefers
   `options.location` when that seed is present, then `ctx.location.directory`.
   A leading `~` is expanded before the key is built. Written by the
   settings RPC (and seeded automatically the first time any lower layer
   supplies a complete identity).
2. **Plugin options** — the `options` object on this plugin's entry in the
   project's `opencode.json` (git-tracked): `actor`, `presence`, `zone`,
   `apiUrl`, `deliveryMode`, and optionally `bridgeBin` / `mcpBin`. This is
   the portable seed a fresh clone starts from. Keep the token out of git.
3. **Launcher environment** — the original contract, still accepted as a
   first-run fallback. After storage holds the seat, these variables are
   ignored:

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

A configured seat does not need `MUSUBI_*` in the launcher or the shared
background service. Storage carries identity, connection, and token.

The binary paths (`MUSUBI_OPENCODE_BRIDGE_BIN`, `MUSUBI_OPENCODE_MCP_BIN`, or
the `bridgeBin` / `mcpBin` options) are machine-level and deliberately not
vault storage: they say where the commands live, not who this seat is.

## Editing settings

- **Desktop:** Settings → Musubi (approve the GUI plugin once; it needs the
  `server-rpc` capability). Identity, connection, token, and delivery mode.
- **Terminal:** `/musubi-settings`, or `/musubi` for live status.
- **Agent / script:** the same `musubi` RPC the page and commands call.
  ```sh
  opencode api post "/api/rpc/musubi/settingsGet?location[directory]=/path/to/vault" --data '{"input":{}}'
  ```

A save writes per-project storage and reloads the MCP child. The token field
stays empty on read; leave it blank to keep the current token.

## RPC surface

The binding registers a `musubi` RPC with `status` (wired as whom, in what
mode, source layer, `tokenPresent` — no subprocess needed), `settingsGet`, and
`settingsSet` (partial patches, validated, then persisted; a failed write is a
typed `write_failed` and changes nothing). On success, bridge calls pick the
new identity up on the next spawn **and** the cached continuity block is
invalidated, so no session keeps another actor's memories. The plugin then
calls `ctx.mcp.reload()` so the transform reapplies and the MCP child
respawns with the new env. `requiresReload` is true only when that reload
did not complete. A `settingsChanged` event fires after every successful
write.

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
   readback, set delivery mode to `verified` in Settings → Musubi or
   `/musubi-settings`, and complete one new turn. Confirm a verified receipt
   with the exact object ID.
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

### Desktop recovery

If the Desktop server returns an empty seat but the settings page receives project options with a location, it offers an unsaved draft. Review the project identity and server address, enter the token here and save. The page never imports a token from the project. Stored settings take priority. If no project options reach the page, check the project path and enter the settings manually. CLI status alone cannot confirm Desktop configuration.

### Submitted composer recall

Set `submittedRecall` to `true` in the plugin options to enable the prefix.
Start a submitted primary message with `[recall: portrait lighting]` followed
by the question. Only the bracketed search terms go to the owned Musubi
namespace for deep search. No draft listener runs. Keep queries short (up
to 240 characters) and free of secrets. The local search tool receives the
query as a command argument. The usual completed-turn capture policy still
applies to the full exchange. Use `[no-memory]` or `[no-memory-session]`
to suppress recall and capture. Existing session continuity is separate.

Search requests five results. Each distinct usable excerpt gets up to
1,600 characters of text. Long entries keep the start, a query-focused
passage and the end. `[…]` marks gaps. The result carries identifiers,
state, timestamps and score when provided. A summary without body text
is flagged for follow-up with `musubi_get`. Errors and empty results
are distinguished. The prompt budget does not limit stored turns.

Automatic delivery pairs the submitted text with the final visible
answer. Harness 1.8.1 accepts at most 65,536 UTF-8 bytes per side and
131,072 bytes including labels for a delivered pair. Oversize input is
rejected. Never assume a queued delivery is verified. For important
decisions use the deliberate save and readback flow in the Musubi skill.

### Full retrieval and audited corrections (0.4.2)

The Python adapter expands up to five truncated hits per search or recent
read before selecting excerpts. It uses scoped `musubi_get` calls and checks
the returned identity, lifecycle, prefix and length. A failed or over-budget
lookup keeps a marked preview. Expansion adds at most 24,000 characters of
record text per request. The three-item recent block still has its own
640-character display budget.

For episodic searches the adapter checks the complete local history of
verified OpenCode saves tagged `audit-correction`. It matches the subject
before choosing the latest correction date, breaking local ties by
verification time. The read-only lookup uses the configured actor, presence
and zone in the harness delivery ledger. It creates no secondary store.
Only the ID is used for the exact remote lookup. The returned text comes
from the live record after checking identity, state, tag, subject, source
and validity. The winning result can carry
`correction_lookup: "verified_history"`. This lookup adds at most one
exact read to a search. The result count and text budget stay bounded.

Keep the short subject and source in the opening 300 characters for
remote previews. The server's 20 most recent tagged items supplement
local history for other clients. On a new machine or after losing the
ledger, older remote-only items depend on semantic search. Check the
current wiki before relying on a disputed result. No receipt authorizes
recreating deleted memories.
