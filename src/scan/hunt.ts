// Finds every .env-style file under the given folders, whether or not it sits in a repo you
// configured, and builds a names-only index of them. Values are read into memory to compare
// files with each other and with the vault, and never written anywhere.
import { isTemplate } from "./templates.js";
export { isTemplate };
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDotenv } from "../core/dotenv.js";
import { findRepoRoot, isIgnored, isTracked } from "../core/repo.js";

const SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", "target", "vendor", ".venv", "venv", "__pycache__",
  ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", ".npm", ".pnpm-store", ".yarn", ".cargo", ".rustup", ".gradle",
  ".m2", ".docker", ".Trash", "Library", "AppData", "Applications", "Pictures", "Music", "Movies", "Videos", ".local",
  ".vscode-server", ".cursor-server", "go", "snap",
]);

/** True for file names that hold environment variables. */
export function isEnvFile(name: string): boolean {
  return /^\.env(\..+)?$/i.test(name) || /\.env$/i.test(name) || /^\.dev\.vars(\..+)?$/i.test(name) || name === ".envrc" || name === ".flaskenv";
}

/** Which vault environment a file most likely belongs to, from its name. */
export function envFromFile(name: string): string {
  if (name === ".envrc" || name === ".flaskenv") return "dev";
  const n = name.toLowerCase().replace(/^\.dev\.vars\.?/, "").replace(/^\.env\.?/, "").replace(/\.local$/, "").replace(/\.env$/, "");
  if (/^(prod|production|live)$/.test(n)) return "prod";
  if (/^(stag|staging|preprod|uat)$/.test(n)) return "staging";
  if (/^(test|testing|ci)$/.test(n)) return "test";
  if (n === "" || /^(dev|development|local)$/.test(n) || name === ".dev.vars") return "dev";
  return n.replace(/[^a-z0-9_.-]/g, "-").slice(0, 32) || "dev";
}

export interface FoundFile {
  path: string; // absolute
  display: string; // ~-relative, the same shape on every OS
  name: string;
  repo: string | null;
  template: boolean;
  tracked: boolean;
  ignored: boolean;
  names: string[];
  mtime: number;
  size: number;
  /** In memory only. */
  values: Map<string, string>;
}

export const tildify = (p: string) => {
  const home = os.homedir();
  const rel = path.relative(home, p);
  return rel.startsWith("..") || path.isAbsolute(rel) ? p.split(path.sep).join("/") : "~/" + rel.split(path.sep).join("/");
};

export function hunt(starts: string[], opts: { maxDepth?: number; maxFiles?: number } = {}): FoundFile[] {
  const maxDepth = opts.maxDepth ?? 8;
  const maxFiles = opts.maxFiles ?? 5000;
  const out: FoundFile[] = [];
  const seen = new Set<string>();
  const repoCache = new Map<string, string | null>();
  const repoOf = (dir: string) => {
    if (!repoCache.has(dir)) repoCache.set(dir, findRepoRoot(dir));
    return repoCache.get(dir)!;
  };
  const walk = (dir: string, depth: number) => {
    if (out.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.has(e.name)) walk(p, depth + 1);
      } else if (e.isFile() && isEnvFile(e.name) && !seen.has(p)) {
        seen.add(p);
        let st: fs.Stats;
        let text: string;
        try {
          st = fs.statSync(p);
          if (st.size > 512 * 1024) continue;
          text = fs.readFileSync(p, "utf8");
        } catch {
          continue;
        }
        const values = parseDotenv(text);
        const repo = repoOf(dir);
        const rel = repo ? path.relative(repo, p).split(path.sep).join("/") : "";
        out.push({
          path: p,
          display: tildify(p),
          name: e.name,
          repo,
          template: isTemplate(e.name),
          tracked: repo ? isTracked(repo, rel) : false,
          ignored: repo ? isIgnored(repo, rel) : false,
          names: [...values.keys()].sort(),
          mtime: st.mtimeMs,
          size: st.size,
          values,
        });
      }
    }
  };
  for (const s of starts) if (fs.existsSync(s)) walk(path.resolve(s), 0);
  return out.sort((a, b) => a.display.localeCompare(b.display));
}

