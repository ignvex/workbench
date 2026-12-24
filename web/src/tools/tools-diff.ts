// 文本对比：原文与新文逐行 / 逐词 / 逐字符比较。
//
// 算法与数据整理都在 diff-core.ts（无 DOM，可在 Node 里测试），
// 这里只负责输入防抖、渲染与交互。渲染一律走 textContent：
// 被比较的文本完全由用户粘贴，里面出现 <script> 再正常不过。

import { h } from "../lib/dom";
import type { ToolFactory } from "./types";
import { actions, button, checkbox, copyButton, field, select, setStats, stats, textarea } from "./shared";
import {
  buildLineRows,
  diffText,
  foldRows,
  pairRows,
  unifiedDiff,
  type DiffOptions,
  type DiffResult,
  type Granularity,
  type LineRow,
  type Segment,
} from "./diff-core";
import "../styles/tools/diff.css";

/** 输入防抖：边打字边整篇重算会让大文本输入明显卡顿。 */
const DEBOUNCE_MS = 200;
/** 首次渲染的行数上限。DOM 节点过多时滚动与重排都会变慢，超出部分折叠起来按需展开。 */
const MAX_RENDER_ROWS = 3000;
/** 单次展开折叠块最多铺开的行数，剩下的继续折叠。 */
const EXPAND_CHUNK = 1000;
/** 折叠块展开时保留的上下文，与 unified diff 的默认值一致。 */
const CONTEXT = 3;

type ViewMode = "unified" | "split";

const checkboxInput = (label: HTMLLabelElement): HTMLInputElement =>
  label.querySelector("input") as HTMLInputElement;

/** 把行内高亮片段或整行文本填进一个元素。 */
function fillText(target: HTMLElement, text: string, segments: Segment[] | null): void {
  if (!segments) {
    target.textContent = text;
    return;
  }
  for (const seg of segments) {
    target.append(seg.changed ? h("span", { class: "diff-hl" }, seg.text) : document.createTextNode(seg.text));
  }
}

const SIGN: Record<LineRow["kind"], string> = { equal: " ", delete: "-", insert: "+" };

function rowClass(kind: LineRow["kind"], ignored: boolean): string {
  return `diff-row diff-row--${kind}${ignored ? " diff-row--ignored" : ""}`;
}

