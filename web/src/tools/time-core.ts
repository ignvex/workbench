// 时间换算的纯逻辑：时区偏移、输入解析、标准格式输出、常用城市表。
//
// 零依赖、不碰 DOM，测试脚本用 Node 直接加载。时区数据全部来自
// 浏览器自带的 Intl（IANA tzdb），不内嵌任何时区表，也不联网。
//
// 内部统一用「毫秒级 Unix 时间」（epoch ms）表示一个时刻：
// 时刻与时区无关，时区只影响怎么显示、怎么把「墙上时间」换成时刻。

// ---------------------------------------------------------------------------
// 时区偏移
// ---------------------------------------------------------------------------

export interface WallTime {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  ms: number;
  /** 0 = 周日 */
  weekday: number;
}

const partsFormatters = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = partsFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      era: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      weekday: "short",
    });
    partsFormatters.set(timeZone, f);
  }
  return f;
}

const WEEKDAYS: Readonly<Record<string, number>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** IANA 改过名的时区：Intl 有时仍返回旧名，统一换成新名，避免同一个地方出现两次。 */
const ZONE_RENAMES: ReadonlyMap<string, string> = new Map([
  ["Asia/Calcutta", "Asia/Kolkata"],
  ["Asia/Saigon", "Asia/Ho_Chi_Minh"],
  ["Asia/Katmandu", "Asia/Kathmandu"],
  ["Asia/Rangoon", "Asia/Yangon"],
  ["Europe/Kiev", "Europe/Kyiv"],
  ["America/Buenos_Aires", "America/Argentina/Buenos_Aires"],
  ["Atlantic/Faeroe", "Atlantic/Faroe"],
  ["Pacific/Enderbury", "Pacific/Kanton"],
]);

/**
 * 把用户给的时区名规范成唯一写法；不是 IANA 区域名时返回 null。
 *
 * 只接受「区域/城市」形式与 UTC：Intl 也认 "+08:00"、"EST5EDT"、大小写不对的名字，
 * 这些要么不是地理时区（没有夏令时规则），要么会让同一个时区以两种写法出现。
 */
export function canonicalTimeZone(timeZone: string): string | null {
  if (timeZone === "" || timeZone.length > 64) return null;
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  if (resolved === "Etc/UTC" || resolved === "Etc/GMT" || resolved === "GMT") resolved = "UTC";
  resolved = ZONE_RENAMES.get(resolved) ?? resolved;
  if (resolved !== "UTC" && !/^[A-Z][A-Za-z_-]+(\/[A-Za-z0-9_+-]+)+$/u.test(resolved)) return null;
  return resolved;
}

/** 是不是浏览器认得的 IANA 区域时区（含 UTC），并且已是规范写法。 */
export function isValidTimeZone(timeZone: string): boolean {
  return canonicalTimeZone(timeZone) === timeZone;
}

/** 某个时刻在某时区的墙上时间。 */
export function wallTime(epochMs: number, timeZone: string): WallTime {
  const out: Record<string, string> = {};
  for (const p of partsFormatter(timeZone).formatToParts(epochMs)) out[p.type] = p.value;
  let year = Number(out.year);
  // 公元前 n 年在天文纪年里是 1-n 年（没有 0 年）。
  if (out.era === "BC" || out.era === "B") year = 1 - year;
  return {
    year,
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
    ms: ((epochMs % 1000) + 1000) % 1000,
    weekday: WEEKDAYS[out.weekday ?? ""] ?? 0,
  };
}

/** 把墙上时间当成 UTC 读，得到的 epoch ms。 */
function wallAsUtc(w: Omit<WallTime, "weekday">): number {
  const d = new Date(0);
  d.setUTCFullYear(w.year, w.month - 1, w.day);
  d.setUTCHours(w.hour, w.minute, w.second, w.ms);
  return d.getTime();
}

/** JS Date 的可表示范围：±8.64e15 ms（约 ±27.5 万年）。 */
export const MAX_MS = 8.64e15;
/**
 * 能安全做时区换算的范围：比 MAX_MS 收一天。
 * 边界上的时刻换成东区墙上时间会超出 Date 范围，Intl 直接抛错。
 */
export const SAFE_MS = MAX_MS - 2 * 86_400_000;

export function inRange(epochMs: number): boolean {
  return Number.isFinite(epochMs) && Math.abs(epochMs) <= SAFE_MS;
}

/**
 * 某时刻在某时区相对 UTC 的偏移，单位毫秒。
 * 1900 年前的地方平时（LMT）偏移带秒（上海 +8:05:43），按毫秒算才往返无损。
 */
export function offsetMs(epochMs: number, timeZone: string): number {
  // Intl 只给到秒，毫秒部分先抹掉再比，不然会多出一个 ms 级的偏差。
  const whole = epochMs - (((epochMs % 1000) + 1000) % 1000);
  const w = wallTime(whole, timeZone);
  return wallAsUtc({ ...w, ms: 0 }) - whole;
}

/** 某时刻在某时区相对 UTC 的偏移，单位分钟（东八区为 +480），用于显示。 */
export function offsetMinutes(epochMs: number, timeZone: string): number {
  return Math.round(offsetMs(epochMs, timeZone) / 60_000);
}

