// One inventory per machine, kept in the local cache and mirrored to the vault: the repo report
// from `status`/`scan` and the file index from `find`. Names, paths and keyed fingerprints only.
import fs from "node:fs";
import path from "node:path";
import { cacheDir } from "./paths.js";
import type { Session } from "./session.js";

export interface MachineInventory {
  version: 2;
  repos?: { scannedAt: number; items: any[] };
  files?: { scannedAt: number; items: any[] };
}

const file = () => path.join(cacheDir(), "inventory.json");

export function readInventory(): MachineInventory {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), "utf8"));
    return raw.version === 2 ? raw : { version: 2 };
  } catch {
    return { version: 2 };
  }
}

/** Updates one part locally (without fingerprints) and, when online, the vault copy (with them). */
export async function saveInventory(part: "repos" | "files", items: any[], s?: Session, itemsWithFingerprints?: any[]) {
  const local = readInventory();
  local[part] = { scannedAt: Date.now(), items };
  fs.mkdirSync(cacheDir(), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(local, null, 2));
  if (!s) return;
  const remote: MachineInventory = { ...local, [part]: { scannedAt: Date.now(), items: itemsWithFingerprints ?? items } };
  await s.api.post("/v1/inventory", { data: JSON.stringify(remote) });
}

/** Older machines uploaded the v1 shape ({ repos: [...] }); read both. */
export function parseRemote(data: string): MachineInventory {
  const raw = JSON.parse(data);
  if (raw.version === 2) return raw;
  return { version: 2, repos: { scannedAt: raw.scannedAt ?? 0, items: raw.repos ?? [] } };
}
