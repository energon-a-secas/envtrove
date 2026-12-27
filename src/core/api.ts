import { HEADER, signingString } from "../../convex/lib/protocol.js";
import { randomNonce, sign } from "./crypto.js";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** The vault's origin, or an error for an address that cannot be one. */
export function vaultUrl(url: string): string {
  const u = new URL(url);
  if (u.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(u.hostname)) throw new Error("the vault URL must be https");
  if (u.hostname.endsWith(".convex.cloud")) throw new Error("use the HTTP actions URL, which ends in .convex.site, not .convex.cloud");
  return u.origin;
}

export interface Signer {
  deviceId: string;
  signSec: string;
}

/** Talks to the Convex HTTP actions. Signs every request when it has a device identity. */
export class Api {
  constructor(
    public baseUrl: string,
    private signer?: Signer,
    private fetchImpl: Fetch = (u, i) => fetch(u, i),
    /** The dashboard's Clerk token, for browser devices. The CLI never sends one. */
    private bearer?: () => Promise<string | null>,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  withSigner(signer: Signer): Api {
    return new Api(this.baseUrl, signer, this.fetchImpl, this.bearer);
  }

  async call<T = any>(method: "GET" | "POST", pathAndQuery: string, body?: unknown): Promise<T> {
    const text = body === undefined ? "" : JSON.stringify(body);
    const headers: Record<string, string> = {};
    if (text) headers["content-type"] = "application/json";
    const token = this.bearer ? await this.bearer() : null;
    if (token) headers.authorization = `Bearer ${token}`;
    if (this.signer) {
      const ts = String(Date.now());
      const nonce = randomNonce();
      headers[HEADER.device] = this.signer.deviceId;
      headers[HEADER.ts] = ts;
      headers[HEADER.nonce] = nonce;
      headers[HEADER.sig] = sign(this.signer.signSec, signingString(method, pathAndQuery, ts, nonce, text));
    }
    let res: Response;
    try {
      res = await this.fetchImpl(this.baseUrl + pathAndQuery, { method, headers, body: text || undefined });
    } catch (e) {
      throw new ApiError(0, `cannot reach ${this.baseUrl} (${(e as Error).message})`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, (data as any).error ?? (res.status === 404 ? this.noRoute(method, pathAndQuery) : `HTTP ${res.status}`));
    return data as T;
  }

  /** Every error of ours has a message. A bare 404 is Convex itself: no such route on that deployment. */
  private noRoute(method: string, pathAndQuery: string): string {
    return `${this.baseUrl} has no ${method} ${pathAndQuery.split("?")[0]}. If the vault URL is right, its backend is older than this envtrove: run \`npx convex deploy\` from an up-to-date checkout`;
  }

  get = <T = any>(p: string) => this.call<T>("GET", p);
  post = <T = any>(p: string, body: unknown) => this.call<T>("POST", p, body);
}

export const q = (params: Record<string, string>) => "?" + new URLSearchParams(params).toString();
