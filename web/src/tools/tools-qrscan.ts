// 二维码识别 UI（为 Chromium 定制，依赖 BarcodeDetector）。
//
// 设计重点是「识别结果可以核验」：
//   1. 原图识别不到时按固定顺序做预处理重试，并告诉用户是在哪一步识别到的；
//   2. 「深度扫描」会把所有处理方式跑一遍，多种方式结果一致才更可信，
//      也能补上一张图里第一轮漏掉的码；
//   3. 每个结果在预览图上编号框出，原文完整显示，链接先给出真实主机与风险再给打开按钮。
//
// 图片全部在本地解码与识别：用 createImageBitmap 直接解码 File，
// 不经过网络，也不创建对象 URL。

import "../styles/tools/qrscan.css";
import { h } from "../lib/dom";
import type { ToolFactory } from "./types";
import { actions, button, checkbox, copyButton, errorLine, setStats, showError, stats } from "./shared";
import {
  SCAN_STEPS,
  classifyContent,
  fitSize,
  formatLabel,
  getBarcodeDetector,
  hasInvisible,
  mapPointBack,
  mergeResults,
  revealInvisible,
  utf8ByteLength,
  worstLevel,
  applyFilter,
  type BarcodeDetectorCtor,
  type BarcodeDetectorLike,
  type ClassifiedContent,
  type DetectedBarcodeLike,
  type MergedResult,
  type Risk,
  type ScanStep,
} from "./qr-scan-core";

/** 摄像头两次检测之间的最小间隔。detect 本身要 20–80ms，再密只是白耗电。 */
const CAMERA_INTERVAL_MS = 150;
/** 预览图最长边。只用于显示，识别用的是原始分辨率或 SCAN_STEPS 的尺寸。 */
const PREVIEW_EDGE = 1200;

type Canvas2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/** 优先用 OffscreenCanvas：不进 DOM、不触发布局。 */
function makeCanvas(width: number, height: number): { canvas: OffscreenCanvas | HTMLCanvasElement; ctx: Canvas2D } {
  if (typeof OffscreenCanvas === "function") {
    const canvas = new OffscreenCanvas(width, height);
    // willReadFrequently：二值化要 getImageData，提示浏览器把画布留在 CPU 端。
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx) return { canvas, ctx };
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("浏览器不支持 Canvas 2D");
  return { canvas, ctx };
}

/** 按 step 把图画到新画布：缩放、顺时针旋转、滤镜。坐标约定与 mapPointBack 一致。 */
function renderStep(
  source: ImageBitmap,
  step: ScanStep,
): { canvas: OffscreenCanvas | HTMLCanvasElement; w: number; h: number; scale: number } {
  const size = fitSize(source.width, source.height);
  const w = size.width;
  const hgt = size.height;
  const rotated = step.rotate === 90 || step.rotate === 270;
  const { canvas, ctx } = makeCanvas(rotated ? hgt : w, rotated ? w : hgt);
  // 透明 PNG 的透明区域在检测器眼里是黑色，先铺白底。
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  if (step.rotate === 90) {
    ctx.translate(hgt, 0);
    ctx.rotate(Math.PI / 2);
  } else if (step.rotate === 180) {
    ctx.translate(w, hgt);
    ctx.rotate(Math.PI);
  } else if (step.rotate === 270) {
    ctx.translate(0, w);
    ctx.rotate(-Math.PI / 2);
  }
  // 放大小图时关闭平滑：二维码模块边缘保持锐利，插值出的灰边会干扰定位。
  ctx.imageSmoothingEnabled = size.scale < 1;
  ctx.drawImage(source, 0, 0, w, hgt);
  ctx.restore();
  if (step.filter !== "none") {
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    applyFilter(data.data, canvas.width, canvas.height, step.filter);
    ctx.putImageData(data, 0, 0);
  }
  return { canvas, w, h: hgt, scale: size.scale };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message || e.name : String(e);
}

