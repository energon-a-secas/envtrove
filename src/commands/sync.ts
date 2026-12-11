import { execFileSync } from "node:child_process";
import type { Command } from "commander";
import { readLink, writeLink } from "../core/repo.js";
import { Session } from "../core/session.js";
import { ask, confirm, out } from "../core/ui.js";
import { githubTarget } from "../sync/github.js";
import { netlifyTarget, NETLIFY_CONTEXTS } from "../sync/netlify.js";
import type { Fetch, SyncPlan, SyncTarget } from "../sync/types.js";
import { repoCtx } from "./secrets.js";

/** Integration tokens live in the vault too, in this project, so a new machine needs nothing else. */
export const INTEGRATIONS = { workspace: "envtrove", project: "integrations", env: "default" };
const TOKEN_NAMES: Record<string, string> = { netlify: "NETLIFY_AUTH_TOKEN", github: "GITHUB_TOKEN" };

export async function integrationToken(s: Session, service: "netlify" | "github"): Promise<string> {
  const name = TOKEN_NAMES[service];
  if (process.env[name]) return process.env[name]!;
  const p = await s.findProject(INTEGRATIONS.workspace, INTEGRATIONS.project);
  const fromVault = p ? (await s.values(p, INTEGRATIONS.env)).get(name) : undefined;
  if (fromVault) return fromVault;
  if (service === "github") {
    try {
      const t = execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (t) return t;
    } catch {
      /* gh not installed or not logged in */
    }
  }
  throw new Error(`no ${service} token: run \`envtrove token set ${service}\` (stored encrypted in the vault) or set ${name}`);
}

export interface SavedSync {
  target: "netlify" | "github";
  env: string;
  site?: string;
  context?: string;
  secret?: boolean;
  repo?: string;
  environment?: string;
}

export async function runSync(s: Session, values: Map<string, string>, target: SyncTarget, opts: { prune?: boolean; dryRun?: boolean; yes?: boolean }): Promise<SyncPlan> {
  const plan = await target.plan(values, { prune: !!opts.prune });
  out(plan.target);
  if (plan.create.length) out(`  create:  ${plan.create.join(", ")}`);
  if (plan.update.length) out(`  update:  ${plan.update.join(", ")}`);
  if (plan.remove.length) out(`  remove:  ${plan.remove.join(", ")}`);
  for (const sk of plan.skipped) out(`  skip:    ${sk.name} (${sk.reason})`);
  const n = plan.create.length + plan.update.length + plan.remove.length;
  if (n === 0) {
    out("  nothing to change");
    return plan;
  }
  if (opts.dryRun) return plan;
  if (!(await confirm(`Apply ${n} change(s)?`, opts.yes))) return plan;
  await target.apply(values, plan);
  out("  done");
  return plan;
}

export async function buildTarget(s: Session, saved: SavedSync, fetchImpl?: Fetch): Promise<SyncTarget> {
  if (saved.target === "netlify") {
    if (!saved.site) throw new Error("netlify sync needs --site");
    return netlifyTarget({ site: saved.site, context: saved.context ?? "production", secret: saved.secret, token: await integrationToken(s, "netlify"), fetch: fetchImpl });
  }
  if (!saved.repo) throw new Error("github sync needs --repo owner/name");
  return githubTarget({ repo: saved.repo, environment: saved.environment, token: await integrationToken(s, "github"), fetch: fetchImpl });
}

function filterValues(values: Map<string, string>, only?: string) {
  if (!only) return values;
  const keep = new Set(only.split(",").map((x) => x.trim()));
  return new Map([...values].filter(([k]) => keep.has(k)));
}

export function register(program: Command) {
  program
    .command("token")
    .description("store an integration token (netlify, github) encrypted in the vault")
    .argument("<action>", "set")
    .argument("<service>", "netlify | github")
    .action(async (action, service) => {
      if (action !== "set" || !TOKEN_NAMES[service]) throw new Error("usage: envtrove token set netlify|github");
      const s = await Session.open();
      const value = await ask(`${TOKEN_NAMES[service]}: `, { hidden: true });
      const { project } = await s.ensureProject(INTEGRATIONS.workspace, INTEGRATIONS.project);
      await s.write(project, INTEGRATIONS.env, new Map([[TOKEN_NAMES[service], value]]));
      out(`Stored. Every enrolled machine can now sync to ${service}.`);
    });

  const sync = program.command("sync").description("push this repo's vault values to Netlify or GitHub Actions; with no target, run the syncs saved in .envtrove.json");
  const common = (cmd: Command) =>
    cmd
      .option("-e, --env <env>", "vault environment to push")
      .option("--only <names>", "comma-separated subset of variables")
      .option("--prune", "delete variables the vault does not have")
      .option("--dry-run", "show the plan only")
      .option("-y, --yes", "do not ask")
      .option("--save", "remember this sync in .envtrove.json");

  const runOne = async (saved: SavedSync, o: any) => {
    const s = await Session.open();
    const ctx = repoCtx(undefined, saved.env);
    const p = await s.findProject(ctx.workspace, ctx.projectName);
    if (!p) throw new Error(`no vault project ${ctx.workspace}/${ctx.projectName}`);
    const values = filterValues(await s.values(p, ctx.env), o.only);
    await runSync(s, values, await buildTarget(s, saved), o);
    if (o.save) {
      const link = readLink(ctx.repo) ?? { workspace: ctx.workspace, project: ctx.projectName };
      const list: SavedSync[] = ((link.sync ?? []) as SavedSync[]).filter((x: SavedSync) => JSON.stringify({ ...x, env: "" }) !== JSON.stringify({ ...saved, env: "" }));
      writeLink(ctx.repo, { ...link, sync: [...list, saved] });
      out("  saved to .envtrove.json");
    }
  };

  common(sync.command("netlify"))
    .requiredOption("--site <site>", "site id, name or domain")
    .option("--context <ctx>", `deploy context: ${NETLIFY_CONTEXTS.join(", ")}`, "production")
    .option("--secret", "mark new variables as secret (Netlify plans with the Secrets Controller)")
    .action(async (o) => {
      if (!(NETLIFY_CONTEXTS as readonly string[]).includes(o.context)) throw new Error(`unknown context ${o.context}`);
      await runOne({ target: "netlify", site: o.site, context: o.context, secret: !!o.secret, env: o.env ?? repoCtx(undefined, undefined).env }, o);
    });

  common(sync.command("github"))
    .requiredOption("--repo <owner/name>")
    .option("--environment <name>", "a GitHub deployment environment instead of repository secrets")
    .action(async (o) => {
      await runOne({ target: "github", repo: o.repo, environment: o.environment, env: o.env ?? repoCtx(undefined, undefined).env }, o);
    });

  common(sync.command("all", { isDefault: true }).description("run every sync saved in .envtrove.json")).action(async (o) => {
    const ctx = repoCtx(undefined, undefined);
    const saved: SavedSync[] = (readLink(ctx.repo)?.sync as SavedSync[] | undefined) ?? [];
    if (saved.length === 0) throw new Error("no saved syncs; run `envtrove sync netlify ...` or `envtrove sync github ...` with --save first");
    for (const x of saved) await runOne(x, { ...o, save: false });
  });
}
