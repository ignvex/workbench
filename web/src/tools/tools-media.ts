import { h } from "../lib/dom";
import { actions, button, field, readMode, select, syncMode, textInput } from "./shared";
import type { ToolContext, ToolHandle } from "./types";

const MAX_PIXELS = 16_000_000;
const SVG_TAGS = new Set(["svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "defs", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "title", "desc"]);
const SVG_ATTRS = new Set(["xmlns", "width", "height", "viewBox", "x", "y", "x1", "x2", "y1", "y2", "cx", "cy", "r", "rx", "ry", "d", "points", "fill", "fill-rule", "fill-opacity", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "stroke-opacity", "opacity", "transform", "offset", "stop-color", "stop-opacity", "id", "clip-path", "mask"]);
const safeId = /^[a-zA-Z][\w-]{0,63}$/u;

function fail(message: string): never { throw new Error(message); }
export interface Size { width: number; height: number }
export interface Crop { x: number; y: number; width: number; height: number; percent: number; angle: number }
export interface ColorCount { hex: string; count: number }

export function canvasSize(width: number, height: number): Size {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > MAX_PIXELS) fail("画布尺寸无效或超过 1600 万像素限制");
  return { width, height };
}

export function editPlan(source: Size, crop: Crop): { width: number; height: number; drawWidth: number; drawHeight: number } {
  canvasSize(source.width, source.height);
  if (![crop.x, crop.y, crop.width, crop.height].every(Number.isSafeInteger) || crop.x < 0 || crop.y < 0 || crop.width < 1 || crop.height < 1 || crop.x + crop.width > source.width || crop.y + crop.height > source.height || !Number.isFinite(crop.percent) || crop.percent < 1 || crop.percent > 400 || ![0, 90, 180, 270].includes(crop.angle)) fail("裁剪、缩放或旋转参数无效");
  const w = Math.max(1, Math.round(crop.width * crop.percent / 100));
  const h = Math.max(1, Math.round(crop.height * crop.percent / 100));
  canvasSize(w, h);
  return { width: crop.angle % 180 === 0 ? w : h, height: crop.angle % 180 === 0 ? h : w, drawWidth: w, drawHeight: h };
}

export function iconFit(source: Size, target: number): { x: number; y: number; width: number; height: number } {
  canvasSize(source.width, source.height);
  if (!Number.isSafeInteger(target) || target < 1 || target > 4096) fail("Favicon 尺寸无效");
  const scale = target / Math.max(source.width, source.height);
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  return { x: Math.floor((target - width) / 2), y: Math.floor((target - height) / 2), width, height };
}

export function topColors(buffers: readonly Uint8ClampedArray[], limit: number): ColorCount[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) fail("颜色数量需为 1–256");
  const counts = new Map<string, number>();
  for (const data of buffers) {
    if (data.length % 4 !== 0) fail("像素数据格式无效");
    for (let i = 0; i < data.length; i += 4) {
      if ((data[i + 3] ?? 0) < 128) continue;
      const hex = `#${[data[i], data[i + 1], data[i + 2]].map((n) => (n ?? 0).toString(16).padStart(2, "0")).join("")}`;
      counts.set(hex, (counts.get(hex) ?? 0) + 1);
    }
  }
  return [...counts].map(([hex, count]) => ({ hex, count })).sort((a, b) => b.count - a.count || a.hex.localeCompare(b.hex)).slice(0, limit);
}

export function rasterSize(bytes: Uint8Array, mime: string): Size {
  let width = 0; let height = 0;
  if (mime === "image/png" && bytes.length >= 24 && bytes[0] === 137 && String.fromCharCode(...bytes.subarray(1, 4)) === "PNG" && bytes[12] === 73 && bytes[13] === 72 && bytes[14] === 68 && bytes[15] === 82) {
    width = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(16); height = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(20);
  } else if (mime === "image/jpeg" && bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216) {
    let p = 2;
    while (p + 4 <= bytes.length) {
      if (bytes[p] !== 255) break;
      const marker = bytes[p + 1] ?? 0; p += 2;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (p + 2 > bytes.length) break;
      const len = ((bytes[p] ?? 0) << 8) | (bytes[p + 1] ?? 0);
      if (len < 2 || p + len > bytes.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) { height = ((bytes[p + 3] ?? 0) << 8) | (bytes[p + 4] ?? 0); width = ((bytes[p + 5] ?? 0) << 8) | (bytes[p + 6] ?? 0); break; }
      p += len;
    }
  }
  if (!width || !height) fail("只支持有效 PNG/JPEG 图片，请确认图片类型及完整性");
  return canvasSize(width, height);
}

