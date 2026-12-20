export type OfficeKind = 'docx' | 'pptx' | 'xlsx';
export type OfficeSafety = 'editable' | 'protected' | 'unsupported' | 'invalid' | 'oversized';

// These limits are intentionally checked against the actual decompressed stream,
// as ZIP metadata is attacker controlled.
const MAX_ARCHIVE = 32 * 1024 * 1024;
const MAX_TOTAL_INFLATED = 128 * 1024 * 1024;
const MAX_ENTRY_INFLATED = 32 * 1024 * 1024;
const MAX_ENTRIES = 4096;
const MAX_RATIO = 1000;
const MAX_XML_INSPECTION = 2 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: false });

type Entry = { name: string; method: number; flags: number; compressed: number; inflated: number; data: number; end: number };

function u16(b: Uint8Array, p: number) { return b[p] | (b[p + 1] << 8); }
function u32(b: Uint8Array, p: number) { return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0; }
function signature(b: Uint8Array, p: number, value: number) { return p >= 0 && p + 4 <= b.length && u32(b, p) === value; }

function safeName(name: string) {
  if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false;
  return name.split('/').every(part => part !== '..' && part !== '.');
}

async function inflate(entry: Entry, bytes: Uint8Array, capture: number): Promise<{ size: number; text: string }> {
  const source = bytes.subarray(entry.data, entry.end);
  if (entry.method === 0) {
    return { size: source.length, text: source.length <= capture ? decoder.decode(source) : '' };
  }
  const ds = new DecompressionStream('deflate-raw' as CompressionFormat);
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  const write = writer.write(source).then(() => writer.close());
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ENTRY_INFLATED || size > entry.inflated || size > capture && capture === MAX_XML_INSPECTION) {
        await reader.cancel();
        void write.catch(() => {});
        throw new RangeError(size > entry.inflated ? 'size mismatch' : 'oversized');
      }
      if (size <= capture) chunks.push(value);
    }
    await write;
  } catch (error) {
    void reader.cancel().catch(() => {});
    void write.catch(() => {});
    throw error;
  }
  if (size !== entry.inflated) throw new Error('size mismatch');
  const text = chunks.length ? decoder.decode(concat(chunks, size)) : '';
  return { size, text };
}

