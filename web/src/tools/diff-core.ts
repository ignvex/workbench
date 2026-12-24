// 文本对比的纯逻辑：Myers 差分、分词、unified diff 输出、视图行与折叠。
//
// 这个模块刻意不 import 任何文件、不碰 DOM：测试脚本用 Node 直接加载 .ts，
// 而 Node 只认带 .ts 后缀的相对 import，tsc 却不允许这种写法——
// 干脆零依赖，两边都能用。

export type Granularity = "line" | "word" | "char";
export type RunKind = "equal" | "delete" | "insert";

/**
 * 一段连续的同类操作。区间都是左闭右开，下标指向各自的 token 数组。
 * delete 的 b 区间为空，insert 的 a 区间为空。
 */
export interface DiffRun {
  kind: RunKind;
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
  /** 「忽略空行差异」时，仅由空行构成的改动会被标记，展示与统计都把它当作没变。 */
  ignored: boolean;
}

export interface DiffOptions {
  granularity?: Granularity;
  /** 行模式：忽略行首尾空白；词/字符模式：空白之间互相视为相等。 */
  ignoreWhitespace?: boolean;
  ignoreCase?: boolean;
  /** 仅行模式有效。 */
  ignoreBlankLines?: boolean;
  /** 编辑距离上限。超过就退化为整段替换，避免 O(ND) 在 D 很大时把页面卡死。 */
  maxD?: number;
}

export interface SequenceDiff {
  runs: DiffRun[];
  /** false 表示超过了编辑距离上限，结果是退化的整段替换（正确但不是最小）。 */
  exact: boolean;
}

export interface DiffStats {
  added: number;
  removed: number;
  unchanged: number;
}

export interface DiffResult {
  granularity: Granularity;
  a: string[];
  b: string[];
  /** 行模式下原文/新文最后一行是否缺少结尾换行。 */
  aNoEol: boolean;
  bNoEol: boolean;
  runs: DiffRun[];
  exact: boolean;
  /** 行模式按行数，词/字符模式按字符数（码点）。 */
  stats: DiffStats;
  /** 在当前忽略规则下没有任何有效改动。 */
  identical: boolean;
}

export const DEFAULT_MAX_D = 2000;

/**
 * 单次 Myers 的工作量预算（约等于 (N+M)×D 次比较）。
 * 只限制 D 不够：N+M 有十万行时 D=2000 也要跑几亿次比较。
 * 两者取更紧的那个，保证最坏情况在主线程上也只卡顿几百毫秒。
 */
const WORK_BUDGET = 50_000_000;

const OP_EQUAL = 0;
const OP_DELETE = 1;
const OP_INSERT = 2;

// ---------------------------------------------------------------------------
// 运行段构建
// ---------------------------------------------------------------------------

/**
 * 把逐元素的操作合并成运行段。
 *
 * 两个相等段之间的删除与新增一律整理成「先删后增」各一段：
 * 交换它们的顺序不改变结果，但这样行内高亮配对、并排视图对齐、
 * unified 输出都只需要处理一种形状。
 */
class RunBuilder {
  private readonly runs: DiffRun[] = [];
  private a = 0;
  private b = 0;
  private pendingDelete = 0;
  private pendingInsert = 0;

  equal(count: number): void {
    if (count <= 0) return;
    this.flush();
    const last = this.runs[this.runs.length - 1];
    if (last && last.kind === "equal") {
      last.aEnd += count;
      last.bEnd += count;
    } else {
      this.runs.push({
        kind: "equal",
        aStart: this.a,
        aEnd: this.a + count,
        bStart: this.b,
        bEnd: this.b + count,
        ignored: false,
      });
    }
    this.a += count;
    this.b += count;
  }

  delete(count: number): void {
    this.pendingDelete += count;
  }

  insert(count: number): void {
    this.pendingInsert += count;
  }

  done(): DiffRun[] {
    this.flush();
    return this.runs;
  }

