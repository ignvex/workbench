// 编码转换的纯逻辑：Base32/58/64/85、URL、HTML 实体、Unicode 转义、UTF-8 十六进制、Punycode。
//
// 与 diff-core 一样零依赖、不碰 DOM：测试脚本用 Node 直接加载 .ts。
//
// 文本模式按 UTF-8 处理；字节接口支持任意二进制，不经过文本解码。
// 既有格式解码方向尽量宽容（去空白、容忍缺省填充、接受常见前缀），
// 编码方向输出规范形式——用户粘贴进来的东西五花八门，交出去的应该一致。

export type CodecId = "base32" | "base58" | "base64" | "base85" | "url" | "html" | "unicode" | "hex" | "punycode";
export type Direction = "encode" | "decode";

export interface CodecOption {
  value: string;
  label: string;
}

export interface CodecDef {
  id: CodecId;
  name: string;
  /** 一句话说明，显示在格式条下方。 */
  hint: string;
  /** 编码方向的变体；第一个是默认值。没有变体的格式为空数组。 */
  variants: readonly CodecOption[];
  encode: (text: string, variant: string) => string;
  decode: (text: string, variant: string) => string;
}

/** 解码失败时抛出，message 直接给用户看。 */
export class CodecError extends Error {
  override name = "CodecError";
}

const utf8 = new TextEncoder();
// 保留 U+FEFF，避免文本解码再编码时静默丢失原始 BOM 字节。
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function bytesToText(bytes: Uint8Array): string {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    throw new CodecError("解码出的字节不是合法的 UTF-8 文本（原数据可能是二进制）");
  }
}

// ---------------------------------------------------------------------------
// Base64
// ---------------------------------------------------------------------------

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** 拆成数组：按下标取字符时类型是 string 而不是 string | undefined 的单字符串索引。 */
const B64: readonly string[] = [...B64_CHARS];
const B64_LOOKUP = new Map<string, number>();
B64.forEach((ch, i) => B64_LOOKUP.set(ch, i));
// URL 安全字母表的两个字符也映射过去，解码时两种都认。
B64_LOOKUP.set("-", 62);
B64_LOOKUP.set("_", 63);

/** 字节 → 标准 Base64（带填充）。不用 btoa：它要先拼二进制串，大输入会爆栈。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    out += `${B64[n >> 18]}${B64[(n >> 12) & 63]}${B64[(n >> 6) & 63]}${B64[n & 63]}`;
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = (bytes[i] as number) << 16;
    out += `${B64[n >> 18]}${B64[(n >> 12) & 63]}==`;
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
    out += `${B64[n >> 18]}${B64[(n >> 12) & 63]}${B64[(n >> 6) & 63]}=`;
  }
  return out;
}

/** 宽容的 Base64 解码：忽略空白，标准与 URL 安全字母表都认，填充可有可无。 */
export function base64ToBytes(input: string): Uint8Array {
  let s = input.replace(/\s+/gu, "");
  // 去掉 Data URL 前缀，用户常把整段 data:...;base64, 粘进来。
  const dataUrl = /^data:[^,]*;base64,/iu.exec(s);
  if (dataUrl) s = s.slice(dataUrl[0].length);
  s = s.replace(/=+$/u, "");
  if (s.length % 4 === 1) throw new CodecError("不是合法的 Base64：长度不对（多出或缺少字符）");

  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i] as string;
    const v = B64_LOOKUP.get(ch);
    if (v === undefined) {
      throw new CodecError(`不是合法的 Base64：第 ${i + 1} 个字符「${ch}」不在字母表里`);
    }
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o] = (buffer >> bits) & 0xff;
      o += 1;
    }
  }
  return out.subarray(0, o);
}

function wrapLines(text: string, width: number): string {
  if (text.length <= width) return text;
  const lines: string[] = [];
  for (let i = 0; i < text.length; i += width) lines.push(text.slice(i, i + width));
  return lines.join("\n");
}

function base64Encode(text: string, variant: string): string {
  const std = bytesToBase64(utf8.encode(text));
  if (variant === "url") return std.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  if (variant === "mime") return wrapLines(std, 76);
  return std;
}

