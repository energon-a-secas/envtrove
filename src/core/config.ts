import fs from "node:fs";
import path from "node:path";
import { parse, stringify } from "smol-toml";
import { configDir, expandPath } from "./paths.js";
import { err } from "./ui.js";

export interface Root {
  name: string; // also the default workspace for repos under it
  path: string;
  workspace?: string;
}

export interface Config {
  url?: string; // the Convex deployment's HTTP actions URL, https://<name>.convex.site
  deviceId?: string;
  deviceName?: string;
  defaultEnv: string;
  root: Root[];
}

export const configFile = () => path.join(configDir(), "config.toml");

export function loadConfig(): Config {
  const file = configFile();
  if (!fs.existsSync(file)) return { defaultEnv: "dev", root: [] };
  const raw = parse(fs.readFileSync(file, "utf8")) as any;
  return {
    url: raw.url,
    deviceId: raw.deviceId,
    deviceName: raw.deviceName,
    defaultEnv: raw.defaultEnv ?? "dev",
    root: Array.isArray(raw.root) ? raw.root.map((r: any) => ({ name: String(r.name), path: String(r.path), workspace: r.workspace })) : [],
  };
}

export function saveConfig(cfg: Config): void {
  fs.mkdirSync(configDir(), { recursive: true });
  const clean: Record<string, unknown> = { defaultEnv: cfg.defaultEnv };
  if (cfg.url) clean.url = cfg.url;
  if (cfg.deviceId) clean.deviceId = cfg.deviceId;
  if (cfg.deviceName) clean.deviceName = cfg.deviceName;
  clean.root = cfg.root.map((r) => (r.workspace ? r : { name: r.name, path: r.path }));
  fs.writeFileSync(configFile(), "# envtrove machine config. No secrets here; keys live in the OS keychain.\n" + stringify(clean) + "\n");
}

// The account key each vault is known by, as its public half: what known_hosts is to SSH. See
// checkedAccountKey in session.ts. It has a file of its own so that opening a session never
// rewrites the config, and an older envtrove saving the config cannot drop it.
const knownFile = () => path.join(configDir(), "known-vaults.json");

function knownVaults(): Record<string, string> {
  if (!fs.existsSync(knownFile())) return {};
  try {
    return JSON.parse(fs.readFileSync(knownFile(), "utf8"));
  } catch (e) {
    throw new Error(`cannot read ${knownFile()} (${(e as Error).message}); it says which account key each vault had, so look at it before deleting it`);
  }
}

export const knownAccount = (url: string): string | undefined => knownVaults()[new URL(url).origin];

/** Not being able to save it (a read-only config folder) is a warning: the vault still opens. */
export function rememberAccount(url: string, accountPub: string): void {
  try {
    const known = knownVaults();
    if (known[new URL(url).origin] === accountPub) return;
    fs.mkdirSync(configDir(), { recursive: true });
    const tmp = `${knownFile()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...known, [new URL(url).origin]: accountPub }, null, 2) + "\n");
    fs.renameSync(tmp, knownFile()); // commands run side by side, so a reader sees the old file or the new one
  } catch (e) {
    err(`envtrove: could not remember this vault's account key, so a change to it would go unnoticed (${(e as Error).message})`);
  }
}

export const rootPaths = (cfg: Config) => cfg.root.map((r) => ({ ...r, abs: expandPath(r.path), workspace: r.workspace ?? r.name }));