export interface ZonedResult {
  epochMs: number;
  /** 这个墙上时间在该时区不存在（夏令时跳过的那一小时），已顺延。 */
  gap: boolean;
  /** 这个墙上时间出现两次（夏令时结束回拨），取的是较早那次。 */
  ambiguous: boolean;
  /** 重叠时较晚的那一次；不重叠时与 epochMs 相同。 */
  later: number;
}

/**
 * 把某时区的墙上时间换成时刻。
 *
 * 不能简单地「当 UTC 读再减偏移」：偏移本身取决于时刻。
 * 做法是在附近取两个候选偏移，各自验算一遍——
 * 两个都对得上是回拨重叠，都对不上是跳过的空档。
 */
export function zonedToEpoch(
  w: { year: number; month: number; day: number; hour: number; minute: number; second?: number; ms?: number },
  timeZone: string,
): ZonedResult {
  const local = wallAsUtc({ second: 0, ms: 0, ...w });
  const clamp = (t: number): number => Math.max(-SAFE_MS, Math.min(SAFE_MS, t));
  const offsets = new Set<number>();
  for (const probe of [local - 86_400_000, local, local + 86_400_000]) offsets.add(offsetMs(clamp(probe), timeZone));
  const hits: number[] = [];
  for (const off of offsets) {
    const candidate = local - off;
    if (inRange(candidate) && offsetMs(candidate, timeZone) === off) hits.push(candidate);
  }
  hits.sort((a, b) => a - b);
  if (hits.length > 0) {
    return { epochMs: hits[0] as number, gap: false, ambiguous: hits.length > 1, later: hits[hits.length - 1] as number };
  }
  // 空档：用跳变前的偏移换算，结果自然落到跳变之后（例如 02:30 → 03:30）。
  const before = offsetMs(clamp(local - 86_400_000), timeZone);
  const epochMs = local - before;
  return { epochMs, gap: true, ambiguous: false, later: epochMs };
}

// ---------------------------------------------------------------------------
// 格式化
// ---------------------------------------------------------------------------

const pad = (n: number, width = 2): string => String(Math.abs(n)).padStart(width, "0");

function yearString(y: number): string {
  // ISO 8601 扩展年份：0000-9999 四位，之外带符号六位。
  if (y >= 0 && y <= 9999) return pad(y, 4);
  return `${y < 0 ? "-" : "+"}${pad(y, 6)}`;
}

/** +08:00 / -03:30 / Z。传入分钟；可带小数（秒级 LMT 偏移），此时补上 :SS。 */
export function formatOffset(minutes: number, options: { colon?: boolean; z?: boolean } = {}): string {
  if (minutes === 0 && options.z) return "Z";
  const sign = minutes < 0 ? "-" : "+";
  const totalSec = Math.round(Math.abs(minutes) * 60);
  const sep = options.colon === false ? "" : ":";
  const hh = pad(Math.floor(totalSec / 3600));
  const mm = pad(Math.floor(totalSec / 60) % 60);
  const ss = totalSec % 60;
  return `${sign}${hh}${sep}${mm}${ss === 0 ? "" : `${sep}${pad(ss)}`}`;
}

/** UTC+8 / UTC-3:30 / UTC，给人看的短写法。 */
export function formatUtcLabel(minutes: number): string {
  if (minutes === 0) return "UTC";
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const m = abs % 60;
  return `UTC${sign}${Math.floor(abs / 60)}${m === 0 ? "" : `:${pad(m)}`}`;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function datePart(w: WallTime): string {
  return `${yearString(w.year)}-${pad(w.month)}-${pad(w.day)}`;
}

function timePart(w: WallTime, withMs: boolean): string {
  return `${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}${withMs ? `.${pad(w.ms, 3)}` : ""}`;
}

/** ISO 8601 / RFC 3339，带所选时区的偏移。毫秒为 0 时省略小数。 */
export function formatIso(epochMs: number, timeZone: string): string {
  const w = wallTime(epochMs, timeZone);
  // 秒级 LMT 偏移：RFC 3339 只允许到分钟，但 ISO 8601 允许 ±hh:mm:ss，读回才无损。
  const off = formatOffset(offsetMs(epochMs, timeZone) / 60_000, { z: timeZone === "UTC" });
  return `${datePart(w)}T${timePart(w, w.ms !== 0)}${off}`;
}

/**
 * RFC 2822 / RFC 5322（邮件头 Date:）。只定义了四位正年份，
 * 范围外与偏移带秒（1900 年前的 LMT）时返回 null，界面上不显示这一行。
 */
export function formatRfc2822(epochMs: number, timeZone: string): string | null {
  const w = wallTime(epochMs, timeZone);
  const offMs = offsetMs(epochMs, timeZone);
  if (w.year < 1000 || w.year > 9999 || offMs % 60_000 !== 0) return null;
  const off = formatOffset(offMs / 60_000, { colon: false });
  return `${DAY_NAMES[w.weekday]}, ${pad(w.day)} ${MONTH_NAMES[w.month - 1]} ${w.year} ${timePart(w, false)} ${off}`;
}

/** HTTP-date（RFC 9110 IMF-fixdate）：永远是 GMT。只定义了 4 位正年份，范围外返回 null。 */
export function formatHttpDate(epochMs: number): string | null {
  const w = wallTime(epochMs, "UTC");
  if (w.year < 0 || w.year > 9999) return null;
  return `${DAY_NAMES[w.weekday]}, ${pad(w.day)} ${MONTH_NAMES[w.month - 1]} ${pad(w.year, 4)} ${timePart(w, false)} GMT`;
}

/** 给人读的「2026-11-07 20:15:30」，不带时区。 */
export function formatWall(epochMs: number, timeZone: string, withSeconds = true): string {
  const w = wallTime(epochMs, timeZone);
  const t = withSeconds ? timePart(w, false) : `${pad(w.hour)}:${pad(w.minute)}`;
  return `${datePart(w)} ${t}`;
}

/** 浏览器给的时区名（「中国标准时间」「北美东部夏令时间」），取不到时返回空串。 */
const nameFormatters = new Map<string, Intl.DateTimeFormat>();

export function zoneDisplayName(epochMs: number, timeZone: string, locale = "zh-CN"): string {
  try {
    const key = `${locale}|${timeZone}`;
    let f = nameFormatters.get(key);
    if (!f) {
      f = new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: "long" });
      nameFormatters.set(key, f);
    }
    const parts = f.formatToParts(epochMs);
    return parts.find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}

