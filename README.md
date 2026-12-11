# envkeep

A zero-knowledge `.env` manager for one person on several machines. It replaces the
Infisical + Varlock + envscout combination from the Dec 10, 2026 recommendation with one tool:

- **Vault**: a Convex deployment that stores ciphertext, public keys and variable names. It never
  receives a plaintext value or an unwrapped key.
- **CLI**: encrypts and decrypts on your machine, runs commands with the variables injected,
  writes git-ignored `.env` files, and does the envscout job: which repo needs what, and what this
  machine (or any other enrolled machine) is missing.

Status: v0.1. Tested against `convex-test` (the in-process Convex mock); not yet deployed.
The dashboard (GitHub Pages + Clerk) and the Netlify / GitHub Actions / Convex / Cloudflare syncs
are the next steps, see "Roadmap".

## Set up

You need Node 20 or newer on each machine.

```bash
cd tooling/envkeep
npm install
npx convex dev --once            # first time: log in and create a project called envkeep
npx convex deploy                # the production deployment the CLI will talk to
npx convex env set --prod ENVKEEP_BOOTSTRAP_TOKEN "$(openssl rand -hex 24)"
npm run build && npm link        # puts `envkeep` on your PATH
```

The vault URL is the deployment's **HTTP actions** URL, `https://<deployment>.convex.site`
(not `.convex.cloud`).

**First machine** (creates the vault, prints the recovery phrase once):

```bash
envkeep setup --url https://<deployment>.convex.site --bootstrap-token <token> --name mac
envkeep roots add funable ~/Dev/Projects/funable
envkeep roots add personal ~/Dev/Projects/personal
envkeep status
```

Write the 24 word recovery phrase down and keep it offline. Afterwards you can remove the
bootstrap token (`npx convex env remove --prod ENVKEEP_BOOTSTRAP_TOKEN`); setup refuses to run
twice either way.

**Every other machine:**

```bash
envkeep enroll --url https://<deployment>.convex.site --name pc   # prints a code, e.g. 3F9A-12BC
# on the Mac:
envkeep approve 3F9A-12BC
```

No other machine at hand? `envkeep enroll --url ... --recover` approves with the recovery phrase.

## Daily use

| Command | What it does |
|---|---|
| `envkeep run -- npm run dev` | Runs with the vault's variables injected; nothing written to disk |
| `envkeep pull [repo] [--all]` | Writes a git-ignored `.env` (owner-only permissions). Refuses a tracked or unignored target |
| `envkeep push [--prune]` | Uploads a local `.env`, showing names only and asking first |
| `envkeep set NAME` / `unset NAME` | Value from a hidden prompt or stdin, never from argv (so not in shell history) |
| `envkeep get NAME` | Prints one value, for piping |
| `envkeep ls` / `history NAME` / `restore NAME --version N` | Every write is a version; history shows fingerprints, not values |
| `envkeep status` | Per repo: required, in vault, local, missing, undeclared. Exit 1 on a gap or a tracked `.env` |
| `envkeep doctor [repo]` | One repo in detail, with the exact fix commands |
| `envkeep doctor --machine` | git, gh, netlify, node, SSH keys, git identity per root, vault reachable |
| `envkeep machines` | Gaps on every enrolled machine, from each one's last scan |
| `envkeep guard [--staged]` / `hook install` | Fails if a tracked or staged file contains any of this repo's real secret values |
| `envkeep devices` / `approve` / `revoke` / `audit` | Machine management and the audit log |

Environments default to `dev`; pass `-e prod`, or set `"env"` in the repo's `.envkeep.json`.

## How a repo maps to the vault

A repo under a root maps to project `<root workspace>/<folder name>`. To pin it (for example when
the folder name differs between machines), `envkeep link --project <name>` writes
`.envkeep.json`, which holds no secrets and is meant to be committed.

What a repo needs is read, in this order of trust:

1. `.env.schema` in [Varlock](https://varlock.dev) syntax: `@required`, `@optional`,
   `@sensitive`, `@public`, and the root `@defaultRequired` / `@defaultSensitive`. Existing
   Varlock schemas keep working; envkeep reads them, it does not need Varlock installed.
2. `.env.example`, `.env.sample`, `.env.template`, `.env.dist`: names, all required.
3. Code (`process.env.X`, `import.meta.env.X`, `os.getenv`, `os.Getenv`, `Deno.env.get`,
   `ENV["X"]`, `env("X")` and more): hints only, reported as "undeclared".
4. `netlify.toml`, compose files and GitHub Actions `secrets.*` / `vars.*`: listed in `doctor`.

A variable counts as missing only when it is required and neither in the vault nor in a local
file, because `envkeep run` covers the vault-only case.

## Security model

| Key | Where it lives | Protects |
|---|---|---|
| Device keys (Ed25519 + X25519) | OS keychain: macOS Keychain, Windows Credential Manager, Linux Secret Service | Request signing; receiving the account key |
| Account key (256-bit) | Only ever in memory; the server holds one sealed copy per device plus the recovery copy | Project keys, the approval signing key, the fingerprint key |
| Project key (one per project) | Encrypted under the account key | The values |
| Recovery key | Argon2id (256 MiB, moderate ops) over a 24 word phrase | One more copy of the account key |

- Values use XChaCha20-Poly1305 with associated data `project | env | name | version`, so the
  server cannot swap, move or replay a ciphertext without decryption failing (tested).
- Every CLI request is signed by the device key over method, path, timestamp, nonce and a body
  hash. The server rejects stale timestamps (5 minutes), replayed nonces, unknown, pending and
  revoked devices. No Clerk token or API key is stored on disk.
- Approving or revoking a device needs a signature from the account-derived key, so a stolen
  device session alone cannot add a new machine.
- Inventory and drift checks use a keyed BLAKE2b fingerprint whose key is derived from the
  account key; the server cannot test guesses against it. The local cache holds names only.
- libsodium (`libsodium-wrappers-sumo`) for every primitive; `@noble/curves` only to verify
  Ed25519 inside Convex.

What it does **not** protect against: malware on an enrolled machine (it can read the keychain
and the values you decrypt); variable **names**, which the server sees in plaintext; denial of
service or deletion by someone with your Convex admin access (history makes deletion
recoverable, not impossible). Revoking a device stops its access to the vault but it already
held the account key, so rotate values it could have read. Losing every device and the recovery
phrase loses the vault: there is no reset.

## Develop

```bash
npm test            # vitest + convex-test, including the "no known value anywhere in the DB or caches" check
npm run typecheck
npm run build       # dist/envkeep.mjs; the keychain binding stays a native dependency
npm run envkeep -- status --offline   # run from source
```

`ENVKEEP_HOME` points config, keys and cache at one directory (tests use it to simulate
machines). `ENVKEEP_KEYSTORE=file` stores device keys in an owner-only file instead of the
keychain; it is for CI and tests only.

## Roadmap

1. Dashboard on GitHub Pages: cross-machine gaps, history, audit, devices. Clerk for sign-in,
   but the browser still has to be enrolled (or unlocked with the recovery phrase) to decrypt.
2. Syncs, run from the CLI or a GitHub Action: Netlify first, then GitHub Actions secrets,
   Convex deployment env and Cloudflare Workers secrets. Sync tokens live in the vault.
3. Read-only CI identities scoped to one project and environment.
4. Encrypted offline cache, rotate-by dates, single binaries for Homebrew and Scoop.
