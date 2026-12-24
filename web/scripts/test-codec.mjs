// codec-core 的测试。
//
// 编码错了不会报错，只会产出「看起来像对的」字符串。这里除了固定样例，
// 还拿 Node 自带的实现（Buffer、url.domainToASCII/domainToUnicode）
// 做对照，并对随机文本跑每种格式的往返。

import assert from "node:assert/strict";
import { domainToASCII, domainToUnicode } from "node:url";
import {
  CODECS,
  CodecError,
  base32ToBytes,
  bytesToBase32,
  base58ToBytes,
  bytesToBase58,
  base85ToBytes,
  bytesToBase85,
  base64ToBytes,
  bytesToBase64,
  detectCodec,
  punycodeDecode,
  punycodeEncode,
  runCodec,
} from "../src/tools/codec-core.ts";

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const enc = (id, text, v) => runCodec(id, "encode", text, v);
const dec = (id, text, v) => runCodec(id, "decode", text, v);

test("字节编码文本解码保留开头的 BOM", () => {
  for (const id of ["hex", "base64", "base32", "base58", "base85"]) {
    const codec = CODECS.find((entry) => entry.id === id);
    for (const variant of codec.variants.map((entry) => entry.value)) {
      for (const text of ["\uFEFF", "\uFEFFA", "\uFEFF\uFEFFAB"]) {
        if (variant === "z85" && Buffer.byteLength(text) % 4 !== 0) continue;
        assert.equal(dec(id, enc(id, text, variant), variant), text, `${id}/${variant}`);
      }
    }
    assert.equal(dec(id, enc(id, "\uFEFFA")), "\uFEFFA", id);
  }
});

