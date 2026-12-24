// 时间转换：时间戳、ISO 8601、RFC 2822、HTTP-date 与时区互转。
//
// 交互只有一个输入框：粘贴什么格式都行，自动识别后在下面列出这个时刻的
// 全部表示，每行一个复制按钮。输入框为空时显示「现在」并每秒刷新——
// 打开页面最常见的需求就是看当前时间戳。
//
// 「时区」只影响两件事：没带偏移的输入按它解释，结果里的本地写法按它显示。
// 时间戳、UTC、HTTP-date 与时区无关，切换时区它们不变——这正是
// 排查跨时区问题时需要一眼看清的。

import { h } from "../lib/dom";
import { icon } from "../components/icons";
import type { ToolFactory } from "./types";
import "../styles/tools/time.css";
import {
  INPUT_KIND_LABELS,
  dayOfYear,
  formatHttpDate,
  formatIso,
  formatRelative,
  formatRfc2822,
  formatUtcLabel,
  formatWall,
  isValidTimeZone,
  isoWeek,
  localTimeZone,
  offsetMinutes,
  parseTimeInput,
  wallTime,
  zoneDisplayName,
  zoneLabel,
} from "./time-core";
import type { ParseOk, UnitHint } from "./time-core";
import { zonePicker } from "./zone-picker";

const WEEKDAY_CN = ["日", "一", "二", "三", "四", "五", "六"] as const;

const UNITS: ReadonlyArray<readonly [UnitHint, string]> = [
  ["auto", "自动"],
  ["s", "秒"],
  ["ms", "毫秒"],
  ["us", "微秒"],
  ["ns", "纳秒"],
];

interface Row {
  label: string;
  value: string;
  hint?: string;
}

