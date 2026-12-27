// Pushes one vault environment into a Vercel project's environment variables for one target
// (production, preview or development).
//
// A Vercel variable is a record holding ONE value for SEVERAL targets, so writing to it or deleting
// it changes every target it covers. This sync only ever touches its own target: a record shared
// with others is left alone unless `split` was asked for, and then it is first narrowed to the
// other targets (which keep its value) and a new record is made for this one. Vercel's upsert is
// not used: it matches a record by its exact list of targets and adds a duplicate otherwise.
import { bytes, http, PLAIN_NAME, readError, repeats, SyncError, type Fetch, type SyncPlan, type SyncTarget } from "./types.js";

const API = "https://api.vercel.com";
export const VERCEL_TARGETS = ["production", "preview", "development"] as const;

// https://vercel.com/docs/environment-variables/reserved-environment-variables
const RESERVED = new Set(
  ("AWS_SECRET_KEY AWS_EXECUTION_ENV AWS_LAMBDA_LOG_GROUP_NAME AWS_LAMBDA_LOG_STREAM_NAME AWS_LAMBDA_FUNCTION_NAME " +
    "AWS_LAMBDA_FUNCTION_MEMORY_SIZE AWS_LAMBDA_FUNCTION_VERSION NOW_REGION TZ LAMBDA_TASK_ROOT LAMBDA_RUNTIME_DIR " +
    "_HANDLER AWS_ACCESS_KEY PATH HOME TEMP").split(" "),
);
// Compiled into the page by the framework, so Vercel does not take them as "sensitive".
const PUBLIC = /^(NEXT_PUBLIC|VUE_APP|REACT_APP|GATSBY|GRIDSOME|NUXT_PUBLIC|STORYBOOK|VITE|PUBLIC|EXPO_PUBLIC|NG_APP|REDWOOD_ENV)_/i;
const MAX_VALUE = 64 * 1024;

interface Row {
  id: string;
  key: string;
  type: string;
  value?: string;
  decrypted?: boolean;
  target?: string[] | string;
  customEnvironmentIds?: string[];
  gitBranch?: string | null;
  configurationId?: string | null;
  contentHint?: unknown;
}

