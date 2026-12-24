import { h } from "../lib/dom";
import type { ToolFactory } from "./types";
import { actions, button, copyButton, errorLine, field, readMode, select, setStats, showError, stats, syncMode, textarea } from "./shared";

const EOL = /\r\n|\r|\n/u;
const MAX_INPUT = 256 * 1024;

export function textStatistics(value: string) {
  return {
    characters: [...value].length,
    charactersNoSpaces: [...value.replace(/\s/gu, "")].length,
    words: value.trim() ? value.trim().split(/\s+/u).length : 0,
    lines: value ? value.split(EOL).length : 0,
    bytes: new TextEncoder().encode(value).length,
  };
}

const transforms = {
  upper: "大写", lower: "小写", trim: "去行首尾空白", sort: "行排序", dedupe: "行去重",
  compact: "删除空行", reverse: "字符反转", reverseLines: "行倒序",
};
export function transformText(value: string, operation: keyof typeof transforms): string {
  switch (operation) {
    case "upper": return value.toUpperCase();
    case "lower": return value.toLowerCase();
    case "reverse": return [...value].reverse().join("");
    case "trim": return value.split(EOL).map((line) => line.trim()).join("\n");
    case "sort": return value.split(EOL).sort((a, b) => a.localeCompare(b)).join("\n");
    case "compact": return value.split(EOL).filter((line) => line.trim()).join("\n");
    case "reverseLines": return value.split(EOL).reverse().join("\n");
    case "dedupe": return [...new Set(value.split(EOL))].join("\n");
  }
}

const styles = { camel: "camelCase", pascal: "PascalCase", snake: "snake_case", kebab: "kebab-case", constant: "CONSTANT_CASE", dot: "dot.case" };
export function convertName(value: string, style: keyof typeof styles): string {
  const words = value.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
    .toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  switch (style) {
    case "constant": return words.join("_").toUpperCase();
    case "snake": return words.join("_");
    case "kebab": return words.join("-");
    case "dot": return words.join(".");
    case "camel": case "pascal":
      return words.map((w, i) => i === 0 && style === "camel" ? w : w.replace(/^./u, (c) => c.toUpperCase())).join("");
  }
}

