// Connecting this machine: set up a new vault, or ask to join one and wait for approval. Shown in
// the Vault tab until the machine is active.
import { api, type State } from "./api";
import { busy, button, errorText, field, h, modal } from "./ui";

const URL_HINT = "The deployment's HTTP actions URL, such as https://quiet-otter-123.convex.site";

export function onboardingView(state: State, done: () => void): HTMLElement {
  switch (state.status) {
    case "pending":
      return pending(state, done);
    case "error":
      return h(
        "section",
        { class: "panel" },
        h("h2", {}, "Cannot check this machine"),
        h("p", {}, `This machine is set up for ${state.url}, but Envtrove could not read its state.`),
        state.error ? h("p", { class: "error" }, state.error) : null,
        h("p", { class: "hint" }, "If the system asked for the keychain, allow it and try again."),
        button("Try again", done),
      );
    case "key-changed":
      return h(
        "div",
        { class: "stack" },
        h(
          "section",
          { class: "panel" },
          h("h2", {}, "This vault's account key changed"),
          h("p", {}, "The vault sent a different account key than the one this machine knows, so nothing was read or written."),
          h("p", {}, "If you set the vault up again yourself, enter its new recovery phrase. If you did not, someone changed it on the deployment: enter the phrase you have, and it says whether this machine must be added again."),
          h("p", { class: "meta" }, `Vault: ${state.url}`),
          ...phraseFields("Check the phrase", done),
        ),
        joinForm(done, state.url, true),
      );
    case "unreachable":
      return h(
        "section",
        { class: "panel" },
        h("h2", {}, "Cannot reach the vault"),
        h("p", {}, `This machine is set up for ${state.url}, which did not answer.`),
        state.error ? h("p", { class: "error" }, state.error) : null,
        button("Try again", done),
        h("p", { class: "hint" }, "The Files tab works without the vault."),
        h(
          "details",
          {},
          h("summary", {}, "Connect to a different vault"),
          h("p", { class: "hint" }, "Only if this vault is gone for good. This machine's keys for it are replaced."),
          h("div", { class: "cards" }, joinForm(done, undefined, true), setupForm(done, true)),
        ),
      );
    case "no-keys":
    case "revoked":
    case "unknown": {
      const why =
        state.status === "revoked"
          ? "This machine was revoked from the vault."
          : state.status === "unknown"
            ? "The vault no longer knows this machine."
            : "This machine's keys are not in the keychain, so it cannot open the vault.";
      return h("div", { class: "stack" }, h("section", { class: "panel" }, h("h2", {}, "Connect again"), h("p", {}, why), h("p", { class: "meta" }, `Vault: ${state.url}`)), joinForm(done, state.url, true), setupForm(done, true));
    }
    default:
      return h(
        "div",
        { class: "stack" },
        h(
          "section",
          { class: "panel wide" },
          h("h2", {}, "Connect this machine"),
          h("p", {}, "Envtrove keeps your variables in a vault you host on Convex. Values are encrypted on your machines; the server only ever holds ciphertext."),
          h("p", { class: "hint" }, "First machine? Deploy the backend (see the README), then set up the vault here. Already have a vault? Ask to join it and approve this machine from one that is in."),
        ),
        h("div", { class: "cards" }, setupForm(done, false), joinForm(done, undefined, false)),
      );
  }
}

function setupForm(done: () => void, replace: boolean): HTMLElement {
  const url = h("input", { type: "url", placeholder: "https://...convex.site", autocomplete: "off", spellcheck: "false" });
  const token = h("input", { type: "password", autocomplete: "off", spellcheck: "false" });
  const name = h("input", { placeholder: "laptop", autocomplete: "off", spellcheck: "false" });
  const err = h("p", { class: "error", role: "alert" });
  const go = button("Create the vault", (b) => void busy(b, async () => {
    err.textContent = "";
    try {
      const r = await api.setup({ url: url.value.trim(), bootstrapToken: token.value, name: name.value.trim() || undefined, replace });
      token.value = "";
      showPhrase(r.phrase, done);
    } catch (e) {
      err.textContent = errorText(e);
    }
  }));
  return h(
    "section",
    { class: "card" },
    h("h3", {}, "Set up a new vault"),
    field("Vault URL", url, URL_HINT),
    field("Bootstrap token", token, "The ENVTROVE_BOOTSTRAP_TOKEN you set on the deployment. It works once."),
    field("Name for this machine", name, "Optional. Letters, digits, '-' and '_'."),
    go,
    err,
  );
}

