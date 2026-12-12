#!/usr/bin/env node
// Compiles the bridge (../src/app/main.ts) into a Node single executable application, the sidecar
// the desktop app runs for every vault and file operation, named the way Tauri's externalBin wants:
//   src-tauri/binaries/envtrove-bridge-<target triple>[.exe]
//
// Steps: esbuild bundles the bridge into one CommonJS file (SEA runs CommonJS only); node writes it
// into a preparation blob; postject injects the blob into a copy of the OFFICIAL Node binary for
// the target, downloaded from nodejs.org and checked against SHASUMS256.txt (a distro or Homebrew
// node links shared libraries and cannot be shipped). On macOS the copy is re-signed ad hoc (Tauri
// signs it again with the Developer ID when one is configured), and universal-apple-darwin gets
// a lipo of both architectures plus the per-arch files Tauri's build script also looks for.
//
// The bridge needs no native addon: the app holds the keychain itself (src/app/relay.ts), so the
// executable is plain JavaScript on Node, the same runtime the test suite runs on.
//
// Usage: node scripts/build-sidecar.mjs [--target <triple>]   (default: TAURI_ENV_TARGET_TRIPLE, else the host)
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postject from "postject";

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(DESKTOP, "..");
const WORK = path.join(DESKTOP, ".sidecar");
const BIN = path.join(DESKTOP, "src-tauri", "binaries");
const NAME = "envtrove-bridge";
const FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

/** Rust target triple -> nodejs.org distribution. */
const DIST = {
  "aarch64-apple-darwin": { os: "darwin", arch: "arm64", kind: "tar.gz" },
  "x86_64-apple-darwin": { os: "darwin", arch: "x64", kind: "tar.gz" },
  "x86_64-pc-windows-msvc": { os: "win", arch: "x64", kind: "exe" },
  "aarch64-pc-windows-msvc": { os: "win", arch: "arm64", kind: "exe" },
  "x86_64-unknown-linux-gnu": { os: "linux", arch: "x64", kind: "tar.gz" },
  "aarch64-unknown-linux-gnu": { os: "linux", arch: "arm64", kind: "tar.gz" },
};

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", ...opts });
const log = (msg) => console.log(`sidecar: ${msg}`);

function hostTriple() {
  try {
    const m = /^host: (.+)$/m.exec(run("rustc", ["-vV"]));
    if (m) return m[1].trim();
  } catch {
    /* no rustc: fall back to Node's view of the host */
  }
  const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
  const os = { darwin: "apple-darwin", win32: "pc-windows-msvc", linux: "unknown-linux-gnu" }[process.platform];
  if (!arch || !os) throw new Error(`unsupported host ${process.platform}-${process.arch}`);
  return `${arch}-${os}`;
}

function targetTriple() {
  const i = process.argv.indexOf("--target");
  return (i > 0 && process.argv[i + 1]) || process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple();
}

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** The official Node binary for one target, cached under .sidecar/node/<version>/ and checksum-verified. */
async function officialNode(triple, version) {
  const d = DIST[triple];
  if (!d) throw new Error(`no Node distribution known for ${triple}`);
  const dir = path.join(WORK, "node", version, `${d.os}-${d.arch}`);
  const exe = path.join(dir, d.os === "win" ? "node.exe" : "node");
  if (fs.existsSync(exe)) return exe;
  fs.mkdirSync(dir, { recursive: true });
  const base = `https://nodejs.org/dist/${version}`;
  const file = d.kind === "exe" ? `win-${d.arch}/node.exe` : `node-${version}-${d.os}-${d.arch}.tar.gz`;
  log(`downloading ${base}/${file}`);
  const [sums, body] = await Promise.all([download(`${base}/SHASUMS256.txt`), download(`${base}/${file}`)]);
  const want = sums.toString("utf8").split("\n").map((l) => l.trim().split(/\s+/)).find(([, f]) => f === file)?.[0];
  const got = crypto.createHash("sha256").update(body).digest("hex");
  if (!want || want !== got) throw new Error(`checksum mismatch for ${file}: expected ${want ?? "an entry in SHASUMS256.txt"}, got ${got}`);
  if (d.kind === "exe") {
    fs.writeFileSync(exe, body);
  } else {
    const archive = path.join(dir, path.basename(file));
    fs.writeFileSync(archive, body);
    run("tar", ["-xzf", archive, "-C", dir, "--strip-components", "2", `node-${version}-${d.os}-${d.arch}/bin/node`]);
    fs.rmSync(archive);
  }
  return exe;
}

