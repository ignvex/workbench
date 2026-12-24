import { h } from "../lib/dom";
import { actions, button, errorLine, field, readMode, select, showError, syncMode, textarea } from "./shared";
import type { ToolContext, ToolHandle } from "./types";

export type TableData = string[][];

const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 512;
const MAX_ZIP_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_EXPANDED_BYTES = 64 * 1024 * 1024;
const MAX_TABLE_ROWS = 100_000;
const MAX_TABLE_COLUMNS = 2_000;
const MAX_TABLE_CELLS = 2_000_000;
const MAX_TABLE_CHARACTERS = 16 * 1024 * 1024;
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function assertTableSize(table: readonly (readonly string[])[]): void {
  if (table.length > MAX_TABLE_ROWS) throw new Error(`表格超过 ${MAX_TABLE_ROWS} 行限制`);
  let columns = 0;
  let cells = 0;
  let characters = 0;
  for (const row of table) {
    columns = Math.max(columns, row.length);
    cells += row.length;
    if (cells > MAX_TABLE_CELLS) throw new Error(`表格超过 ${MAX_TABLE_CELLS} 个单元格限制`);
    for (const cell of row) {
      characters += cell.length;
      if (characters > MAX_TABLE_CHARACTERS) throw new Error(`表格文本超过 ${MAX_TABLE_CHARACTERS} 字符限制`);
    }
  }
  if (columns > MAX_TABLE_COLUMNS) throw new Error(`表格超过 ${MAX_TABLE_COLUMNS} 列限制`);
}

export function parseDelimited(input: string, delimiter = ","): TableData {
  if (delimiter.length !== 1 || delimiter === "\r" || delimiter === "\n" || delimiter === '"') {
    throw new Error("分隔符必须是单个非换行、非双引号字符");
  }
  if (encoder.encode(input).length > MAX_TEXT_BYTES) throw new Error(`文本超过 ${MAX_TEXT_BYTES} 字节限制`);

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let afterQuote = false;

  const pushCell = (): void => {
    row.push(cell);
    cell = "";
    afterQuote = false;
    if (row.length > MAX_TABLE_COLUMNS) throw new Error(`表格超过 ${MAX_TABLE_COLUMNS} 列限制`);
  };
  const pushRow = (): void => {
    rows.push(row);
    row = [];
    if (rows.length > MAX_TABLE_ROWS) throw new Error(`表格超过 ${MAX_TABLE_ROWS} 行限制`);
  };

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i] ?? "";
    if (quoted) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else {
        cell += char;
      }
      continue;
    }

    if (afterQuote) {
      if (char === delimiter) {
        pushCell();
        continue;
      }
      if (char === "\r" || char === "\n") {
        if (char === "\r" && input[i + 1] === "\n") i += 1;
        pushCell();
        pushRow();
        continue;
      }
      throw new Error("CSV 引号结束后只能出现分隔符或换行");
    }

    if (char === '"') {
      if (cell !== "") throw new Error("CSV 字段中的双引号必须从字段开头开始并成对转义");
      quoted = true;
      continue;
    }
    if (char === delimiter) {
      pushCell();
      continue;
    }
    if (char === "\r" || char === "\n") {
      if (char === "\r" && input[i + 1] === "\n") i += 1;
      pushCell();
      pushRow();
      continue;
    }
    cell += char;
  }

  if (quoted) throw new Error("CSV 引号未闭合");
  if (afterQuote || cell !== "" || row.length > 0) {
    pushCell();
    pushRow();
  }
  return rows;
}

