/**
 * 统一导出入口（v4 第 11 节）：exportDocument(doc, format, options)。
 * 前端只产 Blob/ArrayBuffer，落盘沿用 api.saveExportFile（弹系统另存为）。
 */
import type {
  ExportDoc,
  ExportFormat,
  ExportOptions,
  ExportResult,
  InlineNode,
  TextAlign,
} from "./types";
import { safeFileName } from "./types";
import { api, readEditorImage } from "../api";
import { save } from "@tauri-apps/plugin-dialog";
import { buildCsv, csvAvailable } from "./csv";
import { buildXlsx, xlsxAvailable } from "./xlsx";
import { buildDocx } from "./docx";
import { buildHtml } from "./html";
import { buildPng } from "./png";
import { buildPdf } from "./pdf";
import { mathToPlainText } from "./math-text";

/** 公式降级到 Markdown：独立公式 $$...$$，行内公式 $...$ */
function inlineText(inlines: InlineNode[]): string {
  return inlines.map((n) => {
    if (n.type === "text" || n.type === "link") return n.text;
    if (n.type === "math") return n.display ? `$$${n.latex}$$` : `$${n.latex}$`;
    if (n.type === "hardBreak") return "\n";
    if (n.type === "image") return `![${n.alt}](${n.src})`;
    return "";
  }).join("");
}

/** 公式降级到纯文本：保留可读公式行，独立公式加“公式：”前缀 */
function plainInlineText(inlines: InlineNode[]): string {
  return inlines.map((n) => {
    if (n.type === "text" || n.type === "link") return n.text;
    if (n.type === "math") {
      const t = mathToPlainText(n.latex);
      return n.display ? `公式：${t}` : t;
    }
    if (n.type === "hardBreak") return "\n";
    if (n.type === "image") return `[图片${n.alt ? ":" + n.alt : ""}]`;
    return "";
  }).join("");
}

/** dataURL → 二进制资源（导出器统一消费形态） */
function dataUrlToAsset(dataUrl: string, alt: string): { data: Uint8Array; ext: string; alt: string } | null {
  const m = /^data:image\/(png|jpe?g|gif|webp);base64,([\s\S]+)$/i.exec(dataUrl);
  if (!m) return null;
  let bin: string;
  try { bin = atob(m[2]); } catch { return null; }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const raw = m[1].toLowerCase();
  return { data: bytes, ext: raw === "jpeg" ? "jpg" : raw, alt };
}

/**
 * 导出前的资源补齐：
 * - 编辑器的图片节点 src 是相对 key → 调后端读回二进制；dataURL 直接解码；
 * - 公式（含 align 多行）在 DOCX 里统一走开源 OMML，无需截图；
 * - 纯文本类格式（txt/md/csv）跳过，避免无谓开销。
 */
export async function hydrateExportImages(
  doc: ExportDoc,
  format?: ExportFormat,
  options: { mathImageFallback?: boolean } = {},
): Promise<ExportDoc> {
  if (format && (format === "txt" || format === "md" || format === "csv")) return doc;
  // 用户手动关闭公式图片兜底：不渲染图片，也不保留对应警告
  if (options.mathImageFallback === false) {
    doc.warnings = doc.warnings.filter((w) => w.kind !== "math-image");
    return doc;
  }

  const srcAlts = new Map<string, string>();
  const scanInlines = (arr: InlineNode[]) => {
    for (const n of arr) {
      if (n.type === "image" && n.src) srcAlts.set(n.src, n.alt || "图片");
    }
  };
  for (const b of doc.blocks) {
    switch (b.type) {
      case "paragraph":
      case "heading":
      case "blockquote": scanInlines(b.inlines); break;
      case "bulletList":
      case "orderedList": b.items.forEach(scanInlines); break;
      case "table": b.rows.forEach((r) => r.forEach((c) => scanInlines(c.inlines))); break;
      case "image": if (b.src) srcAlts.set(b.src, b.alt || "图片"); break;
      default: break;
    }
  }

  for (const [src, alt] of srcAlts) {
    if (doc.images.has(src)) continue;
    try {
      const url = src.startsWith("data:") ? src : await readEditorImage(src);
      const asset = dataUrlToAsset(url, alt);
      if (asset) doc.images.set(src, asset);
      else doc.warnings.push({ kind: "image-missing", message: `图片格式不支持：${src}` });
    } catch {
      doc.warnings.push({ kind: "image-missing", message: `图片读取失败：${src}` });
    }
  }

  return doc;
}

