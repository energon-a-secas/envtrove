import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Everything stored here is ciphertext, a public key, or a variable NAME.
// No column holds a plaintext secret value or an unwrapped key; see README "Security model".
export default defineSchema({
  // One row: this deployment is one person's vault.
  account: defineTable({
    authPub: v.string(), // Ed25519 public key derived from the account key; signs device approvals
    recoveryWrap: v.string(), // account key sealed under the Argon2id(recovery phrase) key
    recoverySalt: v.string(),
    createdAt: v.number(),
  }),

  devices: defineTable({
    name: v.string(),
    signPub: v.string(), // Ed25519, verifies request signatures
    boxPub: v.string(), // X25519, the account key is sealed to it; empty for a CI identity
    status: v.union(v.literal("pending"), v.literal("active"), v.literal("revoked")),
    // "browser" devices also need the owner's Clerk session on every request, when Clerk is configured.
    // "ci" is a token, not a machine: it never gets the account key and reads only what `ci` names.
    kind: v.optional(v.union(v.literal("cli"), v.literal("browser"), v.literal("ci"))),
    accountWrap: v.optional(v.string()), // sealed box of the account key, set on approval
    ci: v.optional(
      v.object({
        projectId: v.string(),
        env: v.string(),
        keyWrap: v.optional(v.string()), // the project key under a key only the token holds; dropped on revoke
      }),
    ),
    createdAt: v.number(),
    lastSeenAt: v.optional(v.number()),
  })
    .index("by_signPub", ["signPub"])
    .index("by_status", ["status"]),

  projects: defineTable({
    projectId: v.string(), // client-generated UUID, bound into every value's associated data
    workspace: v.string(),
    name: v.string(),
    wrappedKey: v.string(), // project key encrypted under the account key
    createdAt: v.number(),
  })
    .index("by_projectId", ["projectId"])
    .index("by_ws_name", ["workspace", "name"]),

  // Append-only. A write is a new version; a delete is a version with no ciphertext.
  secrets: defineTable({
    projectId: v.string(),
    env: v.string(),
    name: v.string(),
    version: v.number(),
    ciphertext: v.optional(v.string()),
    deviceId: v.id("devices"),
    createdAt: v.number(),
  })
    .index("by_slot", ["projectId", "env", "name", "version"])
    .index("by_project_env", ["projectId", "env"]),

  // Names, file presence and keyed HMACs only. Never values.
  inventory: defineTable({
    deviceId: v.id("devices"),
    reportedAt: v.number(),
    data: v.string(),
  }).index("by_device", ["deviceId"]),

  audit: defineTable({
    deviceId: v.optional(v.id("devices")),
    action: v.string(),
    target: v.string(),
    at: v.number(),
  }).index("by_at", ["at"]),

  nonces: defineTable({
    deviceId: v.id("devices"),
    nonce: v.string(),
    at: v.number(),
  })
    .index("by_device_nonce", ["deviceId", "nonce"])
    .index("by_at", ["at"]),
});
