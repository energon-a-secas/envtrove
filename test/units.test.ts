import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parseDotenv, serializeDotenv } from "../src/core/dotenv";
import { parseSchema, parseExample } from "../src/scan/schema";
import { scanCode, scanDeployConfig } from "../src/scan/code";
import { findLeaks } from "../src/commands/guard";
import { Api } from "../src/core/api";
import * as c from "../src/core/crypto";
import { expandPath, isInside } from "../src/core/paths";
import { gitState } from "../src/core/repo";

describe("dotenv", () => {
  it("parses the usual forms", () => {
    const m = parseDotenv(`# c\nexport A=1\nB = two words # note\nC="x\\ny \\"q\\" \\$HOME"\nD='lit $X'\nE="multi\nline"\nbad line\n`);
    expect(Object.fromEntries(m)).toEqual({ A: "1", B: "two words", C: 'x\ny "q" $HOME', D: "lit $X", E: "multi\nline" });
  });
  it("keeps multi-line single and backtick quoted values whole", () => {
    // A key's base64 lines look like names; none of them may become one.
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\nc2VjcmV0c2VjcmV0c2VjcmV0==\n-----END PRIVATE KEY-----";
    const m = parseDotenv(`A=1\nJWT_KEY='${pem}'\nTPL=\`one\nB=two\`\nC='open\nD=4\n`);
    expect(Object.fromEntries(m)).toEqual({ A: "1", JWT_KEY: pem, TPL: "one\nB=two", C: "open", D: "4" });
  });
  it("leaves an unclosed quote on its own line when a later line merely holds the quote", () => {
    const m = parseDotenv("DB_PASS='p@ss\nAPI_KEY=abc123\n# don't commit this file\nPORT=3000\nA='abc\nB='def'\nC='x\ny' # note\n");
    expect(Object.fromEntries(m)).toEqual({ DB_PASS: "p@ss", API_KEY: "abc123", PORT: "3000", A: "abc", B: "def", C: "x\ny" });
  });
  it("round-trips awkward values", () => {
    const vals = new Map([["A", "plain"], ["B", 'q"uo\\te $x\nnl # hash'], ["C", ""], ["D", "a=b"]]);
    expect(parseDotenv(serializeDotenv(vals, "hdr"))).toEqual(vals);
  });
});

describe("schema", () => {
  it("reads Varlock decorators and root defaults", () => {
    const d = parseSchema(`# @defaultRequired=false @defaultSensitive=true\n# ---\n# @required\nAPI_KEY=\n# @public\nPUBLIC_URL=https://x\nOPTIONAL=\n`);
    expect(d.map((x) => [x.name, x.required, x.sensitive])).toEqual([
      ["API_KEY", true, true],
      ["PUBLIC_URL", false, false],
      ["OPTIONAL", false, true],
    ]);
  });
  it("infers required when no value is given and no default is set", () => {
    const d = parseSchema(`NEEDED=\nHAS_DEFAULT=3000\n# @optional\nOPT=\n`);
    expect(d.map((x) => [x.name, x.required])).toEqual([["NEEDED", true], ["HAS_DEFAULT", false], ["OPT", false]]);
  });
  it("treats example files as required names", () => {
    expect(parseExample("A=\nB=x\n", ".env.example").map((x) => x.name)).toEqual(["A", "B"]);
  });
});

describe("code scan", () => {
  it("finds env reads across languages and skips ambient names", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-"));
    fs.writeFileSync(path.join(dir, "a.ts"), "process.env.A_ONE; process.env['A_TWO']; import.meta.env.VITE_X; process.env.NODE_ENV");
    fs.writeFileSync(path.join(dir, "b.py"), "os.environ['PY_A']; os.getenv('PY_B'); os.environ.get(\"PY_C\")");
    fs.writeFileSync(path.join(dir, "c.go"), 'os.Getenv("GO_A")');
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.writeFileSync(path.join(dir, "node_modules", "x.js"), "process.env.IGNORED");
    expect([...scanCode(dir)].sort()).toEqual(["A_ONE", "A_TWO", "GO_A", "PY_A", "PY_B", "PY_C", "VITE_X"]);
  });
  it("reads deploy config", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-"));
    fs.writeFileSync(path.join(dir, "netlify.toml"), '[build.environment]\nNODE_VERSION="20"\n[context.production.environment]\nAPI_BASE="x"\n');
    fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".github", "workflows", "ci.yml"), "env:\n  T: ${{ secrets.DEPLOY_TOKEN }}\n  G: ${{ secrets.GITHUB_TOKEN }}\n");
    expect([...scanDeployConfig(dir)].sort()).toEqual(["API_BASE", "DEPLOY_TOKEN", "NODE_VERSION"]);
  });
});

describe("guard", () => {
  it("reports file and line, and ignores short values", () => {
    const leaks = findLeaks([{ file: "a.js", text: "x\ny = 'longsecretvalue'\nport=3000" }], [
      { name: "S", value: "longsecretvalue", source: ".env" },
      { name: "PORT", value: "3000", source: ".env" },
    ]);
    expect(leaks).toEqual([{ file: "a.js", line: 2, name: "S", source: ".env" }]);
  });
});

