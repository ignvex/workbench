import { h } from "../lib/dom";
import { actions, button, copyButton, errorLine, field, readMode, select, showError, syncMode, textInput, textarea } from "./shared";
import type { ToolContext, ToolHandle } from "./types";

const MAX_DER_BYTES = 1024 * 1024;
const MAX_PEM_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_ASN1_DEPTH = 24;
const MAX_ASN1_NODES = 20_000;
const MAX_FILE_PREVIEW_BYTES = 64 * 1024;
const MAX_RANDOM_BYTES = 4096;
const MAX_PASSWORD_LENGTH = 256;

const UNIVERSAL = 0;
const TAG_INTEGER = 2;
const TAG_BIT_STRING = 3;
const TAG_OBJECT_IDENTIFIER = 6;
const TAG_SEQUENCE = 16;
const TAG_SET = 17;
const TAG_UTC_TIME = 23;
const TAG_GENERALIZED_TIME = 24;

interface Asn1Node {
  readonly tagClass: number;
  readonly constructed: boolean;
  readonly tagNumber: number;
  readonly start: number;
  readonly valueStart: number;
  readonly end: number;
  readonly children: readonly Asn1Node[];
}

interface ParseState {
  nodes: number;
}

export interface PemBlock {
  readonly label: string;
  readonly bytes: Uint8Array;
}

export interface X509Info {
  readonly version: number;
  readonly serialNumber: string;
  readonly signatureAlgorithm: string;
  readonly issuer: string;
  readonly subject: string;
  readonly notBefore: string;
  readonly notAfter: string;
  readonly publicKeyAlgorithm: string;
  readonly publicKeyDetails: string;
  readonly spkiDer: Uint8Array;
}

export interface MagicMatch {
  readonly type: string;
  readonly mime: string;
  readonly detail: string;
}

function ensureBounds(bytes: Uint8Array, offset: number, needed: number, end: number, message: string): void {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(needed) || needed < 0 || offset < 0 || offset > end) {
    throw new Error(message);
  }
  if (needed > end - offset || end > bytes.length) throw new Error(message);
}

function parseTag(bytes: Uint8Array, offset: number, end: number): readonly [number, boolean, number, number] {
  ensureBounds(bytes, offset, 1, end, "ASN.1 标签超出输入范围");
  const first = bytes[offset] ?? 0;
  const tagClass = first >>> 6;
  const constructed = (first & 0x20) !== 0;
  let tagNumber = first & 0x1f;
  let cursor = offset + 1;
  if (tagNumber !== 0x1f) return [tagClass, constructed, tagNumber, cursor];

  tagNumber = 0;
  let groups = 0;
  while (true) {
    ensureBounds(bytes, cursor, 1, end, "ASN.1 高标签号被截断");
    const byte = bytes[cursor] ?? 0;
    cursor += 1;
    groups += 1;
    if (groups > 5) throw new Error("ASN.1 标签号过大");
    if (groups === 1 && (byte & 0x7f) === 0) throw new Error("ASN.1 高标签号不是最短编码");
    if (tagNumber > Math.floor((Number.MAX_SAFE_INTEGER - (byte & 0x7f)) / 128)) {
      throw new Error("ASN.1 标签号溢出");
    }
    tagNumber = tagNumber * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) break;
  }
  if (tagNumber < 31) throw new Error("ASN.1 高标签号不是最短编码");
  return [tagClass, constructed, tagNumber, cursor];
}

function parseLength(bytes: Uint8Array, offset: number, end: number): readonly [number, number] {
  ensureBounds(bytes, offset, 1, end, "ASN.1 长度字段被截断");
  const first = bytes[offset] ?? 0;
  if (first < 0x80) return [first, offset + 1];
  if (first === 0x80) throw new Error("DER 不允许不定长编码");

  const count = first & 0x7f;
  if (count === 0 || count > 4) throw new Error("DER 长度字段过大");
  ensureBounds(bytes, offset + 1, count, end, "ASN.1 长度字段被截断");
  if ((bytes[offset + 1] ?? 0) === 0) throw new Error("DER 长度不是最短编码");

  let length = 0;
  for (let i = 0; i < count; i += 1) length = length * 256 + (bytes[offset + 1 + i] ?? 0);
  if (length < 0x80) throw new Error("DER 长度不是最短编码");
  return [length, offset + 1 + count];
}

