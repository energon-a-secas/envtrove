// Pushes one vault environment into a Convex deployment's environment variables, with a deploy key
// for that one deployment. Everything goes in a single request: Convex checks the variables its
// auth config and schema need against the final state, and refuses the lot if one is missing.
import { bytes, http, type Fetch, type SyncPlan, type SyncTarget } from "./types.js";

const CONVEX_API = "https://api.convex.dev/api";
// https://docs.convex.dev/production/state/limits
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,255}$/;
const MAX_VALUE = 8 * 1024;
// Set by Convex itself, or read by its CLI to pick a deployment: never variables of the app.
const SYSTEM = /^(CONVEX_CLOUD_URL|CONVEX_DEPLOY_KEY|CONVEX_DEPLOYMENT|CONVEX_DEPLOYMENT_TOKEN|CONVEX_SELF_HOSTED_(URL|ADMIN_KEY)|(PUBLIC_|NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_)?CONVEX_(SITE_)?URL)$/;

/**
 * The deployment a deploy key belongs to. Throws for a key that names none, or a whole project. A
 * key without a type is an old one for production, or a self-hosted admin key: that one names no
 * cloud deployment (word-word-number), and must not be sent to Convex.
 */
export function parseDeployKey(key: string): { name: string; type: string } {
  const m = /^(?:(prod|dev|preview|custom):(?=[a-z0-9-]+\|)|(?=[a-z]+-[a-z]+-\d+\|))([a-z0-9-]+)\|[\x21-\x7e]+$/.exec(key.trim());
  if (!m) throw new Error("not a deploy key for one deployment (prod:name|... or dev:name|...); make one in the Convex dashboard under Deployment Settings > Deploy keys");
  return { type: m[1] ?? "prod", name: m[2] };
}

export function convexTarget(opts: { deployKey: string; fetch?: Fetch }): SyncTarget {
  const f: Fetch = opts.fetch ?? ((u, i) => fetch(u, i));
  const key = opts.deployKey.trim();
  const { name, type } = parseDeployKey(key);
  const headers = { authorization: `Convex ${key}`, "content-type": "application/json" };
  const explain: Record<string, string> = {
    AuthConfigMissingEnvironmentVariable: "convex/auth.config.ts reads a variable this would remove; keep it in the vault or leave out --prune",
    RequiredEnvironmentVariable: "convex.config.ts declares a variable this would remove or set to a value it does not allow",
    "401": "the deploy key was refused; make a new one and store it with `envtrove token set convex`",
    "403": "the deploy key may not manage variables; it needs deployment:env:view and deployment:env:write",
  };
  let base: string | undefined;
  /** Asked for, as Convex's CLI does: the host has a region in it, or is a custom domain, and the key names neither. */
  async function deploymentUrl(): Promise<string> {
    if (base) return base;
    const url = await http<string>(f, `${CONVEX_API}/deployment/url_for_key`, { method: "POST", headers: { "content-type": "application/json", ...(/^(prod|dev):/.test(key) ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify({ deployKey: key }) }, `convex deployment ${name}`, { sent: [key], explain });
    if (typeof url !== "string" || !/^https:\/\/[^/@?#]+\/?$/.test(url)) throw new Error(`convex: no address for deployment ${name}`);
    return (base = url.replace(/\/$/, ""));
  }

  const target: SyncTarget = {
    label: `convex:${name} (${type})`,
    async plan(values, { prune }) {
      const r = await http<{ environmentVariables: Record<string, string> }>(f, `${await deploymentUrl()}/api/v1/list_environment_variables`, { headers }, "convex list variables", { explain });
      if (!r?.environmentVariables) throw new Error("convex: unexpected answer to the list of variables");
      const existing = new Map(Object.entries(r.environmentVariables));
      const plan: SyncPlan = { target: target.label, create: [], update: [], remove: [], skipped: [] };
      for (const [k, v] of values) {
        if (SYSTEM.test(k)) plan.skipped.push({ name: k, reason: "Convex sets or reads this one itself" });
        else if (!NAME.test(k)) plan.skipped.push({ name: k, reason: "not a valid Convex variable name" });
        else if (bytes(v) > MAX_VALUE) plan.skipped.push({ name: k, reason: "over Convex's 8 KB limit" });
        else if (!existing.has(k)) plan.create.push(k);
        else if (existing.get(k) !== v) plan.update.push(k);
      }
      if (prune) for (const k of existing.keys()) if (!values.has(k) && !SYSTEM.test(k)) plan.remove.push(k);
      if (prune || plan.create.length) plan.notes = [`Convex does not list variables marked as secret there: a create may replace one${prune ? ", and --prune leaves them" : ""}`];
      return plan;
    },

    async apply(values, plan) {
      const changes = [...plan.remove.map((k) => ({ name: k, value: null as string | null })), ...[...plan.create, ...plan.update].map((k) => ({ name: k, value: values.get(k)! }))];
      if (!changes.length) return;
      await http(f, `${await deploymentUrl()}/api/v1/update_environment_variables`, { method: "POST", headers, body: JSON.stringify({ changes }) }, "convex update variables", {
        sent: changes.flatMap((c) => (c.value ? [c.value] : [])),
        explain,
        retry: ["OptimisticConcurrencyControlFailure"],
      });
    },
  };
  return target;
}
