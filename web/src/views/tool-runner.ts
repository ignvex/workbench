// 单工具容器：按 id 动态加载实现并在切页时确定性卸载释放内存。

import { pageHeader } from "../components/page";
import { errorState, loadingBlock } from "../components/states";
import { icon } from "../components/icons";
import { h } from "../lib/dom";
import { APP_NAME, describeError } from "../lib/strings";
import { findCategory, findTool, searchTools, TOOL_ALIASES, TOOLS } from "../tools/registry";
import { favoriteIds, recordRecent, toggleFavorite } from "../tools/prefs";
import type { ToolFactory, ToolMeta } from "../tools/types";
import type { ViewFactory } from "../router";

function toolHref(tool: ToolMeta): string {
  return `/tools/${encodeURIComponent(tool.id)}`;
}

function siblingNav(meta: ToolMeta): HTMLElement | null {
  const siblings = TOOLS.filter((tool) => tool.category === meta.category);
  if (siblings.length < 2) return null;
  const category = findCategory(meta.category);
  const nav = h(
    "nav",
    { class: "tool-siblings", attrs: { "aria-label": category ? `${category.name}分类的工具` : "同类工具" } },
  );
  for (const tool of siblings) {
    const current = tool.id === meta.id;
    nav.append(
      h(
        "a",
        {
          class: `tool-sibling${current ? " is-current" : ""}`,
          attrs: { href: toolHref(tool), ...(current ? { "aria-current": "page" } : {}) },
        },
        icon(tool.icon),
        tool.name,
      ),
    );
  }
  return nav;
}

export const toolView: ViewFactory = (ctx) => {
  const host = h("div", { class: "tool-host" }, loadingBlock());
  const id = ctx.params.id ?? "";
  const alias = TOOL_ALIASES.get(id);
  if (alias !== undefined) {
    queueMicrotask(() => {
      if (!ctx.signal.aborted) ctx.router.navigate(`/tools/${alias}`, { replace: true });
    });
    return { element: h("div", { class: "page tool-page" }, host) };
  }
  const meta = findTool(id);

  const back = h(
    "a",
    { class: "btn", attrs: { href: "/" } },
    icon("arrow-left"),
    "全部工具",
  );

  if (!meta) {
    const guesses = searchTools(id.replace(/[-_]/gu, " "));
    const pool = guesses.length > 0 ? guesses.slice(0, 6) : TOOLS.slice(0, 6);
    const suggestions = h("div", { class: "tool-suggestions" });
    for (const tool of pool) {
      suggestions.append(h("a", { class: "btn btn--sm", attrs: { href: toolHref(tool) } }, tool.name));
    }
    host.replaceChildren(
      h(
        "div",
        {},
        errorState(`没有名为「${id}」的工具`, () => ctx.router.navigate("/")),
        h("p", { class: "muted small" }, guesses.length > 0 ? "你可能要找：" : "常用工具："),
        suggestions,
      ),
    );
    return { element: h("div", { class: "page tool-page" }, pageHeader("工具", undefined, [back]), host) };
  }

  recordRecent(meta.id);

  let isFavorite = favoriteIds().has(meta.id);
  const star = h("button", { class: "btn", attrs: { type: "button" } });
  const paintStar = (): void => {
    star.replaceChildren(icon(isFavorite ? "star-filled" : "star"), isFavorite ? "已收藏" : "收藏");
    star.setAttribute("aria-pressed", isFavorite ? "true" : "false");
    star.classList.toggle("is-on", isFavorite);
  };
  paintStar();
  star.addEventListener("click", () => {
    isFavorite = toggleFavorite(meta.id);
    paintStar();
  });

  const category = findCategory(meta.category);
  const element = h(
    "div",
    { class: "page tool-page" },
    pageHeader(meta.name, meta.description, [star, back], category?.name),
    siblingNav(meta),
    host,
  );

  let unmountTool: (() => void) | undefined;
  let disposed = false;

  const mount = async (): Promise<void> => {
    host.replaceChildren(loadingBlock());
    try {
      const mod = await meta.load();
      if (disposed || ctx.signal.aborted) return;

      const factory: ToolFactory = mod.default;
      const handle = factory({ signal: ctx.signal, toast: ctx.toast, query: new URLSearchParams(ctx.query) });
      unmountTool = handle.unmount;

      host.replaceChildren(handle.element);
      document.title = `${meta.name} · ${APP_NAME}`;
    } catch (error) {
      if (disposed || ctx.signal.aborted) return;
      host.replaceChildren(
        errorState(`${describeError(error)}（页面可能已过期，刷新一次试试）`, () => {
          void mount();
        }),
      );
    }
  };

  void mount();

  return {
    element,
    unmount: () => {
      disposed = true;
      unmountTool?.();
    },
  };
};
