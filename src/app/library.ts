// A single, portable, password-encrypted YAML document. No vault or keychain calls.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { parse, stringify } from "yaml";
import { NAME_RE, SLUG_RE } from "../../convex/lib/protocol.js";
import { fileState, writeOwnerOnly } from "../commands/secrets.js";
import * as c from "../core/crypto.js";
import { parseDotenv, serializeDotenv } from "../core/dotenv.js";
import { expandPath } from "../core/paths.js";
import { isTemplate } from "../scan/templates.js";
import type { LibraryView, Profile } from "./library-types.js";

type Args = Record<string, unknown>;
type Group = Profile & { lastSync?: string; destination?: { dir: string; file: string }; entries: [string, string][] };
const format = "envtrove-local-v1";
const maxBytes = 16 * 1024 * 1024;
const revision = (s: string) => createHash("sha256").update(s).digest("hex");
const same = (a: Profile, b: Profile) => a.category === b.category && a.env === b.env;
const label = (p: Profile) => [p.category, p.env, p.project || "(defaults)"].join("/");
const defaults = (groups: Group[], p: Profile) => new Map(groups.find(g => !g.project && same(g, p))?.entries);

function effective(groups: Group[], group: Group) {
  const values = defaults(groups, group);
  for (const [name, value] of group.entries) values.set(name, value);
  return values;
}

// This digest stays inside the encrypted payload. It tracks library edits without reading project files.
const snapshot = (groups: Group[], g: Group) => revision(serializeDotenv(effective(groups, g)));

function summary(groups: Group[], rev: string): LibraryView {
  const values = new Map<string, string[]>();
  const names = new Map<string, Set<string>>();
  const profiles = groups.map(g => {
    for (const [name, value] of g.entries) {
      if (!value) continue;
      const ref = label(g) + " · " + name;
      if (!values.has(value)) values.set(value, []);
      values.get(value)!.push(ref);
      const scoped = g.category + "/" + g.env + " · " + name;
      if (!names.has(scoped)) names.set(scoped, new Set());
      names.get(scoped)!.add(value);
    }
    const own = new Map(g.entries);
    return { category: g.category, project: g.project, env: g.env, destination: g.destination, names: [...own.keys()].sort(),
      pending: !!g.destination && g.lastSync !== snapshot(groups, g),
      inherited: g.project ? [...defaults(groups, g).keys()].filter(k => !own.has(k)).sort() : [] };
  });
  return { revision: rev, profiles, reused: [...values.values()].filter(v => v.length > 1),
    conflicts: [...names].filter(([, v]) => v.size > 1).map(([n]) => n) };
}

function absolute(p: unknown) {
  if (typeof p !== "string" || (!path.isAbsolute(p) && !/^~[\\/]/.test(p))) throw new Error("Choose an absolute path or a path under ~/.");
  return expandPath(p);
}

function readRegular(file: string) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile() || st.size > maxBytes) throw new Error("Expected a regular file up to 16 MiB. Links are not supported.");
  return fs.readFileSync(file, "utf8");
}

// Only create a new ignored file or refresh a previously generated, unedited file for this profile.
function planSync(args: Args, groups: Group[], group: Group, key: Uint8Array, view: LibraryView) {
  const file = args.file;
  if (!group.project || typeof file !== "string" || !/^\.env(?:\.[a-zA-Z0-9_-]+)*$/.test(file) || isTemplate(file))
    throw new Error("Choose a project and a name like .env.local.");
  const target = path.join(fs.realpathSync.native(absolute(args.dir)), file);
  const state = fileState(target);
  if (!state?.ignored || state.tracked) throw new Error("Choose an untracked file ignored by Git in the destination project.");
  const values = effective(groups, group);
  const body = serializeDotenv(values);
  const sign = (text: string) => "# envtrove local " + c.fingerprint(key, JSON.stringify([label(group), text])) + "\n";
  const original = readRegular(target);
  if (!values.size && original === null) throw new Error("No variables to write.");
  if (Buffer.byteLength(sign(body) + body) > 512 * 1024) throw new Error("Generated file exceeds the scan limit of 512 KiB.");
  const previousBody = original?.slice(original.indexOf("\n") + 1) ?? "";
  if (original !== null && original !== sign(previousBody) + previousBody)
    throw new Error("This file is unmanaged, edited or belongs to another profile. Choose a new file name.");
  const before = parseDotenv(original ?? "");
  const token = c.fingerprint(key, JSON.stringify([view.revision, label(group), target, original]));
  const preview = { target, token,
    added: [...values.keys()].filter(n => !before.has(n)),
    changed: [...values.keys()].filter(n => before.has(n) && before.get(n) !== values.get(n)),
    removed: [...before.keys()].filter(n => !values.has(n)) };
  return { preview, destination: { dir: path.dirname(target), file }, apply() {
    if (args.token !== token || readRegular(target) !== original) throw new Error("The destination changed. Preview again.");
    writeOwnerOnly(target, sign(body) + body, original === null);
  } };
}