  private flush(): void {
    if (this.pendingDelete > 0) {
      this.runs.push({
        kind: "delete",
        aStart: this.a,
        aEnd: this.a + this.pendingDelete,
        bStart: this.b,
        bEnd: this.b,
        ignored: false,
      });
      this.a += this.pendingDelete;
    }
    if (this.pendingInsert > 0) {
      this.runs.push({
        kind: "insert",
        aStart: this.a,
        aEnd: this.a,
        bStart: this.b,
        bEnd: this.b + this.pendingInsert,
        ignored: false,
      });
      this.b += this.pendingInsert;
    }
    this.pendingDelete = 0;
    this.pendingInsert = 0;
  }
}

// ---------------------------------------------------------------------------
// Myers O(ND)
// ---------------------------------------------------------------------------

/**
 * Myers 1986 的贪心算法，返回逐元素操作码；D 超过 limit 时返回 null。
 *
 * 每一步只保存 V[-d..d] 的快照用于回溯，内存是 O(D²) 而不是 O((N+M)·D)，
 * 配合 limit 上限，最坏也只有几十 MB。
 */
function myers(a: Int32Array, b: Int32Array, limit: number): Uint8Array | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, limit);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= max; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      // 向下（新增）还是向右（删除）：选能走得更远的那条对角线。
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        trace.push(v.slice(offset - d, offset + d + 1));
        return backtrack(trace, n, m);
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  return null;
}

function backtrack(trace: Int32Array[], n: number, m: number): Uint8Array {
  const ops: number[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d -= 1) {
    // trace[d-1] 覆盖 k ∈ [-(d-1), d-1]，下标 = k + (d-1)。
    const prev = trace[d - 1]!;
    const base = d - 1;
    const k = x - y;
    const down = k === -d || (k !== d && prev[k - 1 + base]! < prev[k + 1 + base]!);
    const prevK = down ? k + 1 : k - 1;
    const prevX = prev[prevK + base]!;
    // 先回退这一步之后走过的对角线（蛇），再回退这一步本身。
    const startX = down ? prevX : prevX + 1;
    while (x > startX) {
      ops.push(OP_EQUAL);
      x -= 1;
      y -= 1;
    }
    if (down) {
      ops.push(OP_INSERT);
      y -= 1;
    } else {
      ops.push(OP_DELETE);
      x -= 1;
    }
  }
  // d = 0 那一步只有从 (0,0) 出发的对角线。
  while (x > 0 && y > 0) {
    ops.push(OP_EQUAL);
    x -= 1;
    y -= 1;
  }
  ops.reverse();
  return Uint8Array.from(ops);
}

/**
 * 对两个「比较键」序列求差分。
 *
 * 键先映射成整数：Myers 的内层循环全是相等比较，整数比字符串快得多。
 * 公共前后缀先剥掉——实际编辑往往只改中间一小段，这一步让大文件也很快。
 */
export function diffKeys(
  aKeys: readonly string[],
  bKeys: readonly string[],
  maxD: number = DEFAULT_MAX_D,
): SequenceDiff {
  const ids = new Map<string, number>();
  const intern = (key: string): number => {
    let id = ids.get(key);
    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    }
    return id;
  };
  const a = Int32Array.from(aKeys, intern);
  const b = Int32Array.from(bKeys, intern);
  const n = a.length;
  const m = b.length;

  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) {
    suffix += 1;
  }

  const builder = new RunBuilder();
  builder.equal(prefix);

  const midA = a.subarray(prefix, n - suffix);
  const midB = b.subarray(prefix, m - suffix);
  let exact = true;

  if (midA.length === 0 || midB.length === 0) {
    // 纯新增或纯删除：答案显而易见，不必受上限约束。
    builder.delete(midA.length);
    builder.insert(midB.length);
  } else {
    const budget = Math.max(16, Math.floor(WORK_BUDGET / (midA.length + midB.length)));
    const ops = myers(midA, midB, Math.max(0, Math.min(maxD, budget)));
    if (ops === null) {
      exact = false;
      builder.delete(midA.length);
      builder.insert(midB.length);
    } else {
      for (const op of ops) {
        if (op === OP_EQUAL) builder.equal(1);
        else if (op === OP_DELETE) builder.delete(1);
        else builder.insert(1);
      }
    }
  }

  builder.equal(suffix);
  return { runs: builder.done(), exact };
}

