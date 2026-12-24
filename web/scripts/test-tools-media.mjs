import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const result = await build({
  configFile: false,
  root: fileURLToPath(new URL("../", import.meta.url)),
  logLevel: "silent",
  build: { ssr: "src/tools/tools-media.ts", write: false, minify: false },
});
const moduleUrl = `data:text/javascript;base64,${Buffer.from(result.output[0].code).toString("base64")}`;
const { sanitizeSvg, canvasSize, editPlan, topColors, rasterSize, iconFit } = await import(moduleUrl);

for (const content of [
  '<script/>', '<foreignObject/>', '<style/>', '<image href="https://example.org/x"/>',
  '<path ONLOAD="alert(1)"/>', '<g onclick="x"/>', '<use xlink:href="javascript:x"/>',
  '<path fill="url(//example.org)"/>', '<path fill="u\\72l(x)"/>', '<g fill="url(&#35;i)"/>',
  '<g style="background:url(x)"/>', '<path d="javascript:1"/>', '<animate/>', '<x:g/>',
  '<g xmlns="http://example.org"/>', '<g></path>', '<g id="a" id="b"/>', '</svg><svg>',
]) assert.throws(() => sanitizeSvg(`<svg>${content}</svg>`), /SVG/u, content);
for (const markup of [
  '', '<!DOCTYPE svg><svg/>', '<?xml-stylesheet href="x"?><svg/>', '<svg width="999999"/>',
  '<svg viewBox="0 0 4096 4096"/>', '<svg>' + '<g>'.repeat(100) + '</g>'.repeat(100) + '</svg>',
  '<svg>' + ' '.repeat(1024 * 1024) + '</svg>',
]) assert.throws(() => sanitizeSvg(markup));
const svg = sanitizeSvg(`<svg viewBox='0 0 24 16'><g><path fill="#ABC" d="M0 0h12v8z"/></g></svg>`);
assert.match(svg, /xmlns="http:\/\/www.w3.org\/2000\/svg"/u);
assert.match(svg, /width="24" height="16"/u);
assert.equal(sanitizeSvg(svg), svg);
assert.match(sanitizeSvg('<svg width="64px" height="32"><circle r="2"/></svg>'), /width="64" height="32"/u);
assert.deepEqual(canvasSize(4000, 4000), { width: 4000, height: 4000 });
for (const n of [0, -1, NaN, Infinity, 1.5, 4001]) assert.throws(() => canvasSize(n, 4000));
const source = canvasSize(100, 80);
const crop = { x: 10, y: 20, width: 90, height: 60, percent: 50, angle: 90 };
assert.deepEqual(editPlan(source, crop), { width: 30, height: 45, drawWidth: 45, drawHeight: 30 });
for (const invalid of [{ x: 11 }, { y: -1 }, { width: 0 }, { percent: 0 }, { angle: 45 }]) {
  assert.throws(() => editPlan(source, { ...crop, ...invalid }));
}
assert.throws(() => editPlan(canvasSize(4000, 4000), { ...crop, width: 3900, height: 3900, percent: 200 }));
assert.deepEqual(iconFit(canvasSize(40, 20), 32), { x: 0, y: 8, width: 32, height: 16 });
const pixels = Uint8ClampedArray.of(255,0,0,255, 1,2,3,0, 0,1,2,255, 255,0,0,100, 0,0,0,255);
assert.deepEqual(topColors([pixels, pixels.slice(0, 4)], 3), [
  { hex: '#ff0000', count: 2 }, { hex: '#000000', count: 1 }, { hex: '#000102', count: 1 },
]);
assert.throws(() => topColors([pixels], 0));
assert.throws(() => topColors([pixels.slice(1)], 5));
const png = Uint8Array.of(137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,100,0,0,0,80);
assert.deepEqual(rasterSize(png, 'image/png'), source);
assert.deepEqual(rasterSize(Uint8Array.of(255,216,255,224,0,2,255,192,0,8,8,0,80,0,100,1), 'image/jpeg'), source);
assert.throws(() => rasterSize(png, 'image/jpeg'));
assert.throws(() => rasterSize(new TextEncoder().encode('<svg/>'), 'image/png'));
png[16] = 1;
assert.throws(() => rasterSize(png, 'image/png'));
console.log('media 校验通过：SVG 白名单与边界、位图头、裁剪缩放旋转、图标、前 N 色。');
