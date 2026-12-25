import { describe, expect, it } from "vitest";
import { locateFrameInCanvas } from "./longStitch";

const W = 1167;
const BH = 555;
const ROW_H = 76;

/** 造一张「即时设计插件列表」风格的图：大量白底 + 等高行 + 图标/文字/按钮，行内容各不相同 */
function drawListPage(rows: number, noise = 0): Uint8ClampedArray {
  const h = rows * ROW_H;
  const d = new Uint8ClampedArray(W * h * 4);
  d.fill(255);
  const put = (x: number, y: number, w: number, hh: number, r: number, g: number, b: number) => {
    for (let yy = y; yy < Math.min(h, y + hh); yy++) {
      for (let xx = x; xx < Math.min(W, x + w); xx++) {
        const i = (yy * W + xx) * 4;
        d[i] = r;
        d[i + 1] = g;
        d[i + 2] = b;
        d[i + 3] = 255;
      }
    }
  };
  for (let row = 0; row < rows; row++) {
    const y = row * ROW_H;
    // 行分隔线
    put(0, y + ROW_H - 1, W, 1, 232, 232, 232);
    // 左侧彩色图标
    const c = (row * 67 + 30) % 200;
    put(20, y + 16, 40, 40, c, 90 + ((row * 31) % 130), 200 - c);
    // 标题：长度随行变化
    put(80, y + 18, 90 + ((row * 43) % 210), 9, 30, 30, 30);
    // 副标题
    put(80, y + 42, 140 + ((row * 71) % 260), 6, 140, 140, 140);
    // 开发者头像 + 名字
    put(470, y + 26, 18, 18, 60 + ((row * 53) % 150), 120, 160);
    put(500, y + 29, 45 + ((row * 29) % 55), 7, 40, 40, 40);
    // 两个数字列
    put(660, y + 28, 20 + ((row * 17) % 25), 7, 50, 50, 50);
    put(855, y + 28, 12 + ((row * 13) % 18), 7, 50, 50, 50);
    // 右侧安装按钮
    put(1060, y + 20, 75, 28, 0, 120, 255);
    put(1078, y + 30, 38, 8, 255, 255, 255);
  }
  if (noise > 0) {
    let seed = 12345;
    for (let i = 0; i < d.length; i += 4) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const n = ((seed >> 16) % (noise * 2 + 1)) - noise;
      for (let k = 0; k < 3; k++) d[i + k] = Math.max(0, Math.min(255, d[i + k] + n));
    }
  }
  return d;
}

function sliceFrame(doc: Uint8ClampedArray, docH: number, y: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(W * BH * 4);
  for (let r = 0; r < BH; r++) {
    const src = (y + r) * W * 4;
    out.set(doc.subarray(src, src + W * 4), r * W * 4);
  }
  return out;
}

/** 模拟一次完整长截图采集：返回每一帧定位到的绝对偏移（null 表示未匹配） */
function simulate(offsets: number[], noise = 0) {
  const docH = 3000;
  const doc = drawListPage(Math.ceil(docH / ROW_H), noise);
  let anchor = 0;
  let hint = 0;
  let canvas = sliceFrame(doc, docH, 0); // 首帧基线
  const results: Array<number | null> = [0];
  for (const y of offsets) {
    const frame = sliceFrame(doc, docH, y);
    const off = locateFrameInCanvas(
      { data: canvas, width: W, height: canvas.length / (W * 4) },
      { data: frame, width: W, height: BH },
      anchor,
      hint,
    );
    results.push(off);
    if (off !== null) {
      const delta = off - anchor;
      const newH = off + BH;
      const merged = new Uint8ClampedArray(W * newH * 4);
      merged.set(canvas.subarray(0, Math.min(canvas.length, merged.length)), 0);
      merged.set(frame, off * W * 4);
      canvas = merged;
      anchor = off;
      hint = delta;
    }
  }
  return { results, canvas, anchor, doc };
}

describe("长截图画布锚定定位", () => {
  it("快速向下滚动（单帧跨 2~4 行）也能准确定位，不漏行不错位", () => {
    const offsets = [76, 152, 300, 490, 720, 960, 1210, 1480, 1720];
    const { results } = simulate(offsets, 3);
    expect(results).toEqual([0, ...offsets]);
  });

  it("向上回退与静止帧处理正确", () => {
    const offsets = [228, 380, 380, 380, 260, 120, 45, 300, 520];
    const { results } = simulate(offsets, 3);
    expect(results).toEqual([0, ...offsets]);
  });

  it("等高重复行（周期 aliasing）时不发生整周期误跳", () => {
    // 周期 8 行 = 608px，接近一帧高，是最容易误判成 0 位移的场景
    const docH = 3000;
    const base = drawListPage(8, 2);
    const doc = new Uint8ClampedArray(W * docH * 4);
    for (let y = 0; y < docH; y += base.length / (W * 4)) {
      doc.set(base.subarray(0, Math.min(base.length, (docH - y) * W * 4)), y * W * 4);
    }
    let anchor = 0;
    let hint = 0;
    let canvas = sliceFrame(doc, docH, 0);
    for (const y of [80, 170, 260, 380, 500, 640, 780]) {
      const frame = sliceFrame(doc, docH, y);
      const off = locateFrameInCanvas(
        { data: canvas, width: W, height: canvas.length / (W * 4) },
        { data: frame, width: W, height: BH },
        anchor,
        hint,
      );
      expect(off).toBe(y);
      const delta = (off ?? anchor) - anchor;
      const newH = (off ?? anchor) + BH;
      const merged = new Uint8ClampedArray(W * newH * 4);
      merged.set(canvas.subarray(0, Math.min(canvas.length, merged.length)), 0);
      merged.set(frame, (off ?? anchor) * W * 4);
      canvas = merged;
      anchor = off ?? anchor;
      hint = delta;
    }
  });

  it("拼接出的长图每一行都与原页面逐像素一致", () => {
    const offsets = [76, 190, 330, 470, 650, 880, 1100];
    const { canvas, anchor, doc } = simulate(offsets, 0);
    expect(anchor).toBe(offsets[offsets.length - 1]);
    // 抽查长图顶部、中部、底部各一整行
    for (const y of [0, 152, 400, 760, anchor + BH - 10]) {
      const got = canvas.subarray(y * W * 4, (y + 1) * W * 4);
      const want = doc.subarray(y * W * 4, (y + 1) * W * 4);
      expect(Array.from(got)).toEqual(Array.from(want));
    }
  });
});
