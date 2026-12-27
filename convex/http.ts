import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { ed25519 } from "@noble/curves/ed25519.js";
import { HEADER, MAX_SKEW_MS, NAME_RE, SLUG_RE, approvalString, ciString, deleteProjectString, revokeString, signingString } from "./lib/protocol";

type Device = {
  _id: Id<"devices">;
  status: "pending" | "active" | "revoked";
  name: string;
  kind?: "cli" | "browser" | "ci";
  accountWrap?: string;
  ci?: { projectId: string; env: string; keyWrap?: string };
};
type Handler = (ctx: ActionCtx, req: { device: Device; body: any; url: URL }) => Promise<unknown>;

const MAX_BODY = 512 * 1024;
const MAX_CIPHERTEXT = 64 * 1024;

// The dashboard is a static page on another origin. Requests are authenticated by signature (and
// a Clerk bearer token for browser devices), never by cookies, so a permissive origin is safe;
// ENVTROVE_WEB_ORIGIN narrows it to your own dashboard anyway.
const corsHeaders = () => ({
  "access-control-allow-origin": process.env.ENVTROVE_WEB_ORIGIN ?? "*",
  "access-control-allow-headers": "content-type, authorization, x-envtrove-device, x-envtrove-ts, x-envtrove-nonce, x-envtrove-sig",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-max-age": "86400",
  vary: "origin",
});

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...corsHeaders() } });

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const bad = (msg: string) => new HttpError(400, msg);

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const isB64 = (s: unknown, max = MAX_CIPHERTEXT): s is string =>
  typeof s === "string" && s.length > 0 && s.length <= max && /^[A-Za-z0-9+/]+={0,2}$/.test(s);
const str = (x: unknown, re: RegExp, what: string): string => {
  if (typeof x !== "string" || !re.test(x)) throw bad(`invalid ${what}`);
  return x;
};

function verifySig(pubB64: string, message: string, sigB64: string): boolean {
  try {
    return ed25519.verify(b64(sigB64), new TextEncoder().encode(message), b64(pubB64));
  } catch {
    return false;
  }
}

/** Constant-time string compare, for the bootstrap token. */
function safeEqual(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < Math.max(ab.length, bb.length); i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

async function readBody(req: Request): Promise<string> {
  const text = await req.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "body too large");
  return text;
}

function run(fn: (ctx: ActionCtx, req: Request) => Promise<unknown>) {
  return httpAction(async (ctx, req) => {
    try {
      return json(200, (await fn(ctx, req)) ?? { ok: true });
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message });
      const msg = e instanceof Error ? e.message : String(e);
      // Mutation errors (conflicts, duplicates) are the caller's problem, not a 500.
      const known = /conflict|already|unknown|no such|no pending|too many|not initialised|replayed/.test(msg);
      return json(known ? 409 : 500, { error: known ? msg.replace(/^.*?Uncaught Error: /s, "").split("\n")[0] : "internal error" });
    }
  });
}

/**
 * Browser devices are the dashboard. When ENVTROVE_CLERK_SUBJECT is set (the owner's Clerk user id,
 * with CLERK_JWT_ISSUER_DOMAIN in auth.config.ts), they must also carry that user's Clerk token:
 * keys lifted from a browser profile are useless without the sign-in, and the sign-in alone
 * decrypts nothing. Command-line devices sign with a keychain key and need no Clerk.
 */
async function requireOwner(ctx: ActionCtx) {
  const owner = process.env.ENVTROVE_CLERK_SUBJECT;
  if (!owner) return;
  const who = await ctx.auth.getUserIdentity();
  if (!who || who.subject !== owner) throw new HttpError(401, "sign in with the vault owner's account");
}

/**
 * Every route but bootstrap and enroll goes through here: a fresh, unreplayed signature from a known
 * device. A CI identity is refused on every route except one marked `ci`, which refuses the others.
 */
