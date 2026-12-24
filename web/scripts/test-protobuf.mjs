import assert from "node:assert/strict";
import { decodeProtobufInput as decode, parseProtobuf as parse, PROTOBUF_LIMITS } from "../src/tools/protobuf-core.ts";

let passed = 0;
function test(name, run) {
  run();
  passed += 1;
  console.log(`PASS ${name}`);
}
const hex = (text, options) => parse(decode(text, "hex"), options);
const varint = (value) => {
  const result = [];
  do {
    let byte = Number(value & 127n);
    value >>= 7n;
    if (value) byte |= 128;
    result.push(byte);
  } while (value);
  return result;
};

test("official varint and string vectors; repeated fields preserve order", () => {
  const fields = hex("08 96 01 12 03 66 6f 6f 08 01");
  assert.deepEqual(fields.map((f) => f.number), [1, 2, 1]);
  assert.equal(fields[0].unsigned, "150");
  assert.equal(fields[0].rawHex, "089601");
  assert.equal(fields[1].utf8, "foo");
  assert.equal(fields[1].hex, "666f6f");
  assert.equal(fields[1].offset, 3);
  assert.equal(fields[1].byteLength, 5);
  assert.equal(fields[1].nestedAttempt, undefined);
});
test("uint64, signed and ZigZag stay exact", () => {
  const [field] = hex("08ffffffffffffffffff01");
  assert.equal(field.unsigned, "18446744073709551615");
  assert.equal(field.signed, "-1");
  assert.equal(field.zigzag, "-9223372036854775808");
  assert.equal(hex("0801")[0].zigzag, "-1");
  assert.doesNotThrow(() => JSON.stringify(field));
});
test("fixed little-endian values and floating interpretations", () => {
  assert.equal(hex("09ffffffffffffffff")[0].unsigned, "18446744073709551615");
  assert.equal(hex("0d78563412")[0].unsigned, "305419896");
  assert.equal(hex("09000000000000f03f")[0].float, "1");
  assert.equal(hex("0d0000803f")[0].float, "1");
  assert.equal(hex("0d00000080")[0].float, "-0");
  assert.equal(hex("0d0000807f")[0].float, "Infinity");
});
test("binary subarrays use the correct byte offset", () => {
  const buffer = new Uint8Array([99, 13, 1, 0, 0, 0, 99]);
  assert.equal(parse(buffer.subarray(1, 6))[0].unsigned, "1");
});
test("UTF-8 is strict, retains BOM, and is not treated as markup", () => {
  assert.equal(hex("1202c080")[0].utf8, undefined);
  assert.equal(hex("1203efbbbf")[0].utf8, "\ufeff");
  assert.equal(hex("12033c783e")[0].utf8, "<x>");
  assert.equal(hex("1200")[0].utf8, "");
});
test("nested parsing is explicit and preserves opaque payload on failure", () => {
  assert.equal(hex("1a03089601")[0].nestedAttempt, undefined);
  assert.equal(hex("1a03089601", { tryNested: true })[0].nestedAttempt.fields[0].unsigned, "150");
  assert.match(hex("1203666f6f", { tryNested: true })[0].nestedAttempt.error, /wire type/);
  assert.deepEqual(hex("1200", { tryNested: true })[0].nestedAttempt.fields, []);
});
test("legal field number endpoints and invalid tags", () => {
  assert.equal(parse(new Uint8Array([...varint(536870911n << 3n), 0]))[0].number, 536870911);
  assert.throws(() => hex("0000"), /字段号/);
  assert.throws(() => parse(new Uint8Array([...varint(536870912n << 3n), 0])), /字段号/);
  for (const bytes of ["0e", "0f"]) assert.throws(() => hex(bytes), /wire type/);
});
test("groups are rejected explicitly, including legal matched groups", () => {
  for (const bytes of ["0b0c", "0b08010c", "0c"]) assert.throws(() => hex(bytes), /group/);
});
test("truncation and uint64 overflow fail without partial success", () => {
  for (const bytes of ["80", "08", "0880", "090000", "0d0000", "1201", "1280", "12ffffffffffffffffff01"]) {
    assert.throws(() => hex(bytes), /截断|剩余数据/);
  }
  for (const bytes of ["08ffffffffffffffffff02", "088080808080808080808000", "ffffffffffffffffff02"]) {
    assert.throws(() => hex(bytes), /64 位|10 字节/);
  }
});
test("resource budgets apply across nested attempts", () => {
  assert.throws(() => hex("0801", { maxBytes: 1 }), /大小限制/);
  assert.equal(hex("0801", { maxBytes: 2, maxFields: 1 }).length, 1);
  assert.throws(() => hex("08010802", { maxFields: 1 }), /字段数/);
  assert.throws(() => hex("12020801", { tryNested: true, maxFields: 1 }), /字段数/);
  assert.throws(() => hex("1200", { tryNested: true, maxDepth: 0 }), /深度/);
  let nested = new Uint8Array();
  for (let i = 0; i < 17; i++) nested = new Uint8Array([18, nested.length, ...nested]);
  assert.throws(() => parse(nested, { tryNested: true }), /深度/);
  assert.throws(() => parse(new Uint8Array(PROTOBUF_LIMITS.maxBytes + 1)), /大小限制/);
  assert.throws(() => hex("", { maxFields: Infinity }), /maxFields/);
  assert.throws(() => hex("", { maxDepth: 17 }), /maxDepth/);
});
test("Hex and standard Base64 validation", () => {
  assert.deepEqual(decode("CJYB", "base64"), decode("08 96\n01", "hex"));
  assert.deepEqual(decode("CA==", "base64"), new Uint8Array([8]));
  for (const text of ["0", "gg", "0x08"]) assert.throws(() => decode(text, "hex"), /Hex/);
  for (const text of ["A", "AA=", "AA===", "AA-A", "AA_A", "AB==", "AAB="]) assert.throws(() => decode(text, "base64"), /Base64/);
  assert.throws(() => decode("00".repeat(PROTOBUF_LIMITS.maxBytes + 1), "hex"), /限制/);
  assert.throws(() => decode(" ".repeat(PROTOBUF_LIMITS.maxBytes * 4 + 1), "hex"), /限制/);
  assert.deepEqual(hex(""), []);
});
console.log(`\n${passed} protobuf tests passed.`);
