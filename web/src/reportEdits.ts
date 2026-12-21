import * as XLSX from "xlsx";
import Papa from "papaparse";
import { openPackage, PACKAGE_LIMITS, readEntryBytes } from "./reports/input-office";

export type ReportEdit = {
  file: string; sheet: string; row: number; column: number; before: string; after: string;
};

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const stale = "The original cell no longer matches. Preview the file again.";
const unsupported = "This workbook contains unsupported or active content. Edit it in a spreadsheet application.";

function safeText(value: string) {
  const normalized = value.normalize("NFKC").trimStart();
  return !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)
    && (!/^[=+@-]/.test(normalized) || number.test(normalized));
}

function editText(bytes: Uint8Array, name: string, edits: ReportEdit[]) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const preview = Papa.parse<string[]>(text, { skipEmptyLines: true });
  const delimiter = preview.meta.delimiter;
  const raw = Papa.parse<string[]>(text, { delimiter });
  check(!text.includes("\0") && !raw.errors.length && [",", "\t", ";", "|"].includes(delimiter),
    "Check the file encoding, quotes and delimiters.");
  const visible = raw.data.filter(row => row.length !== 1 || row[0] !== "");
  for (const edit of edits) {
    const row = visible[edit.row - 1];
    check(edit.sheet === name && row?.[edit.column - 1] === edit.before
      && preview.data[edit.row - 1]?.[edit.column - 1] === edit.before, stale);
    row[edit.column - 1] = edit.after;
  }
  check(raw.data.every(row => row.every(safeText)), "Formula-like text cannot be exported safely.");
  const output = Papa.unparse(raw.data, { delimiter, newline: preview.meta.linebreak });
  const reread = Papa.parse<string[]>(output, {skipEmptyLines:true});
  check(JSON.stringify(reread.data) === JSON.stringify(visible), "This change would alter the table layout.");
  return (bom ? "\ufeff" : "") + output;
}

function elements(xml: Document | Element, tag: string) {
  return Array.from(xml.getElementsByTagNameNS("*", tag));
}