// 只改变关键字和空白；字符串、引用标识符、注释和连续运算符原样保留。
const clauses = new Set("SELECT FROM WHERE GROUP ORDER HAVING LIMIT OFFSET UNION SET VALUES RETURNING LEFT RIGHT FULL INNER CROSS JOIN ON INSERT UPDATE DELETE WITH AND OR".split(" "));
const keywords = new Set("BY AS INTO DISTINCT ALL NOT NULL IS LIKE IN BETWEEN ASC DESC OUTER CASE WHEN THEN ELSE END".split(" "));
export function formatSql(input: string): string {
  const token = /\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|\\[\s\S]|[^'\\])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:\]\]|[^\]])*\]|(\$(?:[a-zA-Z_]\w*)?\$)[\s\S]*?\1|[\p{L}\p{N}_$:@.]+|./uy;
  const parts: string[] = [];
  let depth = 0;
  let space = false;
  let prev = "";
  let offset = 0;
  while (offset < input.length) {
    token.lastIndex = offset;
    const raw = token.exec(input)?.[0];
    if (!raw || /^["'`[]$/u.test(raw) || (raw === "/" && input[offset + 1] === "*")) throw new Error("SQL 引号或注释未闭合");
    offset += raw.length;
    if (/^\s/u.test(raw)) { space = true; continue; }
    const key = raw.toUpperCase();
    if (raw === ")" && --depth < 0) throw new Error("SQL 括号不匹配");
    const join = key === "JOIN" && /^(LEFT|RIGHT|FULL|INNER|OUTER|CROSS)$/u.test(prev);
    const newline = prev === ";" || prev.startsWith("--") || (clauses.has(key) && !join && prev !== "(" && (space || prev === ")"));
    if (prev && newline) parts.push("\n", "  ".repeat(depth));
    else if (prev && (space || prev === ",") && prev !== "(" && ![",", ";", ")"].includes(raw)) parts.push(" ");
    parts.push(clauses.has(key) || keywords.has(key) ? key : raw);
    if (raw === "(" && ++depth > 64) throw new Error("SQL 嵌套过深");
    space = false;
    prev = key;
  }
  if (depth) throw new Error("SQL 括号不匹配");
  return parts.join("");
}

export function parseCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let state: "start" | "plain" | "quoted" | "closed" = "start";
  for (let i = input.startsWith("\ufeff") ? 1 : 0; i < input.length; i++) {
    const c = input.charAt(i);
    if (state === "quoted") {
      if (c !== '"') value += c;
      else if (input[i + 1] === '"') { value += c; i++; }
      else state = "closed";
    } else if (c === "," || c === "\n" || c === "\r") {
      row.push(value);
      value = "";
      state = "start";
      if (c !== ",") {
        rows.push(row);
        row = [];
        if (c === "\r" && input[i + 1] === "\n") i++;
      }
    } else if (state === "start" && c === '"') state = "quoted";
    else {
      if (state === "closed" || c === '"') throw new Error(`CSV 字符 ${i + 1} 处引号格式错误`);
      value += c;
      state = "plain";
    }
  }
  if (state === "quoted") throw new Error("CSV 引号未闭合");
  if (row.length || state !== "start") rows.push([...row, value]);
  return rows;
}

export function csvToJson(input: string): string {
  const [header, ...rows] = parseCsv(input);
  if (!header) return "[]";
  if (header.some((key) => !key.trim()) || new Set(header).size !== header.length) throw new Error("列名不能为空或重复");
  if (header.length * rows.length > 100000 || JSON.stringify(header).length * rows.length > 4000000) throw new Error("转换结果过大");
  return JSON.stringify(rows.map((row, i) => {
    if (row.length !== header.length) throw new Error(`第 ${i + 2} 条记录列数不一致`);
    return Object.fromEntries(header.map((key, j) => [key, row[j]]));
  }), null, 2);
}

export function jsonToCsv(input: string): string {
  const data: unknown = JSON.parse(input);
  if (!Array.isArray(data) || data.some((v: unknown) => !v || typeof v !== "object" || Array.isArray(v))) throw new Error("JSON 必须是对象数组");
  const rows = data as Record<string, unknown>[];
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  if (rows.length && (!keys.length || keys.some((key) => !key.trim()))) throw new Error("列名不能为空");
  if (keys.length * rows.length > 100000) throw new Error("表格超过 10 万个单元格");
  const escape = (v: unknown): string => {
    const s = v == null ? "" : typeof v === "string" ? v : JSON.stringify(v);
    return !s || /[\r\n",]/u.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [keys.map(escape).join(","), ...rows.map((row) => keys.map((k) => escape(Object.hasOwn(row, k) ? row[k] : null)).join(","))].join("\n");
}

function parseXml(source: string): XMLDocument {
  if (/<!DOCTYPE|<!ENTITY/iu.test(source)) throw new Error("不支持 DTD 或实体声明");
  const doc = new DOMParser().parseFromString(source, "application/xml");
  if (!doc.documentElement || doc.querySelector("parsererror")) throw new Error("XML 解析失败，请检查标签与属性");
  if (doc.getElementsByTagName("*").length > 10000) throw new Error("XML 元素超过 1 万个");
  return doc;
}

export function formatXml(source: string): string {
  const doc = parseXml(source);
  // 只对纯元素内容增加缩进，避免改写混合文本、CDATA 与显式保留的空白。
  function indent(node: Element, depth: number): void {
    if (depth > 64) throw new Error("XML 嵌套过深");
    const children = [...node.childNodes];
    if (!node.children.length || node.getAttribute("xml:space") === "preserve" ||
      children.some((n) => n.nodeType === 4 || (n.nodeType === 3 && n.nodeValue?.trim()))) return;
    for (const child of children) {
      if (child.nodeType === 3) { child.remove(); continue; }
      if (child.nodeType === 1) indent(child as Element, depth + 1);
      node.insertBefore(doc.createTextNode("\n" + "  ".repeat(depth + 1)), child);
    }
    node.append(doc.createTextNode("\n" + "  ".repeat(depth)));
  }
  indent(doc.documentElement, 0);
  const declaration = /^<\?xml\s[^?]*\?>/u.exec(source)?.[0];
  return (declaration ? declaration + "\n" : "") + new XMLSerializer().serializeToString(doc);
}

export function xmlToJson(source: string): Record<string, unknown> {
  const root = parseXml(source).documentElement;
  function convert(node: Element, depth: number): unknown {
    if (depth > 64) throw new Error("XML 嵌套过深");
    const result: Record<string, unknown> = Object.create(null);
    for (const attr of node.attributes) result[`@${attr.name}`] = attr.value;
    const text = [...node.childNodes].filter((n) => n.nodeType === 3 || n.nodeType === 4).map((n) => n.nodeValue).join("");
    if (!node.children.length && !node.attributes.length) return text;
    if (text.trim()) result["#text"] = text;
    for (const child of node.children) {
      const val = convert(child, depth + 1);
      const prior = result[child.tagName];
      if (Array.isArray(prior)) prior.push(val);
      else result[child.tagName] = prior === undefined ? val : [prior, val];
    }
    return result;
  }
  return { [root.tagName]: convert(root, 0) };
}

// 仅从固定标签集合创建节点，不解释原始 HTML、链接、图片或代码语言属性。
export function markdownBlocks(source: string) {
  const blocks: { tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "p" | "li" | "blockquote" | "pre"; text: string }[] = [];
  const headings = ["p", "h1", "h2", "h3", "h4", "h5", "h6"] as const;
  let code: string[] | undefined;
  for (const line of source.split(EOL)) {
    if (line.startsWith("```")) {
      if (code) { blocks.push({ tag: "pre", text: code.join("\n") }); code = undefined; }
      else code = [];
    } else if (code) code.push(line);
    else if (line.trim()) {
      const prefix = /^(#{1,6}|[-*+]|>)\s+/u.exec(line);
      const mark = prefix?.[1] ?? "";
      const tag = mark === ">" ? "blockquote" : mark.length === 1 && mark !== "#" ? "li" : headings[mark.length] ?? "p";
      blocks.push({ tag, text: line.slice(prefix?.[0].length ?? 0) });
    }
    if (blocks.length > 5000) throw new Error("预览最多支持 5000 个段落");
  }
  if (code) blocks.push({ tag: "pre", text: code.join("\n") });
  return blocks;
}

export function markdownPreview(source: string): HTMLElement {
  const root = h("article", { class: "regex-highlight" });
  let list: HTMLUListElement | undefined;
  let count = 0;
  for (const { tag, text } of markdownBlocks(source)) {
    const el = h(tag);
    if (tag === "li") {
      if (!list) { list = h("ul"); root.append(list); }
      list.append(el);
    } else { list = undefined; root.append(el); }
    if (tag === "pre") { el.append(h("code", { text })); continue; }
    let cursor = 0;
    for (const match of text.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*/gu)) {
      if (++count > 10000) throw new Error("预览标记过多");
      el.append(text.slice(cursor, match.index), h(match[1] ? "code" : match[2] ? "strong" : "em", {}, match[1] ?? match[2] ?? match[3]));
      cursor = match.index + match[0].length;
    }
    el.append(text.slice(cursor));
  }
  return root;
}

const tabs = [
  ["sql", "SQL 格式化", "仅排版常用 SQL 子句，不执行或验证语句。", { format: "格式化" }],
  ["csv", "CSV ↔ JSON", "首行是唯一列名，字段按字符串读取。导出保留公式文本，表格软件打开前请核对来源。", { csv: "CSV → JSON", json: "JSON → CSV" }],
  ["text", "文本变换与统计", "字符按 Unicode 码点统计，词以空白分隔。", transforms],
  ["markdown", "Markdown", "支持标题、无序列表、引用、粗斜体与代码。HTML、图片和链接按文本显示。", { preview: "预览" }],
  ["xml", "XML", "不支持 DTD。JSON 中 @ 表示属性，#text 合并文本，同名元素组成数组。", { format: "XML 格式化", json: "XML → JSON" }],
  ["name", "命名格式", "每行转换一个名称。", styles],
] as const;

type Mode = (typeof tabs)[number][0];
function convert(mode: Mode, op: string, input: string): string {
  switch (mode) {
    case "sql": return formatSql(input);
    case "csv": return op === "csv" ? csvToJson(input) : jsonToCsv(input);
    case "text": return transformText(input, op as keyof typeof transforms);
    case "xml": return op === "format" ? formatXml(input) : JSON.stringify(xmlToJson(input), null, 2);
    case "name": return input.split(EOL).map((line) => convertName(line, op as keyof typeof styles)).join("\n");
    case "markdown": return input;
  }
}

export const factory: ToolFactory = (ctx) => {
  const bar = h("div", { class: "tool-row", attrs: { role: "tablist", "aria-label": "文本工具" } });
  const panels = h("div");
  const element = h("section", { class: "tool-body" }, bar, panels);
  const requested = readMode(ctx, tabs.map(([mode]) => mode) as readonly Mode[], "sql");
  const entries = tabs.map(([mode, label, hint, options], index) => {
    const tab = button(label, () => { syncMode(mode); activate(index); });
    tab.id = `workspace-tab-${mode}`;
    tab.setAttribute("role", "tab");
    const input = textarea("在此输入或粘贴内容", { rows: 14 });
    const output = textarea("结果", { rows: 14, readonly: true });
    const preview = h("div");
    const op = select(Object.entries(options));
    const error = errorLine();
    const stat = stats();
    const markdown = mode === "markdown";
    const panel = h("div", { id: `workspace-${mode}`, class: "tool-body", attrs: { role: "tabpanel", "aria-labelledby": tab.id } },
      op.options.length > 1 ? field("操作", op) : null,
      h("p", { class: "tool-field-hint", text: hint }),
      h("div", { class: "tool-grid-2" }, field(markdown ? "Markdown 编辑" : "输入", input),
        markdown ? h("section", { class: "tool-field" }, h("span", { class: "tool-field-label", text: "安全预览" }), preview) : field("输出", output)),
      error, stat,
      actions(button("清空", () => { input.value = ""; run(); input.focus(); }),
        copyButton(() => markdown ? input.value : output.value, ctx.toast, markdown ? "复制源码" : "复制结果")));
    tab.setAttribute("aria-controls", panel.id);
    function run(): void {
      output.value = "";
      preview.replaceChildren();
      setStats(stat, []);
      showError(error, "");
      const value = input.value;
      if (!value) return;
      try {
        if (value.length > MAX_INPUT) throw new Error(`输入最多 ${MAX_INPUT} 个 UTF-16 代码单元`);
        if (markdown) preview.append(markdownPreview(value));
        else output.value = convert(mode, op.value, value);
        if (mode === "text") {
          const s = textStatistics(value);
          setStats(stat, [["字符", String(s.characters)], ["不含空白", String(s.charactersNoSpaces)], ["词", String(s.words)], ["行", String(s.lines)], ["UTF-8 字节", String(s.bytes)]]);
        }
      } catch (reason) { showError(error, reason instanceof Error ? reason.message : "转换失败"); }
    }
    input.addEventListener("input", run);
    op.addEventListener("change", run);
    tab.addEventListener("keydown", (event) => {
      const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 };
      if (!Object.hasOwn(next, event.key)) return;
      event.preventDefault();
      const target = next[event.key as keyof typeof next];
      activate(target);
      entries[target]?.tab.focus();
    });
    bar.append(tab);
    return { tab, panel };
  });
  function activate(index: number): void {
    entries.forEach(({ tab, panel }, i) => {
      tab.classList.toggle("btn--primary", i === index);
      tab.setAttribute("aria-selected", String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
      if (i === index) panels.replaceChildren(panel);
    });
  }
  activate(Math.max(0, tabs.findIndex(([mode]) => mode === requested)));
  return { element, unmount() {
    for (const { panel } of entries) panel.replaceChildren();
    entries.length = 0;
    element.replaceChildren();
  } };
};
export default factory;
