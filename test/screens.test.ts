// The dashboard's and the desktop app's own screens, pressed the way a person would, over the
// in-process vault. Several tabs share one browser.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src/app/bridge";
import { approve, enrollRequest, revoke } from "../src/commands/devices";
import type { Fetch } from "../src/core/api";
import * as c from "../src/core/crypto";
import { Session } from "../src/core/session";
import { Tab, browser, hold, newVault, settled } from "./browser";
import { BOOTSTRAP, URL_, backend, machine } from "./helpers";

const SECOND = "https://second-test.convex.site";
const FORGET = "Forget it and enroll again";
const APPROVE = "/v1/devices/approve";
const codeOn = (tab: Tab) => /envtrove approve ((?:[\dA-F]{4}-){3}[\dA-F]{4})/.exec(tab.text)![1];
type Vault = Awaited<ReturnType<typeof newVault>>;

let records: Map<string, any>;
let vaults: Map<string, Fetch>;
let requests: string[];
let clerks: Map<string, unknown>;
beforeEach(() => void ({ records, vaults, requests, clerks } = browser()));
afterEach(() => vi.unstubAllGlobals());

describe("the dashboard's screens", () => {
  /** With `before`, that tab after a reload. `defaults` are the page's own settings. */
  const open = (before?: Tab, defaults = {}) => Tab.open("../web/index.html", () => import("../web/src/app"), before, { "envtrove-defaults": JSON.stringify(defaults) });
  /** A reload of a tab with an open vault, which locks it. */
  const reopened = async (before: Tab) => {
    const tab = await open(before);
    await tab.shows("Vault locked");
    tab.press("Unlock vault");
    return tab;
  };
  /** An invented Clerk with someone signed in, whose sign-outs reach the page as Clerk tells them. */
  const clerk = (host = "clerk.invalid") => {
    const heard: ((now: { user: unknown }) => void)[] = [];
    const it = {
      key: `pk_test_${btoa(`${host}$`)}`,
      user: { id: "owner" } as unknown,
      load: async () => {},
      get session() { return it.user ? { getToken: async () => `token-of-${host}` } : null; },
      openSignIn: vi.fn(),
      addListener: (fn: (typeof heard)[number]) => void heard.push(fn),
      signOut: () => {
        it.user = null;
        heard.forEach((fn) => fn({ user: null }));
      },
    };
    clerks.set(host, it);
    return it;
  };
  const SIGN_IN = "Your vault asks for your sign-in";
  /** The tab shows that vault: it is open, and the inventory on screen came from there. */
  const opens = async (tab: Tab, url = URL_) => {
    await tab.shows("No machine has reported yet");
    expect(tab.has("Lock")).toBe(true);
    expect(requests.filter((u) => u.endsWith("/v1/inventory")).at(-1)).toBe(`${url}/v1/inventory`);
  };
  /** What the idle timer does, and the person after it. */
  const lockAndUnlock = (tab: Tab) => {
    tab.press("Lock");
    tab.press("Unlock vault");
  };
  const connect = (tab: Tab, url: string, clerkKey?: string) => {
    if (tab.has("Change vault")) tab.press("Change vault");
    tab.type("Vault URL", url);
    if (clerkKey !== undefined) tab.type("Clerk publishable key", clerkKey);
    tab.press("Connect to vault →");
  };
  /** Under the name the screen offers, unless another is typed. */
  const request = async (tab: Tab, name?: string) => {
    await tab.shows("Add this browser to the vault");
    if (name) tab.type("Name for this browser", name);
    tab.press("Request access");
    await tab.shows("Waiting for approval");
  };
  const join = async (tab: Tab, v: Vault, name?: string) => {
    await request(tab, name);
    await approve(v.mac, codeOn(tab));
    tab.press("I approved it");
    await opens(tab, v.url);
  };
  /** Names and states of the browser's entries in the vault, oldest first. */
  const entries = async (v: Vault) => (await v.devices()).filter((d) => d.name !== "mac").map((d) => `${d.name} ${d.status}`);
  const revokeBrowser = async (v: Vault) => revoke(v.mac, (await v.devices()).find((d) => d.name !== "mac" && d.status === "active")!._id);
  /** This browser enrolled in a new vault, with that tab open. */
  const enrolled = async () => {
    const v = await newVault(vaults, URL_);
    const tab = await open();
    connect(tab, URL_);
    await join(tab, v, "browser");
    return { v, tab };
  };

  it("keeps template and default paths out of dashboard searches until included", async () => {
    const { v, tab } = await enrolled();
    const items = ["/shop/.env", "C:\\blog\\.env.example", "/shop/.env.defaults"].map(path => ({ path, names: ["TOKEN"] }));
    await v.mac.api.post("/v1/inventory", { data: JSON.stringify({ version: 2, files: { items, scannedAt: Date.now() } }) });
    tab.go("search");
    await tab.shows("2 hidden by filters");
    const field = tab.body.querySelector("input")!;
    field.value = "TOKEN";
    field.dispatchEvent(new Event("input"));
    expect(tab.text).toContain("1 match · 1 file");
    expect(tab.text).not.toContain(".env.example");
    tab.tick("Include examples");
    expect(tab.text).toContain(".env.example");
    expect(tab.text).not.toContain(".env.defaults");
    tab.tick("Include defaults");
    expect(tab.text).toContain("3 matches · 3 files");
  });

  it("compares project environments without rendering credentials and clears the result on lock", async () => {
    const { v, tab } = await enrolled();
    const { project } = await v.mac.ensureProject("shop", "api");
    await v.mac.write(project, "dev", new Map([["LOCAL_ONLY", "private-one"], ["TOKEN", "private-two"], ["SHARED", "private-three"]]));
    await v.mac.write(project, "prod", new Map([["PROD_ONLY", "private-four"], ["TOKEN", "private-five"], ["SHARED", "private-three"]]));
    tab.go("projects");
    await tab.shows("shop/api");
    tab.press("shop/api");
    await tab.shows("Compare environments");
    tab.press("Compare environments");
    tab.press("Compare");
    await tab.shows("Different (1)");
    for (const label of ["Only in dev (1)", "Only in prod (1)", "Different (1)", "Same (1)"]) {
      tab.press(label);
      expect(tab.text).not.toContain("private-");
    }
    tab.press("Lock");
    expect(tab.text).not.toContain("SHARED");
    expect(tab.text).not.toContain("Compare");
  });

  it("keeps the enrollment when a tab leaves for another address, mistyped or not, and comes back", async () => {
    const { v, tab: a } = await enrolled();
    vaults.delete(URL_); // the vault does not answer for a moment, which is when "Change vault" shows
    const b = await open();
    await b.shows("cannot reach");
    connect(b, SECOND);
    await b.shows("Add this browser to the vault");
    vaults.set(URL_, v.fetch);
    connect(b, URL_);
    await opens(b);
    lockAndUnlock(a);
    await opens(a);
    await opens(await open()); // a reload
    expect(await entries(v)).toEqual(["browser active"]);
  });

  it("follows the tab that enrolled this browser again, also when a third tab is on another vault", async () => {
    const { v, tab: a } = await enrolled();
    await revokeBrowser(v);
    const b = await open();
    await b.shows("This browser was revoked");
    b.press(FORGET);
    await join(b, v);
    vaults.delete(URL_);
    const c = await open();
    await c.shows("cannot reach");
    const second = await newVault(vaults, SECOND);
    connect(c, SECOND);
    await join(c, second, "browser");
    vaults.set(URL_, v.fetch);
    for (const [tab, url] of [[a, URL_], [b, URL_], [c, SECOND]] as const) {
      lockAndUnlock(tab);
      await opens(tab, url);
    }
    expect(await entries(v)).toEqual(["browser revoked", "browser active"]);
    expect(await entries(second)).toEqual(["browser active"]);
  });

  it("acts on the vault its tab is on, not on the one another tab opened last", async () => {
    const { v, tab: a } = await enrolled();
    await revokeBrowser(v);
    lockAndUnlock(a);
    await a.shows("This browser was revoked");
    const second = await newVault(vaults, SECOND);
    const b = await open();
    await b.shows("This browser was revoked");
    vaults.delete(URL_);
    const elsewhere = () => localStorage.setItem("envtrove.settings", JSON.stringify({ url: SECOND }));
    elsewhere();
    const c = await open();
    await join(c, second, "browser");
    vaults.set(URL_, v.fetch);
    a.press(FORGET);
    await a.shows("Add this browser to the vault");
    elsewhere();
    await request(a, "again");
    elsewhere();
    a.type("Recovery phrase", v.phrase);
    a.press("Approve with the phrase");
    await opens(a);
    lockAndUnlock(c);
    await opens(c, SECOND);
    expect(await entries(v)).toEqual(["browser revoked", "again active"]);
    expect(await entries(second)).toEqual(["browser active"]);
  });

  // Tab A keeps showing a screen about an enrollment that tab B has replaced in the meantime.
  describe("on a screen another tab has overtaken", () => {
    const replaced = async (v: Vault, a: Tab) => {
      const b = await open();
      return { a, b, after: async (press: () => void) => {
        press();
        await opens(a);
        lockAndUnlock(b);
        await opens(b);
        expect((await entries(v)).filter((x) => x.endsWith("active"))).toEqual(["again active"]);
      } };
    };

    it("does not forget the new enrollment of a browser that was revoked", async () => {
      const { v, tab } = await enrolled();
      await revokeBrowser(v);
      lockAndUnlock(tab);
      await tab.shows("This browser was revoked");
      const { a, b, after } = await replaced(v, tab);
      await b.shows("This browser was revoked");
      b.press(FORGET);
      await join(b, v, "again");
      await after(() => a.press(FORGET));
    });

    it.each(["before", "while"])("does not forget a request that was made %s the vault is asked about the one before", async (when) => {
      const { v, tab: a } = await enrolled();
      await revokeBrowser(v);
      lockAndUnlock(a);
      await a.shows("This browser was revoked");
      let b = await open();
      await b.shows("This browser was revoked");
      let forget = async () => a.press(FORGET);
      if (when === "while") {
        const { asked, release } = hold(vaults, URL_, "/v1/me");
        a.press(FORGET);
        await asked;
        forget = release;
      }
      b.press(FORGET);
      await b.shows("Add this browser to the vault");
      b = await open(b); // the vault and the name are still there after a reload
      await request(b);
      expect(await entries(v)).toEqual(["browser revoked", "browser pending"]);
      a.focus();
      await forget();
      await a.shows("Waiting for approval");
      expect(codeOn(a)).toBe(codeOn(b));
      await approve(v.mac, codeOn(b));
      b.press("I approved it");
      await opens(b);
    });

    it("does not ask again for a browser that has joined", async () => {
      const v = await newVault(vaults, URL_);
      const tab = await open();
      connect(tab, URL_);
      await tab.shows("Add this browser to the vault");
      const { a, b, after } = await replaced(v, tab);
      await join(b, v, "again");
      await after(() => a.press("Request access"));
      expect(await entries(v)).toEqual(["again active"]);
    });

    it("does not replace an enrollment that was made while the vault was answering", async () => {
      const v = await newVault(vaults, URL_);
      const tab = await open();
      connect(tab, URL_);
      await tab.shows("Add this browser to the vault");
      const { asked, release } = hold(vaults, URL_, "/v1/enroll");
      tab.press("Request access");
      await asked;
      const { b, after } = await replaced(v, tab);
      await join(b, v, "again");
      tab.focus();
      await after(() => void release());
    });

    it("does not forget an enrollment that the phrase has settled", async () => {
      const { v, tab: a } = await enrolled();
      await v.plant(c.generateKey());
      lockAndUnlock(a);
      await a.shows("This vault's account key changed");
      const b = await open();
      await b.shows("This vault's account key changed");
      await v.plant(v.mac.accountKey);
      vaults.delete(URL_);
      a.press(FORGET);
      await a.shows("cannot reach");
      vaults.set(URL_, v.fetch);
      a.press(FORGET);
      await opens(a);
      lockAndUnlock(a);
      await opens(a);
      expect(await entries(v)).toEqual(["browser active"]);
      b.type("Recovery phrase", v.phrase);
      b.press("Check the phrase");
      await opens(b);
    });

    it("takes the phrase for the enrollment there is now", async () => {
      const { v, tab } = await enrolled();
      await v.plant(c.generateKey());
      lockAndUnlock(tab);
      await tab.shows("This vault's account key changed");
      const { a, b, after } = await replaced(v, tab);
      await b.shows("This vault's account key changed");
      b.press(FORGET);
      await join(b, v, "again");
      await revoke(v.mac, (await v.devices()).find((d) => d.name === "browser")!._id);
      await after(() => {
        a.type("Recovery phrase", v.phrase);
        a.press("Check the phrase");
      });
    });
  });

  it("stays locked when an earlier press is answered after that", async () => {
    const v = await newVault(vaults, URL_);
    const tab = await open();
    connect(tab, URL_);
    await request(tab);
    await v.plant(v.mac.accountKey);
    const { asked, release } = hold(vaults, URL_, "/v1/me");
    tab.press("I approved it");
    await asked;
    tab.press("I approved it");
    await opens(tab);
    tab.press("Lock");
    await release();
    expect(tab.text).toContain("Vault locked");
    expect(tab.has("Lock")).toBe(false);
  });

  // status() asks for /v1/me first, unlock() second.
  it.each([
    ["is still waiting", false, 1, true],
    ["opens", true, 2, true],
    ["fails", true, 1, false],
  ] as const)("stays away from a vault that %s after the person left it", async (_, approved, nth, answers) => {
    const v = await newVault(vaults, URL_);
    const tab = await open();
    connect(tab, URL_);
    await (approved ? join(tab, v) : request(tab));
    vaults.delete(URL_);
    if (approved) lockAndUnlock(tab);
    else tab.press("I approved it");
    await tab.shows("cannot reach");
    vaults.set(URL_, v.fetch);
    const { asked, release } = hold(vaults, URL_, "/v1/me", nth);
    tab.press("Retry");
    await asked;
    tab.press("Change vault");
    await release(answers);
    expect(tab.text).toContain("Connect to your vault");
  });

  describe.each(["Request access", FORGET, "Approve with the phrase"])("while the vault is slow to answer \"%s\"", (button) => {
    /** That button pressed, and the vault's answer still to come. */
    const pressed = async () => {
      const { v, tab: before } = await enrolled();
      if (button === FORGET) asBefore((await v.devices()).find((d) => d.name === "mac")!._id); // keys that are not the entry's own
      else records.clear();
      const tab = await reopened(before);
      await tab.shows(button === FORGET ? "does not accept this browser's keys" : "Add this browser to the vault");
      if (button === "Approve with the phrase") {
        await request(tab);
        tab.type("Recovery phrase", v.phrase);
      }
      const { asked, release } = hold(vaults, URL_, { [FORGET]: "/v1/me", "Request access": "/v1/enroll" }[button] ?? APPROVE);
      tab.press(button);
      await asked;
      return { tab, release };
    };

    it("leaves the person at the form for another vault", async () => {
      const { tab, release } = await pressed();
      tab.press("Change vault");
      tab.type("Vault URL", SECOND);
      await release();
      expect(tab.text).toContain("Connect to your vault");
      expect(tab.field("Vault URL").value).toBe(SECOND);
    });

    it("stays on the vault the person went to", async () => {
      const { tab, release } = await pressed();
      const second = await newVault(vaults, SECOND);
      connect(tab, SECOND);
      await join(tab, second, "browser");
      const seen = requests.length;
      await release();
      expect(requests.slice(seen)).toEqual([]);
      await opens(tab, SECOND);
      await opens(await reopened(tab), SECOND);
    });
  });

  it("opens by itself once the phrase is in, also when the person asked how it stands meanwhile", async () => {
    const v = await newVault(vaults, URL_);
    const tab = await open();
    connect(tab, URL_);
    await request(tab);
    const { asked, release } = hold(vaults, URL_, APPROVE);
    tab.type("Recovery phrase", v.phrase);
    tab.press("Approve with the phrase");
    await asked;
    tab.press("I approved it");
    await settled();
    expect(tab.text).toContain("Waiting for approval");
    await release();
    await opens(tab);
  });

  it("leaves the open vault as it is when the phrase is answered after that", async () => {
    const v = await newVault(vaults, URL_);
    const tab = await open();
    connect(tab, URL_);
    await request(tab);
    const { asked, release } = hold(vaults, URL_, APPROVE, 1, "answer");
    tab.type("Recovery phrase", v.phrase);
    tab.press("Approve with the phrase");
    await asked;
    tab.press("I approved it");
    await opens(tab);
    tab.go("search");
    await tab.shows("Names only.");
    const field = tab.body.querySelector("input")!;
    field.value = "TOKEN";
    await release();
    expect(tab.body.querySelector("input")).toBe(field);
  });

  it("stays locked when the phrase is answered after that, also where the browser keeps nothing", async () => {
    const v = await newVault(vaults, URL_);
    const tab = await open();
    connect(tab, URL_);
    await request(tab);
    const { asked, release } = hold(vaults, URL_, APPROVE, 1, "answer");
    tab.type("Recovery phrase", v.phrase);
    tab.press("Approve with the phrase");
    await asked;
    tab.press("I approved it");
    await opens(tab);
    vi.spyOn(sessionStorage, "setItem").mockImplementation(() => { throw new Error("not allowed"); });
    tab.press("Lock");
    await release();
    expect(tab.text).toContain("Vault locked");
  });

  it("says why the browser could not be added, whether the vault or the storage refused", async () => {
    const v = await newVault(vaults, URL_);
    const tab = await open();
    connect(tab, URL_);
    await tab.shows("Add this browser to the vault");
    const says = (text: RegExp) => vi.waitFor(() => expect(tab.messages.join()).toMatch(text));
    vaults.delete(URL_);
    tab.press("Request access");
    await says(/cannot reach/);
    vaults.set(URL_, v.fetch);
    const full = vi.spyOn(records, "set").mockImplementation(() => { throw new Error("the storage is full"); });
    tab.press("Request access");
    await says(/the storage is full/);
    expect(tab.text).toContain("Add this browser to the vault");
    full.mockRestore();
    await join(tab, v, "again");
    expect(await entries(v)).toEqual(["browser-test pending", "again active"]);
  });

  it("asks once, however often the button is pressed", async () => {
    const v = await newVault(vaults, URL_);
    const tab = await open();
    connect(tab, URL_);
    await tab.shows("Add this browser to the vault");
    const { asked, release } = hold(vaults, URL_, "/v1/enroll");
    tab.press("Request access");
    await asked;
    expect(() => tab.press("Request access")).toThrow("no button");
    await release(false);
    tab.press("Request access"); // the first try failed, so it is there again
    await tab.shows("Waiting for approval");
    expect(await entries(v)).toEqual(["browser-test pending"]);
    tab.type("Recovery phrase", v.phrase);
    tab.press("Approve with the phrase");
    expect(() => tab.press("Approve with the phrase")).toThrow("no button");
    await opens(tab);
    expect(tab.messages.join()).not.toContain("no pending device");
  });

  it("joins with a name the vault takes, and keeps no phrase in the field", async () => {
    const v = await newVault(vaults, URL_);
    const tab = await open();
    connect(tab, URL_);
    await request(tab, "Ana's laptop");
    expect(await entries(v)).toEqual(["Ana-s-laptop pending"]);
    const field = tab.field("Recovery phrase");
    tab.type("Recovery phrase", v.phrase);
    tab.press("Approve with the phrase");
    await opens(tab);
    expect(field.value).toBe("");
  });

  it("takes the address of a vault, and says what is wrong with any other", async () => {
    await newVault(vaults, URL_);
    const tab = await open();
    connect(tab, "envtrove-test");
    connect(tab, "http://envtrove-test.convex.site");
    expect(tab.messages).toEqual(["Enter a valid vault URL.", "The vault URL must be https."]);
    expect(requests).toEqual([]);
    connect(tab, `${URL_}/v1/me?x=1`);
    await tab.shows("Add this browser to the vault");
    expect(JSON.parse(localStorage.getItem("envtrove.settings")!)).toEqual({ url: URL_ });
  });

  it.each(["locked", "pending", "revoked", "key-changed", "sign-in"])("leaves for another vault from the screen of a %s one", async (standing) => {
    const { v, tab } = await enrolled();
    if (standing === "pending") records.clear();
    if (standing === "revoked") await revokeBrowser(v);
    if (standing === "key-changed") await v.plant(c.generateKey());
    if (standing === "sign-in") {
      const it = clerk();
      it.user = null;
      localStorage.setItem("envtrove.settings", JSON.stringify({ url: URL_, clerkKey: it.key }));
    }
    let from = standing === "locked" ? tab : await open();
    if (standing === "locked") from.press("Lock");
    if (standing === "pending") await request(from);
    await from.shows({ locked: "Vault locked", pending: "Waiting for approval", revoked: "was revoked", "key-changed": "account key changed", "sign-in": SIGN_IN }[standing]!);
    const second = await newVault(vaults, SECOND);
    from.press("Change vault");
    connect(from, SECOND, "");
    await settled();
    expect(from.reloads).toBe(standing === "sign-in" ? 1 : 0); // to be rid of Clerk
    if (from.reloads) from = await open(from);
    await join(from, second, "browser");
    await opens(await reopened(from), SECOND);
  });

  describe("locks itself", () => {
    const MINUTE = 60_000;
    it("ten minutes after the last sign of the person", async () => {
      const { tab } = await enrolled();
      tab.pass(10 * MINUTE); // no sign at all since it opened
      expect(tab.text).toContain("Locked after 10 minutes idle.");
      tab.press("Unlock vault");
      await opens(tab);
      for (const sign of ["click", "keydown", "input", "scroll"]) {
        tab.pass(9.9 * MINUTE);
        expect(tab.has("Lock")).toBe(true);
        tab.does(sign);
      }
      tab.pass(10 * MINUTE);
      expect(tab.text).toContain("Locked after 10 minutes idle.");
      expect(tab.has("Lock")).toBe(false);
      await (await open(tab)).shows("Vault locked"); // a reload does not open it
    });

    it("when the page is hidden for two minutes, and masks values at once", async () => {
      const { v, tab } = await enrolled();
      const { project } = await v.mac.ensureProject("shop", "api");
      await v.mac.write(project, "dev", new Map([["TOKEN", "invented-value"]]));
      tab.go("projects");
      await tab.shows("shop/api");
      tab.press("shop/api");
      await tab.shows("TOKEN");
      const reveal = () => {
        tab.press("Reveal");
        expect(tab.text).toContain("invented-value");
      };
      reveal();
      tab.pass(30_000);
      expect(tab.text).not.toContain("invented-value");
      reveal();
      tab.hide(true);
      expect(tab.text).not.toContain("invented-value");
      tab.pass(1.9 * MINUTE);
      tab.hide(false);
      tab.pass(1.9 * MINUTE);
      expect(tab.has("Lock")).toBe(true);
      tab.hide(true);
      tab.pass(2 * MINUTE);
      expect(tab.text).toContain("Locked while the tab was hidden.");
    });

    it("when it opens in a page that was hidden meanwhile", async () => {
      const { tab } = await enrolled();
      tab.press("Lock");
      const { asked, release } = hold(vaults, URL_, "/v1/me", 2);
      tab.press("Unlock vault");
      await asked;
      tab.hide(true);
      await release();
      await opens(tab);
      tab.pass(2 * MINUTE);
      expect(tab.text).toContain("Locked while the tab was hidden.");
    });

    it("with what was open in a dialog, as going to another section does", async () => {
      const { v, tab } = await enrolled();
      const { project } = await v.mac.ensureProject("shop", "api");
      await v.mac.write(project, "dev", new Map([["TOKEN", "invented-value"]]));
      for (const away of [() => tab.go("devices"), () => tab.pass(10 * MINUTE)]) {
        tab.go("projects");
        await tab.shows("shop/api");
        tab.press("shop/api");
        await tab.shows("TOKEN");
        tab.press("Edit");
        await vi.waitFor(() => expect(tab.dialog).toBeDefined());
        away();
        expect(tab.dialog).toBeUndefined();
      }
      expect(tab.text).toContain("Vault locked");
    });

    it("when the person leaves the page", async () => {
      const { tab } = await enrolled();
      tab.leave();
      expect(tab.text).toContain("Vault locked");
      await (await open(tab)).shows("Vault locked");
    });
  });

  it("shows what failed on a page of the vault, and tries again", async () => {
    const { v, tab } = await enrolled();
    vaults.delete(URL_);
    tab.go("devices");
    await tab.shows("cannot reach");
    vaults.set(URL_, v.fetch);
    tab.press("Retry");
    await tab.shows("browser (this browser)");
  });

  describe("with Clerk", () => {
    /** This browser enrolled in a vault that asks for the sign-in, with that tab open. */
    const signedIn = async () => {
      const it = clerk();
      const v = await newVault(vaults, URL_);
      const tokens = new Set<string | undefined>();
      vaults.set(URL_, async (u, init) => {
        const token = (init as any).headers.authorization;
        tokens.add(token);
        return token ? v.fetch(u, init) : Response.json({ error: "sign in with the vault owner's account" }, { status: 401 });
      });
      const tab = await open();
      connect(tab, URL_, it.key);
      await join(tab, v, "browser");
      return { it, v, tab, tokens };
    };

    it("asks for the sign-in first, and sends it with every request", async () => {
      const { it, tokens } = await signedIn();
      expect([...tokens]).toEqual(["Bearer token-of-clerk.invalid"]);
      it.user = null;
      const seen = requests.length;
      const tab = await open();
      await tab.shows(SIGN_IN);
      tab.press("Sign in");
      expect(it.openSignIn).toHaveBeenCalled();
      expect(requests).toHaveLength(seen);
    });

    it.each(["is open", "starts to open", "is about to open"])("locks on a sign-out while the vault %s", async (when) => {
      const { it, tab } = await signedIn();
      if (when === "is open") it.signOut();
      else {
        tab.press("Lock");
        const { asked, release } = hold(vaults, URL_, "/v1/me", when === "starts to open" ? 1 : 2);
        tab.press("Unlock vault");
        await asked;
        it.signOut();
        await release();
      }
      await tab.shows("Signed out.");
      expect(tab.has("Lock")).toBe(false);
      tab.press("Unlock vault");
      await tab.shows(SIGN_IN);
    });

    it("does not ask for the sign-in once the person has left for another vault", async () => {
      const { it, tab: before } = await signedIn();
      let ready = () => {};
      it.load = () => new Promise<void>((go) => (ready = go));
      it.user = null;
      const tab = await reopened(before);
      await settled();
      expect(tab.text).toContain("Opening vault");
      tab.press("Change vault");
      ready();
      await settled();
      expect(tab.text).toContain("Connect to your vault");
    });

    it("tries again with the same key, and loads the page again for another", async () => {
      await newVault(vaults, URL_);
      const tab = await open();
      connect(tab, URL_, "not-a-key");
      await tab.shows("not a Clerk publishable key");
      const one = clerk("one.invalid");
      const two = clerk("two.invalid");
      one.user = two.user = null;
      clerks.delete("one.invalid");
      connect(tab, URL_, one.key);
      await tab.shows("could not load Clerk");
      clerks.set("one.invalid", one);
      tab.press("Retry");
      await tab.shows(SIGN_IN);
      connect(tab, URL_, one.key);
      await tab.shows(SIGN_IN);
      expect(tab.reloads).toBe(0);
      connect(tab, URL_, two.key);
      await settled();
      expect(tab.reloads).toBe(1);
      const again = await open(tab);
      await again.shows(SIGN_IN);
      again.press("Sign in");
      expect([one, two].map((it) => it.openSignIn.mock.calls.length)).toEqual([0, 1]);
    });

    it("takes the page's own key for the page's own vault, and not for another", async () => {
      await newVault(vaults, URL_);
      const second = await newVault(vaults, SECOND);
      const it = clerk();
      it.user = null;
      const page = { url: URL_, clerkKey: it.key };
      let tab = await open(undefined, page);
      await tab.shows(SIGN_IN);
      tab.press("Change vault");
      expect(tab.field("Vault URL").value).toBe(URL_);
      expect(tab.field("Clerk publishable key").value).toBe(it.key);
      connect(tab, SECOND, "");
      await settled();
      expect(tab.reloads).toBe(1);
      tab = await open(tab, page);
      await join(tab, second, "browser");
      tab = await open(undefined, page);
      await opens(tab, SECOND);
      tab.press("Lock");
      connect(tab, URL_); // with the key left empty
      await tab.shows(SIGN_IN);
    });

    it("asks no more of any vault once the page is to be loaded again", async () => {
      const { it, tab } = await signedIn();
      await newVault(vaults, SECOND);
      tab.press("Lock");
      tab.press("Change vault");
      const { asked, release } = hold(vaults, URL_, "/v1/me");
      connect(tab, URL_);
      await asked;
      connect(tab, SECOND, "");
      await settled();
      expect(tab.reloads).toBe(1);
      const seen = requests.length;
      it.signOut();
      await release();
      expect(requests).toHaveLength(seen);
      expect(tab.text).toBe("Opening vault…");
      await (await open(tab)).shows("Add this browser to the vault");
    });

    it("takes the key that the page got after this browser had joined", async () => {
      await enrolled();
      const it = clerk();
      it.user = null;
      await (await open(undefined, { url: URL_, clerkKey: it.key })).shows(SIGN_IN);
    });
  });

  it("does not take every refusal for wrong keys", async () => {
    const { v, tab } = await enrolled();
    tab.press("Lock");
    for (const [status, error, press] of [[401, "stale or missing timestamp; check the clock", "Unlock vault"], [403, "device not approved yet", "Retry"]] as const) {
      vaults.set(URL_, async () => Response.json({ error }, { status }));
      tab.press(press);
      await tab.shows(error);
      expect(tab.has(FORGET)).toBe(false);
    }
    vaults.set(URL_, v.fetch);
    tab.press("Retry");
    await opens(tab);
  });

  it("says when the account key changed, and still knows the right one after enrolling again", async () => {
    const { v, tab } = await enrolled();
    for (let round = 0; round < 2; round++) {
      await v.plant(c.generateKey());
      if (round) tab.press("I approved it");
      else lockAndUnlock(tab);
      await tab.shows("This vault's account key changed");
      expect(tab.has("Lock")).toBe(false);
      if (round) break;
      tab.press(FORGET);
      await request(tab);
    }
    tab.type("Recovery phrase", v.phrase);
    tab.press("Check the phrase");
    await tab.shows("the phrase is right, but the vault holds another account key");
    await v.plant(v.mac.accountKey);
    tab.press("Check the phrase");
    await opens(tab);
  });

  it("joins again when the vault was set up anew at the same address", async () => {
    const { tab } = await enrolled();
    const anew = await newVault(vaults, URL_);
    lockAndUnlock(tab);
    await request(tab);
    await approve(anew.mac, codeOn(tab));
    tab.press("I approved it");
    await tab.shows("This vault's account key changed");
    tab.type("Recovery phrase", anew.phrase);
    tab.press("Check the phrase");
    await opens(tab);
    expect(await entries(anew)).toEqual(["browser active"]);
  });

  // In earlier versions the record held the keys alone, and the settings the id for the vault opened last.
  const asBefore = (id: string) => {
    const { deviceId: _, deviceName: __, ...keys } = records.get("device@envtrove-test.convex.site");
    records.set("device@envtrove-test.convex.site", keys);
    localStorage.setItem("envtrove.settings", JSON.stringify({ url: URL_, deviceId: id, deviceName: "browser" }));
  };

  it("keeps a browser that an earlier version enrolled, also after a change of vault", async () => {
    const { v } = await enrolled();
    asBefore((await v.devices()).find((d) => d.name === "browser")!._id);
    vaults.delete(URL_);
    const tab = await open();
    await tab.shows("cannot reach");
    connect(tab, SECOND);
    await tab.shows("Add this browser to the vault");
    vaults.set(URL_, v.fetch);
    connect(tab, URL_);
    await opens(tab);
    expect(await entries(v)).toEqual(["browser active"]);
  });

  it("keeps it for a tab that was reloaded locked, whatever an old tab saves meanwhile", async () => {
    const { v, tab: before } = await enrolled();
    before.press("Lock");
    asBefore((await v.devices()).find((d) => d.name === "browser")!._id);
    const tab = await open(before);
    await tab.shows("Vault locked");
    await settled();
    expect(tab.has("Lock")).toBe(false);
    localStorage.setItem("envtrove.settings", JSON.stringify({ url: SECOND }));
    tab.press("Unlock vault");
    await opens(tab);
  });

  it("does not forget the enrollment that a tab of an earlier version made", async () => {
    const { v, tab } = await enrolled();
    await revokeBrowser(v);
    lockAndUnlock(tab);
    await tab.shows("This browser was revoked");
    const other = await open();
    await other.shows("This browser was revoked");
    other.press(FORGET);
    await join(other, v, "again");
    asBefore((await v.devices()).find((d) => d.name === "again")!._id);
    tab.press(FORGET);
    await opens(tab);
  });

  it.each(["connects", "asks for access"])("takes the enrollment that a tab of an earlier version made before this one %s", async (when) => {
    const v = await newVault(vaults, URL_);
    const tab = await open();
    if (when !== "connects") {
      connect(tab, URL_);
      await tab.shows("Add this browser to the vault");
    }
    const other = await open();
    if (when === "connects") connect(other, URL_);
    await join(other, v, "browser");
    asBefore((await v.devices()).find((d) => d.name === "browser")!._id);
    if (when === "connects") connect(tab, URL_);
    else tab.press("Request access");
    await opens(tab);
    expect(await entries(v)).toEqual(["browser active"]);
  });

  it("offers to enroll again when an earlier version left keys that are not the entry's own", async () => {
    const { v } = await enrolled();
    asBefore((await v.devices()).find((d) => d.name === "mac")!._id);
    const tab = await open();
    await tab.shows("does not accept this browser's keys");
    expect(tab.has("Change vault")).toBe(true);
    tab.press(FORGET);
    await join(tab, v, "again");
  });
});

