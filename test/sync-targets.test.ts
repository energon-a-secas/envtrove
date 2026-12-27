// The Vercel, Cloudflare Workers and Convex targets against small stand-ins for each API, built to
// the documented shapes: what is written, what is left alone, and that no error repeats a value.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { buildTarget, convexDeployKey, register, rememberSync, runSync, storeToken, vercelLink } from "../src/commands/sync";
import { setup } from "../src/commands/devices";
import { Session } from "../src/core/session";
import { cloudflareAccount, cloudflareTarget } from "../src/sync/cloudflare";
import { convexTarget, parseDeployKey } from "../src/sync/convex";
import { http, repeats, type Fetch, type SyncTarget } from "../src/sync/types";
import { vercelTarget } from "../src/sync/vercel";
import { BOOTSTRAP, URL_, backend, gitRepo, machine } from "./helpers";

const SECRET = "sk_live_sync_value_0123456789";

type Call = { method: string; url: string; body: any; headers: Record<string, string> };
type Reply = Response | undefined;
function api(answer: (c: Call) => Reply) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init = {}) => {
    const call = { method: init.method ?? "GET", url, body: init.body ? JSON.parse(String(init.body)) : undefined, headers: init.headers as Record<string, string> };
    calls.push(call);
    return answer(call) ?? new Response("no such route in the test", { status: 404 });
  };
  return { calls, fetch, writes: () => calls.filter((c) => c.method !== "GET") };
}
async function sync(t: SyncTarget, values: Record<string, string>, prune = false) {
  const map = new Map(Object.entries(values));
  const plan = await t.plan(map, { prune });
  await t.apply(map, plan);
  return plan;
}
const skipped = (p: { skipped: { name: string }[] }) => p.skipped.map((s) => s.name);