/** ISO 周（周一开始，含 1 月 4 日的那周是第 1 周）。 */
export function isoWeek(w: Pick<WallTime, "year" | "month" | "day">): { year: number; week: number } {
  const d = new Date(Date.UTC(2000, 0, 1));
  d.setUTCFullYear(w.year, w.month - 1, w.day);
  const dow = (d.getUTCDay() + 6) % 7; // 周一 = 0
  d.setUTCDate(d.getUTCDate() - dow + 3); // 本周周四决定这周属于哪一年
  const weekYear = d.getUTCFullYear();
  const jan1 = new Date(Date.UTC(2000, 0, 1));
  jan1.setUTCFullYear(weekYear, 0, 1);
  const week = Math.floor((d.getTime() - jan1.getTime()) / 86_400_000 / 7) + 1;
  return { year: weekYear, week };
}

/** 一年中的第几天（1 起）。 */
export function dayOfYear(w: Pick<WallTime, "year" | "month" | "day">): number {
  const a = new Date(Date.UTC(2000, 0, 1));
  a.setUTCFullYear(w.year, 0, 1);
  const b = new Date(Date.UTC(2000, 0, 1));
  b.setUTCFullYear(w.year, w.month - 1, w.day);
  return Math.round((b.getTime() - a.getTime()) / 86_400_000) + 1;
}

/** 「3 天 4 小时前」「2 分钟后」。 */
export function formatRelative(epochMs: number, now: number): string {
  const diff = epochMs - now;
  const abs = Math.abs(diff);
  if (abs < 1000) return "就是现在";
  const units: ReadonlyArray<readonly [number, string]> = [
    [365.2425 * 86_400_000, "年"],
    [86_400_000, "天"],
    [3_600_000, "小时"],
    [60_000, "分钟"],
    [1000, "秒"],
  ];
  const parts: string[] = [];
  let rest = abs;
  for (const [size, label] of units) {
    if (rest >= size) {
      const n = Math.floor(rest / size);
      parts.push(`${n} ${label}`);
      rest -= n * size;
      if (parts.length === 2) break;
    } else if (parts.length > 0) {
      break; // 只要相邻的两级，「1 年 3 秒」没有意义
    }
  }
  return `${parts.join(" ")}${diff > 0 ? "后" : "前"}`;
}

// ---------------------------------------------------------------------------
// 输入解析
// ---------------------------------------------------------------------------

export type InputKind =
  | "unix-s"
  | "unix-ms"
  | "unix-us"
  | "unix-ns"
  | "iso"
  | "rfc2822"
  | "wall";

export const INPUT_KIND_LABELS: Readonly<Record<InputKind, string>> = {
  "unix-s": "Unix 时间戳（秒）",
  "unix-ms": "Unix 时间戳（毫秒）",
  "unix-us": "Unix 时间戳（微秒）",
  "unix-ns": "Unix 时间戳（纳秒）",
  iso: "ISO 8601 / RFC 3339",
  rfc2822: "RFC 2822 / HTTP-date",
  wall: "日期时间（按所选时区）",
};

export type UnitHint = "auto" | "s" | "ms" | "us" | "ns";

export interface ParseOk {
  ok: true;
  epochMs: number;
  kind: InputKind;
  /** 微秒、纳秒输入时，毫秒以下被截掉的部分（给用户看，不参与换算）。 */
  subMs?: string;
  /** 需要提醒用户的地方：夏令时空档或重叠、星期写错、时区缩写有歧义、可能是紧凑日期。 */
  note?: string;
  /** 输入也可以读成紧凑日期时，那种读法的文字（「2026-11-07」），界面据此提供切换。 */
  compactAlt?: string;
  /** 这次是按紧凑日期读的。 */
  compact?: boolean;
}

