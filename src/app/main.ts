// Entry point of the desktop app's sidecar (desktop/scripts/build-sidecar.mjs compiles it into a
// single executable). Reads one request, relays keychain questions to the app, writes one result.
// Nothing but protocol lines reaches stdout: anything else the shared code prints goes to stderr.
import readline from "node:readline";
import { installKeyStore } from "../core/keystore.js";
import { handle } from "./bridge.js";
import type { KeysMessage, KeysReply, Request } from "./protocol.js";
import { RelayStore } from "./relay.js";

const rawWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => (process.stderr.write as (...a: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;

function send(msg: object): Promise<void> {
  return new Promise((res) => rawWrite(JSON.stringify(msg) + "\n", () => res()));
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const waiting = new Map<number, (r: KeysReply) => void>();
let first: ((line: string) => void) | null = null;
const firstLine = new Promise<string>((res) => (first = res));

lines.on("line", (line) => {
  if (first) {
    const f = first;
    first = null;
    return f(line);
  }
  let reply: KeysReply;
  try {
    reply = JSON.parse(line);
  } catch {
    return;
  }
  waiting.get(reply.id)?.(reply);
  waiting.delete(reply.id);
});
lines.on("close", () => {
  // The app went away: fail every pending keychain question instead of hanging.
  for (const [id, done] of waiting) done({ id, ok: false, error: "the app closed the connection" });
  waiting.clear();
  first?.("");
});

let nextId = 0;
installKeyStore(
  new RelayStore(async (msg) => {
    const id = ++nextId;
    const reply = new Promise<KeysReply>((res) => waiting.set(id, res));
    await send({ t: "keys", id, ...msg } satisfies KeysMessage);
    return reply;
  }),
);

async function main() {
  let req: Request;
  try {
    req = JSON.parse(await firstLine);
  } catch {
    await send({ t: "result", ok: false, error: "the request is not JSON", code: "bad-request" });
    return 2;
  }
  const res = await handle(req);
  await send({ t: "result", ...res });
  return res.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  async (e) => {
    await send({ t: "result", ok: false, error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  },
);
