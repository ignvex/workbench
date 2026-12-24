export const APP_NAME = "Workbench";

export const COMMON = {
  loading: "加载中…",
  retry: "重试",
  refresh: "刷新",
  cancel: "取消",
  save: "保存",
  copy: "复制",
  copied: "已复制",
  delete: "删除",
  confirmDelete: "确认删除",
  back: "返回",
  unknown: "—",
  empty: "暂无内容",
} as const;

export function describeError(error: unknown): string {
  if (error instanceof DOMException && error.name === "AbortError") {
    return "操作已取消";
  }
  if (error instanceof Error) return error.message;
  return "发生未知错误";
}