// ---------------------------------------------------------------------------
// 分词
// ---------------------------------------------------------------------------

/**
 * 按 "\n" 切行。末尾的换行不产生空行，但要记下「最后一行没有换行」，
 * 否则 unified diff 无法表达 `\ No newline at end of file`，patch 会应用错。
 * 浏览器的 textarea 已把换行统一成 LF，这里不处理 CR。
 */
export function splitLines(text: string): { lines: string[]; noEol: boolean } {
  if (text === "") return { lines: [], noEol: false };
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
    return { lines, noEol: false };
  }
  return { lines, noEol: true };
}

/**
 * 词：连续字母数字、连续空白、单个标点各成一个 token。
 * 中日文没有空格分词，整句会被当成一个「词」，所以汉字和假名按单字切。
 */
const WORD_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}\p{M}_]+|\s+|[^]/gu;

export function splitWords(text: string): string[] {
  return text.match(WORD_RE) ?? [];
}

/** 按码点切，避免把 emoji 等代理对劈成两半。 */
export function splitChars(text: string): string[] {
  return Array.from(text);
}

const WHITESPACE_ONLY = /^\s+$/u;

function lineKey(line: string, isNoEolLast: boolean, options: DiffOptions): string {
  let key = line;
  if (options.ignoreWhitespace) key = key.trim();
  if (options.ignoreCase) key = key.toLowerCase();
  // 「x」与「x\n」对 patch 来说是不同的行。忽略空白时连同结尾换行一起忽略。
  if (isNoEolLast && !options.ignoreWhitespace) key += "\u0000";
  return key;
}

function tokenKey(token: string, options: DiffOptions): string {
  if (options.ignoreWhitespace && WHITESPACE_ONLY.test(token)) return " ";
  return options.ignoreCase ? token.toLowerCase() : token;
}

const isBlank = (line: string): boolean => line.trim() === "";

// ---------------------------------------------------------------------------
// 顶层入口
// ---------------------------------------------------------------------------

/**
 * 忽略空行差异：先只用非空行对齐，再在相邻锚点之间的缝隙里补回空行。
 *
 * 直接在完整序列上跑 diff 再事后标记会对齐得很差——多出的空行会
 * 把后面的匹配挤歪。先排除空行求对齐，空行只在缝隙里局部比较。
 */
function diffIgnoringBlank(
  aLines: readonly string[],
  bLines: readonly string[],
  aKeys: readonly string[],
  bKeys: readonly string[],
  maxD: number,
): SequenceDiff {
  const aIdx: number[] = [];
  const bIdx: number[] = [];
  aLines.forEach((line, i) => {
    if (!isBlank(line)) aIdx.push(i);
  });
  bLines.forEach((line, i) => {
    if (!isBlank(line)) bIdx.push(i);
  });

  const core = diffKeys(
    aIdx.map((i) => aKeys[i]!),
    bIdx.map((i) => bKeys[i]!),
    maxD,
  );
  let exact = core.exact;

  // 锚点：非空行里互相匹配的原始行号对。
  const anchors: Array<readonly [number, number]> = [];
  for (const run of core.runs) {
    if (run.kind !== "equal") continue;
    for (let k = 0; k < run.aEnd - run.aStart; k += 1) {
      anchors.push([aIdx[run.aStart + k]!, bIdx[run.bStart + k]!]);
    }
  }

  const builder = new RunBuilder();
  let pa = 0;
  let pb = 0;
  const fillGap = (aEnd: number, bEnd: number): void => {
    const gap = diffKeys(aKeys.slice(pa, aEnd), bKeys.slice(pb, bEnd), maxD);
    if (!gap.exact) exact = false;
    for (const run of gap.runs) {
      if (run.kind === "equal") builder.equal(run.aEnd - run.aStart);
      else if (run.kind === "delete") builder.delete(run.aEnd - run.aStart);
      else builder.insert(run.bEnd - run.bStart);
    }
  };
  for (const [ia, ib] of anchors) {
    fillGap(ia, ib);
    builder.equal(1);
    pa = ia + 1;
    pb = ib + 1;
  }
  fillGap(aLines.length, bLines.length);

  const runs = builder.done();
  // 一组改动（两个相等段之间）若全是空行，整组标记为忽略。
  for (let i = 0; i < runs.length; ) {
    if (runs[i]!.kind === "equal") {
      i += 1;
      continue;
    }
    let j = i;
    let allBlank = true;
    while (j < runs.length && runs[j]!.kind !== "equal") {
      const run = runs[j]!;
      for (let x = run.aStart; x < run.aEnd && allBlank; x += 1) allBlank = isBlank(aLines[x]!);
      for (let y = run.bStart; y < run.bEnd && allBlank; y += 1) allBlank = isBlank(bLines[y]!);
      j += 1;
    }
    if (allBlank) for (let k = i; k < j; k += 1) runs[k]!.ignored = true;
    i = j;
  }
  return { runs, exact };
}

