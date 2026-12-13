// Build disposable signed SDK probes. Do not include them in the distribution.
import { build } from "../web/node_modules/esbuild/lib/main.js";
import { mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
const key = process.argv[2];
if (!key) throw new Error("Pass the existing publisher key path");
const root = "build/capsule-probe";
await mkdir(root + "/dist", {recursive:true});
await writeFile(root + "/dist/index.html", '<!doctype html><meta charset="utf-8"><main></main><script type="module" src="./probe.js"></script>');
await build({
  stdin: {loader:"ts", resolveDir:process.cwd(), contents:`
    import {lile, definePage, defineApp, mountApp, Button} from "./miniapps/sdk/index";
    const start=definePage({title:"Home",render:()=>Button({children:"Next",onClick:()=>lile.navigateTo("read")})});
    const read=definePage({title:"Read",render:()=>{
      const value=document.createElement("output");
      (async()=>{
        try {
          await lile.storage.set("proof","roundtrip");
          value.textContent=await lile.storage.get("proof");
        } catch { value.textContent="denied"; }
      })();
      return value;
    }});
    mountApp(defineApp({id:"probe",pages:{start,read},initialPage:"start"}),{root:document.querySelector("main")});
  `},bundle:true,outfile:root+"/dist/probe.js"
});
for (const [name, permissions] of [["permitted",["storage"]], ["denied",[]]]) {
  const path = join(root, "manifest.json");
  await writeFile(path, JSON.stringify({id:"probe",name:{en:"Probe"},version:"1.0.0",permissions}));
  execFileSync("go", ["run","./cmd/lile-pack","-root",root,"-manifest",path,"-key",key,"-out",join("build",name+".lileapp")]);
}
