export const APP_NAME = "Workbench";

export const COMMON = {
  loading: "加载中…",
  retry: "重试",
} as const;

export function describeError(error: unknown): string {
  if (error instanceof DOMException && error.name === "AbortError") {
    return "操作已取消";
  }
  if (error instanceof Error) return error.message;
  return "发生未知错误";
}
