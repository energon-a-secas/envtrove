import { comparison } from "./compare";
import { ApiError } from "../../src/core/api";
import type { Session, Project } from "../../src/core/session";
import { parseRemote } from "../../src/core/inventory";
import { templateKind } from "../../src/scan/templates";
import { searchIndex } from "../../src/scan/search";
import { ago, h, table, toast } from "./dom";
import { deviceCode, scopeLabel, type Scope } from "../../src/core/code";
import * as c from "../../src/core/crypto";
import { revokeString } from "../../convex/lib/protocol";

type Inv = { deviceId: string; device: string; reportedAt: number; data: string };
const REVEAL_MS = 30_000;

export async function machinesView(s: Session): Promise<HTMLElement> {
  const rows = await s.api.get<Inv[]>("/v1/inventory");
  if (rows.length === 0) return h("p", { class: "empty" }, "No machine has reported yet. Run `envtrove status` or `envtrove find` on one.");
  return h(
    "div",
    { class: "cards" },
    ...rows.map((d) => {
      const inv = parseRemote(d.data);
      const repos = inv.repos?.items ?? [];
      const gaps: HTMLElement[] = [];
      for (const r of repos) {
        const have = new Set<string>(r.localFiles.flatMap((f: { names: string[] }) => f.names));
        const missing = r.declared.filter((x: any) => x.required && !have.has(x.name)).map((x: any) => x.name);
        if (missing.length || r.problems.length)
          gaps.push(h("li", {}, h("strong", {}, `${r.root}/${r.rel}`), " ", [missing.length ? `no local ${missing.join(", ")}` : "", ...r.problems].filter(Boolean).join("; ")));
      }
      return h(
        "section",
        { class: "card" },
        h("h3", {}, d.device),
        h("p", { class: "meta" }, `reported ${ago(d.reportedAt)} · ${repos.length} repos · ${inv.files?.items.length ?? 0} env files`),
        gaps.length ? h("ul", { class: "gaps" }, ...gaps) : h("p", { class: "ok" }, "No gaps."),
      );
    }),
  );
}

export async function searchView(s: Session): Promise<HTMLElement> {
  const rows = await s.api.get<Inv[]>("/v1/inventory");
  const machines = rows.map(d => ({
    device: d.device,
    files: (parseRemote(d.data).files?.items ?? []).map(({ path, names }) => ({
      path, names, kind: templateKind(path.split(/[\\/]/).pop()!),
    })),
  }));
  const results = h("div", { class: "results", "aria-live": "polite" });
  const input = h("input", { type: "search", placeholder: "Try TOKEN or AWS_*", "aria-label": "Variable name pattern", autocomplete: "off", spellcheck: "false" });
  const device = h("select", { "aria-label": "Machine" }, h("option", { value: "" }, "All machines"),
    ...machines.map((m, i) => h("option", { value: i }, m.device)));
  const templates = h("input", { type: "checkbox" });
  const defaults = h("input", { type: "checkbox" });
  const run = () => {
    const q = input.value.trim();
    const selected = machines.filter((_, i) => !device.value || device.value === String(i));
    const hits: { machine: string; name: string; file: string }[] = [];
    let hidden = 0;
    let total = 0;
    for (const m of selected) {
      const files = m.files.filter(f => f.kind === "template" ? templates.checked : f.kind === "default" ? defaults.checked : true);
      hidden += m.files.length - files.length;
      total += files.length;
      if (q) for (const row of searchIndex(files, q)) hits.push({ machine: m.device, ...row });
    }
    const summary = (q ? hits.length + (hits.length === 1 ? " match · " : " matches · ") : "") +
      total + (total === 1 ? " file" : " files") + (hidden ? " · " + hidden + " hidden by filters" : "");
    results.replaceChildren(h("p", { class: "hint" }, summary));
    if (!total && !hidden) return results.append(h("p", { class: "empty" }, "No file index yet. Scan files and share the inventory from a connected machine."));
    if (!q) return;
    if (!hits.length) return results.append(h("p", { class: "empty" }, "No matching names. Check the spelling or include more files."));
    const page = h("div");
    function show(start: number) {
      const end = Math.min(start + 50, hits.length);
      page.replaceChildren(table(["Machine", "Name", "File"], hits.slice(start, end).map(r => [r.machine, h("code", {}, r.name), r.file])));
      if (hits.length > 50) page.append(h("div", { class: "pager" },
        h("button", { class: "small", disabled: start === 0, onClick: () => show(start - 50) }, "Previous"),
        h("span", {}, (start + 1) + " to " + end + " of " + hits.length),
        h("button", { class: "small", disabled: end === hits.length, onClick: () => show(end) }, "Next")));
      if (page.isConnected) results.scrollIntoView({ block: "start" });
    }
    show(0);
    results.append(page);
  };
  input.addEventListener("input", run);
  for (const control of [device, templates, defaults]) control.addEventListener("change", run);
  run();
  return h("div", { class: "inventory-search" }, h("h2", {}, "Find a variable"),
    h("p", { class: "hint" }, "Names only. Search the last file index shared by each machine."),
    h("div", { class: "tools" }, input, device),
    h("div", { class: "include" }, h("label", {}, templates, "Include examples"), h("label", {}, defaults, "Include defaults")), results);
}