describe("vercel sync", () => {
  type Row = { id: string; key: string; value: string; type: string; target: string[]; customEnvironmentIds?: string[]; gitBranch?: string; configurationId?: string; edgeConfigId?: string; visibility?: string };
  /** Keeps records as Vercel does: one value for a list of targets, no two for one key and target. */
  function vercel(rows: Row[], over: (c: Call) => Reply = () => undefined) {
    let n = 100;
    const mock = api((c) => {
      const early = over(c);
      if (early) return early;
      const u = new URL(c.url);
      const id = /\/env\/([^/]+)$/.exec(u.pathname)?.[1];
      const row = rows.find((r) => r.id === id);
      if (c.method === "GET" && !id) return Response.json({ envs: rows.map((r) => ({ ...r, value: r.type === "plain" ? r.value : "eyJ2IjoidjIi" })) });
      if (c.method === "GET" && row) return Response.json(row.type === "sensitive" ? { ...row, value: "" } : { ...row, decrypted: true });
      if (c.method === "POST") {
        const failed: unknown[] = [];
        for (const x of c.body) {
          if (rows.some((r) => r.key === x.key && !r.gitBranch && r.target.some((t) => x.target.includes(t)))) failed.push({ error: { code: "ENV_CONFLICT", message: `already exists with ${x.value}`, envVarKey: x.key, value: x.value } });
          else rows.push({ id: `new-${n++}`, ...x });
        }
        return Response.json({ created: [], failed }, { status: 201 });
      }
      if (c.method === "PATCH" && row) return Object.assign(row, c.body), Response.json(row);
      if (c.method === "DELETE" && row) return rows.splice(rows.indexOf(row), 1), Response.json(row);
      return undefined;
    });
    const seen = (target: string) => Object.fromEntries(rows.filter((r) => r.target.includes(target) && !r.gitBranch).map((r) => [r.key, r.value]));
    return { ...mock, rows, seen };
  }
  const target = (fetch: Fetch, more: object = {}) => vercelTarget({ project: "shop", target: "production", token: "tok", fetch, ...more });

  it("creates, updates and prunes its own target only", async () => {
    const v = vercel([
      { id: "a", key: "SAME", value: "1", type: "encrypted", target: ["production"] },
      { id: "b", key: "CHANGED", value: "old", type: "encrypted", target: ["production"] },
      { id: "c", key: "HIDDEN", value: "h", type: "sensitive", target: ["production"] },
      { id: "d", key: "STALE", value: "s", type: "encrypted", target: ["production"] },
      { id: "e", key: "PREVIEW_ONLY", value: "p", type: "encrypted", target: ["preview"] },
      { id: "f", key: "NEW", value: "dev", type: "encrypted", target: ["development"] },
      { id: "g", key: "CHANGED", value: "branch", type: "encrypted", target: ["preview"], gitBranch: "feat" },
    ]);
    const plan = await sync(target(v.fetch, { team: "team_1" }), { SAME: "1", CHANGED: SECRET, HIDDEN: "h2", NEW: "n", NEXT_PUBLIC_URL: "https://x.test", "bad-name": "x", PATH: "/bin" }, true);
    expect(plan).toMatchObject({ create: ["NEW", "NEXT_PUBLIC_URL"], update: ["CHANGED", "HIDDEN"], remove: ["STALE"], notes: [] });
    expect(skipped(plan)).toEqual(["bad-name", "PATH"]);
    expect(v.seen("production")).toEqual({ SAME: "1", CHANGED: SECRET, HIDDEN: "h2", NEW: "n", NEXT_PUBLIC_URL: "https://x.test" });
    expect(v.seen("preview")).toEqual({ PREVIEW_ONLY: "p" });
    expect(v.seen("development")).toEqual({ NEW: "dev" });
    expect(v.rows.find((r) => r.gitBranch)!.value).toBe("branch");
    expect(v.rows.filter((r) => r.id.startsWith("new")).map((r) => [r.key, r.type, r.target])).toEqual([["NEW", "sensitive", ["production"]], ["NEXT_PUBLIC_URL", "encrypted", ["production"]]]);
    expect(v.calls.every((c) => c.headers.authorization === "Bearer tok" && c.url.includes("teamId=team_1") && !c.url.includes("upsert"))).toBe(true);
  });

  const shared = (): Row[] => [
    { id: "a", key: "KEY", value: "all", type: "sensitive", target: ["production", "preview", "development"] },
    { id: "b", key: "OLD", value: "old", type: "encrypted", target: ["production", "preview"], customEnvironmentIds: ["env_1"] },
    { id: "c", key: "EQUAL", value: "same", type: "encrypted", target: ["production", "preview"] },
  ];

  it("leaves a value shared with other targets alone, and says so", async () => {
    const v = vercel(shared());
    const plan = await sync(target(v.fetch), { KEY: SECRET, EQUAL: "same" }, true);
    expect(plan).toMatchObject({ create: [], update: [], remove: [] });
    expect(skipped(plan)).toEqual(["KEY", "OLD"]);
    expect(plan.skipped[0].reason).toMatch(/not updated: .*preview, development; --split/);
    expect(v.writes()).toEqual([]);
  });

  it("with split, gives this target its own value and the others keep theirs", async () => {
    const v = vercel(shared());
    const plan = await sync(target(v.fetch, { split: true }), { KEY: SECRET, EQUAL: "same" }, true);
    expect(plan).toMatchObject({ update: ["KEY"], remove: ["OLD"], skipped: [] });
    expect(plan.notes).toHaveLength(2);
    expect(v.seen("production")).toEqual({ KEY: SECRET, EQUAL: "same" });
    expect(v.seen("preview")).toEqual({ KEY: "all", OLD: "old", EQUAL: "same" });
    expect(v.seen("development")).toEqual({ KEY: "all" });
    expect(v.rows.find((r) => r.id === "b")!.customEnvironmentIds).toEqual(["env_1"]);
    // No value travels with a change of targets, and no shared record is deleted.
    expect(v.writes().filter((c) => c.method === "PATCH").map((c) => Object.keys(c.body))).toEqual([["target", "customEnvironmentIds"], ["target", "customEnvironmentIds"]]);
    expect(v.writes().some((c) => c.method === "DELETE")).toBe(false);
  });

  it("puts a shared value back when its replacement is refused, without repeating the value", async () => {
    const v = vercel(shared(), (c) => (c.method === "POST" ? Response.json({ error: { code: "INVALID_VALUE", message: `bad value ${SECRET}` } }, { status: 400 }) : undefined));
    const err = await sync(target(v.fetch, { split: true }), { KEY: SECRET, OLD: "old", EQUAL: "same" }).catch((e: Error) => e.message);
    expect(err).toMatch(/vercel create KEY: HTTP 400 \[INVALID_VALUE\]\. KEY is shared again/);
    expect(err).not.toContain(SECRET);
    expect(v.rows[0]).toMatchObject({ value: "all", target: ["production", "preview", "development"] });
  });

  it("says what is left of a split whose answers get lost", async () => {
    const lost = (failing: (c: Call, n: number) => boolean, applied: boolean) => {
      let n = 0;
      const rows = shared();
      const v = vercel(rows);
      const fetch: Fetch = async (url, init = {}) => {
        const call = { method: init.method ?? "GET", url, body: init.body ? JSON.parse(String(init.body)) : undefined, headers: {} };
        if (call.method === "GET" || !failing(call, n++)) return v.fetch(url, init);
        if (applied) await v.fetch(url, init);
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
      };
      return { ...v, run: () => sync(target(fetch, { split: true }), { KEY: SECRET, OLD: "old", EQUAL: "same" }).catch((e: Error) => e.message) };
    };
    // Taken off the shared record, but the answer never came: put back.
    const detach = lost((c, n) => n === 0, true);
    expect(await detach.run()).toBe("vercel split KEY: fetch failed (ECONNRESET). KEY is shared again, as before.");
    expect(detach.rows[0].target).toEqual(["production", "preview", "development"]);
    // Never reached Vercel: nothing to undo.
    const nothing = lost((c, n) => n === 0, false);
    expect(await nothing.run()).toMatch(/KEY is unchanged\.$/);
    expect(nothing.writes()).toEqual([]);
    // The new record was made after all: not undone, and not called missing.
    const made = lost((c) => c.method === "POST", true);
    expect(await made.run()).toMatch(/KEY did get its own value in production/);
    expect(made.seen("production").KEY).toBe(SECRET);
    // Neither the new record nor the way back worked.
    const gone = lost((c, n) => n > 0, false);
    expect(await gone.run()).toMatch(/KEY may have no value in production now; check it in Vercel\.$/);
    // A plain refusal changed nothing, and is passed on as it is.
    const refused = vercel(shared(), (c) => (c.method === "PATCH" ? Response.json({ error: { code: "forbidden", message: "Not allowed" } }, { status: 403 }) : undefined));
    expect(await sync(target(refused.fetch, { split: true }), { KEY: SECRET }).catch((e: Error) => e.message)).toBe("vercel split KEY: HTTP 403 [forbidden] Not allowed");
  });

  it("writes nothing when a record changed after the plan was shown", async () => {
    const rows = ["KEY", "GONE"].map((key): Row => ({ id: key, key, value: "old", type: "encrypted", target: ["production"] }));
    for (const values of [new Map([["KEY", SECRET], ["GONE", "old"]]), new Map([["KEY", "old"]])]) {
      const v = vercel(structuredClone(rows));
      const t = target(v.fetch);
      const plan = await t.plan(values, { prune: true });
      v.rows.forEach((r) => (r.target = ["production", "preview"]));
      await expect(t.apply(values, plan)).rejects.toThrow(/changed since the plan was made, and nothing was written/);
      expect(v.writes()).toEqual([]);
    }
  });

  it("keeps a secret secret when it splits it", async () => {
    const v = vercel([{ id: "a", key: "KEY", value: "x", type: "encrypted", visibility: "secret", target: ["preview", "development"] }]);
    await sync(target(v.fetch, { target: "development", split: true }), { KEY: SECRET });
    expect(v.writes().find((c) => c.method === "POST")!.body).toEqual([{ key: "KEY", value: SECRET, type: "sensitive", target: ["development"] }]);
  });

  it("treats a 201 that lists failures as a failure", async () => {
    const rows: Row[] = [];
    const v = vercel(rows);
    const t = target(v.fetch);
    const values = new Map([["KEY", SECRET]]);
    const plan = await t.plan(values, { prune: false });
    rows.push({ id: "late", key: "KEY", value: "x", type: "encrypted", target: ["production"] }); // added meanwhile
    const err = await t.apply(values, plan).catch((e: Error) => e.message);
    expect(err).toBe("vercel did not create: KEY [ENV_CONFLICT]");
  });

  it("does not touch duplicates or variables an integration manages, and refuses a partial list", async () => {
    const v = vercel([
      { id: "a", key: "TWICE", value: "1", type: "encrypted", target: ["production"] },
      { id: "b", key: "TWICE", value: "2", type: "encrypted", target: ["production", "preview"] },
      { id: "c", key: "DB_URL", value: "3", type: "encrypted", target: ["production"], configurationId: "icfg_1" },
      { id: "d", key: "EDGE_CONFIG", value: "4", type: "encrypted", target: ["production"], edgeConfigId: "ecfg_1" },
    ]);
    expect(skipped(await sync(target(v.fetch, { split: true }), { TWICE: "x", DB_URL: "y" }))).toEqual(["TWICE", "DB_URL"]);
    expect(skipped(await sync(target(v.fetch, { split: true }), {}, true))).toEqual(["TWICE", "DB_URL", "EDGE_CONFIG"]);
    expect(v.writes()).toEqual([]);
    for (const extra of [{ pagination: { next: 5 } }, { hiddenProductionEnvCount: 2 }])
      await expect(target(api(() => Response.json({ envs: [], ...extra })).fetch).plan(new Map(), { prune: false })).rejects.toThrow(/vercel:/);
  });

  it("reads the project a repo is linked to", () => {
    const repo = gitRepo(machine("vercel").home, "app", {});
    expect(vercelLink(repo)).toEqual({});
    fs.mkdirSync(path.join(repo, ".vercel"));
    const link = (orgId: string) => fs.writeFileSync(path.join(repo, ".vercel", "project.json"), JSON.stringify({ projectId: "prj_1", orgId }));
    link("team_9");
    expect(vercelLink(repo)).toEqual({ project: "prj_1", team: "team_9" });
    link("a-personal-account");
    expect(vercelLink(repo)).toEqual({ project: "prj_1", team: undefined });
  });
});

