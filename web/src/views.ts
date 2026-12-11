import type { Session, Project } from "../../src/core/session";
import { parseRemote } from "../../src/core/inventory";
import { searchIndex } from "../../src/scan/search";
import { ago, h, table, toast } from "./dom";
import { deviceCode } from "./code";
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
  const results = h("div", { class: "results", "aria-live": "polite" });
  const input = h("input", { type: "search", placeholder: "STRIPE*, /^aws_/i, token", "aria-label": "Variable name pattern", autofocus: true });
  const run = () => {
    const q = input.value.trim();
    results.replaceChildren();
    if (!q) return;
    const hits: (Node | string)[][] = [];
    for (const d of rows) for (const r of searchIndex((parseRemote(d.data).files?.items ?? []) as any, q)) hits.push([d.device, h("code", {}, r.name), r.file]);
    results.append(hits.length ? table(["Machine", "Name", "File"], hits) : h("p", { class: "empty" }, "No matches."));
  };
  input.addEventListener("input", run);
  return h("div", {}, h("p", { class: "hint" }, "Names only. Values never leave the machines' own files or the encrypted vault."), input, results);
}

export async function projectsView(s: Session): Promise<HTMLElement> {
  const projects = (await s.projects(true)).filter((p) => !(p.workspace === "envtrove" && p.name === "integrations"));
  const detail = h("div", { class: "detail" });
  const list = h(
    "ul",
    { class: "projects" },
    ...projects
      .sort((a, b) => `${a.workspace}/${a.name}`.localeCompare(`${b.workspace}/${b.name}`))
      .map((p) => h("li", {}, h("button", { type: "button", class: "link", onClick: () => openProject(s, p, detail) }, `${p.workspace}/${p.name}`))),
  );
  return h("div", { class: "split" }, projects.length ? list : h("p", { class: "empty" }, "No projects yet. `envtrove import` creates them."), detail);
}

async function openProject(s: Session, p: Project, into: HTMLElement, env?: string) {
  const envs = await s.envs(p);
  const current = env ?? envs[0] ?? "dev";
  const slots = await s.read(p, current);
  const tabs = h("div", { class: "envs", role: "tablist" }, ...envs.map((e) => h("button", { type: "button", role: "tab", "aria-selected": String(e === current), onClick: () => openProject(s, p, into, e) }, e)));
  const rows = [...slots.values()]
    .filter((x) => x.value !== null)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((x) => {
      const cell = h("code", { class: "masked" }, "••••••••");
      const reveal = h("button", { type: "button", class: "small", onClick: () => {
        cell.textContent = x.value;
        cell.classList.remove("masked");
        setTimeout(() => { cell.textContent = "••••••••"; cell.classList.add("masked"); }, REVEAL_MS);
      } }, "Reveal");
      const copy = h("button", { type: "button", class: "small", onClick: async () => { await navigator.clipboard.writeText(x.value!); toast(`Copied ${x.name}; the clipboard is yours to clear.`); } }, "Copy");
      const edit = h("button", { type: "button", class: "small", onClick: () => editValue(s, p, current, x.name, into) }, "Edit");
      const hist = h("button", { type: "button", class: "small", onClick: () => historyOf(s, p, current, x.name, into) }, "History");
      return [h("code", {}, x.name), cell, `v${x.version}`, ago(x.createdAt), h("span", { class: "actions" }, reveal, copy, edit, hist)];
    });
  const add = h("button", { type: "button", onClick: () => editValue(s, p, current, null, into) }, "Add variable");
  into.replaceChildren(h("h2", {}, `${p.workspace}/${p.name}`), tabs, rows.length ? table(["Name", "Value", "Version", "Updated", ""], rows) : h("p", { class: "empty" }, "Empty."), add);
}

async function editValue(s: Session, p: Project, env: string, name: string | null, into: HTMLElement) {
  const nameIn = h("input", { value: name ?? "", required: true, pattern: "[A-Za-z_][A-Za-z0-9_.-]*", readonly: name !== null, "aria-label": "Name" });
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
  const rows = await s.history(p, env, name);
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
  const rows = await s.api.get<{ id: string; name: string; kind: string; status: string; signPub: string; lastSeenAt: number | null }[]>("/v1/devices");
  const approveIn = h("input", { placeholder: "ABCD-1234", "aria-label": "Code shown by the new machine" });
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
        h("code", {}, deviceCode(d.signPub)),
        d.name + (d.id === s.cfg.deviceId ? " (this browser)" : ""),
        d.kind,
        d.status,
        d.lastSeenAt ? ago(d.lastSeenAt) : "never",
        d.status === "revoked" || d.id === s.cfg.deviceId ? "" : h("button", { type: "button", class: "small danger", onClick: async () => {
          if (!confirm(`Revoke ${d.name}? It held the account key, so rotate what it could read.`)) return;
          await s.api.post("/v1/devices/revoke", { deviceId: d.id, authSig: c.sign(c.accountAuthKeys(s.accountKey).sec, revokeString(d.id)) });
          toast(`Revoked ${d.name}.`);
          refresh();
        } }, "Revoke"),
      ]),
    ),
    h("div", { class: "row" }, h("label", {}, "Approve a new machine ", approveIn), approveBtn),
  );
}

export async function auditView(s: Session): Promise<HTMLElement> {
  const rows = await s.api.get<{ at: number; action: string; target: string }[]>("/v1/audit?limit=200");
  return table(["When", "Action", "Target"], rows.map((r) => [new Date(r.at).toLocaleString(), r.action, r.target]));
}
