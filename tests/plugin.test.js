import { expect, test } from "bun:test"
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../plugin/index.js"
import { settingsKeyFor } from "../plugin/settings.js"
import { skillInfo, registerPluginSkill } from "../plugin/skills.js"
import { readFileSync } from "node:fs"

test("package exports the server, RPC, TUI, and GUI parts", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  expect(pkg.exports["."]).toBe("./index.js")
  expect(pkg.exports["./rpc"]).toBe("./plugin/rpc.js")
  expect(pkg.exports["./tui"]).toBe("./tui.js")
  expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml")
  expect(pkg.files).toContain("skills")
})

test("bundled musubi skill registers with the host", async () => {
  const skill = skillInfo()
  expect(skill.id).toBe("musubi")
  expect(skill.name).toBe("Musubi")
  expect(skill.description).toContain("Musubi")
  expect(skill.path.startsWith("/")).toBe(true)
  expect(skill.content).toContain("musubi_remember")
  expect(skill.content.startsWith("---")).toBe(false)

  let added
  const registration = await registerPluginSkill({
    skill: {
      transform: async (cb) => {
        cb({ add: (entry) => { added = entry } })
        return { dispose: async () => {} }
      },
    },
  })
  expect(added.id).toBe("musubi")
  expect(typeof registration.dispose).toBe("function")
  expect(await registerPluginSkill({})).toBe(null)
})

test("fetches continuity once, applies it to every model request, and disposes the hook", async () => {
  const directory = await mkdtemp(join(tmpdir(), "musubi-opencode-plugin-"))
  const bridge = join(directory, "bridge")
  const calls = join(directory, "calls")
  await writeFile(bridge, '#!/usr/bin/env node\nconst fs = require("node:fs"); process.stdin.resume(); process.stdin.on("end", () => { fs.appendFileSync(process.env.MUSUBI_TEST_BRIDGE_CALLS, "x"); process.stdout.write(JSON.stringify({ok:true,text:process.env.MUSUBI_TEST_BRIDGE_TEXT ?? "## Musubi continuity\\nRecent memory available."})) })\n')
  await chmod(bridge, 0o755)
  const old = Object.fromEntries(["MUSUBI_ACTOR", "MUSUBI_PRESENCE", "MUSUBI_ZONE", "MUSUBI_OPENCODE_BRIDGE_BIN", "MUSUBI_TEST_BRIDGE_CALLS", "MUSUBI_TEST_BRIDGE_TEXT"].map((key) => [key, process.env[key]]))
  Object.assign(process.env, {
    MUSUBI_ACTOR: "iris",
    MUSUBI_PRESENCE: "iris/agent",
    MUSUBI_ZONE: "home",
    MUSUBI_OPENCODE_BRIDGE_BIN: bridge,
    MUSUBI_TEST_BRIDGE_CALLS: calls,
  })
  let contextHook
  let disposed = false
  const context = {
    mcp: { transform: async () => {} },
    session: {
      hook: async (name, callback) => {
        expect(name).toBe("context")
        contextHook = callback
        return { dispose: async () => { disposed = true } }
      },
      get: async () => ({ id: "ses_primary" }),
    },
    event: {
      async *subscribe({ signal }) {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
      },
    },
  }
  try {
    const cleanup = await plugin.setup(context)
    const request = { sessionID: "ses_primary", system: [] }
    await contextHook(request)
    expect(request.system).toEqual([{ type: "text", text: "## Musubi continuity\nRecent memory available." }])
    await contextHook(request)
    expect(request.system).toHaveLength(1)
    const laterRequest = { sessionID: "ses_primary", system: [] }
    await contextHook(laterRequest)
    expect(laterRequest.system).toEqual([{ type: "text", text: "## Musubi continuity\nRecent memory available." }])
    expect(await Bun.file(calls).text()).toBe("x")
    process.env.MUSUBI_TEST_BRIDGE_TEXT = "  \n  "
    const emptyRequest = { sessionID: "ses_empty", system: [] }
    await contextHook(emptyRequest)
    expect(emptyRequest.system).toHaveLength(0)
    process.env.MUSUBI_TEST_BRIDGE_TEXT = "## Musubi continuity\nRecovered memory."
    await contextHook(emptyRequest)
    expect(emptyRequest.system).toEqual([{ type: "text", text: "## Musubi continuity\nRecovered memory." }])
    expect(await Bun.file(calls).text()).toBe("xxx")
    const now = Date.now
    try {
      Date.now = () => now() + 16 * 60_000
      const later = { sessionID: "ses_primary", system: [] }
      await contextHook(later)
      expect(later.system[0].text).toContain("Recovered memory.")
      expect(await Bun.file(calls).text()).toBe("xxxx")
    } finally { Date.now = now }
    await cleanup()
    expect(disposed).toBe(true)
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  }
})

