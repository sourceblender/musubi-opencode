// settings.js — configuration resolution for the musubi-opencode binding.
//
// Three layers, consulted in this order:
//   1. per-project durable storage (`ctx.storage`), keyed by the project
//      directory so several vaults on one machine never collide
//   2. bootstrap seed from `ctx.options` (the opencode.json plugin entry, git)
//   3. launcher `process.env` — the original published contract, kept forever
//
// The first complete, valid winner is persisted under the per-project key.
// After that, storage owns the config until the settings RPC rewrites it: a
// later change to options or the launcher is ignored by design. A git seed
// with an API URL and no token stays in memory until the GUI or TUI adds the
// token; then storage carries the whole seat and launcher env is unused.
//
// The token is a seat secret. It is stored, handed to child processes
// explicitly, and never returned by any read surface.

// The studio write pipeline has repeatedly redacted quoted config-looking
// literals; build the key from fragments and pin the result with a test.
export const SETTINGS_KEY_PREFIX = ["seat", "conf"].join("-");

export const FIELDS = {
  actor: "MUSUBI_ACTOR",
  presence: "MUSUBI_PRESENCE",
  zone: "MUSUBI_ZONE",
  apiUrl: "MUSUBI_API_URL",
  token: "MUSUBI_TOKEN",
  deliveryMode: "MUSUBI_DELIVERY_MODE",
};

// Mirrors musubi_harness.plugin_runtime.SEGMENT and its zone set.
const SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;
const ZONES = new Set(["home", "work"]);
const MODES = new Set(["shadow", "verified"]);

function nonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function expandHomePath(value, home = process.env.HOME ?? "") {
  if (typeof value !== "string" || !home) return value;
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return `${home}${value.slice(1)}`;
  return value;
}

export function settingsKeyFor(directory) {
  return `${SETTINGS_KEY_PREFIX}/${encodeURIComponent(directory)}`;
}

/**
 * Validate a merged candidate the way the Python runtime will, so nothing
 * storable can break the next bridge call. Throws with a stable reason.
 */
export function validateConfig(config) {
  const { actor, presence, zone, apiUrl, token, deliveryMode } = config;
  const identity = [actor, presence, zone];
  if (identity.some(nonEmptyString)) {
    if (!identity.every(nonEmptyString)) throw new Error("partial_identity_config_refused");
    if (!SEGMENT.test(actor)) throw new Error("identity_config_invalid: actor");
    if (!ZONES.has(zone)) throw new Error("identity_config_invalid: zone");
    const parts = presence.split("/");
    if (parts.length !== 2 || parts[0] !== actor || !parts.every((p) => SEGMENT.test(p)))
      throw new Error("identity_config_invalid: presence");
  }
  if (nonEmptyString(token) && !identity.every(nonEmptyString)) throw new Error("partial_identity_config_refused");
  if (nonEmptyString(apiUrl) !== nonEmptyString(token)) throw new Error("connection_config_incomplete");
  if (nonEmptyString(apiUrl)) {
    let url;
    try {
      url = new URL(apiUrl);
    } catch {
      throw new Error("api_url_invalid");
    }
    // Plain http is legitimate on a private network (this is one); pin the
    // shape, not the scheme. No credentials, query, or fragment.
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== ""))
      throw new Error("api_url_invalid");
  }
  if (deliveryMode !== undefined && !MODES.has(deliveryMode)) throw new Error("delivery_mode_invalid");
  return config;
}

// Canonical config -> the env the Python bridge and MCP child read. Every
// key is always present, empty for absent fields: an empty string is the
// Python side's "unset" signal, and it overrides whatever a shared server
// process happens to carry.
export function childEnv(config) {
  const env = {};
  for (const [key, name] of Object.entries(FIELDS)) env[name] = config[key] === undefined ? "" : String(config[key]);
  return env;
}

function fromEnv(processEnv) {
  const config = {};
  for (const [key, name] of Object.entries(FIELDS)) {
    const value = processEnv[name];
    if (nonEmptyString(value)) config[key] = value;
  }
  return config;
}

function fromOptions(options) {
  const config = {};
  if (!isPlainObject(options)) return config;
  for (const key of Object.keys(FIELDS)) {
    if (nonEmptyString(options[key])) config[key] = options[key];
  }
  return config;
}

/**
 * Resolve this project's musubi wiring once, at plugin setup.
 * @param ctx server plugin context (needs ctx.storage and ctx.location)
 * @param processEnv injectable for tests
 * @returns {Promise<{ config: object, source: string, key: string, complete: boolean }>}
 *   `source` is "storage" | "seeded" | "env" | "none". `config` is validated
 *   and complete when the identity triple and a connection are all present.
 */
export async function resolveMusubi(ctx, processEnv = process.env) {
  const optionDirectory = typeof ctx.options?.location === "string" && ctx.options.location.length > 0
    ? ctx.options.location
    : null;
  const locationDirectory = typeof ctx.location?.directory === "string" && ctx.location.directory.length > 0
    ? ctx.location.directory
    : null;
  // Desktop GUI scopes RPC by options.location. Prefer that vault path when
  // the server instance's location is missing or disagrees.
  const rawDirectory = optionDirectory ?? locationDirectory;
  const directory = rawDirectory ? expandHomePath(rawDirectory) : null;
  const key = directory ? settingsKeyFor(directory) : null;
  // A read failure is not an empty seat. Do not start children or offer a
  // writable fallback on an unknown record.
  let stored;
  if (key) {
    try {
      stored = await ctx.storage.get(key);
    } catch {
      throw new Error("musubi_settings_read_failed");
    }
    if (stored != null && !isPlainObject(stored)) throw new Error("musubi_settings_invalid");
  }
  const seed = fromOptions(ctx.options);
  const hasSeed = Object.keys(seed).length > 0;
  const config = stored ? { ...stored } : hasSeed ? seed : fromEnv(processEnv);
  const source = stored ? "storage" : hasSeed ? "seeded" : Object.keys(config).length ? "env" : "none";

  // Validate before anything reads the result. Keep the originating source
  // so a seeded-but-incomplete seat is not reported as unconfigured.
  let invalid = null;
  try {
    validateConfig(config);
  } catch (e) {
    invalid = e.message;
  }

  const complete =
    nonEmptyString(config.actor) && nonEmptyString(config.presence) && nonEmptyString(config.zone);

  if (key && !invalid && complete && !stored) {
    try {
      await ctx.storage.set(key, { ...config });
    } catch {
      // persistence failed; this load still works from its original source
    }
  }

  return { config, source, key, complete, invalid };
}
