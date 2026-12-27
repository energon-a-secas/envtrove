import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import type { Command } from "commander";
import { loadConfig, saveConfig } from "../core/config.js";
import * as c from "../core/crypto.js";
import { parseDotenv, serializeDotenv } from "../core/dotenv.js";
import { expandPath } from "../core/paths.js";
import { findRepoRoot, gitState, gitTracks, resolveLink, writeLink, LINK_FILE } from "../core/repo.js";
import { TOKEN_VAR } from "../core/ci.js";
import { Session, type Project } from "../core/session.js";
import { ago, ask, confirm, out, table } from "../core/ui.js";
import { fromToken } from "./ci.js";
import { scanAll } from "../scan/discover.js";
import { NAME_RE, SLUG_RE } from "../../convex/lib/protocol.js";

export interface RepoCtx {
  repo: string;
  workspace: string;
  projectName: string;
  env: string;
}

export function repoCtx(dir: string | undefined, envOpt: string | undefined): RepoCtx {
  const cfg = loadConfig();
  const repo = findRepoRoot(dir ? expandPath(dir) : process.cwd());
  if (!repo) throw new Error("not inside a git repository");
  const link = resolveLink(cfg, repo);
  const env = envOpt ?? link.env ?? cfg.defaultEnv;
  if (!SLUG_RE.test(env)) throw new Error(`invalid environment name: ${env}`);
  return { repo, workspace: link.workspace, projectName: link.project, env };
}

async function projectFor(s: Session, ctx: RepoCtx, create: boolean): Promise<Project> {
  if (create) return (await s.ensureProject(ctx.workspace, ctx.projectName)).project;
  const p = await s.findProject(ctx.workspace, ctx.projectName);
  if (!p) throw new Error(`no vault project ${ctx.workspace}/${ctx.projectName}; create it with \`envtrove push\` or \`envtrove set\``);
  return p;
}

/** One environment's values: with the CI token when there is one, else this repo's, as this machine. */
async function valuesHere(env: string | undefined): Promise<{ env: string; values: Map<string, string> }> {
  const token = await fromToken(env);
  if (token) return token;
  const s = await Session.open();
  const ctx = repoCtx(undefined, env);
  return { env: ctx.env, values: await s.values(await projectFor(s, ctx, false), ctx.env) };
}

/** Push: local .env into the vault. Shows names only, asks first. */
export async function push(s: Session, ctx: RepoCtx, opts: { file?: string; prune?: boolean; yes?: boolean }) {
  const file = path.join(ctx.repo, opts.file ?? ".env");
  if (!fs.existsSync(file)) throw new Error(`${path.relative(process.cwd(), file) || file} does not exist`);
  const local = parseDotenv(fs.readFileSync(file, "utf8"));
  for (const k of local.keys()) if (!NAME_RE.test(k)) throw new Error(`invalid variable name: ${k}`);
  const p = await projectFor(s, ctx, true);
  const current = await s.read(p, ctx.env);
  const changes = new Map<string, string | null>();
  const added: string[] = [], changed: string[] = [], removed: string[] = [];
  for (const [k, v] of local) {
    const cur = current.get(k);
    if (!cur || cur.value === null) added.push(k);
    else if (cur.value !== v) changed.push(k);
    else continue;
    changes.set(k, v);
  }
  if (opts.prune) for (const [k, slot] of current) if (slot.value !== null && !local.has(k)) (removed.push(k), changes.set(k, null));
  if (changes.size === 0) return { added, changed, removed, written: 0 };
  out(`${ctx.workspace}/${ctx.projectName} [${ctx.env}]`);
  if (added.length) out(`  add:     ${added.join(", ")}`);
  if (changed.length) out(`  change:  ${changed.join(", ")}`);
  if (removed.length) out(`  remove:  ${removed.join(", ")}`);
  if (!(await confirm("Upload these?", opts.yes))) return { added, changed, removed, written: 0 };
  const written = await s.write(p, ctx.env, changes, current);
  return { added, changed, removed, written };
}

/** Pull: vault into a git-ignored .env with owner-only permissions. Refuses a tracked or unignored target. */
export async function pull(s: Session, ctx: RepoCtx, opts: { out?: string; force?: boolean }) {
  return writeEnv(ctx, await s.values(await projectFor(s, ctx, false), ctx.env), opts);
}

