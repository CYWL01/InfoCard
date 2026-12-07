import { describe, it, expect } from "vitest";
import { collectDocUnits, applyDocUnits, docFingerprint } from "./docTranslate";

/** 造一份带合并单元格、列宽、列表、粗体、链接、代码的文档 */
function sampleDoc() {
  return {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "季度汇报" }] },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "根据" },
          { type: "text", text: "公司法", marks: [{ type: "bold" }] },
          { type: "text", text: "规定，详见" },
          {
            type: "text",
            text: "官网",
            marks: [{ type: "link", attrs: { href: "https://example.com" } }],
          },
          { type: "text", text: "。", },
        ],
      },
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [{ type: "paragraph", content: [{ type: "text", text: "第一项" }] }],
          },
          {
            type: "listItem",
            content: [{ type: "paragraph", content: [{ type: "text", text: "第二项" }] }],
          },
        ],
      },
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              {
                type: "tableHeader",
                attrs: { colspan: 2, rowspan: 1, colwidth: [120, 80] },
                content: [{ type: "paragraph", content: [{ type: "text", text: "合并表头" }] }],
              },
            ],
          },
          {
            type: "tableRow",
            content: [
              {
                type: "tableCell",
                attrs: { colspan: 1, rowspan: 1, colwidth: [120] },
                content: [{ type: "paragraph", content: [{ type: "text", text: "金额" }] }],
              },
              {
                type: "tableCell",
                attrs: { colspan: 1, rowspan: 1, colwidth: [80] },
                content: [
                  {
                    type: "paragraph",
                    content: [
                      { type: "text", text: "500" },
                      { type: "text", text: "万元", marks: [{ type: "bold" }] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: "codeBlock",
        attrs: { language: "ts" },
        content: [{ type: "text", text: "const a = 1;" }],
      },
    ],
  };
}

describe("结构化翻译：只换文字，不动骨架", () => {
  it("抽出的单元覆盖正文、列表项、表格单元格，且不含代码块", () => {
    const doc = sampleDoc();
    const { units } = collectDocUnits(doc);
    const texts = units.map((u) => u.text);
    expect(texts).toContain("季度汇报");
    expect(texts).toContain("第一项");
    expect(texts).toContain("金额");
    expect(texts).toContain("合并表头");
    // 链接文字单独成单元，href 不进单元
    expect(texts).toContain("官网");
    // 行内代码 / 代码块不参与翻译
    expect(texts).not.toContain("const a = 1;");
  });

  it("回填后结构指纹与原文完全一致（表格合并、列宽、表头都在）", () => {
    const doc = sampleDoc();
    const before = docFingerprint(doc);
    const { units } = collectDocUnits(doc);
    const translated = new Map(units.map((u) => [u.id, `T(${u.text})`] as [string, string]));
    const { doc: out } = applyDocUnits(doc, units, translated);
    expect(docFingerprint(out)).toBe(before);
  });

  it("回填后表格行列、合并属性、列表层级、链接 href 全部保留", () => {
    const doc = sampleDoc();
    const { units } = collectDocUnits(doc);
    const translated = new Map(units.map((u) => [u.id, `EN(${u.text})`] as [string, string]));
    const { doc: out } = applyDocUnits(doc, units, translated);

    const table = out.content.find((n: any) => n.type === "table");
    expect(table.content.length).toBe(2);
    expect(table.content[0].content.length).toBe(1);
    expect(table.content[0].content[0].type).toBe("tableHeader");
    expect(table.content[0].content[0].attrs.colspan).toBe(2);
    expect(table.content[0].content[0].attrs.colwidth).toEqual([120, 80]);
    expect(table.content[1].content.length).toBe(2);

    const list = out.content.find((n: any) => n.type === "bulletList");
    expect(list.content.length).toBe(2);
    expect(list.content[1].content[0].content[0].text).toBe("EN(第二项)");

    const para = out.content[1];
    const link = para.content.find((n: any) => n.marks?.some((m: any) => m.type === "link"));
    expect(link.text).toBe("EN(官网)");
    expect(link.marks[0].attrs.href).toBe("https://example.com");

    const code = out.content.find((n: any) => n.type === "codeBlock");
    expect(code.content[0].text).toBe("const a = 1;");
  });

  it("缺结果的单元保留原文，不产生空段落", () => {
    const doc = sampleDoc();
    const { units } = collectDocUnits(doc);
    const partial = new Map([[units[0].id, "Quarterly report"]]);
    const { doc: out, missing } = applyDocUnits(doc, units, partial);
    expect(missing.length).toBe(units.length - 1);
    const table = out.content.find((n: any) => n.type === "table");
    const cell = table.content[1].content[0];
    expect(cell.content[0].content[0].text).toBe("金额");
  });
});
