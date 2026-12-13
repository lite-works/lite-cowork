import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { keyFor } from "./headers.js";

interface PositionedText {
  text: string;
  x: number;
  xEnd: number;
  y: number;
}

interface TextLine {
  y: number;
  items: PositionedText[];
}

interface HeaderColumn {
  key?: string;
  label: string;
  x: number;
  xEnd: number;
}

const maximumPages = 200;
const maximumTextItems = 200_000;
const maximumExtractedCharacters = 5_000_000;
const maximumOcrOutput = 20_000_000;

async function runLocalOcr(buffer: Buffer, inputKind: "pdf" | "png" | "jpeg"): Promise<PositionedText[][]> {
  const python = process.env.CELLAR_OCR_PYTHON;
  const worker = process.env.CELLAR_OCR_WORKER;
  const models = process.env.CELLAR_OCR_MODELS;
  if (!python || !worker || !models || !existsSync(python) || !existsSync(worker) || !existsSync(models))
    throw new Error(
      "Local OCR is unavailable for this scanned report. Use a supported text PDF or install the OCR runtime. / 本机无法识别此扫描报表。请改用可选择文本的 PDF，或安装 OCR 运行时。",
    );

  return await new Promise((resolve, reject) => {
    const child = spawn(python, [worker, inputKind], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
        WINDIR: process.env.WINDIR ?? "C:\\Windows",
        TEMP: process.env.TEMP ?? "",
        TMP: process.env.TMP ?? "",
        PATH: process.env.PATH ?? "",
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        ProgramFiles: process.env.ProgramFiles,
        CELLAR_OCR_MODELS: models,
        LILE_ORDERING_WORKERS_DIR: process.env.LILE_ORDERING_WORKERS_DIR,
        PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK: "True",
      },
    });
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Local OCR timed out. Try a smaller or clearer scan. / 本机 OCR 超时。请尝试较小或更清晰的扫描件。"));
    }, 600_000);
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > maximumOcrOutput) {
        child.kill();
        clearTimeout(timer);
        reject(new Error("Local OCR returned too much text."));
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", () => {
      clearTimeout(timer);
      reject(new Error("The configured local OCR runtime could not start."));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error("Local OCR could not process this scan. Check its image quality and format. / 本机 OCR 无法处理此扫描件。请检查图像质量和格式。"));
        return;
      }
      try {
        const decoded = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          pages?: unknown;
        };
        if (!Array.isArray(decoded.pages) || decoded.pages.length > 20)
          throw new Error("Invalid OCR output");
        const pages = decoded.pages.map((page) => {
          if (!Array.isArray(page)) throw new Error("Invalid OCR output");
          return page.map((item): PositionedText => {
            if (
              typeof item !== "object" || item === null ||
              typeof item.text !== "string" || item.text.length > 500 ||
              !Number.isFinite(item.x) || !Number.isFinite(item.xEnd) ||
              !Number.isFinite(item.y) || item.x < 0 || item.xEnd < item.x ||
              item.xEnd > 100_000 || item.y > 0 || item.y < -100_000 ||
              !Number.isFinite(item.confidence) || item.confidence < 0.8 || item.confidence > 1
            ) throw new Error("OCR confidence was too low or its positions were invalid");
            return { text: item.text, x: item.x, xEnd: item.xEnd, y: item.y };
          });
        });
        resolve(pages);
      } catch {
        reject(new Error("Local OCR confidence was too low or text positions were invalid. Use a clearer scan. / 本机 OCR 置信度过低或文本位置无效。请尝试更清晰的扫描件。"));
      }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(buffer);
  });
}

function extractRows(pages: PositionedText[][]) {
  const rows: unknown[][] = [];
  let activeColumns: HeaderColumn[] | undefined;
  let activeSignature: string[] | undefined;
  let foundHeader = false;
  for (const items of pages) {
    for (const line of groupLines(items)) {
      const detectedColumns = headerColumns(line);
      const detectedKeys = detectedColumns.map((column) => column.key);
      if (detectedKeys.includes("sku") && detectedKeys.includes("asOf")) {
        if (
          detectedColumns.some((column) => column.key) &&
          new Set(detectedKeys.filter(Boolean)).size !==
            detectedKeys.filter(Boolean).length
        )
          throw new Error("PDF table has duplicate columns in its header.");
        const signature = headerSignature(detectedColumns);
        if (
          activeSignature &&
          (signature.length !== activeSignature.length ||
            signature.some((key, index) => key !== activeSignature![index]))
        )
          throw new Error("PDF table has inconsistent columns between pages.");
        activeColumns = detectedColumns;
        activeSignature = signature;
        if (!foundHeader) {
          rows.push(detectedColumns.map((column) => column.label));
          foundHeader = true;
        }
        continue;
      }
      if (!activeColumns) continue;

      const cells = cellsForLine(line, activeColumns);
      const skuIndex = activeColumns.findIndex((column) => column.key === "sku");
      const sku = cells[skuIndex]?.trim() ?? "";
      if (sku) {
        if (!/^[a-zA-Z0-9_-]{1,40}$/.test(sku))
          throw new Error("PDF contains a product row with an invalid Product ID.");
        rows.push(cells);
      } else if (cells.filter(Boolean).length >= 2) {
        throw new Error("PDF contains a product row without a Product ID.");
      }
    }
  }
  return foundHeader ? rows : undefined;
}

