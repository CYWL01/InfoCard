/**
 * 统一导出中间结构（ExportDoc）。
 *
 * 设计要点（v4 需求清单第 3 节）：
 * - 真源是 TipTap 文档树，导出直接从 HTML DOM 解析，不经 Markdown 中转；
 * - 表格保留 rowspan/colspan、单元格对齐、类型；公式保留 LaTeX 原文与渲染节点；
 * - 清洗规则集中在这里实现（连续空段、\u00a0、UI 节点、表格补矩形）。
 *
 * 各格式生成器只消费 ExportDoc，彼此独立、可单独动态 import。
 */

/** 行内样式标记 */
export interface InlineMarks {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  sub?: boolean;
  sup?: boolean;
  highlight?: string;
  color?: string;
  fontSize?: number; // 半磅（11pt = 22）
}

/** 行内节点 */
export type InlineNode =
  | { type: "text"; text: string; marks?: InlineMarks }
  | { type: "link"; text: string; href: string; marks?: InlineMarks }
  | { type: "hardBreak" }
  | { type: "image"; src: string; alt: string; width?: number; height?: number }
  | {
      type: "math";
      latex: string;
      display: boolean; // 行内 / 独立
      /** DOM 里的公式节点（KaTeX 已渲染），供图片兜底截图 */
      node?: HTMLElement | null;
    };

export type TextAlign = "left" | "center" | "right" | "justify";

/** 表格单元格 */
export interface TableCell {
  inlines: InlineNode[];
  colSpan: number;
  rowSpan: number;
  align?: TextAlign;
  isHeader: boolean;
  /** 单元格/列宽（px），来自 TipTap tableCell colwidth */
  width?: number;
  /** 单元格底色（如 #EAF1FB），来自 data-bg */
  bg?: string;
  /** 单元格文字颜色（如 #1F2328），来自 data-fg */
  fg?: string;
  /** 单元格逐边边框（{width}px {style} {color}），来自 data-bd-* */
  borders?: Partial<Record<"top" | "right" | "bottom" | "left", string>>;
  /** 该格在合并矩阵中的占位（由解析阶段标记，导出器据此跳过） */
  spanned?: boolean;
}

/** 块级节点 */
export type Block =
  | { type: "paragraph"; inlines: InlineNode[]; align?: TextAlign; spacing?: { before?: number; after?: number; line?: number }; indent?: number }
  | { type: "heading"; level: number; inlines: InlineNode[]; align?: TextAlign; spacing?: { before?: number; after?: number; line?: number }; indent?: number }
  | { type: "bulletList"; items: InlineNode[][]; level: number }
  | { type: "orderedList"; items: InlineNode[][]; level: number; start: number }
  | {
      type: "table";
      rows: TableCell[][];
      align?: (TextAlign | undefined)[];
      rowHeights?: number[];
      colWidths?: number[];
    }
  | { type: "codeBlock"; text: string; language?: string }
  | { type: "blockquote"; inlines: InlineNode[] }
  | { type: "horizontalRule" }
  | { type: "image"; src: string; alt: string; width?: number; height?: number };

/** 导出警告（如公式走图片兜底） */
export interface ExportWarning {
  kind: "math-image" | "unsupported" | "image-missing";
  /** 公式序号（从 1 起），用于文末说明与导出提示 */
  index?: number;
  latex?: string;
  message: string;
}

/** 统一中间文档 */
export interface ExportDoc {
  /** 条目标题（用于文件名与 DOCX 元数据） */
  title: string;
  blocks: Block[];
  warnings: ExportWarning[];
  /** 是否含数学公式 */
  hasMath: boolean;
  /** 是否含表格（CSV/XLSX 菜单可用性判断） */
  hasTable: boolean;
  /** 图片资源：src(key 或 dataURL) → Uint8Array，导出器按需读取 */
  images: Map<string, { data: Uint8Array; ext: string; alt: string }>;
}

/** 导出格式 */
export type ExportFormat = "txt" | "md" | "csv" | "xlsx" | "docx" | "html" | "png" | "pdf";

/** 导出选项 */
export interface ExportOptions {
  /** 标题（默认取 doc.title） */
  title?: string;
  /** 说明行文案（v4 第 2 节） */
  noteLine?: string;
  /** 导出时间 */
  timestamp?: Date;
  /** 是否禁用说明行（CSV/PDF/PNG 部分场景） */
  noNote?: boolean;
  /** 多行公式 align/gather 是否允许图片兜底（默认 true，可在导出菜单关闭） */
  mathImageFallback?: boolean;
  /** 大文档阶段性进度（0-100） */
  onProgress?: (percent: number, label: string) => void;
}

/** 生成结果：二进制 + 扩展名 + 保存对话框过滤器 */
export interface ExportResult {
  data: Uint8Array | Blob;
  ext: string;
  filterName: string;
  mimeType?: string;
}

/** 说明行默认文案 */
export function makeNoteLine(ts: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const time = `${ts.getFullYear()}-${p(ts.getMonth() + 1)}-${p(ts.getDate())} ${p(ts.getHours())}:${p(ts.getMinutes())}`;
  return `本文档由 InfoCard 导出 · 字体使用本机默认设置，显示可能与编辑时略有差异 · ${time}`;
}

/** 文件名安全化：去 Windows 非法字符、限长 */
export function safeFileName(title: string, ext: string, ts: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${p(ts.getFullYear() % 100)}${p(ts.getMonth() + 1)}${p(ts.getDate())}-${p(ts.getHours())}${p(ts.getMinutes())}${p(ts.getSeconds())}`;
  const clean = title
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/^[#*\s]+|[#*\s]+$/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 60)
    .trim();
  return `${clean || "InfoCard"}-${stamp}.${ext}`;
}
