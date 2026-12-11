import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { Command } from "commander";
import { loadConfig, rootPaths, type Config } from "../core/config.js";
import * as c from "../core/crypto.js";
import { cacheDir } from "../core/paths.js";
import { findRepoRoot, git, resolveLink } from "../core/repo.js";
import { Session } from "../core/session.js";
import { ago, err, out, table } from "../core/ui.js";
import { scanAll, toInventory, type RepoReport } from "../scan/discover.js";
import { parseRemote, saveInventory } from "../core/inventory.js";

export interface RepoStatus {
  report: RepoReport;
  env: string;
  inVault: boolean | null; // null = offline or no project
  required: string[];
  vault: Set<string> | null;
  missing: string[]; // required, and neither in the vault nor local
  notLocal: string[]; // required, in the vault, not in a local file (pull fixes)
  notInVault: string[]; // required, local only (push fixes)
  drift: string[]; // local value differs from the vault's
  ok: boolean;
}

/** Scans every root, compares with the vault, and (when online) reports names-only inventory. */
export async function computeStatus(opts: { offline?: boolean; env?: string; only?: string; cfg?: Config; session?: Session }): Promise<{ rows: RepoStatus[]; session?: Session }> {
  const cfg = opts.cfg ?? loadConfig();
  if (cfg.root.length === 0) throw new Error("no roots configured: `envtrove roots add <name> <path>`");
  const reports = scanAll(cfg, opts.only);
  let s = opts.session;
  if (!opts.offline && !s) s = await Session.open({ cfg });
  const rows: RepoStatus[] = [];
  for (const r of reports) {
    const link = resolveLink(cfg, r.path);
    const env = opts.env ?? link.env ?? cfg.defaultEnv;
    const required = r.declared.filter((d) => d.required).map((d) => d.name);
    let vaultVals: Map<string, string> | null = null;
    if (s) {
      const p = await s.findProject(r.workspace, r.project);
      vaultVals = p ? await s.values(p, env) : new Map();
    }
    const vault = vaultVals ? new Set(vaultVals.keys()) : null;
    const local = new Set(r.local.keys());
    const missing = required.filter((n) => !local.has(n) && !(vault?.has(n) ?? false));
    const notLocal = vault ? required.filter((n) => vault.has(n) && !local.has(n)) : [];
    const notInVault = vault ? required.filter((n) => local.has(n) && !vault.has(n)) : [];
    const drift = vaultVals ? [...r.local].filter(([k, v]) => vaultVals!.has(k) && vaultVals!.get(k) !== v).map(([k]) => k) : [];
    rows.push({ report: r, env, inVault: vault ? vault.size > 0 : null, required, vault, missing, notLocal, notInVault, drift, ok: missing.length === 0 && r.problems.length === 0 });
  }
  if (!opts.only) {
    // The local cache never holds fingerprints; the vault copy does (keyed, so not guessable).
    const withFp = s ? toInventory(reports, (v) => c.fingerprint(s!.fingerprintKey, v)).repos : undefined;
    await saveInventory("repos", toInventory(reports).repos, s, withFp);
  }
  return { rows, session: s };
}

const list = (xs: string[], max = 4) => (xs.length <= max ? xs.join(", ") : `${xs.slice(0, max).join(", ")} +${xs.length - max}`);

function printStatus(rows: RepoStatus[]) {
  const t = [["REPO", "PROJECT", "ENV", "REQ", "VAULT", "LOCAL", "MISSING", "NOTES"]];
  for (const r of rows) {
    const notes: string[] = [...r.report.problems];
    if (r.notLocal.length) notes.push(`pull for ${r.notLocal.length}`);
    if (r.notInVault.length) notes.push(`push ${list(r.notInVault, 2)}`);
    if (r.drift.length) notes.push(`drift ${list(r.drift, 2)}`);
    if (r.report.undeclared.length) notes.push(`undeclared ${list(r.report.undeclared, 2)}`);
    if (!r.report.declaredFrom) notes.push("no .env.schema or .env.example");
    t.push([
      `${r.report.root}/${r.report.rel}`,
      `${r.report.workspace}/${r.report.project}`,
      r.env,
      String(r.required.length),
      r.vault === null ? "-" : String(r.required.filter((n) => r.vault!.has(n)).length),
      String(r.required.filter((n) => r.report.local.has(n)).length),
      r.missing.length ? list(r.missing) : "",
      notes.join("; "),
    ]);
  }
  out(table(t));
}