describe("cloudflare sync", () => {
  const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });
  const no = (code: number, message: string, status = 400) => Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });
  const SETTINGS = { bindings: [{ type: "plain_text", name: "LOG_LEVEL", text: "plain-text-from-cloudflare" }, { type: "secret_text", name: "API_KEY" }, { type: "kv_namespace", name: "KV" }] };
  const worker = (secrets: { name: string; type: string }[], over: (c: Call) => Reply = () => undefined) =>
    api((c) => over(c) ?? (c.url.endsWith("/secrets") ? ok(secrets) : c.url.endsWith("/settings") ? ok(SETTINGS) : c.url.endsWith("/secrets-bulk") ? ok({}) : undefined));
  const target = (fetch: Fetch) => cloudflareTarget({ worker: "shop-production", account: "acc1", token: "tok", fetch });

  it("sends every change in one merge patch and leaves other bindings alone", async () => {
    const w = worker([{ name: "API_KEY", type: "secret_text" }, { name: "OLD", type: "secret_text" }, { name: "SIGNING", type: "secret_key" }]);
    const plan = await sync(target(w.fetch), { API_KEY: SECRET, NEW: "n", LOG_LEVEL: "x", KV: "x", SIGNING: "x", "a.b": "x", BIG: "x".repeat(6000) }, true);
    expect(plan).toMatchObject({ create: ["NEW"], update: ["API_KEY"], remove: ["OLD"] });
    expect(skipped(plan)).toEqual(["LOG_LEVEL", "KV", "SIGNING", "a.b", "BIG"]);
    expect(plan.notes).toEqual([expect.stringContaining("live")]);
    expect(JSON.stringify(plan)).not.toContain("plain-text-from-cloudflare");
    expect(w.writes()).toHaveLength(1);
    expect(w.writes()[0]).toMatchObject({
      method: "PATCH",
      url: "https://api.cloudflare.com/client/v4/accounts/acc1/workers/scripts/shop-production/secrets-bulk",
      headers: { authorization: "Bearer tok", "content-type": "application/merge-patch+json" },
      body: { secrets: { OLD: null, NEW: { name: "NEW", text: "n", type: "secret_text" }, API_KEY: { name: "API_KEY", text: SECRET, type: "secret_text" } } },
    });
  });

  it("splits more than 100 changes, removals first, and writes nothing when there is nothing to do", async () => {
    const w = worker([{ name: "OLD", type: "secret_text" }]);
    await sync(target(w.fetch), Object.fromEntries(Array.from({ length: 149 }, (_, i) => [`K${i}`, "v"])), true);
    expect(w.writes().map((c) => Object.keys(c.body.secrets).length)).toEqual([100, 50]);
    expect(w.writes()[0].body.secrets.OLD).toBeNull();
    let n = 0;
    const cut = worker([], (c) => { if (c.method === "PATCH" && n++) throw new TypeError("fetch failed"); return undefined; });
    await expect(sync(target(cut.fetch), Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`K${i}`, "v"])))).rejects.toThrow("cloudflare update secrets (the first 100 changes are already live): fetch failed");
    const idle = worker([]);
    await sync(target(idle.fetch), {});
    expect(idle.writes()).toEqual([]);
  });

  it("explains a missing Worker, an undeployed version and a refused token, never with a value", async () => {
    const missing = worker([], () => no(10007, "This Worker does not exist on your account.", 404));
    await expect(target(missing.fetch).plan(new Map(), { prune: false })).rejects.toThrow(/no Worker "shop-production".*Deploy it once first/);
    expect(missing.writes()).toEqual([]);
    const fail = async (r: () => Response) => sync(target(worker([], (c) => (c.method === "PATCH" ? r() : undefined)).fetch), { API_TOKEN: SECRET }).catch((e: Error) => e.message);
    expect(await fail(() => no(10215, "x"))).toMatch(/\[10215\] the Worker's latest version is not the deployed one/);
    expect(await fail(() => no(10000, "Authentication error", 403))).toMatch(/Workers Scripts Write/);
    const echoed = await fail(() => no(10021, `invalid text '${SECRET}'`));
    expect(echoed).toBe("cloudflare update secrets: HTTP 400 [10021]");
    expect(await fail(() => Response.json({ success: false, errors: [{ code: 1, message: SECRET }] }))).not.toContain(SECRET);
  });

  it("works with a token that cannot read the bindings", async () => {
    const w = worker([], (c) => (c.url.endsWith("/settings") ? no(10000, "Authentication error", 403) : undefined));
    expect(await sync(target(w.fetch), { LOG_LEVEL: "x" })).toMatchObject({ create: ["LOG_LEVEL"] });
  });

  it("picks the account only when there is one", async () => {
    const accounts = (...ids: string[]) => cloudflareAccount("tok", api(() => ok(ids.map((id) => ({ id, name: `n-${id}` })))).fetch);
    expect(await accounts("a1")).toBe("a1");
    await expect(accounts("a1", "a2")).rejects.toThrow(/--account with one of: a1 \(n-a1\), a2/);
    await expect(accounts()).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID/);
    expect(() => cloudflareTarget({ worker: "../x", account: "a", token: "t" })).toThrow(/--worker/);
  });
});

