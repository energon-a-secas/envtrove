// The whole crypto layer. libsodium primitives only, no hand-rolled constructions:
//   crypto_box_seal                 account key -> each device's X25519 key
//   xchacha20poly1305_ietf (AEAD)   values, project keys, recovery wrap; associated data binds each ciphertext to its slot
//   crypto_sign (Ed25519)           request signatures, approval signatures
//   crypto_kdf_derive_from_key      account key -> auth signing seed, inventory HMAC key; CI token -> its two keys
//   crypto_pwhash (Argon2id)        recovery phrase -> recovery key
//   crypto_generichash (keyed)      drift and leak fingerprints
import _sodium from "libsodium-wrappers-sumo";
import { generateMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

let sodium: typeof _sodium;
export async function ready(): Promise<typeof _sodium> {
  if (!sodium) {
    await _sodium.ready;
    sodium = _sodium;
  }
  return sodium;
}
function s(): typeof _sodium {
  if (!sodium) throw new Error("crypto not initialised: await ready() first");
  return sodium;
}

export const toB64 = (b: Uint8Array) => s().to_base64(b, s().base64_variants.ORIGINAL);
export const fromB64 = (x: string) => s().from_base64(x, s().base64_variants.ORIGINAL);
const utf8 = (x: string) => new TextEncoder().encode(x);

export interface DeviceKeys {
  signPub: string;
  signSec: string;
  boxPub: string;
  boxSec: string;
}

export function generateDeviceKeys(): DeviceKeys {
  const sign = s().crypto_sign_keypair();
  const box = s().crypto_box_keypair();
  return {
    signPub: toB64(sign.publicKey),
    signSec: toB64(sign.privateKey),
    boxPub: toB64(box.publicKey),
    boxSec: toB64(box.privateKey),
  };
}

export const generateKey = (): Uint8Array => s().crypto_aead_xchacha20poly1305_ietf_keygen();

export function sealTo(boxPubB64: string, data: Uint8Array): string {
  return toB64(s().crypto_box_seal(data, fromB64(boxPubB64)));
}

export function openSealed(keys: Pick<DeviceKeys, "boxPub" | "boxSec">, sealedB64: string): Uint8Array {
  return s().crypto_box_seal_open(fromB64(sealedB64), fromB64(keys.boxPub), fromB64(keys.boxSec));
}

export function sign(signSecB64: string, message: string): string {
  return toB64(s().crypto_sign_detached(utf8(message), fromB64(signSecB64)));
}

/** Ed25519 key pair every holder of the account key can derive; the server knows only the public half. */
export function accountAuthKeys(accountKey: Uint8Array): { pub: string; sec: string } {
  const seed = s().crypto_kdf_derive_from_key(32, 1, "envtrovA", accountKey);
  const kp = s().crypto_sign_seed_keypair(seed);
  return { pub: toB64(kp.publicKey), sec: toB64(kp.privateKey) };
}

/** A CI token's two keys: one signs its requests, the other opens the project key wrapped for it. */
export function ciKeys(seed: Uint8Array): { signPub: string; signSec: string; wrapKey: Uint8Array } {
  const kp = s().crypto_sign_seed_keypair(s().crypto_kdf_derive_from_key(32, 1, "envtrovC", seed));
  return { signPub: toB64(kp.publicKey), signSec: toB64(kp.privateKey), wrapKey: s().crypto_kdf_derive_from_key(32, 2, "envtrovC", seed) };
}

/** Key for fingerprints sent to the server. Derived from the account key, so the server cannot test guesses. */
export function fingerprintKey(accountKey: Uint8Array): Uint8Array {
  return s().crypto_kdf_derive_from_key(32, 2, "envtrovH", accountKey);
}

export function fingerprint(key: Uint8Array, value: string): string {
  return s().to_hex(s().crypto_generichash(16, utf8(value), key));
}

export function aeadEncrypt(key: Uint8Array, plaintext: Uint8Array, aad: string): string {
  const nonce = s().randombytes_buf(s().crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = s().crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, utf8(aad), null, nonce, key);
  const out = new Uint8Array(nonce.length + ct.length);
  out.set(nonce);
  out.set(ct, nonce.length);
  return toB64(out);
}

export function aeadDecrypt(key: Uint8Array, b64: string, aad: string): Uint8Array {
  const raw = fromB64(b64);
  const n = s().crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  try {
    return s().crypto_aead_xchacha20poly1305_ietf_decrypt(null, raw.subarray(n), utf8(aad), raw.subarray(0, n), key);
  } catch {
    throw new Error("decryption failed: wrong key, or the ciphertext was altered or moved");
  }
}

// Associated data. Binding the slot means the server cannot swap two values, move one to another
// project or environment, or replay an old version under a newer number without decryption failing.
export const aad = {
  value: (projectId: string, env: string, name: string, version: number) => `envtrove-v1|value|${projectId}|${env}|${name}|${version}`,
  projectKey: (projectId: string, workspace: string, name: string) => `envtrove-v1|project|${projectId}|${workspace}|${name}`,
  ci: (projectId: string, workspace: string, name: string, env: string) => `envtrove-v1|ci|${projectId}|${workspace}|${name}|${env}`,
  recovery: "envtrove-v1|recovery",
};

export const encryptValue = (projectKey: Uint8Array, value: string, projectId: string, env: string, name: string, version: number) =>
  aeadEncrypt(projectKey, utf8(value), aad.value(projectId, env, name, version));

export const decryptValue = (projectKey: Uint8Array, ct: string, projectId: string, env: string, name: string, version: number) =>
  new TextDecoder().decode(aeadDecrypt(projectKey, ct, aad.value(projectId, env, name, version)));

// ---- recovery phrase ----

/** Argon2id cost. Moderate is about 1s and 256 MiB on a laptop; tests may lower it. */
function kdfCost(): { ops: number; mem: number } {
  if (process.env.ENVTROVE_INSECURE_FAST_KDF === "1") return { ops: s().crypto_pwhash_OPSLIMIT_MIN, mem: s().crypto_pwhash_MEMLIMIT_MIN };
  return { ops: s().crypto_pwhash_OPSLIMIT_MODERATE, mem: s().crypto_pwhash_MEMLIMIT_MODERATE };
}

export const newRecoveryPhrase = (): string => generateMnemonic(wordlist, 256);

function normalisePhrase(phrase: string): string {
  const p = phrase.trim().toLowerCase().split(/\s+/).join(" ");
  if (!validateMnemonic(p, wordlist)) throw new Error("that is not a valid 24 word recovery phrase (check spelling and order)");
  return p;
}

/** Returns the salt blob (salt + cost, base64) and the sealed account key. */
export function wrapForRecovery(phrase: string, accountKey: Uint8Array): { salt: string; wrap: string } {
  const entropy = mnemonicToEntropy(normalisePhrase(phrase), wordlist);
  const salt = s().randombytes_buf(s().crypto_pwhash_SALTBYTES);
  const { ops, mem } = kdfCost();
  const key = s().crypto_pwhash(32, entropy, salt, ops, mem, s().crypto_pwhash_ALG_ARGON2ID13);
  const blob = new Uint8Array(salt.length + 8);
  blob.set(salt);
  new DataView(blob.buffer).setUint32(salt.length, ops);
  new DataView(blob.buffer).setUint32(salt.length + 4, mem);
  return { salt: toB64(blob), wrap: aeadEncrypt(key, accountKey, aad.recovery) };
}

export function unwrapWithRecovery(phrase: string, saltB64: string, wrap: string): Uint8Array {
  const entropy = mnemonicToEntropy(normalisePhrase(phrase), wordlist);
  const blob = fromB64(saltB64);
  const n = s().crypto_pwhash_SALTBYTES;
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const key = s().crypto_pwhash(32, entropy, blob.subarray(0, n), dv.getUint32(n), dv.getUint32(n + 4), s().crypto_pwhash_ALG_ARGON2ID13);
  try {
    return aeadDecrypt(key, wrap, aad.recovery);
  } catch {
    throw new Error("recovery phrase does not match this vault");
  }
}

export const randomId = () => crypto.randomUUID();
export const randomNonce = () => s().to_base64(s().randombytes_buf(18), s().base64_variants.URLSAFE_NO_PADDING);
