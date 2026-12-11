import { afterEach, describe, expect, it } from "vitest";
import { Api } from "../src/core/api";
import * as c from "../src/core/crypto";
import { setup } from "../src/commands/devices";
import { BOOTSTRAP, URL_, backend, machine } from "./helpers";

const OWNER = "user_owner123";

afterEach(() => {
  delete process.env.ENVTROVE_CLERK_SUBJECT;
});

async function keys() {
  await c.ready();
  return c.generateDeviceKeys();
}

describe("dashboard (browser devices)", () => {
  it("answers CORS preflight", async () => {
    const { t } = backend();
    const res = await t.fetch("/v1/secrets", { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBeTruthy();
    expect(res.headers.get("access-control-allow-headers") ?? "").toMatch(/x-envtrove/i);
  });

  it("requires the owner's Clerk sign-in for browser devices only", async () => {
    const { t, fetch } = backend();
    machine("mac").use();
    await setup({ url: URL_, name: "mac", bootstrapToken: BOOTSTRAP, fetch });
    process.env.ENVTROVE_CLERK_SUBJECT = OWNER;
    let k = await keys();
    const body = (kind: string, name: string) => {
      k = c.generateDeviceKeys();
      return JSON.stringify({ name, signPub: k.signPub, boxPub: k.boxPub, kind });
    };
    const post = (who: { fetch: typeof t.fetch }, kind: string, name: string) =>
      who.fetch("/v1/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: body(kind, name) });

    expect((await post(t, "browser", "web-anon")).status).toBe(401);
    expect((await post(t.withIdentity({ subject: "user_someone_else" }), "browser", "web-other")).status).toBe(401);
    expect((await post(t, "cli", "laptop")).status).toBe(200);

    const owner = t.withIdentity({ subject: OWNER });
    const ok = await post(owner, "browser", "web-owner");
    expect(ok.status).toBe(200);
    const { deviceId } = (await ok.json()) as { deviceId: string };

    // Every signed call from that browser device needs the sign-in again, not just enroll.
    const viaAnon = new Api(URL_, { deviceId, signSec: k.signSec }, (u, i) => {
      const url = new URL(u);
      return t.fetch(url.pathname + url.search, i as RequestInit);
    });
    await expect(viaAnon.get("/v1/me")).rejects.toMatchObject({ status: 401 });
    const viaOwner = new Api(URL_, { deviceId, signSec: k.signSec }, (u, i) => {
      const url = new URL(u);
      return owner.fetch(url.pathname + url.search, i as RequestInit);
    });
    expect(await viaOwner.get<{ status: string }>("/v1/me")).toMatchObject({ status: "pending" });
  });
});