function readAsn1Node(
  bytes: Uint8Array,
  offset: number,
  parentEnd: number,
  depth: number,
  state: ParseState,
): Asn1Node {
  if (depth > MAX_ASN1_DEPTH) throw new Error(`ASN.1 嵌套超过 ${MAX_ASN1_DEPTH} 层限制`);
  state.nodes += 1;
  if (state.nodes > MAX_ASN1_NODES) throw new Error(`ASN.1 节点超过 ${MAX_ASN1_NODES} 个限制`);

  const [tagClass, constructed, tagNumber, afterTag] = parseTag(bytes, offset, parentEnd);
  const [length, valueStart] = parseLength(bytes, afterTag, parentEnd);
  if (length > parentEnd - valueStart) throw new Error("ASN.1 值长度超出父节点范围");
  const nodeEnd = valueStart + length;
  const children: Asn1Node[] = [];

  if (constructed) {
    let cursor = valueStart;
    while (cursor < nodeEnd) {
      const child = readAsn1Node(bytes, cursor, nodeEnd, depth + 1, state);
      if (child.end <= cursor) throw new Error("ASN.1 子节点没有向前推进");
      children.push(child);
      cursor = child.end;
    }
    if (cursor !== nodeEnd) throw new Error("ASN.1 子节点边界不一致");
  }

  return { tagClass, constructed, tagNumber, start: offset, valueStart, end: nodeEnd, children };
}

export function parseDerRoot(bytes: Uint8Array): Asn1Node {
  if (bytes.length === 0) throw new Error("DER 输入为空");
  if (bytes.length > MAX_DER_BYTES) throw new Error(`DER 输入超过 ${MAX_DER_BYTES} 字节限制`);
  const root = readAsn1Node(bytes, 0, bytes.length, 0, { nodes: 0 });
  if (root.end !== bytes.length) throw new Error("DER 根节点后存在多余字节");
  return root;
}

function expectUniversal(node: Asn1Node, tagNumber: number, label: string): void {
  if (node.tagClass !== UNIVERSAL || node.tagNumber !== tagNumber) throw new Error(`${label} 的 ASN.1 类型不正确`);
}

function nodeValue(bytes: Uint8Array, node: Asn1Node): Uint8Array {
  return bytes.subarray(node.valueStart, node.end);
}

function bytesToHex(bytes: Uint8Array, separator = ""): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(separator).toUpperCase();
}

function decodeOid(bytes: Uint8Array, node: Asn1Node): string {
  expectUniversal(node, TAG_OBJECT_IDENTIFIER, "OID");
  const value = nodeValue(bytes, node);
  if (value.length === 0) throw new Error("OID 为空");

  const subidentifiers: bigint[] = [];
  let current = 0n;
  let open = false;
  let firstGroup = true;
  for (const byte of value) {
    if (firstGroup && byte === 0x80) throw new Error("OID 子标识符不是最短编码");
    current = current * 128n + BigInt(byte & 0x7f);
    open = (byte & 0x80) !== 0;
    firstGroup = false;
    if (!open) {
      subidentifiers.push(current);
      current = 0n;
      firstGroup = true;
    }
  }
  if (open) throw new Error("OID 子标识符被截断");
  const first = subidentifiers.shift();
  if (first === undefined) throw new Error("OID 缺少首个子标识符");
  const firstArc = first < 40n ? 0n : first < 80n ? 1n : 2n;
  const secondArc = first - firstArc * 40n;
  return [firstArc, secondArc, ...subidentifiers].map((arc) => arc.toString()).join(".");
}

const NAME_OIDS: Readonly<Record<string, string>> = {
  "2.5.4.3": "CN",
  "2.5.4.6": "C",
  "2.5.4.7": "L",
  "2.5.4.8": "ST",
  "2.5.4.10": "O",
  "2.5.4.11": "OU",
  "1.2.840.113549.1.9.1": "emailAddress",
};

const ALGORITHM_OIDS: Readonly<Record<string, string>> = {
  "1.2.840.113549.1.1.1": "RSA",
  "1.2.840.113549.1.1.5": "SHA-1 with RSA",
  "1.2.840.113549.1.1.11": "SHA-256 with RSA",
  "1.2.840.113549.1.1.12": "SHA-384 with RSA",
  "1.2.840.113549.1.1.13": "SHA-512 with RSA",
  "1.2.840.10045.2.1": "EC",
  "1.2.840.10045.4.3.2": "ECDSA with SHA-256",
  "1.2.840.10045.4.3.3": "ECDSA with SHA-384",
  "1.2.840.10045.4.3.4": "ECDSA with SHA-512",
  "1.3.101.112": "Ed25519",
};

