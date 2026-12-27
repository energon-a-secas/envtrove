// The browser side of a vault connection: the same Api and Session classes as the CLI, with keys
// from IndexedDB and, when configured, Clerk's token on every request.
import { Api } from "../../src/core/api";
import * as c from "../../src/core/crypto";
import { Session, checkedAccountKey, recoverWith } from "../../src/core/session";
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
    if (e?.status === 403 && /revoked/.test(e.message)) return "revoked";
    throw e;
  }
}

export async function enroll(settings: WebSettings, name: string): Promise<void> {
  await c.ready();
  const keys = c.generateDeviceKeys();
  const { deviceId } = await api(settings).post<{ deviceId: string }>("/v1/enroll", { name, signPub: keys.signPub, boxPub: keys.boxPub, kind: "browser" });
  await saveKeys(settings.url, keys);
  settings.deviceId = deviceId;
  settings.deviceName = name;
  saveSettings(settings);
}

/** Kept for every vault this browser has opened, so changing vaults and coming back does not forget one. */
function remember(settings: WebSettings, accountPub: string) {
  settings.known = { ...settings.known, [settings.url]: accountPub };
  saveSettings(settings);
}

export async function recover(settings: WebSettings, phrase: string) {
  await c.ready();
  const keys = (await loadKeys(settings.url))!;
  await recoverWith(phrase, api(settings, keys), keys, settings.deviceId!, (pub) => remember(settings, pub));
}

/** Unlocks: the account key is unwrapped into memory, never stored. */
export async function unlock(settings: WebSettings): Promise<Session> {
  await c.ready();
  const keys = (await loadKeys(settings.url))!;
  const a = api(settings, keys);
  const me = await a.get<{ accountWrap?: string }>("/v1/me");
  if (!me.accountWrap) throw new Error("this browser is not approved yet");
  const cfg = { url: settings.url, deviceId: settings.deviceId, deviceName: settings.deviceName, defaultEnv: "dev", root: [] };
  const { accountKey, accountPub } = checkedAccountKey(keys, me.accountWrap, settings.known?.[settings.url]);
  remember(settings, accountPub);
  return new Session(cfg, a, keys, accountKey);
}
