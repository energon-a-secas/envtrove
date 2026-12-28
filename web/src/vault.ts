// The browser side of a vault connection: the same Api and Session classes as the CLI, with keys
// from IndexedDB and, when configured, Clerk's token on every request.
import { Api, ApiError } from "../../src/core/api";
import * as c from "../../src/core/crypto";
import { Session, checkedAccountKey, recoverWith } from "../../src/core/session";
import { clerkToken } from "./clerk";
import { forgetDevice, knownAccount, loadDevice, rememberAccount, saveDevice, saveSettings, type Device, type WebSettings } from "./store";

export function api(settings: WebSettings, device?: Device): Api {
  const bearer = settings.clerkKey ? clerkToken : undefined;
  return new Api(settings.url, device, undefined, bearer);
}

// Looked up every time, never kept: another tab may have enrolled this browser again.
async function enrolled(settings: WebSettings): Promise<Device> {
  await c.ready();
  const device = await loadDevice(settings.url);
  if (!device) throw new Error("this browser is not enrolled in the vault any more; reload the page to enroll it again");
  return device;
}

export async function status(settings: WebSettings, device: Device | undefined): Promise<"no-keys" | "pending" | "active" | "revoked"> {
  await c.ready();
  if (!device) return "no-keys";
  try {
    const me = await api(settings, device).get<{ status: "pending" | "active" | "revoked" }>("/v1/me");
    return me.status;
  } catch (e: any) {
    if (e?.status === 401 && /unknown device/.test(e.message)) return "no-keys";
    if (e?.status === 403 && /revoked/.test(e.message)) return "revoked";
    throw e;
  }
}

/** Whether `device` is still this browser's enrollment, or still none is. Another tab may have made a new one. */
const current = async (settings: WebSettings, device: Device | undefined) => (await loadDevice(settings.url))?.deviceId === device?.deviceId;

/** Asks the vault to let this browser in, in place of `old`. An enrollment made in the meantime stays. */
export async function enroll(settings: WebSettings, name: string, old?: Device): Promise<void> {
  await c.ready();
  const wanted = await current(settings, old); // before the save, which drops what a tab of an earlier version keeps there
  saveSettings(settings);
  if (!wanted) return;
  const keys = c.generateDeviceKeys();
  const { deviceId } = await api(settings).post<{ deviceId: string }>("/v1/enroll", { name, signPub: keys.signPub, boxPub: keys.boxPub, kind: "browser" });
  if (await current(settings, old)) await saveDevice(settings.url, { ...keys, deviceId, deviceName: name });
}

/** Drops an enrollment that does not open the vault. One that does by now, or a new one, stays: another tab has settled it. */
export async function forget(settings: WebSettings, device: Device | undefined): Promise<void> {
  if (!(await current(settings, device))) return;
  settings.deviceName = device?.deviceName;
  saveSettings(settings);
  const opens = await unlock(settings).then(() => true, (e) => {
    // Only the vault's own no counts. One that cannot answer now may still let this browser in.
    if (e instanceof ApiError && !/revoked|unknown device|bad signature/.test(e.message)) throw e;
    return false;
  });
  if (!opens && (await current(settings, device))) await forgetDevice(settings.url);
}

export async function recover(settings: WebSettings, phrase: string) {
  const device = await enrolled(settings);
  await recoverWith(phrase, api(settings, device), device, device.deviceId, (pub) => rememberAccount(settings.url, pub));
}

/** Unlocks: the account key is unwrapped into memory, never stored. */
export async function unlock(settings: WebSettings): Promise<Session> {
  const device = await enrolled(settings);
  const a = api(settings, device);
  const me = await a.get<{ accountWrap?: string }>("/v1/me");
  if (!me.accountWrap) throw new Error("this browser is not approved yet");
  const cfg = { url: settings.url, deviceId: device.deviceId, deviceName: device.deviceName, defaultEnv: "dev", root: [] };
  const { accountKey, accountPub } = checkedAccountKey(device, me.accountWrap, knownAccount(settings.url));
  rememberAccount(settings.url, accountPub);
  return new Session(cfg, a, device, accountKey);
}
