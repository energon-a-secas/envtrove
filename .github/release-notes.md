## New in this release

- Update every machine before you add a new one. The approval code is now 16 characters and covers both of a machine's keys; versions up to 0.2.0-rc.4 show 8 and cannot approve, or be approved by, this one.
- Envtrove now verifies signed update packages. This preview has no Windows publisher signature or Apple notarization.
- Manage projects offline with a passphrase-protected local library at `~/envtrove/.envs` or in a folder you choose.
- Scan custom paths, hide example and default files, and import selected names into your local library or a connected vault.
- Share settings within a category and environment, override them per project, and search across profiles. Compare reused values without exposing them.
- Preview changes before writing a Git-ignored file. Envtrove remembers destinations and flags changes since your last sync.

[Follow the desktop walkthrough](https://energon-a-secas.github.io/envtrove/#walkthrough). Back up your library and keep its passphrase separately. It cannot be recovered.

## Which file do I need?

- **Windows:** [`Envtrove-windows-x64-setup.exe`](https://github.com/energon-a-secas/envtrove/releases/latest/download/Envtrove-windows-x64-setup.exe). Double-click it; it installs for your user, no admin needed.
- **Mac:** [`Envtrove-macos-universal.dmg`](https://github.com/energon-a-secas/envtrove/releases/latest/download/Envtrove-macos-universal.dmg). Open it and drag Envtrove to Applications. Works on Apple Silicon and Intel, macOS 11 or later.

That is all most people need. The other files:

| File | What it is |
|---|---|
| `Envtrove-windows-x64.msi` | The same Windows app as an MSI package, for IT-managed installs |
| `updater-*`, `*.sig`, `latest.json` | Used by the in-app updater; no need to download them |

Want the command line instead? The `envtrove` CLI installs with npm (Node 20 or newer): see the [README](https://github.com/energon-a-secas/envtrove#install).

## What it does

- Sets up a new vault, or enrolls this machine into yours: it shows an approval code to approve from a machine that is already enrolled.
- Browses projects, environments and variable names. A value appears only when you press Reveal or Copy, and Copy clears the clipboard after 45 seconds if it still holds the value.
- Sets a variable, and writes a `.env` into a folder you choose: readable only by you, refused when git tracks the file, and it asks first when git does not ignore it.
- Finds, searches and tidies the `.env` files on this machine.
- Lists your machines, approves new ones and revokes old ones.
- Shows a variable's history as fingerprints and restores an earlier version.
- Deletes a project with its values and history, after you type its name.

Values are encrypted on your machine; the vault only ever stores ciphertext. The app talks only to the vault URL you configure and, to check for updates, to GitHub. No telemetry.

## Before you install

Code signing policy: https://github.com/energon-a-secas/envtrove/blob/main/CODE_SIGNING_POLICY.md. Until signing is set up, the installers are unsigned (the release log says so):

- **Windows:** SmartScreen warns on the first run: choose "More info", then "Run anyway". A signed installer shows "SignPath Foundation" as the publisher (right-click > Properties > Digital Signatures).
- **Mac:** an unnotarized build is blocked the first time. On macOS 14 and earlier, right-click the app > Open. On macOS 15 and later, try to open it once, choose Done, then System Settings > Privacy & Security > Open Anyway.

**Keychain prompt.** Device keys live in the OS keychain (macOS Keychain, Windows Credential Manager) under the same entries the CLI uses, so a machine enrolled with the CLI is already enrolled in the app, and the other way round. On a Mac, the first time the app reads keys the CLI saved (or the CLI reads keys the app saved), macOS asks for permission: "Always Allow" stops it asking again. An unsigned build can ask again after an update.

**Updates.** Install this release candidate manually. The updater only offers newer stable versions. Earlier previews need a manual install to trust the new key.

**Logs.** Operation names and timings, never values: `~/Library/Logs/io.github.energon-a-secas.envtrove/` on macOS, `%LOCALAPPDATA%\io.github.energon-a-secas.envtrove\logs\` on Windows. Crash notes go next to them. Please attach them to bug reports.

Signing setup for maintainers: https://github.com/energon-a-secas/envtrove/blob/main/docs/SIGNING.md.