// ---- Base32 / Base58 / Base85 ----
const bytes = (text) => new Uint8Array(Buffer.from(text));
test("base32 RFC4648 与 base32hex 标准向量", () => {
  const vectors = [
    ["", "", ""], ["f", "MY======", "CO======"],
    ["fo", "MZXQ====", "CPNG===="], ["foo", "MZXW6===", "CPNMU==="],
    ["foob", "MZXW6YQ=", "CPNMUOG="], ["fooba", "MZXW6YTB", "CPNMUOJ1"],
    ["foobar", "MZXW6YTBOI======", "CPNMUOJ1E8======"],
  ];
  for (const [plain, standard, hex] of vectors) {
    for (const [variant, encoded] of [["rfc4648", standard], ["base32hex", hex]]) {
      assert.equal(bytesToBase32(bytes(plain), variant), encoded);
      assert.deepEqual(base32ToBytes(encoded, variant), bytes(plain));
      assert.deepEqual(base32ToBytes(encoded.replace(/=+$/u, ""), variant), bytes(plain));
    }
  }
});
test("base32 拒绝错误长度、填充、字符与非零尾位", () => {
  for (const input of ["A", "AAA", "AAAAAA", "MY=====", "MY==============", "========", "MY=AAAA=", "my======", "M0======", "MY ======", "MZ======", "MZXR====", "MZXW7===", "MZXW6YR="]) {
    assert.throws(() => base32ToBytes(input), CodecError, input);
  }
});
test("base58 Bitcoin/Flickr 已知向量与前导零", () => {
  for (const [plain, bitcoin, flickr] of [["", "", ""], ["Hello World", "JxF12TrwUP45BMd", "iXf12sRWto45bmC"]]) {
    for (const [variant, encoded] of [["bitcoin", bitcoin], ["flickr", flickr]]) {
      assert.equal(bytesToBase58(bytes(plain), variant), encoded);
      assert.deepEqual(base58ToBytes(encoded, variant), bytes(plain));
    }
  }
  for (const variant of ["bitcoin", "flickr"]) {
    assert.equal(bytesToBase58(Uint8Array.of(0, 0, 1), variant), "112");
    assert.deepEqual(base58ToBytes("111", variant), Uint8Array.of(0, 0, 0));
    for (const input of ["0", "O", "I", "l", " 1", "1\n", "é", "😀"]) {
      assert.throws(() => base58ToBytes(input, variant), CodecError);
    }
  }
});
test("base85 标准向量与 Ascii85 包装", () => {
  assert.equal(bytesToBase85(bytes("Hello, world!")), "87cURD_*#TDfTZ)+T");
  assert.deepEqual(base85ToBytes(" <~87cURD_*#T\nDfTZ)+T~> "), bytes("Hello, world!"));
  assert.equal(bytesToBase85(bytes("Hello, world!"), "rfc1924"), "NM&qnZ!92pZ*pv8Ap");
  assert.deepEqual(base85ToBytes("NM&qnZ!92pZ*pv8Ap", "rfc1924"), bytes("Hello, world!"));
  const z85 = Uint8Array.of(0x86, 0x4f, 0xd2, 0x6f, 0xb5, 0x59, 0xf7, 0x5b);
  assert.equal(bytesToBase85(z85, "z85"), "HelloWorld");
  assert.deepEqual(base85ToBytes("HelloWorld", "z85"), z85);
  assert.equal(bytesToBase85(new Uint8Array(4)), "z");
  assert.deepEqual(base85ToBytes("z"), new Uint8Array(4));
  assert.deepEqual(base85ToBytes("<~~>"), new Uint8Array());
});
test("base85 拒绝截断、非法字符、溢出与 Z85 长度错误", () => {
  for (const input of ["!", "!z", "y", "v", "uuuuu", "<~!!", "!!~>", "<~!!~>x", "\u00a0!!"]) {
    assert.throws(() => base85ToBytes(input), CodecError, input);
  }
  for (const input of ["0", "~~~~~", "00 ", "00:"]) {
    assert.throws(() => base85ToBytes(input, "rfc1924"), CodecError, input);
  }
  for (const input of ["0", "0000", "#####", "0000~", "0000 "]) {
    assert.throws(() => base85ToBytes(input, "z85"), CodecError, input);
  }
  for (const length of [1, 2, 3, 5, 6, 7]) {
    assert.throws(() => bytesToBase85(new Uint8Array(length), "z85"), CodecError);
  }
});
test("新增字节接口：随机二进制、全部字节与长度边界", () => {
  let seed = 0x12345678;
  const pairs = [
    [bytesToBase32, base32ToBytes, ["rfc4648", "base32hex"]],
    [bytesToBase58, base58ToBytes, ["bitcoin", "flickr"]],
    [bytesToBase85, base85ToBytes, ["ascii85", "rfc1924", "z85"]],
  ];
  for (const [encode, decode, variants] of pairs) {
    for (const variant of variants) {
      for (const length of [...Array.from({ length: 66 }, (_, i) => i), 255, 256, 257, 1024]) {
        if (variant === "z85" && length % 4 !== 0) continue;
        const input = Uint8Array.from({ length }, (_, i) => {
          seed ^= seed << 13;
          seed ^= seed >>> 17;
          seed ^= seed << 5;
          return length === 256 ? i : seed & 255;
        });
        assert.deepEqual(decode(encode(input, variant), variant), input, `${variant}/${length}`);
      }
      assert.throws(() => encode(new Uint8Array(), "constructor"), CodecError);
      assert.throws(() => decode("", "__proto__"), CodecError);
    }
  }
});
test("新增文本接口保留 UTF-8 严格解码", () => {
  for (const id of ["base32", "base58", "base85"]) {
    assert.equal(dec(id, enc(id, "你好 😀")), "你好 😀");
  }
  for (const [id, encode, variant] of [["base32", bytesToBase32, "rfc4648"], ["base58", bytesToBase58, "bitcoin"], ["base85", bytesToBase85, "ascii85"]]) {
    assert.throws(() => dec(id, encode(Uint8Array.of(255), variant), variant), /UTF-8/u);
  }
});

// ---- Base64 ----
test("base64 中文与 emoji", () => {
  assert.equal(enc("base64", "你好，世界 🌏"), Buffer.from("你好，世界 🌏").toString("base64"));
  assert.equal(dec("base64", "5L2g5aW977yM5LiW55WMIPCfjI8="), "你好，世界 🌏");
});
test("base64 三种填充长度", () => {
  for (const s of ["a", "ab", "abc", "abcd", ""]) {
    assert.equal(enc("base64", s), Buffer.from(s).toString("base64"), s);
    assert.equal(dec("base64", enc("base64", s)), s);
  }
});
test("base64 URL 安全变体", () => {
  const bytes = new Uint8Array([0xfb, 0xff, 0xbf]);
  assert.equal(bytesToBase64(bytes), "+/+/");
  assert.equal(enc("base64", "\u{fffd}?>", "url"), Buffer.from("\u{fffd}?>").toString("base64url"));
  assert.deepEqual([...base64ToBytes("-_-_")], [...bytes], "解码认 URL 字母表");
});
test("base64 宽容解码：空白、缺填充、data: 前缀", () => {
  assert.equal(dec("base64", "5L2g\n5aW9"), "你好");
  assert.equal(dec("base64", "YQ"), "a");
  assert.equal(dec("base64", "data:text/plain;base64,YWJj"), "abc");
});
test("base64 MIME 折行", () => {
  const out = enc("base64", "x".repeat(100), "mime");
  assert.ok(out.split("\n").every((l) => l.length <= 76));
  assert.equal(dec("base64", out), "x".repeat(100));
});
test("base64 错误输入", () => {
  assert.throws(() => dec("base64", "abc!"), CodecError);
  assert.throws(() => dec("base64", "abcde"), /长度/u);
  assert.throws(() => dec("base64", "/w=="), /UTF-8/u, "0xFF 不是 UTF-8");
});

