/**
 * HTML 导出（v4 第 10 节）：单文件、内联 CSS + KaTeX 字体、图片 base64、公式 KaTeX 渲染。
 * 换机器不变形。
 */
import katex from "katex";
import { KATEX_CSS } from "./katex-inline-css";
import type { ExportDoc, ExportOptions, ExportResult } from "./types";

const CSS = `
:root { color-scheme: light; }
body { font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; font-size: 15px; line-height: 1.75; color: #1f2328; max-width: 860px; margin: 40px auto; padding: 0 24px; }
h1,h2,h3,h4,h5,h6 { line-height: 1.3; margin: 1.2em 0 .6em; font-weight: 600; }
p { margin: .6em 0; }
table { border-collapse: collapse; width: 100%; margin: 1em 0; }
th,td { border: 1px solid #d0d7de; padding: 6px 10px; vertical-align: middle; text-align: center; }
th { background: #f2f2f2; font-weight: 600; }
tbody tr:nth-child(even) td { background: #fafafa; }
pre { background: #f5f5f5; padding: 12px 16px; border-radius: 6px; overflow-x: auto; }
code { background: #f5f5f5; padding: 1px 5px; border-radius: 3px; }
blockquote { border-left: 4px solid #d0d7de; margin: 1em 0; padding: .2em 1em; color: #57606a; }
img { max-width: 100%; height: auto; }
hr { border: 0; border-top: 1px solid #d0d7de; margin: 1.5em 0; }
a { color: #0969da; text-decoration: none; }
.note { font-size: 9pt; color: #808080; }
/* KaTeX 公式：宽度贴合内容，不撑满整行；独立公式居中 */
.katex { font-size: 1.05em; }
.katex-display { margin: .8em 0; overflow-x: auto; overflow-y: hidden; text-align: center; }
.katex-display > .katex { display: inline-block; text-align: left; }
`;

/** 图片 src（dataURL 或相对 key）→ dataURL（内联） */
function inlineImageSrc(src: string, doc: ExportDoc): string {
  if (src.startsWith("data:")) return src;
  const img = doc.images.get(src);
  if (img) {
    const mime = img.ext === "png" ? "image/png" : img.ext === "gif" ? "image/gif" : img.ext === "webp" ? "image/webp" : "image/jpeg";
    let bin = "";
    const bytes = img.data;
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return `data:${mime};base64,${btoa(bin)}`;
  }
  return src;
}

/**
 * HTML 公式：KaTeX 自包含渲染（与编辑器预览一致）。
 * 不用 MathML：原生 <math display="block"> 会被浏览器拉满整行、把 mfrac 分数线撑开、
 * 令 x = 与分式脱节。KaTeX 输的是紧凑 HTML + 内联字体，任何浏览器表现一致。
 */
function mathToHtml(n: { latex: string; display: boolean; node?: HTMLElement | null }): string {
  try {
    return katex.renderToString(n.latex, {
      displayMode: n.display,
      throwOnError: false,
      output: "html",
      strict: false,
      trust: false,
    });
  } catch {
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return n.display ? `$$${esc(n.latex)}$$` : `$${esc(n.latex)}$`;
  }
}

function inlinesToHtml(nodes: import("./types").InlineNode[], doc: ExportDoc): string {
  return nodes.map((n) => renderInline(n, doc)).join("");
}

function renderInline(n: import("./types").InlineNode, doc: ExportDoc): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  switch (n.type) {
    case "text": {
      let t = esc(n.text);
      const m = n.marks;
      if (m) {
        if (m.bold) t = `<strong>${t}</strong>`;
        if (m.italic) t = `<em>${t}</em>`;
        if (m.underline) t = `<u>${t}</u>`;
        if (m.strike) t = `<s>${t}</s>`;
        if (m.code) t = `<code>${t}</code>`;
        if (m.sub) t = `<sub>${t}</sub>`;
        if (m.sup) t = `<sup>${t}</sup>`;
        if (m.highlight) t = `<mark>${t}</mark>`;
        if (m.color) t = `<span style="color:${m.color}">${t}</span>`;
      }
      return t;
    }
    case "link":
      return `<a href="${esc(n.href)}" target="_blank" rel="noreferrer">${esc(n.text)}</a>`;
    case "hardBreak":
      return "<br>";
    case "image":
      return `<img src="${esc(inlineImageSrc(n.src, doc))}" alt="${esc(n.alt)}">`;
    case "math":
      return mathToHtml(n);
  }
}