/** Sent up from an open project once it is gone, so the list around it reloads. */
const PROJECT_DELETED = "envtrove:project-deleted";

export async function projectsView(s: Session, refresh: () => void): Promise<HTMLElement> {
  const projects = (await s.projects(true)).filter((p) => !(p.workspace === "envtrove" && p.name === "integrations"));
  if (!projects.length) return h("p", { class: "empty" }, "No projects yet. Import a file from the desktop app to get started.");
  const detail = h("div", { class: "detail" }, h("p", { class: "empty" }, "Choose a project to view its environments."));
  detail.addEventListener(PROJECT_DELETED, refresh);
  const query = h("input", { type: "search", placeholder: "Find a project", "aria-label": "Find a project" });
  const list = h("ul", { class: "projects" });
  const items = projects.sort((a, b) => (a.workspace + "/" + a.name).localeCompare(b.workspace + "/" + b.name)).map(p => {
    const label = p.workspace + "/" + p.name;
    const button = h("button", { type: "button", class: "link", onClick: () => {
      for (const item of items) item.button.removeAttribute("aria-current");
      button.setAttribute("aria-current", "true");
      void openProject(s, p, detail);
      if (matchMedia("(max-width:760px)").matches) detail.scrollIntoView({ block: "start" });
    } }, label);
    return { label, button, row: h("li", {}, button) };
  });
  query.oninput = () => {
    const matches = items.filter(item => item.label.toLowerCase().includes(query.value.trim().toLowerCase()));
    list.replaceChildren(...matches.map(item => item.row));
    if (!matches.length) list.append(h("li", { class: "empty" }, "No matching projects."));
  };
  list.append(...items.map(item => item.row));
  return h("div", { class: "split" }, h("div", { class: "project-picker" }, query, list), detail);
}

async function openProject(s: Session, p: Project, into: HTMLElement, env?: string) {
  const loading = h("p", { class: "loading" }, "Opening " + p.name + "…");
  into.replaceChildren(loading);
  try {
    const envs = await s.envs(p);
    if (!loading.isConnected) return;
    const current = env ?? envs[0] ?? "dev";
    const slots = await s.read(p, current);
    if (!loading.isConnected) return;
    renderProject(s, p, into, envs, current, slots);
  } catch (error) {
    if (loading.isConnected) into.replaceChildren(h("p", { class: "error" }, (error as Error).message),
      h("button", { onClick: () => openProject(s, p, into, env) }, "Retry"));
  }
}

