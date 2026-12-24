import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "node_modules", ".cache", "wb-tools-design");
await mkdir(outDir, { recursive: true });

await build({
  configFile: false,
  root,
  logLevel: "silent",
  build: {
    ssr: "src/tools/tools-design.ts",
    outDir,
    emptyOutDir: true,
    minify: false,
    rollupOptions: { output: { entryFileNames: "design.mjs" } },
  },
});

const design = await import(pathToFileURL(join(outDir, "design.mjs")).href);
const {
  contrastRatio,
  convertCssCase,
  convertCssUnit,
  parseCssColor,
  passesWcag,
  rgbToHex,
  serializeBoxShadow,
  serializeGradient,
  splitIdentifier,
  suggestForeground,
  wcagThreshold,
} = design;

assert.deepEqual(parseCssColor("#fff"), { r: 255, g: 255, b: 255 });
assert.deepEqual(parseCssColor("#123456"), { r: 18, g: 52, b: 86 });
assert.deepEqual(parseCssColor("rgb(12, 34, 56)"), { r: 12, g: 34, b: 56 });
assert.equal(parseCssColor("rgb(256,0,0)"), null);
assert.equal(rgbToHex({ r: 18, g: 52, b: 86 }), "#123456");
assert.ok(Math.abs(contrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }) - 21) < 1e-12);
assert.ok(Math.abs(contrastRatio({ r: 119, g: 119, b: 119 }, { r: 255, g: 255, b: 255 }) - 4.478089453577214) < 1e-12);

assert.equal(wcagThreshold("AA", "normal"), 4.5);
assert.equal(wcagThreshold("AA", "large"), 3);
assert.equal(wcagThreshold("AAA", "normal"), 7);
assert.equal(wcagThreshold("AAA", "large"), 4.5);
assert.equal(passesWcag(4.5, "AA", "normal"), true);
assert.equal(passesWcag(4.49, "AA", "normal"), false);
assert.equal(passesWcag(7, "AAA", "normal"), true);

const repaired = suggestForeground({ r: 150, g: 150, b: 150 }, { r: 255, g: 255, b: 255 }, "AA", "normal");
assert.ok(contrastRatio(repaired, { r: 255, g: 255, b: 255 }) >= 4.5);
assert.ok(repaired.r < 150 && repaired.g < 150 && repaired.b < 150);

assert.equal(
  serializeGradient(135, [
    { color: "#ffffff", position: 100 },
    { color: "rgb(0, 0, 0)", position: 0 },
  ]),
  "linear-gradient(135deg, #000000 0%, #ffffff 100%)",
);
assert.equal(
  serializeGradient(999, [
    { color: "#123456", position: -5 },
    { color: "#abcdef", position: 101 },
  ]),
  "linear-gradient(360deg, #123456 0%, #abcdef 100%)",
);
assert.throws(() => serializeGradient(0, [{ color: "red;url(x)", position: 0 }, { color: "#fff", position: 100 }]), /颜色仅支持/u);
assert.throws(() => serializeGradient(0, [{ color: "#fff", position: 0 }]), /2–8/u);

assert.equal(
  serializeBoxShadow({ x: 1, y: 2, blur: 3, spread: -4, color: "rgb(17, 24, 39)", inset: false }),
  "1px 2px 3px -4px #111827",
);
assert.equal(
  serializeBoxShadow({ x: 500, y: -500, blur: -2, spread: 500, color: "#fff", inset: true }),
  "inset 200px -200px 0px 100px #ffffff",
);
assert.throws(() => serializeBoxShadow({ x: 0, y: 0, blur: 0, spread: 0, color: "var(--x)", inset: false }), /颜色仅支持/u);

const context = {
  baseFontPx: 16,
  elementFontPx: 20,
  viewportWidthPx: 1440,
  viewportHeightPx: 900,
  percentReferencePx: 1200,
};
assert.equal(convertCssUnit(32, "px", "rem", context), 2);
assert.equal(convertCssUnit(2, "rem", "px", context), 32);
assert.equal(convertCssUnit(2, "em", "px", context), 40);
assert.equal(convertCssUnit(10, "vw", "px", context), 144);
assert.equal(convertCssUnit(10, "vh", "px", context), 90);
assert.equal(convertCssUnit(50, "%", "px", context), 600);
assert.equal(convertCssUnit(144, "px", "vw", context), 10);
assert.throws(() => convertCssUnit(1, "px", "rem", { ...context, baseFontPx: 0 }), /大于 0/u);

assert.deepEqual(splitIdentifier("HTTPResponse_code-value"), ["http", "response", "code", "value"]);
assert.equal(convertCssCase("HTTP response-code", "camel"), "httpResponseCode");
assert.equal(convertCssCase("HTTP response-code", "pascal"), "HttpResponseCode");
assert.equal(convertCssCase("HTTP response-code", "snake"), "http_response_code");
assert.equal(convertCssCase("HTTP response-code", "kebab"), "http-response-code");
assert.equal(convertCssCase("HTTP response-code", "constant"), "HTTP_RESPONSE_CODE");
assert.equal(convertCssCase("  ", "kebab"), "");

console.log("design 工具校验通过：WCAG 对比度/阈值/补救色、CSS 安全序列化、Case 与单位换算。 ");
