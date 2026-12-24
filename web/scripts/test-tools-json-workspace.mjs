import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "vite";

// 复用项目的 Vite 在内存中编译，不生成测试文件或依赖浏览器 DOM。
const bundle = await build({
  configFile: false,
  root: fileURLToPath(new URL("../", import.meta.url)),
  logLevel: "silent",
  build: { ssr: "src/tools/tools-json-workspace.ts", write: false, minify: false },
});
const source = bundle.output.find(chunk => chunk.isEntry).code;
const { parseJson, formatJson, queryJsonPath, generateJsonTypes, jsonMode, MAX_JSON_BYTES } =
  await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

assert.throws(() => parseJson("  "), /请输入/u);
assert.throws(() => parseJson('{\n "x": 2,\n}'), /JSON 解析失败：.+/u);
assert.throws(() => parseJson("1e9999"), /数字超出/u);
assert.throws(() => parseJson("[".repeat(101) + "]".repeat(101)), /嵌套/u);
assert.throws(() => parseJson(`[${"1,".repeat(99999)}1]`), /节点/u);
assert.equal(MAX_JSON_BYTES, 2 * 1024 * 1024);
assert.equal(parseJson(" ".repeat(MAX_JSON_BYTES - 1) + "1"), 1);
assert.throws(() => parseJson(" ".repeat(MAX_JSON_BYTES) + "1"), /2 MiB/u);
assert.throws(() => parseJson(`"${"中".repeat(700000)}"`), /2 MiB/u);
const original = parseJson('{"z":[{"b":1,"a":2}],"__proto__":true}');
assert.equal(formatJson(original, "compact"), '{"z":[{"b":1,"a":2}],"__proto__":true}');
assert.equal(formatJson(original, "sort"), '{\n  "__proto__": true,\n  "z": [\n    {\n      "a": 2,\n      "b": 1\n    }\n  ]\n}');
assert.match(formatJson(original, "validate"), /有效/u);
assert.equal(jsonMode("?mode=jsonpath"), "jsonpath");
assert.equal(jsonMode("?mode=JSONPaths"), "jsonpath");
assert.equal(jsonMode("?mode=constructor"), "format");
assert.equal(jsonMode("?mode=tree"), "tree");
assert.equal(jsonMode("?mode=codegen"), "codegen");

const data = { 人员: [{ name: "甲" }, { name: null }, {}], flags: { a: false, b: 0 }, "*": 1, "": 2 };
assert.deepEqual(queryJsonPath(data, "$"), [data]);
assert.deepEqual(queryJsonPath(data, "$.人员[0].name"), ["甲"]);
assert.deepEqual(queryJsonPath(data, "$.人员[*].name"), ["甲", null]);
assert.deepEqual(queryJsonPath(data, "$.flags.*"), [false, 0]);
assert.deepEqual(queryJsonPath(data, "$.人员[9]"), []);
assert.deepEqual(queryJsonPath(data, "$.人员.length"), []);
assert.deepEqual(queryJsonPath(data, "$.constructor"), []);
assert.deepEqual(queryJsonPath(original, "$.__proto__"), [true]);
assert.deepEqual(queryJsonPath(data, '$["*"]'), [1]);
assert.deepEqual(queryJsonPath(data, "$['']"), [2]);
assert.deepEqual(queryJsonPath({ "a'b]": 3 }, String.raw`$['a\'b]']`), [3]);
for (const key of ['a.b', 'a[0]', 'a\\b', 'a"b', 'x\ny', '"\\]', '0', '<img src=x>']) {
  assert.deepEqual(queryJsonPath({ [key]: 42 }, `$[${JSON.stringify(key)}]`), [42]);
}
assert.deepEqual(queryJsonPath(data, String.raw`$["\u4eba\u5458"][0].name`), ["甲"]);
for (const path of ["", "@", "$.", "$..x", "$.f()", "$[?(@.x)]", "$[-1]", "$[1:2]", "$[1,2]", "$[01]",
  "$[9007199254740992]", "$['a'", '$["x"]y', String.raw`$["a\x20"]`, String.raw`$["\u00z0"]`, "$".repeat(4097)]) {
  assert.throws(() => queryJsonPath(data, path), /JSONPath/u, path);
}

const sample = { users: [{ id: 1, alias: "x", nested: { tags: [true] } }, { id: null, nested: { tags: [] } }] };
const ts = generateJsonTypes(sample, "TypeScript");
assert.match(ts, /export interface Root/u);
assert.match(ts, /"users": Array<ModelUsersItem>/u);
assert.match(ts, /"id": number \| null/u);
assert.match(ts, /"alias"\?: string/u);
assert.match(ts, /"tags": Array<boolean>/u);
assert.match(generateJsonTypes([1, "x"], "TypeScript"), /Array<unknown>/u);
assert.match(generateJsonTypes({ empty: [], nil: null }, "TypeScript"), /Array<unknown>;\s+"nil": unknown/u);
const go = generateJsonTypes(sample, "Go");
assert.match(go, /type Root struct/u);
assert.match(go, /Users \[\]ModelUsersItem `json:"users"`/u);
assert.match(go, /Id \*float64/u);
assert.match(go, /Alias \*string/u);
const py = generateJsonTypes(sample, "Python");
assert.match(py, /Root = TypedDict/u);
assert.match(py, /"id": float \| None/u);
assert.match(py, /"alias": NotRequired\[str\]/u);
assert.ok(py.indexOf("ModelNested =") < py.indexOf("ModelUsersItem ="));
const java = generateJsonTypes(sample, "Java");
assert.match(java, /class Root/u);
assert.match(java, /java.util.List<ModelUsersItem>/u);
assert.match(java, /Double fieldId;/u);
const rust = generateJsonTypes(sample, "Rust");
assert.match(rust, /pub struct Root/u);
assert.match(rust, /Vec<ModelUsersItem>/u);
assert.match(rust, /Option<f64>/u);
assert.match(rust, /Option<String>/u);
assert.match(generateJsonTypes({ "a-b": {}, "a b": {}, "a b2": {} }, "Go"), /AB2 ModelAB2/u);
assert.doesNotMatch(generateJsonTypes({ "`\n} bad": true }, "Go"), /`/u);
assert.match(generateJsonTypes([null, [1]], "Rust"), /Vec<Option<Vec<f64>>>/u);
assert.throws(() => generateJsonTypes({}, "unsupported"), /语言/u);
assert.throws(() => generateJsonTypes(Object.fromEntries(Array.from({ length: 5001 }, (_, i) => [i, i])), "Go"), /5000/u);
console.log("JSON 工作区通过：大小、解析、格式、路径与转义、五种结构生成和 URL 模式。");
