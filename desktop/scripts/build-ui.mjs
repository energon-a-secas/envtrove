// Builds the UI into desktop/dist: one ES module bundle, the page, and the web dashboard's
// stylesheet with the desktop additions. `--watch` rebuilds on change (npm run dev).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist");
const watch = process.argv.includes("--watch");

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const copy = () => {
  fs.copyFileSync(path.join(root, "index.html"), path.join(out, "index.html"));
  fs.copyFileSync(path.join(root, "..", "web", "style.css"), path.join(out, "style.css"));
  fs.copyFileSync(path.join(root, "src", "app.css"), path.join(out, "app.css"));
  fs.copyFileSync(path.join(root, "src", "theme.css"), path.join(out, "theme.css"));
  fs.copyFileSync(path.join(root, "src", "stars.svg"), path.join(out, "stars.svg"));
  fs.copyFileSync(path.join(root, "src", "envtrove.svg"), path.join(out, "envtrove.svg"));
  fs.cpSync(path.join(root, "src", "fonts"), path.join(out, "fonts"), { recursive: true });
};

const options = {
  entryPoints: [path.join(root, "src", "main.ts")],
  outfile: path.join(out, "app.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  // WebKit (Safari 15 and later on macOS 11+) and WebView2 on Windows.
  target: ["safari15", "chrome105"],
  minify: !watch,
  sourcemap: watch ? "inline" : false,
  legalComments: "none",
  logLevel: "info",
  plugins: [{ name: "static-files", setup: (b) => b.onEnd(copy) }],
};

if (watch) await (await esbuild.context(options)).watch();
else await esbuild.build(options);
