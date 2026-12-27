import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { readLink, writeLink } from "../core/repo.js";
import { Session } from "../core/session.js";
import { ask, confirm, out } from "../core/ui.js";
import { cloudflareAccount, cloudflareTarget } from "../sync/cloudflare.js";
import { convexTarget, parseDeployKey } from "../sync/convex.js";
import { githubTarget } from "../sync/github.js";
import { netlifyTarget, NETLIFY_CONTEXTS } from "../sync/netlify.js";
import type { Fetch, SyncTarget } from "../sync/types.js";
import { VERCEL_TARGETS, vercelTarget } from "../sync/vercel.js";
import { repoCtx } from "./secrets.js";

/** Integration tokens live in the vault too, in this project, so a new machine needs nothing else. */
export const INTEGRATIONS = { workspace: "envtrove", project: "integrations", env: "default" };
const TOKEN_NAMES = { netlify: "NETLIFY_AUTH_TOKEN", github: "GITHUB_TOKEN", vercel: "VERCEL_TOKEN", cloudflare: "CLOUDFLARE_API_TOKEN", convex: "CONVEX_DEPLOY_KEY" } as const;
type Service = keyof typeof TOKEN_NAMES;
const SERVICES = Object.keys(TOKEN_NAMES) as Service[];
const isService = (x: string): x is Service => (SERVICES as string[]).includes(x);

/** A Convex deploy key works for one deployment, so the vault keeps one per deployment. */
const convexKeyName = (deployment: string) => `${TOKEN_NAMES.convex}.${deployment}`;

/** A token with a line break in it cannot go in a header, and the error for that would print it. */
function usable(token: string, name: string): string {
  const t = token.trim();
  if (!t) throw new Error("no token given");
  if (!/^[\x21-\x7e]+$/.test(t)) throw new Error(`${name} holds a space, a line break or another character no token has`);
  return t;
}

