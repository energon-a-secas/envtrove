import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/** Same short code the CLI prints, so `envtrove approve <code>` works for a browser too. */
export const deviceCode = (signPub: string) => {
  const h = bytesToHex(sha256(utf8ToBytes(signPub))).toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}`;
};
