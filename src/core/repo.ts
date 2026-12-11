import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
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

/** Runs git and returns stdout, or null when git fails (not a repo, git missing). */
export function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

export const isTracked = (repo: string, rel: string) => (git(repo, ["ls-files", "--error-unmatch", "--", rel]) ?? null) !== null;
export const isIgnored = (repo: string, rel: string) => git(repo, ["check-ignore", "-q", "--", rel]) !== null;
