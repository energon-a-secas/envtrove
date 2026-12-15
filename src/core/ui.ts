import readline from "node:readline";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export const out = (s = ""): void => void process.stdout.write(s + "\n");
export const err = (s: string): void => void process.stderr.write(s + "\n");

/** Short code a person compares between two screens when approving a device. */
export const deviceCode = (signPub: string) => {
  const h = bytesToHex(sha256(utf8ToBytes(signPub))).toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}`;
};

export async function ask(question: string, opts: { hidden?: boolean } = {}): Promise<string> {
  if (!process.stdin.isTTY) {
    // Piped input: read one line (or all of it, for multi-line values).
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  if (opts.hidden) {
    const anyRl = rl as any;
    anyRl._writeToOutput = (s: string) => {
      if (s.startsWith(question)) process.stderr.write(question);
    };
  }
  const answer = await new Promise<string>((res) => rl.question(question, res));
  rl.close();
  if (opts.hidden) process.stderr.write("\n");
  return answer;
}

export async function confirm(question: string, yes = false): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) throw new Error(`${question} Pass --yes to confirm when not running interactively.`);
  return /^y(es)?$/i.test((await ask(`${question} [y/N] `)).trim());
}

/**
 * For what cannot be undone: the person types `expected` back. `prompt` stands in for the terminal
 * in tests; without it, a run that is not interactive must pass --yes.
 */
export async function confirmTyped(expected: string, opts: { yes?: boolean; prompt?: (q: string) => Promise<string> } = {}): Promise<boolean> {
  if (opts.yes) return true;
  if (!opts.prompt && !process.stdin.isTTY) throw new Error("Pass --yes to confirm when not running interactively.");
  const answer = await (opts.prompt ?? ask)(`Type ${expected} to confirm: `);
  return answer.trim() === expected;
}

export function table(rows: string[][]): string {
  if (rows.length === 0) return "";
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]))).join("  ")).join("\n");
}

export const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};