function signed(handler: Handler, opts: { allowPending?: boolean; ci?: boolean } = {}) {
  return run(async (ctx, req) => {
    const url = new URL(req.url);
    const deviceId = req.headers.get(HEADER.device) ?? "";
    const ts = req.headers.get(HEADER.ts) ?? "";
    const nonce = req.headers.get(HEADER.nonce) ?? "";
    const sig = req.headers.get(HEADER.sig) ?? "";
    const body = await readBody(req);
    if (!/^\d{13}$/.test(ts) || Math.abs(Date.now() - Number(ts)) > MAX_SKEW_MS) throw new HttpError(401, "stale or missing timestamp; check the clock");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) throw new HttpError(401, "missing nonce");
    const device = (await ctx.runQuery(internal.vault.getDevice, { deviceId })) as (Device & { signPub: string }) | null;
    if (!device || !isB64(sig, 200)) throw new HttpError(401, "unknown device");
    if (!verifySig(device.signPub, signingString(req.method, url.pathname + url.search, ts, nonce, body), sig))
      throw new HttpError(401, "bad signature");
    if (device.status === "revoked") throw new HttpError(403, "device revoked");
    if (device.status === "pending" && !opts.allowPending) throw new HttpError(403, "device not approved yet");
    if ((device.kind === "ci") !== (opts.ci ?? false))
      throw new HttpError(403, device.kind === "ci" ? "a CI token can only read its own project and environment" : "only a CI token can use this");
    if (device.kind === "browser") await requireOwner(ctx);
    await ctx.runMutation(internal.vault.consumeNonce, { deviceId: device._id, nonce });
    let parsed: any = {};
    if (body) {
      try {
        parsed = JSON.parse(body);
      } catch {
        throw bad("body is not JSON");
      }
    }
    return handler(ctx, { device, body: parsed, url });
  });
}

const http = httpRouter();
const preflight = httpAction(async () => new Response(null, { status: 204, headers: corsHeaders() }));
const route = (method: "GET" | "POST", path: string, handler: ReturnType<typeof httpAction>) => {
  http.route({ path, method, handler });
  try {
    http.route({ path, method: "OPTIONS", handler: preflight });
  } catch {
    /* already registered for a GET/POST pair on the same path */
  }
};

route(
  "GET",
  "/v1/health",
  httpAction(async () => json(200, { ok: true, service: "envtrove" })),
);

// First device only. Needs ENVTROVE_BOOTSTRAP_TOKEN, set with `npx convex env set`.
route(
  "POST",
  "/v1/bootstrap",
  run(async (ctx, req) => {
    const b = JSON.parse(await readBody(req));
    const expected = process.env.ENVTROVE_BOOTSTRAP_TOKEN;
    if (!expected || expected.length < 16) throw new HttpError(403, "ENVTROVE_BOOTSTRAP_TOKEN is not set on the deployment");
    if (typeof b.bootstrapToken !== "string" || !safeEqual(b.bootstrapToken, expected)) throw new HttpError(403, "bad bootstrap token");
    for (const k of ["signPub", "boxPub", "accountWrap", "authPub", "recoveryWrap", "recoverySalt"])
      if (!isB64(b[k])) throw bad(`invalid ${k}`);
    const deviceId = await ctx.runMutation(internal.vault.bootstrap, {
      name: str(b.name, SLUG_RE, "device name"),
      signPub: b.signPub,
      boxPub: b.boxPub,
      accountWrap: b.accountWrap,
      authPub: b.authPub,
      recoveryWrap: b.recoveryWrap,
      recoverySalt: b.recoverySalt,
    });
    return { deviceId };
  }),
);

// Anyone may ask to enroll; nothing is granted until an account-key holder approves.
route(
  "POST",
  "/v1/enroll",
  run(async (ctx, req) => {
    const b = JSON.parse(await readBody(req));
    if (!isB64(b.signPub, 100) || !isB64(b.boxPub, 100)) throw bad("invalid keys");
    const kind = b.kind === "browser" ? "browser" : "cli";
    if (kind === "browser") await requireOwner(ctx);
    const deviceId = await ctx.runMutation(internal.vault.enroll, {
      name: str(b.name, SLUG_RE, "device name"),
      signPub: b.signPub,
      boxPub: b.boxPub,
      kind,
    });
    return { deviceId };
  }),
);

route(
  "GET",
  "/v1/me",
  signed(
    async (ctx, { device, url }) => {
      const res: Record<string, unknown> = { deviceId: device._id, name: device.name, status: device.status };
      if (device.status === "active") res.accountWrap = device.accountWrap;
      if (device.status !== "active" || url.searchParams.get("recovery") === "1") {
        // With the recovery phrase a pending device approves itself, and an active one checks the
        // account key it was given. The wrap is useless without it: 24 words (256 bits) behind Argon2id.
        const acct = await ctx.runQuery(internal.vault.getAccount, {});
        res.recovery = acct && { wrap: acct.recoveryWrap, salt: acct.recoverySalt };
      }
      return res;
    },
    { allowPending: true },
  ),
);

