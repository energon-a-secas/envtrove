// What the dashboard keeps in this browser: settings and the account key each vault is known by in
// localStorage, and its enrollment in each vault in IndexedDB.
// The device keys are the browser's own identity; with Clerk configured they are useless without
// the owner's sign-in. The account key is never stored: it lives in memory until you lock.
import type { DeviceKeys } from "../../src/core/crypto";

/** Where the dashboard connects. A tab holds a copy, and the vault opened last, in any tab, is the one saved. */
export interface WebSettings {
  url: string;
  clerkKey?: string;
  /** Offered when this browser enrolls again. */
  deviceName?: string;
}

const SETTINGS = "envtrove.settings";

/** `defaults` are the page's own vault and Clerk key. The key is for that vault, not for another one connected here. */
export function loadSettings(defaults: Partial<WebSettings>): WebSettings {
  try {
    const saved: Partial<WebSettings> = JSON.parse(localStorage.getItem(SETTINGS) ?? "{}");
    const other = saved.url && defaults.url && new URL(saved.url).origin !== new URL(defaults.url).origin;
    return { url: "", ...(other ? {} : defaults), ...saved };
  } catch {
    return { url: "", ...defaults };
  }
}
export const saveSettings = (s: WebSettings) => localStorage.setItem(SETTINGS, JSON.stringify(s));

// The account key a vault is known by, as its public half; see checkedAccountKey in
// src/core/session.ts. Every vault has an entry of its own, outside the settings: saving a tab's
// copy of those would undo what another tab on another vault has saved since.
const knownName = (url: string) => `envtrove.known@${new URL(url).origin}`;
export const knownAccount = (url: string) => localStorage.getItem(knownName(url)) ?? undefined;
export const rememberAccount = (url: string, accountPub: string) => localStorage.setItem(knownName(url), accountPub);

function db(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open("envtrove", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("keys");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((res, rej) => {
    const req = fn(d.transaction("keys", mode).objectStore("keys"));
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

/**
 * This browser's enrollment in a vault: its keys and the id the vault knows them by. One record per
 * vault, so that neither another tab nor a change of vault can part the two or drop one of them.
 */
export type Device = DeviceKeys & { deviceId: string; deviceName?: string };

const recordName = (url: string) => `device@${new URL(url).host}`;
export const saveDevice = (url: string, d: Device) => tx("readwrite", (s) => s.put(d, recordName(url)));
export const forgetDevice = (url: string) => tx("readwrite", (s) => s.delete(recordName(url)));

export async function loadDevice(url: string): Promise<Device | undefined> {
  const found = await tx<Device | DeviceKeys | undefined>("readonly", (s) => s.get(recordName(url)));
  if (!found || "deviceId" in found) return found;
  // Earlier versions kept the id in the settings. Move it before they are saved for another vault.
  const { url: vault, deviceId, deviceName } = loadSettings({}) as WebSettings & { deviceId?: string };
  if (!deviceId || new URL(vault).origin !== new URL(url).origin) return undefined;
  const device = { ...found, deviceId, deviceName };
  await saveDevice(url, device);
  return device;
}
