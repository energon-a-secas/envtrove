import { ApiError } from "../../src/core/api";
import { ready } from "../../src/core/crypto";
import { AccountKeyChanged, type Session } from "../../src/core/session";
import { loadClerk } from "./clerk";
import { h, toast } from "./dom";
import { loadDevice, loadSettings, saveSettings, type Device, type WebSettings } from "./store";
import { enroll, forget, recover, status, unlock } from "./vault";
import { auditView, devicesView, machinesView, projectsView, searchView } from "./views";

const root = document.getElementById("app")!;
const defaults: Partial<WebSettings> = (() => {
  try {
    return JSON.parse(document.querySelector<HTMLMetaElement>('meta[name="envtrove-defaults"]')?.content || "{}");
  } catch {
    return {};
  }
})();
let settings = loadSettings(defaults);
let session: Session | null = null;
let idleTimer: number | undefined;
const IDLE_MS = 10 * 60 * 1000;

function screen(title: string, ...body: (Node | string)[]) {
  root.replaceChildren(h("section", { class: "panel" }, h("h2", {}, title), ...body));
}

const LOCKED = "envtrove.locked";
let hiddenTimer: number | undefined;
// Counts what decides the screen. A route() that is no longer the latest neither draws nor opens
// anything, so that a late answer cannot undo a lock or a change of vault.
let turn = 0;
function lock(reason = "Your session is paused.") {
  turn++;
  session = null;
  clearTimeout(idleTimer);
  clearTimeout(hiddenTimer);
  try { sessionStorage.setItem(LOCKED, "yes"); } catch { /* Still clear the visible session. */ }
  document.querySelectorAll("dialog").forEach(dialog => dialog.close("cancel"));
  document.querySelectorAll(".toast").forEach(t => t.remove());
  screen("Vault locked", h("p", {}, reason),
    h("button", { type: "button", onClick: () => {
      sessionStorage.removeItem(LOCKED);
      screen("Opening vault…");
      void route();
    } }, "Unlock vault"));
}

function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => lock("Locked after 10 minutes idle."), IDLE_MS);
}
["click", "keydown", "input", "scroll"].forEach(e => document.addEventListener(e, () => session && armIdle()));
document.addEventListener("visibilitychange", () => {
  clearTimeout(hiddenTimer);
  if (document.hidden && session) {
    document.querySelectorAll<HTMLButtonElement>("[data-revealed]").forEach(b => b.click());
    hiddenTimer = window.setTimeout(() => lock("Locked while the tab was hidden."), 2 * 60 * 1000);
  }
});
window.addEventListener("pagehide", () => { if (session) lock(); });

function connectForm() {
  turn++;
  const url = h("input", { type: "url", required: true, value: settings.url, placeholder: "https://your-deployment.convex.site", "aria-label": "Vault URL" });
  const clerk = h("input", { value: settings.clerkKey ?? "", placeholder: "pk_live_... (optional)", "aria-label": "Clerk publishable key" });
  const form = h(
    "form",
    { onSubmit: async (e: Event) => {
      e.preventDefault();
      let u: URL;
      try { u = new URL(url.value); } catch { return toast("Enter a valid vault URL.", "error"); }
      if (u.protocol !== "https:" && u.hostname !== "localhost") return toast("The vault URL must be https.", "error");
      const next = { url: u.origin, clerkKey: clerk.value.trim() || undefined };
      await loadDevice(next.url).catch(() => {}); // moves what an earlier version saved with the settings; route() says what fails
      settings = next;
      saveSettings(settings);
      void route();
    } },
    h("label", {}, "Vault URL", url, h("small", {}, "Use the HTTP actions URL ending in .convex.site.")),
    h("details", {}, h("summary", {}, "Sign in with Clerk (optional)"), h("label", {}, "Clerk publishable key", clerk)),
    h("button", { class: "connect" }, "Connect to vault →"),
  );
  screen("Connect to your vault", h("p", {}, "Enter your deployment URL, then approve this browser from a trusted device."), form,
    h("p", { class: "hint" }, "Working with local files? ", h("a", { href: "../#download" }, "Get the desktop app")));
}

