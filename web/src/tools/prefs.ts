// 工具列表的本地偏好：收藏与最近使用（仅存工具 ID，绝不存用户输入内容）。

import { canonicalToolId, findTool } from "./registry";
import type { ToolMeta } from "./types";

const FAVORITES_KEY = "wb.tools.favorites";
const LEGACY_FAVORITES_KEY = "hhe.tools.favorites";
const RECENT_KEY = "wb.tools.recent";
const LEGACY_RECENT_KEY = "hhe.tools.recent";
const RECENT_LIMIT = 6;

function readIds(key: string, legacyKey: string): string[] {
  try {
    const raw = localStorage.getItem(key) ?? localStorage.getItem(legacyKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

function writeIds(key: string, ids: readonly string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // 隐私模式或存储受限时忽略。
  }
}

function readCanonical(key: string, legacyKey: string): string[] {
  const raw = readIds(key, legacyKey);
  const ids = [...new Set(raw.map(canonicalToolId))];
  if (ids.length !== raw.length || ids.some((id, i) => id !== raw[i])) {
    writeIds(key, ids);
  }
  return ids;
}

function resolve(ids: readonly string[]): ToolMeta[] {
  const tools: ToolMeta[] = [];
  for (const id of ids) {
    const tool = findTool(id);
    if (tool) tools.push(tool);
  }
  return tools;
}

export function favoriteIds(): Set<string> {
  return new Set(readCanonical(FAVORITES_KEY, LEGACY_FAVORITES_KEY));
}

export function favoriteTools(): ToolMeta[] {
  return resolve(readCanonical(FAVORITES_KEY, LEGACY_FAVORITES_KEY));
}

export function toggleFavorite(id: string): boolean {
  const ids = readCanonical(FAVORITES_KEY, LEGACY_FAVORITES_KEY);
  const index = ids.indexOf(id);
  if (index >= 0) {
    ids.splice(index, 1);
    writeIds(FAVORITES_KEY, ids);
    return false;
  }
  ids.push(id);
  writeIds(FAVORITES_KEY, ids);
  return true;
}

export function recentTools(): ToolMeta[] {
  return resolve(readCanonical(RECENT_KEY, LEGACY_RECENT_KEY));
}

export function recordRecent(id: string): void {
  const ids = readCanonical(RECENT_KEY, LEGACY_RECENT_KEY).filter((existing) => existing !== id);
  ids.unshift(id);
  writeIds(RECENT_KEY, ids.slice(0, RECENT_LIMIT));
}

export function clearRecent(): void {
  writeIds(RECENT_KEY, []);
}

export function requirementMet(tool: ToolMeta): boolean {
  if (tool.requires === "barcode-detector") return "BarcodeDetector" in globalThis;
  return true;
}
