import fs from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import { rootPaths } from "../core/config.js";
import { parseDotenv } from "../core/dotenv.js";
import { isIgnored, isTracked, resolveLink } from "../core/repo.js";
import { scanCode, scanDeployConfig } from "./code.js";
import { parseExample, parseSchema, type Declared } from "./schema.js";

const MAX_DEPTH = 4;
const SKIP = new Set(["node_modules", ".git", "dist", "build", "vendor", ".venv", "venv", "target", "Library"]);
const EXAMPLES = [".env.example", ".env.sample", ".env.template", ".env.dist"];
const NOT_LOCAL = new Set([".env.schema", ...EXAMPLES]);

export interface LocalFile {
  file: string;
  tracked: boolean;
  ignored: boolean;
  names: string[];
}

export interface RepoReport {
  path: string;
  rel: string; // path relative to its root, the same on every machine
  root: string;
  workspace: string;
  project: string;
  declared: Declared[];
  declaredFrom: string | null;
  undeclared: string[];
  deployRefs: string[];
  localFiles: LocalFile[];
  /** Merged values from local files. In memory only; never serialised. */
  local: Map<string, string>;
  problems: string[];
}

export function findRepos(rootAbs: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (fs.existsSync(path.join(dir, ".git"))) {
      out.push(dir);
      return;
    }
    if (depth >= MAX_DEPTH) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith(".")) walk(path.join(dir, e.name), depth + 1);
  };
  walk(rootAbs, 0);
  return out.sort();
}

export function inspectRepo(cfg: Config, repo: string, rootName: string, rootAbs: string): RepoReport {
  const link = resolveLink(cfg, repo);
  const problems: string[] = [];
  const read = (f: string) => {
    try {
      return fs.readFileSync(path.join(repo, f), "utf8");
    } catch {
      return null;
    }
  };

  // 1. schema, 2. example files: the first one found is the contract; later ones only add names.
  let declared: Declared[] = [];
  let declaredFrom: string | null = null;
  const schema = read(".env.schema");
  if (schema !== null) {
    declared = parseSchema(schema);
    declaredFrom = ".env.schema";
  }
  for (const ex of EXAMPLES) {
    const text = read(ex);
    if (text === null) continue;
    const known = new Set(declared.map((d) => d.name));
    for (const d of parseExample(text, ex)) if (!known.has(d.name)) declared.push(declaredFrom ? { ...d, required: false } : d);
    declaredFrom ??= ex;
  }

  // 3. code, 4. deploy config.
  const declaredNames = new Set(declared.map((d) => d.name));
  const undeclared = [...scanCode(repo)].filter((n) => !declaredNames.has(n)).sort();
  const deployRefs = [...scanDeployConfig(repo)].sort();

  // Local files and their git status.
  const localFiles: LocalFile[] = [];
  const local = new Map<string, string>();
  for (const f of fs.readdirSync(repo).sort()) {
    if (!(f.startsWith(".env") || f === ".dev.vars") || NOT_LOCAL.has(f)) continue;
    if (!fs.statSync(path.join(repo, f)).isFile()) continue;
    const vars = parseDotenv(read(f) ?? "");
    const tracked = isTracked(repo, f);
    const ignored = isIgnored(repo, f);
    localFiles.push({ file: f, tracked, ignored, names: [...vars.keys()].sort() });
    if (tracked && [...vars.values()].some((v) => v !== "")) problems.push(`${f} is tracked by git and holds values`);
    else if (!ignored && !tracked) problems.push(`${f} is not git-ignored`);
    for (const [k, v] of vars) if (!local.has(k)) local.set(k, v);
  }

  return {
    path: repo,
    rel: path.relative(rootAbs, repo).split(path.sep).join("/"),
    root: rootName,
    workspace: link.workspace,
    project: link.project,
    declared,
    declaredFrom,
    undeclared,
    deployRefs,
    localFiles,
    local,
    problems,
  };
}

export function scanAll(cfg: Config, only?: string): RepoReport[] {
  const out: RepoReport[] = [];
  for (const r of rootPaths(cfg)) {
    if (!fs.existsSync(r.abs)) continue;
    for (const repo of findRepos(r.abs)) {
      const rep = inspectRepo(cfg, repo, r.name, r.abs);
      if (!only || rep.project === only || rep.rel === only || path.resolve(only) === repo) out.push(rep);
    }
  }
  return out;
}

/** What goes to the server and the local cache: names, file status and keyed fingerprints. Never values. */
export function toInventory(reports: RepoReport[], fp?: (v: string) => string) {
  return {
    version: 1,
    scannedAt: Date.now(),
    repos: reports.map((r) => ({
      root: r.root,
      rel: r.rel,
      workspace: r.workspace,
      project: r.project,
      declared: r.declared.map(({ name, required }) => ({ name, required })),
      undeclared: r.undeclared,
      localFiles: r.localFiles,
      fingerprints: fp ? Object.fromEntries([...r.local].map(([k, v]) => [k, fp(v)])) : {},
      problems: r.problems,
    })),
  };
}
export type Inventory = ReturnType<typeof toInventory>;