export interface ParseErr {
  ok: false;
  error: string;
}

export type ParseResult = ParseOk | ParseErr;

const RANGE_ERROR: ParseErr = { ok: false, error: "超出可表示范围（约公元前 27 万年到公元 27 万年）" };

/** 所有分支的出口：时刻必须在安全范围内，否则后续的时区换算会抛错。 */
function finish(r: ParseResult): ParseResult {
  if (r.ok && !inRange(r.epochMs)) return RANGE_ERROR;
  return r;
}

/**
 * 整数时间戳。负数按「向下取整」拆成毫秒与亚毫秒：
 * -1500 微秒是 -2 毫秒 + 500 微秒，而不是 -1 毫秒 - 500 微秒。
 */
function fromInteger(digits: string, unit: UnitHint): ParseResult {
  const negative = digits.startsWith("-");
  const body = digits.replace(/^-/u, "").replace(/^0+(?=\d)/u, "");
  // 自动识别按位数：10 位左右是秒，13 位毫秒，16 位微秒，19 位纳秒。
  let u = unit;
  if (u === "auto") {
    const len = body.length;
    u = len <= 11 ? "s" : len <= 14 ? "ms" : len <= 17 ? "us" : "ns";
  }
  const cut = u === "us" ? 3 : u === "ns" ? 6 : 0;
  if (body.length > 22) return RANGE_ERROR;
  const big = BigInt(body) * (negative ? -1n : 1n);
  const scale = 10n ** BigInt(cut);
  // BigInt 除法向 0 取整，负数要手动借位。
  let msBig = big / scale;
  let sub = big % scale;
  if (sub < 0n) {
    msBig -= 1n;
    sub += scale;
  }
  if (u === "s") msBig *= 1000n;
  const epochMs = Number(msBig);
  const kind: InputKind = u === "s" ? "unix-s" : u === "ms" ? "unix-ms" : u === "us" ? "unix-us" : "unix-ns";
  const out: ParseOk = { ok: true, epochMs, kind };
  if (cut > 0 && sub !== 0n) out.subMs = sub.toString().padStart(cut, "0");
  return finish(out);
}

const MONTH_INDEX: ReadonlyMap<string, number> = new Map([
  ["jan", 1], ["feb", 2], ["mar", 3], ["apr", 4], ["may", 5], ["jun", 6],
  ["jul", 7], ["aug", 8], ["sep", 9], ["oct", 10], ["nov", 11], ["dec", 12],
]);
const MONTH_FULL = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

const DAY_INDEX: ReadonlyMap<string, number> = new Map([
  ["sun", 0], ["mon", 1], ["tue", 2], ["wed", 3], ["thu", 4], ["fri", 5], ["sat", 6],
]);
const DAY_FULL = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** 月份名：三字母缩写或完整英文名，其余一律不认（不让「Novxyz」混过去）。 */
function monthOf(token: string): number | null {
  const t = token.toLowerCase();
  const short = MONTH_INDEX.get(t.slice(0, 3));
  if (short === undefined) return null;
  return t.length === 3 || t === MONTH_FULL[short - 1] || (t === "sept" && short === 9) ? short : null;
}

function dayOf(token: string): number | null {
  const t = token.toLowerCase().replace(/,$/u, "");
  const d = DAY_INDEX.get(t.slice(0, 3));
  if (d === undefined) return null;
  return t.length === 3 || t === DAY_FULL[d] ? d : null;
}

/** RFC 2822 §4.3 的老式时区缩写（美国本土）。 */
const OBS_ZONES: ReadonlyMap<string, number> = new Map([
  ["ut", 0], ["gmt", 0], ["utc", 0], ["z", 0],
  ["est", -300], ["edt", -240], ["cst", -360], ["cdt", -300],
  ["mst", -420], ["mdt", -360], ["pst", -480], ["pdt", -420],
]);

/**
 * 有歧义的缩写：CST 在 RFC 2822 里是美国中部时间，但中文环境下几乎总是中国标准时间
 * （`date` 在国内服务器上的默认输出就是 CST）。这类缩写不猜，按所选时区解释并提示。
 */
const AMBIGUOUS_ZONES: ReadonlyMap<string, string> = new Map([
  ["cst", "CST 可能是中国标准时间（UTC+8）也可能是美国中部时间（UTC-6）"],
  ["ist", "IST 可能是印度、爱尔兰或以色列时间"],
  ["bst", "BST 可能是英国夏令时或孟加拉标准时间"],
]);

