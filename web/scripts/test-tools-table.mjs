import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "node_modules", ".cache", "wb-tools-table");
await mkdir(outDir, { recursive: true });
await build({
  configFile: false,
  root,
  logLevel: "silent",
  build: {
    ssr: "src/tools/tools-table.ts",
    outDir,
    emptyOutDir: true,
    minify: false,
    rollupOptions: { output: { entryFileNames: "table.mjs" } },
  },
});

const mod = await import(pathToFileURL(join(outDir, "table.mjs")).href);

assert.deepEqual(mod.parseDelimited('name,note\r\nAlice,"hello\nworld"\r\nBob,"a""b"'), [
  ["name", "note"],
  ["Alice", "hello\nworld"],
  ["Bob", 'a"b'],
]);
assert.deepEqual(mod.parseDelimited("a\tb\n1\t2", "\t"), [["a", "b"], ["1", "2"]]);
assert.throws(() => mod.parseDelimited('a,b\n1,"oops'), /未闭合/u);
assert.throws(() => mod.parseDelimited('a,b\n1,x"y'), /引号/u);
assert.equal(
  mod.serializeDelimited([["a", "b"], ["x,y", 'a"b'], ["line\nnext", ""]]),
  'a,b\n"x,y","a""b"\n"line\nnext",',
);

const fromJson = mod.jsonToTable('[{"id":1,"name":"Ada","extra":true},{"id":2,"name":"Lin"}]');
assert.deepEqual(fromJson, [["id", "name", "extra"], ["1", "Ada", "true"], ["2", "Lin", ""]]);
assert.equal(
  mod.tableToJson([["id", "name"], ["1", "Ada"], ["2", "Lin"]]),
  '[\n  {\n    "id": "1",\n    "name": "Ada"\n  },\n  {\n    "id": "2",\n    "name": "Lin"\n  }\n]',
);
assert.equal(
  mod.tableToJson([["a", "a_2", "a"], ["v0", "v1", "v2"]]),
  '[\n  {\n    "a": "v0",\n    "a_2": "v1",\n    "a_3": "v2"\n  }\n]',
);
assert.deepEqual(
  mod.selectTableColumns([["a", "b", "c"], ["1", "2", "3"]], [2, 0]),
  [["c", "a"], ["3", "1"]],
);

const workbook = await mod.createXlsx([
  ["Name", "Count", "Enabled"],
  ["Alice", 3, true],
  ["Bob", 4.5, false],
]);
assert.ok(workbook.length > 500);
const entries = await mod.readZip(workbook);
for (const required of [
  "[Content_Types].xml",
  "_rels/.rels",
  "xl/workbook.xml",
  "xl/_rels/workbook.xml.rels",
  "xl/worksheets/sheet1.xml",
]) {
  assert.ok(entries.has(required), `missing ${required}`);
}
const sheetXml = new TextDecoder().decode(entries.get("xl/worksheets/sheet1.xml"));
assert.match(sheetXml, /<worksheet/u);
assert.match(sheetXml, /inlineStr/u);
assert.match(sheetXml, /t="b"/u);
assert.deepEqual(
  await mod.parseXlsx(workbook),
  [["Name", "Count", "Enabled"], ["Alice", "3", "TRUE"], ["Bob", "4.5", "FALSE"]],
);

const sharedStrings = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4"><si/><si><t>Shared</t></si><si><r><t>rich</t></r><r><t> text</t></r></si><si><t>base</t><rPh><t>phonetic</t></rPh></si></sst>';
assert.deepEqual(mod.parseSharedStringsXml(sharedStrings), ["", "Shared", "rich text", "base"]);
const sheetWithShared = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"/><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="str"><v>plain</v></c><c r="E1" t="b"><v>1</v></c><c r="F1"><v>42.25</v></c></row><row r="2"><c t="inlineStr"><is><t>implicit A2</t></is></c><c><v>7</v></c></row></sheetData></worksheet>';
assert.deepEqual(
  mod.parseWorksheetXml(sheetWithShared, mod.parseSharedStringsXml(sharedStrings)),
  [["", "Shared", "rich text", "plain", "TRUE", "42.25"], ["implicit A2", "7"]],
);
assert.throws(
  () => mod.parseWorksheetXml('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v></v></c></row></sheetData></worksheet>', ["wrong"]),
  /sharedStrings/u,
);

const badZip = workbook.slice();
badZip[0] = 0;
await assert.rejects(() => mod.readZip(badZip), /ZIP|签名|目录/u);
await assert.rejects(() => mod.readZip(new Uint8Array(10)), /ZIP|目录/u);

function findEocd(bytes) {
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 22 - 0xffff); offset -= 1) {
    if (bytes[offset] === 0x50 && bytes[offset + 1] === 0x4b && bytes[offset + 2] === 0x05 && bytes[offset + 3] === 0x06) return offset;
  }
  throw new Error("EOCD missing in fixture");
}

const zip64Sentinel = workbook.slice();
const zip64View = new DataView(zip64Sentinel.buffer, zip64Sentinel.byteOffset, zip64Sentinel.byteLength);
const zip64Eocd = findEocd(zip64Sentinel);
zip64View.setUint32(zip64Eocd + 12, 0xffffffff, true);
await assert.rejects(() => mod.readZip(zip64Sentinel), /ZIP64/u);

const tooManyEntries = workbook.slice();
const tooManyView = new DataView(tooManyEntries.buffer, tooManyEntries.byteOffset, tooManyEntries.byteLength);
const tooManyEocd = findEocd(tooManyEntries);
tooManyView.setUint16(tooManyEocd + 8, 513, true);
tooManyView.setUint16(tooManyEocd + 10, 513, true);
await assert.rejects(() => mod.readZip(tooManyEntries), /条目超过/u);

const oversizedEntry = workbook.slice();
const oversizedView = new DataView(oversizedEntry.buffer, oversizedEntry.byteOffset, oversizedEntry.byteLength);
const oversizedEocd = findEocd(oversizedEntry);
const centralOffset = oversizedView.getUint32(oversizedEocd + 16, true);
oversizedView.setUint32(centralOffset + 24, 16 * 1024 * 1024 + 1, true);
await assert.rejects(() => mod.readZip(oversizedEntry), /单条展开超过/u);

const crcCorrupt = workbook.slice();
const crcView = new DataView(crcCorrupt.buffer, crcCorrupt.byteOffset, crcCorrupt.byteLength);
const crcEocd = findEocd(crcCorrupt);
const crcCentral = crcView.getUint32(crcEocd + 16, true);
crcView.setUint32(crcCentral + 16, (crcView.getUint32(crcCentral + 16, true) ^ 1) >>> 0, true);
await assert.rejects(() => mod.readZip(crcCorrupt), /CRC/u);

console.log("table workspace tests passed: CSV/TSV/JSON, ZIP32 OOXML write/read, sharedStrings, cell types and ZIP safety limits");