const codePoints = (tokens: readonly string[], start: number, end: number): number => {
  let total = 0;
  for (let i = start; i < end; i += 1) {
    const token = tokens[i]!;
    // 大多数 token 是单个 BMP 字符，走快路径。
    total += token.length === 1 ? 1 : Array.from(token).length;
  }
  return total;
};

export function diffText(aText: string, bText: string, options: DiffOptions = {}): DiffResult {
  const granularity = options.granularity ?? "line";
  const maxD = options.maxD ?? DEFAULT_MAX_D;

  let a: string[];
  let b: string[];
  let aNoEol = false;
  let bNoEol = false;
  let diff: SequenceDiff;

  if (granularity === "line") {
    const sa = splitLines(aText);
    const sb = splitLines(bText);
    a = sa.lines;
    b = sb.lines;
    aNoEol = sa.noEol;
    bNoEol = sb.noEol;
    const aKeys = a.map((line, i) => lineKey(line, aNoEol && i === a.length - 1, options));
    const bKeys = b.map((line, i) => lineKey(line, bNoEol && i === b.length - 1, options));
    diff = options.ignoreBlankLines
      ? diffIgnoringBlank(a, b, aKeys, bKeys, maxD)
      : diffKeys(aKeys, bKeys, maxD);
  } else {
    const split = granularity === "word" ? splitWords : splitChars;
    a = split(aText);
    b = split(bText);
    diff = diffKeys(
      a.map((t) => tokenKey(t, options)),
      b.map((t) => tokenKey(t, options)),
      maxD,
    );
  }

  const stats: DiffStats = { added: 0, removed: 0, unchanged: 0 };
  // 忽略空行时，混在真实改动里的空行增删也不计数：用户关心的是「有几行内容变了」。
  const countLines = (lines: readonly string[], start: number, end: number): number => {
    if (!options.ignoreBlankLines) return end - start;
    let n = 0;
    for (let i = start; i < end; i += 1) if (!isBlank(lines[i]!)) n += 1;
    return n;
  };
  for (const run of diff.runs) {
    if (run.ignored) continue;
    if (granularity === "line") {
      if (run.kind === "equal") stats.unchanged += countLines(a, run.aStart, run.aEnd);
      else if (run.kind === "delete") stats.removed += countLines(a, run.aStart, run.aEnd);
      else stats.added += countLines(b, run.bStart, run.bEnd);
    } else if (run.kind === "equal") {
      stats.unchanged += codePoints(a, run.aStart, run.aEnd);
    } else if (run.kind === "delete") {
      stats.removed += codePoints(a, run.aStart, run.aEnd);
    } else {
      stats.added += codePoints(b, run.bStart, run.bEnd);
    }
  }

  return {
    granularity,
    a,
    b,
    aNoEol,
    bNoEol,
    runs: diff.runs,
    exact: diff.exact,
    stats,
    identical: diff.runs.every((run) => run.kind === "equal" || run.ignored),
  };
}

// ---------------------------------------------------------------------------
// unified diff
// ---------------------------------------------------------------------------

