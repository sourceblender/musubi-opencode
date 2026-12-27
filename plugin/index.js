import { submittedRecall } from "./recall.js"
import { spawn } from "node:child_process"
import { Plugin } from "@opencode/plugin"
import { automaticTurn } from "./turn.js"
import { resolveMusubi, childEnv, validateConfig } from "./settings.js"
import { Musubi } from "./rpc.js"
import { registerPluginSkill } from "./skills.js"

const BRIDGE_TIMEOUT_MS = 45_000
const MAX_CONTINUITY_SESSIONS = 200

function bridge(request, binary, config, timeout = BRIDGE_TIMEOUT_MS) {
  const env = { ...process.env, ...childEnv(config) }
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"], shell: false, env })
    let output = ""
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      if (output.length + chunk.length > 4_000_000) {
        child.kill("SIGKILL")
        reject(new Error("bridge_response_too_large"))
      } else output += chunk
    })
    child.stderr.resume()
    child.on("error", (cause) => { clearTimeout(timer); reject(cause) })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error(`bridge_exit_${code}`))
      try { resolve(JSON.parse(output)) } catch { reject(new Error("bridge_response_invalid")) }
    })
    child.stdin.on("error", reject)
    child.stdin.end(JSON.stringify(request) + "\n")
  })
}

