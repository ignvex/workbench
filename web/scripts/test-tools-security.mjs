import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "node_modules", ".cache", "wb-tools-security");
await mkdir(outDir, { recursive: true });

await build({
  configFile: false,
  root,
  logLevel: "silent",
  build: {
    ssr: "src/tools/tools-security.ts",
    outDir,
    emptyOutDir: true,
    minify: false,
    rollupOptions: { output: { entryFileNames: "security.mjs" } },
  },
});

const security = await import(pathToFileURL(join(outDir, "security.mjs")).href);
const {
  certificateDerFromPem,
  formatHexAscii,
  identifyMagicNumber,
  parseDerRoot,
  parsePemBlocks,
  parseX509Certificate,
  secureRandomBytes,
  secureRandomPassword,
} = security;

function concat(...parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

function derLength(length) {
  if (length < 0x80) return Uint8Array.of(length);
  const bytes = [];
  for (let value = length; value > 0; value >>>= 8) bytes.unshift(value & 0xff);
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function der(tag, ...parts) {
  const value = concat(...parts);
  return concat(Uint8Array.of(tag), derLength(value.length), value);
}

function oid(...arcs) {
  const encodeArc = (arc) => {
    const groups = [arc & 0x7f];
    for (let value = Math.floor(arc / 128); value > 0; value = Math.floor(value / 128)) groups.unshift(0x80 | (value & 0x7f));
    return groups;
  };
  const first = arcs[0] * 40 + arcs[1];
  const bytes = [...encodeArc(first)];
  for (const arc of arcs.slice(2)) bytes.push(...encodeArc(arc));
  return der(0x06, Uint8Array.from(bytes));
}

const seq = (...parts) => der(0x30, ...parts);
const set = (...parts) => der(0x31, ...parts);
const integer = (...bytes) => der(0x02, Uint8Array.from(bytes));
const utf8 = (text) => der(0x0c, new TextEncoder().encode(text));
const utc = (text) => der(0x17, new TextEncoder().encode(text));
const nullValue = () => der(0x05, new Uint8Array());
const bitString = (...bytes) => der(0x03, Uint8Array.of(0, ...bytes));

const rsaAlgorithm = seq(oid(1, 2, 840, 113549, 1, 1, 1), nullValue());
const sha256Rsa = seq(oid(1, 2, 840, 113549, 1, 1, 11), nullValue());
const commonName = (name) => seq(set(seq(oid(2, 5, 4, 3), utf8(name))));
const validity = seq(utc("260101000000Z"), utc("270101000000Z"));
const fakeRsaKey = seq(integer(0, 0x80, 1), integer(1, 0, 1));
const spki = seq(rsaAlgorithm, bitString(...fakeRsaKey));
const version = der(0xa0, integer(2));
const tbs = seq(version, integer(1), sha256Rsa, commonName("Test CA"), validity, commonName("example.test"), spki);
const certificate = seq(tbs, sha256Rsa, bitString(1, 2, 3));

const info = parseX509Certificate(certificate);
assert.equal(info.version, 3);
assert.equal(info.serialNumber, "01");
assert.equal(info.signatureAlgorithm, "SHA-256 with RSA");
assert.equal(info.issuer, "CN=Test CA");
assert.equal(info.subject, "CN=example.test");
assert.equal(info.notBefore, "2026-01-01T00:00:00.000Z");
assert.equal(info.notAfter, "2027-01-01T00:00:00.000Z");
assert.equal(info.publicKeyAlgorithm, "RSA");
assert.equal(info.publicKeyDetails, "RSA");
assert.ok(info.spkiDer.length > 0);
assert.equal("trusted" in info, false, "解析结果不应伪造可信状态");
assert.equal("verified" in info, false, "解析结果不应伪造验签状态");

const pemBody = Buffer.from(certificate).toString("base64").replace(/(.{64})/g, "$1\n");
const pem = `-----BEGIN CERTIFICATE-----\n${pemBody}\n-----END CERTIFICATE-----\n`;
const blocks = parsePemBlocks(pem);
assert.equal(blocks.length, 1);
assert.equal(blocks[0].label, "CERTIFICATE");
assert.deepEqual(certificateDerFromPem(pem), certificate);
assert.throws(() => parsePemBlocks("garbage\n" + pem), /无法识别/u);
assert.throws(() => parsePemBlocks("-----BEGIN CERTIFICATE-----\n%%%\n-----END CERTIFICATE-----"), /Base64/u);
assert.throws(() => certificateDerFromPem(pem + pem), /只能包含一个/u);
const multiByteFirstOidCertificate = seq(
  seq(version, integer(1), sha256Rsa, commonName("Test CA"), validity, commonName("example.test"), seq(seq(oid(2, 999, 3)), bitString(1))),
  sha256Rsa,
  bitString(1),
);
assert.equal(parseX509Certificate(multiByteFirstOidCertificate).publicKeyAlgorithm, "2.999.3");

assert.throws(() => parseDerRoot(new Uint8Array()), /为空/u);
assert.throws(() => parseDerRoot(Uint8Array.of(0x30, 0x80, 0, 0)), /不定长/u);
assert.throws(() => parseDerRoot(Uint8Array.of(0x30, 0x81, 0x01, 0x00)), /最短编码/u);
assert.throws(() => parseDerRoot(Uint8Array.of(0x30, 0x02, 0x02, 0x02, 0x01)), /长度|范围|截断/u);
assert.throws(() => parseDerRoot(concat(seq(), Uint8Array.of(0))), /多余字节/u);
assert.throws(() => parseDerRoot(new Uint8Array(1024 * 1024 + 1)), /超过/u);
let nested = integer(1);
for (let i = 0; i < 26; i += 1) nested = seq(nested);
assert.throws(() => parseDerRoot(nested), /嵌套/u);
const manyNodes = seq(...Array.from({ length: 20_001 }, () => nullValue()));
assert.throws(() => parseDerRoot(manyNodes), /节点超过/u);

assert.deepEqual(identifyMagicNumber(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)).type, "PNG");
assert.equal(identifyMagicNumber(new TextEncoder().encode("%PDF-1.7")).type, "PDF");
assert.equal(identifyMagicNumber(new TextEncoder().encode("RIFFxxxxWEBP")).type, "WebP");
assert.equal(identifyMagicNumber(Uint8Array.of(1, 2, 3)).type, "未知");

assert.equal(
  formatHexAscii(Uint8Array.of(0x41, 0x00, 0x7e, 0xff)),
  "00000000  41 00 7e ff                                      |A.~.|",
);
assert.match(formatHexAscii(new Uint8Array(32), 16), /仅显示前 16 \/ 32 字节/u);
assert.throws(() => formatHexAscii(new Uint8Array(), -1), /非负/u);

const random = secureRandomBytes(64);
assert.equal(random.length, 64);
assert.ok(random.some((byte) => byte !== 0), "安全随机结果不应稳定为全零");
assert.throws(() => secureRandomBytes(0), /1–4096/u);
assert.throws(() => secureRandomBytes(4097), /1–4096/u);
const password = secureRandomPassword(64, "abc123");
assert.equal(password.length, 64);
assert.match(password, /^[abc123]+$/u);
const unicodePassword = secureRandomPassword(12, "甲乙😀");
assert.equal(Array.from(unicodePassword).length, 12, "密码长度应按 Unicode 字符计数");
assert.ok(Array.from(unicodePassword).every((symbol) => ["甲", "乙", "😀"].includes(symbol)));
assert.throws(() => secureRandomPassword(7, "abc"), /8–256/u);
assert.throws(() => secureRandomPassword(12, "x"), /2–256/u);

console.log("security 工具校验通过：DER/PEM X.509、边界保护、Magic Number、Hex/ASCII 与 CSPRNG。 ");
