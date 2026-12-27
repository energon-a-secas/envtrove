// Envtrove desktop UI: tabs over the vault, this machine's files, the vault's machines and the
// app's settings. Everything goes through ./api; nothing here stores a value.
import { libraryView } from "./library";
import { CircleHelp, HardDrive, Vault, FolderSearch, Monitor, Settings2, Layers, RefreshCw } from "lucide";
import { api, whenKeyChanged, type AppInfo, type EngineInfo, type State, type UpdateInfo } from "./api";
import { filesView } from "./files";
import { machinesView } from "./machines";
import { onboardingView } from "./onboarding";
import { settingsView } from "./settings";
import { icon, busy, button, codeOf, errorText, h, maskAll, problem } from "./ui";
import { vaultView } from "./vault";

type Tab = "library" | "vault" | "files" | "machines" | "settings";
const TABS: [Tab, string][] = [
  ["files", "Files"],
  ["library", "Local library"],
  ["vault", "Vault"],
  ["machines", "Machines"],
  ["settings", "Settings"],
];
const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;

const app = {
  tab: "files" as Tab,
  state: { status: "none" } as State,
  info: null as AppInfo | null,
  engine: null as EngineInfo | null,
  update: null as UpdateInfo | null,
};

const main = document.getElementById("app")!;
const nav = document.getElementById("tabs")!;
const status = document.getElementById("status")!;
const banner = document.getElementById("banner")!;

document.getElementById("brand")!.prepend(icon(Layers, 29));
const icons = { library: HardDrive, vault: Vault, files: FolderSearch, machines: Monitor, settings: Settings2 };
function renderNav() {
  nav.replaceChildren(...TABS.map(([id, label], index) => {
    const b = button(label, () => { if (id !== app.tab) show(id); }, undefined, { title: label + " (⌘ or Ctrl + " + (index + 1) + ")", "aria-current": app.tab === id ? "page" : undefined });
    b.prepend(icon(icons[id], 19));
    return b;
  }));
  const tour = button("Walkthrough", b => void busy(b, () => api.openLink("tour")), "tour");
  tour.prepend(icon(CircleHelp, 18));
  nav.append(tour);
  const s = app.state;
  const host = s.url ? s.url.replace(/^https?:\/\//, "") : "";
  const word: Record<string, string> = { none: "not connected", active: "connected", pending: "waiting for approval", "no-keys": "keys missing", revoked: "revoked", unknown: "not in the vault", "key-changed": "account key changed", unreachable: "offline", error: "cannot check" };
  status.replaceChildren(
    h("span", { class: `dot ${s.status}` }),
    h("span", {}, s.status === "none" ? "Not connected" : (word[s.status] ?? s.status).replace(/^./, c => c.toUpperCase())),
    host ? h("small", {}, host) : "",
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

// Only keep the discovery view, which contains paths and names. Drop it on connection refresh.
let discovery: HTMLElement | undefined;
let discoveryScroll = 0;

function show(tab: Tab, projectId?: string, env?: string) {
  maskAll();
  if (app.tab === "files" && discovery?.isConnected) discoveryScroll = window.scrollY;
  app.tab = tab;
  renderNav();
  const s = app.state;
  let view: HTMLElement;
  if (tab === "library") view = libraryView(() => show("files"), projectId);
  else if (tab === "files") view = discovery ??= filesView({ openLibrary: path => show("library", path), state: s, engine: app.engine, reloadEngine, openVault: (id, e) => show("vault", id, e) });
  else if (tab === "settings" && app.info) view = settingsView({ info: app.info, engine: app.engine, state: s, checkNow: checkUpdates });
  else if (tab === "machines") view = s.status === "active" ? machinesView() : s.status === "key-changed" ? h("section", { class: "panel" }, h("h2", {}, "This vault's account key changed"), h("p", {}, "Nothing is read or written until you check it with the recovery phrase."), button("Check it in the Vault tab", () => show("vault"))) : h("section", { class: "panel" }, h("h2", {}, "Connect a vault to see machines"), h("p", {}, "Approve devices and review which projects need attention across your machines."), button("Connect vault", () => show("vault")));
  else if (tab === "vault") view = s.status === "active" ? vaultView({ projectId, env, discover: () => show("files"), defaultEnv: app.engine?.defaultEnv ?? "dev" }) : onboardingView(s, () => void refresh());
  else view = h("p", { class: "loading" }, "Loading...");
  const title = { library: "Local library", files: "File discovery", vault: "Credential vault", machines: "Machines", settings: "Settings" };
  const retry = button("", () => void refresh(), "small", { title: "Refresh connection", "aria-label": "Refresh connection" });
  retry.append(icon(RefreshCw, 16));
  main.replaceChildren(h("div", { class: "between heading" }, h("h1", {}, title[tab]), h("div", { class: "device" }, icon(Monitor, 16), s.deviceName || "This machine", retry)), view);
  window.scrollTo(0, tab === "files" ? discoveryScroll : 0);
  main.querySelector("h1")!.tabIndex = -1;
  main.querySelector("h1")!.focus({ preventScroll: true });
}

async function reloadEngine(): Promise<EngineInfo | null> {
  try {
    app.engine = await api.engine();
  } catch {
    app.engine = null;
  }
  return app.engine;
}

// Set up, but the state could not be read. A vault that answered with an error (a deleted
// deployment, a bad signature) shows as unreachable, which offers to connect anew; anything
// else (a keychain that said no) only offers to try again. Never the first-run forms.
function unread(reason: unknown): State {
  const code = codeOf(reason);
  const vault = code === "vault-error" || code === "unreachable" || code === "timeout";
  return { status: vault ? "unreachable" : "error", url: app.engine?.url ?? undefined, deviceId: app.engine?.deviceId ?? undefined, error: errorText(reason) };
}

// Of the latest refresh: when it asked for the state, and whether a warning has come since.
let stateAskedAt = 0;
let warned = false;
// Any operation can be the first to see it. The Files tab stays as it is: it works without the vault.
whenKeyChanged(async (askedAt) => {
  const read = stateAskedAt;
  let now: State = { ...app.state, status: "key-changed" };
  if (askedAt < read) {
    // A recovery may lie between the two, so the vault says how it stands now.
    now = await api.state().catch(unread);
    if (now.status === "active" || read !== stateAskedAt) return;
  }
  if (app.state.status !== "active") return;
  warned = true;
  app.state = now;
  if (app.tab === "vault" || app.tab === "machines") show(app.tab);
  else renderNav();
});

let started = false;
async function refresh() {
  maskAll();
  discovery = undefined;
  discoveryScroll = 0;
  const loading = h("p", { class: "loading" }, "Loading...");
  main.replaceChildren(loading);
  const asked = (stateAskedAt = performance.now());
  warned = false;
  // Both finish before deciding, so the decision reads this refresh's engine info.
  const [state] = await Promise.allSettled([api.state(), reloadEngine()]);
  if (asked !== stateAskedAt) return; // the refresh after this one draws
  if (warned) return void (loading.isConnected && show(app.tab)); // newer than this answer
  if (state.status === "fulfilled") app.state = state.value;
  else if (!app.engine?.url) {
    renderNav();
    main.replaceChildren(problem(state.reason, () => void refresh()));
    return;
  } else app.state = unread(state.reason);
  if (app.tab === "files" && !started && app.state.status !== "none") app.tab = "vault";
  started = true;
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

document.addEventListener("keydown", event => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || document.querySelector("dialog[open]")) return;
  const target = TABS[Number(event.key) - 1];
  if (!target || !started) return;
  event.preventDefault();
  if (app.tab !== target[0]) show(target[0]);
});

void start();
