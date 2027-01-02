import type { Project, Session } from "../../src/core/session";
import { h } from "./dom";

type Difference = "left" | "right" | "different" | "equal";

/** Only return names and comparison results. Empty strings are set values. */
export function compareNames(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>) {
  const names = [...new Set([...left.keys(), ...right.keys()])].sort();
  return names.map(name => {
    const status: Difference = !left.has(name) ? "right" : !right.has(name) ? "left"
      : left.get(name) === right.get(name) ? "equal" : "different";
    return { name, status };
  });
}

export function comparison(s: Session, p: Project, current: string, envs: string[], mask: () => void) {
  const others = envs.filter(e => e !== current);
  if (!others.length) return "";
  const panel = h("section", { class: "comparison", "aria-label": "Environment comparison" });
  panel.hidden = true;
  const target = h("select", { "aria-label": "Compare with" }, ...others.map(e => h("option", { value: e }, e)));
  target.value = others[0];
  const result = h("div", { "aria-live": "polite" });
  const toggle = h("button", { type: "button", class: "small", "aria-expanded": "false" }, "Compare environments");
  const run = h("button", { type: "button", class: "small" }, "Compare");
  function reset() {
    result.replaceChildren();
    run.disabled = false;
  }
  toggle.addEventListener("click", () => {
    mask();
    reset();
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    toggle.textContent = panel.hidden ? "Compare environments" : "Close comparison";
  });
  target.addEventListener("change", reset);
  run.addEventListener("click", async () => {
    mask();
    const other = target.value;
    const loading = h("p", {}, "Comparing names and values…");
    result.replaceChildren(loading);
    run.disabled = true;
    try {
      const rows = compareNames(...await Promise.all([s.values(p, current), s.values(p, other)]));
      if (!loading.isConnected) return;
      run.disabled = false;
      const labels = { left: "Only in " + current, right: "Only in " + other, different: "Different", equal: "Same" };
      const list = h("ul", { class: "diff-list" });
      const filters = h("div", { class: "diff-filters", role: "group", "aria-label": "Comparison results" });
      const statuses = ["left", "right", "different", "equal"] as const;
      const buttons = statuses.map(status => {
        const matches = rows.filter(row => row.status === status);
        const button = h("button", { class: "small", type: "button", "aria-pressed": "false", disabled: !matches.length },
          labels[status] + " (" + matches.length + ")");
        button.addEventListener("click", () => {
          for (const b of buttons) b.setAttribute("aria-pressed", String(button === b));
          list.replaceChildren(...matches.map(row => h("li", {}, h("code", {}, row.name))));
        });
        return button;
      });
      filters.append(...buttons);
      result.replaceChildren(...(rows.length ? [filters, list] : [h("p", {}, "Both environments are empty.")]));
      buttons.find(b => !b.disabled)?.click();
    } catch {
      if (!loading.isConnected) return;
      run.disabled = false;
      result.replaceChildren(h("p", { class: "error" }, "Could not compare both environments. Try again."));
    }
  });
  panel.append(h("div", { class: "tools" }, h("label", {}, "Compare " + current + " with", target), run),
    h("p", { class: "hint" }, "Read-only snapshot. Values are compared inside this tab. Only variable names are shown."), result);
  return h("div", { class: "compare-tool" }, toggle, panel);
}
