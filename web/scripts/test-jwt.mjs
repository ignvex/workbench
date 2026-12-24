// jwt-core 的单元测试。
//
// 用 Node 自带的 crypto.subtle 现场签出 token 再验——这样测试不依赖
// 任何外部样例，也能顺带确认 r||s 签名格式与 WebCrypto 的约定一致。

import assert from "node:assert/strict";
import {
  JwtDecodeError,
  analyzeTimes,
  base64UrlEncode,
  decodeJwt,
  formatDuration,
  normalizeToken,
  parsePublicKey,
  verifyJws,
} from "../src/tools/jwt-core.ts";

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const b64url = (s) => base64UrlEncode(enc.encode(s));
const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push([name, true]);
  } catch (e) {
    results.push([name, false]);
    console.error(`✗ ${name}\n  ${e?.stack ?? e}`);
  }
}

async function sign(header, payload, signer) {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = signer ? new Uint8Array(await signer(enc.encode(input))) : new Uint8Array();
  return `${input}.${base64UrlEncode(sig)}`;
}

function toPem(der) {
  const b64 = Buffer.from(der).toString("base64").match(/.{1,64}/g).join("\n");
  return `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----`;
}

const PAYLOAD = { sub: "1234567890", name: "张三", iat: 1_700_000_000 };

// ---- 解码 ----

await test("解码标准 HS256 token", async () => {
  // 结构同 jwt.io 的经典示例；现场拼出来而不硬编码，免得被密钥扫描误报。
  const t = `${b64url('{"alg":"HS256","typ":"JWT"}')}.${b64url(
    '{"sub":"1234567890","name":"John Doe","iat":1516239022}',
  )}.${base64UrlEncode(new Uint8Array(32).fill(7))}`;
  const d = decodeJwt(t);
  assert.equal(d.kind, "jws");
  assert.equal(d.alg, "HS256");
  assert.deepEqual(d.header, { alg: "HS256", typ: "JWT" });
  assert.equal(d.payload.name, "John Doe");
  assert.equal(d.signature.length, 32);
  assert.ok(d.payloadJson.includes('\n  "sub"'));
});

await test("UTF-8 payload 正确解码", async () => {
  const t = await sign({ alg: "none" }, PAYLOAD);
  assert.equal(decodeJwt(t).payload.name, "张三");
});

await test("去掉 Bearer 前缀与空白", async () => {
  const t = await sign({ alg: "none" }, PAYLOAD);
  const messy = `  Bearer ${t.slice(0, 10)}\n  ${t.slice(10)}  `;
  assert.equal(normalizeToken(messy), t);
  assert.equal(normalizeToken(`bearer ${t}`), t);
  assert.equal(decodeJwt(messy).payload.sub, "1234567890");
});

function expectSegment(token, segment, pattern) {
  assert.throws(
    () => decodeJwt(token),
    (e) => e instanceof JwtDecodeError && e.segment === segment && pattern.test(e.message),
  );
}

await test("错误段定位：段数不对", async () => {
  expectSegment("abc.def", "token", /实际是 2 段/);
  expectSegment("a.b.c.d", "token", /实际是 4 段/);
  expectSegment("", "token", /为空/);
});

await test("错误段定位：header 非 base64url", async () => {
  expectSegment("ab$c.eyJ9.sig", "header", /base64url/);
});

await test("错误段定位：payload 非 JSON", async () => {
  expectSegment(`${b64url('{"alg":"HS256"}')}.${b64url("not json")}.c2ln`, "payload", /JSON/);
});

await test("错误段定位：header 不是对象", async () => {
  expectSegment(`${b64url("[1]")}.${b64url("{}")}.c2ln`, "header", /对象/);
});

await test("错误段定位：signature 非法", async () => {
  expectSegment(`${b64url('{"alg":"HS256"}')}.${b64url("{}")}.a+b/`, "signature", /标准 Base64/);
});

await test("识别 JWE（5 段）", async () => {
  const d = decodeJwt(`${b64url('{"alg":"RSA-OAEP","enc":"A256GCM"}')}.a.b.c.d`);
  assert.equal(d.kind, "jwe");
  assert.equal(d.header?.enc, "A256GCM");
});

// ---- 时间 ----

