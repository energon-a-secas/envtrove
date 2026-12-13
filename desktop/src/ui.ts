// Shared bits for the views. The DOM helpers are the web dashboard's (web/src/dom.ts): every
// string from the vault goes in as text, never as HTML.
import { createElement, type IconNode } from "lucide";
import { h, toast } from "../../web/src/dom";
import { AppError } from "./api";

export { ago, h, table, toast } from "../../web/src/dom";

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const codeOf = (e: unknown) => (e instanceof AppError ? e.code : undefined);
export const when = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString() : "never");

/** Runs an action from a button: disables it meanwhile, reports a failure as a toast. */
export async function busy<T>(btn: HTMLButtonElement, fn: () => Promise<T>): Promise<T | undefined> {
  if (btn.disabled) return undefined;
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  try {
    return await fn();
  } catch (e) {
    toast(errorText(e), "error");
    return undefined;
  } finally {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
  }
}

export const button = (label: string, onClick: (b: HTMLButtonElement) => void, cls?: string, attrs: Record<string, unknown> = {}) => {
  const b: HTMLButtonElement = h("button", { type: "button", class: cls, ...attrs }, label);
  b.addEventListener("click", () => onClick(b));
  return b;
};

export const field = (label: string, input: HTMLElement, hint?: string) => h("label", {}, label, input, hint ? h("span", { class: "hint" }, hint) : null);

/** What to say when a view cannot load. */
export function problem(e: unknown, retry?: () => void): HTMLElement {
  const code = codeOf(e);
  const msg =
    code === "not-set-up"
      ? "This machine is not connected to a vault yet. Set it up in the Vault tab."
      : code === "not-approved"
        ? "This machine is waiting for approval. The Vault tab shows its code."
        : code === "unreachable"
          ? `Cannot reach the vault. ${errorText(e)}`
          : errorText(e);
  return h("div", { class: "panel" }, h("p", { class: "error", role: "alert" }, msg), retry ? button("Try again", retry, "small") : null);
}

/** Fills `into` with what `build` makes, showing progress and any failure with a retry. */
export async function fill(into: HTMLElement, build: () => Promise<Node>): Promise<void> {
  into.replaceChildren(h("p", { class: "loading" }, "Loading..."));
  try {
    into.replaceChildren(await build());
  } catch (e) {
    into.replaceChildren(problem(e, () => void fill(into, build)));
  }
}

/** A modal dialog. `buttons` gets `close`; the dialog removes itself once closed. */
export function modal(title: string, body: Node[], buttons: (close: () => void) => HTMLElement[]): HTMLDialogElement {
  const d = h("dialog", { "aria-label": title });
  const close = () => d.close();
  d.append(h("h2", {}, title), ...body, h("menu", {}, ...buttons(close)));
  d.addEventListener("close", () => d.remove());
  document.body.append(d);
  d.showModal();
  return d;
}

export function confirmBox(title: string, text: string, ok: string, danger = false): Promise<boolean> {
  return new Promise((resolve) => {
    let answer = false;
    const d = modal(title, [h("p", {}, text)], (close) => [
      button("Cancel", close, "small"),
      button(ok, () => {
        answer = true;
        close();
      }, danger ? "danger" : undefined),
    ]);
    d.addEventListener("close", () => resolve(answer));
  });
}

// Revealed values on screen, so they can all be masked when the view changes or the app hides.
const maskers = new Set<() => void>();
export const onMaskAll = (fn: () => void) => {
  maskers.add(fn);
  return () => maskers.delete(fn);
};
export function maskAll() {
  for (const fn of [...maskers]) fn();
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) maskAll();
});

export const icon = (node: IconNode, size = 18) => createElement(node, { width: size, height: size, "stroke-width": 1.8, "aria-hidden": "true" });
export function decorated(node: IconNode, b: HTMLButtonElement) {
  b.prepend(icon(node));
  return b;
}
