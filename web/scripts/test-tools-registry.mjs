// 工具注册表的一致性与搜索排序校验。
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "node_modules", ".cache", "wb-registry");
await mkdir(outDir, { recursive: true });

await build({
  configFile: false,
  root,
  logLevel: "silent",
  build: {
    ssr: "src/tools/registry.ts",
    outDir,
    emptyOutDir: true,
    minify: false,
    rollupOptions: { output: { entryFileNames: "registry.mjs" } },
  },
});

const registry = await import(pathToFileURL(join(outDir, "registry.mjs")).href);
const { TOOLS, searchTools, searchTargets, groupByCategory, findTool, findCategory, TOOL_ALIASES, canonicalToolId } = registry;
const CATEGORIES = registry.CATEGORIES.map((category) => category.id);

assert.equal(TOOLS.length, 28, "应包含原有工具与工作区入口");
assert.equal(findTool("hubsig"), null, "废弃的 hubsig 不应存在于注册表");

const ids = new Set();
for (const tool of TOOLS) {
  assert.match(tool.id, /^[a-z0-9-]+$/, `id 只能用小写字母、数字与连字符：${tool.id}`);
  assert.ok(!ids.has(tool.id), `重复的工具 id：${tool.id}`);
  ids.add(tool.id);
  assert.ok(CATEGORIES.includes(tool.category), `${tool.id} 的分类 ${tool.category} 不存在`);
  assert.ok(tool.keywords.length >= 3, `${tool.id} 关键词太少，搜索会很难找到`);
  assert.ok(tool.description.length > 0 && tool.description.length <= 60, `${tool.id} 描述应为一句话`);
  assert.equal(typeof tool.load, "function", `${tool.id} 缺少 load`);
  assert.equal(findTool(tool.id), tool);
}

for (const [category, list] of groupByCategory()) {
  assert.ok(list.length > 0, `分类 ${category} 下没有工具`);
}
const grouped = [...groupByCategory().values()].reduce((n, list) => n + list.length, 0);
assert.equal(grouped, TOOLS.length, "分组后工具总数应不变");

const top = (q) => searchTools(q)[0]?.id;
assert.equal(top("单位换算"), "numeric-lab");
assert.equal(top("BigInt"), "numeric-lab");
assert.equal(top("IEEE754"), "numeric-lab");
assert.ok(searchTargets("Cron").some((target) => target.tool.id === "ops-lab" && target.mode === "cron"), "Cron 应直达运维工作区子功能");
assert.ok(searchTargets("JSONPath").some((target) => target.tool.id === "json-lab" && target.mode === "jsonpath"), "JSONPath 应直达 JSON 工作区子功能");
assert.ok(searchTargets("WCAG").some((target) => target.tool.id === "design-lab" && target.mode === "contrast"), "WCAG 应直达设计工作区子功能");
assert.equal(top("模拟数据"), "numeric-lab");
assert.equal(searchTools("").length, TOOLS.length, "空查询返回全部");
assert.equal(searchTools("   ").length, TOOLS.length, "纯空白等同空查询");
assert.equal(top("json"), "json", "名称前缀命中应排第一");
assert.equal(top("jwt"), "jwt");
assert.equal(top("diff"), "diff");
assert.equal(top("ewm"), "qrcode", "拼音首字母：二维码");
assert.ok(searchTools("ewm").some((t) => t.id === "qrscan"), "ewm 也应找到二维码识别");
assert.equal(top("扫码"), "qrscan");
assert.equal(top("md5"), "hash");
for (const q of [
  "base64", "b64", "base32", "base32hex", "base58", "base85", "ascii85", "z85",
  "url", "unicode", "punycode", "xn--", "html", "hex", "中文域名",
]) {
  assert.equal(top(q), "codec", `${q} 应直达编码转换`);
}
for (const q of ["protobuf", "pbf", "wire", "varint"]) assert.equal(top(q), "protobuf");
assert.equal(typeof (await findTool("protobuf").load()).default, "function");
assert.deepEqual(
  searchTools("二维码 识别").map((t) => t.id),
  ["qrscan"],
  "多个词必须全部命中",
);
assert.equal(searchTools("JSON")[0]?.id, "json", "大小写不敏感");
assert.equal(searchTools("完全不存在的词xyz").length, 0);
assert.ok(
  searchTools("签名").length >= 1 && searchTools("签名").every((t) => t.category === "encode"),
  "「签名」应只命中编码与安全类",
);

assert.ok(CATEGORIES.length <= 5, "分类筛选条应一行放得下，分类不超过 5 个");
for (const [old, now] of [
  ["text", "data"], ["config", "data"], ["time", "numeric"], ["encode", "encode"],
  ["format", "data"], ["security", "encode"], ["qr", "image"],
]) {
  assert.equal(findCategory(old)?.id, now, `旧分类 ${old} 应映射到 ${now}`);
}
for (const [old, target] of TOOL_ALIASES) {
  assert.equal(findTool(old), null, `别名 ${old} 不应同时是真实工具`);
  assert.ok(findTool(canonicalToolId(old)), `别名 ${old} → ${target} 指向不存在的工具`);
}
assert.equal(canonicalToolId("base64"), "codec");
for (const q of ["时间戳", "utc", "gmt", "iso8601", "rfc2822", "unix"]) {
  assert.equal(top(q), "timestamp", `${q} 应直达时间转换`);
}
assert.equal(top("世界时钟"), "worldclock");
assert.ok(searchTools("时区").slice(0, 2).some((t) => t.id === "worldclock"), "时区能找到世界时钟");
assert.equal(canonicalToolId("json"), "json");
for (const key of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
  assert.equal(canonicalToolId(key), key, `${key} 不应命中原型链`);
  assert.equal(TOOL_ALIASES.get(key), undefined);
  assert.equal(findCategory(key), null);
}

console.log(`registry 校验通过：${TOOLS.length} 个工具，${CATEGORIES.length} 个分类。`);
