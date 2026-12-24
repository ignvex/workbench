import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const result = await build({
  configFile: false, root, logLevel: "silent",
  build: { ssr: "src/tools/tools-text-workspace.ts", write: false, minify: false },
});
const code = result.output.find((entry) => entry.type === "chunk" && entry.isEntry).code;
const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
assert.equal(typeof mod.default, "function");
assert.equal(mod.formatSql("select a,b from users where id=1"), "SELECT a, b\nFROM users\nWHERE id=1");
assert.equal(mod.formatSql("select 'it''s from',`where` /* and */ from t -- select\nwhere id>=1;"),
  "SELECT 'it''s from', `where` /* and */\nFROM t -- select\nWHERE id>=1;");
assert.throws(() => mod.formatSql("select (1"), /括号/);
assert.throws(() => mod.formatSql("select 'oops"), /未闭合/);
assert.deepEqual(mod.parseCsv('a,b,\r\n"x,y","z""w",\r\n'), [["a", "b", ""], ["x,y", 'z"w', ""]]);
assert.deepEqual(mod.parseCsv('""'), [[""]]);
const rows = [{ name: "Alice", note: 'x,"hello"\r\nworld' }, { name: "李", note: "" }];
assert.deepEqual(JSON.parse(mod.csvToJson(mod.jsonToCsv(JSON.stringify(rows)))), rows);
assert.equal(JSON.parse(mod.csvToJson("\ufeff__proto__\nx"))[0].__proto__, "x");
assert.equal(mod.jsonToCsv('[{"a":"x,y","b":"line\\nnext"}]'), 'a,b\n"x,y","line\nnext"');
assert.throws(() => mod.parseCsv('a\n"unterminated'), /未闭合/);
assert.throws(() => mod.parseCsv('"ok"oops'), /引号/);
assert.throws(() => mod.csvToJson("a,a\nx,y"), /重复/);
assert.throws(() => mod.csvToJson("a,b\nx"), /列数/);
assert.throws(() => mod.jsonToCsv("[null]"), /对象数组/);
assert.equal(mod.transformText("a\nb\na", "dedupe"), "a\nb");
assert.equal(mod.transformText("a😀", "reverse"), "😀a");
assert.equal(mod.convertName("HTTPServer-id test", "camel"), "httpServerIdTest");
assert.equal(mod.convertName("userID", "constant"), "USER_ID");
assert.deepEqual(mod.textStatistics("😀 hi\n!"), { characters: 6, charactersNoSpaces: 4, words: 3, lines: 2, bytes: 9 });
assert.deepEqual(mod.markdownBlocks("# 标题\n- item\n```html\n<img onerror=x>\n```"), [
  { tag: "h1", text: "标题" }, { tag: "li", text: "item" }, { tag: "pre", text: "<img onerror=x>" },
]);
assert.doesNotMatch(code, /\.innerHTML\s*=|insertAdjacentHTML\(/u);
for (const convert of [mod.xmlToJson, mod.formatXml]) assert.throws(() => convert("<!DOCTYPE x><x/>"), /DTD/);
// Node 没有 DOMParser；模拟浏览器解析失败及元素树，验证两个分支。
const leaf = (text) => ({ tagName: "item", attributes: [], children: [], childNodes: [{ nodeType: 3, nodeValue: text }] });
globalThis.DOMParser = class {
  parseFromString(source, type) {
    assert.equal(type, "application/xml");
    const documentElement = { tagName: "root", attributes: [{ name: "id", value: "1" }], children: [leaf("a"), leaf("b")], childNodes: [] };
    return { documentElement, querySelector: (q) => q === "parsererror" && source === "<bad>", getElementsByTagName: () => [documentElement] };
  }
};
try {
  for (const convert of [mod.xmlToJson, mod.formatXml]) assert.throws(() => convert("<bad>"), /解析失败/);
  assert.deepEqual(JSON.parse(JSON.stringify(mod.xmlToJson('<root id="1"><item>a</item><item>b</item></root>'))),
    { root: { "@id": "1", item: ["a", "b"] } });
} finally { delete globalThis.DOMParser; }
console.log("text workspace tests passed");
