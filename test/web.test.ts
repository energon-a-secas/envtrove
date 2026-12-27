// The dashboard's own half of joining a vault, over the storage of test/browser.ts. What a tab
// keeps in memory is not what the browser saved: "after a reload" is loadSettings.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Fetch } from "../src/core/api";
import * as c from "../src/core/crypto";
import { deviceCode } from "../src/core/code";
import { AccountKeyChanged } from "../src/core/session";
import { approve as approveFromCli, enrollRequest, revoke } from "../src/commands/devices";
import { approve } from "../web/src/approve";
import { knownAccount, loadDevice, loadSettings, rememberAccount, saveDevice, saveSettings, type Device, type WebSettings } from "../web/src/store";
import { enroll, recover, status, unlock } from "../web/src/vault";
import { browser as emptyBrowser, newVault } from "./browser";
import { URL_, machine } from "./helpers";

const SECOND = "https://second-test.convex.site";
const WRONG_PHRASE = "recovery phrase does not match this vault";
vi.mock("../web/src/clerk", () => ({ clerkToken: async () => null }));

let records: Map<string, Device>;
let local: Map<string, string>;
let vaults: Map<string, Fetch>;
beforeEach(() => void ({ records, local, vaults } = emptyBrowser()));
afterEach(() => vi.unstubAllGlobals());

const reload = () => loadSettings({});
const standing = async (tab: WebSettings) => status(tab, await loadDevice(tab.url));
const codeOf = async (url: string) => deviceCode((await loadDevice(url))!);

/** A vault with a Mac in it, and this browser asking to join. */
async function browser(url = URL_) {
  const v = await newVault(vaults, url);
  const settings: WebSettings = { url };
  await enroll(settings, "browser", await loadDevice(url));
  return { ...v, settings, code: await codeOf(url), deviceId: (await loadDevice(url))!.deviceId };
}