const CURVE_OIDS: Readonly<Record<string, string>> = {
  "1.2.840.10045.3.1.7": "P-256",
  "1.3.132.0.34": "P-384",
  "1.3.132.0.35": "P-521",
};

function decodeAsn1String(bytes: Uint8Array, node: Asn1Node): string {
  const value = nodeValue(bytes, node);
  if (node.tagClass !== UNIVERSAL) return `#${bytesToHex(value)}`;
  if (node.tagNumber === 12) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(value);
    } catch {
      throw new Error("X.509 UTF8String 不是有效 UTF-8");
    }
  }
  if (node.tagNumber === 30) {
    if (value.length % 2 !== 0) throw new Error("X.509 BMPString 长度无效");
    let output = "";
    for (let i = 0; i < value.length; i += 2) output += String.fromCharCode((value[i] ?? 0) * 256 + (value[i + 1] ?? 0));
    return output;
  }
  if ([18, 19, 20, 22, 26].includes(node.tagNumber)) {
    return Array.from(value, (byte) => String.fromCharCode(byte)).join("");
  }
  return `#${bytesToHex(value)}`;
}

function parseName(bytes: Uint8Array, node: Asn1Node): string {
  expectUniversal(node, TAG_SEQUENCE, "X.509 Name");
  const rdns: string[] = [];
  for (const set of node.children) {
    expectUniversal(set, TAG_SET, "X.509 RDN");
    const attrs: string[] = [];
    for (const attribute of set.children) {
      expectUniversal(attribute, TAG_SEQUENCE, "X.509 AttributeTypeAndValue");
      if (attribute.children.length !== 2) throw new Error("X.509 属性字段数量无效");
      const oidNode = attribute.children[0];
      const valueNode = attribute.children[1];
      if (!oidNode || !valueNode) throw new Error("X.509 属性字段缺失");
      const oid = decodeOid(bytes, oidNode);
      attrs.push(`${NAME_OIDS[oid] ?? oid}=${decodeAsn1String(bytes, valueNode)}`);
    }
    rdns.push(attrs.join(" + "));
  }
  return rdns.join(", ");
}

function parseTime(bytes: Uint8Array, node: Asn1Node): string {
  if (node.tagClass !== UNIVERSAL || (node.tagNumber !== TAG_UTC_TIME && node.tagNumber !== TAG_GENERALIZED_TIME)) {
    throw new Error("X.509 时间字段类型无效");
  }
  const raw = Array.from(nodeValue(bytes, node), (byte) => String.fromCharCode(byte)).join("");
  let year: number;
  let month: number;
  let day: number;
  let hour: number;
  let minute: number;
  let second: number;
  if (node.tagNumber === TAG_UTC_TIME) {
    const match = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/u.exec(raw);
    if (!match) throw new Error("X.509 UTCTime 必须使用 YYMMDDHHMMSSZ DER 格式");
    const shortYear = Number(match[1]);
    year = shortYear >= 50 ? 1900 + shortYear : 2000 + shortYear;
    month = Number(match[2]); day = Number(match[3]); hour = Number(match[4]); minute = Number(match[5]); second = Number(match[6]);
  } else {
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/u.exec(raw);
    if (!match) throw new Error("X.509 GeneralizedTime 必须使用 YYYYMMDDHHMMSSZ DER 格式");
    year = Number(match[1]); month = Number(match[2]); day = Number(match[3]); hour = Number(match[4]); minute = Number(match[5]); second = Number(match[6]);
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day ||
    date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second
  ) throw new Error("X.509 时间字段包含不存在的日期或时间");
  return date.toISOString();
}

function algorithmIdentifier(bytes: Uint8Array, node: Asn1Node): readonly [string, string] {
  expectUniversal(node, TAG_SEQUENCE, "AlgorithmIdentifier");
  const oidNode = node.children[0];
  if (!oidNode) throw new Error("AlgorithmIdentifier 缺少算法 OID");
  const oid = decodeOid(bytes, oidNode);
  return [oid, ALGORITHM_OIDS[oid] ?? oid];
}

