// The dashboard's and the desktop app's own screens, pressed the way a person would, over the
// in-process vault. Several tabs share one browser.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src/app/bridge";
import { approve, enrollRequest, revoke } from "../src/commands/devices";
import type { Fetch } from "../src/core/api";
import * as c from "../src/core/crypto";
import { Session } from "../src/core/session";
import { Tab, browser, hold, newVault, settled } from "./browser";
import { URL_, machine } from "./helpers";

const SECOND = "https://second-test.convex.site";
const FORGET = "Forget it and enroll again";
type Vault = Awaited<ReturnType<typeof newVault>>;

const loadClerk = vi.hoisted(() => vi.fn());
vi.mock("../web/src/clerk", () => ({ clerkToken: async () => null, loadClerk }));
let records: Map<string, any>;
let vaults: Map<string, Fetch>;
let requests: string[];
beforeEach(() => void ({ records, vaults, requests } = browser()));
afterEach(() => vi.unstubAllGlobals());

describe("the dashboard's screens", () => {
  const open = (before?: Tab) => Tab.open("../web/index.html", () => import("../web/src/app"), before);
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
  const connect = (tab: Tab, url: string) => {
    if (tab.has("Change vault")) tab.press("Change vault");
    tab.type("Vault URL", url);
    tab.press("Connect to vault →");
  };
  /** Under the name the screen offers, unless another is typed. */
  const request = async (tab: Tab, name?: string) => {
    await tab.shows("Add this browser to the vault");
    if (name) tab.type("Name for this browser", name);
    tab.press("Request access");
    await tab.shows("Waiting for approval");
  };
  const codeOn = (tab: Tab) => /envtrove approve ([\dA-F-]+)/.exec(tab.text)![1];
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

  it.each(["Request access", FORGET])("stays on the vault it went to when the answer to \"%s\" is late", async (button) => {
    const { v, tab: before } = await enrolled();
    if (button === FORGET) asBefore((await v.devices()).find((d) => d.name === "mac")!._id); // keys that are not the entry's own
    else records.clear();
    const tab = await open(before);
    await tab.shows(button === FORGET ? "does not accept this browser's keys" : "Add this browser to the vault");
    const { asked, release } = hold(vaults, URL_, button === FORGET ? "/v1/me" : "/v1/enroll");
    tab.press(button);
    await asked;
    const second = await newVault(vaults, SECOND);
    connect(tab, SECOND);
    await join(tab, second, "browser");
    const seen = requests.length;
    await release();
    expect(requests.slice(seen)).toEqual([]);
    await opens(tab, SECOND);
    await opens(await open(tab), SECOND); // a reload
  });

  it("stays on the vault it went to when the sign-in of the one before is late", async () => {
    await newVault(vaults, URL_);
    const second = await newVault(vaults, SECOND);
    let signIn = (_: unknown) => {};
    loadClerk.mockReturnValueOnce(new Promise((ready) => (signIn = ready)));
    const tab = await open();
    tab.type("Clerk publishable key", "pk_test_invented");
    connect(tab, URL_);
    await vi.waitFor(() => expect(loadClerk).toHaveBeenCalled());
    tab.type("Clerk publishable key", "");
    connect(tab, SECOND);
    await join(tab, second, "browser");
    signIn({ user: null });
    await settled();
    await opens(tab, SECOND);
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

  it("does not take every refusal for wrong keys", async () => {
    const { v, tab } = await enrolled();
    vaults.set(URL_, async () => Response.json({ error: "stale or missing timestamp; check the clock" }, { status: 401 }));
    lockAndUnlock(tab);
    await tab.shows("check the clock");
    expect(tab.has(FORGET)).toBe(false);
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
    await approve(anew.mac, /envtrove approve ([\dA-F-]+)/.exec(tab.text)![1]);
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
    let held: { op: string; go: () => void }[] = [];
    const slow = new Set<string>(); // operations that are carried out, but whose answer waits for release()
    vi.stubGlobal("invoke", async (cmd: string, args: any) => {
      if (cmd === "app_info") return { version: "0.2.0", settings: {} };
      const r = await handle(args, { fetch });
      if (slow.has(args.op)) await new Promise<void>((go) => held.push({ op: args.op, go }));
      if (r.ok) return r.data;
      throw { message: r.error, code: r.code };
    });
    const tab = await Tab.open("../desktop/index.html", load);
    await tab.shows("Connected");
    await tab.shows("The vault is empty.");
    /** Lets the answers through that wait now: all of them, or those to these operations. */
    const release = async (...ops: string[]) => {
      const now = held.filter((x) => !ops.length || ops.includes(x.op));
      held = held.filter((x) => !now.includes(x));
      now.forEach((x) => x.go());
      await settled();
    };
    const waiting = (n: number) => vi.waitFor(() => expect(held).toHaveLength(n));
    return { v, tab, slow, waiting, release };
  }

  const settle = async (tab: Tab, v: Vault) => {
    await v.plant(v.mac.accountKey);
    tab.type("Recovery phrase", v.phrase);
    tab.press("Check the phrase");
    await tab.shows("The vault is empty.");
    expect(tab.text).toContain("Connected");
  };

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

  /** The machine list, with both its answers in. */
  const listed = async (tab: Tab) => {
    await tab.shows("(this one)");
    await tab.shows("No machine has reported yet");
  };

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

it("stacks messages, and shows the same one once", async () => {
  const tab = await Tab.open("../web/index.html", async () => {
    const { toast } = await import("../web/src/dom");
    for (const text of ["one", "two", "one"]) toast(text);
  });
  expect(tab.messages).toEqual(["two", "one"]);
});
