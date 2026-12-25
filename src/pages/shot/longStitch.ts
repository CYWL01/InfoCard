/**
 * 长截图定位：把实时帧匹配到「已拼接长图画布」里的绝对 Y 位置。
 *
 * 相比相邻帧比对，画布锚定有三个关键优势：
 *  1) 帧率低（~3-5fps）时滚轮一次可跨 100~300px，只要新帧与长图仍有 ≥15% 重叠就能找回绝对位置；
 *  2) 某帧没匹配上不会丢掉滚动量，下一帧仍可与上次锚点继续对齐；
 *  3) 新帧从 off 处覆盖写回长图，逐帧自愈微小误差，不会累积漂移。
 *
 * 特征：48 个水平分箱 ×（暗度 / 水平边缘 / 色彩），按「有内容的分箱」加权比较，
 * 避免列表页大面积白底把文字差异稀释掉；行代价用截尾均值（丢掉最差 25% 行），
 * 容忍吸顶栏、hover、光标闪烁等局部变化。
 * 粗搜（步长 3）→ 局部精搜（±4）→ 与「画面未动」基线及次优解比较，
 * 近似并列时用上一次滚动速度消歧，防止等高列表行的周期误匹配。
 */

const LONG_SIG_BINS = 48;
const LONG_INFO_THR = 1.0;
const LONG_ACTIVE_THR = 4.0;

interface RowSignature {
  /** [(row - y0) * BINS * 3 + bin] = 暗度 / 水平边缘 / 色彩，按列宽归一化 */
  sig: Float32Array;
  /** 每行信息量（边缘 + 0.4×暗度），纯白/纯色行接近 0 */
  info: Float32Array;
  y0: number;
  rows: number;
}

export function buildRowSignature(
  data: Uint8ClampedArray,
  w: number,
  y0: number,
  y1: number,
): RowSignature {
  const B = LONG_SIG_BINS;
  const rows = Math.max(0, y1 - y0);
  const sig = new Float32Array(rows * B * 3);
  const info = new Float32Array(rows);
  const binW = w / B;
  for (let r = 0; r < rows; r++) {
    const base = (y0 + r) * w * 4;
    const sbase = r * B * 3;
    let energy = 0;
    for (let bi = 0; bi < B; bi++) {
      const x0 = Math.floor(bi * binW);
      const x1 = Math.max(x0 + 1, Math.min(w, Math.floor((bi + 1) * binW)));
      let dark = 0;
      let edge = 0;
      let color = 0;
      for (let x = x0; x < x1; x++) {
        const i = base + x * 4;
        const R = data[i];
        const G = data[i + 1];
        const Bl = data[i + 2];
        const l = 0.299 * R + 0.587 * G + 0.114 * Bl;
        const j = base + Math.min(w - 1, x + 2) * 4;
        const l2 = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
        dark += Math.max(0, 190 - l);
        edge += Math.min(60, Math.abs(l2 - l));
        color += (Math.abs(R - G) + Math.abs(G - Bl) + Math.abs(R - Bl)) / 3;
      }
      const n = x1 - x0;
      const d = dark / n;
      const e = edge / n;
      sig[sbase + bi * 3] = d;
      sig[sbase + bi * 3 + 1] = e;
      sig[sbase + bi * 3 + 2] = color / n;
      energy += e + d * 0.4;
    }
    info[r] = energy / B;
  }
  return { sig, info, y0, rows };
}

