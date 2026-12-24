// time-core 的测试。
//
// 时区换算的错误很隐蔽：平时偏移是对的，只在夏令时切换那一小时、
// 公元前、或半小时时区上出错。这里对着已知的切换时刻逐项断言，
// 并用 Date 自身的 UTC 解析做交叉对照。

import assert from "node:assert/strict";
import {
  SAFE_MS,
  canonicalTimeZone,
  dayOfYear,
  formatHttpDate,
  formatIso,
  formatOffset,
  formatRelative,
  formatRfc2822,
  formatUtcLabel,
  isoWeek,
  isValidTimeZone,
  offsetMinutes,
  parseTimeInput,
  searchZones,
  wallTime,
  zoneLabel,
  zonedToEpoch,
} from "../src/tools/time-core.ts";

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

const T = Date.UTC(2026, 10, 7, 12, 15, 30); // 2026-11-07T12:15:30Z，周六
const ok = (r) => {
  assert.equal(r.ok, true, r.error);
  return r;
};

// ---- 偏移 ----
test("固定偏移与半小时时区", () => {
  assert.equal(offsetMinutes(T, "UTC"), 0);
  assert.equal(offsetMinutes(T, "Asia/Shanghai"), 480);
  assert.equal(offsetMinutes(T, "Asia/Kolkata"), 330);
  assert.equal(offsetMinutes(T, "Asia/Kathmandu"), 345);
  assert.equal(offsetMinutes(T, "America/St_Johns"), -210);
});
test("夏令时前后偏移", () => {
  // 纽约 2026-03-08 02:00 EST → 03:00 EDT（07:00Z）
  assert.equal(offsetMinutes(Date.UTC(2026, 2, 8, 6, 59), "America/New_York"), -300);
  assert.equal(offsetMinutes(Date.UTC(2026, 2, 8, 7, 0), "America/New_York"), -240);
  // 伦敦 2026-10-25 01:00Z 回到 GMT
  assert.equal(offsetMinutes(Date.UTC(2026, 9, 25, 0, 59), "Europe/London"), 60);
  assert.equal(offsetMinutes(Date.UTC(2026, 9, 25, 1, 0), "Europe/London"), 0);
});
test("墙上时间", () => {
  const w = wallTime(T, "Asia/Shanghai");
  assert.deepEqual([w.year, w.month, w.day, w.hour, w.minute, w.second, w.weekday], [2026, 11, 7, 20, 15, 30, 6]);
  const bc = wallTime(Date.UTC(-50, 0, 1), "UTC");
  assert.equal(bc.year, -50, "公元前用天文纪年");
});