function renderProject(s: Session, p: Project, into: HTMLElement, envs: string[], current: string, slots: Awaited<ReturnType<Session["read"]>>) {
  const tabs = h("div", { class: "envs", role: "group", "aria-label": "Environment" }, ...envs.map((e) => h("button", { type: "button", "aria-pressed": String(e === current), onClick: () => openProject(s, p, into, e) }, e)));
  const rows = [...slots.values()]
    .filter((x) => x.value !== null)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((x) => {
      const cell = h("code", { class: "masked" }, "••••••••");
      let timer: number;
      function hide() {
        clearTimeout(timer);
        cell.textContent = "••••••••";
        cell.classList.add("masked");
        reveal.removeAttribute("data-revealed");
        reveal.textContent = "Reveal";
      }
      const reveal = h("button", { type: "button", class: "small", onClick: () => {
        if (reveal.hasAttribute("data-revealed")) return hide();
        cell.textContent = x.value;
        cell.classList.remove("masked");
        reveal.setAttribute("data-revealed", "");
        reveal.textContent = "Hide";
        timer = window.setTimeout(hide, REVEAL_MS);
      } }, "Reveal");
      const copy = h("button", { type: "button", class: "small", onClick: async () => {
        try { await navigator.clipboard.writeText(x.value!); toast("Copied " + x.name + ". Clear the clipboard when finished."); }
        catch { toast("Clipboard unavailable. Check your browser permissions.", "error"); }
      } }, "Copy");
      const edit = h("button", { type: "button", class: "small", onClick: () => editValue(s, p, current, x.name, into) }, "Edit");
      const hist = h("button", { type: "button", class: "small", onClick: () => historyOf(s, p, current, x.name, into) }, "History");
      return { name: x.name.toLowerCase(), hide, cells: [
        h("code", {}, x.name), cell, "v" + x.version, ago(x.createdAt),
        h("span", { class: "actions" }, reveal, copy, edit, hist),
      ] };
    });
  const add = h("button", { type: "button", onClick: () => editValue(s, p, current, null, into) }, "Add variable");
  const del = h("button", { type: "button", class: "small danger" }, "Delete project…");
  let opening = false; // a second click while it loads would open a second dialog; disabling would drop the focus
  del.addEventListener("click", async () => {
    if (opening) return;
    opening = true;
    await deleteProject(s, p, into);
    opening = false;
  });
  const filter = h("input", { type: "search", placeholder: "Filter variable names", "aria-label": "Filter variable names" });
  const results = h("div");
  const update = () => {
    const query = filter.value.trim().toLowerCase();
    const matching = rows.filter(r => r.name.includes(query)).map(r => r.cells);
    results.replaceChildren(matching.length ? table(["Name", "Value", "Version", "Updated", ""], matching)
      : h("p", { class: "empty" }, rows.length ? "No matching names." : "No variables in " + current + "."));
  };
  filter.oninput = () => {
    rows.forEach(row => row.hide());
    update();
  };
  update();
  into.replaceChildren(h("h2", {}, p.workspace + "/" + p.name), tabs,
    comparison(s, p, current, envs, () => rows.forEach(row => row.hide())),
    h("div", { class: "tools" }, filter, add), results, del);
}

/** Deleting a project erases its history too, so the person types its name, as in the CLI. */
async function deleteProject(s: Session, p: Project, into: HTMLElement) {
  const label = p.workspace + "/" + p.name;
  const context = into.firstChild;
  const contents = await s.contents(p).catch((e: Error) => void toast(e.message, "error"));
  if (!contents || !into.isConnected || context !== into.firstChild) return;
  const typed = h("input", { autocomplete: "off", spellcheck: "false", placeholder: label });
  const ok = h("button", { value: "delete", class: "danger", disabled: true }, "Delete for good");
  typed.addEventListener("input", () => (ok.disabled = typed.value.trim() !== label));
  const dlg = h("dialog", { class: "edit", "aria-label": `Delete ${label}` });
  const cancel = h("button", { type: "button", onClick: () => dlg.close() }, "Cancel");
  const form = h(
    "form",
    { method: "dialog" },
    h("h3", {}, `Delete ${label}?`),
    h("p", {}, "This removes every environment, value and past version of this project from the vault, for every machine. It cannot be undone."),
    contents.length
      ? h("ul", {}, ...contents.map((x) => h("li", {}, h("code", {}, x.env), `: ${x.variables} variable(s)`)))
      : h("p", { class: "meta" }, "No variables stored."),
    h("label", {}, `Type ${label} to confirm`, typed),
    h("menu", {}, cancel, ok),
  );
  dlg.append(form);
  // Open until the vault answers, so nothing is typed into a page that is about to be redrawn.
  let busy = false;
  dlg.addEventListener("cancel", (e) => busy && e.preventDefault());
  dlg.addEventListener("close", () => dlg.remove());
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy || typed.value.trim() !== label) return;
    busy = typed.disabled = cancel.disabled = ok.disabled = true;
    ok.textContent = "Deleting...";
    const removed = await s.deleteProject(p).catch((e: Error) => {
      // A browser cannot tell a missing route from a missing server: both fail before the answer.
      const old = e instanceof ApiError && e.status === 0 ? ". If the other tabs work, its backend is older than this page: run `npx convex deploy` from an up-to-date checkout" : "";
      toast(e.message + old, "error");
    });
    dlg.close();
    if (removed === undefined) return;
    toast(`Deleted ${label} (${removed} stored version(s)).`);
    into.dispatchEvent(new CustomEvent(PROJECT_DELETED));
  });
  document.body.append(dlg);
  dlg.showModal();
  typed.focus();
}

