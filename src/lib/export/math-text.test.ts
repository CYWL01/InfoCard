import { describe, expect, it } from "vitest";
import { mathToPlainText } from "./math-text";

describe("mathToPlainText · Excel/CSV/TXT 公式转可读文本", () => {
  it("上标与下标转成 Unicode", () => {
    expect(mathToPlainText("x^2+y_1")).toBe("x²+y₁");
  });

  it("希腊字母与常见运算符可读化", () => {
    const out = mathToPlainText(String.raw`\alpha + \beta`);
    expect(out).not.toContain(String.raw`\alpha`);
    expect(out.length).toBeGreaterThan(0);
  });

  it("空串不抛错", () => {
    expect(mathToPlainText("")).toBe("");
  });
});