// ---- 墙上时间 → 时刻 ----
test("zonedToEpoch 普通时刻", () => {
  const r = zonedToEpoch({ year: 2026, month: 11, day: 7, hour: 20, minute: 15, second: 30 }, "Asia/Shanghai");
  assert.deepEqual(r, { epochMs: T, gap: false, ambiguous: false, later: T });
});
test("zonedToEpoch 夏令时空档顺延", () => {
  const r = zonedToEpoch({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, "America/New_York");
  assert.equal(r.gap, true);
  assert.equal(r.epochMs, Date.UTC(2026, 2, 8, 7, 30), "02:30 不存在 → 03:30 EDT");
});
test("zonedToEpoch 回拨重叠取较早", () => {
  const r = zonedToEpoch({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, "America/New_York");
  assert.equal(r.ambiguous, true);
  assert.equal(r.later, Date.UTC(2026, 10, 1, 6, 30), "较晚那次是 01:30 EST");
  assert.equal(r.epochMs, Date.UTC(2026, 10, 1, 5, 30), "01:30 EDT 先出现");
});
test("zonedToEpoch 随机往返", () => {
  const zones = ["Asia/Shanghai", "America/New_York", "Europe/London", "Australia/Lord_Howe", "Asia/Kathmandu", "UTC"];
  let seed = 3;
  for (let i = 0; i < 400; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const ms = Date.UTC(1990, 0, 1) + (seed % 1_500_000_000) * 1000;
    for (const z of zones) {
      const w = wallTime(ms, z);
      const r = zonedToEpoch(w, z);
      // 重叠时可能取到另一次，但墙上时间必须一致。
      const back = wallTime(r.epochMs, z);
      assert.deepEqual([back.year, back.month, back.day, back.hour, back.minute, back.second], [w.year, w.month, w.day, w.hour, w.minute, w.second], `${z} ${ms}`);
      assert.equal(r.gap, false, "真实出现过的墙上时间不可能落在空档里");
      if (!r.ambiguous) assert.equal(r.epochMs, ms - (ms % 1000), `${z} ${ms} 非重叠时应唯一还原`);
    }
  }
});

// ---- 格式化 ----
test("ISO 8601 / RFC 3339", () => {
  assert.equal(formatIso(T, "UTC"), "2026-11-07T12:15:30Z");
  assert.equal(formatIso(T, "Asia/Shanghai"), "2026-11-07T20:15:30+08:00");
  assert.equal(formatIso(T + 45, "Asia/Kolkata"), "2026-11-07T17:45:30.045+05:30");
  assert.equal(formatIso(T, "America/St_Johns"), "2026-11-07T08:45:30-03:30");
  assert.equal(new Date(formatIso(T, "America/New_York")).getTime(), T, "Date 能读回");
  assert.equal(formatIso(Date.UTC(-50, 0, 1), "UTC"), "-000050-01-01T00:00:00Z");
});
test("范围外年份：RFC 2822 / HTTP-date 不输出", () => {
  const bc = Date.UTC(-50, 0, 1);
  assert.equal(formatHttpDate(bc), null);
  assert.equal(formatRfc2822(bc, "UTC"), null);
  const y50 = new Date(0);
  y50.setUTCFullYear(50, 0, 1);
  assert.equal(formatRfc2822(y50.getTime(), "UTC"), null, "两位数年份会被读成 1950");
  assert.equal(formatHttpDate(y50.getTime()), "Sat, 01 Jan 0050 00:00:00 GMT");
});
test("LMT 秒级偏移往返无损", () => {
  const t = Date.UTC(1900, 0, 1);
  const iso = formatIso(t, "Asia/Shanghai");
  assert.equal(iso, "1900-01-01T08:05:43+08:05:43");
  assert.equal(ok(parseTimeInput(iso, "UTC")).epochMs, t);
  assert.equal(formatRfc2822(t, "Asia/Shanghai"), null, "RFC 2822 偏移不能带秒");
  const w = wallTime(t, "Asia/Shanghai");
  assert.equal(zonedToEpoch(w, "Asia/Shanghai").epochMs, t);
});
test("RFC 2822 与 HTTP-date", () => {
  assert.equal(formatRfc2822(T, "Asia/Shanghai"), "Sat, 07 Nov 2026 20:15:30 +0800");
  assert.equal(formatRfc2822(T, "UTC"), "Sat, 07 Nov 2026 12:15:30 +0000");
  assert.equal(formatHttpDate(T), "Sat, 07 Nov 2026 12:15:30 GMT");
  assert.equal(formatHttpDate(T), new Date(T).toUTCString(), "与 toUTCString 一致");
  assert.equal(Date.parse(formatRfc2822(T, "America/Los_Angeles")), T);
});
test("偏移文字", () => {
  assert.equal(formatOffset(480), "+08:00");
  assert.equal(formatOffset(-210, { colon: false }), "-0330");
  assert.equal(formatOffset(0, { z: true }), "Z");
  assert.equal(formatUtcLabel(480), "UTC+8");
  assert.equal(formatUtcLabel(-210), "UTC-3:30");
  assert.equal(formatUtcLabel(0), "UTC");
});
test("ISO 周与年内第几天", () => {
  assert.deepEqual(isoWeek({ year: 2026, month: 11, day: 7 }), { year: 2026, week: 45 });
  assert.deepEqual(isoWeek({ year: 2027, month: 1, day: 1 }), { year: 2026, week: 53 });
  assert.deepEqual(isoWeek({ year: 2024, month: 12, day: 30 }), { year: 2025, week: 1 });
  assert.deepEqual(isoWeek({ year: 2021, month: 1, day: 3 }), { year: 2020, week: 53 });
  assert.equal(dayOfYear({ year: 2026, month: 11, day: 7 }), 311);
  assert.equal(dayOfYear({ year: 2024, month: 12, day: 31 }), 366);
});
test("相对时间", () => {
  assert.equal(formatRelative(T, T), "就是现在");
  assert.equal(formatRelative(T - 90_000, T), "1 分钟 30 秒前");
  assert.equal(formatRelative(T + 3 * 86_400_000 + 4 * 3_600_000, T), "3 天 4 小时后");
  assert.equal(formatRelative(T - 86_400_000 - 5000, T), "1 天前", "不相邻的单位不拼");
});

// ---- 解析 ----
test("时间戳位数自动识别", () => {
  assert.equal(ok(parseTimeInput("1794053730", "UTC")).epochMs, 1794053730000);
  assert.equal(ok(parseTimeInput("1794053730123", "UTC")).kind, "unix-ms");
  const us = ok(parseTimeInput("1794053730123456", "UTC"));
  assert.deepEqual([us.kind, us.epochMs, us.subMs], ["unix-us", 1794053730123, "456"]);
  const ns = ok(parseTimeInput("1794053730123456789", "UTC"));
  assert.deepEqual([ns.kind, ns.epochMs, ns.subMs], ["unix-ns", 1794053730123, "456789"]);
  assert.equal(ok(parseTimeInput("0", "UTC")).epochMs, 0);
  assert.equal(ok(parseTimeInput("-86400", "UTC")).epochMs, -86_400_000);
  assert.equal(ok(parseTimeInput("1794053730.5", "UTC")).epochMs, 1794053730500, "小数秒");
});
test("时间戳强制单位", () => {
  assert.equal(ok(parseTimeInput("1794053730", "UTC", "ms")).epochMs, 1794053730);
  assert.equal(ok(parseTimeInput("1000", "UTC", "us")).epochMs, 1);
  assert.equal(parseTimeInput("99999999999999999999", "UTC", "s").ok, false, "超范围");
});
test("ISO 带偏移", () => {
  assert.equal(ok(parseTimeInput("2026-11-07T12:15:30Z", "Asia/Tokyo")).epochMs, T);
  assert.equal(ok(parseTimeInput("2026-11-07T20:15:30+08:00", "UTC")).epochMs, T);
  assert.equal(ok(parseTimeInput("2026-11-07T20:15:30+0800", "UTC")).epochMs, T);
  assert.equal(ok(parseTimeInput("2026-11-07 12:15:30 UTC", "Asia/Tokyo")).epochMs, T);
  assert.equal(ok(parseTimeInput("2026-11-07T12:15:30.123456Z", "UTC")).epochMs, T + 123);
  assert.equal(ok(parseTimeInput("2026-11-07T12:15:30Z", "UTC")).kind, "iso");
});
test("无偏移按所选时区解释", () => {
  const r = ok(parseTimeInput("2026-11-07 20:15:30", "Asia/Shanghai"));
  assert.deepEqual([r.epochMs, r.kind], [T, "wall"]);
  assert.equal(ok(parseTimeInput("2026/11/07 20:15:30", "Asia/Shanghai")).epochMs, T);
  assert.equal(ok(parseTimeInput("2026-11-07", "UTC")).epochMs, Date.UTC(2026, 10, 7));
  assert.equal(ok(parseTimeInput("2026-11-7 4:15", "America/Los_Angeles")).epochMs, Date.UTC(2026, 10, 7, 12, 15));
  assert.match(ok(parseTimeInput("2026-03-08 02:30", "America/New_York")).note ?? "", /不存在/u);
  assert.match(ok(parseTimeInput("2026-11-01 01:30", "America/New_York")).note ?? "", /两次/u);
});
test("RFC 2822 / HTTP-date / RFC 850 / asctime", () => {
  assert.equal(ok(parseTimeInput("Sat, 07 Nov 2026 20:15:30 +0800", "UTC")).epochMs, T);
  assert.equal(ok(parseTimeInput("Sat, 07 Nov 2026 12:15:30 GMT", "Asia/Tokyo")).epochMs, T);
  assert.equal(ok(parseTimeInput("7 Nov 2026 07:15:30 EST", "UTC")).epochMs, T);
  assert.equal(ok(parseTimeInput("Saturday, 07-Nov-26 12:15:30 GMT", "UTC")).epochMs, T, "RFC 850 两位年份");
  assert.equal(ok(parseTimeInput("Sat Nov  7 12:15:30 2026", "UTC")).epochMs, T, "asctime");
  assert.equal(ok(parseTimeInput(formatHttpDate(T), "UTC")).epochMs, T, "自己的输出能读回");
  assert.equal(ok(parseTimeInput(formatRfc2822(T, "Asia/Kolkata"), "UTC")).epochMs, T);
});
test("超出范围不抛错", () => {
  for (const s of ["+275760-09-14T00:00:00Z", "+999999-01-01T00:00:00Z", "+275760-09-13 00:00", "-271821-04-20 12:00", "99999999999999999999999"]) {
    for (const z of ["Asia/Shanghai", "America/New_York", "Pacific/Kiritimati"]) {
      const r = parseTimeInput(s, z);
      assert.equal(r.ok, false, `${s} @ ${z}`);
      assert.match(r.error, /范围|太长/u, s);
    }
  }
  for (const s of ["8640000000000000", "-8640000000000000"]) assert.equal(parseTimeInput(s, "UTC", "ms").ok, false, `${s} ms 越界`);
  const edge = ok(parseTimeInput(String(SAFE_MS), "UTC", "ms"));
  assert.ok(Number.isFinite(offsetMinutes(edge.epochMs, "Pacific/Kiritimati")));
  assert.doesNotMatch(formatIso(edge.epochMs, "Pacific/Kiritimati"), /NaN/u);
  assert.doesNotMatch(formatIso(-SAFE_MS, "America/New_York"), /NaN/u);
});
test("负数亚毫秒向下取整", () => {
  const r = ok(parseTimeInput("-1500", "UTC", "us"));
  assert.deepEqual([r.epochMs, r.subMs], [-2, "500"]);
  const n = ok(parseTimeInput("-1794053730123456", "UTC"));
  assert.deepEqual([n.epochMs, n.subMs], [-1794053730124, "544"]);
  assert.match(parseTimeInput("1.5", "UTC", "ms").error, /只按秒/u);
});
test("紧凑日期", () => {
  const r = ok(parseTimeInput("20261107", "Asia/Shanghai"));
  assert.equal(r.kind, "unix-s", "默认仍是时间戳");
  assert.equal(r.compactAlt, "2026-11-07");
  const c = ok(parseTimeInput("20261107", "Asia/Shanghai", "auto", { preferCompactDate: true }));
  assert.deepEqual([c.epochMs, c.compact], [Date.UTC(2026, 10, 6, 16), true]);
  assert.equal(ok(parseTimeInput("202611072015", "Asia/Shanghai", "auto", { preferCompactDate: true })).epochMs, Date.UTC(2026, 10, 7, 12, 15));
  assert.equal(ok(parseTimeInput("1794053730", "UTC")).compactAlt, undefined, "10 位不提示");
  assert.equal(ok(parseTimeInput("20261399", "UTC")).compactAlt, undefined, "拆不出合法日期不提示");
  assert.equal(ok(parseTimeInput("20261107T121530Z", "UTC")).epochMs, Date.UTC(2026, 10, 7, 12, 15, 30), "ISO 基本格式");
  assert.equal(ok(parseTimeInput("20261107T2015+0800", "UTC")).epochMs, Date.UTC(2026, 10, 7, 12, 15));
});
test("闰秒、24:00 与偏移范围", () => {
  const next = Date.UTC(2016, 11, 31, 23, 59, 59) + 1000;
  assert.equal(ok(parseTimeInput("2016-12-31T23:59:60Z", "UTC")).epochMs, next);
  assert.equal(ok(parseTimeInput("Sat, 31 Dec 2016 23:59:60 GMT", "UTC")).epochMs, next, "RFC 与 ISO 一致");
  assert.equal(ok(parseTimeInput("Sat Dec 31 23:59:60 2016", "UTC")).epochMs, next, "asctime 一致");
  assert.equal(ok(parseTimeInput("2026-11-07T24:00:00Z", "UTC")).epochMs, Date.UTC(2026, 10, 8));
  assert.equal(parseTimeInput("Sat, 07 Nov 2026 24:00:00 GMT", "UTC").ok, false, "RFC 不允许 24 时");
  assert.equal(parseTimeInput("2026-11-07T12:00:00+25:99", "UTC").ok, false);
  assert.equal(parseTimeInput("Sat, 07 Nov 2026 12:00:00 +2599", "UTC").ok, false);
  assert.equal(ok(parseTimeInput("2026-11-07T20:15:30+08", "UTC")).epochMs, T, "ISO +hh");
});
test("星期、月份校验与歧义缩写", () => {
  assert.match(ok(parseTimeInput("Mon, 07 Nov 2026 12:15:30 GMT", "UTC")).note ?? "", /实际是 Sat/u);
  assert.equal(parseTimeInput("07 Novxyz 2026 12:15:30 GMT", "UTC").ok, false);
  assert.equal(ok(parseTimeInput("Saturday, 07 November 2026 12:15:30 GMT", "UTC")).epochMs, T);
  const cst = ok(parseTimeInput("Sat, 07 Nov 2026 20:15:30 CST", "Asia/Shanghai"));
  assert.equal(cst.epochMs, T, "CST 按所选时区（中国）");
  assert.match(cst.note ?? "", /CST/u);
  const date = ok(parseTimeInput("Sat Nov  7 20:15:30 CST 2026", "Asia/Shanghai"));
  assert.equal(date.epochMs, T, "Unix date 默认输出");
  assert.equal(ok(parseTimeInput("Sat Nov  7 12:15:30 UTC 2026", "Asia/Shanghai")).epochMs, T);
  assert.match(ok(parseTimeInput("07 Nov 2026 20:15:30", "Asia/Shanghai")).note ?? "", /没有写时区/u);
});
test("解析错误", () => {
  assert.match(parseTimeInput("2026-02-30", "UTC").error, /没有 30 日/u);
  assert.match(parseTimeInput("2026-13-01", "UTC").error, /月份/u);
  assert.match(parseTimeInput("2026-01-01 25:00", "UTC").error, /小时/u);
  assert.match(parseTimeInput("7 Nov 2026 12:00 XYZ", "UTC").error, /时区缩写/u);
  assert.match(parseTimeInput("明天下午", "UTC").error, /认不出/u);
  assert.deepEqual(parseTimeInput("  ", "UTC"), { ok: false, error: "" });
  assert.equal(parseTimeInput("1 Nov 2026 12:00 constructor", "UTC").ok, false, "原型链名字不当时区");
});
test("输出与解析全格式往返", () => {
  for (const z of ["UTC", "Asia/Shanghai", "America/New_York", "Asia/Kathmandu", "Pacific/Chatham"]) {
    for (const ms of [T, Date.UTC(2026, 2, 8, 7, 30), Date.UTC(1970, 0, 1), Date.UTC(2038, 0, 19, 3, 14, 8)]) {
      assert.equal(ok(parseTimeInput(formatIso(ms, z), "UTC")).epochMs, ms, `iso ${z}`);
      assert.equal(ok(parseTimeInput(formatRfc2822(ms, z), "UTC")).epochMs, ms, `2822 ${z}`);
    }
  }
});

// ---- 时区选择 ----
test("时区规范化", () => {
  assert.equal(canonicalTimeZone("asia/shanghai"), "Asia/Shanghai");
  assert.equal(canonicalTimeZone("Asia/Calcutta"), "Asia/Kolkata");
  assert.equal(canonicalTimeZone("Etc/UTC"), "UTC");
  assert.equal(canonicalTimeZone("GMT"), "UTC");
  assert.equal(canonicalTimeZone("+08:00"), null, "纯偏移不是地理时区");
  assert.equal(canonicalTimeZone("constructor"), null);
  assert.equal(canonicalTimeZone("x".repeat(100)), null);
  assert.ok(!isValidTimeZone("asia/shanghai"), "isValid 只认规范写法");
  const offs = searchZones("+05:30", T);
  assert.ok(offs.includes("Asia/Kolkata") && !offs.includes("Asia/Calcutta"), "旧名不重复出现");
});
test("时区校验与名称", () => {
  assert.ok(isValidTimeZone("Asia/Shanghai"));
  assert.ok(isValidTimeZone("UTC"));
  assert.ok(!isValidTimeZone("Mars/Olympus"));
  assert.ok(!isValidTimeZone(""));
  assert.equal(zoneLabel("America/New_York"), "纽约");
  assert.equal(zoneLabel("America/Argentina/Buenos_Aires"), "Buenos Aires");
});
test("搜索时区", () => {
  assert.equal(searchZones("纽约", T)[0], "America/New_York");
  assert.equal(searchZones("pst", T)[0], "America/Los_Angeles");
  assert.equal(searchZones("tokyo", T)[0], "Asia/Tokyo");
  assert.equal(searchZones("dj", T)[0], "Asia/Tokyo", "拼音首字母");
  assert.ok(searchZones("buenos", T).some((z) => /Buenos_Aires$/u.test(z)), "表外时区也能搜到");
  assert.ok(searchZones("UTC+8", T).includes("Asia/Shanghai"), "按偏移");
  assert.ok(searchZones("+05:30", T).includes("Asia/Kolkata"));
  assert.ok(searchZones("", T).length > 0);
  assert.ok(searchZones("utc", T).includes("UTC"));
  assert.equal(searchZones("北京 / 上海", T)[0], "Asia/Shanghai", "完整 label 也能命中");
  assert.equal(searchZones("洛杉矶 / 旧金山", T)[0], "America/Los_Angeles");
});

if (failures.length > 0) {
  console.error(failures.join("\n"));
  console.error(`time: ${passed} 通过，${failures.length} 失败`);
  process.exit(1);
}
console.log(`time 测试通过：${passed} 项`);
