import { expect, test } from "bun:test"
import { automaticTurn, completedTurn } from "../plugin/turn.js"

const session = { id: "ses_main", outcome: "succeeded" }
const user = { type: "user", id: "msg_user", text: "What changed?", time: { created: 1 } }
const final = {
  type: "assistant", id: "msg_final", finish: "stop", time: { created: 2, completed: 3 },
  model: { providerID: "qwen-lan", id: "qwen3.8-flash-next" },
  content: [{ type: "reasoning", text: "private" }, { type: "text", text: "The code changed." }],
}

test("captures only the final visible reply after tool calls", () => {
  const beforeTool = { type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "I will check." }, { type: "tool", name: "read" }] }
  expect(completedTurn(session, [user, beforeTool, final, { type: "idle", outcome: "succeeded" }]))
    .toEqual({
      session_id: "ses_main", user_id: "msg_user", user_text: "What changed?",
      assistant_text: "The code changed.", completed_at: 3,
      model: "qwen-lan/qwen3.8-flash-next",
    })
})

test("refuses subagents, interrupted turns, and incomplete outputs", () => {
  expect(completedTurn({ ...session, parentID: "ses_parent" }, [user, final])).toBeNull()
  expect(completedTurn(session, [user, final, { type: "idle", outcome: "interrupted" }])).toBeNull()
  expect(completedTurn(session, [user, { ...final, time: { created: 2 } }])).toBeNull()
})

test("drops either side of sensitive turns, including Matrix opt-outs", () => {
  for (const text of [
    "[FROM=owner] [no-memory] private", "MUSUBI_TOKEN=example", '{"password":"example"}',
    "Authorization: Bearer example-token-123", "-----BEGIN OPENSSH PRIVATE KEY-----",
    "data:image/png;base64,abcd", "sk-example12345678912345678", "github_pat_example12345678912345678",
  ]) {
    expect(completedTurn(session, [{...user, text}, final])).toBeNull()
    expect(completedTurn(session, [user, {...final, content:[{type:"text",text}]}])).toBeNull()
  }
  expect(completedTurn(session, [user, {...final, parentID:"different"}])).toBeNull()
  expect(completedTurn(session, [user, final, {...final,finish:"tool-calls"}])).toBeNull()
})

test("single-turn opt-out expires, session opt-out survives compaction and stays scoped", async () => {
  const storage = new Map()
  const turn = text => automaticTurn(session, [{...user,text},final],storage)
  expect(await turn("[no-memory] one")).toBeNull()
  expect(await turn("two")).not.toBeNull()
  expect(await turn("[no-memory-session] three")).toBeNull()
  expect(await turn("four")).toBeNull()
  expect(await automaticTurn({...session,id:"other"},[user,final],storage)).not.toBeNull()
})