export async function integrationToken(s: Session, service: Exclude<Service, "convex">): Promise<string> {
  const name = TOKEN_NAMES[service];
  if (process.env[name]) return usable(process.env[name]!, name);
  const p = await s.findProject(INTEGRATIONS.workspace, INTEGRATIONS.project);
  const fromVault = p ? (await s.values(p, INTEGRATIONS.env)).get(name) : undefined;
  if (fromVault) return usable(fromVault, name);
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

/** The key for one Convex deployment. CONVEX_DEPLOY_KEY counts only when it is that deployment's. */
export async function convexDeployKey(s: Session, deployment: string): Promise<string> {
  const env = process.env[TOKEN_NAMES.convex];
  if (env) {
    try {
      if (parseDeployKey(env).name === deployment) return env;
    } catch {
      /* a project or preview key: not one this sync can use */
    }
  }
  const p = await s.findProject(INTEGRATIONS.workspace, INTEGRATIONS.project);
  const stored = p ? (await s.values(p, INTEGRATIONS.env)).get(convexKeyName(deployment)) : undefined;
  if (stored) return stored;
  throw new Error(`no deploy key for ${deployment}: make one in the Convex dashboard (Deployment Settings > Deploy keys) and run \`envtrove token set convex\``);
}

/** Stores a token where every enrolled machine finds it. Returns what it was stored for. */
export async function storeToken(s: Session, service: Service, token: string): Promise<string> {
  const value = usable(token, "the token");
  const deployment = service === "convex" ? parseDeployKey(value).name : undefined;
  const { project } = await s.ensureProject(INTEGRATIONS.workspace, INTEGRATIONS.project);
  await s.write(project, INTEGRATIONS.env, new Map([[deployment ? convexKeyName(deployment) : TOKEN_NAMES[service], value]]));
  return deployment ? `the Convex deployment ${deployment}` : service;
}

export interface SavedSync {
  target: Service;
  env: string;
  only?: string;
  site?: string;
  context?: string;
  secret?: boolean;
  repo?: string;
  environment?: string;
  project?: string;
  team?: string;
  split?: boolean;
  worker?: string;
  account?: string;
  deployment?: string;
}

/** Shows the plan, asks, and applies it. False when it was only shown, or turned down. */
export async function runSync(values: Map<string, string>, target: SyncTarget, opts: { prune?: boolean; dryRun?: boolean; yes?: boolean }): Promise<boolean> {
  const plan = await target.plan(values, { prune: !!opts.prune });
  out(plan.target);
  if (plan.create.length) out(`  create:  ${plan.create.join(", ")}`);
  if (plan.update.length) out(`  update:  ${plan.update.join(", ")}`);
  if (plan.remove.length) out(`  remove:  ${plan.remove.join(", ")}`);
  for (const sk of plan.skipped) out(`  skip:    ${sk.name} (${sk.reason})`);
  for (const note of plan.notes ?? []) out(`  note:    ${note}`);
  const n = plan.create.length + plan.update.length + plan.remove.length;
  if (n === 0) {
    out("  nothing to change");
    return !opts.dryRun;
  }
  if (opts.dryRun) return false;
  if (!(await confirm(`Apply ${n} change(s)?`, opts.yes))) return false;
  await target.apply(values, plan);
  out("  done");
  return true;
}

export async function buildTarget(s: Session, saved: SavedSync, fetchImpl?: Fetch): Promise<SyncTarget> {
  if (saved.target === "netlify") {
    if (!saved.site) throw new Error("netlify sync needs --site");
    return netlifyTarget({ site: saved.site, context: saved.context ?? "production", secret: saved.secret, token: await integrationToken(s, "netlify"), fetch: fetchImpl });
  }
  if (saved.target === "vercel") {
    if (!saved.project) throw new Error("vercel sync needs --project");
    return vercelTarget({ project: saved.project, team: saved.team, target: saved.context ?? "production", split: saved.split, token: await integrationToken(s, "vercel"), fetch: fetchImpl });
  }
  if (saved.target === "cloudflare") {
    if (!saved.worker) throw new Error("cloudflare sync needs --worker");
    const token = await integrationToken(s, "cloudflare");
    // Kept on the entry, so that --save records the account that was used, however it was found.
    saved.account ??= process.env.CLOUDFLARE_ACCOUNT_ID || (await cloudflareAccount(token, fetchImpl));
    return cloudflareTarget({ worker: saved.worker, account: saved.account, token, fetch: fetchImpl });
  }
  if (saved.target === "convex") {
    if (!saved.deployment) throw new Error("convex sync needs --deployment");
    return convexTarget({ deployKey: await convexDeployKey(s, saved.deployment), fetch: fetchImpl });
  }
  // An .envtrove.json written by a newer version must not fall through to some other target.
  if (saved.target !== "github") throw new Error(`unknown sync target "${String(saved.target)}"`);
  if (!saved.repo) throw new Error("github sync needs --repo owner/name");
  return githubTarget({ repo: saved.repo, environment: saved.environment, token: await integrationToken(s, "github"), fetch: fetchImpl });
}

/** Adds a sync to the saved ones. One to the same destination is replaced, whatever it sent there. */
export function rememberSync(list: SavedSync[], saved: SavedSync): SavedSync[] {
  const where = (x: SavedSync) => JSON.stringify(Object.entries({ ...x, env: undefined, only: undefined, split: undefined, secret: undefined }).filter(([, v]) => v !== undefined).sort());
  return [...list.filter((x) => where(x) !== where(saved)), saved];
}

/** The project a folder is linked to with `vercel link`. The team is named only when it is one. */
export function vercelLink(repo: string): { project?: string; team?: string } {
  try {
    const { projectId, orgId } = JSON.parse(fs.readFileSync(path.join(repo, ".vercel", "project.json"), "utf8"));
    return { project: typeof projectId === "string" ? projectId : undefined, team: typeof orgId === "string" && orgId.startsWith("team_") ? orgId : undefined };
  } catch {
    return {};
  }
}

function filterValues(values: Map<string, string>, only?: string) {
  if (!only) return values;
  const keep = new Set(only.split(",").map((x) => x.trim()));
  return new Map([...values].filter(([k]) => keep.has(k)));
}

export function register(program: Command) {
  program
    .command("token")
    .description(`store an integration token (${SERVICES.join(", ")}) encrypted in the vault`)
    .argument("<action>", "set")
    .argument("<service>", SERVICES.join(" | "))
    .action(async (action, service) => {
      if (action !== "set" || !isService(service)) throw new Error(`usage: envtrove token set ${SERVICES.join("|")}`);
      const s = await Session.open();
      const value = await ask(`${TOKEN_NAMES[service]}: `, { hidden: true });
      out(`Stored. Every enrolled machine can now sync to ${await storeToken(s, service, value)}.`);
    });

  const sync = program.command("sync").description("push this repo's vault values to Netlify, GitHub Actions, Vercel, Cloudflare Workers or Convex; with no target, run the syncs saved in .envtrove.json");
  const common = (cmd: Command) =>
    cmd
      .option("-e, --env <env>", "vault environment to push")
      .option("--only <names>", "comma-separated subset of variables")
      .option("--prune", "delete variables the vault does not have")
      .option("--dry-run", "show the plan only")
      .option("-y, --yes", "do not ask")
      .option("--save", "remember this sync in .envtrove.json");

  const runOne = async (saved: SavedSync, o: any) => {
    if (o.only !== undefined && !/[^,\s]/.test(o.only)) throw new Error("--only names no variable");
    if (o.only && o.prune) throw new Error("--prune deletes what the vault does not have, and with --only that would be every other variable; use one or the other");
    const s = await Session.open();
    const ctx = repoCtx(undefined, saved.env);
    const p = await s.findProject(ctx.workspace, ctx.projectName);
    if (!p) throw new Error(`no vault project ${ctx.workspace}/${ctx.projectName}`);
    // A saved sync keeps to its own names, whatever --only asks of it, and so has nothing to prune.
    const values = filterValues(filterValues(await s.values(p, ctx.env), saved.only), o.only);
    const applied = await runSync(values, await buildTarget(s, saved), { ...o, prune: o.prune && !saved.only });
    if (o.prune && saved.only) out(`  note:    not pruned, because this sync is saved with --only ${saved.only}`);
    if (o.save && !applied) out("  not saved to .envtrove.json: the plan was not applied");
    else if (o.save) {
      const link = readLink(ctx.repo) ?? { workspace: ctx.workspace, project: ctx.projectName };
      writeLink(ctx.repo, { ...link, sync: rememberSync((link.sync ?? []) as SavedSync[], o.only ? { ...saved, only: o.only } : saved) });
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

  common(sync.command("vercel"))
    .option("--project <project>", "project id or name; without it, the one `vercel link` chose for this repo")
    .option("--team <team>", "team id (team_...) or slug, when the token is not limited to one team")
    .option("--target <target>", `Vercel environment: ${VERCEL_TARGETS.join(", ")}`, "production")
    .option("--split", "give this target its own value where Vercel shares one with other targets")
    .action(async (o) => {
      if (!(VERCEL_TARGETS as readonly string[]).includes(o.target)) throw new Error(`unknown target ${o.target}`);
      const { repo, env } = repoCtx(undefined, undefined);
      const link = o.project ? {} : vercelLink(repo);
      const project = o.project ?? link.project;
      if (!project) throw new Error("pass --project, or run `vercel link` in this repo first");
      await runOne({ target: "vercel", project, team: o.team ?? link.team, context: o.target, split: o.split, env: o.env ?? env }, o);
    });

  common(sync.command("cloudflare"))
    .requiredOption("--worker <name>", "the deployed Worker; a wrangler environment is a Worker named <name>-<environment>")
    .option("--account <id>", "account id; without it CLOUDFLARE_ACCOUNT_ID, or the only account the token can see")
    .action(async (o) => {
      await runOne({ target: "cloudflare", worker: o.worker, account: o.account, env: o.env ?? repoCtx(undefined, undefined).env }, o);
    });

  common(sync.command("convex"))
    .requiredOption("--deployment <name>", "deployment name, e.g. happy-otter-123; store its deploy key with `envtrove token set convex`")
    .action(async (o) => {
      await runOne({ target: "convex", deployment: o.deployment, env: o.env ?? repoCtx(undefined, undefined).env }, o);
    });

  common(sync.command("all", { isDefault: true }).description("run every sync saved in .envtrove.json")).action(async (o) => {
    if (o.env !== undefined) throw new Error("a saved sync has its own environment; name a host to use -e, e.g. `envtrove sync netlify ...`");
    const ctx = repoCtx(undefined, undefined);
    const saved: SavedSync[] = (readLink(ctx.repo)?.sync as SavedSync[] | undefined) ?? [];
    if (saved.length === 0) throw new Error("no saved syncs; run one, e.g. `envtrove sync netlify ...`, with --save first");
    for (const x of saved) await runOne(x, { ...o, save: false });
  });
}
