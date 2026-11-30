import { describe, expect, it } from "vitest";
import {
  hasSuspiciousMath,
  parseOcrMarkdown,
  markdownToHtml,
  htmlToMarkdown,
} from "./ocr-richtext";

describe("hasSuspiciousMath · OCR 公式可疑检测", () => {
  it("识别 \[ / \( 旧定界符", () => {
    expect(hasSuspiciousMath(String.raw`\[ x^2 \]`)).toBe(true);
    expect(hasSuspiciousMath(String.raw`\( x \)`)).toBe(true);
  });
  it("正常 $$ 公式不报可疑", () => {
    expect(hasSuspiciousMath("$$x^2$$")).toBe(false);
  });
});

describe("parseOcrMarkdown · 公式块与表格", () => {
  it("独立 $$ 块识别为公式", () => {
    const blocks = parseOcrMarkdown("$$\\frac{a}{b}$$");
    expect(blocks.length).toBeGreaterThan(0);
    expect(JSON.stringify(blocks)).toContain("frac");
  });

  it("三行 $$ 合并为一个公式块", () => {
    const blocks = parseOcrMarkdown("$$\nx^2\n+ y\n$$");
    const mathBlocks = blocks.filter(
      (b): b is { type: "paragraph"; text: string } =>
        b.type === "paragraph" && b.text.includes("$$") && b.text.includes("x^2"),
    );
    expect(mathBlocks.length).toBe(1);
    expect(mathBlocks[0].text).toContain("+ y");
  });

  it("Markdown 表格解析为 table 块", () => {
    const blocks = parseOcrMarkdown("| a | b |\n| --- | --- |\n| 1 | 2 |");
    expect(blocks.some((b) => b.type === "table")).toBe(true);
  });
});

describe("markdownToHtml / htmlToMarkdown 往返", () => {
  it("公式标记在 HTML 中保留 data-latex", () => {
    const html = markdownToHtml("$$x^2$$");
    expect(html).toContain("data-latex");
  });
  it("普通段落往返不丢文字", () => {
    const html = markdownToHtml("第一段\n\n第二段");
    expect(html).toContain("第一段");
    expect(htmlToMarkdown(html)).toContain("第二段");
  });
});
