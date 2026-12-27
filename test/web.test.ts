// The dashboard's own half of joining a vault: the browser's storage is stubbed, the rest is real.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceKeys } from "../src/core/crypto";
import * as c from "../src/core/crypto";
import { deviceCode } from "../src/core/code";
import { AccountKeyChanged, Session } from "../src/core/session";
import { approve as approveFromCli, enrollRequest, revoke, setup } from "../src/commands/devices";
import { approve } from "../web/src/approve";
import type { WebSettings } from "../web/src/store";
import { enroll, recover, status, unlock } from "../web/src/vault";
import { BOOTSTRAP, URL_, backend, machine } from "./helpers";

const stored = new Map<string, DeviceKeys>();
vi.mock("../web/src/store", () => ({
  loadKeys: async (url: string) => stored.get(url),
  saveKeys: async (url: string, k: DeviceKeys) => void stored.set(url, k),
  saveSettings: () => {},
}));
vi.mock("../web/src/clerk", () => ({ clerkToken: async () => null }));

beforeEach(() => stored.clear());
afterEach(() => vi.unstubAllGlobals());

async function browser() {
  const { t, fetch } = backend();
  vi.stubGlobal("fetch", fetch);
  machine("web-mac").use();
  const { phrase } = await setup({ url: URL_, name: "mac", bootstrapToken: BOOTSTRAP, fetch });
  const mac = await Session.open({ fetch });
  const settings: WebSettings = { url: URL_ };
  await enroll(settings, "browser");
  const code = deviceCode(stored.get(URL_)!);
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

  it("joins with the phrase, and does not take the vault's word instead of it", async () => {
    const { mac, phrase, settings, plant } = await browser();
    await recover(settings, phrase);
    expect((await unlock(settings)).accountKey).toEqual(mac.accountKey);
    const other: WebSettings = { url: URL_ }; // a browser that never opened this vault
    await enroll(other, "browser");
    await plant(c.generateKey());
    await expect(recover(other, phrase)).rejects.toThrow(/the phrase is right/);
    await expect(unlock(other)).rejects.toThrow(AccountKeyChanged);
  });

  it("knows each vault by its own key, and says when it was revoked", async () => {
    const { fetch, mac, phrase, settings } = await browser();
    await recover(settings, phrase);
    expect(settings.known).toEqual({ [URL_]: c.accountAuthKeys(mac.accountKey).pub });
    Object.assign(settings, { known: { ...settings.known, "https://second.convex.site": "another vault's key" } });
    expect((await unlock(settings)).accountKey).toEqual(mac.accountKey);
    expect(settings.known).toHaveProperty(["https://second.convex.site"], "another vault's key");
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
