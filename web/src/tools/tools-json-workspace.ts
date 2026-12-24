import { h } from "../lib/dom";
import { actions, button, copyButton, errorLine, field, guard, readMode, select, setStats, showError, stats, syncMode, textarea, textInput } from "./shared";
import type { ToolFactory } from "./types";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_DEPTH = 100;
const MAX_NODES = 100_000;
const PATH_HINT = '仅支持 $、.属性（字母、数字、_、$，不能以数字开头）、[0] 等非负索引、.* 和 [*]。特殊键用 ["a.b"] 或 [\'a.b\']，支持 JSON 转义。不支持递归、切片、联合或过滤。结果始终为数组。';

function checkValue(value: Json, depth = 0): number {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("数字超出 JavaScript 可表示的范围");
  if (value === null || typeof value !== "object") return 1;
  if (depth >= MAX_DEPTH) throw new Error(`JSON 嵌套超过 ${MAX_DEPTH} 层`);
  const children = Array.isArray(value) ? value : Object.values(value);
  let count = 1;
  for (const child of children) {
    count += checkValue(child, depth + 1);
    if (count > MAX_NODES) throw new Error(`JSON 节点超过 ${MAX_NODES} 个`);
  }
  return count;
}

export function parseJson(text: string): Json {
  if (text.length > MAX_JSON_BYTES || new TextEncoder().encode(text).length > MAX_JSON_BYTES) {
    throw new Error("输入超过 2 MiB（UTF-8）上限");
  }
  if (!text.trim()) throw new Error("请输入 JSON");
  let value: Json;
  try {
    value = JSON.parse(text) as Json;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const position = /position (\d+)/u.exec(message)?.[1];
    const lines = position ? text.slice(0, Number(position)).split(/\r\n?|\n/u) : [];
    const where = lines.length ? `第 ${lines.length} 行第 ${(lines.at(-1)?.length ?? 0) + 1} 列，` : "";
    throw new Error(`JSON 解析失败：${where}${message}`);
  }
  checkValue(value);
  return value;
}

function sorted(value: Json): Json {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sorted);
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, child]) => [key, sorted(child)]));
}

export function formatJson(value: Json, operation = "format"): string {
  if (operation === "validate") return "校验通过：有效 JSON";
  return JSON.stringify(operation === "sort" ? sorted(value) : value, null, operation === "compact" ? 0 : 2);
}

const WILDCARD = Symbol("wildcard");
type Step = string | number | typeof WILDCARD;

// 逐字符处理引号和反斜杠，避免将键中的 ]、点或 * 当作路径操作符。
function readKey(path: string, start: number): [string, number] {
  const quote = path[start];
  let key = "";
  for (let i = start + 1; i < path.length; i++) {
    const char = path[i];
    if (char === quote) {
      if (path[i + 1] !== "]") break;
      return [key, i + 2];
    }
    if (char === "\\") {
      const escape = path[++i];
      if (escape === "'" && quote === "'") key += "'";
      else {
        const end = i + (escape === "u" ? 5 : 1);
        try {
          key += JSON.parse(`"${path.slice(i - 1, end)}"`) as string;
        } catch {
          throw new Error(`JSONPath 第 ${i} 位转义无效`);
        }
        i = end - 1;
      }
    } else {
      if (path.charCodeAt(i) < 32) throw new Error("JSONPath 键中的控制字符需要转义");
      key += char;
    }
  }
  throw new Error(`JSONPath 第 ${start + 1} 位引号或方括号未闭合`);
}

function steps(expression: string): Step[] {
  if (expression.length > 4096) throw new Error("JSONPath 超过 4096 字符");
  const path = expression.trim();
  if (path[0] !== "$") throw new Error("JSONPath 必须以 $ 开头");
  const result: Step[] = [];
  const token = /\.(\*|[\p{L}_$][\p{L}\p{N}_$]*)|\[(\*|0|[1-9]\d*)\]/uy;
  for (let i = 1; i < path.length;) {
    if (path[i] === "[" && (path[i + 1] === '"' || path[i + 1] === "'")) {
      const [key, next] = readKey(path, i + 1);
      result.push(key);
      i = next;
      continue;
    }
    token.lastIndex = i;
    const match = token.exec(path);
    if (!match) throw new Error(`JSONPath 第 ${i + 1} 位语法不支持`);
    if (match[1] === "*" || match[2] === "*") result.push(WILDCARD);
    else if (match[1] !== undefined) result.push(match[1]);
    else {
      const index = Number(match[2]);
      if (!Number.isSafeInteger(index)) throw new Error("JSONPath 索引超出安全整数范围");
      result.push(index);
    }
    i = token.lastIndex;
  }
  return result;
}