/** 解析偏移：+08:00、+0800、+08、Z、GMT 及 RFC 2822 缩写。null = 不认识。 */
function zoneToken(token: string): number | null {
  // 秒级偏移（±hh:mm:ss）只出现在本工具给 1900 年前地方平时的输出里，这里要能读回。
  const m = /^([+-])(\d{2})(?::?(\d{2})(?::(\d{2}))?)?$/u.exec(token);
  if (m) {
    const hh = Number(m[2]);
    const mm = m[3] === undefined ? 0 : Number(m[3]);
    const ss = m[4] === undefined ? 0 : Number(m[4]);
    if (hh > 23 || mm > 59 || ss > 59) return null;
    const v = hh * 60 + mm + ss / 60;
    return m[1] === "-" ? -v : v;
  }
  const lower = token.toLowerCase();
  const gmt = /^(?:gmt|utc)([+-]\d{1,2}(?::?\d{2})?)$/u.exec(lower);
  if (gmt) {
    const inner = gmt[1] as string;
    const norm = /^[+-]\d$/u.test(inner) ? `${inner[0]}0${inner[1]}` : inner.replace(/^([+-])(\d)(?=:?\d{2}$)/u, "$10$2");
    return zoneToken(norm);
  }
  return OBS_ZONES.get(lower) ?? null;
}

interface Fields {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
  ms: number;
}

function checkFields(f: Fields): string | null {
  if (f.mo < 1 || f.mo > 12) return `月份 ${f.mo} 不在 1-12 之间`;
  const days = new Date(Date.UTC(2000, 0, 1));
  days.setUTCFullYear(f.y, f.mo, 0);
  if (f.d < 1 || f.d > days.getUTCDate()) return `${f.y} 年 ${f.mo} 月没有 ${f.d} 日`;
  // 24:00:00 是 ISO 8601 允许的「当天结束」，等于次日 0 点。
  if (f.h > 24 || (f.h === 24 && (f.mi !== 0 || f.s !== 0 || f.ms !== 0))) return `小时 ${f.h} 不合法`;
  if (f.mi > 59) return `分钟 ${f.mi} 不合法`;
  if (f.s > 60) return `秒 ${f.s} 不合法`;
  return null;
}

/** 墙上时间（当作 UTC）→ ms。闰秒 :60 统一按「下一秒」处理，与 ISO 分支一致。 */
function fieldsAsUtc(f: Fields): number {
  return wallAsUtc({ year: f.y, month: f.mo, day: f.d, hour: f.h, minute: f.mi, second: f.s, ms: f.ms });
}

/** 小数秒字符串（不含点）→ 毫秒，多余位数截断。 */
function fractionMs(frac: string | undefined): number {
  if (!frac) return 0;
  return Number(frac.slice(0, 3).padEnd(3, "0"));
}

/** 带明确偏移的字段 → 结果。偏移单位分钟。 */
function withOffset(f: Fields, offset: number, kind: InputKind): ParseResult {
  const bad = checkFields(f);
  if (bad) return { ok: false, error: bad };
  return finish({ ok: true, epochMs: fieldsAsUtc(f) - Math.round(offset * 60_000), kind });
}

/** 不带偏移的字段 → 按所选时区解释。 */
function inZone(f: Fields, timeZone: string, extraNote?: string): ParseResult {
  const bad = checkFields(f);
  if (bad) return { ok: false, error: bad };
  const asUtc = fieldsAsUtc(f);
  if (!inRange(asUtc)) return RANGE_ERROR;
  // 交给 zonedToEpoch 的是规整后的墙上时间（24:00、:60 已进位）。
  const d = new Date(asUtc);
  const r = zonedToEpoch(
    {
      year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
      hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(), ms: d.getUTCMilliseconds(),
    },
    timeZone,
  );
  const notes: string[] = [];
  if (extraNote) notes.push(extraNote);
  if (r.gap) notes.push("这个时刻在所选时区不存在（夏令时开始时跳过的一段），已顺延到跳变之后");
  else if (r.ambiguous) notes.push("这个时刻在所选时区出现两次（夏令时结束时回拨），取的是较早的一次");
  const out: ParseOk = { ok: true, epochMs: r.epochMs, kind: "wall" };
  if (notes.length > 0) out.note = notes.join("；");
  return finish(out);
}

/** 星期名与日期对不上时给提示（不拒绝：手写的日期常把星期写错，日期本身更可信）。 */
function weekdayNote(f: Fields, given: number | null): string | undefined {
  if (given === null) return undefined;
  const d = new Date(Date.UTC(2000, 0, 1));
  d.setUTCFullYear(f.y, f.mo - 1, f.d);
  const actual = d.getUTCDay();
  if (actual === given) return undefined;
  return `输入写的是 ${DAY_NAMES[given]}，但这一天实际是 ${DAY_NAMES[actual]}，已按日期计算`;
}

/**
 * 8 / 12 / 14 位纯数字既可能是秒时间戳，也可能是紧凑日期（20261107、202611071215）。
 * 能拆成 1900-2199 年之间的合法日期时，返回日期的读法，供提示用户。
 */
function compactDate(body: string): Fields | null {
  if (!/^\d{8}(\d{4}(\d{2})?)?$/u.test(body)) return null;
  const f: Fields = {
    y: Number(body.slice(0, 4)), mo: Number(body.slice(4, 6)), d: Number(body.slice(6, 8)),
    h: body.length >= 12 ? Number(body.slice(8, 10)) : 0,
    mi: body.length >= 12 ? Number(body.slice(10, 12)) : 0,
    s: body.length === 14 ? Number(body.slice(12, 14)) : 0,
    ms: 0,
  };
  if (f.y < 1900 || f.y > 2199 || checkFields(f) !== null || f.h > 23) return null;
  return f;
}

