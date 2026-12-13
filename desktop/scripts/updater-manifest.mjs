#!/usr/bin/env node
// Build the Tauri updater manifest (latest.json) from the signatures of a GitHub release.
//
// The release workflow runs this once, after every platform job has uploaded its bundles and
// `.sig` files, so parallel jobs never race to edit one latest.json. Asset names are the ones
// tauri-action uploads, or the fixed names the release workflow renames them to first
// (Envtrove-windows-x64-setup.exe, Envtrove-windows-x64.msi, updater-macos-universal.app.tar.gz):
//   Envtrove_<v>_x64-setup.exe(.sig)          windows-x86_64 (NSIS, preferred)
//   Envtrove_<v>_x64_en-US.msi(.sig)          windows-x86_64 fallback when there is no NSIS
//   Envtrove_<v>_universal.app.tar.gz(.sig)   darwin-aarch64 and darwin-x86_64
//   Envtrove_<v>_aarch64.app.tar.gz(.sig)     darwin-aarch64
//   Envtrove_<v>_x64.app.tar.gz(.sig)         darwin-x86_64
//   Envtrove_<v>_amd64.AppImage(.sig)         linux-x86_64
//
// Usage: node desktop/scripts/updater-manifest.mjs --dir <folder with .sig files> --repo owner/name
//          --tag v0.2.0 [--notes-file notes.md] [--out latest.json]
//          [--pubkey desktop/src-tauri/tauri.conf.json]

import { createHash, verify } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ARCH = { x64: "x86_64", amd64: "x86_64", x86_64: "x86_64", aarch64: "aarch64", arm64: "aarch64", x86: "i686", i686: "i686" };

/** Which updater platform keys a bundle serves, and how strongly (higher wins). */
export function classify(name) {
  let m;
  if ((m = name.match(/[_-](x64|arm64|x86)-setup\.exe$/))) return { keys: [`windows-${ARCH[m[1]]}`], rank: 2 };
  if ((m = name.match(/[_-](x64|arm64|x86)(?:_[A-Za-z-]+)?\.msi$/))) return { keys: [`windows-${ARCH[m[1]]}`], rank: 1 };
  if ((m = name.match(/[_-](universal|aarch64|x64)\.app\.tar\.gz$/))) {
    // An arch-specific build beats the universal one for its own arch.
    return m[1] === "universal" ? { keys: ["darwin-aarch64", "darwin-x86_64"], rank: 1 } : { keys: [`darwin-${ARCH[m[1]]}`], rank: 2 };
  }
  if ((m = name.match(/_(amd64|aarch64)\.AppImage$/))) return { keys: [`linux-${ARCH[m[1]]}`], rank: 2 };
  return null;
}

/** `sigs`: [{ name: bundle file name (without .sig), signature: .sig file content }]. */
export function buildManifest({ version, repo, tag, notes = "", pubDate = new Date().toISOString(), sigs }) {
  const platforms = {};
  const rank = {};
  for (const { name, signature } of sigs) {
    const c = classify(name);
    if (!c) continue;
    for (const key of c.keys) {
      if ((rank[key] ?? 0) >= c.rank) continue;
      rank[key] = c.rank;
      platforms[key] = {
        signature: signature.trim(),
        url: `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`,
      };
    }
  }
  if (Object.keys(platforms).length === 0) throw new Error("no updater bundles with signatures found");
  return { version: version.replace(/^v/, ""), notes, pub_date: pubDate, platforms };
}

/** The minisign key id (8 bytes, hex as minisign prints it) of a Tauri public key or `.sig`
 *  file. Both are base64 of minisign's text form; the second line is base64 of
 *  `alg(2) + keyid(8, little-endian) + ...`. */
export function keyId(tauriBase64) {
  const text = Buffer.from(tauriBase64.trim(), "base64").toString("utf8");
  const line = text.split(/\r?\n/)[1];
  if (!line) throw new Error("not a minisign key or signature");
  const raw = Buffer.from(line.trim(), "base64");
  if (raw.length < 10) throw new Error("minisign data too short");
  return Buffer.from(raw.subarray(2, 10)).reverse().toString("hex").toUpperCase();
}

/** Throw when any signature was made by another key than `pubkey` (the app's trusted key).
 *  Signing never checks this, so a wrong TAURI_SIGNING_PRIVATE_KEY (another app's key, or a
 *  regenerated one) would publish updates that every installed copy rejects. An empty `pubkey`
 *  is refused too: an app built with one can never verify an update. */
