import { h } from "../lib/dom";
import { actions, button, copyButton, errorLine, field, readMode, select, showError, syncMode, textInput } from "./shared";
import type { ToolContext, ToolHandle } from "./types";

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export type WcagLevel = "AA" | "AAA";
export type TextSize = "normal" | "large";
export type CssUnit = "px" | "rem" | "em" | "vw" | "vh" | "%";
export type CssCase = "camel" | "pascal" | "snake" | "kebab" | "constant";

export interface GradientStop {
  readonly color: string;
  readonly position: number;
}

export interface ShadowSpec {
  readonly x: number;
  readonly y: number;
  readonly blur: number;
  readonly spread: number;
  readonly color: string;
  readonly inset: boolean;
}

export interface UnitContext {
  readonly baseFontPx: number;
  readonly elementFontPx: number;
  readonly viewportWidthPx: number;
  readonly viewportHeightPx: number;
  readonly percentReferencePx: number;
}

const HEX3 = /^#([0-9a-f]{3})$/iu;
const HEX6 = /^#([0-9a-f]{6})$/iu;
const RGB = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/iu;
const SAFE_COLOR = /^#[0-9a-f]{6}$/iu;
const CSS_UNITS: readonly CssUnit[] = ["px", "rem", "em", "vw", "vh", "%"];
const CSS_CASES: readonly CssCase[] = ["camel", "pascal", "snake", "kebab", "constant"];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function channelHex(value: number): string {
  return Math.round(clamp(value, 0, 255)).toString(16).padStart(2, "0");
}

export function rgbToHex(color: RgbColor): string {
  return `#${channelHex(color.r)}${channelHex(color.g)}${channelHex(color.b)}`;
}

export function parseCssColor(input: string): RgbColor | null {
  const source = input.trim();
  const hex6 = HEX6.exec(source);
  if (hex6) {
    const value = Number.parseInt(hex6[1] ?? "", 16);
    return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
  }
  const hex3 = HEX3.exec(source);
  if (hex3) {
    const value = hex3[1] ?? "";
    return {
      r: Number.parseInt(`${value[0] ?? "0"}${value[0] ?? "0"}`, 16),
      g: Number.parseInt(`${value[1] ?? "0"}${value[1] ?? "0"}`, 16),
      b: Number.parseInt(`${value[2] ?? "0"}${value[2] ?? "0"}`, 16),
    };
  }
  const rgb = RGB.exec(source);
  if (!rgb) return null;
  const r = Number(rgb[1]);
  const g = Number(rgb[2]);
  const b = Number(rgb[3]);
  if ([r, g, b].some((channel) => !Number.isInteger(channel) || channel < 0 || channel > 255)) return null;
  return { r, g, b };
}