function parseVersion(bytes: Uint8Array, node: Asn1Node): number {
  if (node.tagClass !== 2 || node.tagNumber !== 0 || !node.constructed || node.children.length !== 1) {
    throw new Error("X.509 version 字段格式无效");
  }
  const integer = node.children[0];
  if (!integer) throw new Error("X.509 version 字段为空");
  expectUniversal(integer, TAG_INTEGER, "X.509 version");
  const value = nodeValue(bytes, integer);
  if (value.length !== 1 || (value[0] ?? 255) > 2) throw new Error("X.509 version 值无效");
  return (value[0] ?? 0) + 1;
}

function parseSerial(bytes: Uint8Array, node: Asn1Node): string {
  expectUniversal(node, TAG_INTEGER, "X.509 serialNumber");
  const value = nodeValue(bytes, node);
  if (value.length === 0) throw new Error("X.509 serialNumber 为空");
  if ((value[0] ?? 0) >= 0x80) throw new Error("X.509 serialNumber 不能是负数");
  if (value.length > 1 && value[0] === 0 && (value[1] ?? 0) < 0x80) throw new Error("X.509 serialNumber 不是最短 DER 编码");
  const normalized = value.length > 1 && value[0] === 0 ? value.subarray(1) : value;
  return bytesToHex(normalized, ":") || "00";
}

function parseSpki(bytes: Uint8Array, node: Asn1Node): readonly [string, string, Uint8Array] {
  expectUniversal(node, TAG_SEQUENCE, "SubjectPublicKeyInfo");
  if (node.children.length !== 2) throw new Error("SubjectPublicKeyInfo 字段数量无效");
  const algorithm = node.children[0];
  const publicBits = node.children[1];
  if (!algorithm || !publicBits) throw new Error("SubjectPublicKeyInfo 字段缺失");
  const [oid, name] = algorithmIdentifier(bytes, algorithm);
  expectUniversal(publicBits, TAG_BIT_STRING, "subjectPublicKey");
  const bits = nodeValue(bytes, publicBits);
  if (bits.length === 0 || (bits[0] ?? 255) > 7) throw new Error("subjectPublicKey BIT STRING 无效");

  let details = name;
  if (oid === "1.2.840.10045.2.1") {
    const parameter = algorithm.children[1];
    if (!parameter) throw new Error("EC 公钥缺少 namedCurve 参数");
    const curveOid = decodeOid(bytes, parameter);
    details = `${name} / ${CURVE_OIDS[curveOid] ?? curveOid}`;
  } else if (oid === "1.2.840.113549.1.1.1") {
    details = "RSA";
  } else if (oid === "1.3.101.112") {
    details = "Ed25519";
  }
  return [oid, details, bytes.slice(node.start, node.end)];
}

export function parseX509Certificate(bytes: Uint8Array): X509Info {
  const root = parseDerRoot(bytes);
  expectUniversal(root, TAG_SEQUENCE, "Certificate");
  if (root.children.length !== 3) throw new Error("X.509 Certificate 顶层字段数量无效");
  const tbs = root.children[0];
  const outerSignature = root.children[1];
  const signatureValue = root.children[2];
  if (!tbs || !outerSignature || !signatureValue) throw new Error("X.509 Certificate 字段缺失");
  expectUniversal(tbs, TAG_SEQUENCE, "TBSCertificate");
  expectUniversal(signatureValue, TAG_BIT_STRING, "signatureValue");
  const [, signatureAlgorithm] = algorithmIdentifier(bytes, outerSignature);

  let index = 0;
  let version = 1;
  const maybeVersion = tbs.children[index];
  if (maybeVersion?.tagClass === 2 && maybeVersion.tagNumber === 0) {
    version = parseVersion(bytes, maybeVersion);
    index += 1;
  }
  const serial = tbs.children[index++];
  const tbsSignature = tbs.children[index++];
  const issuer = tbs.children[index++];
  const validity = tbs.children[index++];
  const subject = tbs.children[index++];
  const spki = tbs.children[index++];
  if (!serial || !tbsSignature || !issuer || !validity || !subject || !spki) throw new Error("TBSCertificate 必需字段缺失");

  const [, tbsSignatureName] = algorithmIdentifier(bytes, tbsSignature);
  if (tbsSignatureName !== signatureAlgorithm) throw new Error("证书内外 signatureAlgorithm 不一致");
  expectUniversal(validity, TAG_SEQUENCE, "Validity");
  if (validity.children.length !== 2) throw new Error("X.509 Validity 字段数量无效");
  const notBefore = validity.children[0];
  const notAfter = validity.children[1];
  if (!notBefore || !notAfter) throw new Error("X.509 Validity 字段缺失");
  const [publicKeyOid, publicKeyDetails, spkiDer] = parseSpki(bytes, spki);

  return {
    version,
    serialNumber: parseSerial(bytes, serial),
    signatureAlgorithm,
    issuer: parseName(bytes, issuer),
    subject: parseName(bytes, subject),
    notBefore: parseTime(bytes, notBefore),
    notAfter: parseTime(bytes, notAfter),
    publicKeyAlgorithm: ALGORITHM_OIDS[publicKeyOid] ?? publicKeyOid,
    publicKeyDetails,
    spkiDer,
  };
}

