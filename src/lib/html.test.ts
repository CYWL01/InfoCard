import { describe, expect, it } from "vitest";
import { stripClipboardHeader, stripPlainHeader } from "./html";

describe("stripClipboardHeader — CF_HTML 头剥离", () => {
  it("标准注释标记：只取 Fragment 内正文", () => {
    const raw = '<html><body><!--StartFragment--><p>正文</p><!--EndFragment--></body></html>';
    expect(stripClipboardHeader(raw)).toBe('<p>正文</p>');
  });

  it("分行头字段 + SourceURL：保留 HTML 正文", () => {
    const raw = [
      "Version:1.0",
      "StartHTML:0000000100",
      "EndHTML:0000000200",
      "StartFragment:0000000150",
      "EndFragment:0000000180",
      "SourceURL:file:///C:/x/2_参会回执(1).doc",
      "<html><body><p>参会回执正文</p></body></html>",
    ].join("\r\n");
    expect(stripClipboardHeader(raw)).toBe("<html><body><p>参会回执正文</p></body></html>");
  });

  it("同行空格分隔头字段（截图形态）：只保留正文", () => {
    const raw = "Version:1.0 StartHTML:0000000228 EndHTML:0000031303 StartFragment:0000031085 EndFragment:0000031289 SourceURL:file:///C:/x/2_参会回执(1).doc 复制到网站";
    expect(stripClipboardHeader(raw)).toBe("复制到网站");
  });

  it("普通正文原样保留", () => {
    const raw = "今天天气不错，我们去公园散步吧。";
    expect(stripClipboardHeader(raw)).toBe(raw);
  });

  it("正文恰以单个 Version: 开头时不误剥", () => {
    const raw = "Version: 2.1 版本发布说明";
    expect(stripClipboardHeader(raw)).toBe(raw);
  });

  it("纯文本清洗保留内部换行", () => {
    const raw = "Version:1.0\nStartHTML:1\nEndHTML:2\n第一行\n第二行";
    expect(stripPlainHeader(raw)).toBe("第一行\n第二行");
  });
});
