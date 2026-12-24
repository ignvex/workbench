// 时区选择器：输入框 + 下拉建议，时间转换与世界时钟共用。
//
// 不用 <select>：四百多个时区平铺在下拉里没法找。也不用 <datalist>：
// 它只做前缀匹配，搜不到「纽约」「pst」「UTC+8」。
// 这里按 combobox 模式实现：输入过滤、↑↓ 移动、Enter 选中、Esc 收起。

import { h } from "../lib/dom";
import { formatUtcLabel, offsetMinutes, searchZones, zoneLabel } from "./time-core";

export interface ZonePicker {
  element: HTMLElement;
  input: HTMLInputElement;
  /** 清空输入并收起建议。 */
  reset: () => void;
  dispose: () => void;
}

let pickerSeq = 0;

export function zonePicker(options: {
  placeholder: string;
  onPick: (zone: string) => void;
  /** 选中后是否把时区名留在输入框里（时间转换要留，世界时钟添加后清空）。 */
  keepValue?: boolean;
  ariaLabel: string;
}): ZonePicker {
  pickerSeq += 1;
  const listId = `zone-list-${pickerSeq}`;
  const input = h("input", {
    class: "input zone-input",
    attrs: {
      type: "text",
      placeholder: options.placeholder,
      autocomplete: "off",
      spellcheck: "false",
      role: "combobox",
      "aria-autocomplete": "list",
      "aria-expanded": "false",
      "aria-controls": listId,
      "aria-label": options.ariaLabel,
    },
  }) as HTMLInputElement;
  const list = h("ul", { class: "zone-list", id: listId, attrs: { role: "listbox", "aria-label": `${options.ariaLabel}候选` } });
  list.hidden = true;

  let items: string[] = [];
  let active = -1;

  const close = (): void => {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    active = -1;
  };

  const setActive = (i: number): void => {
    const nodes = list.querySelectorAll<HTMLElement>(".zone-option");
    nodes[active]?.classList.remove("is-active");
    nodes[active]?.setAttribute("aria-selected", "false");
    active = items.length === 0 ? -1 : (i + items.length) % items.length;
    const node = nodes[active];
    if (!node) return;
    node.classList.add("is-active");
    node.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", node.id);
    node.scrollIntoView({ block: "nearest" });
  };

  const pick = (zone: string): void => {
    options.onPick(zone);
    input.value = options.keepValue ? zoneLabel(zone) : "";
    close();
  };

  /** query 为 null 时用输入框内容；聚焦时传空串，列出常用时区而不是拿当前时区名去搜。 */
  const render = (query: string | null = null): void => {
    const now = Date.now();
    items = searchZones(query ?? input.value, now);
    list.replaceChildren();
    if (items.length === 0) {
      list.append(h("li", { class: "zone-empty", attrs: { role: "presentation" } }, "没有匹配的时区"));
    }
    items.forEach((zone, i) => {
      const li = h(
        "li",
        { class: "zone-option", id: `${listId}-${i}`, attrs: { role: "option", "aria-selected": "false" } },
        h("span", { class: "zone-option-name" }, zoneLabel(zone)),
        h("span", { class: "zone-option-meta" }, `${zone} · ${formatUtcLabel(offsetMinutes(now, zone))}`),
      );
      // mousedown 而不是 click：click 之前输入框已经 blur，列表会先被关掉。
      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
        pick(zone);
      });
      list.append(li);
    });
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
    active = -1;
    if ((query ?? input.value).trim() !== "" && items.length > 0) setActive(0);
  };

  input.addEventListener("input", () => render());
  input.addEventListener("focus", () => {
    // 聚焦时全选，方便直接输入替换掉当前时区名；列表先给常用时区。
    input.select();
    render(options.keepValue ? "" : null);
  });
  input.addEventListener("blur", close);
  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (list.hidden) render(options.keepValue ? "" : null);
      else setActive(active + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(active - 1);
    } else if (e.key === "Enter") {
      const zone = items[active];
      if (!list.hidden && zone) {
        e.preventDefault();
        pick(zone);
      }
    } else if (e.key === "Escape" && !list.hidden) {
      e.preventDefault();
      close();
    }
  });

  return {
    element: h("div", { class: "zone-picker" }, input, list),
    input,
    reset: () => {
      input.value = "";
      close();
    },
    dispose: close,
  };
}
