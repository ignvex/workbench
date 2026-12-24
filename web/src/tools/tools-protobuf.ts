import { h } from "../lib/dom";
import type { ToolFactory } from "./types";
import { actions, button, checkbox, errorLine, field, select, showError, textarea } from "./shared";
import { decodeProtobufInput, parseProtobuf, PROTOBUF_LIMITS } from "./protobuf-core";

export const factory: ToolFactory = ({ signal, toast }) => {
  const events = new AbortController();
  let disposed = signal.aborted;
  let generation = 0;
  let fileBytes: Uint8Array | undefined;
  const mode = select([["hex", "Hex"], ["base64", "Base64"], ["file", "二进制文件"]]);
  const input = textarea("例如：08 96 01 12 03 66 6f 6f", { rows: 8 });
  input.maxLength = PROTOBUF_LIMITS.maxBytes * 4;
  const file = h("input", { attrs: { type: "file" } }) as HTMLInputElement;
  const nested = checkbox("显式尝试将 length-delimited 作为嵌套消息解析（不是类型判定）");
  const nestedInput = nested.querySelector("input")!;
  const output = textarea("解析结果 JSON", { rows: 20, readonly: true });
  const error = errorLine();
  const status = h("p", { attrs: { role: "status", "aria-live": "polite" } });
  const clear = (): void => { output.value = ""; showError(error, ""); };
  const parse = (): void => {
    if (disposed) return;
    clear();
    try {
      const bytes = mode.value === "file" ? fileBytes : decodeProtobufInput(input.value, mode.value === "hex" ? "hex" : "base64");
      if (!bytes) throw new Error("请先选择并等待文件读取完成");
      const fields = parseProtobuf(bytes, { tryNested: nestedInput.checked });
      output.value = JSON.stringify({ byteLength: bytes.length, fields }, null, 2);
      status.textContent = `${bytes.length} 字节，${fields.length} 个顶层字段`;
    } catch (cause) {
      status.textContent = "解析失败";
      showError(error, cause instanceof Error ? cause.message : String(cause));
    }
  };
  const fileField = field("二进制文件（最多 1 MiB）", file);
  const inputField = field("输入内容", input);
  fileField.hidden = true;
  mode.addEventListener("change", () => {
    generation += 1;
    fileBytes = undefined;
    file.value = "";
    clear();
    status.textContent = "";
    fileField.hidden = mode.value !== "file";
    inputField.hidden = mode.value === "file";
  }, { signal: events.signal });
  input.addEventListener("input", () => { clear(); status.textContent = "输入已更改，请解析"; }, { signal: events.signal });
  nestedInput.addEventListener("change", () => { clear(); status.textContent = "选项已更改，请解析"; }, { signal: events.signal });
  file.addEventListener("change", () => {
    const version = ++generation;
    fileBytes = undefined;
    clear();
    const selected = file.files?.[0];
    status.textContent = "";
    if (!selected) return;
    if (selected.size > PROTOBUF_LIMITS.maxBytes) {
      showError(error, "文件超过 1 MiB 限制");
      return;
    }
    status.textContent = "正在读取文件…";
    void selected.arrayBuffer().then((buffer) => {
      if (disposed || version !== generation) return;
      fileBytes = new Uint8Array(buffer);
      parse();
    }).catch((cause: unknown) => {
      if (disposed || version !== generation) return;
      status.textContent = "文件读取失败";
      showError(error, cause instanceof Error ? cause.message : String(cause));
    });
  }, { signal: events.signal });
  const parseButton = button("解析", parse, "primary");
  const copyJson = (): void => {
    if (disposed) return;
    if (!output.value) { toast.show("没有可复制的内容", "error"); return; }
    void (async () => {
      try {
        await navigator.clipboard.writeText(output.value);
        if (!disposed) toast.show("已复制", "success");
      } catch {
        if (!disposed) toast.show("复制失败，请手动选中文本", "error");
      }
    })();
  };
  const copy = button("复制 JSON", copyJson);
  const element = h("div", { class: "tool" },
    h("p", {}, "所有数据仅在本地处理。没有 schema 无法知道字段名或准确类型；数值是可能的 wire 解释。这不是完整的 OSM PBF 解析器。"),
    h("p", {}, "支持 wire 0/1/2/5；group 明确拒绝。最多 1 MiB、10000 个字段（含嵌套尝试）、16 层嵌套。嵌套结果不证明该字段是消息；空字节也可解析为空消息。64 位整数以字符串保留精度。"),
    field("输入格式", mode), inputField, fileField, nested,
    actions(parseButton, copy), error, status, field("结果（UTF-8 仅在有效时显示，hex 始终保留）", output));
  const unmount = (): void => {
    disposed = true;
    generation += 1;
    fileBytes = undefined;
    events.abort();
    parseButton.removeEventListener("click", parse);
    signal.removeEventListener("abort", unmount);
    copy.removeEventListener("click", copyJson);
  };
  signal.addEventListener("abort", unmount, { once: true });
  if (disposed) unmount();
  return { element, unmount };
};

export default factory;