function concat(chunks: Uint8Array[], size: number) {
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

function findEnd(bytes: Uint8Array) {
  const min = Math.max(0, bytes.length - 22 - 65535);
  for (let p = bytes.length - 22; p >= min; p--) {
    if (signature(bytes, p, 0x06054b50) && p + 22 + u16(bytes, p + 20) === bytes.length) return p;
  }
  return -1;
}

export async function inspectOffice(bytes: Uint8Array, kind: OfficeKind): Promise<OfficeSafety> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 22) return 'invalid';
  if (bytes.byteLength > MAX_ARCHIVE) return 'oversized';
  const eocd = findEnd(bytes);
  if (eocd < 0) return 'invalid';
  const disk = u16(bytes, eocd + 4), cdDisk = u16(bytes, eocd + 6);
  const diskCount = u16(bytes, eocd + 8), count = u16(bytes, eocd + 10);
  const cdSize = u32(bytes, eocd + 12), cdOffset = u32(bytes, eocd + 16);
  if (disk || cdDisk || diskCount !== count || count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return 'unsupported';
  if (count > MAX_ENTRIES || cdOffset + cdSize !== eocd) return count > MAX_ENTRIES ? 'oversized' : 'invalid';
  const entries: Entry[] = [];
  const names = new Set<string>();
  let cursor = cdOffset, totalInflated = 0, protectedDoc = false, external = false;
  for (let i = 0; i < count; i++) {
    if (!signature(bytes, cursor, 0x02014b50) || cursor + 46 > eocd) return 'invalid';
    const madeBy = u16(bytes, cursor + 4), flags = u16(bytes, cursor + 8), method = u16(bytes, cursor + 10);
    const compressed = u32(bytes, cursor + 20), inflated = u32(bytes, cursor + 24);
    const nameLen = u16(bytes, cursor + 28), extraLen = u16(bytes, cursor + 30), commentLen = u16(bytes, cursor + 32);
    const startDisk = u16(bytes, cursor + 34), externalAttr = u32(bytes, cursor + 38), local = u32(bytes, cursor + 42);
    const next = cursor + 46 + nameLen + extraLen + commentLen;
    if (next > eocd || startDisk !== 0) return 'invalid';
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    if (!safeName(name) || names.has(name)) return 'unsupported';
    names.add(name);
    if ((flags & 1) !== 0) return 'protected';
    if ((flags & ~(0x0008 | 0x0800 | 0x0006)) !== 0) return 'unsupported';
    if (method !== 0 && method !== 8) return 'unsupported';
    if (inflated > MAX_ENTRY_INFLATED || totalInflated + inflated > MAX_TOTAL_INFLATED) return 'oversized';
    if (inflated > 0 && (compressed === 0 || inflated / compressed > MAX_RATIO)) return 'oversized';
    totalInflated += inflated;
    // Unix symlinks and DOS reparse/device entries are not ordinary package data.
    const platform = madeBy >>> 8, mode = externalAttr >>> 16, dos = externalAttr & 0xffff;
    if ((platform === 3 && (mode & 0xf000) === 0xa000) || (dos & 0x400) !== 0) return 'unsupported';
    if (/^_xmlsignatures\//i.test(name) || /(?:^|\/)(?:vbaProject\.bin|vbaData\.xml)$/i.test(name) || /(?:^|\/)signatures?\/[^/]+$/i.test(name)) protectedDoc = true;
    if (name.endsWith('/')) {
      if (inflated !== 0 || compressed !== 0) return 'invalid';
      cursor = next;
      continue;
    }
    if (!signature(bytes, local, 0x04034b50) || local + 30 > cdOffset) return 'invalid';
    const localFlags = u16(bytes, local + 6), localMethod = u16(bytes, local + 8);
    const localNameLen = u16(bytes, local + 26), localExtraLen = u16(bytes, local + 28);
    const localNameStart = local + 30, data = localNameStart + localNameLen + localExtraLen, end = data + compressed;
    if (data > cdOffset || end > cdOffset || localFlags !== flags || localMethod !== method) return 'invalid';
    const localName = decoder.decode(bytes.subarray(localNameStart, localNameStart + localNameLen));
    if (localName !== name) return 'invalid';
    if (!(flags & 8) && (u32(bytes, local + 18) !== compressed || u32(bytes, local + 22) !== inflated)) return 'invalid';
    entries.push({ name, method, flags, compressed, inflated, data, end });
    cursor = next;
  }
  if (cursor !== cdOffset + cdSize) return 'invalid';
  if (protectedDoc) return 'protected';
  const required = kind === 'docx' ? 'word/document.xml' : kind === 'pptx' ? 'ppt/presentation.xml' : 'xl/workbook.xml';
  if (!names.has(required)) return 'invalid';
  for (const entry of entries) {
    const lower = entry.name.toLowerCase();
    if (lower.endsWith('.xml') || lower.endsWith('.rels')) {
      if (entry.inflated > MAX_XML_INSPECTION) return 'oversized';
      let xml: string;
      try { xml = (await inflate(entry, bytes, MAX_XML_INSPECTION)).text; }
      catch (error) { return error instanceof RangeError && error.message === 'oversized' ? 'oversized' : 'invalid'; }
      if (/<(?:\w+:)?Relationship\b[^>]*\bTargetMode\s*=\s*["']External["']/i.test(xml)) external = true;
      if (/macroEnabled|vbaProject/i.test(xml)) protectedDoc = true;
      // openpyxl emits an empty workbookProtection element on ordinary workbooks.
      if (/<(?:\w+:)?(?:documentProtection|sheetProtection|fileSharing|modifyVerifier)\b/i.test(xml) ||
          /<(?:\w+:)?workbookProtection\s+[\w:.-]+\s*=/i.test(xml)) protectedDoc = true;
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return 'unsupported';
    }
  }
  if (protectedDoc) return 'protected';
  if (external) return 'unsupported';
  try {
    for (const entry of entries) {
      if (/\.(xml|rels)$/i.test(entry.name)) continue; // Already inflated and checked above.
      const inflated = await inflate(entry, bytes, 0);
      if (inflated.size !== entry.inflated) return 'invalid';
    }
  } catch (error) { return error instanceof RangeError ? 'oversized' : 'invalid'; }
  return 'editable';
}
