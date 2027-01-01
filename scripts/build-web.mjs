// Builds the public walkthrough and the static dashboard into web/dist for GitHub Pages (or any static host).
// Optional environment at build time:
//   ENVTROVE_VAULT_URL   prefill the vault URL (https://<deployment>.convex.site)
//   ENVTROVE_CLERK_KEY   prefill the Clerk publishable key; its Frontend API host is added to the CSP
import { build } from "esbuild";
import fs from "node:fs";

const out = "web/dist";
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(`${out}/screens`, { recursive: true });
for (const file of ["index.html", "guide.js", "guide.css", "mark.svg"]) {
  fs.copyFileSync(`web/guide/${file}`, `${out}/${file}`);
}
// Keep product assets in the public guide, outside the vault dashboard.
fs.mkdirSync(`${out}/family`, { recursive: true });
for (const file of ["product.svg", "module.svg", "frame.js", "frame.css", "jost-latin.woff2", "Jost-OFL.txt"]) {
  fs.copyFileSync(`web/guide/family/${file}`, `${out}/family/${file}`);
}
// Copy only the demo screenshots referenced by the tour. Missing steps fail the build.
const tour = fs.readFileSync(`${out}/index.html`, "utf8");
const steps = [...tour.matchAll(/<button aria-expanded="(?:true|false)" aria-controls="([a-z]+)"/g)];
if (!steps.length) throw new Error("No walkthrough steps found.");
for (const [, id] of steps) {
  if (!tour.includes(`id="${id}"`)) throw new Error(`Missing walkthrough panel for ${id}`);
  fs.copyFileSync(`web/guide/screens/${id}.png`, `${out}/screens/${id}.png`);
}
fs.mkdirSync(`${out}/dashboard`, { recursive: true });

await build({
  entryPoints: ["web/src/app.ts"],
  outfile: `${out}/dashboard/app.js`,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  sourcemap: true,
  legalComments: "linked",
  // Session and Api are shared with the CLI; their Node-only helpers are never called here.
  plugins: [{
    name: "no-node",
    setup(b) {
      b.onResolve({ filter: /^node:|^@napi-rs\/keyring$/ }, (a) => ({ path: a.path, namespace: "no-node" }));
      b.onLoad({ filter: /.*/, namespace: "no-node" }, () => ({
        contents: "const stub = new Proxy({}, { get() { throw new Error('Node API used in the browser'); } }); export default stub; export const execFileSync = stub, spawn = stub, Entry = stub;",
        loader: "js",
      }));
    },
  }],
});

const vault = process.env.ENVTROVE_VAULT_URL ?? "";
const clerkKey = process.env.ENVTROVE_CLERK_KEY ?? "";
let clerkHost = "";
if (clerkKey) {
  const m = /^pk_(test|live)_(.+)$/.exec(clerkKey);
  if (!m) throw new Error("ENVTROVE_CLERK_KEY is not a Clerk publishable key");
  clerkHost = "https://" + Buffer.from(m[2], "base64").toString("utf8").replace(/\$$/, "");
}
const clerkHosts = [clerkHost, "https://*.clerk.accounts.dev", "https://*.clerk.com", "https://img.clerk.com"].filter(Boolean).join(" ");
const csp = [
  "default-src 'none'",
  `script-src 'self' 'wasm-unsafe-eval' ${clerkHosts}`,
  "style-src 'self' 'unsafe-inline'", // Clerk's components inject styles
  `connect-src https://*.convex.site ${vault ? new URL(vault).origin : ""} ${clerkHosts}`.replace(/\s+/g, " "),
  `img-src 'self' data: ${clerkHosts}`,
  `frame-src ${clerkHosts} https://challenges.cloudflare.com`,
  "worker-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");
const defaults = JSON.stringify({ ...(vault ? { url: vault } : {}), ...(clerkKey ? { clerkKey } : {}) }).replace(/"/g, "&quot;");
const html = fs.readFileSync("web/index.html", "utf8").replace("__CSP__", csp).replace("__DEFAULTS__", defaults);
fs.writeFileSync(`${out}/dashboard/index.html`, html);
fs.copyFileSync("web/style.css", `${out}/dashboard/style.css`);
fs.writeFileSync(`${out}/.nojekyll`, "");
console.log(`built ${out}/ (${(fs.statSync(`${out}/dashboard/app.js`).size / 1024).toFixed(0)} KB app.js)`);
