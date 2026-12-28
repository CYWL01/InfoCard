import { describe, expect, it } from "vitest";
import { canPinAsNote, extractNoteLinks } from "./note-pin";

describe("文字贴图 / 导出图片的短内容资格", () => {
  it("短文本（≤200 字且 ≤6 行）可以贴图/导出", () => {
    expect(canPinAsNote({ kind: "text", text: "短文本" })).toBe(true);
    expect(canPinAsNote({ kind: "rich", text: "a".repeat(200) })).toBe(true);
    expect(canPinAsNote({ kind: "rtf", text: "1\n2\n3\n4\n5\n6" })).toBe(true);
  });

  it("长文本、空文本、超过 6 行的文本不显示贴图按钮", () => {
    expect(canPinAsNote({ kind: "text", text: "a".repeat(201) })).toBe(false);
    expect(canPinAsNote({ kind: "text", text: "1\n2\n3\n4\n5\n6\n7" })).toBe(false);
    expect(canPinAsNote({ kind: "text", text: "   " })).toBe(false);
    expect(canPinAsNote({ kind: "text", snippet: "只有摘要也可以判断" })).toBe(true);
  });

  it("链接 / 网盘 / 邮箱 / 电话直接算短内容；文件、图片、代码、Token 不加贴图", () => {
    for (const kind of ["url", "netdisk", "email", "phone"]) {
      expect(canPinAsNote({ kind, text: "https://example.com/" + "x".repeat(300) })).toBe(true);
    }
    for (const kind of ["file", "image", "code", "code:rust", "token"]) {
      expect(canPinAsNote({ kind, text: "short" })).toBe(false);
    }
  });
});

describe("文字贴图里的可点击链接识别", () => {
  it("识别 http/https/ftp，去掉句末标点并去重", () => {
    const links = extractNoteLinks(
      "看这个 https://example.com/a，还有 http://foo.test/b?x=1。重复 https://example.com/a",
    );
    expect(links).toEqual(["https://example.com/a", "http://foo.test/b?x=1"]);
  });

  it("没有链接时返回空数组", () => {
    expect(extractNoteLinks("普通文本 123")).toEqual([]);
  });
});