function quoteDelimited(value: string, delimiter: string): string {
  if (value.includes(delimiter) || /["\r\n]/u.test(value)) return `"${value.replaceAll('"', '""')}"`;
  return value;
}

export function serializeDelimited(table: readonly (readonly string[])[], delimiter = ","): string {
  if (delimiter.length !== 1 || delimiter === "\r" || delimiter === "\n" || delimiter === '"') {
    throw new Error("分隔符必须是单个非换行、非双引号字符");
  }
  assertTableSize(table);
  return table.map((row) => row.map((cell) => quoteDelimited(cell, delimiter)).join(delimiter)).join("\n");
}

function jsonScalar(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function jsonToTable(input: string): TableData {
  if (encoder.encode(input).length > MAX_TEXT_BYTES) throw new Error(`JSON 超过 ${MAX_TEXT_BYTES} 字节限制`);
  const value: unknown = JSON.parse(input);
  if (!Array.isArray(value)) throw new Error("JSON 必须是对象数组或二维数组");
  if (value.length === 0) return [];

  if (value.every((item) => Array.isArray(item))) {
    const table = value.map((item) => (item as unknown[]).map(jsonScalar));
    assertTableSize(table);
    return table;
  }

  if (!value.every((item) => item !== null && typeof item === "object" && !Array.isArray(item))) {
    throw new Error("JSON 数组中的元素必须全部是对象或全部是数组");
  }

  const records = value as Record<string, unknown>[];
  const headers: string[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    for (const key of Object.keys(record)) {
      if (!seen.has(key)) {
        seen.add(key);
        headers.push(key);
      }
    }
  }
  const table = [headers, ...records.map((record) => headers.map((key) => jsonScalar(record[key])))];
  assertTableSize(table);
  return table;
}

export function tableToJson(table: readonly (readonly string[])[]): string {
  assertTableSize(table);
  if (table.length === 0) return "[]";
  const sourceHeaders = table[0] ?? [];
  const used = new Set<string>();
  const headers = sourceHeaders.map((value, index) => {
    const base = value || `column${index + 1}`;
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    return candidate;
  });
  return JSON.stringify(
    table.slice(1).map((row) => Object.fromEntries(headers.map((header, index) => [header, row[index] ?? ""]))),
    null,
    2,
  );
}

export function selectTableColumns(table: readonly (readonly string[])[], columns: readonly number[]): TableData {
  assertTableSize(table);
  const unique = new Set<number>();
  for (const column of columns) {
    if (!Number.isInteger(column) || column < 0 || column >= MAX_TABLE_COLUMNS) throw new Error("列索引无效");
    if (unique.has(column)) throw new Error("列选择包含重复索引");
    unique.add(column);
  }
  return table.map((row) => columns.map((column) => row[column] ?? ""));
}

function decodeXmlText(value: string): string {
  return value.replace(/&#x([0-9a-f]+);|&#([0-9]+);|&(lt|gt|amp|quot|apos);/giu, (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return Number.isSafeInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10);
      return Number.isSafeInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (named === "lt") return "<";
    if (named === "gt") return ">";
    if (named === "amp") return "&";
    if (named === "quot") return '"';
    if (named === "apos") return "'";
    return match;
  });
}

function xmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function xmlAttribute(tag: string, name: string): string | undefined {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "iu");
  const match = pattern.exec(tag);
  const raw = match?.[1] ?? match?.[2];
  return raw === undefined ? undefined : decodeXmlText(raw);
}

function textElements(xml: string): string {
  let output = "";
  const withoutPhonetics = xml.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/giu, "").replace(/<rPh\b[^>]*\/>/giu, "");
  const pattern = /<t\b[^>]*\/>|<t\b[^>]*>([\s\S]*?)<\/t>/giu;
  for (const match of withoutPhonetics.matchAll(pattern)) {
    output += decodeXmlText((match[1] ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, "$1"));
  }
  return output;
}

export function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  const pattern = /<si\b[^>]*\/>|<si\b[^>]*>([\s\S]*?)<\/si>/giu;
  for (const match of xml.matchAll(pattern)) {
    strings.push(textElements(match[1] ?? ""));
    if (strings.length > MAX_TABLE_ROWS * 4) throw new Error("sharedStrings 数量过大");
  }
  return strings;
}

function columnFromReference(reference: string): number {
  const match = /^([A-Z]+)[1-9]\d*$/iu.exec(reference);
  if (!match) throw new Error(`无效单元格引用: ${reference}`);
  let value = 0;
  for (const char of (match[1] ?? "").toUpperCase()) {
    value = value * 26 + char.charCodeAt(0) - 64;
    if (value > MAX_TABLE_COLUMNS) throw new Error(`工作表超过 ${MAX_TABLE_COLUMNS} 列限制`);
  }
  return value - 1;
}