describe("convex sync", () => {
  const KEY = "prod:happy-otter-123|eyJ2MiI6InNlY3JldCJ9";
  const deployment = (vars: Record<string, string>, over: (c: Call) => Reply = () => undefined) =>
    api((c) => over(c) ?? (c.url.endsWith("/url_for_key") ? Response.json("https://happy-otter-123.eu-west-1.convex.cloud") : c.url.endsWith("/list_environment_variables") ? Response.json({ environmentVariables: vars }) : c.url.endsWith("/update_environment_variables") ? new Response(null, { status: 200 }) : undefined));
  const target = (fetch: Fetch) => convexTarget({ deployKey: KEY, fetch });

  it("asks where the deployment is and sends one batch", async () => {
    const d = deployment({ SAME: "1", CHANGED: "old", STALE: "s", EMPTY: "", CONVEX_SITE_URL: "https://x.convex.site" });
    const plan = await sync(target(d.fetch), { SAME: "1", CHANGED: SECRET, NEW: "n", EMPTY: "", CONVEX_DEPLOY_KEY: "k", NEXT_PUBLIC_CONVEX_URL: "u", _LEAD: "x", BIG: "é".repeat(5000) }, true);
    expect(plan).toMatchObject({ target: "convex:happy-otter-123 (prod)", create: ["NEW"], update: ["CHANGED"], remove: ["STALE"] });
    expect(skipped(plan)).toEqual(["CONVEX_DEPLOY_KEY", "NEXT_PUBLIC_CONVEX_URL", "_LEAD", "BIG"]);
    const [asked, update, ...more] = d.writes();
    expect(more).toEqual([]);
    expect(asked).toMatchObject({ url: "https://api.convex.dev/api/deployment/url_for_key", body: { deployKey: KEY } });
    expect(update).toMatchObject({
      url: "https://happy-otter-123.eu-west-1.convex.cloud/api/v1/update_environment_variables",
      headers: { authorization: `Convex ${KEY}` },
      body: { changes: [{ name: "STALE", value: null }, { name: "NEW", value: "n" }, { name: "CHANGED", value: SECRET }] },
    });
  });

  it("says that it cannot see variables marked as secret", async () => {
    const note = async (values: Record<string, string>, prune: boolean) => (await target(deployment({ SAME: "1" }).fetch).plan(new Map(Object.entries(values)), { prune })).notes;
    expect(await note({ SAME: "1" }, false)).toBeUndefined();
    expect(await note({ SAME: "1", NEW: "n" }, false)).toEqual([expect.stringMatching(/a create may replace one$/)]);
    expect(await note({ SAME: "1" }, true)).toEqual([expect.stringMatching(/--prune leaves them$/)]);
  });

  it("retries a race, explains a refusal, and repeats neither a value nor the key", async () => {
    let n = 0;
    const racing = deployment({}, (c) => (c.url.includes("/update_") && n++ < 2 ? Response.json({ code: "OptimisticConcurrencyControlFailure", message: "changed while it was being run" }, { status: 503, headers: { "retry-after": "0" } }) : undefined));
    await sync(target(racing.fetch), { A_KEY: SECRET });
    expect(n).toBe(3);
    const fail = (status: number, body: object) => sync(target(deployment({}, (c) => (c.url.includes("/update_") ? Response.json(body, { status }) : undefined)).fetch), { A_KEY: SECRET }).catch((e: Error) => e.message);
    expect(await fail(400, { code: "AuthConfigMissingEnvironmentVariable", message: "x" })).toMatch(/auth\.config\.ts reads a variable/);
    expect(await fail(400, { code: "Bad", message: `value "${SECRET}" is bad` })).toBe("convex update variables: HTTP 400 [Bad]");
    const lost = await target(api(() => Response.json({ code: "BadDeployKey", message: `bad key ${KEY}` }, { status: 400 })).fetch).plan(new Map(), { prune: false }).catch((e: Error) => e.message);
    expect(lost).toBe("convex deployment happy-otter-123: HTTP 400 [BadDeployKey]");
  });

  it("only follows an https address", async () => {
    for (const url of ["http://happy-otter-123.convex.cloud", "https://user@evil.test", "nope", null])
      await expect(target(api(() => Response.json(url)).fetch).plan(new Map(), { prune: false })).rejects.toThrow(/no address/);
  });

  it("accepts keys for one deployment only", () => {
    expect(parseDeployKey(KEY)).toEqual({ type: "prod", name: "happy-otter-123" });
    expect(parseDeployKey("dev:tall-fox-1|abc\n")).toEqual({ type: "dev", name: "tall-fox-1" });
    expect(parseDeployKey("custom:tall-fox-1|abc")).toEqual({ type: "custom", name: "tall-fox-1" });
    expect(parseDeployKey("tall-fox-1|abc")).toEqual({ type: "prod", name: "tall-fox-1" });
    for (const bad of ["convex-self-hosted|01ab", "anonymous-agent|01ab", "prod:tall-fox-1|a\0b", "project:me:app|x", "preview:me:app|x", "prod:happy-otter-123", "", "<missing_deploy_key>"]) expect(() => parseDeployKey(bad)).toThrow(/one deployment/);
  });
});

