// Run with: node --test desktop/scripts/updater-manifest.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { verifyArtifact, buildManifest, checkSignatures, classify, keyId, notesText } from "./updater-manifest.mjs";
import { existsSync, readFileSync } from "node:fs";

const base = { version: "v0.2.0", repo: "energon-a-secas/envtrove", tag: "v0.2.0", pubDate: "2026-12-01T00:00:00.000Z" };

const confUrl = new URL("../src-tauri/tauri.conf.json", import.meta.url);
const conf = existsSync(confUrl) ? JSON.parse(readFileSync(confUrl, "utf8")) : null;
const read = (p) => readFileSync(new URL(p, new URL("../../", import.meta.url)), "utf8");

test("classifies the bundles tauri-action uploads", () => {
  assert.deepEqual(classify("Envtrove_0.2.0_x64-setup.exe").keys, ["windows-x86_64"]);
  assert.deepEqual(classify("Envtrove_0.2.0_x64_en-US.msi").keys, ["windows-x86_64"]);
  assert.deepEqual(classify("Envtrove_0.2.0_universal.app.tar.gz").keys, ["darwin-aarch64", "darwin-x86_64"]);
  assert.deepEqual(classify("Envtrove_0.2.0_aarch64.app.tar.gz").keys, ["darwin-aarch64"]);
  assert.deepEqual(classify("Envtrove_0.2.0_x64.app.tar.gz").keys, ["darwin-x86_64"]);
  assert.equal(classify("Envtrove_0.2.0_universal.dmg"), null);
  assert.equal(classify("latest.json"), null);
});

test("classifies the fixed names the release workflow renames the bundles to", () => {
  assert.deepEqual(classify("Envtrove-windows-x64-setup.exe").keys, ["windows-x86_64"]);
  assert.equal(classify("Envtrove-windows-x64-setup.exe").rank, 2);
  assert.deepEqual(classify("Envtrove-windows-x64.msi").keys, ["windows-x86_64"]);
  assert.equal(classify("Envtrove-windows-x64.msi").rank, 1);
  assert.deepEqual(classify("updater-macos-universal.app.tar.gz").keys, ["darwin-aarch64", "darwin-x86_64"]);
  assert.equal(classify("Envtrove-macos-universal.dmg"), null);
});

test("prefers NSIS over MSI and serves both Mac archs from a universal build", () => {
  const m = buildManifest({
    ...base,
    sigs: [
      { name: "Envtrove_0.2.0_x64_en-US.msi", signature: "MSI\n" },
      { name: "Envtrove_0.2.0_x64-setup.exe", signature: "NSIS\n" },
      { name: "Envtrove_0.2.0_universal.app.tar.gz", signature: "MAC" },
    ],
  });
  assert.equal(m.version, "0.2.0");
  assert.equal(m.platforms["windows-x86_64"].signature, "NSIS");
  assert.equal(
    m.platforms["windows-x86_64"].url,
    "https://github.com/energon-a-secas/envtrove/releases/download/v0.2.0/Envtrove_0.2.0_x64-setup.exe",
  );
  assert.equal(m.platforms["darwin-aarch64"].signature, "MAC");
  assert.equal(m.platforms["darwin-x86_64"].url, m.platforms["darwin-aarch64"].url);
});

test("falls back to MSI and lets an arch build beat universal", () => {
  const m = buildManifest({
    ...base,
    sigs: [
      { name: "Envtrove_0.2.0_aarch64.app.tar.gz", signature: "ARM" },
      { name: "Envtrove_0.2.0_universal.app.tar.gz", signature: "UNI" },
      { name: "Envtrove_0.2.0_x64_en-US.msi", signature: "MSI" },
    ],
  });
  assert.equal(m.platforms["windows-x86_64"].signature, "MSI");
  assert.equal(m.platforms["darwin-aarch64"].signature, "ARM");
  assert.equal(m.platforms["darwin-x86_64"].signature, "UNI");
});

test("refuses an empty manifest", () => {
  assert.throws(() => buildManifest({ ...base, sigs: [{ name: "x.txt", signature: "" }] }), /no updater bundles/);
});

test("drops the maintainer's HTML comments from the notes", () => {
  assert.equal(notesText("Intro.\r\n\r\n<!-- Before each release:\nfill this in. -->\r\n\r\n## Which file\n"), "Intro.\n\n## Which file");
  const real = notesText(read(".github/release-notes.md"));
  assert.ok(real.length > 0);
  assert.ok(!real.includes("<!--"));
});