function linearChannel(channel: number): number {
  const value = clamp(channel, 0, 255) / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(color: RgbColor): number {
  return 0.2126 * linearChannel(color.r) + 0.7152 * linearChannel(color.g) + 0.0722 * linearChannel(color.b);
}

export function contrastRatio(foreground: RgbColor, background: RgbColor): number {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

export function wcagThreshold(level: WcagLevel, size: TextSize): number {
  if (level === "AAA") return size === "large" ? 4.5 : 7;
  return size === "large" ? 3 : 4.5;
}

export function passesWcag(ratio: number, level: WcagLevel, size: TextSize): boolean {
  return Number.isFinite(ratio) && ratio + 1e-9 >= wcagThreshold(level, size);
}

function mixColor(from: RgbColor, to: RgbColor, amount: number): RgbColor {
  const t = clamp(amount, 0, 1);
  return {
    r: Math.round(from.r + (to.r - from.r) * t),
    g: Math.round(from.g + (to.g - from.g) * t),
    b: Math.round(from.b + (to.b - from.b) * t),
  };
}

function distance(a: RgbColor, b: RgbColor): number {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function searchToward(
  foreground: RgbColor,
  background: RgbColor,
  target: RgbColor,
  requiredRatio: number,
): RgbColor | null {
  if (contrastRatio(foreground, background) >= requiredRatio) return foreground;
  if (contrastRatio(target, background) < requiredRatio) return null;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 28; i += 1) {
    const mid = (low + high) / 2;
    const candidate = mixColor(foreground, target, mid);
    if (contrastRatio(candidate, background) >= requiredRatio) high = mid;
    else low = mid;
  }
  return mixColor(foreground, target, high);
}

export function suggestForeground(
  foreground: RgbColor,
  background: RgbColor,
  level: WcagLevel = "AA",
  size: TextSize = "normal",
): RgbColor {
  const required = wcagThreshold(level, size);
  const dark = searchToward(foreground, background, { r: 0, g: 0, b: 0 }, required);
  const light = searchToward(foreground, background, { r: 255, g: 255, b: 255 }, required);
  if (!dark && !light) return contrastRatio({ r: 0, g: 0, b: 0 }, background) >= contrastRatio({ r: 255, g: 255, b: 255 }, background)
    ? { r: 0, g: 0, b: 0 }
    : { r: 255, g: 255, b: 255 };
  if (!dark) return light as RgbColor;
  if (!light) return dark;
  return distance(foreground, dark) <= distance(foreground, light) ? dark : light;
}

function normalizeColor(color: string): string {
  const parsed = parseCssColor(color);
  if (!parsed) throw new Error("颜色仅支持 #RGB、#RRGGBB 或 rgb(r,g,b)");
  return rgbToHex(parsed);
}

function formatNumber(value: number, digits = 2): string {
  const rounded = Number(finite(value, 0).toFixed(digits));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

export function serializeGradient(angle: number, stops: readonly GradientStop[]): string {
  if (stops.length < 2 || stops.length > 8) throw new Error("渐变需要 2–8 个色标");
  const safeAngle = clamp(finite(angle, 0), 0, 360);
  const safeStops = stops
    .map((stop) => ({ color: normalizeColor(stop.color), position: clamp(finite(stop.position, 0), 0, 100) }))
    .sort((a, b) => a.position - b.position);
  const parts = safeStops.map((stop) => `${stop.color} ${formatNumber(stop.position)}%`);
  return `linear-gradient(${formatNumber(safeAngle)}deg, ${parts.join(", ")})`;
}

export function serializeBoxShadow(spec: ShadowSpec): string {
  const x = clamp(finite(spec.x, 0), -200, 200);
  const y = clamp(finite(spec.y, 0), -200, 200);
  const blur = clamp(finite(spec.blur, 0), 0, 300);
  const spread = clamp(finite(spec.spread, 0), -100, 100);
  const color = normalizeColor(spec.color);
  const prefix = spec.inset ? "inset " : "";
  return `${prefix}${formatNumber(x)}px ${formatNumber(y)}px ${formatNumber(blur)}px ${formatNumber(spread)}px ${color}`;
}

function validateContext(context: UnitContext): void {
  const values = [context.baseFontPx, context.elementFontPx, context.viewportWidthPx, context.viewportHeightPx, context.percentReferencePx];
  if (values.some((value) => !Number.isFinite(value) || value <= 0)) throw new Error("换算上下文必须全部为大于 0 的有限数值");
}

function unitToPx(value: number, unit: CssUnit, context: UnitContext): number {
  switch (unit) {
    case "px": return value;
    case "rem": return value * context.baseFontPx;
    case "em": return value * context.elementFontPx;
    case "vw": return value * context.viewportWidthPx / 100;
    case "vh": return value * context.viewportHeightPx / 100;
    case "%": return value * context.percentReferencePx / 100;
  }
}

function pxToUnit(px: number, unit: CssUnit, context: UnitContext): number {
  switch (unit) {
    case "px": return px;
    case "rem": return px / context.baseFontPx;
    case "em": return px / context.elementFontPx;
    case "vw": return px / context.viewportWidthPx * 100;
    case "vh": return px / context.viewportHeightPx * 100;
    case "%": return px / context.percentReferencePx * 100;
  }
}

export function convertCssUnit(value: number, from: CssUnit, to: CssUnit, context: UnitContext): number {
  if (!Number.isFinite(value)) throw new Error("换算值必须是有限数值");
  validateContext(context);
  if (!CSS_UNITS.includes(from) || !CSS_UNITS.includes(to)) throw new Error("不支持的 CSS 单位");
  return pxToUnit(unitToPx(value, from, context), to, context);
}

export function splitIdentifier(input: string): readonly string[] {
  return input
    .trim()
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(/\s+/u)
    .filter(Boolean)
    .map((part) => part.toLowerCase());
}

export function convertCssCase(input: string, target: CssCase): string {
  const words = splitIdentifier(input);
  if (words.length === 0) return "";
  const cap = (word: string): string => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`;
  switch (target) {
    case "camel": return `${words[0]}${words.slice(1).map(cap).join("")}`;
    case "pascal": return words.map(cap).join("");
    case "snake": return words.join("_");
    case "kebab": return words.join("-");
    case "constant": return words.join("_").toUpperCase();
  }
}

function numberInput(value: number, min: number, max: number, step = 1): HTMLInputElement {
  return h("input", {
    class: "input",
    attrs: { type: "number", value: String(value), min: String(min), max: String(max), step: String(step) },
  }) as HTMLInputElement;
}

function rangeInput(value: number, min: number, max: number, step = 1): HTMLInputElement {
  return h("input", {
    class: "input",
    attrs: { type: "range", value: String(value), min: String(min), max: String(max), step: String(step) },
  }) as HTMLInputElement;
}

function setSafeStyle(element: HTMLElement, property: "background" | "box-shadow" | "color", value: string): void {
  if (property === "color" && !SAFE_COLOR.test(value)) throw new Error("不安全的颜色值");
  if (property === "background" && !value.startsWith("linear-gradient(")) throw new Error("不安全的背景值");
  if (property === "box-shadow" && !/^(?:inset )?-?[\d.]+px -?[\d.]+px [\d.]+px -?[\d.]+px #[0-9a-f]{6}$/iu.test(value)) {
    throw new Error("不安全的阴影值");
  }
  element.style.setProperty(property, value);
}

type Mode = "contrast" | "gradient" | "shadow" | "units" | "case";
const MODES: readonly Mode[] = ["contrast", "gradient", "shadow", "units", "case"];
const MODE_LABELS: Readonly<Record<Mode, string>> = {
  contrast: "对比度",
  gradient: "Gradient",
  shadow: "Box Shadow",
  units: "单位换算",
  case: "CSS Case",
};

export default function createDesignTool(ctx: ToolContext): ToolHandle {
  const root = h("section", { class: "tool-workspace" });
  const mode = select(MODES.map((item) => [item, MODE_LABELS[item]] as const));
  mode.value = readMode(ctx, MODES, "contrast");
  const panel = h("div", { class: "tool-panel" });
  const note = h("p", { class: "tool-field-hint" }, "所有计算仅在当前浏览器本地完成；预览样式只使用经过解析、夹取和白名单序列化的参数。");
  root.append(field("功能", mode), note, panel);

  const renderContrast = (): void => {
    const foreground = textInput("#111827", { mono: true, value: "#6b7280" });
    const background = textInput("#ffffff", { mono: true, value: "#ffffff" });
    const level = select([["AA", "AA"], ["AAA", "AAA"]]);
    const size = select([["normal", "普通文本"], ["large", "大文本"]]);
    const result = h("pre", { class: "tool-output mono", attrs: { "aria-live": "polite" } });
    const preview = h("div", { class: "tool-output", attrs: { "aria-label": "对比度预览" } }, "The quick brown fox / 示例文字 123");
    const error = errorLine();

    const update = (): void => {
      const fg = parseCssColor(foreground.value);
      const bg = parseCssColor(background.value);
      if (!fg || !bg) {
        showError(error, "颜色仅支持 #RGB、#RRGGBB 或 rgb(r,g,b)");
        result.textContent = "";
        return;
      }
      showError(error, "");
      const ratio = contrastRatio(fg, bg);
      const rows = (["AA", "AAA"] as const).flatMap((candidateLevel) => (["normal", "large"] as const).map((candidateSize) => {
        const threshold = wcagThreshold(candidateLevel, candidateSize);
        return `${candidateLevel} ${candidateSize === "normal" ? "普通" : "大字"}: ${passesWcag(ratio, candidateLevel, candidateSize) ? "通过" : "未通过"}（需 ${threshold}:1）`;
      }));
      const suggestion = suggestForeground(fg, bg, level.value as WcagLevel, size.value as TextSize);
      const suggestedRatio = contrastRatio(suggestion, bg);
      result.textContent = [`当前对比度: ${ratio.toFixed(2)}:1`, ...rows, `补救前景色: ${rgbToHex(suggestion)}（${suggestedRatio.toFixed(2)}:1）`].join("\n");
      setSafeStyle(preview, "color", rgbToHex(fg));
      setSafeStyle(preview, "background", serializeGradient(0, [{ color: rgbToHex(bg), position: 0 }, { color: rgbToHex(bg), position: 100 }]));
    };

    const remedy = button("应用补救前景色", () => {
      const fg = parseCssColor(foreground.value);
      const bg = parseCssColor(background.value);
      if (!fg || !bg) return;
      foreground.value = rgbToHex(suggestForeground(fg, bg, level.value as WcagLevel, size.value as TextSize));
      update();
    }, "primary");
    [foreground, background, level, size].forEach((control) => control.addEventListener("input", update));
    panel.append(h("div", { class: "tool-grid-2" }, field("前景色（HEX / RGB）", foreground), field("背景色（HEX / RGB）", background)), h("div", { class: "tool-grid-2" }, field("补救目标", level), field("文字尺寸", size)), actions(remedy, copyButton(() => result.textContent ?? "", ctx.toast, "复制报告")), preview, result, error);
    update();
  };

  const renderGradient = (): void => {
    const angle = rangeInput(135, 0, 360);
    const angleNumber = numberInput(135, 0, 360);
    const stops: Array<{ color: HTMLInputElement; position: HTMLInputElement; row: HTMLElement }> = [];
    const list = h("div", { class: "tool-panel" });
    const preview = h("div", { class: "tool-output", attrs: { "aria-label": "Gradient 预览" } }, "Gradient preview");
    const output = h("pre", { class: "tool-output mono" });
    const error = errorLine();

    const update = (): void => {
      try {
        const css = serializeGradient(Number(angleNumber.value), stops.map((stop) => ({ color: stop.color.value, position: Number(stop.position.value) })));
        showError(error, "");
        output.textContent = `background: ${css};`;
        setSafeStyle(preview, "background", css);
      } catch (cause) {
        showError(error, cause instanceof Error ? cause.message : String(cause));
      }
    };

    const addStop = (colorValue = "#3b82f6", positionValue = 50): void => {
      if (stops.length >= 8) return;
      const color = h("input", { class: "input", attrs: { type: "color", value: normalizeColor(colorValue), "aria-label": "色标颜色" } }) as HTMLInputElement;
      const position = rangeInput(positionValue, 0, 100);
      const positionNumber = numberInput(positionValue, 0, 100);
      const row = h("div", { class: "tool-grid-3" }, field("颜色", color), field("位置", position), field("位置 %", positionNumber));
      const entry = { color, position, row };
      stops.push(entry);
      const syncRange = (): void => { positionNumber.value = position.value; update(); };
      const syncNumber = (): void => { position.value = String(clamp(Number(positionNumber.value), 0, 100)); update(); };
      color.addEventListener("input", update);
      position.addEventListener("input", syncRange);
      positionNumber.addEventListener("input", syncNumber);
      list.append(row);
      update();
    };

    angle.addEventListener("input", () => { angleNumber.value = angle.value; update(); });
    angleNumber.addEventListener("input", () => { angle.value = String(clamp(Number(angleNumber.value), 0, 360)); update(); });
    addStop("#2563eb", 0);
    addStop("#7c3aed", 50);
    addStop("#ec4899", 100);
    panel.append(h("div", { class: "tool-grid-2" }, field("角度", angle), field("角度 °", angleNumber)), list, actions(button("添加色标", () => addStop(), "primary"), button("移除末尾色标", () => { if (stops.length <= 2) return; const removed = stops.pop(); removed?.row.remove(); update(); }), copyButton(() => output.textContent ?? "", ctx.toast, "复制 CSS")), preview, output, error);
    update();
  };

  const renderShadow = (): void => {
    const x = numberInput(0, -200, 200);
    const y = numberInput(16, -200, 200);
    const blur = numberInput(40, 0, 300);
    const spread = numberInput(-12, -100, 100);
    const color = h("input", { class: "input", attrs: { type: "color", value: "#111827" } }) as HTMLInputElement;
    const inset = h("input", { attrs: { type: "checkbox" } }) as HTMLInputElement;
    const preview = h("div", { class: "tool-output", attrs: { "aria-label": "Box shadow 预览" } }, "Box shadow preview");
    const output = h("pre", { class: "tool-output mono" });
    const error = errorLine();
    const update = (): void => {
      try {
        const css = serializeBoxShadow({ x: Number(x.value), y: Number(y.value), blur: Number(blur.value), spread: Number(spread.value), color: color.value, inset: inset.checked });
        showError(error, "");
        output.textContent = `box-shadow: ${css};`;
        setSafeStyle(preview, "box-shadow", css);
      } catch (cause) {
        showError(error, cause instanceof Error ? cause.message : String(cause));
      }
    };
    [x, y, blur, spread, color, inset].forEach((control) => control.addEventListener("input", update));
    panel.append(h("div", { class: "tool-grid-3" }, field("X px", x), field("Y px", y), field("Blur px", blur)), h("div", { class: "tool-grid-3" }, field("Spread px", spread), field("颜色", color), field("Inset", inset)), actions(copyButton(() => output.textContent ?? "", ctx.toast, "复制 CSS")), preview, output, error);
    update();
  };

  const renderUnits = (): void => {
    const value = numberInput(16, -100000, 100000, 0.01);
    const from = select(CSS_UNITS.map((unit) => [unit, unit] as const));
    const baseFont = numberInput(16, 1, 256, 0.1);
    const elementFont = numberInput(16, 1, 256, 0.1);
    const viewportWidth = numberInput(1440, 1, 100000, 1);
    const viewportHeight = numberInput(900, 1, 100000, 1);
    const percentReference = numberInput(1440, 1, 100000, 1);
    const output = h("pre", { class: "tool-output mono", attrs: { "aria-live": "polite" } });
    const error = errorLine();
    const update = (): void => {
      try {
        const context: UnitContext = { baseFontPx: Number(baseFont.value), elementFontPx: Number(elementFont.value), viewportWidthPx: Number(viewportWidth.value), viewportHeightPx: Number(viewportHeight.value), percentReferencePx: Number(percentReference.value) };
        const source = from.value as CssUnit;
        const numeric = Number(value.value);
        output.textContent = CSS_UNITS.map((unit) => `${unit.padStart(3, " ")}: ${formatNumber(convertCssUnit(numeric, source, unit, context), 6)}`).join("\n");
        showError(error, "");
      } catch (cause) {
        output.textContent = "";
        showError(error, cause instanceof Error ? cause.message : String(cause));
      }
    };
    [value, from, baseFont, elementFont, viewportWidth, viewportHeight, percentReference].forEach((control) => control.addEventListener("input", update));
    panel.append(h("div", { class: "tool-grid-3" }, field("数值", value), field("来源单位", from), field("Root / rem (px)", baseFont)), h("div", { class: "tool-grid-3" }, field("Element / em (px)", elementFont), field("Viewport width (px)", viewportWidth), field("Viewport height (px)", viewportHeight)), field("百分比参考长度 (px)", percentReference, "% 本身没有固定物理基准；这里按你指定的参考长度换算。"), output, error);
    update();
  };

  const renderCase = (): void => {
    const input = textInput("HTTP response code", { mono: true, value: "HTTP response code" });
    const output = h("pre", { class: "tool-output mono", attrs: { "aria-live": "polite" } });
    const update = (): void => {
      const source = input.value;
      output.textContent = CSS_CASES.map((target) => `${target.padEnd(8, " ")}: ${convertCssCase(source, target)}`).join("\n");
    };
    input.addEventListener("input", update);
    panel.append(field("标识符 / 文本", input, "支持空格、连字符、下划线、camelCase、PascalCase 与连续大写缩写拆分。"), actions(copyButton(() => output.textContent ?? "", ctx.toast, "复制全部")), output);
    update();
  };

  const render = (): void => {
    panel.replaceChildren();
    switch (mode.value as Mode) {
      case "contrast": renderContrast(); break;
      case "gradient": renderGradient(); break;
      case "shadow": renderShadow(); break;
      case "units": renderUnits(); break;
      case "case": renderCase(); break;
    }
  };

  mode.addEventListener("change", () => { syncMode(mode.value); render(); });
  render();
  return {
    element: root,
    unmount: () => {
      mode.removeEventListener("change", render);
      panel.replaceChildren();
      root.replaceChildren();
    },
  };
}