// ---------------------------------------------------------------------------
// Base32 / Base58 / Base85：字节接口不经过 UTF-8；文本注册表才进行 UTF-8 转换。
// ---------------------------------------------------------------------------

export type Base32Variant = "rfc4648" | "base32hex";
export type Base58Variant = "bitcoin" | "flickr";
export type Base85Variant = "ascii85" | "rfc1924" | "z85";

function alphabetFor(variant: string, alphabets: Readonly<Record<string, string>>, name: string): string {
  const alphabet = Object.hasOwn(alphabets, variant) ? alphabets[variant] : undefined;
  if (alphabet === undefined) throw new CodecError(`未知 ${name} 变体：${variant}`);
  return alphabet;
}

const B32_ALPHABETS = {
  rfc4648: "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567",
  base32hex: "0123456789ABCDEFGHIJKLMNOPQRSTUV",
};

/** RFC 4648 Base32，输出大写字母和标准填充。 */
export function bytesToBase32(bytes: Uint8Array, variant: Base32Variant = "rfc4648"): string {
  const alphabet = alphabetFor(variant, B32_ALPHABETS, "Base32");
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += alphabet[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += alphabet[(buffer << (5 - bits)) & 31];
  return out.padEnd(Math.ceil(out.length / 8) * 8, "=");
}

/** 接受规范填充或省略填充；拒绝空白、小写、非零尾位及截断量子。 */
export function base32ToBytes(input: string, variant: Base32Variant = "rfc4648"): Uint8Array {
  const alphabet = alphabetFor(variant, B32_ALPHABETS, "Base32");
  const firstPad = input.indexOf("=");
  const data = firstPad < 0 ? input : input.slice(0, firstPad);
  const remainder = data.length % 8;
  if (![0, 2, 4, 5, 7].includes(remainder)) throw new CodecError("不是合法的 Base32：长度不对或输入截断");
  if (firstPad >= 0 && (remainder === 0 || input.length !== Math.ceil(data.length / 8) * 8 || !/^=+$/u.test(input.slice(firstPad)))) {
    throw new CodecError("不是合法的 Base32：填充不正确");
  }
  const out = new Uint8Array(Math.floor(data.length * 5 / 8));
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (const ch of data) {
    const value = alphabet.indexOf(ch);
    if (value < 0) throw new CodecError(`不是合法的 Base32：字符「${ch}」不在字母表里`);
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[offset++] = buffer >>> bits;
    }
    buffer &= (1 << bits) - 1;
  }
  if (buffer !== 0) throw new CodecError("不是合法的 Base32：末尾未使用位必须为零");
  return out;
}

const B58_ALPHABETS = {
  bitcoin: "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz",
  flickr: "123456789abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ",
};

/** 整数进制转换，显式保留每个前导零字节。 */
export function bytesToBase58(bytes: Uint8Array, variant: Base58Variant = "bitcoin"): string {
  const alphabet = alphabetFor(variant, B58_ALPHABETS, "Base58");
  const digits: number[] = [];
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i] as number;
    for (let j = 0; j < digits.length; j += 1) {
      carry += (digits[j] as number) * 256;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  return alphabet[0]!.repeat(zeros) + digits.reverse().map((digit) => alphabet[digit]).join("");
}