async function editValue(s: Session, p: Project, env: string, name: string | null, into: HTMLElement) {
  const nameIn = h("input", { value: name ?? "", required: true, pattern: "[A-Za-z_][A-Za-z0-9_.\\-]*", readonly: name !== null, "aria-label": "Name" });
  const valueIn = h("textarea", { rows: "3", "aria-label": "Value", autocomplete: "off", spellcheck: "false" });
  const dlg = h("dialog", { class: "edit" });
  const form = h(
    "form",
    { method: "dialog" },
    h("h3", {}, name ? `Edit ${name}` : `Add a variable to ${env}`),
    h("label", {}, "Name", nameIn),
    h("label", {}, "Value", valueIn),
    h("menu", {}, h("button", { value: "cancel", formnovalidate: true }, "Cancel"), name ? h("button", { value: "delete", class: "danger", formnovalidate: true }, "Delete") : null, h("button", { value: "save" }, "Save")),
  );
  dlg.append(form);
  document.body.append(dlg);
  dlg.addEventListener("close", async () => {
    const act = dlg.returnValue;
    dlg.remove();
    if (!into.isConnected) return;
    try {
      if (act === "save") await s.write(p, env, new Map([[nameIn.value.trim(), valueIn.value]]));
      else if (act === "delete") await s.write(p, env, new Map([[name!, null]]));
      else return;
      toast(act === "delete" ? `Deleted ${name}; history keeps it.` : "Saved.");
      await openProject(s, p, into, env);
    } catch (e) {
      toast((e as Error).message, "error");
    }
  });
  dlg.showModal();
}

async function historyOf(s: Session, p: Project, env: string, name: string, into: HTMLElement) {
  const context = into.firstChild;
  const rows = await s.history(p, env, name).catch(() => null);
  if (!rows) return toast("Could not load history.", "error");
  if (!into.isConnected || context !== into.firstChild) return;
  const fk = s.fingerprintKey;
  const dlg = h("dialog", { class: "history" });
  dlg.append(
    h("h3", {}, `${name} history`),
    table(
      ["Version", "When", "Fingerprint", ""],
      rows.map((r) => [
        `v${r.version}`,
        ago(r.createdAt),
        r.value === null ? "(deleted)" : h("code", {}, c.fingerprint(fk, r.value).slice(0, 12)),
        r.value === null || r === rows[0] ? "" : h("button", { type: "button", class: "small", onClick: async () => {
          await s.write(p, env, new Map([[name, r.value!]]));
          dlg.close();
          toast(`Restored ${name} from v${r.version}.`);
          await openProject(s, p, into, env);
        } }, "Restore"),
      ]),
    ),
    h("form", { method: "dialog" }, h("button", {}, "Close")),
  );
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

export async function devicesView(s: Session, refresh: () => void): Promise<HTMLElement> {
  const rows = await s.api.get<{ id: string; name: string; kind: string; status: string; signPub: string; boxPub: string; lastSeenAt: number | null; scope?: Scope }[]>("/v1/devices");
  const approveIn = h("input", { size: "24", placeholder: "3F9A-12BC-77D0-4E1B", "aria-label": "Code shown by the new machine" });
  const approveBtn = h("button", { type: "button", onClick: async () => {
    const { approve } = await import("./approve");
    try {
      const d = await approve(s, approveIn.value.trim());
      toast(`Approved ${d.name}.`);
      refresh();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  } }, "Approve");
  return h(
    "div",
    {},
    table(
      ["Code", "Name", "Kind", "Status", "Last seen", ""],
      rows.map((d) => [
        h("code", {}, deviceCode(d)),
        d.name + (d.id === s.cfg.deviceId ? " (this browser)" : ""),
        d.scope ? `ci · ${scopeLabel(d)}` : d.kind,
        d.status,
        d.lastSeenAt ? ago(d.lastSeenAt) : "never",
        d.status === "revoked" || d.id === s.cfg.deviceId ? "" : h("button", { type: "button", class: "small danger", onClick: async () => {
          if (!confirm(`Revoke ${d.name}? ${
            d.scope ? `CI jobs that use this token stop working. If it leaked, rotate the values of ${scopeLabel(d)}.`
            : d.status === "pending" ? "It is still waiting for approval and never had the account key."
            : "It held the account key, so rotate what it could read."}`)) return;
          try {
            await s.api.post("/v1/devices/revoke", { deviceId: d.id, authSig: c.sign(c.accountAuthKeys(s.accountKey).sec, revokeString(d.id)) });
            toast(`Revoked ${d.name}.`);
          } catch (e) {
            toast((e as Error).message, "error");
          }
          refresh(); // also when it was revoked elsewhere, so the row says so
        } }, "Revoke"),
      ]),
    ),
    h("p", {}, "To approve a new machine, type the code from its own screen, not from the list above: approval hands it the key to every value."),
    h("div", { class: "row" }, h("label", {}, "Approve a new machine ", approveIn), approveBtn),
  );
}

export async function auditView(s: Session): Promise<HTMLElement> {
  const rows = await s.api.get<{ at: number; action: string; target: string }[]>("/v1/audit?limit=200");
  return table(["When", "Action", "Target"], rows.map((r) => [new Date(r.at).toLocaleString(), r.action, r.target]));
}
