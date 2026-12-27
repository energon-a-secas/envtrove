// What the dashboard keeps in this browser: settings and the account key each vault is known by in
// localStorage, device keys in IndexedDB.
// The device keys are the browser's own identity; with Clerk configured they are useless without
// the owner's sign-in. The account key is never stored: it lives in memory until you lock.
import type { DeviceKeys } from "../../src/core/crypto";

export interface WebSettings {
  url: string;
  clerkKey?: string;
  deviceId?: string;
  deviceName?: string;
}

const SETTINGS = "envtrove.settings";

export function loadSettings(defaults: Partial<WebSettings>): WebSettings {
  try {
    return { url: "", ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS) ?? "{}") };
  } catch {
    return { url: "", ...defaults };
  }
}
export const saveSettings = (s: WebSettings) => localStorage.setItem(SETTINGS, JSON.stringify(s));

/** A tab's settings with the enrollment saved last for that vault: another tab may have enrolled this browser again. */
export function withSavedDevice(tab: WebSettings): WebSettings {
  const saved = loadSettings({});
  return saved.url === tab.url ? { ...tab, deviceId: saved.deviceId, deviceName: saved.deviceName } : tab;
}

// The account key a vault is known by, as its public half; see checkedAccountKey in
// src/core/session.ts. Every vault has an entry of its own, outside the settings: a tab holds a copy
// of those, and saving it would undo what another tab on another vault has saved since.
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

const keyName = (url: string) => `device@${new URL(url).host}`;
export const loadKeys = (url: string) => tx<DeviceKeys | undefined>("readonly", (s) => s.get(keyName(url)));
export const saveKeys = (url: string, k: DeviceKeys) => tx("readwrite", (s) => s.put(k, keyName(url)));
export const forgetKeys = (url: string) => tx("readwrite", (s) => s.delete(keyName(url)));
