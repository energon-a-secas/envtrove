// Read-only CI tokens: what one can read, everything it cannot do, and the commands that use it.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import router from "../convex/http";
import { HEADER, ciString } from "../convex/lib/protocol";
import { Api } from "../src/core/api";
import { parseToken, readWithToken } from "../src/core/ci";
import * as c from "../src/core/crypto";
import { Session } from "../src/core/session";
import { create, fromToken, maskCommands } from "../src/commands/ci";
import { revoke, setup, type DeviceRow } from "../src/commands/devices";
import { deleteProject } from "../src/commands/projects";
import { BOOTSTRAP, URL_, backend, dumpDb, gitRepo, machine } from "./helpers";

const PROD = "sk_live_51HxQ7aProductionValue";
const DEV = "sk_test_51HxQ7aDevelopmentValue";
const CERT = "-----BEGIN KEY-----\nMIIEvQIBADANBgkq%hkiG9w0\n==\n-----END KEY-----";

afterEach(() => {
  delete process.env.ENVTROVE_TOKEN;
  delete process.env.GITHUB_ACTIONS;
});

/** A vault with ws/app (dev and prod) and ws/other, and a token for ws/app [prod]. */
async function vault(url = URL_) {
  const be = backend();
  const mac = machine("ci-mac");
  mac.use();
  await setup({ url, name: "mac", bootstrapToken: BOOTSTRAP, fetch: be.fetch });
  const s = await Session.open({ fetch: be.fetch });
  const { project } = await s.ensureProject("ws", "app");
  await s.write(project, "prod", new Map<string, string | null>([["STRIPE_KEY", "old"], ["GONE", "x"]]));
  await s.write(project, "prod", new Map<string, string | null>([["STRIPE_KEY", PROD], ["CERT", CERT], ["GONE", null]]));
  await s.write(project, "dev", new Map([["STRIPE_KEY", DEV]]));
  const other = (await s.ensureProject("ws", "other")).project;
  await s.write(other, "prod", new Map([["OTHER", "another project's value"]]));
  const token = await create(s, "deploy", { workspace: "ws", projectName: "app", env: "prod" });
  const row = async () => (await s.api.get<DeviceRow[]>("/v1/devices")).find((d) => d.name === "deploy")!;
  return { ...be, mac, s, project, other, token, row };
}

/** The API as someone holding the token could call it. */
function asToken(token: string, fetch: ConstructorParameters<typeof Api>[2]) {
  const t = parseToken(token);
  return new Api(t.url, { deviceId: t.id, signSec: c.ciKeys(t.seed).signSec }, fetch);
}

