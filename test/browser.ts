// A browser for the tests: storage that every tab shares, vaults that answer by address, and pages
// just real enough to run the screens' own code and press their buttons. No layout or styles: those
// need a real browser. A page's own timers run only when a test lets time pass.
import fs from "node:fs";
import { expect, vi } from "vitest";
import { setup } from "../src/commands/devices";
import type { Fetch } from "../src/core/api";
import * as c from "../src/core/crypto";
import { Session } from "../src/core/session";
import { BOOTSTRAP, backend, machine } from "./helpers";

/** localStorage or sessionStorage, except that nothing can list it. */
function storage(saved = new Map<string, string>()) {
  return {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, String(v)),
    removeItem: (k: string) => void saved.delete(k),
    clear: () => saved.clear(),
  };
}

/** What the script of a Clerk instance leaves in `window.Clerk`, by the host it is loaded from. */
let clerks: Map<string, unknown>;

/**
 * Starts an empty browser. `records` is what IndexedDB holds, `local` what localStorage does, and
 * `requests` every address asked for. A vault that is not in `vaults` does not answer, and neither
 * does a Clerk that is not in `clerks`.
 */
export function browser() {
  const records = new Map<string, any>();
  const local = new Map<string, string>();
  const vaults = new Map<string, Fetch>();
  const requests: string[] = [];
  clerks = new Map();
  const later = (run: (request: any) => unknown) => {
    const request: any = {};
    queueMicrotask(() => {
      try {
        request.result = run(request);
      } catch (e) {
        request.error = e;
        return request.onerror();
      }
      request.onsuccess();
    });
    return request;
  };
  // Enrolled browsers hold this database, version and store. Under any other name they would have to enroll again.
  const allowed = (ok: boolean) => {
    if (!ok) throw new Error("not what IndexedDB holds or allows");
  };
  let created = false;
  const db = {
    createObjectStore: (store: string) => allowed((created = store === "keys")),
    transaction: (store: string, mode: string) => {
      allowed(created && store === "keys");
      const write = (run: () => void) => later(() => (allowed(mode === "readwrite"), run()));
      return { objectStore: () => ({
        get: (k: string) => later(() => structuredClone(records.get(k))),
        put: (v: unknown, k: string) => write(() => void records.set(k, structuredClone(v))),
        delete: (k: string) => write(() => void records.delete(k)),
      }) };
    },
  };
  vi.stubGlobal("indexedDB", { open: (name: string, version: number) => later((request) => {
    allowed(name === "envtrove" && version === 1);
    request.result = db;
    if (!created) request.onupgradeneeded();
    return db;
  }) });
  vi.stubGlobal("localStorage", storage(local));
  vi.stubGlobal("fetch", async (u: string, init: RequestInit) => {
    requests.push(u);
    const answer = vaults.get(new URL(u).origin);
    if (!answer) throw new TypeError("no answer");
    return answer(u, init);
  });
  return { records, local, vaults, requests, clerks };
}

/**
 * Holds the next request for `path`, or the `nth`, until `release`, as a slow network would. `asked`
 * resolves once it was sent. With `slow` "answer", the vault has carried it out by then.
 */
export function hold(vaults: Map<string, Fetch>, url: string, path: string, nth = 1, slow: "request" | "answer" = "request") {
  const answer = vaults.get(url)!;
  let release = (_answers: boolean) => {};
  const released = new Promise<boolean>((go) => (release = go));
  const asked = new Promise<void>((reached) => {
    let seen = 0;
    vaults.set(url, async (u, init) => {
      if (new URL(u).pathname !== path || ++seen !== nth) return answer(u, init);
      const early = slow === "answer" ? await answer(u, init) : undefined;
      reached();
      if (!(await released)) throw new TypeError("no answer");
      return early ?? answer(u, init);
    });
  });
  return { asked, release: async (answers = true) => { release(answers); await settled(); } };
}
/** Time for an answer that must change nothing to have done its worst. */
export const settled = () => new Promise((r) => setTimeout(r, 30));

/** A new vault at `url` with a Mac in it. `plant` puts a sealed account key of our choosing on the browser's entries. */
export async function newVault(vaults: Map<string, Fetch>, url: string) {
  const { t, fetch } = backend();
  vaults.set(url, fetch);
  machine("web-mac").use();
  const { phrase } = await setup({ url, name: "mac", bootstrapToken: BOOTSTRAP, fetch });
  const mac = await Session.open({ fetch });
  const devices = () => t.run((ctx) => ctx.db.query("devices").collect());
  const plant = (key: Uint8Array) =>
    t.run(async (ctx) => {
      for (const d of await ctx.db.query("devices").collect())
        if (d.name !== "mac" && d.status !== "revoked") await ctx.db.patch(d._id, { status: "active", accountWrap: c.sealTo(d.boxPub, key) });
    });
  return { url, fetch, mac, phrase, devices, plant };
}

