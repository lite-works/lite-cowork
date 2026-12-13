import { mkdir, copyFile, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../../ordering/node_modules/esbuild/lib/main.js";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, "../../build/counter/dist");
await mkdir(resolve(out, "assets"), { recursive: true });
await build({
  entryPoints: [resolve(here, "src/main.ts")],
  outfile: resolve(out, "assets/app.js"),
  bundle: true,
  minify: true,
  target: "es2020",
  platform: "browser",
  format: "esm",
});
await copyFile(resolve(here, "index.html"), resolve(out, "index.html"));
await copyFile(resolve(here, "manifest.json"), resolve(out, "manifest.json"));
const html = await readFile(resolve(out, "index.html"), "utf8");
if (!html.includes("./assets/app.js")) throw new Error("Counter HTML must use a relative script path");
console.log(`Built counter mini-app at ${out}`);
