// 精确清理构建产物，保留版本库里的 .gitkeep。
import { readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dist = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "dist");

const entries = await readdir(dist).catch(() => []);
for (const name of entries) {
  if (name === ".gitkeep") continue;
  await rm(join(dist, name), { recursive: true, force: true });
}
