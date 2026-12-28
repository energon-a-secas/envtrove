// The only file in the UI that talks to the Rust side. Vault and file work goes through the
// `vault` command to the envtrove engine; values come back only from `revealValue`, and
// `copyValue` puts one on the clipboard without it ever reaching this page.
import type { LibraryView } from "../../src/app/library-types";
import { invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";

export class AppError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

let onKeyChanged = (_askedAt: number) => {};
/** `fn` runs when an operation finds that the vault's account key changed, with the time (performance.now) it was asked for. */
export const whenKeyChanged = (fn: (askedAt: number) => void) => void (onKeyChanged = fn);

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const askedAt = performance.now();
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    if (e && typeof e === "object" && "message" in e) {
      const err = e as { message: unknown; code?: unknown };
      if (err.code === "key-changed") onKeyChanged(askedAt);
      throw new AppError(String(err.message), typeof err.code === "string" ? err.code : undefined);
    }
    throw new AppError(String(e));
  }
}

const vault = <T>(op: string, args: Record<string, unknown> = {}) => call<T>("vault", { op, args });

/** "error" is the app's own: the state could not be checked for another reason (the keychain, say). */
export type Status = "none" | "no-keys" | "pending" | "active" | "revoked" | "unknown" | "key-changed" | "unreachable" | "error";
export interface State {
  status: Status;
  url?: string;
  deviceId?: string;
  deviceName?: string | null;
  code?: string;
  error?: string;
}
export interface Root { name: string; path: string; abs: string; workspace?: string; exists: boolean }
export interface EngineInfo {
  version: string;
  platform: string;
  configDir: string;
  cacheDir: string;
  url: string | null;
  deviceId: string | null;
  deviceName: string | null;
  defaultEnv: string;
  roots: Root[];
}
export interface Project { projectId: string; workspace: string; name: string }
export interface Variable { name: string; version: number; createdAt: number }
export interface Version { version: number; createdAt: number; deviceId: string; deleted: boolean; fingerprint: string | null }
export interface Link { repo: string | null; workspace?: string; project?: string; env?: string }
export interface IndexedFile { path: string; name: string; repo: string | null; template: boolean; tracked: boolean; ignored: boolean; names: string[]; mtime: number; env: string | null }
export interface FindResult { scope: string; starts: string[]; reported: boolean; files: IndexedFile[] }
export interface SearchResult { source: "local" | "all-machines"; indexedAt: number | null; rows: { name: string; file: string; machine?: string }[] }
export interface Finding { kind: string; severity: "error" | "warn" | "info"; message: string; files: string[] }
export interface TidyResult { scope: string; starts: string[]; reported: boolean; files: number; findings: Finding[] }
export interface Device { id: string; code: string; name: string; kind: string; reads: string | null; status: string; createdAt: number; lastSeenAt: number | null; current: boolean }
export interface MachineGaps { device: string; reportedAt: number; repos: number; envFiles: number; gaps: string[] }
export interface Settings { checkUpdates: boolean }
export interface AppInfo { version: string; os: string; arch: string; logsDir: string | null; updatesConfigured: boolean; settings: Settings }
export interface UpdateInfo { version: string; currentVersion: string; notes: string | null; date: string | null }
/** Where find and tidy look: chosen folders, the home folder, or (neither) the configured roots. */
export interface Scope { maxDepth?: number; paths?: string[]; home?: boolean; offline?: boolean }
export interface Slot { projectId: string; env: string; name: string }

export const api = {
  engine: () => vault<EngineInfo>("info"),
  state: () => vault<State>("state"),
  setup: (a: { url: string; bootstrapToken: string; name?: string; replace?: boolean }) => vault<{ deviceId: string; name: string; phrase: string }>("setup", { ...a }),
  enroll: (a: { url: string; name?: string; replace?: boolean }) => vault<{ deviceId: string; code: string }>("enroll", { ...a }),
  recover: (phrase: string) => vault<object>("recover", { phrase }),

  projects: () => vault<Project[]>("projects"),
  projectContents: (projectId: string) => vault<{ env: string; variables: number }[]>("projectContents", { projectId }),
  deleteProject: (projectId: string, confirm: string) => vault<{ label: string; removed: number }>("deleteProject", { projectId, confirm }),
  envs: (projectId: string) => vault<string[]>("envs", { projectId }),
  variables: (projectId: string, env: string) => vault<Variable[]>("variables", { projectId, env }),
  set: (a: { projectId?: string; workspace?: string; project?: string; env: string; name: string; value: string }) =>
    vault<{ projectId: string; version: number; createdProject: boolean }>("set", { ...a }),
  unset: (s: Slot) => vault<object>("unset", { ...s }),
  history: (s: Slot) => vault<Version[]>("history", { ...s }),
  restore: (s: Slot, version: number) => vault<object>("restore", { ...s, version }),
  revealValue: (slot: Slot) => call<string>("reveal_value", { slot }),
  copyValue: (slot: Slot) => call<number>("copy_value", { slot }),

  linkFor: (dir: string) => vault<Link>("linkFor", { dir }),
  pull: (a: { projectId: string; env: string; dir: string; file?: string; force?: boolean }) => vault<{ file: string; count: number; inRepo: boolean }>("pull", { ...a }),

  rootsAdd: (name: string, path: string) => vault<object>("rootsAdd", { name, path }),
  rootsRemove: (name: string) => vault<object>("rootsRemove", { name }),
  library: (args: Record<string, unknown>) => vault<LibraryView>("library", args),
  lastScan: () => vault<{ scannedAt: number; files: IndexedFile[] } | null>("lastScan"),
  importFile: (a: { path: string; mtime: number; names: string[]; workspace: string; project: string; env: string }) =>
    vault<{ projectId: string; imported: number; skipped: string[] }>("importFile", { ...a }),
  find: (scope: Scope) => vault<FindResult>("find", { ...scope }),
  search: (pattern: string, allMachines = false) => vault<SearchResult>("search", { pattern, allMachines }),
  tidy: (scope: Scope) => vault<TidyResult>("tidy", { ...scope }),

  devices: () => vault<Device[]>("devices"),
  approve: (code: string) => vault<{ name: string }>("approve", { code }),
  revoke: (id: string) => vault<{ name: string }>("revoke", { id }),
  machines: () => vault<MachineGaps[]>("machines"),

  pickFolder: (title?: string) => call<string | null>("pick_folder", { title }),
  appInfo: () => call<AppInfo>("app_info"),
  saveSettings: (settings: Settings) => call<void>("settings_save", { settings }),
  openLink: (which: "tour" | "docs" | "security" | "releases" | "issues" | "convex") => call<void>("open_link", { which }),
  openLogs: () => call<void>("open_logs"),
  checkForUpdates: () => call<UpdateInfo | null>("check_for_updates"),
  installUpdate: () => call<void>("install_update"),
  relaunch,
};
