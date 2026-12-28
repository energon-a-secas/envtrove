// Known-value leak guard: looks for your actual secret values in what is about to be committed.
// Pattern scanners only catch values that look like keys; this catches any value you stored.
import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { loadConfig } from "../core/config.js";
import { parseDotenv } from "../core/dotenv.js";
import { findRepoRoot, git, resolveLink } from "../core/repo.js";
import { Session } from "../core/session.js";
import type { Fetch } from "../core/api.js";
import { err, out } from "../core/ui.js";

export const MIN_LEN = 8; // shorter values (ports, booleans, "dev") would match everywhere

export interface Leak {
  file: string;
  line: number;
  name: string;
  source: string;
}

export function findLeaks(files: { file: string; text: string }[], secrets: { name: string; value: string; source: string }[]): Leak[] {
  const candidates = secrets.filter((x) => x.value.length >= MIN_LEN);
  const leaks: Leak[] = [];
  for (const f of files) {
    for (const sec of candidates) {
      let at = f.text.indexOf(sec.value);
      while (at !== -1) {
        leaks.push({ file: f.file, line: f.text.slice(0, at).split("\n").length, name: sec.name, source: sec.source });
        at = f.text.indexOf(sec.value, at + sec.value.length);
      }
    }
  }
  return leaks;
}

export async function guard(repo: string, opts: { staged?: boolean; offline?: boolean; fetch?: Fetch }): Promise<Leak[]> {
  const cfg = loadConfig();
  const secrets: { name: string; value: string; source: string }[] = [];
  for (const f of fs.readdirSync(repo)) {
    if (!f.startsWith(".env") || [".env.example", ".env.sample", ".env.template", ".env.schema"].includes(f)) continue;
    try {
      for (const [name, value] of parseDotenv(fs.readFileSync(path.join(repo, f), "utf8"))) secrets.push({ name, value, source: f });
    } catch {
      /* directory or unreadable */
    }
  }
  if (!opts.offline && cfg.url && cfg.deviceId) {
    try {
      const s = await Session.open({ cfg, fetch: opts.fetch });
      const link = resolveLink(cfg, repo);
      const p = await s.findProject(link.workspace, link.project);
      if (p) for (const env of await s.envs(p)) for (const [name, value] of await s.values(p, env)) secrets.push({ name, value, source: `vault:${env}` });
    } catch (e) {
      err(`envtrove guard: vault unavailable (${(e as Error).message}); checking local .env values only`);
    }
  }
  const names = (opts.staged ? git(repo, ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]) : git(repo, ["ls-files", "-z"])) ?? "";
  const files: { file: string; text: string }[] = [];
  for (const file of names.split("\0").filter(Boolean)) {
    if (/^\.env(\.|$)/.test(path.basename(file)) && !/\.(example|sample|template|schema)$/.test(file)) {
      files.push({ file, text: "" });
      continue; // a staged .env is reported by itself below
    }
    const text = opts.staged ? git(repo, ["show", `:${file}`]) : (() => {
      try {
        return fs.readFileSync(path.join(repo, file), "utf8");
      } catch {
        return null;
      }
    })();
    if (text && !text.includes("\0")) files.push({ file, text });
  }
  const leaks = findLeaks(files, secrets);
  for (const f of files) if (f.text === "" && /^\.env(\.|$)/.test(path.basename(f.file))) leaks.push({ file: f.file, line: 0, name: "(whole file)", source: "a .env file is staged" });
  return leaks;
}

const HOOK = "#!/bin/sh\n# installed by envtrove: blocks commits that contain a known secret value\nexec envtrove guard --staged\n";

export function register(program: Command) {
  program
    .command("guard")
    .description("fail if tracked (or staged) files contain any of this repo's secret values")
    .option("--staged", "check the index instead of the working tree")
    .option("--offline", "check local .env values only")
    .action(async (o) => {
      const repo = findRepoRoot();
      if (!repo) throw new Error("not inside a git repository");
      const leaks = await guard(repo, o);
      if (leaks.length === 0) return out("No known secret values found.");
      for (const l of leaks) err(`LEAK  ${l.file}${l.line ? `:${l.line}` : ""}  ${l.name}  (${l.source})`);
      err(`\n${leaks.length} leak(s). Remove the value${o.staged ? " and re-stage" : ""}; if it was ever pushed, rotate it.`);
      process.exitCode = 1;
    });

  program
    .command("hook")
    .description("install the leak guard as this repo's git pre-commit hook")
    .argument("<action>", "install")
    .option("--force", "replace an existing pre-commit hook")
    .action((action, o) => {
      if (action !== "install") throw new Error("only `envtrove hook install` is supported");
      const repo = findRepoRoot();
      if (!repo) throw new Error("not inside a git repository");
      const hooksDir = (git(repo, ["rev-parse", "--git-path", "hooks"]) ?? ".git/hooks").trim();
      const file = path.resolve(repo, hooksDir, "pre-commit");
      if (fs.existsSync(file) && !fs.readFileSync(file, "utf8").includes("installed by envtrove") && !o.force)
        throw new Error(`${file} already exists; add \`envtrove guard --staged\` to it, or pass --force`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, HOOK, { mode: 0o755 });
      out(`Installed ${file}`);
    });
}
