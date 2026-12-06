/**
 * 资料夹拆分逻辑（新建资料窗口使用）
 *
 * 判定顺序（一旦命中就返回，不再往下走）：
 *   1. 编号列表：1. / 1、 / （1） / ① / 一、  —— 编号是最强的结构信号
 *   2. 键值块：连续「标签：值」行视为同一条记录的多个字段，整块聚成一条
 *   3. 实体组：连续行都是手机号 / 身份证 / 银行卡 / 邮箱 / 链接 / 金额，一行一条
 *   4. 换行：普通多行，按行切
 *   5. 标点：只有切出来「碎片多且短」才当清单，否则视为一段话不拆
 *   6. 空格：只在条目短、数量多时切，避免把英文句子拆成单词
 *
 * 词库匹配（二十四节气 / 十二生肖）已于 2026-12 下线：它只对极少数列表有用，
 * 却会抢在换行、标点之前改判定，反而让常规粘贴结果不可预期。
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

/* ------------------------------------------------------------------ */
/* 结构识别                                                            */
/* ------------------------------------------------------------------ */

/** 键值行：短标签 + 冒号 + 值。标签不允许太长，否则会把正常句子误判成字段 */
const RE_KV = /^\s*([^\s：:]{1,12})\s*[:：]\s*(\S.*)$/;

/** 行首编号：1. 1、 1) （1） (1) ① 一、 十一、 */
const RE_NUM = /^\s*(?:\d{1,3}\s*[.、)）]|[（(]\s*\d{1,3}\s*[)）]|[①-⑳]|[一二三四五六七八九十]{1,3}\s*[、.．])/;

const RE_PHONE = /^1[3-9]\d{9}$/;
const RE_TEL = /^0\d{2,3}-?\d{7,8}$/;
const RE_ID = /^\d{17}[\dXx]$/;
const RE_BANK = /^\d{16,19}$/;
const RE_MAIL = /^[\w.+-]+@[\w-]+\.[\w.-]+$/;
const RE_URL = /^(?:https?:\/\/|www\.)\S+$/i;
const RE_MONEY = /^[¥￥$]?\s?\d{1,9}(?:[.,]\d{1,2})?\s*(?:元|万|块|美元)?$/;

/** 把一行归类成「可当独立条目」的实体类型；不是实体则返回 null */
function entityKind(line: string): string | null {
  const t = line.trim().replace(/^[·•\-*]\s*/, "");
  if (!t) return null;
  if (RE_PHONE.test(t)) return "phone";
  if (RE_ID.test(t)) return "id";
  if (RE_BANK.test(t)) return "bank";
  if (RE_TEL.test(t)) return "tel";
  if (RE_MAIL.test(t)) return "mail";
  if (RE_URL.test(t)) return "url";
  if (RE_MONEY.test(t)) return "money";
  return null;
}

const KIND_LABEL: Record<string, string> = {
  phone: "手机号",
  tel: "电话",
  id: "身份证号",
  bank: "银行卡号",
  mail: "邮箱",
  url: "链接",
  money: "金额",
};

/** 按编号切：每个编号开启一条，条目内部保留换行 */
function splitByNumbering(lines: string[]): string[] | null {
  const idx: number[] = [];
  lines.forEach((l, i) => {
    if (RE_NUM.test(l)) idx.push(i);
  });
  if (idx.length < 2) return null;
  const parts: string[] = [];
  for (let k = 0; k < idx.length; k++) {
    const start = idx[k];
    const end = k + 1 < idx.length ? idx[k + 1] : lines.length;
    const chunk = lines.slice(start, end).join("\n").trim();
    if (chunk) parts.push(chunk);
  }
  return parts.length > 1 ? parts : null;
}

/** 键值块：连续的「标签：值」行属于同一条记录 */
function splitByKvBlocks(lines: string[]): { parts: string[]; kvRatio: number } | null {
  const flags = lines.map((l) => RE_KV.test(l));
  const kvCount = flags.filter(Boolean).length;
  const nonEmpty = lines.filter((l) => l.trim()).length;
  if (!nonEmpty) return null;
  const kvRatio = kvCount / nonEmpty;
  if (kvCount < 2) return null;

  const parts: string[] = [];
  let buf: string[] = [];
  const flush = () => {
    const chunk = buf.join("\n").trim();
    if (chunk) parts.push(chunk);
    buf = [];
  };
  // 整段都是键值 → 一条记录，不切
  if (kvCount === nonEmpty) {
    return { parts: [lines.join("\n").trim()], kvRatio };
  }
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) {
      // 空行是天然的记录分隔
      flush();
      continue;
    }
    if (RE_KV.test(l)) {
      buf.push(l);
    } else {
      flush();
      buf.push(l);
    }
  }
  flush();
  return parts.length > 1 ? { parts, kvRatio } : null;
}

/** 实体列表：每行都是同类（或都是）可独立成条的实体 */
function splitByEntities(lines: string[]): string[] | null {
  const kinds = lines.map((l) => entityKind(l));
  if (kinds.some((k) => k === null)) return null;
  if (lines.length < 2) return null;
  return lines.map((l) => l.trim().replace(/^[·•\-*]\s*/, ""));
}

/** 按标点切，但跳过括号、引号内的分隔符 */
function splitByPunct(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let buf = "";
  const open = "（(【[《<“\"'「『";
  const close = "）)】]》>”\"'」』";
  for (const ch of text) {
    if (open.includes(ch)) depth++;
    else if (close.includes(ch)) depth = Math.max(0, depth - 1);
    if (depth === 0 && "、，,；;。／/|".includes(ch)) {
      if (buf.trim()) out.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

function splitAuto(raw: string): { parts: string[]; note: string } {
  const text = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!text) return { parts: [], note: "" };

  const lines = text.split("\n");
  const filled = lines.map((l) => l.trim()).filter(Boolean);

  // 1. 编号列表
  const byNum = splitByNumbering(lines);
  if (byNum) return { parts: byNum, note: `按编号拆分（${byNum.length} 条）` };

  // 2. 键值块
  const kv = splitByKvBlocks(lines);
  if (kv) {
    const fields = filled.filter((l) => RE_KV.test(l)).length;
    if (kv.parts.length === 1) {
      return { parts: kv.parts, note: `识别为 1 条记录的 ${fields} 个字段` };
    }
    return { parts: kv.parts, note: `按记录拆分（${kv.parts.length} 条）` };
  }

  // 3. 实体列表
  const byEntity = filled.length >= 2 ? splitByEntities(filled) : null;
  if (byEntity) {
    const kinds = Array.from(new Set(byEntity.map((l) => entityKind(l) ?? "")));
    const label = kinds.length === 1 ? KIND_LABEL[kinds[0]] ?? "同类内容" : "独立信息";
    return { parts: byEntity, note: `按${label}拆分（${byEntity.length} 条）` };
  }

  // 4. 普通多行
  if (filled.length > 1) return { parts: filled, note: `按换行拆分（${filled.length} 条）` };

  // 5. 标点：碎片多且短才算清单，否则当成一段话
  const cjk = splitByPunct(text);
  if (cjk.length >= 3 && cjk.every((p) => p.length <= 24)) {
    return { parts: cjk, note: `按标点拆分（${cjk.length} 条）` };
  }

  // 6. 空格：像清单才拆
  const spaces = text.split(/\s+/).filter(Boolean);
  if (spaces.length >= 4 && spaces.every((s) => s.length <= 8)) {
    return { parts: spaces, note: `按空格拆分（${spaces.length} 条）` };
  }

  if (cjk.length > 1) {
    return { parts: [text], note: "看起来是一段话，按 1 条处理" };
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