function blockStyle(b: { align?: string; indent?: number; spacing?: { before?: number; after?: number; line?: number } }): string {
  const css: string[] = [];
  if (b.align) css.push(`text-align:${b.align}`);
  if (b.indent) css.push(`padding-left:${b.indent}px`);
  if (b.spacing?.before !== undefined) css.push(`margin-top:${b.spacing.before}px`);
  if (b.spacing?.after !== undefined) css.push(`margin-bottom:${b.spacing.after}px`);
  if (b.spacing?.line !== undefined) css.push(`line-height:${b.spacing.line}px`);
  return css.length ? ` style="${css.join(";")}"` : "";
}

export function buildHtml(doc: ExportDoc, options: ExportOptions = {}): ExportResult {
  const parts: string[] = [];

  for (const b of doc.blocks) {
    switch (b.type) {
      case "paragraph":
        parts.push(`<p${blockStyle(b)}>${inlinesToHtml(b.inlines, doc)}</p>`);
        break;
      case "heading":
        parts.push(`<h${Math.min(6, Math.max(1, b.level))}${blockStyle(b)}>${inlinesToHtml(b.inlines, doc)}</h${Math.min(6, Math.max(1, b.level))}>`);
        break;
      case "bulletList":
        parts.push(`<ul>${b.items.map((it) => `<li>${inlinesToHtml(it, doc)}</li>`).join("")}</ul>`);
        break;
      case "orderedList":
        parts.push(`<ol start="${b.start}">${b.items.map((it) => `<li>${inlinesToHtml(it, doc)}</li>`).join("")}</ol>`);
        break;
      case "table": {
        const cols = Math.max(1, ...b.rows.map((r) => r.length));
        const colgroup = b.colWidths?.some((w) => w > 0)
          ? `<colgroup>${Array.from({ length: cols }, (_, i) => `<col style="width:${b.colWidths?.[i] || 100}px">`).join("")}</colgroup>`
          : "";
        const rows = b.rows.map((row, ri) => {
          const cells = row.map((c) => {
            const span = `${c.colSpan > 1 ? ` colspan="${c.colSpan}"` : ""}${c.rowSpan > 1 ? ` rowspan="${c.rowSpan}"` : ""}`;
            const tag = ri === 0 || c.isHeader ? "th" : "td";
            const styles = [`text-align:${c.align ?? "center"}`];
            if (c.width && c.width > 0) styles.push(`width:${c.width}px`);
            if (c.bg) styles.push(`background-color:${c.bg}`);
            if (c.fg) styles.push(`color:${c.fg}`);
            for (const side of ["top", "right", "bottom", "left"] as const) {
              const bd = c.borders?.[side];
              if (bd) styles.push(`border-${side}:${bd}`);
            }
            return `<${tag}${span} style="${styles.join(";")}">${inlinesToHtml(c.inlines, doc)}</${tag}>`;
          }).join("");
          const rh = b.rowHeights?.[ri];
          return `<tr${rh && rh > 0 ? ` style="height:${rh}px"` : ""}>${cells}</tr>`;
        }).join("");
        parts.push(`<table>${colgroup}${rows}</table>`);
        break;
      }
      case "codeBlock":
        parts.push(`<pre><code>${b.text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</code></pre>`);
        break;
      case "blockquote":
        parts.push(`<blockquote>${inlinesToHtml(b.inlines, doc)}</blockquote>`);
        break;
      case "horizontalRule":
        parts.push("<hr>");
        break;
      case "image":
        parts.push(`<img src="${inlineImageSrc(b.src, doc)}" alt="${b.alt.replace(/"/g, "&quot;")}">`);
        break;
    }
  }

  // KaTeX CSS + 字体（woff2 base64）全内联，单文件换机器不变形
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${doc.title.replace(/</g, "&lt;")}</title><style>${CSS}\n${KATEX_CSS}</style></head><body>${parts.join("\n")}</body></html>`;
  return {
    data: new Blob([html], { type: "text/html;charset=utf-8" }),
    ext: "html",
    filterName: "网页文件",
  };
}