test("resolves from env, persists to storage, hands children the identity after the launcher env is gone, and applies a validated patch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "musubi-opencode-e2e-"))
  const bridge = join(directory, "bridge")
  await writeFile(bridge, '#!/usr/bin/env node\nprocess.stdin.resume(); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ok:true,text:"actor="+(process.env.MUSUBI_ACTOR||"none")})))\n')
  await chmod(bridge, 0o755)

  const store = new Map()
  const storage = {
    get: async (k) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : undefined),
    set: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))) },
    remove: async (k) => { store.delete(k) },
  }
  let mcpConfig
  let rpcHandlers
  let contextHook
  let rpcDisposed = false
  let mcpDisposed = false
  let mcpReloads = 0
  const vault = "/vaults/e2e"
  const context = {
    location: { directory: vault },
    options: { bridgeBin: bridge },
    storage,
    mcp: {
      transform: async (cb) => {
        cb({ set: (_n, cfg) => { mcpConfig = cfg } })
        return { dispose: async () => { mcpDisposed = true } }
      },
      reload: async () => { mcpReloads += 1 },
    },
    session: { hook: async (_name, cb) => { contextHook = cb; return { dispose: async () => {} } }, get: async () => ({ id: "ses_primary" }) },
    event: { async *subscribe({ signal }) { await new Promise((r) => signal.addEventListener("abort", r, { once: true })) } },
    rpc: { register: async (_def, handlers) => { rpcHandlers = handlers; return { events: { emit: async () => {} }, dispose: async () => { rpcDisposed = true } } } },
  }

  // Isolate from the host: any MUSUBI_* the machine exports is hidden and restored.
  const saved = {}
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("MUSUBI_")) { saved[key] = process.env[key]; delete process.env[key] }
  }
  Object.assign(process.env, { MUSUBI_ACTOR: "e2e", MUSUBI_PRESENCE: "e2e/agent", MUSUBI_ZONE: "home", MUSUBI_API_URL: "http://memory.test", MUSUBI_TOKEN: "jwt-abc" })
  const cleanup = await plugin.setup(context)

  // setup persisted the launcher identity into per-project storage
  expect(store.has(settingsKeyFor(vault))).toBe(true)
  // the MCP child config carries the identity explicitly
  expect(mcpConfig.environment.MUSUBI_ACTOR).toBe("e2e")

  // settingsGet never leaks the token
  const got = await rpcHandlers.settingsGet({})
  expect(got.tokenPresent).toBe(true)
  expect("token" in got.config).toBe(false)

  // even after the launcher env is gone, a bridge call still receives the identity
  for (const k of ["MUSUBI_ACTOR", "MUSUBI_PRESENCE", "MUSUBI_ZONE"]) delete process.env[k]
  const request = { sessionID: "ses_primary", system: [] }
  await contextHook(request)
  expect(request.system).toEqual([{ type: "text", text: "actor=e2e" }])

  // apply a validated patch through the RPC
  const ctxErr = { error: (id, _msg, payload) => ({ [id]: payload }) }
  for (const patch of [{apiUrl:"https://other.invalid"}, {actor:"other", presence:"other/agent"}]) {
    await rpcHandlers.settingsSet({config:patch},ctxErr)
    expect((await rpcHandlers.settingsGet()).config).toEqual(got.config)
  }
  const set = await rpcHandlers.settingsSet({ config: { deliveryMode: "verified" } }, ctxErr)
  expect(set).toEqual({ ok: true, requiresReload: false })
  expect(mcpReloads).toBe(1)
  expect(store.get(settingsKeyFor(vault)).deliveryMode).toBe("verified")

  // a bad patch is rejected and does not persist
  const bad = await rpcHandlers.settingsSet({ config: { actor: "Bad Actor" } }, ctxErr)
  expect(bad.rejected.reason).toContain("identity_config_invalid")

  // a zone the Python runtime would reject is rejected here too, not persisted
  const badZone = await rpcHandlers.settingsSet({ config: { zone: "studio" } }, ctxErr)
  expect(badZone.rejected.reason).toContain("identity_config_invalid")
  expect(store.get(settingsKeyFor(vault)).zone).toBe("home")

  // a failing durable write is reported, not swallowed as success
  const realSet = storage.set
  storage.set = async () => { throw new Error("disk gone") }
  const failed = await rpcHandlers.settingsSet({ config: { deliveryMode: "shadow" } }, ctxErr)
  expect(failed.write_failed.reason).toContain("could not be written")
  expect(store.get(settingsKeyFor(vault)).deliveryMode).toBe("verified")
  storage.set = realSet

  await cleanup()
  expect(rpcDisposed).toBe(true)
  expect(mcpDisposed).toBe(true)

  for (const key of Object.keys(process.env)) if (key.startsWith("MUSUBI_")) delete process.env[key]
  Object.assign(process.env, saved)
  await rm(directory, { recursive: true, force: true })
})