route("GET", "/v1/devices", signed(async (ctx) => ctx.runQuery(internal.vault.listDevices, {})));

route(
  "POST",
  "/v1/devices/approve",
  signed(
    async (ctx, { device, body }) => {
      const target = (await ctx.runQuery(internal.vault.getDevice, { deviceId: String(body.deviceId ?? "") })) as
        | (Device & { signPub: string; boxPub: string })
        | null;
      if (!target || target.status !== "pending") throw new HttpError(404, "no pending device with that id");
      if (device.status === "pending" && device._id !== target._id) throw new HttpError(403, "a pending device can only approve itself");
      if (!isB64(body.accountWrap) || !isB64(body.authSig, 200)) throw bad("invalid approval");
      const acct = await ctx.runQuery(internal.vault.getAccount, {});
      if (!acct) throw new HttpError(409, "vault not initialised");
      const msg = approvalString(target._id, target.signPub, target.boxPub, body.accountWrap);
      if (!verifySig(acct.authPub, msg, body.authSig)) throw new HttpError(403, "approval not signed by the account key");
      await ctx.runMutation(internal.vault.approve, { by: device._id, deviceId: target._id, accountWrap: body.accountWrap });
    },
    { allowPending: true },
  ),
);

route(
  "POST",
  "/v1/devices/revoke",
  signed(async (ctx, { device, body }) => {
    const target = (await ctx.runQuery(internal.vault.getDevice, { deviceId: String(body.deviceId ?? "") })) as Device | null;
    if (!target) throw new HttpError(404, "no such device");
    const acct = await ctx.runQuery(internal.vault.getAccount, {});
    if (!acct || !isB64(body.authSig, 200) || !verifySig(acct.authPub, revokeString(target._id), body.authSig))
      throw new HttpError(403, "revocation not signed by the account key");
    await ctx.runMutation(internal.vault.revoke, { by: device._id, deviceId: target._id });
  }),
);

// A read-only identity for CI. It gets no copy of the account key, only the key of one project wrapped
// under its token, and like approving a machine it needs the account key's signature.
route(
  "POST",
  "/v1/ci",
  signed(async (ctx, { device, body }) => {
    const name = str(body.name, SLUG_RE, "name");
    const projectId = str(body.projectId, /^[0-9a-f-]{36}$/, "projectId");
    const env = str(body.env, SLUG_RE, "env");
    if (!isB64(body.signPub, 100) || !isB64(body.keyWrap, 200) || !isB64(body.authSig, 200)) throw bad("invalid keys");
    const acct = await ctx.runQuery(internal.vault.getAccount, {});
    if (!acct || !verifySig(acct.authPub, ciString(name, body.signPub, projectId, env, body.keyWrap), body.authSig))
      throw new HttpError(403, "CI identity not signed by the account key");
    if (!(await ctx.runQuery(internal.vault.getProject, { projectId }))) throw new HttpError(404, "no such project");
    return { deviceId: await ctx.runMutation(internal.vault.createCi, { by: device._id, name, signPub: body.signPub, projectId, env, keyWrap: body.keyWrap }) };
  }),
);

// The one thing a CI identity can do. What it reads comes from its own row, never from the request.
route(
  "GET",
  "/v1/ci/secrets",
  signed(
    async (ctx, { device }) => {
      const { projectId, env, keyWrap } = device.ci!;
      const project = await ctx.runQuery(internal.vault.getProject, { projectId });
      if (!project || !keyWrap) throw new HttpError(404, "the project of this CI token is gone");
      const slots = (await ctx.runQuery(internal.vault.latest, { projectId, env })) as { name: string; version: number; ciphertext: string | null }[];
      return {
        ...project,
        env,
        keyWrap,
        secrets: slots.filter((x) => x.ciphertext !== null).map(({ name, version, ciphertext }) => ({ name, version, ciphertext })),
      };
    },
    { ci: true },
  ),
);

route("GET", "/v1/projects", signed(async (ctx) => ctx.runQuery(internal.vault.listProjects, {})));

