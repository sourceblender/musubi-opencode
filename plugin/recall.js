import { recallContext } from "./excerpts.js"
import { excluded } from "./turn.js"

// Read committed user turns only. No composer editor or draft subscriptions.
export function submittedRecall(ctx, search) {
  const cache = new Map()
  let generation = 0
  return {
    clear() { generation++; cache.clear() },
    async apply(event) {
      const version = generation
      const { sessionID } = event
      const messages = await ctx.session.context({ sessionID })
      if (!Array.isArray(messages)) return
      const user = messages.findLast(m => m?.type === "user")
      if (!user?.id || typeof user.text !== "string") return
      const key = "capture-disabled/" + encodeURIComponent(sessionID)
      if (messages.some(m => m?.type === "user" && /\[no-memory-session\]/i.test(m.text))) {
        await ctx.storage.set(key, true)
        return
      }
      const query = /^\[recall:([^\[\]\r\n]{1,240})\](?:\s|$)/i.exec(user.text)?.[1].trim()
      if (!query || excluded(user.text) || await ctx.storage.get(key) || version !== generation) return
      const id = JSON.stringify([sessionID, user.id, query])
      if (!cache.has(id)) {
        cache.set(id, search({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "musubi_search", arguments: { query, mode: "deep", limit: 5 } },
        }).then(response => recallContext(response, query)).catch(() => recallContext(null, query)))
        if (cache.size > 200) cache.delete(cache.keys().next().value)
      }
      const text = await cache.get(id)
      if (version !== generation || !text || event.system.some(p => p.text === text)) return
      event.system.push({ type: "text", text })
    },
  }
}