export function locateFrameInCanvas(
  canvas: { data: Uint8ClampedArray; width: number; height: number },
  frame: { data: Uint8ClampedArray; width: number; height: number },
  anchor: number,
  hintShift: number,
): number | null {
  const w = Math.min(canvas.width, frame.width);
  const ch = canvas.height;
  const bh = frame.height;
  if (w < 16 || bh < 24 || ch < bh) return null;
  const B = LONG_SIG_BINS;

  // 单帧允许的最大滚动跨度：至少保留 15% 帧高（且 ≥48px）的重叠区用于定位
  const minOverlap = Math.max(48, Math.floor(bh * 0.15));
  const maxAdvance = Math.min(bh - minOverlap, Math.floor(bh * 0.88));
  const maxRetract = Math.min(anchor, Math.floor(bh * 0.88));
  const lo = Math.max(0, anchor - maxRetract);
  const hi = anchor + maxAdvance;

  // 只计算搜索窗口内的画布行指纹，避免长图变高后每帧都扫全图
  const F = buildRowSignature(frame.data, w, 0, bh);
  const C = buildRowSignature(canvas.data, w, lo, ch);

  const costAt = (off: number, rowStep: number): number => {
    const rEnd = Math.min(bh, ch - off);
    if (rEnd < minOverlap) return Number.POSITIVE_INFINITY;
    const costs: number[] = [];
    for (let r = 0; r < rEnd; r += rowStep) {
      const cr = off + r;
      if (F.info[r] <= LONG_INFO_THR && C.info[cr - lo] <= LONG_INFO_THR) continue;
      const fi = r * B * 3;
      const ci = (cr - lo) * B * 3;
      let sum = 0;
      let active = 0;
      for (let bi = 0; bi < B; bi++) {
        const a = fi + bi * 3;
        const b = ci + bi * 3;
        if (F.sig[a] + F.sig[a + 1] + C.sig[b] + C.sig[b + 1] <= LONG_ACTIVE_THR) continue;
        active++;
        sum += Math.abs(F.sig[a] - C.sig[b]);
        sum += 0.6 * Math.abs(F.sig[a + 1] - C.sig[b + 1]);
        sum += 0.3 * Math.abs(F.sig[a + 2] - C.sig[b + 2]);
      }
      costs.push(active > 0 ? sum / active : 0);
    }
    if (costs.length < 8) return Number.POSITIVE_INFINITY;
    costs.sort((a, b) => a - b);
    const keep = Math.max(1, Math.floor(costs.length * 0.75));
    let s = 0;
    for (let i = 0; i < keep; i++) s += costs[i];
    return s / keep;
  };

  const coarse: Array<{ off: number; cost: number }> = [];
  for (let off = lo; off <= hi; off += 3) {
    const c = costAt(off, 3);
    if (Number.isFinite(c)) coarse.push({ off, cost: c });
  }
  if (!coarse.some((c) => c.off === anchor)) {
    const c = costAt(anchor, 3);
    if (Number.isFinite(c)) coarse.push({ off: anchor, cost: c });
  }
  coarse.sort((a, b) => a.cost - b.cost);
  const fine: Array<{ off: number; cost: number }> = [];
  const seen = new Set<number>();
  for (const cand of coarse.slice(0, 6)) {
    for (let off = Math.max(lo, cand.off - 4); off <= Math.min(hi, cand.off + 4); off++) {
      if (seen.has(off)) continue;
      seen.add(off);
      const c = costAt(off, 1);
      if (Number.isFinite(c)) fine.push({ off, cost: c });
    }
  }
  if (!fine.length) return null;
  fine.sort((a, b) => a.cost - b.cost);
  const best = fine[0];
  if (best.cost > 22) return null;

  // 近似并列时用速度先验或「最小位移」消歧，避免等高行的周期误匹配
  let chosen = best;
  let priorResolved = false;
  // 仅在代价几乎相同（<5% 或 <0.02）时才交给速度先验，避免先验压过明显更优的匹配
  const tieTol = Math.min(0.5, Math.max(0.02, best.cost * 0.05));
  const near = fine.filter((f) => f.cost <= best.cost + tieTol && Math.abs(f.off - best.off) >= 6);
  if (near.length > 0) {
    const pool = [best, ...near];
    if (Math.abs(hintShift) >= 8) {
      const predicted = anchor + hintShift;
      pool.sort((a, b) => Math.abs(a.off - predicted) - Math.abs(b.off - predicted));
      priorResolved = Math.abs(pool[0].off - predicted) <= Math.max(30, Math.floor(bh * 0.08));
    } else {
      pool.sort((a, b) => Math.abs(a.off - anchor) - Math.abs(b.off - anchor));
    }
    chosen = pool[0];
  }
  const second = fine.find((f) => Math.abs(f.off - chosen.off) >= 6);
  if (chosen.off !== anchor) {
    const baseCost = costAt(anchor, 1);
    // 必须明显优于「画面未动」基线，且优于次优解，才接受滚动
    if (!Number.isFinite(baseCost) || chosen.cost > baseCost - 1.5) return null;
    // 速度先验明确指向该候选时，允许近似并列的周期行（内容完全重复）
    if (!priorResolved && second) {
      const distinctive = chosen.cost < second.cost * 0.72 || chosen.cost + 0.8 < second.cost;
      if (!distinctive) return null;
    }
    if (priorResolved && second && chosen.cost > second.cost + 2.0) return null;
  }
  return chosen.off;
}
