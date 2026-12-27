import { describe, expect, it } from "vitest";
import _sodium from "libsodium-wrappers-sumo";
import * as c from "../src/core/crypto";
import { githubTarget } from "../src/sync/github";
import { netlifyTarget } from "../src/sync/netlify";
import type { Fetch } from "../src/sync/types";

type Call = { method: string; url: string; body?: any; auth?: string };

function fakeNetlify(existing: any[]) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body, auth: (init.headers as any)?.authorization });
    if (url.endsWith("/sites/my-site")) return Response.json({ id: "site-1", account_id: "acct-9" });
    if (method === "GET" && url.includes("/accounts/acct-9/env?site_id=site-1")) return Response.json(existing);
    return new Response(null, { status: method === "DELETE" ? 204 : 200 });
  };
  return { calls, fetch };
}

describe("netlify sync", () => {
  it("plans creates, updates and prunes, and only writes the chosen context", async () => {
    const { calls, fetch } = fakeNetlify([
      { key: "SAME", values: [{ context: "production", value: "v1" }] },
      { key: "CHANGED", values: [{ context: "production", value: "old" }] },
      { key: "MASKED", is_secret: true, values: [{ context: "production" }] },
      { key: "OTHER_CTX", values: [{ context: "dev", value: "x" }] },
      { key: "STALE", values: [{ id: "v-1", context: "production", value: "s" }] },
    ]);
    const t = netlifyTarget({ site: "my-site", context: "production", token: "tok", fetch });
    const values = new Map([["SAME", "v1"], ["CHANGED", "new"], ["MASKED", "m"], ["OTHER_CTX", "y"], ["NEW_ONE", "n"]]);
    const plan = await t.plan(values, { prune: true });
    expect(plan.create).toEqual(["NEW_ONE"]);
    expect(plan.update.sort()).toEqual(["CHANGED", "MASKED", "OTHER_CTX"]);
    expect(plan.remove).toEqual(["STALE"]);
    await t.apply(values, plan);
    const writes = calls.filter((x) => x.method !== "GET");
    expect(writes.find((x) => x.method === "POST")!.body).toEqual([{ key: "NEW_ONE", values: [{ value: "n", context: "production" }] }]);
    expect(writes.filter((x) => x.method === "PATCH").map((x) => x.body)).toEqual([
      { context: "production", value: "new" },
      { context: "production", value: "m" },
      { context: "production", value: "y" },
    ]);
    expect(writes.find((x) => x.method === "DELETE")!.url).toContain("/env/STALE?site_id=site-1");
    expect(calls.every((x) => x.auth === "Bearer tok")).toBe(true);
  });

  it("prunes only the chosen context, never another context's value", async () => {
    const existing = [
      { key: "ONLY_PROD", values: [{ id: "v-1", context: "production", value: "a" }] },
      { key: "BOTH", values: [{ id: "v-2", context: "dev", value: "b" }, { id: "v-3", context: "production", value: "c" }] },
      { key: "ONLY_DEV", values: [{ id: "v-4", context: "dev", value: "d" }] },
      { key: "EVERYWHERE", values: [{ id: "v-5", context: "all", value: "e" }] },
    ];
    const { calls, fetch } = fakeNetlify(existing);
    const t = netlifyTarget({ site: "my-site", context: "production", token: "tok", fetch });
    const plan = await t.plan(new Map(), { prune: true });
    expect(plan.remove).toEqual(["ONLY_PROD", "BOTH"]);
    expect(plan.skipped.map((s) => s.name)).toEqual(["EVERYWHERE"]);
    await t.apply(new Map(), plan);
    expect(calls.filter((x) => x.method === "DELETE").map((x) => x.url.split("/env/")[1])).toEqual(["ONLY_PROD?site_id=site-1", "BOTH/value/v-3?site_id=site-1"]);

    // With --context all the whole variable is this sync's to remove.
    const all = await netlifyTarget({ site: "my-site", context: "all", token: "tok", fetch }).plan(new Map(), { prune: true });
    expect(all.remove).toEqual(["ONLY_PROD", "BOTH", "ONLY_DEV", "EVERYWHERE"]);
  });

  it("leaves extra variables alone without --prune", async () => {
    const { fetch } = fakeNetlify([{ key: "KEEP", values: [{ context: "all", value: "k" }] }]);
    const plan = await netlifyTarget({ site: "my-site", context: "production", token: "t", fetch }).plan(new Map([["A", "1"]]), { prune: false });
    expect(plan).toMatchObject({ create: ["A"], update: [], remove: [] });
  });
});

describe("github sync", () => {
  it("seals values to the repo key so only GitHub can open them", async () => {
    await c.ready();
    await _sodium.ready;
    const repoKeys = _sodium.crypto_box_keypair();
    const puts: { name: string; body: any }[] = [];
    const fetch: Fetch = async (url, init = {}) => {
      const method = init.method ?? "GET";
      if (url.includes("/actions/secrets?")) return Response.json({ secrets: [{ name: "EXISTING" }, { name: "OLD" }] });
      if (url.endsWith("/actions/secrets/public-key")) return Response.json({ key_id: "kid-1", key: c.toB64(repoKeys.publicKey) });
      if (method === "PUT") puts.push({ name: decodeURIComponent(url.split("/").pop()!), body: JSON.parse(String(init.body)) });
      return new Response(null, { status: 204 });
    };
    const t = githubTarget({ repo: "me/app", token: "gh", fetch });
    const values = new Map([["EXISTING", "e-value"], ["NEW_SECRET", "n-value"], ["GITHUB_SHA", "x"], ["bad-name", "y"]]);
    const plan = await t.plan(values, { prune: true });
    expect(plan.create).toEqual(["NEW_SECRET"]);
    expect(plan.update).toEqual(["EXISTING"]);
    expect(plan.remove).toEqual(["OLD"]);
    expect(plan.skipped.map((s) => s.name)).toEqual(["GITHUB_SHA", "bad-name"]);
    await t.apply(values, plan);
    expect(puts.map((p) => p.name)).toEqual(["NEW_SECRET", "EXISTING"]);
    for (const p of puts) {
      expect(p.body.key_id).toBe("kid-1");
      const opened = _sodium.crypto_box_seal_open(c.fromB64(p.body.encrypted_value), repoKeys.publicKey, repoKeys.privateKey);
      expect(new TextDecoder().decode(opened)).toBe(values.get(p.name));
    }
  });

  it("targets a deployment environment's secrets", async () => {
    const urls: string[] = [];
    const fetch: Fetch = async (url) => (urls.push(url), Response.json({ secrets: [] }));
    await githubTarget({ repo: "me/app", environment: "production", token: "gh", fetch }).plan(new Map([["A", "1"]]), { prune: false });
    expect(urls[0]).toBe("https://api.github.com/repos/me/app/environments/production/secrets?per_page=100&page=1");
  });
});