export default Plugin.define({
  id: "musubi-opencode",
  async setup(ctx) {
    const resolved = await resolveMusubi(ctx)
    const skillRegistration = await registerPluginSkill(ctx)
    const config = resolved.config
    if (!resolved.complete) {
      console.error(
        `musubi-opencode unavailable: seat identity is missing or invalid (source: ${resolved.source}${resolved.invalid ? `, ${resolved.invalid}` : ""}); set it in plugin options, the settings RPC, or the Musubi GUI/TUI`,
      )
    }
    // Machine-level, deliberately not vault storage: where the two Python
    // commands live. Options first, then the legacy launcher vars.
    const bridgeBinary = ctx.options?.bridgeBin || process.env.MUSUBI_OPENCODE_BRIDGE_BIN || "musubi-opencode-bridge"
    const mcpBinary = ctx.options?.mcpBin || process.env.MUSUBI_OPENCODE_MCP_BIN || "musubi-opencode-mcp"
    // Children get the resolved identity explicitly, recomputed per call so a
    // settingsSet lands on the next bridge spawn without a reload. Absent
    // fields are set to empty strings, so a stale launcher value inherited
    // from a shared service cannot shadow this project's choice.
    // An invalid winner is trusted by nothing — not even its own token.
    // Children get an all-empty env in that case, so the Python runtime
    // reports the seat unavailable rather than half-wired.
    const trusted = () => (resolved.invalid ? {} : config)
    const mcpRegistration = await ctx.mcp.transform((editor) => {
      editor.set("musubi", { type: "local", command: [mcpBinary], environment: childEnv(trusted()) })
    })

    const recall = submittedRecall(ctx, request => bridge(request, mcpBinary, trusted(), 12000))
    const continuityCache = new Map()
    const continuityHookSeen = new Set()
    const continuityAppliedCount = new Map()
    const contextHook = await ctx.session.hook("context", async (event) => {
      if (ctx.options?.submittedRecall === true && resolved.complete && !resolved.invalid && config.apiUrl && config.token) {
        try {
          const session = await ctx.session.get({ sessionID: event.sessionID })
          if (!session.parentID) await recall.apply(event)
        } catch {
          // Optional retrieval must never block the turn or log request text.
        }
      }
      let cached = continuityCache.get(event.sessionID)
      if (cached && Date.now() >= cached.expires) cached = null
      if (!cached) {
        const request = (async () => {
          const session = await ctx.session.get({ sessionID: event.sessionID })
          if (session.parentID) return null
          const result = await bridge({ action: "continuity" }, bridgeBinary, trusted())
          if (!result.ok || typeof result.text !== "string" || !result.text.trim()) {
            throw new Error(result.detail || "empty_block")
          }
          return result.text
        })()
        cached = { expires: Date.now() + 15 * 60_000, request }
        continuityCache.set(event.sessionID, cached)
        while (continuityCache.size > MAX_CONTINUITY_SESSIONS) {
          const oldest = continuityCache.keys().next().value
          continuityCache.delete(oldest)
          continuityHookSeen.delete(oldest)
          continuityAppliedCount.delete(oldest)
        }
      }
      try {
        const text = await cached.request
        if (!text || continuityCache.get(event.sessionID) !== cached) return
        if (text.includes("Musubi recent: unavailable")) {
          cached.expires = Math.min(cached.expires, Date.now() + 60_000)
        }
        if (!continuityHookSeen.has(event.sessionID)) {
          continuityHookSeen.add(event.sessionID)
          console.info("musubi-opencode continuity context hook", JSON.stringify({ session_id: event.sessionID }))
        }
        if (!event.system.some((part) => part.type === "text" && part.text === text)) {
          event.system.push({ type: "text", text })
        }
        const applied = (continuityAppliedCount.get(event.sessionID) || 0) + 1
        continuityAppliedCount.set(event.sessionID, applied)
        if (applied <= 2) {
          console.info("musubi-opencode continuity injected", JSON.stringify({ session_id: event.sessionID, chars: text.length, request: applied }))
        }
      } catch (error) {
        if (continuityCache.get(event.sessionID) === cached) continuityCache.delete(event.sessionID)
        console.error("musubi-opencode continuity unavailable", String(error).slice(0, 200))
      }
    })

    const controller = new AbortController()
    const captured = new Set()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (event.type !== "session.execution.succeeded") continue
          const sessionID = event.data?.sessionID
          if (typeof sessionID !== "string") continue
          try {
            const session = await ctx.session.get({ sessionID })
            if (session.parentID) continue
            const messages = await ctx.session.context({ sessionID })
            const turn = await automaticTurn(session, messages, ctx.storage)
            if (!turn) continue
            const key = `${turn.session_id}:${turn.user_id}`
            if (captured.has(key)) continue
            const result = await bridge({ action: "capture", turn }, bridgeBinary, trusted())
            if (!result.ok) {
              console.error("musubi-opencode capture unavailable", result.detail || "unknown")
              continue
            }
            if (result.state !== "verified" && result.state !== "shadow") {
              const state = ["dead", "pending", "leased", "accepted"].includes(result.state) ? result.state : "unknown"
              console.warn("musubi-opencode capture unverified", state)
            }
            captured.add(key)
            if (captured.size > 1000) captured.clear()
          } catch (error) {
            console.error("musubi-opencode capture unavailable", String(error).slice(0, 200))
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error("musubi-opencode events unavailable", String(error).slice(0, 200))
      }
    })()

    let rpcRegistration = null
    if (ctx.rpc) {
      rpcRegistration = await ctx.rpc.register(Musubi, {
        status: async () => {
          const configured = resolved.complete && !resolved.invalid && Boolean(config.apiUrl && config.token)
          const result = {
            summary: configured
              ? `Musubi is wired as ${config.presence} in zone ${config.zone} (${config.deliveryMode ?? "shadow"} delivery, source: ${resolved.source}).`
              : `Musubi is not configured (source: ${resolved.source}${resolved.invalid ? `, ${resolved.invalid}` : ""}).`,
            configured,
            source: resolved.source,
            tokenPresent: Boolean(config.token),
          }
          if (configured)
            Object.assign(result, { actor: config.actor, presence: config.presence, zone: config.zone, deliveryMode: config.deliveryMode ?? "shadow" })
          return result
        },
        settingsGet: async () => {
          const { token, ...publicConfig } = config
          const result = { source: resolved.source, tokenPresent: Boolean(token), config: publicConfig }
          if (resolved.invalid) result.invalid = resolved.invalid
          return result
        },
        settingsSet: async (input, context) => {
          const patch = input?.config ?? {}
          const next = { ...config }
          for (const [key, value] of Object.entries(patch)) if (value !== undefined) next[key] = value
          try {
            validateConfig(next)
          } catch (e) {
            return context.error("rejected", "Invalid config", { reason: e.message })
          }
          const rebind = ["actor", "presence", "zone", "apiUrl"].some(k => next[k] !== config[k])
          if (config.token && rebind && !patch.token)
            return context.error("rejected", "Re-enter the token for a different identity or server")
          if (!resolved.key)
            return context.error("write_failed", "Storage write failed", { reason: "this plugin instance has no project location to persist against" })
          try {
            await ctx.storage.set(resolved.key, { ...next })
          } catch {
            // Nothing changed anywhere; say so rather than pretending.
            return context.error("write_failed", "Storage write failed", { reason: "the per-project settings entry could not be written" })
          }
          // Mutate in place: bridge calls recompute their child env, so the
          // change is live for capture/continuity. The MCP transform reads
          // trusted() on each apply, so reload() respawns the child with the
          // new env — the documented path after transform state changes.
          Object.assign(config, next)
          resolved.source = "storage"
          resolved.complete = Boolean(config.actor && config.presence && config.zone)
          resolved.invalid = null
          // Continuity blocks are actor-scoped retrievals; a changed identity
          // invalidates every cached block, not just future bridge calls.
          recall.clear()
          continuityCache.clear()
          continuityHookSeen.clear()
          continuityAppliedCount.clear()
          let mcpReloaded = false
          try {
            await ctx.mcp.reload()
            mcpReloaded = true
          } catch (error) {
            console.error("musubi-opencode mcp reload failed", String(error).slice(0, 200))
          }
          void rpcRegistration?.events.emit("settingsChanged", { source: "storage" })
          return { ok: true, requiresReload: !mcpReloaded }
        },
      })
    }

    return async () => {
      controller.abort()
      recall.clear()
      continuityCache.clear()
      continuityHookSeen.clear()
      continuityAppliedCount.clear()
      await skillRegistration?.dispose().catch(() => {})
      await mcpRegistration?.dispose().catch(() => {})
      await rpcRegistration?.dispose().catch(() => {})
      await contextHook.dispose().catch((error) => {
        console.error("musubi-opencode continuity hook disposal failed", String(error).slice(0, 200))
      })
    }
  },
})
