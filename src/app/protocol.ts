// The wire between the desktop app (desktop/src-tauri/src/bridge.rs) and this bridge: one JSON
// object per line on the bridge's stdin and stdout. The bridge is spawned once per request.
//
//   app -> bridge, first line   { "op": "projects", "args": { ... } }
//   bridge -> app               { "t": "keys", "id": 1, "action": "load", "account": "device@host" }
//                               { "t": "keys", "id": 2, "action": "save", "account": "...", "secret": "<json>" }
//                               { "t": "keys", "id": 3, "action": "remove", "account": "..." }
//   app -> bridge               { "id": 1, "ok": true, "secret": "<json>" | null }   or   { "id": 1, "ok": false, "error": "..." }
//   bridge -> app, last line    { "t": "result", "ok": true, "data": ... }
//                               { "t": "result", "ok": false, "error": "...", "code": "not-ignored" }
//
// The app owns the OS keychain (same service and account names as the CLI), so the CLI and the
// app share one machine identity. Values travel only in `set` requests and `reveal` results;
// neither side logs a line of this protocol.

export interface Request {
  op: string;
  args?: Record<string, unknown>;
}

export interface KeysMessage {
  t: "keys";
  id: number;
  action: "load" | "save" | "remove";
  account: string;
  secret?: string;
}

export interface KeysReply {
  id: number;
  ok: boolean;
  secret?: string | null;
  error?: string;
}

export type Result = { t: "result"; ok: true; data: unknown } | { t: "result"; ok: false; error: string; code?: ErrorCode };

/** Error kinds the app reacts to; everything else is shown as the message. */
/** vault-error: the vault answered, with an error (a deleted deployment, a server fault). */
/** key-changed: it sent another account key than the one this machine knows. */
export type ErrorCode = "not-ignored" | "tracked" | "unreachable" | "vault-error" | "key-changed" | "not-set-up" | "not-approved" | "bad-request";

export class BridgeError extends Error {
  constructor(public code: ErrorCode, message: string) {
    super(message);
  }
}