function normalizedRows(rows: unknown[][]) {
  return rows.map((row) => row.map((value) => String(value ?? "").trim().replace(/\s+/gu, " ")));
}

function groupLines(items: PositionedText[]) {
  const lines: TextLine[] = [];
  for (const item of items.sort((a, b) => b.y - a.y || a.x - b.x)) {
    const line = lines.at(-1);
    if (line && Math.abs(line.y - item.y) <= 2.5) {
      line.items.push(item);
      line.y =
        line.items.reduce((sum, entry) => sum + entry.y, 0) / line.items.length;
    } else {
      lines.push({ y: item.y, items: [item] });
    }
  }
  return lines;
}

function headerColumns(line: TextLine): HeaderColumn[] {
  const items = [...line.items].sort((a, b) => a.x - b.x);
  const columns: HeaderColumn[] = [];
  let pendingUnknown: PositionedText[] = [];
  const flushUnknown = () => {
    if (!pendingUnknown.length) return;
    const first = pendingUnknown[0];
    const last = pendingUnknown[pendingUnknown.length - 1];
    columns.push({
      label: pendingUnknown.map((item) => item.text.trim()).join(" "),
      x: first.x,
      xEnd: last.xEnd,
    });
    pendingUnknown = [];
  };

  let index = 0;
  while (index < items.length) {
    let matched: { key: string; end: number } | undefined;
    for (let end = Math.min(items.length, index + 8); end > index; end -= 1) {
      const key = keyFor(items.slice(index, end).map((item) => item.text).join(" "));
      if (key) {
        matched = { key, end };
        break;
      }
    }
    if (matched) {
      flushUnknown();
      const span = items.slice(index, matched.end);
      columns.push({
        key: matched.key,
        label: span.map((item) => item.text.trim()).join(" "),
        x: span[0].x,
        xEnd: span[span.length - 1].xEnd,
      });
      index = matched.end;
      continue;
    }

    const item = items[index];
    const previous = pendingUnknown[pendingUnknown.length - 1];
    if (previous && item.x - previous.xEnd > 12) flushUnknown();
    pendingUnknown.push(item);
    index += 1;
  }
  flushUnknown();
  return columns.sort((a, b) => a.x - b.x);
}

function cellsForLine(line: TextLine, columns: HeaderColumn[]) {
  const cells = Array.from({ length: columns.length }, () => [] as string[]);
  for (const item of line.items) {
    for (let index = 0; index < columns.length; index += 1) {
      const next = columns[index + 1];
      const midpoint = next ? (columns[index].x + next.x) / 2 : Infinity;
      if (item.x >= columns[index].x - 3 && item.x < midpoint) {
        cells[index].push(item.text.trim());
        break;
      }
    }
  }
  return cells.map((parts) => parts.filter(Boolean).join(" "));
}

function headerSignature(columns: HeaderColumn[]) {
  return columns.map(
    (column) =>
      column.key ?? `unknown:${column.label.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")}`,
  );
}