export interface ParseOptions {
  /** 8 / 12 / 14 位数字优先按紧凑日期（YYYYMMDD[HHmm[ss]]）读。 */
  preferCompactDate?: boolean;
}

/**
 * 解析一段时间输入。
 *
 * 认得：整数时间戳（秒 / 毫秒 / 微秒 / 纳秒，可带小数秒）、
 * ISO 8601 / RFC 3339（扩展与基本格式，带或不带偏移；不带时按 timeZone 解释）、
 * RFC 2822、HTTP-date、RFC 850、asctime 与 Unix `date` 的默认输出，
 * 以及常见的「2026-11-07 20:15」「2026/11/07」写法。
 *
 * 不认自然语言（「明天下午三点」）：猜错比不认更糟。
 */
export function parseTimeInput(
  raw: string,
  timeZone: string,
  unit: UnitHint = "auto",
  options: ParseOptions = {},
): ParseResult {
  const s = raw.trim().replace(/\s+/gu, " ");
  if (s === "") return { ok: false, error: "" };
  if (s.length > 64) return { ok: false, error: "输入太长，不像是一个时间" };

  // ---- 整数：时间戳，或紧凑日期 ----
  if (/^-?\d+$/u.test(s)) {
    const compact = unit === "auto" && !s.startsWith("-") ? compactDate(s) : null;
    if (compact && options.preferCompactDate) {
      const r = inZone(compact, timeZone);
      return r.ok ? { ...r, kind: "wall", compact: true } as ParseOk : r;
    }
    const r = fromInteger(s, unit);
    if (r.ok && compact) {
      const shown = `${compact.y}-${pad(compact.mo)}-${pad(compact.d)}${s.length >= 12 ? ` ${pad(compact.h)}:${pad(compact.mi)}${s.length === 14 ? `:${pad(compact.s)}` : ""}` : ""}`;
      r.note = `也可能是紧凑日期 ${shown}`;
      r.compactAlt = shown;
    }
    return r;
  }

  // ---- 带小数的秒（Python time.time()、PostgreSQL extract(epoch)） ----
  const decimal = /^(-?)(\d{1,11})\.(\d+)$/u.exec(s);
  if (decimal) {
    if (unit !== "auto" && unit !== "s") return { ok: false, error: "带小数的时间戳只按秒解释，请把单位切回「自动」或「秒」" };
    const [, sign = "", int = "", frac = ""] = decimal;
    // 负数同样向下取整：-1.5 秒是 -1500 毫秒。
    const ms = Number(int) * 1000 + fractionMs(frac);
    return finish({ ok: true, epochMs: sign === "-" ? -ms : ms, kind: "unix-s" });
  }

  // ---- ISO 8601 基本格式：20261107T121530Z ----
  const basic = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(?:(\d{2})(?:[.,](\d+))?)?(Z|[+-]\d{2}(?:\d{2})?)?$/iu.exec(s);
  // ---- ISO 8601 扩展格式及常见变体：日期分隔 - 或 /，日期与时间之间 T 或空格 ----
  const ext =
    basic ??
    /^([+-]\d{6}|\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)? ?(Z|[+-]\d{2}(?::\d{2}:\d{2}|:?\d{2})?|UTC|GMT)?$/iu.exec(s);
  if (ext) {
    const [, ys = "", mos = "", ds = "", hs, mis, ss, frac, zone] = ext;
    const f: Fields = {
      y: Number(ys), mo: Number(mos), d: Number(ds),
      h: hs === undefined ? 0 : Number(hs), mi: mis === undefined ? 0 : Number(mis),
      s: ss === undefined ? 0 : Number(ss), ms: fractionMs(frac),
    };
    if (zone === undefined) return inZone(f, timeZone);
    const off = zoneToken(zone.toUpperCase() === "Z" ? "Z" : zone);
    if (off === null) return { ok: false, error: `偏移「${zone}」不合法：小时最多 23、分钟最多 59` };
    return withOffset(f, off, "iso");
  }

  // ---- RFC 2822 / RFC 5322 / HTTP-date / RFC 850 ----
  //   Sat, 07 Nov 2026 12:15:30 GMT
  //   Saturday, 07-Nov-26 12:15:30 GMT
  const rfc = /^(?:([a-z]+),? )?(\d{1,2})[ -]([a-z]+)[ -](\d{2}|\d{4}) (\d{1,2}):(\d{2})(?::(\d{2}))?(?: ?([+-]\d{2}:?\d{2}|[a-z]{1,4}))?$/iu.exec(s);
  if (rfc) {
    const [, dayName, ds = "", mon = "", ys = "", hs = "", mis = "", ss, zone] = rfc;
    const mo = monthOf(mon);
    if (mo === null) return { ok: false, error: `不认识的月份「${mon}」` };
    const given = dayName === undefined ? null : dayOf(dayName);
    if (dayName !== undefined && given === null) return { ok: false, error: `不认识的星期「${dayName}」` };
    let y = Number(ys);
    // RFC 2822 §4.3：两位年份 00-49 是 20xx，50-99 是 19xx。
    if (ys.length === 2) y += y < 50 ? 2000 : 1900;
    const f: Fields = { y, mo, d: Number(ds), h: Number(hs), mi: Number(mis), s: ss === undefined ? 0 : Number(ss), ms: 0 };
    if (f.h > 23) return { ok: false, error: `小时 ${f.h} 不合法` };
    return zoned(f, zone, timeZone, weekdayNote(f, given), "rfc2822");
  }

  // ---- asctime 与 Unix date：Sat Nov  7 12:15:30 2026 / Sat Nov  7 20:15:30 CST 2026 ----
  const asc = /^([a-z]+) ([a-z]+) (\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})(?: ([a-z]{1,5}|[+-]\d{4}))? (\d{4})$/iu.exec(s);
  if (asc) {
    const [, dayName = "", mon = "", ds = "", hs = "", mis = "", ss = "", zone, ys = ""] = asc;
    const mo = monthOf(mon);
    const given = dayOf(dayName);
    if (mo === null) return { ok: false, error: `不认识的月份「${mon}」` };
    if (given === null) return { ok: false, error: `不认识的星期「${dayName}」` };
    const f: Fields = { y: Number(ys), mo, d: Number(ds), h: Number(hs), mi: Number(mis), s: Number(ss), ms: 0 };
    if (f.h > 23) return { ok: false, error: `小时 ${f.h} 不合法` };
    // asctime 规定是 GMT；Unix date 带了缩写时按缩写。
    return zoned(f, zone ?? "GMT", timeZone, weekdayNote(f, given), "rfc2822");
  }

  return {
    ok: false,
    error: "认不出这个格式。支持时间戳、ISO 8601（2026-11-07T12:00:00Z）、RFC 2822 / HTTP-date，以及 2026-11-07 20:15 这样的写法",
  };
}

