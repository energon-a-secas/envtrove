import os from "node:os";
import path from "node:path";
import type { Command } from "commander";
import { loadConfig, rootPaths, type Config } from "../core/config.js";
import * as c from "../core/crypto.js";
import { parseRemote, readInventory, saveInventory } from "../core/inventory.js";
import { expandPath, isInside } from "../core/paths.js";
import { resolveLink } from "../core/repo.js";
import { Session } from "../core/session.js";
import { ago, confirm, err, out, table } from "../core/ui.js";
import { analyse, envFromFile, hunt, indexOf, tildify, type FileIndex, type FoundFile, type Finding } from "../scan/hunt.js";
import { push } from "./secrets.js";
import { SLUG_RE } from "../../convex/lib/protocol.js";

/** Where to look: explicit paths, else --home, else the configured roots, else the current folder. */
export function startsFor(cfg: Config, paths: string[], home?: boolean): string[] {
  if (paths.length) return paths.map(expandPath);
  if (home) return [os.homedir()];
  const roots = rootPaths(cfg).map((r) => r.abs);
  return roots.length ? roots : [process.cwd()];
}

async function maybeSession(cfg: Config, offline?: boolean): Promise<Session | undefined> {
  if (offline || !cfg.url || !cfg.deviceId) return undefined;
  try {
    return await Session.open({ cfg });
  } catch (e) {
    err(`vault unavailable (${(e as Error).message}); continuing offline`);
    return undefined;
  }
}

export async function findFiles(cfg: Config, starts: string[], s?: Session) {
  const files = hunt(starts);
  const idx = indexOf(files);
  const withFp = s ? idx.map((f, i) => ({ ...f, fingerprints: Object.fromEntries([...files[i].values].map(([k, v]) => [k, c.fingerprint(s.fingerprintKey, v)])) })) : undefined;
  await saveInventory("files", idx, s, withFp);
  return files;
}

/** Glob (`*`, `?`) or /regex/, case-insensitive, matched against variable names. */
export function matcher(pattern: string): (name: string) => boolean {
  const m = /^\/(.+)\/([a-z]*)$/.exec(pattern);
  if (m) {
    const re = new RegExp(m[1], m[2].includes("i") ? m[2] : m[2] + "i");
    return (n) => re.test(n);
  }
  if (!/[*?]/.test(pattern)) return (n) => n.toLowerCase().includes(pattern.toLowerCase());
  const re = new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i");
  return (n) => re.test(n);
}

export function searchIndex(index: FileIndex, pattern: string) {
  const hit = matcher(pattern);
  const rows: { name: string; file: string; repo: string | null }[] = [];
  for (const f of index) for (const n of f.names) if (hit(n)) rows.push({ name: n, file: f.path, repo: f.repo });
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
}

/** Findings plus, with a vault, which repo files hold values the vault does not have. */
export async function tidy(cfg: Config, files: FoundFile[], s: Session | undefined, staleDays: number): Promise<Finding[]> {
  const fk = s ? s.fingerprintKey : c.generateKey(); // offline: a throwaway key, used only in memory
  const findings = analyse(files, { roots: rootPaths(cfg).map((r) => r.abs), staleDays, fp: (v) => c.fingerprint(fk, v), isInside });
  if (!s) return findings;
  for (const f of files) {
    if (f.template || !f.repo || f.values.size === 0) continue;
    const link = resolveLink(cfg, f.repo);
    const p = await s.findProject(link.workspace, link.project);
    const env = envFromFile(f.name);
    const vault = p ? await s.values(p, env) : new Map<string, string>();
    const missing = [...f.values.keys()].filter((k) => !vault.has(k));
    const differ = [...f.values].filter(([k, v]) => vault.has(k) && vault.get(k) !== v).map(([k]) => k);
    if (missing.length)
      findings.push({ kind: "not-backed-up", severity: "warn", message: `${f.display}: ${missing.length} variable(s) not in the vault (${link.workspace}/${link.project} [${env}]). \`envtrove import\` saves them.`, files: [f.display] });
    if (differ.length)
      findings.push({ kind: "drift", severity: "info", message: `${f.display}: ${differ.join(", ")} differ from the vault.`, files: [f.display] });
  }
  return findings;
}

