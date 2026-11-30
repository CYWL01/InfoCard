/**
 * OCR 结果导出（内容在前端生成，落盘走后端）。
 * - TXT / MD / CSV：纯文本
 * - XLSX：SpreadsheetML 2003 XML（Excel / WPS 可直接打开，扩展名 .xls）
 * - DOCX：最小 OOXML 包（手写 store-only ZIP + CRC32）
 * - PDF：调用浏览器打印（用户在打印对话框选"另存为 PDF"）
 *
 * 注意：不要用 <a download>。WebView2 在一个应用会话中只允许第一次自动下载，
 * 第二次起会静默失败且没有任何 JS 错误，导致"点导出没反应"。
 */
import { api } from "./api";
import { save } from "@tauri-apps/plugin-dialog";

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

type SaveFilter = { name: string; extensions: string[] };

/** 弹系统「另存为」对话框，返回用户选定路径；取消返回 null。 */
async function pickPath(filename: string, filter: SaveFilter): Promise<string | null> {
  const path = await save({
    title: "导出到文件",
    defaultPath: filename,
    filters: [filter],
  });
  return path ?? null;
}

async function saveExport(blob: Blob, filename: string, filter: SaveFilter): Promise<string | null> {
  const target = await pickPath(filename, filter);
  if (!target) return null; // 用户取消，不写文件
  return api.saveExportFile(filename, await blobToBase64(blob), target);
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 把 Markdown 文本中的表格解析成二维单元格数组（支持管道表 + 分隔行） */
export function parseMarkdownTables(md: string): string[][][] {
  const lines = md.split(/\r?\n/);
  const tables: string[][][] = [];
  let cur: string[][] = [];
  const isSep = (line: string) => /^\s*\|?[\s:\-|]+\|?\s*$/.test(line) && line.includes("-");
  const cells = (line: string) =>
    line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());
  for (const line of lines) {
    if (line.trim().startsWith("|") && line.includes("|")) {
      if (isSep(line)) {
        if (cur.length) continue;
        continue;
      }
      cur.push(cells(line));
    } else if (cur.length) {
      tables.push(cur);
      cur = [];
    }
  }
  if (cur.length) tables.push(cur);
  return tables;
}

/** 全文降级 CSV：优先导出 Markdown 表格，否则按行输出单列 */
function toCsv(md: string): string {
  const tables = parseMarkdownTables(md);
  const esc = (s: string) => `"${s.replace(/"/g, '""')}"`;
  if (tables.length) {
    const rows = tables.flat();
    return "\ufeff" + rows.map((r) => r.map(esc).join(",")).join("\r\n");
  }
  return (
    "\ufeff" +
    md
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => esc(l))
      .join("\r\n")
  );
}

