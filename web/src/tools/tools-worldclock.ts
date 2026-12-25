// 世界时钟：多时区实时对照、跨时区会议换算与酒店大堂质感双模式全屏展示。
//
// 三种展示形态：
//   - standard：多时区卡片管理、入选大堂屏勾选、拖动时间条对照会议时刻；
//   - local：酒店大堂独奏全屏，巨幅 SVG 机械表盘 + 当地标准时间铭牌；
//   - board：酒店大堂世界时钟墙，将所选多个时区在全屏页面优雅展开。
//
// 严格遵守 CSP style-src 'self'：所有模拟表盘指针旋转均走 SVG 原生
// transform="rotate(deg 100 100)" 属性，不使用任何内联 style。

import { h } from "../lib/dom";
import { icon } from "../components/icons";
import type { ToolFactory } from "./types";
import "../styles/tools/time.css";
import {
  canonicalTimeZone,
  dayOfYear,
  formatUtcLabel,
  isoWeek,
  localTimeZone,
  offsetMinutes,
  wallTime,
  zoneDisplayName,
  zoneLabel,
  zonedToEpoch,
  type WallTime,
} from "./time-core";
import { zonePicker } from "./zone-picker";

const SVG_NS = "http://www.w3.org/2000/svg";
const STORAGE_KEY = "hhe.tools.worldclock";
const SELECTED_KEY = "hhe.tools.worldclock.selected";
const TONE_KEY = "hhe.tools.worldclock.tone";
const MAX_ZONES = 24;
const DEFAULT_ZONES = ["Asia/Shanghai", "UTC", "Europe/London", "America/New_York", "America/Los_Angeles", "Asia/Tokyo"];
const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const WEEKDAY_EN = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"] as const;

type Phase = "night" | "dawn" | "day" | "dusk";
type DisplayMode = "standard" | "local" | "board";
type DialTone = "light" | "dark";

function readInitialTone(): DialTone {
  try {
    const raw = localStorage.getItem(TONE_KEY);
    if (raw === "light" || raw === "dark") return raw;
  } catch {
    // 隐私模式回退系统/当前页面主题。
  }
  const attr = document.documentElement.dataset.theme;
  if (attr === "dark") return "dark";
  if (attr === "light") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

const PHASE_LABEL: Readonly<Record<Phase, string>> = {
  night: "NIGHT · 夜间",
  dawn: "DAWN · 拂晓",
  day: "DAY · 白昼",
  dusk: "DUSK · 黄昏",
};

const PHASE_SHORT: Readonly<Record<Phase, string>> = {
  night: "夜间",
  dawn: "拂晓",
  day: "白昼",
  dusk: "黄昏",
};

const pad = (n: number): string => String(n).padStart(2, "0");

/** 规范化、去重、截断。不认识的时区直接丢掉。 */
function cleanZones(list: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const v of list.slice(0, MAX_ZONES * 2)) {
    if (typeof v !== "string") continue;
    const z = canonicalTimeZone(v.trim());
    if (z && !out.includes(z)) out.push(z);
    if (out.length >= MAX_ZONES) break;
  }
  return out;
}

function readSaved(): string[] | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw || raw.length > 4096) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const zones = cleanZones(parsed);
    return zones.length > 0 ? zones : null;
  } catch {
    return null;
  }
}

function readSelected(zones: readonly string[]): Set<string> {
  try {
    const raw = localStorage.getItem(SELECTED_KEY);
    if (raw && raw.length <= 4096) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const cleaned = cleanZones(parsed).filter((z) => zones.includes(z));
        if (cleaned.length > 0) return new Set(cleaned);
      }
    }
  } catch {
    // 隐私模式回退默认全选。
  }
  return new Set(zones);
}

/** 分享链接里的时区；参数为空或全部无效时返回 null。 */
function readShared(): string[] | null {
  const raw = new URLSearchParams(window.location.search).get("z");
  if (raw === null || raw.length > 2048) return null;
  const zones = cleanZones(raw.split(","));
  return zones.length > 0 ? zones : null;
}

function readDisplayParam(query: URLSearchParams): DisplayMode {
  const raw = query.get("display");
  if (raw === "local" || raw === "board") return raw;
  return "standard";
}

function cityEnglish(zone: string): string {
  if (zone === "UTC") return "UTC";
  const last = zone.split("/").pop() ?? zone;
  return last.replace(/_/gu, " ").toUpperCase();
}

/** 两个时区在同一时刻的日期差：「次日」「前一天」。 */
function dayShift(epochMs: number, zone: string, base: string): string {
  const a = wallTime(epochMs, zone);
  const b = wallTime(epochMs, base);
  const da = Date.UTC(a.year, a.month - 1, a.day);
  const db = Date.UTC(b.year, b.month - 1, b.day);
  const d = Math.round((da - db) / 86_400_000);
  if (d === 0) return "";
  if (d === 1) return "次日";
  if (d === -1) return "前一天";
  return d > 0 ? `+${d} 天` : `${d} 天`;
}

