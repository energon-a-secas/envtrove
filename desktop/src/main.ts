// Envtrove desktop UI: tabs over the vault, this machine's files, the vault's machines and the
// app's settings. Everything goes through ./api; nothing here stores a value.
import { api, type AppInfo, type EngineInfo, type State, type UpdateInfo } from "./api";
import { filesView } from "./files";
import { machinesView } from "./machines";
import { onboardingView } from "./onboarding";
import { settingsView } from "./settings";
import { busy, button, codeOf, errorText, h, maskAll, problem } from "./ui";
import { vaultView } from "./vault";

type Tab = "vault" | "files" | "machines" | "settings";
const TABS: [Tab, string][] = [
  ["vault", "Vault"],
  ["files", "Files"],
  ["machines", "Machines"],
  ["settings", "Settings"],
];
const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;

const app = {
  tab: "vault" as Tab,
  state: { status: "none" } as State,
  info: null as AppInfo | null,
  engine: null as EngineInfo | null,
  update: null as UpdateInfo | null,
};

const main = document.getElementById("app")!;
const nav = document.getElementById("tabs")!;
const status = document.getElementById("status")!;
const banner = document.getElementById("banner")!;

function renderNav() {
  nav.replaceChildren(...TABS.map(([id, label]) => button(label, () => show(id), undefined, { "aria-current": app.tab === id ? "page" : undefined })));
  const s = app.state;
  const host = s.url ? s.url.replace(/^https?:\/\//, "") : "";
  const word: Record<string, string> = { none: "not connected", active: "connected", pending: "waiting for approval", "no-keys": "keys missing", revoked: "revoked", unknown: "not in the vault", unreachable: "offline", error: "cannot check" };
  status.replaceChildren(
    h("span", { class: `dot ${s.status}` }),
    s.status === "none" ? "Not connected" : `${s.deviceName ?? "this machine"} · ${host} · ${word[s.status] ?? s.status}`,
  );
}

function renderBanner() {
  const u = app.update;
  if (!u) return banner.replaceChildren();
  banner.replaceChildren(
    h("span", {}, `Envtrove ${u.version} is ready to install.`),
    button("Restart and update", (b) => void busy(b, async () => {
      await api.installUpdate();
      // Windows closes the app to run the installer; macOS needs the relaunch.
      await api.relaunch();
    }), "small"),
  );
}

function show(tab: Tab) {
  maskAll();
  app.tab = tab;
  renderNav();
  const s = app.state;
  let view: HTMLElement;
  if (tab === "files") view = filesView({ state: s, engine: app.engine, reloadEngine });
  else if (tab === "settings" && app.info) view = settingsView({ info: app.info, engine: app.engine, state: s, checkNow: checkUpdates });
  else if (tab === "machines") view = s.status === "active" ? machinesView() : h("section", { class: "panel" }, h("p", {}, "Connect this machine to a vault first, in the Vault tab."));
  else if (tab === "vault") view = s.status === "active" ? vaultView({ defaultEnv: app.engine?.defaultEnv ?? "dev" }) : onboardingView(s, () => void refresh());
  else view = h("p", { class: "loading" }, "Loading...");
  main.replaceChildren(view);
}

async function reloadEngine(): Promise<EngineInfo | null> {
  try {
    app.engine = await api.engine();
  } catch {
    app.engine = null;
  }
  return app.engine;
}

async function refresh() {
  main.replaceChildren(h("p", { class: "loading" }, "Loading..."));
  // Both finish before deciding, so the decision reads this refresh's engine info.
  const [state] = await Promise.allSettled([api.state(), reloadEngine()]);
  if (state.status === "fulfilled") app.state = state.value;
  else if (!app.engine?.url) {
    renderNav();
    main.replaceChildren(problem(state.reason, () => void refresh()));
    return;
  } else {
    // Set up, but the state could not be read. A vault that answered with an error (a deleted
    // deployment, a bad signature) shows as unreachable, which offers to connect anew; anything
    // else (a keychain that said no) only offers to try again. Never the first-run forms.
    const code = codeOf(state.reason);
    const vault = code === "vault-error" || code === "unreachable" || code === "timeout";
    app.state = { status: vault ? "unreachable" : "error", url: app.engine.url, deviceId: app.engine.deviceId ?? undefined, error: errorText(state.reason) };
  }
  show(app.tab);
}

async function checkUpdates(): Promise<UpdateInfo | null> {
  const u = await api.checkForUpdates();
  app.update = u;
  renderBanner();
  return u;
}

async function start() {
  try {
    app.info = await api.appInfo();
  } catch (e) {
    main.replaceChildren(h("p", { class: "error" }, errorText(e)));
    return;
  }
  renderNav();
  await refresh();
  const auto = () => {
    if (app.info?.updatesConfigured && app.info.settings.checkUpdates) checkUpdates().catch(() => undefined);
  };
  auto();
  window.setInterval(auto, UPDATE_EVERY_MS);
}

void start();
