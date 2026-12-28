// The desktop app's bridge: every operation against the in-process backend, the line protocol
// through a real child process, and the rule that no result but `reveal` carries a value.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { handle } from "../src/app/bridge";
import { RelayStore, parseKeys } from "../src/app/relay";
import { generateDeviceKeys, ready } from "../src/core/crypto";
import { create as createCiToken } from "../src/commands/ci";
import { saveConfig } from "../src/core/config";
import { Session } from "../src/core/session";
import { BOOTSTRAP, URL_, backend, dumpDb, gitRepo, machine } from "./helpers";

const SECRET = "sk_live_bridge_value_0123456789";
const SECRET2 = "sk_live_bridge_second_9876543210";

describe("bridge operations", () => {
  it("sets up, browses, reveals, pulls, restores, enrolls and revokes, with values only in reveal", async () => {
    const { t, fetch } = backend();
    const ctx = { fetch };
    const results: string[] = [];
    const call = async (op: string, args: Record<string, unknown> = {}) => {
      const r = await handle({ op, args }, ctx);
      if (op !== "reveal") results.push(JSON.stringify(r));
      return r;
    };
    const ok = async (op: string, args: Record<string, unknown> = {}) => {
      const r = await call(op, args);
      if (!r.ok) throw new Error(`${op}: ${r.error}`);
      return r.data as any;
    };

    const a = machine("bridge-a");
    a.use();
    expect(await ok("state")).toEqual({ status: "none" });
    expect(await call("projects")).toMatchObject({ ok: false, code: "not-set-up" });

    const made = await ok("setup", { url: URL_, bootstrapToken: BOOTSTRAP, name: "mac" });
    expect(made.phrase.split(" ")).toHaveLength(24);
    results.pop(); // the phrase is meant to be shown once; it is not a value
    expect(await call("setup", { url: URL_, bootstrapToken: BOOTSTRAP })).toMatchObject({ ok: false, code: "bad-request" });
    expect(await ok("state")).toMatchObject({ status: "active", deviceName: "mac" });

    const set1 = await ok("set", { workspace: "personal", project: "shop", env: "dev", name: "STRIPE_KEY", value: SECRET });
    expect(set1).toMatchObject({ version: 1, createdProject: true });
    await ok("set", { projectId: set1.projectId, env: "dev", name: "STRIPE_KEY", value: SECRET2 });
    await ok("set", { projectId: set1.projectId, env: "dev", name: "PORT", value: "3000" });
    expect(await call("set", { projectId: set1.projectId, env: "dev", name: "1BAD", value: "x" })).toMatchObject({ ok: false, code: "bad-request" });

    const projects = await ok("projects");
    expect(projects).toEqual([{ projectId: set1.projectId, workspace: "personal", name: "shop" }]);
    expect(await ok("envs", { projectId: set1.projectId })).toEqual(["dev"]);
    const vars = await ok("variables", { projectId: set1.projectId, env: "dev" });
    expect(vars.map((v: any) => [v.name, v.version])).toEqual([["PORT", 1], ["STRIPE_KEY", 2]]);
    expect(Object.keys(vars[0]).sort()).toEqual(["createdAt", "name", "version"]);

    expect(await handle({ op: "reveal", args: { projectId: set1.projectId, env: "dev", name: "STRIPE_KEY" } }, ctx)).toEqual({ ok: true, data: { value: SECRET2 } });

    const hist = await ok("history", { projectId: set1.projectId, env: "dev", name: "STRIPE_KEY" });
    expect(hist.map((h: any) => h.version)).toEqual([2, 1]);
    expect(hist[0].fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(hist[0].fingerprint).not.toBe(hist[1].fingerprint);
    await ok("restore", { projectId: set1.projectId, env: "dev", name: "STRIPE_KEY", version: 1 });
    expect(await handle({ op: "reveal", args: { projectId: set1.projectId, env: "dev", name: "STRIPE_KEY" } }, ctx)).toMatchObject({ data: { value: SECRET } });

    // Pull into a git-ignored .env inside a repo, then into a folder outside any repo.
    const repo = gitRepo(a.home, "shop", {}, { ignore: [".env"] });
    const sub = path.join(repo, "app");
    fs.mkdirSync(sub);
    expect(await ok("linkFor", { dir: repo })).toMatchObject({ repo, project: "shop" });
    const pulled = await ok("pull", { projectId: set1.projectId, env: "dev", dir: repo });
    expect(pulled).toMatchObject({ count: 2, inRepo: true });
    expect(fs.readFileSync(path.join(repo, ".env"), "utf8")).toContain(`STRIPE_KEY=${SECRET}`);
    if (process.platform !== "win32") expect(fs.statSync(path.join(repo, ".env")).mode & 0o777).toBe(0o600);
    expect(await call("pull", { projectId: set1.projectId, env: "dev", dir: sub, file: ".env.local" })).toMatchObject({ ok: false, code: "not-ignored" });
    // A tracked .env is refused, and on a file system that ignores case so is `.ENV`, its other spelling.
    const tracked = gitRepo(a.home, "tracked", { ".env": "OLD=1\n" }, { ignore: [], track: [".env"] });
    expect(await call("pull", { projectId: set1.projectId, env: "dev", dir: tracked })).toMatchObject({ ok: false, code: "tracked" });
    if (process.platform !== "linux") {
      expect(await call("pull", { projectId: set1.projectId, env: "dev", dir: tracked, file: ".ENV", force: true })).toMatchObject({ ok: false, code: "tracked" });
    }
    expect(fs.readFileSync(path.join(tracked, ".env"), "utf8")).toBe("OLD=1\n");
    // Rewriting a readable .env narrows it to the owner, and leaves no temporary file behind.
    fs.writeFileSync(path.join(repo, ".env"), "STALE=1\n", { mode: 0o644 });
    if (process.platform !== "win32") fs.chmodSync(path.join(repo, ".env"), 0o644);
    await ok("pull", { projectId: set1.projectId, env: "dev", dir: repo });
    if (process.platform !== "win32") expect(fs.statSync(path.join(repo, ".env")).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(repo).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    // A .env that links to a shared one is written through, and stays a link.
    if (process.platform !== "win32") {
      // Outside the home folder, so the find further down does not see it.
      const mono = gitRepo(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-mono-")), "mono", {}, { ignore: [".env"] });
      fs.mkdirSync(path.join(mono, "apps", "web"), { recursive: true });
      fs.writeFileSync(path.join(mono, ".env"), "OLD=1\n");
      fs.symlinkSync(path.join("..", "..", ".env"), path.join(mono, "apps", "web", ".env"));
      await ok("pull", { projectId: set1.projectId, env: "dev", dir: path.join(mono, "apps", "web") });
      expect(fs.lstatSync(path.join(mono, "apps", "web", ".env")).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(mono, ".env"), "utf8")).toContain(`STRIPE_KEY=${SECRET}`);
      // A link into another repo that tracks its target is refused even when forced.
      const shared = gitRepo(path.dirname(mono), "shared", { ".env": "SHARED=1\n" }, { ignore: [], track: [".env"] });
      const app = gitRepo(path.dirname(mono), "app", {}, { ignore: [".env"] });
      fs.symlinkSync(path.join(shared, ".env"), path.join(app, ".env"));
      expect(await call("pull", { projectId: set1.projectId, env: "dev", dir: app, force: true })).toMatchObject({ ok: false, code: "tracked" });
      expect(fs.readFileSync(path.join(shared, ".env"), "utf8")).toBe("SHARED=1\n");
      // A git hook's GIT_DIR must not make git answer for another repo.
      process.env.GIT_DIR = path.join(app, ".git");
      try {
        expect(await call("pull", { projectId: set1.projectId, env: "dev", dir: app, force: true })).toMatchObject({ ok: false, code: "tracked" });
      } finally {
        delete process.env.GIT_DIR;
      }
      // A link to a file in no repo needs force: a bare dotfiles repo may still track it.
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-outside-"));
      fs.writeFileSync(path.join(outside, "app.env"), "");
      fs.rmSync(path.join(app, ".env"));
      fs.symlinkSync(path.join(outside, "app.env"), path.join(app, ".env"));
      expect(await call("pull", { projectId: set1.projectId, env: "dev", dir: app })).toMatchObject({ ok: false, code: "not-ignored" });
      await ok("pull", { projectId: set1.projectId, env: "dev", dir: app, force: true });
      expect(fs.readFileSync(path.join(outside, "app.env"), "utf8")).toContain(`STRIPE_KEY=${SECRET}`);
      fs.symlinkSync(path.join("..", "nowhere"), path.join(mono, "apps", ".env"));
      expect(await call("pull", { projectId: set1.projectId, env: "dev", dir: path.join(mono, "apps") })).toMatchObject({ ok: false });
      expect(fs.lstatSync(path.join(mono, "apps", ".env")).isSymbolicLink()).toBe(true);
    }
    // A repo nested in another does not hide a file the outer one tracks.
    const outer = gitRepo(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-outer-")), "outer", { "sub/.env": "SECRET=\n" }, { ignore: [], track: ["sub/.env"] });
    gitRepo(outer, "sub", {}, { ignore: [".env"] });
    expect(await call("pull", { projectId: set1.projectId, env: "dev", dir: path.join(outer, "sub"), force: true })).toMatchObject({ ok: false, code: "tracked" });
    expect(fs.readFileSync(path.join(outer, "sub", ".env"), "utf8")).toBe("SECRET=\n");
    // macOS: a folder's inheritable access list does not reach the pulled file.
    if (process.platform === "darwin") {
      execFileSync("/bin/chmod", ["+a", "everyone allow read,file_inherit", repo]);
      await ok("pull", { projectId: set1.projectId, env: "dev", dir: repo });
      expect(execFileSync("/bin/ls", ["-le", path.join(repo, ".env")], { encoding: "utf8" })).not.toMatch(/allow/);
    }
    const loose = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-loose-"));
    expect(await call("pull", { projectId: set1.projectId, env: "dev", dir: loose })).toMatchObject({ ok: false, code: "not-ignored" });
    expect(await ok("pull", { projectId: set1.projectId, env: "dev", dir: loose, force: true })).toMatchObject({ count: 2, inRepo: false });
    expect(await call("pull", { projectId: set1.projectId, env: "dev", dir: loose, file: "../escape" })).toMatchObject({ ok: false, code: "bad-request" });
    expect(await call("pull", { projectId: set1.projectId, env: "dev", dir: "relative/dir" })).toMatchObject({ ok: false, code: "bad-request" });

    // A second machine enrolls; the first approves it by its code; then revokes it.
    const b = machine("bridge-b");
    b.use();
    const req = await ok("enroll", { url: URL_, name: "pc" });
    expect(req.code).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    expect(await ok("state")).toMatchObject({ status: "pending", code: req.code });
    expect(await call("projects")).toMatchObject({ ok: false, code: "not-approved" });
    a.use();
    const devs = await ok("devices");
    expect(devs.map((d: any) => [d.name, d.status, d.current])).toEqual(expect.arrayContaining([["mac", "active", true], ["pc", "pending", false]]));
    expect(await ok("approve", { code: req.code })).toEqual({ name: "pc" });
    b.use();
    expect(await ok("state")).toMatchObject({ status: "active" });
    expect(await ok("variables", { projectId: set1.projectId, env: "dev" })).toHaveLength(2);
    a.use();
    expect(await call("revoke", { id: devs.find((d: any) => d.current).id })).toMatchObject({ ok: false, code: "bad-request" });
    expect(await ok("revoke", { id: req.deviceId })).toEqual({ name: "pc" });
    expect(await call("revoke", { id: req.deviceId })).toEqual({ ok: false, error: `pc (${req.code}) is already revoked` });
    b.use();
    expect(await ok("state")).toMatchObject({ status: "revoked" });

    // A CI token shows as what it can read, and never as the token itself.
    a.use();
    const ciToken = await createCiToken(await Session.open({ fetch }), "deploy", { workspace: "personal", projectName: "shop", env: "dev" });
    const ci = (await ok("devices")).find((d: any) => d.name === "deploy");
    expect(ci).toMatchObject({ kind: "ci", status: "active", reads: "personal/shop [dev]", current: false });
    expect(devs.find((d: any) => d.current).reads).toBeNull();
    expect(results.join("\n")).not.toContain(ciToken);
    expect(await ok("revoke", { id: ci.id })).toEqual({ name: "deploy" });

    // Find, search and tidy report names to the vault and never values.
    a.use();
    const blog = gitRepo(a.home, "blog", { ".env": `TOKEN=${SECRET}\nUNSELECTED=${SECRET2}\n`, ".env.sample": "PLACEHOLDER=demo\n" }, { ignore: [".env"] });
    const found = await ok("find", { paths: [a.home] });
    expect(found.reported).toBe(true);
    expect(found.files.map((f: any) => f.name)).toEqual(expect.arrayContaining([".env"]));
    expect((await ok("search", { pattern: "STRIPE*" })).rows.map((r: any) => r.name)).toEqual(["STRIPE_KEY"]);
    expect((await ok("search", { pattern: "TOKEN", allMachines: true })).rows).toEqual([expect.objectContaining({ machine: "mac", name: "TOKEN" })]);
    const tidied = await ok("tidy", { paths: [a.home] });
    expect(tidied.findings.map((f: any) => f.kind)).toContain("shared-value");
    expect((await ok("machines"))[0]).toMatchObject({ device: "mac" });

    const scan = await ok("lastScan");
    const source = scan.files.find((f: any) => f.names.includes("TOKEN"));
    const batch = { path: source.path, mtime: source.mtime, names: ["TOKEN"], workspace: "personal", project: "blog", env: "test" };
    expect(await call("importFile", { ...batch, names: ["OTHER"] })).toMatchObject({ ok: false });
    expect(await call("importFile", { ...batch, mtime: 0 })).toMatchObject({ ok: false });
    const template = scan.files.find((f: any) => f.name === ".env.sample");
    expect(await call("importFile", { ...batch, path: template.path, mtime: template.mtime, names: ["PLACEHOLDER"] })).toMatchObject({ ok: false });
    const imported = await ok("importFile", batch);
    expect(imported).toMatchObject({ imported: 1, skipped: [] });
    const slot = { projectId: imported.projectId, env: "test", name: "TOKEN" };
    expect(await ok("reveal", slot)).toEqual({ value: SECRET });
    expect((await ok("variables", slot)).map((v: any) => v.name)).toEqual(["TOKEN"]);
    await ok("set", { ...slot, value: SECRET2 });
    expect(await ok("importFile", batch)).toMatchObject({ imported: 0, skipped: ["TOKEN"] });
    expect(await ok("reveal", slot)).toEqual({ value: SECRET2 });
    await ok("unset", slot);
    expect(await ok("importFile", batch)).toMatchObject({ imported: 0, skipped: ["TOKEN"] });
    const original = path.join(blog, ".env");
    expect(fs.readFileSync(original, "utf8")).toBe(`TOKEN=${SECRET}\nUNSELECTED=${SECRET2}\n`);
    fs.utimesSync(original, new Date(0), new Date(0));
    expect(await call("importFile", batch)).toMatchObject({ ok: false, code: "bad-request" });
    expect((await ok("find", { paths: [a.home], maxDepth: 0, offline: true })).files).toEqual([]);
    expect(await call("find", { paths: [a.home], maxDepth: -1 })).toMatchObject({ ok: false });

    // Deleting a project: counts first, then only with its name typed back, and only that project.
    expect(await ok("projectContents", { projectId: set1.projectId })).toEqual([{ env: "dev", variables: 2 }]);
    for (const confirm of [undefined, "shop", "personal/blog"])
      expect(await call("deleteProject", { projectId: set1.projectId, confirm })).toMatchObject({ ok: false, code: "bad-request" });
    expect(await ok("projects")).toHaveLength(2);
    expect(await ok("deleteProject", { projectId: set1.projectId, confirm: "personal/shop" })).toEqual({ label: "personal/shop", removed: 4 });
    expect((await ok("projects")).map((p: any) => p.name)).toEqual(["blog"]);
    expect(await call("deleteProject", { projectId: set1.projectId, confirm: "personal/shop" })).toMatchObject({ ok: false, code: "bad-request" });

    const all = results.join("\n") + (await dumpDb(t));
    for (const v of [SECRET, SECRET2]) expect(all).not.toContain(v);
  });

  it("tells a vault that was set up again from one that is unchanged, and settles it with the phrase", async () => {
    const { t, fetch } = backend();
    const op = (name: string, args: Record<string, unknown> = {}) => handle({ op: name, args }, { fetch }) as Promise<any>;
    const mac = machine("bridge-first");
    const pc = machine("bridge-second");
    const again = async () => {
      mac.use();
      const { phrase } = (await op("setup", { url: URL_, bootstrapToken: BOOTSTRAP, name: "mac", replace: true })).data;
      pc.use();
      const { code } = (await op("enroll", { url: URL_, name: "pc", replace: true })).data;
      mac.use();
      expect(await op("approve", { code })).toMatchObject({ ok: true });
      pc.use();
      return phrase as string;
    };
    await again();
    expect((await op("projects")).ok).toBe(true);
    expect((await op("state")).data.status).toBe("active");
    await t.run(async (ctx) => {
      for (const tb of ["account", "devices"] as const) for (const r of await ctx.db.query(tb).collect()) await ctx.db.delete(r._id);
    });
    const phrase = await again(); // approved, but by a vault with another account key
    expect((await op("state")).data.status).toBe("key-changed");
    // The app moves to the recovery screen on this code, whichever operation meets it first.
    const scan = { paths: [pc.home], maxDepth: 0 };
    for (const [name, args] of [["projects"], ["devices"], ["machines"], ["find", scan], ["tidy", scan]] as const)
      expect(await op(name, args)).toEqual({ ok: false, code: "key-changed", error: expect.stringMatching(/different account key.*Vault tab/) });
    expect(await op("find", { ...scan, offline: true })).toMatchObject({ ok: true, data: { reported: false } });
    // A vault out of reach is another matter: the scan stays on this machine.
    const down = async () => Promise.reject(new TypeError("no answer"));
    expect(await handle({ op: "find", args: scan }, { fetch: down })).toMatchObject({ ok: true, data: { reported: false } });
    expect(await op("recover", { phrase })).toMatchObject({ ok: true });
    expect((await op("state")).data.status).toBe("active");
    expect((await op("projects")).ok).toBe(true);
  });

  it("keeps the sync tokens out of reach of a delete", async () => {
    const { fetch } = backend();
    machine("bridge-tokens").use();
    await handle({ op: "setup", args: { url: URL_, bootstrapToken: BOOTSTRAP, name: "mac" } }, { fetch });
    const s = await Session.open({ fetch });
    const { project } = await s.ensureProject("envtrove", "integrations");
    await s.write(project, "default", new Map([["NETLIFY_AUTH_TOKEN", SECRET]]));
    const r = await handle({ op: "deleteProject", args: { projectId: project.projectId, confirm: "envtrove/integrations" } }, { fetch });
    expect(r).toMatchObject({ ok: false, code: "bad-request" });
    expect([...(await s.values(project, "default")).keys()]).toEqual(["NETLIFY_AUTH_TOKEN"]);
  });

  it("keeps a local library encrypted, scopes defaults, and syncs only reviewed outputs", async () => {
    const m = machine("library");
    m.use();
    const passphrase = "example-library-test-passphrase";
    const library = path.join(m.home, "shared", ".envs");
    const source = gitRepo(m.home, "demo", {
      ".env": `API_TOKEN=${SECRET}\nEXCLUDED=${SECRET2}\n`,
      ".env.default": "A=1\n", ".env.example.local": "B=1\n",
    });
    const dest = gitRepo(m.home, "dest", {});
    const find = await handle({ op: "find", args: { paths: [source], offline: true } });
    if (!find.ok) throw new Error(find.error);
    const files = (find.data as any).files;
    expect(files.filter((f: any) => f.template)).toHaveLength(2);
    const file = files.find((f: any) => !f.template);
    const profile = { category: "apps", env: "dev", project: "demo" };
    let revision = "";
    const call = async (action: string, params: Record<string, unknown> = {}, fail = false) => {
      const result = await handle({ op: "library", args: { library, passphrase, revision, ...profile, action, ...params } });
      for (const secret of [SECRET, SECRET2, passphrase]) expect(JSON.stringify(result)).not.toContain(secret);
      if (fail) {
        expect(result.ok).toBe(false);
        return;
      }
      if (!result.ok) throw new Error(result.error);
      const data = result.data as any;
      revision = data.revision;
      return data;
    };
    await call("create");
    await call("create", {}, true);
    await call("open", { passphrase: "wrong-password-123" }, true);
    const initial = revision;
    const shared = { project: "", name: "DEFAULT_TOKEN", value: SECRET };
    await call("set", shared);
    await call("set", { ...shared, revision: initial }, true);
    await call("set", { ...shared, env: "prod", name: "PROD_ONLY", value: SECRET2 });
    const imported = await call("import", { names: ["API_TOKEN"], path: file.path, mtime: file.mtime });
    expect(imported.profiles.at(-1)).toMatchObject({ names: ["API_TOKEN"], inherited: ["DEFAULT_TOKEN"] });
    expect(imported.reused).toHaveLength(1);
    const overridden = await call("set", { name: "DEFAULT_TOKEN", value: SECRET2 });
    expect(overridden.conflicts).toEqual(["apps/dev · DEFAULT_TOKEN"]);
    expect(overridden.profiles.at(-1).inherited).toEqual([]);
    await call("project", { project: "demo2" });
    const stored = fs.readFileSync(library, "utf8");
    for (const secret of [SECRET, SECRET2, passphrase, "API_TOKEN"]) expect(stored).not.toContain(secret);
    if (process.platform !== "win32") expect(fs.statSync(library).mode & 0o777).toBe(0o600);
    await call("open");
    const output = { dir: dest, file: ".env.local" };
    const target = path.join(dest, output.file);
    await call("preview", { dir: dest, file: ".env.unsafe" }, true);
    await call("preview", { dir: dest, file: "../.env" }, true);
    const { preview } = await call("preview", output);
    expect(preview.added.sort()).toEqual(["API_TOKEN", "DEFAULT_TOKEN"]);
    expect(fs.existsSync(target)).toBe(false);
    await call("sync", { ...output, token: "stale" }, true);
    await call("sync", { ...output, token: preview.token });
    expect((await call("open")).profiles.find((p: any) => p.project === "demo").destination).toEqual({ dir: fs.realpathSync.native(dest), file: output.file });
    expect(fs.readFileSync(target, "utf8")).toContain("DEFAULT_TOKEN=" + SECRET2);
    const changed = await call("remove", { name: "DEFAULT_TOKEN" });
    expect(changed.profiles.find((p: any) => p.project === "demo").pending).toBe(true);
    const next = await call("preview", output);
    expect(next.preview.changed).toEqual(["DEFAULT_TOKEN"]);
    await call("sync", { ...output, token: next.preview.token });
    expect(fs.readFileSync(target, "utf8")).toContain("DEFAULT_TOKEN=" + SECRET + "\n");
    expect((await call("open")).profiles.some((p: any) => p.pending)).toBe(false);
    await call("remove", { project: "", name: "DEFAULT_TOKEN" });
    await call("remove", { name: "API_TOKEN" });
    const empty = await call("preview", output);
    expect(empty.preview.removed.sort()).toEqual(["API_TOKEN", "DEFAULT_TOKEN"]);
    await call("sync", { ...output, token: empty.preview.token });
    expect(fs.readFileSync(target, "utf8")).not.toContain(SECRET);
    fs.writeFileSync(target, "MANUAL=1\n");
    await call("preview", output, true);
    expect(fs.readFileSync(target, "utf8")).toEqual("MANUAL=1\n");
    fs.writeFileSync(library, "format: invalid\nsecret: " + SECRET);
    await call("open", {}, true);
  });

  it("finds, searches and tidies with no vault, and refuses to scan from nowhere", async () => {
    const m = machine("bridge-offline");
    m.use();
    const r = await handle({ op: "find", args: {} });
    expect(r).toMatchObject({ ok: false, code: "bad-request" });
    gitRepo(m.home, "api", { ".env": "DATABASE_URL=postgres://x\n", ".env.example": "DATABASE_URL=\n" }, { ignore: [".env"] });
    await handle({ op: "rootsAdd", args: { name: "code", path: m.home } });
    expect(((await handle({ op: "info" })) as any).data.roots).toEqual([expect.objectContaining({ name: "code", abs: m.home, exists: true })]);
    const found = (await handle({ op: "find", args: {} })) as any;
    expect(found).toMatchObject({ ok: true, data: { scope: "roots", reported: false } });
    expect(found.data.files.find((f: any) => f.name === ".env")).toMatchObject({ env: "dev", names: ["DATABASE_URL"] });
    expect(((await handle({ op: "search", args: { pattern: "/^database/" } })) as any).data.rows).toHaveLength(2);
    expect(await handle({ op: "tidy", args: { offline: true } })).toMatchObject({ ok: true });
    await handle({ op: "rootsRemove", args: { name: "code" } });
    expect(((await handle({ op: "info" })) as any).data.roots).toEqual([]);
    expect(await handle({ op: "nope" })).toMatchObject({ ok: false, code: "bad-request" });
    expect(await handle({ op: "__proto__" })).toMatchObject({ ok: false, code: "bad-request" });
  });
});

describe("keychain relay", () => {
  it("stores the same JSON the CLI's keychain store does and parses it back", async () => {
    await ready();
    const keys = generateDeviceKeys();
    const sent: any[] = [];
    let stored: string | null = null;
    const store = new RelayStore(async (msg) => {
      sent.push(msg);
      if (msg.action === "save") stored = msg.secret!;
      if (msg.action === "remove") stored = null;
      return { id: 0, ok: true, secret: msg.action === "load" ? stored : undefined };
    });
    expect(await store.load("device@x.convex.site")).toBeNull();
    await store.save("device@x.convex.site", keys);
    expect(stored).toBe(JSON.stringify(keys));
    expect(await store.load("device@x.convex.site")).toEqual(keys);
    await store.remove("device@x.convex.site");
    expect(sent.map((m) => m.action)).toEqual(["load", "save", "load", "remove"]);
    expect(() => parseKeys('{"signPub":"a"}')).toThrow(/signSec/);
    const refusing = new RelayStore(async () => ({ id: 0, ok: false, error: "denied" }));
    await expect(refusing.load("device@x")).rejects.toThrow("keychain: denied");
  });
});

/** Runs the real entry point the way the app does: one request line, keychain answers, one result. */
function runBridge(home: string, request: object, answer: (msg: any) => object | null = () => null) {
  return new Promise<{ messages: any[]; code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/app/main.ts"], {
      env: { ...process.env, ENVTROVE_HOME: home, ENVTROVE_KEYSTORE: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const messages: any[] = [];
    let buf = "";
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.stdout.on("data", (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        messages.push(msg);
        if (msg.t === "keys") child.stdin.write(JSON.stringify({ id: msg.id, ...(answer(msg) ?? { ok: true, secret: null }) }) + "\n");
      }
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ messages, code, stderr }));
    child.stdin.write(JSON.stringify(request) + "\n");
  });
}

describe("bridge line protocol", () => {
  it("answers with one result line and nothing else on stdout", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-proc-"));
    const r = await runBridge(home, { op: "state" });
    expect(r.messages).toEqual([{ t: "result", ok: true, data: { status: "none" } }]);
    expect(r.code).toBe(0);
    const bad = await runBridge(home, { op: "find", args: { paths: ["not/absolute"] } });
    expect(bad.messages).toEqual([{ t: "result", ok: false, error: "folders must be absolute paths", code: "bad-request" }]);
    expect(bad.code).toBe(1);
  });

  it("asks the app for the device keys under the CLI's account name", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-proc-"));
    process.env.ENVTROVE_HOME = home;
    saveConfig({ url: "https://quiet-otter-123.convex.site", deviceId: "dev1", defaultEnv: "dev", root: [] });
    const r = await runBridge(home, { op: "state" });
    expect(r.messages[0]).toEqual({ t: "keys", id: 1, action: "load", account: "device@quiet-otter-123.convex.site" });
    expect(r.messages[1]).toMatchObject({ t: "result", ok: true, data: { status: "no-keys", url: "https://quiet-otter-123.convex.site" } });
    const refused = await runBridge(home, { op: "state" }, () => ({ ok: false, error: "user denied keychain access" }));
    expect(refused.messages[1]).toMatchObject({ t: "result", ok: false, error: "keychain: user denied keychain access" });
  });
});
