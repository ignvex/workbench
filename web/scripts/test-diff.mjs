// 文本对比核心逻辑的测试。
//
// 为什么需要它：diff 算法错了不会报错，只会给出「看起来像对的」结果——
// 多一行少一行、hunk 头数字差一，用户复制出去的补丁就应用不上。
// 这里除了逐项断言，还用随机输入对照一个独立的 LCS 动态规划，
// 确认 Myers 给出的编辑数确实最小，并验证结果能把原文重建成新文。

import assert from "node:assert/strict";
import {
  buildLineRows,
  diffKeys,
  diffText,
  foldRows,
  formatUnified,
  inlineSegments,
  pairRows,
  splitLines,
  splitWords,
  unifiedDiff,
} from "../src/tools/diff-core.ts";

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

/** 编辑数 = 删除 + 新增的元素个数。 */
function editCount(runs) {
  let n = 0;
  for (const r of runs) {
    if (r.kind === "delete") n += r.aEnd - r.aStart;
    if (r.kind === "insert") n += r.bEnd - r.bStart;
  }
  return n;
}

/** 独立的 O(NM) LCS，最小编辑数 = N + M - 2·LCS。 */
function minEdits(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return a.length + b.length - 2 * dp[a.length][b.length];
}

/** 校验运行段覆盖完整且连续，并能把 a 重建成 b。 */
function checkRuns(a, b, runs) {
  let ai = 0;
  let bi = 0;
  const rebuilt = [];
  for (const r of runs) {
    assert.equal(r.aStart, ai, "a 区间不连续");
    assert.equal(r.bStart, bi, "b 区间不连续");
    if (r.kind === "equal") {
      assert.equal(r.aEnd - r.aStart, r.bEnd - r.bStart);
      for (let k = 0; k < r.aEnd - r.aStart; k += 1) {
        assert.equal(a[r.aStart + k], b[r.bStart + k], "相等段内容不同");
        rebuilt.push(a[r.aStart + k]);
      }
    } else if (r.kind === "delete") {
      assert.equal(r.bStart, r.bEnd);
    } else {
      assert.equal(r.aStart, r.aEnd);
      for (let k = r.bStart; k < r.bEnd; k += 1) rebuilt.push(b[k]);
    }
    ai = r.aEnd;
    bi = r.bEnd;
  }
  assert.equal(ai, a.length, "a 未覆盖完");
  assert.equal(bi, b.length, "b 未覆盖完");
  assert.deepEqual(rebuilt, b, "重建结果与新文不符");
}

/**
 * 简易 patch 应用器：严格按 hunk 头定位并逐行核对上下文，
 * 用来证明输出的 unified diff 可以被机器正确应用。
 */
function applyUnified(original, patch) {
  const { lines: src } = splitLines(original);
  const out = [];
  let cursor = 0;
  const lines = patch.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  assert.match(lines[0], /^--- /);
  assert.match(lines[1], /^\+\+\+ /);
  const originalNoEol = original !== "" && !original.endsWith("\n");
  // 最后输出的那一行若来自补丁，它后面有没有 \ 标记决定结果的结尾换行。
  let lastOutNoEol = false;
  let i = 2;
  while (i < lines.length) {
    const m = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(lines[i]);
    assert.ok(m, `非法 hunk 头：${lines[i]}`);
    const [aStart, aCount, , bCount] = m.slice(1).map(Number);
    const startIdx = aCount === 0 ? aStart : aStart - 1;
    while (cursor < startIdx) out.push(src[cursor++]);
    i += 1;
    let seenA = 0;
    let seenB = 0;
    let lastSign = "";
    while (i < lines.length && !lines[i].startsWith("@@")) {
      const line = lines[i];
      if (line.startsWith("\\")) {
        if (lastSign === "+" || lastSign === " ") lastOutNoEol = true;
        i += 1;
        continue;
      }
      const sign = line[0];
      const text = line.slice(1);
      lastSign = sign;
      if (sign === " " || sign === "-") {
        assert.equal(src[cursor], text, `第 ${cursor + 1} 行上下文不符`);
        cursor += 1;
        seenA += 1;
      }
      if (sign === " " || sign === "+") {
        out.push(text);
        seenB += 1;
        lastOutNoEol = false;
      }
      i += 1;
    }
    assert.equal(seenA, aCount, "hunk 原文行数不符");
    assert.equal(seenB, bCount, "hunk 新文行数不符");
  }
  // 补丁之后还有原文尾部：结尾换行状态沿用原文。
  if (cursor < src.length) lastOutNoEol = originalNoEol;
  while (cursor < src.length) out.push(src[cursor++]);
  if (out.length === 0) return "";
  return out.join("\n") + (lastOutNoEol ? "" : "\n");
}

