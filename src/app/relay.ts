// A KeyStore that asks the desktop app for the device keys instead of opening the keychain
// itself. The app stores exactly the string KeyringStore would (JSON of the four keys) under
// the same service and account, so a machine enrolled by the CLI works in the app and back.
import type { DeviceKeys } from "../core/crypto.js";
import type { KeyStore } from "../core/keystore.js";
import type { KeysMessage, KeysReply } from "./protocol.js";

export type Ask = (msg: Omit<KeysMessage, "id" | "t">) => Promise<KeysReply>;

const FIELDS = ["signPub", "signSec", "boxPub", "boxSec"] as const;

export function parseKeys(secret: string): DeviceKeys {
  const raw = JSON.parse(secret);
  for (const f of FIELDS) if (typeof raw?.[f] !== "string" || raw[f] === "") throw new Error(`the keychain entry has no ${f}`);
  return { signPub: raw.signPub, signSec: raw.signSec, boxPub: raw.boxPub, boxSec: raw.boxSec };
}

export class RelayStore implements KeyStore {
  kind = "os-keychain (through the desktop app)";
  constructor(private ask: Ask) {}

  private async call(msg: Omit<KeysMessage, "id" | "t">): Promise<KeysReply> {
    const reply = await this.ask(msg);
    if (!reply.ok) throw new Error(`keychain: ${reply.error ?? "the app refused the request"}`);
    return reply;
  }

  async load(account: string): Promise<DeviceKeys | null> {
    const r = await this.call({ action: "load", account });
    return r.secret ? parseKeys(r.secret) : null;
  }

  async save(account: string, keys: DeviceKeys): Promise<void> {
    // Same JSON as KeyringStore.save, field order included.
    await this.call({ action: "save", account, secret: JSON.stringify(keys) });
  }

  async remove(account: string): Promise<void> {
    await this.call({ action: "remove", account });
  }
}