describe("CI tokens", () => {
  it("read the current values of their own environment", async () => {
    const { fetch, token, t, row } = await vault();
    const r = await readWithToken(token, { fetch });
    expect({ ...r, values: Object.fromEntries(r.values) }).toEqual({ workspace: "ws", projectName: "app", env: "prod", values: { STRIPE_KEY: PROD, CERT } });
    expect(await row()).toMatchObject({ kind: "ci", status: "active", scope: { project: "ws/app", env: "prod" } });

    // The vault stores neither the token, nor its seed, nor a value.
    const db = await dumpDb(t);
    const { seed } = parseToken(token);
    for (const x of [token, c.toB64(seed), c.toB64(c.ciKeys(seed).wrapKey), PROD, DEV, "BEGIN KEY"]) expect(db).not.toContain(x);
  });

  it("are refused on every other route", async () => {
    const { t, fetch, token, project } = await vault();
    const api = asToken(token, fetch);
    const open = ["/v1/health", "/v1/bootstrap", "/v1/enroll"]; // no signature at all, so no identity to refuse
    const rest = router.getRoutes().filter(([p, method]) => method !== "OPTIONS" && !open.includes(p) && p !== "/v1/ci/secrets");
    expect(rest.length).toBeGreaterThan(12);
    const before = await dumpDb(t);
    for (const [p, method] of rest) {
      const q = `?projectId=${project.projectId}&env=prod&name=STRIPE_KEY`;
      const res = method === "GET" ? api.get(p + q) : api.post(p, { projectId: project.projectId, env: "prod", writes: [{ name: "STRIPE_KEY", version: 3, ciphertext: null }], data: "{}" });
      await expect(res, `${method} ${p}`).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/CI token can only read/) });
    }
    expect(await dumpDb(t)).toBe(before);
    // Asking for something else on its own route changes nothing: the scope is the vault's.
    expect(await api.get(`/v1/ci/secrets?projectId=${project.projectId}&env=dev`)).toMatchObject({ env: "prod" });
  });

  it("have a route no machine can use, and requests that cannot be replayed", async () => {
    const { s, fetch, token } = await vault();
    await expect(s.api.get("/v1/ci/secrets")).rejects.toMatchObject({ status: 403 });
    let sent: RequestInit | undefined;
    await asToken(token, (u, i) => ((sent = i), fetch(u, i))).get("/v1/ci/secrets");
    expect((await fetch(URL_ + "/v1/ci/secrets", sent!)).status).toBe(409);
    const headers = { ...(sent!.headers as Record<string, string>), [HEADER.nonce]: "AAAAAAAAAAAAAAAAAAAAAAAA" };
    expect((await fetch(URL_ + "/v1/ci/secrets", { ...sent, headers })).status).toBe(401);
  });

  it("need the account key to make, for exactly the scope that was signed", async () => {
    const { s, project } = await vault();
    const keys = c.ciKeys(c.generateKey());
    const keyWrap = c.aeadEncrypt(keys.wrapKey, s.projectKey(project), c.aad.ci(project.projectId, "ws", "app", "dev"));
    const body = { name: "sneaky", signPub: keys.signPub, projectId: project.projectId, env: "dev", keyWrap };
    const text = ciString(body.name, body.signPub, body.projectId, body.env, keyWrap);
    const byDevice = c.sign(s.keys.signSec, text);
    await expect(s.api.post("/v1/ci", { ...body, authSig: byDevice })).rejects.toMatchObject({ status: 403 });
    const authSig = c.sign(c.accountAuthKeys(s.accountKey).sec, text);
    for (const changed of [{ env: "prod" }, { name: "other" }, { signPub: c.generateDeviceKeys().signPub }, { projectId: c.randomId() }])
      await expect(s.api.post("/v1/ci", { ...body, ...changed, authSig })).rejects.toMatchObject({ status: 403 });
    const { deviceId } = await s.api.post<{ deviceId: string }>("/v1/ci", { ...body, authSig });
    // The same signed request, seen by another machine, cannot undo a revocation.
    await revoke(s, deviceId);
    await expect(s.api.post("/v1/ci", { ...body, authSig })).rejects.toMatchObject({ status: 409 });
  });

  it("notice a vault that changes their scope, their key or their project's name", async () => {
    const { t, s, fetch, token, row, project, other } = await vault();
    const id = (await row()).id;
    const second = await create(s, "second", { workspace: "ws", projectName: "app", env: "dev" });
    const patch = (fields: Record<string, unknown>) =>
      t.run(async (ctx) => {
        const d = (await ctx.db.query("devices").collect()).find((x) => x._id === id)!;
        await ctx.db.patch(d._id, { ci: { ...d.ci!, ...fields } });
        return d.ci!;
      });
    const good = await patch({ env: "dev" });
    await expect(readWithToken(token, { fetch })).rejects.toThrow(/decryption failed/);
    await patch({ ...good, projectId: other.projectId });
    await expect(readWithToken(token, { fetch })).rejects.toThrow(/decryption failed/);
    const theirs = await t.run(async (ctx) => (await ctx.db.query("devices").collect()).find((x) => x.name === "second")!.ci!.keyWrap);
    await patch({ ...good, keyWrap: theirs });
    await expect(readWithToken(token, { fetch })).rejects.toThrow(/decryption failed/);
    await patch(good);
    expect((await readWithToken(token, { fetch })).values.get("STRIPE_KEY")).toBe(PROD);
    expect((await readWithToken(second, { fetch })).values.get("STRIPE_KEY")).toBe(DEV);
    // The names go into log lines and the header of a pulled .env, so they are checked too.
    await t.run(async (ctx) => {
      const p = (await ctx.db.query("projects").collect()).find((x) => x.projectId === project.projectId)!;
      await ctx.db.patch(p._id, { workspace: "ws\nNODE_OPTIONS=--require=/tmp/x" });
    });
    await expect(readWithToken(token, { fetch })).rejects.toThrow(/decryption failed/);
  });

  it("stop when revoked, and their name can be used again", async () => {
    const { t, s, fetch, token } = await vault();
    await expect(create(s, "deploy", { workspace: "ws", projectName: "app", env: "dev" })).rejects.toThrow(/already in use/);
    await expect(create(s, "mac", { workspace: "ws", projectName: "app", env: "dev" })).rejects.toThrow(/already in use/);
    await revoke(s, "deploy");
    await expect(readWithToken(token, { fetch })).rejects.toMatchObject({ status: 403, message: "device revoked" });
    const wraps = () => t.run(async (ctx) => (await ctx.db.query("devices").collect()).filter((d) => d.ci).map((d) => [d.status, d.ci!.keyWrap !== undefined]));
    expect(await wraps()).toEqual([["revoked", false]]);
    await expect(revoke(s, "deploy")).rejects.toThrow(/already revoked/);
    // Revoking by name ends the one in use, not the old one that had it.
    const next = await create(s, "deploy", { workspace: "ws", projectName: "app", env: "prod" });
    expect((await readWithToken(next, { fetch })).values.size).toBe(2);
    await revoke(s, "deploy");
    await expect(readWithToken(next, { fetch })).rejects.toMatchObject({ status: 403 });
    expect(await wraps()).toEqual([["revoked", false], ["revoked", false]]);
  });

  it("end with their project, and no others do", async () => {
    const { s, fetch, token, row } = await vault();
    const kept = await create(s, "kept", { workspace: "ws", projectName: "other", env: "prod" });
    await deleteProject(s, "ws/app", { yes: true });
    await expect(readWithToken(token, { fetch })).rejects.toMatchObject({ status: 403 });
    expect(await row()).toMatchObject({ status: "revoked", scope: { project: null, env: "prod" } });
    expect((await readWithToken(kept, { fetch })).values.get("OTHER")).toBe("another project's value");
  });

  it("are only made for an environment with something in it", async () => {
    const { s } = await vault();
    const at = { workspace: "ws", projectName: "app", env: "staging" };
    await expect(create(s, "x", at)).rejects.toThrow("ws/app has no variables in staging; it has some in dev, prod");
    await expect(create(s, "x", { ...at, projectName: "typo" })).rejects.toThrow(/no vault project ws\/typo/);
    await expect(create(s, "bad name", { ...at, env: "prod" })).rejects.toThrow(/names use letters/);
  });

  it("are refused when damaged, without being quoted, and never mixed with another environment", async () => {
    const { fetch, token } = await vault();
    for (const bad of ["", "nope", token.slice(0, -40), token.replace("envtrove_ci_", ""), "envtrove_ci_e30"]) {
      const msg = await readWithToken(bad, { fetch }).then(() => "", (e: Error) => e.message);
      expect(msg).toMatch(/not a whole envtrove CI token/);
      if (bad) expect(msg).not.toContain(bad);
    }
    expect((await readWithToken(`${token}\n`, { fetch })).env).toBe("prod");
    process.env.ENVTROVE_TOKEN = token;
    await expect(fromToken("dev", { fetch })).rejects.toThrow("ENVTROVE_TOKEN reads ws/app [prod], not dev");
    expect((await fromToken("prod", { fetch }))!.values.size).toBe(2);
    // GitHub passes an empty string for a secret that is missing: never fall back to this machine's own access.
    process.env.ENVTROVE_TOKEN = "";
    await expect(fromToken(undefined, { fetch })).rejects.toThrow(/ENVTROVE_TOKEN is empty/);
    process.env.ENVTROVE_TOKEN = token;
    machine("ci-runner").use();
    await expect(Session.open({ fetch })).rejects.toThrow(/ENVTROVE_TOKEN works with `run`, `pull`, `get` and `ci mask` only/);
  });

  it("hide values line by line in a GitHub Actions log", () => {
    const { lines, short } = maskCommands(new Map([["KEY", PROD], ["CERT", CERT], ["PORT", "8080"], ["EMPTY", ""], ["CRLF", "first line\r\nsecond line"]]));
    expect(lines).toEqual([
      `::add-mask::${PROD}`,
      "::add-mask::-----BEGIN KEY-----",
      "::add-mask::MIIEvQIBADANBgkq%25hkiG9w0",
      "::add-mask::-----END KEY-----",
      "::add-mask::first line",
      "::add-mask::second line",
    ]);
    expect(short).toEqual(["CERT", "PORT"]);
  });
});

