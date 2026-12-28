/**
 * HTML DOM → ExportDoc（v4 第 3 节：真源锁 layout 视图的 TipTap 文档树）。
 *
 * 直接从 DOM 解析结构，不经 Markdown 中转，避免居中/合并/公式/代码块丢失。
 * 清洗规则：合并连续空段、删 \u00a0 与纯空白 span、剔除 UI 节点、表格补矩形。
 */
import type {
  Block,
  ExportDoc,
  ExportWarning,
  InlineMarks,
  InlineNode,
  TableCell,
  TextAlign,
} from "./types";

/** 从元素计算文本对齐（TipTap TextAlign 扩展写成 style="text-align: x"） */
function alignOf(el: HTMLElement): TextAlign | undefined {
  const inline = (el.style.textAlign || "").toLowerCase();
  const attr = (el.getAttribute("data-align") || "").toLowerCase();
  const cls = /align-(left|center|right|justify)/.exec(el.className || "")?.[1];
  const computed = typeof window !== "undefined" ? getComputedStyle(el).textAlign : "";
  const a = inline || attr || cls || computed;
  return a === "left" || a === "center" || a === "right" || a === "justify" ? a : undefined;
}

/** 清洗文本：去 \u00a0 与零宽字符，连续空白折叠为单个空格（但保留单元格内 \n） */
function cleanText(s: string): string {
  return s
    .replace(/[\u00a0\u200b\u200c\u200d\ufeff]/g, " ")
    .replace(/[ \t]+/g, " ");
}

/** 收集元素上的行内样式（含 TipTap mark 标签与 style） */
function marksOf(el: HTMLElement, base: InlineMarks = {}): InlineMarks {
  const m: InlineMarks = { ...base };
  const tag = el.tagName.toLowerCase();
  if (tag === "strong" || tag === "b") m.bold = true;
  if (tag === "em" || tag === "i") m.italic = true;
  if (tag === "u") m.underline = true;
  if (tag === "s" || tag === "del" || tag === "strike") m.strike = true;
  if (tag === "code") m.code = true;
  if (tag === "sub") m.sub = true;
  if (tag === "sup") m.sup = true;
  if (tag === "mark") m.highlight = "#fff3a0";
  const style = el.style;
  if (style.fontWeight === "bold" || Number(style.fontWeight) >= 600) m.bold = true;
  if (style.fontStyle === "italic") m.italic = true;
  if (style.textDecoration.includes("underline")) m.underline = true;
  if (style.textDecoration.includes("line-through")) m.strike = true;
  if (style.backgroundColor) m.highlight = style.backgroundColor;
  if (style.color) m.color = style.color;
  if (style.fontSize) {
    const pt = parseFloat(style.fontSize);
    if (pt > 0) m.fontSize = Math.round(pt * 2); // 转半磅
  }
  return m;
}

/** 段落间距 / 缩进：从 inline style 读取，供 DOCX 等结构化导出保留 */
function spacingOf(el: HTMLElement): { before?: number; after?: number; line?: number } | undefined {
  const s = el.style;
  const num = (v: string) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const before = s.marginTop ? num(s.marginTop) : undefined;
  const after = s.marginBottom ? num(s.marginBottom) : undefined;
  const line = s.lineHeight && !/^\d+(\.\d+)?$/.test(s.lineHeight) ? num(s.lineHeight) : undefined;
  return before !== undefined || after !== undefined || line !== undefined ? { before, after, line } : undefined;
}

function indentOf(el: HTMLElement): number | undefined {
  const raw = el.style.paddingLeft || el.style.marginLeft;
  if (!raw) return undefined;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : undefined;
}

/** 是否 UI 节点（行号、占位、按钮、选中高亮）——剔除 */
function isUiNode(el: HTMLElement): boolean {
  const cls = (el.className || "").toString();
  return /\b(line-num|ln-num|placeholder|is-empty|ProseMirror-selectednode|ee-toolbar|ee-btn)\b/.test(cls);
}

