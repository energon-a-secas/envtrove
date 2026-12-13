import { Folder, FolderOpen, KeyRound, LockKeyhole, Plus, RefreshCw, ShieldCheck } from "lucide";
import type { LibraryView, Profile } from "../../src/app/library-types";
import { isTemplate } from "../../src/scan/templates";
import { NAME_RE, SLUG_RE } from "../../convex/lib/protocol";
import { api, type IndexedFile } from "./api";
import { category } from "./credentials";
import { busy, button, confirmBox, decorated, errorText, field, h, icon, modal, onMaskAll, table, toast } from "./ui";

const profileName = (p: Profile) => [p.category, p.env, p.project || "Category defaults"].join(" / ");
const identity = ({ category, env, project }: Profile) => ({ category, env, project });
const input = (value = "") => h("input", { value, autocomplete: "off", spellcheck: "false" });
const password = () => h("input", { type: "password", autocomplete: "off", spellcheck: "false" });
const clean = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[^a-zA-Z0-9]+/, "").slice(0, 64);

export function libraryView(discover: () => void, pending?: string) {
  const root = h("div", { class: "stack library" });
  let library = localStorage.getItem("libraryPath") || "~/envtrove/.envs";
  let passphrase = "";
  let view: LibraryView;
  let timer = 0;
  let generation = 0;
  let unregister = () => {};
  function lock() {
    generation++;
    passphrase = "";
    window.clearTimeout(timer);
    unregister();
    for (const d of document.querySelectorAll("dialog")) d.close();
    login(false);
  }
  function resetTimer() {
    window.clearTimeout(timer);
    timer = window.setTimeout(lock, 5 * 60_000);
  }
  async function request(action: string, args: Record<string, unknown> = {}) {
    if (!passphrase) throw new Error("Unlock the library first.");
    const current = generation;
    const result = await api.library({ action, library, passphrase, revision: view?.revision, ...args });
    if (!root.isConnected || current !== generation) throw new Error("Library closed. Reopen to check for changes.");
    resetTimer();
    return result;
  }
  function login(create: boolean) {
    const path = input(library);
    const secret = password();
    const repeat = password();
    const error = h("p", { class: "error", role: "alert" });
    const browse = decorated(Folder, button("Browse", b => void busy(b, async () => {
      const chosen = await api.pickFolder("Choose a library folder");
      if (chosen) path.value = chosen.replace(/[\\/]$/, "") + (chosen.includes("\\") ? "\\" : "/") + ".envs";
    }), "small"));
    const submit = button(create ? "Create library" : "Unlock library", b => void busy(b, async () => {
      if (create && repeat.value !== secret.value) return void (error.textContent = "Passphrases do not match.");
      library = path.value.trim();
      passphrase = secret.value;
      secret.value = repeat.value = "";
      error.textContent = "";
      switchMode.disabled = true;
      path.disabled = browse.disabled = true;
      try {
        view = await request(create ? "create" : "open");
        localStorage.setItem("libraryPath", library);
        unregister = onMaskAll(lock);
        render();
        if (pending) {
          const path = pending;
          pending = undefined;
          await importForm(path).catch(e => toast(errorText(e), "error"));
        }
      } catch (e) {
        passphrase = "";
        error.textContent = errorText(e);
      } finally {
        path.disabled = browse.disabled = switchMode.disabled = false;
      }
    }));
    const switchMode = button(create ? "Open existing file" : "Create a library", () => {
      library = path.value.trim();
      login(!create);
    }, "link");
    for (const el of [secret, repeat]) el.onkeydown = e => { if (e.key === "Enter") submit.click(); };
    root.replaceChildren(
      h("section", { class: "panel wide library-intro" }, icon(LockKeyhole, 26),
        h("div", {}, h("h2", {}, "One file for your projects"),
          h("p", {}, "Keep encrypted settings on this computer. Share defaults by category, override them per project and check for reused values."))),
      h("section", { class: "panel wide" },
        h("div", { class: "between" }, h("h2", {}, create ? "Create an encrypted library" : "Open your library"), switchMode),
        pending ? h("p", { class: "hint" }, "Next, review variables from ", h("code", {}, pending)) : null,
        h("div", { class: "row" }, field("Library path", path), browse),
        h("div", { class: "row" }, field("Passphrase", secret), create ? field("Confirm passphrase", repeat) : null),
        h("p", { class: "hint" }, create ? "Use at least 12 characters. Save your passphrase separately. It cannot be recovered." :
          "The library locks when you leave this tab or five minutes after the last library operation."),
        error, submit));
  }

  async function save(action: string, target: Profile, data: Record<string, unknown> = {}) {
    view = await request(action, { ...identity(target), ...data });
    render(profileName(target));
    toast("Library updated. Sync to apply changes to project files.");
  }

  // A category and environment define a boundary for defaults. An empty project addresses those defaults.
  function edit(mode: "set" | "project" | "import", target?: Profile, source?: IndexedFile, variable?: string) {
    const cat = input(target?.category || "personal");
    const env = input(target?.env || source?.env || "dev");
    const project = input(target?.project ?? clean(source?.path.split("/").at(-2) || ""));
    const shared = h("input", { type: "checkbox", checked: !!target && !target.project });
    project.disabled = shared.checked;
    shared.onchange = () => project.disabled = shared.checked;
    const key = input(variable);
    const value = h("textarea", { rows: 2, autocomplete: "off", spellcheck: "false" });
    const error = h("p", { class: "error" });
    const body: Node[] = [
      h("div", { class: "row triple" }, field("Category", cat), field("Environment", env), field("Project", project)),
    ];
    if (mode !== "project") body.push(h("label", { class: "inline" }, shared, "Save as defaults for every project in this category and environment"));
    if (mode === "set") body.push(field("Name", key), field("New value", value, "The existing value is never shown."));
    if (mode === "project") body.push(h("p", { class: "hint" }, "New projects inherit all defaults in their category and environment."));
    const selected = new Set<string>();
    if (source) {
      const list = h("div", { class: "checklist" });
      const all = h("input", { type: "checkbox" });
      const boxes = source.names.filter(n => NAME_RE.test(n)).map(name => {
        const box = h("input", { type: "checkbox" });
        box.onchange = () => {
          if (box.checked) selected.add(name);
          else selected.delete(name);
          all.checked = selected.size === boxes.length;
          all.indeterminate = selected.size > 0 && !all.checked;
        };
        list.append(h("label", { class: "inline" }, box, h("code", {}, name), h("span", { class: "tag" }, category(name))));
        return box;
      });
      all.onchange = () => {
        const checked = all.checked;
        for (const box of boxes) if (box.checked !== checked) box.click();
      };
      body.push(h("code", {}, source.path), h("label", { class: "inline" }, all, "Select all"), list);
    }
    const title = mode === "project" ? "New project" : source ? "Import into local library" : "Set variable";
    const dlg = modal(title, [...body, error], close => [
      button("Cancel", close, "small"),
      button(mode === "import" ? "Import selected" : "Save", b => void busy(b, async () => {
        const p = { category: cat.value, env: env.value, project: shared.checked ? "" : project.value };
        if (![p.category, p.env, ...(shared.checked ? [] : [p.project])].every(s => SLUG_RE.test(s)))
          return void (error.textContent = "Enter names starting with a letter or number. Use letters, numbers, dots, hyphens or underscores.");
        if (mode === "set" && !NAME_RE.test(key.value)) return void (error.textContent = "Enter a valid variable name.");
        if (source && (!selected.size || selected.size > 500)) return void (error.textContent = "Select 1 to 500 variables.");
        const names = source ? [...selected] : [key.value];
        const existing = view.profiles.find(g => profileName(g) === profileName(p));
        const duplicates = names.filter(n => existing?.names.includes(n));
        const data = source ? { path: source.path, mtime: source.mtime, names } : mode === "set" ? { name: key.value, value: value.value } : {};
        if (duplicates.length && !await confirmBox("Replace saved values?", profileName(p) + " · " + duplicates.join(", "), "Replace", true)) return;
        try {
          await save(mode, p, data);
          close();
        } catch (e) {
          error.textContent = errorText(e);
        }
      })),
    ]);
    dlg.addEventListener("close", () => { value.value = ""; });
  }

  async function importForm(path?: string) {
    const files = (await api.lastScan())?.files.filter(f => !isTemplate(f.name) && !f.template && f.names.length) ?? [];
    if (!passphrase || !root.isConnected) return;
    if (path) {
      const file = files.find(f => f.path === path);
      if (!file) throw new Error("Scan this file again before importing.");
      return edit("import", undefined, file);
    }
    if (!files.length) {
      if (await confirmBox("Scan a project folder", "No usable files in the last scan. Go to Files to choose a folder.", "Go to Files")) discover();
      return;
    }
    const select = h("select", {}, ...files.map(f => h("option", {}, f.path)));
    modal("Choose a scanned file", [field("Last scan", select)], close => [
      button("Cancel", close, "small"), button("Review names", () => { close(); edit("import", undefined, files[select.selectedIndex]); }),
    ]);
  }

  function sync(p: LibraryView["profiles"][number]) {
    const dir = input(p.destination?.dir);
    const file = input(p.destination?.file || ".env.local");
    const browse = decorated(Folder, button("Browse", b => void busy(b, async () => {
      const chosen = await api.pickFolder("Choose the destination project");
      if (chosen) dir.value = chosen;
    }), "small"));
    const error = h("p", { class: "error" });
    const dlg = modal("Sync project file", [
      h("strong", {}, profileName(p)), h("div", { class: "row" }, field("Destination folder", dir), browse),
      field("Git-ignored file", file, "Writes plaintext defaults and project overrides. Existing manual files and edits are protected."), error,
    ], close => [button("Cancel", close, "small"), button("Preview changes", b => void busy(b, async () => {
      try {
        const args = { ...identity(p), dir: dir.value, file: file.value };
        const preview = (await request("preview", args)).preview!;
        if (!dlg.open) return;
        const changes = [["Add", preview.added], ["Update", preview.changed], ["Remove", preview.removed]] as const;
        const message = changes.filter(([, names]) => names.length).map(([op, names]) => op + " " + names.join(", ")).join("\n");
        if (!message) {
          error.className = "ok";
          error.textContent = "This file is already in sync.";
          return;
        }
        if (!await confirmBox("Write plaintext file?", preview.target + "\n" + message, "Write file")) return;
        view = await request("sync", { ...args, token: preview.token });
        render(profileName(p));
        close();
        toast("Synced " + preview.target);
      } catch (e) { error.className = "error"; error.textContent = errorText(e); }
    }))]);
  }

  function render(selected?: string) {
    const groups = view.profiles;
    const picker = h("select", { "aria-label": "Project or category defaults" },
      ...groups.map(g => h("option", { selected: selected === profileName(g) }, profileName(g) + (g.pending ? " · Changes pending" : ""))));
    const content = h("div");
    const update = () => {
      const p = groups[picker.selectedIndex];
      if (!p) {
        content.replaceChildren(h("div", { class: "blank" }, icon(KeyRound, 24), h("h3", {}, "Start with a project or shared defaults"),
          "Import from your last scan or set a variable manually.", button("Set variable", () => edit("set"), "small")));
        return;
      }
      const defaults = { ...identity(p), project: "" };
      const rows = [...p.names, ...p.inherited].map(name => {
        const own = p.names.includes(name);
        return [h("code", {}, name), category(name), !p.project ? "Default" : own ? "Project" : "Inherited",
          h("div", { class: "actions" }, button(own ? "Update" : "Override", () => edit("set", p, undefined, name), "small"),
            own ? button("Remove", b => void busy(b, async () => {
              if (await confirmBox("Remove " + name + "?", p.project ? "Any matching category default will apply again." :
                "Projects that inherit this default will lose it at their next sync.", "Remove", true)) await save("remove", p, { name });
            }), "small danger") : null)];
      });
      content.replaceChildren(h("div", { class: "row" }, button("Set variable", () => edit("set", p), "small"),
        ...(p.project ? [button("Set default", () => edit("set", defaults), "small"), decorated(RefreshCw, button("Sync to folder", () => sync(p)))] : [])),
        p.destination ? h("p", { class: "hint" }, "Last destination · ", h("code", {}, p.destination.dir, " / ", p.destination.file)) : "",
        rows.length ? table(["Variable", "Type", "Source", ""], rows) : h("p", { class: "empty" }, "No variables yet."));
    };
    picker.onchange = update;
    update();
    const search = h("input", { type: "search", placeholder: "Find a variable or project across the library", "aria-label": "Search all profiles", autocomplete: "off" });
    const hits = h("div", { class: "library-hits", "aria-live": "polite" });
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      hits.replaceChildren();
      if (!query) return;
      groups.forEach((group, index) => {
        const keys = [...group.names, ...group.inherited].filter(k => k.toLowerCase().includes(query));
        if (!keys.length && !profileName(group).toLowerCase().includes(query)) return;
        const jump = button(profileName(group), () => {
          picker.selectedIndex = index;
          update();
          search.value = "";
          hits.replaceChildren();
          picker.focus();
        }, "link");
        hits.append(h("div", {}, jump, h("small", {}, keys.join(", "))));
      });
      if (!hits.childElementCount) hits.append(h("p", { class: "empty" }, "No matching projects or variables."));
    };
    const pendingSync = groups.filter(g => g.pending);
    root.replaceChildren(
      h("section", { class: "panel wide" }, h("div", { class: "between" },
        h("div", {}, h("h2", {}, "Encrypted library"), h("code", {}, library)), decorated(LockKeyhole, button("Lock", lock, "small"))),
        h("div", { class: "row" }, decorated(Plus, button("New project", () => edit("project"))),
          decorated(FolderOpen, button("Import from scan", b => void busy(b, () => importForm()), "small")))),
      ...(pendingSync.length ? [h("section", { class: "panel wide" }, h("h2", {}, "Changes since last sync"),
        ...pendingSync.map(g => h("div", { class: "between" }, profileName(g), button("Review sync", () => sync(g), "small"))))] : []),
      h("section", { class: "panel wide" }, groups.length ? h("div", {}, search, hits, field("Category / Environment / Project", picker)) : null, content),
      h("section", { class: "panel wide" }, h("h2", {}, icon(ShieldCheck), " Value comparison"),
        h("p", { class: "hint" }, "Compares nonempty entries across this library. Inherited values count once. Common settings can repeat intentionally."),
        h("details", {}, h("summary", {}, view.reused.length === 1 ? "1 repeated value group" : view.reused.length + " repeated value groups"),
          ...view.reused.map(group => h("p", {}, group.join("  ·  ")))),
        h("details", {}, h("summary", {}, (view.conflicts.length === 1 ? "1 name" : view.conflicts.length + " names") + " with different values in the same category and environment"),
          ...view.conflicts.map(name => h("p", {}, name)))));
  }
  login(!localStorage.getItem("libraryPath"));
  return root;
}