// ---- 基本情形 ----

test("空输入", () => {
  const r = diffText("", "");
  assert.deepEqual(r.runs, []);
  assert.equal(r.identical, true);
  assert.deepEqual(r.stats, { added: 0, removed: 0, unchanged: 0 });
  assert.equal(unifiedDiff("", ""), "");
});

test("相同输入", () => {
  const text = "a\nb\nc\n";
  const r = diffText(text, text);
  assert.equal(r.identical, true);
  assert.equal(r.runs.length, 1);
  assert.equal(r.runs[0].kind, "equal");
  assert.deepEqual(r.stats, { added: 0, removed: 0, unchanged: 3 });
  assert.equal(unifiedDiff(text, text), "");
});

test("纯新增", () => {
  const r = diffText("", "x\ny\n");
  assert.equal(r.identical, false);
  assert.deepEqual(r.stats, { added: 2, removed: 0, unchanged: 0 });
  assert.equal(unifiedDiff("", "x\ny\n"), "--- a/text\n+++ b/text\n@@ -0,0 +1,2 @@\n+x\n+y\n");
});

test("纯删除", () => {
  const r = diffText("x\ny\n", "");
  assert.deepEqual(r.stats, { added: 0, removed: 2, unchanged: 0 });
  assert.equal(unifiedDiff("x\ny\n", ""), "--- a/text\n+++ b/text\n@@ -1,2 +0,0 @@\n-x\n-y\n");
});

test("中间插入：hunk 头使用插入点", () => {
  const a = "1\n2\n3\n4\n5\n6\n7\n8\n";
  const b = "1\n2\n3\n4\nNEW\n5\n6\n7\n8\n";
  assert.equal(
    unifiedDiff(a, b),
    "--- a/text\n+++ b/text\n@@ -2,6 +2,7 @@\n 2\n 3\n 4\n+NEW\n 5\n 6\n 7\n",
  );
});

test("交替修改", () => {
  const a = "a\nb\nc\nd\ne\nf\n";
  const b = "a\nB\nc\nD\ne\nF\n";
  const r = diffText(a, b);
  assert.deepEqual(r.stats, { added: 3, removed: 3, unchanged: 3 });
  assert.deepEqual(
    r.runs.map((x) => x.kind),
    ["equal", "delete", "insert", "equal", "delete", "insert", "equal", "delete", "insert"],
  );
  checkRuns(r.a, r.b, r.runs);
});

test("删除与新增在相等段之间总是先删后增", () => {
  const r = diffKeys(["a", "x", "b"], ["a", "y", "z", "b"]);
  assert.deepEqual(
    r.runs.map((x) => x.kind),
    ["equal", "delete", "insert", "equal"],
  );
});

// ---- Myers 最短编辑 ----

test("Myers 经典例子 ABCABBA → CBABAC 编辑数 5", () => {
  const a = [..."ABCABBA"];
  const b = [..."CBABAC"];
  const r = diffKeys(a, b);
  assert.equal(r.exact, true);
  assert.equal(editCount(r.runs), 5);
  checkRuns(a, b, r.runs);
});

test("随机输入：编辑数等于 LCS 下界，且可重建", () => {
  // 固定种子的 LCG，失败可复现。
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let round = 0; round < 400; round += 1) {
    const alphabet = 1 + Math.floor(rand() * 5);
    const gen = () =>
      Array.from({ length: Math.floor(rand() * 25) }, () => String.fromCharCode(97 + Math.floor(rand() * alphabet)));
    const a = gen();
    const b = gen();
    const r = diffKeys(a, b);
    assert.equal(r.exact, true);
    checkRuns(a, b, r.runs);
    assert.equal(editCount(r.runs), minEdits(a, b), `第 ${round} 轮：${a.join("")} → ${b.join("")}`);
  }
});

// ---- unified diff ----