/** Extract aligned, selectable-text tables from a local PDF. Scanned PDFs need OCR. */
export async function readPdfTable(buffer: Buffer) {
  const loading = getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0,
  });
  let document: Awaited<ReturnType<typeof getDocument>["promise"]>;
  try {
    document = await loading.promise;
  } catch {
    try {
      await loading.destroy();
    } catch {
      // Keep malformed-PDF internals out of the user-facing import error.
    }
    throw new Error("Could not read this PDF. Check that it is a valid, unprotected document.");
  }

  try {
    if (document.numPages > maximumPages)
      throw new Error(`PDF exceeds the ${maximumPages}-page limit.`);

    const pages: PositionedText[][] = [];
    const pagesWithImages: boolean[] = [];
    let extractedCharacters = 0;
    let extractedItems = 0;
    let extractedOperations = 0;

    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      try {
        const viewport = page.getViewport({ scale: 1, rotation: 0 });
        const operators = await page.getOperatorList();
        extractedOperations += operators.fnArray.length;
        if (extractedOperations > maximumTextItems)
          throw new Error("PDF contains too many page operations to inspect safely.");
        pagesWithImages.push(
          operators.fnArray.some((operation) =>
            [
              OPS.paintImageXObject,
              OPS.paintInlineImageXObject,
              OPS.paintImageMaskXObject,
              OPS.paintImageMaskXObjectGroup,
              OPS.paintInlineImageXObjectGroup,
              OPS.paintImageXObjectRepeat,
              OPS.paintImageMaskXObjectRepeat,
            ].includes(operation),
          ),
        );
        const stream = page
          .streamTextContent({ includeMarkedContent: false })
          .getReader();
        const items: PositionedText[] = [];
        try {
          while (true) {
            const { value, done } = await stream.read();
            if (done) break;
            for (const entry of value.items) {
              if (!("str" in entry) || !entry.str.trim()) continue;
              extractedItems += 1;
              if (extractedItems > maximumTextItems)
                throw new Error("PDF contains too many text items to import.");
              extractedCharacters += entry.str.length;
              if (extractedCharacters > maximumExtractedCharacters)
                throw new Error("PDF contains too much selectable text to import.");

              const [startX, startY] = viewport.convertToViewportPoint(
                entry.transform[4],
                entry.transform[5],
              );
              const baselineLength = Math.hypot(
                entry.transform[0],
                entry.transform[1],
              );
              const scale = baselineLength > 0 ? entry.width / baselineLength : 0;
              const [endX] = viewport.convertToViewportPoint(
                entry.transform[4] + entry.transform[0] * scale,
                entry.transform[5] + entry.transform[1] * scale,
              );
              items.push({
                text: entry.str,
                x: Math.min(startX, endX),
                xEnd: Math.max(startX, endX),
                y: -startY,
              });
            }
          }
        } catch (error) {
          await stream.cancel(error).catch(() => undefined);
          throw error;
        } finally {
          stream.releaseLock();
        }
        pages.push(items);
      } finally {
        page.cleanup();
      }
    }

    let rows = extractRows(pages);
    let wasOcr = false;
    const containsImages = pagesWithImages.some(Boolean);
    if (!rows || containsImages) {
      const ocrPages = await runLocalOcr(buffer, "pdf");
      const ocrRows = extractRows(ocrPages);
      if (rows && ocrRows && JSON.stringify(normalizedRows(rows)) !== JSON.stringify(normalizedRows(ocrRows)))
        throw new Error(
          "This mixed text/image PDF produced different text and OCR tables. Resolve the source or upload separate reports. / 此 PDF 同时含文本和图像，文本提取与 OCR 表格不一致。请检查原文件或拆分报表后再上传。",
        );
      rows = rows ?? ocrRows;
      wasOcr = true;
    }
    if (!rows)
      throw new Error(
        "PDF table header not found. Required: Product ID / SKU and Report Date.",
      );
    if (rows.length === 1)
      throw new Error(wasOcr ? "OCR found no product rows to import." : "PDF table contains no selectable product rows.");
    return { rows, sheetName: wasOcr ? "PDF (OCR · review required)" : "PDF", ocr: wasOcr };
  } finally {
    try {
      await loading.destroy();
    } catch {
      // The parser result or validation error is more useful than teardown detail.
    }
  }
}

/** OCR a single PNG/JPEG locally, then use the same positioned table parser. */
export async function readImageTable(buffer: Buffer, format: "png" | "jpeg") {
  if (buffer.length === 0 || buffer.length > 5_000_000)
    throw new Error("Image input is empty or exceeds the 5 MB limit.");
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpegSignature = Buffer.from([0xff, 0xd8, 0xff]);
  if (format === "png" ? !buffer.subarray(0, 8).equals(pngSignature) : !buffer.subarray(0, 3).equals(jpegSignature))
    throw new Error("Image extension and file signature do not match.");
  const pages = await runLocalOcr(buffer, format);
  const rows = extractRows(pages);
  if (!rows)
    throw new Error("Image table header not found. Required: Product ID / SKU and Report Date.");
  if (rows.length === 1)
    throw new Error("OCR found no product rows to import.");
  return { rows, sheetName: `Image (${format.toUpperCase()} OCR · review required)`, ocr: true };
}
