/**
 * 资料夹拆分逻辑（新建资料窗口使用）
 *
 * 词库匹配（二十四节气 / 十二生肖）已于 2026-12 下线：
 * 它只对极少数列表有用，却会抢在换行、标点之前改判定，反而让常规粘贴结果不可预期。
 * 现在「自动拆分」只看通用分隔特征：换行 → 行首序号 → 标点 → 空格。
 */
export type SplitMode = "auto" | "none" | "sep" | "regex";

export const SPLIT_KEY = "infocard.stash.split";

export function loadSplitPrefs(): { mode: SplitMode; sep: string; regex: string } {
  try {
    const raw = JSON.parse(localStorage.getItem(SPLIT_KEY) ?? "{}") as Partial<{
      mode: string;
      sep: string;
      regex: string;
    }>;
    // 旧版本可能存了 bank（词库模式）：已经不存在这一档，回落成 auto
    const mode: SplitMode =
      raw.mode === "none" || raw.mode === "sep" || raw.mode === "regex" ? raw.mode : "auto";
    return {
      mode,
      sep: raw.sep ?? "、",
      regex: raw.regex ?? "\\n",
    };
  } catch {
    return { mode: "auto", sep: "、", regex: "\\n" };
  }
}

export function saveSplitPrefs(patch: Partial<{ mode: SplitMode; sep: string; regex: string }>) {
  const cur = loadSplitPrefs();
  localStorage.setItem(SPLIT_KEY, JSON.stringify({ ...cur, ...patch }));
}

function splitAuto(raw: string): { parts: string[]; note: string } {
  const text = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!text) return { parts: [], note: "" };
  if (text.includes("\n")) {
    const parts = text.split("\n").map((x) => x.trim()).filter(Boolean);
    if (parts.length > 1) return { parts, note: `按换行拆分（${parts.length} 条）` };
  }
  if (/^\s*\d+[.、)）]\s+/m.test(text)) {
    const parts = text.split(/\n?\s*\d+[.、)）]\s+/).map((x) => x.trim()).filter(Boolean);
    if (parts.length > 1) return { parts, note: `按序号拆分（${parts.length} 条）` };
  }
  const cjk = text.split(/[、，,；;。／/|]+/).map((x) => x.trim()).filter(Boolean);
  if (cjk.length > 1) return { parts: cjk, note: `按标点拆分（${cjk.length} 条）` };
  // 空格分隔：只在「像清单」时拆（条目平均很短、数量多），避免把一句英文拆成单词
  const spaces = text.split(/\s+/).filter(Boolean);
  if (spaces.length >= 4 && spaces.every((s) => s.length <= 8)) {
    return { parts: spaces, note: `按空格拆分（${spaces.length} 条）` };
  }
  return { parts: [text], note: "未发现明显分隔，按 1 条处理" };
}

export function splitText(raw: string, mode: SplitMode, sep: string, regex: string) {
  if (mode === "none") return { parts: raw.trim() ? [raw.trim()] : [], note: "不拆分" };
  if (mode === "auto") return splitAuto(raw);
  if (mode === "sep") {
    const s = sep || "、";
    const parts = raw.split(s).map((x) => x.trim()).filter(Boolean);
    return { parts, note: `按「${s}」拆分（${parts.length} 条）` };
  }
  try {
    const re = new RegExp(regex || "\\n");
    const parts = raw.split(re).map((x) => x.trim()).filter(Boolean);
    return { parts, note: `按正则拆分（${parts.length} 条）` };
  } catch {
    return { parts: [], note: "正则无效" };
  }
}