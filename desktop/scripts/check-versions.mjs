#!/usr/bin/env node
// Fail unless the four places that carry Envtrove's version agree:
//   package.json                        the npm CLI, and the version the sidecar reports
//   desktop/package.json                the desktop app's UI and sidecar build
//   desktop/src-tauri/tauri.conf.json   what the installers are named after and the updater compares
//   desktop/src-tauri/Cargo.toml        [package] version, compiled into the app
// On success it prints the version, alone on stdout, so a workflow can read it:
//   version=$(node desktop/scripts/check-versions.mjs)
// With --tag, the git tag without its leading "v" must be that version too.
//
// Usage: node desktop/scripts/check-versions.mjs [--tag v0.2.0] [--root <repo root>]

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The `version` of the `[package]` table of a Cargo.toml, or null when it has none. */
export function cargoPackageVersion(toml) {
  let inPackage = false;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    const header = line.match(/^\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/);
    if (header) {
      inPackage = header[1] === "package";
      continue;
    }
    if (!inPackage) continue;
    if (/^version\s*(\.\s*workspace\s*)?=\s*(true|\{)/.test(line)) {
      throw new Error("[package] version is inherited from a workspace, but desktop/src-tauri is a standalone Cargo project: write the version itself");
    }
    const m = line.match(/^version\s*=\s*"([^"]*)"/);
    if (m) return m[1];
  }
  return null;
}

/** The version of every source, as [{ file, version }] or [{ file, error }]. */
export function readVersions(root) {
  const out = [];
  const file = (p) => join(root, p);
  const source = (p, get) => {
    const path = file(p);
    if (!existsSync(path)) return out.push({ file: p, error: `${p} is missing` });
    try {
      const version = get(readFileSync(path, "utf8"), path);
      if (typeof version !== "string" || !version.trim()) return out.push({ file: p, error: `${p} has no version` });
      out.push({ file: p, version: version.trim() });
    } catch (e) {
      out.push({ file: p, error: `${p}: ${e instanceof Error ? e.message : e}` });
    }
  };
  source("package.json", (text) => JSON.parse(text).version);
  source("desktop/package.json", (text) => JSON.parse(text).version);
  source("desktop/src-tauri/tauri.conf.json", (text, path) => {
    const v = JSON.parse(text).version;
    // Tauri also accepts a path to a package.json here, and reads that file's version.
    if (typeof v === "string" && v.endsWith(".json")) return JSON.parse(readFileSync(resolve(dirname(path), v), "utf8")).version;
    if (v === undefined) throw new Error("no version (Tauri would fall back to Cargo.toml; set it so the installers and the updater name it)");
    return v;
  });
  source("desktop/src-tauri/Cargo.toml", (text) => cargoPackageVersion(text));
  return out;
}

/** Problems with `versions` (and the tag, when given), as strings; empty when all is well. */
export function problems(versions, tag) {
  const errors = versions.filter((v) => v.error).map((v) => v.error);
  if (errors.length) return errors;
  const distinct = [...new Set(versions.map((v) => v.version))];
  if (distinct.length > 1) {
    const width = Math.max(...versions.map((v) => v.version.length));
    return [
      "the versions disagree; set all four to the same version:\n" +
        versions.map((v) => `  ${v.version.padEnd(width)}  ${v.file}`).join("\n"),
    ];
  }
  if (tag !== undefined && tag.replace(/^v/, "") !== distinct[0]) {
    return [`the tag ${tag} does not match the version ${distinct[0]} that ${versions.map((v) => v.file).join(", ")} carry`];
  }
  return [];
}

function main() {
  const argv = process.argv.slice(2);
  const opt = (name) => {
    const i = argv.indexOf(`--${name}`);
    if (i < 0) return undefined;
    if (!argv[i + 1]) throw new Error(`--${name} needs a value`);
    return argv[i + 1];
  };
  const here = dirname(fileURLToPath(import.meta.url));
  const root = resolve(opt("root") ?? join(here, "..", ".."));
  const versions = readVersions(root);
  const found = problems(versions, opt("tag"));
  if (found.length) {
    const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
    for (const p of found) console.error(`${prefix}check-versions: ${p}`.replace(/\n/g, prefix ? "%0A" : "\n"));
    if (versions.some((v) => v.error?.endsWith(" is missing"))) console.error(`(looked under ${root})`);
    process.exit(1);
  }
  console.log(versions[0].version);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main();
  } catch (e) {
    console.error(`check-versions: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
}
