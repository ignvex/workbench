// 二维码识别核心逻辑的测试：内容分类、URL 风险、WIFI 解析、二值化与坐标换算。
//
// 为什么重点测这些：识别本身交给浏览器，出错的地方往往在「识别之后」——
// 一个漏判的 userinfo 混淆或 javascript: 链接，就会让用户在毫无提示的情况下点开。

import assert from "node:assert/strict";
import {
  adaptiveThreshold,
  analyzeUrl,
  applyFilter,
  classifyContent,
  fitSize,
  hostToUnicode,
  isInternalHost,
  mapPointBack,
  mergeResults,
  otsuThreshold,
  parseKeyValues,
  parseWifi,
  punycodeDecode,
  revealInvisible,
  schemeOf,
  thresholdGray,
  toGray,
  utf8ByteLength,
  worstLevel,
} from "../src/tools/qr-scan-core.ts";

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failures.push(`${name}\n    ${error instanceof Error ? error.message : String(error)}`);
  }
}

const codes = (risks) => risks.map((r) => r.code);
const hasRisk = (raw, code) => codes(classifyContent(raw).risks).includes(code);

// ---- URL 分类与风险 ----

test("普通 https 链接：可打开、无风险", () => {
  const c = classifyContent("https://example.com/path?q=1");
  assert.equal(c.kind, "url");
  assert.equal(c.url?.openable, true);
  assert.equal(c.url?.host, "example.com");
  assert.deepEqual(c.risks, []);
  assert.equal(worstLevel(c.risks), null);
});

test("http 明文提示", () => {
  const c = classifyContent("http://example.com/");
  assert.equal(c.url?.openable, true);
  assert.ok(codes(c.risks).includes("insecure"));
});

test("userinfo 混淆：真实主机是 @ 后面的", () => {
  const c = classifyContent("https://good.com@evil.com/login");
  assert.equal(c.url?.host, "evil.com");
  assert.ok(codes(c.risks).includes("userinfo"));
  assert.equal(worstLevel(c.risks), "danger");
  const risk = c.risks.find((r) => r.code === "userinfo");
  assert.match(risk?.message ?? "", /evil\.com/);
});

test("userinfo 带密码也能识别", () => {
  assert.ok(hasRisk("https://www.bank.com:secret@203.0.113.9/", "userinfo"));
});

test("xn-- punycode 域名：解码显示并提示", () => {
  // аpple.com，首字母是西里尔 а（U+0430）
  const c = classifyContent("https://xn--pple-43d.com/");
  assert.equal(c.url?.host, "xn--pple-43d.com");
  assert.equal(c.url?.hostUnicode, "\u0430pple.com");
  assert.ok(codes(c.risks).includes("punycode"));
  assert.ok(codes(c.risks).includes("mixed-script"));
  assert.equal(worstLevel(c.risks), "danger");
});

test("直接写 Unicode 域名也会被转成 xn-- 再检查", () => {
  const c = classifyContent("https://p\u0430ypal.com/");
  assert.ok(c.url?.host.startsWith("xn--"));
  assert.ok(codes(c.risks).includes("mixed-script"));
});

test("整段西里尔仿冒拉丁（单一字母表）", () => {
  // аррӏе = а р р ӏ е 全部西里尔
  const c = classifyContent("https://\u0430\u0440\u0440\u04cf\u0435.com/");
  assert.ok(codes(c.risks).includes("lookalike"), codes(c.risks).join(","));
});

test("正常中文域名只提示 punycode，不报混用", () => {
  const c = classifyContent("https://例子.中国/");
  assert.ok(codes(c.risks).includes("punycode"));
  assert.ok(!codes(c.risks).includes("mixed-script"));
  assert.ok(!codes(c.risks).includes("lookalike"));
  assert.equal(c.url?.hostUnicode, "例子.中国");
});

test("IP 主机", () => {
  const c = classifyContent("https://203.0.113.5/x");
  assert.ok(codes(c.risks).includes("ip-host"));
  assert.ok(!codes(c.risks).includes("internal-host"));
});

