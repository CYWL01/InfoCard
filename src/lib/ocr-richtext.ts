/**
 * OCR 结果富文本模型（轻量自研，无第三方依赖）。
 *
 * 设计：
 * - 中间格式一律是 Markdown（后端 VLM 输出 + 源码视图编辑都用它）；
 * - 排版视图把 Markdown 解析成 Block[] 再渲染成真实的 h/p/ul/ol/table，可直接编辑；
 * - 编辑后从 DOM 反向序列化回 Markdown，导出链路（ocr-export.ts）无需改动；
 * - 纯文本视图去掉所有标记，表格用制表符分隔。
 */

export type OcrBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "table"; rows: string[][] };

/* ---------------- 内联标记 ---------------- */

// 用占位符保护 <u>...</u>，避免被 HTML 转义破坏
const U_OPEN = "\u0001";
const U_CLOSE = "\u0002";

// 链接用局部占位符保护，避免 escapeHtml 破坏 href
const LINK_OPEN = "\u0003";
const LINK_CLOSE = "\u0004";

// 公式用占位符保护 $...$ / $$...$$，避免被 escapeHtml 破坏；
// 往返时统一以 <span data-latex="..." class="inline-math|block-math"> 承载。
const MATH_OPEN = "\u0005";
const MATH_CLOSE = "\u0006";
// 图片占位保护：![alt](相对key) → <img src=alt>，避免 escapeHtml 破坏 src
const IMG_OPEN = "\u0007";
const IMG_CLOSE = "\u0008";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** OCR 公式可疑检测：转义花括号、花括号不平衡、错误的 \[ / \( 定界符。 */
export function hasSuspiciousMath(md: string): boolean {
  const text = md.replace(/\r\n?/g, "\n");
  if (/\\[\[\]]/.test(text) || /\\\(|\\\)/.test(text)) return true;
  return text.split("\n").some((line) => {
    const isMath = /\\frac|\\sqrt|\\sum|\$\$|\$/.test(line) && !line.trimStart().startsWith("公式源码");
    if (line.includes("\\{") || line.includes("\\}")) return isMath;
    let depth = 0;
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth < 0) return true;
      }
    }
    return isMath && depth !== 0;
  });
}

/** 兼容旧 OCR 结果：把 \[...\] / \(...\) 规范成 $$...$$ / $...$，并合并三行公式块。 */
function normalizeMathDelimiters(md: string): string {
  const flat = md
    .replace(/\\\[/g, "$$")
    .replace(/\\\]/g, "$$")
    .replace(/\\\(/g, "$")
    .replace(/\\\)/g, "$");
  const lines = flat.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].trim() === "$$") {
      const buf: string[] = [];
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== "$$") {
        buf.push(lines[j].trim());
        j++;
      }
      if (j < lines.length) {
        out.push(`$$${buf.join(" ")}$$`);
        i = j + 1;
        continue;
      }
    }
    out.push(lines[i]);
    i++;
  }
  return out.join("\n");
}

/** 段落是否整体是一个独立公式块 $$...$$（这类必须输出裸 div，不能包 <p>） */
function isStandaloneBlockMath(text: string): boolean {
  const t = text.trim();
  if (!t.startsWith("$$") || !t.endsWith("$$") || t.length <= 4) return false;
  // 整段只有这一对定界符，前后无其它文字
  return (t.match(/\$\$/g) ?? []).length === 2;
}

