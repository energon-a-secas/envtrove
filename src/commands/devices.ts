import os from "node:os";
import type { Command } from "commander";
import { Api, vaultUrl, type Fetch } from "../core/api.js";
import { loadConfig, saveConfig } from "../core/config.js";
import { approvalString, revokeString } from "../../convex/lib/protocol.js";
import { deviceCode, isCodeOf, pendingByCode, scopeLabel, type Scope } from "../core/code.js";
import * as c from "../core/crypto.js";
import { keyAccount, keyStore } from "../core/keystore.js";
import { Session } from "../core/session.js";
import { ago, ask, err, out, table } from "../core/ui.js";

const defaultName = () => os.hostname().replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64) || "device";

/** First machine: create the account key, recovery phrase and the vault itself. */
export async function setup(opts: { url: string; name?: string; bootstrapToken?: string; fetch?: Fetch }) {
  await c.ready();
  const url = vaultUrl(opts.url);
  const token = opts.bootstrapToken ?? process.env.ENVTROVE_BOOTSTRAP_TOKEN;
  if (!token) throw new Error("pass --bootstrap-token or set ENVTROVE_BOOTSTRAP_TOKEN (the value you set on the deployment)");
  const name = opts.name ?? defaultName();
  const keys = c.generateDeviceKeys();
  const accountKey = c.generateKey();
  const phrase = c.newRecoveryPhrase();
  const recovery = c.wrapForRecovery(phrase, accountKey);
  const api = new Api(url, undefined, opts.fetch);
  const { deviceId } = await api.post<{ deviceId: string }>("/v1/bootstrap", {
    bootstrapToken: token,
    name,
    signPub: keys.signPub,
    boxPub: keys.boxPub,
    accountWrap: c.sealTo(keys.boxPub, accountKey),
    authPub: c.accountAuthKeys(accountKey).pub,
    recoveryWrap: recovery.wrap,
    recoverySalt: recovery.salt,
  });
  await keyStore().save(keyAccount(url), keys);
  const cfg = loadConfig();
  saveConfig({ ...cfg, url, deviceId, deviceName: name, accountPub: c.accountAuthKeys(accountKey).pub });
  return { deviceId, phrase, name };
}

/** Another machine: register its keys, then wait for approval or self-approve with the recovery phrase. */
export async function enrollRequest(opts: { url: string; name?: string; fetch?: Fetch }) {
  await c.ready();
  const url = vaultUrl(opts.url);
  const name = opts.name ?? defaultName();
  const keys = c.generateDeviceKeys();
  const { deviceId } = await new Api(url, undefined, opts.fetch).post<{ deviceId: string }>("/v1/enroll", {
    name,
    signPub: keys.signPub,
    boxPub: keys.boxPub,
  });
  await keyStore().save(keyAccount(url), keys);
  saveConfig({ ...loadConfig(), url, deviceId, deviceName: name, accountPub: undefined });
  return { deviceId, code: deviceCode(keys), keys, url };
}

export async function recoverSelf(phrase: string, opts: { fetch?: Fetch } = {}) {
  await c.ready();
  const cfg = loadConfig();
  if (!cfg.url || !cfg.deviceId) throw new Error("run `envtrove enroll --url ...` first");
  const keys = await keyStore().load(keyAccount(cfg.url));
  if (!keys) throw new Error("device keys missing; run `envtrove enroll` again");
  const api = new Api(cfg.url, { deviceId: cfg.deviceId, signSec: keys.signSec }, opts.fetch);
  const me = await api.get<{ status: string; recovery?: { wrap: string; salt: string } }>("/v1/me");
  if (me.status === "active") return;
  if (!me.recovery) throw new Error("the vault has no recovery wrap");
  const accountKey = c.unwrapWithRecovery(phrase, me.recovery.salt, me.recovery.wrap);
  const accountWrap = c.sealTo(keys.boxPub, accountKey);
  const auth = c.accountAuthKeys(accountKey);
  const authSig = c.sign(auth.sec, approvalString(cfg.deviceId, keys.signPub, keys.boxPub, accountWrap));
  await api.post("/v1/devices/approve", { deviceId: cfg.deviceId, accountWrap, authSig });
  saveConfig({ ...loadConfig(), accountPub: auth.pub });
}

export type DeviceRow = {
  id: string;
  name: string;
  kind?: string;
  status: string;
  signPub: string;
  boxPub: string;
  createdAt: number;
  lastSeenAt: number | null;
  scope?: Scope; // CI identities only
};


export async function approve(s: Session, code: string) {
  const d = pendingByCode(await s.api.get<DeviceRow[]>("/v1/devices"), code);
  const accountWrap = c.sealTo(d.boxPub, s.accountKey);
  const authSig = c.sign(c.accountAuthKeys(s.accountKey).sec, approvalString(d.id, d.signPub, d.boxPub, accountWrap));
  await s.api.post("/v1/devices/approve", { deviceId: d.id, accountWrap, authSig });
  return d;
}