/** 摄像头错误的中文说明。不同原因的处理办法完全不同，必须分开讲。 */
function cameraErrorMessage(e: unknown, policyBlocked: boolean): string {
  const name = e instanceof DOMException || e instanceof Error ? e.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    if (policyBlocked) {
      return "页面的 Permissions-Policy 禁止使用摄像头（常见于被嵌入 iframe 时）。请直接在浏览器标签页中打开本工具。";
    }
    return "摄像头权限被拒绝。请点击地址栏左侧的网站信息图标，把「摄像头」改为允许后重试；系统设置里也可能禁止了浏览器使用摄像头。";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
    return "没有找到可用的摄像头。请确认设备已连接，或改用上传图片。";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "摄像头被其他程序占用或无法启动。请关闭正在使用摄像头的应用（视频会议等）后重试。";
  }
  if (name === "SecurityError") {
    return "浏览器出于安全原因拒绝了摄像头访问（需要 HTTPS 或 localhost）。";
  }
  if (name === "AbortError") return "摄像头启动被中断，请重试。";
  return `无法打开摄像头：${errorText(e)}`;
}

function cameraPolicyBlocked(): boolean {
  const doc = document as unknown as {
    permissionsPolicy?: { allowsFeature(feature: string): boolean };
    featurePolicy?: { allowsFeature(feature: string): boolean };
  };
  const policy = doc.permissionsPolicy ?? doc.featurePolicy;
  try {
    return policy ? !policy.allowsFeature("camera") : false;
  } catch {
    return false;
  }
}

const LEVEL_LABEL: Record<Risk["level"], string> = { danger: "危险", warning: "注意", info: "提示" };

/** 浏览器不支持时的整页说明。 */
function unsupportedView(reason: string): HTMLElement {
  return h(
    "div",
    { class: "qrscan-unsupported" },
    h("h2", { class: "qrscan-unsupported-title" }, "当前浏览器无法识别二维码"),
    h("p", {}, reason),
    h(
      "p",
      {},
      "本工具使用浏览器内置的 BarcodeDetector（Shape Detection API）在本地识别，不把图片上传到任何服务器。" +
        "这个接口目前只有 Chromium 内核浏览器实现，并且依赖操作系统提供的识别能力：",
    ),
    h(
      "ul",
      { class: "qrscan-list" },
      h("li", {}, "可用：Android 上的 Chrome / Edge / 国产 Chromium 浏览器；macOS 与 ChromeOS 上的 Chrome / Edge（83 及以上版本）。"),
      h("li", {}, "通常不可用：Windows 与 Linux 桌面版 Chrome / Edge。部分构建虽然有这个接口，但支持的格式列表里没有 qr_code，同样无法使用。"),
      h("li", {}, "不可用：Firefox 和 Safari（含 iOS 上所有浏览器，它们都基于 WebKit）。二者没有实现 Shape Detection API，Safari 仅在实验功能开关里提供，默认关闭。"),
    ),
    h("p", { class: "muted small" }, "替代办法：在手机上用 Chrome 打开本页，或用手机系统相机扫码。"),
  );
}