test("十六进制 / 整数写法的 IP 被识破", () => {
  const a = analyzeUrl("http://0x7f.1/");
  assert.equal(a?.host, "127.0.0.1");
  assert.ok(codes(a?.risks ?? []).includes("ip-obfuscated"));
  assert.ok(codes(a?.risks ?? []).includes("internal-host"));
  const b = analyzeUrl("http://3232235777/");
  assert.equal(b?.host, "192.168.1.1");
  assert.ok(codes(b?.risks ?? []).includes("ip-obfuscated"));
});

test("把点分 IP 藏进 path 不能绕过非常规写法检测", () => {
  for (const url of ["http://0x7f.1/127.0.0.1", "http://0x7f.1/?h=127.0.0.1", "http://u:127.0.0.1@0x7f.1/"]) {
    assert.ok(codes(analyzeUrl(url)?.risks ?? []).includes("ip-obfuscated"), url);
  }
  // 正常点分写法（带端口、带 userinfo）不误报。
  for (const url of ["http://127.0.0.1:8080/x", "http://a@192.168.1.1/"]) {
    assert.ok(!codes(analyzeUrl(url)?.risks ?? []).includes("ip-obfuscated"), url);
  }
});

test("内网地址", () => {
  for (const url of [
    "http://192.168.1.1/",
    "http://10.0.0.8/",
    "http://172.20.1.1/",
    "http://127.0.0.1:8080/",
    "http://localhost/",
    "http://nas.local/",
    "http://router/",
    "http://[::1]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
  ]) {
    assert.ok(hasRisk(url, "internal-host"), url);
  }
  assert.ok(!hasRisk("https://172.32.0.1/", "internal-host"));
  assert.ok(!hasRisk("https://example.com/", "internal-host"));
  assert.equal(isInternalHost("[::ffff:7f00:1]"), true);
  assert.equal(isInternalHost("8.8.8.8"), false);
});

test("javascript: 不可打开且为危险", () => {
  const c = classifyContent("javascript:alert(document.cookie)");
  assert.equal(c.kind, "url");
  assert.equal(c.url?.openable, false);
  assert.ok(codes(c.risks).includes("dangerous-scheme"));
  assert.equal(worstLevel(c.risks), "danger");
});

test("大小写与夹带空白的 javascript: 也被识别", () => {
  for (const raw of ["  JavaScript:alert(1)", "java\tscript:alert(1)", "jav\nascript:alert(1)", "\u0001javascript:x"]) {
    assert.equal(schemeOf(raw), "javascript", JSON.stringify(raw));
    const c = classifyContent(raw);
    assert.equal(c.url?.openable, false, JSON.stringify(raw));
    assert.ok(codes(c.risks).includes("dangerous-scheme"), JSON.stringify(raw));
  }
});

test("data: / file: / vbscript: 都不可打开", () => {
  for (const raw of ["data:text/html,<script>alert(1)</script>", "file:///etc/passwd", "vbscript:msgbox(1)"]) {
    const c = classifyContent(raw);
    assert.equal(c.url?.openable ?? false, false, raw);
    assert.ok(codes(c.risks).includes("dangerous-scheme"), raw);
  }
});

test("超长链接", () => {
  assert.ok(hasRisk(`https://example.com/?d=${"a".repeat(2100)}`, "long-url"));
});

test("反斜杠与端口", () => {
  assert.ok(hasRisk("https://example.com\\@evil.com/", "backslash"));
  assert.ok(hasRisk("https://example.com:8443/", "port"));
});

test("主域名近似提取", () => {
  assert.equal(analyzeUrl("https://a.b.c.example.co.uk/")?.registrable, "example.co.uk");
  assert.equal(analyzeUrl("https://login.example.com.evil.cn/")?.registrable, "evil.cn");
  assert.equal(analyzeUrl("https://example.com/")?.registrable, "example.com");
});

test("App 跳转链接不可打开", () => {
  const c = classifyContent("weixin://dl/business/?t=abc");
  assert.equal(c.kind, "app-link");
  assert.equal(c.url?.openable, false);
});

