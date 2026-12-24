// JWT 解析与验签的纯逻辑，不碰 DOM。
//
// 单独成模块是为了能在 Node 里直接跑测试（scripts/test-jwt.mjs）；
// 也因此这里不 import 任何文件——Node 原生剥离类型时，相对 import 必须
// 写 .ts 后缀，而那样写 tsc 会报错，干脆不依赖别的模块。
//
// 时间一律用 Unix 秒（JWT 的 NumericDate 本来就是秒），
// 只有 UI 构造 Date 时才 ×1000。

// ---------------------------------------------------------------------------
// 解码
// ---------------------------------------------------------------------------

export type Segment = "token" | "header" | "payload" | "signature";

const SEGMENT_NAMES: Record<Segment, string> = {
  token: "Token",
  header: "Header（第 1 段）",
  payload: "Payload（第 2 段）",
  signature: "Signature（第 3 段）",
};

/** 带段位置的解码错误：UI 要告诉用户「哪一段、什么问题」，而不是笼统的「解析失败」。 */
export class JwtDecodeError extends Error {
  readonly segment: Segment;
  constructor(segment: Segment, detail: string) {
    super(`${SEGMENT_NAMES[segment]}：${detail}`);
    this.name = "JwtDecodeError";
    this.segment = segment;
  }
}

export interface DecodedJws {
  kind: "jws";
  /** 规范化后的原始三段，UI 用来分色显示。 */
  parts: readonly [string, string, string];
  header: Record<string, unknown>;
  payload: unknown;
  headerJson: string;
  payloadJson: string;
  signature: Uint8Array<ArrayBuffer>;
  /** 验签的输入是 ASCII 的「header.payload」，不是解码后的 JSON。 */
  signingInput: string;
  alg: string;
}

export interface DecodedJwe {
  kind: "jwe";
  parts: readonly string[];
  header: Record<string, unknown> | null;
  headerJson: string;
}

export type Decoded = DecodedJws | DecodedJwe;

/** 去掉 `Bearer ` 前缀和所有空白——从请求头或日志里复制来的 token 常带这些。 */
export function normalizeToken(raw: string): string {
  return raw.trim().replace(/^bearer\s+/i, "").replace(/\s+/g, "");
}

const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;

/**
 * 严格的 base64url 解码。
 *
 * JWS 规定不带填充，但实际有些实现会留着 `=`，这里容忍末尾填充；
 * 出现 `+` `/` 说明是标准 base64，也明确报错，免得用户以为是 token 被截断。
 */
