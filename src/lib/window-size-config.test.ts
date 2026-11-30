import { describe, it, expect } from "vitest";
import type { Settings } from "../types";
import {
  ALL_SIZE_STATES,
  DEFAULT_SIZE,
  W_MIN,
  W_MAX,
  H_MIN,
  H_MAX,
  validateSize,
  explicitSizeFromSettings,
  effectiveSize,
  sizeToPatch,
} from "./window-size-config";

describe("window-size-config", () => {
  it("三态默认值与 setNarrow/setWide 默认一致", () => {
    expect(DEFAULT_SIZE.clipboard).toEqual({ w: 400, h: 808 });
    expect(DEFAULT_SIZE.infocard_narrow).toEqual({ w: 400, h: 808 });
    expect(DEFAULT_SIZE.infocard_wide).toEqual({ w: 1180, h: 800 });
    expect(ALL_SIZE_STATES).toEqual(["clipboard", "infocard_narrow", "infocard_wide"]);
  });

  it("validateSize 合法值规整为整数", () => {
    expect(validateSize(400, 808)).toEqual({ w: 400, h: 808 });
    expect(validateSize(400.6, 807.4)).toEqual({ w: 401, h: 807 });
  });

  it("validateSize 边界值通过", () => {
    expect(validateSize(W_MIN, H_MIN)).toEqual({ w: W_MIN, h: H_MIN });
    expect(validateSize(W_MAX, H_MAX)).toEqual({ w: W_MAX, h: H_MAX });
  });

  it("validateSize 越界/非法返回 null", () => {
    expect(validateSize(W_MIN - 1, 808)).toBeNull();
    expect(validateSize(W_MAX + 1, 808)).toBeNull();
    expect(validateSize(400, H_MIN - 1)).toBeNull();
    expect(validateSize(400, H_MAX + 1)).toBeNull();
    expect(validateSize(Number.NaN, 808)).toBeNull();
    expect(validateSize(Infinity, 808)).toBeNull();
    expect(validateSize("400" as unknown as number, 808)).toBeNull();
    expect(validateSize(400, undefined)).toBeNull();
  });

  it("explicitSizeFromSettings 三态字段各自读取、互不串值", () => {
    const s = {
      clipboard_w: 500, clipboard_h: 900,
      infocard_narrow_w: 420, infocard_narrow_h: 820,
      infocard_wide_w: 1280, infocard_wide_h: 860,
    } as Partial<Settings>;
    expect(explicitSizeFromSettings(s, "clipboard")).toEqual({ w: 500, h: 900 });
    expect(explicitSizeFromSettings(s, "infocard_narrow")).toEqual({ w: 420, h: 820 });
    expect(explicitSizeFromSettings(s, "infocard_wide")).toEqual({ w: 1280, h: 860 });
  });

  it("explicitSizeFromSettings 缺省/半字段/非法返回 null", () => {
    expect(explicitSizeFromSettings(null, "clipboard")).toBeNull();
    expect(explicitSizeFromSettings({}, "clipboard")).toBeNull();
    expect(explicitSizeFromSettings({ clipboard_w: 500 }, "clipboard")).toBeNull();
    expect(explicitSizeFromSettings({ clipboard_w: 100, clipboard_h: 808 }, "clipboard")).toBeNull();
  });

  it("effectiveSize 显式优先、缺省回退默认值", () => {
    expect(effectiveSize({ clipboard_w: 500, clipboard_h: 900 }, "clipboard")).toEqual({ w: 500, h: 900 });
    expect(effectiveSize({}, "infocard_wide")).toEqual(DEFAULT_SIZE.infocard_wide);
  });

  it("sizeToPatch 生成正确平铺字段，null 时用默认值", () => {
    expect(sizeToPatch("clipboard", { w: 500, h: 900 })).toEqual({ clipboard_w: 500, clipboard_h: 900 });
    expect(sizeToPatch("infocard_narrow", { w: 420, h: 820 })).toEqual({ infocard_narrow_w: 420, infocard_narrow_h: 820 });
    expect(sizeToPatch("infocard_wide", null)).toEqual({ infocard_wide_w: 1180, infocard_wide_h: 800 });
  });
});
