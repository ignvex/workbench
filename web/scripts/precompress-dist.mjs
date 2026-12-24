// 构建期为 > 512 B 的文本类静态资源生成最高压缩率 (.gz) 伴生文件。
//
// Go 后端检测到客户端支持 gzip 时直接从只读 embed.FS 流式输出该 .gz，
// 运行期无需实例化 gzip.Writer（每个实例约占 ~800 KB 堆内存），省内存且零 CPU 压缩开销。
import { constants, gzipSync } from "node:zlib";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const dist = join(resolve(import.meta.dirname, ".."), "dist");
const COMPRESSIBLE = new Set([".js", ".mjs", ".css", ".svg", ".json"]);

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

let count = 0;
for (const file of await walk(dist)) {
  if (file.endsWith(".gz") || file.endsWith(".gitkeep")) continue;
  if (!COMPRESSIBLE.has(extname(file).toLowerCase())) continue;
  const raw = await readFile(file);
  if (raw.byteLength < 512) continue;

  const gz = gzipSync(raw, { level: constants.Z_BEST_COMPRESSION });
  if (gz.byteLength + 32 < raw.byteLength) {
    await writeFile(`${file}.gz`, gz);
    count += 1;
  }
}

console.log(`构建期预压缩完成：生成 ${count} 个 .gz 伴生文件。`);