/** 识别公式节点：KaTeX（.katex）/ 自定义 inlineMath/blockMath 元素，取 data-latex 或文本 */
function mathOf(el: HTMLElement): { latex: string; display: boolean } | null {
  const cls = (el.className || "").toString();
  const raw = el.getAttribute("data-latex") || el.getAttribute("data-latex-input") || "";
  const dataType = el.getAttribute("data-type") || "";
  const isKatex = /\bkatex\b/.test(cls);
  const isInline = dataType === "inline-math" || /\binline-math\b/.test(cls) || el.tagName.toLowerCase() === "inline-math";
  const isBlock = dataType === "block-math" || /\bblock-math\b/.test(cls) || el.tagName.toLowerCase() === "block-math" || /\bkatex-display\b/.test(cls);
  if (!isKatex && !isInline && !isBlock) return null;
  // KaTeX 把源码放在 annotation[encoding="application/x-tex"]
  let latex = raw;
  if (!latex) {
    const ann = el.querySelector('annotation[encoding="application/x-tex"]');
    latex = ann?.textContent ?? "";
  }
  if (!latex) latex = el.getAttribute("aria-label") ?? "";
  return latex ? { latex, display: isBlock || isKatex && /\bkatex-display\b/.test(cls) } : null;
}

/** 递归解析行内节点 */
function parseInlines(
  node: Node,
  marks: InlineMarks,
  ctx: ParseContext,
): InlineNode[] {
  const out: InlineNode[] = [];
  node.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) {
      const t = cleanText(child.textContent ?? "");
      if (t) out.push({ type: "text", text: t, marks: Object.keys(marks).length ? { ...marks } : undefined });
      return;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) return;
    const el = child as HTMLElement;
    if (isUiNode(el)) return;
    const math = mathOf(el);
    if (math) {
      ctx.hasMath = true;
      const idx = ++ctx.mathIndex;
      out.push({ type: "math", latex: math.latex, display: math.display, node: el });
      // 所有公式（含 align/gather 多行对齐）均走开源 OMML，Word 内可编辑，无图片兜底。
      return;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === "br") {
      out.push({ type: "hardBreak" });
      return;
    }
    if (tag === "img") {
      const src = el.getAttribute("src") ?? "";
      const alt = el.getAttribute("alt") ?? "";
      const img = el as HTMLImageElement;
      if (src) out.push({ type: "image", src, alt, width: img.width || undefined, height: img.height || undefined });
      return;
    }
    if (tag === "a") {
      const href = el.getAttribute("href") ?? "";
      const text = cleanText(el.textContent ?? "");
      if (text) out.push({ type: "link", text, href, marks: Object.keys(marks).length ? { ...marks } : undefined });
      return;
    }
    const nextMarks = marksOf(el, marks);
    out.push(...parseInlines(el, nextMarks, ctx));
  });
  return out;
}

interface ParseContext {
  hasMath: boolean;
  mathIndex: number;
  warnings: ExportWarning[];
  images: ExportDoc["images"];
  title: string;
}

