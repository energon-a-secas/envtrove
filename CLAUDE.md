# envtrove

Zero-knowledge `.env` manager: TypeScript CLI (`src/`) plus a Convex backend (`convex/`). Usage,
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
- **`convex/_generated/` was written by `convex codegen` without a deployment,** so its types are
  `any`. The first `npx convex dev` replaces it with typed files; commit those.
- **No em dashes** in docs, code comments or commit messages.
