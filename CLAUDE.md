# envtrove

Zero-knowledge `.env` manager: TypeScript CLI (`src/`) plus a Convex backend (`convex/`), a web
dashboard (`web/`) and a Tauri desktop app (`desktop/`, README "Desktop app"). Usage,
setup and the security model are in `README.md`; read its "Security model" before touching
`src/core/crypto.ts`, `convex/http.ts` or `convex/lib/protocol.ts`.

## Gotchas

- **The server must never see a value.** Any new column, route or log line that could hold a
  plaintext value, an unwrapped key or the recovery phrase is a bug. `test/vault.e2e.test.ts` and
  `test/files.test.ts` dump every table and the caches and grep for known values; extend them for
  new storage.
- **`convex/lib/protocol.ts` and the associated-data and KDF context strings in `crypto.ts` are a
  wire format.** Changing them breaks every enrolled machine and every stored ciphertext.
- **All public functions are HTTP actions in `convex/http.ts`;** everything in `convex/vault.ts`
  is internal. A public `query` or `mutation` would bypass the device signature.
- **A CI token is refused everywhere by default.** `signed()` in `convex/http.ts` turns
  `kind: "ci"` away from every route not marked `ci: true`, and the one that is takes its scope
  from the token's own row, never from the request. `test/ci.test.ts` walks every route.
- **A device trusts one account key per vault** (`known-vaults.json`, or the
  browser's `envtrove.known@<vault>` entry, never its settings, which tabs overwrite).
  Only `setup` and the recovery phrase may replace it; `checkedAccountKey` in `src/core/session.ts`
  is the one place that opens a sealed copy.
- **A browser's enrollment in a vault is one IndexedDB record,** its keys together with the id the
  vault knows them by (`Device` in `web/src/store.ts`). Look it up when it is needed: another tab may
  have replaced it. Never keep it in the settings, which hold only the vault opened last.
- **`convex/_generated/` is the typed output of `npx convex dev`;** commit it when the functions
  change. `npx convex dev` also appends a Convex block to this file and writes `AGENTS.md`; drop both.
- **`CLERK_JWT_ISSUER_DOMAIN` must exist on every deployment** (empty keeps Clerk off): Convex
  refuses to deploy an auth config that reads an unset variable.
- **No em dashes** in docs, code comments or commit messages.
- **The desktop app runs the engine as a sidecar** (`src/app/` compiled by
  `desktop/scripts/build-sidecar.mjs`). Its results never carry a value except `reveal`, which
  the Rust `vault` command refuses; values reach the UI only through `reveal_value`. A new bridge
  operation that returns data needs a case in `test/bridge.test.ts`, which greps every result for
  the test values.
- **The app's keychain is in Rust** (`desktop/src-tauri/src/keys.rs`) under the CLI's service and
  account names (`src/core/keystore.ts`). Change one, change both, or the CLI and the app stop
  sharing a machine identity.
- **Four files carry the version** (`node desktop/scripts/check-versions.mjs`); a release tag must
  match them.