/** ExportDoc → Markdown（源码可回读） */
export function docToMarkdown(doc: ExportDoc): string {
  const out: string[] = [];
  for (const b of doc.blocks) {
    switch (b.type) {
      case "heading": out.push(`${"#".repeat(b.level)} ${inlineText(b.inlines)}`); break;
      case "paragraph": out.push(inlineText(b.inlines)); break;
      case "bulletList": b.items.forEach((it) => out.push(`- ${inlineText(it)}`)); break;
      case "orderedList": b.items.forEach((it, i) => out.push(`${b.start + i}. ${inlineText(it)}`)); break;
      case "table": {
        b.rows.forEach((row, ri) => {
          out.push(`| ${row.map((c) => inlineText(c.inlines)).join(" | ")} |`);
          if (ri === 0) out.push(`| ${row.map(() => "---").join(" | ")} |`);
        });
        break;
      }
      case "codeBlock": out.push(`\`\`\`\n${b.text}\n\`\`\``); break;
      case "blockquote": out.push(`> ${inlineText(b.inlines)}`); break;
      case "horizontalRule": out.push("---"); break;
      case "image": out.push(`![${b.alt}](${b.src})`); break;
    }
  }
  return out.join("\n\n");
}

/** ExportDoc → 纯文本 */
export function docToText(doc: ExportDoc): string {
  const out: string[] = [];
  for (const b of doc.blocks) {
    switch (b.type) {
      case "heading":
      case "paragraph":
      case "blockquote":
        out.push(plainInlineText(b.inlines));
        break;
      case "bulletList":
      case "orderedList":
        b.items.forEach((it) => out.push(plainInlineText(it)));
        break;
      case "table":
        b.rows.forEach((row) => out.push(row.map((c) => plainInlineText(c.inlines)).join("\t")));
        break;
      case "codeBlock": out.push(b.text); break;
      case "image": out.push(`[图片${b.alt ? ":" + b.alt : ""}]`); break;
      case "horizontalRule": break;
    }
  }
  return out.join("\n");
}

/** 格式可用性（导出菜单裁剪，v4 第 12 节） */
export function formatAvailable(doc: ExportDoc, format: ExportFormat): boolean {
  if (format === "csv") return csvAvailable(doc);
  if (format === "xlsx") return xlsxAvailable(doc);
  return true;
}

/** 生成导出结果（不含落盘） */
export async function renderExport(
  doc: ExportDoc,
  format: ExportFormat,
  options: ExportOptions = {},
): Promise<ExportResult> {
  options.onProgress?.(5, "正在准备导出");
  switch (format) {
    case "txt":
      return {
        data: new Blob([docToText(doc)], { type: "text/plain;charset=utf-8" }),
        ext: "txt",
        filterName: "纯文本",
      };
    case "md":
      return {
        data: new Blob([docToMarkdown(doc)], { type: "text/markdown;charset=utf-8" }),
        ext: "md",
        filterName: "Markdown",
      };
    case "csv": return buildCsv(doc);
    case "xlsx": options.onProgress?.(20, "正在生成 Excel"); return buildXlsx(doc, options);
    case "docx": return buildDocx(doc, options);
    case "html": options.onProgress?.(20, "正在生成网页"); return buildHtml(doc, options);
    case "png": options.onProgress?.(20, "正在渲染图片"); return buildPng(doc);
    case "pdf": options.onProgress?.(20, "正在渲染 PDF"); return buildPdf(doc);
  }
}

export interface ExportOutcome {
  /** 用户取消返回 null */
  path: string | null;
  /** 导出警告（公式图片兜底等），供 toast 列出公式序号 */
  warnings: ExportDoc["warnings"];
}

/**
 * 完整导出：生成 → 弹另存为 → 落盘。取消返回 path=null（不写文件不提示）。
 */
export async function exportDocument(
  doc: ExportDoc,
  format: ExportFormat,
  options: ExportOptions = {},
): Promise<ExportOutcome> {
  const result = await renderExport(doc, format, options);
  const ts = options.timestamp ?? new Date();
  const filename = safeFileName(options.title ?? doc.title, result.ext, ts);
  const extUpper = result.ext.toUpperCase();
  const target = await save({
    title: `导出 ${extUpper}`,
    defaultPath: filename,
    filters: [{ name: result.filterName, extensions: [result.ext] }],
  });
  if (!target) return { path: null, warnings: doc.warnings };

  let dataB64: string;
  if (result.data instanceof Blob) {
    const bytes = new Uint8Array(await result.data.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    dataB64 = btoa(bin);
  } else {
    let bin = "";
    for (let i = 0; i < result.data.length; i += 0x8000) bin += String.fromCharCode(...result.data.subarray(i, i + 0x8000));
    dataB64 = btoa(bin);
  }
  const path = await api.saveExportFile(filename, dataB64, target);
  return { path, warnings: doc.warnings };
}

export { htmlToExportDoc, codeToExportDoc } from "./html-to-doc";
export type { ExportDoc, ExportFormat, ExportOptions } from "./types";
