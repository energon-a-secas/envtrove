import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import type { Fetch } from "../src/core/api";

export const BOOTSTRAP = "test-bootstrap-token-0123456789";
export const URL_ = "https://envtrove-test.convex.site";

export function backend() {
  process.env.ENVTROVE_BOOTSTRAP_TOKEN = BOOTSTRAP;
  process.env.ENVTROVE_KEYSTORE = "file";
  process.env.ENVTROVE_INSECURE_FAST_KDF = "1";
  const t = convexTest(schema, import.meta.glob("../convex/**/*.*s"));
  const fetch: Fetch = (url, init) => {
    const u = new URL(url);
    return t.fetch(u.pathname + u.search, init as RequestInit);
  };
  return { t, fetch };
}

/** A machine is a home directory: its own config, keys and cache. */
export function machine(name: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `envtrove-${name}-`));
  return {
    home,
    use() {
      process.env.ENVTROVE_HOME = home;
    },
  };
}

export function gitRepo(parent: string, name: string, files: Record<string, string>, opts: { ignore?: string[]; track?: string[] } = {}) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  const run = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  run("init", "-q");
  run("config", "user.email", "test@example.com");
  run("config", "user.name", "test");
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), body);
  }
  fs.writeFileSync(path.join(dir, ".gitignore"), (opts.ignore ?? [".env", ".env.local"]).join("\n") + "\n");
  run("add", ".gitignore", ...Object.keys(files).filter((f) => !(opts.ignore ?? [".env", ".env.local"]).includes(f)));
  for (const f of opts.track ?? []) run("add", "-f", f);
  return dir;
}

/** Every byte the backend stores, for "no plaintext" assertions. */
export async function dumpDb(t: ReturnType<typeof convexTest>) {
  return t.run(async (ctx) => {
    const tables = ["account", "devices", "projects", "secrets", "inventory", "audit", "nonces"] as const;
    const all: Record<string, unknown[]> = {};
    for (const tb of tables) all[tb] = await ctx.db.query(tb).collect();
    return JSON.stringify(all);
  });
}

export function tree(dir: string): string {
  let outStr = "";
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else outStr += fs.readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return outStr;
}
