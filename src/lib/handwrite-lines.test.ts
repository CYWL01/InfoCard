import { describe, expect, it } from "vitest";
import type { Stroke } from "ink-on/core";
import {
  splitHandwriting,
  normalizeRecognizedLatex,
  assembleRecognizedLatex,
  scaleStrokes,
} from "./handwrite-lines";

const stroke = (x1: number, y1: number, x2: number, y2: number): Stroke => ({
  points: [{ x: x1, y: y1 }, { x: x2, y: y2 }],
  lineWidth: 3,
});

describe("splitHandwriting · 分行与左侧大括号", () => {
  it("两行方程组分成 2 行并识别左侧大括号", () => {
    const s = [
      stroke(50, 20, 50, 200),   // 大括号
      stroke(100, 40, 400, 40),
      stroke(100, 70, 400, 70),
      stroke(100, 150, 400, 150),
      stroke(100, 180, 400, 180),
    ];
    const r = splitHandwriting(s);
    expect(r.rows.length).toBe(2);
    expect(r.hasLeftBrace).toBe(true);
  });

  it("三行方程组分成 3 行", () => {
    const s = [
      stroke(50, 20, 50, 300),
      stroke(100, 40, 400, 40), stroke(100, 80, 400, 80),
      stroke(100, 150, 400, 150), stroke(100, 190, 400, 190),
      stroke(100, 260, 400, 260),
    ];
    expect(splitHandwriting(s).rows.length).toBe(3);
  });

  it("分数与紧凑单行不被误切", () => {
    const frac = [
      stroke(120, 40, 180, 40), stroke(110, 66, 190, 66),
      stroke(120, 76, 180, 76), stroke(200, 40, 260, 76),
    ];
    expect(splitHandwriting(frac).rows.length).toBe(1);
    expect(splitHandwriting([stroke(100, 40, 300, 40), stroke(100, 70, 300, 70)]).rows.length).toBe(1);
  });
});

describe("normalizeRecognizedLatex · 源码规范化", () => {
  it("去掉逐 token 空格", () => {
    expect(normalizeRecognizedLatex("x _ { 2 } + y")).toBe("x_{2}+ y");
  });

  it("下标 1 误识别为逗号时回填", () => {
    expect(normalizeRecognizedLatex("y _ { 1 } = x , + 2")).toContain("x_{1}");
  });

  it("合法的 f(x,y) 逗号与 2.5 小数点不被误改成下标", () => {
    expect(normalizeRecognizedLatex("f ( x , y )")).not.toContain("{1}");
    expect(normalizeRecognizedLatex("2 . 5 + x")).not.toContain("{1}");
  });
});

describe("assembleRecognizedLatex · 多行拼装", () => {
  const b = String.fromCharCode(92);
  it("有大括号拼成 cases", () => {
    const out = assembleRecognizedLatex(["x_{1}= y+2", "x_{2}= y+3"], true);
    expect(out).toContain(`${b}begin{cases}`);
    expect(out).toContain(`${b}${b}`); // 换行符
    expect(out).toContain(`${b}end{cases}`);
  });

  it("无大括号拼成 aligned", () => {
    const out = assembleRecognizedLatex(["a=b", "c=d"], false);
    expect(out).toContain(`${b}begin{aligned}`);
    expect(out).toContain(`${b}end{aligned}`);
  });
});

describe("scaleStrokes · 笔迹缩放", () => {
  it("按比例缩放坐标", () => {
    const out = scaleStrokes([stroke(10, 20, 30, 40)], 2, 0.5);
    expect(out[0].points[0]).toEqual({ x: 20, y: 10 });
    expect(out[0].points[1]).toEqual({ x: 60, y: 20 });
  });
});
