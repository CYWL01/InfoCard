/**
 * 手写公式的“分行识别”适配层。
 *
 * ink-on / CoMER 模型按单行公式训练，整幅多行笔迹会被缩放成 128px 高的一张图，
 * 行与行互相干扰（方程组会被识别成乱串）。这里在送模型之前先按垂直投影把笔迹
 * 切成单行，并识别最左侧越跨多行的花括号，识别后拼成 cases / aligned 环境。
 */
import type { Stroke } from "ink-on/core";

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function bboxOfStroke(stroke: Stroke): BBox | null {
  if (!stroke.points.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of stroke.points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

function bboxOfStrokes(strokes: Stroke[]): BBox | null {
  let result: BBox | null = null;
  for (const s of strokes) {
    const b = bboxOfStroke(s);
    if (!b) continue;
    if (!result) { result = { ...b }; continue; }
    result.minX = Math.min(result.minX, b.minX);
    result.minY = Math.min(result.minY, b.minY);
    result.maxX = Math.max(result.maxX, b.maxX);
    result.maxY = Math.max(result.maxY, b.maxY);
  }
  return result;
}

/**
 * 按 y 轴投影的空白间隙分行。
 * 分数/根号的笔画在垂直方向连续（分数线/根号横线连接上下），不会被切开；
 * 方程组两行之间有明显空白，会被切开。
 */
function splitByVerticalGaps(strokes: Stroke[], totalH: number, hasBrace: boolean): Stroke[][] {
  let candidates: Array<{ cut: number; gap: number }> = [];

  if (hasBrace) {
    // 有左侧花括号 = 用户明确在写方程组：按笔画中心的纵向跳变切行。
    // 同一行内上下标/等号的中心差较小，不会误切；行间中心差明显。
    const sorted = strokes
      .map((s) => {
        const b = bboxOfStroke(s)!;
        return { s, cy: (b.minY + b.maxY) / 2 };
      })
      .sort((a, b) => a.cy - b.cy);
    const threshold = Math.max(50, totalH * 0.18);
    for (let i = 1; i < sorted.length; i++) {
      const diff = sorted[i].cy - sorted[i - 1].cy;
      if (diff >= threshold) {
        candidates.push({ cut: (sorted[i].cy + sorted[i - 1].cy) / 2, gap: diff });
      }
    }
  } else {
    // 无花括号时保守处理：只有非常大的垂直空白才认为是多行，
    // 宁可不切（退化为原单行识别），也不要把分数/上下标切碎。
    const intervals = strokes
      .map((s) => bboxOfStroke(s))
      .filter((b): b is BBox => b !== null)
      .map((b) => [b.minY, b.maxY] as const)
      .sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const [start, end] of intervals) {
      const last = merged[merged.length - 1];
      if (last && start <= last[1] + 2) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    const minGap = Math.max(50, totalH * 0.25);
    for (let i = 1; i < merged.length; i++) {
      const gap = merged[i][0] - merged[i - 1][1];
      if (gap >= minGap) candidates.push({ cut: (merged[i - 1][1] + merged[i][0]) / 2, gap });
    }
  }

  // 方程组最多 4 行，只保留跳变最大的 3 个切点
  if (candidates.length > 3) candidates = candidates.sort((a, b) => b.gap - a.gap).slice(0, 3);
  const cuts = candidates.map((c) => c.cut).sort((a, b) => a - b);
  if (!cuts.length) return [strokes];

  // N 个切分点产生 N+1 组（最后一组在末切点之后）
  const rows: Stroke[][] = Array.from({ length: cuts.length + 1 }, () => []);
  for (const s of strokes) {
    const b = bboxOfStroke(s);
    if (!b) continue;
    const centerY = (b.minY + b.maxY) / 2;
    let idx = cuts.findIndex((cut) => centerY < cut);
    if (idx < 0) idx = cuts.length;
    rows[idx].push(s);
  }
  return rows.filter((row) => row.length > 0);
}

/** 检测最左侧跨越多行的花括号笔迹（方程组标记） */
function isLeftBrace(stroke: Stroke, all: BBox, totalW: number, totalH: number): boolean {
  const b = bboxOfStroke(stroke);
  if (!b) return false;
  const w = b.maxX - b.minX;
  const h = b.maxY - b.minY;
  const centerX = (b.minX + b.maxX) / 2;
  return h > totalH * 0.55
    && w < Math.max(24, totalW * 0.18)
    && centerX < all.minX + totalW * 0.25;
}

/**
 * 把整幅手写笔迹切成若干行，并识别左侧花括号。
 * 返回 rows === 1 时保持原识别流程，rows > 1 时逐行识别再拼装。
 */
export function splitHandwriting(strokes: Stroke[]): { rows: Stroke[][]; hasLeftBrace: boolean } {
  const valid = strokes.filter((s) => s.points.length >= 2);
  const all = bboxOfStrokes(valid);
  if (!all || valid.length === 0) return { rows: [strokes], hasLeftBrace: false };

  const totalW = all.maxX - all.minX;
  const totalH = all.maxY - all.minY;
  const braces = valid.filter((s) => isLeftBrace(s, all, totalW, totalH));
  // 花括号单独一笔时，剩余内容为空，按原样识别
  const bracesSet = new Set(braces);
  const content = valid.filter((s) => !bracesSet.has(s));
  if (content.length === 0) return { rows: [valid], hasLeftBrace: false };

  const rows = splitByVerticalGaps(content, totalH, braces.length > 0);
  return { rows, hasLeftBrace: braces.length > 0 && rows.length > 1 };
}

/**
 * 去掉模型逐 token 输出带来的空格：x _ { 2 } → x_{2}。
 *
 * 另外修复一类高频误识别：手写下标 1 形似逗号/句点，CoMER 会把它读成标点，
 * 例如 "y _ { 1 } = x , + 2"。只在「单个字母 + 标点 + 运算符」这种数学上
 * 不可能出现合法标点的上下文回填 _{1}，f(x, y) 这类合法逗号不会被改动。
 */
export function normalizeRecognizedLatex(latex: string): string {
  const compact = latex
    .replace(/\s*([{}_^])\s*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return compact.replace(
    /([A-Za-z])\s*[,;.，。、]\s*(?=[+\-=<>\\])/g,
    (_whole, letter: string) => `${letter}_{1}`,
  );
}

/** 把逐行识别结果拼成最终 LaTeX（多行用 cases / aligned） */
export function assembleRecognizedLatex(rows: string[], hasLeftBrace: boolean): string {
  const cleaned = rows
    .map((row) => normalizeRecognizedLatex(row))
    .map((row) => (hasLeftBrace ? row.replace(/^\|\s*/, "") : row))
    .filter(Boolean);
  if (cleaned.length === 0) return "";
  if (cleaned.length === 1) return cleaned[0];
  const body = cleaned.join(" \\\\ ");
  return hasLeftBrace
    ? `\\begin{cases} ${body} \\end{cases}`
    : `\\begin{aligned} ${body} \\end{aligned}`;
}

/** 放大/还原画布时等比缩放笔迹坐标与线宽 */
export function scaleStrokes(strokes: Stroke[], sx: number, sy: number): Stroke[] {
  return strokes.map((s) => ({
    ...s,
    lineWidth: Math.max(2, s.lineWidth * Math.min(sx, sy)),
    points: s.points.map((p) => ({ x: p.x * sx, y: p.y * sy })),
  }));
}
