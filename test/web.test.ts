// The dashboard's own half of joining a vault: localStorage is a Map and IndexedDB is replaced, the
// rest is real. What a tab keeps in memory is not what the browser saved: "after a reload" is loadSettings.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Fetch } from "../src/core/api";
import type { DeviceKeys } from "../src/core/crypto";
import * as c from "../src/core/crypto";
import { deviceCode } from "../src/core/code";
import { AccountKeyChanged, Session } from "../src/core/session";
import { approve as approveFromCli, enrollRequest, revoke, setup } from "../src/commands/devices";
import { approve } from "../web/src/approve";
import { knownAccount, loadSettings, withSavedDevice, type WebSettings } from "../web/src/store";
import { enroll, recover, status, unlock } from "../web/src/vault";
import { BOOTSTRAP, URL_, backend, machine } from "./helpers";

const SECOND = "https://second-test.convex.site";
const stored = new Map<string, DeviceKeys>();
vi.mock("../web/src/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../web/src/store")>()),
  loadKeys: async (url: string) => stored.get(url),
  saveKeys: async (url: string, k: DeviceKeys) => void stored.set(url, k),
}));
vi.mock("../web/src/clerk", () => ({ clerkToken: async () => null }));

const vaults = new Map<string, Fetch>();

beforeEach(() => {
  stored.clear();
  vaults.clear();
  vi.stubGlobal("fetch", (u: string, init: RequestInit) => vaults.get(new URL(u).origin)!(u, init));
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), clear: () => saved.clear() });
});
afterEach(() => vi.unstubAllGlobals());

const reload = () => loadSettings({});

/** A vault with a Mac in it, and this browser asking to join. */
async function browser(url = URL_) {
  const { t, fetch } = backend();
  vaults.set(url, fetch);
  machine("web-mac").use();
  const { phrase } = await setup({ url, name: "mac", bootstrapToken: BOOTSTRAP, fetch });
  const mac = await Session.open({ fetch });
  const settings: WebSettings = { url };
  await enroll(settings, "browser");
  const code = deviceCode(stored.get(url)!);
  const plant = (key: Uint8Array) =>
    t.run(async (ctx) => {
      for (const d of await ctx.db.query("devices").collect())
        if (d.name === "browser") await ctx.db.patch(d._id, { status: "active", accountWrap: c.sealTo(d.boxPub, key) });
    });
  return { fetch, mac, phrase, settings, code, plant };
}

