// Pushes one vault environment into a repository's GitHub Actions secrets, or a GitHub deployment
// environment's secrets. Values are sealed to the repository's public key with libsodium's
// crypto_box_seal, which is exactly what GitHub's API expects; GitHub cannot be read back.
import * as c from "../core/crypto.js";
import { http, type Fetch, type SyncPlan, type SyncTarget } from "./types.js";

const API = "https://api.github.com";

export function githubTarget(opts: { repo: string; environment?: string; token: string; fetch?: Fetch }): SyncTarget {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(opts.repo)) throw new Error("--repo must look like owner/name");
  const f: Fetch = opts.fetch ?? ((u, i) => fetch(u, i));
  const headers = { authorization: `Bearer ${opts.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" };
  const base = `${API}/repos/${opts.repo}${opts.environment ? `/environments/${encodeURIComponent(opts.environment)}` : "/actions"}/secrets`;

  const target: SyncTarget = {
    label: `github:${opts.repo}${opts.environment ? ` (${opts.environment})` : ""}`,
    async plan(values, { prune }) {
      const names = new Set<string>();
      for (let page = 1; page < 50; page++) {
        const r = await http<{ secrets: { name: string }[] }>(f, `${base}?per_page=100&page=${page}`, { headers }, "github list secrets");
        r.secrets.forEach((s) => names.add(s.name));
        if (r.secrets.length < 100) break;
      }
      const plan: SyncPlan = { target: target.label, create: [], update: [], remove: [], skipped: [] };
      for (const k of values.keys()) {
        // GitHub secret names: letters, digits, underscore; no GITHUB_ prefix; no leading digit.
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || /^GITHUB_/i.test(k)) plan.skipped.push({ name: k, reason: "not a valid GitHub secret name" });
        else (names.has(k.toUpperCase()) ? plan.update : plan.create).push(k); // values cannot be read back, so existing ones are rewritten
      }
      if (prune) for (const n of names) if (![...values.keys()].some((k) => k.toUpperCase() === n)) plan.remove.push(n);
      return plan;
    },
    async apply(values, plan) {
      await c.ready();
      const pk = await http<{ key_id: string; key: string }>(f, `${base}/public-key`, { headers }, "github public key");
      for (const name of [...plan.create, ...plan.update]) {
        const encrypted_value = c.sealTo(pk.key, new TextEncoder().encode(values.get(name)!));
        await http(f, `${base}/${encodeURIComponent(name)}`, { method: "PUT", headers, body: JSON.stringify({ encrypted_value, key_id: pk.key_id }) }, `github set ${name}`);
      }
      for (const name of plan.remove) await http(f, `${base}/${encodeURIComponent(name)}`, { method: "DELETE", headers }, `github delete ${name}`);
    },
  };
  return target;
}