await test("时间状态：有效 / 已过期 / 尚未生效", async () => {
  const now = 1_700_000_000;
  const valid = analyzeTimes({ exp: now + 3 * 3600, nbf: now - 10, iat: now - 60 }, now);
  assert.equal(valid.status, "valid");
  assert.equal(valid.claims.find((c) => c.name === "exp").relative, "3 小时后过期");
  assert.equal(valid.claims.find((c) => c.name === "iat").relative, "1 分钟前签发");

  const expired = analyzeTimes({ exp: now - 2 * 86400 }, now);
  assert.equal(expired.status, "expired");
  assert.equal(expired.claims[0].relative, "已过期 2 天");

  // exp 恰好等于 now 已算过期（RFC 7519：当前时间必须早于 exp）。
  assert.equal(analyzeTimes({ exp: now }, now).status, "expired");

  const notYet = analyzeTimes({ nbf: now + 120 }, now);
  assert.equal(notYet.status, "not-yet");
  assert.equal(notYet.claims[0].relative, "2 分钟后生效");

  const bad = analyzeTimes({ exp: "tomorrow" }, now);
  assert.equal(bad.status, "unknown");
  assert.equal(bad.claims[0].seconds, null);

  assert.equal(analyzeTimes({ sub: "x" }, now).claims.length, 0);
  assert.equal(formatDuration(0), "0 秒");
});

// ---- 验签 ----

await test("HS256 验签通过 / 错误密钥失败", async () => {
  const secret = "my-secret-key";
  const key = await subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const t = await sign({ alg: "HS256", typ: "JWT" }, PAYLOAD, (d) => subtle.sign("HMAC", key, d));
  const d = decodeJwt(t);

  assert.equal((await verifyJws(d, { kind: "secret", secret, base64: false })).status, "valid");
  assert.equal((await verifyJws(d, { kind: "secret", secret: "wrong", base64: false })).status, "invalid");

  // base64 密钥：同一串字节以 base64 输入也应通过。
  const b64Secret = Buffer.from(secret).toString("base64");
  assert.equal((await verifyJws(d, { kind: "secret", secret: b64Secret, base64: true })).status, "valid");

  // 篡改 payload 后应失败。
  const [h, , s] = t.split(".");
  const tampered = decodeJwt(`${h}.${b64url(JSON.stringify({ ...PAYLOAD, name: "李四" }))}.${s}`);
  assert.equal((await verifyJws(tampered, { kind: "secret", secret, base64: false })).status, "invalid");
});

await test("HS512 验签", async () => {
  const key = await subtle.importKey("raw", enc.encode("k"), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const t = await sign({ alg: "HS512" }, PAYLOAD, (d) => subtle.sign("HMAC", key, d));
  assert.equal((await verifyJws(decodeJwt(t), { kind: "secret", secret: "k", base64: false })).status, "valid");
});

await test("ES256 验签（PEM 与 JWK）/ 错误公钥失败", async () => {
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const t = await sign({ alg: "ES256" }, PAYLOAD, (d) =>
    subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, d),
  );
  const d = decodeJwt(t);
  assert.equal(d.signature.length, 64);

  const pem = toPem(await subtle.exportKey("spki", pair.publicKey));
  assert.equal(parsePublicKey(pem).curve, "P-256");
  assert.equal((await verifyJws(d, { kind: "public", text: pem })).status, "valid");

  const jwk = await subtle.exportKey("jwk", pair.publicKey);
  // 导出的 JWK 带 key_ops / ext，验证这些字段不会干扰导入。
  assert.equal((await verifyJws(d, { kind: "public", text: JSON.stringify(jwk) })).status, "valid");

  const other = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const otherPem = toPem(await subtle.exportKey("spki", other.publicKey));
  assert.equal((await verifyJws(d, { kind: "public", text: otherPem })).status, "invalid");

  // 曲线不对要提示，而不是笼统失败。
  const p384 = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign", "verify"]);
  const r = await verifyJws(d, { kind: "public", text: toPem(await subtle.exportKey("spki", p384.publicKey)) });
  assert.equal(r.status, "mismatch");
  assert.match(r.message, /P-256/);
});

