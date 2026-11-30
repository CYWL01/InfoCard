import { describe, it, expect } from "vitest";
import { formatBytes, formatBytesApprox } from "./format-bytes";

describe("formatBytes", () => {
  it("0 与非法值都归零", () => {
    expect(formatBytes(0).text).toBe("0 B");
    expect(formatBytes(-5).text).toBe("0 B");
    expect(formatBytes(NaN).text).toBe("0 B");
  });

  it("字节区间不换算", () => {
    expect(formatBytes(1).text).toBe("1 B");
    expect(formatBytes(58).text).toBe("58 B");
    expect(formatBytes(1023).text).toBe("1023 B");
  });

  it("1024 边界进入 KB", () => {
    expect(formatBytes(1024).text).toBe("1.0 KB");
    expect(formatBytes(1536).text).toBe("1.5 KB");
  });

  it("MB 与 GB 边界", () => {
    expect(formatBytes(1024 * 1024).text).toBe("1.0 MB");
    expect(formatBytes(2 * 1024 * 1024).text).toBe("2.0 MB");
    expect(formatBytes(1024 * 1024 * 1024).text).toBe("1.0 GB");
    expect(formatBytes(1536 * 1024 * 1024).text).toBe("1.5 GB");
  });

  it("超大值封顶在 GB", () => {
    expect(formatBytes(1024 * 1024 * 1024 * 1024).unit).toBe("GB");
  });

  it("digits 可配置为 0", () => {
    expect(formatBytes(1536, 0).text).toBe("2 KB");
  });

  it("约数前缀", () => {
    expect(formatBytesApprox(2 * 1024 * 1024)).toBe("约 2.0 MB");
  });
});
