// An unlocked vault on this machine: device keys from the keychain, account key unwrapped from
// the server's sealed copy. Nothing here writes plaintext to disk.
import { Api, q, type Fetch } from "./api.js";
import { approvalString, deleteProjectString } from "../../convex/lib/protocol.js";
import { knownAccount, loadConfig, rememberAccount, type Config } from "./config.js";
import { TOKEN_VAR } from "./ci.js";
import * as c from "./crypto.js";
import { keyAccount, keyStore } from "./keystore.js";

export interface Project {
  projectId: string;
  workspace: string;
  name: string;
  wrappedKey: string;
}

export interface SecretSlot {
  name: string;
  version: number;
  value: string | null; // null = deleted
  createdAt: number;
}

/**
 * Opens the account key the vault holds for this device, and checks that it is the one the device
 * already knew. Sealing needs only the device's public key, so whoever can edit the deployment
 * could put a key of their own there, and everything written afterwards would be readable to them.
 */
export function checkedAccountKey(keys: c.DeviceKeys, accountWrap: string, known: string | undefined): { accountKey: Uint8Array; accountPub: string } {
  const accountKey = c.openSealed(keys, accountWrap);
  const accountPub = c.accountAuthKeys(accountKey).pub;
  if (known && known !== accountPub) throw new AccountKeyChanged();
  return { accountKey, accountPub };
}

export class AccountKeyChanged extends Error {
  constructor() {
    super(
      "the vault sent a different account key than the one this device knows, so nothing was read or written. If you did not set the vault up again yourself, someone changed it on the deployment. If you did, confirm its new recovery phrase on this device (on the command line, `envtrove recover`)",
    );
  }
}

/**
 * The recovery phrase proves which account key is the vault's own. This device remembers that one
 * before anything else happens, then approves itself, or, when the vault says it is approved
 * already, checks the key it was given.
 */
export async function recoverWith(phrase: string, api: Api, keys: c.DeviceKeys, deviceId: string, remember: (accountPub: string) => void): Promise<void> {
  const me = await api.get<{ status: string; accountWrap?: string; recovery?: { wrap: string; salt: string } }>("/v1/me?recovery=1");
  if (!me.recovery) throw new Error("the vault sent nothing to check the phrase against. If its backend is older than this envtrove, run `npx convex deploy` from an up-to-date checkout");
  const accountKey = c.unwrapWithRecovery(phrase, me.recovery.salt, me.recovery.wrap);
  const auth = c.accountAuthKeys(accountKey);
  remember(auth.pub);
  if (me.status === "active") {
    try {
      checkedAccountKey(keys, me.accountWrap ?? "", auth.pub);
      return;
    } catch {
      throw new Error(
        "the phrase is right, but the vault holds another account key for this device, so someone changed it on the deployment. Add this device again and approve it with the phrase (on the command line, `envtrove enroll --url ... --recover`)",
      );
    }
  }
  const accountWrap = c.sealTo(keys.boxPub, accountKey);
  const authSig = c.sign(auth.sec, approvalString(deviceId, keys.signPub, keys.boxPub, accountWrap));
  await api.post("/v1/devices/approve", { deviceId, accountWrap, authSig });
}

export class Session {
  private projectKeys = new Map<string, Uint8Array>();
  private projectsCache?: Project[];

  constructor(
    public cfg: Config,
    public api: Api,
    public keys: c.DeviceKeys,
    public accountKey: Uint8Array,
  ) {}

  static async open(opts: { fetch?: Fetch; cfg?: Config } = {}): Promise<Session> {
    await c.ready();
    const cfg = opts.cfg ?? loadConfig();
    if (!cfg.url || !cfg.deviceId)
      throw new Error(
        process.env[TOKEN_VAR]
          ? `${TOKEN_VAR} works with \`run\`, \`pull\`, \`get\` and \`ci mask\` only; anything else needs an enrolled machine`
          : "this machine is not set up yet: run `envtrove setup` (first machine) or `envtrove enroll`",
      );
    const keys = await keyStore().load(keyAccount(cfg.url));
    if (!keys) throw new Error("device keys are missing from the keychain; enroll this machine again with `envtrove enroll`");
    const api = new Api(cfg.url, { deviceId: cfg.deviceId, signSec: keys.signSec }, opts.fetch);
    const me = await api.get<{ status: string; accountWrap?: string }>("/v1/me");
    if (me.status !== "active" || !me.accountWrap) throw new Error(`this device is ${me.status}; approve it from another device or with \`envtrove recover\``);
    const { accountKey, accountPub } = checkedAccountKey(keys, me.accountWrap, knownAccount(cfg.url));
    rememberAccount(cfg.url, accountPub);
    return new Session(cfg, api, keys, accountKey);
  }

  get fingerprintKey() {
    return c.fingerprintKey(this.accountKey);
  }

