export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface SyncPlan {
  target: string; // human label, e.g. "netlify:my-site (production)"
  create: string[];
  update: string[];
  remove: string[];
  skipped: { name: string; reason: string }[];
  /** What applying the plan does beyond the lists above, shown before the person confirms. */
  notes?: string[];
}

export interface SyncTarget {
  label: string;
  plan(values: Map<string, string>, opts: { prune: boolean }): Promise<SyncPlan>;
  /** Applies the plan this same target made. */
  apply(values: Map<string, string>, plan: SyncPlan): Promise<void>;
}

/** A provider's refusal: its HTTP status and the machine codes it gave, for a target to explain. */
export class SyncError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly codes: string[],
  ) {
    super(message);
  }
}

export interface HttpOptions {
  /** The values this request carries. The provider's own words are shown only if they repeat none of them. */
  sent?: Iterable<string>;
  /** What a code means here and what to do about it, by provider code or HTTP status. */
  explain?: Record<string, string>;
  /** Codes, besides HTTP 429, after which nothing was written and the same request may go again. */
  retry?: string[];
}

const RETRIES = 3;
const MAX_WAIT_S = 60;

/** `url` must hold no value: it can end up in an error message. */
export async function http<T = any>(fetchImpl: Fetch, url: string, init: RequestInit, what: string, opts: HttpOptions = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url, init).catch((e: any) => {
      // "fetch failed" alone says nothing: which request it was, and the system's own code, do.
      const said = repeats(String(e?.message), opts.sent ?? []) ? "no answer" : String(e?.message);
      throw new Error(`${what}: ${said}${e?.cause?.code ? ` (${e.cause.code})` : ""}`, { cause: e });
    });
    if (res.ok) return (res.status === 204 ? undefined : await res.json().catch(() => undefined)) as T;
    const { codes, message } = readError(await res.text().catch(() => ""));
    const after = Number(res.headers.get("retry-after") ?? attempt + 1);
    if (attempt < RETRIES && after <= MAX_WAIT_S && (res.status === 429 || codes.some((c) => opts.retry?.includes(c)))) {
      await new Promise((r) => setTimeout(r, after * 1000));
      continue;
    }
    const why = [...codes, String(res.status)].map((c) => opts.explain?.[c]).find(Boolean);
    const said = why ?? (repeats(message, opts.sent ?? []) ? "" : message.slice(0, 200));
    throw new SyncError([`${what}: HTTP ${res.status}`, codes.length ? `[${codes.join(", ")}]` : "", said].filter(Boolean).join(" "), res.status, codes);
  }
}

/** Codes and text from the error shapes these APIs use: {code, message}, {error: {...}}, {errors: [...]}. */
export function readError(text: string): { codes: string[]; message: string } {
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    return { codes: [], message: text };
  }
  const errors = [body, body?.error, ...(Array.isArray(body?.errors) ? body.errors : [])].filter((e) => e && typeof e === "object");
  // A code is an identifier; anything else in that field could be a quoted value.
  const codes = errors.map((e) => String(e.code ?? "")).filter((c) => /^[A-Za-z0-9_.-]{1,64}$/.test(c));
  const messages = errors.map((e) => e.message ?? e.msg).filter((m) => typeof m === "string" && m);
  return { codes: [...new Set(codes)], message: messages.length ? messages.join("; ") : text };
}

const PART = 6;

/** Whether `text` quotes any of `values`: whole, escaped, or six characters of it in a row. Errs on the side of yes. */
export function repeats(text: string, values: Iterable<string>): boolean {
  const parts = new Set(Array.from({ length: Math.max(0, text.length - PART + 1) }, (_, i) => text.slice(i, i + PART)));
  for (const value of values)
    for (const v of value ? [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)] : []) {
      // "en" sits inside half of all English words, so a short value counts only on its own.
      if (v.length < 4 ? new RegExp(`(?<![A-Za-z0-9])${v.replace(/[^A-Za-z0-9]/g, "\\$&")}(?![A-Za-z0-9])`).test(text) : text.includes(v)) return true;
      for (let i = 0; i + PART <= v.length; i++) if (parts.has(v.slice(i, i + PART))) return true;
    }
  return false;
}

export const bytes = (s: string) => new TextEncoder().encode(s).length;
/** What every target here accepts. The vault also allows "." and "-" in a name. */
export const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
