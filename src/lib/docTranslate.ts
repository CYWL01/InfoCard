/**
 * 结构化翻译：只翻「文字节点」，绝不改动文档骨架。
 *
 * 为什么不再走 Markdown：编辑器 HTML → Markdown → 模型 → Markdown → HTML 这条路上，
 * 表格的合并单元格、列宽、行高、单元格底色，以及字号、颜色这些只存在于节点属性里的信息
 * 在转 Markdown 时就丢了，翻完的表格一定是"重新长出来的"。这里改成：
 *
 *   TipTap JSON → 摘出每段/每格的文字 → 后端只翻文字 → 按同一份模板写回 → 仍是同一棵树
 *
 * 于是表格行列、合并、列宽、表头、对齐全部原样保留，翻完还是可编辑的活表格。
 */

export type DocUnit = { id: string; text: string; ctx?: string };

type Item =
  | { kind: "unit"; id: string; marks: any[] | null }
  | { kind: "keep"; node: any };

type ParaPlan = { path: number[]; items: Item[] };

export type DocPlan = {
  units: DocUnit[];
  plans: ParaPlan[];
};

const PARAGRAPH_TYPES = new Set(["paragraph", "heading"]);

function hasMark(marks: any[] | null | undefined, type: string): boolean {
  return !!marks?.some((m) => m?.type === type);
}

function markSig(marks: any[] | null | undefined): string {
  if (!marks || !marks.length) return "";
  return marks
    .map((m) => `${m?.type}:${JSON.stringify(m?.attrs ?? {})}`)
    .sort()
    .join("|");
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** 段落里哪些子节点算"不翻、原样保留"：换行、图片、公式、脚注、行内代码 */
function isKeepNode(node: any): boolean {
  if (!node || node.type !== "text") return true;
  return false;
}

/**
 * 采样整篇文档，生成「单元清单」+「回填模板」。
 * 单元 id = 段落路径 + #序号，回填时按同一套模板重建，段落数量永远不会变。
 */
export function collectDocUnits(doc: any): DocPlan {
  const units: DocUnit[] = [];
  const plans: ParaPlan[] = [];

  const makePlan = (node: any, path: number[]) => {
    // 先按原始顺序记下「这一段由哪些片段组成」，最后统一分配单元 id
    const seq: ({ kind: "seg"; marks: any[] | null; text: string } | { kind: "keep"; node: any })[] = [];
    let cur: { marks: any[] | null; text: string } | null = null;

    const flush = () => {
      if (!cur) return;
      if (cur.text.trim()) seq.push({ kind: "seg", marks: cur.marks, text: cur.text });
      else if (cur.text) seq.push({ kind: "keep", node: { type: "text", text: cur.text } });
      cur = null;
    };

    for (const child of node.content ?? []) {
      if (isKeepNode(child)) {
        flush();
        seq.push({ kind: "keep", node: clone(child) });
        continue;
      }
      const marks = child.marks ?? null;
      // 行内代码不翻（里面是代码/变量/路径）
      if (hasMark(marks, "code")) {
        flush();
        seq.push({ kind: "keep", node: clone(child) });
        continue;
      }
      // 格式（粗体/斜体/链接…）一变就切段：宁可多切几次，也不让加粗框错位
      if (cur && markSig(cur.marks) !== markSig(marks)) flush();
      if (!cur) cur = { text: "", marks: marks && marks.length ? marks : null };
      cur.text += String(child.text ?? "");
      // 链接文字单独成段：href 不动，只换显示文字
      if (hasMark(marks, "link")) flush();
    }
    flush();

    const segTexts = seq.filter((s) => s.kind === "seg").map((s) => (s as any).text as string);
    if (!segTexts.length) {
      if (seq.length) plans.push({ path, items: seq as Item[] });
      return;
    }
    const plain = segTexts.join("");
    const items: Item[] = [];
    let n = 0;
    for (const s of seq) {
      if (s.kind === "keep") {
        items.push(s as Item);
        continue;
      }
      const id = `${path.join(".")}#${n++}`;
      items.push({ kind: "unit", id, marks: s.marks });
      units.push(segTexts.length > 1 ? { id, text: s.text, ctx: plain } : { id, text: s.text });
    }
    plans.push({ path, items });
  };

  const walk = (node: any, path: number[]) => {
    if (!node || typeof node !== "object") return;
    if (PARAGRAPH_TYPES.has(node.type)) {
      // 表格单元格里的段落、列表项里的段落，全都走同一条路
      makePlan(node, path);
      return;
    }
    if (node.type === "codeBlock") return; // 整块代码不翻
    const kids: any[] = node.content ?? [];
    kids.forEach((c, i) => walk(c, [...path, i]));
  };

  walk(doc, []);
  return { units, plans };
}

/**
 * 把译文按单元 id 写回同一棵树：结构、attrs、表格行列与合并全部原样。
 * 返回新文档（不修改传入对象）。
 */
export function applyDocUnits(
  doc: any,
  units: DocUnit[],
  results: Map<string, string>,
  opts?: { targetZh?: boolean },
): { doc: any; missing: string[] } {
  const out = clone(doc);
  const missing: string[] = [];
  const targetZh = opts?.targetZh ?? false;
  const plan = collectDocUnits(doc);
  const byPath = new Map<string, ParaPlan>();
  for (const p of plan.plans) byPath.set(p.path.join("."), p);

  const walk = (node: any, path: number[]) => {
    if (!node || typeof node !== "object") return;
    if (PARAGRAPH_TYPES.has(node.type)) {
      const p = byPath.get(path.join("."));
      if (!p) return;
      const content: any[] = [];
      for (const it of p.items) {
        if (it.kind === "keep") {
          content.push(clone(it.node));
          continue;
        }
        let text = results.get(it.id);
        if (text === undefined) {
          // 后端没回这条（理论上不会发生）：保留原文
          const src = units.find((u) => u.id === it.id)?.text ?? "";
          missing.push(it.id);
          text = src;
        }
        if (!text) continue;
        const node: any = { type: "text", text };
        if (it.marks && it.marks.length) node.marks = clone(it.marks);
        content.push(node);
      }
      // 英文里被格式切开的片段直接拼会粘字（"...Company Lawprovisions"），补一个空格
      if (!targetZh) {
        for (let i = 0; i < content.length - 1; i++) {
          const a = content[i];
          const b = content[i + 1];
          if (a?.type === "text" && b?.type === "text" && a.text && b.text) {
            if (/[A-Za-z0-9,;:]$/.test(a.text) && /^[A-Za-z0-9]/.test(b.text)) {
              a.text = `${a.text} `;
            }
          }
        }
      }
      node.content = content;
      return;
    }
    if (node.type === "codeBlock") return;
    const kids: any[] = node.content ?? [];
    kids.forEach((c, i) => walk(c, [...path, i]));
  };

  walk(out, []);
  return { doc: out, missing };
}

/** 结构指纹：只比"骨架"（块类型、段落标记、表格维度与合并），不比文字。 */
export function docFingerprint(doc: any): string {
  const parts: string[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "text") return;
    if (node.type === "tableCell" || node.type === "tableHeader") {
      const attrs = node.attrs ?? {};
      parts.push(
        `${node.type}:${attrs.colspan ?? 1}x${attrs.rowspan ?? 1}:${(attrs.colwidth ?? []).join(",")}`,
      );
    } else if (node.type) {
      parts.push(`${node.type}:${markSig(node.marks as any)}`);
    }
    (node.content ?? []).forEach(walk);
  };
  walk(doc);
  return parts.join("/");
}
