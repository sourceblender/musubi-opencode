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
  expect(calls).toEqual([{name:"musubi_search", arguments:{query:"blue lamp", mode:"deep",limit:5}}])
  expect(JSON.parse(a[0].text.split("\n")[1]).map(i => i.text)).toEqual(["a","b","c".repeat(300),"d"])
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
  expect((await f.run())[0].text).toContain("unavailable")
})
test("changing seat invalidates results in flight", async () => {
  const f = fixture(() => { f.recall.clear(); return {result:{structuredContent:{result:[{title:"prior seat"}]}}} })
  f.send("[recall: lamp]")
  expect(await f.run()).toEqual([])
  expect(f.calls.length).toBe(1)
})

test("preserves matching evidence, outcome and addresses even when a short title exists", async () => {
  const row = {object_id:"id", plane:"episodic", namespace:"iris/agent/episodic", state:"active", score:0.9,
    title:"Old headline", content:"First. " + "a ".repeat(1300) + "boat count corrected" + " b".repeat(1400) + " Final."}
  const f = fixture(() => ({result:{structuredContent:{result:{results:[row], degraded:true}}}}))
  f.send("[recall: boat count]")
  const [header, body] = (await f.run())[0].text.split("\n")
  expect(header).toContain("warning")
  const [item] = JSON.parse(body)
  expect(item).toMatchObject({object_id:"id", plane:"episodic", namespace:row.namespace, state:"active", score:0.9})
  expect(item.text.length).toBeLessThanOrEqual(1600)
  for (const word of ["First.", "[…]", "boat count corrected", "Final."]) expect(item.text).toContain(word)
})

test("a harmless headline cannot override redaction of the stored text", async () => {
  const f = fixture(() => ({result:{structuredContent:{result:[{title:"hidden",content:"[no-memory] private"}]}}}))
  f.send("[recall: redaction]")
  expect((await f.run())[0].text).toContain("no usable matches")
})

test("a failed expansion is visibly partial", async () => {
  const f = fixture(() => ({result:{structuredContent:{result:[{content:"start",content_truncated:true}]}}}))
  f.send("[recall: review]")
  const items = JSON.parse((await f.run())[0].text.split("\n")[1])
  expect(items[0].previewOnly).toBe(true)
})