describe("sync errors", () => {
  it("spots a quoted value, whole or in part", () => {
    expect(repeats(`bad value "${SECRET}"`, [SECRET])).toBe(true);
    expect(repeats("unexpected 'value_0123456789' in input", [SECRET])).toBe(true);
    expect(repeats("got: abc", ["abc"])).toBe(true);
    expect(repeats("Invalid value 731.", ["731"])).toBe(true);
    expect(repeats("environment variable names may only hold letters", ["en", "a", "on", "(?"])).toBe(false);
    for (const cut of ["sk_live_sync...", "sk_live_sync\u2026"]) expect(repeats(`Invalid value "${cut}"`, [SECRET])).toBe(true);
    expect(repeats(String.raw`{"was":"a\"b\nc\\d"}`, ['a"b\nc\\d'])).toBe(true);
    expect(repeats("no such host p%40ss%2Fw", ["p@ss/w"])).toBe(true);
    expect(repeats("name is not allowed", [SECRET, "", "3000"])).toBe(false);
  });

  it("never takes a value for a code, and waits when told to slow down", async () => {
    let n = 0;
    const slow: Fetch = async () => (n++ ? Response.json({ done: true }) : new Response("slow down", { status: 429, headers: { "retry-after": "0" } }));
    expect(await http(slow, "https://x.test", {}, "x")).toEqual({ done: true });
    const odd: Fetch = async () => Response.json({ code: `was ${SECRET}` }, { status: 400 });
    await expect(http(odd, "https://x.test", {}, "x write", { sent: [SECRET] })).rejects.toThrow(/^x write: HTTP 400$/);
    const never: Fetch = async () => (n++, new Response("", { status: 429, headers: { "retry-after": "3600" } }));
    n = 0;
    await expect(http(never, "https://x.test", {}, "x")).rejects.toMatchObject({ status: 429 });
    expect(n).toBe(1);
  });
});

