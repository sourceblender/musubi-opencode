import { test, expect } from "bun:test"
import { submittedRecall } from "../plugin/recall.js"

function fixture(search) {
  const calls = [], messages = [], storage = new Map()
  const ctx = { session: { context: async () => messages }, storage }
  const recall = submittedRecall(ctx, async r => {
    calls.push(r.params)
    return search ? search() : { result: { structuredContent: { result: { results: [
      {title:"a"}, {title:"a"}, {text:"token=abc123456789012345"},
      {content:{text:"b"}}, {summary:"c".repeat(300)}, {title:"d"},
    ] } } } }
  })
  const send = text => messages.push({type:"user", id:String(messages.length), text})
  const run = async (system = []) => {
    await recall.apply({ sessionID: "primary", system })
    return system
  }
  return { calls, run, send, recall }
}

test("searches once per submitted request and sends only the selected terms", async () => {
  const {send, run, calls} = fixture()
  send("[recall: blue lamp] private instructions")
  const [a,b] = await Promise.all([run(),run()])
  expect(calls).toEqual([{name:"musubi_search", arguments:{query:"blue lamp", mode:"fast",limit:3}}])
  expect(JSON.parse(a[0].text.split("\n")[1])).toEqual(["a","b","c".repeat(180)])
  expect(await run(a)).toEqual(b)
  send("next question")
  expect(await run()).toEqual([])
})
test("ordinary messages, opt outs, secrets and malformed prefixes never search", async () => {
  const {send, run, calls} = fixture()
  for (const text of ["normal", "quoted [recall: x]", "[recall: ]", "[recall: a] [no-memory]", "[recall: a] password=secret123456", "[no-memory-session]", "[recall: b]"]) {
    send(text)
    expect(await run()).toEqual([])
  }
  expect(calls).toHaveLength(0)
})
test("failed search is optional", async () => {
  const f = fixture(() => { throw Error("offline") })
  f.send("[recall: lamp]")
  expect(await f.run()).toEqual([])
})
test("changing seat invalidates results in flight", async () => {
  const f = fixture(() => { f.recall.clear(); return {result:{structuredContent:{result:[{title:"prior seat"}]}}} })
  f.send("[recall: lamp]")
  expect(await f.run()).toEqual([])
  expect(f.calls.length).toBe(1)
})
