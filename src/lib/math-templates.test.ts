import { describe, expect, it } from "vitest";
import katex from "katex";
import { adjustMathGrid, buildMathGrid, hasMathGrid } from "./math-templates";

describe("math grid templates", () => {
  it("builds arbitrary m×n matrices and renders cleanly with KaTeX", () => {
    const p34 = buildMathGrid("pmatrix", 3, 4);
    expect(p34).toContain("\\begin{pmatrix}");
    expect(p34.split("\\\\")).toHaveLength(3);
    expect(p34.split("\\\\")[0].split("&")).toHaveLength(4);
    const rendered = katex.renderToString(p34.replace(/\\placeholder\{\}/g, "\\phantom{0}"), {
      throwOnError: true,
      displayMode: true,
    });
    expect(rendered).toContain("katex");
  });

  it("builds system, cases, aligned, gathered, array environments", () => {
    expect(buildMathGrid("system", 3, 2)).toContain("\\left\\{\\begin{aligned}");
    expect(buildMathGrid("cases", 4, 2).split("\\\\")).toHaveLength(4);
    expect(buildMathGrid("gathered", 3, 4)).not.toContain("&");
    expect(buildMathGrid("array", 2, 3)).toContain("\\begin{array}{ccc}");
  });

  it("adds and removes rows/cols accurately including array column spec", () => {
    const arr = buildMathGrid("array", 2, 2, "x");
    const addCol = adjustMathGrid(arr, "addCol", "y");
    expect(addCol).toContain("\\begin{array}{ccc}");
    expect(addCol).toContain("x & x & y");

    const addRow = adjustMathGrid(addCol!, "addRow", "z");
    expect(addRow!.split("\\\\")).toHaveLength(3);

    const rmRow = adjustMathGrid(addRow!, "removeRow", "z");
    expect(rmRow!.split("\\\\")).toHaveLength(2);

    const rmCol = adjustMathGrid(rmRow!, "removeCol", "z");
    expect(rmCol).toContain("\\begin{array}{cc}");
  });

  it("preserves nested environments when splitting rows and columns", () => {
    const nested = "\\begin{aligned}A &= \\begin{pmatrix}1 & 2 \\\\ 3 & 4\\end{pmatrix} \\\\ B &= 5\\end{aligned}";
    // Outermost last closed env is aligned; nested pmatrix closes first so findEditableEnv picks aligned
    const expanded = adjustMathGrid(nested, "addRow", "x");
    expect(expanded).toContain("B &= 5 \\\\ x &= x");
  });

  it("detects editable grid environments and handles single-col gathered", () => {
    expect(hasMathGrid("a^2 + b^2")).toBe(false);
    expect(hasMathGrid(buildMathGrid("vmatrix", 2, 2))).toBe(true);
    const g = buildMathGrid("gathered", 2, 1, "a");
    expect(adjustMathGrid(g, "addCol", "b")).toBe(g);
    expect(adjustMathGrid(g, "addRow", "b")!.split("\\\\")).toHaveLength(3);
  });

  it("renders empty-slot matrices (after stripping placeholders) cleanly in KaTeX", () => {
    const m = buildMathGrid("bmatrix", 3, 3).replace(/\\placeholder\{\}/g, "");
    const html = katex.renderToString(m, { throwOnError: true, displayMode: true });
    expect(html).toContain("katex");
  });
});
