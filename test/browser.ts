// A browser for the tests: storage that every tab shares, vaults that answer by address, and pages
// just real enough to run the screens' own code and press their buttons. No layout, styles or
// timers: those need a real browser.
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

/**
 * Starts an empty browser. `records` is what IndexedDB holds, `local` what localStorage does, and
 * `requests` every address asked for. A vault that is not in `vaults` does not answer.
 */
export function browser() {
  const records = new Map<string, any>();
  const local = new Map<string, string>();
  const vaults = new Map<string, Fetch>();
  const requests: string[] = [];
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
  return { records, local, vaults, requests };
}

/** Holds the next request for `path`, or the `nth`, until `release`, as a slow network would. `asked` resolves once it was sent. */
export function hold(vaults: Map<string, Fetch>, url: string, path: string, nth = 1) {
  const answer = vaults.get(url)!;
  let release = (_answers: boolean) => {};
  const released = new Promise<boolean>((go) => (release = go));
  const asked = new Promise<void>((reached) => {
    let seen = 0;
    vaults.set(url, async (u, init) => {
      if (new URL(u).pathname === path && ++seen === nth) {
        reached();
        if (!(await released)) throw new TypeError("no answer");
      }
      return answer(u, init);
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

class El extends EventTarget {
  nodes: (El | string)[] = [];
  parent?: El;
  attrs = new Map<string, string>();
  typed?: string;
  constructor(readonly tag: string) {
    super();
  }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", v); }
  get value() { return this.typed ?? this.attrs.get("value") ?? ""; }
  set value(v: string) { this.typed = v; }
  get disabled() { return this.attrs.has("disabled"); }
  set disabled(on: boolean) { this.toggleAttribute("disabled", on); }
  get textContent(): string { return this.nodes.map((n) => (typeof n === "string" ? n : n.textContent)).join(""); }
  set textContent(v: string) { this.replaceChildren(v); }
  get isConnected(): boolean { return this.tag === "body" || !!this.parent?.isConnected; }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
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
  all(): El[] { return this.nodes.flatMap((n) => (typeof n === "string" ? [] : [n, ...n.all()])); }
  querySelectorAll(selector: string): El[] {
    const [, tag, cls, attr] = /(\w*)(?:\.([\w-]+))?(?:\[([\w-]+).*\])?$/.exec(selector)!;
    return this.all().filter((e) => (!tag || e.tag === tag) && (!cls || e.className.split(" ").includes(cls)) && (!attr || e.attrs.has(attr)));
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

/** One tab: a page with the ids of the real one, its own session storage and its own copy of the app's modules. */
export class Tab {
  private body = new El("body");
  private document = Object.assign(new EventTarget(), {
    body: this.body,
    createElement: (tag: string) => new El(tag),
    createTextNode: (text: string) => text,
    getElementById: (id: string) => this.body.all().find((e) => e.attrs.get("id") === id) ?? null,
    querySelector: (s: string) => this.body.querySelector(s),
    querySelectorAll: (s: string) => this.body.querySelectorAll(s),
  });

  private constructor(private session: ReturnType<typeof storage>) {}

  /** With `before`, that tab again after a reload: only its session storage is left. */
  static async open(html: string, load: () => Promise<unknown>, before?: Tab) {
    const tab = new Tab(before?.session ?? storage());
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
    vi.stubGlobal("location", { hash: "" });
    vi.stubGlobal("navigator", { platform: "Test" });
    vi.stubGlobal("window", { addEventListener() {}, scrollTo() {}, setTimeout: () => 0, setInterval: () => 0 });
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
    else button.dispatchEvent(new Event("click"));
  }

  type(label: string, value: string) {
    const field = this.body.all().find((e) => e.attrs.get("aria-label") === label);
    if (!field) throw new Error(`no field "${label}" on: ${this.text}`);
    field.value = value;
  }
}
