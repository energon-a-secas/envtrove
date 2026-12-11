# tooling/envkeep

Zero-knowledge `.env` vault: TypeScript CLI (`src/`) plus a Convex backend (`convex/`). Usage,
setup and the security model are in `README.md`; read its "Security model" before touching
`src/core/crypto.ts`, `convex/http.ts` or `convex/lib/protocol.ts`.

## Gotchas

- **The server must never see a value.** Any new column, route or log line that could hold a
  plaintext value, an unwrapped key or the recovery phrase is a bug. `test/vault.e2e.test.ts`
  dumps every table and the caches and greps for known values; extend it for new storage.
- **`convex/lib/protocol.ts` is a wire format.** The CLI imports it from the Convex folder. Any
  change to `signingString`, `approvalString` or the associated-data strings in `crypto.ts` breaks
  every enrolled machine and every stored ciphertext.
- **All public functions are HTTP actions in `convex/http.ts`;** everything in `convex/vault.ts`
  is internal. Do not add a public `query` or `mutation`: it would bypass the device signature.
- **`convex/_generated/` was written by `convex codegen` without a deployment,** so its types
  are `any`. The first `npx convex dev` replaces it with typed files; commit those.
- **Tests run on `convex-test`,** not a real backend. The local backend needs network access to
  `version.convex.dev` and GitHub releases.