function extractElementText(xml: string, name: string): string | undefined {
  const pattern = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "iu");
  const match = pattern.exec(xml);
  return match ? decodeXmlText((match[1] ?? "").replace(/<[^>]+>/gu, "")) : undefined;
}

export function parseWorksheetXml(xml: string, sharedStrings: readonly string[] = []): TableData {
  const rows = new Map<number, string[]>();
  let maxRow = -1;
  const rowPattern = /<row\b([^>]*)\/>|<row\b([^>]*)>([\s\S]*?)<\/row>/giu;
  const cellPattern = /<c\b([^>]*)\/>|<c\b([^>]*)>([\s\S]*?)<\/c>/giu;
  let implicitRowIndex = 0;

  for (const rowMatch of xml.matchAll(rowPattern)) {
    const rowAttrs = rowMatch[1] ?? rowMatch[2] ?? "";
    const body = rowMatch[3] ?? "";
    const rowNumber = xmlAttribute(rowAttrs, "r");
    const rowIndex = rowNumber === undefined ? implicitRowIndex : Number(rowNumber) - 1;
    if (!Number.isSafeInteger(rowIndex) || rowIndex < 0 || rowIndex >= MAX_TABLE_ROWS) throw new Error("工作表行号超出限制");
    implicitRowIndex = rowIndex + 1;
    let sequentialColumn = 0;
    const row = rows.get(rowIndex) ?? [];

    for (const match of body.matchAll(cellPattern)) {
      const attrs = match[1] ?? match[2] ?? "";
      const cellBody = match[3] ?? "";
      const reference = xmlAttribute(attrs, "r");
      const columnIndex = reference ? columnFromReference(reference) : sequentialColumn;
      const type = xmlAttribute(attrs, "t") ?? "n";
      const rawValue = extractElementText(cellBody, "v") ?? "";
      let value = "";
      if (type === "inlineStr") value = textElements(cellBody);
      else if (type === "s") {
        if (!/^\d+$/u.test(rawValue)) throw new Error("sharedStrings 索引无效");
        const index = Number(rawValue);
        if (!Number.isSafeInteger(index) || index < 0 || index >= sharedStrings.length) throw new Error("sharedStrings 索引无效");
        value = sharedStrings[index] ?? "";
      } else if (type === "b") value = rawValue === "1" ? "TRUE" : rawValue === "0" ? "FALSE" : rawValue;
      else if (type === "str" || type === "e" || type === "d" || type === "n") value = rawValue;
      else value = rawValue;

      while (row.length <= columnIndex) row.push("");
      row[columnIndex] = value;
      sequentialColumn = columnIndex + 1;
    }
    rows.set(rowIndex, row);
    maxRow = Math.max(maxRow, rowIndex);
  }

  if (maxRow < 0) return [];
  const result: string[][] = [];
  for (let rowIndex = 0; rowIndex <= maxRow; rowIndex += 1) result.push(rows.get(rowIndex) ?? []);
  assertTableSize(result);
  return result;
}

function u16(view: DataView, offset: number): number {
  if (offset < 0 || offset + 2 > view.byteLength) throw new Error("ZIP 字段被截断");
  return view.getUint16(offset, true);
}

function u32(view: DataView, offset: number): number {
  if (offset < 0 || offset + 4 > view.byteLength) throw new Error("ZIP 字段被截断");
  return view.getUint32(offset, true);
}

function decodeZipName(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new Error("ZIP 文件名不是有效 UTF-8");
  }
}

async function inflateRaw(bytes: Uint8Array, expectedSize: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") throw new Error("当前浏览器不支持 XLSX deflate 解压");
  const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      const chunk = result.value;
      total += chunk.length;
      if (total > expectedSize || total > MAX_ZIP_ENTRY_BYTES) {
        await reader.cancel();
        throw new Error("ZIP 实际展开大小超过中央目录声明或安全限制");
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks);
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === "undefined") return bytes;
  try {
    const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return bytes;
  }
}

