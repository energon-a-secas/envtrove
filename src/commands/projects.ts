import type { Command } from "commander";
import { q } from "../core/api.js";
import { Session, type Project } from "../core/session.js";
import { confirmTyped, out, table } from "../core/ui.js";
import { SLUG_RE } from "../../convex/lib/protocol.js";
import { INTEGRATIONS } from "./sync.js";

/** A project as `envtrove projects` prints it: `workspace/name`. */
export function parseProjectRef(ref: string): { workspace: string; name: string } {
  const i = ref.indexOf("/");
  const workspace = ref.slice(0, i);
  const name = ref.slice(i + 1);
  if (i < 0 || !SLUG_RE.test(workspace) || !SLUG_RE.test(name))
    throw new Error(`name the project as workspace/name, the way \`envtrove projects\` lists it (got "${ref}")`);
  return { workspace, name };
}

/** How many variables are set in each environment. Reads names only; nothing is decrypted. */
export async function projectContents(s: Session, p: Project): Promise<{ env: string; variables: number }[]> {
  const rows: { env: string; variables: number }[] = [];
  for (const env of await s.envs(p)) {
    const slots = await s.api.get<{ ciphertext: string | null }[]>("/v1/secrets" + q({ projectId: p.projectId, env }));
    rows.push({ env, variables: slots.filter((x) => x.ciphertext !== null).length });
  }
  return rows;
}

/** Shows what a project holds, asks for its name typed back, then deletes it from the vault for good. */
export async function deleteProject(s: Session, ref: string, opts: { yes?: boolean; prompt?: (q: string) => Promise<string> } = {}) {
  const { workspace, name } = parseProjectRef(ref);
  const label = `${workspace}/${name}`;
  const p = await s.findProject(workspace, name);
  if (!p) throw new Error(`no vault project ${label}; \`envtrove projects\` lists them`);
  const contents = await projectContents(s, p);
  out(label);
  if (contents.length === 0) out("  no variables stored");
  for (const x of contents) out(`  ${x.env}: ${x.variables} variable(s)`);
  if (workspace === INTEGRATIONS.workspace && name === INTEGRATIONS.project)
    out("  It holds the tokens `envtrove sync` uses; `envtrove token set` stores them again.");
  out("Deleting removes every environment, value and past version of this project from the vault. It cannot be undone.");
  if (!(await confirmTyped(label, opts))) return { label, deleted: false, removed: 0 };
  return { label, deleted: true, removed: await s.deleteProject(p) };
}

export function register(program: Command) {
  const projects = program.command("projects").description("vault projects: list them, or delete one");

  projects
    .command("list", { isDefault: true })
    .description("every project in the vault, with its environments")
    .action(async () => {
      const s = await Session.open();
      const list = [...(await s.projects())].sort((a, b) => `${a.workspace}/${a.name}`.localeCompare(`${b.workspace}/${b.name}`));
      if (list.length === 0) return out("No projects in the vault yet.");
      const rows: string[][] = [];
      for (const p of list) rows.push([`${p.workspace}/${p.name}`, (await s.envs(p)).join(", ") || "none"]);
      out(table([["PROJECT", "ENVIRONMENTS"], ...rows]));
    });

  projects
    .command("delete <project>")
    .description("delete a project (workspace/name) with all its values and history, for good; asks you to type its name")
    .option("-y, --yes", "do not ask")
    .action(async (ref, o) => {
      parseProjectRef(ref); // a malformed name fails before the vault is opened
      const r = await deleteProject(await Session.open(), ref, { yes: o.yes });
      if (r.deleted) return out(`Deleted ${r.label} (${r.removed} stored version(s)). Local .env files are untouched.`);
      out("Not deleted: the name did not match.");
      process.exitCode = 1;
    });
}
