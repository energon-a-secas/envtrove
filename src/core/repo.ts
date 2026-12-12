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

let gitPath: { for: string | undefined; path: string } | undefined;
/**
 * The git executable, or "" when there is none. git runs inside the repos envtrove scans, so a
 * `git` planted at the top of one must never run: Windows looks in the working directory before
 * PATH, and elsewhere an empty or relative PATH entry means the working directory. So git is
 * resolved from PATH's absolute folders only.
 */
export function gitBinary(): string {
  const PATH = process.env.PATH;
  if (gitPath && gitPath.for === PATH) return gitPath.path;
  const name = process.platform === "win32" ? "git.exe" : "git";
  let found = "";
  for (const dir of (PATH ?? "").split(path.delimiter)) {
    const clean = dir.trim().replace(/^"|"$/g, "");
    if (!clean || !path.isAbsolute(clean)) continue;
    const exe = path.join(clean, name);
    try {
      if (!fs.statSync(exe).isFile()) continue;
      if (process.platform !== "win32") fs.accessSync(exe, fs.constants.X_OK);
      found = exe;
      break;
    } catch {
      /* not here */
    }
  }
  gitPath = { for: PATH, path: found };
  return found;
}

/**
 * Variables that tie git to one repo and its index (`git rev-parse --local-env-vars`; a hook gets
 * GIT_DIR, and GIT_INDEX_FILE under `commit -a`) or change how it reads a path. gitState asks
 * about files that may sit in another repo, so it drops them, keeping, as git itself does when it
 * moves to another repo, the command-scope config from `git -c` (safe.directory, say). git() keeps
 * them all: the pre-commit guard has to read the index the commit is being made from.
 */
const REPO_ENV = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|IMPLICIT_WORK_TREE|CONFIG|NAMESPACE|SHALLOW_FILE|GRAFT_FILE|REPLACE_REF_BASE|NO_REPLACE_OBJECTS|(LITERAL|GLOB|NOGLOB|ICASE)_PATHSPECS)$/i;
const gitEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([k]) => !REPO_ENV.test(k)));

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

/** A git runner for `repo` that has proved it can answer there, or an error saying it cannot. */
function gitIn(repo: string, about: string) {
  const cannot = () => new Error(`git could not say whether ${about} is tracked or ignored in ${repo}; check that git is installed and trusts this repo`);
  const bin = gitBinary();
  const run = (args: string[]) => {
    const r = bin ? spawnSync(bin, args, { cwd: repo, env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 512 * 1024 * 1024 }) : null;
    return r && !r.error ? r : null;
  };
  // Exit 1 means "no" only from a git that works: the macOS /usr/bin/git stand-in exits 1 for
  // everything when the Command Line Tools are missing. So git first has to prove it runs here.
  const probe = run(["rev-parse", "--is-inside-work-tree"]);
  if (!probe || probe.status !== 0 || probe.stdout.trim() !== "true") throw cannot();
  return { run, cannot };
}

/** git prints paths composed (NFC) on macOS while the disk may hold them decomposed; and case. */
const pathKey = (f: string) => f.normalize("NFC").toLowerCase();

/**
 * The path under which `repo` tracks `rel`, matched ignoring case: on a disk that ignores case
 * `.ENV` is the tracked `.env`, and on any other a false match only refuses. The whole index is
 * listed and compared here, since git's own case folding covers ASCII only. Throws when git
 * cannot answer.
 */
export function gitTracks(repo: string, rel: string): string | undefined {
  const { run, cannot } = gitIn(repo, rel);
  const ls = run(["ls-files", "-z"]);
  if (!ls || ls.status !== 0) throw cannot();
  return ls.stdout.split("\0").find((f) => f && pathKey(f) === pathKey(rel));
}

/**
 * Whether git tracks `rel` and whether it ignores it, for writing a file of values: unlike
 * isTracked and isIgnored, a git that cannot answer (missing, or refusing a repo it does not
 * trust) is an error, not a "no". `trackedAs` is the path as git has it, for the command that
 * untracks it.
 */
export function gitState(repo: string, rel: string): { tracked: boolean; ignored: boolean; trackedAs?: string } {
  const trackedAs = gitTracks(repo, rel);
  const { run, cannot } = gitIn(repo, rel);
  const ci = run(["check-ignore", "-q", "--", rel]);
  if (!ci || (ci.status !== 0 && ci.status !== 1)) throw cannot();
  return { tracked: trackedAs !== undefined, ignored: ci.status === 0, trackedAs };
}