export const factory: ToolFactory = (ctx) => {
  const params = new URLSearchParams(window.location.search);
  const fromUrlZone = params.get("tz") ?? "";
  let zone = isValidTimeZone(fromUrlZone) ? fromUrlZone : localTimeZone();
  let unit: UnitHint = "auto";
  /** 8 / 12 / 14 位数字按紧凑日期读。输入一变就回到默认（时间戳）。 */
  let preferCompact = false;

  // ---- 输入区 ----
  const input = h("input", {
    class: "input mono time-input",
    attrs: {
      type: "text",
      placeholder: "粘贴时间戳或日期，如 1794053730、2026-11-07 20:15、Sat, 07 Nov 2026 12:15:30 GMT",
      autocomplete: "off",
      spellcheck: "false",
      "aria-label": "时间输入",
      "aria-describedby": "time-detected",
    },
  }) as HTMLInputElement;

  const nowBtn = h("button", { class: "btn", attrs: { type: "button" } }, icon("clock"), "现在");
  const clearBtn = h(
    "button",
    { class: "btn btn--ghost time-clear", attrs: { type: "button", "aria-label": "清空输入", title: "清空" } },
    icon("close"),
  );

  // 单选组按 WAI-ARIA radiogroup 模式：只有选中项可 Tab 到，组内用方向键切换。
  const unitBar = h("div", { class: "time-units", attrs: { role: "radiogroup", "aria-label": "整数时间戳的单位" } });
  const unitButtons = new Map<UnitHint, HTMLButtonElement>();
  const selectUnit = (value: UnitHint, focus = false): void => {
    unit = value;
    paintUnits();
    if (focus) unitButtons.get(value)?.focus();
    render();
  };
  for (const [value, label] of UNITS) {
    const b = h("button", { class: "time-unit", attrs: { type: "button", role: "radio" } }, label);
    b.addEventListener("click", () => selectUnit(value));
    unitButtons.set(value, b);
    unitBar.append(b);
  }
  unitBar.addEventListener("keydown", (e) => {
    const order = UNITS.map(([v]) => v);
    const i = order.indexOf(unit);
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (i + 1) % order.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (i - 1 + order.length) % order.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = order.length - 1;
    if (next < 0) return;
    e.preventDefault();
    selectUnit(order[next] as UnitHint, true);
  });
  function paintUnits(): void {
    for (const [value, b] of unitButtons) {
      const on = value === unit;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
      b.tabIndex = on ? 0 : -1;
    }
  }

  const picker = zonePicker({
    placeholder: "搜索时区：城市、缩写或 UTC+8",
    ariaLabel: "时区",
    keepValue: true,
    onPick: (z) => {
      zone = z;
      syncUrl();
      render();
    },
  });
  picker.input.value = zoneLabel(zone);
  // 失焦时把半截搜索词还原成当前时区名，免得输入框和实际时区对不上。
  picker.input.addEventListener("blur", () => {
    picker.input.value = zoneLabel(zone);
  });
  const localBtn = h("button", { class: "btn btn--sm", attrs: { type: "button" } }, "本机时区");
  localBtn.addEventListener("click", () => {
    zone = localTimeZone();
    picker.input.value = zoneLabel(zone);
    syncUrl();
    render();
  });

  const detectedText = h("span", {});
  // 「也可能是紧凑日期」时给一个切换，而不是让用户去猜怎么改输入。
  const compactBtn = h("button", { class: "time-alt", attrs: { type: "button" } });
  compactBtn.hidden = true;
  compactBtn.addEventListener("click", () => {
    preferCompact = !preferCompact;
    render();
  });
  const detected = h(
    "p",
    { class: "time-detected", id: "time-detected", attrs: { "aria-live": "polite" } },
    detectedText,
    compactBtn,
  );
  /** 只在文字真正变化时写，aria-live 区域被重写就会重新播报。 */
  const setDetected = (text: string, tone: "" | "is-error" | "is-warn"): void => {
    if (detectedText.textContent !== text) detectedText.textContent = text;
    const cls = `time-detected${tone ? ` ${tone}` : ""}`;
    if (detected.className !== cls) detected.className = cls;
  };

  // ---- 结果区 ----
  const hero = h("div", { class: "time-hero" });
  const groups = h("div", { class: "time-groups" });

  const copy = (text: string): void => {
    void navigator.clipboard
      .writeText(text)
      .then(() => ctx.toast.show("已复制", "success"))
      .catch(() => ctx.toast.show("复制失败，请手动选中文本", "error"));
  };

  const rowEl = (row: Row): HTMLElement => {
    const code = h("code", {}, row.value);
    const btn = h(
      "button",
      { class: "time-copy", attrs: { type: "button", "aria-label": `复制${row.label}`, title: "复制" } },
      icon("copy"),
    );
    // 复制时读当前显示的值：实时模式下同一行的内容每秒都在变。
    btn.addEventListener("click", () => copy(code.textContent ?? ""));
    return h(
      "div",
      { class: "time-row" },
      h("dt", {}, row.label, row.hint ? h("span", { class: "time-row-hint" }, row.hint) : null),
      h("dd", {}, code, btn),
    );
  };

  /** 上一次渲染的结构签名：组名与行名都没变时只改文字，不重建节点，焦点与悬停都不丢。 */
  let layoutKey = "";

  const group = (title: string, rows: readonly Row[]): HTMLElement =>
    h(
      "section",
      { class: "time-group", attrs: { "aria-label": title } },
      h("h3", {}, title),
      h("dl", {}, ...rows.map(rowEl)),
    );

  const paint = (epochMs: number, parsed: ParseOk | null): void => {
    const off = offsetMinutes(epochMs, zone);
    const w = wallTime(epochMs, zone);
    const week = isoWeek(w);
    const zoneName = zoneDisplayName(epochMs, zone);

    hero.replaceChildren(
      h("div", { class: "time-hero-main mono" }, formatWall(epochMs, zone)),
      h(
        "div",
        { class: "time-hero-sub" },
        `星期${WEEKDAY_CN[w.weekday]} · ${zoneLabel(zone)} ${formatUtcLabel(off)}${zoneName ? ` · ${zoneName}` : ""}`,
      ),
      h("div", { class: "time-hero-rel" }, parsed ? formatRelative(epochMs, Date.now()) : "当前时间，每秒刷新"),
    );

    const unixRows: Row[] = [
      { label: "秒", value: String(Math.floor(epochMs / 1000)) },
      { label: "毫秒", value: String(epochMs) },
    ];
    if (parsed?.subMs) {
      unixRows.push({
        label: parsed.kind === "unix-ns" ? "纳秒" : "微秒",
        value: `${epochMs}${parsed.subMs}`,
        hint: "保留输入精度",
      });
    }

    const sections: ReadonlyArray<readonly [string, readonly Row[]]> = [
      ["Unix 时间戳", unixRows],
      [
        "标准格式",
        [
          { label: "ISO 8601", value: formatIso(epochMs, zone), hint: "RFC 3339，所选时区" },
          { label: "UTC", value: formatIso(epochMs, "UTC"), hint: "Z 即 UTC" },
            { label: "RFC 2822", value: formatRfc2822(epochMs, zone), hint: "邮件头 Date" },
          { label: "HTTP-date", value: formatHttpDate(epochMs), hint: "GMT，HTTP 头" },
        ].flatMap((r): Row[] => (r.value === null ? [] : [{ label: r.label, value: r.value, hint: r.hint }])),
      ],
      [
        "日历",
        [
          { label: "日期", value: `${w.year} 年 ${w.month} 月 ${w.day} 日 星期${WEEKDAY_CN[w.weekday]}` },
          { label: "ISO 周", value: `${week.year}-W${String(week.week).padStart(2, "0")}-${w.weekday === 0 ? 7 : w.weekday}` },
          { label: "年内第几天", value: `第 ${dayOfYear(w)} 天` },
        ],
      ],
    ];
    const key = sections.map(([t, rows]) => `${t}:${rows.map((r) => r.label).join(",")}`).join("|");
    if (key === layoutKey && groups.childElementCount > 0) {
      const codes = groups.querySelectorAll("code");
      let i = 0;
      for (const [, rows] of sections) {
        for (const r of rows) {
          const c = codes[i];
          if (c && c.textContent !== r.value) c.textContent = r.value;
          i += 1;
        }
      }
      return;
    }
    layoutKey = key;
    groups.replaceChildren(...sections.map(([t, rows]) => group(t, rows)));
  };

  // ---- 刷新与解析 ----
  let timeout: number | undefined;
  let interval: number | undefined;
  const stopTicking = (): void => {
    if (timeout !== undefined) window.clearTimeout(timeout);
    if (interval !== undefined) window.clearInterval(interval);
    timeout = undefined;
    interval = undefined;
  };
  const tick = (): void => paint(Date.now(), null);
  const startTicking = (): void => {
    tick();
    if (timeout !== undefined || interval !== undefined || document.hidden) return;
    // 对齐到整秒，秒数跳变时刚好刷新，而不是比墙钟慢半秒。
    timeout = window.setTimeout(() => {
      timeout = undefined;
      tick();
      interval = window.setInterval(tick, 1000);
    }, 1000 - (Date.now() % 1000));
  };

  const showError = (message: string): void => {
    setDetected(message, "is-error");
    compactBtn.hidden = true;
    hero.replaceChildren();
    groups.replaceChildren();
    layoutKey = "";
  };

  function render(): void {
    const raw = input.value;
    if (raw.trim() === "") {
      setDetected("输入为空，显示当前时间", "");
      compactBtn.hidden = true;
      startTicking();
      return;
    }
    stopTicking();
    try {
      const r = parseTimeInput(raw, zone, unit, { preferCompactDate: preferCompact });
      if (!r.ok) {
        showError(r.error);
        return;
      }
      const label = r.compact ? "紧凑日期（YYYYMMDD）" : INPUT_KIND_LABELS[r.kind];
      const where = r.kind === "wall" ? `（按 ${zoneLabel(zone)} 解释）` : "";
      setDetected(`识别为 ${label}${where}${r.note ? `。${r.note}` : ""}`, r.note && !r.compactAlt ? "is-warn" : "");
      compactBtn.hidden = !(r.compact || r.compactAlt);
      compactBtn.textContent = r.compact ? "改按时间戳读" : "改按日期读";
      paint(r.epochMs, r);
    } catch (e) {
      // 解析器已做范围校验；这里兜住 Intl 在极端输入上的意外，别让界面停在旧结果上。
      showError(e instanceof Error ? `无法换算：${e.message}` : "无法换算这个时刻");
    }
  }

  function syncUrl(): void {
    const url = new URL(window.location.href);
    if (zone === localTimeZone()) url.searchParams.delete("tz");
    else url.searchParams.set("tz", zone);
    history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }

  input.addEventListener("input", () => {
    preferCompact = false;
    render();
  });
  nowBtn.addEventListener("click", () => {
    input.value = String(Math.floor(Date.now() / 1000));
    unit = "auto";
    preferCompact = false;
    paintUnits();
    render();
    input.focus();
  });
  clearBtn.addEventListener("click", () => {
    input.value = "";
    render();
    input.focus();
  });

  // 切到别的标签页时停表，回来立刻补一次，避免后台定时器白跑。
  const onVisibility = (): void => {
    if (document.hidden) stopTicking();
    else if (input.value.trim() === "") startTicking();
  };
  document.addEventListener("visibilitychange", onVisibility);

  const element = h(
    "div",
    { class: "tool-body time-tool" },
    h(
      "div",
      { class: "time-panel" },
      h("div", { class: "time-input-row" }, h("div", { class: "time-input-wrap" }, input, clearBtn), nowBtn),
      detected,
      h(
        "div",
        { class: "time-options" },
        h("div", { class: "time-option" }, h("span", { class: "tool-field-label" }, "时间戳单位"), unitBar),
        h(
          "div",
          { class: "time-option time-option--zone" },
          h("span", { class: "tool-field-label" }, "时区"),
          h("div", { class: "time-zone-row" }, picker.element, localBtn),
        ),
      ),
    ),
    hero,
    groups,
  );

  paintUnits();
  render();

  return {
    element,
    unmount: () => {
      stopTicking();
      picker.dispose();
      document.removeEventListener("visibilitychange", onVisibility);
    },
  };
};

export default factory;