// Minisign text, base64-wrapped the way Tauri stores keys and .sig files.
const wrap = (comment, raw) => Buffer.from(`untrusted comment: ${comment}\n${raw.toString("base64")}\n`).toString("base64");
const blob = (idHex, rest) => Buffer.concat([Buffer.from("Ed"), Buffer.from(idHex, "hex").reverse(), Buffer.alloc(rest)]);

const realPubkey = conf?.plugins?.updater?.pubkey?.trim();
test(
  "reads the key id of the app's real public key",
  { skip: !realPubkey && "plugins.updater.pubkey in desktop/src-tauri/tauri.conf.json is empty until the owner runs `npx tauri signer generate`" },
  () => {
    assert.equal(keyId(realPubkey).length, 16);
  },
);

test("refuses signatures made by another key than the app trusts", () => {
  const pub = wrap("minisign public key: E084710D1A89AEF3", blob("E084710D1A89AEF3", 32));
  assert.equal(keyId(pub), "E084710D1A89AEF3");
  const good = { name: "updater-macos-universal.app.tar.gz", signature: wrap("signature from tauri secret key", blob("E084710D1A89AEF3", 64)) };
  const other = { name: "Envtrove-windows-x64-setup.exe", signature: wrap("signature from tauri secret key", blob("344BAE49FE51FFB8", 64)) };
  assert.equal(checkSignatures([good], pub), "E084710D1A89AEF3");
  assert.throws(() => checkSignatures([good, other], pub), /344BAE49FE51FFB8/);
});

test("refuses to vouch for signatures when the app trusts no key", () => {
  const sig = { name: "updater-macos-universal.app.tar.gz", signature: wrap("signature from tauri secret key", blob("E084710D1A89AEF3", 64)) };
  for (const empty of ["", "  \n", undefined]) {
    assert.throws(() => checkSignatures([sig], empty), /plugins\.updater\.pubkey in desktop\/src-tauri\/tauri\.conf\.json is empty/);
  }
});

test("the release turns updater artifacts on with the overlay, at a path tauri-action resolves from desktop/", () => {
  const overlay = JSON.parse(read("desktop/src-tauri/tauri.updater.conf.json"));
  assert.equal(overlay.bundle.createUpdaterArtifacts, true);
  const workflow = read(".github/workflows/release.yml");
  // \r?: CI runs this on Windows too, where the checkout has CRLF line endings.
  assert.match(workflow, /projectPath: desktop\r?\n/);
  assert.ok(workflow.includes("args=--config src-tauri/tauri.updater.conf.json"));
  assert.ok(workflow.includes("--pubkey desktop/src-tauri/tauri.conf.json"));
});

test(
  "the app looks for updates where the release publishes latest.json",
  { skip: !conf && "desktop/src-tauri/tauri.conf.json does not exist yet" },
  () => {
    const repo = JSON.parse(read("package.json")).repository.url.match(/github\.com\/([^/]+\/[^/.]+)/)[1];
    assert.deepEqual(conf.plugins.updater.endpoints, [`https://github.com/${repo}/releases/latest/download/latest.json`]);
    // The release checks the tag against the version because the app refuses an update whose
    // signed version differs from the one latest.json announces.
    assert.equal(conf.plugins.updater.requireSignedVersion, true);
  },
);

test("checks release bytes and authenticated app version, including on prerelease tags", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const id = Buffer.from("12345678");
  const key = wrap("test", Buffer.concat([Buffer.from("Ed"), id, publicKey.export({ type: "spki", format: "der" }).subarray(-32)]));
  const bytes = Buffer.from("release fixture");
  const sig = sign(null, createHash("blake2b512").update(bytes).digest(), privateKey);
  const raw = Buffer.concat([Buffer.from("ED"), id, sig]).toString("base64");
  const trusted = "timestamp:1234\tfile:before-rename.exe\tversion:0.2.0";
  const global = sign(null, Buffer.concat([sig, Buffer.from(trusted)]), privateKey).toString("base64");
  const encode = comment => Buffer.from(`untrusted comment: test\n${raw}\ntrusted comment: ${comment}\n${global}\n`).toString("base64");
  verifyArtifact(bytes, encode(trusted), key, "0.2.0");
  assert.throws(() => verifyArtifact(Buffer.from("changed"), encode(trusted), key, "0.2.0"), /Invalid updater/);
  assert.throws(() => verifyArtifact(bytes, encode(trusted), key, "0.2.0-rc.4"), /Signed version/);
  assert.throws(() => verifyArtifact(bytes, encode(trusted.replace("0.2.0", "0.3.0")), key, "0.3.0"), /Invalid updater/);
});