function decodeBase64Strict(text: string, maxBytes: number): Uint8Array {
  const compact = text.replace(/[\t\n\r ]+/gu, "");
  if (compact === "" || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(compact)) {
    throw new Error("PEM Base64 内容无效");
  }
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const decodedLength = compact.length / 4 * 3 - padding;
  if (decodedLength > maxBytes) throw new Error(`PEM 解码结果超过 ${maxBytes} 字节限制`);
  let binary: string;
  try {
    binary = atob(compact);
  } catch {
    throw new Error("PEM Base64 内容无法解码");
  }
  const result = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) result[i] = binary.charCodeAt(i);
  return result;
}

export function parsePemBlocks(text: string): readonly PemBlock[] {
  if (new TextEncoder().encode(text).length > MAX_PEM_TEXT_BYTES) {
    throw new Error(`PEM 文本超过 ${MAX_PEM_TEXT_BYTES} 字节限制`);
  }
  const blocks: PemBlock[] = [];
  const pattern = /-----BEGIN ([A-Z0-9][A-Z0-9 -]{0,63})-----([\s\S]*?)-----END \1-----/gu;
  let match: RegExpExecArray | null;
  let cursor = 0;
  while ((match = pattern.exec(text)) !== null) {
    const between = text.slice(cursor, match.index);
    if (between.trim() !== "") throw new Error("PEM 块之间包含无法识别的内容");
    const label = match[1];
    const payload = match[2];
    if (!label || payload === undefined) throw new Error("PEM 块格式无效");
    blocks.push({ label, bytes: decodeBase64Strict(payload, MAX_DER_BYTES) });
    cursor = pattern.lastIndex;
  }
  if (blocks.length === 0) throw new Error("没有找到 PEM 块");
  if (text.slice(cursor).trim() !== "") throw new Error("PEM 末尾包含无法识别的内容");
  return blocks;
}

export function certificateDerFromPem(text: string): Uint8Array {
  const blocks = parsePemBlocks(text);
  const certificates = blocks.filter((block) => block.label === "CERTIFICATE");
  if (certificates.length !== 1) throw new Error("需要且只能包含一个 CERTIFICATE PEM 块");
  const bytes = certificates[0]?.bytes;
  if (!bytes) throw new Error("CERTIFICATE PEM 块为空");
  return bytes;
}

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (offset < 0 || signature.length > bytes.length - offset) return false;
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

function asciiAt(bytes: Uint8Array, text: string, offset = 0): boolean {
  if (text.length > bytes.length - offset) return false;
  for (let i = 0; i < text.length; i += 1) if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  return true;
}

