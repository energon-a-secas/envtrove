// Shared by the Convex HTTP actions and the CLI. Changing anything here is a protocol break.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export const PROTOCOL = "envtrove-v1";
export const MAX_SKEW_MS = 5 * 60 * 1000;

export const HEADER = {
  device: "x-envtrove-device",
  ts: "x-envtrove-ts",
  nonce: "x-envtrove-nonce",
  sig: "x-envtrove-sig",
} as const;

/** The exact bytes a device signs for one request. */
export function signingString(method: string, pathAndQuery: string, ts: string, nonce: string, body: string): string {
  const bodyHash = bytesToHex(sha256(utf8ToBytes(body)));
  return [PROTOCOL, method.toUpperCase(), pathAndQuery, ts, nonce, bodyHash].join("\n");
}

/** What the account auth key signs to approve a device. Binds the wrap to that device's keys. */
export function approvalString(deviceId: string, signPub: string, boxPub: string, accountWrap: string): string {
  const wrapHash = bytesToHex(sha256(utf8ToBytes(accountWrap)));
  return [PROTOCOL, "approve", deviceId, signPub, boxPub, wrapHash].join("\n");
}

/** What the account auth key signs to revoke a device. */
export function revokeString(deviceId: string): string {
  return [PROTOCOL, "revoke", deviceId].join("\n");
}

/** What the account auth key signs to delete a project and every version of every value in it. */
export function deleteProjectString(projectId: string): string {
  return [PROTOCOL, "project.delete", projectId].join("\n");
}

/** What the account auth key signs to create a CI identity. Binds its key to one project and environment. */
export function ciString(name: string, signPub: string, projectId: string, env: string, keyWrap: string): string {
  const wrapHash = bytesToHex(sha256(utf8ToBytes(keyWrap)));
  return [PROTOCOL, "ci.create", name, signPub, projectId, env, wrapHash].join("\n");
}

export const NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
export const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