await test("RS256 与 PS256 验签", async () => {
  const params = { modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
  const rs = await subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", ...params }, true, ["sign", "verify"]);
  const t1 = await sign({ alg: "RS256" }, PAYLOAD, (d) => subtle.sign("RSASSA-PKCS1-v1_5", rs.privateKey, d));
  const pem = toPem(await subtle.exportKey("spki", rs.publicKey));
  assert.equal((await verifyJws(decodeJwt(t1), { kind: "public", text: pem })).status, "valid");

  const ps = await subtle.generateKey({ name: "RSA-PSS", ...params }, true, ["sign", "verify"]);
  const t2 = await sign({ alg: "PS256" }, PAYLOAD, (d) =>
    subtle.sign({ name: "RSA-PSS", saltLength: 32 }, ps.privateKey, d),
  );
  const jwk = JSON.stringify(await subtle.exportKey("jwk", ps.publicKey));
  assert.equal((await verifyJws(decodeJwt(t2), { kind: "public", text: jwk })).status, "valid");

  // 算法混淆：alg=HS256 却提供 RSA 公钥。
  const hsKey = await subtle.importKey("raw", enc.encode(pem), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const forged = await sign({ alg: "HS256" }, PAYLOAD, (d) => subtle.sign("HMAC", hsKey, d));
  assert.equal((await verifyJws(decodeJwt(forged), { kind: "public", text: pem })).status, "mismatch");
  // 反过来：RS256 token 配 HMAC 密钥。
  assert.equal(
    (await verifyJws(decodeJwt(t1), { kind: "secret", secret: "x", base64: false })).status,
    "mismatch",
  );
  // EC 公钥配 RS256。
  const ec = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const ecPem = toPem(await subtle.exportKey("spki", ec.publicKey));
  assert.equal((await verifyJws(decodeJwt(t1), { kind: "public", text: ecPem })).status, "mismatch");
});

await test("EdDSA 验签（Node 支持 Ed25519）", async () => {
  const pair = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const t = await sign({ alg: "EdDSA" }, PAYLOAD, (d) => subtle.sign("Ed25519", pair.privateKey, d));
  const pem = toPem(await subtle.exportKey("spki", pair.publicKey));
  assert.equal(parsePublicKey(pem).keyType, "OKP");
  assert.equal((await verifyJws(decodeJwt(t), { kind: "public", text: pem })).status, "valid");
});

await test("alg none 永不通过", async () => {
  for (const alg of ["none", "None", "NONE"]) {
    const t = await sign({ alg }, PAYLOAD);
    const r = await verifyJws(decodeJwt(t), { kind: "secret", secret: "x", base64: false });
    assert.equal(r.status, "alg-none");
  }
  // 即便签名段非空也一样。
  const t = `${b64url('{"alg":"none"}')}.${b64url("{}")}.c2ln`;
  assert.equal((await verifyJws(decodeJwt(t), { kind: "public", text: "" })).status, "alg-none");
  // 缺少 alg 同样拒绝。
  const noAlg = `${b64url('{"typ":"JWT"}')}.${b64url("{}")}.c2ln`;
  assert.equal((await verifyJws(decodeJwt(noAlg), { kind: "secret", secret: "x", base64: false })).status, "alg-none");
});

await test("公钥格式错误给出明确提示", async () => {
  assert.throws(() => parsePublicKey("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"), /私钥/);
  assert.throws(() => parsePublicKey("-----BEGIN RSA PUBLIC KEY-----\nAAAA\n-----END RSA PUBLIC KEY-----"), /PKCS#1/);
  assert.throws(() => parsePublicKey('{"keys":[]}'), /JWKS/);
  assert.throws(() => parsePublicKey('{"kty":"EC","crv":"P-256","x":"a","y":"b","d":"c"}'), /私钥/);
  assert.throws(() => parsePublicKey("hello"), /无法识别/);
});

await test("无 crypto.subtle 时返回 unsupported", async () => {
  const t = await sign({ alg: "HS256" }, PAYLOAD, async () => new Uint8Array(32));
  // 显式传 undefined 会走默认参数，所以用 null 模拟非安全上下文里 subtle 缺失。
  const r2 = await verifyJws(decodeJwt(t), { kind: "secret", secret: "x", base64: false }, null);
  assert.equal(r2.status, "unsupported");
});

const failed = results.filter(([, ok]) => !ok);
for (const [name, ok] of results) console.log(`${ok ? "✓" : "✗"} ${name}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) process.exit(1);
