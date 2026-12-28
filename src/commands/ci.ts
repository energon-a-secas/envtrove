import type { Command } from "commander";
import { createCi, readWithToken, TOKEN_VAR, type CiValues } from "../core/ci.js";
import type { Fetch } from "../core/api.js";
import { Session } from "../core/session.js";
import { err, out } from "../core/ui.js";
import { SLUG_RE } from "../../convex/lib/protocol.js";
import { MIN_LEN } from "./guard.js";
import { parseProjectRef } from "./projects.js";
import { repoCtx } from "./secrets.js";

/** Creates a token for one environment that has something to read. */
export async function create(s: Session, name: string, at: { workspace: string; projectName: string; env: string }): Promise<string> {
  if (!SLUG_RE.test(name)) throw new Error("names use letters, digits, dot, dash and underscore, up to 64");
  const label = `${at.workspace}/${at.projectName}`;
  const p = await s.findProject(at.workspace, at.projectName);
  if (!p) throw new Error(`no vault project ${label}; \`envtrove projects\` lists them`);
  const envs = (await s.contents(p)).filter((x) => x.variables > 0).map((x) => x.env);
  if (!envs.includes(at.env)) throw new Error(`${label} has no variables in ${at.env}${envs.length ? `; it has some in ${envs.join(", ")}` : ""}`);
  return createCi(s, p, at.env, name);
}

/** The values this command's token reads, or undefined when there is no token. `-e` may only confirm the token's environment. */
export async function fromToken(env: string | undefined, opts: { fetch?: Fetch } = {}): Promise<CiValues | undefined> {
  const raw = process.env[TOKEN_VAR];
  if (raw === undefined) return undefined;
  if (!raw.trim()) throw new Error(`${TOKEN_VAR} is empty: the CI secret is missing or misspelled, or this run (a pull request from a fork, say) does not get secrets`);
  const r = await readWithToken(raw, opts);
  if (env !== undefined && env !== r.env) throw new Error(`${TOKEN_VAR} reads ${r.workspace}/${r.projectName} [${r.env}], not ${env}`);
  err(`envtrove: using ${TOKEN_VAR}, ${r.workspace}/${r.projectName} [${r.env}], ${r.values.size} variable(s)`);
  return r;
}

/**
 * GitHub Actions commands that hide each value in the rest of the job's log. The runner works line by
 * line, so a value of several lines is hidden line by line; lines too short to hide without hiding
 * half the log are left, and their variables are returned.
 */
export function maskCommands(values: Map<string, string>): { lines: string[]; short: string[] } {
  const lines = new Set<string>();
  const short: string[] = [];
  for (const [name, value] of values) {
    const parts = value.split(/\r\n|\r|\n/).filter((x) => x.trim() !== "");
    for (const p of parts) if (p.length >= MIN_LEN) lines.add(`::add-mask::${p.replace(/%/g, "%25")}`);
    if (parts.some((p) => p.length < MIN_LEN)) short.push(name);
  }
  return { lines: [...lines], short };
}

export function register(program: Command) {
  const ci = program.command("ci").description("read-only tokens for CI, each for one project and environment");

  ci.command("create <name>")
    .description("make a token that reads this repo's project in one environment; printed once, on stdout alone")
    .option("-e, --env <env>")
    .option("--project <ws/name>", "a vault project other than this repo's")
    .action(async (name, o) => {
      const ref = o.project === undefined ? undefined : parseProjectRef(o.project);
      if (ref && !o.env) throw new Error("name the environment too, with -e");
      const at = ref ? { workspace: ref.workspace, projectName: ref.name, env: o.env as string } : repoCtx(undefined, o.env);
      const token = await create(await Session.open(), name, at);
      err(`"${name}" can read ${at.workspace}/${at.projectName} [${at.env}] and nothing else.`);
      err(`Store this token as the CI secret ${TOKEN_VAR}. It is not shown again; \`envtrove revoke ${name}\` ends it.`);
      out(token);
    });

  ci.command("mask")
    .description("GitHub Actions: hide this token's values in the rest of the job's log; run it as a step of its own")
    .action(async () => {
      // Anywhere else, or into a file, this would only print the values.
      if (process.env.GITHUB_ACTIONS !== "true") throw new Error("only GitHub Actions understands this; it would print the values anywhere else");
      const r = await fromToken(undefined);
      if (!r) throw new Error(`${TOKEN_VAR} is not set`);
      const { lines, short } = maskCommands(r.values);
      for (const l of lines) out(l);
      if (short.length) err(`envtrove: not hidden in full, too short: ${short.join(", ")}`);
    });
}
