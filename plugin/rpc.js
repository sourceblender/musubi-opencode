// rpc.js — the typed contract between the musubi binding and every client:
// the GUI settings page, the TUI commands, the agent, and HTTP callers.
// Exported as "./rpc" so clients import the contract without the implementation.
//
// Inside OpenCode the host resolves @opencode/plugin/rpc; under bare Node or
// bun test the dynamic import may fail and an identity shim keeps the module
// graph loadable. The shim only shapes the contract object; runtime
// validation is the host's job either way.
let Rpc;
try {
  ({ Rpc } = await import("@opencode/plugin/rpc"));
} catch {
  Rpc = { define: (contract) => contract };
}

const emptyInput = { type: "object", additionalProperties: false };

// The write surface accepts every canonical field; reads never include the
// token (see tokenPresent).
const configSchema = {
  type: "object",
  properties: {
    actor: { type: "string" },
    presence: { type: "string" },
    zone: { type: "string" },
    apiUrl: { type: "string" },
    token: { type: "string" },
    deliveryMode: { type: "string", enum: ["shadow", "verified"] },
  },
  additionalProperties: false,
};

const publicConfigSchema = {
  type: "object",
  properties: {
    actor: { type: "string" },
    presence: { type: "string" },
    zone: { type: "string" },
    apiUrl: { type: "string" },
    deliveryMode: { type: "string" },
  },
  additionalProperties: false,
};

export const Musubi = Rpc.define({
  id: "musubi",
  methods: {
    // Is the seat wired, as whom, in what mode — without spawning a bridge.
    status: {
      input: emptyInput,
      output: {
        type: "object",
        properties: {
          summary: { type: "string" },
          configured: { type: "boolean" },
          source: { type: "string" },
          actor: { type: "string" },
          presence: { type: "string" },
          zone: { type: "string" },
          deliveryMode: { type: "string" },
          tokenPresent: { type: "boolean" },
        },
        required: ["summary", "configured", "source", "tokenPresent"],
        additionalProperties: false,
      },
    },
    // Current config plus where it came from ("storage" | "seeded" | "env" |
    // "none"). The token is never returned; tokenPresent says whether one is
    // set. `invalid` names the failed rule when the winner does not validate.
    settingsGet: {
      input: emptyInput,
      output: {
        type: "object",
        properties: {
          source: { type: "string" },
          tokenPresent: { type: "boolean" },
          invalid: { type: "string" },
          config: publicConfigSchema,
        },
        required: ["source", "tokenPresent", "config"],
        additionalProperties: false,
      },
    },
    // Partial patch; missing keys keep their current value. Validated with
    // the same rules the Python runtime applies, then persisted for this
    // project. Bridge calls pick the change up immediately; a successful
    // MCP reload respawns the child with the new env. requiresReload is
    // true only when that reload did not complete.
    settingsSet: {
      input: {
        type: "object",
        properties: { config: configSchema },
        required: ["config"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          requiresReload: { type: "boolean" },
        },
        required: ["ok", "requiresReload"],
        additionalProperties: false,
      },
      errors: {
        rejected: {
          type: "object",
          properties: { reason: { type: "string" } },
          required: ["reason"],
          additionalProperties: false,
        },
        // The candidate validated but the durable write failed; nothing
        // changed, in memory or on disk.
        write_failed: {
          type: "object",
          properties: { reason: { type: "string" } },
          required: ["reason"],
          additionalProperties: false,
        },
      },
    },
  },
  events: {
    settingsChanged: {
      schema: {
        type: "object",
        properties: { source: { type: "string" } },
        required: ["source"],
        additionalProperties: false,
      },
    },
  },
});
