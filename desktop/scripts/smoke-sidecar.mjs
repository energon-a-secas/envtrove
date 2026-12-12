// Runs the compiled sidecar (src-tauri/binaries/envtrove-bridge-<triple>) the way the app does,
// against a throwaway ENVTROVE_HOME, with no vault and no network:
//   info, state with no config, state with a config but no keys (through the keychain relay),
//   rootsAdd, then find, search and tidy on a temporary folder.
// Usage: node scripts/smoke-sidecar.mjs [--target <triple>]
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argTarget = process.argv.indexOf("--target");
const triple = argTarget > 0 ? process.argv[argTarget + 1] : /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))[1];
const exe = path.join(root, "src-tauri", "binaries", `envtrove-bridge-${triple}${triple.includes("windows") ? ".exe" : ""}`);
if (!fs.existsSync(exe)) {
  console.error(`no sidecar at ${exe}; run npm run build:sidecar first`);
  process.exit(1);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), "envtrove-smoke-"));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "envtrove-smoke-work-"));
const SECRET = "smoke-value-that-must-not-leak";
fs.mkdirSync(path.join(work, "app"));
fs.writeFileSync(path.join(work, "app", ".env"), `SMOKE_TOKEN=${SECRET}\nSMOKE_URL=https://example.test\n`);
fs.writeFileSync(path.join(work, "app", ".env.example"), "SMOKE_TOKEN=\nSMOKE_URL=\nSMOKE_MISSING=\n");

/** One request, as bridge.rs sends it. `keys` answers keychain questions. */
function call(op, args = {}, keys = () => ({ ok: true })) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [], { env: { ...process.env, ENVTROVE_HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    let stderr = "";
    const asked = [];
    child.stderr.on("data", (d) => (stderr += d));
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const msg = JSON.parse(line);
        if (msg.t === "keys") {
          asked.push(msg);
          child.stdin.write(JSON.stringify({ id: msg.id, ...keys(msg) }) + "\n");
        } else if (msg.t === "result") {
          child.stdin.end();
          resolve({ ...msg, asked, stderr });
        }
      }
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (buf.trim()) reject(new Error(`unterminated output: ${buf}`));
      setTimeout(() => reject(new Error(`${op}: exited ${code} without a result\n${stderr}`)), 50);
    });
    child.stdin.write(JSON.stringify({ op, args }) + "\n");
  });
}

let failed = 0;
function check(name, cond, detail) {
  if (cond) console.log(`ok   ${name}`);
  else {
    failed++;
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const started = Date.now();
const info = await call("info");
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
check("info", info.ok && info.data.version === version, JSON.stringify(info));

const none = await call("state");
check("state with no config is none", none.ok && none.data.status === "none", JSON.stringify(none));

fs.mkdirSync(path.join(home, "config"), { recursive: true });
fs.writeFileSync(path.join(home, "config", "config.toml"), 'url = "https://smoke-test-123.convex.site"\ndeviceId = "smoke"\ndefaultEnv = "dev"\nroot = []\n');
const noKeys = await call("state");
check("state asks the app for keys", noKeys.asked.length === 1 && noKeys.asked[0].action === "load" && noKeys.asked[0].account === "device@smoke-test-123.convex.site", JSON.stringify(noKeys.asked));
check("state without keys is no-keys", noKeys.ok && noKeys.data.status === "no-keys", JSON.stringify(noKeys));
fs.rmSync(path.join(home, "config", "config.toml"));

const added = await call("rootsAdd", { name: "smoke", path: work });
check("rootsAdd", added.ok, JSON.stringify(added));

const found = await call("find", { offline: true });
const names = found.ok ? found.data.files.flatMap((f) => f.names).sort() : [];
check("find in roots", found.ok && found.data.files.length === 2 && names.includes("SMOKE_TOKEN") && found.data.reported === false, JSON.stringify(found));

const search = await call("search", { pattern: "SMOKE_T*" });
check("search the last find", search.ok && search.data.rows.length === 2 && search.data.rows.every((r) => r.name === "SMOKE_TOKEN"), JSON.stringify(search));

const tidy = await call("tidy", { paths: [work], offline: true });
check("tidy a chosen folder", tidy.ok && tidy.data.files === 2 && Array.isArray(tidy.data.findings), JSON.stringify(tidy));

const bad = await call("reveal", { projectId: "x", env: "dev", name: "SMOKE_TOKEN" });
check("vault operations need a vault", !bad.ok && bad.code === "not-set-up", JSON.stringify(bad));

const everything = JSON.stringify([info, none, noKeys, added, found, search, tidy, bad]);
check("no value in any result or log", !everything.includes(SECRET));

fs.rmSync(home, { recursive: true, force: true });
fs.rmSync(work, { recursive: true, force: true });
console.log(`${failed ? "FAILED" : "passed"} in ${((Date.now() - started) / 1000).toFixed(1)} s (${path.basename(exe)})`);
process.exit(failed ? 1 : 0);
