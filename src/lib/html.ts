/**
 * 剪贴板 HTML 头清洗。
 *
 * 目标：编辑器视图只保留"有用的信息"。复制自微信 / Word / WPS 的内容常把
 * CF_HTML 文件头（Version/StartHTML/.../SourceURL）一并带进来，这些不是正文，
 * 必须在进入编辑器前剥掉。本文件只做"剥头"，不碰排版样式。
 */

const CF_HTML_KEYS = [
  "Version:",
  "StartHTML:",
  "EndHTML:",
  "StartFragment:",
  "EndFragment:",
  "SourceURL:",
];

/**
 * 从剪贴板 HTML 导出中剥离 CF_HTML 文件头，提取可编辑片段。
 * 兼容三种形态：
 *  ① 标准注释标记 <!--StartFragment-->...<!--EndFragment-->
 *  ② 头字段分行（换行分隔）
 *  ③ 头字段被压在同一行（空格分隔，截图形态）
 * 与后端 clipboard.rs 的 strip_cf_html_header 同构。
 */
export function stripClipboardHeader(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) return raw;

  // ① 注释标记：取两个标记之间的正文
  const start = raw.indexOf("<!--StartFragment-->");
  if (start !== -1) {
    const after = raw.slice(start + "<!--StartFragment-->".length);
    const end = after.indexOf("<!--EndFragment-->");
    return (end === -1 ? after : after.slice(0, end)).trim();
  }

  // ②③ 逐字段跳过成套出现的头
  let i = 0;
  let keysHit = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i])) i += 1;
    const rest = raw.slice(i);
    const key = CF_HTML_KEYS.find((k) => rest.startsWith(k));
    if (!key) break;
    keysHit += 1;
    let j = i + key.length;
    while (j < raw.length && !/\s/.test(raw[j])) j += 1;
    i = j;
  }
  // 头字段成套出现；只命中单个字段（正文恰好以 "Version:" 开头）时不剥
  if (keysHit < 2) return raw.trimStart();

  return raw.slice(i).trimStart();
}

/** 纯文本清洗：剥掉误入文本通道的 CF_HTML 头，保留换行与空格 */
export function stripPlainHeader(raw: string): string {
  return stripClipboardHeader(raw);
}

/** 危险标签：即使出现在粘贴内容里也整节点丢弃 */
const FORBIDDEN_TAGS = new Set([
  "script", "style", "meta", "head", "iframe", "object", "embed",
  "form", "link", "base", "svg", "math", "template", "noscript",
]);

/**
 * 富文本 XSS 加固（备用）：剥离头 + 危险标签/注释 + on* 事件 + 不安全协议。
 * 注意：此函数会移除 style 属性，可能改变排版，默认不在加载/保存路径调用。
 */
export function sanitizeHtml(raw: string): string {
  const html = stripClipboardHeader(raw);
  const tmp = document.createElement("div");
  tmp.innerHTML = html;
  const walk = (node: Node) => {
    const children = [...node.childNodes];
    for (const child of children) {
      if (child.nodeType === Node.COMMENT_NODE) {
        child.remove();
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as Element;
      if (FORBIDDEN_TAGS.has(el.tagName.toLowerCase())) {
        el.remove();
        continue;
      }
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim().toLowerCase();
        const isUrl = ["href", "src", "xlink:href", "action", "formaction", "srcdoc"].includes(name);
        const unsafeUrl = isUrl && (
          value.startsWith("javascript:") ||
          value.startsWith("vbscript:") ||
          (value.startsWith("data:") && !value.startsWith("data:image/"))
        );
        if (name.startsWith("on") || name === "srcdoc" || name === "style" || unsafeUrl) {
          el.removeAttribute(attr.name);
        }
      }
      walk(child);
    }
  };
  walk(tmp);
  const body = tmp.querySelector("body");
  return body ? body.innerHTML : tmp.innerHTML;
}