export function queryJsonPath(value: Json, expression: string): Json[] {
  let matches = [value];
  for (const step of steps(expression)) {
    const next: Json[] = [];
    for (const item of matches) {
      if (item === null || typeof item !== "object") continue;
      if (step === WILDCARD) {
        for (const child of Object.values(item)) next.push(child);
      } else if (Array.isArray(item)) {
        if (typeof step === "number" && item[step] !== undefined) next.push(item[step]);
      } else if (typeof step === "string" && Object.hasOwn(item, step) && item[step] !== undefined) {
        next.push(item[step]);
      }
    }
    matches = next;
  }
  return matches;
}

const LANGUAGES = ["TypeScript", "Go", "Python", "Java", "Rust"] as const;
export type Language = typeof LANGUAGES[number];
const TYPES = {
  TypeScript: ["boolean", "number", "string", "unknown"],
  Go: ["bool", "float64", "string", "interface{}"],
  Python: ["bool", "float", "str", "object"],
  Java: ["Boolean", "Double", "String", "Object"],
  Rust: ["bool", "f64", "String", "serde_json::Value"],
};

function uniqueName(): (base: string) => string {
  const used = new Map<string, number>();
  return (base: string): string => {
    let n = used.get(base) ?? 1;
    let name = base;
    while (used.has(name)) name = base + ++n;
    used.set(base, n);
    used.set(name, 1);
    return name;
  };
}

function identifier(key: string): string {
  const name = key.slice(0, 64).replace(/[^a-zA-Z0-9]+/gu, " ").trim().replace(/(?:^| )\w/gu, s => s.trim().toUpperCase());
  return /^[A-Z]/u.test(name) ? name : `Field${name}`;
}

function fieldLine(language: Language, field: { key: string; name: string; optional: boolean; type: string }): string {
  const { key, name, optional, type } = field;
  const quoted = JSON.stringify(key);
  switch (language) {
    case "TypeScript": return `  ${quoted}${optional ? "?" : ""}: ${type};`;
    case "Python": return `    ${quoted}: ${optional ? `NotRequired[${type}]` : type},`;
    case "Go": {
      const tag = key !== "-" && /^[\p{L}\p{N}_ .-]+$/u.test(key) ? ` \`json:${quoted}\`` : "";
      return `    ${name} ${type}${tag}`;
    }
    case "Rust": return `    pub field_${name.toLowerCase()}: ${type},`;
    case "Java": return `    public ${type} field${name};`;
  }
}

function declaration(language: Language, name: string, fields: string[]): string {
  const body = fields.join("\n");
  switch (language) {
    case "TypeScript": return `export interface ${name} {\n${body}\n}`;
    case "Go": return `type ${name} struct {\n${body}\n}`;
    case "Python": return `${name} = TypedDict("${name}", {\n${body}\n})`;
    case "Java": return `class ${name} {\n${body}\n}`;
    case "Rust": return `pub struct ${name} {\n${body}\n}`;
  }
}

function wrap(language: Language, type: string, array: boolean): string {
  switch (language) {
    case "TypeScript": return array ? `Array<${type}>` : `${type} | null`;
    case "Go": return array ? `[]${type}` : `*${type}`;
    case "Python": return array ? `list[${type}]` : `${type} | None`;
    case "Java": return array ? `java.util.List<${type}>` : type;
    case "Rust": return array ? `Vec<${type}>` : `Option<${type}>`;
  }
}

