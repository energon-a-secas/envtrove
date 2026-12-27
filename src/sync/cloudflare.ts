// Pushes one vault environment into a Cloudflare Worker's secrets. One request carries every
// change (the endpoint behind `wrangler secret bulk`): a secret left out of it is untouched, and so
// are the Worker's plain-text variables and other bindings. Cloudflare cannot be read back.
import { bytes, http, PLAIN_NAME, SyncError, type Fetch, type HttpOptions, type SyncPlan, type SyncTarget } from "./types.js";

const API = "https://api.cloudflare.com/client/v4";
const MAX_CHANGES = 100;
const MAX_VALUE = 5 * 1024;

const NOT_DEPLOYED = "the Worker's latest version is not the deployed one; deploy it first (or stage the secrets with `wrangler versions secret bulk`)";
const REFUSED = 'the token was refused; it needs "Workers Scripts Write" on this account';
const explain: Record<string, string> = {
  "10214": NOT_DEPLOYED,
  "10215": NOT_DEPLOYED,
  "10053": "a name is already used by another binding of this Worker",
  "401": REFUSED,
  "403": REFUSED,
};

/** Cloudflare's envelope: `success` counts as well as the HTTP status. */
async function cf<T>(f: Fetch, token: string, path: string, init: RequestInit, what: string, opts: HttpOptions = {}): Promise<{ result: T }> {
  const headers = { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> | undefined) };
  const r = await http<{ success: boolean; result: T; errors?: { code?: number }[] }>(f, API + path, { ...init, headers }, what, { ...opts, explain: { ...explain, ...opts.explain } });
  if (r?.success !== true) throw new SyncError(`${what}: Cloudflare reported a failure`, 200, (r?.errors ?? []).map((e) => String(Number(e.code))));
  return r;
}

/** The account to use when none was named: the only one the token can see, or an error listing them. */
export async function cloudflareAccount(token: string, fetchImpl?: Fetch): Promise<string> {
  const f: Fetch = fetchImpl ?? ((u, i) => fetch(u, i));
  const { result } = await cf<{ id: string; name: string }[]>(f, token, "/accounts?per_page=50", {}, "cloudflare accounts");
  if (result?.length === 1) return result[0].id;
  throw new Error(result?.length ? `this token reaches several accounts; pass --account with one of: ${result.map((a) => `${a.id} (${a.name})`).join(", ")}` : "this token cannot list accounts; pass --account or set CLOUDFLARE_ACCOUNT_ID");
}

export function cloudflareTarget(opts: { worker: string; account: string; token: string; fetch?: Fetch }): SyncTarget {
  if (!/^[a-z0-9_][a-z0-9_-]*$/.test(opts.worker)) throw new Error("--worker must be the Worker's name: lowercase letters, digits, - and _");
  if (!/^[A-Za-z0-9_-]+$/.test(opts.account)) throw new Error("--account must be a Cloudflare account id");
  const f: Fetch = opts.fetch ?? ((u, i) => fetch(u, i));
  const base = `/accounts/${opts.account}/workers/scripts/${opts.worker}`;
  const missing = `no Worker "${opts.worker}" in this account. Deploy it once first; a wrangler environment is a Worker of its own, named <name>-<environment>`;

  const target: SyncTarget = {
    label: `cloudflare:${opts.worker}`,
    async plan(values, { prune }) {
      type Binding = { name: string; type: string };
      const secrets = (await cf<Binding[]>(f, opts.token, `${base}/secrets`, {}, "cloudflare list secrets", { explain: { "10007": missing, "10090": missing } })).result;
      // Secrets share their names with the Worker's other bindings, and a clash fails the whole
      // request. This answer holds plain-text values: only names and types are kept. A token that
      // may not read it still works; a clash then shows up on apply.
      const bindings = await cf<{ bindings?: Binding[] }>(f, opts.token, `${base}/settings`, {}, "cloudflare read bindings").then(
        (r) => new Map((r.result.bindings ?? []).map((b) => [b.name, b.type])),
        (e) => {
          if (e instanceof SyncError && (e.status === 401 || e.status === 403)) return new Map<string, string>();
          throw e;
        },
      );
      for (const s of secrets) bindings.set(s.name, s.type);

      const plan: SyncPlan = { target: target.label, create: [], update: [], remove: [], skipped: [] };
      for (const [k, v] of values) {
        const used = bindings.get(k);
        if (!PLAIN_NAME.test(k)) plan.skipped.push({ name: k, reason: "not a valid Workers binding name" });
        else if (bytes(v) > MAX_VALUE) plan.skipped.push({ name: k, reason: "over Cloudflare's 5 KB limit" });
        else if (used === undefined) plan.create.push(k);
        else if (used === "secret_text") plan.update.push(k); // values cannot be read back, so existing ones are rewritten
        else plan.skipped.push({ name: k, reason: `the Worker already has a ${used} binding with this name; remove it from the wrangler config and deploy first` });
      }
      if (prune) for (const s of secrets) if (s.type === "secret_text" && !values.has(s.name)) plan.remove.push(s.name);
      const n = plan.create.length + plan.update.length + plan.remove.length;
      if (n) plan.notes = [`Cloudflare puts a new version of ${opts.worker} live with these secrets right away${n > MAX_CHANGES ? ` (${Math.ceil(n / MAX_CHANGES)} versions, ${MAX_CHANGES} changes each)` : ""}`];
      return plan;
    },

    async apply(values, plan) {
      const changes: [string, { name: string; text: string; type: "secret_text" } | null][] = [
        ...plan.remove.map((k): [string, null] => [k, null]), // first, so they make room under the per-Worker limit
        ...[...plan.create, ...plan.update].map((k): [string, { name: string; text: string; type: "secret_text" }] => [k, { name: k, text: values.get(k)!, type: "secret_text" }]),
      ];
      for (let i = 0; i < changes.length; i += MAX_CHANGES) {
        const part = changes.slice(i, i + MAX_CHANGES);
        const done = i ? ` (the first ${i} changes are already live)` : "";
        await cf(
          f,
          opts.token,
          `${base}/secrets-bulk`,
          { method: "PATCH", headers: { "content-type": "application/merge-patch+json" }, body: JSON.stringify({ secrets: Object.fromEntries(part) }) },
          `cloudflare update secrets${done}`,
          { sent: part.flatMap(([, s]) => (s ? [s.text] : [])), explain: { "10007": missing, "10090": missing } },
        );
      }
    },
  };
  return target;
}
