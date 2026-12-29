import { describe, expect, it } from "vitest";
import { hitShapeFrame, type Shape } from "./annot";

const rect: Shape = { kind: "rect", x: 100, y: 100, w: 200, h: 100, color: "#FF3B30", width: 3 };
const ellipse: Shape = { kind: "ellipse", x: 100, y: 100, w: 200, h: 100, color: "#FF3B30", width: 3 };
const mosaic: Shape = { kind: "mosaic", x: 100, y: 100, w: 200, h: 100, block: 10 };

describe("hitShapeFrame：绘制工具下抓框线才移动，框内空白留给新建", () => {
  it("矩形的四条边线算命中（含 8px 容差）", () => {
    expect(hitShapeFrame(rect, 200, 100)).toBe(true); // 上边
    expect(hitShapeFrame(rect, 200, 200)).toBe(true); // 下边
    expect(hitShapeFrame(rect, 100, 150)).toBe(true); // 左边
    expect(hitShapeFrame(rect, 300, 150)).toBe(true); // 右边
    expect(hitShapeFrame(rect, 200, 95)).toBe(true); // 上边外 5px
    expect(hitShapeFrame(rect, 200, 93)).toBe(true); // 上边外 7px，仍在 8px 容差内
    expect(hitShapeFrame(rect, 200, 88)).toBe(false); // 上边外 12px，超出容差
  });

  it("矩形内部空白不命中（要能在里面继续画圆/写字）", () => {
    expect(hitShapeFrame(rect, 200, 150)).toBe(false);
    expect(hitShapeFrame(rect, 150, 130)).toBe(false);
    expect(hitShapeFrame(rect, 112, 112)).toBe(false); // 距两边都 >8px 的内角
  });

  it("矩形外部远处不命中", () => {
    expect(hitShapeFrame(rect, 200, 40)).toBe(false);
    expect(hitShapeFrame(rect, 20, 150)).toBe(false);
  });

  it("椭圆只有轮廓线算命中，内部不命中", () => {
    expect(hitShapeFrame(ellipse, 200, 100)).toBe(true); // 顶点
    expect(hitShapeFrame(ellipse, 100, 150)).toBe(true); // 左顶点
    expect(hitShapeFrame(ellipse, 200, 150)).toBe(false); // 中心
  });

  it("马赛克是实心块，整块都算可拖", () => {
    expect(hitShapeFrame(mosaic, 200, 150)).toBe(true);
    expect(hitShapeFrame(mosaic, 105, 105)).toBe(true);
    expect(hitShapeFrame(mosaic, 200, 30)).toBe(false);
  });

  it("箭头按线段命中，两侧远处不命中", () => {
    const arrow: Shape = { kind: "arrow", x1: 100, y1: 100, x2: 300, y2: 100, color: "#FF3B30", width: 3 };
    expect(hitShapeFrame(arrow, 200, 100)).toBe(true);
    expect(hitShapeFrame(arrow, 200, 160)).toBe(false);
  });

  it("画笔按笔迹命中，框中空白不命中", () => {
    const pen: Shape = {
      kind: "pen",
      points: [
        [100, 100],
        [200, 100],
        [300, 100],
      ],
      color: "#FF3B30",
      width: 3,
    };
    expect(hitShapeFrame(pen, 200, 100)).toBe(true);
    expect(hitShapeFrame(pen, 200, 160)).toBe(false);
  });
});
