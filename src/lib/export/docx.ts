/**
 * DOCX 导出（v4 第 5 节）：用 docx 库生成真 Word，光标可进、可编辑、样式挂结构。
 * 说明行首段 9pt 灰字；标题真 HeadingLevel；列表真 numbering；表格 tcW + 合并；
 * 图片 ImageRun 等比；代码块等宽灰底；公式走 docx-math.ts 混合方案。
 * 字体一律不指定（第 2 节）。
 */
import type { ExportDoc, ExportOptions, ExportResult, InlineNode, TableCell, TextAlign } from "./types";
import { buildMath } from "./docx-math";
import { borderColorHex, parseBorder } from "../table-border";

type DocxNS = typeof import("docx");
type ConverterNS = typeof import("@micromatrix.org/docx-math-converter");

function inlineText(inlines: InlineNode[]): string {
  return inlines.map((n) => {
    if (n.type === "text" || n.type === "link") return n.text;
    if (n.type === "math") return n.latex;
    if (n.type === "hardBreak") return "\n";
    if (n.type === "image") return `[图片${n.alt ? ":" + n.alt : ""}]`;
    return "";
  }).join("");
}

/** 行内节点 → docx 的 Paragraph children（文本/链接/公式/图片） */
async function buildInlines(
  inlines: InlineNode[],
  d: DocxNS,
  converter: ConverterNS | null,
  doc: ExportDoc,
  mathState: { count: number; imageIndices: number[] },
  imageMode: boolean,
  mathImageEnabled: boolean,
  cellColor?: string,
): Promise<InstanceType<DocxNS["TextRun"]>[]> {
  const out: InstanceType<DocxNS["TextRun"]>[] = [];
  for (const n of inlines) {
    if (n.type === "text") {
      if (!n.text) continue;
      const opts: Record<string, unknown> = { text: n.text };
      if (n.marks) {
        const m = n.marks;
        if (m.bold) opts.bold = true;
        if (m.italic) opts.italics = true;
        if (m.underline) opts.underline = {};
        if (m.strike) opts.strike = true;
        if (m.sub) opts.subscript = true;
        if (m.sup) opts.superscript = true;
        if (m.highlight) opts.highlight = "yellow";
        const runColor = m.color || cellColor;
        if (runColor) opts.color = runColor.replace(/^#/, "");
        if (m.fontSize) opts.size = m.fontSize;
      }
      out.push(new d.TextRun(opts as ConstructorParameters<DocxNS["TextRun"]>[0]));
      continue;
    }
    if (n.type === "link") {
      out.push(new d.ExternalHyperlink({
        children: [new d.TextRun({ text: n.text, style: "Hyperlink" } as ConstructorParameters<DocxNS["TextRun"]>[0])],
        link: n.href,
      }) as unknown as InstanceType<DocxNS["TextRun"]>);
      continue;
    }
    if (n.type === "hardBreak") {
      out.push(new d.TextRun({ break: 1 } as ConstructorParameters<DocxNS["TextRun"]>[0]));
      continue;
    }
    if (n.type === "image") {
      const img = doc.images.get(n.src);
      if (img) {
        const maxW = 480;
        const ratio = n.width && n.height ? n.height / n.width : 0.6;
        out.push(new d.ImageRun({
          data: img.data,
          transformation: { width: maxW, height: Math.round(maxW * ratio) },
          altText: { name: n.alt || "图片", description: n.alt || "图片", title: n.alt || "图片" },
        } as unknown as ConstructorParameters<DocxNS["ImageRun"]>[0]) as unknown as InstanceType<DocxNS["TextRun"]>);
      } else {
        out.push(new d.TextRun({ text: `[图片${n.alt ? ":" + n.alt : ""}]` } as ConstructorParameters<DocxNS["TextRun"]>[0]));
      }
      continue;
    }
    if (n.type === "math") {
      mathState.count++;
      // 所有公式统一走开源 OMML（MathJax + mathml2omml），含 align/gather 多行对齐，Word 内可编辑。
      const built = await buildMath(n.latex, converter as ConverterNS);
      if (built.kind === "omml" && built.omml) {
        const imp = d.ImportedXmlComponent.fromXmlString(built.omml);
        out.push(imp as unknown as InstanceType<DocxNS["TextRun"]>);
      } else if (built.kind === "object" && built.mathObject) {
        out.push(built.mathObject as InstanceType<DocxNS["TextRun"]>);
      } else {
        out.push(new d.TextRun({ text: n.latex } as ConstructorParameters<DocxNS["TextRun"]>[0]));
      }
    }
  }
  return out;
}

/** 表格单元格 → docx TableCell */
async function buildTableCell(
  cell: TableCell,
  d: DocxNS,
  converter: ConverterNS | null,
  doc: ExportDoc,
  mathState: { count: number; imageIndices: number[] },
  imageMode: boolean,
  mathImageEnabled: boolean,
  widthDxa: number,
): Promise<InstanceType<DocxNS["TableCell"]>> {
  const children = await buildInlines(cell.inlines, d, converter, doc, mathState, imageMode, mathImageEnabled, cell.fg);
  const cellDxa = cell.width && cell.width > 0 ? Math.round(cell.width * 15) : widthDxa;
  const align = cell.align === "center" ? d.AlignmentType.CENTER : cell.align === "right" ? d.AlignmentType.RIGHT : d.AlignmentType.LEFT;
  const para = new d.Paragraph({
    children: children.length ? children : [new d.TextRun({ text: "" } as ConstructorParameters<DocxNS["TextRun"]>[0])],
    alignment: align,
  });
  const opts: Record<string, unknown> = {
    children: [para],
    width: { size: cellDxa, type: d.WidthType.DXA },
  };
  if (cell.colSpan > 1) opts.columnSpan = cell.colSpan;
  if (cell.rowSpan > 1) opts.rowSpan = cell.rowSpan;
  if (cell.bg) opts.shading = { fill: borderColorHex(cell.bg), type: d.ShadingType.CLEAR, color: "auto" };
  else if (cell.isHeader) opts.shading = { fill: "F2F2F2", type: d.ShadingType.CLEAR, color: "auto" };
  if (cell.borders) {
    const borders: Record<string, unknown> = {};
    for (const side of ["top", "right", "bottom", "left"] as const) {
      const parsed = parseBorder(cell.borders[side]);
      if (!parsed) continue;
      const styleMap = {
        solid: d.BorderStyle.SINGLE,
        dashed: d.BorderStyle.DASHED,
        dotted: d.BorderStyle.DOTTED,
        double: d.BorderStyle.DOUBLE,
        none: d.BorderStyle.NONE,
      } as const;
      borders[side] = {
        style: styleMap[parsed.style],
        size: parsed.style === "none" ? 0 : Math.max(2, Math.round(parsed.width * 6)),
        color: borderColorHex(parsed.color),
      };
    }
    if (Object.keys(borders).length) opts.borders = borders;
  }
  return new d.TableCell(opts as ConstructorParameters<DocxNS["TableCell"]>[0]);
}

export async function buildDocx(doc: ExportDoc, options: ExportOptions = {}): Promise<ExportResult> {
  // 动态 import：docx + 公式转换链只在点击导出 DOCX 时加载
  const [d, converter] = await Promise.all([
    import("docx"),
    doc.hasMath ? import("@micromatrix.org/docx-math-converter").catch(() => null) : Promise.resolve(null),
  ]);
  const mathState = { count: 0, imageIndices: [] as number[] };
  const imageMode = false; // 白名单优先 OMML，仅 align/gather 走图片（由 buildInlines 判断）
  const mathImageEnabled = options.mathImageFallback !== false; // 导出菜单可手动取消图片兜底
  const twips = (px: number | undefined) => (px && px > 0 ? Math.round(px * 15) : undefined);
  const paraSpacing = (block: { type?: string; spacing?: { before?: number; after?: number; line?: number } }) => {
    if (!("spacing" in block) || !block.spacing) return undefined;
    const s = block.spacing;
    if (s.before === undefined && s.after === undefined && s.line === undefined) return undefined;
    return {
      ...(s.before !== undefined ? { before: twips(s.before) } : {}),
      ...(s.after !== undefined ? { after: twips(s.after) } : {}),
      ...(s.line !== undefined ? { line: Math.round(s.line * 240) } : {}),
    };
  };

  const children: (InstanceType<DocxNS["Paragraph"]> | InstanceType<DocxNS["Table"]>)[] = [];

  // 列表 numbering 定义（多个独立列表复用同一 abstractNum，避免编号串号）
  const listBlocks = doc.blocks.filter((b) => b.type === "bulletList" || b.type === "orderedList");
  const numberingConfig = {
    config: listBlocks.map((b, i) => ({
      reference: `list-${i}`,
      levels: [{
        level: 0,
        format: b.type === "orderedList" ? d.LevelFormat.DECIMAL : d.LevelFormat.BULLET,
        text: b.type === "orderedList" ? "%1." : "\u2022",
        alignment: d.AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 720, hanging: 360 } } },
      }],
    })),
  };

  let listIdx = 0;
  const totalBlocks = doc.blocks.length || 1;
  options.onProgress?.(5, "开始生成 Word 文档");
  for (const [blockIdx, block] of doc.blocks.entries()) {
    if (blockIdx % 10 === 0) {
      options.onProgress?.(5 + Math.round((blockIdx / totalBlocks) * 80), `正在写入第 ${blockIdx + 1}/${totalBlocks} 个块`);
    }
    switch (block.type) {
      case "heading": {
        const map: Record<number, (typeof d.HeadingLevel)[keyof typeof d.HeadingLevel]> = {
          1: d.HeadingLevel.HEADING_1, 2: d.HeadingLevel.HEADING_2, 3: d.HeadingLevel.HEADING_3,
          4: d.HeadingLevel.HEADING_4, 5: d.HeadingLevel.HEADING_5, 6: d.HeadingLevel.HEADING_6,
        };
        children.push(new d.Paragraph({
          heading: map[Math.min(6, Math.max(1, block.level))],
          children: await buildInlines(block.inlines, d, converter, doc, mathState, imageMode, mathImageEnabled),
          spacing: paraSpacing(block),
          indent: block.indent ? { left: twips(block.indent) } : undefined,
        }));
        break;
      }
      case "paragraph":
      case "blockquote": {
        const align = block.type === "paragraph" && block.align
          ? block.align === "center" ? d.AlignmentType.CENTER : block.align === "right" ? d.AlignmentType.RIGHT : block.align === "justify" ? d.AlignmentType.JUSTIFIED : d.AlignmentType.LEFT
          : undefined;
        children.push(new d.Paragraph({
          children: await buildInlines(block.inlines, d, converter, doc, mathState, imageMode, mathImageEnabled),
          alignment: align,
          spacing: paraSpacing(block),
          indent: block.type === "blockquote" ? { left: 480 } : block.indent ? { left: twips(block.indent) } : undefined,
        }));
        break;
      }
      case "bulletList":
      case "orderedList": {
        const ref = `list-${listIdx++}`;
        for (const item of block.items) {
          children.push(new d.Paragraph({
            numbering: { reference: ref, level: Math.min(8, block.level) },
            children: await buildInlines(item, d, converter, doc, mathState, imageMode, mathImageEnabled),
          }));
        }
        break;
      }
      case "table": {
        const cols = Math.max(1, ...block.rows.map((r) => r.length));
        const widthDxa = Math.floor(9000 / cols);
        const rows: InstanceType<DocxNS["TableRow"]>[] = [];
        for (const [ri, row] of block.rows.entries()) {
          const h = block.rowHeights?.[ri];
          rows.push(new d.TableRow({
            children: await Promise.all(row.map((cell) => buildTableCell(cell, d, converter, doc, mathState, imageMode, mathImageEnabled, widthDxa))),
            tableHeader: row[0]?.isHeader ? true : undefined,
            height: h && h > 0 ? { value: Math.round(h * 15), rule: d.HeightRule.ATLEAST } : undefined,
          }));
        }
        children.push(new d.Table({
          rows,
          width: { size: 100, type: d.WidthType.PERCENTAGE },
        }));
        break;
      }
      case "codeBlock": {
        block.text.split(/\r?\n/).forEach((line) => {
          children.push(new d.Paragraph({
            children: [new d.TextRun({ text: line || " ", size: 20 } as ConstructorParameters<DocxNS["TextRun"]>[0])],
            shading: { fill: "F5F5F5", type: d.ShadingType.CLEAR, color: "auto" },
          }));
        });
        break;
      }
      case "horizontalRule": {
        children.push(new d.Paragraph({
          border: { bottom: { style: d.BorderStyle.SINGLE, size: 6, color: "D0D7DE", space: 1 } },
        }));
        break;
      }
      case "image": {
        const img = doc.images.get(block.src);
        if (img) {
          const ratio = block.width && block.height ? block.height / block.width : 0.6;
          children.push(new d.Paragraph({
            children: [new d.ImageRun({
              data: img.data,
              transformation: { width: 480, height: Math.round(480 * ratio) },
              altText: { name: block.alt || "图片", description: block.alt || "图片", title: block.alt || "图片" },
            } as unknown as ConstructorParameters<DocxNS["ImageRun"]>[0]) as unknown as InstanceType<DocxNS["TextRun"]>],
          }));
        }
        break;
      }
    }
  }

  options.onProgress?.(90, "正在打包 Word 文件");

  // 文末公式图片说明（v4 用户规则③）
  if (mathState.imageIndices.length) {
    children.push(new d.Paragraph({
      children: [new d.TextRun({
        text: `本文件有 ${mathState.imageIndices.length} 个公式以图片嵌入（序号：${mathState.imageIndices.join("、")}），可一眼看出是图片，可手动取消替换，未写死描边。`,
        size: 18, color: "808080",
      } as ConstructorParameters<DocxNS["TextRun"]>[0])],
    }));
  }

  const document = new d.Document({
    creator: "InfoCard",
    title: doc.title,
    numbering: listBlocks.length ? numberingConfig : undefined,
    sections: [{
      properties: {
        page: {
          margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 },
          size: { width: 11906, height: 16838 }, // A4
        },
      },
      children,
    }],
  });

  const blob = await d.Packer.toBlob(document);
  return {
    data: new Uint8Array(await blob.arrayBuffer()),
    ext: "docx",
    filterName: "Word 文档",
  };
}
