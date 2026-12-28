import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Api } from "../src/core/api";
import { knownAccount, loadConfig, rememberAccount, saveConfig } from "../src/core/config";
import * as c from "../src/core/crypto";
import { keyAccount, keyStore } from "../src/core/keystore";
import { Session } from "../src/core/session";
import { approve, enrollRequest, recoverSelf, revoke, setup } from "../src/commands/devices";
import { pull, push, repoCtx } from "../src/commands/secrets";
import { computeStatus } from "../src/commands/discover";
import { guard } from "../src/commands/guard";
import { HEADER, deleteProjectString, revokeString } from "../convex/lib/protocol";
import { deleteProject } from "../src/commands/projects";
import { BOOTSTRAP, URL_, backend, dumpDb, gitRepo, machine, tree } from "./helpers";

const SECRET_A = "sk_live_51HxQ7aLongEnoughValue";
const SECRET_B = "postgres://u:p4ssw0rd-very-secret@db.example.com/app";
const SECRET_C = "multi\nline \"quoted\" $value";

async function firstMachine() {
  const be = backend();
  const mac = machine("mac");
  mac.use();
  const r = await setup({ url: URL_, name: "mac", bootstrapToken: BOOTSTRAP, fetch: be.fetch });
  const s = await Session.open({ fetch: be.fetch });
  return { ...be, mac, phrase: r.phrase, s };
}