// 按同一位置的所有样本合并字段。缺失和显式 null 分别处理；类型冲突不猜测。
export function generateJsonTypes(value: Json, language: Language): string {
  if (!LANGUAGES.includes(language)) throw new Error("不支持的生成语言");
  const declarations: string[] = [];
  const model = uniqueName();
  const types = TYPES[language];
  const fallback = types[3] ?? "";
  let fieldCount = 0;
  function objectType(objects: Record<string, Json>[], name: string): string {
    const groups = new Map<string, Json[]>();
    for (const object of objects) {
      for (const [key, child] of Object.entries(object)) {
        const samples = groups.get(key) ?? [];
        samples.push(child);
        groups.set(key, samples);
      }
    }
    fieldCount += groups.size;
    if (fieldCount > 5000) throw new Error("结构生成最多支持 5000 个字段");
    const unique = uniqueName();
    const fields: string[] = [];
    for (const [key, samples] of groups) {
      const optional = samples.length < objects.length;
      const base = identifier(key);
      const field = unique(language === "Rust" ? base.toLowerCase() : base);
      const type = infer(samples, base, optional);
      fields.push(fieldLine(language, { key, name: field, type, optional }));
    }
    declarations.push(declaration(language, name, fields));
    return name;
  }
  function infer(samples: Json[], hint: string, optional = false): string {
    const values = samples.filter(item => item !== null);
    const first = values[0];
    if (first === undefined) return fallback;
    if (values.some(item => typeof item !== typeof first || Array.isArray(item) !== Array.isArray(first))) return fallback;
    let type: string;
    if (Array.isArray(first)) {
      type = wrap(language, infer((values as Json[][]).flat(), `${hint}Item`), true);
    } else if (typeof first === "object") {
      type = objectType(values as Record<string, Json>[], hint === "" ? "Root" : model(`Model${hint}`));
    } else {
      type = types[typeof first === "boolean" ? 0 : typeof first === "number" ? 1 : 2] ?? fallback;
    }
    const missingAsNull = optional && language !== "TypeScript" && language !== "Python";
    return missingAsNull || values.length !== samples.length ? wrap(language, type, false) : type;
  }
  const root = infer([value], "");
  if (root !== "Root") {
    declarations.push({
      TypeScript: `export type Root = ${root};`, Go: `type Root = ${root}`, Python: `Root = ${root}`,
      Java: `class Root { public ${root} value; }`, Rust: `pub type Root = ${root};`,
    }[language]);
  }
  if (language === "Python") declarations.unshift("from typing import NotRequired, TypedDict");
  return declarations.join("\n\n");
}

// 子树首次打开时才创建 DOM；宽数组分批添加，不一次生成数万个元素。
function treeNode(value: Json, label: string, open = false): HTMLElement {
  if (value === null || typeof value !== "object") return h("div", {}, `${label}: ${JSON.stringify(value)}`);
  const keys = Array.isArray(value) ? null : Object.keys(value);
  const size = Array.isArray(value) ? value.length : keys?.length ?? 0;
  const node = h("details", {}, h("summary", {}, `${label}: ${keys ? "对象" : "数组"} (${size})`));
  const children = h("ul");
  let offset = 0;
  const more = button("继续显示 100 项", (): void => {
    more.remove();
    appendPage();
  });
  function appendPage(): void {
    const end = Math.min(offset + 100, size);
    for (; offset < end; offset++) {
      const key = keys?.[offset] ?? "";
      const child = Array.isArray(value) ? value[offset] : (value as Record<string, Json>)[key];
      if (child !== undefined) children.append(h("li", {}, treeNode(child, keys ? JSON.stringify(key) : `[${offset}]`)));
    }
    node.append(children);
    if (offset < size) node.append(more);
  }
  node.addEventListener("toggle", () => {
    if (node.open && !children.parentNode) appendPage();
  });
  node.open = open;
  return node;
}

const MODES = { format: "格式化与校验", jsonpath: "JSONPath 查询", codegen: "生成结构", tree: "树形预览" };
type Mode = keyof typeof MODES;
export function jsonMode(search: string): Mode {
  const mode = new URLSearchParams(search).get("mode")?.toLowerCase() ?? "";
  if (mode === "path" || mode === "jsonpaths") return "jsonpath";
  if (mode === "code" || mode === "types") return "codegen";
  return Object.hasOwn(MODES, mode) ? mode as Mode : "format";
}

