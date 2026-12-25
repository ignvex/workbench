import { createToast } from "./components/toast";
import { icon, type IconName } from "./components/icons";
import { h } from "./lib/dom";
import { APP_NAME } from "./lib/strings";
import { applyTheme, currentTheme, initTheme, nextTheme, THEME_LABELS, type Theme } from "./lib/theme";
import { Router, type RouteDefinition } from "./router";
import { notFoundView } from "./views/not-found";
import { toolView } from "./views/tool-runner";
import { toolsView } from "./views/tools";

const ROUTES: readonly RouteDefinition[] = [
  { path: "/", view: toolsView, title: "开发工具台" },
  { path: "/tools", view: toolsView, title: "开发工具台" },
  { path: "/tools/:id", view: toolView, title: "工具" },
];

const THEME_ICONS: Record<Theme, IconName> = {
  auto: "monitor",
  light: "sun",
  dark: "moon",
};

export async function mountApp(root: HTMLElement): Promise<void> {
  initTheme();

  const toast = createToast();
  const main = h("main", { class: "main", id: "main", attrs: { tabindex: "-1" } });

  const brand = h(
    "a",
    { class: "brand", attrs: { href: "/" } },
    h("span", { class: "brand-mark", attrs: { "aria-hidden": "true" } }, icon("braces")),
    h(
      "span",
      { class: "brand-text" },
      h("span", { class: "brand-name" }, APP_NAME),
      h("span", { class: "brand-sub" }, "本地开发工具台"),
    ),
  );

  const clockShortcut = h(
    "a",
    { class: "btn btn--sm topbar-clock", attrs: { href: "/tools/worldclock" } },
    icon("globe"),
    h("span", { class: "topbar-clock-label" }, "世界时钟"),
  );

  const homeShortcut = h(
    "a",
    { class: "btn btn--sm topbar-home", attrs: { href: "/", hidden: true } },
    icon("grid"),
    "全部工具",
  );

  const themeButton = h(
    "button",
    { class: "icon-button theme-button", attrs: { type: "button" } },
    icon("monitor"),
    h("span", { class: "theme-button-label" }, "跟随系统"),
  );

  const paintThemeButton = (): void => {
    const theme = currentTheme();
    themeButton.replaceChildren(
      icon(THEME_ICONS[theme]),
      h("span", { class: "theme-button-label" }, THEME_LABELS[theme]),
    );
    themeButton.setAttribute("aria-label", `切换主题，当前：${THEME_LABELS[theme]}`);
    themeButton.title = `切换主题，当前：${THEME_LABELS[theme]}`;
  };
  paintThemeButton();

  themeButton.addEventListener("click", () => {
    const theme = nextTheme(currentTheme());
    applyTheme(theme);
    paintThemeButton();
    toast.api.show(`主题：${THEME_LABELS[theme]}`, "success");
  });

  const topbar = h(
    "header",
    { class: "topbar" },
    h(
      "div",
      { class: "topbar-inner" },
      brand,
      h("div", { class: "topbar-actions" }, clockShortcut, homeShortcut, themeButton),
    ),
  );

  const skipLink = h("a", { class: "skip-link", attrs: { href: "#main" } }, "跳到内容");
  const app = h("div", { class: "app" }, skipLink, topbar, main, toast.element);
  root.replaceChildren(app);

  const router = new Router({
    routes: ROUTES,
    notFound: { title: "页面不存在", view: notFoundView },
    root: main,
    toast: toast.api,
    onRoute: (info) => {
      const onClock = info.path === "/tools/worldclock";
      homeShortcut.hidden = info.path === "/" || info.path === "/tools";
      clockShortcut.classList.toggle("is-active", onClock);
      if (onClock) clockShortcut.setAttribute("aria-current", "page");
      else clockShortcut.removeAttribute("aria-current");
    },
  });

  router.start();
}
