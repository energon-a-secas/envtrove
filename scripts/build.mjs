// Bundles the CLI into one ESM file. The keychain binding is native, so it stays an external
// dependency resolved from node_modules (npm installs the right prebuilt for each OS).
import { build } from "esbuild";

await build({
  entryPoints: ["src/cli.ts"],
  outfile: "dist/envtrove.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["@napi-rs/keyring"],
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  legalComments: "linked",
});
console.log("built dist/envtrove.mjs");
