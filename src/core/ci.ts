// Read-only access for CI: one token that reads one environment of one project, and nothing else.
// The token holds a seed made on the creating machine. The vault keeps only its public half and the
// project key wrapped under it, so neither the vault nor a leaked database can read with it.
import { ciString } from "../../convex/lib/protocol.js";
import { Api, vaultUrl, type Fetch } from "./api.js";
import * as c from "./crypto.js";
import type { Project, Session } from "./session.js";

/** The variable CI jobs keep the token in. */
export const TOKEN_VAR = "ENVTROVE_TOKEN";
const PREFIX = "envtrove_ci_";

interface CiToken {
  url: string;
  id: string;
  seed: Uint8Array;
}

const encodeToken = (t: CiToken) => PREFIX + Buffer.from(JSON.stringify({ url: t.url, id: t.id, seed: c.toB64(t.seed) })).toString("base64url");

/** Errors never quote the token. */
export function parseToken(raw: string): CiToken {
  try {
    const text = raw.trim();
    if (!text.startsWith(PREFIX)) throw new Error();
    const t = JSON.parse(Buffer.from(text.slice(PREFIX.length), "base64url").toString("utf8"));
    const seed = c.fromB64(t.seed);
    if (typeof t.id !== "string" || seed.length !== 32) throw new Error();
    return { url: vaultUrl(t.url), id: t.id, seed };
  } catch {
    throw new Error(`${TOKEN_VAR} is not a whole envtrove CI token; copy it again, or make a new one with \`envtrove ci create\``);
  }
}

/** Makes the identity and returns its token, which exists nowhere else. */
export async function createCi(s: Session, p: Project, env: string, name: string): Promise<string> {
  const seed = c.generateKey();
  const keys = c.ciKeys(seed);
  const keyWrap = c.aeadEncrypt(keys.wrapKey, s.projectKey(p), c.aad.ci(p.projectId, p.workspace, p.name, env));
  const authSig = c.sign(c.accountAuthKeys(s.accountKey).sec, ciString(name, keys.signPub, p.projectId, env, keyWrap));
  const { deviceId } = await s.api.post<{ deviceId: string }>("/v1/ci", { name, signPub: keys.signPub, projectId: p.projectId, env, keyWrap, authSig });
  return encodeToken({ url: s.api.baseUrl, id: deviceId, seed });
}

export interface CiValues {
  workspace: string;
  projectName: string;
  env: string;
  values: Map<string, string>;
}

/**
 * What the token reads, decrypted in memory. The wrapped key names the project and environment, so
 * nothing the vault says about them is used before it proves true.
 */
export async function readWithToken(raw: string, opts: { fetch?: Fetch } = {}): Promise<CiValues> {
  await c.ready();
  const token = parseToken(raw);
  const keys = c.ciKeys(token.seed);
  const r = await new Api(token.url, { deviceId: token.id, signSec: keys.signSec }, opts.fetch).get<{
    workspace: string;
    name: string;
    projectId: string;
    env: string;
    keyWrap: string;
    secrets: { name: string; version: number; ciphertext: string }[];
  }>("/v1/ci/secrets");
  const key = c.aeadDecrypt(keys.wrapKey, r.keyWrap, c.aad.ci(r.projectId, r.workspace, r.name, r.env));
  return {
    workspace: r.workspace,
    projectName: r.name,
    env: r.env,
    values: new Map(r.secrets.map((x) => [x.name, c.decryptValue(key, x.ciphertext, r.projectId, r.env, x.name, x.version)])),
  };
}
