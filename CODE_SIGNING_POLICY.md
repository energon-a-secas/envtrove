# Code signing policy

Envtrove signs update packages with its own Tauri key starting with v0.2.0-rc.4.
The release workflow checks the signatures and signed version of the Windows EXE, Windows
MSI and universal macOS update archive before publication. The macOS DMG has no updater
signature. The Mac app is ad-hoc signed and awaits Developer ID signing and notarization.

Windows installers currently have no Authenticode publisher signature. The planned
[SignPath Foundation](https://signpath.org) process below requires project approval.

## Planned Windows signing scope

Only Windows programs built from this repository, by the release workflow
[`.github/workflows/release.yml`](.github/workflows/release.yml), on GitHub-hosted runners, from
a version tag:

| File | What it is |
|---|---|
| `Envtrove_<version>_x64-setup.exe`, published as `Envtrove-windows-x64-setup.exe` | The Windows installer (NSIS, per-user) |
| `Envtrove_<version>_x64_en-US.msi`, published as `Envtrove-windows-x64.msi` | The Windows installer (MSI, for IT-managed installs) |
| `envtrove-app.exe`, inside both installers | The desktop app |

Not signed, inside both installers:

- `envtrove-bridge.exe`, the app's sidecar: the Node.js runtime (OpenJS Foundation software) with
  envtrove's bundled JavaScript added to it. It is not built from this repository's source alone,
  so it is not signed for Envtrove.
- The NSIS uninstaller and NSIS's own plugin files, which the installer tooling generates.

What may be signed, and with which product name and version, is fixed by the artifact
configurations in [`.signpath/artifact-configurations/`](.signpath/artifact-configurations/).
The `envtrove` command-line tool is JavaScript run by your own Node.js and is not signed.

See the [maintainer guide](docs/SIGNING.md) for signing requirements and verification steps.

## Team roles

Envtrove lives in the [energon-a-secas](https://github.com/energon-a-secas) organization on
GitHub and is maintained by one person today, who holds every role:

| Role | Who | What it means |
|---|---|---|
| Authors (committers) | [Luciano Adonis V. (@LucianoAdonis)](https://github.com/LucianoAdonis) | Trusted to change the source code without further review. |
| Reviewers | [Luciano Adonis V. (@LucianoAdonis)](https://github.com/LucianoAdonis) | Reviews every change proposed by someone who is not a committer, such as a pull request, before it is merged. |
| Approvers | [Luciano Adonis V. (@LucianoAdonis)](https://github.com/LucianoAdonis) | Approves each signing request in SignPath by hand. Nothing is signed without that approval. |

Everyone in these roles uses multi-factor authentication for GitHub and for SignPath. Only the
people named here can push to the repository; anyone else contributes through pull requests,
which a reviewer reads before merging. If more people join a role, this page will name them.

## Privacy policy

This program will not transfer any information to other networked systems unless specifically
requested by the user or the person installing or operating it. It connects to two places:

- **The vault URL you configure**, your own deployment. Values are encrypted on your machine
  before they leave it, and the vault stores only ciphertext. What the vault does see (such as
  variable names and file paths) is listed in the README's
  [security model](README.md#security-model).
- **GitHub, for updates.** At start-up and every 6 hours the app reads `latest.json`, a public
  file, from this repository's latest release. It is on by default; turn it off in the app's
  Settings. The request sends nothing about you or your machine beyond what any web request
  carries.

Installing on Windows can add one more: when the Microsoft Edge WebView2 runtime the app draws
its window with is missing (Windows 11 includes it), the Windows installer downloads it from
Microsoft.

There is no telemetry, no analytics and no account with envtrove's maintainers. Logs stay on your
machine and hold operation names and timings, never values: on macOS in
`~/Library/Logs/io.github.energon-a-secas.envtrove/`, on Windows in
`%LOCALAPPDATA%\io.github.energon-a-secas.envtrove\logs\`.

## Reporting a problem

If you believe a file signed for Envtrove is malicious, was not built from this repository, or
breaks this policy, report it as described in [SECURITY.md](SECURITY.md), or to SignPath
Foundation directly through [signpath.org](https://signpath.org).