export function identifyMagicNumber(bytes: Uint8Array): MagicMatch {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { type: "PNG", mime: "image/png", detail: "PNG signature" };
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { type: "JPEG", mime: "image/jpeg", detail: "JPEG SOI" };
  if (asciiAt(bytes, "GIF87a") || asciiAt(bytes, "GIF89a")) return { type: "GIF", mime: "image/gif", detail: "GIF header" };
  if (asciiAt(bytes, "%PDF-")) return { type: "PDF", mime: "application/pdf", detail: "PDF header" };
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, [0x50, 0x4b, 0x05, 0x06]) || startsWith(bytes, [0x50, 0x4b, 0x07, 0x08])) return { type: "ZIP", mime: "application/zip", detail: "ZIP container" };
  if (startsWith(bytes, [0x1f, 0x8b])) return { type: "GZIP", mime: "application/gzip", detail: "gzip header" };
  if (startsWith(bytes, [0x7f, 0x45, 0x4c, 0x46])) return { type: "ELF", mime: "application/x-elf", detail: "ELF executable" };
  if (asciiAt(bytes, "MZ")) return { type: "PE/DOS", mime: "application/vnd.microsoft.portable-executable", detail: "MZ executable header" };
  if (asciiAt(bytes, "RIFF") && asciiAt(bytes, "WEBP", 8)) return { type: "WebP", mime: "image/webp", detail: "RIFF WebP" };
  if (startsWith(bytes, [0x00, 0x61, 0x73, 0x6d])) return { type: "WebAssembly", mime: "application/wasm", detail: "WASM binary" };
  if (asciiAt(bytes, "SQLite format 3\u0000")) return { type: "SQLite 3", mime: "application/vnd.sqlite3", detail: "SQLite database" };
  if (startsWith(bytes, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return { type: "7-Zip", mime: "application/x-7z-compressed", detail: "7z signature" };
  if (startsWith(bytes, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) return { type: "RAR", mime: "application/vnd.rar", detail: "RAR signature" };
  return { type: "未知", mime: "application/octet-stream", detail: "未匹配内置 Magic Number；这不代表文件安全或无效" };
}

export function formatHexAscii(bytes: Uint8Array, maxBytes = MAX_FILE_PREVIEW_BYTES): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("maxBytes 必须是非负安全整数");
  const length = Math.min(bytes.length, maxBytes);
  const lines: string[] = [];
  for (let offset = 0; offset < length; offset += 16) {
    const row = bytes.subarray(offset, Math.min(offset + 16, length));
    const hex = Array.from(row, (byte) => byte.toString(16).padStart(2, "0")).join(" ").padEnd(47, " ");
    const ascii = Array.from(row, (byte) => byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ".").join("");
    lines.push(`${offset.toString(16).padStart(8, "0")}  ${hex}  |${ascii}|`);
  }
  if (bytes.length > length) lines.push(`… 仅显示前 ${length} / ${bytes.length} 字节`);
  return lines.join("\n");
}

export function secureRandomBytes(length: number): Uint8Array {
  if (!Number.isSafeInteger(length) || length < 1 || length > MAX_RANDOM_BYTES) {
    throw new Error(`随机字节数必须是 1–${MAX_RANDOM_BYTES} 的整数`);
  }
  if (!globalThis.crypto?.getRandomValues) throw new Error("当前环境不支持 crypto.getRandomValues 安全随机源");
  const output = new Uint8Array(length);
  for (let offset = 0; offset < output.length; offset += 65_536) {
    globalThis.crypto.getRandomValues(output.subarray(offset, Math.min(offset + 65_536, output.length)));
  }
  return output;
}

export function secureRandomPassword(length: number, alphabet: string): string {
  if (!Number.isSafeInteger(length) || length < 8 || length > MAX_PASSWORD_LENGTH) {
    throw new Error(`密码长度必须是 8–${MAX_PASSWORD_LENGTH} 的整数`);
  }
  const symbols = Array.from(new Set(Array.from(alphabet)));
  if (symbols.length < 2 || symbols.length > 256) throw new Error("字符集去重后必须包含 2–256 个字符");
  if (symbols.some((symbol) => symbol.length === 0)) throw new Error("字符集包含无效字符");

  const limit = Math.floor(256 / symbols.length) * symbols.length;
  const output: string[] = [];
  while (output.length < length) {
    const random = secureRandomBytes(Math.min(MAX_RANDOM_BYTES, Math.max(32, (length - output.length) * 2)));
    for (const byte of random) {
      if (byte >= limit) continue;
      const symbol = symbols[byte % symbols.length];
      if (symbol !== undefined) output.push(symbol);
      if (output.length === length) break;
    }
    random.fill(0);
  }
  return output.join("");
}

async function tryImportSpki(info: X509Info): Promise<string> {
  if (!globalThis.crypto?.subtle) return "当前环境没有 WebCrypto subtle API，未尝试导入公钥。";
  let algorithm: AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams;
  if (info.publicKeyAlgorithm === "RSA") {
    algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  } else if (info.publicKeyAlgorithm === "EC") {
    const curve = /\b(P-256|P-384|P-521)\b/u.exec(info.publicKeyDetails)?.[1];
    if (!curve) return "EC namedCurve 不在 WebCrypto 支持列表中，未导入。";
    algorithm = { name: "ECDSA", namedCurve: curve };
  } else if (info.publicKeyAlgorithm === "Ed25519") {
    algorithm = { name: "Ed25519" };
  } else {
    return `公钥算法 ${info.publicKeyAlgorithm} 未配置 WebCrypto 导入；仅展示 ASN.1 元数据。`;
  }
  const spki = Uint8Array.from(info.spkiDer);
  try {
    await crypto.subtle.importKey("spki", spki.buffer, algorithm, false, ["verify"]);
    return "已确认 SubjectPublicKeyInfo 可由当前浏览器 WebCrypto 导入。未执行证书链验证、签名验证或可信度判断。";
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return `当前浏览器无法导入此 SubjectPublicKeyInfo：${detail}。这不是证书有效性结论。`;
  } finally {
    spki.fill(0);
  }
}

function certificateText(info: X509Info, webCryptoStatus: string): string {
  return [
    `版本: X.509 v${info.version}`,
    `序列号: ${info.serialNumber}`,
    `签名算法: ${info.signatureAlgorithm}`,
    `颁发者: ${info.issuer || "（空 Name）"}`,
    `使用者: ${info.subject || "（空 Name）"}`,
    `有效期起: ${info.notBefore}`,
    `有效期止: ${info.notAfter}`,
    `公钥: ${info.publicKeyDetails}`,
    `WebCrypto: ${webCryptoStatus}`,
    "可信状态: 未判断。浏览器 WebCrypto 没有通用 X.509 解析/链验证 API，本工具不会声称证书受信任。",
  ].join("\n");
}

function fileInput(label: string): readonly [HTMLElement, HTMLInputElement] {
  const input = h("input", { class: "input", attrs: { type: "file", "aria-label": label } }) as HTMLInputElement;
  return [field(label, input), input];
}

type Mode = "random" | "certificate" | "magic" | "hex";
const MODES: readonly Mode[] = ["random", "certificate", "magic", "hex"];
const MODE_LABELS: Readonly<Record<Mode, string>> = {
  random: "安全随机",
  certificate: "X.509 证书",
  magic: "Magic Number",
  hex: "Hex / ASCII",
};

export default function createSecurityTool(ctx: ToolContext): ToolHandle {
  const root = h("section", { class: "tool-workspace" });
  const mode = select(MODES.map((item) => [item, MODE_LABELS[item]] as const));
  mode.value = readMode(ctx, MODES, "random");
  const panel = h("div", { class: "tool-panel" });
  const notice = h(
    "p",
    { class: "tool-field-hint" },
    "所有内容仅在当前浏览器内存中处理，不持久化、不上传。离开工具会清空本模块生成或展示的内容。",
  );
  root.append(field("功能", mode), notice, panel);

  let disposed = false;
  let generation = 0;
  const clearPanel = (): void => {
    generation += 1;
    panel.querySelectorAll<HTMLInputElement>("input[type=file]").forEach((input) => { input.value = ""; });
    panel.querySelectorAll<HTMLTextAreaElement>("textarea").forEach((input) => { input.value = ""; });
    panel.querySelectorAll<HTMLElement>("pre").forEach((element) => { element.textContent = ""; });
    panel.replaceChildren();
  };

  const renderRandom = (): void => {
    const kind = select([["password", "密码"], ["bytes", "随机字节（Hex）"]]);
    const length = textInput("长度", { value: "24" });
    const alphabet = textarea("密码字符集", { rows: 3 });
    alphabet.value = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*_-+=";
    const output = textarea("生成结果", { rows: 6, readonly: true });
    const error = errorLine();
    const alphabetField = field("字符集", alphabet, "使用拒绝采样避免取模偏差；相同字符会去重。仅密码模式使用。 ");
    const run = (): void => {
      try {
        const count = Number(length.value);
        if (kind.value === "password") output.value = secureRandomPassword(count, alphabet.value);
        else {
          const bytes = secureRandomBytes(count);
          output.value = bytesToHex(bytes, " ");
          bytes.fill(0);
        }
        showError(error, "");
      } catch (reason) {
        output.value = "";
        showError(error, reason instanceof Error ? reason.message : "生成失败");
      }
    };
    kind.addEventListener("change", () => {
      alphabetField.hidden = kind.value !== "password";
      length.value = kind.value === "password" ? "24" : "32";
      output.value = "";
    });
    panel.append(field("类型", kind), field("长度", length), alphabetField, actions(button("生成", run, "primary"), copyButton(() => output.value, ctx.toast)), error, field("结果", output));
  };

  const renderCertificate = (): void => {
    const format = select([["pem", "PEM 文本"], ["der", "DER 文件"]]);
    const pem = textarea("-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----", { rows: 10 });
    const [derField, derInput] = fileInput("DER 证书文件");
    const output = h("pre", { class: "tool-output mono" });
    const error = errorLine();
    derField.hidden = true;

    const showInfo = async (bytes: Uint8Array, runGeneration: number): Promise<void> => {
      let info: X509Info | null = null;
      try {
        info = parseX509Certificate(bytes);
        const status = await tryImportSpki(info);
        if (disposed || runGeneration !== generation) return;
        output.textContent = certificateText(info, status);
        showError(error, "");
      } catch (reason) {
        if (disposed || runGeneration !== generation) return;
        output.textContent = "";
        showError(error, reason instanceof Error ? reason.message : "证书解析失败");
      } finally {
        info?.spkiDer.fill(0);
        bytes.fill(0);
      }
    };

    const inspectPem = (): void => {
      generation += 1;
      const runGeneration = generation;
      try {
        const bytes = certificateDerFromPem(pem.value);
        void showInfo(bytes, runGeneration);
      } catch (reason) {
        output.textContent = "";
        showError(error, reason instanceof Error ? reason.message : "PEM 解析失败");
      }
    };
    const inspectDer = (): void => {
      const file = derInput.files?.[0];
      generation += 1;
      const runGeneration = generation;
      if (!file) {
        output.textContent = "";
        showError(error, "请选择 DER 证书文件");
        return;
      }
      if (file.size > MAX_DER_BYTES) {
        showError(error, `DER 文件超过 ${MAX_DER_BYTES} 字节限制`);
        return;
      }
      void file.arrayBuffer().then((buffer) => showInfo(new Uint8Array(buffer), runGeneration)).catch(() => {
        if (!disposed && runGeneration === generation) showError(error, "读取 DER 文件失败");
      });
    };
    format.addEventListener("change", () => {
      const isPem = format.value === "pem";
      pem.parentElement?.toggleAttribute("hidden", !isPem);
      derField.hidden = isPem;
      output.textContent = "";
      showError(error, "");
    });
    panel.append(
      field("输入格式", format),
      field("PEM", pem, "仅解析 CERTIFICATE；不接受私钥，也不会验证信任链。"),
      derField,
      actions(button("检查证书", () => format.value === "pem" ? inspectPem() : inspectDer(), "primary"), copyButton(() => output.textContent ?? "", ctx.toast)),
      error,
      field("可读字段", output, "这里只展示 DER 中可读字段和公钥导入能力，不把解析成功等同于可信或验签成功。"),
    );
  };

  const renderFileInspector = (hexMode: boolean): void => {
    const [inputField, input] = fileInput(hexMode ? "选择要查看的文件" : "选择要识别的文件");
    const output = h("pre", { class: "tool-output mono" });
    const error = errorLine();
    const clear = (): void => { input.value = ""; output.textContent = ""; showError(error, ""); generation += 1; };
    const inspect = (): void => {
      const file = input.files?.[0];
      generation += 1;
      const runGeneration = generation;
      if (!file) { clear(); return; }
      const slice = file.slice(0, MAX_FILE_PREVIEW_BYTES);
      void slice.arrayBuffer().then((buffer) => {
        const bytes = new Uint8Array(buffer);
        if (disposed || runGeneration !== generation) { bytes.fill(0); return; }
        if (hexMode) output.textContent = formatHexAscii(bytes);
        else {
          const match = identifyMagicNumber(bytes);
          output.textContent = `文件: ${file.name}\n大小: ${file.size} bytes\n识别: ${match.type}\nMIME: ${match.mime}\n依据: ${match.detail}\n\n注意：Magic Number 只能识别文件头格式，不能判断文件是否安全。`;
        }
        bytes.fill(0);
        showError(error, "");
      }).catch(() => { if (!disposed && runGeneration === generation) showError(error, "读取文件失败"); });
    };
    input.addEventListener("change", inspect);
    panel.append(inputField, actions(button("清空", clear)), error, field(hexMode ? "Hex / ASCII（最多前 64 KiB）" : "识别结果", output));
  };

  const render = (): void => {
    clearPanel();
    const current = mode.value as Mode;
    if (current === "random") renderRandom();
    else if (current === "certificate") renderCertificate();
    else renderFileInspector(current === "hex");
  };
  mode.addEventListener("change", () => { syncMode(mode.value); render(); });
  const abort = (): void => { disposed = true; clearPanel(); };
  ctx.signal.addEventListener("abort", abort, { once: true });
  render();

  return {
    element: root,
    unmount: () => {
      disposed = true;
      generation += 1;
      ctx.signal.removeEventListener("abort", abort);
      clearPanel();
    },
  };
}
