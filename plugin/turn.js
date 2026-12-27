/** Project only the completed primary user/assistant turn onto Musubi's envelope. */
export function completedTurn(session, messages) {
  if (session?.parentID || session?.outcome === "failed" || session?.outcome === "interrupted") return null
  if (!Array.isArray(messages)) return null

  let userIndex = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.type === "user") {
      userIndex = index
      break
    }
  }
  if (userIndex < 0) return null
  const user = messages[userIndex]
  if (typeof user.id !== "string" || typeof user.text !== "string" || !user.text.trim()) return null

  const suffix = messages.slice(userIndex + 1)
  const idle = suffix.findLast((item) => item?.type === "idle")
  if (idle && idle.outcome !== "succeeded") return null
  if (!idle && session?.outcome !== "succeeded") return null

  const assistant = suffix.findLast((item) => item?.type === "assistant")
  if (!assistant || assistant.finish !== "stop" || assistant.error ||
      !Number.isFinite(assistant.time?.completed) || !Array.isArray(assistant.content) ||
      (assistant.parentID && assistant.parentID !== user.id)) return null
  const assistantText = assistant.content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n\n")
  if (!assistantText || excluded(user.text) || excluded(assistantText)) return null
  const model = assistant.model
  return {
    session_id: session.id,
    user_id: user.id,
    user_text: user.text,
    assistant_text: assistantText,
    completed_at: assistant.time.completed,
    model: model?.providerID && model?.id ? `${model.providerID}/${model.id}` : undefined,
  }
}

// Exclude the whole pair before it reaches the bridge, including shadow mode.
// These markers cover common credential formats, not all private information.
const sensitive = [
  /\[no-memory(?:-session)?\]/i,
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /\b(?:bearer|basic)\s+[a-z0-9+/_=.-]{12,}/i,
  /(?:^|[^a-z0-9])(?:[a-z0-9]+[_-])*(?:api[_-]?key|password|passwd|secret|token)["']?\s*[:=]\s*["']?[^\s"']+/i,
  /\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|eyJ[a-z0-9_-]{8,}\.[a-z0-9_-]+\.[a-z0-9_-]+)/i,
  /data:[^,\s]+;base64,/i,
]

export function excluded(text) {
  return sensitive.some(pattern => pattern.test(text))
}

export async function automaticTurn(session, messages, storage) {
  if (!session?.id || session.parentID || !Array.isArray(messages)) return null
  const key = "capture-disabled/" + encodeURIComponent(session.id)
  if (await storage.get(key)) return null
  if (messages.some(item => item?.type === "user" && /\[no-memory-session\]/i.test(item.text))) {
    await storage.set(key, true)
    return null
  }
  return completedTurn(session, messages)
}
