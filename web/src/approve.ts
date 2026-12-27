import * as c from "../../src/core/crypto";
import { approvalString } from "../../convex/lib/protocol";
import type { Session } from "../../src/core/session";
import { pendingByCode } from "../../src/core/code";

export async function approve(s: Session, code: string) {
  const d = pendingByCode(await s.api.get<{ id: string; name: string; status: string; signPub: string; boxPub: string }[]>("/v1/devices"), code);
  const accountWrap = c.sealTo(d.boxPub, s.accountKey);
  const authSig = c.sign(c.accountAuthKeys(s.accountKey).sec, approvalString(d.id, d.signPub, d.boxPub, accountWrap));
  await s.api.post("/v1/devices/approve", { deviceId: d.id, accountWrap, authSig });
  return d;
}
