import { h } from "../lib/dom";

export function pageHeader(
  title: string,
  description?: string,
  actions: readonly Node[] = [],
  eyebrow?: string,
): HTMLElement {
  const heading = h(
    "div",
    { class: "page-heading" },
    eyebrow ? h("p", { class: "page-eyebrow" }, eyebrow) : null,
    h("h1", { class: "page-title" }, title),
  );
  if (description) heading.append(h("p", { class: "page-description" }, description));
  return h(
    "header",
    { class: "page-head" },
    heading,
    actions.length > 0 ? h("div", { class: "page-actions" }, ...actions) : null,
  );
}