function inlineToHtml(s: string): string {
  const links: string[] = [];
  let t = s.replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/gi, (_all, label: string, href: string) => {
    links.push(`<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>`);
    return `${LINK_OPEN}${links.length - 1}${LINK_CLOSE}`;
  });
  t = t.replace(/<u>([\s\S]*?)<\/u>/gi, `${U_OPEN}$1${U_CLOSE}`);
  // 图片占位保护（编辑器图片节点 src 存相对 key）
  const imgSrc: string[] = [];
  t = t.replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (_all, alt: string, src: string) => {
    const isKey = !/^(data:|https?:|file:|\/)/i.test(src);
    imgSrc.push(`<img src="${escapeHtml(src)}"${isKey ? ` data-image-key="${escapeHtml(src)}"` : ""} alt="${escapeHtml(alt)}" />`);
    return `${IMG_OPEN}${imgSrc.length - 1}${IMG_CLOSE}`;
  });
  // 公式占位保护：$$...$$ 优先于 $...$；把源码存进占位符，转义后还原为带 data-latex 的 span
  const mathSrc: string[] = [];
  t = t.replace(/\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g, (_m, block: string | undefined, inline: string | undefined) => {
    const display = block !== undefined;
    const latex = (display ? block : inline) ?? "";
    // 与 @tiptap/extension-mathematics 约定一致：inline=span[data-type=inline-math]，block=div[data-type=block-math]
    mathSrc.push(display
      ? `<div data-type="block-math" data-latex="${escapeHtml(latex)}">${escapeHtml(latex)}</div>`
      : `<span data-type="inline-math" data-latex="${escapeHtml(latex)}">${escapeHtml(latex)}</span>`);
    return `${MATH_OPEN}${mathSrc.length - 1}${MATH_CLOSE}`;
  });
  t = escapeHtml(t);
  t = t.replace(/~~([\s\S]+?)~~/g, "<s>$1</s>");
  t = t.replace(/\*\*([\s\S]+?)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>");
  t = t.replace(new RegExp(U_OPEN, "g"), "<u>").replace(new RegExp(U_CLOSE, "g"), "</u>");
  t = t.replace(new RegExp(`${LINK_OPEN}(\\d+)${LINK_CLOSE}`, "g"), (_m, i: string) => links[Number(i)] ?? "");
  t = t.replace(new RegExp(`${MATH_OPEN}(\\d+)${MATH_CLOSE}`, "g"), (_m, i: string) => mathSrc[Number(i)] ?? "");
  t = t.replace(new RegExp(`${IMG_OPEN}(\\d+)${IMG_CLOSE}`, "g"), (_m, i: string) => imgSrc[Number(i)] ?? "");
  return t.replace(/\n/g, "<br>");
}

function inlineToPlain(s: string): string {
  return s
    .replace(/\[([^\]\n]+)\]\((?:https?:\/\/|mailto:)[^)\s]+\)/gi, "$1")
    .replace(/<u>([\s\S]*?)<\/u>/gi, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*\*([\s\S]+?)\*\*/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, "$1$2")
    .replace(/`/g, "");
}

/* ---------------- Markdown → Blocks ---------------- */

const isTableRow = (l: string) => /^\s*\|.*\|\s*$/.test(l);
const isSeparator = (l: string) => /^\s*\|?[\s:|-]+\|?\s*$/.test(l) && l.includes("-");
const splitRow = (l: string) =>
  l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

function isBlockStart(l: string): boolean {
  return (
    /^\s*#{1,6}\s+/.test(l) ||
    /^\s*[-*+]\s+/.test(l) ||
    /^\s*\d+\.\s+/.test(l) ||
    isTableRow(l) ||
    /^\s*```/.test(l)
  );
}

