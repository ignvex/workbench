// 工具台首页：置顶世界时间实时看板 + 检索筛选控制舱 + 全量工具目录。
//
// 只读 registry 静态元数据，世界时间看板条使用轻量原生 Intl，
// 首屏不下载任何具体工具实现（也不引入 time-core.ts）。

import { emptyState } from "../components/states";
import { icon } from "../components/icons";
import { h } from "../lib/dom";
import { findCategory, groupByCategory, searchTargets, searchTools, TOOLS } from "../tools/registry";
import { favoriteIds, favoriteTools, recentTools, requirementMet, toggleFavorite } from "../tools/prefs";
import { CATEGORIES } from "../tools/types";
import type { CategoryId, SearchTarget, ToolMeta } from "../tools/types";
import type { ViewFactory } from "../router";

const CLOCK_SAVED_KEY = "hhe.tools.worldclock";
const CLOCK_SELECTED_KEY = "hhe.tools.worldclock.selected";
const FALLBACK_STRIP_ZONES = ["UTC", "Europe/London", "America/New_York", "Asia/Tokyo"];
const SHORT_CITY_LABELS: Readonly<Record<string, string>> = {
  UTC: "UTC",
  "Asia/Shanghai": "北京 / 上海",
  "Asia/Hong_Kong": "香港",
  "Asia/Taipei": "台北",
  "Asia/Tokyo": "东京",
  "Asia/Seoul": "首尔",
  "Asia/Singapore": "新加坡",
  "Asia/Dubai": "迪拜",
  "Europe/Berlin": "柏林",
  "Europe/Paris": "巴黎",
  "Europe/London": "伦敦",
  "America/New_York": "纽约",
  "America/Los_Angeles": "洛杉矶",
  "Australia/Sydney": "悉尼",
};

function toolHref(tool: ToolMeta, mode?: string): string {
  const query = mode ? `?mode=${encodeURIComponent(mode)}` : "";
  return `/tools/${encodeURIComponent(tool.id)}${query}`;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function cityName(zone: string): string {
  return SHORT_CITY_LABELS[zone] ?? (zone.split("/").pop() ?? zone).replace(/_/gu, " ");
}

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function readZoneList(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw || raw.length > 4096) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && validZone(item) && !out.includes(item)) out.push(item);
      if (out.length >= 12) break;
    }
    return out;
  } catch {
    return [];
  }
}

function localZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function utcOffsetText(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" }).formatToParts(date);
    const val = parts.find((p) => p.type === "timeZoneName")?.value ?? "";
    return val.replace(/^GMT$/u, "UTC").replace(/^GMT/u, "UTC");
  } catch {
    return "";
  }
}