function joinForm(done: () => void, presetUrl: string | undefined, replace: boolean): HTMLElement {
  const url = h("input", { type: "url", placeholder: "https://...convex.site", value: presetUrl, autocomplete: "off", spellcheck: "false" });
  const name = h("input", { placeholder: "laptop", autocomplete: "off", spellcheck: "false" });
  const err = h("p", { class: "error", role: "alert" });
  const go = button("Ask to join", (b) => void busy(b, async () => {
    err.textContent = "";
    try {
      await api.enroll({ url: url.value.trim(), name: name.value.trim() || undefined, replace });
      done();
    } catch (e) {
      err.textContent = errorText(e);
    }
  }));
  return h("section", { class: "card" }, h("h3", {}, "Join an existing vault"), field("Vault URL", url, URL_HINT), field("Name for this machine", name, "Optional."), go, err);
}

/** The recovery phrase, shown once. Nothing keeps it; closing the dialog drops it. */
function showPhrase(phrase: string, done: () => void) {
  const text = h("pre", { class: "phrase" }, phrase);
  const saved = h("input", { type: "checkbox" });
  let ok: HTMLButtonElement;
  let finished = false;
  const d = modal(
    "Save your recovery phrase",
    [
      h("p", {}, "This phrase is the only way back into the vault if you lose every machine. It is shown once and kept nowhere. Write it down or put it in your password manager."),
      text,
      h("label", { class: "inline" }, saved, "I saved it somewhere safe"),
    ],
    (close) => {
      ok = button("Done", () => {
        finished = true;
        close();
      });
      ok.disabled = true;
      return [ok];
    },
  );
  d.addEventListener("cancel", (e) => e.preventDefault());
  // A web view may close a dialog on a repeated Esc whatever the page says. Until the box is
  // ticked, put it straight back; once closed for good, drop the phrase and move on.
  d.addEventListener("close", () => {
    if (!finished && !saved.checked) {
      document.body.append(d);
      d.showModal();
      return;
    }
    text.textContent = "";
    done();
  });
  saved.addEventListener("change", () => (ok.disabled = !saved.checked));
}

function pending(state: State, done: () => void): HTMLElement {
  return h(
    "div",
    { class: "stack" },
    h(
      "section",
      { class: "panel" },
      h("h2", {}, "Waiting for approval"),
      h("p", {}, "Approve this machine from one that is already in the vault: Envtrove, Machines tab, or the command line:"),
      h("p", { class: "code" }, state.code ?? ""),
      h("pre", {}, `envtrove approve ${state.code ?? ""}`),
      h("p", { class: "hint" }, "Envtrove 0.2.0-rc.4 and older cannot approve it: update that machine first."),
      h("p", { class: "meta" }, `Vault: ${state.url}`),
      button("Check again", done),
    ),
    h(
      "section",
      { class: "panel" },
      h("h3", {}, "No other machine at hand?"),
      h("p", { class: "hint" }, "Approve this one with the vault's recovery phrase."),
      ...phraseFields("Approve with the phrase", done),
    ),
  );
}

/** The phrase, and what it does here. It also settles which account key is the vault's own. */
function phraseFields(action: string, done: () => void): HTMLElement[] {
  const phrase = h("textarea", { rows: 2, autocomplete: "off", spellcheck: "false", "aria-label": "Recovery phrase" });
  const err = h("p", { class: "error", role: "alert" });
  const go = button(action, (b) => void busy(b, async () => {
    err.textContent = "";
    try {
      await api.recover(phrase.value.trim());
      phrase.value = "";
      done();
    } catch (e) {
      err.textContent = errorText(e);
    }
  }), "small");
  return [phrase, go, err];
}