export function parseOcrMarkdown(md: string): OcrBlock[] {
  const lines = normalizeMathDelimiters(md.replace(/\r\n?/g, "\n")).split("\n");
  const blocks: OcrBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    // 独立公式块：$$...$$（可跨多行），优先于普通段落处理。
    if (/^\s*\$\$/.test(line)) {
      const trimmed = line.trim();
      if (trimmed.length > 4 && trimmed.endsWith("$$")) {
        blocks.push({ type: "paragraph", text: trimmed });
        i++;
        continue;
      }
      const buf = [trimmed];
      i++;
      while (i < lines.length && lines[i].trim() !== "$$") {
        buf.push(lines[i].trim());
        i++;
      }
      if (i < lines.length) {
        buf.push("$$");
        i++;
      }
      blocks.push({ type: "paragraph", text: buf.join("\n") });
      continue;
    }
    if (/^\s*```/.test(line)) {
      // 代码围栏：按普通段落逐行保留内容，去掉围栏行
      i++;
      const buf: string[] = [];
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      if (buf.length) blocks.push({ type: "paragraph", text: buf.join("\n") });
      continue;
    }
    if (isTableRow(line) && i + 1 < lines.length && isSeparator(lines[i + 1])) {
      const rows: string[][] = [splitRow(line)];
      i += 2;
      while (i < lines.length && isTableRow(lines[i]) && !isSeparator(lines[i])) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push({ type: "table", rows });
      continue;
    }
    const hm = /^\s*(#{1,3})\s+([\s\S]*)$/.exec(line);
    if (hm) {
      blocks.push({
        type: "heading",
        level: hm[1].length as 1 | 2 | 3,
        text: hm[2].trim(),
      });
      i++;
      continue;
    }
    const ordered = /^\s*\d+\.\s+/.test(line);
    const unordered = /^\s*[-*+]\s+/.test(line);
    if (ordered || unordered) {
      const re = ordered ? /^\s*\d+\.\s+([\s\S]*)$/ : /^\s*[-*+]\s+([\s\S]*)$/;
      const items: string[] = [];
      while (i < lines.length) {
        const mm = re.exec(lines[i]);
        if (!mm) break;
        items.push(mm[1].trim());
        i++;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      buf.push(lines[i]);
      i++;
    }
    blocks.push({ type: "paragraph", text: buf.join("\n") });
  }
  return blocks;
}

/* ---------------- Blocks → Markdown / 纯文本 / HTML ---------------- */

export function blocksToMarkdown(blocks: OcrBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === "heading") {
      out.push(`${"#".repeat(b.level)} ${inlineToPlain(b.text)}`);
    } else if (b.type === "paragraph") {
      out.push(inlineToPlain(b.text));
    } else if (b.type === "list") {
      b.items.forEach((it, idx) =>
        out.push(`${b.ordered ? `${idx + 1}.` : "-"} ${inlineToPlain(it)}`)
      );
    } else {
      if (!b.rows.length) continue;
      const w = Math.max(...b.rows.map((r) => r.length));
      const norm = b.rows.map((r) => [...r, ...Array(w - r.length).fill("")]);
      out.push(`| ${norm[0].map((c) => inlineToPlain(c)).join(" | ")} |`);
      out.push(`| ${norm[0].map(() => "---").join(" | ")} |`);
      for (let r = 1; r < norm.length; r++) {
        out.push(`| ${norm[r].map((c) => inlineToPlain(c)).join(" | ")} |`);
      }
    }
  }
  return out.join("\n");
}

export function blocksToPlainText(blocks: OcrBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === "heading" || b.type === "paragraph") {
      out.push(inlineToPlain(b.text));
    } else if (b.type === "list") {
      b.items.forEach((it, idx) => out.push(`${b.ordered ? `${idx + 1}.` : "-"} ${inlineToPlain(it)}`));
    } else {
      for (const r of b.rows) out.push(r.map((c) => inlineToPlain(c)).join("\t"));
    }
  }
  return out.join("\n");
}

export function blocksToHtml(blocks: OcrBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === "heading") {
      parts.push(`<h${b.level}>${inlineToHtml(b.text)}</h${b.level}>`);
    } else if (b.type === "paragraph") {
      // 独立公式块输出裸 div：包在 <p> 里是非法嵌套，浏览器会拆出前后空段落
      if (isStandaloneBlockMath(b.text)) {
        parts.push(inlineToHtml(b.text));
      } else {
        parts.push(`<p>${inlineToHtml(b.text)}</p>`);
      }
    } else if (b.type === "list") {
      const tag = b.ordered ? "ol" : "ul";
      parts.push(`<${tag}>${b.items.map((it) => `<li>${inlineToHtml(it)}</li>`).join("")}</${tag}>`);
    } else {
      if (!b.rows.length) continue;
      const w = Math.max(...b.rows.map((r) => r.length));
      const head = b.rows[0].map((c) => `<th>${inlineToHtml(c)}</th>`).join("");
      const body = b.rows
        .slice(1)
        .map(
          (r) =>
            `<tr>${[...r, ...Array(Math.max(0, w - r.length)).fill("")]
              .map((c) => `<td>${inlineToHtml(c)}</td>`)
              .join("")}</tr>`
        )
        .join("");
      parts.push(`<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`);
    }
  }
  return parts.join("\n");
}

/* ---------------- DOM → Markdown（编辑后反向序列化） ---------------- */

function inlineHtmlToMd(html: string): string {
  const doc = document.createElement("div");
  doc.innerHTML = html;
  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    const inner = Array.from(el.childNodes).map(walk).join("");
    if (tag === "strong" || tag === "b") return `**${inner}**`;
    if (tag === "em" || tag === "i") return `*${inner}*`;
    if (tag === "s" || tag === "del" || tag === "strike") return `~~${inner}~~`;
    if (tag === "u") return `<u>${inner}</u>`;
    if (tag === "a") {
      const href = el.getAttribute("href") ?? "";
      return /^(https?:\/\/|mailto:)/i.test(href) ? `[${inner}](${href})` : inner;
    }
    if (tag === "br") return " ";
    if (tag === "img") return `![${el.getAttribute("alt") ?? ""}](${el.getAttribute("src") ?? ""})`;
    // 公式节点 → LaTeX 源码（Tiptap: span[data-type=inline-math] / div[data-type=block-math]）
    if (tag === "span" || tag === "div") {
      const latex = el.getAttribute("data-latex")
        ?? el.querySelector('annotation[encoding="application/x-tex"]')?.textContent
        ?? "";
      if (latex) {
        const display = el.getAttribute("data-type") === "block-math"
          || el.classList.contains("block-math") || el.classList.contains("katex-display");
        return display ? `$$${latex}$$` : `$${latex}$`;
      }
    }
    return inner;
  };
  return Array.from(doc.childNodes).map(walk).join("").replace(/\s+/g, " ").trim();
}

export function domToMarkdown(root: HTMLElement): string {
  const lines: string[] = [];
  for (const node of Array.from(root.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = (node.textContent ?? "").trim();
      if (t) lines.push(t);
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (/^h[1-3]$/.test(tag)) {
      lines.push(`${"#".repeat(Number(tag[1]))} ${inlineHtmlToMd(el.innerHTML)}`);
    } else if (tag === "ul" || tag === "ol") {
      Array.from(el.children)
        .filter((n) => n.tagName.toLowerCase() === "li")
        .forEach((li, idx) =>
          lines.push(`${tag === "ol" ? `${idx + 1}.` : "-"} ${inlineHtmlToMd((li as HTMLElement).innerHTML)}`)
        );
    } else if (tag === "table") {
      const rows = Array.from(el.querySelectorAll("tr")).map((tr) =>
        Array.from(tr.querySelectorAll("th,td")).map((td) => inlineHtmlToMd((td as HTMLElement).innerHTML).replace(/\|/g, "\\|"))
      );
      if (rows.length) {
        const w = Math.max(...rows.map((r) => r.length));
        const norm = rows.map((r) => [...r, ...Array(w - r.length).fill("")]);
        lines.push(`| ${norm[0].join(" | ")} |`);
        lines.push(`| ${norm[0].map(() => "---").join(" | ")} |`);
        for (let r = 1; r < norm.length; r++) lines.push(`| ${norm[r].join(" | ")} |`);
      }
    } else if (tag === "br") {
      lines.push("");
    } else if (tag === "img") {
      // 图片是块级节点时 getHTML() 直接给 <img>，innerHTML 为空，必须传 outerHTML
      lines.push(inlineHtmlToMd(el.outerHTML));
    } else {
      const t = inlineHtmlToMd(el.innerHTML);
      if (t) lines.push(t);
    }
  }
  return lines.join("\n");
}

/* ---------------- 剪贴板用 HTML / 纯文本 ---------------- */

export function blocksToClipboardHtml(blocks: OcrBlock[]): string {
  // 只去掉块之间的格式化换行，保留单元格/段落内的 <br>
  const body = blocksToHtml(blocks).replace(/>\s*\n\s*</g, "><");
  return `<html><body><!--StartFragment-->${body}<!--EndFragment--></body></html>`;
}

/** 表格用制表符分隔（粘贴到 Excel 自动分列），其余同纯文本 */
export function blocksToClipboardText(blocks: OcrBlock[]): string {
  return blocksToPlainText(blocks);
}

/** HTML 字符串 → Markdown（共用编辑器保存 / OCR 排版视图回写源码） */
export function htmlToMarkdown(html: string): string {
  const host = typeof document !== "undefined" ? document.createElement("div") : null;
  if (!host) return html.replace(/<[^>]+>/g, "");
  host.innerHTML = html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<meta[\s\S]*?>/gi, "");
  return domToMarkdown(host);
}

/** HTML → 纯文本（保留表格的 Tab 分列结构） */
export function htmlToPlainText(html: string): string {
  return blocksToPlainText(parseOcrMarkdown(htmlToMarkdown(html)));
}

/** Markdown → 共用编辑器可加载的 HTML */
export function markdownToHtml(md: string): string {
  return blocksToHtml(parseOcrMarkdown(md));
}

/** 供导出模块复用：从 Markdown 解析表格为二维数组 */
export function markdownTables(md: string): string[][][] {
  return parseOcrMarkdown(md)
    .filter((b): b is { type: "table"; rows: string[][] } => b.type === "table")
    .map((b) => b.rows);
}
