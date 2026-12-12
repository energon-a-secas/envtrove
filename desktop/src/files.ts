// This machine's .env files: find them, search their variable names, and tidy them. Works with
// no vault at all; with one, find and tidy report the names-only index unless told not to.
import { api, type EngineInfo, type Scope, type State } from "./api";
import { ago, busy, button, confirmBox, field, fill, h, modal, table, toast, when } from "./ui";

interface Ctx {
  state: State;
  engine: EngineInfo | null;
  reloadEngine: () => Promise<EngineInfo | null>;
}

type Where = "roots" | "folder" | "home";

export function filesView(ctx: Ctx): HTMLElement {
  const active = ctx.state.status === "active";
  let where: Where = ctx.engine?.roots.length ? "roots" : "folder";
  let folder = "";
  const results = h("div", { class: "results", "aria-live": "polite" });
  const rootsBox = h("div", {});
  const folderLabel = h("span", { class: "meta" }, "none chosen");
  const offline = h("input", { type: "checkbox", checked: !active });
  if (!active) offline.disabled = true;

  const radio = (value: Where, label: string, extra?: Node) => {
    const r = h("input", { type: "radio", name: "where", value, checked: where === value });
    r.addEventListener("change", () => (where = value));
    return h("div", { class: "choice" }, h("label", { class: "inline" }, r, label), extra ?? null);
  };

  const chooseFolder = button("Choose...", (b) => void busy(b, async () => {
    const picked = await api.pickFolder("Look for .env files in which folder?");
    if (!picked) return;
    folder = picked;
    folderLabel.textContent = picked;
    where = "folder";
    const r = document.querySelector<HTMLInputElement>('input[name="where"][value="folder"]');
    if (r) r.checked = true;
  }), "small");

  function scope(): Scope | null {
    const base = { offline: offline.checked };
    if (where === "folder") {
      if (!folder) {
        toast("Choose a folder first.", "error");
        return null;
      }
      return { ...base, paths: [folder] };
    }
    if (where === "home") return { ...base, home: true };
    if (!ctx.engine?.roots.length) {
      toast("Add a root first, or pick a folder.", "error");
      return null;
    }
    return base;
  }

  function renderRoots() {
    const roots = ctx.engine?.roots ?? [];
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
        : h("p", { class: "hint" }, "Roots are the folders where your projects live, such as ~/code. The CLI uses the same list."),
      button("Add a root...", (b) => void busy(b, addRoot), "small"),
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
        await api.rootsAdd(name.value, picked);
        close();
        ctx.engine = await ctx.reloadEngine();
        renderRoots();
      })),
    ]);
  }

  const find = button("Find .env files", (b) => {
    const s = scope();
    if (s) void busy(b, () => fill(results, async () => {
      const r = await api.find(s);
      const head = h("p", { class: "meta" }, `${r.files.length} file(s) in ${r.starts.join(", ")}. ${r.reported ? "The names-only index was sent to the vault." : "Nothing was sent anywhere."}`);
      if (!r.files.length) return h("div", {}, head, h("p", { class: "empty" }, "No .env files found."));
      return h(
        "div",
        {},
        head,
        table(
          ["File", "Env", "Variables", "Git", "Modified"],
          r.files.map((f) => [
            h("code", {}, f.path),
            f.template ? h("span", { class: "meta" }, "template") : (f.env ?? ""),
            String(f.names.length),
            f.tracked ? h("span", { class: "error" }, "tracked") : f.repo && !f.ignored ? h("span", { class: "error" }, "not ignored") : f.repo ? "ignored" : h("span", { class: "meta" }, "no repo"),
            h("span", { title: when(f.mtime) }, ago(f.mtime)),
          ]),
        ),
      );
    }));
  });

  const tidyBtn = button("Tidy", (b) => {
    const s = scope();
    if (s) void busy(b, () => fill(results, async () => {
      const r = await api.tidy(s);
      const head = h("p", { class: "meta" }, `Checked ${r.files} file(s) in ${r.starts.join(", ")}.`);
      if (!r.findings.length) return h("div", {}, head, h("p", { class: "ok" }, "Nothing to tidy."));
      return h(
        "div",
        {},
        head,
        h(
          "ul",
          { class: "findings" },
          ...r.findings.map((f) => h("li", { class: `sev-${f.severity}` }, h("span", { class: "tag" }, f.severity === "error" ? "fix" : f.severity === "warn" ? "check" : "note"), " ", f.message)),
        ),
      );
    }));
  }, "small");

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
      if (r.source === "local" && r.indexedAt === null) return h("p", { class: "empty" }, "Nothing indexed on this machine yet. Run Find first.");
      const head = h("p", { class: "meta" }, r.source === "local" ? `From this machine's last find, ${ago(r.indexedAt ?? 0)}.` : "From every machine's last report.");
      if (!r.rows.length) return h("div", {}, head, h("p", { class: "empty" }, "No matches."));
      const all = r.source === "all-machines";
      return h("div", {}, head, table(all ? ["Machine", "Name", "File"] : ["Name", "File"], r.rows.map((x) => (all ? [x.machine ?? "", h("code", {}, x.name), x.file] : [h("code", {}, x.name), x.file]))));
    }));
  }, "small");
  pattern.addEventListener("keydown", (e) => {
    if (e.key === "Enter") search.click();
  });

  renderRoots();
  return h(
    "div",
    { class: "stack" },
    h(
      "section",
      { class: "panel wide" },
      h("h2", {}, "Look for .env files"),
      radio("roots", "In my roots", rootsBox),
      radio("folder", "In a folder ", h("span", {}, chooseFolder, " ", folderLabel)),
      radio("home", "In my home folder (slower)"),
      h("label", { class: "inline" }, offline, active ? "Keep this to myself: do not send the names-only index to the vault" : "Not connected to a vault, so nothing is sent anywhere"),
      h("div", { class: "row" }, find, tidyBtn),
      h("p", { class: "hint" }, "Only variable names are read into the app. Values stay in the files."),
    ),
    results,
    h(
      "section",
      { class: "panel wide" },
      h("h2", {}, "Search variable names"),
      h("div", { class: "row" }, pattern, search),
      h("label", { class: "inline" }, everywhere, "Search every machine's last report (needs the vault)"),
      hits,
    ),
  );
}
