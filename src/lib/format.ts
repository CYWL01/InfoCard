export function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const m = 60_000;
  const h = 3_600_000;
  const d = 86_400_000;
  if (diff < m) return "刚刚";
  if (diff < h) {
    const n = Math.floor(diff / m);
    return `${n} 分钟前`;
  }
  if (diff < d) {
    const n = Math.floor(diff / h);
    return `${n} 小时前`;
  }
  const days = Math.floor(diff / d);
  if (days < 7) return `${days} 天前`;
  return new Date(ts).toLocaleDateString("zh-CN", {
    month: "short",
    day: "numeric",
    year: days > 180 ? "numeric" : undefined,
  });
}

export function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function clampLen(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

export const LANG_NAMES: Record<string, string> = {
  javascript: "JavaScript",
  typescript: "TypeScript",
  json: "JSON",
  xml: "XML",
  html: "HTML",
  css: "CSS",
  python: "Python",
  shell: "Shell",
  bash: "Shell",
  sql: "SQL",
  java: "Java",
  cpp: "C/C++",
  c: "C",
  csharp: "C#",
  go: "Go",
  rust: "Rust",
  php: "PHP",
  ruby: "Ruby",
  perl: "Perl",
  haskell: "Haskell",
  erlang: "Erlang",
  lua: "Lua",
  r: "R",
  matlab: "MATLAB",
  swift: "Swift",
  scala: "Scala",
  kotlin: "Kotlin",
  dart: "Dart",
  powershell: "PowerShell",
  batch: "Batch",
  yaml: "YAML",
  coffeescript: "CoffeeScript",
  "objective-c": "Objective-C",
  makefile: "Makefile",
  ini: "INI",
  toml: "TOML",
  tex: "TeX",
  markdown: "Markdown",
};

export function langDisplay(lang: string): string {
  return LANG_NAMES[lang] ?? lang;
}

/** 是否为网盘分享链接类型（独立于普通 url 链接） */
export function isNetdiskKind(kind: string): boolean {
  return kind === "netdisk";
}

/** text / rich / rtf 在剪贴板与编辑器 UI 层统一按「文本（富文本）处理」 */
export function isRichTextKind(kind: string): boolean {
  return kind === "text" || kind === "rich" || kind === "rtf";
}

/**
 * 富文本 HTML 是否包含真实格式（用于保存时决定保存为 rich 还是保持 text）。
 *
 * 只有段落/换行（plain text 载入编辑器后的结构）不算格式；任何行内标记、列表、
 * 标题、表格、图片、链接、对齐/颜色等属性都算格式。
 */
export function htmlHasFormatting(html: string): boolean {
  if (!html) return false;
  if (/text-align\s*:|style\s*=|<(?:b|strong|i|em|u|s|strike|code|a|img|ul|ol|li|h[1-6]|table|tr|td|th|blockquote|pre|hr|span|div)\b/i.test(html)) {
    return true;
  }
  const stripped = html
    .replace(/<\/?p\b[^>]*>/gi, "")
    .replace(/<br\s*\/?>/gi, "")
    .trim();
  return /<\/?[a-z][^>]*>/i.test(stripped);
}

/** 从 HTML 源码抽取纯文本（保留块级换行，供搜索使用） */
export function htmlToText(html: string): string {
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, "\n")
    .replace(/<\/(td|th)>/gi, " ");
  const doc = new DOMParser().parseFromString(withBreaks, "text/html");
  return (doc.body?.textContent ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 打码工具：列表/详情预览用；复制粘贴仍用原文 */

const KV_TOKEN_KEYS =
  /((?:access_token|refresh_token|id_token|session_id|sessionid|session|auth_token|authtoken|api_token|csrf|xsrf|token|sid|cookie|authorization)\s*[=:]\s*)([^\s&;,'"]{20,})/gi;

const BARE_TOKEN =
  /\b(?:gh[pousr]_[A-Za-z0-9_\-]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_\-]{30,}|glpat-[A-Za-z0-9_\-]{16,}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]+)\b/g;

const PHONE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const ID_CARD = /(?<!\d)\d{17}[\dXx](?![\dXx])/g;
const BANK = /(?<!\d)\d{13,19}(?!\d)/g;

function maskMiddle(s: string, keepStart: number, keepEnd: number): string {
  if (s.length <= keepStart + keepEnd) {
    return s.slice(0, 2) + "*".repeat(Math.max(s.length - 2, 1));
  }
  return (
    s.slice(0, keepStart) +
    "*".repeat(Math.min(s.length - keepStart - keepEnd, 8)) +
    s.slice(s.length - keepEnd)
  );
}

function luhnOk(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let v = digits.charCodeAt(i) - 48;
    if (double) {
      v *= 2;
      if (v > 9) v -= 9;
    }
    sum += v;
    double = !double;
  }
  return sum % 10 === 0;
}

/** 对敏感片段打码；未命中则原样返回 */
export function maskSensitive(text: string): string {
  if (!text) return text;
  let out = text;
  out = out.replace(PHONE, (m) => m.slice(0, 3) + "****" + m.slice(7));
  out = out.replace(ID_CARD, (m) => m.slice(0, 4) + "********" + m.slice(14));
  out = out.replace(BANK, (m) => (luhnOk(m) ? maskMiddle(m, 4, 4) : m));
  out = out.replace(KV_TOKEN_KEYS, (_m, key: string, val: string) => {
    return key + (val.length > 12 ? val.slice(0, 4) + "****" + val.slice(-4) : "****");
  });
  out = out.replace(BARE_TOKEN, (m) => {
    if (m.length <= 12) return "****";
    return m.slice(0, 4) + "****" + m.slice(-4);
  });
  return out;
}

/** 是否为敏感条目（列表/详情是否默认打码） */
export function isSensitiveEntry(entry: {
  kind: string;
  tags?: string[];
}): boolean {
  // 网盘分享链接完全非敏感：不显示敏感 badge、不打码、不显示 reveal 按钮；
  // 即使旧数据里残留「敏感信息」标签也按非敏感处理（后端启动/重建索引会清理标签）。
  if (entry.kind === "netdisk") return false;
  if (entry.kind === "token") return true;
  return (entry.tags ?? []).some((t) => t === "敏感信息" || t.startsWith("敏感信息·"));
}