route(
  "POST",
  "/v1/projects",
  signed(async (ctx, { device, body }) => {
    if (!isB64(body.wrappedKey, 200)) throw bad("invalid wrappedKey");
    await ctx.runMutation(internal.vault.createProject, {
      by: device._id,
      projectId: str(body.projectId, /^[0-9a-f-]{36}$/, "projectId"),
      workspace: str(body.workspace, SLUG_RE, "workspace"),
      name: str(body.name, SLUG_RE, "project name"),
      wrappedKey: body.wrappedKey,
    });
  }),
);

// Permanent: the project, its wrapped key and every version of every value in every environment.
// Like revoking a machine it needs the account key's signature, so a stolen machine session alone
// cannot erase history.
route(
  "POST",
  "/v1/projects/delete",
  signed(async (ctx, { device, body }) => {
    const projectId = str(body.projectId, /^[0-9a-f-]{36}$/, "projectId");
    const acct = await ctx.runQuery(internal.vault.getAccount, {});
    if (!acct || !isB64(body.authSig, 200) || !verifySig(acct.authPub, deleteProjectString(projectId), body.authSig))
      throw new HttpError(403, "deletion not signed by the account key");
    if (!(await ctx.runQuery(internal.vault.getProject, { projectId }))) throw new HttpError(404, "no such project");
    let removed = 0;
    for (let i = 0; i < 1000; i++) {
      const r = (await ctx.runMutation(internal.vault.deleteProject, { by: device._id, projectId })) as { removed: number; done: boolean };
      removed += r.removed;
      if (r.done) return { removed };
    }
    throw new HttpError(503, "project only partly deleted; run the delete again to finish");
  }),
);

route(
  "GET",
  "/v1/secrets",
  signed(async (ctx, { url }) =>
    ctx.runQuery(internal.vault.latest, {
      projectId: str(url.searchParams.get("projectId"), /^[0-9a-f-]{36}$/, "projectId"),
      env: str(url.searchParams.get("env"), SLUG_RE, "env"),
    }),
  ),
);

route(
  "GET",
  "/v1/envs",
  signed(async (ctx, { url }) =>
    ctx.runQuery(internal.vault.envs, { projectId: str(url.searchParams.get("projectId"), /^[0-9a-f-]{36}$/, "projectId") }),
  ),
);

route(
  "GET",
  "/v1/history",
  signed(async (ctx, { url }) =>
    ctx.runQuery(internal.vault.history, {
      projectId: str(url.searchParams.get("projectId"), /^[0-9a-f-]{36}$/, "projectId"),
      env: str(url.searchParams.get("env"), SLUG_RE, "env"),
      name: str(url.searchParams.get("name"), NAME_RE, "name"),
    }),
  ),
);

route(
  "POST",
  "/v1/secrets",
  signed(async (ctx, { device, body }) => {
    if (!Array.isArray(body.writes) || body.writes.length === 0 || body.writes.length > 500) throw bad("writes must be 1 to 500 items");
    const writes = body.writes.map((w: any) => {
      if (!Number.isInteger(w?.version) || w.version < 1) throw bad("invalid version");
      if (w.ciphertext !== null && !isB64(w.ciphertext)) throw bad("invalid ciphertext");
      return { name: str(w.name, NAME_RE, "variable name"), version: w.version, ciphertext: w.ciphertext };
    });
    await ctx.runMutation(internal.vault.write, {
      by: device._id,
      projectId: str(body.projectId, /^[0-9a-f-]{36}$/, "projectId"),
      env: str(body.env, SLUG_RE, "env"),
      writes,
    });
  }),
);

route(
  "POST",
  "/v1/inventory",
  signed(async (ctx, { device, body }) => {
    if (typeof body.data !== "string" || body.data.length > 256 * 1024) throw bad("invalid inventory");
    await ctx.runMutation(internal.vault.putInventory, { by: device._id, data: body.data });
  }),
);

route("GET", "/v1/inventory", signed(async (ctx) => ctx.runQuery(internal.vault.listInventory, {})));

route(
  "GET",
  "/v1/audit",
  signed(async (ctx, { url }) => ctx.runQuery(internal.vault.listAudit, { limit: Number(url.searchParams.get("limit") ?? 50) || 50 })),
);

export default http;
