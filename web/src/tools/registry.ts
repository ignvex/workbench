// 工具注册表：仅存静态元数据与动态 import() 加载器，保证首屏零工具实现代码体积。

import { CATEGORIES } from "./types";
import type { CategoryId, SearchTarget, ToolMeta } from "./types";

export { CATEGORIES };

export const TOOLS: readonly ToolMeta[] = [
  // ---- 数据与文本 ----
  {
    id: "json",
    name: "JSON 格式化",
    description: "格式化、压缩与校验，语法错误带行列定位。",
    category: "data",
    icon: "braces",
    keywords: ["json", "format", "格式化", "校验", "压缩", "gsh"],
    load: () => import("./tools-json"),
  },
  {
    id: "yaml",
    name: "配置格式转换",
    description: "YAML / JSON / INI 互转与格式化，自动识别输入格式。",
    category: "data",
    icon: "file-code",
    keywords: ["yaml", "yml", "ini", "json", "config", "配置", "转换", "pz"],
    load: () => import("./tools-yaml"),
  },
  {
    id: "regex",
    name: "正则测试",
    description: "实时高亮匹配，支持 g / i / m / s 修饰符。",
    category: "data",
    icon: "regex",
    keywords: ["regex", "regexp", "正则", "匹配", "pattern", "zz"],
    load: () => import("./tools-regex"),
  },
  {
    id: "diff",
    name: "文本对比",
    description: "按行或按字符比较两段文本，高亮增删并统计差异。",
    category: "data",
    icon: "diff",
    keywords: ["diff", "compare", "对比", "比较", "差异", "dbi", "cy"],
    load: () => import("./tools-diff"),
  },

  // ---- 编码与安全 ----
  {
    id: "codec",
    name: "编码转换",
    description: "Base64/32/58/85、Hex、URL 等双向转换，支持二进制文件与 URL 解析。",
    category: "encode",
    icon: "binary",
    keywords: [
      "codec", "encode", "decode", "base64", "b64", "base32", "base32hex", "base58", "base85", "ascii85", "z85",
      "binary", "二进制", "url", "uri", "urlencode", "百分号", "html", "entity", "实体", "转义",
      "unicode", "escape", "hex", "十六进制", "punycode", "idn", "xn--", "中文域名", "编码", "解码", "bm", "jm", "zy",
    ],
    load: () => import("./tools-codec"),
  },
  {
    id: "protobuf",
    name: "Protobuf / PBF 查看器",
    description: "查看通用 Protobuf wire 字段与原始值，支持 Hex、Base64 和二进制文件。",
    category: "encode",
    icon: "binary",
    keywords: ["protobuf", "pbf", "proto", "wire", "varint", "二进制", "协议", "解析", "jx"],
    load: () => import("./tools-protobuf"),
  },
  {
    id: "hash",
    name: "哈希计算",
    description: "MD5 / SHA-1 / SHA-256 / SHA-384 / SHA-512，支持文本与文件。",
    category: "encode",
    icon: "hash",
    keywords: ["hash", "md5", "sha", "sha256", "摘要", "指纹", "hx", "zy"],
    load: () => import("./tools-hash"),
  },
  {
    id: "jwt",
    name: "JWT 解析与验签",
    description: "拆出 header 与 payload，换算过期时间，用密钥或公钥验签。",
    category: "encode",
    icon: "key",
    keywords: ["jwt", "token", "jws", "bearer", "令牌", "签名", "验签", "lp", "yq", "qm"],
    load: () => import("./tools-jwt"),
  },

  // ---- 图片与二维码 ----
  {
    id: "imgconvert",
    name: "图片格式转换",
    description: "PNG / JPG / WebP / BMP / ICO 互转，可调质量与尺寸。",
    category: "image",
    icon: "image",
    keywords: ["image", "png", "jpg", "webp", "ico", "图片", "转换", "tp"],
    load: () => import("./tools-imgconvert"),
  },
  {
    id: "imgcompress",
    name: "图片压缩",
    description: "调节质量与尺寸压缩图片，实时显示压缩率。",
    category: "image",
    icon: "minimize",
    keywords: ["compress", "image", "压缩", "webp", "体积", "tp", "ys"],
    load: () => import("./tools-imgcompress"),
  },
  {
    id: "imgbase64",
    name: "图片 Base64",
    description: "图片转 Data URL，或把 Base64 还原成图片。",
    category: "image",
    icon: "image-plus",
    keywords: ["image", "base64", "dataurl", "内联", "图片", "tp"],
    load: () => import("./tools-imgbase64"),
  },
  {
    id: "qrcode",
    name: "二维码生成",
    description: "文本或链接转二维码，L / M / Q / H 四档纠错，可下载 PNG。",
    category: "image",
    icon: "qr",
    keywords: ["qrcode", "qr", "二维码", "生成", "ewm"],
    load: () => import("./tools-qrcode"),
  },
  {
    id: "qrscan",
    name: "二维码识别",
    description: "从图片、粘贴或摄像头识别二维码与条形码，打开链接前先给出检查。",
    category: "image",
    icon: "scan",
    keywords: ["qrcode", "qr", "scan", "decode", "barcode", "二维码", "识别", "扫码", "条形码", "ewm", "sm"],
    requires: "barcode-detector",
    load: () => import("./tools-qrscan"),
  },

  {
    id: "text-lab",
    name: "文本工作区",
    description: "SQL、CSV、文本处理、Markdown、XML 与命名格式转换。",
    category: "data",
    icon: "file-code",
    keywords: ["text", "workspace", "文本", "SQL", "CSV", "Markdown", "XML", "命名转换"],
    modes: [
      { id: "sql", name: "SQL 格式化", keywords: ["sql", "SQL", "格式化"] },
      { id: "csv", name: "CSV / JSON", keywords: ["csv", "CSV", "json", "表格转换"] },
      { id: "text", name: "文本处理", keywords: ["文本", "去重", "排序", "统计"] },
      { id: "markdown", name: "Markdown", keywords: ["markdown", "md", "预览"] },
      { id: "xml", name: "XML", keywords: ["xml", "XML", "格式化", "json"] },
      { id: "name", name: "命名转换", keywords: ["camel", "pascal", "snake", "kebab", "命名"] },
    ],
    load: () => import("./tools-text-workspace"),
  },
  {
    id: "json-lab",
    name: "JSON 工作区",
    description: "JSON 格式化、JSONPath、结构生成与树形浏览。",
    category: "data",
    icon: "braces",
    keywords: ["json", "workspace", "JSONPath", "结构生成", "树形", "格式化"],
    modes: [
      { id: "format", name: "格式化与校验", keywords: ["json", "格式化", "校验", "sort"] },
      { id: "jsonpath", name: "JSONPath 查询", keywords: ["jsonpath", "JSONPath", "path", "查询"] },
      { id: "codegen", name: "生成结构", keywords: ["codegen", "type", "类型", "结构生成"] },
      { id: "tree", name: "树形预览", keywords: ["tree", "树形", "预览"] },
    ],
    load: () => import("./tools-json-workspace"),
  },
  {
    id: "table-lab",
    name: "表格工作区",
    description: "CSV、TSV、JSON 与 XLSX 的本地导入、预览和导出。",
    category: "data",
    icon: "braces",
    keywords: ["table", "CSV", "TSV", "XLSX", "表格", "导入", "导出"],
    modes: [
      { id: "convert", name: "导入 / 转换", keywords: ["csv", "CSV", "tsv", "xlsx", "转换", "导入"] },
      { id: "columns", name: "列选择 / 预览", keywords: ["列", "columns", "预览", "筛选"] },
      { id: "export", name: "导出", keywords: ["export", "导出", "csv", "xlsx"] },
    ],
    load: () => import("./tools-table"),
  },
  {
    id: "ops-lab",
    name: "运维工作区",
    description: "Cron、chmod、Docker、环境变量与日志过滤工具。",
    category: "data",
    icon: "file-code",
    keywords: ["ops", "Cron", "chmod", "Docker", "env", "日志", "运维"],
    modes: [
      { id: "cron", name: "Cron / Quartz", keywords: ["cron", "Cron", "quartz", "定时任务"] },
      { id: "chmod", name: "chmod 权限", keywords: ["chmod", "权限", "rwx"] },
      { id: "docker", name: "Docker run → Compose", keywords: ["docker", "compose", "docker run"] },
      { id: "env", name: "环境变量转换", keywords: ["env", ".env", "环境变量", "yaml"] },
      { id: "logs", name: "日志过滤", keywords: ["log", "日志", "过滤", "regex"] },
    ],
    load: () => import("./tools-ops"),
  },
  {
    id: "assist-lab",
    name: "识别与处理流水线",
    description: "识别 JSON、JWT、时间戳、编码格式，并串联本地转换步骤。",
    category: "data",
    icon: "tools",
    keywords: ["assist", "识别", "智能识别", "流水线", "pipeline", "JSON", "JWT"],
    modes: [
      { id: "detect", name: "智能识别", keywords: ["识别", "detect", "格式判断"] },
      { id: "pipeline", name: "处理流水线", keywords: ["流水线", "pipeline", "串联", "转换"] },
    ],
    load: () => import("./tools-assist"),
  },

  // ---- 编码与安全工作区 ----
  {
    id: "security-lab",
    name: "安全与文件检查",
    description: "安全随机数、证书信息、Magic Number 与 Hex 查看。",
    category: "encode",
    icon: "shield",
    keywords: ["security", "安全", "证书", "certificate", "magic", "hex", "随机密码"],
    modes: [
      { id: "random", name: "安全随机", keywords: ["random", "随机", "密码", "CSPRNG"] },
      { id: "certificate", name: "证书信息", keywords: ["certificate", "证书", "x509", "pem", "der"] },
      { id: "magic", name: "Magic Number", keywords: ["magic", "文件类型", "magic number"] },
      { id: "hex", name: "Hex / ASCII", keywords: ["hex", "ascii", "十六进制", "文件查看"] },
    ],
    load: () => import("./tools-security"),
  },

  // ---- 图片工作区 ----
  {
    id: "media-lab",
    name: "媒体工作区",
    description: "图片编辑、像素取色、SVG、Favicon 与截图美化。",
    category: "image",
    icon: "image",
    keywords: ["media", "图片裁剪", "像素取色", "SVG", "Favicon", "截图美化"],
    modes: [
      { id: "edit", name: "图片编辑", keywords: ["图片裁剪", "裁剪", "缩放", "旋转", "image edit"] },
      { id: "colors", name: "像素取色", keywords: ["像素取色", "颜色", "palette", "colors"] },
      { id: "svg", name: "SVG 净化", keywords: ["svg", "SVG", "净化", "png"] },
      { id: "favicon", name: "Favicon", keywords: ["favicon", "图标", "icon"] },
      { id: "screenshot", name: "截图美化", keywords: ["截图美化", "screenshot", "背景", "圆角"] },
    ],
    load: () => import("./tools-media"),
  },

  // ---- 设计工作区 ----
  {
    id: "design-lab",
    name: "前端设计工作区",
    description: "WCAG、渐变、阴影、CSS 单位与命名转换。",
    category: "design",
    icon: "palette",
    keywords: ["design", "WCAG", "渐变", "阴影", "CSS", "命名转换"],
    modes: [
      { id: "contrast", name: "WCAG 对比度", keywords: ["wcag", "WCAG", "对比度", "accessibility"] },
      { id: "gradient", name: "CSS 渐变", keywords: ["gradient", "渐变", "css gradient"] },
      { id: "shadow", name: "Box Shadow", keywords: ["shadow", "box-shadow", "阴影"] },
      { id: "units", name: "CSS 单位换算", keywords: ["css unit", "css单位", "px", "rem", "em", "vw", "vh"] },
      { id: "case", name: "CSS 命名转换", keywords: ["case", "camel", "kebab", "snake", "命名转换"] },
    ],
    load: () => import("./tools-design"),
  },

  // ---- 数值与时间 ----
  {
    id: "worldclock",
    name: "世界时钟",
    description: "多时区实时对照与会议换算，支持当地时间与多时区全屏表盘展示。",
    category: "numeric",
    icon: "globe",
    keywords: [
      "world", "clock", "timezone", "tz", "世界时钟", "时区", "时钟", "会议", "时差",
      "sjsz", "sz", "sc", "表盘", "全屏", "当地时间", "全屏时钟",
    ],
    load: () => import("./tools-worldclock"),
  },
  {
    id: "numeric-lab",
    name: "数值实验室",
    description: "单位换算、日期计算、BigInt、IEEE754 与本地模拟数据生成。",
    category: "numeric",
    icon: "calculator",
    keywords: ["numeric", "lab", "数值实验室", "单位换算", "BigInt", "bigint", "IEEE754", "模拟数据", "测试数据", "日期计算"],
    modes: [
      { id: "units", name: "单位换算", keywords: ["单位换算", "unit", "单位", "容量", "速率"] },
      { id: "date", name: "日期计算", keywords: ["日期计算", "date", "天数", "加减日期"] },
      { id: "bigint", name: "BigInt 计算", keywords: ["bigint", "大整数", "整数计算"] },
      { id: "float", name: "IEEE 754", keywords: ["ieee754", "float", "浮点", "二进制"] },
      { id: "mock", name: "模拟数据", keywords: ["模拟数据", "mock", "测试数据", "随机数据"] },
    ],
    load: () => import("./tools-numeric"),
  },
  {
    id: "calc",
    name: "程序员计算器",
    description: "HEX / DEC / OCT / BIN 同步显示，位运算与 64 位模式。",
    category: "numeric",
    icon: "calculator",
    keywords: ["calc", "calculator", "计算器", "进制", "位运算", "hex", "jsq", "jz"],
    load: () => import("./tools-calc"),
  },
  {
    id: "timestamp",
    name: "时间转换",
    description: "时间戳、ISO 8601、RFC 2822、HTTP-date 与时区互转，自动识别格式。",
    category: "numeric",
    icon: "clock",
    keywords: [
      "timestamp", "unix", "epoch", "date", "time", "时间戳", "日期", "时间", "sjc", "sjzh",
      "utc", "gmt", "iso", "iso8601", "rfc3339", "rfc2822", "http-date", "时区", "timezone", "sq",
    ],
    load: () => import("./tools-timestamp"),
  },
  {
    id: "uuid",
    name: "UUID 生成",
    description: "v4 与 v7，可批量生成并一键复制。",
    category: "numeric",
    icon: "fingerprint",
    keywords: ["uuid", "guid", "v4", "v7", "随机", "sj"],
    load: () => import("./tools-uuid"),
  },

  // ---- 前端设计 ----
  {
    id: "color",
    name: "颜色转换",
    description: "HEX、RGB、HSL 互转，附取色器与预览。",
    category: "design",
    icon: "palette",
    keywords: ["color", "colour", "颜色", "hex", "rgb", "hsl", "取色", "ys"],
    load: () => import("./tools-color"),
  },
  {
    id: "font",
    name: "字体预览",
    description: "对比常用系统字体的渲染效果，可调字号与字重。",
    category: "design",
    icon: "type",
    keywords: ["font", "typeface", "字体", "预览", "排版", "zt"],
    load: () => import("./tools-font"),
  },
];

