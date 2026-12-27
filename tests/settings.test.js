import { expect, test } from "bun:test"
import {
  resolveMusubi,
  settingsKeyFor,
  childEnv,
  validateConfig,
  SETTINGS_KEY_PREFIX,
  FIELDS,
} from "../plugin/settings.js"

const DIRECTORY = "/vaults/iris"
const ENC = encodeURIComponent(DIRECTORY)

const makeStorage = (init = {}) => {
  const m = new Map(Object.entries(init))
  return {
    get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : undefined),
    set: async (k, v) => {
      m.set(k, structuredClone(v))
    },
    remove: async (k) => {
      m.delete(k)
    },
    keys: () => [...m.keys()],
  }
}

const fullConfig = {
  actor: "iris",
  presence: "iris/agent",
  zone: "home",
  apiUrl: "https://memory.example",
  token: "jwt-abc",
  deliveryMode: "verified",
}

const envOf = (config) =>
  Object.fromEntries(
    Object.entries(config).map(([key, value]) => [FIELDS[key], String(value)]),
  )

const makeCtx = (storage, options = {}) => ({
  storage,
  location: { directory: DIRECTORY },
  options,
})

test("the storage key literal is pinned (redactor canary)", () => {
  expect(SETTINGS_KEY_PREFIX).toBe(["seat", "conf"].join("-"))
  expect(settingsKeyFor("/a")).toBe(`${SETTINGS_KEY_PREFIX}/%2Fa`)
})

test("childEnv always emits all six keys, empty for absent", () => {
  const env = childEnv({ actor: "iris", presence: "iris/agent", zone: "home" })
  expect(Object.keys(env).sort()).toEqual(Object.values(FIELDS).sort())
  expect(env.MUSUBI_TOKEN).toBe("")
  expect(env.MUSUBI_ACTOR).toBe("iris")
})

test("launcher env is resolved, persisted, and reported as the source", async () => {
  const store = makeStorage()
  const r = await resolveMusubi(makeCtx(store), envOf(fullConfig))
  expect(r.source).toBe("env")
  expect(r.complete).toBe(true)
  expect(r.config.token).toBe("jwt-abc")
  expect(store.keys()).toEqual([`seat-conf/${ENC}`])
})

test("stored config wins over env and options", async () => {
  const store = makeStorage({
    [`seat-conf/${ENC}`]: { ...fullConfig, actor: "iris", presence: "iris/agent", token: "stored" },
  })
  const r = await resolveMusubi(
    makeCtx(store, { token: "option" }),
    { ...envOf(fullConfig), MUSUBI_TOKEN: "launcher" },
  )
  expect(r.source).toBe("storage")
  expect(r.config.token).toBe("stored")
})

test("options seed wins over env but loses to storage", async () => {
  const r = await resolveMusubi(
    makeCtx(makeStorage(), { actor: "tama", presence: "tama/agent", zone: "work" }),
    { MUSUBI_ACTOR: "iris", MUSUBI_PRESENCE: "iris/agent", MUSUBI_ZONE: "home" },
  )
  expect(r.source).toBe("seeded")
  expect(r.config.actor).toBe("tama")
})

test("an incomplete identity is never persisted", async () => {
  const store = makeStorage()
  const r = await resolveMusubi(makeCtx(store), { MUSUBI_ACTOR: "iris" })
  expect(r.complete).toBe(false)
  expect(store.keys()).toEqual([])
})

test("a broken winner keeps its source and names the failed rule", async () => {
  const store = makeStorage({
    [`seat-conf/${ENC}`]: { actor: "iris", presence: "iris/agent", zone: "home", token: "t" },
  })
  const r = await resolveMusubi(makeCtx(store), {})
  expect(r.source).toBe("storage")
  expect(r.invalid).toBe("connection_config_incomplete")
})

test("validation mirrors the Python runtime", () => {
  expect(() => validateConfig(fullConfig)).not.toThrow()
  expect(() => validateConfig({ actor: "iris", zone: "home" })).toThrow("partial_identity_config_refused")
  expect(() => validateConfig({ actor: "iris", presence: "other/agent", zone: "home" })).toThrow("identity_config_invalid: presence")
  expect(() => validateConfig({ actor: "Iris!", presence: "Iris!/agent", zone: "home" })).toThrow("identity_config_invalid: actor")
  expect(() => validateConfig({ actor: "iris", presence: "iris/agent", zone: "studio", apiUrl: "https://x", token: "t" })).toThrow("identity_config_invalid: zone")
  expect(() => validateConfig({ actor: "iris", presence: "iris/agent", zone: "work", apiUrl: "https://x", token: "t" })).not.toThrow()
  expect(() => validateConfig({ actor: "iris", presence: "iris/agent", zone: "home", apiUrl: "https://x" })).toThrow("connection_config_incomplete")
  expect(() => validateConfig({ ...fullConfig, apiUrl: "https://x/path" })).toThrow("api_url_invalid")
  expect(() => validateConfig({ ...fullConfig, apiUrl: "https://u:p@x" })).toThrow("api_url_invalid")
  expect(() => validateConfig({ ...fullConfig, apiUrl: "http://memory-01.lan:8100" })).not.toThrow()
  expect(() => validateConfig({ ...fullConfig, deliveryMode: "yolo" })).toThrow("delivery_mode_invalid")
  expect(() => validateConfig({})).not.toThrow()
})

test("options.location wins over a disagreeing server directory", async () => {
  const store = makeStorage()
  const r = await resolveMusubi({
    storage: store,
    location: { directory: "/Users/ericmey" },
    options: { location: DIRECTORY, ...fullConfig },
  }, {})
  expect(r.source).toBe("seeded")
  expect(r.key).toBe(settingsKeyFor(DIRECTORY))
  expect(store.keys()).toEqual([settingsKeyFor(DIRECTORY)])
})

test("no location means no persistence but a working read", async () => {
  const r = await resolveMusubi({ storage: makeStorage(), options: {} }, envOf(fullConfig))
  expect(r.key).toBe(null)
  expect(r.config.actor).toBe("iris")
})

test("project identity cannot borrow any launcher connection fields", async () => {
  const storage = makeStorage()
  const { token, ...seed } = fullConfig
  const r = await resolveMusubi(makeCtx(storage, seed), envOf({...fullConfig, actor:"other", presence:"other/agent"}))
  expect(r.invalid).toBe("connection_config_incomplete")
  expect(r.config.token).toBeUndefined()
  expect(storage.keys()).toEqual([])
  expect(() => validateConfig({token, apiUrl:seed.apiUrl})).toThrow("partial_identity")
})

test("failed and malformed reads cannot overwrite a seat", async () => {
  for (const get of [async () => {throw new Error("offline")}, async () => "damaged"]) {
    const storage = {...makeStorage(), get}
    await expect(resolveMusubi(makeCtx(storage, fullConfig), {})).rejects.toThrow("musubi_settings_")
    expect(storage.keys()).toEqual([])
  }
})
