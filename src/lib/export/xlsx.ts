/**
 * XLSX 导出（v4 第 4 节）：真 .xlsx（exceljs），可编辑。
 * 版式基线：表头 A1、数据 A2 起、冻结 ySplit:1（不再写强制说明行）。
 * 全表 thin 边框、类型推断（数字/日期）、列宽估算、合并单元格、图片锚点。
 */
import type { ExportDoc, ExportOptions, ExportResult, InlineNode, TableCell, TextAlign } from "./types";
import { mathToPlainText } from "./math-text";

function inlineText(inlines: InlineNode[]): string {
  return inlines
    .map((n) => {
      if (n.type === "text" || n.type === "link") return n.text;
      // Excel 方案①：公式转可读纯文本（Unicode √ ± × ÷ + 上下标），可搜索可复制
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

/** 全角按 2、半角按 1 估算列宽 */
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[\u2e80-\uffef]/.test(ch) ? 2 : 1;
  return w;
}

/** 对齐映射 */
function excelAlign(a: TextAlign | undefined): { horizontal: "left" | "center" | "right" | "justify" } {
  return { horizontal: a ?? "center" };
}

function sanitizeSheetName(name: string, used: Set<string>): string {
  let n = (name || "Sheet1").replace(/[:\\/?*\[\]]/g, "_").slice(0, 31) || "Sheet1";
  const base = n;
  let i = 2;
  while (used.has(n)) {
    const suffix = ` (${i++})`;
    n = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(n);
  return n;
}

export async function buildXlsx(doc: ExportDoc, options: ExportOptions = {}): Promise<ExportResult> {
  // 动态 import：exceljs ≈1MB，只在点击导出时加载
  const ExcelJS = await import("exceljs");
  const wb = new ExcelJS.Workbook();
  wb.creator = "InfoCard";
  wb.created = options.timestamp ?? new Date();

  const tables = doc.blocks.filter((b) => b.type === "table");
  const usedNames = new Set<string>();
  const thinBorder = {
    top: { style: "thin" as const, color: { argb: "FFD0D7DE" } },
    left: { style: "thin" as const, color: { argb: "FFD0D7DE" } },
    bottom: { style: "thin" as const, color: { argb: "FFD0D7DE" } },
    right: { style: "thin" as const, color: { argb: "FFD0D7DE" } },
  };

  if (tables.length === 0) {
    // 无表格：把段落/标题写进单 sheet 的第一列
    const ws = wb.addWorksheet(sanitizeSheetName(doc.title.slice(0, 20) || "InfoCard", usedNames));
    let r = 1;
    for (const b of doc.blocks) {
      const text = b.type === "paragraph" || b.type === "heading" || b.type === "blockquote"
        ? inlineText(b.inlines)
        : b.type === "codeBlock" ? b.text : "";
      if (!text) continue;
      const cell = ws.getCell(r, 1);
      cell.value = text;
      cell.alignment = excelAlign(undefined);
      cell.border = thinBorder;
      if (b.type === "heading") cell.font = { bold: true };
      r++;
    }
    ws.views = [{ state: "frozen", ySplit: 1 }];
    ws.getColumn(1).width = 60;
  } else {
    tables.forEach((block, ti) => {
      if (block.type !== "table") return;
      const ws = wb.addWorksheet(sanitizeSheetName(doc.title.slice(0, 20) || `Sheet${ti + 1}`, usedNames));
      const lastCol = Math.max(1, ...block.rows.map((r) => r.length));
      block.rows.forEach((row, ri) => {
        const excelRow = ri + 1; // 表头在第 1 行，数据从第 2 行
        const rh = block.rowHeights?.[ri];
        if (rh && rh > 0) ws.getRow(excelRow).height = rh * 0.75;
        row.forEach((cell, ci) => {
          if (cell === undefined) return;
          const c = ws.getCell(excelRow, ci + 1);
          const text = inlineText(cell.inlines);
          // 类型推断：数字 / 日期 / 其余字符串
          if (/^-?\d+(\.\d+)?$/.test(text.trim()) && text.trim() !== "") {
            c.value = Number(text);
          } else if (/^\d{4}-\d{2}-\d{2}$/.test(text.trim())) {
            c.value = new Date(text.trim());
            c.numFmt = "yyyy-mm-dd";
          } else {
            c.value = text;
          }
          c.alignment = { ...excelAlign(cell.align), vertical: "middle", wrapText: true };
          c.border = thinBorder;
          if (ri === 0 || cell.isHeader) {
            c.font = { bold: true };
            c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2F2F2" } };
            if (ri === 0) c.border = { ...thinBorder, bottom: { style: "medium", color: { argb: "FF767676" } } };
          } else if (ri % 2 === 0) {
            c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFAFAFA" } };
          }
        });
      });
      // 合并单元格（colspan/rowspan → mergeCells，只左上写值）
      block.rows.forEach((row, ri) => {
        row.forEach((cell, ci) => {
          if (cell.colSpan > 1 || cell.rowSpan > 1) {
            const r1 = ri + 1, c1 = ci + 1, r2 = ri + cell.rowSpan, c2 = ci + cell.colSpan;
            try { ws.mergeCells(r1, c1, r2, c2); } catch { /* 已被其他合并覆盖，跳过 */ }
          }
        });
      });
      // 列宽
      for (let c = 1; c <= lastCol; c++) {
        let maxLen = 8;
        block.rows.forEach((row) => {
          const cell = row[c - 1];
          if (cell) maxLen = Math.max(maxLen, displayWidth(inlineText(cell.inlines)) + 2);
        });
        const explicit = block.colWidths?.[c - 1];
        ws.getColumn(c).width = explicit && explicit > 0
          ? Math.min(120, Math.max(4, explicit / 7))
          : Math.min(60, Math.max(8, maxLen));
      }
      // 冻结 + 页面
      ws.views = [{ state: "frozen", ySplit: 1 }];
      ws.pageSetup = { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };

      // 图片锚点
      let imgRow = block.rows.length + 4;
      for (const [, img] of doc.images) {
        try {
          const id = wb.addImage({ buffer: img.data.buffer as ArrayBuffer, extension: img.ext as "png" | "jpeg" | "gif" });
          ws.addImage(id, { tl: { col: 0, row: imgRow }, ext: { width: 480, height: 320 }, editAs: "oneCell" });
          imgRow += 18;
        } catch { /* 单张图片失败不影响整表 */ }
      }
    });
  }

  const buf = await wb.xlsx.writeBuffer();
  return {
    data: new Uint8Array(buf as ArrayBuffer),
    ext: "xlsx",
    filterName: "Excel 工作簿",
  };
}

export function xlsxAvailable(doc: ExportDoc): boolean {
  return doc.hasTable;
}