/** The writing half of a pull, shared with one made with a CI token. */
export function writeEnv(ctx: RepoCtx, values: Map<string, string>, opts: { out?: string; force?: boolean }) {
  const rel = opts.out ?? ".env";
  const link = canonical(path.resolve(ctx.repo, rel));
  // A .env that is a link (to a shared file, say) is written through, as before. The link and the
  // file it points at are each asked about in the repo that holds them: git must track neither,
  // whatever --force says, and must ignore both unless forced. A file in no repo envtrove can find
  // counts as not ignored, since a bare dotfiles repo may still track it.
  const target = realTarget(link);
  const checks = (target === link ? [link] : [link, target]).map((file) => ({ st: fileState(file), what: file === link ? rel : `${rel} links to ${target}, which` }));
  for (const { st, what } of checks)
    if (st?.tracked) throw new Error(`${what} is tracked by git in ${st.root}; untrack it there first (git rm --cached ${st.trackedAs ?? st.rel})`);
  for (const { st, what } of checks) {
    if (opts.force || st?.ignored) continue;
    if (!st) throw new Error(`${what} is not git-ignored, being in no git repo; write it only if that is what you want (or pass --force)`);
    throw new Error(`${what} is not git-ignored in ${st.root}; add ${st.rel} to that repo's .gitignore (or pass --force)`);
  }
  const body = serializeDotenv(values, `written by envtrove pull from ${ctx.workspace}/${ctx.projectName} [${ctx.env}]\ndo not commit; edit with \`envtrove set\` or push changes back with \`envtrove push\``);
  writeOwnerOnly(target, body);
  return { file: target, count: values.size };
}

/** The file a path names, following links; a link to nowhere is refused rather than replaced. */
function realTarget(file: string): string {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return file; // does not exist yet
  }
  if (!st.isSymbolicLink()) return file;
  try {
    return fs.realpathSync.native(file);
  } catch {
    throw new Error(`${file} is a link to a file that does not exist; remove the link or create its target first`);
  }
}

/**
 * A path with its folder spelled as it is on disk: links in the folder resolved (macOS temp
 * folders sit behind /var -> /private/var) and, on case-insensitive disks, the stored case, so
 * paths compared with it agree. The last part is kept as given, since it may itself be a link.
 */
function canonical(file: string): string {
  try {
    return path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
  } catch {
    return file;
  }
}

/**
 * Whether git tracks and ignores `file`, asked in the repo that holds it; null when no repo does.
 * A repo nested in another (or in a home folder that is a repo) does not hide the file from the
 * outer one, so every enclosing repo is asked whether it tracks the file too.
 */
export function fileState(file: string): { tracked: boolean; ignored: boolean; trackedAs?: string; root: string; rel: string } | null {
  // `file` is canonical, so the repos found above it are too, and relative paths never climb out.
  const root = findRepoRoot(path.dirname(file));
  if (!root) return null;
  const relTo = (r: string) => path.relative(r, file).split(path.sep).join("/");
  const near = { ...gitState(root, relTo(root)), root, rel: relTo(root) };
  if (near.tracked) return near;
  for (let up = findRepoRoot(path.dirname(root)); up; up = findRepoRoot(path.dirname(up))) {
    const trackedAs = gitTracks(up, relTo(up));
    if (trackedAs !== undefined) return { ...near, tracked: true, trackedAs, root: up, rel: relTo(up) };
  }
  return near;
}

/**
 * Writes a file of values that only this user can read. The permissions are settled on a new
 * temporary file before any value is written, then it replaces the target in one step, so no
 * moment exists where the values sit in a file others can read (a process that had the old file
 * open keeps the old contents). On Windows the file gets an access list naming this user alone.
 */