async function editWorkbook(bytes: Uint8Array, edits: ReportEdit[]) {
  const {zip} = await openPackage(bytes);
  const budget = {used: 0};
  const documents = new Map<string, Document>();
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    check(/^(?:\[Content_Types\]\.xml|_rels\/\.rels|docProps\/(?:core|app|custom)\.xml|xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|styles\.xml|sharedStrings\.xml|metadata\.xml|calcChain\.xml|theme\/theme\d+\.xml|worksheets\/[^/]+\.xml))$/.test(entry.name), unsupported);
    const raw = await readEntryBytes(entry, entry.name, PACKAGE_LIMITS.maxEntryBytes, budget);
    const xml = new TextDecoder("utf-8", {fatal:true}).decode(raw);
    check(!/<!DOCTYPE|<!ENTITY/i.test(xml), unsupported);
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    check(!elements(doc,"parsererror").length && !elements(doc,"sheetProtection").length
      && !elements(doc,"workbookProtection").length, unsupported);
    for (const part of elements(doc,"Override")) {
      check(!/macroEnabled|vbaProject|activeX|macrosheet/i.test(part.getAttribute("ContentType") || ""), unsupported);
    }
    for (const rel of elements(doc,"Relationship")) {
      check(!rel.hasAttribute("TargetMode") && !/^(?:[a-z]+:|\/\/)/i.test(rel.getAttribute("Target") || ""), unsupported);
    }
    for (const tag of ["f","definedName","formula","formula1","formula2"]) {
      for (const f of elements(doc,tag)) {
        check(!/\||\[|\b(?:WEBSERVICE|HYPERLINK|DDE|EXEC|CALL|REGISTER|RTD|IMAGE|IMPORTXML|IMPORTDATA|INDIRECT|EVALUATE)\s*\(/i.test(f.textContent || ""), unsupported);
      }
    }
    if (entry.name === "xl/workbook.xml" || entry.name === "xl/_rels/workbook.xml.rels"
      || entry.name.startsWith("xl/worksheets/")) documents.set(entry.name,doc);
  }
  const workbook = documents.get("xl/workbook.xml");
  const rels = documents.get("xl/_rels/workbook.xml.rels");
  check(workbook && rels, unsupported);
  const book = XLSX.read(bytes, {type:"array",cellHTML:false,cellFormula:false});
  let count = 0;
  for (const name of new Set(edits.map(edit=>edit.sheet))) {
    const entry = elements(workbook,"sheet").filter(s=>s.getAttribute("name")===name);
    check(entry.length===1 && book.SheetNames.includes(name), stale);
    const id = entry[0].getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships","id");
    const matches = elements(rels,"Relationship").filter(r=>r.getAttribute("Id")===id);
    check(id && matches.length===1, unsupported);
    const target = matches[0].getAttribute("Target") || "";
    const path = target.startsWith("/") ? target.slice(1) : "xl/"+target;
    const doc = documents.get(path);
    check(doc && path.startsWith("xl/worksheets/"), unsupported);
    const sheet = book.Sheets[name];
    const range = XLSX.utils.decode_range(sheet["!ref"] || "A1");
    count += (range.e.r-range.s.r+1)*(range.e.c-range.s.c+1);
    check(count<=2_000_000, unsupported);
    // Header A retains the physical row number even when the preview skips blank rows.
    const rows = XLSX.utils.sheet_to_json<{__rowNum__: number} & Record<string,string>>(sheet,
      {header:"A",raw:false,blankrows:false,defval:""});
    const cells = new Map<string,Element>();
    for (const cell of elements(doc,"c")) {
      const address = cell.getAttribute("r");
      check(address && !cells.has(address), unsupported);
      cells.set(address,cell);
    }
    for (const edit of edits.filter(e=>e.sheet===name)) {
      const row = rows[edit.row-1];
      const c = range.s.c + edit.column-1;
      check(row && c<=range.e.c && row[XLSX.utils.encode_col(c)]===edit.before, stale);
      const address = XLSX.utils.encode_cell({c,r:row.__rowNum__});
      const cell = cells.get(address);
      check(cell && !elements(cell,"f").length && !cell.hasAttribute("cm")
        && !sheet["!merges"]?.some(m=>m.s.r<=row.__rowNum__ && m.e.r>=row.__rowNum__ && m.s.c<=c && m.e.c>=c),
        "Only existing, unmerged cells without formulas can be edited.");
      const ns = cell.namespaceURI;
      const original = sheet[address] as XLSX.CellObject;
      check(original && ["s","n","b"].includes(original.t),unsupported);
      if (original.t==="n" && edit.after!=="") {
        check(number.test(edit.after) && Number.isFinite(Number(edit.after)) && edit.after.replace(/\D/g,"").length<=15,
          "Enter a plain number with up to 15 digits for this numeric cell.");
        cell.setAttribute("t","n");
        const value = doc.createElementNS(ns,"v");
        value.textContent = edit.after;
        cell.replaceChildren(value);
      } else if (original.t==="b" && edit.after!=="") {
        check(/^(true|false)$/i.test(edit.after),"Enter TRUE or FALSE.");
        const value = doc.createElementNS(ns,"v");
        value.textContent = edit.after.toLowerCase()==="true" ? "1" : "0";
        cell.replaceChildren(value);
      } else {
        cell.setAttribute("t","inlineStr");
        const inline = doc.createElementNS(ns,"is");
        const text = doc.createElementNS(ns,"t");
        text.setAttributeNS("http://www.w3.org/XML/1998/namespace","xml:space","preserve");
        text.textContent = edit.after;
        inline.append(text);
        cell.replaceChildren(inline);
      }
    }
    zip.file(path,new XMLSerializer().serializeToString(doc));
  }
  const calc = elements(workbook,"calcPr")[0] || workbook.createElementNS(workbook.documentElement.namespaceURI,"calcPr");
  calc.setAttribute("fullCalcOnLoad","1");
  if (!calc.parentNode) workbook.documentElement.append(calc);
  zip.file("xl/workbook.xml",new XMLSerializer().serializeToString(workbook));
  return zip.generateAsync({type:"arraybuffer",compression:"DEFLATE"});
}

export async function applyReportEdits(files: File[], edits: ReportEdit[]): Promise<File[]> {
  check(files.length<=20 && files.reduce((sum,f)=>sum+f.size,0)<=16*1024*1024,"Choose up to 20 files totaling 16 MiB.");
  check(new Set(files.map(f=>f.name.toLowerCase())).size===files.length,"Rename duplicate files first.");
  const targets = new Set<string>();
  for (const e of edits) {
    check(e && files.some(f=>f.name===e.file) && typeof e.sheet==="string" && Number.isSafeInteger(e.row)
      && e.row>0 && Number.isSafeInteger(e.column) && e.column>0 && typeof e.before==="string"
      && typeof e.after==="string" && e.after.length<=32767 && safeText(e.after),"Invalid or unsafe cell edit.");
    const key = JSON.stringify([e.file,e.sheet,e.row,e.column]);
    check(!targets.has(key),"Review duplicate changes to the same cell.");
    targets.add(key);
  }
  const changed: File[] = [];
  for (const file of files) {
    const group = edits.filter(e=>e.file===file.name);
    if (!group.length) continue;
    check(/\.(?:csv|tsv|xlsx)$/i.test(file.name),"Only CSV, TSV and XLSX files can be edited.");
    const data = new Uint8Array(await file.arrayBuffer());
    const result = /\.xlsx$/i.test(file.name) ? await editWorkbook(data,group) : editText(data,file.name,group);
    if (group.some(e=>e.before!==e.after)) changed.push(new File([result],"edited-"+file.name,{type:file.type}));
  }
  return changed;
}
