// 编码转换：一个页面完成 Base64、URL、HTML 实体、Unicode、Hex、Punycode。
//
// 交互上不分「编码 / 解码模式」：左边是原文，右边是编码结果，两边都能编辑。
// 在哪边输入，就从哪边算到另一边——粘贴一段 Base64 到右边就直接看到原文，
// 不用先找到下拉框切方向。切换格式时以最近编辑的那一边为准重算。
//
// 右边粘进来的东西不像当前格式时，给一个「看起来像 X」的一键切换，
// 而不是让用户在六个按钮里挨个试。

import { h } from "../lib/dom";
import "../styles/tools/codec.css";
import type { ToolFactory } from "./types";
import { actions, button, copyButton, errorLine, field, setStats, showError, stats, textarea } from "./shared";
import { BINARY_CODECS, MAX_BASE58_BYTES, MAX_CODEC_BYTES, CODECS, CodecError, decodeBytes, encodeBytes, inspectUrl, detectCodec, findCodec, runCodec } from "./codec-core";
import type { CodecDef, CodecId } from "./codec-core";

const FORMAT_PARAM = "f";

function initialFormat(): CodecDef {
  const fromUrl = new URLSearchParams(window.location.search).get(FORMAT_PARAM) ?? "";
  return findCodec(fromUrl) ?? (CODECS[0] as CodecDef);
}

/** 把格式写进地址栏，刷新与分享都能还原。只改 query，不触发路由。 */
function syncUrl(id: CodecId): void {
  const url = new URL(window.location.href);
  if (id === CODECS[0]?.id) url.searchParams.delete(FORMAT_PARAM);
  else url.searchParams.set(FORMAT_PARAM, id);
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
    history.replaceState(history.state, "", next);
  }
}