/** 解析表格：补成矩形、记录 rowspan/colspan、剔除被合并覆盖的占位格 */
function parseTable(table: HTMLTableElement, ctx: ParseContext): Block {
  const trs = Array.from(table.querySelectorAll("tr"));
  const grid: TableCell[][] = [];
  const occupied: boolean[][] = [];
  const rowHeights: number[] = [];
  const colWidths = new Map<number, number>();
  trs.forEach((tr, r) => {
    const rowH = parseFloat(tr.getAttribute("data-row-height") || tr.style.height || "") || 0;
    rowHeights[r] = Number.isFinite(rowH) ? rowH : 0;
    const row: TableCell[] = [];
    const cells = Array.from(tr.children).filter((c) => /^(td|th)$/i.test(c.tagName));
    let c = 0;
    for (const cell of cells) {
      while (occupied[r]?.[c]) c++;
      const td = cell as HTMLTableCellElement;
      const colSpan = Math.max(1, td.colSpan || 1);
      const rowSpan = Math.max(1, td.rowSpan || 1);
      const isHeader = td.tagName.toLowerCase() === "th";
      const align = alignOf(td);
      const rawWidth = (td.getAttribute("colwidth") || td.style.width || "").split(",")[0];
      const width = parseFloat(rawWidth) || undefined;
      const bg = td.getAttribute("data-bg") || undefined;
      const fg = td.getAttribute("data-fg") || undefined;
      const borders: NonNullable<TableCell["borders"]> = {};
      for (const side of ["top", "right", "bottom", "left"] as const) {
        const v = td.getAttribute(`data-bd-${side}`);
        if (v) borders[side] = v;
      }
      // data-fg 作为单元格文字的默认颜色传给行内解析；行内 span 的 color 可覆盖它
      const inlines = parseInlines(td, fg ? { color: fg } : {}, ctx);
      if (width && !colWidths.has(c)) colWidths.set(c, width);
      for (let dr = 0; dr < rowSpan; dr++) {
        for (let dc = 0; dc < colSpan; dc++) {
          if (!occupied[r + dr]) occupied[r + dr] = [];
          occupied[r + dr][c + dc] = true;
        }
      }
      row.push({
        inlines, colSpan, rowSpan, align, isHeader, width,
        bg: bg || undefined,
        fg: fg || undefined,
        borders: Object.keys(borders).length ? borders : undefined,
      });
      c += colSpan;
    }
    grid.push(row);
  });
  // 补齐列数（矩形化）
  const maxCols = Math.max(0, ...grid.map((r) => r.length));
  for (const row of grid) {
    while (row.length < maxCols) {
      row.push({ inlines: [{ type: "text", text: "" }], colSpan: 1, rowSpan: 1, isHeader: false });
    }
  }
  return {
    type: "table",
    rows: grid,
    rowHeights: rowHeights.some((h) => h > 0) ? rowHeights : undefined,
    colWidths: colWidths.size ? Array.from({ length: maxCols }, (_, i) => colWidths.get(i) ?? 0) : undefined,
  };
}