test("带冒号的普通文本不被当成链接", () => {
  const c = classifyContent("备注:明天开会");
  assert.equal(c.kind, "text");
  const d = classifyContent("Note: hello world");
  assert.equal(d.kind, "text");
});

test("裸域名提示", () => {
  const c = classifyContent("www.example.com/path");
  assert.equal(c.kind, "text");
  assert.ok(codes(c.risks).includes("bare-domain"));
});

// ---- WIFI ----

test("WIFI 基本解析", () => {
  const w = parseWifi("WIFI:T:WPA;S:MyHome;P:pa55word;H:true;;");
  assert.deepEqual(w, { ssid: "MyHome", security: "WPA", password: "pa55word", hidden: true });
});

test("WIFI 转义 \\; \\: \\\\ \\,", () => {
  const w = parseWifi("WIFI:S:My\\;Net\\:5G;T:WPA;P:a\\;b\\:c\\\\d\\,e;;");
  assert.equal(w?.ssid, "My;Net:5G");
  assert.equal(w?.password, "a;b:c\\d,e");
  assert.equal(w?.hidden, false);
});

test("WIFI 字段顺序任意、无密码", () => {
  const w = parseWifi("WIFI:S:Cafe;T:nopass;;");
  assert.equal(w?.security, "NOPASS");
  assert.equal(w?.password, "");
  const c = classifyContent("WIFI:S:Cafe;T:nopass;;");
  assert.equal(c.kind, "wifi");
  assert.ok(codes(c.risks).includes("open-wifi"));
});

test("WIFI 密码字段默认遮挡", () => {
  const c = classifyContent("WIFI:T:WEP;S:Old;P:12345;;");
  const pw = c.fields.find((f) => f.label === "密码");
  assert.equal(pw?.value, "12345");
  assert.equal(pw?.secret, true);
  assert.ok(codes(c.risks).includes("wep"));
});

test("WIFI 带引号的 SSID 与小写前缀", () => {
  const w = parseWifi('wifi:S:"Quoted";T:WPA;P:"x";;');
  assert.equal(w?.ssid, "Quoted");
  assert.equal(w?.password, "x");
});

test("parseKeyValues 支持多值", () => {
  const m = parseKeyValues("N:Doe,John;TEL:123;TEL:456;;");
  assert.deepEqual(m.get("TEL"), ["123", "456"]);
  assert.deepEqual(m.get("N"), ["Doe,John"]);
});

// ---- 其他类型 ----

test("otpauth：提示 2FA 密钥并遮挡 secret", () => {
  const c = classifyContent("otpauth://totp/GitHub:alice?secret=JBSWY3DPEHPK3PXP&issuer=GitHub&digits=6");
  assert.equal(c.kind, "otpauth");
  assert.ok(codes(c.risks).includes("otp-secret"));
  assert.equal(worstLevel(c.risks), "danger");
  const secret = c.fields.find((f) => f.label === "密钥");
  assert.equal(secret?.value, "JBSWY3DPEHPK3PXP");
  assert.equal(secret?.secret, true);
  assert.equal(c.fields.find((f) => f.label === "账号")?.value, "alice");
  assert.equal(c.fields.find((f) => f.label === "服务方")?.value, "GitHub");
});

test("otpauth issuer 不一致", () => {
  const c = classifyContent("otpauth://totp/Google:bob?secret=ABC&issuer=Evil");
  assert.ok(codes(c.risks).includes("otp-issuer-mismatch"));
});

test("mailto / tel / sms", () => {
  const m = classifyContent("mailto:a@example.com?subject=Hi&bcc=spy@example.net");
  assert.equal(m.kind, "email");
  assert.equal(m.fields[0]?.value, "a@example.com");
  assert.ok(codes(m.risks).includes("bcc"));

  const t = classifyContent("tel:+86-10-1234-5678");
  assert.equal(t.kind, "tel");
  assert.equal(t.fields[0]?.value, "+86-10-1234-5678");
  assert.ok(hasRisk("tel:*21*123#", "ussd"));

  const s = classifyContent("SMSTO:10086:CXLL");
  assert.equal(s.kind, "sms");
  assert.equal(s.fields[0]?.value, "10086");
  assert.equal(s.fields[1]?.value, "CXLL");
  const s2 = classifyContent("sms:+15551234?body=hello%20there");
  assert.equal(s2.fields[1]?.value, "hello there");
});