export const factory: ToolFactory = (ctx) => {
  let codec = initialFormat();
  /** 最近一次用户编辑的是哪一边；切格式、切变体时从这一边重算。 */
  let source: "plain" | "encoded" = "plain";

  let disposed = false;
  let revision = 0;
  let fileBytes: Uint8Array | null = null;
  let downloadBytes: Uint8Array | null = null;
  const objectUrls = new Map<string, ReturnType<typeof setTimeout>>();
  const mode = h("select", { class: "input", attrs: { "aria-label": "数据模式" } },
    h("option", { attrs: { value: "text" } }, "文本（UTF-8）"),
    h("option", { attrs: { value: "binary" } }, "二进制文件")) as HTMLSelectElement;
  const fileInput = h("input", { attrs: { type: "file", "aria-label": "导入原始二进制文件" } }) as HTMLInputElement;
  const fileStatus = h("p", { class: "tool-field-hint" }, "未选择文件");
  const binaryPanel = h("div", { class: "codec-binary" }, fileInput, fileStatus,
    h("p", { class: "tool-field-hint" }, "原始文件上限 1 MiB；Base58 上限 4 KiB（转换成本较高）。解码串最多 4 Mi 字符，Base58 最多 8192 字符。所有处理均在本地。"));
  const download = button("下载原始字节 (.bin)", () => {
    if (!downloadBytes || disposed || ctx.signal.aborted) return;
    const url = URL.createObjectURL(new Blob([new Uint8Array(downloadBytes)], { type: "application/octet-stream" }));
    const link = h("a", { attrs: { href: url, download: "decoded.bin" } });
    const timer = setTimeout(() => { URL.revokeObjectURL(url); objectUrls.delete(url); }, 1000);
    objectUrls.set(url, timer);
    document.body.append(link);
    try { link.click(); } finally { link.remove(); }
  });
  download.disabled = true;
  const urlInput = textarea("输入绝对 URL 进行结构解析（本地，不访问网络）", { rows: 3 });
  const urlResult = h("pre", { class: "codec-url-result" });
  const urlPanel = h("section", { class: "codec-url" }, field("URL 结构解析（独立于上方编解码）", urlInput),
    h("p", { class: "tool-field-hint" }, "WHATWG URL 标准化解析：path / fragment 保留百分号编码和 +；query 按表单规则解码，+ 为空格，%2B 为 +；重复参数保留顺序。"), urlResult);
  urlInput.addEventListener("input", () => {
    try { urlResult.textContent = urlInput.value ? JSON.stringify(inspectUrl(urlInput.value), null, 2) : ""; }
    catch (e) { urlResult.textContent = e instanceof Error ? e.message : String(e); }
  });

  const plain = textarea("原文", { rows: 12 });
  const encoded = textarea("编码结果；也可以把编码串粘贴到这里解码", { rows: 12 });
  plain.setAttribute("aria-describedby", "codec-hint");
  encoded.setAttribute("aria-describedby", "codec-hint");

  const error = errorLine();
  const statLine = stats();
  const hint = h("p", { class: "tool-field-hint codec-hint", id: "codec-hint" });
  const suggestion = h("div", { class: "codec-suggest" });
  suggestion.hidden = true;

  // ---- 格式条：单选组，键盘左右键切换 ----
  const formatBar = h("div", { class: "segmented codec-formats", attrs: { role: "radiogroup", "aria-label": "编码格式" } });
  const formatInputs = new Map<CodecId, HTMLInputElement>();
  for (const def of CODECS) {
    const input = h("input", {
      attrs: { type: "radio", name: "codec-format", value: def.id, ...(def.id === codec.id ? { checked: true } : {}) },
    }) as HTMLInputElement;
    input.addEventListener("change", () => {
      if (input.checked) selectFormat(def.id);
    });
    formatInputs.set(def.id, input);
    formatBar.append(h("label", { class: `segment${def.id === codec.id ? " is-active" : ""}` }, input, h("span", {}, def.name)));
  }

  // ---- 变体：不同格式的选项数量不同，每次切格式重建 ----
  const variantSelect = h("select", { class: "input codec-variant", attrs: { "aria-label": "编码方式" } }) as HTMLSelectElement;
  const variantField = h("label", { class: "codec-variant-field" }, h("span", { class: "tool-field-label" }, "编码方式"), variantSelect);
  // 字母表会影响解码；保留最近编辑的源，不能用旧原文覆盖新的编码输入。
  variantSelect.addEventListener("change", () => recompute());

  const paintFormat = (): void => {
    for (const [id, input] of formatInputs) {
      input.checked = id === codec.id;
      input.closest(".segment")?.classList.toggle("is-active", input.checked);
    }
    hint.textContent = codec.hint;
    mode.disabled = !BINARY_CODECS.includes(codec.id);
    if (mode.disabled) mode.value = "text";
    binaryPanel.hidden = mode.value !== "binary";
    plain.disabled = mode.value === "binary";
    urlPanel.hidden = codec.id !== "url";
    variantSelect.replaceChildren();
    for (const v of codec.variants) variantSelect.append(h("option", { attrs: { value: v.value } }, v.label));
    variantField.hidden = codec.variants.length === 0;
  };

  const byteLen = (s: string): number => new TextEncoder().encode(s).length;

  const updateStats = (): void => {
    if (plain.value === "" && encoded.value === "") {
      setStats(statLine, []);
      return;
    }
    setStats(statLine, [
      ["原文", `${[...plain.value].length} 字符 / ${byteLen(plain.value)} 字节`],
      ["编码后", `${encoded.value.length} 字符`],
    ]);
  };

  const showSuggestion = (text: string): void => {
    suggestion.replaceChildren();
    const guess = source === "encoded" ? detectCodec(text) : null;
    const target = guess && guess !== codec.id ? findCodec(guess) : null;
    suggestion.hidden = target === null;
    if (!target) return;
    suggestion.append(
      h("span", {}, `这段内容看起来像 ${target.name}`),
      button(`按 ${target.name} 解码`, () => {
        selectFormat(target.id);
        encoded.focus();
      }),
    );
  };

  /** 另一边的内容已经不对应当前输入时标出来，复制前用户能看到。 */
  const markStale = (el: HTMLTextAreaElement, stale: boolean): void => {
    el.classList.toggle("is-stale", stale);
    if (stale) el.setAttribute("aria-invalid", "true");
    else el.removeAttribute("aria-invalid");
  };

  /** 从最近编辑的一边算到另一边。 */
  const recompute = (): void => {
    revision += 1; // Any source/format/variant change invalidates pending file reads.
    downloadBytes = null;
    download.disabled = true;
    if (disposed || ctx.signal.aborted) return;
    if (mode.value === "binary") {
      try {
        if (source === "plain") {
          encoded.value = "";
          if (fileBytes === null) {
            fileStatus.textContent = "未选择文件（待处理的读取已取消）";
            suggestion.hidden = true;
            setStats(statLine, []);
            showError(error, "请选择原始文件，或在编码框粘贴数据解码");
            return;
          }
          encoded.value = encodeBytes(codec.id, fileBytes, variantSelect.value);
          downloadBytes = fileBytes;
        } else {
          downloadBytes = decodeBytes(codec.id, encoded.value, variantSelect.value);
          fileBytes = null;
          fileInput.value = "";
        }
        markStale(encoded, false);
        showError(error, "");
        fileStatus.textContent = `当前原始数据：${downloadBytes.length} 字节`;
        download.disabled = false;
      } catch (e) {
        fileStatus.textContent = "当前没有可下载的结果";
        markStale(encoded, source === "plain");
        showError(error, e instanceof Error ? e.message : String(e));
      }
      suggestion.hidden = true;
      setStats(statLine, [["编码后", `${encoded.value.length} 字符`]]);
      return;
    }
    const from = source === "plain" ? plain : encoded;
    const to = source === "plain" ? encoded : plain;
    const text = from.value;
    markStale(from, false);
    markStale(to, false);
    if (text === "") {
      to.value = "";
      showError(error, "");
      suggestion.hidden = true;
      updateStats();
      return;
    }
    try {
      to.value = runCodec(codec.id, source === "plain" ? "encode" : "decode", text, variantSelect.value);
      showError(error, "");
      suggestion.hidden = true;
    } catch (e) {
      // 失败时不清空另一边（用户可能只是还没粘贴完），但标成过期，
      // 免得把上一轮的结果当成这次的复制走。
      markStale(to, to.value !== "");
      showError(error, e instanceof CodecError ? e.message : e instanceof Error ? e.message : String(e));
      showSuggestion(text);
    }
    updateStats();
  };

  function selectFormat(id: CodecId): void {
    const next = findCodec(id);
    if (!next) return;
    codec = next;
    paintFormat();
    syncUrl(codec.id);
    recompute();
  }

  plain.addEventListener("input", () => {
    source = "plain";
    recompute();
  });
  encoded.addEventListener("input", () => {
    source = "encoded";
    recompute();
  });

  mode.addEventListener("change", () => {
    fileBytes = null;
    fileInput.value = "";
    plain.value = "";
    encoded.value = "";
    source = "plain";
    binaryPanel.hidden = mode.value !== "binary";
    plain.disabled = mode.value === "binary";
    fileStatus.textContent = "未选择文件";
    recompute();
  });
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    fileBytes = null;
    source = "plain";
    recompute();
    const ticket = revision;
    if (!file) return;
    const limit = codec.id === "base58" ? MAX_BASE58_BYTES : MAX_CODEC_BYTES;
    if (file.size > limit) { showError(error, `文件超过 ${limit} 字节限制`); return; }
    fileStatus.textContent = "正在读取文件…";
    try {
      const buffer = await file.arrayBuffer();
      if (disposed || ctx.signal.aborted || ticket !== revision) return;
      fileBytes = new Uint8Array(buffer);
      recompute();
    } catch (e) {
      if (disposed || ctx.signal.aborted || ticket !== revision) return;
      fileStatus.textContent = "文件读取失败";
      showError(error, e instanceof Error ? e.message : String(e));
    }
  });
  const unmount = (): void => {
    disposed = true;
    revision += 1;
    fileBytes = downloadBytes = null;
    for (const [url, timer] of objectUrls) { clearTimeout(timer); URL.revokeObjectURL(url); }
    objectUrls.clear();
    ctx.signal.removeEventListener("abort", unmount);
  };
  ctx.signal.addEventListener("abort", unmount, { once: true });

  const element = h(
    "div",
    { class: "tool-body" },
    h("div", { class: "codec-head" }, formatBar, variantField),
    hint,
    field("数据模式", mode),
    binaryPanel,
    h("div", { class: "tool-grid-2" }, field("原文", plain), field("编码", encoded)),
    error,
    suggestion,
    actions(
      button("清空", () => {
        fileBytes = null;
        fileInput.value = "";
        fileStatus.textContent = "未选择文件";
        plain.value = "";
        encoded.value = "";
        source = "plain";
        recompute();
        plain.focus();
      }),
      download,
      copyButton(() => (plain.disabled || plain.classList.contains("is-stale") ? "" : plain.value), ctx.toast, "复制原文"),
      copyButton(() => (encoded.classList.contains("is-stale") ? "" : encoded.value), ctx.toast, "复制编码"),
    ),
    statLine,
    urlPanel,
  );

  paintFormat();
  return { element, unmount };
};

export default factory;
