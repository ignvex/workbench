// 二维码识别的纯逻辑：内容分类、安全检查、去重、图像预处理与坐标换算。
//
// 这里刻意不碰 DOM、也不 import 任何其他模块：
// 测试脚本用 Node 直接加载 .ts（原生剥离类型），相对 import 会因为
// 缺 .ts 后缀而加载失败，而加上后缀又会让 tsc 报错。
//
// 安全检查是这个工具的重点：二维码的内容人眼看不见，扫出来的链接
// 往往直接被点开。所以每条结果都要先回答「它真正指向哪里」。

// ---------------------------------------------------------------------------
// BarcodeDetector 的最小类型
//
// lib.dom 里没有 Shape Detection API 的声明。只在这里局部声明用到的部分，
// 不去改全局类型，避免其他模块误以为它总是存在。
// ---------------------------------------------------------------------------

export interface DetectedPoint {
  x: number;
  y: number;
}

export interface DetectedBarcodeLike {
  rawValue: string;
  format: string;
  cornerPoints: readonly DetectedPoint[];
}

export interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<DetectedBarcodeLike[]>;
}

export interface BarcodeDetectorCtor {
  new (options?: { formats: string[] }): BarcodeDetectorLike;
  getSupportedFormats(): Promise<string[]>;
}

/** 取全局的 BarcodeDetector；不存在时返回 null 而不是抛错。 */
export function getBarcodeDetector(): BarcodeDetectorCtor | null {
  const g = globalThis as unknown as { BarcodeDetector?: BarcodeDetectorCtor };
  return typeof g.BarcodeDetector === "function" ? g.BarcodeDetector : null;
}

const FORMAT_LABELS: Record<string, string> = {
  qr_code: "QR 码",
  aztec: "Aztec",
  code_128: "Code 128",
  code_39: "Code 39",
  code_93: "Code 93",
  codabar: "Codabar",
  data_matrix: "Data Matrix",
  ean_13: "EAN-13",
  ean_8: "EAN-8",
  itf: "ITF",
  pdf417: "PDF417",
  upc_a: "UPC-A",
  upc_e: "UPC-E",
};

export function formatLabel(format: string): string {
  return FORMAT_LABELS[format] ?? format;
}

/** UTF-8 字节长度。用来核对内容是否被截断，比字符数更接近码里实际存的量。 */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

// ---------------------------------------------------------------------------
// 去重与合并
// ---------------------------------------------------------------------------

export interface MergedResult {
  rawValue: string;
  format: string;
  cornerPoints: DetectedPoint[];
  /** 在哪些处理方式下识别到。多种方式结果一致，说明可信度更高。 */
  steps: string[];
}

/**
 * 按 rawValue 去重。同一个码在不同处理下会被反复识别，
 * 保留第一次（处理最少、坐标最准）的位置，其余只记下处理方式。
 */
export function mergeResults(
  into: MergedResult[],
  found: readonly { rawValue: string; format: string; cornerPoints: readonly DetectedPoint[] }[],
  step: string,
): number {
  let added = 0;
  for (const item of found) {
    const existing = into.find((r) => r.rawValue === item.rawValue);
    if (existing) {
      if (!existing.steps.includes(step)) existing.steps.push(step);
      continue;
    }
    into.push({
      rawValue: item.rawValue,
      format: item.format,
      cornerPoints: item.cornerPoints.map((p) => ({ x: p.x, y: p.y })),
      steps: [step],
    });
    added += 1;
  }
  return added;
}

// ---------------------------------------------------------------------------
// 预处理策略与坐标换算
// ---------------------------------------------------------------------------

export type FilterKind = "none" | "otsu" | "adaptive" | "invert" | "invert-otsu";

export interface ScanStep {
  id: string;
  label: string;
  filter: FilterKind;
  rotate: 0 | 90 | 180 | 270;
}

/**
 * 依次尝试的预处理。原图直接识别不在列表里，由调用方先做。
 *
 * 顺序按「代价从小到大、对常见失败原因从最可能到最不可能」排：
 * 尺寸问题最常见（手机原图 4000px 以上会被降采样），其次是对比度，
 * 再次是深底浅码，旋转放最后——Chromium 的检测器本身大多能处理旋转。
 */
export const SCAN_STEPS: readonly ScanStep[] = [
  { id: "resize", label: "缩放到合适尺寸", filter: "none", rotate: 0 },
  { id: "otsu", label: "灰度 + Otsu 二值化", filter: "otsu", rotate: 0 },
  { id: "adaptive", label: "灰度 + 自适应二值化", filter: "adaptive", rotate: 0 },
  { id: "invert", label: "反色", filter: "invert", rotate: 0 },
  { id: "invert-otsu", label: "反色 + 二值化", filter: "invert-otsu", rotate: 0 },
  { id: "rot90", label: "旋转 90°", filter: "otsu", rotate: 90 },
  { id: "rot180", label: "旋转 180°", filter: "otsu", rotate: 180 },
  { id: "rot270", label: "旋转 270°", filter: "otsu", rotate: 270 },
];

export const MAX_EDGE = 1600;
export const MIN_EDGE = 600;

/**
 * 把图片缩放到最长边不超过 MAX_EDGE、最短边尽量不小于 MIN_EDGE。
 * 两个约束冲突（极端长条图）时以不超过 MAX_EDGE 为准，避免画布过大。
 */