describe("the desktop app's screens", () => {
  const load = Object.values(import.meta.glob("../desktop/src/main.ts"))[0];
  /** The app on a machine of the vault, over the real bridge. */
  async function app() {
    const v = await newVault(vaults, URL_);
    const pc = machine("screens-pc");
    pc.use();
    const { code } = await enrollRequest({ url: URL_, name: "pc", fetch: v.fetch });
    await approve(v.mac, code);
    const it = await start();
    await it.tab.shows("Connected");
    await it.tab.shows("The vault is empty.");
    return { v, pc, ...it };
  }
  /** The app as it opens on the machine in use. `refusal` is what the keychain says, until `refuse()`. */
  async function start(refusal?: string) {
    let held: { op: string; go: () => void }[] = [];
    const slow = new Set<string>(); // operations that are carried out, but whose answer waits for release()
    vi.stubGlobal("invoke", async (cmd: string, args: any) => {
      if (cmd === "app_info") return { version: "0.2.0", settings: {} };
      if (refusal && args.op === "state") throw { message: refusal, code: "failed" };
      const r = await handle(args, { fetch });
      if (slow.has(args.op)) await new Promise<void>((go) => held.push({ op: args.op, go }));
      if (r.ok) return r.data;
      throw { message: r.error, code: r.code };
    });
    const tab = await Tab.open("../desktop/index.html", load);
    /** Lets the answers through that wait now: all of them, or those to these operations. */
    const release = async (...ops: string[]) => {
      const now = held.filter((x) => !ops.length || ops.includes(x.op));
      held = held.filter((x) => !now.includes(x));
      now.forEach((x) => x.go());
      await settled();
    };
    const waiting = (n: number) => vi.waitFor(() => expect(held).toHaveLength(n));
    const refuse = (what?: string) => void (refusal = what);
    return { tab, slow, waiting, release, refuse };
  }

  /** The machine list, with both its answers in. */
  const listed = async (tab: Tab) => {
    await tab.shows("(this one)");
    await tab.shows("No machine has reported yet");
  };

  const settle = async (tab: Tab, v: Vault) => {
    await v.plant(v.mac.accountKey);
    tab.type("Recovery phrase", v.phrase);
    tab.press("Check the phrase");
    await tab.shows("The vault is empty.");
    expect(tab.text).toContain("Connected");
  };

  describe("on a machine that is new to the vault", () => {
    it("sets up a vault, and lets go of the phrase only once it is saved", async () => {
      const { fetch, t } = backend();
      vaults.set(URL_, fetch);
      machine("screens-first").use();
      const { tab } = await start();
      await tab.shows("Not connected");
      tab.press("Vault");
      tab.type("Vault URL", URL_);
      tab.type("Bootstrap token", "a-wrong-one");
      tab.type("Name for this machine", "first");
      tab.press("Create the vault");
      await tab.shows("bad bootstrap token");
      tab.type("Bootstrap token", BOOTSTRAP);
      tab.press("Create the vault");
      await tab.shows("Save your recovery phrase");
      const [phrase] = /(\w+ ){23}\w+/.exec(tab.dialog!.querySelector(".phrase")!.textContent)!;
      expect(() => tab.press("Done")).toThrow("no button");
      tab.dialog!.close(); // what a web view does on a second Esc
      expect(tab.dialog?.textContent).toContain(phrase);
      const kept = tab.dialog!;
      tab.tick("I saved it somewhere safe");
      tab.press("Done");
      await tab.shows("The vault is empty.");
      expect(kept.textContent + tab.text).not.toContain(phrase);
      expect(tab.text).toContain("Connected");
      expect((await t.run((ctx) => ctx.db.query("devices").collect())).map((d) => `${d.name} ${d.status}`)).toEqual(["first active"]);
    });

    it.each(["code", "phrase"])("joins with the %s, and again after it was revoked", async (how) => {
      const v = await newVault(vaults, URL_);
      machine("screens-new").use();
      const { tab } = await start();
      await tab.shows("Not connected");
      expect(tab.text).toContain("File discovery"); // where the app opens
      expect(tab.text).not.toContain("Share inventory with the vault");
      tab.press("Vault");
      const JOIN = "Join an existing vault";
      tab.type("Vault URL", URL_, JOIN); // offered again after the revoke
      for (const name of ["pc", "pc-again"]) {
        tab.type("Name for this machine", name, JOIN);
        tab.press("Ask to join");
        await tab.shows("Waiting for approval");
        if (how === "code") {
          await approve(v.mac, codeOn(tab));
          tab.press("Check again");
        } else {
          const field = tab.field("Recovery phrase");
          field.value = ` ${v.phrase}\n`;
          tab.press("Approve with the phrase");
          await vi.waitFor(() => expect(field.value).toBe(""));
        }
        await tab.shows("The vault is empty.");
        const me = (await v.devices()).find((d) => d.name === name)!;
        expect(me.status).toBe("active");
        tab.press("Files");
        expect(tab.text).toContain("Share inventory with the vault");
        if (name === "pc-again") break;
        tab.press("Vault");
        await tab.shows("The vault is empty.");
        await revoke(v.mac, me._id);
        tab.press("Refresh connection");
        await tab.shows("This machine was revoked from the vault.");
      }
    });
  });

  it("approves another machine by its code, and says what is wrong with a code", async () => {
    const { v, tab, pc } = await app();
    machine("screens-other").use();
    const { code } = await enrollRequest({ url: URL_, name: "other", fetch: v.fetch });
    pc.use();
    tab.press("Machines");
    await listed(tab);
    tab.type("Approval code", "0000-0000-0000-0000");
    tab.press("Approve");
    await tab.shows("no pending");
    tab.type("Approval code", code);
    tab.press("Approve");
    await vi.waitFor(() => expect(tab.messages).toEqual(["Approved other."]));
    expect((await v.devices()).map((d) => `${d.name} ${d.status}`)).toEqual(["mac active", "pc active", "other active"]);
  });

  it("says that the vault or the keychain is out of reach when it starts, and offers no setup when the keychain refused", async () => {
    const { v } = await app();
    vaults.delete(URL_);
    const { tab } = await start();
    await tab.shows("Cannot reach the vault");
    expect(tab.text).toContain("Offline");
    vaults.set(URL_, v.fetch);
    tab.press("Try again");
    await tab.shows("The vault is empty.");
    const { tab: locked, refuse } = await start("the keychain said no");
    await locked.shows("Cannot check this machine");
    await locked.shows("the keychain said no");
    for (const word of ["Set up a new vault", "Join an existing vault"]) expect(locked.text).not.toContain(word);
    refuse();
    locked.press("Try again");
    await locked.shows("The vault is empty.");
  });

  it("says in the import dialog that the account key changed, and imports once that is settled", async () => {
    const { v, tab, pc } = await app();
    fs.writeFileSync(path.join(pc.home, ".env"), "TOKEN=invented-value\nOTHER=left-out\n");
    tab.press("Files");
    tab.type("Folder path", pc.home);
    tab.press("Scan files");
    await tab.shows("Import to vault");
    tab.press("Import to vault");
    await vi.waitFor(() => expect(tab.dialog?.textContent).toContain("Import selected"));
    tab.type("Project", "shop");
    tab.tick("TOKEN");
    await v.plant(c.generateKey());
    tab.press("Import selected");
    await vi.waitFor(() => expect(tab.dialog?.querySelector(".error")?.textContent).toMatch("account key"));
    expect(tab.text).toContain("Account key changed");
    expect(await v.mac.projects()).toEqual([]);
    await v.plant(v.mac.accountKey);
    tab.press("Import selected"); // still there, with what was chosen
    await vi.waitFor(() => expect(tab.dialog?.textContent).toContain("1 imported into default/shop [dev]."));
  });

  it("turns to a tab by its shortcut", async () => {
    const { tab } = await app();
    tab.key("4");
    expect(tab.text).toContain("The vault is empty.");
    tab.key("4", { ctrlKey: true });
    await listed(tab);
  });

  it("moves to the recovery screen when an operation finds that the account key changed", async () => {
    const { v, tab } = await app();
    await v.plant(c.generateKey());
    tab.press("Machines");
    await tab.shows("Account key changed");
    await tab.shows("Nothing is read or written until you check it");
    tab.press("Check it in the Vault tab");
    tab.type("Recovery phrase", Array(24).fill("abandon").join(" "));
    tab.press("Check the phrase");
    await tab.shows("not a valid 24 word recovery phrase");
    await settle(tab, v);
    tab.press("Files");
    await v.plant(c.generateKey());
    tab.press("Vault");
    await tab.shows("Check the phrase");
    tab.press("Ask to join"); // the other way out
    await tab.shows("Waiting for approval");
  });

  it("says it in the corner while Files stays as it is", async () => {
    const { v, tab, slow, waiting, release } = await app();
    await v.plant(c.generateKey());
    slow.add("devices").add("machines");
    tab.press("Machines");
    await waiting(2);
    tab.press("Files");
    await release();
    expect(tab.text).toContain("Account key changed");
    expect(tab.text).toContain("File discovery");
  });

  it("does not take a vault out of reach for a changed key", async () => {
    const { tab } = await app();
    vaults.delete(URL_);
    tab.press("Machines");
    await tab.shows("Cannot reach the vault");
    expect(tab.text).toContain("Connected");
  });

  it.each(["machines", "state"])("does not warn again for an answer (%s) that was on its way when the phrase settled it", async (op) => {
    const { v, tab, slow, waiting, release } = await app();
    await v.plant(c.generateKey());
    slow.add(op);
    if (op === "state") tab.press("Refresh connection");
    else tab.press("Machines"); // devices answers, machines is slow
    await waiting(1);
    if (op === "state") tab.press("Machines");
    await tab.shows("Account key changed");
    slow.clear();
    tab.press("Vault");
    await settle(tab, v);
    await release();
    expect(tab.text).toContain("Connected");
  });

  it("does not let an older answer hide a warning", async () => {
    const { v, tab, slow, waiting, release } = await app();
    slow.add("state"); // it says that all is well, and arrives last
    tab.press("Refresh connection");
    await waiting(1);
    await v.plant(c.generateKey());
    tab.press("Machines");
    await tab.shows("Account key changed");
    tab.press("Files"); // asks the vault nothing, so nothing would warn again
    await release();
    expect(tab.text).toContain("Account key changed");
    expect(tab.text).toContain("File discovery");
  });

  describe("for an answer from before a refresh", () => {
    /** The machine list was asked for, found another key, and its answers are on their way. */
    const late = async () => {
      const it = await app();
      await it.v.plant(c.generateKey());
      it.slow.add("devices").add("machines");
      it.tab.press("Machines");
      await it.waiting(2);
      it.slow.clear();
      return it;
    };

    it("does not warn when the vault says that all is well", async () => {
      const { v, tab, release } = await late();
      await v.plant(v.mac.accountKey);
      tab.press("Refresh connection");
      await listed(tab);
      await release();
      expect(tab.text).toContain("Connected");
    });

    it.each([
      ["finds it again", undefined],
      ["does not answer", () => Promise.reject(new TypeError("no answer"))],
      ["fails", async () => new Response("{}", { status: 500 })],
    ] as const)("does not stay on Connected when the vault %s", async (_, answer) => {
      const { v, tab, release } = await late();
      await v.plant(v.mac.accountKey);
      tab.press("Refresh connection");
      await listed(tab);
      await v.plant(c.generateKey());
      if (answer) vaults.set(URL_, answer);
      await release();
      if (answer) {
        await tab.shows("Offline");
        vaults.set(URL_, v.fetch);
        tab.press("Refresh connection");
      }
      await tab.shows("Account key changed");
    });

    it("does not warn again if the phrase settled it before the vault said how it stands", async () => {
      const { v, tab, slow, waiting, release } = await late();
      await v.plant(v.mac.accountKey);
      tab.press("Refresh connection");
      await listed(tab);
      await v.plant(c.generateKey());
      slow.add("state");
      await release();
      await waiting(2);
      slow.clear();
      tab.press("Vault");
      await tab.shows("Check the phrase");
      await settle(tab, v);
      await release();
      expect(tab.text).toContain("Connected");
    });

    it("draws the screen when the warning comes before the refresh is done", async () => {
      const { tab, slow, waiting, release } = await late();
      tab.press("Files");
      slow.add("info");
      tab.press("Refresh connection");
      await waiting(3);
      await release("devices", "machines");
      await tab.shows("Account key changed");
      await release();
      expect(tab.text).toContain("File discovery");
    });

    it("leaves a phrase alone that is being typed", async () => {
      const { v, tab, slow, waiting, release } = await late();
      tab.press("Files");
      slow.add("info");
      tab.press("Refresh connection");
      await waiting(3);
      slow.add("state");
      await release("devices", "machines");
      await waiting(3);
      slow.clear();
      await release("info");
      tab.press("Vault");
      tab.type("Recovery phrase", v.phrase);
      await release();
      await v.plant(v.mac.accountKey);
      tab.press("Check the phrase");
      await tab.shows("The vault is empty.");
    });
  });

  it("leaves a phrase alone that is being typed when a refresh from before the warning is done", async () => {
    const { v, tab, slow, waiting, release } = await app();
    slow.add("state");
    tab.press("Refresh connection");
    await waiting(1);
    slow.clear();
    await v.plant(c.generateKey());
    tab.press("Machines");
    await tab.shows("Account key changed");
    tab.press("Vault");
    tab.type("Recovery phrase", v.phrase);
    await release();
    await v.plant(v.mac.accountKey);
    tab.press("Check the phrase");
    await tab.shows("The vault is empty.");
  });
});

