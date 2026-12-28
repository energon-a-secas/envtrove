// Machines in the vault: approve a new one by its code, revoke one, and see each machine's gaps
// from its last report.
import { api } from "./api";
import { ago, busy, button, confirmBox, errorText, fill, h, table, toast, when } from "./ui";

export function machinesView(): HTMLElement {
  const list = h("div", {});
  const gaps = h("div", {});
  const code = h("input", { size: "24", placeholder: "3F9A-12BC-77D0-4E1B", autocomplete: "off", spellcheck: "false", "aria-label": "Approval code" });
  const msg = h("p", { role: "status" });

  const approveCode = async (c: string) => {
    const d = await api.approve(c.trim());
    toast(`Approved ${d.name}.`);
    code.value = "";
    await load();
  };

  const approveBtn = button("Approve", (b) => {
    if (!code.value.trim()) return;
    msg.textContent = "";
    void busy(b, async () => {
      try {
        await approveCode(code.value);
      } catch (e) {
        msg.className = "error";
        msg.textContent = errorText(e);
      }
    });
  });
  code.addEventListener("keydown", (e) => {
    if (e.key === "Enter") approveBtn.click();
  });

  async function load() {
    await Promise.all([
      fill(list, async () => {
        const devices = await api.devices();
        return table(
          ["Machine", "Code", "Kind", "Status", "Added", "Last seen", ""],
          devices.map((d) => [
            h("span", {}, d.name, d.current ? h("span", { class: "meta" }, " (this one)") : null),
            h("code", {}, d.code),
            d.reads ? h("span", { title: "A CI token reads this and nothing else" }, `ci · ${d.reads}`) : d.kind,
            h("span", { class: d.status === "active" ? "ok" : d.status === "revoked" ? "error" : "meta" }, d.status),
            h("span", { title: when(d.createdAt) }, ago(d.createdAt)),
            d.lastSeenAt ? h("span", { title: when(d.lastSeenAt) }, ago(d.lastSeenAt)) : "never",
            h(
              "span",
              { class: "actions" },
              // No one-click approve: the code typed above, read off the new machine, is the check
              // that ties an approval to the machine in front of you, as in the CLI and dashboard.
              d.status === "pending" ? h("span", { class: "meta" }, "type its code above") : null,
              d.status !== "revoked" && !d.current
                ? button("Revoke", (b) => void busy(b, async () => {
                    const text = d.reads
                      ? `CI jobs that use this token stop working. If it leaked, rotate the values of ${d.reads}.`
                      : d.status === "pending"
                        ? `${d.name} is still waiting for approval and never had the vault's key.`
                        : `${d.name} can no longer read or change the vault. Values it already pulled stay on that machine; rotate the important ones.`;
                    if (!(await confirmBox(`Revoke ${d.name}?`, text, "Revoke", true))) return;
                    try {
                      await api.revoke(d.id);
                      toast(`Revoked ${d.name}.`);
                    } finally {
                      await load(); // also when it was revoked elsewhere, so the row says so
                    }
                  }), "small danger", { "aria-label": `Revoke ${d.name}` })
                : null,
            ),
          ]),
        );
      }),
      fill(gaps, async () => {
        const rows = await api.machines();
        if (!rows.length) return h("p", { class: "empty" }, "No machine has reported yet. Find on one sends its names-only index.");
        return h(
          "div",
          { class: "cards" },
          ...rows.map((m) =>
            h(
              "section",
              { class: "card" },
              h("h3", {}, m.device),
              h("p", { class: "meta" }, `reported ${ago(m.reportedAt)} · ${m.repos} repos · ${m.envFiles} env files`),
              m.gaps.length ? h("ul", { class: "gaps" }, ...m.gaps.map((g) => h("li", {}, g))) : h("p", { class: "ok" }, "No gaps."),
            ),
          ),
        );
      }),
    ]);
  }

  void load();
  return h(
    "div",
    { class: "stack" },
    h(
      "section",
      { class: "panel wide" },
      h("h2", {}, "Approve a machine"),
      h("p", { class: "hint" }, "A machine that asked to join shows a code on its own screen. Type that code here, read off that machine, not copied from the list below: approval hands it the key to every value."),
      h("div", { class: "row" }, code, approveBtn),
      msg,
    ),
    h("h2", {}, "Machines"),
    list,
    h("h2", {}, "Gaps"),
    gaps,
  );
}
