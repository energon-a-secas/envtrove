import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    server: { deps: { inline: ["convex-test"] } },
    testTimeout: 60_000,
    // Each file switches ENVTROVE_HOME to simulate machines; keep files isolated.
    pool: "forks",
    // Keep Vitest's module cache in this package's node_modules even inside a larger workspace.
    fsModuleCachePath: fileURLToPath(new URL("./node_modules/.vitest-cache", import.meta.url)),
  },
});
