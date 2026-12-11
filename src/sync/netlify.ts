// Pushes one vault environment into a Netlify site's environment variables for one deploy
// context. Uses a personal access token, so no team member is added.
import { http, type Fetch, type SyncPlan, type SyncTarget } from "./types.js";

const API = "https://api.netlify.com/api/v1";
export const NETLIFY_CONTEXTS = ["all", "production", "deploy-preview", "branch-deploy", "dev"] as const;

interface NetlifyVar {
  key: string;
  is_secret?: boolean;
  values: { value?: string; context: string }[];
}

export function netlifyTarget(opts: { site: string; context: string; token: string; secret?: boolean; fetch?: Fetch }): SyncTarget {
  const f: Fetch = opts.fetch ?? ((u, i) => fetch(u, i));
  const headers = { authorization: `Bearer ${opts.token}`, "content-type": "application/json" };
  let account: string | undefined;
  let siteId: string | undefined;
  const resolve = async () => {
    if (account) return;
    const site = await http<{ id: string; account_id?: string; account_slug?: string }>(f, `${API}/sites/${encodeURIComponent(opts.site)}`, { headers }, `netlify site ${opts.site}`);
    siteId = site.id;
    account = site.account_id ?? site.account_slug;
    if (!account) throw new Error("netlify: the site has no account id");
  };
  const envUrl = (key?: string) => `${API}/accounts/${encodeURIComponent(account!)}/env${key ? "/" + encodeURIComponent(key) : ""}?site_id=${encodeURIComponent(siteId!)}`;

  const target: SyncTarget = {
    label: `netlify:${opts.site} (${opts.context})`,
    async plan(values, { prune }) {
      await resolve();
      const existing = await http<NetlifyVar[]>(f, envUrl(), { headers }, "netlify list env");
      const byKey = new Map(existing.map((v) => [v.key, v]));
      const plan: SyncPlan = { target: target.label, create: [], update: [], remove: [], skipped: [] };
      for (const [k, v] of values) {
        const cur = byKey.get(k);
        if (!cur) plan.create.push(k);
        else {
          const ctxVal = cur.values.find((x) => x.context === opts.context) ?? cur.values.find((x) => x.context === "all");
          // Secret values come back masked or missing; those are always rewritten.
          if (!ctxVal || ctxVal.value === undefined || cur.is_secret || ctxVal.value !== v) plan.update.push(k);
        }
      }
      if (prune) for (const k of byKey.keys()) if (!values.has(k)) plan.remove.push(k);
      return plan;
    },
    async apply(values, plan) {
      await resolve();
      if (plan.create.length)
        await http(f, envUrl(), {
          method: "POST",
          headers,
          body: JSON.stringify(plan.create.map((key) => ({ key, ...(opts.secret ? { is_secret: true } : {}), values: [{ value: values.get(key), context: opts.context }] }))),
        }, "netlify create env");
      for (const key of plan.update)
        await http(f, envUrl(key), { method: "PATCH", headers, body: JSON.stringify({ context: opts.context, value: values.get(key) }) }, `netlify set ${key}`);
      for (const key of plan.remove) await http(f, envUrl(key), { method: "DELETE", headers }, `netlify delete ${key}`);
    },
  };
  return target;
}
