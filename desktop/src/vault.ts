// The vault browser: projects, environments and variable names. A value appears only after
// Reveal (masked again after 30 seconds) or goes straight to the clipboard with Copy.
import { category, filters } from "./credentials";
import { NAME_RE, SLUG_RE } from "../../convex/lib/protocol";
import { api, type Device, type Project, type Slot, type Variable } from "./api";
import { ago, busy, button, codeOf, confirmBox, errorText, field, fill, h, modal, onMaskAll, problem, table, toast, when } from "./ui";

const REVEAL_MS = 30_000;
const MASK = "••••••••";

interface Ctx {
  defaultEnv: string;
  discover: () => void;
  projectId?: string;
  env?: string;
}

export function vaultView(ctx: Ctx): HTMLElement {
  const side = h("aside", { class: "side", "aria-label": "Projects" });
  const detail = h("section", { class: "detail", "aria-live": "polite" });
  let selected: string | null = null;

  async function loadProjects(select?: string, env?: string): Promise<void> {
    let want: Project | undefined;
    let failed: unknown = null;
    await fill(side, async () => {
      const projects = await api.projects().catch((e: unknown) => {
        failed = e;
        throw e;
      });
      want = projects.find((p) => p.projectId === (select ?? selected)) ?? projects[0];
      selected = want?.projectId ?? null;
      const list = h(
        "ul",
        { class: "projects" },
        ...projects.map((p) =>
          h("li", {}, button(`${p.workspace}/${p.name}`, () => void openProject(p), "link", { "aria-current": p.projectId === selected ? "true" : undefined })),
        ),
      );
      return h(
        "div",
        {},
        button("New variable", () => setDialog(null, ctx.defaultEnv)),
        button("Import from files", ctx.discover, "small"),
        projects.length ? list : h("p", { class: "empty" }, "The vault is empty."),
      );
    });
    if (failed) {
      // Retry the whole load, not just the list, so a project opens once it works.
      side.replaceChildren(problem(failed, () => void loadProjects(select)));
      detail.replaceChildren();
      return;
    }
    if (want) await openProject(want, env);
    else detail.replaceChildren(h("p", { class: "empty" }, "No projects yet. Add a variable, or import from Files."));
  }

  async function openProject(p: Project, env?: string): Promise<void> {
    selected = p.projectId;
    for (const b of side.querySelectorAll<HTMLButtonElement>(".projects button")) b.toggleAttribute("aria-current", b.textContent === `${p.workspace}/${p.name}`);
    await fill(detail, async () => {
      const envs = await api.envs(p.projectId);
      const current = env ?? (envs.includes(ctx.defaultEnv) ? ctx.defaultEnv : (envs[0] ?? ctx.defaultEnv));
      const vars = await api.variables(p.projectId, current);
      const tabs = h(
        "div",
        { class: "envs", role: "tablist", "aria-label": "Environments" },
        ...(envs.length ? envs : [current]).map((e) => button(e, () => void openProject(p, e), "small", { role: "tab", "aria-selected": String(e === current) })),
      );
      const actions = h(
        "div",
        { class: "row" },
        button("Set variable", () => setDialog(p, current)),
        button("Pull to a folder...", () => pullDialog(p, envs.length ? envs : [current], current), "small"),
        button("Delete project...", () => deleteDialog(p), "small danger"),
      );
      const content = h("div");
      const search = filters(vars.map(v => v.name), "Search credentials", matches => {
        const rows = vars.filter(v => matches("", [v.name])).map(v => variableRow(p, current, v));
        content.replaceChildren(rows.length ? table(["Name", "Value", "Version", "Updated", ""], rows) : h("p", { class: "empty" }, vars.length ? "No matches." : "No variables in " + current + "."));
      });
      return h(
        "div",
        {},
        h("h2", {}, `${p.workspace}/${p.name}`),
        tabs,
        actions,
        search, content,
      );
    });
  }

  function variableRow(p: Project, env: string, v: Variable): (Node | string)[] {
    const slot: Slot = { projectId: p.projectId, env, name: v.name };
    const cell = h("code", { class: "masked" }, MASK);
    let timer = 0;
    let unregister: () => void = () => {};
    const mask = () => {
      window.clearTimeout(timer);
      cell.textContent = MASK;
      cell.classList.add("masked");
      reveal.textContent = "Reveal";
      unregister();
    };
    const reveal = button("Reveal", (b) => {
      if (!cell.classList.contains("masked")) return mask();
      void busy(b, async () => {
        cell.textContent = await api.revealValue(slot);
        cell.classList.remove("masked");
        b.textContent = "Hide";
        timer = window.setTimeout(mask, REVEAL_MS);
        unregister = onMaskAll(mask);
      });
    }, "small", { "aria-label": `Reveal ${v.name}` });
    const copy = button("Copy", (b) => void busy(b, async () => {
      const secs = await api.copyValue(slot);
      toast(`Copied ${v.name}. The clipboard clears in ${secs} s.`);
    }), "small", { "aria-label": `Copy ${v.name}` });
    const history = button("History", () => historyDialog(p, slot), "small", { "aria-label": `History of ${v.name}` });
    const del = button("Delete", (b) => void busy(b, async () => {
      if (!(await confirmBox(`Delete ${v.name}?`, `${v.name} is removed from ${p.workspace}/${p.name} [${env}]. Its earlier versions stay in the vault's history.`, "Delete", true))) return;
      await api.unset(slot);
      toast(`Deleted ${v.name}.`);
      await openProject(p, env);
    }), "small danger", { "aria-label": `Delete ${v.name}` });
    return [h("div", {}, h("code", {}, v.name), h("small", {}, category(v.name))), cell, `v${v.version}`, h("span", { title: when(v.createdAt) }, ago(v.createdAt)), h("span", { class: "actions" }, reveal, copy, history, del)];
  }

  function setDialog(p: Project | null, env: string) {
    const ws = h("input", { required: true, placeholder: "acme", autocomplete: "off", spellcheck: "false" });
    const proj = h("input", { required: true, placeholder: "api", autocomplete: "off", spellcheck: "false" });
    const envIn = h("input", { required: true, value: env, autocomplete: "off", spellcheck: "false" });
    const name = h("input", { required: true, placeholder: "STRIPE_KEY", autocomplete: "off", spellcheck: "false" });
    const value = h("textarea", { rows: 3, autocomplete: "off", spellcheck: "false", "aria-label": "Value" });
    const err = h("p", { class: "error", role: "alert" });
    const body: Node[] = [
      p ? h("p", { class: "meta" }, `${p.workspace}/${p.name}`) : h("div", { class: "row" }, field("Workspace", ws), field("Project", proj)),
      h("div", { class: "row" }, field("Environment", envIn), field("Name", name)),
      field("Value", value, "Encrypted on this machine before it is sent."),
      err,
    ];
    modal(p ? "Set a variable" : "New variable", body, (close) => [
      button("Cancel", close, "small"),
      button("Save", (b) => void busy(b, async () => {
        err.textContent = "";
        const bad = [
          !p && !SLUG_RE.test(ws.value) && "workspace",
          !p && !SLUG_RE.test(proj.value) && "project",
          !SLUG_RE.test(envIn.value) && "environment",
          !NAME_RE.test(name.value) && "name",
        ].filter(Boolean);
        if (bad.length) {
          err.textContent = `Check the ${bad.join(", ")}: letters, digits, "_", "." and "-" only.`;
          return;
        }
        try {
          const r = await api.set({ projectId: p?.projectId, workspace: p ? undefined : ws.value, project: p ? undefined : proj.value, env: envIn.value, name: name.value, value: value.value });
          value.value = "";
          close();
          toast(`Saved ${name.value} v${r.version}${r.createdProject ? " in a new project" : ""}.`);
          selected = r.projectId;
          if (r.createdProject || !p) await loadProjects(r.projectId, envIn.value);
          else await openProject(p, envIn.value);
        } catch (e) {
          err.textContent = errorText(e);
        }
      })),
    ]);
    (p ? name : ws).focus();
  }

  function historyDialog(p: Project, slot: Slot) {
    const box = h("div", {});
    const dlg = modal(`History of ${slot.name}`, [h("p", { class: "meta" }, `${p.workspace}/${p.name} [${slot.env}]. Versions show a fingerprint, never the value.`), box], (close) => [button("Close", close, "small")]);
    void fill(box, async () => {
      const [rows, devices] = await Promise.all([api.history(slot), api.devices().catch(() => [] as Device[])]);
      const names = new Map(devices.map((d) => [d.id, d.name]));
      const latest = rows.reduce((m, r) => Math.max(m, r.version), 0);
      if (!rows.length) return h("p", { class: "empty" }, "No history.");
      return table(
        ["Version", "When", "Machine", "Fingerprint", ""],
        rows
          .sort((a, b) => b.version - a.version)
          .map((r) => [
            `v${r.version}`,
            when(r.createdAt),
            names.get(r.deviceId) ?? r.deviceId.slice(0, 8),
            r.deleted ? h("span", { class: "meta" }, "deleted") : h("code", {}, r.fingerprint ?? ""),
            r.deleted || r.version === latest
              ? ""
              : button("Restore", (b) => void busy(b, async () => {
                  if (!(await confirmBox(`Restore v${r.version}?`, `${slot.name} gets the value it had at v${r.version}, saved as a new version.`, "Restore"))) return;
                  await api.restore(slot, r.version);
                  toast(`Restored ${slot.name} to the value of v${r.version}.`);
                  dlg.close();
                  await openProject(p, slot.env);
                }), "small"),
          ]),
      );
    });
  }

  /** Deleting a project erases its history too, so the person types its name, as in the CLI. */
  function deleteDialog(p: Project) {
    const label = `${p.workspace}/${p.name}`;
    const holds = h("div", { role: "status" });
    const typed = h("input", { autocomplete: "off", spellcheck: "false", placeholder: label });
    const err = h("p", { class: "error", role: "alert" });
    const del = button("Delete for good", (b) => void busy(b, async () => {
      err.textContent = "";
      typed.disabled = true;
      try {
        const r = await api.deleteProject(p.projectId, typed.value.trim());
        d.close();
        toast(`Deleted ${r.label} (${r.removed} stored version(s)).`);
        if (selected === p.projectId) selected = null; // another project may be open by now
        await loadProjects();
      } catch (e) {
        // Closing the dialog does not stop a delete under way, so its failure still has to show.
        if (d.open) err.textContent = errorText(e);
        else toast(errorText(e), "error");
      } finally {
        typed.disabled = false;
      }
    }), "danger", { disabled: true });
    typed.addEventListener("input", () => (del.disabled = typed.value.trim() !== label));
    const d = modal(`Delete ${label}?`, [
      h("p", {}, "This removes every environment, value and past version of this project from the vault, for every machine. It cannot be undone. Local .env files are not touched."),
      holds,
      field(`Type ${label} to confirm`, typed),
      err,
    ], (close) => [button("Cancel", close, "small"), del]);
    typed.focus();
    void fill(holds, async () => {
      const rows = await api.projectContents(p.projectId);
      return rows.length
        ? h("ul", {}, ...rows.map((r) => h("li", {}, h("code", {}, r.env), `: ${r.variables} variable(s)`)))
        : h("p", { class: "meta" }, "No variables stored.");
    });
  }

  function pullDialog(p: Project, envs: string[], env: string) {
    let dir = "";
    const where = h("p", { class: "meta" }, "No folder chosen.");
    const envSel = h("select", { "aria-label": "Environment" }, ...envs.map((e) => h("option", { value: e, selected: e === env }, e)));
    const file = h("input", { value: ".env", autocomplete: "off", spellcheck: "false" });
    const note = h("div", { role: "status" });
    const choose = button("Choose folder...", (b) => void busy(b, async () => {
      const picked = await api.pickFolder("Pull into which folder?");
      if (!picked) return;
      const link = await api.linkFor(picked);
      dir = picked;
      where.textContent = link.repo
        ? `${dir}\nIn the repo ${link.repo}, which maps to ${link.workspace}/${link.project} [${link.env}].`
        : `${dir}\nNot inside a git repo.`;
      if (link.repo && (link.workspace !== p.workspace || link.project !== p.name))
        note.replaceChildren(h("p", { class: "hint" }, `That repo maps to ${link.workspace}/${link.project}; the file gets ${p.workspace}/${p.name} anyway.`));
      else note.replaceChildren();
    }), "small");
    const run = async (force: boolean) => {
      if (!dir) {
        note.replaceChildren(h("p", { class: "error" }, "Choose a folder first."));
        return;
      }
      try {
        const r = await api.pull({ projectId: p.projectId, env: envSel.value, dir, file: file.value || ".env", force });
        d.close();
        toast(`Wrote ${r.count} variable(s) to ${r.file}${r.inRepo ? "" : " (not in a git repo)"}.`);
      } catch (e) {
        const code = codeOf(e);
        if (code === "not-ignored" && !force)
          note.replaceChildren(
            h("p", { class: "error" }, errorText(e).replace(/ \(or pass --force\)/, "")),
            h("p", { class: "hint" }, "A file git does not ignore can end up in a commit. Add it to .gitignore, or write it anyway."),
            button("Write anyway", (b) => void busy(b, () => run(true)), "danger"),
          );
        else note.replaceChildren(h("p", { class: "error" }, errorText(e)));
      }
    };
    const d = modal(`Pull ${p.workspace}/${p.name}`, [h("div", { class: "row" }, choose), where, h("div", { class: "row" }, field("Environment", envSel), field("File name", file)), note], (close) => [
      button("Cancel", close, "small"),
      button("Pull", (b) => void busy(b, () => run(false))),
    ]);
  }

  void loadProjects(ctx.projectId, ctx.env);
  return h("div", { class: "split" }, side, detail);
}