  async projects(refresh = false): Promise<Project[]> {
    if (!this.projectsCache || refresh) this.projectsCache = await this.api.get<Project[]>("/v1/projects");
    return this.projectsCache;
  }

  async findProject(workspace: string, name: string): Promise<Project | undefined> {
    return (await this.projects()).find((p) => p.workspace === workspace && p.name === name);
  }

  async ensureProject(workspace: string, name: string): Promise<{ project: Project; created: boolean }> {
    const existing = await this.findProject(workspace, name);
    if (existing) return { project: existing, created: false };
    const projectId = c.randomId();
    const key = c.generateKey();
    const wrappedKey = c.aeadEncrypt(this.accountKey, key, c.aad.projectKey(projectId, workspace, name));
    await this.api.post("/v1/projects", { projectId, workspace, name, wrappedKey });
    this.projectKeys.set(projectId, key);
    const project = { projectId, workspace, name, wrappedKey };
    this.projectsCache?.push(project);
    return { project, created: true };
  }

  /** Deletes the project and every version of every value in it, for good. Returns the versions removed. */
  async deleteProject(p: Project): Promise<number> {
    const authSig = c.sign(c.accountAuthKeys(this.accountKey).sec, deleteProjectString(p.projectId));
    const { removed } = await this.api.post<{ removed: number }>("/v1/projects/delete", { projectId: p.projectId, authSig });
    this.projectKeys.delete(p.projectId);
    if (this.projectsCache) this.projectsCache = this.projectsCache.filter((x) => x.projectId !== p.projectId);
    return removed;
  }

  projectKey(p: Project): Uint8Array {
    let k = this.projectKeys.get(p.projectId);
    if (!k) {
      k = c.aeadDecrypt(this.accountKey, p.wrappedKey, c.aad.projectKey(p.projectId, p.workspace, p.name));
      this.projectKeys.set(p.projectId, k);
    }
    return k;
  }

  async envs(p: Project): Promise<string[]> {
    return this.api.get<string[]>("/v1/envs" + q({ projectId: p.projectId }));
  }

  /** How many variables are set in each environment. Reads names only; nothing is decrypted. */
  async contents(p: Project): Promise<{ env: string; variables: number }[]> {
    const rows: { env: string; variables: number }[] = [];
    for (const env of await this.envs(p)) {
      const slots = await this.api.get<{ ciphertext: string | null }[]>("/v1/secrets" + q({ projectId: p.projectId, env }));
      rows.push({ env, variables: slots.filter((x) => x.ciphertext !== null).length });
    }
    return rows;
  }

  /** Latest value of every variable in one environment, decrypted in memory. Deleted ones are left out. */
  async read(p: Project, env: string): Promise<Map<string, SecretSlot>> {
    const rows = await this.api.get<{ name: string; version: number; ciphertext: string | null; createdAt: number }[]>(
      "/v1/secrets" + q({ projectId: p.projectId, env }),
    );
    const key = this.projectKey(p);
    const out = new Map<string, SecretSlot>();
    for (const r of rows) {
      const value = r.ciphertext === null ? null : c.decryptValue(key, r.ciphertext, p.projectId, env, r.name, r.version);
      out.set(r.name, { name: r.name, version: r.version, value, createdAt: r.createdAt });
    }
    return out;
  }

  async values(p: Project, env: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const [k, slot] of await this.read(p, env)) if (slot.value !== null) out.set(k, slot.value);
    return out;
  }

  /** Writes changes as new versions. `null` deletes. Fails as a whole on a version conflict. */
  async write(p: Project, env: string, changes: Map<string, string | null>, current?: Map<string, SecretSlot>): Promise<number> {
    if (changes.size === 0) return 0;
    const cur = current ?? (await this.read(p, env));
    const key = this.projectKey(p);
    const writes = [...changes].map(([name, value]) => {
      const version = (cur.get(name)?.version ?? 0) + 1;
      return { name, version, ciphertext: value === null ? null : c.encryptValue(key, value, p.projectId, env, name, version) };
    });
    for (let i = 0; i < writes.length; i += 500)
      await this.api.post("/v1/secrets", { projectId: p.projectId, env, writes: writes.slice(i, i + 500) });
    return writes.length;
  }

  async history(p: Project, env: string, name: string) {
    const rows = await this.api.get<{ version: number; ciphertext: string | null; createdAt: number; deviceId: string }[]>(
      "/v1/history" + q({ projectId: p.projectId, env, name }),
    );
    const key = this.projectKey(p);
    return rows
      .sort((a, b) => b.version - a.version)
      .map((r) => ({
        ...r,
        value: r.ciphertext === null ? null : c.decryptValue(key, r.ciphertext, p.projectId, env, name, r.version),
      }));
  }
}
