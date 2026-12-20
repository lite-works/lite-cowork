import {
  openPackage,
  readEntryBytes,
  PACKAGE_LIMITS,
} from "./reports/input-office";
import * as XLSX from "xlsx";
import Papa from "papaparse";

self.onmessage = async ({ data: file }: { data: File }) => {
  try {
    const data = await file.arrayBuffer();
    if (
      new Uint8Array(data)[0] === 80 &&
      /\.(xlsx|xlsm|xlsb|ods|docx)$/i.test(file.name)
    ) {
      const { zip } = await openPackage(new Uint8Array(data));
      if (/\.docx$/i.test(file.name)) {
        const entry = zip.file("word/document.xml");
        if (!entry) throw Error();
        const xml = await readEntryBytes(
          entry,
          entry.name,
          PACKAGE_LIMITS.maxEntryBytes,
        );
        postMessage({ xml: new TextDecoder().decode(xml) });
        return;
      }
    }
    if (/\.(xlsx?|xlsb|xlsm|ods)$/i.test(file.name)) {
      const book = XLSX.read(data, {
        type: "array",
        cellHTML: false,
        cellFormula: false,
      });
      let cells = 0;
      const sheets = book.SheetNames.map((name) => {
        const sheet = book.Sheets[name];
        const range = XLSX.utils.decode_range(sheet["!ref"] || "A1");
        cells += (range.e.r - range.s.r + 1) * (range.e.c - range.s.c + 1);
        if (cells > 2000000) throw Error();
        return {
          name,
          rows: XLSX.utils.sheet_to_json<string[]>(sheet, {
            header: 1,
            defval: "",
            raw: false,
            blankrows: false,
          }),
        };
      });
      postMessage(sheets);
    } else {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (text.includes("\0")) throw Error();
      const rows = /\.(csv|tsv)$/i.test(file.name)
        ? Papa.parse<string[]>(text, { skipEmptyLines: true }).data
        : text.split(/\r?\n/).map((line) => [line]);
      postMessage([{ name: file.name, rows }]);
    }
  } catch {
    postMessage([]);
  }
};