export interface UnifiedFormat {
  /** 每个 hunk 前后保留的上下文行数，默认 3，与 diff -u / git 一致。 */
  context?: number;
  /** 默认 a/text、b/text：git apply 默认 -p1 会剥掉第一段路径，没有斜杠就找不到文件名。 */
  aName?: string;
  bName?: string;
}

const NO_EOL_MARK = "\\ No newline at end of file";

/**
 * 把行模式结果格式化成 unified diff。两侧无有效改动时返回空串。
 *
 * hunk 只围绕「有效改动」展开；被忽略的空行改动若落在 hunk 范围内，
 * 仍按真实的 -/+ 输出，否则 hunk 里的上下文与原文对不上，patch 会拒绝。
 * 同理，忽略空白/大小写时上下文行写的是原文的真实内容。
 */
export function formatUnified(result: DiffResult, format: UnifiedFormat = {}): string {
  if (result.granularity !== "line") throw new Error("unified diff 只支持按行对比的结果");
  const context = Math.max(0, format.context ?? 3);

  interface Entry {
    sign: " " | "-" | "+";
    text: string;
    /** 该行之前已经过的原文 / 新文行数。 */
    aBefore: number;
    bBefore: number;
    noEol: boolean;
    important: boolean;
  }
  const entries: Entry[] = [];
  const lastA = result.a.length - 1;
  const lastB = result.b.length - 1;
  for (const run of result.runs) {
    if (run.kind === "equal") {
      for (let k = 0; k < run.aEnd - run.aStart; k += 1) {
        const ai = run.aStart + k;
        entries.push({
          sign: " ",
          text: result.a[ai]!,
          aBefore: ai,
          bBefore: run.bStart + k,
          noEol: result.aNoEol && ai === lastA,
          important: false,
        });
      }
    } else if (run.kind === "delete") {
      for (let ai = run.aStart; ai < run.aEnd; ai += 1) {
        entries.push({
          sign: "-",
          text: result.a[ai]!,
          aBefore: ai,
          bBefore: run.bStart,
          noEol: result.aNoEol && ai === lastA,
          important: !run.ignored,
        });
      }
    } else {
      for (let bi = run.bStart; bi < run.bEnd; bi += 1) {
        entries.push({
          sign: "+",
          text: result.b[bi]!,
          aBefore: run.aStart,
          bBefore: bi,
          noEol: result.bNoEol && bi === lastB,
          important: !run.ignored,
        });
      }
    }
  }

  // 每个有效改动向两侧扩 context 行，重叠或相接的窗口合并成一个 hunk。
  const hunks: Array<[number, number]> = [];
  entries.forEach((entry, i) => {
    if (!entry.important) return;
    const from = Math.max(0, i - context);
    const to = Math.min(entries.length, i + context + 1);
    const last = hunks[hunks.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else hunks.push([from, to]);
  });
  if (hunks.length === 0) return "";

  const out: string[] = [`--- ${format.aName ?? "a/text"}`, `+++ ${format.bName ?? "b/text"}`];
  for (const [from, to] of hunks) {
    const first = entries[from]!;
    let aCount = 0;
    let bCount = 0;
    const body: string[] = [];
    for (let i = from; i < to; i += 1) {
      const entry = entries[i]!;
      if (entry.sign !== "+") aCount += 1;
      if (entry.sign !== "-") bCount += 1;
      body.push(entry.sign + entry.text);
      if (entry.noEol) body.push(NO_EOL_MARK);
    }
    // 规范约定：区间长度为 0 时，起始行号写「在其之后插入」的那一行，即已过的行数。
    const aStart = aCount === 0 ? first.aBefore : first.aBefore + 1;
    const bStart = bCount === 0 ? first.bBefore : first.bBefore + 1;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`, ...body);
  }
  return out.join("\n") + "\n";
}

/** 便捷入口：按行对比并直接输出 unified diff。 */
export function unifiedDiff(
  aText: string,
  bText: string,
  options: DiffOptions = {},
  format: UnifiedFormat = {},
): string {
  return formatUnified(diffText(aText, bText, { ...options, granularity: "line" }), format);
}

// ---------------------------------------------------------------------------
// 视图数据：行、行内高亮、折叠、并排配对
// ---------------------------------------------------------------------------

export interface Segment {
  text: string;
  changed: boolean;
}

export interface LineRow {
  kind: RunKind;
  /** 1 起的行号；该侧没有这一行时为 null。 */
  aNo: number | null;
  bNo: number | null;
  aText: string | null;
  bText: string | null;
  aNoEol: boolean;
  bNoEol: boolean;
  ignored: boolean;
  /** 删除/新增行的行内字符级高亮；为 null 时整行按改动显示。 */
  segments: Segment[] | null;
}

/** 单行超过这个长度就不做行内高亮：长行几乎一定是压缩过的代码，高亮无意义且慢。 */
const INLINE_MAX_CHARS = 4000;
const INLINE_MAX_D = 400;
/** 整次渲染的行内高亮字符预算，防止上千对改动行逐对比较拖慢输入。 */
const INLINE_TOTAL_BUDGET = 400_000;

function pushSegment(list: Segment[], text: string, changed: boolean): void {
  if (text === "") return;
  const last = list[list.length - 1];
  if (last && last.changed === changed) last.text += text;
  else list.push({ text, changed });
}

/**
 * 两行之间的字符级差异，用于行内高亮。
 *
 * 相同字符不到较短一行的一半时返回 null：这时两行基本是重写，
 * 满屏碎片高亮反而比整行标色更难读。
 */
export function inlineSegments(
  aLine: string,
  bLine: string,
  options: Pick<DiffOptions, "ignoreCase"> = {},
): { a: Segment[]; b: Segment[] } | null {
  const ca = Array.from(aLine);
  const cb = Array.from(bLine);
  if (ca.length + cb.length > INLINE_MAX_CHARS) return null;
  const key = options.ignoreCase ? (c: string) => c.toLowerCase() : (c: string) => c;
  const diff = diffKeys(ca.map(key), cb.map(key), INLINE_MAX_D);
  if (!diff.exact) return null;

  let common = 0;
  for (const run of diff.runs) if (run.kind === "equal") common += run.aEnd - run.aStart;
  if (common * 2 < Math.min(ca.length, cb.length)) return null;

  const a: Segment[] = [];
  const b: Segment[] = [];
  for (const run of diff.runs) {
    if (run.kind !== "insert") pushSegment(a, ca.slice(run.aStart, run.aEnd).join(""), run.kind === "delete");
    if (run.kind !== "delete") pushSegment(b, cb.slice(run.bStart, run.bEnd).join(""), run.kind === "insert");
  }
  return { a, b };
}

function insertRow(
  result: DiffResult,
  bi: number,
  lastB: number,
  ignored: boolean,
  segments: Segment[] | null,
): LineRow {
  return {
    kind: "insert",
    aNo: null,
    bNo: bi + 1,
    aText: null,
    bText: result.b[bi]!,
    aNoEol: false,
    bNoEol: result.bNoEol && bi === lastB,
    ignored,
    segments,
  };
}

/** 行模式结果 → 视图行。相邻的「删除段 + 新增段」逐行配对做行内高亮。 */
export function buildLineRows(result: DiffResult, options: Pick<DiffOptions, "ignoreCase"> = {}): LineRow[] {
  if (result.granularity !== "line") throw new Error("视图行只支持按行对比的结果");
  const rows: LineRow[] = [];
  const lastA = result.a.length - 1;
  const lastB = result.b.length - 1;
  let budget = INLINE_TOTAL_BUDGET;

  for (let r = 0; r < result.runs.length; r += 1) {
    const run = result.runs[r]!;
    if (run.kind === "equal") {
      for (let k = 0; k < run.aEnd - run.aStart; k += 1) {
        const ai = run.aStart + k;
        const bi = run.bStart + k;
        rows.push({
          kind: "equal",
          aNo: ai + 1,
          bNo: bi + 1,
          aText: result.a[ai]!,
          bText: result.b[bi]!,
          aNoEol: result.aNoEol && ai === lastA,
          bNoEol: result.bNoEol && bi === lastB,
          ignored: false,
          segments: null,
        });
      }
      continue;
    }
    if (run.kind === "insert") {
      for (let bi = run.bStart; bi < run.bEnd; bi += 1) {
        rows.push(insertRow(result, bi, lastB, run.ignored, null));
      }
      continue;
    }

    // 删除段：若紧跟新增段，则逐行配对算行内高亮，然后连同新增段一起输出。
    const next = result.runs[r + 1];
    const paired = next && next.kind === "insert" && !run.ignored ? next : null;
    const delSegs: Array<Segment[] | null> = [];
    const insSegs: Array<Segment[] | null> = [];
    if (paired) {
      const pairs = Math.min(run.aEnd - run.aStart, paired.bEnd - paired.bStart);
      for (let k = 0; k < pairs; k += 1) {
        const aLine = result.a[run.aStart + k]!;
        const bLine = result.b[paired.bStart + k]!;
        const cost = aLine.length + bLine.length;
        const segs = budget >= cost ? inlineSegments(aLine, bLine, options) : null;
        budget -= cost;
        delSegs.push(segs?.a ?? null);
        insSegs.push(segs?.b ?? null);
      }
    }
    for (let ai = run.aStart; ai < run.aEnd; ai += 1) {
      rows.push({
        kind: "delete",
        aNo: ai + 1,
        bNo: null,
        aText: result.a[ai]!,
        bText: null,
        aNoEol: result.aNoEol && ai === lastA,
        bNoEol: false,
        ignored: run.ignored,
        segments: delSegs[ai - run.aStart] ?? null,
      });
    }
    if (paired) {
      for (let bi = paired.bStart; bi < paired.bEnd; bi += 1) {
        rows.push(insertRow(result, bi, lastB, paired.ignored, insSegs[bi - paired.bStart] ?? null));
      }
      r += 1;
    }
  }
  return rows;
}

export type ViewBlock =
  | { type: "rows"; from: number; to: number }
  | { type: "fold"; from: number; to: number };

/** 隐藏行数少于这个值就不折叠：点开「未改动 2 行」比直接看两行更费事。 */
const MIN_FOLD = 4;

/**
 * 把未改动的大段折叠起来，每处改动上下各保留 context 行。
 * 文档开头和结尾的未改动段不需要保留朝外的那一侧上下文。
 */
export function foldRows(rows: readonly LineRow[], context = 3): ViewBlock[] {
  const quiet = (i: number): boolean => rows[i]!.kind === "equal" || rows[i]!.ignored;
  const blocks: ViewBlock[] = [];
  let cursor = 0;
  let i = 0;
  while (i < rows.length) {
    if (!quiet(i)) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < rows.length && quiet(j)) j += 1;
    const hideFrom = i === 0 ? 0 : i + context;
    const hideTo = j === rows.length ? j : j - context;
    if (hideTo - hideFrom >= MIN_FOLD) {
      if (hideFrom > cursor) blocks.push({ type: "rows", from: cursor, to: hideFrom });
      blocks.push({ type: "fold", from: hideFrom, to: hideTo });
      cursor = hideTo;
    }
    i = j;
  }
  if (cursor < rows.length) blocks.push({ type: "rows", from: cursor, to: rows.length });
  return blocks;
}

export interface RowPair {
  left: LineRow | null;
  right: LineRow | null;
}

/** 并排视图：相等行左右同一行；改动块里第 k 条删除与第 k 条新增并排，多出的一侧留空。 */
export function pairRows(rows: readonly LineRow[], from = 0, to = rows.length): RowPair[] {
  const pairs: RowPair[] = [];
  let i = from;
  while (i < to) {
    const row = rows[i]!;
    if (row.kind === "equal") {
      pairs.push({ left: row, right: row });
      i += 1;
      continue;
    }
    const dels: LineRow[] = [];
    const ins: LineRow[] = [];
    while (i < to && rows[i]!.kind === "delete") dels.push(rows[i++]!);
    while (i < to && rows[i]!.kind === "insert") ins.push(rows[i++]!);
    for (let k = 0; k < Math.max(dels.length, ins.length); k += 1) {
      pairs.push({ left: dels[k] ?? null, right: ins[k] ?? null });
    }
  }
  return pairs;
}