function createWorldStrip(): { element: HTMLElement; unmount: () => void } {
  const local = localZone();
  const saved = readZoneList(CLOCK_SELECTED_KEY);
  const pool = saved.length > 0 ? saved : readZoneList(CLOCK_SAVED_KEY);
  const candidates = pool.length > 0 ? pool : FALLBACK_STRIP_ZONES;
  const worldZones = candidates.filter((z) => z !== local).slice(0, 4);
  if (worldZones.length < 4) {
    for (const z of FALLBACK_STRIP_ZONES) {
      if (z !== local && !worldZones.includes(z)) worldZones.push(z);
      if (worldZones.length >= 4) break;
    }
  }

  const localHm = h("span", { class: "world-strip-hm-main" });
  const localSec = h("span", { class: "world-strip-sec" });
  const localDate = h("span", { class: "world-strip-date" });
  const localTimeFmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: local,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const localDateFmt = new Intl.DateTimeFormat("zh-CN", {
    timeZone: local,
    month: "numeric",
    day: "numeric",
    weekday: "short",
  });

  const cells = worldZones.map((zone) => {
    const hm = h("span", { class: "world-strip-hm" });
    const off = h("span", { class: "world-strip-off" });
    const fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    });
    const el = h(
      "div",
      { class: "world-strip-cell" },
      h("span", { class: "world-strip-city" }, cityName(zone)),
      hm,
      off,
    );
    return { zone, fmt, hm, off, el };
  });

  const paint = (): void => {
    const now = new Date();
    const lt = localTimeFmt.format(now);
    const colon = lt.lastIndexOf(":");
    localHm.textContent = colon >= 0 ? lt.slice(0, colon) : lt;
    localSec.textContent = colon >= 0 ? lt.slice(colon) : "";
    const off = utcOffsetText(now, local);
    localDate.textContent = local.startsWith("Etc/GMT")
      ? `${localDateFmt.format(now)}${off ? ` · ${off}` : ""}`
      : `${localDateFmt.format(now)} · ${cityName(local)}${off ? ` (${off})` : ""}`;
    for (const c of cells) {
      c.hm.textContent = c.fmt.format(now);
      c.off.textContent = utcOffsetText(now, c.zone);
    }
  };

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
      paint();
      interval = window.setInterval(paint, 1000);
    }, 1000 - (Date.now() % 1000));
  };
  const onVisibility = (): void => {
    if (document.hidden) stop();
    else {
      paint();
      start();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);

  const element = h(
    "section",
    { class: "world-strip", attrs: { "aria-label": "世界时间速览" } },
    h(
      "div",
      { class: "world-strip-local" },
      h("span", { class: "world-strip-kicker" }, icon("clock"), "当地时间"),
      h("div", { class: "world-strip-time" }, localHm, localSec),
      localDate,
    ),
    h("div", { class: "world-strip-zones" }, ...cells.map((c) => c.el)),
    h(
      "div",
      { class: "world-strip-actions" },
      h(
        "a",
        { class: "btn btn--sm btn--brass", attrs: { href: "/tools/worldclock?display=local" } },
        icon("maximize"),
        "当地时间全屏",
      ),
      h(
        "a",
        { class: "btn btn--sm", attrs: { href: "/tools/worldclock?display=board" } },
        icon("globe"),
        "多时区全屏",
      ),
      h(
        "a",
        { class: "btn btn--sm btn--ghost", attrs: { href: "/tools/worldclock" } },
        "管理时区",
      ),
    ),
  );

  paint();
  start();

  return {
    element,
    unmount: () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}

export const toolsView: ViewFactory = (ctx) => {
  const initialCategory = findCategory(ctx.query.get("c") ?? "")?.id ?? null;
  let activeCategory: CategoryId | null = initialCategory;
  let favorites = favoriteIds();
  let visibleLinks: HTMLAnchorElement[] = [];
  let highlighted = -1;

  const worldStrip = createWorldStrip();
  const gridHost = h("div", { class: "tool-results", id: "tool-results" });
  const liveRegion = h("p", { class: "visually-hidden", attrs: { role: "status", "aria-live": "polite" } });

  const searchInput = h("input", {
    class: "input tool-search",
    attrs: {
      type: "search",
      placeholder: "搜索工具或子功能，支持拼音首字母，如 ewm、jwt、sjc、cron",
      "aria-label": "搜索工具",
      "aria-keyshortcuts": "/",
      autocomplete: "off",
      spellcheck: "false",
      enterkeyhint: "go",
      value: ctx.query.get("q") ?? "",
    },
  });

  const toolCard = (tool: ToolMeta, target?: SearchTarget): HTMLElement => {
    const isFavorite = favorites.has(tool.id);
    const available = requirementMet(tool);
    const isWorkspace = (tool.modes?.length ?? 0) > 0 && !target?.mode;

    const link = h(
      "a",
      { class: "tool-card-link", attrs: { href: toolHref(tool, target?.mode) } },
      h("span", { class: "tool-card-title" }, target?.name ?? tool.name),
    );

    const star = h(
      "button",
      {
        class: `tool-card-star${isFavorite ? " is-on" : ""}`,
        attrs: {
          type: "button",
          "aria-pressed": isFavorite ? "true" : "false",
          "aria-label": isFavorite ? `取消收藏 ${tool.name}` : `收藏 ${tool.name}`,
          title: isFavorite ? "取消收藏" : "收藏",
        },
      },
      icon(isFavorite ? "star-filled" : "star"),
    );
    star.addEventListener("click", () => {
      const on = toggleFavorite(tool.id);
      favorites = favoriteIds();
      ctx.toast.show(on ? `已收藏「${tool.name}」` : `已取消收藏「${tool.name}」`, "success");
      const sectionLabel = star.closest("section")?.getAttribute("aria-label") ?? null;
      render({ focusStar: { toolId: tool.id, section: sectionLabel } });
    });

    const meta: Node[] = [];
    if (isWorkspace) {
      meta.push(h("span", { class: "badge badge--accent" }, `工作区 · ${tool.modes?.length ?? 0} 项`));
    }
    if (tool.id === "worldclock" && !target?.mode) {
      meta.push(h("span", { class: "badge badge--brass" }, "全屏表盘"));
    }
    if (!available) meta.push(h("span", { class: "badge badge--warning" }, "需 Chromium 内核"));

    const classes = ["tool-card"];
    if (isWorkspace) classes.push("tool-card--workspace");
    if (!available) classes.push("is-limited");

    return h(
      "div",
      { class: classes.join(" "), dataset: { toolId: tool.id } },
      h("span", { class: "tool-icon", attrs: { "aria-hidden": "true" } }, icon(tool.icon)),
      h(
        "span",
        { class: "tool-card-text" },
        link,
        h("span", { class: "tool-card-desc" }, target?.mode ? `${tool.name} · ${tool.description}` : tool.description),
        meta.length > 0 ? h("span", { class: "tool-card-meta" }, ...meta) : null,
      ),
      star,
    );
  };

  const toolGrid = (tools: readonly ToolMeta[], targets: readonly SearchTarget[] = []): HTMLElement => {
    const grid = h("div", { class: "tool-grid", attrs: { role: "list" } });
    const entries: SearchTarget[] = targets.length > 0
      ? targets.filter((target) => tools.some((tool) => tool.id === target.tool.id))
      : tools.map((tool) => ({ tool, name: tool.name, description: tool.description }));
    for (const target of entries) {
      const card = toolCard(target.tool, target);
      card.setAttribute("role", "listitem");
      grid.append(card);
    }
    return grid;
  };

  const section = (
    title: string,
    tools: readonly ToolMeta[],
    options: { iconName?: Parameters<typeof icon>[0]; id?: string } = {},
  ): HTMLElement =>
    h(
      "section",
      { class: "tool-section", attrs: { "aria-label": title, ...(options.id ? { id: options.id } : {}) } },
      h(
        "header",
        { class: "tool-section-head" },
        options.iconName ? h("span", { class: "tool-section-icon" }, icon(options.iconName)) : null,
        h("h2", { class: "tool-section-title" }, title),
        h("span", { class: "tool-section-count" }, `${tools.length}`),
      ),
      toolGrid(tools),
    );

  const chipBar = h("div", { class: "tool-chips", attrs: { role: "group", "aria-label": "按分类筛选" } });

  const renderChips = (counts: Map<CategoryId | "all", number>): void => {
    chipBar.replaceChildren();
    const make = (id: CategoryId | null, label: string): HTMLButtonElement => {
      const active = activeCategory === id;
      const count = counts.get(id ?? "all") ?? 0;
      const chip = h(
        "button",
        {
          class: `tool-chip${active ? " is-active" : ""}`,
          attrs: {
            type: "button",
            "aria-pressed": active ? "true" : "false",
            "data-cat": id ?? "all",
            "data-empty": count === 0 ? "true" : null,
          },
        },
        label,
        h("span", { class: "tool-chip-count" }, String(count)),
      );
      chip.addEventListener("click", () => {
        activeCategory = active && id !== null ? null : id;
        render({ focusChip: id ?? "all" });
      });
      return chip;
    };
    chipBar.append(make(null, "全部"));
    for (const category of CATEGORIES) chipBar.append(make(category.id, category.name));
  };

  const syncUrl = (query: string): void => {
    const params = new URLSearchParams();
    if (activeCategory) params.set("c", activeCategory);
    if (query.trim() !== "") params.set("q", query.trim());
    const search = params.toString();
    const basePath = window.location.pathname === "/tools" ? "/tools" : "/";
    const next = `${basePath}${search ? `?${search}` : ""}`;
    if (`${window.location.pathname}${window.location.search}` !== next) {
      history.replaceState(history.state, "", next);
    }
  };

  const setHighlight = (index: number, announce = true): void => {
    visibleLinks[highlighted]?.closest(".tool-card")?.classList.remove("is-highlighted");
    highlighted = visibleLinks.length === 0 ? -1 : Math.max(0, Math.min(index, visibleLinks.length - 1));
    const link = visibleLinks[highlighted];
    if (!link) return;
    const card = link.closest(".tool-card");
    card?.classList.add("is-highlighted");
    card?.scrollIntoView({ block: "nearest" });
    if (announce) liveRegion.textContent = `${link.textContent ?? ""}，回车打开`;
  };

  interface RenderOptions {
    focusStar?: { toolId: string; section: string | null };
    focusChip?: string;
  }

  const render = (options: RenderOptions = {}): void => {
    const previousId = visibleLinks[highlighted]?.closest<HTMLElement>(".tool-card")?.dataset.toolId ?? null;
    const query = searchInput.value;
    const trimmed = query.trim();
    syncUrl(query);

    const targets = trimmed !== "" ? searchTargets(query) : [];
    const matched = trimmed !== "" ? targets.map((target) => target.tool) : searchTools(query);
    const counts = new Map<CategoryId | "all", number>([["all", matched.length]]);
    for (const tool of matched) counts.set(tool.category, (counts.get(tool.category) ?? 0) + 1);
    renderChips(counts);

    const inCategory = activeCategory ? matched.filter((t) => t.category === activeCategory) : matched;
    gridHost.replaceChildren();

    if (inCategory.length === 0) {
      const elsewhere = activeCategory && matched.length > 0;
      const reset = h(
        "button",
        { class: "btn", attrs: { type: "button" } },
        elsewhere ? `在全部分类中查看 ${matched.length} 个结果` : "清空搜索",
      );
      reset.addEventListener("click", () => {
        if (elsewhere) activeCategory = null;
        else searchInput.value = "";
        render();
        searchInput.focus();
      });
      gridHost.append(
        emptyState({
          title: "没有匹配的工具",
          description:
            trimmed === ""
              ? "这个分类下还没有工具。"
              : `没有找到与「${trimmed}」相关的工具。试试英文名、中文或拼音首字母。`,
          icon: "search",
          action: reset,
        }),
      );
      liveRegion.textContent = elsewhere
        ? `当前分类没有匹配的工具，全部分类有 ${matched.length} 个结果`
        : "没有匹配的工具";
    } else if (trimmed !== "") {
      gridHost.append(toolGrid(inCategory, targets));
      liveRegion.textContent = `找到 ${inCategory.length} 个工具，按回车打开第一个`;
    } else {
      if (activeCategory === null) {
        const favs = favoriteTools();
        if (favs.length > 0) gridHost.append(section("收藏", favs, { iconName: "star-filled" }));
        const recent = recentTools().filter((t) => !favorites.has(t.id));
        if (recent.length > 0) gridHost.append(section("最近使用", recent, { iconName: "clock" }));
      }
      const groups = groupByCategory(inCategory);
      for (const category of CATEGORIES) {
        const list = groups.get(category.id) ?? [];
        if (list.length === 0) continue;
        gridHost.append(
          section(category.name, list, {
            iconName: category.icon,
            id: `cat-${category.id}`,
          }),
        );
      }
      liveRegion.textContent = "";
    }

    const seen = new Set<string>();
    visibleLinks = [];
    for (const link of gridHost.querySelectorAll<HTMLAnchorElement>(".tool-card-link")) {
      const id = `${link.closest<HTMLElement>(".tool-card")?.dataset.toolId ?? ""}|${link.getAttribute("href") ?? ""}`;
      if (seen.has(id)) continue;
      seen.add(id);
      visibleLinks.push(link);
    }
    highlighted = -1;
    if (trimmed !== "") {
      const keep = previousId
        ? visibleLinks.findIndex((l) => l.closest<HTMLElement>(".tool-card")?.dataset.toolId === previousId)
        : -1;
      setHighlight(keep >= 0 ? keep : 0, false);
    }

    if (options.focusChip) {
      chipBar
        .querySelector<HTMLButtonElement>(`.tool-chip[data-cat="${CSS.escape(options.focusChip)}"]`)
        ?.focus({ preventScroll: true });
    }
    if (options.focusStar) {
      const { toolId, section: label } = options.focusStar;
      const selector = `.tool-card[data-tool-id="${CSS.escape(toolId)}"] .tool-card-star`;
      const inSameSection =
        label === null
          ? null
          : [...gridHost.querySelectorAll<HTMLElement>("section")]
              .find((s) => s.getAttribute("aria-label") === label)
              ?.querySelector<HTMLButtonElement>(selector);
      const target = inSameSection ?? (label === null ? gridHost.querySelector<HTMLButtonElement>(selector) : null);
      (target ?? searchInput).focus({ preventScroll: true });
    }
  };

  searchInput.addEventListener("input", () => render());
  searchInput.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlight(highlighted + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlight(highlighted - 1);
    } else if (event.key === "Enter") {
      const link = highlighted >= 0 ? visibleLinks[highlighted] : undefined;
      if (link) {
        event.preventDefault();
        ctx.router.navigate(link.getAttribute("href") ?? "/");
      }
    } else if (event.key === "Escape" && searchInput.value !== "") {
      event.preventDefault();
      searchInput.value = "";
      render();
    }
  });

  const onGlobalKey = (event: KeyboardEvent): void => {
    if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
    if (isTypingTarget(event.target)) return;
    event.preventDefault();
    searchInput.focus();
    searchInput.select();
  };
  document.addEventListener("keydown", onGlobalKey);

  render();

  if (window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
    queueMicrotask(() => searchInput.focus({ preventScroll: true }));
  }

  const element = h(
    "div",
    { class: "page" },
    worldStrip.element,
    h(
      "div",
      { class: "tool-toolbar" },
      h(
        "div",
        { class: "tool-toolbar-head" },
        h(
          "div",
          { class: "tool-toolbar-heading" },
          h("h1", { class: "tool-toolbar-title" }, "开发工具台"),
          h("p", { class: "tool-toolbar-sub" }, "纯本地计算 · 不上传、不联网、按需加载"),
        ),
        h("span", { class: "tool-count-badge" }, `${TOOLS.length} 工具`),
      ),
      h(
        "div",
        { class: "tool-search-wrap", attrs: { role: "search", "aria-label": "工具搜索" } },
        icon("search"),
        searchInput,
        h("kbd", { class: "tool-search-kbd", attrs: { "aria-hidden": "true" } }, "/"),
      ),
      chipBar,
    ),
    liveRegion,
    gridHost,
  );

  return {
    element,
    unmount: () => {
      worldStrip.unmount();
      document.removeEventListener("keydown", onGlobalKey);
    },
  };
};