export const factory: ToolFactory = (ctx) => {
  const left = textarea("原文", { rows: 10 });
  const right = textarea("新文", { rows: 10 });
  left.setAttribute("aria-label", "原文");
  right.setAttribute("aria-label", "新文");

  const granularitySelect = select([
    ["line", "按行"],
    ["word", "按词"],
    ["char", "按字符"],
  ]);
  granularitySelect.setAttribute("aria-label", "对比粒度");
  const viewSelect = select([
    ["unified", "统一视图"],
    ["split", "并排视图"],
  ]);
  viewSelect.setAttribute("aria-label", "视图");
  const wsBox = checkbox("忽略行首尾空白");
  const caseBox = checkbox("忽略大小写");
  const blankBox = checkbox("忽略空行差异");
  const wsInput = checkboxInput(wsBox);
  const caseInput = checkboxInput(caseBox);
  const blankInput = checkboxInput(blankBox);

  const statLine = stats();
  const notice = h("p", { class: "notice", attrs: { role: "status" } });
  notice.hidden = true;
  const output = h("div", { class: "diff-output" });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const options = (): DiffOptions => ({
    granularity: granularitySelect.value as Granularity,
    ignoreWhitespace: wsInput.checked,
    ignoreCase: caseInput.checked,
    ignoreBlankLines: blankInput.checked,
  });

  const setNotice = (message: string, tone: "muted" | "warning" | "success" = "muted"): void => {
    notice.textContent = message;
    notice.className = tone === "success" ? "notice diff-notice--same" : `notice notice--${tone}`;
    notice.hidden = message === "";
  };

  // ---- 行模式渲染 ----

  const renderUnifiedRow = (row: LineRow, showEol: boolean): HTMLElement => {
    const text = h("span", { class: "diff-text" });
    fillText(text, (row.kind === "insert" ? row.bText : row.aText) ?? "", row.segments);
    const noEol = row.kind === "insert" ? row.bNoEol : row.aNoEol;
    if (showEol && noEol) text.append(h("span", { class: "diff-noeol" }, "无结尾换行"));
    return h(
      "div",
      { class: rowClass(row.kind, row.ignored) },
      h("span", { class: "diff-no" }, row.aNo === null ? "" : String(row.aNo)),
      h("span", { class: "diff-no" }, row.bNo === null ? "" : String(row.bNo)),
      h("span", { class: "diff-sign", attrs: { "aria-hidden": "true" } }, SIGN[row.kind]),
      text,
    );
  };

  const renderHalf = (row: LineRow | null, side: "a" | "b", showEol: boolean): HTMLElement[] => {
    if (!row) {
      return [
        h("span", { class: "diff-no diff-cell--empty" }),
        h("span", { class: "diff-sign diff-cell--empty" }),
        h("span", { class: "diff-text diff-cell--empty" }),
      ];
    }
    const kind = row.kind;
    const cls = `diff-cell--${kind}${row.ignored ? " diff-cell--ignored" : ""}`;
    const text = h("span", { class: `diff-text ${cls}` });
    const value = side === "a" ? row.aText : row.bText;
    fillText(text, value ?? "", kind === "equal" ? null : row.segments);
    const noEol = side === "a" ? row.aNoEol : row.bNoEol;
    if (showEol && noEol) text.append(h("span", { class: "diff-noeol" }, "无结尾换行"));
    const no = side === "a" ? row.aNo : row.bNo;
    return [
      h("span", { class: `diff-no ${cls}` }, no === null ? "" : String(no)),
      h("span", { class: `diff-sign ${cls}`, attrs: { "aria-hidden": "true" } }, SIGN[kind]),
      text,
    ];
  };

  /** 渲染 rows[from, to)，返回节点列表。 */
  const renderRange = (rows: readonly LineRow[], from: number, to: number, mode: ViewMode, showEol: boolean): HTMLElement[] => {
    if (mode === "unified") {
      const out: HTMLElement[] = [];
      for (let i = from; i < to; i += 1) out.push(renderUnifiedRow(rows[i]!, showEol));
      return out;
    }
    return pairRows(rows, from, to).map(({ left: l, right: r }) => {
      const kind = l && r && l === r ? "equal" : "change";
      return h(
        "div",
        { class: `diff-split-row diff-split-row--${kind}` },
        ...renderHalf(l, "a", showEol),
        ...renderHalf(r, "b", showEol),
      );
    });
  };

  /**
   * 折叠块：点击后铺开。超过 EXPAND_CHUNK 行时只铺开头尾，
   * 中间剩下的继续折叠，避免一次点击插入几万个节点。
   */
  const renderFold = (rows: readonly LineRow[], from: number, to: number, mode: ViewMode, showEol: boolean): HTMLElement => {
    const fold = h(
      "button",
      { class: "diff-fold", attrs: { type: "button", "aria-label": `展开未改动的 ${to - from} 行` } },
      `… 未改动 ${to - from} 行 …`,
    );
    fold.addEventListener("click", () => {
      if (disposed) return;
      const nodes: HTMLElement[] = [];
      if (to - from <= EXPAND_CHUNK) {
        nodes.push(...renderRange(rows, from, to, mode, showEol));
      } else {
        const half = Math.floor(EXPAND_CHUNK / 2);
        nodes.push(...renderRange(rows, from, from + half, mode, showEol));
        nodes.push(renderFold(rows, from + half, to - half, mode, showEol));
        nodes.push(...renderRange(rows, to - half, to, mode, showEol));
      }
      fold.replaceWith(...nodes);
    });
    return fold;
  };

  const renderLines = (result: DiffResult, mode: ViewMode, ignoreCase: boolean): HTMLElement => {
    const rows = buildLineRows(result, { ignoreCase });
    const blocks = foldRows(rows, CONTEXT);
    // 只有两侧结尾换行状态不同时才标「无结尾换行」，否则它只是噪声。
    const showEol = result.aNoEol !== result.bNoEol;
    const container = h("div", { class: mode === "unified" ? "diff-view diff-view--unified" : "diff-view diff-view--split" });
    let budget = MAX_RENDER_ROWS;
    for (const block of blocks) {
      if (block.type === "fold") {
        container.append(renderFold(rows, block.from, block.to, mode, showEol));
        continue;
      }
      // 渲染预算用完后，剩余的改动块也折叠起来，由用户决定要不要展开。
      const visible = Math.max(0, Math.min(block.to - block.from, budget));
      if (visible > 0) container.append(...renderRange(rows, block.from, block.from + visible, mode, showEol));
      if (visible < block.to - block.from) {
        container.append(renderFold(rows, block.from + visible, block.to, mode, showEol));
      }
      budget -= visible;
    }
    // 折叠块上的文案写的是「未改动」，但超出预算的部分可能含改动，单独说明。
    if (budget <= 0) {
      container.append(h("p", { class: "muted small diff-tail-note" }, `结果较长，只先显示 ${MAX_RENDER_ROWS} 行，其余可点击展开。`));
    }
    return container;
  };

  // ---- 词 / 字符模式渲染 ----

  const renderTokens = (result: DiffResult): HTMLElement => {
    const container = h("div", { class: "diff-view diff-view--inline" });
    for (const run of result.runs) {
      if (run.kind === "equal") {
        container.append(document.createTextNode(result.a.slice(run.aStart, run.aEnd).join("")));
      } else if (run.kind === "delete") {
        container.append(h("del", { class: "diff-del" }, result.a.slice(run.aStart, run.aEnd).join("")));
      } else {
        container.append(h("ins", { class: "diff-ins" }, result.b.slice(run.bStart, run.bEnd).join("")));
      }
    }
    return container;
  };

  // ---- 主流程 ----

  const run = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (disposed) return;
    const aText = left.value;
    const bText = right.value;
    const opts = options();
    const granularity = opts.granularity ?? "line";
    blankBox.hidden = granularity !== "line";
    viewSelect.disabled = granularity !== "line";

    if (aText === "" && bText === "") {
      output.replaceChildren(h("p", { class: "muted small" }, "在左右两侧分别粘贴原文与新文。"));
      setStats(statLine, []);
      setNotice("");
      return;
    }

    const t0 = performance.now();
    const result = diffText(aText, bText, opts);
    const unit = granularity === "line" ? "行" : "字符";

    setStats(statLine, [
      ["新增", `${result.stats.added} ${unit}`],
      ["删除", `${result.stats.removed} ${unit}`],
      ["未变", `${result.stats.unchanged} ${unit}`],
      ["耗时", `${Math.max(1, Math.round(performance.now() - t0))} ms`],
    ]);

    if (result.identical) {
      setNotice(aText === bText ? "两侧完全一致。" : "在当前忽略规则下，两侧完全一致。", "success");
      output.replaceChildren();
      return;
    }
    if (!result.exact) {
      setNotice("差异过大，超过了编辑距离上限：部分内容按整段替换显示，结果不是最小差异。", "warning");
    } else {
      setNotice("");
    }

    output.replaceChildren(
      granularity === "line"
        ? renderLines(result, viewSelect.value as ViewMode, opts.ignoreCase ?? false)
        : renderTokens(result),
    );
  };

  const schedule = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(run, DEBOUNCE_MS);
  };

  left.addEventListener("input", schedule);
  right.addEventListener("input", schedule);
  for (const control of [granularitySelect, viewSelect, wsInput, caseInput, blankInput]) {
    control.addEventListener("change", run);
  }

  const swapBtn = button("交换", () => {
    const previous = left.value;
    left.value = right.value;
    right.value = previous;
    run();
  });

  // 补丁总是按行生成：词/字符粒度没有对应的标准格式。
  const copyPatch = copyButton(
    () => {
      const opts = options();
      return unifiedDiff(left.value, right.value, {
        ...(opts.ignoreWhitespace ? { ignoreWhitespace: true } : {}),
        ...(opts.ignoreCase ? { ignoreCase: true } : {}),
        ...(opts.ignoreBlankLines ? { ignoreBlankLines: true } : {}),
      });
    },
    ctx.toast,
    "复制为 unified diff",
  );

  const element = h(
    "div",
    { class: "tool-body" },
    h("div", { class: "tool-grid-2" }, field("原文", left), field("新文", right)),
    actions(granularitySelect, viewSelect, wsBox, caseBox, blankBox),
    actions(
      swapBtn,
      button("清空", () => {
        left.value = "";
        right.value = "";
        run();
        left.focus();
      }),
      copyPatch,
    ),
    statLine,
    notice,
    output,
  );

  run();

  return {
    element,
    unmount: () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
};

export default factory;