export function vercelTarget(opts: { project: string; team?: string; target: string; token: string; split?: boolean; fetch?: Fetch }): SyncTarget {
  const f: Fetch = opts.fetch ?? ((u, i) => fetch(u, i));
  const headers = { authorization: `Bearer ${opts.token}`, "content-type": "application/json" };
  const scope = opts.team ? `?${opts.team.startsWith("team_") ? "teamId" : "slug"}=${encodeURIComponent(opts.team)}` : "";
  const envUrl = (version: string, id?: string) => `${API}/${version}/projects/${encodeURIComponent(opts.project)}/env${id ? "/" + encodeURIComponent(id) : ""}${scope}`;
  const explain = { "403": "the token was refused, or cannot manage this project's variables; check the token, --project and --team" };

  const targetsOf = (r: Row) => (Array.isArray(r.target) ? r.target : r.target ? [r.target] : []);
  const others = (r: Row) => ({ target: targetsOf(r).filter((t) => t !== opts.target), customEnvironmentIds: r.customEnvironmentIds ?? [] });
  const shared = (r: Row) => others(r).target.length + others(r).customEnvironmentIds.length > 0;
  const sharedWith = (r: Row) => [...others(r).target, ...(others(r).customEnvironmentIds.length ? ["custom environments"] : [])].join(", ");

  /** The record behind each name in this target, from the last plan. */
  let rows = new Map<string, Row>();

  /** The value as Vercel has it, or undefined when it cannot be read back (a sensitive one never can). */
  async function current(r: Row): Promise<string | undefined> {
    if (r.type === "sensitive") return undefined;
    const readable = (x?: Row) => (x && typeof x.value === "string" && (x.decrypted === true || x.type === "plain") ? x.value : undefined);
    return readable(r) ?? readable(await http<Row>(f, envUrl("v1", r.id), { headers }, `vercel read ${r.key}`, { explain }));
  }

  async function create(items: { key: string; value: string; type: string }[]) {
    const sent = items.map((x) => x.value);
    const names = items.map((x) => x.key).join(", ");
    const body = JSON.stringify(items.map((x) => ({ ...x, target: [opts.target] })));
    const r = await http<{ failed?: { error?: { code?: string; message?: string; key?: string; envVarKey?: string } }[] }>(f, envUrl("v10"), { method: "POST", headers, body }, `vercel create ${names}`, { sent });
    // A 201 can still list variables that were not written.
    const failed = (r?.failed ?? []).map(({ error = {} }) => {
      const { codes, message } = readError(JSON.stringify({ code: error.code, message: error.message ?? " " }));
      const key = items.find((x) => x.key === (error.envVarKey ?? error.key))?.key;
      return { codes, text: [key, codes.length ? `[${codes}]` : "", repeats(message, sent) ? "" : message.trim().slice(0, 200)].filter(Boolean).join(" ") };
    });
    if (failed.length) throw new SyncError(`vercel did not create: ${failed.map((x) => x.text || "a variable").join("; ")}`, 201, failed.flatMap((x) => x.codes));
  }
  const patch = (r: Row, body: object, what: string, sent: string[] = []) => http(f, envUrl("v10", r.id), { method: "PATCH", headers, body: JSON.stringify(body) }, what, { sent });
  const typeFor = (key: string) => (opts.target === "development" || PUBLIC.test(key) ? "encrypted" : "sensitive");

  const target: SyncTarget = {
    label: `vercel:${opts.project} (${opts.target})`,
    async plan(values, { prune }) {
      type List = { envs: Row[]; pagination?: { next?: unknown }; hiddenProductionEnvCount?: number };
      const res = await http<List | Row[]>(f, envUrl("v10"), { headers }, `vercel project ${opts.project}`, {
        explain: { ...explain, "404": "no such project for this token; check --project and --team" },
      });
      const list: List = Array.isArray(res) ? { envs: res } : res;
      if (!Array.isArray(list?.envs)) throw new Error("vercel: unexpected answer to the list of variables");
      // Working from part of the list could overwrite or duplicate what it leaves out.
      if (list.pagination?.next) throw new Error("vercel: the project has more variables than one answer holds; envtrove cannot sync it safely yet");
      if (list.hiddenProductionEnvCount) throw new Error(`vercel: this token cannot see ${list.hiddenProductionEnvCount} production variable(s); use one that can`);

      const plan: SyncPlan = { target: target.label, create: [], update: [], remove: [], skipped: [], notes: [] };
      const skip = (name: string, reason: string) => void plan.skipped.push({ name, reason });
      const here = new Map<string, Row[]>();
      // A preview value for one git branch is a record of its own, and not this sync's.
      for (const r of list.envs) if (targetsOf(r).includes(opts.target) && !r.gitBranch) here.set(r.key, [...(here.get(r.key) ?? []), r]);
      rows = new Map();
      /** The one record this sync may change for `key`, or undefined after saying why not. */
      const own = (key: string, verb: string): Row | undefined => {
        const [r, ...more] = here.get(key)!;
        if (more.length) return skip(key, `Vercel has ${more.length + 1} entries for it in ${opts.target}; delete all but one there`), undefined;
        if (r.type === "system" || r.configurationId || r.contentHint) return skip(key, "managed by Vercel or an integration"), undefined;
        if (shared(r) && !opts.split) return skip(key, `not ${verb}: its value is shared with ${sharedWith(r)}; --split gives ${opts.target} its own`), undefined;
        rows.set(key, r);
        if (shared(r)) plan.notes!.push(`${key} is ${verb} for ${opts.target} only; the value ${sharedWith(r)} had stays`);
        return r;
      };

      const differs: string[] = [];
      for (const [key, value] of values) {
        if (!PLAIN_NAME.test(key)) skip(key, "not a valid Vercel variable name");
        else if (RESERVED.has(key)) skip(key, "a name Vercel reserves");
        else if (bytes(key) + bytes(value) > MAX_VALUE) skip(key, "over Vercel's 64 KB limit");
        else if (!here.has(key)) plan.create.push(key);
        else differs.push(key);
      }
      // One request per readable value, a few at a time.
      for (let i = 0; i < differs.length; i += 8)
        await Promise.all(
          differs.slice(i, i + 8).map(async (key, j) => {
            const [r, ...more] = here.get(key)!;
            if (!more.length && (await current(r)) === values.get(key)) differs[i + j] = "";
          }),
        );
      for (const key of differs) if (key && own(key, "updated")) plan.update.push(key);
      if (prune) for (const key of here.keys()) if (!values.has(key) && own(key, "pruned")) plan.remove.push(key);
      return plan;
    },

    async apply(values, plan) {
      const row = (key: string) => {
        const r = rows.get(key);
        if (!r) throw new Error(`vercel: ${key} is not in the last plan`);
        return r;
      };
      for (const key of plan.update) {
        const r = row(key);
        const value = values.get(key)!;
        if (!shared(r)) {
          await patch(r, { value }, `vercel set ${key}`, [value]);
          continue;
        }
        // Creating first would conflict, so the target is taken off the shared record, and put back
        // if its own record cannot be made. No value goes with either change.
        await patch(r, others(r), `vercel split ${key}`);
        try {
          await create([{ key, value, type: r.type === "sensitive" ? "sensitive" : typeFor(key) }]);
        } catch (e) {
          const back = await patch(r, { target: targetsOf(r), customEnvironmentIds: r.customEnvironmentIds ?? [] }, `vercel restore ${key}`).then(() => true, () => false);
          throw new Error(`${(e as Error).message}. ${back ? `${key} is shared again, as before.` : `${key} now has no value in ${opts.target}; set it in Vercel or run the sync again.`}`);
        }
      }
      for (let i = 0; i < plan.create.length; i += 50) await create(plan.create.slice(i, i + 50).map((key) => ({ key, value: values.get(key)!, type: typeFor(key) })));
      for (const key of plan.remove) {
        const r = row(key);
        if (shared(r)) await patch(r, others(r), `vercel split ${key}`);
        else await http(f, envUrl("v10", r.id), { method: "DELETE", headers }, `vercel delete ${key}`);
      }
    },
  };
  return target;
}