/** 解析顶层块级节点 */
function parseBlocks(root: HTMLElement, ctx: ParseContext): Block[] {
  const blocks: Block[] = [];
  const push = (b: Block | null) => {
    if (!b) return;
    // 连续空段合并：与上一段都是空文本段则跳过
    if (b.type === "paragraph" && b.inlines.length === 0) {
      const last = blocks[blocks.length - 1];
      if (last && last.type === "paragraph" && last.inlines.length === 0) return;
    }
    blocks.push(b);
  };

  Array.from(root.children).forEach((child) => {
    if (child.nodeType !== Node.ELEMENT_NODE) return;
    const el = child as HTMLElement;
    if (isUiNode(el)) return;
    const tag = el.tagName.toLowerCase();

    // 顶层公式节点：TipTap getHTML() 输出 <div data-type="block-math" data-latex="..."></div>，
    // 没有子节点。必须在进入 p/div 递归前识别元素自身，否则整段公式会被丢弃。
    const selfMath = mathOf(el);
    if (selfMath) {
      ctx.hasMath = true;
      ctx.mathIndex++;
      push({
        type: "paragraph",
        inlines: [{ type: "math", latex: selfMath.latex, display: selfMath.display, node: el }],
        align: alignOf(el),
      });
      return;
    }

    if (/^h[1-6]$/.test(tag)) {
      push({ type: "heading", level: Number(tag.slice(1)), inlines: parseInlines(el, {}, ctx), align: alignOf(el), spacing: spacingOf(el), indent: indentOf(el) });
      return;
    }
    if (tag === "p" || tag === "div") {
      // div 里若只有块级内容则不作为段落
      const hasBlockChild = Array.from(el.children).some((c) =>
        /^(p|div|ul|ol|table|pre|blockquote|h[1-6])$/i.test((c as HTMLElement).tagName),
      );
      if (hasBlockChild && tag === "div") {
        blocks.push(...parseBlocks(el, ctx));
        return;
      }
      // 独立公式块
      const onlyChild = el.children.length === 1 ? (el.children[0] as HTMLElement) : null;
      const math = onlyChild ? mathOf(onlyChild) : null;
      if (math && el.children.length === 1 && cleanText(el.textContent ?? "").length === 0) {
        ctx.hasMath = true;
        const idx = ++ctx.mathIndex;
        push({
          type: "paragraph",
          inlines: [{ type: "math", latex: math.latex, display: true, node: onlyChild }],
          align: alignOf(el),
        });
        return;
      }
      push({ type: "paragraph", inlines: parseInlines(el, {}, ctx), align: alignOf(el), spacing: spacingOf(el), indent: indentOf(el) });
      return;
    }
    if (tag === "ul" || tag === "ol") {
      const ordered = tag === "ol";
      const level = Number(el.getAttribute("data-level") || 0);
      const items = Array.from(el.querySelectorAll(":scope > li")).map((li) => parseInlines(li, {}, ctx));
      push(ordered
        ? { type: "orderedList", items, level, start: Number((el as HTMLOListElement).start || 1) }
        : { type: "bulletList", items, level });
      return;
    }
    if (tag === "table") {
      push(parseTable(el as HTMLTableElement, ctx));
      return;
    }
    if (tag === "pre" || tag === "code") {
      const codeEl = el.querySelector("code") ?? el;
      push({ type: "codeBlock", text: codeEl.textContent ?? "", language: codeEl.className.match(/language-([\w+-]+)/)?.[1] });
      return;
    }
    if (tag === "blockquote") {
      push({ type: "blockquote", inlines: parseInlines(el, {}, ctx) });
      return;
    }
    if (tag === "hr") {
      push({ type: "horizontalRule" });
      return;
    }
    if (tag === "img") {
      const src = el.getAttribute("src") ?? "";
      const img = el as HTMLImageElement;
      if (src) push({ type: "image", src, alt: img.getAttribute("alt") ?? "", width: img.width || undefined, height: img.height || undefined });
      return;
    }
    // 兜底：当作段落
    const inlines = parseInlines(el, {}, ctx);
    if (inlines.length) push({ type: "paragraph", inlines, align: alignOf(el) });
  });

  // 删文档尾部空段落
  while (blocks.length && blocks[blocks.length - 1].type === "paragraph" && (blocks[blocks.length - 1] as { inlines: InlineNode[] }).inlines.length === 0) {
    blocks.pop();
  }
  return blocks;
}

/**
 * 从 HTML 字符串解析成 ExportDoc。
 * @param html TipTap getHTML() 或 source→layout 同步后的 HTML
 * @param title 条目标题
 */
export function htmlToExportDoc(html: string, title: string): ExportDoc {
  // 挂到真实 DOM 再解析：让 getComputedStyle 能拿到编辑器 CSS 里的居中/表头样式
  const outer = document.createElement("div");
  outer.className = "rich-editor-host";
  Object.assign(outer.style, {
    position: "fixed", left: "0", top: "0", zIndex: "-1",
    visibility: "hidden", pointerEvents: "none",
  });
  const root = document.createElement("div");
  root.className = "ProseMirror";
  root.innerHTML = html;
  outer.appendChild(root);
  document.body.appendChild(outer);
  try {
    const ctx: ParseContext = { hasMath: false, mathIndex: 0, warnings: [], images: new Map(), title };
    const blocks = parseBlocks(root, ctx);
    return {
      title,
      blocks,
      warnings: ctx.warnings,
      hasMath: ctx.hasMath,
      hasTable: blocks.some((b) => b.type === "table"),
      images: ctx.images,
    };
  } finally {
    outer.remove();
  }
}

/** 把代码块/纯文本包装成 ExportDoc（code 模式专用） */
export function codeToExportDoc(code: string, title: string): ExportDoc {
  return {
    title,
    blocks: [{ type: "codeBlock", text: code }],
    warnings: [],
    hasMath: false,
    hasTable: false,
    images: new Map(),
  };
}
