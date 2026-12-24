import { h } from "../lib/dom";
import { actions, button, copyButton, errorLine, field, showError, textarea } from "./shared";
import type { ToolContext, ToolHandle } from "./types";

const MAX_INPUT = 1024 * 1024;
const MAX_STEPS = 20;
export type DetectedKind = "json" | "jwt" | "timestamp" | "base64" | "hex" | "cron";
export interface Detection { kind: DetectedKind; label: string; reason: string; confidence: number; }
export type PipelineStep = "trim" | "url-decode" | "url-encode" | "base64-decode" | "base64-encode" | "json-pretty";

function bytes(value: string): number { return new TextEncoder().encode(value).byteLength; }
function base64Decode(value: string): string { const clean = value.trim().replace(/-/gu, "+").replace(/_/gu, "/"); if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(clean) || clean.length % 4 === 1) throw new Error("Base64 格式无效"); const raw = atob(clean.padEnd(Math.ceil(clean.length / 4) * 4, "=")); return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(raw, (c) => c.charCodeAt(0))); }
function base64Encode(value: string): string { const bytesValue = new TextEncoder().encode(value); let raw = ""; for (const byte of bytesValue) raw += String.fromCharCode(byte); return btoa(raw); }

export function detectInput(value: string): Detection[] {
  const input = value.trim(); if (input === "") return [];
  const result: Detection[] = [];
  try { const parsed: unknown = JSON.parse(input); if (parsed !== undefined) result.push({ kind: "json", label: "JSON", reason: "可被 JSON.parse 解析", confidence: 0.98 }); } catch { /* 不是 JSON */ }
  if (/^\S+\.\S+\.\S+$/.test(input)) { try { base64Decode(input.split(".")[1] ?? ""); result.push({ kind: "jwt", label: "JWT", reason: "包含三段 Base64URL 编码片段", confidence: 0.9 }); } catch { /* 不是 JWT */ } }
  if (/^\d{10,13}$/.test(input)) result.push({ kind: "timestamp", label: "Unix 时间戳", reason: `${input.length === 10 ? "秒" : "毫秒"}级数字`, confidence: 0.85 });
  if (/^(?:[A-Fa-f0-9]{2}){2,}$/.test(input)) result.push({ kind: "hex", label: "Hex", reason: "偶数长度十六进制字符串", confidence: 0.82 });
  if (/^[A-Za-z0-9+/=_-]{8,}$/.test(input) && !/\s/u.test(input)) { try { base64Decode(input); result.push({ kind: "base64", label: "Base64", reason: "可解码为 UTF-8 文本", confidence: 0.72 }); } catch { /* 不是 Base64 */ } }
  if (/^(?:\S+\s+){4}\S+$/.test(input)) result.push({ kind: "cron", label: "Cron", reason: "符合五段定时表达式形状", confidence: 0.68 });
  return result.sort((a, b) => b.confidence - a.confidence);
}

export function runPipeline(input: string, steps: readonly PipelineStep[]): string {
  if (bytes(input) > MAX_INPUT) throw new Error(`输入超过 ${MAX_INPUT} 字节限制`);
  if (steps.length > MAX_STEPS) throw new Error(`流水线最多 ${MAX_STEPS} 步`);
  return steps.reduce((value, step) => {
    switch (step) {
      case "trim": return value.trim();
      case "url-decode": return decodeURIComponent(value);
      case "url-encode": return encodeURIComponent(value);
      case "base64-decode": return base64Decode(value);
      case "base64-encode": return base64Encode(value);
      case "json-pretty": return JSON.stringify(JSON.parse(value), null, 2);
      default: return value;
    }
  }, input);
}

const STEP_LABELS: Record<PipelineStep, string> = { trim: "去除首尾空白", "url-decode": "URL 解码", "url-encode": "URL 编码", "base64-decode": "Base64 解码", "base64-encode": "Base64 编码", "json-pretty": "JSON 格式化" };
export default function createAssistTool(ctx: ToolContext): ToolHandle {
  const input = textarea("粘贴待识别或处理的内容", { rows: 10 });
  const result = textarea("结果", { rows: 10, readonly: true });
  const live = h("p", { class: "tool-field-hint", attrs: { role: "status" } });
  const error = errorLine();
  const steps: PipelineStep[] = [];
  const stepSelect = h("select", { class: "input" }) as HTMLSelectElement;
  for (const step of Object.keys(STEP_LABELS) as PipelineStep[]) stepSelect.append(h("option", { attrs: { value: step } }, STEP_LABELS[step]));
  const stepList = h("div", { class: "tool-row" });
  const run = (): void => { try { result.value = runPipeline(input.value, steps); showError(error, ""); live.textContent = `已执行 ${steps.length} 步`; } catch (reason) { result.value = ""; showError(error, reason instanceof Error ? reason.message : "流水线失败"); } };
  const add = button("添加步骤", () => { if (steps.length >= MAX_STEPS) return; steps.push(stepSelect.value as PipelineStep); const chip = button(`${steps.length}. ${STEP_LABELS[steps.at(-1) as PipelineStep]} ×`, () => { const index = [...stepList.children].indexOf(chip); if (index >= 0) steps.splice(index, 1); chip.remove(); }); stepList.append(chip); });
  const identify = button("智能识别", () => { const found = detectInput(input.value); live.textContent = found.length ? found.map((item) => `${item.label}（${Math.round(item.confidence * 100)}%：${item.reason}）`).join("；") : "没有足够把握的格式，未自动猜测"; });
  const element = h("section", { class: "tool-body" }, field("输入", input), actions(identify, add, button("执行流水线", run, "primary")), field("步骤", stepList), error, field("结果", result), live, copyButton(() => result.value, ctx.toast));
  return { element, unmount: () => { input.value = ""; result.value = ""; stepList.replaceChildren(); steps.length = 0; } };
}