describe("the dashboard", () => {
  it("remembers the account key it unlocked with and refuses another, also after joining again", async () => {
    const { mac, phrase, settings, code, plant } = await browser();
    expect(await status(settings)).toBe("pending");
    await approveFromCli(mac, code);
    expect((await unlock(settings)).accountKey).toEqual(mac.accountKey);
    await plant(c.generateKey());
    await expect(unlock(settings)).rejects.toThrow(AccountKeyChanged);
    await enroll(settings, "browser");
    await plant(c.generateKey());
    await expect(unlock(settings)).rejects.toThrow(AccountKeyChanged);
    await expect(recover(settings, phrase)).rejects.toThrow(/the phrase is right/);
    await plant(mac.accountKey);
    await recover(settings, phrase);
    expect((await unlock(settings)).accountKey).toEqual(mac.accountKey);
  });

  it("still knows the account key after a reload", async () => {
    const { mac, code, plant } = await browser();
    await approveFromCli(mac, code);
    await unlock(reload());
    await plant(c.generateKey());
    await expect(unlock(reload())).rejects.toThrow(AccountKeyChanged);
  });

  it("joins with the phrase, and does not take the vault's word instead of it", async () => {
    const { mac, phrase, settings, plant } = await browser();
    await recover(settings, phrase);
    expect((await unlock(settings)).accountKey).toEqual(mac.accountKey);
    localStorage.clear(); // a browser that never opened this vault
    const other: WebSettings = { url: URL_ };
    await enroll(other, "browser");
    await plant(c.generateKey());
    await expect(recover(other, phrase)).rejects.toThrow(/the phrase is right/);
    await expect(unlock(other)).rejects.toThrow(AccountKeyChanged);
  });

  // Tab A is on the first vault, tab B on the second. Each holds the settings as it loaded them.
  it.each(["opened before", "opens for the first time"])("keeps two tabs on two vaults apart when the first tab %s", async (when) => {
    const one = await browser();
    await approveFromCli(one.mac, one.code);
    const tabA = reload();
    if (when === "opened before") await unlock(tabA);

    const two = await browser(SECOND);
    await approveFromCli(two.mac, two.code);
    const tabB = reload();
    expect((await unlock(tabB)).accountKey).toEqual(two.mac.accountKey);

    // Neither unlocking tab A nor checking its phrase touches what tab B saved.
    expect((await unlock(tabA)).accountKey).toEqual(one.mac.accountKey);
    await recover(tabA, one.phrase);
    expect(reload()).toEqual(tabB);
    expect(tabB).toMatchObject({ url: SECOND, deviceId: two.settings.deviceId });
    expect((await unlock(reload())).accountKey).toEqual(two.mac.accountKey);

    // And each vault is still held to its own key, whichever tab asks.
    await one.plant(c.generateKey());
    await two.plant(c.generateKey());
    for (const tab of [tabA, tabB, reload()]) await expect(unlock(tab)).rejects.toThrow(AccountKeyChanged);
    await expect(recover(tabB, one.phrase)).rejects.toThrow();
  });

  it("takes the new phrase of a vault that was set up again, not the old one, and leaves other vaults alone", async () => {
    const other = await browser(SECOND);
    await recover(other.settings, other.phrase);
    const old = await browser();
    await recover(old.settings, old.phrase);
    const now = await browser(); // another vault behind the first address
    await approveFromCli(now.mac, now.code);
    await expect(unlock(now.settings)).rejects.toThrow(AccountKeyChanged);
    await expect(recover(now.settings, old.phrase)).rejects.toThrow();
    await expect(unlock(now.settings)).rejects.toThrow(AccountKeyChanged);
    await recover(now.settings, now.phrase);
    for (const tab of [now.settings, reload()]) expect((await unlock(tab)).accountKey).toEqual(now.mac.accountKey);
    expect(knownAccount(`${URL_}/`)).toBe(c.accountAuthKeys(now.mac.accountKey).pub);
    expect(knownAccount(SECOND)).toBe(c.accountAuthKeys(other.mac.accountKey).pub);
  });

  it("follows another tab that enrolled this browser again, but not one that moved to another vault", async () => {
    const { mac, code } = await browser();
    await approveFromCli(mac, code);
    const tabA = reload();
    const tabB = reload();
    await enroll(tabB, "browser-again");
    await approveFromCli(mac, deviceCode(stored.get(URL_)!));
    await expect(unlock(tabA)).rejects.toThrow(/bad signature/);
    expect(withSavedDevice(tabA)).toEqual(tabB);
    expect((await unlock(withSavedDevice(tabA))).accountKey).toEqual(mac.accountKey);
    await browser(SECOND);
    expect(withSavedDevice(tabB)).toEqual(tabB);
  });

  it("says when it was revoked", async () => {
    const { fetch, phrase, settings } = await browser();
    await recover(settings, phrase);
    await revoke(await Session.open({ fetch }), settings.deviceId!);
    expect(await status(settings)).toBe("revoked");
  });

  it("approves only the machine whose code was typed", async () => {
    const { fetch, mac } = await browser();
    machine("web-pc").use();
    const pc = await enrollRequest({ url: URL_, name: "pc", fetch });
    await expect(approve(mac, "0000-0000-0000-0000")).rejects.toThrow(/no pending device/);
    expect((await approve(mac, pc.code.toLowerCase().replaceAll("-", " "))).name).toBe("pc");
  });
});
