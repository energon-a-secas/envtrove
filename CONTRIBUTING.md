# Contributing

1. `npm install`, then `npm test` and `npm run typecheck` before every pull request.
2. Keep the crypto layer small and on libsodium primitives. Changes to `src/core/crypto.ts`,
   `convex/http.ts` or `convex/lib/protocol.ts` need a test showing the property they keep.
3. Any new place data is stored (a table, a cache file, an upload) needs a line in the
   "no known value" tests.
4. No em dashes in docs, comments or commit messages: use a colon, a full stop, commas or
   parentheses.