export interface Finding {
  kind: "tracked" | "not-ignored" | "orphan" | "shared-value" | "conflict" | "stale" | "outside-roots" | "empty" | "not-backed-up" | "drift";
  severity: "error" | "warn" | "info";
  message: string;
  files: string[];
}

/**
 * What a person would want to clean up. `fp` turns a value into an opaque key so equal values
 * can be grouped; pass a keyed fingerprint so nothing guessable is kept even in memory dumps.
 */
export function analyse(files: FoundFile[], opts: { roots?: string[]; staleDays?: number; fp: (v: string) => string; isInside: (root: string, p: string) => boolean }): Finding[] {
  const out: Finding[] = [];
  const staleMs = (opts.staleDays ?? 180) * 86400_000;
  const real = files.filter((f) => !f.template);
  for (const f of real) {
    const hasValues = [...f.values.values()].some((v) => v !== "");
    if (f.tracked && hasValues) out.push({ kind: "tracked", severity: "error", message: `${f.display} is committed to git with values. Untrack it and rotate them.`, files: [f.display] });
    else if (f.repo && !f.tracked && !f.ignored) out.push({ kind: "not-ignored", severity: "warn", message: `${f.display} is not git-ignored, so one \`git add .\` commits it.`, files: [f.display] });
    if (!f.repo) out.push({ kind: "orphan", severity: "info", message: `${f.display} is outside any git repo. Import it into the vault or delete it.`, files: [f.display] });
    if (f.repo && opts.roots && opts.roots.length && !opts.roots.some((r) => opts.isInside(r, f.repo!)))
      out.push({ kind: "outside-roots", severity: "info", message: `${tildify(f.repo)} is not under a configured root, so status and pull skip it.`, files: [f.display] });
    if (Date.now() - f.mtime > staleMs) out.push({ kind: "stale", severity: "info", message: `${f.display} has not changed in ${Math.round((Date.now() - f.mtime) / 86400_000)} days.`, files: [f.display] });
    if (!hasValues && f.names.length === 0) out.push({ kind: "empty", severity: "info", message: `${f.display} is empty.`, files: [f.display] });
  }

  // The same secret value stored under several files or names: rotate them together, or dedupe.
  const byValue = new Map<string, { file: string; name: string }[]>();
  for (const f of real)
    for (const [name, v] of f.values) {
      if (v.length < 12) continue; // ports, flags and short words repeat everywhere
      const k = opts.fp(v);
      byValue.set(k, [...(byValue.get(k) ?? []), { file: f.display, name }]);
    }
  for (const places of byValue.values()) {
    const fileSet = new Set(places.map((p) => p.file));
    if (fileSet.size < 2) continue;
    out.push({
      kind: "shared-value",
      severity: "warn",
      message: `One value appears in ${fileSet.size} files (${[...new Set(places.map((p) => p.name))].join(", ")}). Rotating it means updating all of them.`,
      files: [...fileSet],
    });
  }

  // Inside one repo, the same name with different values in two files of the same environment.
  const byRepoEnv = new Map<string, FoundFile[]>();
  for (const f of real) if (f.repo) byRepoEnv.set(`${f.repo}|${envFromFile(f.name)}`, [...(byRepoEnv.get(`${f.repo}|${envFromFile(f.name)}`) ?? []), f]);
  for (const group of byRepoEnv.values()) {
    if (group.length < 2) continue;
    const names = new Set(group.flatMap((g) => g.names));
    for (const n of names) {
      const vals = group.filter((g) => g.values.has(n));
      if (vals.length > 1 && new Set(vals.map((g) => g.values.get(n))).size > 1)
        out.push({ kind: "conflict", severity: "warn", message: `${n} differs between ${vals.map((v) => v.name).join(" and ")} in ${tildify(group[0].repo!)}.`, files: vals.map((v) => v.display) });
    }
  }
  const order = { error: 0, warn: 1, info: 2 };
  return out.sort((a, b) => order[a.severity] - order[b.severity] || a.message.localeCompare(b.message));
}

/** Names-only form, for the cache and the vault inventory. */
export const indexOf = (files: FoundFile[]) =>
  files.map(({ display, name, repo, template, tracked, ignored, names, mtime }) => ({ path: display, name, repo: repo ? tildify(repo) : null, template, tracked, ignored, names, mtime }));
export type FileIndex = ReturnType<typeof indexOf>;