const BY_ID = new Map(TOOLS.map((tool) => [tool.id, tool]));

export const TOOL_ALIASES: ReadonlyMap<string, string> = new Map([
  ["base64", "codec?f=base64"],
  ["urlcode", "codec?f=url"],
]);

export function canonicalToolId(id: string): string {
  const target = TOOL_ALIASES.get(id);
  return target === undefined ? id : (target.split("?")[0] as string);
}

export function findTool(id: string): ToolMeta | null {
  return BY_ID.get(id) ?? null;
}

const CATEGORY_ALIASES: ReadonlyMap<string, CategoryId> = new Map([
  ["text", "data"],
  ["config", "data"],
  ["format", "data"],
  ["time", "numeric"],
  ["security", "encode"],
  ["qr", "image"],
]);

export function findCategory(id: string): (typeof CATEGORIES)[number] | null {
  const canonical = CATEGORY_ALIASES.get(id) ?? id;
  return CATEGORIES.find((category) => category.id === canonical) ?? null;
}

export function groupByCategory(tools: readonly ToolMeta[] = TOOLS): Map<CategoryId, ToolMeta[]> {
  const groups = new Map<CategoryId, ToolMeta[]>();
  for (const category of CATEGORIES) groups.set(category.id, []);
  for (const tool of tools) groups.get(tool.category)?.push(tool);
  return groups;
}