describe("messages", () => {
  const page = (show: () => Promise<void>) => Tab.open("../web/index.html", show);

  it("stack, and the same one shows once", async () => {
    const tab = await page(async () => {
      const { toast } = await import("../web/src/dom");
      for (const text of ["one", "two", "one"]) toast(text);
    });
    expect(tab.messages).toEqual(["two", "one"]);
  });

  it("are read out, errors at once", async () => {
    const tab = await page(async () => {
      const { h, toast } = await import("../web/src/dom");
      toast("Saved.");
      toast("It failed.", "error");
      document.body.append(h("input", { required: true, disabled: false, title: undefined }));
    });
    const said = tab.body.all().filter((el) => el.attrs.has("role"));
    expect(said.map((el) => `${el.textContent} ${el.attrs.get("role")}`)).toEqual(["Saved. status", "It failed. alert"]);
    expect([...tab.body.querySelector("input")!.attrs]).toEqual([["required", ""]]);
  });

  it("leave after a while, errors later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const tab = await page(async () => {
        const { toast } = await import("../web/src/dom");
        toast("Saved.");
        toast("It failed.", "error");
      });
      vi.advanceTimersByTime(3000);
      expect(tab.messages).toEqual(["Saved.", "It failed."]);
      vi.advanceTimersByTime(3000);
      expect(tab.messages).toEqual(["It failed."]);
      vi.advanceTimersByTime(3000);
      expect(tab.messages).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
