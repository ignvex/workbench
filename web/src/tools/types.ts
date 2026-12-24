// 开发工具的类型契约。
//
// 每个工具是一个独立的模块，由 registry 用动态 import 加载——
// 这样首屏只会下载工具列表的元数据，具体实现按需取。
// 全部工具打进主 bundle 会让首屏从 23KB 涨到 150KB+。

import type { ToastApi } from "../components/toast";
import type { IconName } from "../components/icons";

export interface ToolContext {
  /** 路由切换时 abort，长任务应据此放弃。 */
  signal: AbortSignal;
  toast: ToastApi;
  /** 当前工具 URL 的查询参数快照。 */
  query: URLSearchParams;
}

export interface ToolHandle {
  element: HTMLElement;
  /**
   * 离开工具时调用。必须清掉所有定时器、
   * AbortController、对象 URL、摄像头轨道与事件监听。
   */
  unmount?: () => void;
}

export type ToolFactory = (ctx: ToolContext) => ToolHandle;

/** 静态元数据里能声明的运行环境要求。列表页据此提前标注「本浏览器不可用」。 */
export type ToolRequirement = "barcode-detector";

/** 工具的静态元数据。不要在这里 import 具体实现。 */
export interface ToolModeMeta {
  id: string;
  name: string;
  keywords: readonly string[];
}

export interface ToolMeta {
  id: string;
  name: string;
  /** 一句话说明它做什么，显示在列表与详情页标题下方。 */
  description: string;
  /** 分类用于列表分组与筛选，顺序由 CATEGORIES 决定。 */
  category: CategoryId;
  icon: IconName;
  /**
   * 搜索用关键词：英文名、中文同义词、拼音首字母。
   * 拼音首字母让「bm」能搜到「编码」类工具，不必切输入法。
   */
  keywords: readonly string[];
  /** 工作区内可直达的子功能；仅用于搜索与链接，不额外加载模块。 */
  modes?: readonly ToolModeMeta[];
  /** 运行前提。不满足时工具仍可打开，但列表会标注。 */
  requires?: ToolRequirement;
  /** 动态 import。返回 Promise 是因为 chunk 还没下载。 */
  load: () => Promise<{ default: ToolFactory }>;
}

export type CategoryId = "data" | "encode" | "image" | "numeric" | "design";

export interface Category {
  id: CategoryId;
  name: string;
  /** 一句话列出代表工具，分组标题会用到。 */
  description: string;
  icon: IconName;
}

/**
 * 分类的展示顺序：越常用的越靠前。
 *
 * 只分五类，筛选条一行放得下。划分按「要解决什么问题」：
 * 编码、哈希、JWT、签名都在处理「一串看不懂的字符」，归到一起；
 * 二维码的生成与识别都是图片进出，并入图片组。
 */
export const CATEGORIES: readonly Category[] = [
  { id: "data", name: "数据与文本", description: "JSON、配置、正则、对比", icon: "braces" },
  { id: "encode", name: "编码与安全", description: "编码转换、哈希、JWT、签名", icon: "shield" },
  { id: "image", name: "图片与二维码", description: "转换、压缩、二维码", icon: "image" },
  { id: "numeric", name: "数值与时间", description: "计算器、时间转换、世界时钟、UUID", icon: "calculator" },
  { id: "design", name: "前端设计", description: "颜色、字体", icon: "palette" },
];

export interface SearchTarget {
  tool: ToolMeta;
  mode?: string;
  name: string;
  description: string;
}