interface CentralEntry {
  readonly name: string;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localOffset: number;
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  if (bytes.length < 22) throw new Error("ZIP 过短，找不到中央目录");
  const start = Math.max(0, bytes.length - 22 - 0xffff);
  for (let offset = bytes.length - 22; offset >= start; offset -= 1) {
    if (bytes[offset] === 0x50 && bytes[offset + 1] === 0x4b && bytes[offset + 2] === 0x05 && bytes[offset + 3] === 0x06) return offset;
  }
  throw new Error("ZIP 找不到中央目录结束记录");
}

export async function readZip(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  if (bytes.length > MAX_FILE_BYTES) throw new Error(`XLSX 超过 ${MAX_FILE_BYTES} 字节限制`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(bytes);
  if (u16(view, eocd + 4) !== 0 || u16(view, eocd + 6) !== 0) throw new Error("不支持多磁盘 ZIP");
  const entriesOnDisk = u16(view, eocd + 8);
  const totalEntries = u16(view, eocd + 10);
  const centralSize = u32(view, eocd + 12);
  const centralOffset = u32(view, eocd + 16);
  if (entriesOnDisk !== totalEntries) throw new Error("ZIP 中央目录数量不一致");
  if (totalEntries > MAX_ZIP_ENTRIES) throw new Error(`ZIP 条目超过 ${MAX_ZIP_ENTRIES} 个限制`);
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) throw new Error("不支持 ZIP64，仅支持 ZIP 32 位格式");
  if (centralOffset + centralSize > eocd || centralOffset + centralSize > bytes.length) throw new Error("ZIP 中央目录范围无效");

  const central: CentralEntry[] = [];
  let cursor = centralOffset;
  let declaredExpanded = 0;
  for (let index = 0; index < totalEntries; index += 1) {
    if (u32(view, cursor) !== 0x02014b50) throw new Error("ZIP 中央目录签名无效");
    const flags = u16(view, cursor + 8);
    const method = u16(view, cursor + 10);
    const crc = u32(view, cursor + 16);
    const compressedSize = u32(view, cursor + 20);
    const uncompressedSize = u32(view, cursor + 24);
    const nameLength = u16(view, cursor + 28);
    const extraLength = u16(view, cursor + 30);
    const commentLength = u16(view, cursor + 32);
    const diskStart = u16(view, cursor + 34);
    const localOffset = u32(view, cursor + 42);
    if (flags & 0x0001) throw new Error("不支持加密 ZIP");
    if (diskStart !== 0) throw new Error("不支持多磁盘 ZIP");
    if (![0, 8].includes(method)) throw new Error(`不支持 ZIP 压缩方法 ${method}`);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) throw new Error("不支持 ZIP64 条目");
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) throw new Error(`ZIP 单条展开超过 ${MAX_ZIP_ENTRY_BYTES} 字节限制`);
    declaredExpanded += uncompressedSize;
    if (declaredExpanded > MAX_ZIP_EXPANDED_BYTES) throw new Error(`ZIP 总展开大小超过 ${MAX_ZIP_EXPANDED_BYTES} 字节限制`);
    const nameStart = cursor + 46;
    const next = nameStart + nameLength + extraLength + commentLength;
    if (next > centralOffset + centralSize || next > bytes.length) throw new Error("ZIP 中央目录条目被截断");
    const name = decodeZipName(bytes.subarray(nameStart, nameStart + nameLength));
    if (name.includes("\\") || name.startsWith("/") || name.split("/").includes("..")) throw new Error("ZIP 条目路径不安全");
    central.push({ name, method, crc, compressedSize, uncompressedSize, localOffset });
    cursor = next;
  }
  if (cursor !== centralOffset + centralSize) throw new Error("ZIP 中央目录长度不一致");

  const output = new Map<string, Uint8Array>();
  let actualExpanded = 0;
  for (const entry of central) {
    if (entry.localOffset + 30 > bytes.length || u32(view, entry.localOffset) !== 0x04034b50) throw new Error("ZIP 本地记录签名无效");
    const localFlags = u16(view, entry.localOffset + 6);
    const localMethod = u16(view, entry.localOffset + 8);
    const nameLength = u16(view, entry.localOffset + 26);
    const extraLength = u16(view, entry.localOffset + 28);
    if (localFlags & 0x0001 || localMethod !== entry.method) throw new Error("ZIP 本地记录与中央目录不一致");
    const dataStart = entry.localOffset + 30 + nameLength + extraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataStart > bytes.length || dataEnd > bytes.length) throw new Error("ZIP 压缩数据被截断");
    const compressed = bytes.subarray(dataStart, dataEnd);
    const expanded = entry.method === 0 ? bytes.slice(dataStart, dataEnd) : await inflateRaw(compressed, entry.uncompressedSize);
    if (expanded.length !== entry.uncompressedSize) throw new Error("ZIP 展开大小与中央目录声明不一致");
    if (crc32(expanded) !== entry.crc) throw new Error(`ZIP 条目 CRC 校验失败: ${entry.name}`);
    actualExpanded += expanded.length;
    if (actualExpanded > MAX_ZIP_EXPANDED_BYTES) throw new Error(`ZIP 总展开大小超过 ${MAX_ZIP_EXPANDED_BYTES} 字节限制`);
    if (output.has(entry.name)) throw new Error(`ZIP 包含重复条目: ${entry.name}`);
    output.set(entry.name, expanded);
  }
  return output;
}