test("unified：两处相距较远的改动拆成两个 hunk，数字正确", () => {
  const a = Array.from({ length: 20 }, (_, i) => `L${i + 1}`).join("\n") + "\n";
  const bLines = Array.from({ length: 20 }, (_, i) => `L${i + 1}`);
  bLines[1] = "X2"; // 第 2 行改
  bLines.splice(15, 1); // 删第 16 行
  const b = bLines.join("\n") + "\n";
  const patch = unifiedDiff(a, b);
  const headers = patch.split("\n").filter((l) => l.startsWith("@@"));
  assert.deepEqual(headers, ["@@ -1,5 +1,5 @@", "@@ -13,7 +13,6 @@"]);
  assert.equal(applyUnified(a, patch), b);
});

test("unified：相距不足 2×context 的改动合并为一个 hunk", () => {
  const a = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";
  const b = "1\nX\n3\n4\n5\n6\n7\nY\n9\n10\n";
  const headers = unifiedDiff(a, b).split("\n").filter((l) => l.startsWith("@@"));
  assert.deepEqual(headers, ["@@ -1,10 +1,10 @@"]);
});

test("unified：缺少结尾换行时输出 \\ No newline 标记", () => {
  const patch = unifiedDiff("a\nb", "a\nc");
  assert.equal(
    patch,
    "--- a/text\n+++ b/text\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n",
  );
  // 只是补上结尾换行，也算改动。
  const eol = unifiedDiff("a\nb", "a\nb\n");
  assert.equal(eol, "--- a/text\n+++ b/text\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n");
  assert.equal(applyUnified("a\nb", eol), "a\nb\n");
});

test("unified：随机文本生成的补丁都能正确应用", () => {
  let seed = 999;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let round = 0; round < 200; round += 1) {
    const gen = () => {
      const n = Math.floor(rand() * 30);
      const body = Array.from({ length: n }, () => "w" + Math.floor(rand() * 4)).join("\n");
      return n > 0 && rand() < 0.8 ? body + "\n" : body;
    };
    const a = gen();
    const b = gen();
    const patch = unifiedDiff(a, b, {}, { context: Math.floor(rand() * 4) });
    if (a === b) assert.equal(patch, "");
    else assert.equal(applyUnified(a, patch), b, `第 ${round} 轮`);
  }
});

test("unified：自定义文件名", () => {
  const patch = unifiedDiff("a\n", "b\n", {}, { aName: "a/x.txt", bName: "b/x.txt" });
  assert.ok(patch.startsWith("--- a/x.txt\n+++ b/x.txt\n@@ -1,1 +1,1 @@\n"));
});

// ---- 忽略选项 ----

test("忽略首尾空白", () => {
  const a = "  foo\nbar  \n";
  const b = "foo\n\tbar\n";
  assert.equal(diffText(a, b).identical, false);
  const r = diffText(a, b, { ignoreWhitespace: true });
  assert.equal(r.identical, true);
  assert.equal(unifiedDiff(a, b, { ignoreWhitespace: true }), "");
});

test("忽略大小写", () => {
  assert.equal(diffText("Hello\nWorld\n", "hello\nWORLD\n").identical, false);
  assert.equal(diffText("Hello\nWorld\n", "hello\nWORLD\n", { ignoreCase: true }).identical, true);
  assert.equal(diffText("Foo Bar", "foo bar", { granularity: "word", ignoreCase: true }).identical, true);
});

test("忽略空行差异", () => {
  const a = "a\nb\n\nc\n";
  const b = "a\n\n\nb\nc\n";
  const r = diffText(a, b, { ignoreBlankLines: true });
  assert.equal(r.identical, true);
  assert.deepEqual(r.stats, { added: 0, removed: 0, unchanged: 3 });
  assert.equal(unifiedDiff(a, b, { ignoreBlankLines: true }), "");
  // 真实改动附近的空行改动仍按原样输出，补丁可以应用。
  const c = "a\n\nb\nX\nc\n";
  const patch = unifiedDiff(a, c, { ignoreBlankLines: true });
  assert.notEqual(patch, "");
  assert.equal(applyUnified(a, patch), c);
  const r2 = diffText(a, c, { ignoreBlankLines: true });
  assert.deepEqual(r2.stats, { added: 1, removed: 0, unchanged: 3 });
});

// ---- 词 / 字符粒度 ----

test("按词与按字符统计字符数", () => {
  const w = diffText("the quick fox", "the slow fox", { granularity: "word" });
  assert.deepEqual(w.stats, { added: 4, removed: 5, unchanged: 8 });
  const c = diffText("abc", "abXc", { granularity: "char" });
  assert.deepEqual(c.stats, { added: 1, removed: 0, unchanged: 3 });
  // emoji 按一个字符计。
  const e = diffText("a😀", "a😀b", { granularity: "char" });
  assert.deepEqual(e.stats, { added: 1, removed: 0, unchanged: 2 });
});

