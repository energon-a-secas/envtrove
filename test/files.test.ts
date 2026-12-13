import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as c from "../src/core/crypto";
import { isInside } from "../src/core/paths";
import { loadConfig, saveConfig } from "../src/core/config";
import { readInventory, parseRemote } from "../src/core/inventory";
import { Session } from "../src/core/session";
import { setup } from "../src/commands/devices";
import { findFiles, matcher, searchIndex, tidy } from "../src/commands/files";
import { push } from "../src/commands/secrets";
import { analyse, envFromFile, hunt, indexOf, isEnvFile } from "../src/scan/hunt";
import { BOOTSTRAP, URL_, backend, dumpDb, gitRepo, machine, tree } from "./helpers";

const SHARED = "sk_test_shared_between_two_projects_123";

function layout(home: string) {
  const root = path.join(home, "code");
  const shop = gitRepo(root, "shop", { ".env": `STRIPE_KEY=${SHARED}\nPORT=3000\n`, ".env.production": "STRIPE_KEY=sk_live_other_value_9999\n", ".env.example": "STRIPE_KEY=\n" }, { ignore: [".env", ".env.production"] });
  const blog = gitRepo(root, "blog", { ".env": `PAYMENTS_TOKEN=${SHARED}\n` }, { ignore: [".env"] });
  fs.writeFileSync(path.join(blog, ".env.local"), "API_URL=http://a\n"); // created after the commit: untracked, not ignored
  const leaky = gitRepo(root, "leaky", { ".env": "SECRET=committed-value-123\n" }, { ignore: [] , track: [".env"] });
  fs.mkdirSync(path.join(home, "Downloads"), { recursive: true });
  fs.writeFileSync(path.join(home, "Downloads", "old-project.env"), "AWS_SECRET_ACCESS_KEY=abc/def/ghi/jkl/mno\n");
  fs.mkdirSync(path.join(root, "shop", "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(root, "shop", "node_modules", "x", ".env"), "IGNORED=1\n");
  return { root, shop, blog, leaky };
}

describe("finding .env files", () => {
  it("recognises env file names and their environments", () => {
    for (const n of [".env", ".env.local", ".env.production", "prod.env", ".dev.vars", ".dev.vars.staging", ".envrc"]) expect(isEnvFile(n)).toBe(true);
    for (const n of ["env.ts", ".environment", "README.md"]) expect(isEnvFile(n)).toBe(false);
    expect([".dev.vars.staging", ".dev.vars.production", ".flaskenv", ".envrc"].map(envFromFile)).toEqual(["staging", "prod", "dev", "dev"]);
    expect([".env", ".env.local", ".env.development.local", ".env.production", ".env.staging", ".env.test", ".dev.vars", "prod.env", ".env.preview"].map(envFromFile)).toEqual([
      "dev", "dev", "dev", "prod", "staging", "test", "dev", "prod", "preview",
    ]);
  });

  it("walks folders, skips dependency trees, and reports git status", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "hunt-"));
    layout(home);
    const files = hunt([home]);
    const by = Object.fromEntries(files.map((f) => [path.relative(home, f.path).split(path.sep).join("/"), f]));
    expect(Object.keys(by).sort()).toEqual([
      "Downloads/old-project.env",
      "code/blog/.env",
      "code/blog/.env.local",
      "code/leaky/.env",
      "code/shop/.env",
      "code/shop/.env.example",
      "code/shop/.env.production",
    ]);
    expect(by["code/leaky/.env"].tracked).toBe(true);
    expect(by["code/blog/.env.local"].ignored).toBe(false);
    expect(by["code/shop/.env.example"].template).toBe(true);
    expect(by["Downloads/old-project.env"].repo).toBeNull();
  });

  it("finds what to tidy", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tidy-"));
    const { root } = layout(home);
    const k = (c as any);
    return k.ready().then(() => {
      const key = c.generateKey();
      const findings = analyse(hunt([home]), { roots: [root], fp: (v) => c.fingerprint(key, v), isInside });
      const kinds = findings.map((f) => f.kind);
      expect(findings[0].kind).toBe("tracked"); // errors sort first
      expect(kinds).toContain("not-ignored");
      expect(kinds).toContain("orphan");
      const shared = findings.find((f) => f.kind === "shared-value")!;
      expect(shared.files.map((f) => path.basename(path.dirname(f))).sort()).toEqual(["blog", "shop"]);
      expect(shared.message).not.toContain(SHARED);
      expect(findings.every((f) => !f.message.includes("sk_live_other"))).toBe(true);
    });
  });

  it("searches names by substring, glob and regex", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "search-"));
    layout(home);
    const idx = indexOf(hunt([home]));
    expect(searchIndex(idx, "stripe").map((r) => r.name)).toEqual(["STRIPE_KEY", "STRIPE_KEY", "STRIPE_KEY"]);
    expect(searchIndex(idx, "*_TOKEN").map((r) => r.name)).toEqual(["PAYMENTS_TOKEN"]);
    expect(searchIndex(idx, "/^aws_/").map((r) => r.name)).toEqual(["AWS_SECRET_ACCESS_KEY"]);
    expect(matcher("API_?RL")("API_URL")).toBe(true);
    expect(JSON.stringify(idx)).not.toContain(SHARED);
  });
});

describe("find, tidy and import with a vault", () => {
  it("indexes to the vault without values and reports files that are not backed up", async () => {
    const { t, fetch } = backend();
    const m = machine("mac");
    m.use();
    await setup({ url: URL_, name: "mac", bootstrapToken: BOOTSTRAP, fetch });
    const { root, shop } = layout(m.home);
    saveConfig({ ...loadConfig(), root: [{ name: "code", path: root }] });
    const cfg = loadConfig();
    const s = await Session.open({ fetch, cfg });

    const files = await findFiles(cfg, [m.home], s);
    let findings = await tidy(cfg, files, s, 180);
    expect(findings.filter((f) => f.kind === "not-backed-up").length).toBe(5);

    // Import shop's two files into their environments, then the finding goes away for them.
    await push(s, { repo: shop, workspace: "code", projectName: "shop", env: "dev" }, { file: ".env", yes: true });
    await push(s, { repo: shop, workspace: "code", projectName: "shop", env: "prod" }, { file: ".env.production", yes: true });
    findings = await tidy(cfg, await findFiles(cfg, [m.home], s), s, 180);
    expect(findings.filter((f) => f.kind === "not-backed-up" && f.files[0].includes("/shop/"))).toEqual([]);
    const { project } = await s.ensureProject("code", "shop");
    expect((await s.values(project, "prod")).get("STRIPE_KEY")).toBe("sk_live_other_value_9999");

    // The inventory reached the vault, searchable from another machine, and holds no values.
    const rows = await s.api.get<{ data: string }[]>("/v1/inventory");
    const remote = parseRemote(rows[0].data);
    expect(searchIndex(remote.files!.items as any, "aws*").length).toBe(1);
    const everything = (await dumpDb(t)) + tree(path.join(m.home, "cache"));
    for (const v of [SHARED, "sk_live_other_value_9999", "committed-value-123", "abc/def/ghi/jkl/mno"]) expect(everything).not.toContain(v);
    expect(readInventory().files!.items.length).toBe(7);
  });
});
