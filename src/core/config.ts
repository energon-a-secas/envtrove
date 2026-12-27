import fs from "node:fs";
import path from "node:path";
import { parse, stringify } from "smol-toml";
import { configDir, expandPath } from "./paths.js";

export interface Root {
  name: string; // also the default workspace for repos under it
  path: string;
  workspace?: string;
}

export interface Config {
  url?: string; // the Convex deployment's HTTP actions URL, https://<name>.convex.site
  deviceId?: string;
  deviceName?: string;
  accountPub?: string; // the vault's account key, by its public half; see checkedAccountKey in session.ts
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
    accountPub: raw.accountPub,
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
  if (cfg.accountPub) clean.accountPub = cfg.accountPub;
  clean.root = cfg.root.map((r) => (r.workspace ? r : { name: r.name, path: r.path }));
  fs.writeFileSync(configFile(), "# envtrove machine config. No secrets here; keys live in the OS keychain.\n" + stringify(clean) + "\n");
}

export const rootPaths = (cfg: Config) => cfg.root.map((r) => ({ ...r, abs: expandPath(r.path), workspace: r.workspace ?? r.name }));