export async function localLibrary(args: Args, reviewed: (args: Args) => Map<string, string>): Promise<LibraryView> {
  const sodium = await c.ready();
  const file = absolute(args.library);
  if (path.basename(file) !== ".envs") throw new Error("The library file must be named .envs.");
  const { passphrase, action } = args;
  if (typeof passphrase !== "string" || passphrase.length < 12) throw new Error("Use a passphrase of at least 12 characters.");
  const creating = action === "create";
  if (creating) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const old = readRegular(file);
  if (creating && old !== null) throw new Error("A file already exists here. Open it or choose another folder.");
  if (!creating && old === null) throw new Error("Library not found. Create one or check the folder.");
  if (!creating && action !== "open" && args.revision !== revision(old!)) throw new Error("Library changed. Lock and reopen it before continuing.");
  let salt: Uint8Array;
  let key: Uint8Array;
  let groups: Group[];
  try {
    const envelope = old === null ? null : parse(old, { maxAliasCount: 0, logLevel: "silent" });
    if (old !== null && envelope?.format !== format) throw new Error();
    salt = envelope ? c.fromB64(envelope.salt) : sodium.randombytes_buf(sodium.crypto_pwhash_SALTBYTES);
    key = sodium.crypto_pwhash(32, passphrase, salt, 3, 64 * 1024 * 1024, sodium.crypto_pwhash_ALG_ARGON2ID13);
    groups = envelope ? parse(new TextDecoder().decode(c.aeadDecrypt(key, envelope.data, format)), { maxAliasCount: 0, logLevel: "silent" }) : [];
    if (!Array.isArray(groups)) throw new Error();
  } catch {
    throw new Error("Could not unlock this library. Check the passphrase and file.");
  }
  let apply: (() => void) | undefined;
  try {
    if (action === "open") return summary(groups, revision(old!));
    if (!creating) {
      const { category, project, env } = args;
      if (typeof category !== "string" || !SLUG_RE.test(category) || typeof env !== "string" || !SLUG_RE.test(env) ||
          typeof project !== "string" || (project && !SLUG_RE.test(project))) throw new Error("Use short category, project and environment names starting with a letter or number.");
      const profile = { category, project, env };
      const group = groups.find(g => same(g, profile) && g.project === project);
      if (action === "preview" || action === "sync") {
        if (!group) throw new Error("Project not found.");
        const view = summary(groups, revision(old!));
        const plan = planSync(args, groups, group, key, view);
        if (action === "preview") return { ...view, preview: plan.preview };
        group.destination = plan.destination;
        group.lastSync = snapshot(groups, group);
        apply = plan.apply;
      } else {
        const entries = new Map(group?.entries);
        if (action === "import") {
          for (const [k, v] of reviewed(args)) entries.set(k, v);
        } else if (action === "project") {
          if (!project || group) throw new Error("Choose a new project name for this category and environment.");
        } else if (typeof args.name === "string" && NAME_RE.test(args.name)) {
          if (action === "set" && typeof args.value === "string") entries.set(args.name, args.value);
          else if (action === "remove" && entries.has(args.name)) entries.delete(args.name);
          else throw new Error("Invalid library operation.");
        } else throw new Error("Check the variable name or choose a new project.");
        if (group) group.entries = [...entries];
        else groups.push({ ...profile, entries: [...entries] });
      }
    }
    const data = c.aeadEncrypt(key, new TextEncoder().encode(stringify(groups, { lineWidth: 0 })), format);
    const body = stringify({ format, salt: c.toB64(salt), data }, { lineWidth: 0 });
    if (Buffer.byteLength(body) > maxBytes) throw new Error("This library would exceed 16 MiB.");
    const lock = file + ".lock";
    const fd = fs.openSync(lock, "wx", 0o600);
    try {
      if (readRegular(file) !== old) throw new Error("Library changed. Lock and reopen it.");
      apply?.();
      writeOwnerOnly(file, body, creating);
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    }
    return summary(groups, revision(body));
  } finally {
    sodium.memzero(key);
  }
}