export const factory: ToolFactory = (ctx) => {
  const root = h("div", { class: "tool-body qrscan" }, h("p", { class: "muted small" }, "正在检测浏览器的二维码识别能力…"));

  // ---- 状态 ----
  let disposed = false;
  let Detector: BarcodeDetectorCtor | null = null;
  let supportedFormats: string[] = [];
  let detector: BarcodeDetectorLike | null = null;
  let detectorKey = "";
  /** 当前图片（文件、粘贴或摄像头抓帧）。 */
  let bitmap: ImageBitmap | null = null;
  let bitmapLabel = "";
  /** 每次开始识别自增；await 回来不是最新一次就丢弃。 */
  let generation = 0;
  let loadGeneration = 0;
  let results: MergedResult[] = [];

  // 摄像头
  let stream: MediaStream | null = null;
  let video: HTMLVideoElement | null = null;
  let frameHandle = 0;
  let frameIsVfc = false;
  let lastDetect = 0;
  let cameraBusy = false;
  let cameraGeneration = 0;

  // ---- 界面元素（能力检测通过后才挂上） ----
  const fileInput = h("input", {
    class: "visually-hidden",
    attrs: { type: "file", accept: "image/*", "aria-label": "选择图片" },
  });
  const dropZone = h(
    "label",
    { class: "qrscan-drop", attrs: { tabindex: "0" } },
    fileInput,
    h("strong", {}, "选择图片、拖到这里，或直接 Ctrl+V 粘贴截图"),
    h("span", { class: "muted small" }, "图片只在本机浏览器里处理，不会上传。"),
  );
  const barcodeToggle = checkbox("同时识别条形码");
  const barcodeInput = barcodeToggle.querySelector("input") as HTMLInputElement;
  const cameraBtn = button("打开摄像头扫描", () => {
    if (stream) stopCamera();
    else void startCamera();
  });
  const cameraHint = h("p", { class: "muted small" });
  cameraHint.hidden = true;
  const deepBtn = button("深度扫描（尝试全部处理方式）", () => {
    void scan(true);
  });
  deepBtn.disabled = true;
  const videoBox = h("div", { class: "qrscan-video" });
  videoBox.hidden = true;
  const previewBox = h("div", { class: "qrscan-preview" });
  previewBox.hidden = true;
  const status = h("p", { class: "qrscan-status", attrs: { role: "status", "aria-live": "polite" } });
  const error = errorLine();
  const statLine = stats();
  const resultList = h("div", { class: "qrscan-results" });

  // ---- 检测器 ----
  const formatsWanted = (): string[] => (barcodeInput.checked ? supportedFormats : ["qr_code"]);
  const getDetector = (): BarcodeDetectorLike => {
    if (!Detector) throw new Error("BarcodeDetector 不可用");
    const formats = formatsWanted();
    const key = formats.join(",");
    if (!detector || key !== detectorKey) {
      detector = new Detector({ formats });
      detectorKey = key;
    }
    return detector;
  };

  // ---- 预览与叠框 ----
  const drawPreview = (): void => {
    if (!bitmap) {
      previewBox.hidden = true;
      previewBox.replaceChildren();
      return;
    }
    const scale = Math.min(1, PREVIEW_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = h("canvas", { class: "qrscan-canvas", attrs: { "aria-label": "识别预览，编号框对应下方结果" } });
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const c = canvas.getContext("2d");
    if (!c) return;
    c.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    // 线宽随画布尺寸缩放，小图大图上看起来粗细一致。
    const line = Math.max(2, Math.round(Math.max(canvas.width, canvas.height) / 250));
    results.forEach((r, i) => {
      const pts = r.cornerPoints.map((p) => ({ x: p.x * scale, y: p.y * scale }));
      const first = pts[0];
      if (!first) return;
      c.beginPath();
      c.moveTo(first.x, first.y);
      for (const p of pts.slice(1)) c.lineTo(p.x, p.y);
      c.closePath();
      // 白描边垫底，深色或浅色背景上都看得清。
      c.lineJoin = "round";
      c.strokeStyle = "#ffffff";
      c.lineWidth = line * 2.5;
      c.stroke();
      c.strokeStyle = "#e11d48";
      c.lineWidth = line;
      c.stroke();

      const label = String(i + 1);
      const fontSize = Math.max(14, line * 7);
      c.font = `bold ${fontSize}px sans-serif`;
      const minX = Math.min(...pts.map((p) => p.x));
      const minY = Math.min(...pts.map((p) => p.y));
      const boxW = c.measureText(label).width + fontSize * 0.6;
      const boxH = fontSize * 1.3;
      const bx = Math.max(0, Math.min(canvas.width - boxW, minX));
      const by = Math.max(0, minY - boxH - line);
      c.fillStyle = "#e11d48";
      c.fillRect(bx, by, boxW, boxH);
      c.fillStyle = "#ffffff";
      c.textBaseline = "middle";
      c.fillText(label, bx + fontSize * 0.3, by + boxH / 2);
    });
    previewBox.replaceChildren(canvas);
    previewBox.hidden = false;
  };

  // ---- 结果展示 ----
  const riskList = (risks: readonly Risk[]): HTMLElement | null => {
    if (risks.length === 0) return null;
    return h(
      "ul",
      { class: "qrscan-risks" },
      risks.map((r) =>
        h(
          "li",
          { class: `qrscan-risk qrscan-risk--${r.level}` },
          h("span", { class: "qrscan-risk-level" }, LEVEL_LABEL[r.level]),
          h("span", {}, r.message),
        ),
      ),
    );
  };

  const fieldRow = (label: string, value: string, secret: boolean): HTMLElement => {
    const valueEl = h("span", { class: "qrscan-field-value mono" });
    if (!secret) {
      valueEl.textContent = value;
      return h("div", { class: "qrscan-field" }, h("span", { class: "qrscan-field-label" }, label), valueEl);
    }
    let shown = false;
    const render = (): void => {
      valueEl.textContent = shown ? value : "•".repeat(Math.min(12, Math.max(6, value.length)));
      toggle.textContent = shown ? "隐藏" : "显示";
    };
    const toggle = h("button", { class: "btn btn--sm", attrs: { type: "button" } });
    toggle.addEventListener("click", () => {
      shown = !shown;
      render();
    });
    render();
    return h(
      "div",
      { class: "qrscan-field" },
      h("span", { class: "qrscan-field-label" }, label),
      h("span", { class: "qrscan-secret" }, valueEl, toggle, copyButton(() => value, ctx.toast, "复制")),
    );
  };

  const openLink = (info: ClassifiedContent): HTMLElement | null => {
    if (!info.url?.openable) return null;
    const href = info.url.href;
    const link = h(
      "a",
      {
        class: "btn btn--sm",
        attrs: {
          href,
          target: "_blank",
          rel: "noopener noreferrer",
          referrerpolicy: "no-referrer",
          "data-native": "",
        },
      },
      "打开链接",
    );
    // 有「危险」级风险时再确认一次：按钮还在，是因为用户可能确实认得这个地址。
    if (worstLevel(info.risks) === "danger") {
      link.addEventListener("click", (event) => {
        if (!window.confirm(`这个链接有高风险提示，确定要打开吗？\n\n真实主机：${info.url?.hostUnicode ?? ""}`)) {
          event.preventDefault();
        }
      });
    }
    return link;
  };

  const resultCard = (r: MergedResult, index: number): HTMLElement => {
    const info = classifyContent(r.rawValue);
    const worst = worstLevel(info.risks);
    const byteLen = utf8ByteLength(r.rawValue);
    const charLen = [...r.rawValue].length;

    const head = h(
      "div",
      { class: "qrscan-card-head" },
      h("span", { class: "qrscan-index" }, String(index + 1)),
      h("span", { class: "badge badge--accent" }, formatLabel(r.format)),
      h("span", { class: "badge" }, info.label),
      worst === "danger"
        ? h("span", { class: "badge badge--danger" }, "有高风险")
        : worst === "warning"
          ? h("span", { class: "badge badge--warning" }, "需留意")
          : null,
    );

    // 链接的真实主机放在最醒目的位置：这是用户最该核对的一行。
    const hostBlock =
      info.url && info.url.host !== ""
        ? h(
            "div",
            { class: `qrscan-host${worst === "danger" ? " qrscan-host--danger" : ""}` },
            h("span", { class: "qrscan-field-label" }, "将会访问"),
            h("strong", { class: "qrscan-host-name mono" }, info.url.hostUnicode),
            info.url.registrable !== "" && info.url.registrable !== info.url.hostUnicode
              ? h("span", { class: "small" }, "主域名（近似）：", h("strong", { class: "mono" }, info.url.registrable))
              : null,
          )
        : null;

    const fields = info.fields
      .filter((f) => !(hostBlock && f.label === "真实主机"))
      .map((f) => fieldRow(f.label, f.value, f.secret === true));

    const raw = h("pre", { class: "qrscan-raw mono" }, r.rawValue);
    const revealed = hasInvisible(r.rawValue)
      ? h(
          "div",
          { class: "qrscan-field" },
          h("span", { class: "qrscan-field-label" }, "显示不可见字符"),
          h("pre", { class: "qrscan-raw mono" }, revealInvisible(r.rawValue)),
        )
      : null;

    const [first, ...others] = r.steps;
    const position = r.cornerPoints.map((p) => `(${Math.round(p.x)}, ${Math.round(p.y)})`).join(" ");

    return h(
      "article",
      { class: `qrscan-card${worst ? ` qrscan-card--${worst}` : ""}` },
      head,
      hostBlock,
      riskList(info.risks),
      fields.length > 0 ? h("div", { class: "qrscan-fields" }, fields) : null,
      h(
        "div",
        { class: "qrscan-field" },
        h("span", { class: "qrscan-field-label" }, "原文（完整）"),
        raw,
      ),
      revealed,
      h(
        "p",
        { class: "qrscan-meta small muted" },
        `${byteLen} 字节（UTF-8）· ${charLen} 个字符 · 识别方式：${first ?? "未知"}`,
        others.length > 0 ? `；另有 ${others.length} 种处理得到相同结果（${others.join("、")}）` : "",
        position !== "" ? ` · 角点：${position}` : "",
      ),
      actions(copyButton(() => r.rawValue, ctx.toast, "复制原文"), openLink(info)),
    );
  };

  const renderResults = (): void => {
    resultList.replaceChildren(...results.map((r, i) => resultCard(r, i)));
    drawPreview();
  };

  // ---- 静态图片识别 ----
  const runDetect = async (
    source: ImageBitmapSource,
  ): Promise<DetectedBarcodeLike[]> => {
    const found = await getDetector().detect(source);
    return found.filter((b) => b.rawValue !== "");
  };

  /**
   * 识别当前图片。deep=false 时找到即停；deep=true 时跑完全部处理方式，
   * 合并所有结果，并记录每个结果在多少种方式下被识别到。
   */
  const scan = async (deep: boolean): Promise<void> => {
    const image = bitmap;
    if (!image || !Detector) return;
    generation += 1;
    const current = generation;
    // image !== bitmap：换图（含摄像头抓帧）后旧扫描必须立刻作废，
    // 否则它会在已 close 的 bitmap 上报错，再用空结果覆盖新结果。
    const isStale = (): boolean =>
      disposed || current !== generation || image !== bitmap || ctx.signal.aborted;

    showError(error, "");
    status.textContent = deep ? "深度扫描中…" : "识别中…";
    deepBtn.disabled = true;
    const merged: MergedResult[] = [];
    const errors: string[] = [];
    const started = performance.now();
    let attempts = 0;

    // 先识别原图：大多数截图一次就成功，坐标也最准。
    try {
      attempts += 1;
      mergeResults(merged, await runDetect(image), "原图");
    } catch (e) {
      errors.push(`原图：${errorText(e)}`);
    }
    if (isStale()) return;

    const size = fitSize(image.width, image.height);
    for (const step of SCAN_STEPS) {
      if (!deep && merged.length > 0) break;
      // 尺寸本来就合适时「缩放」与原图完全一样，跳过以免重复计数。
      if (step.id === "resize" && size.scale === 1) continue;
      status.textContent = `${deep ? "深度扫描" : "未识别到，正在重试"}：${step.label}…`;
      try {
        attempts += 1;
        const rendered = renderStep(image, step);
        const found = await runDetect(rendered.canvas);
        const mapped = found.map((b) => ({
          rawValue: b.rawValue,
          format: b.format,
          cornerPoints: b.cornerPoints.map((p) => mapPointBack(p, step.rotate, rendered.w, rendered.h, rendered.scale)),
        }));
        mergeResults(merged, mapped, step.label);
      } catch (e) {
        errors.push(`${step.label}：${errorText(e)}`);
      }
      if (isStale()) return;
    }

    results = merged;
    renderResults();
    const elapsed = Math.round(performance.now() - started);
    deepBtn.disabled = false;
    setStats(statLine, [
      ["来源", bitmapLabel],
      ["尺寸", `${image.width}×${image.height}`],
      ["尝试", `${attempts} 次`],
      ["耗时", `${elapsed} ms`],
      ["结果", `${merged.length} 个`],
    ]);

    if (merged.length === 0) {
      status.textContent = "";
      if (errors.length > 0) {
        showError(error, `识别时出错：${errors[0] ?? ""}${errors.length > 1 ? `（另有 ${errors.length - 1} 处错误）` : ""}`);
      } else {
        showError(
          error,
          deep
            ? "所有处理方式都没有识别到。请确认图片里码完整、清晰，四周留有空白，并尽量正对拍摄。"
            : "没有识别到二维码。可以试试「深度扫描」，或换一张更清晰的图片。",
        );
      }
      return;
    }
    const firstStep = merged[0]?.steps[0] ?? "";
    status.textContent = deep
      ? `深度扫描完成：共 ${merged.length} 个结果。`
      : `识别成功（${firstStep === "原图" ? "原图直接识别" : `在「${firstStep}」处理后识别到`}）。` +
        "如果图里不止这些码，可以点「深度扫描」。";
  };

  const loadSource = (blob: Blob, label: string): void => {
    stopCamera();
    loadGeneration += 1;
    const current = loadGeneration;
    showError(error, "");
    status.textContent = "正在解码图片…";
    void (async () => {
      let next: ImageBitmap;
      try {
        // imageOrientation: from-image 让手机照片按 EXIF 方向摆正，与用户看到的一致。
        next = await createImageBitmap(blob, { imageOrientation: "from-image" });
      } catch (e) {
        if (disposed || current !== loadGeneration) return;
        status.textContent = "";
        showError(error, `无法解码这张图片（格式不支持或文件已损坏）：${errorText(e)}`);
        return;
      }
      if (disposed || current !== loadGeneration) {
        next.close();
        return;
      }
      setBitmap(next, label);
      await scan(false);
    })();
  };

  const setBitmap = (next: ImageBitmap, label: string): void => {
    // 作废进行中的扫描：它持有的旧 bitmap 马上要被 close。
    generation += 1;
    deepBtn.disabled = false;
    bitmap?.close();
    bitmap = next;
    bitmapLabel = label;
    results = [];
    resultList.replaceChildren();
    drawPreview();
  };

  // ---- 摄像头 ----
  const cancelFrame = (): void => {
    if (frameHandle !== 0 && video) {
      if (frameIsVfc) video.cancelVideoFrameCallback(frameHandle);
      else cancelAnimationFrame(frameHandle);
    } else if (frameHandle !== 0) {
      cancelAnimationFrame(frameHandle);
    }
    frameHandle = 0;
  };

  function stopCamera(): void {
    cameraGeneration += 1;
    cancelFrame();
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
    if (video) {
      video.pause();
      video.srcObject = null;
      video = null;
    }
    videoBox.replaceChildren();
    videoBox.hidden = true;
    cameraBusy = false;
    cameraBtn.textContent = "打开摄像头扫描";
  }

  const scheduleFrame = (tick: () => void): void => {
    if (!video) return;
    // requestVideoFrameCallback 只在有新帧时回调，比 rAF 少很多空转。
    if (typeof video.requestVideoFrameCallback === "function") {
      frameIsVfc = true;
      frameHandle = video.requestVideoFrameCallback(() => tick());
    } else {
      frameIsVfc = false;
      frameHandle = requestAnimationFrame(() => tick());
    }
  };

  async function startCamera(): Promise<void> {
    stopCamera();
    // 摄像头开着时，旧图片的扫描不该再改状态文字。
    generation += 1;
    const current = cameraGeneration;
    showError(error, "");
    status.textContent = "正在打开摄像头…";
    let s: MediaStream;
    try {
      s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
    } catch (e) {
      if (disposed || current !== cameraGeneration) return;
      status.textContent = "";
      showError(error, cameraErrorMessage(e, cameraPolicyBlocked()));
      return;
    }
    // 等权限弹窗的这段时间里用户可能已经离开或换了来源。
    if (disposed || current !== cameraGeneration) {
      for (const track of s.getTracks()) track.stop();
      return;
    }
    stream = s;
    const v = h("video", { class: "qrscan-video-el", attrs: { muted: "", playsinline: "", autoplay: "" } });
    v.muted = true;
    v.srcObject = s;
    video = v;
    videoBox.replaceChildren(v);
    videoBox.hidden = false;
    cameraBtn.textContent = "停止摄像头";
    try {
      await v.play();
    } catch (e) {
      if (disposed || current !== cameraGeneration) return;
      stopCamera();
      showError(error, `摄像头画面无法播放：${errorText(e)}`);
      return;
    }
    if (disposed || current !== cameraGeneration) return;
    status.textContent = "把二维码对准取景框，识别到后会自动停止。";

    const tick = (): void => {
      if (disposed || current !== cameraGeneration || !video) return;
      const now = performance.now();
      if (cameraBusy || now - lastDetect < CAMERA_INTERVAL_MS || video.readyState < 2) {
        scheduleFrame(tick);
        return;
      }
      lastDetect = now;
      cameraBusy = true;
      const frameSource = video;
      void (async () => {
        try {
          const found = await runDetect(frameSource);
          if (disposed || current !== cameraGeneration) return;
          if (found.length > 0) {
            // 先抓下这一帧再关摄像头：结果要能在静止画面上框出来核对。
            const frame = await createImageBitmap(frameSource);
            if (disposed || current !== cameraGeneration) {
              frame.close();
              return;
            }
            stopCamera();
            setBitmap(frame, "摄像头");
            const merged: MergedResult[] = [];
            mergeResults(merged, found, "摄像头实时画面");
            results = merged;
            renderResults();
            deepBtn.disabled = false;
            setStats(statLine, [
              ["来源", "摄像头"],
              ["尺寸", `${frame.width}×${frame.height}`],
              ["结果", `${merged.length} 个`],
            ]);
            status.textContent = "识别成功，摄像头已关闭。可以点「深度扫描」在这张画面上复核。";
            return;
          }
        } catch (e) {
          if (disposed || current !== cameraGeneration) return;
          stopCamera();
          status.textContent = "";
          showError(error, `识别出错：${errorText(e)}`);
          return;
        } finally {
          // 只复位本次会话的忙标志：旧会话的 finally 可能晚于新会话启动。
          if (current === cameraGeneration) cameraBusy = false;
        }
        scheduleFrame(tick);
      })();
    };
    scheduleFrame(tick);
  }

  // ---- 输入事件 ----
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) loadSource(file, file.name || "文件");
    // 清空后再选同一个文件也会触发 change。
    fileInput.value = "";
  });

  dropZone.addEventListener("dragover", (event) => {
    event.preventDefault();
    dropZone.classList.add("is-dragover");
  });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("is-dragover"));
  dropZone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropZone.classList.remove("is-dragover");
    const file = [...(event.dataTransfer?.files ?? [])].find((f) => f.type.startsWith("image/"));
    if (file) loadSource(file, file.name || "拖放的图片");
    else ctx.toast.show("拖进来的不是图片", "error");
  });
  dropZone.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      fileInput.click();
    }
  });

  const onPaste = (event: ClipboardEvent): void => {
    if (!Detector) return;
    const items = [...(event.clipboardData?.items ?? [])];
    const item = items.find((i) => i.kind === "file" && i.type.startsWith("image/"));
    const file = item?.getAsFile();
    if (!file) return;
    event.preventDefault();
    loadSource(file, "剪贴板");
  };

  barcodeInput.addEventListener("change", () => {
    if (bitmap) void scan(false);
  });

  // ---- 能力检测 ----
  const mountUi = (): void => {
    const secure = window.isSecureContext;
    const hasMedia = typeof navigator.mediaDevices?.getUserMedia === "function";
    if (!secure || !hasMedia) {
      cameraBtn.disabled = true;
      cameraHint.textContent = !secure
        ? "摄像头不可用：浏览器只允许 HTTPS 或 localhost 页面使用摄像头，当前页面不是安全上下文。"
        : "摄像头不可用：当前浏览器或环境没有提供 navigator.mediaDevices。";
      cameraHint.hidden = false;
    }
    root.replaceChildren(
      h(
        "p",
        { class: "notice" },
        "隐私：图片、截图与摄像头画面只在本机浏览器内识别，不会发送到任何服务器。",
      ),
      dropZone,
      h("div", { class: "tool-row" }, cameraBtn, deepBtn, barcodeToggle),
      cameraHint,
      videoBox,
      status,
      error,
      previewBox,
      statLine,
      resultList,
    );
    document.addEventListener("paste", onPaste);
  };

  void (async () => {
    const ctor = getBarcodeDetector();
    if (!ctor) {
      if (!disposed) root.replaceChildren(unsupportedView("这个浏览器没有提供 BarcodeDetector 接口。"));
      return;
    }
    let formats: string[];
    try {
      formats = await ctor.getSupportedFormats();
    } catch (e) {
      if (!disposed) root.replaceChildren(unsupportedView(`查询支持的格式时出错：${errorText(e)}`));
      return;
    }
    if (disposed) return;
    if (!formats.includes("qr_code")) {
      root.replaceChildren(
        unsupportedView(
          formats.length === 0
            ? "浏览器有 BarcodeDetector 接口，但操作系统没有提供任何识别格式（Windows / Linux 桌面版常见）。"
            : `浏览器支持的格式里没有 qr_code（只有：${formats.join("、")}）。`,
        ),
      );
      return;
    }
    Detector = ctor;
    supportedFormats = formats;
    mountUi();
  })();

  return {
    element: root,
    unmount: () => {
      disposed = true;
      generation += 1;
      loadGeneration += 1;
      stopCamera();
      document.removeEventListener("paste", onPaste);
      bitmap?.close();
      bitmap = null;
      results = [];
    },
  };
};

export default factory;