function which(bin: string): string | null {
  try {
    return execFileSync(process.platform === "win32" ? "where" : "which", [bin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

export function register(program: Command) {
  program
    .command("scan")
    .description("inventory every repo under your roots (names only) and report it to the vault")
    .option("--offline", "do not contact the vault")
    .option("--json", "print the inventory")
    .action(async (o) => {
      const { rows } = await computeStatus({ offline: o.offline });
      if (o.json) return out(JSON.stringify(toInventory(rows.map((r) => r.report)), null, 2));
      out(`Scanned ${rows.length} repo(s). Inventory cached in ${path.join(cacheDir(), "inventory.json")}${o.offline ? "" : " and reported to the vault"}.`);
    });

  program
    .command("status")
    .description("per repo: required, in the vault, present locally, undeclared in code. Exit 1 on any gap")
    .option("-e, --env <env>")
    .option("--offline", "compare against local files only")
    .option("--json")
    .action(async (o) => {
      const { rows } = await computeStatus({ offline: o.offline, env: o.env });
      if (o.json) out(JSON.stringify(rows.map(({ report, vault, ...r }) => ({ ...r, repo: `${report.root}/${report.rel}`, problems: report.problems, undeclared: report.undeclared })), null, 2));
      else printStatus(rows);
      if (rows.some((r) => !r.ok)) process.exitCode = 1;
    });

  program
    .command("doctor [repo]")
    .description("detail and exact fix commands for one repo; --machine checks this computer instead")
    .option("-e, --env <env>")
    .option("--machine")
    .option("--offline")
    .action(async (repo, o) => {
      if (o.machine) return machineDoctor();
      const dir = findRepoRoot(repo ? path.resolve(repo) : process.cwd());
      if (!dir) throw new Error("not inside a git repository");
      const { rows } = await computeStatus({ offline: o.offline, env: o.env, only: dir });
      if (rows.length === 0) throw new Error(`${dir} is not under any configured root; add one with \`envtrove roots add\``);
      const r = rows[0];
      const rep = r.report;
      out(`${rep.path}\n  project ${rep.workspace}/${rep.project}  env ${r.env}  contract ${rep.declaredFrom ?? "none"}\n`);
      out(
        table([
          ["VARIABLE", "REQUIRED", "VAULT", "LOCAL"],
          ...rep.declared.map((d) => [d.name, d.required ? "yes" : "no", r.vault === null ? "?" : r.vault.has(d.name) ? "yes" : "NO", rep.local.has(d.name) ? (r.drift.includes(d.name) ? "drift" : "yes") : "no"]),
        ]),
      );
      if (rep.undeclared.length) out(`\nUsed in code but not declared: ${rep.undeclared.join(", ")}`);
      if (rep.deployRefs.length) out(`Referenced by deploy config: ${rep.deployRefs.join(", ")}`);
      for (const f of rep.localFiles) out(`File ${f.file}: ${f.tracked ? "TRACKED" : f.ignored ? "ignored" : "NOT ignored"}, ${f.names.length} names`);
      const fixes: string[] = [];
      for (const p of rep.problems) {
        const f = p.split(" ")[0];
        if (p.includes("tracked")) fixes.push(`git rm --cached ${f} && echo ${f} >> .gitignore   # then rotate those values: they are in git history`);
        else fixes.push(`echo ${f} >> .gitignore`);
      }
      if (!rep.declaredFrom) fixes.push("create .env.schema (Varlock syntax) or .env.example listing what the repo needs");
      if (rep.undeclared.length) fixes.push(`declare ${list(rep.undeclared)} in ${rep.declaredFrom ?? ".env.schema"}`);
      if (r.notInVault.length) fixes.push(`envtrove push${o.env ? ` -e ${o.env}` : ""}`);
      if (r.missing.length) fixes.push(...r.missing.map((n) => `envtrove set ${n}${o.env ? ` -e ${o.env}` : ""}`));
      if (r.notLocal.length) fixes.push(`envtrove pull${o.env ? ` -e ${o.env}` : ""}   # or run without a file: envtrove run -- <command>`);
      if (r.drift.length) fixes.push(`compare ${list(r.drift)}: \`envtrove push\` to keep the local values, \`envtrove pull\` to take the vault's`);
      out(fixes.length ? `\nFix:\n${fixes.map((f) => "  " + f).join("\n")}` : "\nNothing to fix.");
      if (!r.ok) process.exitCode = 1;
    });

  program
    .command("machines")
    .description("gaps on every enrolled machine, from their last scan")
    .action(async () => {
      const s = await Session.open();
      const rows = await s.api.get<{ device: string; reportedAt: number; data: string }[]>("/v1/inventory");
      for (const d of rows) {
        const inv = parseRemote(d.data);
        const repos = inv.repos?.items ?? [];
        out(`${d.device}  (reported ${ago(d.reportedAt)}, ${repos.length} repos, ${inv.files?.items.length ?? 0} env files)`);
        let any = false;
        for (const r of repos) {
          const have = new Set<string>(r.localFiles.flatMap((f: { names: string[] }) => f.names));
          const gaps = r.declared.filter((x: { required: boolean; name: string }) => x.required && !have.has(x.name)).map((x: { name: string }) => x.name);
          if (gaps.length || r.problems.length) {
            any = true;
            out(`  ${r.root}/${r.rel}: ${[gaps.length ? `no local ${list(gaps)}` : "", ...r.problems].filter(Boolean).join("; ")}`);
          }
        }
        if (!any) out("  no gaps");
      }
    });

  program
    .command("audit")
    .option("-n, --limit <n>", "entries", "50")
    .action(async (o) => {
      const s = await Session.open();
      const rows = await s.api.get<{ at: number; action: string; target: string }[]>(`/v1/audit?limit=${Number(o.limit) || 50}`);
      out(table([["WHEN", "ACTION", "TARGET"], ...rows.map((r) => [new Date(r.at).toISOString().replace("T", " ").slice(0, 19), r.action, r.target])]));
    });
}

async function machineDoctor() {
  const cfg = loadConfig();
  const line = (ok: boolean, what: string, hint = "") => out(`${ok ? "ok  " : "FAIL"}  ${what}${!ok && hint ? `   -> ${hint}` : ""}`);
  for (const bin of ["git", "gh", "netlify", "node"]) line(!!which(bin), `${bin} installed`, `install ${bin}`);
  line(!!cfg.url && !!cfg.deviceId, "enrolled in a vault", "envtrove setup | envtrove enroll --url <url>");
  if (cfg.url && cfg.deviceId) {
    try {
      await Session.open({ cfg });
      line(true, "vault reachable and this device is active");
    } catch (e) {
      line(false, "vault reachable and this device is active", (e as Error).message);
    }
  }
  const ssh = path.join(os.homedir(), ".ssh");
  const keys = fs.existsSync(ssh) ? fs.readdirSync(ssh).filter((f) => /^id_.*\.pub$/.test(f)) : [];
  line(keys.length > 0, `SSH keys: ${keys.join(", ") || "none"}`, "ssh-keygen -t ed25519");
  for (const r of rootPaths(cfg)) {
    if (!fs.existsSync(r.abs)) {
      line(false, `root ${r.name} exists`, `mkdir -p ${r.abs}`);
      continue;
    }
    const repos = scanAll({ ...cfg, root: [r] });
    const emails = new Set(repos.map((x) => (git(x.path, ["config", "user.email"]) ?? "").trim()).filter(Boolean));
    line(emails.size <= 1, `root ${r.name}: ${repos.length} repos, git identity ${[...emails].join(", ") || "unset"}`, "set user.email per root with includeIf in ~/.gitconfig");
  }
  if (cfg.root.length === 0) err("No roots configured: `envtrove roots add <name> <path>`.");
}