function relationshipTarget(xml: string, relationshipId: string): string | undefined {
  const pattern = /<Relationship\b([^>]*)\/?\s*>/giu;
  for (const match of xml.matchAll(pattern)) {
    const attrs = match[1] ?? "";
    if (xmlAttribute(attrs, "Id") === relationshipId) return xmlAttribute(attrs, "Target");
  }
  return undefined;
}

function normalizeWorkbookTarget(target: string): string {
  const parts: string[] = [];
  const source = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
  for (const part of source.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) throw new Error("工作表关系路径越界");
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

export async function parseXlsx(bytes: Uint8Array): Promise<TableData> {
  const entries = await readZip(bytes);
  const workbookBytes = entries.get("xl/workbook.xml");
  const relsBytes = entries.get("xl/_rels/workbook.xml.rels");
  if (!workbookBytes || !relsBytes) throw new Error("XLSX 缺少 workbook.xml 或工作簿关系文件");
  const workbookXml = decoder.decode(workbookBytes);
  const relsXml = decoder.decode(relsBytes);
  const firstSheet = /<sheet\b([^>]*)\/?\s*>/iu.exec(workbookXml);
  if (!firstSheet) return [];
  const relationshipId = xmlAttribute(firstSheet[1] ?? "", "r:id");
  if (!relationshipId) throw new Error("第一工作表缺少关系 ID");
  const target = relationshipTarget(relsXml, relationshipId);
  if (!target) throw new Error("找不到第一工作表对应的关系目标");
  const sheetPath = normalizeWorkbookTarget(target);
  const sheetBytes = entries.get(sheetPath);
  if (!sheetBytes) throw new Error(`XLSX 缺少第一工作表: ${sheetPath}`);
  const sharedBytes = entries.get("xl/sharedStrings.xml");
  const shared = sharedBytes ? parseSharedStringsXml(decoder.decode(sharedBytes)) : [];
  return parseWorksheetXml(decoder.decode(sheetBytes), shared);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let crc = n;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    table[n] = crc >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function le16(value: number): Uint8Array {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff);
}

function le32(value: number): Uint8Array {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

interface ZipSource {
  readonly name: string;
  readonly bytes: Uint8Array;
}

async function createZip(files: readonly ZipSource[]): Promise<Uint8Array> {
  if (files.length > MAX_ZIP_ENTRIES) throw new Error("ZIP 条目数量过多");
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const name = encoder.encode(file.name);
    if (name.length > 0xffff || file.bytes.length > MAX_ZIP_ENTRY_BYTES) throw new Error("ZIP 条目过大");
    const compressedAttempt = await deflateRaw(file.bytes);
    const useDeflate = compressedAttempt.length < file.bytes.length;
    const payload = useDeflate ? compressedAttempt : file.bytes;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(file.bytes);
    const flags = 0x0800;
    const local = concatBytes([
      le32(0x04034b50), le16(20), le16(flags), le16(method), le16(0), le16(0), le32(crc),
      le32(payload.length), le32(file.bytes.length), le16(name.length), le16(0), name, payload,
    ]);
    localParts.push(local);
    centralParts.push(concatBytes([
      le32(0x02014b50), le16(20), le16(20), le16(flags), le16(method), le16(0), le16(0), le32(crc),
      le32(payload.length), le32(file.bytes.length), le16(name.length), le16(0), le16(0), le16(0), le16(0),
      le32(0), le32(offset), name,
    ]));
    offset += local.length;
  }

  const central = concatBytes(centralParts);
  const local = concatBytes(localParts);
  const eocd = concatBytes([
    le32(0x06054b50), le16(0), le16(0), le16(files.length), le16(files.length), le32(central.length),
    le32(local.length), le16(0),
  ]);
  return concatBytes([local, central, eocd]);
}

function columnName(index: number): string {
  let value = index + 1;
  let result = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result;
}

function worksheetXml(table: readonly (readonly (string | number | boolean | null | undefined)[])[]): string {
  if (table.length > MAX_TABLE_ROWS) throw new Error(`表格超过 ${MAX_TABLE_ROWS} 行限制`);
  const rows = table.map((row, rowIndex) => {
    if (row.length > MAX_TABLE_COLUMNS) throw new Error(`表格超过 ${MAX_TABLE_COLUMNS} 列限制`);
    const cells = row.map((value, columnIndex) => {
      const ref = `${columnName(columnIndex)}${rowIndex + 1}`;
      if (typeof value === "number" && Number.isFinite(value)) return `<c r="${ref}"><v>${String(value)}</v></c>`;
      if (typeof value === "boolean") return `<c r="${ref}" t="b"><v>${value ? "1" : "0"}</v></c>`;
      const text = value === null || value === undefined ? "" : String(value);
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(text)}</t></is></c>`;
    }).join("");
    return `<row r="${rowIndex + 1}">${cells}</row>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
}

export async function createXlsx(table: readonly (readonly (string | number | boolean | null | undefined)[])[]): Promise<Uint8Array> {
  const files: ZipSource[] = [
    {
      name: "[Content_Types].xml",
      bytes: encoder.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'),
    },
    {
      name: "_rels/.rels",
      bytes: encoder.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    },
    {
      name: "xl/workbook.xml",
      bytes: encoder.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      bytes: encoder.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    },
    { name: "xl/worksheets/sheet1.xml", bytes: encoder.encode(worksheetXml(table)) },
  ];
  return createZip(files);
}

function downloadBytes(bytes: Uint8Array, mime: string, filename: string, objectUrls: Map<string, number>): void {
  const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: mime }));
  const link = h("a", { attrs: { href: url, download: filename, "data-native": "" } });
  const timer = window.setTimeout(() => {
    URL.revokeObjectURL(url);
    objectUrls.delete(url);
  }, 1000);
  objectUrls.set(url, timer);
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
}

function renderPreview(parent: HTMLElement, table: readonly (readonly string[])[]): void {
  parent.replaceChildren();
  const previewRows = table.slice(0, 100);
  const maxColumns = Math.min(50, previewRows.reduce((max, row) => Math.max(max, row.length), 0));
  if (previewRows.length === 0) {
    parent.textContent = "没有数据";
    return;
  }
  const tableElement = h("table", { class: "tool-table" });
  const body = h("tbody");
  for (let rowIndex = 0; rowIndex < previewRows.length; rowIndex += 1) {
    const row = previewRows[rowIndex] ?? [];
    const rowElement = h("tr");
    for (let columnIndex = 0; columnIndex < maxColumns; columnIndex += 1) {
      const cell = document.createElement(rowIndex === 0 ? "th" : "td");
      cell.textContent = row[columnIndex] ?? "";
      rowElement.append(cell);
    }
    body.append(rowElement);
  }
  tableElement.append(body);
  parent.append(tableElement);
  if (table.length > 100 || maxColumns >= 50) parent.append(h("p", { class: "tool-field-hint" }, "预览最多显示前 100 行、50 列；导出仍使用完整已选数据。"));
}

type InputFormat = "csv" | "tsv" | "json" | "xlsx";
type ExportFormat = "csv" | "tsv" | "json" | "xlsx";

export default function createTableTool(ctx: ToolContext): ToolHandle {
  const root = h("section", { class: "tool-workspace" });
  const tabList = h("div", { class: "tool-row", attrs: { role: "tablist", "aria-label": "表格工作区" } });
  const panel = h("div", { class: "tool-panel" });
  const error = errorLine();
  const objectUrls = new Map<string, number>();
  let disposed = false;
  let sourceTable: TableData = [];
  let selectedColumns: number[] = [];
  type TabId = "convert" | "columns" | "export";
  let active: TabId = readMode(ctx, ["convert", "columns", "export"] as const, "convert");

  const currentTable = (): TableData => {
    if (sourceTable.length === 0) return [];
    return selectTableColumns(sourceTable, selectedColumns);
  };

  const setTable = (table: TableData): void => {
    assertTableSize(table);
    sourceTable = table.map((row) => [...row]);
    const maxColumns = sourceTable.reduce((max, row) => Math.max(max, row.length), 0);
    selectedColumns = Array.from({ length: maxColumns }, (_, index) => index);
  };

  const renderConvert = (): void => {
    panel.replaceChildren();
    const format = select([["csv", "CSV"], ["tsv", "TSV"], ["json", "JSON"], ["xlsx", "XLSX（本地 OOXML MVP）"]]);
    const input = textarea("粘贴 CSV / TSV / JSON，或选择本地 XLSX 文件", { rows: 14 });
    const fileInput = h("input", { class: "input", attrs: { type: "file", accept: ".csv,.tsv,.json,.xlsx,text/csv,text/tab-separated-values,application/json,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } }) as HTMLInputElement;
    const status = h("p", { class: "tool-field-hint", attrs: { "aria-live": "polite" } }, "支持 CSV、TSV、JSON 与 XLSX 第一工作表；文件只保存在当前页面内存中。XLSX 支持 ZIP32、store/deflate、sharedStrings 与常见单元格类型，不含公式计算、样式、宏和多工作表编辑。");
    const parseText = (): void => {
      try {
        const mode = format.value as InputFormat;
        if (mode === "xlsx") throw new Error("XLSX 请使用本地文件选择器导入");
        const table = mode === "json" ? jsonToTable(input.value) : parseDelimited(input.value, mode === "tsv" ? "\t" : ",");
        setTable(table);
        showError(error, "");
        status.textContent = `已载入 ${table.length} 行；数据仅保存在当前页面内存。`;
      } catch (caught) {
        showError(error, caught instanceof Error ? caught.message : String(caught));
      }
    };
    const parseButton = button("载入文本", parseText, "primary");
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      if (file.size > MAX_FILE_BYTES) {
        showError(error, `文件超过 ${MAX_FILE_BYTES} 字节限制`);
        fileInput.value = "";
        return;
      }
      void file.arrayBuffer().then(async (buffer) => {
        if (disposed || ctx.signal.aborted) return;
        const bytes = new Uint8Array(buffer);
        const lower = file.name.toLowerCase();
        try {
          let table: TableData;
          if (lower.endsWith(".xlsx")) {
            table = await parseXlsx(bytes);
            format.value = "xlsx";
          } else {
            const text = decoder.decode(bytes);
            if (lower.endsWith(".json")) {
              table = jsonToTable(text);
              format.value = "json";
            } else if (lower.endsWith(".tsv")) {
              table = parseDelimited(text, "\t");
              format.value = "tsv";
            } else {
              table = parseDelimited(text, ",");
              format.value = "csv";
            }
            input.value = text;
          }
          if (disposed || ctx.signal.aborted) return;
          setTable(table);
          showError(error, "");
          status.textContent = `已载入 ${file.name}：${table.length} 行；文件仅保存在当前页面内存。`;
        } catch (caught) {
          showError(error, caught instanceof Error ? caught.message : String(caught));
        }
      }).catch(() => showError(error, "读取文件失败"));
    });
    panel.append(field("输入格式", format), field("粘贴文本", input), field("本地文件", fileInput), actions(parseButton), status, error);
  };

  const renderColumns = (): void => {
    panel.replaceChildren();
    if (sourceTable.length === 0) {
      panel.append(h("p", { class: "tool-field-hint" }, "请先在“导入 / 转换”中载入表格数据。"));
      return;
    }
    const maxColumns = sourceTable.reduce((max, row) => Math.max(max, row.length), 0);
    const checks = h("div", { class: "tool-row" });
    const selected = new Set(selectedColumns);
    const preview = h("div", { class: "tool-output" });
    const update = (): void => renderPreview(preview, currentTable());
    for (let index = 0; index < maxColumns; index += 1) {
      const checkbox = h("input", { attrs: { type: "checkbox", ...(selected.has(index) ? { checked: "" } : {}) } }) as HTMLInputElement;
      const header = sourceTable[0]?.[index] || `列 ${index + 1}`;
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) selected.add(index);
        else selected.delete(index);
        selectedColumns = [...selected].sort((a, b) => a - b);
        update();
      });
      checks.append(h("label", { class: "tool-check" }, checkbox, h("span", {}, header)));
    }
    panel.append(h("p", { class: "tool-field-hint" }, "取消列后，预览和导出会排除对应列。"), checks, field("预览", preview));
    update();
  };

  const renderExport = (): void => {
    panel.replaceChildren();
    const format = select([["csv", "CSV"], ["tsv", "TSV"], ["json", "JSON"], ["xlsx", "XLSX（最小 OOXML 包）"]]);
    const note = h("p", { class: "tool-field-hint" }, "CSV/TSV/JSON/XLSX 均在本地生成。XLSX 导出为最小合法 OOXML 工作簿，仅一张工作表，不保存样式、公式、宏或原文件其它部件。");
    const exportButton = button("导出", () => {
      if (disposed || ctx.signal.aborted) return;
      try {
        const table = currentTable();
        if (table.length === 0) throw new Error("没有可导出的表格数据");
        const mode = format.value as ExportFormat;
        if (mode === "xlsx") {
          void createXlsx(table).then((bytes) => {
            if (!disposed && !ctx.signal.aborted) downloadBytes(bytes, XLSX_MIME, "table.xlsx", objectUrls);
          }).catch((caught) => showError(error, caught instanceof Error ? caught.message : String(caught)));
          return;
        }
        const text = mode === "json" ? tableToJson(table) : serializeDelimited(table, mode === "tsv" ? "\t" : ",");
        const mime = mode === "json" ? "application/json;charset=utf-8" : mode === "tsv" ? "text/tab-separated-values;charset=utf-8" : "text/csv;charset=utf-8";
        downloadBytes(encoder.encode(text), mime, `table.${mode}`, objectUrls);
        showError(error, "");
      } catch (caught) {
        showError(error, caught instanceof Error ? caught.message : String(caught));
      }
    }, "primary");
    panel.append(field("导出格式", format), actions(exportButton), note, error);
  };

  const render = (): void => {
    if (active === "convert") renderConvert();
    else if (active === "columns") renderColumns();
    else renderExport();
    for (const tab of tabList.querySelectorAll<HTMLButtonElement>('[role="tab"]')) tab.setAttribute("aria-selected", String(tab.dataset.tab === active));
    syncMode(active);
  };

  const tabs: ReadonlyArray<readonly [TabId, string]> = [["convert", "导入 / 转换"], ["columns", "列选择 / 预览"], ["export", "导出"]];
  for (const [id, label] of tabs) {
    const tab = button(label, () => {
      active = id;
      render();
    });
    tab.dataset.tab = id;
    tab.setAttribute("role", "tab");
    tabList.append(tab);
  }
  root.append(tabList, panel);
  render();

  const unmount = (): void => {
    if (disposed) return;
    disposed = true;
    sourceTable = [];
    selectedColumns = [];
    for (const [url, timer] of objectUrls) {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
    }
    objectUrls.clear();
    root.replaceChildren();
    ctx.signal.removeEventListener("abort", unmount);
  };
  ctx.signal.addEventListener("abort", unmount, { once: true });
  return { element: root, unmount };
}