test("vCard 与 MECARD", () => {
  const v = classifyContent("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:张三\r\nTEL;TYPE=CELL:13800000000\r\nNOTE:a\\, b\\nc\r\nEND:VCARD");
  assert.equal(v.kind, "contact");
  assert.equal(v.fields.find((f) => f.label === "姓名")?.value, "张三");
  assert.equal(v.fields.find((f) => f.label === "电话")?.value, "13800000000");
  assert.equal(v.fields.find((f) => f.label === "备注")?.value, "a, b\nc");

  const m = classifyContent("MECARD:N:Doe\\,John;TEL:123;EMAIL:j@example.com;;");
  assert.equal(m.kind, "contact");
  assert.equal(m.fields.find((f) => f.label === "姓名")?.value, "Doe,John");
});

test("纯文本", () => {
  const c = classifyContent("你好，世界");
  assert.equal(c.kind, "text");
  assert.deepEqual(c.risks, []);
});

test("双向控制字符与零宽字符", () => {
  const raw = "invoice\u202Etxt.exe";
  assert.ok(hasRisk(raw, "bidi"));
  assert.equal(revealInvisible(raw), "invoice⟨U+202E⟩txt.exe");
  assert.ok(hasRisk("pay\u200Bpal", "zero-width"));
  assert.ok(hasRisk("乱码\uFFFD", "encoding"));
});

test("utf8 字节长度", () => {
  assert.equal(utf8ByteLength("abc"), 3);
  assert.equal(utf8ByteLength("中文"), 6);
  assert.equal(utf8ByteLength("😀"), 4);
});

// ---- punycode ----

test("punycode 解码已知值", () => {
  assert.equal(punycodeDecode("fsqu00a"), "例子");
  assert.equal(punycodeDecode("fiqs8s"), "中国");
  assert.equal(punycodeDecode("mnchen-3ya"), "münchen");
  assert.equal(hostToUnicode("xn--fsqu00a.xn--fiqs8s"), "例子.中国");
  assert.equal(hostToUnicode("xn--!!.com"), "xn--!!.com");
});

// ---- 去重 ----

test("按 rawValue 去重并累计处理方式", () => {
  const merged = [];
  const p = [{ x: 0, y: 0 }];
  assert.equal(mergeResults(merged, [{ rawValue: "A", format: "qr_code", cornerPoints: p }], "原图"), 1);
  assert.equal(
    mergeResults(
      merged,
      [
        { rawValue: "A", format: "qr_code", cornerPoints: [{ x: 9, y: 9 }] },
        { rawValue: "B", format: "qr_code", cornerPoints: p },
        { rawValue: "B", format: "qr_code", cornerPoints: p },
      ],
      "反色",
    ),
    1,
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0].steps, ["原图", "反色"]);
  assert.deepEqual(merged[0].cornerPoints, [{ x: 0, y: 0 }]);
  assert.deepEqual(merged[1].steps, ["反色"]);
});

// ---- 尺寸与坐标 ----

test("fitSize 缩小大图、放大小图", () => {
  assert.deepEqual(fitSize(4000, 3000), { width: 1600, height: 1200, scale: 0.4 });
  assert.deepEqual(fitSize(300, 200), { width: 900, height: 600, scale: 3 });
  assert.equal(fitSize(1000, 800).scale, 1);
  // 极端长条：不突破上限
  const strip = fitSize(1500, 100);
  assert.ok(strip.width <= 1600);
});

