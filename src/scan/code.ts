// Hints, not truth: names the code reads. Anything found here and not declared is "undeclared".
import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";

const CODE_EXT = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".astro", ".py", ".rb", ".go", ".rs", ".php", ".ex", ".exs", ".java", ".kt", ".cs", ".sh"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", "vendor", ".next", ".nuxt", ".svelte-kit", ".venv", "venv", "__pycache__", "target", ".turbo", ".cache", "_generated"]);
const MAX_FILES = 5000;
const MAX_BYTES = 1024 * 1024;

const N = "([A-Z_][A-Z0-9_]*)"; // env names are conventionally upper case; this keeps noise down
const PATTERNS = [
  new RegExp(`process\\.env\\.${N}`, "g"),
  new RegExp(`process\\.env\\[\\s*["'\`]${N}["'\`]\\s*\\]`, "g"),
  new RegExp(`import\\.meta\\.env\\.${N}`, "g"),
  new RegExp(`Bun\\.env\\.${N}`, "g"),
  new RegExp(`os\\.environ\\[\\s*["']${N}["']\\s*\\]`, "g"),
  new RegExp(`os\\.environ\\.get\\(\\s*["']${N}["']`, "g"),
  new RegExp(`os\\.getenv\\(\\s*["']${N}["']`, "g"),
  new RegExp(`os\\.Getenv\\(\\s*"${N}"`, "g"),
  new RegExp(`Deno\\.env\\.get\\(\\s*["']${N}["']`, "g"),
  new RegExp(`ENV\\[\\s*["']${N}["']\\s*\\]`, "g"),
  new RegExp(`ENV\\.fetch\\(\\s*["']${N}["']`, "g"),
  new RegExp(`env::var\\(\\s*"${N}"`, "g"),
  new RegExp(`(?<![A-Za-z0-9_.])env\\(\\s*["']${N}["']`, "g"),
];

/** Runtime-provided names that are never yours to declare. */
export const AMBIENT = new Set(["NODE_ENV", "HOME", "PATH", "PWD", "USER", "SHELL", "TERM", "TZ", "LANG", "CI", "TMPDIR", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "DEV", "PROD", "SSR", "MODE", "BASE_URL", "GITHUB_ACTIONS", "VERCEL", "NETLIFY", "DEBUG"]);

export function scanCode(repo: string): Set<string> {
  const found = new Set<string>();
  let files = 0;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files >= MAX_FILES) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(p);
      } else if (e.isFile() && CODE_EXT.has(path.extname(e.name))) {
        files++;
        try {
          if (fs.statSync(p).size > MAX_BYTES) continue;
          const text = fs.readFileSync(p, "utf8");
          for (const re of PATTERNS) for (const m of text.matchAll(re)) found.add(m[1]);
        } catch {
          /* unreadable file */
        }
      }
    }
  };
  walk(repo);
  for (const a of AMBIENT) found.delete(a);
  return found;
}

/** Names referenced by deploy config: netlify.toml, docker compose, GitHub Actions. */
export function scanDeployConfig(repo: string): Set<string> {
  const found = new Set<string>();
  const read = (rel: string) => {
    try {
      return fs.readFileSync(path.join(repo, rel), "utf8");
    } catch {
      return null;
    }
  };
  const netlify = read("netlify.toml");
  if (netlify) {
    try {
      const t = parseToml(netlify) as any;
      for (const k of Object.keys(t?.build?.environment ?? {})) found.add(k);
      for (const ctx of Object.values<any>(t?.context ?? {})) for (const k of Object.keys(ctx?.environment ?? {})) found.add(k);
    } catch {
      /* malformed toml: skip */
    }
  }
  for (const f of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
    const text = read(f);
    if (text) for (const m of text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)/g)) found.add(m[1]);
  }
  const wf = path.join(repo, ".github", "workflows");
  if (fs.existsSync(wf)) {
    for (const f of fs.readdirSync(wf)) {
      if (!/\.ya?ml$/.test(f)) continue;
      const text = read(path.join(".github", "workflows", f)) ?? "";
      for (const m of text.matchAll(/\$\{\{\s*(?:secrets|vars|env)\.([A-Za-z_][A-Za-z0-9_]*)/g)) if (m[1] !== "GITHUB_TOKEN") found.add(m[1]);
    }
  }
  return found;
}