test("分词：汉字按单字切，英文按词切", () => {
  assert.deepEqual(splitWords("你好 world, ok"), ["你", "好", " ", "world", ",", " ", "ok"]);
});

// ---- maxD 退化 ----

test("maxD 超限时退化为整段替换并标记", () => {
  const a = [..."abcdefghij"];
  const b = [..."ABCDEFGHIJ"];
  const r = diffKeys(a, b, 5);
  assert.equal(r.exact, false);
  assert.deepEqual(
    r.runs.map((x) => x.kind),
    ["delete", "insert"],
  );
  checkRuns(a, b, r.runs);
  // 上限足够时是精确结果。
  assert.equal(diffKeys(a, b, 20).exact, true);
  // 公共前后缀不计入 D：只改中间一处，即使 maxD 很小也精确。
  const big = Array.from({ length: 5000 }, (_, i) => `l${i}`);
  const big2 = big.slice();
  big2[2500] = "changed";
  const r2 = diffKeys(big, big2, 2);
  assert.equal(r2.exact, true);
  assert.equal(editCount(r2.runs), 2);
});

test("maxD 退化时 diffText 仍给出可应用的补丁", () => {
  const a = "1\n2\n3\n4\n";
  const b = "a\nb\nc\nd\n";
  const r = diffText(a, b, { maxD: 1 });
  assert.equal(r.exact, false);
  const patch = formatUnified(r);
  assert.equal(applyUnified(a, patch), b);
});

test("大输入在预算内完成，不会卡死", () => {
  const n = 20000;
  const a = Array.from({ length: n }, (_, i) => `x${i % 97}`);
  const b = Array.from({ length: n }, (_, i) => `y${i % 89}`);
  const t0 = performance.now();
  const r = diffKeys(a, b);
  const elapsed = performance.now() - t0;
  assert.equal(r.exact, false);
  assert.ok(elapsed < 3000, `耗时 ${elapsed.toFixed(0)}ms`);
});

// ---- 视图数据 ----

test("行内高亮：配对的删除/新增行", () => {
  const r = diffText("const a = 1;\n", "const b = 1;\n");
  const rows = buildLineRows(r);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].segments, [
    { text: "const ", changed: false },
    { text: "a", changed: true },
    { text: " = 1;", changed: false },
  ]);
  assert.deepEqual(rows[1].segments, [
    { text: "const ", changed: false },
    { text: "b", changed: true },
    { text: " = 1;", changed: false },
  ]);
  // 几乎完全不同的两行不做碎片高亮。
  assert.equal(inlineSegments("abcdef", "uvwxyz"), null);
});

test("折叠：长段未改动折叠，改动上下保留 3 行", () => {
  const a = Array.from({ length: 30 }, (_, i) => `L${i}`).join("\n") + "\n";
  const b = a.replace("L15\n", "M15\n");
  const rows = buildLineRows(diffText(a, b));
  const blocks = foldRows(rows, 3);
  assert.deepEqual(blocks, [
    { type: "fold", from: 0, to: 12 },
    { type: "rows", from: 12, to: 20 },
    { type: "fold", from: 20, to: 31 },
  ]);
  // 短的未改动段不折叠。
  const small = buildLineRows(diffText("a\nb\nc\n", "a\nX\nc\n"));
  assert.deepEqual(foldRows(small, 3), [{ type: "rows", from: 0, to: small.length }]);
});

test("并排配对：多出的一侧留空", () => {
  const rows = buildLineRows(diffText("a\nb\nc\n", "a\nX\nY\nc\n"));
  const pairs = pairRows(rows);
  assert.equal(pairs.length, 4);
  assert.equal(pairs[1].left.aText, "b");
  assert.equal(pairs[1].right.bText, "X");
  assert.equal(pairs[2].left, null);
  assert.equal(pairs[2].right.bText, "Y");
});

// ---- 输出 ----

if (failures.length > 0) {
  console.error(`diff-core 测试失败（${failures.length} 项）：`);
  for (const m of failures) console.error(`- ${m}`);
  process.exit(1);
}
console.log(`diff-core 测试通过：${passed} 项`);