const factory: ToolFactory = (ctx) => {
  let mode = readMode(ctx, ["format", "jsonpath", "codegen", "tree"] as const, jsonMode(ctx.query.toString()));
  const input = textarea('粘贴 JSON，或点击「示例」', { rows: 14 });
  const output = textarea("处理结果", { rows: 14, readonly: true });
  const path = textInput("$.users[*].name", { value: "$.users[*].name", mono: true });
  const language = select(LANGUAGES.map(item => [item, item] as const));
  const operation = select([["format", "美化（2 空格）"], ["compact", "压缩"], ["validate", "校验"], ["sort", "按键排序并美化"]]);
  const options = h("div", { class: "tool-field" });
  const tree = h("section", { class: "mono", attrs: { "aria-label": "JSON 树" } });
  const result = h("div", { class: "tool-field" });
  const status = stats();
  const error = errorLine();
  const copy = copyButton(() => output.value, ctx.toast);
  function run(): void {
    output.value = "";
    tree.replaceChildren();
    showError(error, "");
    setStats(status, []);
    if (!input.value) return;
    guard(error, () => {
      const value = parseJson(input.value);
      const parts: [string, string][] = [["JSON", "有效"]];
      if (mode === "tree") tree.append(treeNode(value, "$", true));
      else if (mode === "codegen") output.value = generateJsonTypes(value, language.value as Language);
      else if (mode === "jsonpath") {
        const matches = queryJsonPath(value, path.value);
        output.value = formatJson(matches);
        parts.push(["匹配", String(matches.length)]);
      } else output.value = formatJson(value, operation.value);
      if (output.value) {
        parts.push(["输出字符", String(output.value.length)], ["字节", String(new TextEncoder().encode(output.value).length)]);
      }
      setStats(status, parts);
    });
  }
  const tabs = (Object.keys(MODES) as Mode[]).map((key) => {
    const tab = button(MODES[key], () => activate(key));
    tab.dataset.mode = key;
    return tab;
  });
  function activate(key: Mode): void {
    mode = key;
    syncMode(mode);
    for (const tab of tabs) {
      const active = tab.dataset.mode === mode;
      tab.classList.toggle("btn--primary", active);
      tab.setAttribute("aria-pressed", String(active));
    }
    options.replaceChildren();
    if (mode === "format") options.append(field("操作", operation));
    if (mode === "jsonpath") options.append(field("JSONPath 表达式", path, PATH_HINT));
    if (mode === "codegen") options.append(field("目标语言", language,
      "仅从当前样本推断，不是完整 Schema。空数组、纯 null 或混合类型使用通用类型。Python 3.11+；Java 使用可空包装类型，非对象根包装为 value。Java、Rust 和特殊 Go 键需手动映射；Rust 通用类型使用 serde_json::Value。"));
    if (mode === "tree") options.append(h("p", { class: "tool-field-hint" }, "点击对象或数组展开，子项每次加载 100 条。"));
    result.replaceChildren(mode === "tree" ? tree : field("输出", output));
    copy.hidden = mode === "tree";
    run();
  }
  const sample = button("示例", () => {
    input.value = JSON.stringify({ users: [{ name: "小林", age: 23 }, { name: "小李", age: null }] }, null, 2);
    run();
  });
  const clear = button("清空", () => { input.value = ""; run(); input.focus(); });
  const element = h("section", { class: "tool-body" }, actions(...tabs), options,
    h("div", { class: "tool-grid-2" }, field("JSON 输入", input,
      "仅本地处理 · UTF-8 ≤ 2 MiB · 最多 100 层、10 万节点。按 JS 数值精度解析，重复键取最后一个。"), result),
    actions(sample, clear, copy), error, status);
  const events = new AbortController();
  for (const control of [input, path, operation, language]) control.addEventListener("input", run, { signal: events.signal });
  activate(mode);
  return { element, unmount(): void {
    events.abort();
    input.value = path.value = output.value = "";
    tree.replaceChildren();
    element.replaceChildren();
  } };
};

export default factory;