export function fitSize(width: number, height: number): { width: number; height: number; scale: number } {
  if (width <= 0 || height <= 0) return { width: 0, height: 0, scale: 1 };
  const longEdge = Math.max(width, height);
  const shortEdge = Math.min(width, height);
  let scale = 1;
  if (longEdge > MAX_EDGE) scale = MAX_EDGE / longEdge;
  else if (shortEdge < MIN_EDGE) scale = Math.min(MIN_EDGE / shortEdge, MAX_EDGE / longEdge);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scale,
  };
}

/**
 * 把处理后画布上的点换算回原图坐标。
 *
 * w、h 是旋转前（缩放后）的尺寸。旋转按顺时针，与调用方绘制时一致：
 *   90°：画布宽 h、高 w，原点 (x, y) 落在 (h - y, x)
 *   180°：落在 (w - x, h - y)
 *   270°：落在 (y, w - x)
 */
export function mapPointBack(
  p: DetectedPoint,
  rotate: 0 | 90 | 180 | 270,
  w: number,
  h: number,
  scale: number,
): DetectedPoint {
  let x = p.x;
  let y = p.y;
  if (rotate === 90) {
    x = p.y;
    y = h - p.x;
  } else if (rotate === 180) {
    x = w - p.x;
    y = h - p.y;
  } else if (rotate === 270) {
    x = w - p.y;
    y = p.x;
  }
  const s = scale > 0 ? scale : 1;
  return { x: x / s, y: y / s };
}

// ---------------------------------------------------------------------------
// 二值化
//
// 都在 RGBA 字节数组上原地操作，方便直接放回 ImageData。
// ---------------------------------------------------------------------------

/** RGBA → 灰度（BT.601 亮度），返回每像素一个字节。 */
export function toGray(rgba: Uint8ClampedArray): Uint8ClampedArray {
  const n = rgba.length >> 2;
  const gray = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i += 1) {
    const r = rgba[i * 4] ?? 0;
    const g = rgba[i * 4 + 1] ?? 0;
    const b = rgba[i * 4 + 2] ?? 0;
    gray[i] = (r * 299 + g * 587 + b * 114) / 1000;
  }
  return gray;
}

/**
 * Otsu 阈值：使前景与背景的类间方差最大的灰度值。
 * 光照均匀、对比度偏低的截图用它最稳。
 * 返回值 t 的含义是「灰度 <= t 为黑」。
 */
export function otsuThreshold(gray: Uint8ClampedArray): number {
  const hist = new Array<number>(256).fill(0);
  for (const v of gray) hist[v] = (hist[v] ?? 0) + 1;
  const total = gray.length;
  if (total === 0) return 127;

  let sumAll = 0;
  for (let i = 0; i < 256; i += 1) sumAll += i * (hist[i] ?? 0);

  let sumB = 0;
  let weightB = 0;
  let best = 0;
  let bestVar = -1;
  for (let t = 0; t < 256; t += 1) {
    weightB += hist[t] ?? 0;
    if (weightB === 0) continue;
    const weightF = total - weightB;
    if (weightF === 0) break;
    sumB += t * (hist[t] ?? 0);
    const meanB = sumB / weightB;
    const meanF = (sumAll - sumB) / weightF;
    const between = weightB * weightF * (meanB - meanF) ** 2;
    if (between > bestVar) {
      bestVar = between;
      best = t;
    }
  }
  return best;
}

/** 按固定阈值二值化：<= t 为黑。 */
export function thresholdGray(gray: Uint8ClampedArray, t: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(gray.length);
  for (let i = 0; i < gray.length; i += 1) out[i] = (gray[i] ?? 0) <= t ? 0 : 255;
  return out;
}

/**
 * 原文 URL 的主机部分（未经 URL 规范化）：`//` 之后、第一个 `/?#\\` 之前，
 * 去掉最后一个 `@` 之前的 userinfo 与末尾端口。小写，便于与规范化后的 host 比较。
 */
export function rawHostPart(raw: string): string {
  const start = raw.indexOf("//");
  if (start < 0) return "";
  const rest = raw.slice(start + 2);
  const end = rest.search(/[/?#\\]/u);
  let authority = end < 0 ? rest : rest.slice(0, end);
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1);
  if (!authority.startsWith("[")) authority = authority.replace(/:\d*$/u, "");
  return authority.toLowerCase();
}

/**
 * 自适应（局部均值）二值化：每个像素与其 (2r+1)² 邻域均值比较，
 * 比均值暗 c 以上才算黑。拍照时的阴影、渐变光照下 Otsu 的全局阈值会
 * 把半边码吃掉，局部阈值不会。用积分图让每个像素 O(1)。
 */
/** 邻域标准差低于 10 个灰阶视为「平坦」，不做局部比较。 */
const LOW_CONTRAST_VARIANCE = 100;

export function adaptiveThreshold(
  gray: Uint8ClampedArray,
  width: number,
  height: number,
  radius = Math.max(4, Math.round(Math.min(width, height) / 32)),
  c = 7,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(gray.length);
  if (width <= 0 || height <= 0) return out;
  const globalT = otsuThreshold(gray);
  const stride = width + 1;
  // Float64 避免大图上整数累加溢出（1600×1600×255² 远超 2^32）。
  // 第二张积分图存平方和，用来算邻域方差。
  const integral = new Float64Array(stride * (height + 1));
  const integralSq = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let row = 0;
    let rowSq = 0;
    for (let x = 0; x < width; x += 1) {
      const g = gray[y * width + x] ?? 0;
      row += g;
      rowSq += g * g;
      integral[(y + 1) * stride + (x + 1)] = (integral[y * stride + (x + 1)] ?? 0) + row;
      integralSq[(y + 1) * stride + (x + 1)] = (integralSq[y * stride + (x + 1)] ?? 0) + rowSq;
    }
  }
  const boxSum = (table: Float64Array, x0: number, y0: number, x1: number, y1: number): number =>
    (table[(y1 + 1) * stride + (x1 + 1)] ?? 0) -
    (table[y0 * stride + (x1 + 1)] ?? 0) -
    (table[(y1 + 1) * stride + x0] ?? 0) +
    (table[y0 * stride + x0] ?? 0);
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      const count = (y1 - y0 + 1) * (x1 - x0 + 1);
      const mean = boxSum(integral, x0, y0, x1, y1) / count;
      const variance = boxSum(integralSq, x0, y0, x1, y1) / count - mean * mean;
      const v = gray[y * width + x] ?? 0;
      // 邻域几乎没有起伏（落在大块实心区域里，如大尺寸码的定位图案中心）时，
      // 「比均值暗 c」对深色区永远不成立，会被掏成白色。这时退回全局阈值。
      out[y * width + x] =
        variance < LOW_CONTRAST_VARIANCE ? (v <= globalT ? 0 : 255) : v < mean - c ? 0 : 255;
    }
  }
  return out;
}

