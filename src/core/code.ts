// How a machine or CI token in the vault is shown to a person, first of all the code they compare
// between two screens when approving a machine.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

type Keys = { signPub: string; boxPub: string };
const digits = (code: string) => code.toUpperCase().replace(/[^0-9A-F]/g, "");

/**
 * It covers both of the machine's public keys, because the account key is sealed to one of them
 * and the list of machines comes from the server. 64 bits: a shorter code could be matched by
 * trying keys until one fits, while the machine waits for its approval.
 */
export const deviceCode = (d: Keys) =>
  bytesToHex(sha256(utf8ToBytes(`${d.signPub}\n${d.boxPub}`)))
    .toUpperCase()
    .slice(0, 16)
    .match(/.{4}/g)!
    .join("-");

/** Typed codes may leave out the dashes. */
export const isCodeOf = (d: Keys, code: string) => digits(code) === digits(deviceCode(d));

/** The machine waiting under this code. Only the code will do: an id or a name says nothing about its keys. */
export function pendingByCode<D extends Keys & { status: string }>(devices: D[], code: string): D {
  const pending = devices.filter((d) => d.status === "pending");
  const found = pending.find((d) => isCodeOf(d, code));
  if (found) return found;
  if (digits(code).length === 8) throw new Error("a code has 16 characters. If the other machine shows only 8, it runs an older envtrove: update it and ask to join again, or approve it there with the recovery phrase");
  throw new Error(`no pending device matches ${code}; read the code off the new machine's own screen`);
}

export type Scope = { project: string | null; env: string } | null;

/** What a CI token can read; null for a machine, which can read everything. */
export const scopeLabel = (d: { scope?: Scope }) => (d.scope ? `${d.scope.project ?? "a deleted project"} [${d.scope.env}]` : null);