const xmlEsc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** SpreadsheetML 2003：单 sheet，扩展名用 .xls，Excel/WPS 直接开成表格 */
function toXls(md: string): string {
  const tables = parseMarkdownTables(md);
  const rows: string[][] = tables.length ? tables.flat() : md.split(/\r?\n/).map((l) => [l]);
  const body = rows
    .map(
      (r, i) =>
        `<Row r="${i + 1}">` +
        r
          .map((c, j) => {
            const ref = String.fromCharCode(65 + j) + (i + 1);
            const num = /^-?\d+(\.\d+)?$/.test(c);
            return num
              ? `<Cell r="${ref}"><Data ss:Type="Number">${c}</Data></Cell>`
              : `<Cell r="${ref}"><Data ss:Type="String">${xmlEsc(c)}</Data></Cell>`;
          })
          .join("") +
        "</Row>"
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Worksheet ss:Name="OCR"><Table>${body}</Table></Worksheet></Workbook>`;
}

/* ---------- 最小 store-only ZIP（DOCX 用） ---------- */
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
type ZipEntry = { name: string; data: Uint8Array };
function makeZip(entries: ZipEntry[]): Blob {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const u16 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
  const u32 = (v: number) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
  for (const e of entries) {
    const name = enc.encode(e.name);
    const crc = crc32(e.data);
    const local = new Uint8Array([
      ...u32(0x04034b50),
      ...u16(20),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u32(crc),
      ...u32(e.data.length),
      ...u32(e.data.length),
      ...u16(name.length),
      ...u16(0),
      ...name,
    ]);
    chunks.push(local, e.data);
    central.push(
      new Uint8Array([
        ...u32(0x02014b50),
        ...u16(20),
        ...u16(20),
        ...u16(0),
        ...u16(0),
        ...u16(0),
        ...u16(0),
        ...u32(crc),
        ...u32(e.data.length),
        ...u32(e.data.length),
        ...u16(name.length),
        ...u16(0),
        ...u16(0),
        ...u16(0),
        ...u16(0),
        ...u32(0),
        ...u32(offset),
        ...name,
      ])
    );
    offset += local.length + e.data.length;
  }
  const centralSize = central.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array([
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(entries.length),
    ...u16(entries.length),
    ...u32(centralSize),
    ...u32(offset),
    ...u16(0),
  ]);
  const all = [...chunks, ...central, end];
  const total = all.reduce((s, c) => s + c.length, 0);
  const merged = new Uint8Array(new ArrayBuffer(total));
  let pos = 0;
  for (const c of all) {
    merged.set(c, pos);
    pos += c.length;
  }
  return new Blob([merged], { type: "application/octet-stream" });
}

/** Markdown 转 DOCX 的正文 XML（保留换行与表格，做基本转义） */
function toDocx(md: string): Blob {
  const enc = new TextEncoder();
  const tables = parseMarkdownTables(md);
  let bodyXml: string;
  if (tables.length) {
    const paras: string[] = [];
    for (const table of tables) {
      const rows = table
        .map(
          (r) =>
            `<w:tr>${r
              .map((c) => `<w:tc><w:p><w:r><w:t xml:space="preserve">${xmlEsc(c)}</w:t></w:r></w:p></w:tc>`)
              .join("")}</w:tr>`
        )
        .join("");
      paras.push(`<w:tbl>${rows}</w:tbl>`);
    }
    bodyXml = paras.join("");
  } else {
    bodyXml = md
      .split(/\r?\n/)
      .map(
        (l) =>
          `<w:p><w:r><w:t xml:space="preserve">${xmlEsc(l) || " "}</w:t></w:r></w:p>`
      )
      .join("");
  }
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  return makeZip([
    { name: "[Content_Types].xml", data: enc.encode(contentTypes) },
    { name: "_rels/.rels", data: enc.encode(rels) },
    { name: "word/document.xml", data: enc.encode(doc) },
  ]);
}

export type OcrExportFormat = "txt" | "md" | "csv" | "xls" | "docx";

/** 从 Markdown 提取条目标题作默认文件名：优先首个 # 标题，否则首个非空行。
    清洗 Windows 文件名非法字符，限制长度，取不到则回退时间戳。 */
function titleFromMarkdown(md: string): string {
  const lines = md.split(/\r?\n/);
  let title = "";
  for (const line of lines) {
    const heading = line.match(/^\s*#{1,6}\s+(.+?)\s*#*$/);
    if (heading && heading[1].trim()) {
      title = heading[1].trim();
      break;
    }
  }
  if (!title) {
    title = lines.map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  }
  title = title
    .replace(/[\\/:*?"<>|]/g, " ")   // Windows 非法字符
    .replace(/^[#*\s]+|[#*\s]+$/g, "") // 首尾 markdown 标记/空白
    .replace(/\s+/g, " ")
    .slice(0, 60)
    .trim();
  return title || `ocr-${stamp()}`;
}

/** 统一导出入口；返回用户选定并保存后的完整路径，取消返回 null（PDF 走打印不在此列） */
export async function exportOcr(md: string, format: OcrExportFormat): Promise<string | null> {
  const base = titleFromMarkdown(md);
  switch (format) {
    case "txt":
      return saveExport(new Blob([md], { type: "text/plain;charset=utf-8" }), `${base}.txt`, { name: "纯文本", extensions: ["txt"] });
    case "md":
      return saveExport(new Blob([md], { type: "text/markdown;charset=utf-8" }), `${base}.md`, { name: "Markdown", extensions: ["md"] });
    case "csv":
      return saveExport(new Blob([toCsv(md)], { type: "text/csv;charset=utf-8" }), `${base}.csv`, { name: "CSV 表格", extensions: ["csv"] });
    case "xls":
      return saveExport(new Blob([toXls(md)], { type: "application/octet-stream" }), `${base}.xls`, { name: "Excel 表格", extensions: ["xls"] });
    case "docx":
      return saveExport(toDocx(md), `${base}.docx`, { name: "Word 文档", extensions: ["docx"] });
    default:
      return null;
  }
}
