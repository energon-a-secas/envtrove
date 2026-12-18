// This machine's .env files: find them, search their variable names, and tidy them. Works with
// no vault at all; sharing the index requires opting in.
import { api, type EngineInfo, type IndexedFile, type Scope, type State } from "./api";
import { Folder, FolderPlus, ScanLine, ShieldCheck, FileCode2, Search, SlidersHorizontal, ArrowUpRight } from "lucide";
import { templateKind } from "../../src/scan/templates";
import { filters, review } from "./credentials";
import { icon, decorated, ago, busy, button, confirmBox, field, fill, h, modal, table, toast, when } from "./ui";

interface Ctx {
  openLibrary: (path: string) => void;
  openVault: (id?: string, env?: string) => void;
  state: State;
  engine: EngineInfo | null;
  reloadEngine: () => Promise<EngineInfo | null>;
}

export function filesView(ctx: Ctx): HTMLElement {
  const showTemplates = h("input", { type: "checkbox", checked: localStorage.getItem("showTemplates") === "yes" });
  const showDefaults = h("input", { type: "checkbox", checked: localStorage.getItem("showDefaults") === "yes" });
  const visible = (name: string) => {
    const kind = templateKind(name);
    return kind === "template" ? showTemplates.checked : kind === "default" ? showDefaults.checked : true;
  };
  const active = ctx.state.status === "active";
  const results = h("div", { class: "results", "aria-live": "polite" });
  const findings = h("div", { "aria-live": "polite" });
  const rootsBox = h("div");
  const share = h("input", { type: "checkbox", disabled: !active });
  const depth = h("select", { "aria-label": "Subfolder depth" }, ...[0, 1, 2, 4, 8, 12, 16].map(n =>
    h("option", { value: n, selected: n === 8 }, n ? n + " levels" : "Top folder only")));
  const location = h("select", { "aria-label": "Scan location" });
  const folder = h("input", { placeholder: "Choose a folder or enter a path", "aria-label": "Folder path", autocomplete: "off", spellcheck: "false" });
  const choose = decorated(Folder, button("Browse", b => void busy(b, async () => {
    const path = await api.pickFolder("Choose a folder to scan");
    if (path) folder.value = path;
  }), "small"));
  const custom = h("div", { class: "path" }, folder, choose);
  location.onchange = () => custom.hidden = location.value !== "folder";
  function scope(): Scope | null {
    const base = { offline: !share.checked, maxDepth: Number(depth.value) };
    if (location.value === "roots") return base;
    if (location.value === "home") return { ...base, home: true };
    const path = location.value === "folder" ? folder.value.trim() : location.value;
    if (!path) {
      folder.focus();
      toast("Choose a folder first.", "error");
      return null;
    }
    return { ...base, paths: [path] };
  }

  function renderRoots() {
    const roots = ctx.engine?.roots ?? [];
    const previous = location.value;
    location.replaceChildren(h("option", { value: "folder" }, "Custom folder"),
      ...(roots.length ? [h("option", { value: "roots" }, "All saved paths")] : []),
      ...roots.map(r => h("option", { value: r.abs, disabled: !r.exists }, r.name)),
      h("option", { value: "home" }, "Home folder"));
    location.value = previous && [...location.options].some(o => o.value === previous) ? previous : roots.length ? "roots" : "folder";
    custom.hidden = location.value !== "folder";
    rootsBox.replaceChildren(
      roots.length
        ? h(
            "ul",
            { class: "roots" },
            ...roots.map((r) =>
              h(
                "li",
                {},
                h("strong", {}, r.name),
                " ",
                h("code", {}, r.path),
                r.exists ? "" : h("span", { class: "error" }, " (missing)"),
                " ",
                button("Remove", (b) => void busy(b, async () => {
                  if (!(await confirmBox(`Remove the root ${r.name}?`, "Only the entry goes; the folder and its files stay as they are.", "Remove"))) return;
                  await api.rootsRemove(r.name);
                  ctx.engine = await ctx.reloadEngine();
                  renderRoots();
                }), "small", { "aria-label": `Remove root ${r.name}` }),
              ),
            ),
          )
        : h("p", { class: "hint" }, "Save project folders here to scan them together. Paths are shared with the CLI."),
      decorated(FolderPlus, button("Save a folder", (b) => void busy(b, addRoot), "small")),
    );
  }

  async function addRoot() {
    const picked = await api.pickFolder("Add which folder as a root?");
    if (!picked) return;
    const guess = (picked.split(/[\\/]/).filter(Boolean).pop() ?? "code").replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[^A-Za-z0-9]+/, "") || "code";
    const name = h("input", { value: guess, autocomplete: "off", spellcheck: "false" });
    modal("Add a root", [h("p", { class: "meta" }, picked), field("Name", name, "Also the default workspace for repos under it.")], (close) => [
      button("Cancel", close, "small"),
      button("Add", (b) => void busy(b, async () => {
        if (ctx.engine?.roots.some(r => r.name === name.value)) {
          toast("Choose a unique path name.", "error");
          return;
        }
        await api.rootsAdd(name.value, picked);
        close();
        ctx.engine = await ctx.reloadEngine();
        renderRoots();
        location.value = picked;
        if (!location.value) location.value = "roots";
        custom.hidden = true;
      })),
    ]);
  }

  function inventory(files: IndexedFile[], caption: string) {
    const content = h("div");
    const count = h("span", { class: "count" });
    const heading = h("div", { class: "between" }, h("h2", {}, "Scan results", count), h("span", { class: "meta" }, caption));
    count.textContent = String(files.length);
    if (!files.length) return h("div", {}, heading, h("p", { class: "empty" }, "No environment files found. Try a different path or a deeper scan."));
    const risk = (f: IndexedFile) => f.tracked || (!!f.repo && !f.ignored);
    const git = h("select", { "aria-label": "Git status" },
      h("option", { value: "" }, "All Git statuses"),
      h("option", { value: "risk" }, "Tracked or not ignored"),
      h("option", { value: "ignored" }, "Ignored"),
      h("option", { value: "outside" }, "Outside Git"));
    const controls = filters(files.flatMap(f => f.names), "Filter by path or variable name", matches => {
      const shown = files.filter(f => visible(f.name) && matches(f.path, f.names) &&
        (!git.value || (git.value === "risk" ? risk(f) : git.value === "ignored" ? f.repo && f.ignored && !f.tracked : !f.repo)));
      count.textContent = shown.length === files.length ? String(files.length) : shown.length + " of " + files.length;
      const pageSize = 50;
      function page(start: number) {
        content.replaceChildren(shown.length ? table(["File", "Environment", "Git", "Modified", ""], shown.slice(start, start + pageSize).map(f => {
          const details = h("details", {}, h("summary", {}, h("code", {}, f.path), h("small", {}, f.names.length + (f.names.length === 1 ? " variable" : " variables"))),
            ...f.names.map(n => h("code", { class: "tag" }, n)));
          const action = h("div", { class: "actions" },
            button("Add locally", () => ctx.openLibrary(f.path), "small"),
            active ? button("Import to vault", b => void busy(b, () => review(f, ctx.openVault)), "small") : null);
          return [details, h("span", { class: "tag" }, templateKind(f.name) ?? f.env ?? (f.template ? "Template" : "Unspecified")),
            f.tracked ? h("span", { class: "error" }, "Tracked") : f.repo && !f.ignored ? h("span", { class: "error" }, "Not ignored") : f.repo ? "Ignored" : "No repo",
            h("span", { title: when(f.mtime) }, ago(f.mtime)), f.template || templateKind(f.name) || !f.names.length ? "" : action];
        })) : h("p", { class: "empty" }, "No matching files."));
        if (shown.length <= pageSize) return;
        const jump = (to: number) => {
          page(to);
          content.scrollIntoView({ block: "start" });
        };
        content.append(h("div", { class: "between" },
          button("Previous", () => jump(start - pageSize), "small", { disabled: !start }),
          h("span", {}, `${start + 1} to ${Math.min(shown.length, start + pageSize)} of ${shown.length}`),
          button("Next", () => jump(start + pageSize), "small", { disabled: start + pageSize >= shown.length })));
      }
      page(0);
    });
    refreshFilters = () => controls.querySelector("input")!.dispatchEvent(new Event("input"));
    git.onchange = refreshFilters;
    controls.append(git, button("Reset filters", () => {
      controls.querySelector("input")!.value = "";
      controls.querySelectorAll("select").forEach(select => select.selectedIndex = 0);
      refreshFilters();
    }, "small"));
    return h("div", {}, heading, controls, content);
  }

  let refreshFilters = () => {};
  let refreshHits = () => {};
  let generation = 0;
  async function lastScan() {
    const request = ++generation;
    try {
      const scan = await api.lastScan();
      if (request !== generation) return;
      results.replaceChildren(scan ? inventory(scan.files, "Last scan · " + ago(scan.scannedAt)) :
        h("div", { class: "blank" }, icon(FileCode2, 30), h("h3", {}, "No scans yet"), h("span", {}, "Scan a folder to review files and variable names here.")));
    } catch {
      if (request === generation) results.replaceChildren(h("p", { class: "error" }, "Could not load the previous scan."));
    }
  }
  void lastScan();
  const find = decorated(ScanLine, button("Scan files", b => void busy(b, async () => {
    if (location.value === "folder" && !folder.value.trim()) {
      const path = await api.pickFolder("Choose a folder to scan");
      if (!path) return;
      folder.value = path;
    }
    const s = scope();
    if (!s) return;
    ++generation;
    tidyBtn.disabled = true;
    findings.replaceChildren();
    try {
      await fill(results, async () => {
        const r = await api.find(s);
        return inventory(r.files, r.reported ? "Index shared with vault" : "Local scan");
      });
    } finally {
      tidyBtn.disabled = false;
    }
  })));
  folder.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) find.click();
  });
  const tidyBtn = decorated(ShieldCheck, button("Check issues", b => void busy(b, async () => {
    const s = scope();
    if (!s) return;
    find.disabled = true;
    try {
      const r = await api.tidy(s);
      await lastScan();
      findings.replaceChildren(h("h3", {}, r.findings.length + " findings across " + r.files + " files"),
        h("ul", { class: "findings" }, ...r.findings.map(f => h("li", { class: "sev-" + f.severity }, h("span", { class: "tag" }, f.severity), " ", f.message))));
    } finally {
      find.disabled = false;
    }
  }), "small"));

  // ---- search ----
  const pattern = h("input", { type: "search", placeholder: "STRIPE*, /^aws_/i, token", "aria-label": "Variable name pattern", autocomplete: "off", spellcheck: "false" });
  const everywhere = h("input", { type: "checkbox" });
  if (!active) everywhere.disabled = true;
  const hits = h("div", { "aria-live": "polite" });
  const search = button("Search", (b) => {
    const q = pattern.value.trim();
    if (!q) return;
    void busy(b, () => fill(hits, async () => {
      const r = await api.search(q, everywhere.checked);
      if (r.source === "local" && r.indexedAt === null) return h("p", { class: "empty" }, "Nothing indexed on this machine yet. Scan a folder first.");
      const head = h("p", { class: "meta" }, r.source === "local" ? `From this machine's last scan, ${ago(r.indexedAt ?? 0)}.` : "From every machine's last report.");
      const all = r.source === "all-machines";
      const rows = h("div");
      refreshHits = () => {
        const shown = r.rows.filter(x => visible(x.file.split(/[\\/]/).pop()!));
        rows.replaceChildren(shown.length ? table(all ? ["Machine", "Name", "File"] : ["Name", "File"],
          shown.map(x => all ? [x.machine ?? "", h("code", {}, x.name), x.file] : [h("code", {}, x.name), x.file])) :
          h("p", { class: "empty" }, "No matches with these filters."));
      };
      refreshHits();
      return h("div", {}, head, rows);
    }));
  }, "small");
  pattern.addEventListener("keydown", (e) => {
    if (e.key === "Enter") search.click();
  });

  renderRoots();
  const scans = h("div", {}, findings, results);
  const lookup = h("div", { hidden: true },
    h("h2", {}, "Search variable names"), h("div", { class: "row" }, pattern, search),
    h("label", { class: "inline" }, everywhere, "Search reports from all connected machines"), hits);
  function switchView(searching: boolean) {
    lookup.hidden = !searching;
    scans.hidden = searching;
    recent.setAttribute("aria-pressed", String(!searching));
    names.setAttribute("aria-pressed", String(searching));
    if (searching) pattern.focus();
  }
  const recent = decorated(FileCode2, button("Files", () => switchView(false)));
  const names = decorated(Search, button("Variable search", () => switchView(true)));
  for (const b of [find, tidyBtn]) b.addEventListener("click", () => switchView(false));
  for (const [key, input] of [["showTemplates", showTemplates], ["showDefaults", showDefaults]] as const) {
    input.onchange = () => {
      localStorage.setItem(key, input.checked ? "yes" : "no");
      refreshFilters();
      refreshHits();
    };
  }
  switchView(false);
  return h("div", { class: "stack" },
    h("section", { class: "scan panel wide" },
      h("div", { class: "hero" }, h("h2", {}, "Find environment files"),
        h("p", {}, "Scan for .env, .env.local, .dev.vars and similar files."),
        h("div", { class: "privacy" }, icon(ShieldCheck, 16), "Scans keep values on this machine")),
      h("div", { class: "scope" }, location, custom, find),
      h("details", { class: "options" },
        h("summary", {}, icon(SlidersHorizontal, 16), "Scan options & saved paths"),
        h("div", { class: "between" }, field("Subfolder depth", depth), tidyBtn),
        active ? h("label", { class: "inline" }, share, "Share inventory with the vault, including paths, names and keyed fingerprints") : null,
        h("h3", {}, "Saved paths"), rootsBox)),
    h("section", { class: "panel wide inventory" },
      h("div", { class: "between" }, h("div", { class: "switch" }, recent, names),
        active ? null : decorated(ArrowUpRight, button("Connect vault", () => ctx.openVault(), "link"))),
      h("div", { class: "visibility" }, "Include",
        h("label", { class: "inline", title: ".env.example, .env.sample, .env.template, .env.dist, .env.schema" }, showTemplates, "Templates & examples"),
        h("label", { class: "inline", title: ".env.default, .env.defaults, default.env" }, showDefaults, "Default files")),
      scans, lookup));
}
