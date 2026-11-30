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

/** 从 Office/Excel HTML 导出中提取可编辑片段，剥离 script/style/meta/head 注释 */
export function sanitizeHtml(raw: string): string {
  const html = stripClipboardHeader(raw);
  const tmp = document.createElement("div");
  tmp.innerHTML = html;
  tmp.querySelectorAll("script, style, meta, head").forEach((el) => el.remove());
  const walk = (node: Node) => {
    const children = [...node.childNodes];
    for (const child of children) {
      if (child.nodeType === Node.COMMENT_NODE) {
        child.remove();
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        walk(child);
      }
    }
  };
  walk(tmp);
  const body = tmp.querySelector("body");
  return body ? body.innerHTML : tmp.innerHTML;
}
