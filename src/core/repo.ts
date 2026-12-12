import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import type { Config } from "./config.js";
import { rootPaths } from "./config.js";
import { isInside } from "./paths.js";

export const LINK_FILE = ".envtrove.json";

export interface RepoLink {
  workspace: string;
  project: string;
  env?: string;
  sync?: unknown[];
}

export function findRepoRoot(start = process.cwd()): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export function readLink(repo: string): RepoLink | null {
  const f = path.join(repo, LINK_FILE);
  if (!fs.existsSync(f)) return null;
  const raw = JSON.parse(fs.readFileSync(f, "utf8"));
  if (typeof raw.workspace !== "string" || typeof raw.project !== "string") throw new Error(`${f} needs "workspace" and "project"`);
  return raw;
}

export function writeLink(repo: string, link: RepoLink): void {
  fs.writeFileSync(path.join(repo, LINK_FILE), JSON.stringify(link, null, 2) + "\n");
}

/** The vault project a repo maps to: its .envtrove.json, else the root it sits under plus its folder name. */
export function resolveLink(cfg: Config, repo: string): RepoLink {
  const linked = readLink(repo);
  if (linked) return linked;
  const root = rootPaths(cfg).find((r) => isInside(r.abs, repo));
  return { workspace: root?.workspace ?? "default", project: sanitize(path.basename(repo)) };
}

const sanitize = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64) || "repo";

let gitPath: string | undefined;
/**
 * The git executable, or "" when there is none. Windows looks for a bare `git` in the working
 * directory before PATH, and git runs inside the repos envtrove scans, so a git.exe planted at the
 * top of one would run: on Windows, git is resolved from PATH's absolute folders only.
 */
export function gitBinary(): string {
  if (gitPath !== undefined) return gitPath;
  if (process.platform !== "win32") return (gitPath = "git");
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const clean = dir.trim().replace(/^"|"$/g, "");
    if (!clean || !path.isAbsolute(clean)) continue;
    const exe = path.join(clean, "git.exe");
    if (fs.existsSync(exe)) return (gitPath = exe);
  }
  return (gitPath = "");
}

/** Runs git and returns stdout, or null when git fails (not a repo, git missing). */
export function git(cwd: string, args: string[]): string | null {
  const bin = gitBinary();
  if (!bin) return null;
  try {
    return execFileSync(bin, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

export const isTracked = (repo: string, rel: string) => (git(repo, ["ls-files", "--error-unmatch", "--", rel]) ?? null) !== null;
export const isIgnored = (repo: string, rel: string) => git(repo, ["check-ignore", "-q", "--", rel]) !== null;

/**
 * Whether git tracks `rel` and whether it ignores it, for writing a file of values: unlike
 * isTracked and isIgnored, a git that cannot answer (missing, or refusing a repo it does not
 * trust) is an error, not a "no". On macOS and Windows the file system ignores case, so `.ENV`
 * is the tracked `.env`.
 */
export function gitState(repo: string, rel: string): { tracked: boolean; ignored: boolean } {
  const cannot = () => new Error(`git could not say whether ${rel} is tracked or ignored in ${repo}; check that git is installed and trusts this repo`);
  const bin = gitBinary();
  const run = (args: string[]) => (bin ? spawnSync(bin, args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) : null);
  // Exit 1 means "no" only from a git that works: the macOS /usr/bin/git stand-in exits 1 for
  // everything when the Command Line Tools are missing. So git first has to prove it runs here.
  const probe = run(["rev-parse", "--is-inside-work-tree"]);
  if (!probe || probe.error || probe.status !== 0 || probe.stdout.trim() !== "true") throw cannot();
  const ask = (args: string[]) => {
    const r = run(args);
    if (r && !r.error && (r.status === 0 || r.status === 1)) return r.status === 0;
    throw cannot();
  };
  const icase = process.platform === "darwin" || process.platform === "win32";
  return { tracked: ask(["ls-files", "--error-unmatch", "--", icase ? `:(icase)${rel}` : rel]), ignored: ask(["check-ignore", "-q", "--", rel]) };
}