async function bundle() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const out = path.join(WORK, "bridge.cjs");
  await build({
    entryPoints: [path.join(ROOT, "src", "app", "main.ts")],
    outfile: out,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    minify: true,
    legalComments: "eof",
    define: { __ENVTROVE_VERSION__: JSON.stringify(pkg.version) },
    logLevel: "warning",
    plugins: [
      {
        // The CLI's keychain binding is a native addon; the bridge never loads it (the app holds the
        // keychain), so it is replaced by a stub that says so if anything ever reaches it.
        name: "no-native-keyring",
        setup(b) {
          b.onResolve({ filter: /^@napi-rs\/keyring$/ }, (a) => ({ path: a.path, namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: "export class Entry { constructor() { throw new Error('the desktop app holds the keychain; the bridge cannot open it'); } }",
            loader: "js",
          }));
        },
      },
    ],
  });
  const blob = path.join(WORK, "bridge.blob");
  const seaConfig = path.join(WORK, "sea-config.json");
  fs.writeFileSync(seaConfig, JSON.stringify({ main: out, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }, null, 2));
  run(process.execPath, ["--experimental-sea-config", seaConfig], { stdio: ["ignore", "ignore", "inherit"] });
  return { blob: fs.readFileSync(blob), kb: Math.round(fs.statSync(out).size / 1024) };
}

const isMac = (t) => t.endsWith("apple-darwin");
const outName = (triple) => path.join(BIN, `${NAME}-${triple}${triple.includes("windows") ? ".exe" : ""}`);

/**
 * Removes the Authenticode signature from a PE file in place: clears the certificate table entry
 * of the optional header's data directory, zeroes the checksum, and cuts the table off the end of
 * the file. Returns false when the file carries no signature. Pure JavaScript, so it works on any
 * build machine, with or without the Windows SDK.
 */
function stripAuthenticode(file) {
  const buf = fs.readFileSync(file);
  const fail = (why) => {
    throw new Error(`${file}: ${why}`);
  };
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) fail("not a PE file (no MZ header)");
  const pe = buf.readUInt32LE(0x3c);
  if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x00004550) fail("not a PE file (no PE header)");
  const opt = pe + 24;
  const magic = buf.readUInt16LE(opt);
  const dirs = opt + (magic === 0x20b ? 112 : magic === 0x10b ? 96 : fail(`unknown optional header magic ${magic.toString(16)}`));
  if (buf.readUInt32LE(dirs - 4) < 5) return false; // NumberOfRvaAndSizes: no security directory
  const entry = dirs + 4 * 8; // IMAGE_DIRECTORY_ENTRY_SECURITY; its address is a file offset
  const at = buf.readUInt32LE(entry);
  const size = buf.readUInt32LE(entry + 4);
  if (at === 0 || size === 0) return false;
  if (at + size > buf.length) fail("the certificate table runs past the end of the file");
  if (buf.length - (at + size) > 7) fail("the certificate table is not at the end of the file");
  buf.writeUInt32LE(0, entry);
  buf.writeUInt32LE(0, entry + 4);
  buf.writeUInt32LE(0, opt + 64); // CheckSum
  fs.writeFileSync(file, buf.subarray(0, at));
  return true;
}

async function inject(triple, blob, version) {
  const node = await officialNode(triple, version);
  const out = outName(triple);
  fs.copyFileSync(node, out);
  fs.chmodSync(out, 0o755);
  if (isMac(triple)) run("codesign", ["--remove-signature", out]);
  // The OpenJS Foundation's Authenticode signature would be broken by the injection; drop it so
  // the file is plainly unsigned rather than invalidly signed (what `signtool remove /s` does).
  if (triple.includes("windows") && stripAuthenticode(out)) log("removed the Node.js Authenticode signature before injecting");
  await postject.inject(out, "NODE_SEA_BLOB", blob, { sentinelFuse: FUSE, machoSegmentName: isMac(triple) ? "NODE_SEA" : undefined, overwrite: true });
  if (isMac(triple)) run("codesign", ["--sign", "-", "--force", out]);
  return out;
}

async function main() {
  const triple = targetTriple();
  const version = process.version;
  fs.mkdirSync(BIN, { recursive: true });
  const { blob, kb } = await bundle();
  log(`bundled the bridge (${kb} KB of JavaScript) for Node ${version}`);
  const made = [];
  if (triple === "universal-apple-darwin") {
    const arm = await inject("aarch64-apple-darwin", blob, version);
    const x64 = await inject("x86_64-apple-darwin", blob, version);
    const uni = outName(triple);
    run("lipo", ["-create", arm, x64, "-output", uni]);
    run("codesign", ["--sign", "-", "--force", uni]);
    made.push(arm, x64, uni);
  } else {
    made.push(await inject(triple, blob, version));
  }
  for (const f of made) log(`wrote ${path.relative(DESKTOP, f)} (${Math.round(fs.statSync(f).size / 1048576)} MB)`);
}

main().catch((e) => {
  console.error(`sidecar: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