test("an invalid stored config reaches no child — no token, no half-wiring", async () => {
  const store = new Map([
    [settingsKeyFor("/vaults/broken"), { actor: "iris", presence: "iris/agent", zone: "home", token: "jwt" }],
  ])
  const storage = {
    get: async (k) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : undefined),
    set: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))) },
    remove: async (k) => { store.delete(k) },
  }
  let mcpConfig
  let rpcHandlers
  const context = {
    location: { directory: "/vaults/broken" },
    options: {},
    storage,
    mcp: { transform: async (cb) => { cb({ set: (_n, cfg) => { mcpConfig = cfg } }); return { dispose: async () => {} } }, reload: async () => {} },
    session: { hook: async () => ({ dispose: async () => {} }), get: async () => ({ id: "ses" }) },
    event: { async *subscribe({ signal }) { await new Promise((r) => signal.addEventListener("abort", r, { once: true })) } },
    rpc: { register: async (_d, handlers) => { rpcHandlers = handlers; return { events: { emit: async () => {} }, dispose: async () => {} } } },
  }
  const saved = {}
  for (const key of Object.keys(process.env)) if (key.startsWith("MUSUBI_")) { saved[key] = process.env[key]; delete process.env[key] }
  const cleanup = await plugin.setup(context)
  // token without apiUrl fails validation; children get an all-empty env
  expect(mcpConfig.environment.MUSUBI_TOKEN).toBe("")
  expect(mcpConfig.environment.MUSUBI_ACTOR).toBe("")
  const status = await rpcHandlers.status({})
  expect(status.configured).toBe(false)
  expect(status.source).toBe("storage")
  expect(status.invalid ?? (await rpcHandlers.settingsGet({})).invalid).toBe("connection_config_incomplete")
  await cleanup()
  for (const key of Object.keys(process.env)) if (key.startsWith("MUSUBI_")) delete process.env[key]
  Object.assign(process.env, saved)
})

