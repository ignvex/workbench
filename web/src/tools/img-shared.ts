// 图片处理的共享逻辑（含离屏 Canvas 像素缓冲确定性回收）。

export type OutputFormat = "image/png" | "image/jpeg" | "image/webp" | "image/bmp" | "image/x-icon";

export interface FormatOption {
  mime: OutputFormat;
  label: string;
  ext: string;
  lossy: boolean;
  maybeUnsupported?: boolean;
}

export const FORMATS: readonly FormatOption[] = [
  { mime: "image/png", label: "PNG（无损）", ext: "png", lossy: false },
  { mime: "image/jpeg", label: "JPEG", ext: "jpg", lossy: true },
  { mime: "image/webp", label: "WebP", ext: "webp", lossy: true },
  { mime: "image/bmp", label: "BMP", ext: "bmp", lossy: false, maybeUnsupported: true },
  { mime: "image/x-icon", label: "ICO", ext: "ico", lossy: false, maybeUnsupported: true },
];

export function formatByMime(mime: string): FormatOption | null {
  return FORMATS.find((f) => f.mime === mime) ?? null;
}

export async function loadImage(file: File): Promise<ImageBitmap> {
  return createImageBitmap(file);
}

export interface ResizeOptions {
  width: number;
  height: number;
  keepAspect: boolean;
}

export function computeSize(
  natural: { width: number; height: number },
  options: ResizeOptions,
): { width: number; height: number } {
  const { width, height, keepAspect } = options;

  if (width <= 0 && height <= 0) return natural;
  if (!keepAspect) {
    return {
      width: width > 0 ? width : natural.width,
      height: height > 0 ? height : natural.height,
    };
  }
  if (width > 0 && height > 0) {
    const scale = Math.min(width / natural.width, height / natural.height);
    return {
      width: Math.max(1, Math.round(natural.width * scale)),
      height: Math.max(1, Math.round(natural.height * scale)),
    };
  }
  if (width > 0) {
    const scale = width / natural.width;
    return { width, height: Math.max(1, Math.round(natural.height * scale)) };
  }
  const scale = height / natural.height;
  return { width: Math.max(1, Math.round(natural.width * scale)), height };
}

/**
 * 绘制到离屏 canvas 并导出为 Blob；导出结束后立即将 canvas 宽高归零，
 * 通知浏览器即刻释放数千万像素的 2D backing store 内存，无需等待 JS GC。
 */
export async function encode(
  bitmap: ImageBitmap,
  size: { width: number; height: number },
  format: FormatOption,
  quality: number,
): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器不支持 Canvas 2D，无法处理图片");

    if (format.mime === "image/jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, size.width, size.height);
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, size.width, size.height);

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(
        (b) => {
          resolve(b);
        },
        format.mime,
        format.lossy ? quality : undefined,
      );
    });

    if (!blob) {
      throw new Error(`浏览器不支持导出 ${format.label}`);
    }
    if (blob.type !== format.mime) {
      throw new Error(`导出格式回退成了 ${blob.type}，当前浏览器不支持 ${format.label}`);
    }
    return blob;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function supportsFormat(format: FormatOption): Promise<boolean> {
  if (!format.maybeUnsupported) return true;
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  try {
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => {
        resolve(b);
      }, format.mime);
    });
    return blob !== null && blob.type === format.mime;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 10_000);
}

export function replaceExt(name: string, ext: string): string {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  return `${base}.${ext}`;
}
