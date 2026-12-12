// What the desktop app can ask for. Every operation is a thin wrapper over the same functions the
// CLI commands call, so the app and the CLI cannot drift apart. Results carry names, versions,
// paths and fingerprints; the only value that ever leaves is the one `reveal` was asked for.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Api, ApiError, type Fetch } from "../core/api.js";
import { configDir, cacheDir, expandPath } from "../core/paths.js";
import { loadConfig, rootPaths, saveConfig, type Config } from "../core/config.js";
import * as c from "../core/crypto.js";
import { readInventory, parseRemote } from "../core/inventory.js";
import { keyAccount, keyStore } from "../core/keystore.js";
import { findRepoRoot, resolveLink } from "../core/repo.js";
import { Session, type Project } from "../core/session.js";
import { deviceCode } from "../core/ui.js";
import { approve, enrollRequest, recoverSelf, revoke, setup } from "../commands/devices.js";
import { findFiles, tidy } from "../commands/files.js";
import { pull } from "../commands/secrets.js";
import { envFromFile, indexOf, type FileIndex } from "../scan/hunt.js";
import { searchIndex } from "../scan/search.js";
import { NAME_RE, SLUG_RE } from "../../convex/lib/protocol.js";
import { BridgeError, type ErrorCode, type Request } from "./protocol.js";

declare const __ENVTROVE_VERSION__: string | undefined;
export const VERSION = typeof __ENVTROVE_VERSION__ === "string" ? __ENVTROVE_VERSION__ : "dev";

export interface BridgeContext {
  /** Tests inject the in-process Convex backend; the app uses the real network. */
  fetch?: Fetch;
}

type Args = Record<string, unknown>;
type Op = (args: Args, ctx: BridgeContext) => Promise<unknown>;

// ---- argument checks: the app is trusted, but a bad request must fail loudly, not half-work ----