export function base58ToBytes(input: string, variant: Base58Variant = "bitcoin"): Uint8Array {
  const alphabet = alphabetFor(variant, B58_ALPHABETS, "Base58");
  const bytes: number[] = [];
  let zeros = 0;
  while (zeros < input.length && input[zeros] === alphabet[0]) zeros += 1;
  for (const ch of input.slice(zeros)) {
    let carry = alphabet.indexOf(ch);
    if (carry < 0) throw new CodecError(`不是合法的 Base58：字符「${ch}」不在字母表里`);
    for (let j = 0; j < bytes.length; j += 1) {
      carry += (bytes[j] as number) * 58;
      bytes[j] = carry & 255;
      carry = Math.floor(carry / 256);
    }
    while (carry > 0) {
      bytes.push(carry & 255);
      carry = Math.floor(carry / 256);
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  out.set(bytes.reverse(), zeros);
  return out;
}

const B85_ALPHABETS = {
  ascii85: Array.from({ length: 85 }, (_, i) => String.fromCharCode(i + 33)).join(""),
  rfc1924: "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~",
  z85: "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#",
};

/** RFC1924 指常见 b85 的字母表/分块格式，不是 RFC 中固定 128 位的 IPv6 表示法。 */
export function bytesToBase85(bytes: Uint8Array, variant: Base85Variant = "ascii85"): string {
  const alphabet = alphabetFor(variant, B85_ALPHABETS, "Base85");
  if (variant === "z85" && bytes.length % 4 !== 0) throw new CodecError("Z85 字节长度必须是 4 的倍数");
  let out = "";
  for (let i = 0; i < bytes.length; i += 4) {
    const count = Math.min(4, bytes.length - i);
    let value = 0;
    for (let j = 0; j < 4; j += 1) value = value * 256 + (j < count ? bytes[i + j] as number : 0);
    if (variant === "ascii85" && count === 4 && value === 0) {
      out += "z";
      continue;
    }
    let block = "";
    for (let j = 0; j < 5; j += 1) {
      block = alphabet[value % 85] + block;
      value = Math.floor(value / 85);
    }
    out += block.slice(0, count + 1);
  }
  return out;
}

/** Ascii85 接受裸串或完整 <~ ~> 包装及 ASCII 空白；仅 Ascii85 支持 z 简写。 */
export function base85ToBytes(input: string, variant: Base85Variant = "ascii85"): Uint8Array {
  const alphabet = alphabetFor(variant, B85_ALPHABETS, "Base85");
  let data = input;
  if (variant === "ascii85") {
    data = data.replace(/[\x09-\x0d\x20]/gu, "");
    if (data.startsWith("<~")) {
      if (!data.endsWith("~>")) throw new CodecError("不是合法的 Ascii85：缺少结束标记 ~>");
      data = data.slice(2, -2);
    }
  }
  if (variant === "z85" && data.length % 5 !== 0) throw new CodecError("Z85 字符长度必须是 5 的倍数");
  const out: number[] = [];
  let block: number[] = [];
  const emit = (count: number): void => {
    let value = 0;
    for (let i = 0; i < 5; i += 1) value = value * 85 + (block[i] ?? 84);
    if (value > 0xffffffff) throw new CodecError("不是合法的 Base85：分组数值溢出 32 位");
    for (let i = 0; i < count; i += 1) out.push(Math.floor(value / 256 ** (3 - i)) & 255);
    block = [];
  };
  for (const ch of data) {
    if (variant === "ascii85" && ch === "z") {
      if (block.length !== 0) throw new CodecError("不是合法的 Ascii85：z 必须位于分组边界");
      out.push(0, 0, 0, 0);
      continue;
    }
    const value = alphabet.indexOf(ch);
    if (value < 0) throw new CodecError(`不是合法的 Base85：字符「${ch}」不在字母表里`);
    block.push(value);
    if (block.length === 5) emit(4);
  }
  if (block.length === 1) throw new CodecError("不是合法的 Base85：末尾分组截断（至少需要 2 个字符）");
  if (block.length > 1) emit(block.length - 1);
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------------------
// URL
// ---------------------------------------------------------------------------

function urlEncode(text: string, variant: string): string {
  try {
    if (variant === "uri") return encodeURI(text);
    if (variant === "form") return encodeURIComponent(text).replace(/%20/gu, "+");
    return encodeURIComponent(text);
  } catch {
    throw new CodecError("原文里有孤立的代理项（半个 emoji），无法编码成 UTF-8");
  }
}

function urlDecode(text: string, variant: string): string {
  // 表单编码里 + 是空格；其余两种 + 就是 +。
  const s = variant === "form" ? text.replace(/\+/gu, " ") : text;
  try {
    return variant === "uri" ? decodeURI(s) : decodeURIComponent(s);
  } catch {
    const bad = /%(?![0-9a-f]{2})/iu.exec(s);
    throw new CodecError(
      bad
        ? `不是合法的百分号编码：第 ${bad.index + 1} 个字符处的 % 后面不是两位十六进制`
        : "不是合法的百分号编码：%XX 序列拼不成合法的 UTF-8",
    );
  }
}

// ---------------------------------------------------------------------------
// HTML 实体
// ---------------------------------------------------------------------------

/**
 * 解码时认得的命名实体。HTML 标准有两千多个，这里只收日常会遇到的；
 * 其余命名实体原样保留，数字实体（&#...; / &#x...;）全部支持。
 */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
  copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»",
  middot: "·", bull: "•", times: "×", divide: "÷", deg: "°", plusmn: "±",
  yen: "¥", euro: "€", pound: "£", cent: "¢", sect: "§", para: "¶",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", ensp: "\u2002", emsp: "\u2003",
  thinsp: "\u2009", zwnj: "\u200c", zwj: "\u200d", shy: "\u00ad",
};

function htmlEncode(text: string, variant: string): string {
  let out = "";
  for (const ch of text) {
    switch (ch) {
      case "&": out += "&amp;"; continue;
      case "<": out += "&lt;"; continue;
      case ">": out += "&gt;"; continue;
      case '"': out += "&quot;"; continue;
      case "'": out += "&#39;"; continue;
      default:
    }
    const cp = ch.codePointAt(0) as number;
    out += variant === "all" && cp > 0x7e ? `&#x${cp.toString(16).toUpperCase()};` : ch;
  }
  return out;
}

function htmlDecode(text: string): string {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/gu, (whole, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const cp = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      // 越界与代理区码点按 HTML 标准替换为 U+FFFD，而不是抛错。
      if (!Number.isFinite(cp) || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) || cp === 0) return "\ufffd";
      return String.fromCodePoint(cp);
    }
    // Object.hasOwn：否则 &constructor; &toString; 会命中原型链上的函数。
    if (Object.hasOwn(NAMED_ENTITIES, body)) return NAMED_ENTITIES[body] as string;
    const lower = body.toLowerCase();
    return Object.hasOwn(NAMED_ENTITIES, lower) ? (NAMED_ENTITIES[lower] as string) : whole;
  });
}