test("options seed a seat with no launcher env, and the settings RPC can add the token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "musubi-opencode-gui-"))
  const bridge = join(directory, "bridge")
  await writeFile(bridge, '#!/usr/bin/env node\nprocess.stdin.resume(); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ok:true,text:"actor="+(process.env.MUSUBI_ACTOR||"none")})))\n')
  await chmod(bridge, 0o755)
  const store = new Map()
  const storage = {
    get: async (k) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : undefined),
    set: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))) },
    remove: async (k) => { store.delete(k) },
  }
  let rpcHandlers
  const vault = "/vaults/gui"
  const context = {
    location: { directory: vault },
    options: {
      bridgeBin: bridge,
      actor: "iris",
      presence: "iris/agent",
      zone: "home",
      apiUrl: "http://memory.test",
      deliveryMode: "shadow",
    },
    storage,
    mcp: { transform: async (cb) => { cb({ set: () => {} }); return { dispose: async () => {} } }, reload: async () => {} },
    session: { hook: async () => ({ dispose: async () => {} }), get: async () => ({ id: "ses" }) },
    event: { async *subscribe({ signal }) { await new Promise((r) => signal.addEventListener("abort", r, { once: true })) } },
    rpc: { register: async (_d, handlers) => { rpcHandlers = handlers; return { events: { emit: async () => {} }, dispose: async () => {} } } },
  }
  const saved = {}
  for (const key of Object.keys(process.env)) if (key.startsWith("MUSUBI_")) { saved[key] = process.env[key]; delete process.env[key] }
  const cleanup = await plugin.setup(context)
  const before = await rpcHandlers.settingsGet({})
  expect(before.config.actor).toBe("iris")
  expect(before.tokenPresent).toBe(false)
  expect(before.invalid).toBe("connection_config_incomplete")
  const ctxErr = { error: (id, _msg, payload) => ({ [id]: payload }) }
  const set = await rpcHandlers.settingsSet({ config: { token: "jwt-gui" } }, ctxErr)
  expect(set).toEqual({ ok: true, requiresReload: false })
  expect(store.get(settingsKeyFor(vault)).token).toBe("jwt-gui")
  const after = await rpcHandlers.settingsGet({})
  expect(after.tokenPresent).toBe(true)
  expect("token" in after.config).toBe(false)
  await cleanup()
  for (const key of Object.keys(process.env)) if (key.startsWith("MUSUBI_")) delete process.env[key]
  Object.assign(process.env, saved)
  await rm(directory, { recursive: true, force: true })
})

test("installation guide uses the checked-out package and both entry points", () => {
  const root = new URL("../", import.meta.url)
  const guide = readFileSync(new URL("README.md", root), "utf8")
  const project = readFileSync(new URL("pyproject.toml", root), "utf8")
  expect(guide.match(/^uv tool install .*$/gm)).toEqual(["uv tool install ."])
  for (const name of ["bridge", "mcp"]) {
    expect(project).toContain(`musubi-opencode-${name} = "musubi_opencode.${name}:main"`)
  }
})

test("submitted recall uses the scoped MCP executable only for primary opted-in requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "musubi-recall-"))
  const bin = join(dir, "fixture")
  let hook
  const ctx = {
    options: { location:dir, mcpBin:bin, bridgeBin:bin },
    storage: new Map([[settingsKeyFor(dir), {
      actor:"iris", presence:"iris/agent", zone:"home", apiUrl:"http://localhost", token:"fixture"
    }]]),
    mcp: { transform:async () => {} },
    session: {
      get:async ({sessionID}) => ({id:sessionID, parentID:sessionID === "child" ? "root" : undefined}),
      context:async () => [{type:"user", id:"u1", text:"[recall: blue] private follow-up"}],
      hook:async (_, fn) => { hook = fn; return {dispose:async () => {}} },
    },
    event:{async *subscribe() {}},
  }
  let cleanup
  try {
    await writeFile(bin, `#!/usr/bin/env node
const fs = require("node:fs")
const request = JSON.parse(fs.readFileSync(0,"utf8"))
if (request.action === "continuity") console.log(JSON.stringify({ok:true,text:"continuity"}))
else {
  fs.appendFileSync(__dirname + "/calls", JSON.stringify(request.params.arguments))
  console.log(JSON.stringify({result:{structuredContent:{result:{results:[{title:"Blue lamp"}]}}}}))
}`, {mode:0o755})
    cleanup = await plugin.setup(ctx)
    const first = {sessionID:"root", system:[]}
    await hook(first)
    expect(first.system.length).toBe(1)
    ctx.options.submittedRecall = true
    await hook({sessionID:"child",system:[]})
    await hook(first)
    await hook(first)
    expect(first.system.length).toBe(2)
    expect(first.system[1].text).toContain("Blue lamp")
    expect(JSON.parse(readFileSync(join(dir,"calls"),"utf8"))).toEqual({query:"blue",mode:"deep",limit:5})
  } finally {
    await cleanup?.()
    await rm(dir, {recursive:true,force:true})
  }
})