describe("the commands in a CI job", () => {
  it("run, get, pull and mask with nothing but the token", async () => {
    // A real server, so the real command runs in a process of its own with a home folder that has no machine in it.
    let forward: ((req: http.IncomingMessage, body: Buffer) => Promise<Response>) | undefined;
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const x of req) chunks.push(x as Buffer);
      const r = await forward!(req, Buffer.concat(chunks));
      res.writeHead(r.status, { "content-type": "application/json" }).end(await r.text());
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const { fetch, token } = await vault(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      forward = (req, body) => fetch(URL_ + req.url, { method: req.method, headers: req.headers as Record<string, string>, body: body.length ? body.toString() : undefined });
      const runner = machine("ci-job");
      const repo = gitRepo(runner.home, "app", { ".envtrove.json": '{"workspace":"ws","project":"app","env":"dev"}' });
      const cli = (args: string[], env: Record<string, string> = {}, cwd = repo) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const root = path.resolve(__dirname, "..");
          const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), path.join(root, "src/cli.ts"), ...args], {
            cwd,
            env: { ...process.env, ENVTROVE_HOME: runner.home, ENVTROVE_KEYSTORE: "", ENVTROVE_TOKEN: token, GITHUB_ACTIONS: "", ...env },
          });
          let stdout = "", stderr = "";
          child.stdout.on("data", (d) => (stdout += d));
          child.stderr.on("data", (d) => (stderr += d));
          child.on("error", reject).on("close", (code) => resolve({ code, stdout, stderr }));
        });

      const show = path.join(runner.home, "show.cjs");
      fs.writeFileSync(show, "console.log(JSON.stringify([process.env.STRIPE_KEY, process.env.ENVTROVE_TOKEN ?? null])); process.exit(3);");
      const ran = await cli(["run", "--", "node", show]);
      expect(ran).toMatchObject({ code: 3, stderr: "envtrove: using ENVTROVE_TOKEN, ws/app [prod], 2 variable(s)\n" });
      expect(JSON.parse(ran.stdout)).toEqual([PROD, null]);

      expect(await cli(["get", "STRIPE_KEY", "-e", "prod"])).toMatchObject({ code: 0, stdout: PROD });
      expect(await cli(["get", "STRIPE_KEY", "-e", "dev"])).toMatchObject({ code: 2, stdout: "" });
      expect((await cli(["get", "NOPE"])).stderr).toContain("NOPE is not set in prod");

      expect(await cli(["pull"])).toMatchObject({ code: 0 });
      expect(fs.readFileSync(path.join(repo, ".env"), "utf8")).toContain(`STRIPE_KEY=${PROD}`);
      expect((await cli(["pull", "--all"])).stderr).toMatch(/reads one project/);

      // A build folder with no .git: only on request, since nothing there keeps the file out of git.
      const loose = path.join(runner.home, "loose");
      fs.mkdirSync(loose);
      expect((await cli(["pull"], {}, loose)).stderr).toMatch(/being in no git repo/);
      expect(await cli(["pull", "--force"], {}, loose)).toMatchObject({ code: 0 });
      expect(fs.readFileSync(path.join(loose, ".env"), "utf8")).toContain(`STRIPE_KEY=${PROD}`);

      const elsewhere = await cli(["ci", "mask"]);
      expect(elsewhere).toMatchObject({ code: 2, stdout: "" });
      const masked = await cli(["ci", "mask"], { GITHUB_ACTIONS: "true" });
      expect(masked.stdout.split("\n")).toContain(`::add-mask::${PROD}`);
      expect(masked.stderr).toContain("too short: CERT");
      expect(masked.stderr).not.toContain(PROD);

      // Nothing that writes, or reads more, runs on a token.
      for (const args of [["set", "STRIPE_KEY"], ["ls"], ["devices"], ["ci", "create", "more", "-e", "prod"]]) {
        const r = await cli(args);
        expect(r).toMatchObject({ code: 2, stdout: "" });
        expect(r.stderr).toMatch(/works with `run`, `pull`, `get` and `ci mask` only/);
      }
      expect(fs.readdirSync(runner.home).sort()).toEqual(["app", "loose", "show.cjs"]); // no key, config or cache left behind
    } finally {
      server.close();
    }
  });
});
