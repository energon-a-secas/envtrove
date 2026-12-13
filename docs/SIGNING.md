# Signing Envtrove's desktop releases

Updater signing is enabled starting with v0.2.0-rc.4. The
[release workflow](../.github/workflows/release.yml) verifies the uploaded Windows EXE and
MSI and the universal macOS update archive against the embedded key and signed app version
before publishing. The DMG is distributed separately. Apple Developer ID, notarization and
Windows Authenticode remain pending.

## What each signature does

| Signature | What it does | Without it |
|---|---|---|
| Updater (`.sig` files, Tauri's minisign key) | Installed copies check it before installing an update, so only builds signed with this project's key can replace the app | No `.sig` files and no `latest.json`, so installed copies never see the release. A copy built while `plugins.updater.pubkey` was empty can never update itself: its users install a later version by hand, once |
| Apple Developer ID and notarization | macOS opens the app without a warning and names who signed it | The app is ad-hoc signed and not notarized, and Gatekeeper blocks the first open: right-click > Open (macOS 14 and earlier), System Settings > Privacy & Security > Open Anyway (macOS 15 and later) |
| Windows Authenticode, through SignPath Foundation | Windows shows "SignPath Foundation" as the publisher of the installers and the app | SmartScreen shows "Windows protected your PC" on first run: More info > Run anyway |

The three are independent: Windows can be signed while macOS is not, and the other way round. A
run log warning about one of them means that release ships as in the "Without it" column.

The publisher Windows shows is **SignPath Foundation**, not envtrove's maintainers. The Foundation
signs open-source projects for free with its own certificate, after checking that each file was
built by this repository's workflow; projects cannot get a certificate in their own name
([terms](https://signpath.org/terms)). The public side is
[CODE_SIGNING_POLICY.md](../CODE_SIGNING_POLICY.md).

## The sidecar is a special case

The app runs envtrove's engine as a sidecar, `envtrove-bridge`: the Node.js runtime (OpenJS
Foundation software) with envtrove's bundled JavaScript added to it as a single-executable app.
Adding the JavaScript invalidates the signature the Node.js runtime ships with.

- **macOS:** Tauri signs the sidecar with the same Developer ID as the app, under the hardened
  runtime, with the entitlements in
  [`desktop/src-tauri/Entitlements.plist`](../desktop/src-tauri/Entitlements.plist):
  `com.apple.security.cs.allow-jit` and `com.apple.security.cs.allow-unsigned-executable-memory`,
  which V8 needs to compile JavaScript at run time. Notarization covers it along with the app.
- **Windows:** the sidecar stays **unsigned** inside the signed installers. SignPath Foundation
  signs only binaries built from the project's own source, and most of this one is Node's. Its
  terms allow unsigned binaries of upstream open-source projects inside a signed package.
  **Confirm with SignPath when applying** that this covers a Node single-executable app carrying
  envtrove's JavaScript, and ask whether they would rather sign it. If they would, it needs its
  own entry in `binaries.xml`, because its version resource names Node.js, not Envtrove. Windows 11
  with Smart App Control turned on can block unsigned programs, which is one more reason to ask.

## How a Windows release is signed

SignPath signs files after the build, and it cannot sign inside an NSIS installer. So with
SignPath on, the Windows job:

1. Builds the app without bundling (`npm run tauri -- build --no-bundle` in `desktop/`), which
   also builds the sidecar.
2. Sends `envtrove-app.exe` to SignPath: **signing request 1**, configuration
   [`binaries.xml`](../.signpath/artifact-configurations/binaries.xml).
3. Checks the signature (`desktop/scripts/assert-authenticode.ps1`) and packs the signed exe into both
   installers with `tauri bundle --bundles nsis,msi --no-binary-patching --no-sign`. Without
   `--no-binary-patching`, Tauri would write into the exe and break its signature.
4. Sends both installers to SignPath: **signing request 2**, configuration
   [`installers.xml`](../.signpath/artifact-configurations/installers.xml).
5. Checks those signatures, computes the updater `.sig` files on the signed bytes and uploads
   everything to the draft release. The `publish` job renames the files to their plain names,
   writes `latest.json` and publishes the release.

Each request waits for a person to approve it in SignPath: **two approvals per release**, up to
an hour each (`SIGNPATH_WAIT_SECONDS`). A failed or timed-out request fails the job, so the
release stays a draft and nothing unsigned goes out by accident. SignPath may refuse to sign a
re-run: if a run fails after request 1, delete the draft and push a new tag instead of pressing
Re-run. For a final release the new tag means a new version (bump all four version fields),
because the tag must equal the version and the release tags ruleset (owner checklist, section 3)
keeps the old tag. A prerelease tag can just count up (`v0.2.0-rc.2`).

## Owner checklist

### The secrets and variables

| Name | Kind | Where | For |
|---|---|---|---|
| `TAURI_SIGNING_PRIVATE_KEY` | secret | `release` environment | Updater signatures (section 1) |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | secret | `release` environment | Updater signatures |
| `APPLE_CERTIFICATE` | secret | `release` environment | Developer ID certificate, base64 `.p12` (section 2) |
| `APPLE_CERTIFICATE_PASSWORD` | secret | `release` environment | The `.p12` export password |
| `APPLE_SIGNING_IDENTITY` | secret | `release` environment | Optional: `Developer ID Application: <Name> (<TEAMID>)`; Tauri can infer it |
| `APPLE_API_ISSUER`, `APPLE_API_KEY`, `APPLE_API_PRIVATE_KEY` | secrets | `release` environment | Notarization with an App Store Connect API key (recommended) |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | secrets | `release` environment | Notarization with an Apple ID instead |
| `SIGNPATH_API_TOKEN` | secret | `release` environment | SignPath CI user's token (section 3) |
| `SIGNPATH_ORGANIZATION_ID` | variable | repository | SignPath organization |
| `SIGNPATH_PROJECT_SLUG` | variable | repository | SignPath project, for example `envtrove` |
| `SIGNPATH_SIGNING_POLICY_SLUG` | variable | repository | For example `release-signing` |
| `WINDOWS_SIGNING` | variable | repository | Optional: `auto` (default: SignPath when its four settings exist, otherwise unsigned), `signpath` (fail when a setting is missing), `none` |
| `SIGNPATH_WAIT_SECONDS` | variable | repository | Optional: how long each approval may take, default `3600` |

`gh secret set NAME --env release --repo energon-a-secas/envtrove` without `--body` asks for the value (or
reads it from a file redirected into it), so the value stays out of your shell history.

### 1. Updater key recovery

Keep separate offline backups of the encrypted private key and its password. Preserve the
public key in `desktop/src-tauri/tauri.conf.json`. A replacement key cannot authenticate an
update to existing installations. Never generate a fresh key to retry a failed build.

To restore the original secrets from a trusted backup, use the tag-restricted
`release` environment. Enter the password at the prompt.

```bash
gh secret set TAURI_SIGNING_PRIVATE_KEY --env release --repo energon-a-secas/envtrove < ~/.tauri/envtrove-updater.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env release --repo energon-a-secas/envtrove
```

With the public key embedded, missing signatures stop publication even on prerelease tags.
The updater only offers newer stable versions. Install rc.4 or later
manually if you are using rc.3 or earlier.

### 2. macOS: Developer ID and notarization

Needs a paid Apple Developer Program membership. The repository belongs to the energon-a-secas
organization, but the certificate belongs to an Apple account, and macOS shows that account's
name as the developer. Choose whose: a person's membership, or a company's (which needs a D-U-N-S
number). Only that account's **Account Holder** can create a Developer ID certificate.

1. On a Mac: Keychain Access > Certificate Assistant > Request a Certificate From a Certificate
   Authority, with your email, "Saved to disk". The private key stays in your login keychain.
2. Open [developer.apple.com > Certificates](https://developer.apple.com/account/resources/certificates/list),
   then + > **Developer ID Application** > upload the request > download the `.cer` and
   double-click it.
3. `security find-identity -v -p codesigning` lists
   `Developer ID Application: <Name> (<TEAMID>)`. That whole string is the signing identity.
4. Keychain Access > login > My Certificates > expand the certificate > right-click the key >
   Export, as `.p12` with a strong password. Then
   `openssl base64 -A -in Envtrove.p12 -out Envtrove.p12.base64`.
5. Notarization credentials, one of:
   - **App Store Connect API key (recommended):**
     in [App Store Connect > Users and Access > Integrations > Team Keys](https://appstoreconnect.apple.com/access/integrations/api),
     press + and pick the Developer role. Note the **Issuer ID** (above the table) and the **Key ID**, and
     download `AuthKey_<KeyID>.p8` (Apple offers the download only once).
   - **Apple ID:** an app-specific password from [account.apple.com](https://account.apple.com)
     (Sign-In and Security > App-Specific Passwords), plus the **Team ID** (Membership details).

```bash
repo=energon-a-secas/envtrove
gh secret set APPLE_CERTIFICATE --env release --repo $repo < Envtrove.p12.base64
gh secret set APPLE_CERTIFICATE_PASSWORD --env release --repo $repo     # the .p12 export password
gh secret set APPLE_SIGNING_IDENTITY --env release --repo $repo         # optional: Developer ID Application: <Name> (<TEAMID>)
# notarization with the API key:
gh secret set APPLE_API_ISSUER --env release --repo $repo               # issuer id
gh secret set APPLE_API_KEY --env release --repo $repo                  # key id
gh secret set APPLE_API_PRIVATE_KEY --env release --repo $repo < AuthKey_<KeyID>.p8
# or with an Apple ID instead:
gh secret set APPLE_ID --env release --repo $repo
gh secret set APPLE_PASSWORD --env release --repo $repo                 # the app-specific password
gh secret set APPLE_TEAM_ID --env release --repo $repo
```

Then delete the local `.p12` and `.base64` files, and keep the `.p8` offline (Apple will not give
it again). In CI, Tauri imports the certificate into a temporary keychain, signs the app and the
sidecar with the hardened runtime, notarizes with `notarytool` and staples the ticket. With a
certificate but no notarization credentials the app is signed but not notarized, Gatekeeper
still warns, and the run log says so.

After configuring both signing and notarization, set the repository variable
`APPLE_REQUIRED_TEAM_ID` to the expected Apple team ID. The Mac job will then block
publication unless the app inside both the DMG and the update archive passes Gatekeeper
and has a stapled ticket. It also checks the signing team, hardened runtime and both CPU
architectures on the main executable and the bundled bridge.

### 3. Windows: SignPath Foundation

#### Before applying

- [ ] **License:** MIT, no proprietary parts and no commercial dual license. True today; keep it.
- [ ] **A release already out**, in the form to be signed, with notes that say what the app does.
  Publish the first desktop release unsigned (leave `WINDOWS_SIGNING` unset);
  [`.github/release-notes.md`](../.github/release-notes.md) describes the app.
- [ ] **Code signing policy on the home page:** merge
  [CODE_SIGNING_POLICY.md](../CODE_SIGNING_POLICY.md) to `main` and link it as "Code signing
  policy" from the README. The release notes link it already.
- [ ] **MFA for every maintainer**, on GitHub and, once it exists, on SignPath. For the
  organization: <https://github.com/organizations/energon-a-secas/settings/security>, "Require
  two-factor authentication".
- [ ] **No self-hosted runners:**
  <https://github.com/energon-a-secas/envtrove/settings/actions/runners> and
  <https://github.com/organizations/energon-a-secas/settings/actions/runners> list none. The
  release workflow uses GitHub-hosted runners only.
- [ ] **Matching versions:** `desktop/src-tauri/tauri.conf.json`, `desktop/src-tauri/Cargo.toml`,
  `desktop/package.json` and the root `package.json` carry the same version, and a final
  release's tag is that version (`v0.2.0` for 0.2.0). `desktop/scripts/check-versions.mjs` checks
  both at the start of every run. The artifact configurations accept only files whose product
  name is `Envtrove` and whose version is that one.
- [ ] **Rulesets for `main` and the release tags** (no force-push, no deleting; tags also cannot
  move). The workflow, its scripts and `.signpath/` decide what gets signed, so their history has
  to stay intact:

  ```bash
  repo=energon-a-secas/envtrove
  echo '{"name":"main","target":"branch","enforcement":"active","conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},"rules":[{"type":"deletion"},{"type":"non_fast_forward"}]}' |
    gh api -X POST "repos/$repo/rulesets" --input -
  echo '{"name":"release tags","target":"tag","enforcement":"active","conditions":{"ref_name":{"include":["refs/tags/v*"],"exclude":[]}},"rules":[{"type":"deletion"},{"type":"non_fast_forward"},{"type":"update"}]}' |
    gh api -X POST "repos/$repo/rulesets" --input -
  ```

  Stricter, and checkable by SignPath's optional ruleset policy: also require a pull request for
  every change to `main`. Check the result at <https://github.com/energon-a-secas/envtrove/settings/rules>.
- [ ] **Environment `release`, limited to `v*` tags**, so only release runs can read the signing
  token:

  ```bash
  repo=energon-a-secas/envtrove
  echo '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}' |
    gh api -X PUT "repos/$repo/environments/release" --input -
  gh api -X POST "repos/$repo/environments/release/deployment-branch-policies" -f name='v*' -f type=tag
  ```

  Check it at <https://github.com/energon-a-secas/envtrove/settings/environments>. Also pick the
  strictest approval option for workflows from fork pull requests at
  <https://github.com/energon-a-secas/envtrove/settings/actions>.
- [ ] **Optional, may come up:** the update check talks to GitHub, a system the user did not
  name. The terms ask software that collects user data and sends it to such a system to
  describe it in a privacy policy, show that policy during installation, and offer an install
  option to turn it off. The update check reads a public file and sends no user data, so this
  likely does not apply, and the code signing policy describes it anyway. The app has a switch
  in Settings; if SignPath asks for an install-time option, add a first-run question.

#### Apply

- [ ] Fill in <https://signpath.org/apply>. Have ready:
  - Project: **Envtrove**, <https://github.com/energon-a-secas/envtrove>, license **MIT**.
  - What it does: "A desktop app and CLI that find, organize and sync .env files across your
    machines, through an end-to-end encrypted vault you host yourself."
  - Download page: <https://github.com/energon-a-secas/envtrove/releases>.
  - Code signing policy: <https://github.com/energon-a-secas/envtrove/blob/main/CODE_SIGNING_POLICY.md>.
  - Build system: GitHub Actions on GitHub-hosted runners, `.github/workflows/release.yml`.
  - What is signed: the Windows NSIS and MSI installers and `envtrove-app.exe` inside them.
  - What is not: the sidecar `envtrove-bridge.exe`, the Node.js runtime with envtrove's
    JavaScript. Ask whether shipping it unsigned is acceptable or whether they would sign it (see
    "The sidecar is a special case").
  - Team: `LucianoAdonis` as author, reviewer and approver.
- [ ] Wait for the answer; SignPath may ask for changes or decline at its discretion.

#### Set up the SignPath project (after acceptance)

SignPath creates an organization and a project in <https://app.signpath.io>. In it:

- [ ] Note the **organization ID** (organization settings) and the **project slug** (project page).
- [ ] Note the **signing policy slug** that signs with SignPath Foundation's release certificate
  (usually `release-signing`, next to a `test-signing` one) and make sure you are its approver.
- [ ] **Trusted build system:** link the project to GitHub.com. If SignPath offers its GitHub App,
  install it on `energon-a-secas/envtrove` only.
- [ ] **Two artifact configurations** with exactly these slugs, each pasted from the repository:
  `binaries` from [`.signpath/artifact-configurations/binaries.xml`](../.signpath/artifact-configurations/binaries.xml)
  and `installers` from [`.signpath/artifact-configurations/installers.xml`](../.signpath/artifact-configurations/installers.xml).
  The repository copies are the reviewed source: paste again after changing one.
- [ ] **A CI user** with the **submitter** role on the signing policy and nothing more, and its
  API token. Keep the token only in GitHub (next step).

#### Store the settings in GitHub

The token is a secret and lives in the `release` environment; the IDs and slugs are variables:

```bash
repo=energon-a-secas/envtrove
gh secret set SIGNPATH_API_TOKEN --repo $repo --env release   # paste the token when asked
gh variable set SIGNPATH_ORGANIZATION_ID --repo $repo --body "<organization id>"
gh variable set SIGNPATH_PROJECT_SLUG --repo $repo --body "envtrove"
gh variable set SIGNPATH_SIGNING_POLICY_SLUG --repo $repo --body "release-signing"
gh variable set WINDOWS_SIGNING --repo $repo --body "signpath"   # optional: fail instead of shipping unsigned
gh variable set SIGNPATH_WAIT_SECONDS --repo $repo --body "3600" # optional
gh secret list --repo $repo --env release && gh variable list --repo $repo
```

### 4. Cut a test prerelease

A tag with a hyphen becomes a prerelease. The in-app updater never offers one, and the
`releases/latest/download/` links keep pointing at the last final release, so this is safe on
`main`:

```bash
git switch main && git pull
git tag v0.2.0-rc.1     # files are named after tauri.conf.json's version (0.2.0), not the tag
git push origin v0.2.0-rc.1
gh run watch --repo energon-a-secas/envtrove \
  "$(gh run list --repo energon-a-secas/envtrove --workflow release.yml --limit 1 --json databaseId --jq '.[0].databaseId')"
```

With SignPath on, approve round 1 ("binaries") in SignPath when the Windows job reaches it (you
get an email, and the run summary links the request), then round 2 ("installers"). When the run
is green, check the files as below. Delete the test prerelease afterwards if you like:
`gh release delete v0.2.0-rc.1 --repo energon-a-secas/envtrove`. The tag stays, because the
release tags ruleset from section 3 forbids deleting it; the next test needs a new tag
(`v0.2.0-rc.2`).

### 5. Verify a signed build

From a trusted checkout for the release, verify the three update packages with Node.js
and GitHub CLI. This uses the public key compiled into that checkout and checks the
signed version against the app version. No private key is needed.

```bash
tag=v0.2.0-rc.4
repo=energon-a-secas/envtrove
dir=$(mktemp -d)
gh release download "$tag" --repo "$repo" --dir "$dir" --pattern '*.sig' \
  --pattern '*.exe' --pattern '*.msi' --pattern '*.app.tar.gz' --pattern latest.json
node desktop/scripts/updater-manifest.mjs --dir "$dir" --artifacts "$dir" \
  --pubkey desktop/src-tauri/tauri.conf.json --version "$(node desktop/scripts/check-versions.mjs)" \
  --tag "$tag" --repo "$repo" --out "$dir/verified.json"
```

Compare the version, platform URLs and signatures in `verified.json` with `latest.json`.
The locally generated timestamp and notes can differ.

#### Additional checks once publisher signing is active

macOS: download the DMG from the release page with a browser, drag Envtrove to Applications and
open it. There must be no "cannot be opened" or "unidentified developer" dialog. (A build made on
your own Mac is not quarantined, so it never shows what users see.) Then:

```bash
gh release download v0.2.0-rc.1 --repo energon-a-secas/envtrove --pattern 'Envtrove-macos-universal.dmg' --dir sign-test
app=/Applications/Envtrove.app
codesign --verify --deep --strict --verbose=2 "$app"                             # valid on disk, satisfies its Designated Requirement
codesign -dv --verbose=4 "$app" 2>&1 | grep -E 'Authority|TeamIdentifier|flags'  # Developer ID Application, flags=0x10000(runtime)
codesign -d --entitlements - "$app/Contents/MacOS/envtrove-bridge"               # allow-jit, allow-unsigned-executable-memory
spctl --assess --type execute --verbose=4 "$app"                                 # accepted, source=Notarized Developer ID
xcrun stapler validate "$app"                                                    # The validate action worked!
spctl --assess --type open --context context:primary-signature --verbose=4 sign-test/Envtrove-macos-universal.dmg
lipo -info "$app"/Contents/MacOS/*                                               # x86_64 arm64, for the app and the sidecar
```

Windows, in PowerShell:

```powershell
gh release download v0.2.0-rc.1 --repo energon-a-secas/envtrove --pattern '*.exe' --pattern '*.msi' --pattern '*.sig' --pattern latest.json --dir sign-test
Get-ChildItem sign-test\*.exe, sign-test\*.msi | ForEach-Object { Get-AuthenticodeSignature $_ } |
  Format-Table Path, Status, @{n='Signer';e={$_.SignerCertificate.Subject}}
```

Every `Status` must be `Valid` and the signer `SignPath Foundation`. Install the NSIS one
(per-user, by default under `%LOCALAPPDATA%\Envtrove`) and run the same check on
`Get-ChildItem "$env:LOCALAPPDATA\Envtrove\*.exe"`: the app is `Valid`, while `envtrove-bridge.exe`
and the NSIS uninstaller are not validly signed, which is expected (see "The sidecar is a
special case" and [CODE_SIGNING_POLICY.md](../CODE_SIGNING_POLICY.md)).

`latest.json` must list `windows-x86_64`, `darwin-aarch64` and `darwin-x86_64`. For a final
release: `curl -sL https://github.com/energon-a-secas/envtrove/releases/latest/download/latest.json`.

### 6. After the first publisher-signed release

- [ ] Update the Windows publisher status from [CODE_SIGNING_POLICY.md](../CODE_SIGNING_POLICY.md).
- [ ] In [`.github/release-notes.md`](../.github/release-notes.md), "Before you install": drop the
  unsigned wording for each platform that is now signed.
- [ ] Update the status line at the top of this page.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Run log: "Windows code signing is not configured" | `SIGNPATH_API_TOKEN` (in the `release` environment), `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG` or `SIGNPATH_SIGNING_POLICY_SLUG` is missing or misspelled. |
| A signing step times out | Nobody approved within `SIGNPATH_WAIT_SECONDS`. Delete the draft release and push a new tag (see "How a Windows release is signed"). |
| SignPath: origin verification failed | The run is a re-run, a job ran on a self-hosted runner, the CI user may not submit to that policy, or the project is not linked to GitHub.com. |
| The run stops at "Versions agree with each other and with the tag" | The four version fields differ, or a final release's tag is not `v` plus that version. |
| SignPath: the artifact does not match the configuration | SignPath's copy differs from `.signpath/`, or the build produced other file names. |
| The build stops: the private key is set but `plugins.updater.pubkey` is empty | Paste the public key into `desktop/src-tauri/tauri.conf.json`, commit, delete the draft release and push a new tag (a final release needs a new version, see "How a Windows release is signed"). |
| The `publish` job says the signatures were made with a key the app does not trust | `TAURI_SIGNING_PRIVATE_KEY` is not the key for the public key in `plugins.updater.pubkey`. |
| Installed copies do not see a release | No updater key (so no `.sig` and no `latest.json`), the release is a prerelease, update checks are off in Settings, or the copy was built with an empty public key. |

## References

- [SignPath Foundation terms](https://signpath.org/terms) and [apply](https://signpath.org/apply)
- [SignPath: GitHub trusted build system](https://docs.signpath.io/trusted-build-systems/github) and [artifact configuration syntax](https://docs.signpath.io/artifact-configuration/syntax)
- [Tauri: updater](https://v2.tauri.app/plugin/updater/), [macOS code signing](https://v2.tauri.app/distribute/sign/macos/), [CLI reference](https://v2.tauri.app/reference/cli/)
- [Apple: Developer ID](https://developer.apple.com/developer-id/) and [notarizing macOS software](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
- [Node.js: single executable applications](https://nodejs.org/api/single-executable-applications.html)
- [GitHub: rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets) and [deployment branch policies](https://docs.github.com/en/rest/deployments/branch-policies)