// ---- URL ----
test("url 三种模式", () => {
  assert.equal(enc("url", "a b&c=中"), "a%20b%26c%3D%E4%B8%AD");
  assert.equal(enc("url", "https://x.cn/a b?q=中", "uri"), "https://x.cn/a%20b?q=%E4%B8%AD");
  assert.equal(enc("url", "a b+c", "form"), "a+b%2Bc");
  assert.equal(dec("url", "a+b%2Bc", "form"), "a b+c");
  assert.equal(dec("url", "a+b", "component"), "a+b", "非表单模式 + 不变");
});
test("url 错误输入带位置", () => {
  assert.throws(() => dec("url", "ab%zz"), /第 3 个字符/u);
  assert.throws(() => dec("url", "%E4%B8"), CodecError);
  assert.throws(() => enc("url", "a\ud800b"), /孤立的代理项/u, "编码错误也给中文提示");
});

// ---- HTML ----
test("html 编解码", () => {
  assert.equal(enc("html", `<a href="x">'&'</a>`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  assert.equal(enc("html", "中<", "all"), "&#x4E2D;&lt;");
  assert.equal(dec("html", "&lt;b&gt; &#20013;&#x6587; &copy; &nbsp;&unknown;"), "<b> 中文 © \u00a0&unknown;");
  assert.equal(dec("html", "&#x1F600;"), "😀");
  assert.equal(dec("html", "&#0;&#xD800;&#x110000;"), "\ufffd\ufffd\ufffd");
  assert.equal(dec("html", "&constructor; &toString; &__proto__;"), "&constructor; &toString; &__proto__;", "原型链上的名字原样保留");
});

// ---- Unicode ----
test("unicode 编解码", () => {
  assert.equal(enc("unicode", "a中😀"), "a\\u4E2D\\uD83D\\uDE00");
  assert.equal(enc("unicode", "a中😀", "es6"), "a\\u4E2D\\u{1F600}");
  assert.equal(enc("unicode", "ab", "all"), "\\u0061\\u0062");
  assert.equal(dec("unicode", "a\\u4e2d\\uD83D\\uDE00\\u{1F600}\\x41"), "a中😀😀A");
  assert.equal(JSON.parse(`"${enc("unicode", "混合 text 🌏")}"`), "混合 text 🌏", "与 JSON 一致");
  assert.equal(enc("unicode", "\\u0041"), "\\\\u0041", "反斜杠转义");
  assert.equal(dec("unicode", enc("unicode", "\\u0041 中")), "\\u0041 中", "字面量 \\u 往返不变");
  assert.equal(JSON.parse(`"${enc("unicode", "a\\b 中")}"`), "a\\b 中", "与 JSON 一致（含反斜杠）");
});

// ---- Hex ----
test("hex 四种变体与宽容解码", () => {
  assert.equal(enc("hex", "中A"), "e4 b8 ad 41");
  assert.equal(enc("hex", "中A", "plain"), "e4b8ad41");
  assert.equal(enc("hex", "中A", "escape"), "\\xe4\\xb8\\xad\\x41");
  assert.equal(enc("hex", "中A", "percent"), "%E4%B8%AD%41");
  for (const s of ["e4 b8 ad 41", "E4:B8:AD:41", "0xe4,0xb8,0xad,0x41", "\\xe4\\xb8\\xad\\x41", "%E4%B8%AD%41"]) {
    assert.equal(dec("hex", s), "中A", s);
  }
  assert.throws(() => dec("hex", "e4b"), /奇数/u);
  assert.throws(() => dec("hex", "zz"), /「z」/u);
});

// ---- Punycode ----
test("punycode RFC 3492 样例", () => {
  // RFC 3492 7.1 (B) Chinese (simplified)
  assert.equal(punycodeEncode("他们为什么不说中文"), "ihqwcrb4cv8a8dqg056pqjye");
  assert.equal(punycodeDecode("ihqwcrb4cv8a8dqg056pqjye"), "他们为什么不说中文");
  assert.equal(punycodeEncode("bücher"), "bcher-kva");
  assert.equal(punycodeDecode("bcher-kva"), "bücher");
});
test("punycode 域名与 Node 对照", () => {
  for (const d of ["中文.中国", "例子.测试", "münchen.de", "bücher.example.com", "☃.net", "example.com", "日本語。jp"]) {
    assert.equal(enc("punycode", d), domainToASCII(d), d);
    assert.equal(dec("punycode", domainToASCII(d)), domainToUnicode(domainToASCII(d)), d);
  }
});
test("punycode 完整链接只转主机名", () => {
  assert.equal(enc("punycode", "https://user@中文.中国:8080/路径?q=1"), "https://user@xn--fiq228c.xn--fiqs8s:8080/路径?q=1");
  assert.equal(dec("punycode", "a.xn--fiq228c.com\nxn--fiqs8s"), "a.中文.com\n中国");
  assert.equal(enc("punycode", "user@例子.com"), `user@${domainToASCII("例子.com")}`, "不带协议的 userinfo");
  assert.equal(enc("punycode", "ｅｘａｍｐｌｅ.com"), domainToASCII("ｅｘａｍｐｌｅ.com"), "全角 ASCII 归一");
  assert.equal(enc("punycode", "ＢÜCHER.de"), domainToASCII("ＢÜCHER.de"));
});
test("punycode 错误输入", () => {
  assert.throws(() => dec("punycode", "xn--!!!"), CodecError);
});

// ---- 随机往返 ----
test("所有格式 × 变体随机往返", () => {
  const pool = ["a", "Z", " ", "&", "<", "%", "+", "\\", "\\u0041", "\\x41", "&amp;", "中", "文", "é", "😀", "🌏", "\n", "=", "/", "'", '"'];
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  for (const codec of CODECS) {
    if (codec.id === "punycode") continue; // 域名有自己的规则，另测
    const variants = codec.variants.length > 0 ? codec.variants.map((v) => v.value) : [""];
    for (const v of variants) {
      for (let n = 0; n < 200; n += 1) {
        let s = "";
        const len = rand() % 20;
        for (let i = 0; i < len; i += 1) s += pool[rand() % pool.length];
        if (codec.id === "base85" && v === "z85") s += "x".repeat((4 - Buffer.byteLength(s) % 4) % 4);
        assert.equal(dec(codec.id, enc(codec.id, s, v), v), s, `${codec.id}/${v}: ${JSON.stringify(s)}`);
      }
    }
  }
});
test("punycode label 随机往返", () => {
  const pool = ["a", "b", "1", "中", "文", "ü", "é", "日", "😀", "-"];
  let seed = 7;
  for (let n = 0; n < 300; n += 1) {
    let s = "";
    for (let i = 0; i < 1 + (n % 12); i += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      s += pool[seed % pool.length];
    }
    assert.equal(punycodeDecode(punycodeEncode(s)), s, s);
  }
});

// ---- 自动识别 ----
test("detectCodec", () => {
  assert.equal(detectCodec("xn--fiqs8s.com"), "punycode");
  assert.equal(detectCodec("\\u4e2d\\u6587"), "unicode");
  assert.equal(detectCodec("&lt;div&gt;"), "html");
  assert.equal(detectCodec("a%20b"), "url");
  assert.equal(detectCodec("e4 b8 ad"), "hex");
  assert.equal(detectCodec("5L2g5aW9"), "base64");
  assert.equal(detectCodec("hello"), null, "普通英文单词不要猜成 base64");
  assert.equal(detectCodec("你好世界"), null);
  assert.equal(detectCodec(""), null);
});

if (failures.length > 0) {
  console.error(failures.join("\n"));
  console.error(`codec: ${passed} 通过，${failures.length} 失败`);
  process.exit(1);
}
console.log(`codec 测试通过：${passed} 项`);

const { encodeBytes, decodeBytes, inspectUrl, MAX_BASE58_BYTES } = await import('../src/tools/codec-core.ts');
for (const id of ['base64', 'base32', 'base58', 'base85', 'hex']) {
  const raw = Uint8Array.of(0, 255, 128, 1);
  for (const { value } of CODECS.find(c => c.id === id).variants) {
    assert.deepEqual(decodeBytes(id, encodeBytes(id, raw, value), value), raw);
  }
}
assert.throws(() => encodeBytes('base58', new Uint8Array(MAX_BASE58_BYTES + 1)), /限制/u);
assert.deepEqual(inspectUrl('https://example.com/a?x=1&x=2&empty=&q=a+b#h').query, [['x', '1'], ['x', '2'], ['empty', ''], ['q', 'a b']]);
assert.throws(() => inspectUrl('/relative'));
assert.throws(() => decodeBytes('base58', '1'.repeat(MAX_BASE58_BYTES * 2 + 1)), /限制/u);
assert.throws(() => runCodec('base58', 'encode', 'a'.repeat(MAX_BASE58_BYTES + 1)), /限制/u);
assert.throws(() => runCodec('base58', 'decode', '1'.repeat(MAX_BASE58_BYTES * 2 + 1)), /限制/u);
for (const id of ['base64', 'base32', 'base58', 'base85', 'hex']) {
  assert.throws(() => encodeBytes(id, Uint8Array.of(1), 'unknown'), /变体/u);
  assert.throws(() => decodeBytes(id, '', 'unknown'), /变体/u);
  assert.deepEqual(decodeBytes(id, encodeBytes(id, new Uint8Array())), new Uint8Array());
}
assert.equal(encodeBytes('hex', Uint8Array.of(0, 255, 128), 'plain'), '00ff80');
assert.throws(() => runCodec('hex', 'decode', '00ff80'), /UTF-8/u);
const parsed = inspectUrl('https://user:pass@example.com:8443/a+b%20c?x=1&x=2&q=a+b&q=%2B#h+i');
assert.equal(parsed.protocol, 'https:');
assert.equal(parsed.host, 'example.com:8443');
assert.equal(parsed.pathname, '/a+b%20c');
assert.equal(parsed.hash, '#h+i');
assert.deepEqual(parsed.query, [['x', '1'], ['x', '2'], ['q', 'a b'], ['q', '+']]);
console.log('binary adapters and URL inspection passed');

// Execute the actual UI factory with a minimal DOM fixture: exercise async reads,
// variant/source changes, failures and object URL lifetime without browser globals.
const { readFile } = await import('node:fs/promises');
const ts = await import('typescript');
const core = await import('../src/tools/codec-core.ts');
const nodes = [];
class Element {
  constructor(tag, props = {}, children = []) {
    this.tag = tag; this.props = props; this.children = children;
    this.value = String(props.attrs?.value ?? ''); this.textContent = ''; this.listeners = {};
    this.classes = new Set(); this.classList = {
      contains: c => this.classes.has(c),
      toggle: (c, on) => on ? this.classes.add(c) : this.classes.delete(c),
    };
    this.checked = !!props.attrs?.checked;
    if (tag === 'select') this.value = children[0]?.value ?? '';
    nodes.push(this);
  }
  append(...children) { this.children.push(...children); if (this.tag === 'select' && !this.value) this.value = children[0]?.value ?? ''; }
  replaceChildren(...children) { this.children = children; if (this.tag === 'select') this.value = ''; }
  setAttribute() {} removeAttribute() {} closest() { return null; } focus() {} remove() {}
  addEventListener(event, fn) { this.listeners[event] = fn; }
  async fire(event) { await this.listeners[event]?.(); }
  click() { this.listeners.click?.(); }
}
const h = (tag, props, ...children) => new Element(tag, props, children);
const fixture = {
  ...core, h,
  textarea: label => h('textarea', { label }),
  field: (label, el) => h('label', {}, label, el),
  button: (label, fn) => { const el = h('button', { label }); el.addEventListener('click', fn); return el; },
  copyButton: () => h('button', {}), actions: (...els) => h('div', {}, ...els),
  errorLine: () => h('p', { error: true }), stats: () => h('p', {}),
  setStats: () => {}, showError: (el, message) => { el.textContent = message; },
};
let uiSource = await readFile(new URL('../src/tools/tools-codec.ts', import.meta.url), 'utf8');
uiSource = uiSource.replace(/^import .*;\n/gmu, '');
const compiled = ts.transpileModule(uiSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
globalThis.__codecFixture = fixture;
globalThis.window = { location: new URL('https://local.test/tools/codec') };
globalThis.history = { replaceState() {} };
globalThis.document = { body: h('body', {}) };
const { factory } = await import(`data:text/javascript,${encodeURIComponent(`const { ${Object.keys(fixture).join(', ')} } = globalThis.__codecFixture;\n${compiled}`)}`);
const controller = new AbortController();
const handle = factory({ signal: controller.signal, toast: {} });
const mode = nodes.find(n => n.props.attrs?.['aria-label'] === '数据模式');
const file = nodes.find(n => n.props.attrs?.type === 'file');
const encodedInput = nodes.find(n => n.props.label?.startsWith('编码结果'));
const variant = nodes.find(n => n.props.attrs?.['aria-label'] === '编码方式');
const download = nodes.find(n => n.props.label === '下载原始字节 (.bin)');
const selectFormat = async id => {
  const radio = nodes.find(n => n.props.attrs?.type === 'radio' && n.value === id);
  radio.checked = true; await radio.fire('change');
};
mode.value = 'binary'; await mode.fire('change');
let complete;
file.files = [{ size: 1, arrayBuffer: () => new Promise(resolve => { complete = resolve; }) }];
const pending = file.fire('change');
encodedInput.value = '/w=='; await encodedInput.fire('input');
complete(Uint8Array.of(7).buffer); await pending;
assert.equal(encodedInput.value, '/w==', 'old file read must not overwrite newer input');
assert.equal(download.disabled, false);
await selectFormat('hex');
assert.equal(download.disabled, true, 'format error invalidates download');
encodedInput.value = '00ff80'; await encodedInput.fire('input');
assert.equal(download.disabled, false);
encodedInput.value = 'xyz'; await encodedInput.fire('input');
assert.equal(download.disabled, true, 'decode failure invalidates previous bytes');
await selectFormat('base32');
encodedInput.value = 'MY======'; await encodedInput.fire('input');
assert.equal(download.disabled, false);
variant.value = 'base32hex'; await variant.fire('change');
assert.equal(encodedInput.value, 'MY======', 'variant change retains encoded source');
assert.equal(download.disabled, true, 'wrong alphabet cannot download old result');
await selectFormat('base64');
let finishFirst, finishSecond;
file.files = [{ size: 1, arrayBuffer: () => new Promise(resolve => { finishFirst = resolve; }) }];
const first = file.fire('change');
file.files = [{ size: 1, arrayBuffer: () => new Promise(resolve => { finishSecond = resolve; }) }];
const second = file.fire('change');
finishSecond(Uint8Array.of(2).buffer); await second;
finishFirst(Uint8Array.of(1).buffer); await first;
assert.equal(encodedInput.value, 'Ag==', 'latest file wins');
let readOversize = false;
await selectFormat('base58');
file.files = [{ size: MAX_BASE58_BYTES + 1, arrayBuffer: () => { readOversize = true; throw new Error('must not read'); } }];
await file.fire('change');
assert.equal(readOversize, false, 'reject large files before reading');
assert.equal(download.disabled, true);
await selectFormat('base64');
file.files = [{ size: 1, arrayBuffer: async () => { throw new Error('read failed'); } }];
await file.fire('change');
assert.equal(download.disabled, true, 'read failure cannot reuse previous bytes');
file.files = [{ size: 1, arrayBuffer: () => new Promise(resolve => { complete = resolve; }) }];
const variantPending = file.fire('change');
variant.value = 'url'; await variant.fire('change');
complete(Uint8Array.of(4).buffer); await variantPending;
assert.equal(download.disabled, true, 'variant change cancels pending read');
encodedInput.value = 'Ag=='; await encodedInput.fire('input');
let savedBlob;
const revoked = [];
const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
URL.createObjectURL = blob => { savedBlob = blob; return 'blob:fixture'; };
URL.revokeObjectURL = url => revoked.push(url);
download.click();
assert.deepEqual(new Uint8Array(await savedBlob.arrayBuffer()), Uint8Array.of(2));
file.files = [{ size: 1, arrayBuffer: () => new Promise(resolve => { complete = resolve; }) }];
const abandoned = file.fire('change');
const beforeUnmount = encodedInput.value;
handle.unmount();
complete(Uint8Array.of(3).buffer); await abandoned;
assert.equal(encodedInput.value, beforeUnmount, 'unmount prevents async updates');
assert.deepEqual(revoked, ['blob:fixture'], 'unmount revokes outstanding object URLs');
URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke;
delete globalThis.__codecFixture; delete globalThis.window; delete globalThis.history; delete globalThis.document;
console.log('codec UI state, async races, download bytes and cleanup passed');
