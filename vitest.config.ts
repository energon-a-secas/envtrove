import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    server: { deps: { inline: ["convex-test"] } },
    testTimeout: 60_000,
    // Each file switches ENVKEEP_HOME to simulate machines; keep files isolated.
    pool: "forks",
    // Vitest puts its module cache in the workspace root's node_modules by default, which here
    // is the monorepo root (untracked noise). Keep it inside this package's ignored node_modules.
    fsModuleCachePath: fileURLToPath(new URL("./node_modules/.vitest-cache", import.meta.url)),
  },
});