/** RFC 2822 系列的时区：数字偏移、标准缩写，或有歧义的缩写（按所选时区解释并提示）。 */
function zoned(f: Fields, zone: string | undefined, timeZone: string, note: string | undefined, kind: InputKind): ParseResult {
  if (zone === undefined) {
    // RFC 2822 要求必须有时区；缺省时按所选时区读，比静默当作 UTC 更不容易错。
    return inZone(f, timeZone, joinNotes(note, "没有写时区，按所选时区解释"));
  }
  const lower = zone.toLowerCase();
  const ambiguous = AMBIGUOUS_ZONES.get(lower);
  if (ambiguous) return inZone(f, timeZone, joinNotes(note, `${ambiguous}，已按所选时区解释`));
  const off = zoneToken(zone);
  if (off === null) return { ok: false, error: `不认识的时区缩写「${zone}」，请改用 +0800 这样的数字偏移` };
  const r = withOffset(f, off, kind);
  if (r.ok && note) r.note = note;
  return r;
}

function joinNotes(...notes: Array<string | undefined>): string {
  return notes.filter((n): n is string => n !== undefined && n !== "").join("；");
}

// ---------------------------------------------------------------------------
// 时区选择
// ---------------------------------------------------------------------------

export interface ZoneEntry {
  /** IANA 时区名 */
  zone: string;
  /** 中文城市或地区名 */
  label: string;
  /** 额外的搜索词：英文名、缩写、拼音首字母 */
  aliases: readonly string[];
}

/**
 * 常用城市。浏览器支持的四百多个 IANA 时区都能搜到，
 * 这张表只负责给常见城市起中文名、加缩写，让「纽约」「pst」「ny」能命中。
 */
