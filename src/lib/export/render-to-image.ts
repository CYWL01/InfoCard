/**
 * 离屏渲染 ExportDoc → 可截图 DOM（供 PNG / PDF 共用）。
 * 公式用 KaTeX 同步渲染成 HTML；html-to-image 的 fontEmbedCSS 负责内联 web 字体，
 * 若 asset:// 下字体失败，至少保留布局不出现"口"缺字符号。
 */
import type { ExportDoc, InlineNode } from "./types";

let katexModule: typeof import("katex") | null = null;
async function ensureKatex() {
  if (!katexModule) katexModule = await import("katex");
  return katexModule;
}

const inlineEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function inlineImg(src: string, doc: ExportDoc): string {
  if (src.startsWith("data:")) return src;
  const img = doc.images.get(src);
  if (!img) return src;
  const mime = img.ext === "png" ? "image/png" : img.ext === "gif" ? "image/gif" : img.ext === "webp" ? "image/webp" : "image/jpeg";
  let bin = "";
  for (let i = 0; i < img.data.length; i += 0x8000) bin += String.fromCharCode(...img.data.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(bin)}`;
}

/** 生成离屏渲染容器（挂到 body，移出视口，白底保证截图不透明） */
export async function buildRenderHost(doc: ExportDoc, options: { forPdf?: boolean } = {}): Promise<HTMLElement> {
  const katex = await ensureKatex();
  const host = document.createElement("div");
  host.className = "export-render-host";
  Object.assign(host.style, {
    position: "fixed",
    left: "0",
    top: "0",
    width: options.forPdf ? "794px" : "max-content",
    minWidth: options.forPdf ? "794px" : "600px",
    padding: options.forPdf ? "48px 56px" : "32px",
    background: "#ffffff",
    color: "#1f2328",
    fontFamily: "-apple-system, 'Segoe UI', 'Microsoft YaHei', sans-serif",
    fontSize: "15px",
    lineHeight: "1.75",
    boxSizing: "border-box",
    zIndex: "-1",
    pointerEvents: "none",
  });

  const renderInline = (n: InlineNode): string => {
    switch (n.type) {
      case "text": {
        let t = inlineEsc(n.text);
        const m = n.marks;
        if (m) {
          if (m.bold) t = `<strong>${t}</strong>`;
          if (m.italic) t = `<em>${t}</em>`;
          if (m.underline) t = `<u>${t}</u>`;
          if (m.strike) t = `<s>${t}</s>`;
          if (m.code) t = `<code style="background:#f5f5f5;padding:1px 5px;border-radius:3px">${t}</code>`;
          if (m.sub) t = `<sub>${t}</sub>`;
          if (m.sup) t = `<sup>${t}</sup>`;
          if (m.color) t = `<span style="color:${m.color}">${t}</span>`;
        }
        return t;
      }
      case "link": return `<a style="color:#0969da">${inlineEsc(n.text)}</a>`;
      case "hardBreak": return "<br>";
      case "image": return `<img src="${inlineImg(n.src, doc)}" alt="${inlineEsc(n.alt)}" style="max-width:100%">`;
      case "math": {
        try {
          return katex.renderToString(n.latex, { displayMode: n.display, throwOnError: false, output: "htmlAndMathml" });
        } catch {
          return inlineEsc(n.latex);
        }
      }
    }
  };
  const inlines = (nodes: InlineNode[]) => nodes.map(renderInline).join("");

  const body: string[] = [];
  for (const b of doc.blocks) {
    switch (b.type) {
      case "paragraph": body.push(`<p style="text-align:${b.align ?? "left"};${b.indent ? `padding-left:${b.indent}px;` : ""}${b.spacing?.line ? `line-height:${b.spacing.line}px;` : ""}">${inlines(b.inlines)}</p>`); break;
      case "heading": {
        const sz = b.level === 1 ? "2em" : b.level === 2 ? "1.5em" : "1.2em";
        const tag = `h${Math.min(6, Math.max(1, b.level))}`;
        body.push(`<${tag} style="font-size:${sz};margin:.8em 0 .4em">${inlines(b.inlines)}</${tag}>`);
        break;
      }
      case "bulletList": body.push(`<ul>${b.items.map((i) => `<li>${inlines(i)}</li>`).join("")}</ul>`); break;
      case "orderedList": body.push(`<ol start="${b.start}">${b.items.map((i) => `<li>${inlines(i)}</li>`).join("")}</ol>`); break;
      case "table": {
        const cols = Math.max(1, ...b.rows.map((r) => r.length));
        const colgroup = b.colWidths?.some((w) => w > 0)
          ? `<colgroup>${Array.from({ length: cols }, (_, i) => `<col style="width:${b.colWidths?.[i] || 100}px">`).join("")}</colgroup>`
          : "";
        const rows = b.rows.map((r, ri) => {
          const rh = b.rowHeights?.[ri];
          return `<tr${rh && rh > 0 ? ` style="height:${rh}px"` : ""}>${r.map((c) => {
            const align = c.align ?? "center";
            const head = ri === 0 || c.isHeader;
            const bg = head ? "#f2f2f2" : ri % 2 === 0 ? "#fafafa" : "#ffffff";
            const tag = head ? "th" : "td";
            const width = c.width && c.width > 0 ? `width:${c.width}px;` : "";
            return `<${tag} colspan="${c.colSpan}" rowspan="${c.rowSpan}" style="${width}border:1px solid #d0d7de;padding:6px 10px;text-align:${align};vertical-align:middle;background:${bg}">${inlines(c.inlines)}</${tag}>`;
          }).join("")}</tr>`;
        }).join("");
        body.push(`<table style="border-collapse:collapse;width:100%;margin:1em 0">${colgroup}${rows}</table>`);
        break;
      }
      case "codeBlock": body.push(`<pre style="background:#f5f5f5;padding:12px 16px;border-radius:6px;white-space:pre-wrap;font-family:inherit">${inlineEsc(b.text)}</pre>`); break;
      case "blockquote": body.push(`<blockquote style="border-left:4px solid #d0d7de;padding-left:1em;color:#57606a">${inlines(b.inlines)}</blockquote>`); break;
      case "horizontalRule": body.push("<hr>"); break;
      case "image": body.push(`<img src="${inlineImg(b.src, doc)}" alt="${inlineEsc(b.alt)}" style="max-width:100%;display:block;margin:1em auto">`); break;
    }
  }
  host.innerHTML = body.join("\n");
  document.body.appendChild(host);
  return host;
}

/** html-to-image 克隆时覆盖离屏定位，避免 WebView2 抓到空白 */
export const captureStyle = {
  position: "static",
  left: "auto",
  top: "auto",
  zIndex: "auto",
  transform: "none",
  pointerEvents: "auto",
} as const;

/** 截图前等待字体与图片就绪 */
export async function prepareRenderHost(host: HTMLElement): Promise<void> {
  try { await document.fonts?.ready; } catch { /* 字体不可用不阻断 */ }
  await Promise.all(
    Array.from(host.querySelectorAll("img")).map(async (img) => {
      if (img.complete) return;
      try {
        await img.decode();
      } catch {
        await new Promise<void>((resolve) => {
          img.onload = () => resolve();
          img.onerror = () => resolve();
          window.setTimeout(resolve, 1500);
        });
      }
    }),
  );
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

/** 采样检测 canvas 是否为全白（或全透明） */
export function isCanvasBlank(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext("2d");
  if (!ctx) return true;
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const step = Math.max(1, Math.floor(canvas.width / 400)) * 4;
  for (let y = 0; y < canvas.height; y += Math.max(1, Math.floor(canvas.height / 400))) {
    for (let x = 0; x < canvas.width * 4; x += step) {
      const i = y * canvas.width * 4 + x;
      if (data[i + 3] > 8 && (data[i] < 248 || data[i + 1] < 248 || data[i + 2] < 248)) return false;
    }
  }
  return true;
}

/** 移除离屏渲染容器 */
export function removeRenderHost(host: HTMLElement): void {
  host.remove();
}
