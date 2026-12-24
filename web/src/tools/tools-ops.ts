import { h } from "../lib/dom";
import { actions, button, copyButton, errorLine, field, readMode, select, showError, syncMode, textInput, textarea } from "./shared";
import type { ToolFactory } from "./types";

const CRON_RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const;

export interface CronSchedule {
  readonly source: string;
  readonly values: readonly ReadonlySet<number>[];
  readonly restrictedDayOfMonth: boolean;
  readonly restrictedDayOfWeek: boolean;
}

export interface DockerComposeResult {
  readonly yaml: string;
  readonly warnings: readonly string[];
  readonly preservedUnknown: readonly string[];
}

export interface EnvMap {
  readonly [key: string]: string;
}

export interface LogFilterOptions {
  readonly levels?: readonly string[];
  readonly query?: string;
  readonly regex?: boolean;
  readonly caseSensitive?: boolean;
}

function integer(value: string, min: number, max: number, label: string): number {
  if (!/^\d+$/u.test(value)) throw new Error(`${label} 必须是整数`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${label} 超出 ${min}-${max} 范围`);
  }
  return number;
}

function parseCronPart(part: string, min: number, max: number, fieldName: string): Set<number> {
  const [base, stepText, extra] = part.split("/");
  if (extra !== undefined || !base) throw new Error(`${fieldName} 中的 ${part} 语法无效`);
  const step = stepText === undefined ? 1 : integer(stepText, 1, max - min + 1, `${fieldName} 步长`);
  let start = min;
  let end = max;
  if (base !== "*") {
    const range = base.split("-");
    if (range.length === 1) {
      start = integer(range[0] ?? "", min, max, fieldName);
      end = stepText === undefined ? start : max;
    } else if (range.length === 2) {
      start = integer(range[0] ?? "", min, max, fieldName);
      end = integer(range[1] ?? "", min, max, fieldName);
      if (end < start) throw new Error(`${fieldName} 范围不能倒序`);
    } else {
      throw new Error(`${fieldName} 中的 ${part} 范围无效`);
    }
  }
  const values = new Set<number>();
  for (let value = start; value <= end; value += step) values.add(value);
  return values;
}

function parseCronField(source: string, min: number, max: number, fieldName: string): Set<number> {
  if (!source) throw new Error(`${fieldName} 不能为空`);
  const values = new Set<number>();
  for (const part of source.split(",")) {
    if (!part) throw new Error(`${fieldName} 列表包含空项`);
    for (const value of parseCronPart(part, min, max, fieldName)) values.add(value === 7 && max === 7 ? 0 : value);
  }
  if (!values.size) throw new Error(`${fieldName} 没有有效值`);
  return values;
}

export function parseCron(expression: string): CronSchedule {
  const source = expression.trim().replace(/\s+/gu, " ");
  const parts = source.split(" ");
  if (parts.length !== 5) throw new Error("Crontab 必须恰好包含 5 个字段：分 时 日 月 周");
  const names = ["分钟", "小时", "日期", "月份", "星期"] as const;
  const values = parts.map((part, index) => {
    const range = CRON_RANGES[index];
    if (!range) throw new Error("Cron 字段索引无效");
    return parseCronField(part ?? "", range[0], range[1], names[index] ?? "字段");
  });
  return {
    source,
    values,
    restrictedDayOfMonth: parts[2] !== "*",
    restrictedDayOfWeek: parts[4] !== "*",
  };
}

function cronMatches(schedule: CronSchedule, date: Date): boolean {
  const minute = schedule.values[0]?.has(date.getMinutes()) ?? false;
  const hour = schedule.values[1]?.has(date.getHours()) ?? false;
  const monthDay = schedule.values[2]?.has(date.getDate()) ?? false;
  const month = schedule.values[3]?.has(date.getMonth() + 1) ?? false;
  const weekDay = schedule.values[4]?.has(date.getDay()) ?? false;
  const day = schedule.restrictedDayOfMonth && schedule.restrictedDayOfWeek
    ? monthDay || weekDay
    : monthDay && weekDay;
  return minute && hour && month && day;
}

export function nextCronRuns(expression: string, from = new Date(), count = 5): Date[] {
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new Error("预览次数必须是 1-50 的整数");
  const schedule = parseCron(expression);
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const results: Date[] = [];
  const maxMinutes = 366 * 24 * 60 * 8;
  for (let checked = 0; checked < maxMinutes && results.length < count; checked += 1) {
    if (cronMatches(schedule, cursor)) results.push(new Date(cursor));
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  if (results.length !== count) throw new Error("在未来 8 年内未找到足够的运行时间");
  return results;
}

export function explainCron(expression: string): string {
  const schedule = parseCron(expression);
  const [minute, hour, day, month, weekday] = schedule.source.split(" ");
  const dayRule = schedule.restrictedDayOfMonth && schedule.restrictedDayOfWeek
    ? "日期与星期均受限时采用传统 crontab 的 OR 语义"
    : "日期与星期按字段约束匹配";
  return `分钟 ${minute}；小时 ${hour}；日期 ${day}；月份 ${month}；星期 ${weekday}。${dayRule}。预览使用浏览器本地时区。`;
}

function quartzDowToCron(field: string): string {
  if (field === "*" || field === "?") return field;
  if (!/^[\d,*/-]+$/u.test(field)) throw new Error("Quartz 星期字段仅支持数字、*、列表、范围和步长");
  const convertNumber = (raw: string): string => {
    const value = integer(raw, 1, 7, "Quartz 星期");
    return String(value === 1 ? 0 : value - 1);
  };
  return field.split(",").map((piece) => {
    const [base, step] = piece.split("/");
    if (!base || piece.split("/").length > 2) throw new Error("Quartz 星期步长语法无效");
    let converted: string;
    if (base === "*") converted = "*";
    else if (base.includes("-")) {
      const [a, b, extra] = base.split("-");
      if (extra !== undefined || !a || !b) throw new Error("Quartz 星期范围无效");
      const left = integer(a, 1, 7, "Quartz 星期");
      const right = integer(b, 1, 7, "Quartz 星期");
      if (right < left) throw new Error("跨周的 Quartz 星期范围无法等价转换");
      converted = `${convertNumber(a)}-${convertNumber(b)}`;
    } else converted = convertNumber(base);
    return step === undefined ? converted : `${converted}/${integer(step, 1, 7, "Quartz 星期步长")}`;
  }).join(",");
}

export function quartzToCron(expression: string): string {
  const parts = expression.trim().replace(/\s+/gu, " ").split(" ");
  if (parts.length !== 6) throw new Error("Quartz 转换仅支持 6 字段：秒 分 时 日 月 周");
  const [second, minute, hour, day, month, weekday] = parts;
  if (second !== "0") throw new Error("仅能转换秒字段为 0 的 Quartz 表达式");
  if (!minute || !hour || !day || !month || !weekday) throw new Error("Quartz 字段不完整");
  const dayUnspecified = day === "?";
  const weekUnspecified = weekday === "?";
  if (dayUnspecified === weekUnspecified) {
    throw new Error("为保证等价，Quartz 的日期和星期必须恰有一个使用 ?");
  }
  if (/[LW#]/iu.test(day) || /[LW#]/iu.test(weekday)) throw new Error("L/W/# 等 Quartz 扩展无法等价转换为 5 字段 crontab");
  const cronDay = dayUnspecified ? "*" : day;
  const cronWeek = weekUnspecified ? "*" : quartzDowToCron(weekday);
  const result = `${minute} ${hour} ${cronDay} ${month} ${cronWeek}`;
  parseCron(result);
  return result;
}

export function cronToQuartz(expression: string): string {
  const schedule = parseCron(expression);
  const [minute, hour, day, month, weekday] = schedule.source.split(" ");
  if (!minute || !hour || !day || !month || !weekday) throw new Error("Cron 字段不完整");
  if (schedule.restrictedDayOfMonth && schedule.restrictedDayOfWeek) {
    throw new Error("日期和星期同时受限的 crontab 使用 OR 语义，无法等价转换为此工具支持的 Quartz 子集");
  }
  const quartzDow = weekday === "*" ? "*" : weekday.split(",").map((piece) => {
    if (!/^\d+$/u.test(piece)) throw new Error("反向转换仅支持单个数字星期或 *");
    const value = integer(piece, 0, 7, "Cron 星期");
    return String(value === 0 || value === 7 ? 1 : value + 1);
  }).join(",");
  if (schedule.restrictedDayOfMonth) return `0 ${minute} ${hour} ${day} ${month} ?`;
  if (schedule.restrictedDayOfWeek) return `0 ${minute} ${hour} ? ${month} ${quartzDow}`;
  return `0 ${minute} ${hour} * ${month} ?`;
}

const PERMISSION_BITS = ["r", "w", "x"] as const;

export function chmodFromSymbolic(symbolic: string): string {
  const source = symbolic.trim();
  const normalized = source.length === 10 && /^[-dlcbps]/u.test(source) ? source.slice(1) : source;
  if (!/^[r-][w-][x-][r-][w-][x-][r-][w-][x-]$/u.test(normalized)) {
    throw new Error("权限必须是 9 位 rwxrwxrwx 形式，可用 - 表示未设置");
  }
  let result = "";
  for (let group = 0; group < 3; group += 1) {
    let value = 0;
    for (let bit = 0; bit < 3; bit += 1) {
      if (normalized[group * 3 + bit] === PERMISSION_BITS[bit]) value += 4 >> bit;
    }
    result += String(value);
  }
  return result;
}

export function chmodToSymbolic(octal: string): string {
  const source = octal.trim().replace(/^0/u, "");
  if (!/^[0-7]{3}$/u.test(source)) throw new Error("仅支持 3 位 chmod 八进制权限（000-777）");
  return [...source].map((digit) => {
    const value = Number(digit);
    return PERMISSION_BITS.map((letter, index) => value & (4 >> index) ? letter : "-").join("");
  }).join("");
}

function shellTokens(command: string): string[] {
  const tokens: string[] = [];
  let value = "";
  let quote: "'" | "\"" | null = null;
  let started = false;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i] ?? "";
    if (quote !== null) {
      if (char === quote) { quote = null; started = true; continue; }
      if (char === "\\" && quote === "\"") {
        const next = command[++i];
        if (next === undefined) throw new Error("命令末尾反斜杠无后续字符");
        value += next;
      } else value += char;
      started = true;
      continue;
    }
    if (/\s/u.test(char)) {
      if (started) { tokens.push(value); value = ""; started = false; }
    } else if (char === "'" || char === "\"") {
      quote = char;
      started = true;
    } else if (char === "\\") {
      const next = command[++i];
      if (next === undefined) throw new Error("命令末尾反斜杠无后续字符");
      value += next;
      started = true;
    } else {
      value += char;
      started = true;
    }
  }
  if (quote !== null) throw new Error("命令引号未闭合");
  if (started) tokens.push(value);
  return tokens;
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function yamlList(lines: string[], key: string, values: readonly string[], indent = "    "): void {
  if (!values.length) return;
  lines.push(`${indent}${key}:`);
  for (const value of values) lines.push(`${indent}  - ${yamlString(value)}`);
}

export function dockerRunToCompose(command: string): DockerComposeResult {
  const tokens = shellTokens(command.trim());
  if (tokens[0] === "sudo") tokens.shift();
  if (tokens[0] !== "docker" || tokens[1] !== "run") throw new Error("请输入以 docker run 开头的命令");
  let index = 2;
  let name: string | undefined;
  let restart: string | undefined;
  const ports: string[] = [];
  const volumes: string[] = [];
  const environment: string[] = [];
  const unknown: string[] = [];
  const runtimeFlags: string[] = [];
  let tty = false;
  let stdin = false;
  let image = "";
  const takeValue = (flag: string, attached?: string): string => {
    if (attached !== undefined) return attached;
    const next = tokens[++index];
    if (next === undefined) throw new Error(`${flag} 缺少参数值`);
    return next;
  };
  for (; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (!token.startsWith("-") || token === "-") { image = token; index += 1; break; }
    if (token === "--") { image = tokens[++index] ?? ""; index += 1; break; }
    const eq = token.indexOf("=");
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    const attached = eq >= 0 ? token.slice(eq + 1) : undefined;
    if (flag === "-p" || flag === "--publish") ports.push(takeValue(flag, attached));
    else if (flag === "-v" || flag === "--volume") volumes.push(takeValue(flag, attached));
    else if (flag === "-e" || flag === "--env") environment.push(takeValue(flag, attached));
    else if (flag === "--name") name = takeValue(flag, attached);
    else if (flag === "--restart") restart = takeValue(flag, attached);
    else if (flag === "-d" || flag === "--detach") runtimeFlags.push(token);
    else if (flag === "--rm") runtimeFlags.push(token);
    else if (flag === "-i" || flag === "--interactive") stdin = true;
    else if (flag === "-t" || flag === "--tty") tty = true;
    else if (/^-[it]{2}$/u.test(flag)) { stdin = flag.includes("i"); tty = flag.includes("t"); }
    else unknown.push(token);
  }
  if (!image) throw new Error("docker run 命令缺少镜像名；未知参数不会猜测其值参数");
  const commandArgs = tokens.slice(index);
  const warnings: string[] = [];
  if (unknown.length) warnings.push(`未知参数未丢弃：${unknown.join(" ")}`);
  if (runtimeFlags.includes("--rm")) warnings.push("--rm 是一次性运行语义，Compose 配置无完全等价字段，已保留在扩展字段中");
  if (runtimeFlags.some((flag) => flag === "-d" || flag === "--detach")) warnings.push("detach 是 compose 启动命令行为，不写入服务配置，已保留在扩展字段中");
  const lines = ["services:", "  app:", `    image: ${yamlString(image)}`];
  if (name) lines.push(`    container_name: ${yamlString(name)}`);
  if (restart) lines.push(`    restart: ${yamlString(restart)}`);
  if (stdin) lines.push("    stdin_open: true");
  if (tty) lines.push("    tty: true");
  yamlList(lines, "ports", ports);
  yamlList(lines, "volumes", volumes);
  yamlList(lines, "environment", environment);
  yamlList(lines, "command", commandArgs);
  yamlList(lines, "x-docker-run-unknown-options", unknown);
  yamlList(lines, "x-docker-run-runtime-flags", runtimeFlags);
  return { yaml: lines.join("\n"), warnings, preservedUnknown: unknown };
}

function validateEnvKey(key: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) throw new Error(`无效环境变量名：${key}`);
  return key;
}

function decodeDoubleQuoted(value: string): string {
  let result = "";
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i] ?? "";
    if (char !== "\\") { result += char; continue; }
    const next = value[++i];
    if (next === undefined) throw new Error("双引号值末尾不能是反斜杠");
    const mapped: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", "\\": "\\", "\"": "\"", "$": "$" };
    result += mapped[next] ?? `\\${next}`;
  }
  return result;
}

function parseEnvValue(source: string, lines: readonly string[], lineIndex: number): readonly [string, number] {
  const initial = source.trimStart();
  if (initial.startsWith("'")) {
    let value = initial.slice(1);
    let cursor = lineIndex;
    while (true) {
      const end = value.indexOf("'");
      if (end >= 0) {
        if (value.slice(end + 1).trim() && !value.slice(end + 1).trimStart().startsWith("#")) throw new Error(`第 ${lineIndex + 1} 行单引号后有多余内容`);
        return [value.slice(0, end), cursor];
      }
      cursor += 1;
      if (cursor >= lines.length) throw new Error(`第 ${lineIndex + 1} 行单引号未闭合`);
      value += `\n${lines[cursor] ?? ""}`;
    }
  }
  if (initial.startsWith("\"")) {
    let value = initial.slice(1);
    let cursor = lineIndex;
    while (true) {
      let escaped = false;
      for (let pos = 0; pos < value.length; pos += 1) {
        const char = value[pos] ?? "";
        if (char === "\\") { escaped = !escaped; continue; }
        if (char === "\"" && !escaped) {
          const tail = value.slice(pos + 1).trim();
          if (tail && !tail.startsWith("#")) throw new Error(`第 ${lineIndex + 1} 行双引号后有多余内容`);
          return [decodeDoubleQuoted(value.slice(0, pos)), cursor];
        }
        escaped = false;
      }
      cursor += 1;
      if (cursor >= lines.length) throw new Error(`第 ${lineIndex + 1} 行双引号未闭合`);
      value += `\n${lines[cursor] ?? ""}`;
    }
  }
  const match = /^(.*?)(?:\s+#.*)?$/u.exec(initial);
  return [(match?.[1] ?? "").trimEnd(), lineIndex];
}

export function parseEnv(source: string): EnvMap {
  const result: Record<string, string> = Object.create(null);
  const lines = source.replace(/^\ufeff/u, "").split(/\r\n?|\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    let line = (lines[index] ?? "").trimStart();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trimStart();
    const equal = line.indexOf("=");
    if (equal < 1) throw new Error(`第 ${index + 1} 行缺少 KEY=VALUE`);
    const key = validateEnvKey(line.slice(0, equal).trim());
    const [value, consumed] = parseEnvValue(line.slice(equal + 1), lines, index);
    result[key] = value;
    index = consumed;
  }
  return result;
}

function scalarToEnv(value: unknown, key: string): string {
  if (value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  throw new Error(`${key} 必须是字符串、有限数字、布尔值或 null`);
}

export function envFromJson(source: string): EnvMap {
  const parsed: unknown = JSON.parse(source);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON 必须是扁平对象");
  const result: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(parsed)) result[validateEnvKey(key)] = scalarToEnv(value, key);
  return result;
}

function yamlUnquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "string") throw new Error("YAML 双引号值无效");
    return parsed;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replaceAll("''", "'");
  if (/^(?:null|~)$/iu.test(trimmed)) return "";
  return trimmed;
}

export function envFromYaml(source: string): EnvMap {
  const result: Record<string, string> = Object.create(null);
  for (const [index, raw] of source.split(/\r\n?|\n/u).entries()) {
    if (/^\s/u.test(raw) && raw.trim()) throw new Error(`第 ${index + 1} 行存在缩进；仅支持扁平 YAML 标量`);
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon < 1) throw new Error(`第 ${index + 1} 行不是受支持的扁平 KEY: VALUE YAML`);
    const key = validateEnvKey(line.slice(0, colon).trim());
    const rawValue = line.slice(colon + 1).trim();
    if (!rawValue) { result[key] = ""; continue; }
    if (/^[\[{]/u.test(rawValue)) throw new Error("仅支持扁平 YAML 标量，不支持数组或对象");
    result[key] = yamlUnquote(rawValue);
  }
  return result;
}

function envQuote(value: string): string {
  return JSON.stringify(value).replaceAll("\\n", "\\n");
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]*$/u.test(value)) return value || "''";
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function formatEnv(values: EnvMap, format: "env" | "json" | "yaml" | "export"): string {
  const entries = Object.entries(values);
  if (format === "json") return JSON.stringify(values, null, 2);
  if (format === "yaml") return entries.map(([key, value]) => `${key}: ${yamlString(value)}`).join("\n");
  if (format === "export") return entries.map(([key, value]) => `export ${key}=${shellQuote(value)}`).join("\n");
  return entries.map(([key, value]) => `${key}=${envQuote(value)}`).join("\n");
}

export function convertEnv(source: string, input: "env" | "json" | "yaml", output: "env" | "json" | "yaml" | "export"): string {
  const parsed = input === "env" ? parseEnv(source) : input === "json" ? envFromJson(source) : envFromYaml(source);
  return formatEnv(parsed, output);
}

function logLevel(line: string): string | null {
  const json = /["']level["']\s*:\s*["'](trace|debug|info|warn|warning|error|fatal)["']/iu.exec(line)?.[1];
  if (json) return json.toLowerCase() === "warning" ? "warn" : json.toLowerCase();
  const plain = /(?:^|[\s[(])(trace|debug|info|warn|warning|error|fatal)(?:[\s\]):]|$)/iu.exec(line)?.[1];
  if (!plain) return null;
  return plain.toLowerCase() === "warning" ? "warn" : plain.toLowerCase();
}

export function filterLogs(source: string, options: LogFilterOptions = {}): string {
  const levels = new Set((options.levels ?? []).map((level) => level.toLowerCase()));
  const query = options.query ?? "";
  if (query.length > 256) throw new Error("日志查询最多 256 字符");
  let matcher: ((line: string) => boolean) | null = null;
  if (query) {
    if (options.regex) {
      const flags = options.caseSensitive ? "u" : "iu";
      const expression = new RegExp(query, flags);
      matcher = (line) => expression.test(line);
    } else {
      const needle = options.caseSensitive ? query : query.toLowerCase();
      matcher = (line) => (options.caseSensitive ? line : line.toLowerCase()).includes(needle);
    }
  }
  return source.split(/\r\n?|\n/u).filter((line) => {
    const level = logLevel(line);
    if (levels.size && (level === null || !levels.has(level))) return false;
    return matcher?.(line) ?? true;
  }).join("\n");
}

const MODES = ["cron", "chmod", "docker", "env", "logs"] as const;
type Mode = typeof MODES[number];
const LABELS: Readonly<Record<Mode, string>> = {
  cron: "Cron / Quartz",
  chmod: "chmod 权限",
  docker: "docker run → Compose",
  env: ".env / JSON / YAML / export",
  logs: "日志过滤",
};

const factory: ToolFactory = (ctx) => {
  const root = h("section", { class: "tool-workspace" });
  const mode = select(MODES.map((item) => [item, LABELS[item]] as const));
  const panel = h("div", { class: "tool-body" });
  mode.value = readMode(ctx, MODES, "cron");
  root.append(field("功能", mode), h("p", { class: "tool-field-hint" }, "所有转换仅在浏览器本地完成；不会执行命令、连接 Docker 或上传文件。"), panel);

  const clearPanel = (): void => {
    panel.querySelectorAll<HTMLInputElement>('input[type="file"]').forEach((input) => { input.value = ""; });
    panel.querySelectorAll<HTMLInputElement>("input").forEach((input) => { if (input.type !== "file") input.value = ""; });
    panel.querySelectorAll<HTMLTextAreaElement>("textarea").forEach((input) => { input.value = ""; });
    panel.replaceChildren();
  };

  const renderCron = (): void => {
    const kind = select([["cron", "5 字段 crontab"], ["quartz", "6 字段 Quartz"]]);
    const input = textInput("*/15 9-17 * * 1-5", { mono: true });
    input.value = "*/15 9-17 * * 1-5";
    const output = textarea("解释、转换和未来运行时间", { rows: 12, readonly: true });
    const error = errorLine();
    const run = (): void => {
      try {
        const cron = kind.value === "quartz" ? quartzToCron(input.value) : parseCron(input.value).source;
        const preview = nextCronRuns(cron, new Date(), 5).map((date) => date.toLocaleString());
        output.value = `${kind.value === "quartz" ? `Crontab: ${cron}\n` : ""}${explainCron(cron)}\n\n未来 5 次（浏览器本地时区）：\n${preview.join("\n")}`;
        showError(error, "");
      } catch (reason) { output.value = ""; showError(error, reason instanceof Error ? reason.message : "Cron 处理失败"); }
    };
    panel.append(field("输入类型", kind), field("表达式", input), actions(button("解析并预览", run, "primary"), copyButton(() => output.value, ctx.toast)), error, field("结果", output));
  };

  const renderChmod = (): void => {
    const direction = select([["symbolic", "rwx → 八进制"], ["octal", "八进制 → rwx"]]);
    const input = textInput("rwxr-xr--", { mono: true });
    const output = textInput("结果", { mono: true });
    output.readOnly = true;
    const error = errorLine();
    const run = (): void => {
      try { output.value = direction.value === "symbolic" ? chmodFromSymbolic(input.value) : chmodToSymbolic(input.value); showError(error, ""); }
      catch (reason) { output.value = ""; showError(error, reason instanceof Error ? reason.message : "权限转换失败"); }
    };
    panel.append(field("方向", direction), field("权限", input), actions(button("转换", run, "primary"), copyButton(() => output.value, ctx.toast)), error, field("结果", output));
  };

  const renderDocker = (): void => {
    const input = textarea("docker run -d --name web -p 8080:80 -e MODE=prod nginx:latest", { rows: 7 });
    const output = textarea("Compose YAML", { rows: 14, readonly: true });
    const error = errorLine();
    const run = (): void => {
      try {
        const result = dockerRunToCompose(input.value);
        output.value = `${result.yaml}${result.warnings.length ? `\n\n# 警告\n${result.warnings.map((warning) => `# ${warning}`).join("\n")}` : ""}`;
        showError(error, "");
      } catch (reason) { output.value = ""; showError(error, reason instanceof Error ? reason.message : "Docker 命令转换失败"); }
    };
    panel.append(field("docker run", input, "支持 -d、-p/--publish、-v/--volume、--name、-e/--env、--restart、-i/-t/-it、--rm；未知参数会原样保存在 x-docker-run-unknown-options。"), actions(button("转换", run, "primary"), copyButton(() => output.value, ctx.toast)), error, field("Compose", output));
  };

  const renderEnv = (): void => {
    const inputFormat = select([["env", ".env"], ["json", "JSON"], ["yaml", "YAML（扁平标量）"]]);
    const outputFormat = select([["env", ".env"], ["json", "JSON"], ["yaml", "YAML"], ["export", "Shell export"]]);
    const input = textarea("API_URL=https://example.test\nNAME=\"hello world\"", { rows: 10 });
    const output = textarea("转换结果", { rows: 10, readonly: true });
    const error = errorLine();
    const run = (): void => {
      try { output.value = convertEnv(input.value, inputFormat.value as "env" | "json" | "yaml", outputFormat.value as "env" | "json" | "yaml" | "export"); showError(error, ""); }
      catch (reason) { output.value = ""; showError(error, reason instanceof Error ? reason.message : "环境变量转换失败"); }
    };
    panel.append(h("div", { class: "tool-grid-2" }, field("输入格式", inputFormat), field("输出格式", outputFormat)), field("输入", input, "YAML 仅支持顶层 KEY: 标量；不会展开变量或执行 shell。"), actions(button("转换", run, "primary"), copyButton(() => output.value, ctx.toast)), error, field("结果", output));
  };

  const renderLogs = (): void => {
    const input = textarea("粘贴日志，或选择本地文本文件", { rows: 12 });
    const output = textarea("过滤结果", { rows: 12, readonly: true });
    const query = textInput("关键字或正则", { mono: true });
    const levels = textInput("info,warn,error", { mono: true });
    const regex = h("input", { attrs: { type: "checkbox" } }) as HTMLInputElement;
    const fileInput = h("input", { class: "input", attrs: { type: "file", accept: ".log,.txt,text/plain" } }) as HTMLInputElement;
    const error = errorLine();
    const run = (): void => {
      try {
        const selected = levels.value.split(",").map((item) => item.trim()).filter(Boolean);
        output.value = filterLogs(input.value, { levels: selected, query: query.value, regex: regex.checked });
        showError(error, "");
      } catch (reason) { output.value = ""; showError(error, reason instanceof Error ? reason.message : "日志过滤失败"); }
    };
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      if (file.size > 4 * 1024 * 1024) { showError(error, "日志文件最大 4 MiB"); fileInput.value = ""; return; }
      void file.text().then((text) => { if (!ctx.signal.aborted) { input.value = text; run(); } }).catch(() => { if (!ctx.signal.aborted) showError(error, "读取日志文件失败"); });
    });
    panel.append(field("本地日志文件", fileInput, "文件内容仅通过 File.text() 在本地读取；切换功能或离开工具时会清空文件输入。"), field("日志", input), h("div", { class: "tool-grid-2" }, field("级别（逗号分隔；留空不过滤）", levels), field("查询", query)), field("正则查询", h("label", { class: "tool-check" }, regex, h("span", {}, "将查询解释为 JavaScript 正则（最长 256 字符）"))), actions(button("过滤", run, "primary"), copyButton(() => output.value, ctx.toast), button("清空", () => { input.value = ""; output.value = ""; fileInput.value = ""; showError(error, ""); })), error, field("结果", output));
  };

  const render = (): void => {
    clearPanel();
    switch (mode.value as Mode) {
      case "cron": renderCron(); break;
      case "chmod": renderChmod(); break;
      case "docker": renderDocker(); break;
      case "env": renderEnv(); break;
      case "logs": renderLogs(); break;
    }
  };
  mode.addEventListener("change", () => { syncMode(mode.value); render(); });
  const abort = (): void => clearPanel();
  ctx.signal.addEventListener("abort", abort, { once: true });
  render();
  return { element: root, unmount: () => { ctx.signal.removeEventListener("abort", abort); clearPanel(); root.replaceChildren(); } };
};

export default factory;
