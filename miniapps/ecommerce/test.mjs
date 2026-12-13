import { build } from "../../web/node_modules/esbuild/lib/main.js";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
const here = new URL("./tests/", import.meta.url);
const cases = (await readdir(here)).filter((name) => name.endsWith(".test.ts"));
if (!cases.length) throw new Error("Missing Ecommerce tests");
for (const name of cases) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(name, here))],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
  });
  const child = spawnSync(process.execPath, ["-"], {
    input: result.outputFiles[0].contents,
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (child.status !== 0) throw new Error(name + " failed");
}