const clear = globalThis.clearTimeout;
let lastTimer = 0;
const timers = new Map<number, { tab: Tab; at: number; run: () => void }>();

class El extends EventTarget {
  nodes: (El | string)[] = [];
  parent?: El;
  attrs = new Map<string, string>();
  typed?: string;
  checked = false;
  returnValue = "";
  readonly classList = {
    add: (c: string) => void (this.className = `${this.className} ${c}`.trim()),
    remove: (c: string) => void (this.className = this.className.split(" ").filter((x) => x !== c).join(" ")),
  };
  constructor(readonly tag: string) {
    super();
  }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", v); }
  get value() { return this.typed ?? this.attrs.get("value") ?? ""; }
  set value(v: string) { this.typed = v; }
  get disabled() { return this.attrs.has("disabled"); }
  set disabled(on: boolean) { this.toggleAttribute("disabled", on); }
  get content() { return this.attrs.get("content"); }
  readonly dataset = new Proxy({} as Record<string, string>, {
    set: (_, k: string, v: string) => (this.setAttribute(`data-${k.replace(/[A-Z]/g, (l) => `-${l.toLowerCase()}`)}`, v), true),
  });
  get textContent(): string { return this.nodes.map((n) => (typeof n === "string" ? n : n.textContent)).join(""); }
  set textContent(v: string) { this.replaceChildren(v); }
  get isConnected(): boolean { return this.tag === "body" || !!this.parent?.isConnected; }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  hasAttribute(k: string) { return this.attrs.has(k); }
  removeAttribute(k: string) { this.attrs.delete(k); }
  toggleAttribute(k: string, on: boolean) { on ? this.attrs.set(k, "") : this.attrs.delete(k); }
  private place(at: number, nodes: (El | string)[]) {
    for (const n of nodes) if (typeof n !== "string") { n.remove(); n.parent = this; }
    this.nodes.splice(at, 0, ...nodes);
  }
  append(...nodes: (El | string)[]) { this.place(this.nodes.length, nodes); }
  prepend(...nodes: (El | string)[]) { this.place(0, nodes); }
  appendChild(n: El) { this.append(n); return n; }
  replaceChildren(...nodes: (El | string)[]) {
    for (const n of this.nodes) if (typeof n !== "string") n.parent = undefined;
    this.nodes = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parent) this.parent.nodes = this.parent.nodes.filter((n) => n !== this);
    this.parent = undefined;
  }
  focus() {}
  /** Reaches the document as well, but nothing between. */
  click() {
    this.dispatchEvent(new Event("click"));
    document.dispatchEvent(new Event("click"));
  }
  showModal() { this.setAttribute("open", ""); }
  close(value = "") {
    this.returnValue = value;
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  }
  all(): El[] { return this.nodes.flatMap((n) => (typeof n === "string" ? [] : [n, ...n.all()])); }
  querySelectorAll(selector: string): El[] {
    const any = selector.split(", ").map((one) => /(\w*)(?:\.([\w-]+))?(?:\[([\w-]+).*\])?(:enabled)?$/.exec(one)!);
    return this.all().filter((e) => any.some(([, tag, cls, attr, enabled]) =>
      (!tag || e.tag === tag) && (!cls || e.className.split(" ").includes(cls)) && (!attr || e.attrs.has(attr)) && !(enabled && e.disabled)));
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

/** One tab: a page with the ids of the real one, its own session storage and its own copy of the app's modules. */
export class Tab {
  body = new El("body");
  head = new El("head");
  /** How often the page asked to be loaded again. What that shows is for `open` with this tab. */
  reloads = 0;
  private now = 0;
  private location = { hash: "", reload: () => void this.reloads++ };
  private window = Object.assign(new EventTarget(), {
    scrollTo() {},
    setInterval: () => 0,
    setTimeout: (run: () => void, ms: number) => (timers.set(++lastTimer, { tab: this, at: this.now + ms, run }), lastTimer),
  });
  private document = Object.assign(new EventTarget(), {
    hidden: false,
    body: this.body,
    head: Object.assign(this.head, { appendChild: (script: El) => {
      this.head.append(script);
      queueMicrotask(() => {
        const { src, onload, onerror } = script as any;
        const loaded = clerks.get(new URL(src).host);
        if (!loaded) return onerror();
        (this.window as any).Clerk ??= loaded; // the real one keeps the first that a page loads
        onload();
      });
      return script;
    } }),
    createElement: (tag: string) => new El(tag),
    createTextNode: (text: string) => text,
    getElementById: (id: string) => this.body.all().find((e) => e.attrs.get("id") === id) ?? null,
    querySelector: (s: string) => this.body.querySelector(s) ?? this.head.querySelector(s),
    querySelectorAll: (s: string) => this.body.querySelectorAll(s),
  });

  private constructor(private session: ReturnType<typeof storage>) {}

  /** With `before`, that tab again after a reload: only its session storage is left. `meta` is for the page's meta tags. */
  static async open(html: string, load: () => Promise<unknown>, before?: Tab, meta: Record<string, string> = {}) {
    before?.leave();
    const tab = new Tab(before?.session ?? storage());
    for (const [name, content] of Object.entries(meta)) {
      const e = new El("meta");
      e.setAttribute("name", name);
      e.setAttribute("content", content);
      tab.head.append(e);
    }
    for (const [, id] of fs.readFileSync(new URL(html, import.meta.url), "utf8").matchAll(/ id="(\w+)"/g)) {
      const e = new El("div");
      e.setAttribute("id", id);
      tab.body.append(e);
    }
    tab.focus();
    vi.resetModules();
    await load();
    return tab;
  }

  /** The page's globals are this tab's. Let one tab settle before turning to another. */
  focus() {
    vi.stubGlobal("document", this.document);
    vi.stubGlobal("sessionStorage", this.session);
    vi.stubGlobal("location", this.location);
    vi.stubGlobal("navigator", { platform: "Test" });
    vi.stubGlobal("window", this.window);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("clearTimeout", (id: any) => (typeof id === "number" ? void timers.delete(id) : clear(id)));
  }

  /** Lets that much time pass for this page. */
  pass(ms: number) {
    this.focus();
    const until = this.now + ms;
    const due = () => [...timers].filter(([, t]) => t.tab === this && t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
    for (let next = due(); next; next = due()) {
      timers.delete(next[0]);
      this.now = next[1].at;
      next[1].run();
    }
    this.now = until;
  }

  /** The person turns to another tab, or back to this one. */
  hide(hidden: boolean) {
    this.focus();
    this.document.hidden = hidden;
    this.document.dispatchEvent(new Event("visibilitychange"));
  }

  /** The person closes the page or goes to another site. */
  leave() {
    this.focus();
    this.window.dispatchEvent(new Event("pagehide"));
  }

  /** Something the person does anywhere on the page. */
  does(event: string) {
    this.focus();
    this.document.dispatchEvent(new Event(event));
  }

  key(key: string, held: { ctrlKey?: boolean } = {}) {
    this.focus();
    this.document.dispatchEvent(Object.assign(new Event("keydown"), { key, ...held }));
  }

  /** Follows a link to `#section`. */
  go(section: string) {
    this.focus();
    this.location.hash = "#" + section;
    this.window.dispatchEvent(new Event("hashchange"));
  }

  get text() { return this.body.textContent; }
  get messages() { return this.body.querySelectorAll(".toasts").flatMap((stack) => stack.nodes.map((e) => (e as El).textContent)); }
  has(button: string) { return this.body.querySelectorAll("button").some((b) => b.textContent === button); }

  async shows(text: string | RegExp) {
    await vi.waitFor(() => expect(this.text).toMatch(text), { timeout: 5000, interval: 5 });
  }

  press(name: string) {
    this.focus();
    const button = this.body.querySelectorAll("button").find((b) => [b.textContent, b.attrs.get("aria-label")].includes(name) && !b.disabled);
    if (!button) throw new Error(`no button "${name}" on: ${this.text}`);
    let form = button.attrs.has("type") ? undefined : button.parent;
    while (form && form.tag !== "form") form = form.parent;
    if (form) expect(form.dispatchEvent(new Event("submit", { cancelable: true })), "the page would reload").toBe(false);
    else button.click();
  }

  /** The field with that aria-label, or inside a label that begins with it. `card` is the heading of the section to look in. */
  field(label: string, card?: string) {
    const all = (card ? this.body.querySelectorAll("section").find((s) => s.textContent.startsWith(card)) ?? this.body : this.body).all();
    const field = all.find((e) => e.attrs.get("aria-label") === label)
      ?? all.find((e) => e.tag === "label" && e.textContent.startsWith(label))?.all().find((e) => e.tag === "input");
    if (!field) throw new Error(`no field "${label}" on: ${this.text}`);
    return field;
  }
  type(label: string, value: string, card?: string) { this.field(label, card).value = value; }
  tick(label: string) {
    const box = this.field(label);
    box.checked = !box.checked;
    box.dispatchEvent(new Event("change"));
  }
  get dialog() { return this.body.querySelectorAll("dialog").find((d) => d.attrs.has("open")); }
}
