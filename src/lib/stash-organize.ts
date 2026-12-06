/**
 * 智能整理：把模型返回的 JSON 变成可渲染、可收进的结构。
 *
 * 原则：模型只做「取舍 + 标注」，不改写原文。所以每个片段都必须能在输入里
 * 逐字找到，找不到的一律丢弃（防止小模型顺手改写、补全、编造）。
 */

export type OrgKind = "record" | "list" | "prose" | "mixed";

export interface OrgItem {
  /** 字段名（record 有，其余可能为空） */
  label?: string;
  /** 原文片段 */
  text: string;
}

export interface OrgResult {
  kind: OrgKind;
  title: string;
  /** 一句话摘要（prose 才有，用原文句子拼） */
  summary: string;
  items: OrgItem[];
  /** 被判为无用而剔除的片段（仅用于提示，不回显内容） */
  junkCount: number;
  /** 因对不上原文而丢弃的片段数 */
  dropped: number;
}

/** 从模型输出里挖出 JSON 对象：容忍代码围栏、前后寒暄。 */
function extractJson(raw: string): unknown {
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型没有返回结构化结果");
  return JSON.parse(s.slice(start, end + 1));
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * 解析 + 校验。source 为用户原始输入。
 * 抛错时前端应回退到规则拆分。
 */
export function parseOrganize(raw: string, source: string): OrgResult {
  const obj = extractJson(raw) as Record<string, unknown>;
  const src = source.replace(/\r\n/g, "\n");
  const ok = (t: string) => t.length > 0 && src.includes(t);

  const rawKind = str(obj.kind).toLowerCase();
  const kind: OrgKind =
    rawKind === "record" || rawKind === "list" || rawKind === "prose" || rawKind === "mixed"
      ? rawKind
      : "mixed";

  const junk = Array.isArray(obj.junk) ? obj.junk.map(str).filter(Boolean) : [];
  const items: OrgItem[] = [];
  let dropped = 0;

  const push = (label: string, text: string) => {
    if (!text) return;
    // 去掉模型可能带的引号/序号包裹，再校验是否原文子串
    const t = text.replace(/^["“”']|["“”']$/g, "").trim();
    if (!ok(t)) {
      dropped += 1;
      return;
    }
    if (items.some((it) => it.text === t && it.label === (label || undefined))) return;
    items.push({ label: label || undefined, text: t });
  };

  if (Array.isArray(obj.fields)) {
    for (const f of obj.fields as Record<string, unknown>[]) {
      push(str(f?.label), str(f?.value));
    }
  }
  if (Array.isArray(obj.items)) {
    for (const v of obj.items) {
      if (typeof v === "string") push("", v);
      else if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        push(str(o.label), str(o.value) || str(o.text));
      }
    }
  }
  if (Array.isArray(obj.points)) {
    for (const v of obj.points) push("", str(v));
  }

  if (!items.length) {
    throw new Error("模型没有给出可用的片段");
  }

  return {
    kind,
    title: str(obj.title).slice(0, 24),
    summary: str(obj.summary).slice(0, 80),
    items,
    junkCount: junk.length,
    dropped,
  };
}

/** 把整理结果转成「收进资料夹」的文本条目 */
export function organizeToParts(result: OrgResult, picked: boolean[]): string[] {
  return result.items
    .filter((_, i) => picked[i] !== false)
    .map((it) => (it.label ? `${it.label}：${it.text}` : it.text));
}