function str(args: Args, key: string, re?: RegExp): string {
  const v = args[key];
  if (typeof v !== "string" || v === "" || (re && !re.test(v))) throw new BridgeError("bad-request", `invalid ${key}`);
  return v;
}
const optStr = (args: Args, key: string, re?: RegExp) => (args[key] === undefined || args[key] === null || args[key] === "" ? undefined : str(args, key, re));
const bool = (args: Args, key: string) => args[key] === true;
function int(args: Args, key: string): number {
  const v = args[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new BridgeError("bad-request", `invalid ${key}`);
  return v;
}
function paths(args: Args): string[] {
  const v = args.paths ?? [];
  if (!Array.isArray(v) || v.some((p) => typeof p !== "string" || p === "")) throw new BridgeError("bad-request", "invalid paths");
  return v as string[];
}
/** An absolute (or ~) path to a folder that exists. A relative one would resolve against wherever the app started. */
function existingDir(p: string): string {
  if (!path.isAbsolute(p) && !/^~(?=$|[\\/])/.test(p)) throw new BridgeError("bad-request", "folders must be absolute paths");
  const abs = expandPath(p);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new BridgeError("bad-request", `${abs} is not a folder`);
  return abs;
}

/** The app is not a shell: a relative path or no path would mean "wherever the app started", often `/`. */
function scope(cfg: Config, args: Args): { starts: string[]; label: string } {
  const given = paths(args);
  if (given.length) return { starts: given.map(existingDir), label: "chosen folders" };
  if (bool(args, "home")) return { starts: [os.homedir()], label: "home folder" };
  const roots = rootPaths(cfg).map((r) => r.abs);
  if (roots.length) return { starts: roots, label: "roots" };
  throw new BridgeError("bad-request", "choose a folder, your home folder, or add a root first");
}

// ---- sessions ----

async function open(ctx: BridgeContext): Promise<Session> {
  const cfg = loadConfig();
  if (!cfg.url || !cfg.deviceId) throw new BridgeError("not-set-up", "this machine is not connected to a vault yet");
  try {
    return await Session.open({ cfg, fetch: ctx.fetch });
  } catch (e) {
    if (e instanceof ApiError && e.status === 0) throw new BridgeError("unreachable", e.message);
    if (/is pending|not approved/.test((e as Error).message)) throw new BridgeError("not-approved", "this machine is waiting for approval");
    throw e;
  }
}

/** Find and tidy report to the vault when the machine is enrolled, like the CLI; offline otherwise. */
async function maybeOpen(ctx: BridgeContext, offline: boolean): Promise<Session | undefined> {
  const cfg = loadConfig();
  if (offline || !cfg.url || !cfg.deviceId) return undefined;
  try {
    return await Session.open({ cfg, fetch: ctx.fetch });
  } catch {
    return undefined;
  }
}

async function projectById(s: Session, projectId: string): Promise<Project> {
  const p = (await s.projects()).find((x) => x.projectId === projectId);
  if (!p) throw new BridgeError("bad-request", "no such project in the vault");
  return p;
}

const INTEGRATIONS = (p: Project) => p.workspace === "envtrove" && p.name === "integrations";

type DeviceRow = { id: string; name: string; kind?: string; status: string; signPub: string; createdAt: number; lastSeenAt: number | null };

// ---- operations ----

export const ops: Record<string, Op> = {
  async info() {
    const cfg = loadConfig();
    return {
      version: VERSION,
      platform: process.platform,
      configDir: configDir(),
      cacheDir: cacheDir(),
      url: cfg.url ?? null,
      deviceId: cfg.deviceId ?? null,
      deviceName: cfg.deviceName ?? null,
      defaultEnv: cfg.defaultEnv,
      roots: rootPaths(cfg).map((r) => ({ name: r.name, path: r.path, abs: r.abs, workspace: r.workspace, exists: fs.existsSync(r.abs) })),
    };
  },

  /** Where this machine stands with its vault. Never throws for "not set up" or "offline". */
  async state(_args, ctx) {
    await c.ready();
    const cfg = loadConfig();
    if (!cfg.url || !cfg.deviceId) return { status: "none" };
    const base = { url: cfg.url, deviceId: cfg.deviceId, deviceName: cfg.deviceName ?? null };
    const keys = await keyStore().load(keyAccount(cfg.url));
    if (!keys) return { ...base, status: "no-keys" };
    const code = deviceCode(keys.signPub);
    try {
      const me = await new Api(cfg.url, { deviceId: cfg.deviceId, signSec: keys.signSec }, ctx.fetch).get<{ status: string }>("/v1/me");
      return { ...base, code, status: me.status };
    } catch (e) {
      if (e instanceof ApiError && e.status === 403 && /revoked/.test(e.message)) return { ...base, code, status: "revoked" };
      if (e instanceof ApiError && e.status === 401 && /unknown device/.test(e.message)) return { ...base, code, status: "unknown" };
      if (e instanceof ApiError && e.status !== 0) throw e;
      return { ...base, code, status: "unreachable", error: (e as Error).message };
    }
  },

  async setup(args, ctx) {
    refuseIfEnrolled(args);
    const r = await setup({ url: str(args, "url"), name: optStr(args, "name", SLUG_RE), bootstrapToken: str(args, "bootstrapToken"), fetch: ctx.fetch });
    // The phrase is shown once by the app and kept nowhere.
    return { deviceId: r.deviceId, name: r.name, phrase: r.phrase };
  },

  async enroll(args, ctx) {
    refuseIfEnrolled(args);
    const r = await enrollRequest({ url: str(args, "url"), name: optStr(args, "name", SLUG_RE), fetch: ctx.fetch });
    return { deviceId: r.deviceId, code: r.code };
  },

  async recover(args, ctx) {
    await recoverSelf(str(args, "phrase"), { fetch: ctx.fetch });
    return {};
  },

  async projects(_args, ctx) {
    const s = await open(ctx);
    return (await s.projects(true))
      .filter((p) => !INTEGRATIONS(p))
      .map(({ projectId, workspace, name }) => ({ projectId, workspace, name }))
      .sort((a, b) => `${a.workspace}/${a.name}`.localeCompare(`${b.workspace}/${b.name}`));
  },

  async envs(args, ctx) {
    const s = await open(ctx);
    return s.envs(await projectById(s, str(args, "projectId")));
  },

  /** Names, versions and dates. Values are decrypted (which checks them) and dropped. */
  async variables(args, ctx) {
    const s = await open(ctx);
    const p = await projectById(s, str(args, "projectId"));
    const slots = await s.read(p, str(args, "env", SLUG_RE));
    return [...slots.values()]
      .filter((x) => x.value !== null)
      .map(({ name, version, createdAt }) => ({ name, version, createdAt }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },

  /** The one operation that returns a value, asked for by an explicit Reveal or Copy. */
  async reveal(args, ctx) {
    const s = await open(ctx);
    const p = await projectById(s, str(args, "projectId"));
    const name = str(args, "name", NAME_RE);
    const value = (await s.values(p, str(args, "env", SLUG_RE))).get(name);
    if (value === undefined) throw new BridgeError("bad-request", `${name} is not set`);
    return { value };
  },

  async set(args, ctx) {
    const s = await open(ctx);
    const env = str(args, "env", SLUG_RE);
    const name = str(args, "name", NAME_RE);
    if (typeof args.value !== "string") throw new BridgeError("bad-request", "invalid value");
    const projectId = optStr(args, "projectId");
    const { project, created } = projectId
      ? { project: await projectById(s, projectId), created: false }
      : await s.ensureProject(str(args, "workspace", SLUG_RE), str(args, "project", SLUG_RE));
    const current = await s.read(project, env);
    await s.write(project, env, new Map([[name, args.value]]), current);
    return { projectId: project.projectId, version: (current.get(name)?.version ?? 0) + 1, createdProject: created };
  },

  async unset(args, ctx) {
    const s = await open(ctx);
    const p = await projectById(s, str(args, "projectId"));
    await s.write(p, str(args, "env", SLUG_RE), new Map([[str(args, "name", NAME_RE), null]]));
    return {};
  },

  /** Versions as fingerprints, the same 12 characters `envtrove history` prints. */
  async history(args, ctx) {
    const s = await open(ctx);
    const p = await projectById(s, str(args, "projectId"));
    const rows = await s.history(p, str(args, "env", SLUG_RE), str(args, "name", NAME_RE));
    const fk = s.fingerprintKey;
    return rows.map((r) => ({
      version: r.version,
      createdAt: r.createdAt,
      deviceId: r.deviceId,
      deleted: r.value === null,
      fingerprint: r.value === null ? null : c.fingerprint(fk, r.value).slice(0, 12),
    }));
  },

  async restore(args, ctx) {
    const s = await open(ctx);
    const p = await projectById(s, str(args, "projectId"));
    const env = str(args, "env", SLUG_RE);
    const name = str(args, "name", NAME_RE);
    const version = int(args, "version");
    const old = (await s.history(p, env, name)).find((r) => r.version === version);
    if (!old || old.value === null) throw new BridgeError("bad-request", `no value at v${version}`);
    await s.write(p, env, new Map([[name, old.value]]));
    return {};
  },

  /** Which project and environment a folder maps to, to preselect them before a pull. */
  async linkFor(args) {
    const dir = existingDir(str(args, "dir"));
    const repo = findRepoRoot(dir);
    if (!repo) return { repo: null };
    const cfg = loadConfig();
    const link = resolveLink(cfg, repo);
    return { repo, workspace: link.workspace, project: link.project, env: link.env ?? cfg.defaultEnv };
  },

  /** `envtrove pull` into a chosen folder: owner-only file, refused when tracked, and when not git-ignored unless forced. */
  async pull(args, ctx) {
    const s = await open(ctx);
    const p = await projectById(s, str(args, "projectId"));
    const dir = existingDir(str(args, "dir"));
    const file = optStr(args, "file", /^\.?[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/) ?? ".env";
    const repoRoot = findRepoRoot(dir);
    const repo = repoRoot ?? dir;
    const rel = path.relative(repo, path.join(dir, file)).split(path.sep).join("/");
    const r = await pull(s, { repo, workspace: p.workspace, projectName: p.name, env: str(args, "env", SLUG_RE) }, { out: rel, force: bool(args, "force") });
    return { file: r.file, count: r.count, inRepo: repoRoot !== null };
  },

  async rootsAdd(args) {
    const name = str(args, "name", SLUG_RE);
    const dir = existingDir(str(args, "path"));
    const cfg = loadConfig();
    cfg.root = cfg.root.filter((r) => r.name !== name);
    cfg.root.push({ name, path: dir });
    saveConfig(cfg);
    return {};
  },

  async rootsRemove(args) {
    const name = str(args, "name", SLUG_RE);
    const cfg = loadConfig();
    cfg.root = cfg.root.filter((r) => r.name !== name);
    saveConfig(cfg);
    return {};
  },

  /** `envtrove find`: names only. Reports the index to the vault when enrolled, unless offline. */
  async find(args, ctx) {
    const cfg = loadConfig();
    const { starts, label } = scope(cfg, args);
    const s = await maybeOpen(ctx, bool(args, "offline"));
    const files = await findFiles(cfg, starts, s);
    return {
      scope: label,
      starts,
      reported: !!s,
      files: indexOf(files).map((f) => ({ ...f, env: f.template ? null : envFromFile(f.name) })),
    };
  },

  /** `envtrove search`: the last find on this machine, or every machine's last report. */
  async search(args, ctx) {
    const pattern = str(args, "pattern");
    if (bool(args, "allMachines")) {
      const s = await open(ctx);
      const rows = await s.api.get<{ device: string; reportedAt: number; data: string }[]>("/v1/inventory");
      const hits = rows.flatMap((d) => searchIndex((parseRemote(d.data).files?.items ?? []) as FileIndex, pattern).map((r) => ({ machine: d.device, ...r })));
      return { source: "all-machines", indexedAt: null, rows: hits };
    }
    const files = readInventory().files;
    if (!files) return { source: "local", indexedAt: null, rows: [] };
    return { source: "local", indexedAt: files.scannedAt, rows: searchIndex(files.items as FileIndex, pattern) };
  },

  async tidy(args, ctx) {
    const cfg = loadConfig();
    const { starts, label } = scope(cfg, args);
    const s = await maybeOpen(ctx, bool(args, "offline"));
    const files = await findFiles(cfg, starts, s);
    const staleDays = typeof args.staleDays === "number" && args.staleDays > 0 ? args.staleDays : 180;
    return { scope: label, starts, reported: !!s, files: files.length, findings: await tidy(cfg, files, s, staleDays) };
  },

  async devices(_args, ctx) {
    const s = await open(ctx);
    const rows = await s.api.get<DeviceRow[]>("/v1/devices");
    return rows.map((d) => ({
      id: d.id,
      code: deviceCode(d.signPub),
      name: d.name,
      kind: d.kind ?? "cli",
      status: d.status,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
      current: d.id === s.cfg.deviceId,
    }));
  },

  async approve(args, ctx) {
    const d = await approve(await open(ctx), str(args, "code"));
    return { name: d.name };
  },

  async revoke(args, ctx) {
    const s = await open(ctx);
    const id = str(args, "id");
    if (id === s.cfg.deviceId) throw new BridgeError("bad-request", "revoke this machine from another one");
    const d = await revoke(s, id);
    return { name: d.name };
  },

  /** Gaps on every enrolled machine, from each one's last report (`envtrove machines`). */
  async machines(_args, ctx) {
    const s = await open(ctx);
    const rows = await s.api.get<{ device: string; reportedAt: number; data: string }[]>("/v1/inventory");
    return rows.map((d) => {
      const inv = parseRemote(d.data);
      const repos = inv.repos?.items ?? [];
      const gaps: string[] = [];
      for (const r of repos) {
        const have = new Set<string>(r.localFiles.flatMap((f: { names: string[] }) => f.names));
        const missing = r.declared.filter((x: { required: boolean; name: string }) => x.required && !have.has(x.name)).map((x: { name: string }) => x.name);
        const problems = [missing.length ? `no local ${missing.join(", ")}` : "", ...r.problems].filter(Boolean);
        if (problems.length) gaps.push(`${r.root}/${r.rel}: ${problems.join("; ")}`);
      }
      return { device: d.device, reportedAt: d.reportedAt, repos: repos.length, envFiles: inv.files?.items.length ?? 0, gaps };
    });
  },
};

/** Setting up or enrolling again would replace this machine's identity; the app asks for that explicitly. */
function refuseIfEnrolled(args: Args) {
  const cfg = loadConfig();
  if (cfg.url && cfg.deviceId && !bool(args, "replace"))
    throw new BridgeError("bad-request", `this machine is already set up for ${cfg.url}; pass replace to start over`);
}

/** Known failures become codes the app can act on; the message is kept as the CLI words it. */
function classify(e: unknown): { error: string; code?: ErrorCode } {
  if (e instanceof BridgeError) return { error: e.message, code: e.code };
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof ApiError) return { error: `vault: ${msg}`, code: e.status === 0 ? "unreachable" : "vault-error" };
  if (/is not git-ignored/.test(msg)) return { error: msg, code: "not-ignored" };
  if (/is tracked by git/.test(msg)) return { error: msg, code: "tracked" };
  if (/not set up yet|run `envtrove setup`/.test(msg)) return { error: msg, code: "not-set-up" };
  return { error: msg };
}

export async function handle(req: Request, ctx: BridgeContext = {}): Promise<{ ok: true; data: unknown } | { ok: false; error: string; code?: ErrorCode }> {
  const op = Object.prototype.hasOwnProperty.call(ops, req.op) ? ops[req.op] : undefined;
  if (!op) return { ok: false, error: `unknown operation ${String(req.op)}`, code: "bad-request" };
  try {
    await c.ready();
    return { ok: true, data: await op(req.args ?? {}, ctx) };
  } catch (e) {
    return { ok: false, ...classify(e) };
  }
}
