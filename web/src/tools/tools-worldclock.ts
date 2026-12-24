// 世界时钟：同时显示多个时区的当前时间，并能换算「那边几点」。
//
// 两种状态：
//   - 实时：每张卡片显示该时区的此刻，每秒刷新；
//   - 对照：拖动时间条或在任一卡片里改时间，所有卡片一起跳到同一时刻，
//     用来约跨时区会议（「北京上午 10 点是纽约几点」）。点「回到现在」恢复实时。
//
// 时区列表只存 IANA 名，写进 localStorage 与地址栏（?z=），
// 不存任何别的东西。

import { h } from "../lib/dom";
import { icon } from "../components/icons";
import type { ToolFactory } from "./types";
import "../styles/tools/time.css";
import {
  canonicalTimeZone,
  formatUtcLabel,
  localTimeZone,
  offsetMinutes,
  wallTime,
  zoneDisplayName,
  zoneLabel,
  zonedToEpoch,
} from "./time-core";
import { zonePicker } from "./zone-picker";

const STORAGE_KEY = "hhe.tools.worldclock";
const MAX_ZONES = 24;
const DEFAULT_ZONES = ["Asia/Shanghai", "UTC", "Europe/London", "America/New_York", "America/Los_Angeles", "Asia/Tokyo"];
const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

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