export const POPULAR_ZONES: readonly ZoneEntry[] = [
  { zone: "UTC", label: "UTC（协调世界时）", aliases: ["utc", "gmt", "z", "zulu", "世界时", "格林尼治"] },
  { zone: "Asia/Shanghai", label: "北京 / 上海", aliases: ["beijing", "shanghai", "china", "cst", "中国", "bj", "sh"] },
  { zone: "Asia/Hong_Kong", label: "香港", aliases: ["hongkong", "hk", "hkt", "xg"] },
  { zone: "Asia/Taipei", label: "台北", aliases: ["taipei", "taiwan", "tb"] },
  { zone: "Asia/Tokyo", label: "东京", aliases: ["tokyo", "japan", "jst", "日本", "dj"] },
  { zone: "Asia/Seoul", label: "首尔", aliases: ["seoul", "korea", "kst", "韩国", "se"] },
  { zone: "Asia/Singapore", label: "新加坡", aliases: ["singapore", "sgt", "xjp"] },
  { zone: "Asia/Bangkok", label: "曼谷", aliases: ["bangkok", "thailand", "泰国", "mg"] },
  { zone: "Asia/Kolkata", label: "新德里 / 孟买", aliases: ["india", "delhi", "mumbai", "ist", "印度", "xdl"] },
  { zone: "Asia/Dubai", label: "迪拜", aliases: ["dubai", "uae", "gst", "db"] },
  { zone: "Europe/Moscow", label: "莫斯科", aliases: ["moscow", "russia", "msk", "俄罗斯", "msk"] },
  { zone: "Europe/Istanbul", label: "伊斯坦布尔", aliases: ["istanbul", "turkey", "土耳其"] },
  { zone: "Europe/Berlin", label: "柏林", aliases: ["berlin", "germany", "cet", "cest", "德国", "bl"] },
  { zone: "Europe/Paris", label: "巴黎", aliases: ["paris", "france", "cet", "法国", "bl"] },
  { zone: "Europe/London", label: "伦敦", aliases: ["london", "uk", "bst", "英国", "ld"] },
  { zone: "America/Sao_Paulo", label: "圣保罗", aliases: ["saopaulo", "brazil", "巴西"] },
  { zone: "America/New_York", label: "纽约", aliases: ["newyork", "ny", "nyc", "est", "edt", "eastern", "美东", "ny"] },
  { zone: "America/Chicago", label: "芝加哥", aliases: ["chicago", "cst", "cdt", "central", "美中", "zjg"] },
  { zone: "America/Denver", label: "丹佛", aliases: ["denver", "mst", "mdt", "mountain", "df"] },
  { zone: "America/Los_Angeles", label: "洛杉矶 / 旧金山", aliases: ["losangeles", "la", "sf", "pst", "pdt", "pacific", "美西", "lsj"] },
  { zone: "America/Anchorage", label: "安克雷奇", aliases: ["anchorage", "alaska", "akst"] },
  { zone: "Pacific/Honolulu", label: "檀香山", aliases: ["honolulu", "hawaii", "hst", "夏威夷"] },
  { zone: "Australia/Sydney", label: "悉尼", aliases: ["sydney", "australia", "aest", "aedt", "澳洲", "xn"] },
  { zone: "Pacific/Auckland", label: "奥克兰", aliases: ["auckland", "newzealand", "nzst", "新西兰"] },
];

const POPULAR_BY_ZONE = new Map(POPULAR_ZONES.map((z) => [z.zone, z]));

/** 时区的中文短名：常用表里有就用表里的，否则取 IANA 名的最后一段。 */
export function zoneLabel(zone: string): string {
  const hit = POPULAR_BY_ZONE.get(zone);
  if (hit) return hit.label;
  const last = zone.split("/").pop() ?? zone;
  return last.replace(/_/gu, " ");
}

/** 浏览器支持的全部时区；老浏览器没有 supportedValuesOf 时退回常用表。 */
export function allTimeZones(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  let list: string[] = [];
  try {
    list = intl.supportedValuesOf?.("timeZone") ?? [];
  } catch {
    list = [];
  }
  // 规范化后去重：有的浏览器同时列出 Asia/Calcutta 与 Asia/Kolkata。
  const set = new Set<string>();
  for (const z of POPULAR_ZONES) set.add(z.zone);
  for (const z of list) {
    const c = canonicalTimeZone(z);
    if (c) set.add(c);
  }
  return [...set];
}

let zoneCache: string[] | null = null;
function cachedZones(): string[] {
  zoneCache ??= allTimeZones();
  return zoneCache;
}

/**
 * 按关键词搜时区。常用城市优先，其次 IANA 名前缀，再次包含。
 * 也接受「UTC+8」「+05:30」这样的偏移，按当前时刻的偏移匹配。
 */
export function searchZones(query: string, now: number, limit = 12): string[] {
  const q = query.trim().toLowerCase().replace(/\s+/gu, "");
  const all = cachedZones();
  if (q === "") return POPULAR_ZONES.map((z) => z.zone).slice(0, limit);

  const offsetQuery = /^(?:utc|gmt)?([+-])(\d{1,2})(?::?(\d{2}))?$/u.exec(q);
  if (offsetQuery) {
    const [, sign, hh = "0", mm = "0"] = offsetQuery;
    const want = (Number(hh) * 60 + Number(mm)) * (sign === "-" ? -1 : 1);
    const matched = all.filter((z) => offsetMinutes(now, z) === want);
    const popular = matched.filter((z) => POPULAR_BY_ZONE.has(z));
    return [...popular, ...matched.filter((z) => !POPULAR_BY_ZONE.has(z))].slice(0, limit);
  }

  const scored: Array<[string, number]> = [];
  for (const zone of all) {
    const entry = POPULAR_BY_ZONE.get(zone);
    const name = zone.toLowerCase().replace(/_/gu, "");
    const city = (zone.split("/").pop() ?? "").toLowerCase().replace(/_/gu, "");
    let score = 0;
    if (entry) {
      if (entry.label.toLowerCase().replace(/\s+/gu, "").includes(q)) score = 100;
      else if (entry.aliases.some((a) => a === q)) score = 95;
      else if (entry.aliases.some((a) => a.startsWith(q))) score = 80;
    }
    if (score === 0) {
      if (city.startsWith(q)) score = 60;
      else if (name.includes(q)) score = 40;
    }
    if (score > 0) scored.push([zone, score + (entry ? 5 : 0)]);
  }
  scored.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return scored.slice(0, limit).map(([z]) => z);
}

/** 本机时区；取不到时用 UTC。 */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
