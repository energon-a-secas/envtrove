// Internal functions only. The public surface is convex/http.ts, where every route but
// bootstrap and enroll is gated by a device signature checked before any of these run.
import { internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";

const NONCE_TTL_MS = 10 * 60 * 1000;
const PENDING_TTL_MS = 60 * 60 * 1000;
const MAX_RECENT_PENDING = 5;
// Stored versions removed per transaction when a project is deleted; well inside Convex's limits.
const PURGE_BATCH = 1000;

async function audit(ctx: MutationCtx, deviceId: Id<"devices"> | undefined, action: string, target: string) {
  await ctx.db.insert("audit", { deviceId, action, target, at: Date.now() });
}

const projectRow = (ctx: QueryCtx, projectId: string) =>
  ctx.db.query("projects").withIndex("by_projectId", (q) => q.eq("projectId", projectId)).first();

/** Revoked, and without the wrapped key it could open. */
async function dropDevice(ctx: MutationCtx, d: Doc<"devices">) {
  await ctx.db.patch(d._id, { status: "revoked", accountWrap: undefined, ...(d.ci ? { ci: { projectId: d.ci.projectId, env: d.ci.env } } : {}) });
}

export const getAccount = internalQuery({
  args: {},
  handler: async (ctx) => ctx.db.query("account").first(),
});

export const getDevice = internalQuery({
  args: { deviceId: v.string() },
  handler: async (ctx, { deviceId }) => {
    const id = ctx.db.normalizeId("devices", deviceId);
    return id ? ctx.db.get(id) : null;
  },
});

/** Records a nonce; throws on replay. Also stamps lastSeenAt. */
export const consumeNonce = internalMutation({
  args: { deviceId: v.id("devices"), nonce: v.string() },
  handler: async (ctx, { deviceId, nonce }) => {
    const seen = await ctx.db
      .query("nonces")
      .withIndex("by_device_nonce", (q) => q.eq("deviceId", deviceId).eq("nonce", nonce))
      .first();
    if (seen) throw new Error("replayed request");
    await ctx.db.insert("nonces", { deviceId, nonce, at: Date.now() });
    await ctx.db.patch(deviceId, { lastSeenAt: Date.now() });
  },
});

export const bootstrap = internalMutation({
  args: {
    name: v.string(),
    signPub: v.string(),
    boxPub: v.string(),
    accountWrap: v.string(),
    authPub: v.string(),
    recoveryWrap: v.string(),
    recoverySalt: v.string(),
  },
  handler: async (ctx, a) => {
    if (await ctx.db.query("account").first()) throw new Error("vault already initialised");
    const now = Date.now();
    await ctx.db.insert("account", {
      authPub: a.authPub,
      recoveryWrap: a.recoveryWrap,
      recoverySalt: a.recoverySalt,
      createdAt: now,
    });
    const deviceId = await ctx.db.insert("devices", {
      name: a.name,
      signPub: a.signPub,
      boxPub: a.boxPub,
      status: "active",
      accountWrap: a.accountWrap,
      createdAt: now,
    });
    await audit(ctx, deviceId, "bootstrap", a.name);
    return deviceId;
  },
});

export const enroll = internalMutation({
  args: { name: v.string(), signPub: v.string(), boxPub: v.string(), kind: v.union(v.literal("cli"), v.literal("browser")) },
  handler: async (ctx, a) => {
    if (!(await ctx.db.query("account").first())) throw new Error("vault not initialised");
    const dup = await ctx.db.query("devices").withIndex("by_signPub", (q) => q.eq("signPub", a.signPub)).first();
    if (dup) throw new Error("device key already registered");
    const pending = await ctx.db.query("devices").withIndex("by_status", (q) => q.eq("status", "pending")).collect();
    const recent = pending.filter((d) => d.createdAt > Date.now() - PENDING_TTL_MS);
    if (recent.length >= MAX_RECENT_PENDING) throw new Error("too many pending enrollments, approve or wait an hour");
    const deviceId = await ctx.db.insert("devices", { ...a, status: "pending", createdAt: Date.now() });
    await audit(ctx, deviceId, "enroll.request", a.name);
    return deviceId;
  },
});

export const listDevices = internalQuery({
  args: {},
  handler: async (ctx) =>
    Promise.all(
      (await ctx.db.query("devices").collect()).map(async (d) => {
        const project = d.ci && (await projectRow(ctx, d.ci.projectId));
        return {
          id: d._id,
          name: d.name,
          kind: d.kind ?? "cli",
          status: d.status,
          signPub: d.signPub,
          boxPub: d.boxPub,
          createdAt: d.createdAt,
          lastSeenAt: d.lastSeenAt ?? null,
          // What a CI identity can read; null for a machine, which can read everything.
          scope: d.ci ? { project: project ? `${project.workspace}/${project.name}` : null, env: d.ci.env } : null,
        };
      }),
    ),
});

/** A CI identity: active at once, because the account key's signature on the request is its approval. */
export const createCi = internalMutation({
  args: { by: v.id("devices"), name: v.string(), signPub: v.string(), projectId: v.string(), env: v.string(), keyWrap: v.string() },
  handler: async (ctx, { by, name, signPub, projectId, env, keyWrap }) => {
    const project = await projectRow(ctx, projectId);
    if (!project) throw new Error("no such project");
    // Revoked rows count too, so a signed request seen once cannot bring its identity back.
    const dup = await ctx.db.query("devices").withIndex("by_signPub", (q) => q.eq("signPub", signPub)).first();
    if (dup) throw new Error("device key already registered");
    const named = (await ctx.db.query("devices").collect()).find((d) => d.name === name && d.status !== "revoked");
    if (named) throw new Error(`the name ${name} is already in use; pick another or revoke that one first`);
    const deviceId = await ctx.db.insert("devices", {
      name,
      signPub,
      boxPub: "",
      status: "active",
      kind: "ci",
      ci: { projectId, env, keyWrap },
      createdAt: Date.now(),
    });
    await audit(ctx, by, "ci.create", `${name} (${deviceId}) reads ${project.workspace}/${project.name}:${env}`);
    return deviceId;
  },
});

export const approve = internalMutation({
  args: { by: v.id("devices"), deviceId: v.id("devices"), accountWrap: v.string() },
  handler: async (ctx, { by, deviceId, accountWrap }) => {
    const d = await ctx.db.get(deviceId);
    if (!d || d.status !== "pending") throw new Error("no pending device with that id");
    await ctx.db.patch(deviceId, { status: "active", accountWrap });
    await audit(ctx, by, "device.approve", `${d.name} (${deviceId})`);
  },
});

export const revoke = internalMutation({
  args: { by: v.id("devices"), deviceId: v.id("devices") },
  handler: async (ctx, { by, deviceId }) => {
    const d = await ctx.db.get(deviceId);
    if (!d) throw new Error("no such device");
    // Names are used again, and versions up to 0.2.0-rc.4 take the first entry with that name.
    if (d.status === "revoked") throw new Error("that entry is already revoked; if a newer one has the same name, revoke it by its code or id");
    await dropDevice(ctx, d);
    await audit(ctx, by, "device.revoke", `${d.name} (${deviceId})`);
  },
});

export const listProjects = internalQuery({
  args: {},
  handler: async (ctx) =>
    (await ctx.db.query("projects").collect()).map(({ projectId, workspace, name, wrappedKey }) => ({
      projectId,
      workspace,
      name,
      wrappedKey,
    })),
});

export const createProject = internalMutation({
  args: { by: v.id("devices"), projectId: v.string(), workspace: v.string(), name: v.string(), wrappedKey: v.string() },
  handler: async (ctx, a) => {
    const byName = await ctx.db
      .query("projects")
      .withIndex("by_ws_name", (q) => q.eq("workspace", a.workspace).eq("name", a.name))
      .first();
    if (byName) throw new Error(`project ${a.workspace}/${a.name} already exists`);
    await ctx.db.insert("projects", {
      projectId: a.projectId,
      workspace: a.workspace,
      name: a.name,
      wrappedKey: a.wrappedKey,
      createdAt: Date.now(),
    });
    await audit(ctx, a.by, "project.create", `${a.workspace}/${a.name}`);
  },
});

export const getProject = internalQuery({
  args: { projectId: v.string() },
  handler: async (ctx, { projectId }) => {
    const p = await projectRow(ctx, projectId);
    return p && { projectId: p.projectId, workspace: p.workspace, name: p.name };
  },
});

/**
 * Deletes one batch of a project's stored versions, and the project itself once none are left.
 * Called in a loop by the HTTP route, so a project too large for one transaction still goes, and
 * an interrupted delete leaves the project listed and finishes when run again. Writes landing
 * between batches are swept up by the last one, which removes the project in the same transaction.
 */
export const deleteProject = internalMutation({
  args: { by: v.id("devices"), projectId: v.string() },
  handler: async (ctx, { by, projectId }) => {
    const project = await projectRow(ctx, projectId);
    if (!project) throw new Error("no such project");
    const rows = await ctx.db
      .query("secrets")
      .withIndex("by_project_env", (q) => q.eq("projectId", projectId))
      .take(PURGE_BATCH);
    for (const r of rows) await ctx.db.delete(r._id);
    if (rows.length === PURGE_BATCH) return { removed: rows.length, done: false };
    await ctx.db.delete(project._id);
    await audit(ctx, by, "project.delete", `${project.workspace}/${project.name}`);
    // A CI identity of a project that is gone has nothing left to read.
    for (const d of await ctx.db.query("devices").collect()) {
      if (d.ci?.projectId !== projectId || d.status === "revoked") continue;
      await dropDevice(ctx, d);
      await audit(ctx, by, "device.revoke", `${d.name} (${d._id})`);
    }
    return { removed: rows.length, done: true };
  },
});

/** Latest version of every name in one environment. Deleted names come back with ciphertext null. */
export const latest = internalQuery({
  args: { projectId: v.string(), env: v.string() },
  handler: async (ctx, { projectId, env }) => {
    const rows = await ctx.db
      .query("secrets")
      .withIndex("by_project_env", (q) => q.eq("projectId", projectId).eq("env", env))
      .collect();
    const top = new Map<string, (typeof rows)[number]>();
    for (const r of rows) {
      const cur = top.get(r.name);
      if (!cur || r.version > cur.version) top.set(r.name, r);
    }
    return [...top.values()].map((r) => ({
      name: r.name,
      version: r.version,
      ciphertext: r.ciphertext ?? null,
      createdAt: r.createdAt,
    }));
  },
});

export const history = internalQuery({
  args: { projectId: v.string(), env: v.string(), name: v.string() },
  handler: async (ctx, { projectId, env, name }) =>
    (
      await ctx.db
        .query("secrets")
        .withIndex("by_slot", (q) => q.eq("projectId", projectId).eq("env", env).eq("name", name))
        .collect()
    ).map((r) => ({ version: r.version, ciphertext: r.ciphertext ?? null, createdAt: r.createdAt, deviceId: r.deviceId })),
});

/** All-or-nothing. Each write must name exactly latest+1, so two machines cannot silently clobber each other. */
export const write = internalMutation({
  args: {
    by: v.id("devices"),
    projectId: v.string(),
    env: v.string(),
    writes: v.array(v.object({ name: v.string(), version: v.number(), ciphertext: v.union(v.string(), v.null()) })),
  },
  handler: async (ctx, { by, projectId, env, writes }) => {
    const project = await projectRow(ctx, projectId);
    if (!project) throw new Error("unknown project");
    const now = Date.now();
    for (const w of writes) {
      const prev = await ctx.db
        .query("secrets")
        .withIndex("by_slot", (q) => q.eq("projectId", projectId).eq("env", env).eq("name", w.name))
        .order("desc")
        .first();
      const expected = (prev?.version ?? 0) + 1;
      if (w.version !== expected) throw new Error(`version conflict on ${w.name}: expected ${expected}, got ${w.version}. Pull and retry.`);
      await ctx.db.insert("secrets", {
        projectId,
        env,
        name: w.name,
        version: w.version,
        ciphertext: w.ciphertext ?? undefined,
        deviceId: by,
        createdAt: now,
      });
    }
    await audit(ctx, by, "secrets.write", `${project.workspace}/${project.name}:${env} ${writes.map((w) => w.name).join(",")}`);
  },
});

export const putInventory = internalMutation({
  args: { by: v.id("devices"), data: v.string() },
  handler: async (ctx, { by, data }) => {
    const prev = await ctx.db.query("inventory").withIndex("by_device", (q) => q.eq("deviceId", by)).first();
    if (prev) await ctx.db.patch(prev._id, { data, reportedAt: Date.now() });
    else await ctx.db.insert("inventory", { deviceId: by, data, reportedAt: Date.now() });
  },
});

export const listInventory = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("inventory").collect();
    const out = [];
    for (const r of rows) {
      const d = await ctx.db.get(r.deviceId);
      if (d && d.status === "active") out.push({ deviceId: r.deviceId, device: d.name, reportedAt: r.reportedAt, data: r.data });
    }
    return out;
  },
});

