import { ready } from "../../src/core/crypto";
import type { Session } from "../../src/core/session";
import { loadClerk } from "./clerk";
import { h, toast } from "./dom";
import { forgetKeys, loadSettings, saveSettings, type WebSettings } from "./store";
import { enroll, recover, status, unlock } from "./vault";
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

function lock(reason?: string) {
  session = null;
  if (reason) toast(reason);
  void route();
}

function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => lock("Locked after 10 minutes idle."), IDLE_MS);
}
["click", "keydown"].forEach((e) => document.addEventListener(e, () => session && armIdle()));
document.addEventListener("visibilitychange", () => {
  if (document.hidden && session) idleTimer = window.setTimeout(() => lock("Locked while the tab was hidden."), 2 * 60 * 1000);
});

function connectForm() {
  const url = h("input", { type: "url", required: true, value: settings.url, placeholder: "https://your-deployment.convex.site", "aria-label": "Vault URL" });
  const clerk = h("input", { value: settings.clerkKey ?? "", placeholder: "pk_live_... (optional)", "aria-label": "Clerk publishable key" });
  const form = h(
    "form",
    { onSubmit: (e: Event) => {
      e.preventDefault();
      const u = new URL(url.value);
      if (u.protocol !== "https:" && u.hostname !== "localhost") return toast("The vault URL must be https.", "error");
      settings = { url: u.origin, clerkKey: clerk.value.trim() || undefined };
      saveSettings(settings);
      void route();
    } },
    h("label", {}, "Vault URL (the deployment's HTTP actions URL)", url),
    h("label", {}, "Clerk publishable key, if your vault requires sign-in", clerk),
    h("button", {}, "Connect"),
  );
  screen("Connect to your vault", h("p", {}, "envtrove keeps your .env values encrypted end to end. This page decrypts them in this browser only, after this browser is approved as a device."), form);
}

async function route() {
  try {
    await ready();
    if (!settings.url) return connectForm();
    if (settings.clerkKey) {
      const clerk = await loadClerk(settings.clerkKey);
      if (!clerk.user) {
        return screen("Sign in", h("p", {}, "Your vault asks for your sign-in as well as this browser's device key."), h("button", { type: "button", onClick: () => clerk.openSignIn({ afterSignInUrl: location.href }) }, "Sign in"));
      }
      clerk.addListener?.(({ user }: any) => !user && session && lock("Signed out."));
    }
    if (session) return main("machines");
    const st = await status(settings);
    if (st === "no-keys") return enrollScreen();
    if (st === "revoked") return screen("This browser was revoked", h("button", { type: "button", onClick: async () => { await forgetKeys(settings.url); delete settings.deviceId; saveSettings(settings); void route(); } }, "Forget it and enroll again"));
    if (st === "pending") return pendingScreen();
    session = await unlock(settings);
    armIdle();
    return main("machines");
  } catch (e) {
    screen("Something went wrong", h("p", { class: "error" }, (e as Error).message), h("button", { type: "button", onClick: () => route() }, "Retry"), h("button", { type: "button", class: "link", onClick: connectForm }, "Change vault"));
  }
}

function enrollScreen() {
  const name = h("input", { value: settings.deviceName ?? `browser-${navigator.platform.replace(/\W+/g, "-").toLowerCase()}`.slice(0, 40), "aria-label": "Name for this browser" });
  screen(
    "Add this browser to the vault",
    h("p", {}, "This browser gets its own key pair, kept in this browser's storage. Another device approves it, or you use the recovery phrase."),
    h("label", {}, "Name", name),
    h("button", { type: "button", onClick: async () => {
      try {
        await enroll(settings, name.value.replace(/[^A-Za-z0-9_.-]/g, "-"));
        void route();
      } catch (e) {
        toast((e as Error).message, "error");
      }
    } }, "Request access"),
  );
}

async function pendingScreen() {
  const { loadKeys } = await import("./store");
  const { deviceCode } = await import("./code");
  const keys = await loadKeys(settings.url);
  const code = keys ? deviceCode(keys.signPub) : "?";
  const phrase = h("textarea", { rows: "3", "aria-label": "Recovery phrase", autocomplete: "off", spellcheck: "false" });
  screen(
    "Waiting for approval",
    h("p", {}, "On a machine that is already enrolled, run:"),
    h("pre", {}, `envtrove approve ${code}`),
    h("p", {}, "and check it shows the same code: ", h("strong", {}, code)),
    h("button", { type: "button", onClick: () => route() }, "I approved it"),
    h("details", {}, h("summary", {}, "Use the recovery phrase instead"), phrase, h("button", { type: "button", onClick: async () => {
      try {
        await recover(settings, phrase.value);
        phrase.value = "";
        void route();
      } catch (e) {
        toast((e as Error).message, "error");
      }
    } }, "Approve with the phrase")),
  );
}

const TABS = { machines: "Machines", search: "Search", projects: "Projects", devices: "Devices", audit: "Audit" } as const;
type Tab = keyof typeof TABS;

async function main(tab: Tab) {
  const s = session!;
  const nav = h("nav", { class: "tabs", "aria-label": "Sections" }, ...Object.entries(TABS).map(([k, label]) => h("button", { type: "button", "aria-current": k === tab ? "page" : undefined, onClick: () => main(k as Tab) }, label)));
  const body = h("div", { class: "body" }, h("p", { class: "loading" }, "Loading..."));
  root.replaceChildren(
    h("div", { class: "bar" }, nav, h("button", { type: "button", class: "link", onClick: () => lock("Locked.") }, "Lock")),
    body,
  );
  try {
    const view =
      tab === "machines" ? await machinesView(s)
      : tab === "search" ? await searchView(s)
      : tab === "projects" ? await projectsView(s)
      : tab === "devices" ? await devicesView(s, () => main("devices"))
      : await auditView(s);
    body.replaceChildren(view);
  } catch (e) {
    body.replaceChildren(h("p", { class: "error" }, (e as Error).message));
  }
}

void route();
