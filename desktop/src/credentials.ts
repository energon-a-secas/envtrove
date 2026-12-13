import { NAME_RE, SLUG_RE } from "../../convex/lib/protocol";
import { api, type IndexedFile } from "./api";
import { busy, button, errorText, field, h, modal } from "./ui";

export function category(name: string) {
  const n = name.toUpperCase();
  if (/(^|[_.-])(PASSWORD|PASSWD|PASS|PWD)([_.-]|$)/.test(n)) return "Password";
  if (/TOKEN|BEARER|JWT/.test(n)) return "Token";
  if (/PRIVATE_KEY|APIKEY|(^|[_.-])KEY($|[_.-])/.test(n)) return "Key";
  if (/SECRET|CREDENTIAL/.test(n)) return "Secret";
  if (/URL|URI|DSN|CONNECTION_STRING/.test(n)) return "Connection";
  if (/USER|LOGIN|CLIENT_ID|EMAIL/.test(n)) return "Identity";
  return "Other";
}

export function filters(names: string[], placeholder: string, render: (matches: (text: string, keys: string[]) => boolean) => void) {
  const query = h("input", { type: "search", placeholder, "aria-label": placeholder, autocomplete: "off" });
  const kind = h("select", { "aria-label": "Type inferred from name" },
    h("option", { value: "" }, "All types"),
    ...[...new Set(names.map(category))].sort().map(k => h("option", {}, k)));
  const update = () => {
    const q = query.value.trim().toLowerCase();
    render((text, keys) => {
      const relevant = keys.filter(k => !kind.value || category(k) === kind.value);
      return (!kind.value || relevant.length > 0) && [text, ...relevant].some(v => v.toLowerCase().includes(q));
    });
  };
  query.oninput = kind.onchange = update;
  update();
  return h("div", { class: "row filters" }, query, kind);
}

export async function review(file: IndexedFile, openVault: (id: string, env: string) => void) {
  const [projects, link] = await Promise.all([
    api.projects(),
    file.repo ? api.linkFor(file.repo).catch(() => null) : null,
  ]);
  const slug = (v: string) => v.replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[^a-zA-Z0-9]+/, "").slice(0, 64);
  const project = h("input", { value: link?.project || slug(file.repo?.split("/").pop() || file.path.split("/").at(-2) || ""), required: true });
  const workspace = h("input", { value: link?.workspace || "default", required: true });
  const env = h("input", { value: (file.name === ".env" && link?.env) || slug(file.env || "") || "dev", required: true });
  const destination = h("select", {}, h("option", { value: "" }, "Custom workspace and project"),
    ...projects.map(p => h("option", { value: p.projectId }, p.workspace + "/" + p.name)));
  destination.value = projects.find(p => p.workspace === workspace.value && p.name === project.value)?.projectId ?? "";
  workspace.readOnly = project.readOnly = !!destination.value;
  destination.onchange = () => {
    const p = projects.find(p => p.projectId === destination.value);
    workspace.readOnly = project.readOnly = !!p;
    if (p) {
      workspace.value = p.workspace;
      project.value = p.name;
    }
  };
  const err = h("p", { class: "error", role: "alert" });
  const list = h("div", { class: "checklist" });
  const all = h("input", { type: "checkbox" });
  const choices = file.names.map(name => {
    const input = h("input", { type: "checkbox", disabled: !NAME_RE.test(name) });
    input.onchange = update;
    list.append(h("label", { class: "inline" }, input, h("code", {}, name), h("span", { class: "tag" }, category(name))));
    return { name, input };
  });
  const selected = () => choices.filter(c => c.input.checked).map(c => c.name);
  const count = h("strong");
  function update() {
    const n = selected().length;
    count.textContent = n + " selected";
    all.checked = n > 0 && choices.every(c => c.input.disabled || c.input.checked);
    all.indeterminate = n > 0 && !all.checked;
  }
  all.onchange = () => {
    for (const c of choices) c.input.checked = !c.input.disabled && all.checked;
    update();
  };
  update();
  const dialog = modal("Import to vault", [
    h("code", {}, file.path), field("Destination", destination),
    h("div", { class: "row triple" }, field("Workspace", workspace), field("Project", project), field("Environment", env)),
    h("div", { class: "between" }, h("label", { class: "inline" }, all, "Select all"), count), list,
    h("p", { class: "hint" }, "Types are inferred from names. Values are encrypted here. Existing and previously deleted names are skipped. The source file stays unchanged."), err,
  ], close => [
    button("Cancel", close, "small"),
    button("Import selected", b => void busy(b, async () => {
      const names = selected();
      if (!names.length || names.length > 500) return void (err.textContent = "Select 1 to 500 names.");
      if (![workspace, project, env].every(i => SLUG_RE.test(i.value))) return void (err.textContent = "Use 1 to 64 letters, numbers, dots, underscores or hyphens. Start with a letter or number.");
      const target = { workspace: workspace.value, project: project.value, env: env.value };
      const controls = dialog.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>("input:enabled, select:enabled, button:enabled");
      controls.forEach(c => c.disabled = true);
      dialog.oncancel = e => e.preventDefault();
      try {
        const result = await api.importFile({ ...target, names, path: file.path, mtime: file.mtime });
        close();
        modal("Import complete", [
          h("p", {}, `${result.imported} imported into ${target.workspace}/${target.project} [${target.env}].`),
          ...(result.skipped.length ? [h("p", {}, "Skipped existing names"), h("code", {}, result.skipped.join(", "))] : []),
        ], done => [button("Done", done, "small"), button("Open vault", () => { done(); openVault(result.projectId, target.env); })]);
      } catch (e) {
        err.textContent = errorText(e);
        controls.forEach(c => c.disabled = false);
      } finally {
        dialog.oncancel = null;
      }
    })),
  ]);
}