export async function revoke(s: Session, codeOrId: string) {
  const all = (await s.api.get<DeviceRow[]>("/v1/devices")).filter((x) => x.id === codeOrId || isCodeOf(x, codeOrId) || x.name === codeOrId);
  // Names come back into use, so an old revoked row must not stand in for the one still working.
  const live = all.filter((x) => x.status !== "revoked");
  if (live.length > 1) throw new Error(`${live.length} devices are called ${codeOrId}; revoke by the code \`envtrove devices\` shows`);
  const d = live[0];
  if (!d) throw new Error(all.length ? `${codeOrId} is already revoked` : `no device matches ${codeOrId}`);
  await s.api.post("/v1/devices/revoke", { deviceId: d.id, authSig: c.sign(c.accountAuthKeys(s.accountKey).sec, revokeString(d.id)) });
  return d;
}

export function register(program: Command) {
  program
    .command("setup")
    .description("create the vault from this machine (first machine only)")
    .requiredOption("--url <url>", "the deployment's HTTP actions URL, https://<name>.convex.site")
    .option("--name <name>", "a name for this machine")
    .option("--bootstrap-token <token>", "the ENVTROVE_BOOTSTRAP_TOKEN set on the deployment")
    .action(async (o) => {
      const r = await setup(o);
      out(`Vault created. This machine is "${r.name}".`);
      out("");
      out("RECOVERY PHRASE. Write it down and keep it offline. It is the only way back in if you lose every device:");
      out("");
      const words = r.phrase.split(" ");
      for (let i = 0; i < words.length; i += 6) out("  " + words.slice(i, i + 6).map((w, j) => `${String(i + j + 1).padStart(2)}. ${w.padEnd(9)}`).join(" "));
      out("");
      out("Next: `envtrove roots add <name> <path>` for each folder of repos, then `envtrove status`.");
    });

  program
    .command("enroll")
    .description("add this machine to an existing vault")
    .requiredOption("--url <url>", "the deployment's HTTP actions URL")
    .option("--name <name>", "a name for this machine")
    .option("--recover", "approve this machine yourself with the recovery phrase")
    .option("--no-wait", "do not wait for approval")
    .action(async (o) => {
      const r = await enrollRequest(o);
      if (o.recover) {
        const phrase = await ask("Recovery phrase: ", { hidden: true });
        await recoverSelf(phrase);
        out("This machine is enrolled.");
        return;
      }
      out(`Requested. On an enrolled machine run:\n\n  envtrove approve ${r.code}\n\nand check it shows the same code: ${r.code}`);
      if (!o.wait) return;
      err("Waiting for approval (Ctrl+C to stop; `envtrove recover` also works later)...");
      const api = new Api(r.url, { deviceId: r.deviceId, signSec: r.keys.signSec });
      for (let i = 0; i < 200; i++) {
        await new Promise((res) => setTimeout(res, 3000));
        const me = await api.get<{ status: string }>("/v1/me");
        if (me.status === "active") return out("Approved. This machine is enrolled.");
        if (me.status === "revoked") throw new Error("the request was rejected");
      }
      throw new Error("timed out waiting for approval");
    });

  program
    .command("recover")
    .description("approve this pending machine with the recovery phrase")
    .action(async () => {
      await recoverSelf(await ask("Recovery phrase: ", { hidden: true }));
      out("This machine is enrolled.");
    });

  program
    .command("devices")
    .description("list the machines and CI tokens of the vault")
    .action(async () => {
      const s = await Session.open();
      const rows = await s.api.get<DeviceRow[]>("/v1/devices");
      out(
        table([
          ["CODE", "NAME", "STATUS", "LAST SEEN", "READS", "ID"],
          ...rows.map((d) => [
            deviceCode(d),
            d.name + (d.id === s.cfg.deviceId ? " (this)" : ""),
            d.status,
            d.lastSeenAt ? ago(d.lastSeenAt) : "never",
            scopeLabel(d) ?? (d.status === "active" ? "everything" : "nothing"),
            d.id,
          ]),
        ]),
      );
    });

  program
    .command("approve <code>")
    .description("approve a pending machine by the code it printed")
    .action(async (code) => {
      const d = await approve(await Session.open(), code);
      out(`Approved ${d.name}.`);
    });

  program
    .command("revoke <device>")
    .description("revoke a machine or a CI token (by code, name or id)")
    .action(async (dev) => {
      const d = await revoke(await Session.open(), dev);
      const scope = scopeLabel(d);
      out(`Revoked ${d.name}. ${scope ? `If its token leaked, rotate the values of ${scope}.` : "It held the account key, so rotate any secret you think it could have read."}`);
    });
}
