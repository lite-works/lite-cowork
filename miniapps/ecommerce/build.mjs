import { mkdir, copyFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../../web/node_modules/esbuild/lib/main.js";

const root = dirname(fileURLToPath(import.meta.url));
const dist = resolve(root, "../../build/ecommerce/dist");
await mkdir(resolve(dist, "assets"), { recursive: true });
await build({
  entryPoints: [resolve(root, "src/main.ts")],
  outfile: resolve(dist, "assets/app.js"),
  bundle: true,
  minify: true,
  target: "es2020",
  platform: "browser",
  format: "esm",
});
await copyFile(resolve(root, "index.html"), resolve(dist, "index.html"));
console.log("Ecommerce built at " + dist);