describe("the dashboard", () => {
  it("remembers the account key it unlocked with and refuses another, also after joining again", async () => {
    const { mac, phrase, settings, code, plant } = await browser();
    expect(await standing(settings)).toBe("pending");
    await approveFromCli(mac, code);
    expect((await unlock(settings)).accountKey).toEqual(mac.accountKey);
    await plant(c.generateKey());
    await expect(unlock(settings)).rejects.toThrow(AccountKeyChanged);
    await enroll(settings, "browser", await loadDevice(URL_));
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
    records.clear();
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
    expect(tabB.url).toBe(SECOND);
    expect((await loadDevice(URL_))!.deviceId).toBe(one.deviceId);
    expect((await loadDevice(SECOND))!.deviceId).toBe(two.deviceId);
    expect((await unlock(reload())).accountKey).toEqual(two.mac.accountKey);

    // And each vault is still held to its own key, whichever tab asks.
    await one.plant(c.generateKey());
    await two.plant(c.generateKey());
    for (const tab of [tabA, tabB, reload()]) await expect(unlock(tab)).rejects.toThrow(AccountKeyChanged);
    await expect(recover(tabB, one.phrase)).rejects.toThrow(WRONG_PHRASE);
  });

  it("takes the new phrase of a vault that was set up again, not the old one, and leaves other vaults alone", async () => {
    const other = await browser(SECOND);
    await recover(other.settings, other.phrase);
    const old = await browser();
    await recover(old.settings, old.phrase);
    const now = await browser(); // another vault behind the first address
    await approveFromCli(now.mac, now.code);
    await expect(unlock(now.settings)).rejects.toThrow(AccountKeyChanged);
    await expect(recover(now.settings, old.phrase)).rejects.toThrow(WRONG_PHRASE);
    await expect(unlock(now.settings)).rejects.toThrow(AccountKeyChanged);
    await recover(now.settings, now.phrase);
    for (const tab of [now.settings, reload()]) expect((await unlock(tab)).accountKey).toEqual(now.mac.accountKey);
    // Neither the phrase nor the account key is kept in the browser.
    const kept = JSON.stringify([...records, ...local]);
    expect(kept).toContain(c.accountAuthKeys(now.mac.accountKey).pub);
    for (const secret of [now.phrase, c.toB64(now.mac.accountKey)]) expect(kept).not.toContain(secret);
    expect((await now.devices()).find((d) => d.name === "browser")).toMatchObject({ kind: "browser" });
    expect(knownAccount(`${URL_}/`)).toBe(c.accountAuthKeys(now.mac.accountKey).pub);
    expect(knownAccount(SECOND)).toBe(c.accountAuthKeys(other.mac.accountKey).pub);
  });

  it("tells vaults on one host apart, by the port and for the account key by the scheme too", async () => {
    const addresses = ["https://localhost", "http://localhost:3210", "http://localhost:3211", "https://localhost:3210"];
    addresses.forEach((url, i) => rememberAccount(url, `key ${i}`));
    expect(addresses.map((url) => knownAccount(url))).toEqual(["key 0", "key 1", "key 2", "key 3"]);
    const ports = addresses.slice(0, 3);
    for (const [i, url] of ports.entries()) await saveDevice(url, { deviceId: `id ${i}` } as Device);
    expect(await Promise.all(ports.map(async (url) => (await loadDevice(url))?.deviceId))).toEqual(["id 0", "id 1", "id 2"]);
  });

  it("uses the enrollment another tab made last, also when two ask at once", async () => {
    const { mac, code } = await browser();
    await approveFromCli(mac, code);
    const tabs = [reload(), reload()];
    const old = await loadDevice(URL_);
    await Promise.all(tabs.map((tab, i) => enroll(tab, `browser-${i}`, old)));
    for (const tab of tabs) expect(await standing(tab)).toBe("pending");
    await approveFromCli(mac, await codeOf(URL_));
    for (const tab of tabs) expect((await unlock(tab)).cfg.deviceId).toBe((await loadDevice(URL_))!.deviceId);
  });

  it("takes the id that an earlier version kept in the settings for the vault it belongs to, and no other", async () => {
    const [one, two] = [await browser(), await browser(SECOND)];
    for (const [name, { deviceId: _, deviceName: __, ...keys }] of [...records]) records.set(name, keys as Device);
    saveSettings({ url: SECOND, deviceId: two.deviceId, deviceName: "browser" } as WebSettings);
    expect(await loadDevice(one.url)).toBeUndefined();
    expect(await standing(two.settings)).toBe("pending");
    saveSettings(one.settings);
    expect(await loadDevice(two.url)).toMatchObject({ deviceId: two.deviceId, deviceName: "browser" });
    expect(await standing(one.settings)).toBe("no-keys");
  });

  it("starts from the page's own settings, whose key is for the page's own vault only", () => {
    const page = { url: `${SECOND}/`, clerkKey: "pk_test_page" };
    expect(loadSettings(page)).toEqual(page);
    saveSettings({ url: SECOND });
    expect(loadSettings(page)).toEqual({ url: SECOND, clerkKey: "pk_test_page" });
    saveSettings({ url: SECOND, clerkKey: "pk_test_typed" });
    expect(loadSettings(page).clerkKey).toBe("pk_test_typed");
    saveSettings({ url: URL_ });
    expect(loadSettings(page)).toEqual({ url: URL_ });
    expect(loadSettings({ clerkKey: "pk_test_page" }).clerkKey).toBe("pk_test_page"); // a page without a vault of its own
    local.set("envtrove.settings", "{not json");
    expect(loadSettings(page)).toEqual(page);
  });

  it("asks for Clerk again after it failed to load, with the key given then", async () => {
    const { loadClerk } = await vi.importActual<typeof import("../web/src/clerk")>("../web/src/clerk");
    const asked: { src: string; onload(): Promise<void>; onerror(): void }[] = [];
    vi.stubGlobal("window", { Clerk: { load: async () => {}, user: null } });
    vi.stubGlobal("document", { createElement: () => ({ dataset: {} }), head: { appendChild: (el: (typeof asked)[number]) => asked.push(el) } });
    await expect(loadClerk("not-a-key")).rejects.toThrow("not a Clerk publishable key");
    const first = loadClerk(`pk_test_${btoa("one.invalid$")}`);
    expect(loadClerk(`pk_test_${btoa("one.invalid$")}`)).toBe(first);
    asked[0].onerror();
    await expect(first).rejects.toThrow("could not load Clerk");
    const second = loadClerk(`pk_test_${btoa("two.invalid$")}`);
    void asked[1].onload();
    expect(await second).toBe(window.Clerk);
    expect(asked.map((x) => new URL(x.src).host)).toEqual(["one.invalid", "two.invalid"]);
  });

  it("says so when its enrollment is gone", async () => {
    const { phrase, settings } = await browser();
    records.clear();
    await expect(recover(settings, phrase)).rejects.toThrow("not enrolled in the vault any more");
  });

  it("says when it was revoked", async () => {
    const { mac, phrase, settings, deviceId } = await browser();
    await recover(settings, phrase);
    await revoke(mac, deviceId);
    expect(await standing(settings)).toBe("revoked");
  });

  it("approves only the machine whose code was typed", async () => {
    const { fetch, mac } = await browser();
    machine("web-pc").use();
    const pc = await enrollRequest({ url: URL_, name: "pc", fetch });
    await expect(approve(mac, "0000-0000-0000-0000")).rejects.toThrow(/no pending device/);
    expect((await approve(mac, pc.code.toLowerCase().replaceAll("-", " "))).name).toBe("pc");
  });
});
