// Device private keys. Default: the OS keychain (macOS Keychain, Windows Credential Manager,
// Linux Secret Service) through @napi-rs/keyring. ENVTROVE_KEYSTORE=file is for CI and tests only:
// an owner-only file, with a warning, because it is only as safe as the disk.
import fs from "node:fs";
import path from "node:path";
import type { DeviceKeys } from "./crypto.js";
import { configDir } from "./paths.js";

/** Keychain service name. The desktop app uses the same one (desktop/src-tauri/src/keys.rs). */
export const SERVICE = "envtrove";

export interface KeyStore {
  kind: string;
  load(account: string): Promise<DeviceKeys | null>;
  save(account: string, keys: DeviceKeys): Promise<void>;
  remove(account: string): Promise<void>;
}

class KeyringStore implements KeyStore {
  kind = "os-keychain";
  private async entry(account: string) {
    const { Entry } = await import("@napi-rs/keyring");
    return new Entry(SERVICE, account);
  }
  async load(account: string) {
    const raw = (await this.entry(account)).getPassword();
    return raw ? (JSON.parse(raw) as DeviceKeys) : null;
  }
  async save(account: string, keys: DeviceKeys) {
    (await this.entry(account)).setPassword(JSON.stringify(keys));
  }
  async remove(account: string) {
    try {
      (await this.entry(account)).deletePassword();
    } catch {
      /* already gone */
    }
  }
}

class FileStore implements KeyStore {
  kind = "file (insecure, CI and tests only)";
  private file(account: string) {
    return path.join(configDir(), `keys-${account.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
  }
  async load(account: string) {
    const f = this.file(account);
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as DeviceKeys) : null;
  }
  async save(account: string, keys: DeviceKeys) {
    fs.mkdirSync(configDir(), { recursive: true });
    fs.writeFileSync(this.file(account), JSON.stringify(keys), { mode: 0o600 });
  }
  async remove(account: string) {
    fs.rmSync(this.file(account), { force: true });
  }
}

// The desktop app's bridge (src/app/) installs a store that asks the app, which holds the OS
// keychain itself, under the same service and account names as KeyringStore.
let installed: KeyStore | null = null;
export function installKeyStore(store: KeyStore | null): void {
  installed = store;
}

export function keyStore(): KeyStore {
  if (installed) return installed;
  return process.env.ENVTROVE_KEYSTORE === "file" ? new FileStore() : new KeyringStore();
}

/** The keychain entry name for this machine's device keys, one per vault URL. */
export const keyAccount = (url: string) => `device@${new URL(url).host}`;
