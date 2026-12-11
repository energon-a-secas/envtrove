export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface SyncPlan {
  target: string; // human label, e.g. "netlify:my-site (production)"
  create: string[];
  update: string[];
  remove: string[];
  skipped: { name: string; reason: string }[];
}

export interface SyncTarget {
  label: string;
  plan(values: Map<string, string>, opts: { prune: boolean }): Promise<SyncPlan>;
  apply(values: Map<string, string>, plan: SyncPlan): Promise<void>;
}

export async function http<T = any>(fetchImpl: Fetch, url: string, init: RequestInit, what: string): Promise<T> {
  const res = await fetchImpl(url, init);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    // Error bodies from these APIs never echo the value we sent, but trim anyway.
    throw new Error(`${what}: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return (res.status === 204 ? undefined : await res.json().catch(() => undefined)) as T;
}