/** 分享链接里的时区；参数为空或全部无效时返回 null，当作没有这个参数。 */
function readShared(): string[] | null {
  const raw = new URLSearchParams(window.location.search).get("z");
  if (raw === null || raw.length > 2048) return null;
  const zones = cleanZones(raw.split(","));
  return zones.length > 0 ? zones : null;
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

/** 白天 / 夜晚，给卡片一个一眼能分辨的底色。 */
function phase(hour: number): "night" | "dawn" | "day" | "dusk" {
  if (hour < 6) return "night";
  if (hour < 9) return "dawn";
  if (hour < 18) return "day";
  if (hour < 22) return "dusk";
  return "night";
}

export const factory: ToolFactory = (ctx) => {
  const saved = readSaved();
  const shared = readShared();
  // 打开分享链接时先只显示，不覆盖自己保存的列表；用户点「保存」或做任何修改才写入。
  let previewing = shared !== null && JSON.stringify(shared) !== JSON.stringify(saved);
  let zones = shared ?? saved ?? cleanZones(DEFAULT_ZONES);
  if (zones.length === 0) zones = [localTimeZone()];
  /** 基准时区：时差与「次日」都相对它计算，默认是列表第一个。 */
  let base = zones[0] ?? localTimeZone();
  /** null = 实时；否则是正在对照的时刻。 */
  let pinned: number | null = null;

  const save = (): void => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(zones));
    } catch {
      // 隐私模式下写不进去就算了。
    }
    previewing = false;
    const url = new URL(window.location.href);
    if (url.searchParams.has("z")) {
      url.searchParams.delete("z");
      history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
    }
    paintPreview();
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
      save();
      ctx.toast.show("已保存", "success");
    });
    const back = h("button", { class: "btn btn--sm", attrs: { type: "button" } }, saved ? "回到我的列表" : "使用默认列表");
    back.addEventListener("click", () => {
      zones = saved ?? cleanZones(DEFAULT_ZONES);
      previewing = false;
      const url = new URL(window.location.href);
      url.searchParams.delete("z");
      history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
      paintPreview();
      build();
    });
    preview.replaceChildren(
      h("span", {}, `正在查看分享的 ${zones.length} 个时区，还没有保存到本机。`),
      keep,
      back,
    );
  }

  const grid = h("div", { class: "clock-grid", attrs: { role: "list" } });
  const status = h("p", { class: "clock-status", attrs: { "aria-live": "polite" } });

  // ---- 对照时间条：以基准时区的当天 0:00 到 24:00 为刻度，步长 15 分钟 ----
  const slider = h("input", {
    class: "clock-slider",
    attrs: { type: "range", min: "0", max: "1439", step: "1", "aria-label": "对照时刻（基准时区当天）" },
  }) as HTMLInputElement;
  // 拖动时吸附到 15 分钟；键盘方向键一次走 15 分钟。值本身保留到分钟，
  // 这样从卡片编辑框设的 10:07 不会被时间条悄悄改成 10:00。
  slider.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowUp" ? 15 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -15 : 0;
    if (step === 0) return;
    e.preventDefault();
    const v = Number(slider.value);
    const next = step > 0 ? Math.floor(v / 15) * 15 + 15 : Math.ceil(v / 15) * 15 - 15;
    slider.value = String(Math.max(0, Math.min(1439, next)));
    setFromSlider();
  });
  const sliderLabel = h("span", { class: "clock-slider-label mono" });
  const nowBtn = h("button", { class: "btn btn--sm", attrs: { type: "button" } }, icon("refresh"), "回到现在");
  const dayPrev = h("button", { class: "btn btn--sm btn--ghost", attrs: { type: "button", "aria-label": "前一天", title: "前一天" } }, "‹");
  const dayNext = h("button", { class: "btn btn--sm btn--ghost", attrs: { type: "button", "aria-label": "后一天", title: "后一天" } }, "›");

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
      save();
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

  // ---- 卡片 ----
  interface Card {
    zone: string;
    root: HTMLElement;
    time: HTMLElement;
    date: HTMLElement;
    meta: HTMLElement;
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
    save();
    build({ focus: { zone, action: delta < 0 ? "up" : "down" } });
  };

  const remove = (zone: string): void => {
    if (zones.length <= 1) {
      ctx.toast.show("至少保留一个时区", "error");
      return;
    }
    const i = zones.indexOf(zone);
    zones = zones.filter((z) => z !== zone);
    if (base === zone) base = zones[0] as string;
    save();
    // 焦点落到原位置的下一张卡片（删的是最后一张就落到前一张），不掉回页面顶部。
    const next = zones[Math.min(i, zones.length - 1)] as string;
    build({ focus: { zone: next, action: "remove" } });
    ctx.toast.show(`已删除 ${zoneLabel(zone)}`, "success");
  };

  const iconBtn = (label: string, name: Parameters<typeof icon>[0] | null, text: string | null, onClick: () => void, action: string): HTMLButtonElement => {
    const b = h(
      "button",
      { class: "clock-action", attrs: { type: "button", "aria-label": label, title: label, "data-action": action } },
      name ? icon(name) : text,
    ) as HTMLButtonElement;
    b.addEventListener("click", onClick);
    return b;
  };

  const makeCard = (zone: string, index: number): Card => {
    const time = h("div", { class: "clock-time mono" });
    const date = h("div", { class: "clock-date" });
    const meta = h("div", { class: "clock-meta" });
    // 卡片里的时间可以直接改：改哪张，就以那个时区的这个时刻为准对照其他卡片。
    const editor = h("input", {
      class: "clock-editor mono",
      attrs: { type: "time", step: "60", "aria-label": `${zoneLabel(zone)} 的时间` },
    }) as HTMLInputElement;
    editor.addEventListener("change", () => {
      const m = /^(\d{2}):(\d{2})$/u.exec(editor.value);
      if (!m) return;
      const ref = wallTime(pinned ?? Date.now(), zone);
      pinned = zonedToEpoch({ year: ref.year, month: ref.month, day: ref.day, hour: Number(m[1]), minute: Number(m[2]) }, zone).epochMs;
      paint();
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
      { class: "clock-card", attrs: { role: "listitem", "aria-label": zoneLabel(zone) }, dataset: { zone } },
      h(
        "header",
        { class: "clock-head" },
        h("div", { class: "clock-name" }, h("strong", {}, zoneLabel(zone)), h("span", { class: "clock-iana" }, zone)),
        h(
          "div",
          { class: "clock-actions" },
          index > 0 ? iconBtn(`上移 ${zoneLabel(zone)}`, null, "↑", () => move(zone, -1), "up") : null,
          index < zones.length - 1 ? iconBtn(`下移 ${zoneLabel(zone)}`, null, "↓", () => move(zone, 1), "down") : null,
          iconBtn(`删除 ${zoneLabel(zone)}`, "close", null, () => remove(zone), "remove"),
        ),
      ),
      time,
      editor,
      date,
      h("div", { class: "clock-foot" }, meta, baseBtn),
    );
    return { zone, root, time, date, meta, editor };
  };

  function build(options: { focus?: { zone: string; action: string } } = {}): void {
    if (!zones.includes(base)) base = zones[0] as string;
    cards = zones.map(makeCard);
    grid.replaceChildren(...cards.map((c) => c.root));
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
    for (const c of cards) {
      const w = wallTime(t, c.zone);
      const hhmm = `${pad(w.hour)}:${pad(w.minute)}`;
      if (live) c.time.replaceChildren(hhmm, h("span", { class: "clock-sec" }, `:${pad(w.second)}`));
      else c.time.replaceChildren(hhmm);
      if (document.activeElement !== c.editor) c.editor.value = hhmm;
      const shift = dayShift(t, c.zone, base);
      c.date.textContent = `${w.month} 月 ${w.day} 日 ${WEEKDAY_CN[w.weekday]}${shift ? ` · ${shift}` : ""}`;
      const off = offsetMinutes(t, c.zone);
      const name = zoneDisplayName(t, c.zone);
      c.meta.textContent = `${formatUtcLabel(off)}${name ? ` · ${name}` : ""}${c.zone === base ? "" : ` · ${diffText(t, c.zone, base)}`}`;
      c.root.dataset.phase = phase(w.hour);
    }
    const bw = wallTime(t, base);
    const minutes = bw.hour * 60 + bw.minute;
    if (document.activeElement !== slider) slider.value = String(minutes);
    const label = `${zoneLabel(base)} ${bw.month}/${bw.day} ${pad(bw.hour)}:${pad(bw.minute)}`;
    if (sliderLabel.textContent !== label) sliderLabel.textContent = label;
    slider.setAttribute("aria-valuetext", `${zoneLabel(base)} ${bw.month} 月 ${bw.day} 日 ${pad(bw.hour)}:${pad(bw.minute)}`);
    nowBtn.hidden = live;
    grid.classList.toggle("is-pinned", !live);
    // 只在变化时写：aria-live 区域被重写会重复播报。
    const statusText = live ? "实时" : "对照模式：所有时钟显示同一时刻";
    if (status.textContent !== statusText) status.textContent = statusText;
    status.classList.toggle("is-pinned", !live);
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
  // 指针拖动吸附到 15 分钟；键盘在上面单独处理。前后一天保持当前分钟不变。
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
      if (pinned === null) paint();
      interval = window.setInterval(() => {
        if (pinned === null) paint();
      }, 1000);
    }, 1000 - (Date.now() % 1000));
  };
  const onVisibility = (): void => {
    if (document.hidden) {
      stop();
    } else {
      paint();
      start();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);

  const element = h(
    "div",
    { class: "tool-body clock-tool" },
    preview,
    h("div", { class: "clock-toolbar" }, h("div", { class: "clock-add" }, icon("plus"), picker.element), shareBtn),
    grid,
    h(
      "div",
      { class: "clock-scrubber" },
      h("div", { class: "clock-scrubber-head" }, h("span", { class: "tool-field-label" }, "对照时刻"), status, nowBtn),
      h("div", { class: "clock-scrubber-row" }, dayPrev, slider, dayNext, sliderLabel),
      h("p", { class: "tool-field-hint" }, "拖动时间条，或直接改任意卡片里的时间，所有时区一起换算。"),
    ),
  );

  paintPreview();
  build();
  start();

  return {
    element,
    unmount: () => {
      stop();
      picker.dispose();
      document.removeEventListener("visibilitychange", onVisibility);
    },
  };
};

export default factory;