export function checkSignatures(sigs, pubkey) {
  if (typeof pubkey !== "string" || !pubkey.trim()) {
    throw new Error("plugins.updater.pubkey in desktop/src-tauri/tauri.conf.json is empty, so the app trusts no update key. Paste the public key that `npx tauri signer generate` printed for TAURI_SIGNING_PRIVATE_KEY into it.");
  }
  const want = keyId(pubkey);
  const wrong = sigs.filter((s) => keyId(s.signature) !== want).map((s) => `${s.name} (key ${keyId(s.signature)})`);
  if (wrong.length) throw new Error(`signed with a key the app does not trust (it trusts ${want}): ${wrong.join(", ")}. Set TAURI_SIGNING_PRIVATE_KEY to the key for ${want}, or put the new public key in desktop/src-tauri/tauri.conf.json.`);
  return want;
}

/** Check Tauri's prehashed minisign signature and authenticated version on the uploaded bytes.
 * The trusted file name precedes the release workflow's rename and is deliberately ignored. */
export function verifyArtifact(bytes, signature, publicKey, version) {
  const decode = text => Buffer.from(text.trim(), "base64").toString("utf8").split(/\r?\n/);
  const pub = Buffer.from(decode(publicKey)[1], "base64");
  const [, line, comment, global] = decode(signature);
  const raw = Buffer.from(line, "base64");
  if (pub.length !== 42 || pub.toString("ascii", 0, 2) !== "Ed" || raw.length !== 74 ||
      raw.toString("ascii", 0, 2) !== "ED" || !raw.subarray(2, 10).equals(pub.subarray(2, 10)) ||
      !comment?.startsWith("trusted comment: ") || !global) throw new Error("Invalid minisign format or key");
  const key = {
    format: "der", type: "spki",
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub.subarray(10)]),
  };
  const sig = raw.subarray(10);
  const trusted = comment.slice("trusted comment: ".length);
  if (!verify(null, createHash("blake2b512").update(bytes).digest(), key, sig) ||
      !verify(null, Buffer.concat([sig, Buffer.from(trusted)]), key, Buffer.from(global, "base64")))
    throw new Error("Invalid updater signature");
  const versions = trusted.split("\t").filter(field => field.startsWith("version:"));
  if (versions.length !== 1 || versions[0] !== "version:" + version) throw new Error("Signed version differs from manifest");
}

/** The release notes as latest.json carries them. HTML comments go: .github/release-notes.md
 *  holds instructions for the maintainer in one, which the release page hides but an app that
 *  shows `notes` would print as text. */
export function notesText(markdown) {
  return markdown.replace(/<!--[\s\S]*?-->/g, "").replace(/(\r?\n){3,}/g, "\n\n").trim();
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^--/, "")] = argv[i + 1];
  return out;
}

function main() {
  const a = args(process.argv.slice(2));
  for (const k of ["dir", "repo", "tag"]) if (!a[k]) throw new Error(`missing --${k}`);
  const sigs = readdirSync(a.dir)
    .filter((f) => f.endsWith(".sig"))
    .map((f) => ({ name: f.slice(0, -4), signature: readFileSync(join(a.dir, f), "utf8") }));
  if (a.pubkey) {
    const conf = JSON.parse(readFileSync(a.pubkey, "utf8"));
    const id = checkSignatures(sigs, conf.plugins?.updater?.pubkey);
    if (a.artifacts) {
      for (const name of ["Envtrove-windows-x64-setup.exe", "Envtrove-windows-x64.msi", "updater-macos-universal.app.tar.gz"]) {
        const signed = sigs.find(s => s.name === name);
        if (!signed) throw new Error("Missing signature for " + name);
        verifyArtifact(readFileSync(join(a.artifacts, name)), signed.signature, conf.plugins.updater.pubkey, a.version);
        console.log("Verified " + name + " for version " + a.version);
      }
      if (sigs.length !== 3) throw new Error("Unexpected extra updater signatures");
    }
    console.log(`signatures match the app's updater key ${id}`);
  }
  const manifest = buildManifest({
    version: a.version ?? a.tag,
    repo: a.repo,
    tag: a.tag,
    notes: a["notes-file"] ? notesText(readFileSync(a["notes-file"], "utf8")) : "",
    sigs,
  });
  writeFileSync(a.out ?? "latest.json", JSON.stringify(manifest, null, 2) + "\n");
  console.log(`latest.json: ${manifest.version} for ${Object.keys(manifest.platforms).sort().join(", ")}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
