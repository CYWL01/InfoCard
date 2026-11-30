/**
 * CSV 导出（v4 第 6 节）：UTF-8 BOM、CRLF、转义规则、只导第一个表格。
 * 不写说明行（会污染表格结构），由调用方 toast 提示字体说明。
 */
import type { ExportDoc, ExportResult, InlineNode } from "./types";
import { mathToPlainText } from "./math-text";

function inlineText(inlines: InlineNode[]): string {
  return inlines
    .map((n) => {
      if (n.type === "text" || n.type === "link") return n.text;
      // CSV 与 Excel 同方案①：公式转可读纯文本
      if (n.type === "math") {
        const t = mathToPlainText(n.latex);
        return n.display ? `公式：${t}` : t;
      }
      if (n.type === "hardBreak") return "\n";
      if (n.type === "image") return `[图片${n.alt ? ":" + n.alt : ""}]`;
      return "";
    })
    .join("");
}

/** CSV 字段转义：含 , " 或换行时双引号包裹，内部 " → ""；数字不加引号 */
function escCell(s: string): string {
  const numeric = /^-?\d+(\.\d+)?$/.test(s.trim()) && s.trim() !== "";
  if (numeric) return s.trim();
  if (/[,"\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function buildCsv(doc: ExportDoc): ExportResult {
  const table = doc.blocks.find((b) => b.type === "table");
  const rows: string[] = [];
  if (table && table.type === "table") {
    for (const row of table.rows) {
      const cells = row.map((cell) => escCell(inlineText(cell.inlines)));
      rows.push(cells.join(","));
    }
  } else {
    // 无表格：按段落每行单列降级
    for (const b of doc.blocks) {
      const text = b.type === "paragraph" || b.type === "heading" || b.type === "blockquote"
        ? inlineText(b.inlines)
        : b.type === "codeBlock" ? b.text : "";
      if (text) rows.push(escCell(text));
    }
  }
  const csv = "\ufeff" + rows.join("\r\n") + "\r\n";
  return {
    data: new Blob([csv], { type: "text/csv;charset=utf-8" }),
    ext: "csv",
    filterName: "CSV 表格",
  };
}

/** 是否有表格（CSV 菜单可用性） */
export function csvAvailable(doc: ExportDoc): boolean {
  return doc.hasTable;
}