test("mapPointBack 与旋转约定一致", () => {
  // 原图 w=100 h=50 上的点 (10, 20)
  const w = 100;
  const hh = 50;
  const p = { x: 10, y: 20 };
  // 顺时针 90°：画布宽 h，(x,y) -> (h - y, x)
  const r90 = { x: hh - p.y, y: p.x };
  assert.deepEqual(mapPointBack(r90, 90, w, hh, 1), p);
  const r180 = { x: w - p.x, y: hh - p.y };
  assert.deepEqual(mapPointBack(r180, 180, w, hh, 1), p);
  // 270°：(x,y) -> (y, w - x)
  const r270 = { x: p.y, y: w - p.x };
  assert.deepEqual(mapPointBack(r270, 270, w, hh, 1), p);
  assert.deepEqual(mapPointBack({ x: 20, y: 40 }, 0, w, hh, 2), { x: 10, y: 20 });
});

// ---- 二值化 ----

function rgbaFromGray(values) {
  const out = new Uint8ClampedArray(values.length * 4);
  values.forEach((v, i) => {
    out[i * 4] = v;
    out[i * 4 + 1] = v;
    out[i * 4 + 2] = v;
    out[i * 4 + 3] = 255;
  });
  return out;
}

test("toGray 使用亮度权重", () => {
  const g = toGray(new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 200, 200, 200, 255]));
  assert.deepEqual([...g], [76, 150, 29, 200]);
});

test("Otsu 把双峰分开", () => {
  const gray = new Uint8ClampedArray([30, 35, 40, 32, 200, 210, 205, 220]);
  const t = otsuThreshold(gray);
  assert.ok(t >= 40 && t < 200, `阈值 ${t}`);
  assert.deepEqual([...thresholdGray(gray, t)], [0, 0, 0, 0, 255, 255, 255, 255]);
});

test("Otsu 低对比也能分开", () => {
  const gray = new Uint8ClampedArray([120, 122, 121, 140, 141, 139]);
  assert.deepEqual([...thresholdGray(gray, otsuThreshold(gray))], [0, 0, 0, 255, 255, 255]);
});

test("自适应二值化抗渐变光照", () => {
  // 一行 8 像素，亮度从左到右递增，中间各有一个比邻域暗的「模块」。
  // 全局阈值会把左半边全判成黑，局部阈值只判出暗点。
  const gray = new Uint8ClampedArray([60, 20, 60, 70, 180, 140, 190, 200]);
  const out = adaptiveThreshold(gray, 8, 1, 1, 7);
  assert.equal(out[1], 0);
  assert.equal(out[5], 0);
  assert.equal(out[0], 255);
  assert.equal(out[7], 255);
  const global = thresholdGray(gray, otsuThreshold(gray));
  assert.equal(global[0], 0, "对照：全局阈值把亮背景也判成黑");
});

test("自适应二值化不掏空大块实心深色", () => {
  // 40×40 白底，中间 24×24 实心黑块；半径 4 远小于黑块，旧实现会把块心判成白。
  const w = 40;
  const gray = new Uint8ClampedArray(w * w).fill(230);
  for (let y = 8; y < 32; y += 1) for (let x = 8; x < 32; x += 1) gray[y * w + x] = 15;
  const out = adaptiveThreshold(gray, w, w, 4, 7);
  let whiteInside = 0;
  for (let y = 8; y < 32; y += 1) for (let x = 8; x < 32; x += 1) if (out[y * w + x] !== 0) whiteInside += 1;
  assert.equal(whiteInside, 0, "黑块内部应全黑");
  assert.equal(out[0], 255, "白底仍为白");
});

test("applyFilter 反色与 alpha", () => {
  const rgba = rgbaFromGray([0, 255]);
  rgba[7] = 0; // 第二个像素透明
  applyFilter(rgba, 2, 1, "invert");
  assert.deepEqual([...rgba], [255, 255, 255, 255, 0, 0, 0, 255]);

  const b = rgbaFromGray([10, 20, 230, 240]);
  applyFilter(b, 2, 2, "invert-otsu");
  assert.deepEqual([b[0], b[4], b[8], b[12]], [255, 255, 0, 0]);
});

// ---- 汇总 ----

if (failures.length > 0) {
  console.error(`二维码识别测试失败 ${failures.length} 项（通过 ${passed} 项）：`);
  for (const f of failures) console.error(`- ${f}`);
  process.exit(1);
}
console.log(`二维码识别测试通过：${passed} 项。`);