// ---------------------------------------------------------------------------
// Unicode 转义
// ---------------------------------------------------------------------------

function hex4(n: number): string {
  return n.toString(16).toUpperCase().padStart(4, "0");
}

function unicodeEncode(text: string, variant: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    const escapeIt = variant === "all" || cp > 0x7e;
    if (ch === "\\" && variant !== "all") {
      // 原文里的反斜杠要转成 \\，否则字面量 "\u0041" 解码回来会变成 "A"。
      out += "\\\\";
    } else if (!escapeIt) {
      out += ch;
    } else if (variant === "es6" && cp > 0xffff) {
      out += `\\u{${cp.toString(16).toUpperCase()}}`;
    } else if (cp > 0xffff) {
      // JSON / Java 只认 \uXXXX，超出 BMP 的字符拆成代理对。
      const v = cp - 0x10000;
      out += `\\u${hex4(0xd800 + (v >> 10))}\\u${hex4(0xdc00 + (v & 0x3ff))}`;
    } else {
      out += `\\u${hex4(cp)}`;
    }
  }
  return out;
}

function unicodeDecode(text: string): string {
  // 先把所有转义还原成 UTF-16 码元，再交给字符串本身拼回代理对。
  // \\ 作为一个整体先匹配，这样 "\\u0041" 还原成字面量 "\u0041" 而不是 "\A"。
  const re = /\\\\|\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})/gu;
  return text.replace(re, (whole, braced?: string, four?: string, two?: string) => {
    if (whole === "\\\\") return "\\";
    if (braced !== undefined) {
      const cp = Number.parseInt(braced, 16);
      if (cp > 0x10ffff) throw new CodecError(`\\u{${braced}} 超出 Unicode 范围`);
      return String.fromCodePoint(cp);
    }
    return String.fromCharCode(Number.parseInt((four ?? two) as string, 16));
  });
}