export function base64UrlDecode(input: string): Uint8Array<ArrayBuffer> {
  const s = input.replace(/=+$/, "");
  if (/[+/]/.test(s)) throw new Error("含有 + 或 /，这是标准 Base64 而不是 base64url");
  if (!BASE64URL_RE.test(s)) throw new Error("含有 base64url 以外的字符");
  if (s.length % 4 === 1) throw new Error("长度不合法（可能被截断）");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** 标准 Base64 或 base64url 都接受：用户粘贴的 HMAC 密钥两种都常见。 */
export function base64AnyDecode(input: string): Uint8Array<ArrayBuffer> {
  const s = input.replace(/\s+/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  return base64UrlDecode(s);
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeJsonSegment(segment: "header" | "payload", text: string): unknown {
  if (text === "") throw new JwtDecodeError(segment, "为空");
  let bytes: Uint8Array;
  try {
    bytes = base64UrlDecode(text);
  } catch (e) {
    throw new JwtDecodeError(segment, `不是合法的 base64url（${e instanceof Error ? e.message : String(e)}）`);
  }
  let str: string;
  try {
    // fatal：非法 UTF-8 要报错，不能悄悄变成替换字符。
    str = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new JwtDecodeError(segment, "解码后不是合法的 UTF-8 文本");
  }
  try {
    return JSON.parse(str) as unknown;
  } catch (e) {
    throw new JwtDecodeError(segment, `解码后不是合法的 JSON（${e instanceof Error ? e.message : String(e)}）`);
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 解码 token。失败时抛 JwtDecodeError，message 已包含段位置。 */
export function decodeJwt(raw: string): Decoded {
  const token = normalizeToken(raw);
  if (token === "") throw new JwtDecodeError("token", "为空");
  const parts = token.split(".");

  if (parts.length === 5) {
    // JWE：header 是明文，其余四段（加密密钥、IV、密文、认证标签）没有私钥解不开。
    let header: Record<string, unknown> | null = null;
    try {
      const h = decodeJsonSegment("header", parts[0] ?? "");
      header = isObject(h) ? h : null;
    } catch {
      header = null;
    }
    return { kind: "jwe", parts, header, headerJson: header ? JSON.stringify(header, null, 2) : "" };
  }

  if (parts.length !== 3) {
    throw new JwtDecodeError(
      "token",
      `应为 3 段（JWS）或 5 段（JWE），实际是 ${parts.length} 段${parts.length < 3 ? "，可能复制不完整" : ""}`,
    );
  }
  const [h = "", p = "", s = ""] = parts;

  const header = decodeJsonSegment("header", h);
  if (!isObject(header)) throw new JwtDecodeError("header", "必须是 JSON 对象");
  const payload = decodeJsonSegment("payload", p);

  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = base64UrlDecode(s);
  } catch (e) {
    throw new JwtDecodeError("signature", `不是合法的 base64url（${e instanceof Error ? e.message : String(e)}）`);
  }

  return {
    kind: "jws",
    parts: [h, p, s],
    header,
    payload,
    headerJson: JSON.stringify(header, null, 2),
    payloadJson: JSON.stringify(payload, null, 2),
    signature,
    signingInput: `${h}.${p}`,
    alg: typeof header["alg"] === "string" ? header["alg"] : "",
  };
}

// ---------------------------------------------------------------------------
// 时间声明
// ---------------------------------------------------------------------------

export type TimeClaimName = "exp" | "nbf" | "iat";

export interface TimeClaim {
  name: TimeClaimName;
  /** Unix 秒；声明存在但不是数字时为 null。 */
  seconds: number | null;
  raw: unknown;
  /** 相对当前时间的描述，如「3 小时后过期」。 */
  relative: string;
}

export type TokenTimeStatus = "valid" | "expired" | "not-yet" | "unknown";

export interface TimeReport {
  claims: TimeClaim[];
  status: TokenTimeStatus;
  /** 有声明类型不对时给出原因，状态记为 unknown。 */
  problems: string[];
}

const UNITS: ReadonlyArray<readonly [number, string]> = [
  [365 * 86400, "年"],
  [30 * 86400, "个月"],
  [86400, "天"],
  [3600, "小时"],
  [60, "分钟"],
  [1, "秒"],
];

/** 把秒数格式化成最大的整单位，如 7300 → 「2 小时」。 */
export function formatDuration(seconds: number): string {
  const abs = Math.abs(seconds);
  for (const [size, label] of UNITS) {
    if (abs >= size) return `${Math.floor(abs / size)} ${label}`;
  }
  return "0 秒";
}

function describe(name: TimeClaimName, seconds: number, now: number): string {
  const delta = seconds - now;
  const d = formatDuration(delta);
  switch (name) {
    case "exp":
      return delta > 0 ? `${d}后过期` : `已过期 ${d}`;
    case "nbf":
      return delta > 0 ? `${d}后生效` : `已生效 ${d}`;
    case "iat":
      // 签发时间在未来通常意味着签发方或本机时钟不准，值得点出来。
      return delta > 0 ? `${d}后（签发时间在未来，检查时钟）` : `${d}前签发`;
  }
}

/** 计算 exp / nbf / iat 的状态。now 是 Unix 秒，注入以便测试。 */
export function analyzeTimes(payload: unknown, now: number): TimeReport {
  const claims: TimeClaim[] = [];
  const problems: string[] = [];
  if (!isObject(payload)) return { claims, status: "unknown", problems };

  for (const name of ["exp", "nbf", "iat"] as const) {
    if (!(name in payload)) continue;
    const raw = payload[name];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      claims.push({ name, seconds: raw, raw, relative: describe(name, raw, now) });
    } else {
      claims.push({ name, seconds: null, raw, relative: "不是数字（应为 Unix 秒）" });
      problems.push(`${name} 不是数字`);
    }
  }

  const exp = claims.find((c) => c.name === "exp")?.seconds;
  const nbf = claims.find((c) => c.name === "nbf")?.seconds;
  let status: TokenTimeStatus;
  if (problems.length > 0) status = "unknown";
  // RFC 7519：当前时间必须早于 exp；到了 nbf 即可生效。
  else if (exp != null && now >= exp) status = "expired";
  else if (nbf != null && now < nbf) status = "not-yet";
  else status = "valid";
  return { claims, status, problems };
}

// ---------------------------------------------------------------------------
// 验签
// ---------------------------------------------------------------------------

type Family = "HS" | "RS" | "PS" | "ES" | "EdDSA";

interface AlgSpec {
  family: Family;
  hash: "SHA-256" | "SHA-384" | "SHA-512";
  /** ES 系列的曲线与 r||s 签名长度。 */
  curve?: "P-256" | "P-384" | "P-521";
  sigLength?: number;
}

const ALGS: Record<string, AlgSpec> = {
  HS256: { family: "HS", hash: "SHA-256" },
  HS384: { family: "HS", hash: "SHA-384" },
  HS512: { family: "HS", hash: "SHA-512" },
  RS256: { family: "RS", hash: "SHA-256" },
  RS384: { family: "RS", hash: "SHA-384" },
  RS512: { family: "RS", hash: "SHA-512" },
  PS256: { family: "PS", hash: "SHA-256" },
  PS384: { family: "PS", hash: "SHA-384" },
  PS512: { family: "PS", hash: "SHA-512" },
  ES256: { family: "ES", hash: "SHA-256", curve: "P-256", sigLength: 64 },
  ES384: { family: "ES", hash: "SHA-384", curve: "P-384", sigLength: 96 },
  ES512: { family: "ES", hash: "SHA-512", curve: "P-521", sigLength: 132 },
  EdDSA: { family: "EdDSA", hash: "SHA-512" },
  // RFC 9864 新增的完全指定写法，含义与 EdDSA + Ed25519 相同。
  Ed25519: { family: "EdDSA", hash: "SHA-512" },
};

export type KeyKind = "secret" | "public";

/** alg 期望的密钥形态，UI 据此自动切换密钥输入。 */
export function expectedKeyKind(alg: string): KeyKind | null {
  const spec = ALGS[alg];
  if (!spec) return null;
  return spec.family === "HS" ? "secret" : "public";
}

export function isAlgNone(alg: string): boolean {
  return alg === "" || alg.toLowerCase() === "none";
}

export type KeyInput =
  | { kind: "secret"; secret: string; base64: boolean }
  | { kind: "public"; text: string };

export type VerifyResult =
  | { status: "valid"; message: string }
  | { status: "invalid"; message: string }
  /** alg 为 none 或缺失：无论如何都不算通过。 */
  | { status: "alg-none"; message: string }
  /** 密钥类型与 header 的 alg 不符，可能是算法混淆攻击。 */
  | { status: "mismatch"; message: string }
  | { status: "unsupported"; message: string }
  | { status: "error"; message: string };

/** crypto.subtle 只在安全上下文（HTTPS / localhost）存在。返回 null 表示可用。 */
export function subtleUnavailableReason(): string | null {
  const g = globalThis as { isSecureContext?: boolean; crypto?: Crypto };
  if (g.isSecureContext === false) {
    return "当前页面不是安全上下文（需要 HTTPS 或 localhost），浏览器不提供 crypto.subtle，无法验签。解码功能不受影响。";
  }
  if (!g.crypto?.subtle) return "当前浏览器不提供 crypto.subtle，无法验签。解码功能不受影响。";
  return null;
}

// ---- 公钥解析 ----

type KeyType = "RSA" | "EC" | "OKP" | "oct";

interface ParsedPublicKey {
  format: "spki" | "jwk";
  data: ArrayBuffer | JsonWebKey;
  keyType: KeyType | null;
  /** EC 的曲线或 OKP 的 crv；识别不出时为 null。 */
  curve: string | null;
  /** JWK 自带的 alg，存在时必须与 header 一致。 */
  jwkAlg: string | null;
}

/** 在 DER 里找 OID 的字节串。只用于识别公钥类型以给出更准确的提示，不做完整 ASN.1 解析。 */
function hasBytes(haystack: Uint8Array, needle: readonly number[]): boolean {
  outer: for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

const OID_RSA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
const OID_EC = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_ED25519 = [0x06, 0x03, 0x2b, 0x65, 0x70];
const OID_P256 = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
const OID_P384 = [0x2b, 0x81, 0x04, 0x00, 0x22];
const OID_P521 = [0x2b, 0x81, 0x04, 0x00, 0x23];

export function parsePublicKey(text: string): ParsedPublicKey {
  const t = text.trim();
  if (t === "") throw new Error("请填写公钥（PEM 或 JWK）");

  if (t.startsWith("{")) {
    let jwk: unknown;
    try {
      jwk = JSON.parse(t);
    } catch {
      throw new Error("公钥看起来是 JWK，但不是合法的 JSON");
    }
    if (!isObject(jwk)) throw new Error("JWK 必须是 JSON 对象");
    // 粘贴整个 JWKS 时自动取第一把钥匙可能选错 kid，不如让用户自己挑。
    if (Array.isArray(jwk["keys"])) throw new Error("这是 JWKS（密钥集合），请只粘贴其中与 kid 对应的那一把 JWK");
    const kty = jwk["kty"];
    if (kty !== "RSA" && kty !== "EC" && kty !== "OKP" && kty !== "oct") {
      throw new Error("JWK 缺少 kty 或 kty 不受支持");
    }
    if (kty !== "oct" && "d" in jwk) throw new Error("这是私钥 JWK，验签只需要公钥，请去掉私钥部分");
    // 只保留公钥成员：key_ops / use / ext 与 importKey 的参数冲突时会直接抛错。
    const pub: JsonWebKey = { kty };
    for (const k of ["n", "e", "crv", "x", "y", "k"] as const) {
      const v = jwk[k];
      if (typeof v === "string") pub[k] = v;
    }
    return {
      format: "jwk",
      data: pub,
      keyType: kty,
      curve: typeof jwk["crv"] === "string" ? jwk["crv"] : null,
      jwkAlg: typeof jwk["alg"] === "string" ? jwk["alg"] : null,
    };
  }

  const m = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(t);
  if (!m) throw new Error("无法识别公钥格式：请粘贴 PEM（-----BEGIN PUBLIC KEY-----）或 JWK JSON");
  const label = m[1] ?? "";
  if (label.includes("PRIVATE")) throw new Error("这是私钥，验签只需要公钥（BEGIN PUBLIC KEY），请不要粘贴私钥");
  if (label === "RSA PUBLIC KEY") {
    throw new Error(
      "这是 PKCS#1 格式（BEGIN RSA PUBLIC KEY），浏览器只接受 SPKI，请先转换：openssl rsa -RSAPublicKey_in -in key.pem -pubout",
    );
  }
  if (label === "CERTIFICATE") throw new Error("这是证书，请先提取公钥：openssl x509 -in cert.pem -pubkey -noout");
  if (label !== "PUBLIC KEY") throw new Error(`不支持的 PEM 类型：${label}`);

  let der: Uint8Array<ArrayBuffer>;
  try {
    der = base64AnyDecode(m[2] ?? "");
  } catch {
    throw new Error("PEM 内容不是合法的 Base64");
  }
  let keyType: KeyType | null = null;
  let curve: string | null = null;
  if (hasBytes(der, OID_RSA)) keyType = "RSA";
  else if (hasBytes(der, OID_EC)) {
    keyType = "EC";
    if (hasBytes(der, OID_P256)) curve = "P-256";
    else if (hasBytes(der, OID_P384)) curve = "P-384";
    else if (hasBytes(der, OID_P521)) curve = "P-521";
  } else if (hasBytes(der, OID_ED25519)) {
    keyType = "OKP";
    curve = "Ed25519";
  }
  return { format: "spki", data: der.buffer, keyType, curve, jwkAlg: null };
}

function describeKey(k: ParsedPublicKey): string {
  if (k.keyType === "RSA") return "RSA 公钥";
  if (k.keyType === "EC") return `EC 公钥${k.curve ? `（${k.curve}）` : ""}`;
  if (k.keyType === "OKP") return `${k.curve ?? "OKP"} 公钥`;
  if (k.keyType === "oct") return "对称密钥（oct）";
  return "公钥";
}

/** 检查公钥类型是否与 alg 对得上。返回 null 表示匹配或无法判断。 */
function keyMismatch(alg: string, spec: AlgSpec, key: ParsedPublicKey): string | null {
  if (key.jwkAlg && key.jwkAlg !== alg) {
    return `JWK 声明 alg 为 ${key.jwkAlg}，但 token 的 alg 是 ${alg}`;
  }
  if (key.keyType === null) return null;
  const want: KeyType =
    spec.family === "RS" || spec.family === "PS" ? "RSA" : spec.family === "ES" ? "EC" : "OKP";
  if (key.keyType !== want) return `token 的 alg 是 ${alg}，但提供的是${describeKey(key)}`;
  if (spec.family === "ES" && key.curve && key.curve !== spec.curve) {
    return `${alg} 要求 ${spec.curve ?? ""} 曲线，但公钥是 ${key.curve}`;
  }
  if (spec.family === "EdDSA" && key.curve && key.curve !== "Ed25519") {
    return `只支持 Ed25519，公钥曲线是 ${key.curve}`;
  }
  return null;
}

const SALT_LENGTH: Record<AlgSpec["hash"], number> = { "SHA-256": 32, "SHA-384": 48, "SHA-512": 64 };

const ED25519_UNSUPPORTED = "当前浏览器的 crypto.subtle 不支持 Ed25519，请换用新版 Chromium / Firefox / Safari";

function isNotSupported(e: unknown): boolean {
  return e instanceof Error && e.name === "NotSupportedError";
}

/**
 * 验证 JWS 签名。
 *
 * 按 header 的 alg 选算法，但同时检查密钥形态与之相符：
 * 经典的算法混淆攻击就是把 alg 改成 HS256，再拿公开的 RSA 公钥当 HMAC 密钥签名。
 */
export async function verifyJws(
  token: DecodedJws,
  key: KeyInput,
  subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle,
): Promise<VerifyResult> {
  const alg = token.alg;
  if (isAlgNone(alg)) {
    return {
      status: "alg-none",
      message:
        alg === ""
          ? "header 缺少 alg，无法也不应验签"
          : "alg 为 none：token 没有签名，任何人都能伪造，绝不能信任",
    };
  }
  const spec = ALGS[alg];
  if (!spec) return { status: "unsupported", message: `不支持的算法：${alg}` };
  if (!subtle) return { status: "unsupported", message: subtleUnavailableReason() ?? "crypto.subtle 不可用" };

  const data = new TextEncoder().encode(token.signingInput);
  const sig = token.signature;
  if (sig.length === 0) return { status: "invalid", message: "签名段为空" };

  try {
    if (spec.family === "HS") {
      if (key.kind !== "secret") {
        return {
          status: "mismatch",
          message: `token 的 alg 是 ${alg}（HMAC），却提供了公钥——这正是算法混淆攻击的手法`,
        };
      }
      if (key.secret === "") return { status: "error", message: "请填写 HMAC 密钥" };
      let raw: Uint8Array<ArrayBuffer>;
      if (key.base64) {
        try {
          raw = base64AnyDecode(key.secret);
        } catch (e) {
          return { status: "error", message: `密钥不是合法的 Base64：${e instanceof Error ? e.message : String(e)}` };
        }
      } else {
        raw = new TextEncoder().encode(key.secret);
      }
      if (raw.length === 0) return { status: "error", message: "密钥为空" };
      const k = await subtle.importKey("raw", raw, { name: "HMAC", hash: spec.hash }, false, ["verify"]);
      const ok = await subtle.verify("HMAC", k, sig, data);
      return ok
        ? { status: "valid", message: `签名有效（${alg}）` }
        : { status: "invalid", message: "签名无效：密钥不对，或 token 被篡改" };
    }

    if (key.kind !== "public") {
      return { status: "mismatch", message: `token 的 alg 是 ${alg}（非对称），应提供公钥而不是 HMAC 密钥` };
    }
    let parsed: ParsedPublicKey;
    try {
      parsed = parsePublicKey(key.text);
    } catch (e) {
      return { status: "error", message: e instanceof Error ? e.message : String(e) };
    }
    if (parsed.keyType === "oct") {
      return { status: "mismatch", message: `token 的 alg 是 ${alg}，但 JWK 是对称密钥（oct）` };
    }
    const mismatch = keyMismatch(alg, spec, parsed);
    if (mismatch) return { status: "mismatch", message: mismatch };

    let importAlg: RsaHashedImportParams | EcKeyImportParams | Algorithm;
    let verifyAlg: Algorithm | RsaPssParams | EcdsaParams;
    if (spec.family === "RS") {
      importAlg = { name: "RSASSA-PKCS1-v1_5", hash: spec.hash };
      verifyAlg = { name: "RSASSA-PKCS1-v1_5" };
    } else if (spec.family === "PS") {
      importAlg = { name: "RSA-PSS", hash: spec.hash };
      // RFC 7518 §3.5：盐长等于哈希输出长度。
      verifyAlg = { name: "RSA-PSS", saltLength: SALT_LENGTH[spec.hash] };
    } else if (spec.family === "ES") {
      // JWS 的 ES 签名是 r||s 定长拼接，与 WebCrypto 的 IEEE P1363 格式一致，可直接用；
      // 长度不对多半是误用了 DER 编码，提前说清楚比笼统的「签名无效」有用。
      if (sig.length !== spec.sigLength) {
        return {
          status: "invalid",
          message: `${alg} 签名应为 ${spec.sigLength ?? 0} 字节（r||s），实际 ${sig.length} 字节，可能是 DER 编码的签名`,
        };
      }
      importAlg = { name: "ECDSA", namedCurve: spec.curve ?? "P-256" };
      verifyAlg = { name: "ECDSA", hash: spec.hash };
    } else {
      importAlg = { name: "Ed25519" };
      verifyAlg = { name: "Ed25519" };
    }

    let cryptoKey: CryptoKey;
    try {
      cryptoKey =
        parsed.format === "jwk"
          ? await subtle.importKey("jwk", parsed.data as JsonWebKey, importAlg, false, ["verify"])
          : await subtle.importKey("spki", parsed.data as ArrayBuffer, importAlg, false, ["verify"]);
    } catch (e) {
      if (spec.family === "EdDSA" && isNotSupported(e)) return { status: "unsupported", message: ED25519_UNSUPPORTED };
      return {
        status: "error",
        message: `公钥导入失败（类型与 ${alg} 不符或内容损坏）：${e instanceof Error ? e.message : String(e)}`,
      };
    }
    const ok = await subtle.verify(verifyAlg, cryptoKey, sig, data);
    return ok
      ? { status: "valid", message: `签名有效（${alg}）` }
      : { status: "invalid", message: "签名无效：公钥不对，或 token 被篡改" };
  } catch (e) {
    if (spec.family === "EdDSA" && isNotSupported(e)) return { status: "unsupported", message: ED25519_UNSUPPORTED };
    return { status: "error", message: e instanceof Error ? e.message : String(e) };
  }
}