export function writeOwnerOnly(target: string, body: string, createOnly = false): void {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.envtrove-${process.pid}-${Date.now()}.tmp`);
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      if (process.platform === "win32") restrictToUser(tmp);
      else {
        fs.fchmodSync(fd, 0o600);
        // macOS: a folder's inheritable access list still reaches a 0600 file; drop it.
        if (process.platform === "darwin") execFileSync("/bin/chmod", ["-N", tmp], { stdio: "ignore" });
      }
      fs.writeFileSync(fd, body); // loops until every byte is written, or throws
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (createOnly) {
      // Publish the complete file only if the name is still free.
      fs.linkSync(tmp, target);
      fs.unlinkSync(tmp);
    } else fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** Windows: drops inherited permissions and grants this user, by account id, full control only. */
function restrictToUser(file: string): void {
  const sys = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const run = (exe: string, args: string[]) => execFileSync(path.join(sys, exe), args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const sid = /"(S-1-[0-9-]+)"/.exec(run("whoami.exe", ["/user", "/fo", "csv", "/nh"]))?.[1];
  if (!sid) throw new Error("cannot find this Windows account's id to make the file private (whoami /user)");
  try {
    run("icacls.exe", [file, "/inheritance:r", "/grant:r", `*${sid}:F`]);
  } catch (e) {
    throw new Error(`cannot make ${path.basename(file)} private to this account (icacls): ${(e as Error).message.split("\n")[0]}`);
  }
}

export function register(program: Command) {
  const roots = program.command("roots").description("folders that hold your repos, one per GitHub account or group");
  roots
    .command("add <name> <path>")
    .option("--workspace <ws>", "vault workspace for repos under it (default: the root name)")
    .action((name, p, o) => {
      if (!SLUG_RE.test(name)) throw new Error("root names use letters, digits, dot, dash and underscore");
      const cfg = loadConfig();
      cfg.root = cfg.root.filter((r) => r.name !== name);
      cfg.root.push({ name, path: p, ...(o.workspace ? { workspace: o.workspace } : {}) });
      saveConfig(cfg);
      out(`Root ${name} -> ${expandPath(p)}`);
    });
  roots.command("list").action(() => {
    const cfg = loadConfig();
    out(table([["NAME", "PATH", "WORKSPACE"], ...cfg.root.map((r) => [r.name, r.path, r.workspace ?? r.name])]));
  });
  roots.command("remove <name>").action((name) => {
    const cfg = loadConfig();
    cfg.root = cfg.root.filter((r) => r.name !== name);
    saveConfig(cfg);
  });

  program
    .command("link")
    .description(`write ${LINK_FILE} so this repo maps to a named vault project (safe to commit)`)
    .option("--workspace <ws>")
    .option("--project <name>")
    .option("--env <env>", "default environment for this repo")
    .action((o) => {
      const ctx = repoCtx(undefined, o.env);
      const link = { workspace: o.workspace ?? ctx.workspace, project: o.project ?? ctx.projectName, ...(o.env ? { env: o.env } : {}) };
      if (!SLUG_RE.test(link.workspace) || !SLUG_RE.test(link.project)) throw new Error("invalid workspace or project name");
      writeLink(ctx.repo, link);
      out(`Linked ${ctx.repo} -> ${link.workspace}/${link.project}`);
    });

  program
    .command("push")
    .description("upload a local .env into the vault (asks first, shows names only)")
    .option("-e, --env <env>")
    .option("-f, --file <file>", "file to read", ".env")
    .option("--prune", "also delete vault variables missing from the file")
    .option("-y, --yes", "do not ask")
    .action(async (o) => {
      const r = await push(await Session.open(), repoCtx(undefined, o.env), o);
      out(r.written ? `Wrote ${r.written} variable(s).` : "Nothing to upload.");
    });

  program
    .command("pull [repo]")
    .description("write the vault's values into a git-ignored .env")
    .option("-e, --env <env>")
    .option("-o, --out <file>", "file to write", ".env")
    .option("--all", "every repo under your roots whose required variables are all in the vault")
    .option("--force", "write even if the file is not git-ignored")
    .action(async (repo, o) => {
      const token = await fromToken(o.env);
      if (token) {
        if (o.all) throw new Error(`${TOKEN_VAR} reads one project; --all needs an enrolled machine`);
        const dir = repo ? expandPath(repo) : process.cwd(); // may be in no repo; writeEnv then wants --force
        const r = writeEnv({ ...token, repo: findRepoRoot(dir) ?? dir }, token.values, o);
        return out(`Wrote ${r.count} variable(s) to ${r.file}`);
      }
      const s = await Session.open();
      if (!o.all) {
        const r = await pull(s, repoCtx(repo, o.env), o);
        return out(`Wrote ${r.count} variable(s) to ${r.file}`);
      }
      for (const rep of scanAll(s.cfg)) {
        const ctx = repoCtx(rep.path, o.env);
        const p = await s.findProject(ctx.workspace, ctx.projectName);
        if (!p) continue;
        const have = await s.values(p, ctx.env);
        const missing = rep.declared.filter((d) => d.required && !have.has(d.name)).map((d) => d.name);
        if (missing.length) {
          out(`skip  ${rep.root}/${rep.rel}: vault lacks ${missing.join(", ")}`);
          continue;
        }
        try {
          const r = await pull(s, ctx, o);
          out(`wrote ${rep.root}/${rep.rel}: ${r.count} variable(s)`);
        } catch (e) {
          out(`skip  ${rep.root}/${rep.rel}: ${(e as Error).message}`);
        }
      }
    });

  program
    .command("run")
    .description("run a command with the vault's variables in its environment, without writing a file")
    .option("-e, --env <env>")
    .argument("<command...>")
    .allowUnknownOption()
    .action(async (cmd: string[], o) => {
      const { values: vars } = await valuesHere(o.env);
      const env = { ...process.env };
      delete env[TOKEN_VAR]; // the command gets the values, not the means to read them again
      const child = spawn(cmd[0], cmd.slice(1), {
        stdio: "inherit",
        env: { ...env, ...Object.fromEntries(vars) },
        shell: process.platform === "win32",
      });
      const forward = (sig: NodeJS.Signals) => child.kill(sig);
      process.on("SIGINT", forward).on("SIGTERM", forward);
      child.on("exit", (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
    });

  program
    .command("set <name>")
    .description("set one variable; the value is read from a hidden prompt or stdin, never from argv")
    .option("-e, --env <env>")
    .action(async (name, o) => {
      if (!NAME_RE.test(name)) throw new Error(`invalid variable name: ${name}`);
      const s = await Session.open();
      const ctx = repoCtx(undefined, o.env);
      const value = await ask(`${name}: `, { hidden: true });
      const p = await projectFor(s, ctx, true);
      await s.write(p, ctx.env, new Map([[name, value]]));
      out(`Set ${name} in ${ctx.workspace}/${ctx.projectName} [${ctx.env}].`);
    });

  program
    .command("unset <name>")
    .option("-e, --env <env>")
    .action(async (name, o) => {
      const s = await Session.open();
      const ctx = repoCtx(undefined, o.env);
      await s.write(await projectFor(s, ctx, false), ctx.env, new Map([[name, null]]));
      out(`Deleted ${name} (history keeps the old versions).`);
    });

  program
    .command("get <name>")
    .description("print one value to stdout (for piping)")
    .option("-e, --env <env>")
    .action(async (name, o) => {
      const { env, values } = await valuesHere(o.env);
      const v = values.get(name);
      if (v === undefined) throw new Error(`${name} is not set in ${env}`);
      process.stdout.write(v);
    });

  program
    .command("ls")
    .description("list variable names in this repo's project")
    .option("-e, --env <env>")
    .action(async (o) => {
      const s = await Session.open();
      const ctx = repoCtx(undefined, o.env);
      const p = await projectFor(s, ctx, false);
      const slots = await s.read(p, ctx.env);
      const envs = await s.envs(p);
      out(`${ctx.workspace}/${ctx.projectName} [${ctx.env}]   environments: ${envs.join(", ") || "none"}`);
      out(table([["NAME", "VERSION", "UPDATED"], ...[...slots.values()].filter((x) => x.value !== null).sort((a, b) => a.name.localeCompare(b.name)).map((x) => [x.name, `v${x.version}`, ago(x.createdAt)])]));
    });

  program
    .command("history <name>")
    .description("versions of one variable (values are shown as fingerprints)")
    .option("-e, --env <env>")
    .action(async (name, o) => {
      const s = await Session.open();
      const ctx = repoCtx(undefined, o.env);
      const rows = await s.history(await projectFor(s, ctx, false), ctx.env, name);
      const fk = s.fingerprintKey;
      out(table([["VERSION", "WHEN", "FINGERPRINT"], ...rows.map((r) => [`v${r.version}`, ago(r.createdAt), r.value === null ? "(deleted)" : c.fingerprint(fk, r.value).slice(0, 12)])]));
    });

  program
    .command("restore <name>")
    .description("make an old version current again (as a new version)")
    .requiredOption("--version <n>", "version to restore", (x) => parseInt(x, 10))
    .option("-e, --env <env>")
    .action(async (name, o) => {
      const s = await Session.open();
      const ctx = repoCtx(undefined, o.env);
      const p = await projectFor(s, ctx, false);
      const old = (await s.history(p, ctx.env, name)).find((r) => r.version === o.version);
      if (!old || old.value === null) throw new Error(`no value at v${o.version}`);
      await s.write(p, ctx.env, new Map([[name, old.value]]));
      out(`Restored ${name} from v${o.version}.`);
    });
}