describe("crypto", () => {
  it("binds values to their slot", async () => {
    await c.ready();
    const k = c.generateKey();
    const ct = c.encryptValue(k, "v", "p", "dev", "A", 1);
    expect(c.decryptValue(k, ct, "p", "dev", "A", 1)).toBe("v");
    expect(() => c.decryptValue(k, ct, "p", "dev", "A", 2)).toThrow();
    expect(() => c.decryptValue(k, ct, "p", "prod", "A", 1)).toThrow();
    expect(() => c.decryptValue(k, ct, "p", "dev", "B", 1)).toThrow();
  });
  it("derives the same auth key from the same account key", async () => {
    await c.ready();
    const k = c.generateKey();
    expect(c.accountAuthKeys(k).pub).toBe(c.accountAuthKeys(new Uint8Array(k)).pub);
    expect(c.fingerprint(c.fingerprintKey(k), "x")).not.toBe(c.fingerprint(c.fingerprintKey(c.generateKey()), "x"));
  });
});

describe("paths", () => {
  it("expands ~ and checks containment", () => {
    expect(expandPath("~/x")).toBe(path.join(os.homedir(), "x"));
    expect(isInside("/a/b", "/a/b/c")).toBe(true);
    expect(isInside("/a/b", "/a/bc")).toBe(false);
  });
});

describe("gitState", () => {
  // The macOS /usr/bin/git stand-in exits 1 for every command when the Command Line Tools are
  // missing; that must read as "git cannot answer", never as "not tracked".
  it("sees a tracked file whose folder name is stored decomposed", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "repo-nfd-"));
    const dir = "configuraci\u006f\u0301n"; // NFD
    fs.mkdirSync(path.join(repo, dir));
    fs.writeFileSync(path.join(repo, dir, ".env"), "A=1\n");
    const run = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
    run("init", "-q");
    run("add", "-f", "--", `${dir}/.env`);
    expect(gitState(repo, `${dir}/.env`).tracked).toBe(true);
    // macOS also finds it by its composed spelling (git's core.precomposeunicode).
    if (process.platform === "darwin") expect(gitState(repo, `${dir.normalize("NFC")}/.env`).tracked).toBe(true);
  });
  it("sees a tracked path whose non-ASCII case differs on disk", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "repo-case-"));
    fs.mkdirSync(path.join(repo, "CAF\u00c9"));
    fs.writeFileSync(path.join(repo, "CAF\u00c9", ".env"), "A=1\n");
    const run = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
    run("init", "-q");
    run("add", "-f", "--", "CAF\u00c9/.env");
    expect(gitState(repo, "caf\u00e9/.env")).toMatchObject({ tracked: true, trackedAs: "CAF\u00c9/.env" });
  });
  it.skipIf(process.platform === "win32")("never runs a git planted in the repo it asks about", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "repo-planted-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const marker = path.join(repo, "ran");
    fs.writeFileSync(path.join(repo, "git"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${path.delimiter}${PATH}`; // an empty entry, a common shell slip
    try {
      gitState(repo, ".env");
    } finally {
      process.env.PATH = PATH;
    }
    expect(fs.existsSync(marker)).toBe(false);
  });
  it.skipIf(process.platform === "win32")("refuses to trust a git that exits 1 for everything", () => {
    const fake = fs.mkdtempSync(path.join(os.tmpdir(), "fake-git-"));
    fs.writeFileSync(path.join(fake, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "repo-"));
    fs.mkdirSync(path.join(repo, ".git"));
    const PATH = process.env.PATH;
    process.env.PATH = fake;
    try {
      expect(() => gitState(repo, ".env")).toThrow(/git could not say/);
    } finally {
      process.env.PATH = PATH;
    }
  });
});

describe("vault errors", () => {
  const api = (res: () => Response) => new Api("https://vault.convex.site/", undefined, async () => res());

  it("says the vault needs a deploy when it does not know a route", async () => {
    const old = api(() => new Response("No matching routes found", { status: 404 }));
    await expect(old.post("/v1/projects/delete", {})).rejects.toMatchObject({
      status: 404,
      message: expect.stringMatching(/^https:\/\/vault\.convex\.site has no POST \/v1\/projects\/delete\..*npx convex deploy/),
    });
    // The query holds names and ids, which the message has no use for.
    await expect(old.get("/v1/secrets?projectId=p&env=dev")).rejects.toThrow(/has no GET \/v1\/secrets\. /);
  });

  it("keeps the vault's own words when it has some", async () => {
    await expect(api(() => Response.json({ error: "no such project" }, { status: 404 })).get("/v1/envs")).rejects.toThrow(/^no such project$/);
    await expect(api(() => new Response("", { status: 500 })).get("/v1/me")).rejects.toThrow(/^HTTP 500$/);
  });
});