/** 灰度取反。 */
export function invertGray(gray: Uint8ClampedArray): Uint8ClampedArray {
  const out = new Uint8ClampedArray(gray.length);
  for (let i = 0; i < gray.length; i += 1) out[i] = 255 - (gray[i] ?? 0);
  return out;
}

/** 把单通道写回 RGBA（原地），alpha 置为不透明——透明背景的 PNG 码否则会变黑底。 */
export function writeGray(rgba: Uint8ClampedArray, gray: Uint8ClampedArray): Uint8ClampedArray {
  for (let i = 0; i < gray.length; i += 1) {
    const v = gray[i] ?? 0;
    rgba[i * 4] = v;
    rgba[i * 4 + 1] = v;
    rgba[i * 4 + 2] = v;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

/** 按策略处理 RGBA 像素（原地）。 */
export function applyFilter(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  filter: FilterKind,
): Uint8ClampedArray {
  if (filter === "none") return rgba;
  const gray = toGray(rgba);
  let out: Uint8ClampedArray;
  if (filter === "otsu") out = thresholdGray(gray, otsuThreshold(gray));
  else if (filter === "adaptive") out = adaptiveThreshold(gray, width, height);
  else if (filter === "invert") out = invertGray(gray);
  else {
    const inv = invertGray(gray);
    out = thresholdGray(inv, otsuThreshold(inv));
  }
  return writeGray(rgba, out);
}

// ---------------------------------------------------------------------------
// 风险与字段
// ---------------------------------------------------------------------------

export type RiskLevel = "danger" | "warning" | "info";

export interface Risk {
  level: RiskLevel;
  /** 稳定的机器可读标识，测试与样式都靠它。 */
  code: string;
  message: string;
}

export interface Field {
  label: string;
  value: string;
  /** 密码、2FA 密钥：默认遮挡，用户点击才显示。 */
  secret?: boolean;
}

// ---------------------------------------------------------------------------
// 不可见字符
// ---------------------------------------------------------------------------

const BIDI_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/u;
const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/u;
// eslint 风格之外的考虑：\t \n \r 是正常排版字符，不算异常。
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

/** 对任何内容都适用的检查：隐藏字符会让看到的与实际不同。 */
export function textRisks(raw: string): Risk[] {
  const risks: Risk[] = [];
  if (BIDI_RE.test(raw)) {
    risks.push({
      level: "danger",
      code: "bidi",
      message: "含双向文本控制字符，显示出来的顺序可能与实际内容不同（常用于伪装文件名或链接）",
    });
  }
  if (ZERO_WIDTH_RE.test(raw)) {
    risks.push({ level: "warning", code: "zero-width", message: "含零宽或不可见字符，看起来相同的文本实际并不相同" });
  }
  if (CONTROL_RE.test(raw)) {
    risks.push({ level: "warning", code: "control", message: "含控制字符" });
  }
  if (raw.includes("\uFFFD")) {
    risks.push({
      level: "warning",
      code: "encoding",
      message: "含替换字符 �：码内文字可能不是 UTF-8（例如 GBK），浏览器解码后出现乱码，原文可能已丢失",
    });
  }
  return risks;
}

/** 把不可见字符替换成 ⟨U+XXXX⟩，用于核对原文。 */
export function revealInvisible(raw: string): string {
  let out = "";
  for (const ch of raw) {
    if (BIDI_RE.test(ch) || ZERO_WIDTH_RE.test(ch) || CONTROL_RE.test(ch)) {
      out += `⟨U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟩`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function hasInvisible(raw: string): boolean {
  return BIDI_RE.test(raw) || ZERO_WIDTH_RE.test(raw) || CONTROL_RE.test(raw);
}

// ---------------------------------------------------------------------------
// Punycode（RFC 3492）解码
//
// 浏览器的 URL 会把 Unicode 域名转成 xn-- 形式，我们需要反过来
// 拿到用户「看到的」字符，才能判断是否混用了外观相近的字母。
// ---------------------------------------------------------------------------

const PC_BASE = 36;
const PC_TMIN = 1;
const PC_TMAX = 26;

function pcAdapt(delta: number, numPoints: number, first: boolean): number {
  let d = first ? Math.floor(delta / 700) : delta >> 1;
  d += Math.floor(d / numPoints);
  let k = 0;
  while (d > ((PC_BASE - PC_TMIN) * PC_TMAX) >> 1) {
    d = Math.floor(d / (PC_BASE - PC_TMIN));
    k += PC_BASE;
  }
  return k + Math.floor(((PC_BASE - PC_TMIN + 1) * d) / (d + 38));
}

function pcDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 22;
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return code - 97;
  return PC_BASE;
}

/** 解码不带 xn-- 前缀的 punycode 串。非法输入抛错。 */
export function punycodeDecode(input: string): string {
  const output: number[] = [];
  const basicEnd = Math.max(0, input.lastIndexOf("-"));
  for (let j = 0; j < basicEnd; j += 1) {
    const c = input.charCodeAt(j);
    if (c >= 0x80) throw new Error("punycode 基本码点非法");
    output.push(c);
  }
  let n = 128;
  let bias = 72;
  let i = 0;
  for (let index = basicEnd > 0 ? basicEnd + 1 : 0; index < input.length; ) {
    const oldi = i;
    let w = 1;
    for (let k = PC_BASE; ; k += PC_BASE) {
      if (index >= input.length) throw new Error("punycode 截断");
      const digit = pcDigit(input.charCodeAt(index));
      index += 1;
      if (digit >= PC_BASE) throw new Error("punycode 字符非法");
      i += digit * w;
      const t = k <= bias ? PC_TMIN : k >= bias + PC_TMAX ? PC_TMAX : k - bias;
      if (digit < t) break;
      w *= PC_BASE - t;
      if (w > 0x7fffffff) throw new Error("punycode 溢出");
    }
    const len = output.length + 1;
    bias = pcAdapt(i - oldi, len, oldi === 0);
    n += Math.floor(i / len);
    i %= len;
    if (n > 0x10ffff) throw new Error("punycode 码点越界");
    output.splice(i, 0, n);
    i += 1;
  }
  return String.fromCodePoint(...output);
}

/** 把 ASCII 主机名中的 xn-- 标签还原成 Unicode；解码失败的标签原样保留。 */
export function hostToUnicode(host: string): string {
  return host
    .split(".")
    .map((label) => {
      if (!label.toLowerCase().startsWith("xn--")) return label;
      try {
        return punycodeDecode(label.slice(4));
      } catch {
        return label;
      }
    })
    .join(".");
}

// 这四种字母表里有大量外形与拉丁字母几乎一样的字符，混用即可伪造域名。
const CONFUSABLE_SCRIPTS: ReadonlyArray<readonly [string, RegExp]> = [
  ["拉丁", /\p{Script=Latin}/u],
  ["西里尔", /\p{Script=Cyrillic}/u],
  ["希腊", /\p{Script=Greek}/u],
  ["亚美尼亚", /\p{Script=Armenian}/u],
];

/** 一个标签里用到的「易混淆字母表」。 */
export function labelScripts(label: string): string[] {
  const found = new Set<string>();
  for (const ch of label) {
    for (const [name, re] of CONFUSABLE_SCRIPTS) {
      if (re.test(ch)) found.add(name);
    }
  }
  return [...found];
}

// 与拉丁字母外形几乎相同的西里尔 / 希腊字符。整段只由它们组成的
// 标签（例如西里尔字母拼出的「аррӏе」）不算混用，但同样是仿冒。
const LATIN_LOOKALIKE = new Set([..."аеорсухіјѕԁһӏԛԝѡѵеꙇаɑοαρτυνκχιϳβεοѕ"]);

function isWholeScriptLookalike(label: string): boolean {
  let nonAscii = 0;
  for (const ch of label) {
    if (ch.charCodeAt(0) < 0x80) {
      if (/[a-z]/i.test(ch)) return false;
      continue;
    }
    nonAscii += 1;
    if (!LATIN_LOOKALIKE.has(ch.toLowerCase())) return false;
  }
  return nonAscii > 0;
}

// ---------------------------------------------------------------------------
// 主机名
// ---------------------------------------------------------------------------

/** URL 规范化后的 IPv4（URL 会把 0x7f.1、2130706433 之类统一成点分十进制）。 */
function parseIPv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
  if (parts.some((p) => p > 255)) return null;
  return [parts[0], parts[1], parts[2], parts[3]];
}

function isPrivateIPv4([a, b]: readonly [number, number, number, number]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function isPrivateIPv6(bracketed: string): boolean {
  const ip = bracketed.replace(/^\[|\]$/g, "").toLowerCase();
  if (ip === "::1" || ip === "::") return true;
  // IPv4 映射地址：URL 会写成 ::ffff:7f00:1 这种十六进制形式。
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mapped) {
    const hi = parseInt(mapped[1] ?? "0", 16);
    const lo = parseInt(mapped[2] ?? "0", 16);
    return isPrivateIPv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  }
  const first = parseInt(ip.split(":")[0] || "0", 16);
  // fc00::/7 唯一本地地址，fe80::/10 链路本地。
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

const INTERNAL_SUFFIXES = [".local", ".localhost", ".lan", ".internal", ".intranet", ".corp", ".home", ".home.arpa"];

/** 主机名是否指向本机或内网。 */
export function isInternalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[")) return isPrivateIPv6(h);
  const v4 = parseIPv4(h);
  if (v4) return isPrivateIPv4(v4);
  if (h === "localhost") return true;
  if (INTERNAL_SUFFIXES.some((s) => h.endsWith(s))) return true;
  // 单标签主机名（http://router/）只能在内网 DNS 或 hosts 里解析。
  return !h.includes(".");
}

export function isIpHost(host: string): boolean {
  return host.startsWith("[") || parseIPv4(host) !== null;
}

// 常见的二级公共后缀。不引入完整的 Public Suffix List（几百 KB），
// 只覆盖最常见的，结果标注为「近似」。
const SECOND_LEVEL = new Set(["com", "net", "org", "gov", "edu", "co", "ac", "or", "ne", "go"]);

/** 近似的主域名（可注册域）：用户该核对的就是这一段。 */
export function registrableDomain(host: string): string {
  if (isIpHost(host)) return host;
  const labels = host.replace(/\.$/, "").split(".");
  if (labels.length <= 2) return labels.join(".");
  const tld = labels[labels.length - 1] ?? "";
  const sld = labels[labels.length - 2] ?? "";
  const take = tld.length === 2 && SECOND_LEVEL.has(sld) ? 3 : 2;
  return labels.slice(-take).join(".");
}

// ---------------------------------------------------------------------------
// URL 分析
// ---------------------------------------------------------------------------

/** 永远不提供「打开」按钮的 scheme：可以执行脚本、读本地文件或伪装内容。 */
const DANGEROUS_SCHEMES = new Set([
  "javascript",
  "vbscript",
  "data",
  "file",
  "blob",
  "filesystem",
  "about",
  "chrome",
  "chrome-extension",
  "edge",
  "view-source",
  "intent",
  "ms-msdt",
  "search-ms",
]);

export interface UrlAnalysis {
  /** 小写、不含冒号。 */
  scheme: string;
  /** 浏览器解析后的完整地址。 */
  href: string;
  /** 浏览器真正会连接的主机（ASCII 形式）；非层级 URL 为空串。 */
  host: string;
  /** host 的 Unicode 形式（含 xn-- 时与 host 不同）。 */
  hostUnicode: string;
  /** 近似主域名，用于醒目展示。 */
  registrable: string;
  port: string;
  /** 只有 http/https 才为 true。 */
  openable: boolean;
  risks: Risk[];
}

export const MAX_SANE_URL_LENGTH = 2000;

// URL 解析时浏览器会删除的字符：前后的 C0 控制符与空格、中间的 Tab 和换行。
// 「java\tscript:」在浏览器眼里就是 javascript:，判断 scheme 前必须照做。
// eslint-disable-next-line no-control-regex
const URL_STRIP_RE = /^[\u0000-\u0020]+|[\u0000-\u0020]+$|[\t\n\r]/g;

/** 粗取 scheme（按浏览器的清洗规则），不是合法 scheme 返回空串。 */
export function schemeOf(raw: string): string {
  const cleaned = raw.replace(URL_STRIP_RE, "");
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned);
  return m ? (m[1] ?? "").toLowerCase() : "";
}

export function analyzeUrl(raw: string): UrlAnalysis | null {
  const cleaned = raw.replace(URL_STRIP_RE, "");
  const scheme = schemeOf(raw);
  if (scheme === "") return null;

  let url: URL | null = null;
  try {
    url = new URL(cleaned);
  } catch {
    url = null;
  }

  const risks: Risk[] = [];

  if (DANGEROUS_SCHEMES.has(scheme)) {
    risks.push({
      level: "danger",
      code: "dangerous-scheme",
      message: `${scheme}: 链接可以执行脚本、读取本地文件或伪装页面内容，已禁止打开`,
    });
    return {
      scheme,
      href: url?.href ?? cleaned,
      host: url?.hostname ?? "",
      hostUnicode: url ? hostToUnicode(url.hostname) : "",
      registrable: "",
      port: url?.port ?? "",
      openable: false,
      risks,
    };
  }

  if (!url) return null;

  const isWeb = scheme === "http" || scheme === "https";
  const host = url.hostname;
  const hostUnicode = hostToUnicode(host);

  if (!isWeb) {
    risks.push({
      level: "info",
      code: "app-scheme",
      message: `${scheme}: 不是网页链接，通常会唤起某个应用；本工具不提供打开`,
    });
  }

  if (scheme === "http") {
    risks.push({ level: "warning", code: "insecure", message: "使用 http 明文传输，内容可能被篡改，不要在其中输入密码" });
  }

  if (url.username !== "" || url.password !== "") {
    risks.push({
      level: "danger",
      code: "userinfo",
      message: `@ 前面的「${decodeSafe(url.username)}${url.password ? ":***" : ""}」只是用户名，真正访问的是 ${hostUnicode || host}`,
    });
  }

  if (isWeb && host !== "") {
    if (isIpHost(host)) {
      risks.push({ level: "warning", code: "ip-host", message: "主机是 IP 地址而不是域名，无法从地址判断归属" });
      const v4 = parseIPv4(host);
      // URL 会把 0x7f.1、017700000001、2130706433 统一写成点分十进制；
      // 原文里找不到这个点分形式，说明作者故意用了不常见的写法。
      // 只在原文的 authority 段里找：否则把点分 IP 藏在 path 里就能绕过。
      if (v4 && rawHostPart(cleaned) !== host) {
        risks.push({
          level: "danger",
          code: "ip-obfuscated",
          message: `IP 用非常规写法（十六进制、八进制或整数）书写，实际是 ${host}`,
        });
      }
    }
    if (isInternalHost(host)) {
      risks.push({
        level: "warning",
        code: "internal-host",
        message: "指向本机或内网地址：打开它可能会访问你的路由器、NAS 等内网设备",
      });
    }

    const labels = host.split(".");
    if (labels.some((l) => l.startsWith("xn--"))) {
      risks.push({
        level: "warning",
        code: "punycode",
        message: `含国际化域名（${host}），显示为「${hostUnicode}」，请确认不是仿冒`,
      });
      for (const label of hostUnicode.split(".")) {
        const scripts = labelScripts(label);
        if (scripts.length > 1) {
          risks.push({
            level: "danger",
            code: "mixed-script",
            message: `域名「${label}」混用了${scripts.join("、")}字母，这是仿冒域名的典型手法`,
          });
        } else if (isWholeScriptLookalike(label)) {
          risks.push({
            level: "danger",
            code: "lookalike",
            message: `域名「${label}」全部由外形像拉丁字母的${scripts.join("")}字符组成，很可能在仿冒英文域名`,
          });
        }
      }
    }

    if (labels.length > 6) {
      risks.push({
        level: "info",
        code: "deep-subdomain",
        message: `子域名层级很深，真正的主域名是最后几段：${registrableDomain(hostUnicode)}`,
      });
    }
    if (host.length > 80) {
      risks.push({ level: "warning", code: "long-host", message: `主机名异常长（${host.length} 个字符）` });
    }
  }

  if (cleaned.length > MAX_SANE_URL_LENGTH) {
    risks.push({ level: "warning", code: "long-url", message: `链接异常长（${cleaned.length} 个字符），可能夹带大量数据` });
  }
  if (isWeb && cleaned.includes("\\")) {
    risks.push({
      level: "warning",
      code: "backslash",
      message: "含反斜杠，浏览器会把它当作 /，实际地址可能与看到的不同",
    });
  }
  if (url.port !== "") {
    risks.push({ level: "info", code: "port", message: `使用非默认端口 ${url.port}` });
  }

  return {
    scheme,
    href: url.href,
    host,
    hostUnicode,
    registrable: isWeb && host !== "" ? registrableDomain(hostUnicode) : "",
    port: url.port,
    openable: isWeb && host !== "",
    risks,
  };
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ---------------------------------------------------------------------------
// WIFI: / MECARD: 这类「KEY:value;」格式
//
// 转义规则（ZXing 事实标准）：\ 后面的字符按字面量取，所以 \; \: \, \\ \" 都合法。
// ---------------------------------------------------------------------------

/** 解析 `K:v;K2:v2;;` 形式，返回键（大写）到值的映射；同名键保留第一个，多值用列表。 */
export function parseKeyValues(body: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  let key = "";
  let value = "";
  let inValue = false;
  const flush = (): void => {
    if (key !== "") {
      const k = key.trim().toUpperCase();
      const list = map.get(k) ?? [];
      list.push(value);
      map.set(k, list);
    }
    key = "";
    value = "";
    inValue = false;
  };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i] ?? "";
    if (ch === "\\" && i + 1 < body.length) {
      i += 1;
      const next = body[i] ?? "";
      if (inValue) value += next;
      else key += next;
      continue;
    }
    if (!inValue) {
      if (ch === ":") inValue = true;
      else if (ch === ";") flush();
      else key += ch;
      continue;
    }
    if (ch === ";") flush();
    else value += ch;
  }
  if (inValue || key !== "") flush();
  return map;
}

export interface WifiConfig {
  ssid: string;
  /** WPA / WEP / nopass / SAE 等，原样大写。 */
  security: string;
  password: string;
  hidden: boolean;
}

export function parseWifi(raw: string): WifiConfig | null {
  if (!/^WIFI:/i.test(raw)) return null;
  const map = parseKeyValues(raw.slice(5));
  const first = (k: string): string => map.get(k)?.[0] ?? "";
  // 有些生成器给 SSID 加了引号，按标准引号不属于名称。
  const unquote = (s: string): string => (s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);
  const security = first("T").toUpperCase();
  return {
    ssid: unquote(first("S")),
    security: security === "" ? "NOPASS" : security,
    password: unquote(first("P")),
    hidden: first("H").toLowerCase() === "true",
  };
}

// ---------------------------------------------------------------------------
// 内容分类
// ---------------------------------------------------------------------------

export type ContentKind =
  | "url"
  | "wifi"
  | "email"
  | "tel"
  | "sms"
  | "otpauth"
  | "contact"
  | "geo"
  | "app-link"
  | "text";

export interface ClassifiedContent {
  kind: ContentKind;
  /** 中文类型名。 */
  label: string;
  fields: Field[];
  risks: Risk[];
  /** 只有 url / app-link / 危险 scheme 才有。 */
  url?: UrlAnalysis;
}

const SECURITY_LABELS: Record<string, string> = {
  WPA: "WPA/WPA2",
  WPA2: "WPA2",
  WPA3: "WPA3",
  SAE: "WPA3 (SAE)",
  WEP: "WEP",
  NOPASS: "无密码",
};

function classifyWifi(raw: string): ClassifiedContent | null {
  const wifi = parseWifi(raw);
  if (!wifi) return null;
  const risks: Risk[] = [];
  if (wifi.security === "WEP") {
    risks.push({ level: "warning", code: "wep", message: "WEP 加密早已被破解，等同于没有密码" });
  }
  if (wifi.security === "NOPASS" || wifi.password === "") {
    risks.push({ level: "info", code: "open-wifi", message: "开放网络（无密码），流量可能被同一网络里的人看到" });
  }
  const fields: Field[] = [
    { label: "网络名称 (SSID)", value: wifi.ssid },
    { label: "加密方式", value: SECURITY_LABELS[wifi.security] ?? wifi.security },
  ];
  if (wifi.password !== "") fields.push({ label: "密码", value: wifi.password, secret: true });
  if (wifi.hidden) fields.push({ label: "隐藏网络", value: "是" });
  return { kind: "wifi", label: "Wi-Fi 配置", fields, risks };
}

function queryParam(query: string, name: string): string {
  try {
    return new URLSearchParams(query).get(name) ?? "";
  } catch {
    return "";
  }
}

function classifyMailto(raw: string): ClassifiedContent {
  const body = raw.replace(/^mailto:/i, "");
  const q = body.indexOf("?");
  const to = decodeSafe(q >= 0 ? body.slice(0, q) : body);
  const query = q >= 0 ? body.slice(q + 1) : "";
  const fields: Field[] = [{ label: "收件人", value: to }];
  for (const [key, label] of [
    ["cc", "抄送"],
    ["bcc", "密送"],
    ["subject", "主题"],
    ["body", "正文"],
  ] as const) {
    const v = queryParam(query, key);
    if (v !== "") fields.push({ label, value: v });
  }
  const risks: Risk[] = [];
  if (queryParam(query, "bcc") !== "") {
    risks.push({ level: "warning", code: "bcc", message: "邮件含密送地址，发送时会悄悄抄送给第三方" });
  }
  return { kind: "email", label: "电子邮件", fields, risks };
}

function classifyMatmsg(raw: string): ClassifiedContent {
  const map = parseKeyValues(raw.slice(7));
  const fields: Field[] = [{ label: "收件人", value: map.get("TO")?.[0] ?? "" }];
  const sub = map.get("SUB")?.[0];
  const body = map.get("BODY")?.[0];
  if (sub) fields.push({ label: "主题", value: sub });
  if (body) fields.push({ label: "正文", value: body });
  return { kind: "email", label: "电子邮件", fields, risks: [] };
}

const PREMIUM_PREFIX_RE = /^\+?(?:00)?(?:1900|900|1-900|0900)/;

function telRisks(number: string): Risk[] {
  const compact = number.replace(/[\s().-]/g, "");
  const risks: Risk[] = [];
  if (PREMIUM_PREFIX_RE.test(compact)) {
    risks.push({ level: "warning", code: "premium", message: "号码疑似付费热线，拨打或发送可能产生高额费用" });
  }
  if (/[*#]/.test(compact)) {
    risks.push({ level: "warning", code: "ussd", message: "号码含 * 或 #，可能是运营商指令（USSD），会直接修改手机设置" });
  }
  return risks;
}

function classifyTel(raw: string): ClassifiedContent {
  const number = decodeSafe(raw.replace(/^tel:/i, ""));
  return { kind: "tel", label: "电话号码", fields: [{ label: "号码", value: number }], risks: telRisks(number) };
}

function classifySms(raw: string): ClassifiedContent {
  let number: string;
  let message = "";
  if (/^smsto:/i.test(raw)) {
    // SMSTO:号码:内容
    const rest = raw.slice(6);
    const i = rest.indexOf(":");
    number = i >= 0 ? rest.slice(0, i) : rest;
    message = i >= 0 ? rest.slice(i + 1) : "";
  } else {
    const rest = raw.replace(/^sms:/i, "");
    const q = rest.indexOf("?");
    number = decodeSafe(q >= 0 ? rest.slice(0, q) : rest);
    message = q >= 0 ? queryParam(rest.slice(q + 1), "body") : "";
  }
  const fields: Field[] = [{ label: "号码", value: number }];
  if (message !== "") fields.push({ label: "短信内容", value: message });
  return { kind: "sms", label: "短信", fields, risks: telRisks(number) };
}

function classifyOtpauth(raw: string): ClassifiedContent {
  const risks: Risk[] = [
    {
      level: "danger",
      code: "otp-secret",
      message: "这是两步验证（2FA）密钥：任何拿到它的人都能生成你的动态验证码。不要截图外传，只在可信的验证器 App 里导入",
    },
  ];
  const fields: Field[] = [];
  try {
    const url = new URL(raw.trim());
    const type = url.hostname.toUpperCase();
    const label = decodeSafe(url.pathname.replace(/^\//, ""));
    const colon = label.indexOf(":");
    const labelIssuer = colon >= 0 ? label.slice(0, colon) : "";
    const account = colon >= 0 ? label.slice(colon + 1).trim() : label;
    const p = url.searchParams;
    const issuer = p.get("issuer") ?? labelIssuer;
    fields.push({ label: "类型", value: type === "HOTP" ? "HOTP（计数器）" : type === "TOTP" ? "TOTP（基于时间）" : type });
    if (issuer !== "") fields.push({ label: "服务方", value: issuer });
    if (account !== "") fields.push({ label: "账号", value: account });
    const secret = p.get("secret") ?? "";
    if (secret !== "") fields.push({ label: "密钥", value: secret, secret: true });
    else risks.push({ level: "warning", code: "otp-no-secret", message: "缺少 secret 参数，验证器无法导入" });
    fields.push({ label: "算法", value: p.get("algorithm") ?? "SHA1（默认）" });
    fields.push({ label: "位数", value: p.get("digits") ?? "6（默认）" });
    if (type === "TOTP") fields.push({ label: "周期", value: `${p.get("period") ?? "30"} 秒` });
    if (labelIssuer !== "" && p.get("issuer") !== null && labelIssuer !== p.get("issuer")) {
      risks.push({
        level: "warning",
        code: "otp-issuer-mismatch",
        message: `标签里的服务方「${labelIssuer}」与 issuer 参数「${p.get("issuer") ?? ""}」不一致`,
      });
    }
  } catch {
    risks.push({ level: "warning", code: "otp-malformed", message: "otpauth 链接格式不正确" });
  }
  return { kind: "otpauth", label: "两步验证密钥", fields, risks };
}

// vCard 字段名到中文标签。值里的 \n \, \; 是 vCard 自己的转义。
const VCARD_FIELDS: Record<string, string> = {
  FN: "姓名",
  N: "姓名（结构化）",
  ORG: "单位",
  TITLE: "职位",
  TEL: "电话",
  EMAIL: "邮箱",
  URL: "网址",
  ADR: "地址",
  NOTE: "备注",
};

function unescapeVcard(v: string): string {
  return v.replace(/\\([nN,;\\])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

function classifyVcard(raw: string): ClassifiedContent {
  // 先展开折行：以空格或 Tab 开头的行接到上一行。
  const lines = raw.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const fields: Field[] = [];
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = (line.slice(0, colon).split(";")[0] ?? "").toUpperCase().replace(/^ITEM\d+\./, "");
    const label = VCARD_FIELDS[name];
    if (!label) continue;
    const value = unescapeVcard(line.slice(colon + 1)).replace(/;+/g, " ").trim();
    if (value !== "") fields.push({ label, value });
  }
  return { kind: "contact", label: "联系人 (vCard)", fields, risks: [] };
}

const MECARD_FIELDS: Record<string, string> = {
  N: "姓名",
  SOUND: "读音",
  TEL: "电话",
  EMAIL: "邮箱",
  URL: "网址",
  ADR: "地址",
  NOTE: "备注",
  BDAY: "生日",
  ORG: "单位",
};

function classifyMecard(raw: string): ClassifiedContent {
  const map = parseKeyValues(raw.slice(7));
  const fields: Field[] = [];
  for (const [key, values] of map) {
    const label = MECARD_FIELDS[key];
    if (!label) continue;
    for (const value of values) if (value !== "") fields.push({ label, value });
  }
  return { kind: "contact", label: "联系人 (MECARD)", fields, risks: [] };
}

function classifyGeo(raw: string): ClassifiedContent {
  const body = raw.replace(/^geo:/i, "");
  const coords = (body.split("?")[0] ?? "").split(";")[0] ?? "";
  const [lat = "", lng = ""] = coords.split(",");
  return {
    kind: "geo",
    label: "地理位置",
    fields: [
      { label: "纬度", value: lat },
      { label: "经度", value: lng },
    ],
    risks: [],
  };
}

/** 对识别出的原文做分类与安全检查。纯函数，不依赖浏览器环境。 */
export function classifyContent(raw: string): ClassifiedContent {
  const base = textRisks(raw);
  const result = classifyInner(raw);
  // 隐藏字符的风险放在最前面：它影响用户对后面所有字段的判断。
  result.risks = [...base, ...result.risks];
  return result;
}

function classifyInner(raw: string): ClassifiedContent {
  const trimmed = raw.trim();
  const scheme = schemeOf(trimmed);

  if (scheme === "wifi") {
    const wifi = classifyWifi(trimmed);
    if (wifi) return wifi;
  }
  if (scheme === "mailto") return classifyMailto(trimmed);
  if (scheme === "matmsg") return classifyMatmsg(trimmed);
  if (scheme === "tel") return classifyTel(trimmed);
  if (scheme === "sms" || scheme === "smsto") return classifySms(trimmed);
  if (scheme === "otpauth" || scheme === "otpauth-migration") return classifyOtpauth(trimmed);
  if (scheme === "mecard") return classifyMecard(trimmed);
  if (scheme === "geo") return classifyGeo(trimmed);
  if (/^BEGIN:VCARD/i.test(trimmed)) return classifyVcard(trimmed);

  if (scheme === "http" || scheme === "https" || DANGEROUS_SCHEMES.has(scheme)) {
    const url = analyzeUrl(raw);
    if (url) {
      const fields: Field[] = [];
      if (url.host !== "") fields.push({ label: "真实主机", value: url.hostUnicode });
      if (url.hostUnicode !== url.host) fields.push({ label: "ASCII 主机名", value: url.host });
      fields.push({ label: "解析后的地址", value: url.href });
      return { kind: "url", label: url.openable ? "网页链接" : "危险链接", fields, risks: url.risks, url };
    }
  }

  // 其他带 // 的 scheme（weixin://、alipays:// 等）是 App 跳转链接。
  // 不带 // 的「备注: 内容」这类文本也能被 URL 解析，不能一律当链接。
  if (scheme !== "" && /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const url = analyzeUrl(raw);
    if (url) {
      return {
        kind: "app-link",
        label: "应用跳转链接",
        fields: [{ label: "scheme", value: url.scheme }],
        risks: url.risks,
        url,
      };
    }
  }

  const risks: Risk[] = [];
  // 「www.example.com」不带 scheme 时扫码 App 常会自动补 http://，提醒一下。
  if (/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/:?#]\S*)?$/i.test(trimmed) && !/\s/.test(trimmed)) {
    risks.push({ level: "info", code: "bare-domain", message: "看起来像不带 http(s):// 的网址，本工具不把它当作链接打开" });
  }
  return { kind: "text", label: "纯文本", fields: [], risks };
}

/** 风险里最严重的级别；没有风险返回 null。 */
export function worstLevel(risks: readonly Risk[]): RiskLevel | null {
  if (risks.some((r) => r.level === "danger")) return "danger";
  if (risks.some((r) => r.level === "warning")) return "warning";
  if (risks.some((r) => r.level === "info")) return "info";
  return null;
}
