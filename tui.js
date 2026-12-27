// tui.js — terminal surface for musubi. Thin by design: every action goes
// through the shared RPC, so TUI and GUI read and write the same stored truth.
import { Plugin } from "@opencode/plugin/tui";
import { Musubi } from "./plugin/rpc.js";

export default Plugin.define({
  id: "musubi.tui",
  async setup(context) {
    const rpc = context.client.rpc(Musubi);

    const showStatus = async () => {
      try {
        const s = await rpc.status({});
        context.ui.toast.show({ title: "Musubi", message: s?.summary ?? "no answer from the server part" });
      } catch (e) {
        context.ui.toast.show({ title: "Musubi", message: `status failed: ${e?.message ?? e}`, variant: "error" });
      }
    };

    const editSettings = async () => {
      let current = {};
      let tokenPresent = false;
      try {
        const got = await rpc.settingsGet({});
        current = got?.config ?? {};
        tokenPresent = got?.tokenPresent === true;
      } catch {
        // offer blank fields rather than failing the flow
      }
      const actor = await context.ui.dialog.prompt({
        title: "Musubi: actor",
        placeholder: current.actor ?? "daisy",
      });
      if (actor === undefined || actor === null) return;
      const presence = await context.ui.dialog.prompt({
        title: "Musubi: presence",
        placeholder: current.presence ?? "daisy/agent",
      });
      if (presence === undefined || presence === null) return;
      const zone = await context.ui.dialog.select({
        title: "Musubi: zone",
        current: current.zone ?? "home",
        options: [
          { title: "home", value: "home" },
          { title: "work", value: "work" },
        ],
      });
      if (zone === undefined || zone === null) return;
      const apiUrl = await context.ui.dialog.prompt({
        title: "Musubi: API URL",
        placeholder: current.apiUrl ?? "http://memory-01.sourceblender.network:8100",
      });
      if (apiUrl === undefined || apiUrl === null) return;
      const token = await context.ui.dialog.prompt({
        title: "Musubi: token",
        placeholder: tokenPresent ? "unchanged — type to replace" : "seat JWT",
      });
      if (token === undefined || token === null) return;
      const deliveryMode = await context.ui.dialog.select({
        title: "Musubi: delivery mode",
        current: current.deliveryMode ?? "shadow",
        options: [
          { title: "shadow", value: "shadow", description: "Queue locally; do not deliver" },
          { title: "verified", value: "verified", description: "Deliver and read back" },
        ],
      });
      if (deliveryMode === undefined || deliveryMode === null) return;
      const config = {};
      if (actor) config.actor = actor;
      if (presence) config.presence = presence;
      if (zone) config.zone = zone;
      if (apiUrl) config.apiUrl = apiUrl;
      if (token) config.token = token;
      if (deliveryMode) config.deliveryMode = deliveryMode;
      try {
        const res = await rpc.settingsSet({ config });
        context.ui.toast.show({
          title: "Musubi",
          message: res?.ok
            ? (res.requiresReload ? "Saved. Reload the plugin to refresh the MCP child." : "Saved.")
            : "Save rejected",
          variant: res?.ok ? "success" : "error",
        });
      } catch (e) {
        const reason = e?.data?.reason ?? e?.cause?.data?.reason;
        const message = e?.message ?? e;
        context.ui.toast.show({
          title: "Musubi",
          message: reason ? `save failed: ${message}: ${reason}` : `save failed: ${message}`,
          variant: "error",
        });
      }
    };

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "musubi.status",
          title: "Show Musubi status",
          group: "Musubi",
          palette: true,
          slash: { name: "musubi" },
          run: showStatus,
        },
        {
          id: "musubi.settings",
          title: "Edit Musubi settings",
          group: "Musubi",
          palette: true,
          slash: { name: "musubi-settings" },
          run: editSettings,
        },
      ],
      bindings: ["musubi.status", "musubi.settings"],
    }));
  },
});
