import { h } from "../lib/dom";
import { actions, button, field, readMode, select, showError, syncMode, textInput } from "./shared";
import type { ToolContext, ToolHandle } from "./types";

type Mode = "units" | "date" | "bigint" | "float" | "mock";
const MODES: readonly Mode[] = ["units", "date", "bigint", "float", "mock"];
const UNITS = ["B", "KB", "KiB", "MiB", "GB", "GiB", "Mbps", "MB/s"] as const;
const FACTORS: Record<(typeof UNITS)[number], number> = {
  B: 1, KB: 1000, KiB: 1024, MiB: 1024 ** 2, GB: 1000 ** 3, GiB: 1024 ** 3, Mbps: 125000, "MB/s": 1000000,
};

function dateValue(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) throw new Error("请输入有效的 YYYY-MM-DD 日期");
  const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new Error("日期不存在");
  return date.getTime();
}

function randomBytes(length: number): Uint8Array {
  if (!globalThis.crypto?.getRandomValues) throw new Error("当前环境不支持安全随机源");
  const result = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += 65536) globalThis.crypto.getRandomValues(result.subarray(offset, Math.min(offset + 65536, length)));
  return result;
}

export default function createNumericTool(ctx: ToolContext): ToolHandle {
  const root = h("section", { class: "tool-workspace" });
  const tabs = select(MODES.map((mode) => [mode, ({ units: "单位换算", date: "日期计算", bigint: "BigInt", float: "IEEE 754", mock: "模拟数据" } satisfies Record<Mode, string>)[mode]] as const));
  const panel = h("div", { class: "tool-panel" });
  root.append(field("功能", tabs), panel);
  tabs.value = readMode(ctx, MODES, "units");

  const render = (): void => {
    panel.replaceChildren();
    const mode = tabs.value as Mode;
    const output = h("pre", { class: "tool-output mono" });
    const error = h("p", { class: "form-error", attrs: { role: "alert" } }); error.hidden = true;
    const run = (fn: () => string): void => {
      try { output.textContent = fn(); showError(error, ""); }
      catch (reason) { output.textContent = ""; showError(error, reason instanceof Error ? reason.message : "计算失败"); }
    };
    let controls: HTMLElement;
    if (mode === "units") {
      const value = textInput("数值", { value: "1" }); const from = select(UNITS.map((unit) => [unit, unit] as const)); const to = select(UNITS.map((unit) => [unit, unit] as const)); to.value = "MiB";
      controls = actions(button("换算", () => run(() => { const number = Number(value.value); if (!value.value.trim() || !Number.isFinite(number)) throw new Error("请输入有限数值"); const result = number * FACTORS[from.value as keyof typeof FACTORS] / FACTORS[to.value as keyof typeof FACTORS]; if (!Number.isFinite(result)) throw new Error("结果溢出"); return `${number} ${from.value} = ${result} ${to.value}`; })));
      panel.append(field("数值", value), field("从", from), field("到", to), controls);
    } else if (mode === "date") {
      const first = textInput("起始日期", { type: "date" }); const second = textInput("结束日期", { type: "date" }); const count = textInput("天数（可正可负）", { value: "0" });
      controls = actions(button("计算两日期间隔", () => run(() => `${Math.abs(dateValue(second.value) - dateValue(first.value)) / 86400000} 天`)), button("日期加减天数", () => run(() => { const days = Number(count.value); if (!Number.isSafeInteger(days)) throw new Error("天数必须为安全整数"); const time = dateValue(first.value) + days * 86400000; const date = new Date(time); if (!Number.isFinite(time) || Number.isNaN(date.getTime())) throw new Error("日期结果超出范围"); return date.toISOString().slice(0, 10); })));
      panel.append(field("日期 A", first), field("日期 B", second), field("加减天数", count), controls);
    } else if (mode === "bigint") {
      const left = textInput("整数 A", { value: "0" }); const op = select([["+", "+"], ["-", "−"], ["*", "×"], ["/", "÷"]]); const right = textInput("整数 B", { value: "1" });
      controls = actions(button("计算", () => run(() => { if (!/^[+-]?\d+$/u.test(left.value.trim()) || !/^[+-]?\d+$/u.test(right.value.trim())) throw new Error("请输入十进制整数"); const a = BigInt(left.value); const b = BigInt(right.value); if (op.value === "/" && b === 0n) throw new Error("不能除以零"); return (op.value === "+" ? a + b : op.value === "-" ? a - b : op.value === "*" ? a * b : a / b).toString(); })));
      panel.append(field("整数 A", left), field("运算", op), field("整数 B", right), controls);
    } else if (mode === "float") {
      const value = textInput("浮点数", { value: "1.5" }); const precision = select([["32", "float32"], ["64", "float64"]]);
      controls = actions(button("查看位表示", () => run(() => { const number = Number(value.value); if (value.value.trim() === "" || Number.isNaN(number)) throw new Error("请输入有效浮点数"); const buffer = new ArrayBuffer(8); const view = new DataView(buffer); if (precision.value === "32") { view.setFloat32(0, number); const bits = view.getUint32(0); return `float32 hex: 0x${bits.toString(16).padStart(8, "0")}\n符号: ${bits >>> 31}\n指数: ${(bits >>> 23) & 255}\n尾数: ${bits & 0x7fffff}`; } view.setFloat64(0, number); const high = view.getUint32(0); const low = view.getUint32(4); return `float64 hex: 0x${high.toString(16).padStart(8, "0")}${low.toString(16).padStart(8, "0")}\n符号: ${high >>> 31}\n指数: ${(high >>> 20) & 2047}\n尾数: ${(high & 0xfffff).toString(16).padStart(5, "0")}${low.toString(16).padStart(8, "0")}`; })));
      panel.append(field("浮点数", value), field("精度", precision), controls);
    } else {
      const kind = select([["integer", "整数"], ["decimal", "小数"], ["hex", "十六进制字符串"], ["uuid", "UUID"], ["boolean", "布尔值"]]); const amount = textInput("条数（1–10000）", { value: "10" });
      controls = actions(button("生成本地数据", () => run(() => { const n = Number(amount.value); if (!Number.isInteger(n) || n < 1 || n > 10000) throw new Error("条数须为 1–10000 的整数"); const bytes = randomBytes(n * (kind.value === "uuid" ? 16 : 4)); const rows: string[] = []; for (let i = 0; i < n; i += 1) { const x = ((bytes[i * 4] ?? 0) * 0x1000000 + (bytes[i * 4 + 1] ?? 0) * 0x10000 + (bytes[i * 4 + 2] ?? 0) * 0x100 + (bytes[i * 4 + 3] ?? 0)) >>> 0; if (kind.value === "integer") rows.push(String(x)); else if (kind.value === "decimal") rows.push(`${x}.${(x % 10000).toString().padStart(4, "0")}`); else if (kind.value === "hex") rows.push(Array.from(bytes.subarray(i * 4, i * 4 + 4), (byte) => byte.toString(16).padStart(2, "0")).join("")); else if (kind.value === "boolean") rows.push(x % 2 ? "true" : "false"); else { const hex = Array.from(bytes.subarray(i * 16, i * 16 + 16), (byte) => byte.toString(16).padStart(2, "0")).join(""); rows.push(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((Number.parseInt(hex.slice(16, 17), 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20)}`); } } return rows.join("\n"); })));
      panel.append(field("数据类型", kind), field("条数", amount), controls);
    }
    panel.append(error, output);
  };
  tabs.addEventListener("change", () => { syncMode(tabs.value); render(); });
  render();
  const abort = (): void => { panel.replaceChildren(); };
  ctx.signal.addEventListener("abort", abort, { once: true });
  return { element: root, unmount: () => { ctx.signal.removeEventListener("abort", abort); panel.replaceChildren(); } };
}
