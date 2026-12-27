// gui/init.js — Musubi settings page for OpenCode Desktop.
// CommonJS per the GUI contract; renders synchronously from cached state and
// talks to the server part only through the shared RPC.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const changed = ctx.CreateSignal();

  // The musubi server part is registered per project location; scope every
  // RPC call to the vault declared in the plugin's opencode.json options.
  const options = ctx.options ?? {};
  const rpcOptions =
    typeof options.location === "string" && options.location.length > 0
      ? { directory: options.location }
      : undefined;

  // Desktop RpcAsync puts the HTTP body `{ output }` in res.json. Unwrap it
  // until the host returns the method payload directly.
  function rpcBody(res) {
    const json = res.json ?? {};
    return json.output && typeof json.output === "object" ? json.output : json;
  }

  function rpcError(res, fallback) {
    const reason = res.json?.data?.reason;
    const message = res.error ?? fallback;
    return reason ? `${message}: ${reason}` : message;
  }

  const editors = {
    actor: ctx.CreateEditor(""),
    presence: ctx.CreateEditor(""),
    apiUrl: ctx.CreateEditor(""),
    token: ctx.CreateEditor(""),
  };

  let state = {
    phase: "loading",
    source: "",
    error: "",
    note: "",
    invalid: "",
    tokenPresent: false,
    zone: "home",
    deliveryMode: "shadow",
  };

  function load() {
    task.spawn(async () => {
      const res = await Server.RpcAsync("musubi", "settingsGet", {}, rpcOptions);
      if (res.ok) {
        const body = rpcBody(res);
        // Desktop may give the GUI project options while omitting them on the server.
        // Only offer a draft for a completely empty seat. Never import a token.
        const draft = rpcOptions && body.source === "none" && !body.tokenPresent &&
          !Object.keys(body.config ?? {}).length && options.actor && options.presence;
        const s = draft ? options : body.config ?? {};
        editors.actor.SetText(typeof s.actor === "string" ? s.actor : "");
        editors.presence.SetText(typeof s.presence === "string" ? s.presence : "");
        editors.apiUrl.SetText(typeof s.apiUrl === "string" ? s.apiUrl : "");
        editors.token.SetText("");
        state = {
          ...state,
          phase: "ready",
          source: body.source ?? "none",
          draft: Boolean(draft),
          invalid: body.invalid ?? "",
          tokenPresent: body.tokenPresent === true,
          zone: s.zone === "work" ? "work" : "home",
          deliveryMode: s.deliveryMode === "verified" ? "verified" : "shadow",
          error: "",
        };
      } else {
        state = { ...state, phase: "error", error: res.error ?? "Could not read settings from the server part." };
      }
      changed.Fire();
    });
  }
  load();

  Server.OnEvent("rpc.musubi.settingsChanged").Connect(() => load());

  function save() {
    task.spawn(async () => {
      // Blank fields are omitted, not sent as empty: like the TUI, leaving a
      // field alone means keeping its current value. Segmented controls
      // always carry a real choice, so they always go in the patch.
      const config = { zone: state.zone, deliveryMode: state.deliveryMode };
      for (const [key, editor] of Object.entries({ actor: editors.actor, presence: editors.presence, apiUrl: editors.apiUrl })) {
        const value = editor.Text().trim();
        if (value) config[key] = value;
      }
      const token = editors.token.Text().trim();
      if (token) config.token = token;
      const res = await Server.RpcAsync("musubi", "settingsSet", { config }, rpcOptions);
      if (res.ok) {
        state = {
          ...state,
          note: rpcBody(res).requiresReload ? "Saved. Reload the plugin to refresh the MCP child." : "Saved.",
          error: "",
        };
        load();
      } else {
        state = { ...state, note: "", error: rpcError(res, "Save rejected.") };
      }
      changed.Fire();
    });
  }

  function row(id, title, description, editor, props) {
    return ui.settingsRow({ id, title, description }, ui.field({ editor, ...props }));
  }

  ctx.AddSettingsPage({
    id: "settings",
    title: "Musubi",
    description: "Identity-scoped continuity for this seat",
    render: (view) =>
      view.Memo(
        "settings",
        [
          changed.Version(),
          state.phase,
          state.source,
          state.zone,
          state.deliveryMode,
          state.tokenPresent,
          state.invalid,
          ...Object.values(editors).map((editor) => editor.Version()),
        ].join(":"),
        () => {
          if (state.phase === "loading") return ui.text("Loading settings…", { color: "text-weak" });
          if (state.phase === "error")
            return ui.col({ gap: 10 }, [
              ui.text(state.error, { color: "status-danger" }),
              ui.text(
                rpcOptions
                  ? `Expected location: ${rpcOptions.directory}`
                  : "No location option set for this plugin entry.",
                { size: 12, color: "text-weak" },
              ),
              ui.row({ gap: 8 }, [ui.button({ text: "Retry", onPress: view.Handler(() => load()) })]),
            ]);
          return ui.col({ gap: 16, w: "full" }, [
            ui.text(`Active configuration source: ${state.source}`, { size: 12, color: "text-weak" }),
            state.draft
              ? ui.text("Unsaved project settings. Review the project identity and server address, enter the token here and save.", { size: 12, color: "status-warning" })
              : state.source === "none"
              ? ui.text(
                  `Nothing is configured for this location (${rpcOptions ? rpcOptions.directory : "the server's default location — no location option reached this page"}). Greyed fields are examples, not values.`,
                  { size: 12, color: "status-warning" },
                )
              : null,
            state.invalid ? ui.text(state.invalid, { size: 12, color: "status-danger" }) : null,
            ui.settingsList({ title: "Identity" }, [
              row("actor", "Actor", "Lowercase id of this seat", editors.actor, { placeholder: "iris" }),
              row("presence", "Presence", "Must be actor/role, for example iris/agent", editors.presence, {
                placeholder: "iris/agent",
              }),
              ui.settingsRow(
                { id: "zone", title: "Zone", description: "Harness zone for this seat" },
                ui.segmented({
                  value: state.zone,
                  showLabels: true,
                  items: [
                    { id: "home", label: "home" },
                    { id: "work", label: "work" },
                  ],
                  onChange: view.Handler((ev) => {
                    state = { ...state, zone: ev.value === "work" ? "work" : "home" };
                    changed.Fire();
                  }),
                }),
              ),
            ]),
            ui.settingsList({ title: "Connection" }, [
              row("apiUrl", "API URL", "Musubi server origin, no path or credentials", editors.apiUrl, {
                placeholder: "https://memory.example",
              }),
              row(
                "token",
                "Token",
                state.tokenPresent ? "Set — re-enter when changing identity or server" : "Not set — required with the API URL",
                editors.token,
                { placeholder: state.tokenPresent ? "unchanged" : "seat JWT", secure: true },
              ),
            ]),
            ui.settingsList({ title: "Delivery" }, [
              ui.settingsRow(
                { id: "delivery", title: "Mode", description: "shadow queues locally; verified delivers and reads back" },
                ui.segmented({
                  value: state.deliveryMode,
                  showLabels: true,
                  items: [
                    { id: "shadow", label: "shadow" },
                    { id: "verified", label: "verified" },
                  ],
                  onChange: view.Handler((ev) => {
                    state = { ...state, deliveryMode: ev.value === "verified" ? "verified" : "shadow" };
                    changed.Fire();
                  }),
                }),
              ),
            ]),
            ui.row({ gap: 8 }, [ui.button({ text: "Save", onPress: view.Handler(() => save()) })]),
            state.note ? ui.text(state.note, { size: 12, color: "status-success" }) : null,
            state.error ? ui.text(state.error, { size: 12, color: "status-danger" }) : null,
          ].filter(Boolean));
        },
      ),
  });
});