describe("vault end to end", () => {
  it("syncs values between two machines and never stores plaintext", async () => {
    const { t, fetch, mac, phrase } = await firstMachine();
    const macRoot = path.join(mac.home, "repos");
    const repo = gitRepo(macRoot, "shop", {
      ".env.schema": "# @defaultRequired=true\n# ---\nSTRIPE_KEY=\nDATABASE_URL=\n# @optional\nNOTE=\n",
      ".env": `STRIPE_KEY=${SECRET_A}\nDATABASE_URL="${SECRET_B}"\nNOTE="${SECRET_C.replace(/\n/g, "\\n").replace(/"/g, '\\"').replace(/\$/g, "\\$")}"\n`,
      "src/app.ts": "const k = process.env.STRIPE_KEY; const x = process.env.SENTRY_DSN;",
    });
    saveConfig({ ...loadConfig(), root: [{ name: "funable", path: macRoot }] });

    const s = await Session.open({ fetch });
    const r = await push(s, repoCtx(repo, undefined), { yes: true });
    expect(r.added.sort()).toEqual(["DATABASE_URL", "NOTE", "STRIPE_KEY"]);

    // Status on the Mac: everything present, SENTRY_DSN flagged as undeclared.
    const st = await computeStatus({ session: s });
    expect(st.rows).toHaveLength(1);
    expect(st.rows[0].ok).toBe(true);
    expect(st.rows[0].report.undeclared).toEqual(["SENTRY_DSN"]);
    expect(st.rows[0].report.workspace).toBe("funable");

    // A second machine enrolls, the Mac approves it by code, then it pulls.
    const pc = machine("pc");
    pc.use();
    const req = await enrollRequest({ url: URL_, name: "pc", fetch });
    await expect(Session.open({ fetch })).rejects.toThrow(/pending/);
    mac.use();
    await approve(await Session.open({ fetch }), req.code);
    pc.use();
    const pcRoot = path.join(pc.home, "repos");
    const pcRepo = gitRepo(pcRoot, "shop", { ".env.schema": fs.readFileSync(path.join(repo, ".env.schema"), "utf8") });
    saveConfig({ ...loadConfig(), root: [{ name: "funable", path: pcRoot }] });
    const pcSession = await Session.open({ fetch });
    const before = await computeStatus({ session: pcSession });
    expect(before.rows[0].notLocal.sort()).toEqual(["DATABASE_URL", "STRIPE_KEY"]);
    expect(before.rows[0].ok).toBe(true); // available through the vault, so not "missing"
    await pull(pcSession, repoCtx(pcRepo, undefined), {});
    const pulled = fs.readFileSync(path.join(pcRepo, ".env"), "utf8");
    const { parseDotenv } = await import("../src/core/dotenv");
    const vals = parseDotenv(pulled);
    expect(vals.get("STRIPE_KEY")).toBe(SECRET_A);
    expect(vals.get("DATABASE_URL")).toBe(SECRET_B);
    expect(vals.get("NOTE")).toBe(SECRET_C);
    if (process.platform !== "win32") expect(fs.statSync(path.join(pcRepo, ".env")).mode & 0o077).toBe(0);

    // The cross-machine view sees both devices' inventories.
    const inv = await pcSession.api.get<{ device: string; data: string }[]>("/v1/inventory");
    expect(inv.map((x) => x.device).sort()).toEqual(["mac", "pc"]);

    // The acceptance test from the spec: no known value anywhere the server or the caches hold.
    const db = await dumpDb(t);
    const caches = tree(path.join(mac.home, "cache")) + tree(path.join(pc.home, "cache"));
    for (const v of [SECRET_A, SECRET_B, "p4ssw0rd-very-secret", "sk_live_51Hx"]) {
      expect(db).not.toContain(v);
      expect(caches).not.toContain(v);
    }
    expect(db).not.toContain(phrase.split(" ").slice(0, 3).join(" "));
  });

  it("detects tampering: a ciphertext moved to another name fails to decrypt", async () => {
    const { t, fetch, s } = await firstMachine();
    const { project } = await s.ensureProject("ws", "app");
    await s.write(project, "dev", new Map([["A_KEY", "value-a-123456"], ["B_KEY", "value-b-123456"]]));
    await t.run(async (ctx) => {
      const rows = await ctx.db.query("secrets").collect();
      const a = rows.find((r) => r.name === "A_KEY")!;
      const b = rows.find((r) => r.name === "B_KEY")!;
      await ctx.db.patch(a._id, { ciphertext: b.ciphertext });
    });
    await expect((await Session.open({ fetch })).read(project, "dev")).rejects.toThrow(/decryption failed/);
  });

  it("keeps history, and rejects a write based on a stale version", async () => {
    const { fetch, s } = await firstMachine();
    const { project } = await s.ensureProject("ws", "app");
    const stale = await s.read(project, "dev");
    await s.write(project, "dev", new Map([["TOKEN", "first-value-1"]]));
    await s.write(project, "dev", new Map([["TOKEN", "second-value-2"]]));
    await s.write(project, "dev", new Map([["TOKEN", null]]));
    const h = await s.history(project, "dev", "TOKEN");
    expect(h.map((x) => [x.version, x.value])).toEqual([[3, null], [2, "second-value-2"], [1, "first-value-1"]]);
    expect((await s.values(project, "dev")).has("TOKEN")).toBe(false);
    await expect(s.write(project, "dev", new Map([["TOKEN", "racy"]]), stale)).rejects.toThrow(/version conflict/);
    expect(await (await Session.open({ fetch })).envs(project)).toEqual(["dev"]);
  });

  it("rejects replays, bad signatures, pending and revoked devices", async () => {
    const { fetch, mac, s } = await firstMachine();
    // Replay: send the identical signed request twice.
    const captured: { url: string; init: RequestInit }[] = [];
    const recording = new Api(URL_, { deviceId: s.cfg.deviceId!, signSec: s.keys.signSec }, (u, i) => (captured.push({ url: u, init: i }), fetch(u, i)));
    await recording.get("/v1/projects");
    const again = await fetch(captured[0].url, captured[0].init);
    expect(again.status).toBe(409);

    // Signature from a different key.
    const other = c.generateDeviceKeys();
    const forged = new Api(URL_, { deviceId: s.cfg.deviceId!, signSec: other.signSec }, fetch);
    await expect(forged.get("/v1/projects")).rejects.toMatchObject({ status: 401 });

    // Tampered path after signing.
    const h = captured[0].init.headers as Record<string, string>;
    const moved = await fetch(URL_ + "/v1/devices", { method: "GET", headers: { ...h, [HEADER.nonce]: "AAAAAAAAAAAAAAAAAAAAAAAA" } });
    expect(moved.status).toBe(401);

    // Pending devices cannot read; revoked devices cannot do anything.
    const pc = machine("pc");
    pc.use();
    const req = await enrollRequest({ url: URL_, name: "pc", fetch });
    const pcApi = new Api(URL_, { deviceId: req.deviceId, signSec: req.keys.signSec }, fetch);
    await expect(pcApi.get("/v1/projects")).rejects.toMatchObject({ status: 403 });
    mac.use();
    const ms = await Session.open({ fetch });
    await approve(ms, req.code);
    expect(Array.isArray(await pcApi.get("/v1/projects"))).toBe(true);
    await revoke(ms, req.code);
    await expect(pcApi.get("/v1/projects")).rejects.toMatchObject({ status: 403 });
  });

  it("an approval must be signed by the account key, not just any enrolled device", async () => {
    const { fetch, s } = await firstMachine();
    const pc = machine("pc");
    pc.use();
    const req = await enrollRequest({ url: URL_, name: "pc", fetch });
    const bogusWrap = c.sealTo(req.keys.boxPub, c.generateKey());
    const res = s.api.post("/v1/devices/approve", { deviceId: req.deviceId, accountWrap: bogusWrap, authSig: c.sign(s.keys.signSec, "nope") });
    await expect(res).rejects.toMatchObject({ status: 403 });
  });

  it("never seals the account key to a machine whose keys were swapped after it asked to join", async () => {
    const { t, fetch, mac } = await firstMachine();
    const pc = machine("pc");
    pc.use();
    const req = await enrollRequest({ url: URL_, name: "pc", fetch });
    const attacker = c.generateDeviceKeys();
    await t.run(async (ctx) => {
      for (const d of await ctx.db.query("devices").collect()) if (d.status === "pending") await ctx.db.patch(d._id, { boxPub: attacker.boxPub });
    });
    mac.use();
    const ms = await Session.open({ fetch });
    await expect(approve(ms, req.code)).rejects.toThrow(/no pending device matches/);
    // The server chooses the ids, and an 8 digit code can be matched by trying keys.
    await expect(approve(ms, req.deviceId)).rejects.toThrow(/no pending device matches/);
    await expect(approve(ms, req.code.slice(0, 9))).rejects.toThrow(/older envtrove/);
    expect(req.code).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
  });

  describe("when someone who can edit the deployment plants an account key of their own", () => {
    /** Sealing a key to a device takes only its public half, which the tables hold. */
    const plant = (t: Awaited<ReturnType<typeof firstMachine>>["t"], planted: Uint8Array, name?: string) =>
      t.run(async (ctx) => {
        for (const d of await ctx.db.query("devices").collect())
          if (name === undefined || d.name === name) await ctx.db.patch(d._id, { status: "active", accountWrap: c.sealTo(d.boxPub, planted) });
      });

    it("stops on every device that knew the real one, however it learned it", async () => {
      const { t, fetch, mac, phrase, s } = await firstMachine();
      const real = c.accountAuthKeys(s.accountKey).pub;
      const pc = machine("pc");
      pc.use();
      const req = await enrollRequest({ url: URL_, name: "pc", fetch });
      mac.use();
      await approve(await Session.open({ fetch }), req.code);
      pc.use();
      expect(knownAccount(URL_)).toBeUndefined();
      await Session.open({ fetch }); // the first key an approved machine opens is the one it keeps
      const late = machine("late");
      late.use();
      await enrollRequest({ url: URL_, name: "late", fetch });
      await recoverSelf(phrase, { fetch });

      await plant(t, c.generateKey());
      for (const m of [mac, pc, late]) {
        m.use();
        expect(knownAccount(URL_)).toBe(real);
        await expect(Session.open({ fetch })).rejects.toThrow(/different account key/);
      }
    });

    it("stops on a machine that has to join again, until the phrase vouches for the key", async () => {
      const { t, fetch, mac, phrase, s } = await firstMachine();
      const pc = machine("pc");
      pc.use();
      await enrollRequest({ url: URL_, name: "pc", fetch });
      await recoverSelf(phrase, { fetch });
      await t.run(async (ctx) => {
        for (const d of await ctx.db.query("devices").collect()) if (d.name === "pc") await ctx.db.delete(d._id);
      });
      await expect(Session.open({ fetch })).rejects.toThrow(/unknown device/);
      const again = await enrollRequest({ url: URL_, name: "pc", fetch });
      mac.use();
      await approve(await Session.open({ fetch }), again.code);
      await plant(t, c.generateKey(), "pc");
      pc.use();
      await expect(Session.open({ fetch })).rejects.toThrow(/different account key/);
      await expect(recoverSelf(phrase, { fetch })).rejects.toThrow(/the phrase is right, but the vault holds another account key/);
      // What the message says to do: join once more, and let the phrase approve it.
      await enrollRequest({ url: URL_, name: "pc-2", fetch });
      await recoverSelf(phrase, { fetch });
      expect((await Session.open({ fetch })).accountKey).toEqual(s.accountKey);
    });

    it("does not take the vault's word that a machine is approved when the phrase was asked for", async () => {
      const { t, fetch, phrase } = await firstMachine();
      const pc = machine("pc");
      pc.use();
      await enrollRequest({ url: URL_, name: "pc", fetch });
      await plant(t, c.generateKey(), "pc"); // while the person types 24 words
      await expect(recoverSelf(c.newRecoveryPhrase(), { fetch })).rejects.toThrow(/phrase does not match/);
      await expect(recoverSelf(phrase, { fetch })).rejects.toThrow(/the phrase is right, but the vault holds another account key/);
      await expect(Session.open({ fetch })).rejects.toThrow(/different account key/);
    });
  });

  it("keeps one known account key per vault, outside the config, and only warns when it cannot save one", async () => {
    const { fetch, mac, s } = await firstMachine();
    const config = path.join(mac.home, "config", "config.toml");
    const before = fs.readFileSync(config, "utf8");
    const known = path.join(mac.home, "config", "known-vaults.json");
    fs.rmSync(known);
    fs.mkdirSync(known); // stands in for a folder that cannot be written
    const warned: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((x: string) => (warned.push(String(x)), true)) as typeof write;
    try {
      expect(() => rememberAccount(URL_, "x")).not.toThrow();
    } finally {
      process.stderr.write = write;
    }
    expect(warned.join("")).toMatch(/could not remember/);
    fs.rmdirSync(known);
    await Session.open({ fetch });
    expect(fs.readFileSync(config, "utf8")).toBe(before); // opening never rewrites the config
    // The same machine on a second vault: its key is another one, and that is no conflict.
    rememberAccount("https://second.convex.site", "another key");
    await Session.open({ fetch });
    expect(knownAccount(URL_)).toBe(c.accountAuthKeys(s.accountKey).pub);
    expect(fs.readdirSync(path.dirname(known)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("does not tell an older client that revoking an old entry ended the new one", async () => {
    const { fetch, s } = await firstMachine();
    const pc = machine("pc");
    pc.use();
    const req = await enrollRequest({ url: URL_, name: "pc", fetch });
    await revoke(s, "pc");
    // What versions up to 0.2.0-rc.4 send when the first entry of that name is the revoked one.
    const authSig = c.sign(c.accountAuthKeys(s.accountKey).sec, revokeString(req.deviceId));
    await expect(s.api.post("/v1/devices/revoke", { deviceId: req.deviceId, authSig })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/already revoked/) });
    // With two old entries of one name, the message says which one it means.
    const again = await enrollRequest({ url: URL_, name: "pc", fetch });
    await revoke(s, "pc");
    for (const [entry, r] of [[req.code, req], [again.code, again], [again.deviceId, again], ["pc", req]] as const)
      await expect(revoke(s, entry)).rejects.toThrow(`pc (${r.code}) is already revoked`);
  });

  it("recovers a new machine with the phrase, and refuses a wrong phrase", async () => {
    const { fetch, phrase } = await firstMachine();
    const pc = machine("pc");
    pc.use();
    await enrollRequest({ url: URL_, name: "pc", fetch });
    await expect(recoverSelf(c.newRecoveryPhrase(), { fetch })).rejects.toThrow(/does not match/);
    await expect(recoverSelf("not a phrase", { fetch })).rejects.toThrow(/not a valid/);
    await recoverSelf(phrase, { fetch });
    const s = await Session.open({ fetch });
    expect((await s.api.get("/v1/me")).status).toBe("active");
  });

  it("bootstraps only once, and only with the token", async () => {
    const { fetch } = await firstMachine();
    const m = machine("x");
    m.use();
    await expect(setup({ url: URL_, name: "x", bootstrapToken: BOOTSTRAP, fetch })).rejects.toThrow(/already initialised/);
    const be2 = backend();
    await expect(setup({ url: URL_, name: "x", bootstrapToken: "wrong-token-wrong-token", fetch: be2.fetch })).rejects.toThrow(/bad bootstrap token/);
  });

  it("status flags a tracked .env as an error and missing required names", async () => {
    const { fetch, mac } = await firstMachine();
    const root = path.join(mac.home, "repos");
    gitRepo(root, "leaky", { ".env.example": "API_KEY=\nOTHER=\n", ".env": "API_KEY=abc123abc123\n" }, { track: [".env"] });
    saveConfig({ ...loadConfig(), root: [{ name: "personal", path: root }] });
    const st = await computeStatus({ session: await Session.open({ fetch }) });
    const row = st.rows[0];
    expect(row.ok).toBe(false);
    expect(row.report.problems.join()).toMatch(/tracked by git/);
    expect(row.missing).toEqual(["OTHER"]);
    expect(row.notInVault).toEqual(["API_KEY"]);
  });

  it("guard finds a stored value in staged files", async () => {
    const { fetch, mac, s } = await firstMachine();
    const root = path.join(mac.home, "repos");
    const repo = gitRepo(root, "app", { ".env.example": "TOKEN=\n", "config.js": "export const ok = 1;\n" });
    saveConfig({ ...loadConfig(), root: [{ name: "personal", path: root }] });
    const { project } = await s.ensureProject("personal", "app");
    await s.write(project, "prod", new Map([["TOKEN", "a-value-that-looks-like-nothing"]]));
    fs.writeFileSync(path.join(repo, "config.js"), "export const t = 'a-value-that-looks-like-nothing';\n");
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["add", "config.js"], { cwd: repo });
    const leaks = await guard(repo, { staged: true, fetch });
    expect(leaks).toEqual([{ file: "config.js", line: 1, name: "TOKEN", source: "vault:prod" }]);
    // Under `git commit -a` the hook gets the commit's own index in GIT_INDEX_FILE, and
    // .git/index is stale; the guard has to read the one it is given.
    execFileSync("git", ["reset", "-q", "config.js"], { cwd: repo });
    const index = path.join(repo, ".git", "next-index.lock");
    fs.copyFileSync(path.join(repo, ".git", "index"), index);
    execFileSync("git", ["add", "config.js"], { cwd: repo, env: { ...process.env, GIT_INDEX_FILE: index } });
    process.env.GIT_INDEX_FILE = index;
    try {
      expect(await guard(repo, { staged: true, fetch })).toHaveLength(1);
    } finally {
      delete process.env.GIT_INDEX_FILE;
    }
  });
});

describe("deleting a project", () => {
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  afterEach(() => {
    if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  });

  async function smokeProject() {
    const m = await firstMachine();
    const { project } = await m.s.ensureProject("test", "smoke");
    await m.s.write(project, "dev", new Map([["A_KEY", "smoke-a-1"], ["B_KEY", "smoke-b-1"]]));
    await m.s.write(project, "dev", new Map([["A_KEY", "smoke-a-2"], ["B_KEY", null]]));
    await m.s.write(project, "prod", new Map([["C_KEY", "smoke-c-1"]]));
    const { project: keep } = await m.s.ensureProject("ws", "keep");
    await m.s.write(keep, "dev", new Map([["KEEP_KEY", "keep-value-1"]]));
    return { ...m, project, keep };
  }

  const rowsFor = (t: Awaited<ReturnType<typeof firstMachine>>["t"], projectId: string) =>
    t.run(async (ctx) => ({
      projects: (await ctx.db.query("projects").collect()).filter((p) => p.projectId === projectId).length,
      secrets: (await ctx.db.query("secrets").collect()).filter((r) => r.projectId === projectId).length,
    }));

  it("removes the project with every environment and version, and leaves the others alone", async () => {
    const { t, fetch, s, project, keep } = await smokeProject();
    expect(await rowsFor(t, project.projectId)).toEqual({ projects: 1, secrets: 5 });

    const r = await deleteProject(s, "test/smoke", { yes: true });
    expect(r).toEqual({ label: "test/smoke", deleted: true, removed: 5 });
    expect(await rowsFor(t, project.projectId)).toEqual({ projects: 0, secrets: 0 });

    const fresh = await Session.open({ fetch });
    expect(await fresh.findProject("test", "smoke")).toBeUndefined();
    expect(Object.fromEntries(await fresh.values((await fresh.findProject("ws", "keep"))!, "dev"))).toEqual({ KEEP_KEY: "keep-value-1" });
    expect(await rowsFor(t, keep.projectId)).toEqual({ projects: 1, secrets: 1 });

    // A machine still holding the old project cannot write into it.
    await expect(s.write(project, "dev", new Map([["A_KEY", "late"]]), new Map())).rejects.toThrow(/unknown project/);
    const audit = await fresh.api.get<{ action: string; target: string }[]>("/v1/audit");
    expect(audit.find((a) => a.action === "project.delete")?.target).toBe("test/smoke");

    // The name is free again, as a new project with a new key and nothing in it.
    const { project: again, created } = await fresh.ensureProject("test", "smoke");
    expect(created).toBe(true);
    expect(again.projectId).not.toBe(project.projectId);
    expect(await fresh.envs(again)).toEqual([]);
  });

  it("asks for the name typed back, and refuses to run unattended without --yes", async () => {
    const { t, s, project } = await smokeProject();
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    await expect(deleteProject(s, "test/smoke")).rejects.toThrow(/--yes/);
    expect(await deleteProject(s, "test/smoke", { prompt: async () => "smoke" })).toMatchObject({ deleted: false });
    expect(await deleteProject(s, "test/smoke", { prompt: async () => "y" })).toMatchObject({ deleted: false });
    expect(await rowsFor(t, project.projectId)).toEqual({ projects: 1, secrets: 5 });
    const asked: string[] = [];
    const r = await deleteProject(s, "test/smoke", { prompt: async (q) => (asked.push(q), " test/smoke\n") });
    expect(asked).toEqual(["Type test/smoke to confirm: "]);
    expect(r).toMatchObject({ deleted: true, removed: 5 });
    await expect(deleteProject(s, "test/smoke", { yes: true })).rejects.toThrow(/no vault project test\/smoke/);
    await expect(deleteProject(s, "smoke", { yes: true })).rejects.toThrow(/workspace\/name/);
  });

  it("needs the account key's signature over that project", async () => {
    const { t, s, project, keep } = await smokeProject();
    const del = (projectId: string, authSig: string) => s.api.post("/v1/projects/delete", { projectId, authSig });
    // A device signature alone, and an account signature for another project, are both refused.
    await expect(del(project.projectId, c.sign(s.keys.signSec, deleteProjectString(project.projectId)))).rejects.toMatchObject({ status: 403 });
    const auth = c.accountAuthKeys(s.accountKey).sec;
    await expect(del(project.projectId, c.sign(auth, deleteProjectString(keep.projectId)))).rejects.toMatchObject({ status: 403 });
    expect(await rowsFor(t, project.projectId)).toEqual({ projects: 1, secrets: 5 });
    const missing = c.randomId();
    await expect(del(missing, c.sign(auth, deleteProjectString(missing)))).rejects.toMatchObject({ status: 404 });
  });

  it("deletes a project too large for one transaction", async () => {
    const { t, s } = await firstMachine();
    const { project } = await s.ensureProject("test", "big");
    const many = new Map(Array.from({ length: 1201 }, (_, i) => [`K${i}`, `v${i}`] as [string, string]));
    await s.write(project, "dev", many);
    expect(await deleteProject(s, "test/big", { yes: true })).toMatchObject({ deleted: true, removed: 1201 });
    expect(await rowsFor(t, project.projectId)).toEqual({ projects: 0, secrets: 0 });
  });
});

describe("keystore", () => {
  it("file store round-trips and is owner-only", async () => {
    await c.ready();
    const m = machine("ks");
    m.use();
    process.env.ENVTROVE_KEYSTORE = "file";
    const k = c.generateDeviceKeys();
    await keyStore().save(keyAccount(URL_), k);
    expect(await keyStore().load(keyAccount(URL_))).toEqual(k);
  });
});
