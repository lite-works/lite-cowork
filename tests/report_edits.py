"""Regression checks for in-memory report edits using synthetic data in Edge."""
from pathlib import Path
import subprocess
import tempfile

from playwright.sync_api import sync_playwright

WEB = Path(__file__).resolve().parents[1] / "web"
BUNDLE = """
import {build} from "esbuild";
await build({
  stdin: {
    contents: 'export * from "./src/reportEdits.ts"; export * as X from "xlsx";',
    resolveDir: process.cwd()
  },
  bundle: true, format: "iife", globalName: "Tester", outfile: process.argv[1]
});
"""
TEST = r"""async()=>{
 const {X,applyReportEdits:go}=Tester;
 const sheet=X.utils.aoa_to_sheet([["Item","Amount"],[],["Apple",2,{t:"n",v:6,f:"D4*3"}]],{origin:'C2'})
 sheet["!ref"]="C2:E4"; const book=X.utils.book_new()
 X.utils.book_append_sheet(book,sheet,"Store")
 X.utils.book_append_sheet(book,X.utils.aoa_to_sheet([["Second"]]),"Extra")
 const xlsx=()=>new File([X.write(book,{type:"array",bookType:"xlsx",bookSST:true})],"report.xlsx")
 const orig=xlsx();
 const csv=new File(["\ufeffid,notes\r\n\r\n1,\"Big, red\"\r\n"],"a.csv")
 const tsv=new File(["id\tname\n1\tvalue"],"b.tsv")
 const ed=(file,sheet,row,column,before,after)=>({file:file.name,sheet,row,column,before,after})
 let changes=[ed(orig,"Store",2,1,"Apple","Orange & æ¢¨"),ed(orig,"Store",2,2,"2","4"),ed(csv,csv.name,2,2,"Big, red","Quoted, value"),ed(tsv,tsv.name,2,2,"value","updated")]
 const files=await go([orig,csv,tsv],changes)
 const result=X.read(await files[0].arrayBuffer(),{type:"array"})
 const s=result.Sheets.Store
 const check=x=>{if(!x)throw Error("assertion failed")}
 check(files.map(f=>f.name).join(",")==="edited-report.xlsx,edited-a.csv,edited-b.tsv")
 check(X.read(await orig.arrayBuffer(),{type:"array"}).Sheets.Store.C4.v==="Apple")
 check(s.C4.v==="Orange & æ¢¨" && s.D4.v===4 && s.E4.f==="D4*3" && result.Sheets.Extra.A1.v==="Second")
 check((await files[1].text()).includes('"Quoted, value"') && (await files[2].text()).includes('1\tupdated'))
 check((await go([csv],[{...changes[2],after:'Big, red'}])).length===0)
 let rejected=0
 for(const list of [[changes[0],changes[0]],[ed(orig,"Store",2,3,"6","20")],[{...changes[0],before:"wrong"}],[{...changes[0],row:3}],[{...changes[2],after:" =cmd"}],[{...changes[3],after:"@SUM(A1)"}]]){
 try{await go([orig,csv,tsv],list)}catch(e){rejected++}
 }
 check(rejected===6)
 sheet.E4.f='WEBSERVICE("https://example.invalid/")'
 try{await go([xlsx()],[changes[0]])}catch(e){rejected++}
 check(rejected===7)
 return {names:files.map(f=>f.name),rejected}
}"""


def main():
    with tempfile.TemporaryDirectory() as temp, sync_playwright() as playwright:
        bundle = Path(temp) / "report-edits.js"
        subprocess.run(["node", "--input-type=module", "-e", BUNDLE, str(bundle)], cwd=WEB, check=True)
        browser = playwright.chromium.launch(channel="msedge", headless=True)
        try:
            page = browser.new_page()
            page.add_script_tag(path=str(bundle))
            print(page.evaluate(TEST))
        finally:
            browser.close()


if __name__ == "__main__":
    main()