export const listAudit = internalQuery({
  args: { limit: v.number() },
  handler: async (ctx, { limit }) => {
    const rows = await ctx.db.query("audit").withIndex("by_at").order("desc").take(Math.min(limit, 500));
    return rows.map((r) => ({ at: r.at, deviceId: r.deviceId ?? null, action: r.action, target: r.target }));
  },
});

/** Cron: forget old nonces (the timestamp window already rejects them) and stale pending devices. */
export const sweep = internalMutation({
  args: {},
  handler: async (ctx) => {
    const old = await ctx.db.query("nonces").withIndex("by_at", (q) => q.lt("at", Date.now() - NONCE_TTL_MS)).take(500);
    for (const n of old) await ctx.db.delete(n._id);
    const pending = await ctx.db.query("devices").withIndex("by_status", (q) => q.eq("status", "pending")).collect();
    for (const d of pending) if (d.createdAt < Date.now() - PENDING_TTL_MS) await ctx.db.delete(d._id);
  },
});

export const envs = internalQuery({
  args: { projectId: v.string() },
  handler: async (ctx, { projectId }) => {
    const seen = new Set<string>();
    for await (const r of ctx.db.query("secrets").withIndex("by_project_env", (q) => q.eq("projectId", projectId))) seen.add(r.env);
    return [...seen].sort();
  },
});