/** 与基准时区的时差文字：「快 8 小时」「慢 13 小时」「相同」。 */
function diffText(epochMs: number, zone: string, base: string): string {
  const d = offsetMinutes(epochMs, zone) - offsetMinutes(epochMs, base);
  if (d === 0) return "时差 0";
  const abs = Math.abs(d);
  const hh = Math.floor(abs / 60);
  const mm = abs % 60;
  const text = mm === 0 ? `${hh} 小时` : `${hh} 小时 ${mm} 分`;
  return d > 0 ? `快 ${text}` : `慢 ${text}`;
}

function phase(hour: number): Phase {
  if (hour < 6) return "night";
  if (hour < 9) return "dawn";
  if (hour < 18) return "day";
  if (hour < 22) return "dusk";
  return "night";
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

interface AnalogClock {
  element: SVGSVGElement;
  update: (w: WallTime, showSeconds: boolean) => void;
}

/** 纯矢量 SVG 酒店大堂精密模拟表盘。旋转仅使用 transform 属性以符合 CSP。 */
function createAnalogClock(variant: "hero" | "wall" | "mini"): AnalogClock {
  const detailed = variant !== "mini";
  const svg = svgEl("svg", {
    viewBox: "0 0 200 200",
    class: `dial dial--${variant}`,
    "aria-hidden": "true",
    focusable: "false",
  });

  svg.append(
    svgEl("circle", { cx: 100, cy: 100, r: 96, class: "dial-bezel-outer" }),
    svgEl("circle", { cx: 100, cy: 100, r: 90, class: "dial-bezel-inner" }),
    svgEl("circle", { cx: 100, cy: 100, r: 85, class: "dial-face" }),
  );

  if (detailed) {
    svg.append(svgEl("circle", { cx: 100, cy: 100, r: 78, class: "dial-track" }));
  }

  const addTick = (x: number, w: number, h: number, cls: string, angle: number): void => {
    svg.append(svgEl("rect", { x, y: 19, width: w, height: h, rx: 1, class: cls, transform: `rotate(${angle} 100 100)` }));
  };
  for (let i = 0; i < 60; i += 1) {
    const isHour = i % 5 === 0;
    if (!detailed && !isHour) continue;
    const angle = i * 6;
    if (i === 0) {
      const h = detailed ? 14 : 16;
      addTick(96.2, 2.8, h, "dial-tick--12", angle);
      addTick(101, 2.8, h, "dial-tick--12", angle);
    } else if (isHour) {
      const c = i % 15 === 0;
      addTick(c ? 98.2 : 98.8, c ? 3.6 : 2.4, c ? (detailed ? 14 : 15) : (detailed ? 10 : 11), c ? "dial-tick--cardinal" : "dial-tick--hour", angle);
    } else {
      svg.append(svgEl("line", { x1: 100, y1: 20, x2: 100, y2: 24.5, class: "dial-tick--min", transform: `rotate(${angle} 100 100)` }));
    }
  }

  let phaseText: SVGTextElement | null = null;
  if (detailed) {
    const brand = svgEl("text", { x: 100, y: 69, class: "dial-brand", "text-anchor": "middle" });
    brand.textContent = "CHRONOMETER";
    phaseText = svgEl("text", { x: 100, y: 141, class: "dial-phase-text", "text-anchor": "middle" });
    svg.append(brand, phaseText);
  }

  const hourGroup = svgEl("g", { class: "dial-hand dial-hand--hour" });
  hourGroup.append(
    svgEl("polygon", { points: "97,108 98.2,52 100,45 101.8,52 103,108" }),
  );

  const minuteGroup = svgEl("g", { class: "dial-hand dial-hand--minute" });
  minuteGroup.append(
    svgEl("polygon", { points: "97.6,111 98.6,33 100,26 101.4,33 102.4,111" }),
  );

  const secondGroup = svgEl("g", { class: "dial-hand dial-hand--second" });
  secondGroup.append(
    svgEl("line", { x1: 100, y1: 124, x2: 100, y2: 25, class: "dial-second-shaft" }),
    svgEl("circle", { cx: 100, cy: 118, r: 3.4, class: "dial-second-ring" }),
  );

  svg.append(
    hourGroup,
    minuteGroup,
    secondGroup,
    svgEl("circle", { cx: 100, cy: 100, r: detailed ? 5.6 : 7, class: "dial-cap-outer" }),
    svgEl("circle", { cx: 100, cy: 100, r: detailed ? 2.4 : 3.2, class: "dial-cap-inner" }),
  );

  let lastPhase: Phase | null = null;
  const update = (w: WallTime, showSeconds: boolean): void => {
    const hDeg = ((w.hour % 12) + w.minute / 60 + w.second / 3600) * 30;
    const mDeg = (w.minute + w.second / 60) * 6;
    const sDeg = w.second * 6;
    hourGroup.setAttribute("transform", `rotate(${hDeg.toFixed(2)} 100 100)`);
    minuteGroup.setAttribute("transform", `rotate(${mDeg.toFixed(2)} 100 100)`);
    secondGroup.setAttribute("transform", `rotate(${sDeg.toFixed(1)} 100 100)`);
    if (showSeconds) secondGroup.removeAttribute("visibility");
    else secondGroup.setAttribute("visibility", "hidden");
    const p = phase(w.hour);
    if (p !== lastPhase) {
      lastPhase = p;
      svg.setAttribute("data-phase", p);
      if (phaseText) phaseText.textContent = variant === "hero" ? PHASE_LABEL[p] : p.toUpperCase();
    }
  };

  return { element: svg, update };
}

interface LobbyPlaque {
  zone: string;
  dial: AnalogClock;
  hm: HTMLElement;
  sec: HTMLElement;
  date: HTMLElement;
  diff: HTMLElement;
  root: HTMLElement;
}

export const factory: ToolFactory = (ctx) => {
  const deviceZone = localTimeZone();
  const saved = readSaved();
  const shared = readShared();
  let previewing = shared !== null && JSON.stringify(shared) !== JSON.stringify(saved);
  let zones = shared ?? saved ?? cleanZones(DEFAULT_ZONES);
  if (zones.length === 0) zones = [deviceZone];
  let selected = readSelected(zones);
  let base = zones[0] ?? deviceZone;
  let pinned: number | null = null;
  let displayMode: DisplayMode = readDisplayParam(ctx.query);
  let dialTone: DialTone = readInitialTone();
  let enteredViaFullscreenButton = false;
  let wakeLock: WakeLockSentinel | null = null;
  let returnFocusEl: HTMLElement | null = null;

  const setUrlParam = (key: string, value: string | null): void => {
    const url = new URL(window.location.href);
    if (value === null) {
      if (!url.searchParams.has(key)) return;
      url.searchParams.delete(key);
    } else {
      if (url.searchParams.get(key) === value) return;
      url.searchParams.set(key, value);
    }
    history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
  };

  const saveZones = (): void => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(zones));
    } catch {
      // 隐私模式下忽略。
    }
    previewing = false;
    setUrlParam("z", null);
    paintPreview();
  };

  const saveSelected = (): void => {
    try {
      localStorage.setItem(SELECTED_KEY, JSON.stringify(zones.filter((z) => selected.has(z))));
    } catch {
      // 隐私模式下忽略。
    }
  };

  const syncDisplayUrl = (mode: DisplayMode): void => {
    setUrlParam("display", mode === "standard" ? null : mode);
  };

  const acquireWakeLock = (): void => {
    if (!navigator.wakeLock || wakeLock !== null) return;
    void navigator.wakeLock
      .request("screen")
      .then((sentinel) => {
        if (displayMode === "standard") {
          void sentinel.release().catch(() => {});
          return;
        }
        wakeLock = sentinel;
      })
      .catch(() => {
        // 浏览器策略不允许时静默忽略。
      });
  };

  const releaseWakeLock = (): void => {
    if (!wakeLock) return;
    const current = wakeLock;
    wakeLock = null;
    void current.release().catch(() => {});
  };

  const selectedOrdered = (): string[] => {
    const list = zones.filter((z) => selected.has(z));
    return list.length > 0 ? list : [zones[0] ?? deviceZone];
  };

  // ---- 分享预览条 ----
  const preview = h("div", { class: "clock-preview", attrs: { role: "status" } });
  function paintPreview(): void {
    preview.hidden = !previewing;
    if (!previewing) {
      preview.replaceChildren();
      return;
    }
    const keep = h("button", { class: "btn btn--sm btn--primary", attrs: { type: "button" } }, "保存为我的列表");
    keep.addEventListener("click", () => {
      saveZones();
      saveSelected();
      ctx.toast.show("已保存", "success");
    });
    const back = h(
      "button",
      { class: "btn btn--sm", attrs: { type: "button" } },
      saved ? "回到我的列表" : "使用默认列表",
    );
    back.addEventListener("click", () => {
      zones = saved ?? cleanZones(DEFAULT_ZONES);
      selected = readSelected(zones);
      previewing = false;
      setUrlParam("z", null);
      paintPreview();
      build();
    });
    preview.replaceChildren(
      h("span", {}, `正在查看分享的 ${zones.length} 个时区，还没有保存到本机。`),
      keep,
      back,
    );
  }

  // ---- 全屏表盘启动控制栏 ----
  const showcaseMeta = h("p", { class: "clock-showcase-meta" });
  const selectAllBtn = h("button", { class: "btn btn--sm btn--ghost", attrs: { type: "button" } }, "全选");
  const selectTop4Btn = h("button", { class: "btn btn--sm btn--ghost", attrs: { type: "button" } }, "仅前 4 城");
  const openLocalBtn = h(
    "button",
    { class: "btn btn--sm btn--brass", attrs: { type: "button" } },
    icon("maximize"),
    "当地时间全屏",
  );
  const openBoardBtn = h(
    "button",
    { class: "btn btn--sm", attrs: { type: "button" } },
    icon("globe"),
    "已选时区全屏",
  );

  selectAllBtn.addEventListener("click", () => {
    selected = new Set(zones);
    saveSelected();
    build();
    ctx.toast.show(`已全选 ${zones.length} 个时区`, "success");
  });
  selectTop4Btn.addEventListener("click", () => {
    selected = new Set(zones.slice(0, 4));
    saveSelected();
    build();
    ctx.toast.show("已选择前 4 个时区", "success");
  });

  const showcaseBar = h(
    "div",
    { class: "clock-showcase-bar" },
    h(
      "div",
      { class: "clock-showcase-info" },
      h("span", { class: "clock-showcase-kicker" }, "全屏表盘展示"),
      showcaseMeta,
    ),
    h(
      "div",
      { class: "clock-showcase-actions" },
      selectAllBtn,
      selectTop4Btn,
      openLocalBtn,
      openBoardBtn,
    ),
  );

  function updateShowcaseControls(): void {
    const count = selectedOrdered().length;
    showcaseMeta.textContent = `已选 ${count} / ${zones.length} 个时区用于多时区全屏，点击卡片底部「全屏展示」可自由增减。`;
    openBoardBtn.replaceChildren(icon("globe"), `已选时区 (${count}) 全屏`);
    selectAllBtn.hidden = count === zones.length;
    selectTop4Btn.hidden = zones.length <= 4 || (count === 4 && zones.slice(0, 4).every((z) => selected.has(z)));
    lobbyTabBoard.textContent = `已选时区 (${count})`;
  }

  // ---- 标准视图网格与工具条 ----
  const grid = h("div", { class: "clock-grid", attrs: { role: "list" } });
  const status = h("p", { class: "clock-status", attrs: { "aria-live": "polite" } });

  const slider = h("input", {
    class: "clock-slider",
    attrs: { type: "range", min: "0", max: "1439", step: "1", "aria-label": "对照时刻（基准时区当天）" },
  }) as HTMLInputElement;
  slider.addEventListener("keydown", (e) => {
    const step =
      e.key === "ArrowRight" || e.key === "ArrowUp"
        ? 15
        : e.key === "ArrowLeft" || e.key === "ArrowDown"
          ? -15
          : 0;
    if (step === 0) return;
    e.preventDefault();
    const v = Number(slider.value);
    const next = step > 0 ? Math.floor(v / 15) * 15 + 15 : Math.ceil(v / 15) * 15 - 15;
    slider.value = String(Math.max(0, Math.min(1439, next)));
    setFromSlider();
  });

  const sliderLabel = h("span", { class: "clock-slider-label mono" });
  const nowBtn = h("button", { class: "btn btn--sm", attrs: { type: "button" } }, icon("refresh"), "回到现在");
  const dayPrev = h(
    "button",
    { class: "btn btn--sm btn--ghost", attrs: { type: "button", "aria-label": "前一天", title: "前一天" } },
    "‹",
  );
  const dayNext = h(
    "button",
    { class: "btn btn--sm btn--ghost", attrs: { type: "button", "aria-label": "后一天", title: "后一天" } },
    "›",
  );

  const picker = zonePicker({
    placeholder: "添加时区：城市、缩写或 UTC+8",
    ariaLabel: "添加时区",
    onPick: (z) => {
      if (zones.includes(z)) {
        ctx.toast.show(`${zoneLabel(z)} 已在列表里`, "error");
        return;
      }
      if (zones.length >= MAX_ZONES) {
        ctx.toast.show(`最多 ${MAX_ZONES} 个时区`, "error");
        return;
      }
      zones = [...zones, z];
      selected.add(z);
      saveZones();
      saveSelected();
      build();
      picker.input.focus();
      ctx.toast.show(`已添加 ${zoneLabel(z)}`, "success");
    },
  });

  const shareBtn = h("button", { class: "btn btn--sm", attrs: { type: "button" } }, icon("link"), "复制链接");
  shareBtn.addEventListener("click", () => {
    const url = new URL(window.location.href);
    url.searchParams.set("z", zones.join(","));
    void navigator.clipboard
      .writeText(url.toString())
      .then(() => ctx.toast.show("已复制链接，打开即是这组时区", "success"))
      .catch(() => ctx.toast.show("复制失败", "error"));
  });

  interface Card {
    zone: string;
    root: HTMLElement;
    dial: AnalogClock;
    time: HTMLElement;
    date: HTMLElement;
    meta: HTMLElement;
    phaseBadge: HTMLElement;
    editor: HTMLInputElement;
  }
  let cards: Card[] = [];

  const move = (zone: string, delta: number): void => {
    const i = zones.indexOf(zone);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= zones.length) return;
    const next = [...zones];
    [next[i], next[j]] = [next[j] as string, next[i] as string];
    zones = next;
    saveZones();
    saveSelected();
    build({ focus: { zone, action: delta < 0 ? "up" : "down" } });
  };

  const remove = (zone: string): void => {
    if (zones.length <= 1) {
      ctx.toast.show("至少保留一个时区", "error");
      return;
    }
    const i = zones.indexOf(zone);
    zones = zones.filter((z) => z !== zone);
    selected.delete(zone);
    if (selected.size === 0 && zones[0]) selected.add(zones[0]);
    if (base === zone) base = zones[0] as string;
    saveZones();
    saveSelected();
    const next = zones[Math.min(i, zones.length - 1)] as string;
    build({ focus: { zone: next, action: "remove" } });
    ctx.toast.show(`已删除 ${zoneLabel(zone)}`, "success");
  };

  const iconBtn = (
    label: string,
    name: Parameters<typeof icon>[0] | null,
    text: string | null,
    onClick: () => void,
    action: string,
  ): HTMLButtonElement => {
    const b = h(
      "button",
      { class: "clock-action", attrs: { type: "button", "aria-label": label, title: label, "data-action": action } },
      name ? icon(name) : text,
    ) as HTMLButtonElement;
    b.addEventListener("click", onClick);
    return b;
  };

  const makeCard = (zone: string, index: number): Card => {
    const dial = createAnalogClock("mini");
    const time = h("div", { class: "clock-time mono" });
    const date = h("div", { class: "clock-date" });
    const meta = h("div", { class: "clock-meta" });
    const phaseBadge = h("span", { class: "clock-phase-badge" });
    const editor = h("input", {
      class: "clock-editor mono",
      attrs: { type: "time", step: "60", "aria-label": `${zoneLabel(zone)} 的时间` },
    }) as HTMLInputElement;
    editor.addEventListener("change", () => {
      const m = /^(\d{2}):(\d{2})$/u.exec(editor.value);
      if (!m) return;
      const ref = wallTime(pinned ?? Date.now(), zone);
      pinned = zonedToEpoch(
        { year: ref.year, month: ref.month, day: ref.day, hour: Number(m[1]), minute: Number(m[2]) },
        zone,
      ).epochMs;
      paint();
    });

    const isPicked = selected.has(zone);
    const pickBtn = h(
      "button",
      {
        class: `clock-pick${isPicked ? " is-on" : ""}`,
        attrs: {
          type: "button",
          "aria-pressed": isPicked ? "true" : "false",
          title: isPicked ? "已入选全屏展示，点击取消" : "点击加入全屏展示",
          "data-action": "pick",
        },
      },
      isPicked ? "✓ 全屏展示" : "+ 全屏展示",
    );
    pickBtn.addEventListener("click", () => {
      if (selected.has(zone)) {
        if (selected.size <= 1) {
          ctx.toast.show("至少保留一个全屏展示时区", "error");
          return;
        }
        selected.delete(zone);
      } else {
        selected.add(zone);
      }
      saveSelected();
      build({ focus: { zone, action: "pick" } });
    });

    const isBase = zone === base;
    const baseBtn = h(
      "button",
      {
        class: `clock-base${isBase ? " is-on" : ""}`,
        attrs: {
          type: "button",
          "aria-pressed": isBase ? "true" : "false",
          title: "设为基准：时差与日期差相对它计算",
          "data-action": "base",
        },
      },
      isBase ? "基准" : "设为基准",
    );
    baseBtn.addEventListener("click", () => {
      base = zone;
      build({ focus: { zone, action: "base" } });
    });

    const root = h(
      "article",
      {
        class: `clock-card${isPicked ? " is-selected" : ""}`,
        attrs: { role: "listitem", "aria-label": zoneLabel(zone) },
        dataset: { zone },
      },
      h(
        "header",
        { class: "clock-head" },
        h(
          "div",
          { class: "clock-title-group" },
          dial.element,
          h(
            "div",
            { class: "clock-name" },
            h("strong", {}, zoneLabel(zone)),
            h("span", { class: "clock-iana" }, `${zone}`),
          ),
        ),
        h(
          "div",
          { class: "clock-actions" },
          index > 0 ? iconBtn(`上移 ${zoneLabel(zone)}`, null, "↑", () => move(zone, -1), "up") : null,
          index < zones.length - 1 ? iconBtn(`下移 ${zoneLabel(zone)}`, null, "↓", () => move(zone, 1), "down") : null,
          iconBtn(`删除 ${zoneLabel(zone)}`, "close", null, () => remove(zone), "remove"),
        ),
      ),
      h("div", { class: "clock-readout" }, time, phaseBadge),
      editor,
      date,
      h("div", { class: "clock-foot" }, meta, h("div", { class: "clock-foot-actions" }, pickBtn, baseBtn)),
    );
    return { zone, root, dial, time, date, meta, phaseBadge, editor };
  };

  // ---- 全屏表盘舞台 ----
  const lobbyStage = h("div", {
    class: "lobby-stage",
    attrs: { role: "dialog", "aria-modal": "true", "aria-label": "世界时钟全屏展示", hidden: true },
  });
  const lobbyTitle = h("span", { class: "lobby-topbar-title" });
  const lobbyTabLocal = h("button", { class: "lobby-tab", attrs: { type: "button" } }, "当地时间");
  const lobbyTabBoard = h("button", { class: "lobby-tab", attrs: { type: "button" } }, "已选时区");
  const lobbyToneBtn = h("button", {
    class: "lobby-btn",
    attrs: { type: "button", title: "切换亮色 / 暗色表盘 (T)" },
  });
  const lobbyFsBtn = h(
    "button",
    { class: "lobby-btn", attrs: { type: "button", title: "切换浏览器全屏 (F)" } },
    icon("maximize"),
    "原生全屏",
  );
  const lobbyExitBtn = h(
    "button",
    { class: "lobby-btn lobby-btn--exit", attrs: { type: "button", title: "退出全屏展示 (Esc)" } },
    icon("collapse"),
    "退出 (Esc)",
  );

  const paintTone = (): void => {
    lobbyStage.dataset.tone = dialTone;
    const toLight = dialTone === "dark";
    lobbyToneBtn.replaceChildren(icon(toLight ? "sun" : "moon"), toLight ? "亮色表盘" : "暗色表盘");
    lobbyToneBtn.setAttribute("aria-label", toLight ? "切换为亮色表盘" : "切换为暗色表盘");
  };
  paintTone();

  lobbyToneBtn.addEventListener("click", () => {
    dialTone = dialTone === "light" ? "dark" : "light";
    try {
      localStorage.setItem(TONE_KEY, dialTone);
    } catch {
      // 隐私模式忽略。
    }
    paintTone();
  });

  const lobbyBody = h("div", { class: "lobby-body" });

  // 模式一：当地时间独奏屏
  const soloDial = createAnalogClock("hero");
  const isPosixLocal = deviceZone.startsWith("Etc/GMT");
  const soloEn = h("p", { class: "lobby-solo-en" }, isPosixLocal ? "LOCAL TIME" : cityEnglish(deviceZone));
  const soloZh = h("h2", { class: "lobby-solo-zh" }, isPosixLocal ? "当地时间" : zoneLabel(deviceZone));
  const soloMeta = h("p", { class: "lobby-solo-meta" });
  const soloHm = h("span", { class: "lobby-solo-hm" });
  const soloSec = h("span", { class: "lobby-solo-sec" });
  const soloDate = h("p", { class: "lobby-solo-date" });
  const soloSub = h("p", { class: "lobby-solo-sub" });

  const soloView = h(
    "div",
    { class: "lobby-solo" },
    h("div", { class: "lobby-solo-dial-wrap" }, soloDial.element),
    h(
      "div",
      { class: "lobby-solo-plate" },
      h("p", { class: "lobby-kicker" }, "LOCAL TIME · 当地标准时间"),
      soloEn,
      soloZh,
      soloMeta,
      h("div", { class: "lobby-solo-time mono" }, soloHm, soloSec),
      soloDate,
      soloSub,
    ),
  );

  // 模式二：已选时区大堂时钟墙
  const wallView = h("div", { class: "lobby-wall", attrs: { role: "list" } });
  let wallPlaques: LobbyPlaque[] = [];

  function buildWall(): void {
    const active = selectedOrdered();
    wallView.dataset.count = String(active.length);
    wallPlaques = active.map((zone) => {
      const dial = createAnalogClock("wall");
      const hm = h("span", { class: "lobby-plaque-hm" });
      const sec = h("span", { class: "lobby-plaque-sec" });
      const date = h("p", { class: "lobby-plaque-date" });
      const diff = h("p", { class: "lobby-plaque-diff" });
      const badge =
        zone === deviceZone
          ? h("span", { class: "lobby-plaque-badge" }, "LOCAL")
          : zone === base
            ? h("span", { class: "lobby-plaque-badge" }, "基准")
            : null;
      const root = h(
        "article",
        {
          class: `lobby-plaque${zone === deviceZone || zone === base ? " is-primary" : ""}`,
          attrs: { role: "listitem", "aria-label": zoneLabel(zone) },
        },
        badge,
        h("div", { class: "lobby-plaque-dial" }, dial.element),
        h(
          "div",
          { class: "lobby-plaque-plate" },
          h("p", { class: "lobby-plaque-en" }, cityEnglish(zone)),
          h("h3", { class: "lobby-plaque-zh" }, zoneLabel(zone)),
          h("div", { class: "lobby-plaque-time mono" }, hm, sec),
          date,
          diff,
        ),
      );
      return { zone, dial, hm, sec, date, diff, root };
    });
    wallView.replaceChildren(...wallPlaques.map((p) => p.root));
  }

  lobbyStage.append(
    h(
      "header",
      { class: "lobby-topbar" },
      h("div", { class: "lobby-brand" }, h("span", { class: "lobby-dot", attrs: { "aria-hidden": "true" } }), lobbyTitle),
      h("div", { class: "lobby-tabs", attrs: { role: "tablist", "aria-label": "全屏时钟展示模式" } }, lobbyTabLocal, lobbyTabBoard),
      h("div", { class: "lobby-controls" }, lobbyToneBtn, lobbyFsBtn, lobbyExitBtn),
    ),
    lobbyBody,
  );

  function syncFullscreenButton(): void {
    const isFs = document.fullscreenElement === lobbyStage;
    lobbyFsBtn.replaceChildren(icon(isFs ? "collapse" : "maximize"), isFs ? "退出原生全屏" : "原生全屏");
  }

  function applyDisplayMode(mode: DisplayMode, options: { requestFs?: boolean; fromFullscreenExit?: boolean } = {}): void {
    const prev = displayMode;
    displayMode = mode;
    syncDisplayUrl(mode);
    const open = mode !== "standard";
    lobbyStage.hidden = !open;
    document.body.classList.toggle("is-lobby-open", open);
    const topbar = document.querySelector<HTMLElement>(".topbar");
    if (topbar) topbar.inert = open;

    if (!open) {
      enteredViaFullscreenButton = false;
      releaseWakeLock();
      if (!options.fromFullscreenExit && document.fullscreenElement === lobbyStage) {
        void document.exitFullscreen().catch(() => {});
      }
      if (prev !== "standard") {
        (returnFocusEl ?? openLocalBtn).focus({ preventScroll: true });
        returnFocusEl = null;
      }
      paint();
      return;
    }

    if (prev === "standard") {
      returnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    lobbyTabLocal.classList.toggle("is-active", mode === "local");
    lobbyTabLocal.setAttribute("aria-selected", String(mode === "local"));
    lobbyTabBoard.classList.toggle("is-active", mode === "board");
    lobbyTabBoard.setAttribute("aria-selected", String(mode === "board"));
    lobbyTitle.textContent = mode === "local" ? "当地时间 · LOCAL TIME" : "世界时钟 · WORLD TIME";
    lobbyStage.dataset.mode = mode;
    paintTone();

    if (mode === "local") {
      lobbyBody.replaceChildren(soloView);
    } else {
      buildWall();
      lobbyBody.replaceChildren(wallView);
    }

    paint();
    acquireWakeLock();
    syncFullscreenButton();

    if (options.requestFs && document.fullscreenElement !== lobbyStage && lobbyStage.requestFullscreen) {
      enteredViaFullscreenButton = true;
      void lobbyStage.requestFullscreen().catch(() => {
        enteredViaFullscreenButton = false;
      });
    }
    lobbyExitBtn.focus({ preventScroll: true });
  }

  openLocalBtn.addEventListener("click", () => applyDisplayMode("local", { requestFs: true }));
  openBoardBtn.addEventListener("click", () => applyDisplayMode("board", { requestFs: true }));
  lobbyTabLocal.addEventListener("click", () => applyDisplayMode("local"));
  lobbyTabBoard.addEventListener("click", () => applyDisplayMode("board"));
  lobbyExitBtn.addEventListener("click", () => applyDisplayMode("standard"));
  lobbyFsBtn.addEventListener("click", () => {
    if (document.fullscreenElement === lobbyStage) {
      enteredViaFullscreenButton = false;
      void document.exitFullscreen().catch(() => {});
    } else if (lobbyStage.requestFullscreen) {
      enteredViaFullscreenButton = true;
      void lobbyStage.requestFullscreen().catch(() => {
        enteredViaFullscreenButton = false;
      });
    }
  });

  const onFullscreenChange = (): void => {
    syncFullscreenButton();
    if (document.fullscreenElement !== lobbyStage && enteredViaFullscreenButton && displayMode !== "standard") {
      enteredViaFullscreenButton = false;
      applyDisplayMode("standard", { fromFullscreenExit: true });
    }
  };
  document.addEventListener("fullscreenchange", onFullscreenChange);

  const onKeyDown = (e: KeyboardEvent): void => {
    if (displayMode === "standard") return;
    if (e.key === "Escape") {
      e.preventDefault();
      applyDisplayMode("standard");
    } else if ((e.key === "f" || e.key === "F") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      lobbyFsBtn.click();
    } else if ((e.key === "t" || e.key === "T") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      lobbyToneBtn.click();
    }
  };
  document.addEventListener("keydown", onKeyDown);

  function build(options: { focus?: { zone: string; action: string } } = {}): void {
    if (!zones.includes(base)) base = zones[0] as string;
    if (selected.size === 0 && zones[0]) selected.add(zones[0]);
    cards = zones.map(makeCard);
    grid.replaceChildren(...cards.map((c) => c.root));
    updateShowcaseControls();
    if (displayMode === "board") buildWall();
    paint();
    const f = options.focus;
    if (f) {
      const card = grid.querySelector<HTMLElement>(`[data-zone="${CSS.escape(f.zone)}"]`);
      const btn =
        card?.querySelector<HTMLButtonElement>(`[data-action="${f.action}"]`) ??
        card?.querySelector<HTMLButtonElement>(".clock-action");
      (btn ?? picker.input).focus();
    }
  }

  function paint(): void {
    const t = pinned ?? Date.now();
    const live = pinned === null;

    if (displayMode === "standard") {
      for (const c of cards) {
        const w = wallTime(t, c.zone);
        const p = phase(w.hour);
        const hhmm = `${pad(w.hour)}:${pad(w.minute)}`;
        c.dial.update(w, live);
        if (live) c.time.replaceChildren(hhmm, h("span", { class: "clock-sec" }, `:${pad(w.second)}`));
        else c.time.replaceChildren(hhmm);
        c.phaseBadge.textContent = PHASE_SHORT[p];
        c.phaseBadge.dataset.phase = p;
        if (document.activeElement !== c.editor) c.editor.value = hhmm;
        const shift = dayShift(t, c.zone, base);
        c.date.textContent = `${w.month} 月 ${w.day} 日 ${WEEKDAY_CN[w.weekday]}${shift ? ` · ${shift}` : ""}`;
        const off = offsetMinutes(t, c.zone);
        const name = zoneDisplayName(t, c.zone);
        c.meta.textContent = `${formatUtcLabel(off)}${name ? ` · ${name}` : ""}${c.zone === base ? "" : ` · ${diffText(t, c.zone, base)}`}`;
        c.root.dataset.phase = p;
      }
      const bw = wallTime(t, base);
      const minutes = bw.hour * 60 + bw.minute;
      if (document.activeElement !== slider) slider.value = String(minutes);
      const label = `${zoneLabel(base)} ${bw.month}/${bw.day} ${pad(bw.hour)}:${pad(bw.minute)}`;
      if (sliderLabel.textContent !== label) sliderLabel.textContent = label;
      slider.setAttribute("aria-valuetext", `${zoneLabel(base)} ${bw.month} 月 ${bw.day} 日 ${pad(bw.hour)}:${pad(bw.minute)}`);
      nowBtn.hidden = live;
      grid.classList.toggle("is-pinned", !live);
      const statusText = live ? "实时" : "对照模式：所有时钟显示同一时刻";
      if (status.textContent !== statusText) status.textContent = statusText;
      status.classList.toggle("is-pinned", !live);
      return;
    }

    if (displayMode === "local") {
      const now = Date.now();
      const w = wallTime(now, deviceZone);
      const off = offsetMinutes(now, deviceZone);
      const name = zoneDisplayName(now, deviceZone);
      const wk = isoWeek(w);
      const doy = dayOfYear(w);
      soloDial.update(w, true);
      soloHm.textContent = `${pad(w.hour)}:${pad(w.minute)}`;
      soloSec.textContent = `:${pad(w.second)}`;
      soloMeta.textContent = `${formatUtcLabel(off)}${name ? ` · ${name}` : ""}`;
      soloDate.textContent = `${w.year} 年 ${w.month} 月 ${w.day} 日 · ${WEEKDAY_CN[w.weekday]} ${WEEKDAY_EN[w.weekday]}`;
      soloSub.textContent = `第 ${wk.week} 周 · 全年第 ${doy} 天`;
      return;
    }

    // board 模式：大堂世界时钟墙始终实时走秒
    const now = Date.now();
    for (const p of wallPlaques) {
      const w = wallTime(now, p.zone);
      const off = offsetMinutes(now, p.zone);
      const shift = dayShift(now, p.zone, base);
      p.dial.update(w, true);
      p.hm.textContent = `${pad(w.hour)}:${pad(w.minute)}`;
      p.sec.textContent = `:${pad(w.second)}`;
      p.date.textContent = `${w.month}月${w.day}日 ${WEEKDAY_CN[w.weekday]}${shift ? ` · ${shift}` : ""}`;
      p.diff.textContent = `${formatUtcLabel(off)}${p.zone === base ? " · 基准" : ` · ${diffText(now, p.zone, base)}`}`;
      p.root.dataset.phase = phase(w.hour);
    }
  }

  function setFromSlider(dayDelta = 0, snap = false): void {
    const ref = wallTime(pinned ?? Date.now(), base);
    let minutes = Number(slider.value);
    if (snap) minutes = Math.min(1425, Math.round(minutes / 15) * 15);
    const d = new Date(Date.UTC(2000, 0, 1));
    d.setUTCFullYear(ref.year, ref.month - 1, ref.day + dayDelta);
    pinned = zonedToEpoch(
      { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: Math.floor(minutes / 60), minute: minutes % 60 },
      base,
    ).epochMs;
    paint();
  }
  slider.addEventListener("input", () => setFromSlider(0, true));
  dayPrev.addEventListener("click", () => setFromSlider(-1));
  dayNext.addEventListener("click", () => setFromSlider(1));
  nowBtn.addEventListener("click", () => {
    pinned = null;
    paint();
  });

  // ---- 计时：对齐整秒；后台标签页停表 ----
  let timeout: number | undefined;
  let interval: number | undefined;
  const stop = (): void => {
    if (timeout !== undefined) window.clearTimeout(timeout);
    if (interval !== undefined) window.clearInterval(interval);
    timeout = undefined;
    interval = undefined;
  };
  const start = (): void => {
    if (timeout !== undefined || interval !== undefined || document.hidden) return;
    timeout = window.setTimeout(() => {
      timeout = undefined;
      if (pinned === null || displayMode !== "standard") paint();
      interval = window.setInterval(() => {
        if (pinned === null || displayMode !== "standard") paint();
      }, 1000);
    }, 1000 - (Date.now() % 1000));
  };
  const onVisibility = (): void => {
    if (document.hidden) {
      stop();
    } else {
      paint();
      start();
      if (displayMode !== "standard") acquireWakeLock();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);

  const scrubberScale = h(
    "div",
    { class: "clock-scrubber-scale", attrs: { "aria-hidden": "true" } },
    h("span", {}, "00:00"),
    h("span", {}, "06:00"),
    h("span", {}, "12:00"),
    h("span", {}, "18:00"),
    h("span", {}, "24:00"),
  );

  const element = h(
    "div",
    { class: "tool-body clock-tool" },
    preview,
    showcaseBar,
    h("div", { class: "clock-toolbar" }, h("div", { class: "clock-add" }, icon("plus"), picker.element), shareBtn),
    grid,
    h(
      "div",
      { class: "clock-scrubber" },
      h("div", { class: "clock-scrubber-head" }, h("span", { class: "tool-field-label" }, "对照时刻"), status, nowBtn),
      h("div", { class: "clock-scrubber-row" }, dayPrev, slider, dayNext, sliderLabel),
      scrubberScale,
      h("p", { class: "tool-field-hint" }, "拖动时间条，或直接改任意卡片里的时间，所有时区一起换算。"),
    ),
    lobbyStage,
  );

  paintPreview();
  build();
  if (displayMode !== "standard") applyDisplayMode(displayMode);
  start();

  return {
    element,
    unmount: () => {
      stop();
      picker.dispose();
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.body.classList.remove("is-lobby-open");
      const topbar = document.querySelector<HTMLElement>(".topbar");
      if (topbar) topbar.inert = false;
      releaseWakeLock();
      if (document.fullscreenElement === lobbyStage) {
        void document.exitFullscreen().catch(() => {});
      }
    },
  };
};

export default factory;