describe("saved syncs", () => {
  it("remembers which variables go to a destination, once per destination", () => {
    const vercel = { target: "vercel" as const, project: "shop", context: "production", env: "prod" };
    let list = rememberSync([], { ...vercel, only: "A,B" });
    list = rememberSync(list, { target: "convex", deployment: "happy-otter-123", env: "prod" });
    list = rememberSync(list, { env: "staging", context: "production", project: "shop", target: "vercel", only: "A", split: true });
    expect(list).toEqual([
      { target: "convex", deployment: "happy-otter-123", env: "prod" },
      { ...vercel, env: "staging", only: "A", split: true },
    ]);
    const netlify = { target: "netlify" as const, site: "s", context: "production", env: "prod" };
    expect(rememberSync([{ ...netlify, secret: false }], { ...netlify, secret: true })).toEqual([{ ...netlify, secret: true }]);
    expect(rememberSync(list, { ...vercel, context: "preview" })).toHaveLength(3);
  });

  it("refuses --only with --prune, which would delete everything else", async () => {
    const program = new Command();
    register(program);
    const run = program.parseAsync(["node", "envtrove", "sync", "convex", "--deployment", "happy-otter-123", "-e", "prod", "--only", "A", "--prune"]);
    await expect(run).rejects.toThrow(/--only that would be every other variable/);
  });

  describe("from the command line", () => {
    const env = { ...process.env };
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      process.env = { ...env };
    });

    /** An enrolled machine in a repo whose vault project holds three variables, and two hosts. */
    async function start() {
      const { fetch } = backend();
      const m = machine("saved");
      m.use();
      await setup({ url: URL_, name: "mac", bootstrapToken: BOOTSTRAP, fetch });
      const s = await Session.open({ fetch });
      const { project } = await s.ensureProject("me", "app");
      await s.write(project, "prod", new Map([["PUBLIC_URL", "https://x.test"], ["CLERK", "clerk"], ["STRIPE_KEY", SECRET]]));
      const repo = gitRepo(m.home, "app", {});
      const file = path.join(repo, ".envtrove.json");
      const save = (sync: unknown[]) => fs.writeFileSync(file, JSON.stringify({ workspace: "me", project: "app", sync }));
      save([]);
      vi.spyOn(process, "cwd").mockReturnValue(repo);
      Object.assign(process.env, { VERCEL_TOKEN: "v", NETLIFY_AUTH_TOKEN: "n", CLOUDFLARE_API_TOKEN: "c", CLOUDFLARE_ACCOUNT_ID: "" });
      const hosts = api((c) => {
        if (c.url.includes("api.vercel.com")) return Response.json(c.method === "GET" ? { envs: [{ id: "old", key: "OLD_V", type: "encrypted", target: ["production"] }] } : { failed: [] });
        if (c.url.includes("api.netlify.com")) return Response.json(c.url.includes("/sites/") ? { id: "s", account_id: "a" } : [{ key: "OLD_N", values: [{ id: "1", context: "production", value: "x" }] }]);
        const result = c.url.includes("/accounts?") ? [{ id: "only", name: "n" }] : c.url.endsWith("/settings") ? {} : [];
        return Response.json({ success: true, result });
      });
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (url.startsWith(URL_) ? fetch(url, init!) : hosts.fetch(url, init)));
      const run = async (...args: string[]) => {
        hosts.calls.length = 0;
        const program = new Command();
        register(program);
        await program.parseAsync(["node", "envtrove", "sync", ...args]);
        return hosts.writes();
      };
      return { run, save, saved: () => JSON.parse(fs.readFileSync(file, "utf8")).sync };
    }

    it("keeps a saved sync to its own names, and prunes only the syncs that send everything", async () => {
      const { run, save } = await start();
      save([{ target: "vercel", project: "shop", context: "production", env: "prod", only: "PUBLIC_URL" }, { target: "netlify", site: "s", context: "production", env: "prod" }]);
      const sent = (calls: Call[], host: string) => calls.filter((c) => c.method === "POST" && c.url.includes(host)).flatMap((c) => c.body.map((x: { key: string }) => x.key));

      const some = await run("--only", "STRIPE_KEY", "-y");
      expect(sent(some, "vercel")).toEqual([]);
      expect(sent(some, "netlify")).toEqual(["STRIPE_KEY"]);

      const all = await run("--prune", "-y");
      expect(sent(all, "vercel")).toEqual(["PUBLIC_URL"]);
      expect(sent(all, "netlify").sort()).toEqual(["CLERK", "PUBLIC_URL", "STRIPE_KEY"]);
      expect(all.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([expect.stringContaining("/env/OLD_N?")]);
    });

    it("saves only what was applied, with the account it went to", async () => {
      const { run, saved } = await start();
      expect(await run("cloudflare", "--worker", "shop", "-e", "prod", "--save", "--dry-run")).toEqual([]);
      expect(saved()).toEqual([]);
      await run("cloudflare", "--worker", "shop", "-e", "prod", "--save", "-y"); // the variable is empty: looked up
      expect(saved()).toEqual([{ target: "cloudflare", worker: "shop", account: "only", env: "prod" }]);
      await run("cloudflare", "--worker", "shop", "--account", "only", "-e", "prod", "--only", "CLERK", "--save", "-y");
      expect(saved()).toEqual([{ target: "cloudflare", worker: "shop", account: "only", env: "prod", only: "CLERK" }]);
      process.env.CLOUDFLARE_ACCOUNT_ID = "acc1";
      expect((await run("-y")).map((c) => c.url)).toEqual([expect.stringContaining("/accounts/only/")]);
      await run("cloudflare", "--worker", "shop", "-e", "prod", "--save", "-y");
      expect(saved().map((x: { account: string }) => x.account)).toEqual(["only", "acc1"]);
    });

    it("refuses options it could only ignore", async () => {
      const { run, save } = await start();
      save([{ target: "netlify", site: "s", context: "production", env: "prod" }]);
      await expect(run("--only", " , ", "--prune", "-y")).rejects.toThrow(/--only names no variable/);
      await expect(run("netlify", "--site", "s", "-e", "prod", "--only", "", "-y")).rejects.toThrow(/--only names no variable/);
      await expect(run("-e", "staging", "-y")).rejects.toThrow(/its own environment/);
    });
  });
});