// ---------------------------------------------------------------------------
// UTF-8 十六进制
// ---------------------------------------------------------------------------

function hexEncode(text: string, variant: string): string {
  return bytesToHex(utf8.encode(text), variant);
}

export function bytesToHex(bytes: Uint8Array, variant = "plain"): string {
  const parts: string[] = [];
  for (const b of bytes) parts.push(b.toString(16).padStart(2, "0"));
  if (variant === "plain") return parts.join("");
  if (variant === "escape") return parts.map((p) => `\\x${p}`).join("");
  if (variant === "percent") return parts.map((p) => `%${p.toUpperCase()}`).join("");
  return parts.join(" ");
}

function hexDecode(text: string): string {
  return bytesToText(hexToBytes(text));
}

export function hexToBytes(text: string): Uint8Array {
  // 接受空格 / 冒号 / 逗号分隔，以及 0x、\x、% 前缀。
  const cleaned = text.replace(/0x|\\x|%|[\s:,-]/giu, "");
  if (!/^[0-9a-f]*$/iu.test(cleaned)) {
    const bad = /[^0-9a-f]/iu.exec(cleaned);
    throw new CodecError(`不是合法的十六进制：出现了字符「${bad?.[0] ?? "?"}」`);
  }
  if (cleaned.length % 2 !== 0) throw new CodecError("十六进制位数是奇数，最后一个字节不完整");
  const bytes = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

// ---------------------------------------------------------------------------
// Punycode（RFC 3492）与国际化域名
// ---------------------------------------------------------------------------

const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;
const MAX_INT = 0x7fffffff;

function adapt(delta: number, numPoints: number, firstTime: boolean): number {
  let d = firstTime ? Math.floor(delta / DAMP) : delta >> 1;
  d += Math.floor(d / numPoints);
  let k = 0;
  while (d > ((BASE - T_MIN) * T_MAX) >> 1) {
    d = Math.floor(d / (BASE - T_MIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - T_MIN + 1) * d) / (d + SKEW));
}

function digitToChar(d: number): string {
  return String.fromCharCode(d < 26 ? 97 + d : 22 + d);
}

function charToDigit(c: number): number {
  if (c >= 48 && c <= 57) return c - 22; // 0-9 → 26-35
  if (c >= 65 && c <= 90) return c - 65; // A-Z
  if (c >= 97 && c <= 122) return c - 97; // a-z
  return BASE;
}

/** 单个 label 的 Punycode 编码（不含 xn-- 前缀）。 */
export function punycodeEncode(input: string): string {
  const cps = Array.from(input, (ch) => ch.codePointAt(0) as number);
  let out = "";
  for (const cp of cps) if (cp < 0x80) out += String.fromCharCode(cp);
  const basic = out.length;
  let handled = basic;
  if (basic > 0) out += "-";

  let n = INITIAL_N;
  let delta = 0;
  let bias = INITIAL_BIAS;
  while (handled < cps.length) {
    let m = MAX_INT;
    for (const cp of cps) if (cp >= n && cp < m) m = cp;
    if (m - n > Math.floor((MAX_INT - delta) / (handled + 1))) throw new CodecError("Punycode 溢出");
    delta += (m - n) * (handled + 1);
    n = m;
    for (const cp of cps) {
      if (cp < n) delta += 1;
      if (cp === n) {
        let q = delta;
        for (let k = BASE; ; k += BASE) {
          const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
          if (q < t) break;
          out += digitToChar(t + ((q - t) % (BASE - t)));
          q = Math.floor((q - t) / (BASE - t));
        }
        out += digitToChar(q);
        bias = adapt(delta, handled + 1, handled === basic);
        delta = 0;
        handled += 1;
      }
    }
    delta += 1;
    n += 1;
  }
  return out;
}

/** 单个 label 的 Punycode 解码（不含 xn-- 前缀）。 */
export function punycodeDecode(input: string): string {
  const lastDash = input.lastIndexOf("-");
  const basic = lastDash < 0 ? 0 : lastDash;
  const out: number[] = [];
  for (let j = 0; j < basic; j += 1) {
    const c = input.charCodeAt(j);
    if (c >= 0x80) throw new CodecError("Punycode 的基本码点部分出现了非 ASCII 字符");
    out.push(c);
  }

  let n = INITIAL_N;
  let i = 0;
  let bias = INITIAL_BIAS;
  for (let idx = basic > 0 ? basic + 1 : 0; idx < input.length; ) {
    const oldi = i;
    let w = 1;
    for (let k = BASE; ; k += BASE) {
      if (idx >= input.length) throw new CodecError("Punycode 不完整：编码在中途结束");
      const digit = charToDigit(input.charCodeAt(idx));
      idx += 1;
      if (digit >= BASE) throw new CodecError(`Punycode 中出现了非法字符「${input[idx - 1] ?? ""}」`);
      if (digit > Math.floor((MAX_INT - i) / w)) throw new CodecError("Punycode 溢出");
      i += digit * w;
      const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
      if (digit < t) break;
      w *= BASE - t;
    }
    bias = adapt(i - oldi, out.length + 1, oldi === 0);
    n += Math.floor(i / (out.length + 1));
    if (n > 0x10ffff) throw new CodecError("Punycode 解出的码点超出 Unicode 范围");
    i %= out.length + 1;
    out.splice(i, 0, n);
    i += 1;
  }
  return String.fromCodePoint(...out);
}

/**
 * 按行处理域名：每行一个，按点拆 label，只对含非 ASCII 的 label 编码。
 * 也接受完整 URL，只转换主机名部分——从浏览器地址栏复制来的通常带协议。
 */
function mapHosts(text: string, fn: (label: string) => string): string {
  return text
    .split("\n")
    .map((line) => {
      // 前缀：可选的 scheme://，再加可选的 userinfo@（不带协议的 user@host 也认）。
      const m = /^(\s*(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]*@)?)([^/:?#\s]*)(.*)$/iu.exec(line);
      if (!m) return line;
      const [, prefix = "", host = "", rest = ""] = m;
      // 全角句号等也是 IDNA 认可的分隔符。
      const labels = host.split(/[.\u3002\uff0e\uff61]/u).map(fn);
      return prefix + labels.join(".") + rest;
    })
    .join("\n");
}

function idnEncode(text: string): string {
  return mapHosts(text, (label) => {
    // NFKC 覆盖 UTS #46 映射的主要部分：全角 ASCII 归一成半角，ｅｘａｍｐｌｅ → example。
    const mapped = label.normalize("NFKC").toLowerCase();
    if (/^[\x00-\x7f]*$/u.test(mapped)) return mapped;
    return `xn--${punycodeEncode(mapped)}`;
  });
}

function idnDecode(text: string): string {
  return mapHosts(text, (label) => (/^xn--/iu.test(label) ? punycodeDecode(label.slice(4).toLowerCase()) : label));
}

// ---------------------------------------------------------------------------
// 注册表
// ---------------------------------------------------------------------------

export const CODECS: readonly CodecDef[] = [
  {
    id: "base64",
    name: "Base64",
    hint: "文本按 UTF-8 编码；解码时自动识别 URL 安全字母表、缺省填充与 data: 前缀。",
    variants: [
      { value: "std", label: "标准" },
      { value: "url", label: "URL 安全（无填充）" },
      { value: "mime", label: "每行 76 字符" },
    ],
    encode: base64Encode,
    decode: (text) => bytesToText(base64ToBytes(text)),
  },
  {
    id: "base32",
    name: "Base32",
    hint: "RFC4648 或 base32hex；大写字母，解码允许省略填充，严格检查尾位。",
    variants: [
      { value: "rfc4648", label: "RFC4648" },
      { value: "base32hex", label: "base32hex" },
    ],
    encode: (text, variant) => bytesToBase32(utf8.encode(text), variant as Base32Variant),
    decode: (text, variant) => bytesToText(base32ToBytes(text, variant as Base32Variant)),
  },
  {
    id: "base58",
    name: "Base58",
    hint: "Bitcoin 或 Flickr 字母表；保留前导零字节，不接受空白。",
    variants: [
      { value: "bitcoin", label: "Bitcoin" },
      { value: "flickr", label: "Flickr" },
    ],
    encode: (text, variant) => bytesToBase58(utf8.encode(text), variant as Base58Variant),
    decode: (text, variant) => bytesToText(base58ToBytes(text, variant as Base58Variant)),
  },
  {
    id: "base85",
    name: "Base85",
    hint: "Ascii85、RFC1924 字母表分块编码或 Z85；Z85 要求 UTF-8 字节数是 4 的倍数。",
    variants: [
      { value: "ascii85", label: "Ascii85" },
      { value: "rfc1924", label: "b85（RFC1924 字母表，4 字节分块）" },
      { value: "z85", label: "Z85" },
    ],
    encode: (text, variant) => bytesToBase85(utf8.encode(text), variant as Base85Variant),
    decode: (text, variant) => bytesToText(base85ToBytes(text, variant as Base85Variant)),
  },
  {
    id: "url",
    name: "URL",
    hint: "参数值用 encodeURIComponent；整条链接用 encodeURI，保留 : / ? # & 等分隔符。",
    variants: [
      { value: "component", label: "参数值" },
      { value: "uri", label: "整条链接" },
      { value: "form", label: "表单（空格为 +）" },
    ],
    encode: urlEncode,
    decode: urlDecode,
  },
  {
    id: "html",
    name: "HTML 实体",
    hint: "转义 & < > \" '；解码支持数字实体与常用命名实体。",
    variants: [
      { value: "basic", label: "仅特殊字符" },
      { value: "all", label: "非 ASCII 也转" },
    ],
    encode: htmlEncode,
    decode: htmlDecode,
  },
  {
    id: "unicode",
    name: "Unicode",
    hint: "\\uXXXX 转义，JSON、Java、JavaScript 通用；反斜杠转成 \\\\。解码也认 \\u{...} 与 \\xXX。",
    variants: [
      { value: "nonascii", label: "仅非 ASCII" },
      { value: "all", label: "全部字符" },
      { value: "es6", label: "\\u{...} 形式" },
    ],
    encode: unicodeEncode,
    decode: unicodeDecode,
  },
  {
    id: "hex",
    name: "Hex",
    hint: "UTF-8 字节的十六进制；解码忽略空格、冒号与 0x、\\x、% 前缀。",
    variants: [
      { value: "spaced", label: "空格分隔" },
      { value: "plain", label: "连续" },
      { value: "escape", label: "\\x 前缀" },
      { value: "percent", label: "%XX" },
    ],
    encode: hexEncode,
    decode: hexDecode,
  },
  {
    id: "punycode",
    name: "Punycode",
    hint: "中文域名与 xn-- 互转，每行一个，可直接粘贴完整链接。",
    variants: [],
    encode: idnEncode,
    decode: idnDecode,
  },
];

export function findCodec(id: string): CodecDef | null {
  return CODECS.find((c) => c.id === id) ?? null;
}

export function runCodec(id: CodecId, direction: Direction, text: string, variant = ""): string {
  const codec = findCodec(id);
  if (!codec) throw new CodecError(`未知格式：${id}`);
  if (text.length > MAX_CODEC_BYTES * 4) throw new CodecError("输入超过长度限制");
  const v = checkedVariant(id, variant);
  if (BINARY_CODECS.includes(id)) {
    return direction === "encode" ? encodeBytes(id, utf8.encode(text), v) : bytesToText(decodeBytes(id, text, v));
  }
  return direction === "encode" ? codec.encode(text, v) : codec.decode(text, v);
}

/**
 * 猜一段输入最可能是哪种编码，供「解码」方向给出提示。
 * 只在特征足够明确时给答案，宁可不猜也不要猜错。
 */
export function detectCodec(text: string): CodecId | null {
  const s = text.trim();
  if (s === "") return null;
  if (/(^|[\s./])xn--[a-z0-9-]+/iu.test(s)) return "punycode";
  if (/\\u\{?[0-9a-f]{4}/iu.test(s)) return "unicode";
  if (/&(#x?[0-9a-f]+|[a-z]+);/iu.test(s)) return "html";
  if (/%[0-9a-f]{2}/iu.test(s)) {
    // 连续的 %XX 也可能是 hex 的 percent 形式，但两者解码结果相同，归到 URL。
    return "url";
  }
  const compact = s.replace(/\s+/gu, "");
  if (/^(0x|\\x)?[0-9a-f]{2}([\s:]?(0x|\\x)?[0-9a-f]{2})+$/iu.test(s) && /[\s:]|\\x|0x/iu.test(s)) return "hex";
  if (compact.length >= 4 && /^(data:[^,]*;base64,)?[A-Za-z0-9+/_-]+={0,2}$/u.test(compact)) {
    // 纯字母的短串（比如一个英文单词）也满足字母表，要求出现数字、+/ 或填充才认。
    if (/^data:/iu.test(compact) || /[0-9+/=_-]/u.test(compact) || compact.length >= 16) {
      try {
        bytesToText(base64ToBytes(compact));
        return "base64";
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Synchronous work limits; Base58 conversion is quadratic. */
export const MAX_CODEC_BYTES = 1024 * 1024;
export const MAX_BASE58_BYTES = 4096;
export const BINARY_CODECS: readonly CodecId[] = ["base64", "base32", "base58", "base85", "hex"];

function checkedVariant(id: CodecId, variant: string): string {
  const codec = findCodec(id);
  if (!codec) throw new CodecError(`未知格式：${id}`);
  const value = variant || codec.variants[0]?.value || "";
  if (value && !codec.variants.some((option) => option.value === value)) throw new CodecError(`未知 ${codec.name} 变体：${value}`);
  return value;
}

export function encodeBytes(id: CodecId, bytes: Uint8Array, variant = ""): string {
  if (bytes.length > (id === "base58" ? MAX_BASE58_BYTES : MAX_CODEC_BYTES)) throw new CodecError("输入字节超过限制");
  const v = checkedVariant(id, variant);
  switch (id) {
    case "hex": return bytesToHex(bytes, v);
    case "base32": return bytesToBase32(bytes, v as Base32Variant);
    case "base58": return bytesToBase58(bytes, v as Base58Variant);
    case "base85": return bytesToBase85(bytes, v as Base85Variant);
    case "base64": {
      const s = bytesToBase64(bytes);
      return v === "url" ? s.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "") : v === "mime" ? wrapLines(s, 76) : s;
    }
    default: throw new CodecError("此格式仅支持文本");
  }
}

export function decodeBytes(id: CodecId, text: string, variant = ""): Uint8Array {
  if (text.length > (id === "base58" ? MAX_BASE58_BYTES * 2 : MAX_CODEC_BYTES * 4)) throw new CodecError("编码输入超过限制");
  const v = checkedVariant(id, variant);
  let bytes: Uint8Array;
  switch (id) {
    case "hex": bytes = hexToBytes(text); break;
    case "base64": bytes = base64ToBytes(text); break;
    case "base32": bytes = base32ToBytes(text, v as Base32Variant); break;
    case "base58": bytes = base58ToBytes(text, v as Base58Variant); break;
    case "base85": bytes = base85ToBytes(text, v as Base85Variant); break;
    default: throw new CodecError("此格式仅支持文本");
  }
  if (bytes.length > (id === "base58" ? MAX_BASE58_BYTES : MAX_CODEC_BYTES)) throw new CodecError("解码字节超过限制");
  return bytes;
}

/** URL API preserves duplicate parameter order; only absolute URLs are accepted. */
export function inspectUrl(text: string) {
  if (text.length > MAX_CODEC_BYTES) throw new CodecError("URL 超过长度限制");
  let url: URL;
  try { url = new URL(text); } catch { throw new CodecError("请输入包含协议的绝对 URL"); }
  return { host: url.host, protocol: url.protocol, username: url.username, password: url.password, hostname: url.hostname, port: url.port, pathname: url.pathname, hash: url.hash, query: [...url.searchParams.entries()] };
}