function svgNumber(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^(\d{1,5})(?:px)?$/u.exec(value.trim());
  return match ? Number(match[1]) : null;
}

export function sanitizeSvg(input: string): string {
  if (input.length < 1 || input.length > 512 * 1024 || /<!|<\?|&(?:#\d+|#x[\da-f]+|[a-z]+);/iu.test(input)) fail("SVG 大小无效或包含 DTD、实体及声明");
  const tokens = input.match(/<!--[\s\S]*?-->|<[^>]*>|[^<]+/gu);
  if (!tokens || tokens.join("") !== input) fail("SVG XML 格式无效");
  const stack: string[] = []; const output: string[] = [];
  let width: number | null = null; let height: number | null = null; let seen = false;
  for (const token of tokens) {
    if (token.startsWith("<!--")) continue;
    if (!token.startsWith("<")) { if (token.trim() && stack.at(-1) !== "title" && stack.at(-1) !== "desc") fail("SVG 不允许文本节点"); continue; }
    if (token.startsWith("</")) {
      const match = /^<\/([\w-]+)\s*>$/u.exec(token); const name = match?.[1];
      if (!name || stack.pop() !== name) fail("SVG 标签不匹配");
      output.push(`</${name}>`); continue;
    }
    const match = /^<([\w-]+)([\s\S]*?)\s*(\/?)>$/u.exec(token);
    const name = match?.[1]; const raw = match?.[2] ?? ""; const selfClosing = match?.[3] === "/";
    if (!name || !SVG_TAGS.has(name) || (name === "svg" ? seen || stack.length !== 0 : !seen)) fail("SVG 标签不在安全白名单");
    seen = true;
    const attrs: string[] = []; const attrPattern = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy; let cursor = 0;
    while (cursor < raw.length) {
      while (/\s/u.test(raw[cursor] ?? "")) cursor += 1;
      if (cursor === raw.length) break;
      attrPattern.lastIndex = cursor; const attr = attrPattern.exec(raw);
      if (!attr || attr.index !== cursor) fail("SVG 属性格式无效");
      cursor = attrPattern.lastIndex;
      const key = attr[1] ?? ""; const value = attr[2] ?? attr[3] ?? "";
      if (!SVG_ATTRS.has(key) || /^on/iu.test(key) || (key !== "xmlns" && /javascript:|data:|https?:|\/\//iu.test(value)) || /url\s*\(/iu.test(value)) fail("SVG 属性不安全或不受支持");
      if (key === "xmlns" && value !== "http://www.w3.org/2000/svg") fail("SVG 命名空间无效");
      if (key === "id" && !safeId.test(value)) fail("SVG id 无效");
      if (["clip-path", "mask"].includes(key) && !/^url\(#[\w-]+\)$/u.test(value)) fail("SVG 引用无效");
      if (key === "width") width = svgNumber(value);
      if (key === "height") height = svgNumber(value);
      const normalized = (key === "width" || key === "height") && value.endsWith("px") ? value.slice(0, -2) : value;
      attrs.push(`${key}="${normalized.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;")}"`);
    }
    if (name === "svg" && !attrs.some((attr) => attr.startsWith("viewBox=")) && width && height) attrs.push(`viewBox="0 0 ${width} ${height}"`);
    output.push(`<${name}${name === "svg" && !attrs.some((attr) => attr.startsWith("xmlns=")) ? ' xmlns="http://www.w3.org/2000/svg"' : ""}${attrs.length ? ` ${attrs.join(" ")}` : ""}${selfClosing ? "/>" : ">"}`);
    if (!selfClosing) stack.push(name);
  }
  if (!seen || stack.length) fail("SVG 不完整");
  if (!width || !height) {
    const rootTag = output[0] ?? ""; const box = /viewBox="[-\d.]+ [-\d.]+ (\d{1,5}) (\d{1,5})"/u.exec(rootTag);
    width = width ?? (box?.[1] ? Number(box[1]) : null); height = height ?? (box?.[2] ? Number(box[2]) : null);
  }
  if (!width || !height) fail("SVG 必须提供有限宽高或 viewBox");
  canvasSize(width, height);
  const serialized = output.join("");
  return serialized.replace(/^<svg(?=[\s>])/u, `<svg${/\swidth="/u.test(serialized) ? "" : ` width="${width}"`}${/\sheight="/u.test(serialized) ? "" : ` height="${height}"`}`);
}

export default function createMediaTool(ctx: ToolContext): ToolHandle {
  const root = h("div", { class: "tool-body" }); const mode = select([["edit", "图片编辑"], ["colors", "像素取色"], ["svg", "SVG 净化"], ["favicon", "Favicon"], ["screenshot", "截图美化"]] as const);
  mode.value = readMode(ctx, ["edit", "colors", "svg", "favicon", "screenshot"] as const, "edit");
  const panel = h("div", { class: "tool-body" }); const status = h("p", { class: "tool-field-hint", attrs: { role: "status" } });
  const file = h("input", { class: "input", attrs: { type: "file", accept: "image/png,image/jpeg,image/svg+xml" } }) as HTMLInputElement;
  const svgInput = h("textarea", { class: "input mono", attrs: { rows: "8", placeholder: "粘贴 SVG 源码" } }) as HTMLTextAreaElement;
  let disposed = false; let image: ImageBitmap | null = null; let sourceUrl: string | null = null; const urls = new Set<string>(); const bitmaps = new Set<ImageBitmap>(); const canvases = new Set<HTMLCanvasElement>();
  const canvas = (): HTMLCanvasElement => { const el = document.createElement("canvas"); canvases.add(el); return el; };
  const releaseImage = (): void => { if (image) { image.close(); bitmaps.delete(image); image = null; } if (sourceUrl) { URL.revokeObjectURL(sourceUrl); urls.delete(sourceUrl); sourceUrl = null; } };
  const load = async (blob: Blob): Promise<void> => {
    releaseImage();
    try {
      if (!blob.type.startsWith("image/")) throw new Error("请选择本地图片");
      const bytes = new Uint8Array(await blob.arrayBuffer()); rasterSize(bytes, blob.type);
      sourceUrl = URL.createObjectURL(blob); urls.add(sourceUrl);
      const loaded = await createImageBitmap(blob); if (disposed) { loaded.close(); return; }
      canvasSize(loaded.width, loaded.height); image = loaded; bitmaps.add(loaded); draw(); status.textContent = `已载入 ${loaded.width}×${loaded.height}；原始 GIF/WebP 等当前不可编辑。`;
    } catch (error) { releaseImage(); status.textContent = error instanceof Error ? error.message : String(error); }
  };
  const render = (bitmap: ImageBitmap, operation: string): HTMLCanvasElement => {
    const w = Number(width.value); const heightValue = Number(height.value); canvasSize(w, heightValue);
    const out = canvas(); out.width = w; out.height = heightValue; const c = out.getContext("2d"); if (!c) throw new Error("浏览器无法创建 2D Canvas");
    if (operation === "beautify") {
      const marginPx = Math.min(512, Math.max(0, Number(margin.value))); const totalW = w + marginPx * 2; const totalH = heightValue + marginPx * 2; canvasSize(totalW, totalH);
      const expanded = canvas(); expanded.width = totalW; expanded.height = totalH; const ec = expanded.getContext("2d"); if (!ec) throw new Error("Canvas 不可用");
      ec.fillStyle = background.value; ec.fillRect(0, 0, totalW, totalH); ec.save(); const r = Math.min(64, Number(radius.value)); ec.beginPath(); ec.roundRect(marginPx, marginPx, w, heightValue, r); ec.clip(); ec.shadowColor = "rgba(0,0,0,.25)"; ec.shadowBlur = Number(shadow.value); ec.drawImage(bitmap, marginPx, marginPx, w, heightValue); ec.restore(); return expanded;
    }
    const plan = editPlan({ width: bitmap.width, height: bitmap.height }, { x: 0, y: 0, width: bitmap.width, height: bitmap.height, percent: Number(scale.value), angle: Number(angle.value) });
    out.width = plan.width; out.height = plan.height; c.translate(plan.width / 2, plan.height / 2); c.rotate(Number(angle.value) * Math.PI / 180); c.drawImage(bitmap, -plan.drawWidth / 2, -plan.drawHeight / 2, plan.drawWidth, plan.drawHeight); return out;
  };
  const downloadCanvas = async (target: HTMLCanvasElement, name: string): Promise<void> => {
    const blob = await new Promise<Blob>((resolve, reject) => target.toBlob((value) => value ? resolve(value) : reject(new Error("PNG 导出失败")), "image/png"));
    const url = URL.createObjectURL(blob); urls.add(url); const a = h("a", { attrs: { href: url, download: name } }); a.click(); URL.revokeObjectURL(url); urls.delete(url);
  };
  const width = textInput("宽度 px", { value: "512" }); const height = textInput("高度 px", { value: "512" }); const scale = textInput("缩放百分比", { value: "100" }); const angle = select([["0", "0°"], ["90", "90°"], ["180", "180°"], ["270", "270°"]]);
  const margin = textInput("边距 px", { value: "32" }); const radius = textInput("圆角 px", { value: "12" }); const shadow = textInput("阴影", { value: "16" }); const background = textInput("纯色/渐变 CSS", { value: "linear-gradient(135deg, #eef2ff, #c7d2fe)" });
  const preview = h("div", { class: "img-preview" });
  const draw = (): void => {
    if (!image) return;
    try {
      canvases.forEach((old) => { old.width = 0; old.height = 0; old.remove(); }); canvases.clear();
      const op = mode.value === "screenshot" ? "beautify" : "edit"; const result = render(image, op); preview.replaceChildren(result);
      if (mode.value === "colors") { const pixels = result.getContext("2d")?.getImageData(0, 0, result.width, result.height).data; if (pixels) status.textContent = topColors([pixels], 12).map(({ hex, count }) => `${hex} (${count})`).join(" · "); }
    } catch (error) { status.textContent = error instanceof Error ? error.message : String(error); }
  };
  const convertSvg = async (): Promise<void> => {
    try {
      const clean = sanitizeSvg(svgInput.value); const blob = new Blob([clean], { type: "image/svg+xml" }); const url = URL.createObjectURL(blob); urls.add(url);
      const bitmap = await createImageBitmap(blob); bitmaps.add(bitmap); if (disposed) { bitmap.close(); return; }
      const size = canvasSize(bitmap.width, bitmap.height); const target = canvas(); target.width = size.width; target.height = size.height; target.getContext("2d")?.drawImage(bitmap, 0, 0); bitmap.close(); bitmaps.delete(bitmap); preview.replaceChildren(target); status.textContent = "SVG 已按安全白名单净化并栅格化预览。";
      svgDownload.onclick = () => { void downloadCanvas(target, "sanitized.svg.png"); };
    } catch (error) { status.textContent = error instanceof Error ? error.message : String(error); }
  };
  const svgDownload = button("净化并导出 PNG", () => { void convertSvg(); }, "primary");
  const fileChange = (): void => { const selected = file.files?.[0]; if (selected) void load(selected); };
  const paste = (event: ClipboardEvent): void => { const item = [...(event.clipboardData?.items ?? [])].find((entry) => entry.kind === "file" && entry.type.startsWith("image/")); const blob = item?.getAsFile(); if (blob) { event.preventDefault(); void load(blob); } };
  file.addEventListener("change", fileChange); document.addEventListener("paste", paste);
  const modeChange = (): void => { panel.replaceChildren(); if (mode.value === "svg") { panel.append(field("SVG 源码", svgInput), actions(svgDownload)); return; } if (mode.value === "favicon") { panel.append(field("图标图片", file), actions(button("导出 16 / 32 / 48 / 64 / 128 PNG", () => { if (!image) return; for (const size of [16, 32, 48, 64, 128]) { const target = canvas(); target.width = size; target.height = size; const fit = iconFit(image, size); target.getContext("2d")?.drawImage(image, fit.x, fit.y, fit.width, fit.height); void downloadCanvas(target, `favicon-${size}.png`); } }, "primary"))); return; } panel.append(field("本地图片（也可粘贴）", file), h("div", { class: "tool-grid-3" }, field("宽", width), field("高", height), field("缩放 %", scale), field("旋转", angle)), mode.value === "screenshot" ? h("div", { class: "tool-grid-2" }, field("边距", margin), field("圆角", radius), field("阴影", shadow), field("背景色/渐变", background)) : h("span"), actions(button("导出 PNG", () => { if (image) void downloadCanvas(render(image, mode.value === "screenshot" ? "beautify" : "edit"), "media.png"); }, "primary")), preview); if (image) draw(); };
  mode.addEventListener("change", () => { syncMode(mode.value); modeChange(); }); [width, height, scale, angle, margin, radius, shadow, background].forEach((control) => control.addEventListener("change", draw));
  root.append(field("功能", mode), h("p", { class: "tool-field-hint" }, "仅在浏览器本地处理；PNG/JPEG 输入；单个画布不超过 1600 万像素。裁剪目前支持完整画布，GIF/WebP/SVG 位图输入不支持。"), panel, status); modeChange();
  return { element: root, unmount: () => { disposed = true; file.removeEventListener("change", fileChange); document.removeEventListener("paste", paste); releaseImage(); bitmaps.forEach((bitmap) => bitmap.close()); bitmaps.clear(); urls.forEach((url) => URL.revokeObjectURL(url)); urls.clear(); canvases.forEach((item) => { item.width = 0; item.height = 0; item.remove(); }); canvases.clear(); root.replaceChildren(); ctx.signal.removeEventListener("abort", modeChange); } };
}