describe("sync tokens", () => {
  const saved = { ...process.env };
  beforeEach(() => ["CONVEX_DEPLOY_KEY", "VERCEL_TOKEN", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"].forEach((k) => delete process.env[k]));
  afterEach(() => void (process.env = { ...saved }));

  it("keeps one Convex key per deployment and never uses another deployment's", async () => {
    const { fetch } = backend();
    machine("tokens").use();
    await setup({ url: URL_, name: "mac", bootstrapToken: BOOTSTRAP, fetch });
    const s = await Session.open({ fetch });
    expect(await storeToken(s, "convex", "prod:happy-otter-123|one\n")).toContain("happy-otter-123");
    await storeToken(s, "convex", "dev:tall-fox-1|two");
    expect(await storeToken(s, "vercel", " vcp_token ")).toBe("vercel");
    await expect(storeToken(s, "convex", "project:me:app|x")).rejects.toThrow(/one deployment/);
    // Two lines of input: fetch would refuse the header with an error that prints all of it.
    const torn = await storeToken(s, "cloudflare", "cf_token\nsecond line").catch((e: Error) => e.message);
    expect(torn).toMatch(/line break/);
    expect(torn).not.toContain("cf_token");
    process.env.CLOUDFLARE_API_TOKEN = "cf_token\nsecond line";
    await expect(buildTarget(s, { target: "cloudflare", worker: "w", env: "prod" })).rejects.toThrow(/^CLOUDFLARE_API_TOKEN holds/);

    expect(await convexDeployKey(s, "tall-fox-1")).toBe("dev:tall-fox-1|two");
    process.env.CONVEX_DEPLOY_KEY = "prod:other-cat-9|env";
    expect(await convexDeployKey(s, "happy-otter-123")).toBe("prod:happy-otter-123|one");
    expect(await convexDeployKey(s, "other-cat-9")).toBe("prod:other-cat-9|env");
    await expect(convexDeployKey(s, "not-here-1")).rejects.toThrow(/token set convex/);

    const v = api((c) => (c.method === "GET" ? Response.json({ envs: [] }) : Response.json({ created: [], failed: [] }, { status: 201 })));
    const t = await buildTarget(s, { target: "vercel", project: "shop", env: "prod" }, v.fetch);
    await runSync(new Map([["A_KEY", SECRET]]), t, { yes: true });
    expect(v.writes()[0].headers.authorization).toBe("Bearer vcp_token");
    await expect(buildTarget(s, { target: "heroku" as never, repo: "me/app", env: "prod" })).rejects.toThrow(/unknown sync target/);
  });
});
