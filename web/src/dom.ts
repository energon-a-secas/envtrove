// Tiny DOM helpers. Everything from the vault goes in as text, never as HTML.
type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(typeof c === "string" ? document.createTextNode(c) : c);
  return el;
}

export function table(head: string[], rows: Child[][]): HTMLTableElement {
  return h("table", { class: "records" }, h("thead", {}, h("tr", {}, ...head.map((x) => h("th", { scope: "col" }, x)))), h("tbody", {}, ...rows.map((r) => h("tr", {}, ...r.map((cell, i) => h("td", { "data-label": head[i] }, cell))))));
}

export const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

/** Messages stack, newest last. The same one again replaces the first. */
export function toast(msg: string, kind: "ok" | "error" = "ok") {
  const t = h("div", { class: `toast ${kind}`, role: kind === "error" ? "alert" : "status" }, msg);
  const stack = document.querySelector(".toasts") ?? document.body.appendChild(h("div", { class: "toasts" }));
  stack.querySelectorAll(".toast").forEach((old) => old.textContent === msg && old.remove());
  stack.append(t);
  setTimeout(() => t.remove(), kind === "error" ? 8000 : 3500);
}
