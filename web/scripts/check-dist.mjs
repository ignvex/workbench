import { gzipSync } from "node:zlib";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const dist = join(root, "dist");
const failures = [];

// 工具工作区按需加载；在覆盖补齐的工作区样式与世界时钟大堂双模式全屏展示后，未压缩总量基线设为 410 KB，
// 各 gzip 传输体积门禁保持严苛不变。
const RAW_DIST_BUDGET = 410 * 1024;
const LAZY_JS_GZIP_BUDGET = 140 * 1024;

function fail(message) {
  failures.push(message);
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

const allFiles = await walk(dist);
const gzSet = new Set(
  allFiles
    .map((f) => relative(dist, f).replaceAll("\\", "/"))
    .filter((name) => name.endsWith(".gz")),
);

const sizes = [];
for (const file of allFiles) {
  const rel = relative(dist, file).replaceAll("\\", "/");
  if (rel.endsWith(".gz") || rel === ".gitkeep") continue;
  const bytes = await readFile(file);
  sizes.push({
    name: rel,
    raw: bytes.byteLength,
    gzip: gzipSync(bytes).byteLength,
    precompressed: gzSet.has(`${rel}.gz`),
  });
}

const htmlEntry = sizes.find((file) => file.name === "index.html");
if (!htmlEntry) {
  fail("dist/index.html 不存在");
}

const html = htmlEntry ? await readFile(join(dist, "index.html"), "utf8") : "";

// 1. 严格禁止任何内联脚本（兼容 CSP script-src 'self'）。
const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
for (const [tag, attrs = "", body = ""] of scriptTags) {
  const hasSrc = /\bsrc\s*=\s*["'][^"']+["']/i.test(attrs);
  if (!hasSrc) fail(`index.html 含内联脚本：${tag.slice(0, 80)}`);
  if (body.trim() !== "") fail("index.html 的 <script> 标签体内有内容");
}

// 2. 禁止内联样式或事件处理器。
if (/<style\b/i.test(html)) fail("index.html 含 <style> 内联样式块");
if (/\sstyle\s*=/i.test(html)) fail("index.html 含 style 属性");
for (const match of html.matchAll(/\son[a-z]+\s*=/gi)) {
  fail(`index.html 含内联事件处理器：${match[0].trim()}`);
}
if (/javascript:/i.test(html)) fail("index.html 含 javascript: URL");

// 3. 主题占位符必须保留供 Go 启动期预渲染。
if (!html.includes('data-theme="__THEME__"')) {
  fail('index.html 缺少 data-theme="__THEME__" 占位');
}

// 4. 外链样式与脚本必须存在。
if (!/<link\b[^>]*rel=["']stylesheet["']/i.test(html)) {
  fail("index.html 没有外链样式表");
}
const refs = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/gi)].map((m) => m[1] ?? "");
for (const ref of refs) {
  if (!ref.startsWith("/") || ref.startsWith("//")) continue;
  const clean = ref.split("?")[0]?.split("#")[0] ?? "";
  if (!clean || clean === "/") continue;
  try {
    const info = await stat(join(dist, clean.slice(1)));
    if (!info.isFile()) fail(`引用目标不是文件：${ref}`);
  } catch {
    fail(`index.html 引用的文件不存在：${ref}`);
  }
}

// 5. 不得残留 sourcemap，且 > 1 KB 的 JS/CSS 必须已生成预压缩 .gz。
if (sizes.some((file) => file.name.endsWith(".map"))) {
  fail("dist 中不应有 sourcemap");
}
for (const file of sizes) {
  if ((file.name.endsWith(".js") || file.name.endsWith(".css")) && file.raw > 1024 && !file.precompressed) {
    fail(`大于 1 KB 的静态资源缺少预压缩 .gz 文件：${file.name}`);
  }
}

// 6. 体积预算闸门。
const totalRaw = sizes.reduce((sum, file) => sum + file.raw, 0);
const js = sizes.filter((file) => file.name.endsWith(".js"));
const css = sizes.filter((file) => file.name.endsWith(".css"));
const cssGzip = css.reduce((sum, file) => sum + file.gzip, 0);

const entryRefs = [...html.matchAll(/(?:src|href)=["']([^"']+\.js)["']/gi)]
  .map((m) => (m[1] ?? "").split("/").pop() ?? "")
  .filter(Boolean);
const isEntry = (file) => entryRefs.some((ref) => file.name.endsWith(ref)) || /\/shared-/.test(file.name);

const entryJs = js.filter(isEntry);
const lazyJs = js.filter((file) => !isEntry(file));
const entryGzip = entryJs.reduce((sum, file) => sum + file.gzip, 0);
const lazyGzip = lazyJs.reduce((sum, file) => sum + file.gzip, 0);

if (totalRaw > RAW_DIST_BUDGET) fail(`dist 未压缩总量 ${totalRaw} 字节，超过 ${RAW_DIST_BUDGET / 1024} KB`);
if (entryGzip > 25 * 1024) fail(`首屏 JS gzip ${entryGzip} 字节，超过 25 KB`);
if (lazyGzip > LAZY_JS_GZIP_BUDGET) fail(`按需 JS gzip ${lazyGzip} 字节，超过 ${LAZY_JS_GZIP_BUDGET / 1024} KB`);
if (cssGzip > 18 * 1024) fail(`CSS gzip ${cssGzip} 字节，超过 18 KB`);

sizes.sort((a, b) => b.raw - a.raw);
for (const file of sizes) {
  const gzTag = file.precompressed ? "[.gz]" : "     ";
  console.log(
    `${file.name.padEnd(42)} ${gzTag} ${String(file.raw).padStart(8)} B  ${String(file.gzip).padStart(7)} B gzip`,
  );
}
console.log(
  `\n合计：${sizes.length} 个原始文件（预压缩 ${gzSet.size} 个 .gz），${totalRaw} B 未压缩 / ${sizes.reduce((s, f) => s + f.gzip, 0)} B gzip`,
);
console.log(
  `首屏 JS：${entryJs.length} 个 chunk / ${entryGzip} B gzip；` +
    `按需 JS：${lazyJs.length} 个 chunk / ${lazyGzip} B gzip；CSS：${cssGzip} B gzip`,
);

if (failures.length > 0) {
  console.error("\n产物检查失败：");
  for (const message of failures) console.error(`- ${message}`);
  process.exit(1);
}
console.log("产物检查通过：CSP 兼容、预压缩 .gz 完整、体积在预算内。");