function scoreFields(name: string, id: string, keywords: readonly string[], description: string, query: string): number {
  const loweredName = name.toLowerCase();
  const loweredId = id.toLowerCase();
  if (loweredId === query || loweredName === query) return 1000;
  if (loweredName.startsWith(query) || loweredId.startsWith(query)) return 800;
  if (keywords.some((keyword) => keyword.toLowerCase() === query)) return 700;
  if (loweredName.includes(query)) return 600;
  if (keywords.some((keyword) => keyword.toLowerCase().startsWith(query))) return 500;
  if (keywords.some((keyword) => keyword.toLowerCase().includes(query))) return 300;
  if (description.toLowerCase().includes(query)) return 200;
  return 0;
}

function scoreTool(tool: ToolMeta, query: string): number {
  const score = scoreFields(tool.name, tool.id, tool.keywords, tool.description, query);
  if (score > 0) return score;
  const category = findCategory(tool.category);
  if (category && category.name.toLowerCase().includes(query)) return 100;
  return 0;
}

export function searchTools(query: string, pool: readonly ToolMeta[] = TOOLS): ToolMeta[] {
  const terms = query.trim().toLowerCase().split(/\s+/u).filter((t) => t !== "");
  if (terms.length === 0) return [...pool];
  const scored: Array<{ tool: ToolMeta; score: number; index: number }> = [];
  pool.forEach((tool, index) => {
    let total = 0;
    for (const term of terms) {
      const s = scoreTool(tool, term);
      if (s === 0) return;
      total += s;
    }
    scored.push({ tool, score: total, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.tool);
}

export function searchTargets(query: string, pool: readonly ToolMeta[] = TOOLS): SearchTarget[] {
  const terms = query.trim().toLowerCase().split(/\s+/u).filter((term) => term !== "");
  if (terms.length === 0) {
    return pool.map((tool) => ({ tool, name: tool.name, description: tool.description }));
  }

  const scored: Array<{ target: SearchTarget; score: number; index: number }> = [];
  let index = 0;
  for (const tool of pool) {
    const toolScores = terms.map((term) => scoreTool(tool, term));
    if (toolScores.every((score) => score > 0)) {
      scored.push({
        target: { tool, name: tool.name, description: tool.description },
        score: toolScores.reduce((total, score) => total + score, 0),
        index: index++,
      });
    }
    for (const mode of tool.modes ?? []) {
      const modeScores = terms.map((term) => Math.max(
        scoreFields(mode.name, mode.id, mode.keywords, tool.description, term) + 200,
        scoreTool(tool, term),
      ));
      const direct = terms.some((term) => scoreFields(mode.name, mode.id, mode.keywords, "", term) > 0);
      if (!direct || !modeScores.every((score) => score > 0)) continue;
      scored.push({
        target: { tool, mode: mode.id, name: mode.name, description: `${tool.name} · ${tool.description}` },
        score: modeScores.reduce((total, score) => total + score, 0),
        index: index++,
      });
    }
  }
  scored.sort((left, right) => right.score - left.score || left.index - right.index);
  return scored.map(({ target }) => target);
}
