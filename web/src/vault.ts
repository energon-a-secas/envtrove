// The browser side of a vault connection: the same Api and Session classes as the CLI, with keys
// from IndexedDB and, when configured, Clerk's token on every request.
import { Api } from "../../src/core/api";
import * as c from "../../src/core/crypto";
import { approvalString } from "../../convex/lib/protocol";
import { Session, checkedAccountKey } from "../../src/core/session";
import { clerkToken } from "./clerk";
import { loadKeys, saveKeys, saveSettings, type WebSettings } from "./store";

export function api(settings: WebSettings, keys?: c.DeviceKeys): Api {
  const bearer = settings.clerkKey ? clerkToken : undefined;
  const signer = keys && settings.deviceId ? { deviceId: settings.deviceId, signSec: keys.signSec } : undefined;
  return new Api(settings.url, signer, undefined, bearer);
}

export async function status(settings: WebSettings): Promise<"no-keys" | "pending" | "active" | "revoked"> {
  await c.ready();
  const keys = await loadKeys(settings.url);
  if (!keys || !settings.deviceId) return "no-keys";
  try {
    const me = await api(settings, keys).get<{ status: "pending" | "active" | "revoked" }>("/v1/me");
    return me.status;
  } catch (e: any) {
    if (e?.status === 401 && /unknown device/.test(e.message)) return "no-keys";
    throw e;
  }
}

export async function enroll(settings: WebSettings, name: string): Promise<string> {
  await c.ready();
  const keys = c.generateDeviceKeys();
  const { deviceId } = await api(settings).post<{ deviceId: string }>("/v1/enroll", { name, signPub: keys.signPub, boxPub: keys.boxPub, kind: "browser" });
  await saveKeys(settings.url, keys);
  settings.deviceId = deviceId;
  settings.deviceName = name;
  settings.accountPub = undefined;
  saveSettings(settings);
  const { deviceCode } = await import("./code");
  return deviceCode(keys.signPub);
}

export async function recover(settings: WebSettings, phrase: string) {
  await c.ready();
  const keys = (await loadKeys(settings.url))!;
  const a = api(settings, keys);
  const me = await a.get<{ recovery?: { wrap: string; salt: string } }>("/v1/me");
  if (!me.recovery) throw new Error("this browser is already approved");
  const accountKey = c.unwrapWithRecovery(phrase, me.recovery.salt, me.recovery.wrap);
  const accountWrap = c.sealTo(keys.boxPub, accountKey);
  const auth = c.accountAuthKeys(accountKey);
  const authSig = c.sign(auth.sec, approvalString(settings.deviceId!, keys.signPub, keys.boxPub, accountWrap));
  await a.post("/v1/devices/approve", { deviceId: settings.deviceId, accountWrap, authSig });
  settings.accountPub = auth.pub;
  saveSettings(settings);
}

/** Unlocks: the account key is unwrapped into memory, never stored. */
export async function unlock(settings: WebSettings): Promise<Session> {
  await c.ready();
  const keys = (await loadKeys(settings.url))!;
  const a = api(settings, keys);
  const me = await a.get<{ accountWrap?: string }>("/v1/me");
  if (!me.accountWrap) throw new Error("this browser is not approved yet");
  const cfg = { url: settings.url, deviceId: settings.deviceId, deviceName: settings.deviceName, defaultEnv: "dev", root: [] };
  const { accountKey, accountPub } = checkedAccountKey(keys, me.accountWrap, settings.accountPub);
  if (!settings.accountPub) saveSettings(Object.assign(settings, { accountPub }));
  return new Session(cfg, a, keys, accountKey);
}
