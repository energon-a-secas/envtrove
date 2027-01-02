# envtrove

[Desktop walkthrough](https://envtrove.neorgon.org/#walkthrough) ·
[Download for macOS or Windows](https://github.com/energon-a-secas/envtrove/releases/tag/v0.2.0-rc.4) ·
[Vault dashboard](https://energon-a-secas.github.io/envtrove/dashboard/)

Find, organize and sync every `.env` file you own, across all your machines, without trusting a
server with the values.

- **Find and search.** `envtrove find` indexes every `.env`-style file under your project folders
  (or your whole home folder) by variable name. `envtrove search STRIPE*` tells you which files
  define a variable, on this machine or on any of your machines. Values are never printed or
  indexed.
- **Organize.** `envtrove tidy` reports `.env` files committed to git or not ignored, files
  outside any repo, one secret copied into several projects, conflicting values, stale files, and
  files whose values are not backed up yet. `envtrove import` saves them into the vault, one
  project and environment each.
- **Sync between machines.** A vault on [Convex](https://convex.dev) stores only ciphertext: values
  are encrypted on your machine with libsodium, and every machine signs its requests with a key
  that stays in the OS keychain. `envtrove run -- npm run dev` injects variables without writing
  a file; `envtrove pull` writes a git-ignored `.env` when a tool insists on one.
- **Know what each repo needs.** Reads [Varlock](https://varlock.dev) `.env.schema` files and
  `.env.example`, scans code for `process.env.X` and friends, and `envtrove status` shows per repo
  what is required, what the vault has, what this machine has, and what the code uses but never
  declares. `envtrove machines` does the same for every enrolled machine.
- **Deploy.** `envtrove sync` pushes a vault environment to a Netlify site, GitHub Actions secrets, a
  Vercel project, a Cloudflare Worker or a Convex deployment. The tokens live in the vault too.
  See [Sync to a host](#sync-to-a-host).
- **Use it in CI.** `envtrove ci create` makes a token that reads one environment of one project
  and can do nothing else. See [Use it in CI](#use-it-in-ci).
- **Leak guard.** `envtrove hook install` adds a pre-commit hook that blocks a commit containing
  any of the repo's real secret values, not only values that look like keys.
- **History.** Every write is a version; `envtrove history` and `envtrove restore` undo mistakes.

Status: early (0.x). Tested on Linux in CI against `convex-test`, the in-process Convex mock,
with macOS and Windows runs in the CI matrix.

## Install

Want a window instead of a terminal? The [desktop app](#desktop-app) for macOS and Windows runs the
same engine. The command-line tool needs Node 20 or newer.

```bash
git clone https://github.com/energon-a-secas/envtrove && cd envtrove
npm install && npm run build && npm link     # puts `envtrove` on your PATH
```

Finding, searching and tidying work with no vault at all:

```bash
envtrove find --home          # or: envtrove roots add work ~/code && envtrove find
envtrove search '*TOKEN*'
envtrove tidy --offline
```

## Set up a vault

You deploy your own vault to a free Convex project. Nobody else, including the envtrove authors,
hosts or can read it.

```bash
npx convex dev --once            # log in, create a project (its first push stops at CLERK_JWT_ISSUER_DOMAIN)
npx convex env set CLERK_JWT_ISSUER_DOMAIN ""          # Clerk off; see Dashboard to turn it on
npx convex env set --prod CLERK_JWT_ISSUER_DOMAIN ""
npx convex dev --once            # now the push succeeds and writes the typed convex/_generated
npx convex deploy                # the production deployment the CLI talks to
openssl rand -hex 24 | npx convex env set --prod ENVTROVE_BOOTSTRAP_TOKEN   # from stdin, off argv
```

Convex refuses to deploy an auth config that reads an unset variable, even one that is only
checked, so `CLERK_JWT_ISSUER_DOMAIN` must exist on every deployment. An empty value leaves Clerk
off.

The vault URL is the deployment's **HTTP actions** URL, `https://<deployment>.convex.site`.

**First machine** (creates the vault and prints a 24 word recovery phrase once; write it down):

```bash
export ENVTROVE_BOOTSTRAP_TOKEN="$(npx convex env get --prod ENVTROVE_BOOTSTRAP_TOKEN)"   # or --bootstrap-token
envtrove setup --url https://<deployment>.convex.site --name mac
npx convex env remove --prod ENVTROVE_BOOTSTRAP_TOKEN   # once setup succeeds; the server never clears it
envtrove roots add funable ~/Dev/Projects/funable     # one root per GitHub account or group
envtrove roots add personal ~/Dev/Projects/personal
envtrove import --dry-run && envtrove import
```

**Every other machine:**

```bash
envtrove enroll --url https://<deployment>.convex.site --name pc   # prints a code, e.g. 3F9A-12BC-77D0-4E1B
envtrove approve 3F9A-12BC-77D0-4E1B                               # run on an enrolled machine
```

Type the code from the new machine's own screen. No other machine at hand? `envtrove enroll --url
... --recover` approves with the recovery phrase.

Versions up to 0.2.0-rc.4, the desktop downloads below included, use an 8 character code that newer
ones refuse. Update both machines before adding one, or approve the new one with the phrase.

## Commands

| Command | What it does |
|---|---|
| `find [paths] [--home]` | Index `.env`-style files (names only) and report the index to the vault |
| `search <pattern> [--all-machines]` | Which files define a variable: substring, glob (`*KEY`) or `/regex/` |
| `tidy [paths] [--home]` | What to clean up; exit 1 when a file with values is committed to git |
| `import [paths] [--project ws/name]` | Save found files into the vault; the environment comes from the file name |
| `run -- <command>` | Run with the vault's variables injected; nothing written to disk |
| `pull [repo] [--all]` / `push [--prune]` | Write a git-ignored `.env` (owner-only) / upload one, names shown, asks first |
| `set NAME` / `unset NAME` / `get NAME` / `ls` | One variable; `set` reads a hidden prompt or stdin, never argv |
| `history NAME` / `restore NAME --version N` | Versions, shown as fingerprints |
| `projects` / `projects delete ws/name [--yes]` | List vault projects / delete one with every environment and version, for good; you type its name to confirm |
| `status` / `doctor [repo]` / `doctor --machine` | Needs vs vault vs this machine, with fix commands; tools and git identity per root |
| `machines` | Gaps on every enrolled machine, from each one's last report |
| `sync netlify --site S [--context production]` | Vault environment to a Netlify site context |
| `sync github --repo owner/name [--environment E]` | Vault environment to GitHub Actions secrets |
| `sync vercel [--project P] [--target production]` | Vault environment to one Vercel environment |
| `sync cloudflare --worker W` | Vault environment to a Cloudflare Worker's secrets |
| `sync convex --deployment D` | Vault environment to a Convex deployment's variables |
| `sync` | Every sync saved in `.envtrove.json` with `--save` |
| `token set <service>` | Store a token for `netlify`, `github`, `vercel`, `cloudflare` or `convex`, encrypted in the vault |
| `ci create NAME [-e env] [--project ws/name]` | A read-only CI token for one project and environment, printed once |
| `ci mask` | In GitHub Actions, hide the token's values in the rest of the job's log |
| `guard [--staged]` / `hook install` | Block commits containing a known secret value |
| `devices` / `approve` / `revoke` / `audit` | Machines, CI tokens and the audit log |

Environments default to `dev`; pass `-e prod`, or set `"env"` in the repo's `.envtrove.json`. A
repo under a root maps to project `<root>/<folder name>`; `envtrove link --project <name>` pins
it in `.envtrove.json`, which holds no secrets and is meant to be committed.

What a repo needs is read in this order: `.env.schema` (Varlock decorators `@required`,
`@optional`, `@sensitive`, `@public`, `@defaultRequired`, `@defaultSensitive`), then
`.env.example` / `.sample` / `.template` / `.dist`, then code references (reported as
"undeclared"), then `netlify.toml`, compose files and GitHub Actions `secrets.*` references.

## Sync to a host

Every sync prints a plan with names only and asks before it writes. `--dry-run` stops at the plan,
`--only A,B` sends part of the environment, `--prune` deletes what the vault does not have, and
`--save` keeps an applied sync in `.envtrove.json` (destinations, never tokens) for a plain
`envtrove sync`. A sync saved with `--only` never sends another name and never prunes.
Versions up to 0.2.0-rc.4 did not keep the names: save such a sync again.

| Host | Token (`envtrove token set ...`, or the variable) | Good to know |
|---|---|---|
| Netlify | `netlify`, `NETLIFY_AUTH_TOKEN` | Writes one deploy context, and `--prune` stays inside it. `all` is the value every context shares |
| GitHub Actions | `github`, `GITHUB_TOKEN`, or the `gh` login | Secrets cannot be read back, so existing ones are always rewritten |
| Vercel | `vercel`, `VERCEL_TOKEN` | Uses the project from `vercel link` without `--project`. A value Vercel shares between environments is skipped, unless `--split` gives this one its own. New variables are created as sensitive, except in development or with a public prefix like `NEXT_PUBLIC_` |
| Cloudflare Workers | `cloudflare`, `CLOUDFLARE_API_TOKEN` with "Workers Scripts Write" | Existing secrets are always rewritten, and each run puts a new version of the Worker live. The Worker must exist; a wrangler environment is a Worker named `<name>-<environment>` |
| Convex | `convex`, `CONVEX_DEPLOY_KEY` | One deploy key per cloud deployment, with permission to view and write environment variables. All changes go in one request. Variables marked as secret in Convex are not listed: a create may replace one, and `--prune` leaves them |

Vercel and Netlify use new values from the next deploy on.

## Use it in CI

A CI job does not need a machine of its own in the vault. Give it a token that reads one
environment of one project. The token cannot write, read another environment or project, or make
more tokens. From inside the repo:

```bash
token=$(envtrove ci create shop-deploy -e prod) && printf %s "$token" | gh secret set ENVTROVE_TOKEN
```

The token is printed once, alone on stdout. Its name must be free in the whole vault, machines
included, so name the project in it. (Piping `ci create` straight into `gh` would store an empty
secret over a good one whenever it fails.) In a GitHub Actions job:

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: energon-a-secas/envtrove@<full commit id>   # puts `envtrove` on the PATH
  - run: envtrove ci mask
    env:
      ENVTROVE_TOKEN: ${{ secrets.ENVTROVE_TOKEN }}
  - run: envtrove run -- npm run deploy
    env:
      ENVTROVE_TOKEN: ${{ secrets.ENVTROVE_TOKEN }}
```

- With `ENVTROVE_TOKEN` set, `run`, `pull` and `get` use the token instead of a machine's keys, in
  any CI system with Node 20 or newer. The project and environment come from the token, not from
  the folder. `run` does not pass the token on to your command.
- `ci mask` hides the values in the log of every later step. Lines shorter than 8 characters are
  not hidden, and it names the variables that have one. GitHub hides only what matches exactly, so
  a value your command encodes first still shows. Keep it a step of its own: its output is the values.
- The action builds that commit with the dependency versions it pins, and runs no install scripts.
  In another CI system, check out a commit you trust, run `npm ci --include=dev --ignore-scripts`
  and `npm run build` in it, and use `node dist/envtrove.mjs`. envtrove is not on npm: a plain
  `npx envtrove` would run whatever someone publishes under that name.
- `envtrove devices` lists the token with what it reads and when it was last used.
  `envtrove revoke shop-deploy` ends it at once. If it leaked, rotate the values too.
- If the database may have leaked with the token, give the project a new key. Save **each**
  environment to a git-ignored file (`envtrove pull -e prod -o .env.prod`), delete the project,
  upload each one again (`envtrove push -e prod -f .env.prod`) and remove the files. What you did not
  save is gone, and so are the history and all of the project's tokens.
- The vault's backend must be as new as this feature: run `npx convex deploy` from an up-to-date
  checkout first.

## Website

The [public guide](https://envtrove.neorgon.org/) includes the walkthrough, an
[interactive example](https://envtrove.neorgon.org/#example) and downloads.
The Pages workflow publishes the guide and vault dashboard together. The Cloudflare
Worker serves only the guide and its public assets from that build. Changes to the
guide go live through Pages. For changes to the domain routing itself, test with
`npm test -- test/site.test.ts` and deploy the Worker with `npx wrangler@4 deploy`.

Old Pages links to the guide keep their query and fragment, including the selected
walkthrough step. Without JavaScript the original static guide remains readable.
Keep the dashboard on its original GitHub Pages origin. Browser enrollments live
there, and self-hosted vaults may allow only that origin. The new site's
`/dashboard/` link takes visitors there without copying browser storage.

## Dashboard

The [vault dashboard](https://energon-a-secas.github.io/envtrove/dashboard/) shows every
machine's view, searches every `.env` the CLI has indexed, reveals, edits and restores values,
deletes projects, and approves or revokes devices. It decrypts in the browser; the vault still sees only ciphertext.

In **Search**, choose one machine or search all shared indexes. Example and default files
start hidden. Use the two checkboxes to include them. In **Projects**, select a project
with at least two environments and choose **Compare environments**. Pick a second environment
and click **Compare** to see names unique to either side, matching values and differences.
The report displays names only. Run it again after an edit to refresh the snapshot.

The browser is a device like any other: it makes its own keys (kept in this browser's
IndexedDB, so anyone who can read the profile can copy them; see Clerk below), asks to enroll, and is approved with `envtrove approve <code>` or the recovery
phrase. It locks after 10 minutes idle, or 2 minutes after the tab is hidden.

Add Clerk as a second factor for browser devices, so a copied browser profile is useless
without the sign-in, and a sign-in alone decrypts nothing:

1. Create a Clerk application of its own (not one shared with other sites) and a JWT template
   named `convex`.
2. On the Convex deployment set `CLERK_JWT_ISSUER_DOMAIN` (the template's issuer),
   `ENVTROVE_CLERK_SUBJECT` (your Clerk user id, `user_...`) and `ENVTROVE_WEB_ORIGIN` (the
   dashboard's origin, for CORS).
3. In the GitHub repository set the variables `ENVTROVE_VAULT_URL` and `ENVTROVE_CLERK_KEY`
   (publishable key), then run the `dashboard` workflow.

Command-line devices never need Clerk. Run `npm run build:web` and serve `web/dist/` for
the public walkthrough and downloads. The dashboard is at `dashboard/` under that URL.
The walkthrough uses sample data and works without a configured vault.

## Desktop app

Envtrove for macOS (Apple Silicon and Intel, macOS 11 or later) and Windows 10 and 11 (x64): a
window over the same engine as the CLI, with nothing else to install.

| System | Download |
|---|---|
| Windows | [`Envtrove-windows-x64-setup.exe`](https://github.com/energon-a-secas/envtrove/releases/download/v0.2.0-rc.4/Envtrove-windows-x64-setup.exe) (installs for your user, no admin), or [`Envtrove-windows-x64.msi`](https://github.com/energon-a-secas/envtrove/releases/download/v0.2.0-rc.4/Envtrove-windows-x64.msi) for managed installs |
| macOS | [`Envtrove-macos-universal.dmg`](https://github.com/energon-a-secas/envtrove/releases/download/v0.2.0-rc.4/Envtrove-macos-universal.dmg): open it and drag Envtrove to Applications |

Install this preview manually. It embeds the key used to verify future stable updates.
Windows installers lack a publisher signature and the Mac app is ad-hoc signed without
notarization, so the OS may warn on first open. See the [code signing policy](CODE_SIGNING_POLICY.md)
for package coverage and the [maintainer guide](docs/SIGNING.md) for setup.

What it does:

- **Connect a machine.** Set up a new vault (the recovery phrase is shown once), or ask to join
  one and show the approval code; a pending machine can also approve itself with the phrase.
- **Vault.** Projects, environments and variable names. A value appears only after Reveal (masked
  again after 30 seconds); Copy puts it on the clipboard, marked to stay out of clipboard history,
  and clears it after 45 seconds. Set and delete variables, see a variable's history as
  fingerprints and restore an earlier version, and pull a `.env` into a folder you pick (owner-only
  file, refused when git tracks it, a warning when git does not ignore it). **Delete project**
  shows what the project holds and asks for its name; its values and history are gone for good.
- **Files.** Enter a folder path, browse to one, or choose a saved path. Under **Scan options &
  saved paths**, choose how deep to search and use **Check issues** to flag Git exposure and
  conflicting values. Scans recognize dotenv assignments in files such as `.env.local`,
  `prod.env`, `.dev.vars.staging`, `.flaskenv` and `.envrc`. Shell commands never run.
  The desktop scan works offline by default. Paths and names remain in the local inventory shared
  with the CLI. An online inventory report can share that metadata with the vault.
  Templates, examples and default files are hidden in results and name searches by default.
  Use the two **Include** checkboxes to show them. They stay in the index for reference.
- **Local library.** Choose **Add locally** on a scan result or create a project directly in
  **Local library**. This works without a Convex deployment. See the local workflow below.
- **Vault import.** Connect a vault, then choose **Import to vault** in **Files**. Review the
  workspace, project and environment, select up to 500 names and click **Import selected**.
  Values are encrypted on this machine. The original file stays in place. Templates are excluded
  and existing or deleted names are skipped. Use **Set variable** to deliberately update a value.
  In **Vault**, filter credentials by name or inferred type and use **Pull to a folder** to
  write the selected environment to a custom file. Pull writes the whole environment.
- **Machines.** Approve a machine by its code, revoke one, and see each machine's gaps.
- **Updates.** Checks GitHub at start-up and every 6 hours (off in Settings) and installs only
  updates signed with the project's key.

The app and the CLI share one machine identity: the same settings folder and the same keychain
entries, so a machine enrolled with one is enrolled in the other. The log (Settings > Logs) holds
operation names, outcomes and timings, never a value.

### Shared settings for local projects

1. Create a library in **Local library** at `~/envtrove/.envs`, or choose another folder.
   The file is YAML with an encrypted payload. Envtrove uses Argon2id to derive the key and
   XChaCha20-Poly1305 to encrypt the project names, settings, values and destinations.
   Edit these in the app. Back up the file and keep the passphrase separately. A lost
   passphrase cannot be recovered. The app remembers the library path and locks when
   switching sections or five minutes after the last library operation.
2. Use **Import from scan** to review and select variables from one file, or **New project**
   to start empty. For example, put `blog` and `shop` in category `personal`, environment
   `dev`. Use **Set default** for a shared setting like `LOG_LEVEL`. Both projects inherit
   it. Use **Override** to give one project a different value. Production stays separate.
   Keep credentials specific to each project unless sharing is intentional.
3. Open **Value comparison** to see identical nonempty values, including ones stored under
   different names. A second list shows names with different values in one category and
   environment. An intentional override can appear here. Neither list displays the values.
   In the current source build, choose an entry to open its profile with the name filter
   filled in. The source filter separates project entries from inherited defaults.
4. Use **Sync to folder** and preview the changes before writing. Sync writes plaintext
   to a Git-ignored file such as `.env.local` with owner-only permissions. Pick a fresh
   filename for the first sync. Envtrove refuses manual files, edited outputs and symlinks.
   It remembers the last destination per project and environment. **Changes since last sync**
   flags library edits that affect previously synced projects. Preview again to check the
   actual destination. There is no background watcher or automatic upload.

### Desktop implementation

The desktop app uses a [Tauri 2](https://tauri.app) shell (`desktop/src-tauri/`, Rust) around a plain
TypeScript UI (`desktop/src/`). The vault work runs in a sidecar, `envtrove-bridge`: the engine's
own code (`src/app/`, over the same functions the CLI commands call) compiled into one executable
with Node's [single executable applications](https://nodejs.org/api/single-executable-applications.html).
The Rust side holds the OS keychain (same service and account names as the CLI) and answers the
sidecar's key requests, so the sidecar loads no native module. The UI reaches Rust only through
`desktop/src/api.ts`, and only `reveal_value` returns a value to it.

Build it yourself (Node 22 or newer, Rust stable; Xcode command line tools on macOS, the MSVC
build tools on Windows):

```bash
npm ci                                  # the engine's dependencies, at the repository root
cd desktop && npm ci
npm run tauri -- build                  # this machine's architecture
npm run tauri -- build --target universal-apple-darwin --bundles app,dmg   # macOS, both (rustup target add x86_64-apple-darwin)
node scripts/smoke-sidecar.mjs          # the compiled engine against a throwaway home folder
npm run build:sidecar && npm run tauri dev   # develop: the UI rebuilds on save, the sidecar does not
```

The sidecar is the official Node.js binary of the version running the build, downloaded from
nodejs.org and checked against its `SHASUMS256.txt`. `cargo test --manifest-path
desktop/src-tauri/Cargo.toml` runs the Rust tests (after a build, which makes the sidecar).

Releasing: set the same version in `package.json`, `desktop/package.json`,
`desktop/src-tauri/tauri.conf.json` and `desktop/src-tauri/Cargo.toml`
(`node desktop/scripts/check-versions.mjs` checks), then push a `v<version>` tag.
[`.github/workflows/release.yml`](.github/workflows/release.yml) builds the Windows installers
and the universal DMG into a draft release, writes `latest.json` for the updater, and publishes.

## Security model

| Key | Where it lives | Protects |
|---|---|---|
| Device keys (Ed25519 + X25519) | OS keychain: macOS Keychain, Windows Credential Manager, Linux Secret Service (the CLI and the desktop app share the entry) | Request signing; receiving the account key |
| Account key (256-bit) | Only in memory; the server holds one sealed copy per device plus the recovery copy | Project keys, the approval key, the fingerprint key |
| Project key, one per project | Encrypted under the account key | The values |
| CI token, one 256-bit seed each | The CI secret store you put it in, and nowhere else | Request signing; one project key |
| Recovery key | Argon2id (256 MiB) over a 24 word phrase | One more copy of the account key |

- Values use XChaCha20-Poly1305 with associated data `project | env | name | version`, so the
  server cannot swap or move a ciphertext, or pass an old one off as a newer version, without
  decryption failing.
- Every request is signed over method, path, timestamp, nonce and body hash. Stale timestamps,
  replayed nonces, and unknown, pending or revoked devices are rejected.
- Approving or revoking a machine, and deleting a project, need a signature from a key derived
  from the account key, so a stolen machine session alone cannot add another machine or erase a
  project's history.
- The code you compare when approving a machine covers both of its public keys, so the server
  cannot slip in a key of its own. Read it off the new machine's screen, not off a list.
- Each device remembers which account key the vault had (its public half) and stops if the vault
  sends another one, also after joining again. A machine new to the vault trusts the first key it
  is given; with `--recover` your phrase proves it.
- A CI token never holds the account key. Making one needs that key's signature over its name,
  project and environment, and the server refuses it on every route but the one that reads.
- The server keeps a CI token to its environment. The token can open its whole project's key, so
  someone with both the token and a copy of the vault's database can read every environment of that
  project, and with write access to the database can forge values in it. Revoking the token and
  rotating values does not end that, because the project keeps its key. Put what CI must never
  reach in a separate project.
- The inventory (`find`, `status`) holds names, paths and keyed BLAKE2b fingerprints. The
  fingerprint key comes from the account key, so the server cannot test guesses.
- Syncs decrypt on your machine and send each value straight to the host you named (GitHub values
  are sealed to the repository key first). The text of a host's error is hidden when it quotes a
  value that was sent, or six characters of one in a row.

Not protected: malware on an enrolled machine; variable **names** and file paths, which the
server sees; someone with your Convex admin access deleting values, leaving one out or handing
out an older version of it as the latest.
Revoking a machine stops its access, but it already held the account key, so rotate what it
could read. Losing every machine and the recovery phrase loses the vault, by design.

Report vulnerabilities privately, see [SECURITY.md](SECURITY.md).

## Develop

```bash
npm test            # vitest + convex-test, including "no known value in any table or cache"
npm run typecheck
npm run build       # dist/envtrove.mjs; the keychain binding stays a native dependency
npm run envtrove -- find --offline
```

`ENVTROVE_HOME` points config, keys and cache at one folder (the tests simulate machines with it).
`ENVTROVE_KEYSTORE=file` keeps device keys in an owner-only file instead of the keychain, for CI
and tests only.

## Roadmap

1. Encrypted offline cache.
2. Rotate-by dates.
3. Single binaries for Homebrew and Scoop.

## License

MIT, see [LICENSE](LICENSE).
