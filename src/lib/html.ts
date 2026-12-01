/** 从剪贴板 HTML 导出中剥离 CF_HTML 头部，提取可编辑片段 */
export function stripClipboardHeader(raw: string): string {
  const start = raw.indexOf("<!--StartFragment-->");
  const end = raw.indexOf("<!--EndFragment-->");
  if (start !== -1 && end !== -1) {
    return raw.slice(start + "<!--StartFragment-->".length, end);
  }
  return raw.replace(
    /^(?:Version:\S*\s*|StartHTML:\S*\s*|EndHTML:\S*\s*|StartFragment:\S*\s*|EndFragment:\S*\s*|SourceURL:\S*\s*)+/m,
    "",
  );
}

/** 危险标签：即使出现在粘贴内容里也整节点丢弃 */
const FORBIDDEN_TAGS = new Set([
  "script", "style", "meta", "head", "iframe", "object", "embed",
  "form", "link", "base", "svg", "math", "template", "noscript",
]);

/**
 * 从 Office/Excel HTML 导出中提取可编辑片段。
 * 安全加固：除剥离危险标签/注释外，还移除所有 on* 事件属性与
 * javascript:/vbscript:/data:(非图片) 协议，避免未来复用时形成 XSS。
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