async function route() {
  const mine = ++turn;
  let device: Device | undefined; // the one every screen below is about
  try {
    await ready();
    if (settings.url) device = await loadDevice(settings.url); // even when locked: it moves what an earlier version saved
    if (sessionStorage.getItem(LOCKED)) return lock();
    if (!settings.url) return connectForm();
    if (settings.clerkKey) {
      const clerk = await loadClerk(settings.clerkKey);
      if (mine !== turn) return;
      if (!clerk.user) {
        return screen("Sign in", h("p", {}, "Your vault asks for your sign-in as well as this browser's device key."), h("button", { type: "button", onClick: () => clerk.openSignIn({ afterSignInUrl: location.href }) }, "Sign in"));
      }
      clerk.addListener?.(({ user }: any) => !user && session && lock("Signed out."));
    }
    if (session) return main(currentTab());
    const st = await status(settings, device);
    if (mine !== turn) return;
    if (!device || st === "no-keys") return enrollScreen(device);
    if (st === "revoked") return screen("This browser was revoked", enrollAgain(device));
    if (st === "pending") return pendingScreen(device);
    const opened = await unlock(settings);
    if (mine !== turn) return;
    session = opened;
    armIdle();
    return main(currentTab());
  } catch (e) {
    if (mine !== turn) return;
    if (e instanceof AccountKeyChanged) return screen("This vault's account key changed", h("p", { class: "error" }, "The vault sent a different account key than the one this browser knows, so nothing was read or written. If you set the vault up again yourself, enter its new recovery phrase. If you did not, someone changed it on the deployment: enroll this browser again and approve it with the phrase you have."), phraseForm("Check it with the recovery phrase", "Check the phrase"), enrollAgain(device));
    if (e instanceof ApiError && e.status === 401 && e.message === "bad signature") return screen("The vault does not accept this browser's keys", h("p", {}, "Its entry in the vault was made with other keys, so trying again does not help."), enrollAgain(device), h("button", { type: "button", class: "link", onClick: connectForm }, "Change vault"));
    screen("Something went wrong", h("p", { class: "error" }, (e as Error).message), h("button", { type: "button", onClick: () => route() }, "Retry"), h("button", { type: "button", class: "link", onClick: connectForm }, "Change vault"));
  }
}

/** A button about this browser's enrollment. Afterwards the screen shows how that stands, unless the person has moved on. */
function enrollButton(label: string, act: () => Promise<void>) {
  return h("button", { type: "button", onClick: async () => {
    const mine = turn;
    try {
      await act();
      if (mine === turn) void route();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  } }, label);
}

/** New device keys for this browser. What it knows about the vault's account key stays. */
const enrollAgain = (device: Device | undefined) => enrollButton("Forget it and enroll again", () => forget(settings, device));

function enrollScreen(device: Device | undefined) {
  const name = h("input", { value: device?.deviceName ?? settings.deviceName ?? `browser-${navigator.platform.replace(/\W+/g, "-").toLowerCase()}`.slice(0, 40), "aria-label": "Name for this browser" });
  screen(
    "Add this browser to the vault",
    h("p", {}, "This browser gets its own key pair, kept in this browser's storage. Another device approves it, or you use the recovery phrase."),
    h("label", {}, "Name", name),
    h("button", { type: "button", class: "link", onClick: connectForm }, "Change vault"),
    enrollButton("Request access", () => enroll(settings, name.value.replace(/[^A-Za-z0-9_.-]/g, "-"), device)),
  );
}

async function pendingScreen(device: Device) {
  const { deviceCode } = await import("../../src/core/code");
  screen(
    "Waiting for approval",
    h("p", {}, "On a machine that is already enrolled, run:"),
    h("pre", {}, `envtrove approve ${deviceCode(device)}`),
    h("p", {}, "Type the code from this screen; approve refuses any other device. Envtrove 0.2.0-rc.4 and older cannot approve it: update that machine first."),
    h("button", { type: "button", onClick: () => route() }, "I approved it"),
    phraseForm("Use the recovery phrase instead", "Approve with the phrase"),
  );
}

function phraseForm(summary: string, action: string) {
  const phrase = h("textarea", { rows: "3", "aria-label": "Recovery phrase", autocomplete: "off", spellcheck: "false" });
  return h("details", {}, h("summary", {}, summary), phrase, h("button", { type: "button", onClick: async () => {
    try {
      await recover(settings, phrase.value);
      phrase.value = "";
      void route();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  } }, action));
}

const TABS = { machines: "Machines", search: "Search", projects: "Projects", devices: "Devices", audit: "Audit" } as const;
type Tab = keyof typeof TABS;

function currentTab(): Tab {
  const name = location.hash.slice(1);
  return Object.hasOwn(TABS, name) ? name as Tab : "machines";
}
window.addEventListener("hashchange", () => {
  if (!session) return;
  document.querySelectorAll("dialog").forEach(dialog => dialog.close("cancel"));
  void main(currentTab());
});

async function main(tab: Tab) {
  if (!session) return;
  const s = session!;
  const nav = h("nav", { class: "tabs", "aria-label": "Sections" }, ...Object.entries(TABS).map(([k, label]) => h("a", { href: "#" + k, "aria-current": k === tab ? "page" : undefined }, label)));
  const body = h("div", { class: "body", role: "region", "aria-label": TABS[tab] }, h("p", { class: "loading" }, "Loading..."));
  root.replaceChildren(
    h("div", { class: "bar" }, nav, h("button", { type: "button", class: "lock", onClick: () => lock() }, "Lock")),
    body,
  );
  try {
    const view =
      tab === "machines" ? await machinesView(s)
      : tab === "search" ? await searchView(s)
      : tab === "projects" ? await projectsView(s, () => { if (session === s && body.isConnected) void main("projects"); })
      : tab === "devices" ? await devicesView(s, () => { if (session === s && body.isConnected) void main("devices"); })
      : await auditView(s);
    body.replaceChildren(view);
  } catch (e) {
    body.replaceChildren(h("p", { class: "error" }, (e as Error).message), h("button", { onClick: () => main(tab) }, "Retry"));
  }
}

void route();