export function register(program: Command) {
  program
    .command("find [paths...]")
    .description("find every .env-style file (default: your roots) and index their variable names")
    .option("--home", "search your whole home folder (skips caches, node_modules, Library, AppData)")
    .option("--offline", "do not report the index to the vault")
    .option("--json")
    .action(async (paths: string[], o) => {
      const cfg = loadConfig();
      const s = await maybeSession(cfg, o.offline);
      const files = await findFiles(cfg, startsFor(cfg, paths, o.home), s);
      if (o.json) return out(JSON.stringify(indexOf(files), null, 2));
      const label = (f: FoundFile) => (f.template ? "template" : !f.repo ? "no repo" : f.tracked ? "TRACKED" : f.ignored ? "ignored" : "NOT IGNORED");
      out(table([["FILE", "STATUS", "VARS", "ENV", "CHANGED"], ...files.map((f) => [f.display, label(f), String(f.names.length), f.template ? "" : envFromFile(f.name), ago(f.mtime)])]));
      const real = files.filter((f) => !f.template);
      out(`\n${real.length} env file(s), ${files.length - real.length} template(s), ${new Set(real.flatMap((f) => f.names)).size} distinct names. Next: \`envtrove tidy\` or \`envtrove search <name>\`.`);
    });

  program
    .command("search <pattern>")
    .description("which files define a variable (glob like *STRIPE* or /regex/). Names only, never values")
    .option("--fresh", "rescan instead of using the last `find`")
    .option("--all-machines", "search every enrolled machine's last index")
    .option("--home", "with --fresh, scan the home folder")
    .action(async (pattern: string, o) => {
      const cfg = loadConfig();
      if (o.allMachines) {
        const s = await Session.open({ cfg });
        const rows = await s.api.get<{ device: string; reportedAt: number; data: string }[]>("/v1/inventory");
        const t = [["MACHINE", "NAME", "FILE"]];
        for (const d of rows) for (const r of searchIndex((parseRemote(d.data).files?.items ?? []) as FileIndex, pattern)) t.push([d.device, r.name, r.file]);
        return out(t.length > 1 ? table(t) : "No matches.");
      }
      let index = readInventory().files?.items as FileIndex | undefined;
      if (!index || o.fresh) index = indexOf(await findFiles(cfg, startsFor(cfg, [], o.home), await maybeSession(cfg, true)));
      const rows = searchIndex(index, pattern);
      out(rows.length ? table([["NAME", "FILE"], ...rows.map((r) => [r.name, r.file])]) : "No matches.");
    });

  program
    .command("tidy [paths...]")
    .description("what to clean up: committed or unignored files, shared values, conflicts, strays, files not in the vault")
    .option("--home", "look through the whole home folder")
    .option("--stale-days <n>", "flag files unchanged for this long", "180")
    .option("--offline")
    .action(async (paths: string[], o) => {
      const cfg = loadConfig();
      const s = await maybeSession(cfg, o.offline);
      const files = await findFiles(cfg, startsFor(cfg, paths, o.home), s);
      const findings = await tidy(cfg, files, s, Number(o.staleDays) || 180);
      if (findings.length === 0) return out(`Nothing to tidy in ${files.length} file(s).`);
      const icon = { error: "ERROR", warn: "warn ", info: "info " };
      for (const f of findings) out(`${icon[f.severity]}  ${f.message}${f.kind === "shared-value" ? `\n       ${f.files.join("\n       ")}` : ""}`);
      if (findings.some((f) => f.severity === "error")) process.exitCode = 1;
    });

  program
    .command("import [paths...]")
    .description("save the .env files found in your repos into the vault, one project and environment each")
    .option("--home", "look through the whole home folder")
    .option("--project <workspace/name>", "also import files outside any repo into this project")
    .option("--dry-run", "show what would be imported")
    .option("-y, --yes", "do not ask per file")
    .action(async (paths: string[], o) => {
      const cfg = loadConfig();
      const s = o.dryRun ? undefined : await Session.open({ cfg });
      const files = hunt(startsFor(cfg, paths, o.home)).filter((f) => !f.template && f.values.size > 0);
      let orphanTarget: { workspace: string; project: string } | null = null;
      if (o.project) {
        const [workspace, project] = String(o.project).split("/");
        if (!SLUG_RE.test(workspace ?? "") || !SLUG_RE.test(project ?? "")) throw new Error("--project must look like workspace/name");
        orphanTarget = { workspace, project };
      }
      let written = 0;
      for (const f of files) {
        const target = f.repo ? resolveLink(cfg, f.repo) : orphanTarget && { ...orphanTarget };
        if (!target) {
          out(`skip   ${f.display} (outside any repo; pass --project workspace/name to import it)`);
          continue;
        }
        const env = envFromFile(f.name);
        const where = `${target.workspace}/${target.project} [${env}]`;
        if (o.dryRun || !s) {
          out(`would  ${f.display} -> ${where}: ${f.names.length} variable(s)`);
          continue;
        }
        const repo = f.repo ?? path.dirname(f.path);
        const r = await push(s, { repo, workspace: target.workspace, projectName: target.project, env }, { file: path.relative(repo, f.path), yes: o.yes });
        written += r.written;
      }
      if (!o.dryRun) out(`Imported ${written} variable(s). Run \`envtrove tidy\` to see what is left.`);
    });
}

export { tildify };
