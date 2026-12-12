// About, this machine, updates, logs and links.
import { api, type AppInfo, type EngineInfo, type State, type UpdateInfo } from "./api";
import { busy, button, errorText, h, toast } from "./ui";

interface Ctx {
  info: AppInfo;
  engine: EngineInfo | null;
  state: State;
  checkNow: () => Promise<UpdateInfo | null>;
}

const row = (k: string, v: Node | string | null | undefined) => h("tr", {}, h("th", { scope: "row" }, k), h("td", {}, v ?? h("span", { class: "meta" }, "none")));

export function settingsView(ctx: Ctx): HTMLElement {
  const { info, engine, state } = ctx;
  const auto = h("input", { type: "checkbox", checked: info.settings.checkUpdates });
  auto.disabled = !info.updatesConfigured;
  auto.addEventListener("change", async () => {
    try {
      info.settings.checkUpdates = auto.checked;
      await api.saveSettings(info.settings);
      toast(auto.checked ? "Envtrove checks for updates." : "Automatic update checks are off.");
    } catch (e) {
      toast(errorText(e), "error");
    }
  });
  const updateMsg = h("p", { role: "status", class: "meta" });
  const check = button("Check now", (b) => void busy(b, async () => {
    updateMsg.textContent = "Checking...";
    try {
      const u = await ctx.checkNow();
      updateMsg.textContent = u ? `Envtrove ${u.version} is ready; use the bar at the top to restart.` : `Envtrove ${info.version} is the latest.`;
    } catch (e) {
      updateMsg.textContent = errorText(e);
    }
  }), "small");
  check.disabled = !info.updatesConfigured;

  const link = (label: string, which: Parameters<typeof api.openLink>[0]) => button(label, (b) => void busy(b, () => api.openLink(which)), "link");

  return h(
    "div",
    { class: "stack" },
    h(
      "section",
      { class: "panel wide" },
      h("h2", {}, "About"),
      h(
        "table",
        { class: "kv" },
        h(
          "tbody",
          {},
          row("Envtrove", info.version),
          row("Engine", engine?.version),
          row("System", `${info.os} ${info.arch}`),
        ),
      ),
    ),
    h(
      "section",
      { class: "panel wide" },
      h("h2", {}, "This machine"),
      h(
        "table",
        { class: "kv" },
        h(
          "tbody",
          {},
          row("Vault", state.url ?? engine?.url),
          row("Status", state.status === "none" ? "not connected" : state.status),
          row("Machine name", state.deviceName ?? engine?.deviceName),
          row("Code", state.code ? h("code", {}, state.code) : null),
          row("Settings folder", engine ? h("code", {}, engine.configDir) : null),
        ),
      ),
      h("p", { class: "hint" }, "The app and the envtrove command line share this machine's settings and its keys in the system keychain."),
    ),
    h(
      "section",
      { class: "panel wide" },
      h("h2", {}, "Updates"),
      info.updatesConfigured
        ? h("label", { class: "inline" }, auto, "Check for updates when Envtrove starts and every 6 hours")
        : h("p", { class: "hint" }, "This build cannot update itself (it was built without the update key). New versions are on the releases page."),
      h("div", { class: "row" }, check, link("Releases", "releases")),
      updateMsg,
    ),
    h(
      "section",
      { class: "panel wide" },
      h("h2", {}, "Logs"),
      h("p", { class: "hint" }, "The log keeps operation names, outcomes and timings. It never holds a value, and crash notes leave out everything but where it happened."),
      h("div", { class: "row" }, button("Open the logs folder", (b) => void busy(b, () => api.openLogs()), "small"), info.logsDir ? h("code", { class: "meta" }, info.logsDir) : null),
    ),
    h("section", { class: "panel wide" }, h("h2", {}, "Help"), h("div", { class: "row" }, link("Documentation", "docs"), link("Security model", "security"), link("Report a problem", "issues"))),
  );
}
