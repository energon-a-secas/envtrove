import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

const tauri = fileURLToPath(new URL("./test/tauri.ts", import.meta.url));

export default defineConfig({
  // The root install has none of the desktop app's packages.
  resolve: { alias: { "@tauri-apps/api/core": tauri, "@tauri-apps/plugin-process": tauri, lucide: tauri } },
  test: {
    environment: "node",
    // desktop/scripts/*.test.mjs use node:test and run with `node --test` (ci.yml, desktop job).
    exclude: [...configDefaults.exclude, "desktop/**"],
    server: { deps: { inline: ["convex-test"] } },
    testTimeout: 60_000,
    // Each file switches ENVTROVE_HOME to simulate machines; keep files isolated.
    pool: "forks",
    // Keep Vitest's module cache in this package's node_modules even inside a larger workspace.
    fsModuleCachePath: fileURLToPath(new URL("./node_modules/.vitest-cache", import.meta.url)),
  },
});
