/**
 * 内置水印资源：InfoCard 徽标（SVG 矢量源，随前端打包）。
 *
 * - 只有两个源文件：带副标「截图信息标注工具」（默认）、不带副标（纯标记 + 字标）。
 * - 反白不单独存文件：徽标是单色矢量，绘制时用 canvas `source-in` 现上色（见 annot.ts
 *   的 tintWatermarkImage），所以「自动 / 深墨 / 白色」三档共用一个源，资源库不会膨胀。
 * - 单色、文字已转曲，不依赖任何字体授权；放大到任意尺寸都不会糊。
 * - 与设置窗口资源库同构（WatermarkAsset / kind: "image"），由 listWatermarks 统一前置，
 *   截图、贴图、设置页看到的是同一份列表，不需要各处再拼。
 * - id 以 "builtin:" 前缀区分：不可重命名 / 删除，也不占用用户数据目录。
 */
import type { WatermarkAsset } from "../types";
import badgeUrl from "../assets/brand/watermark/wm-badge.svg";
import badgePlainUrl from "../assets/brand/watermark/wm-badge-plain.svg";

export const WM_BUILTIN_BADGE_ID = "builtin:badge";
export const WM_BUILTIN_BADGE_PLAIN_ID = "builtin:badge-plain";

/** 内置徽标的墨色（单色品牌灰）与反白色 */
export const WM_INK = "#3A3D42";
export const WM_WHITE = "#FFFFFF";

/** 水印颜色三档 */
export type WatermarkTone = "auto" | "ink" | "white";

/**
 * 三档 → 实际颜色。auto 的判据是底图（水印覆盖区域）的平均相对亮度：
 * 分界取白与深墨 WCAG 对比度相等的点（≈0.268），与 annot.ts 的 WM_TONE_SPLIT 一致。
 */
export function toneColor(tone: WatermarkTone | undefined, luminance: number): string | undefined {
  if (tone === "ink") return WM_INK;
  if (tone === "white") return WM_WHITE;
  if (tone === "auto") return luminance < 0.268 ? WM_WHITE : WM_INK;
  return undefined;
}

/** 内置资源（顺序即展示顺序，第一个是出厂默认） */
export const BUILTIN_WATERMARKS: WatermarkAsset[] = [
  {
    id: WM_BUILTIN_BADGE_ID,
    name: "InfoCard 徽标",
    kind: "image",
    data_url: badgeUrl,
  },
  {
    id: WM_BUILTIN_BADGE_PLAIN_ID,
    name: "InfoCard 徽标（无副标）",
    kind: "image",
    data_url: badgePlainUrl,
  },
];

export function isBuiltinWatermarkId(id: string | null | undefined): boolean {
  return !!id && BUILTIN_WATERMARKS.some((a) => a.id === id);
}

/** 只有内置单色矢量可以自动/手动换色；用户自制图片原样贴 */
export function canTintWatermark(id: string | null | undefined): boolean {
  return isBuiltinWatermarkId(id);
}

/** 设置里的 default_watermark_id：空字符串是历史默认值，等同于内置带副标徽标 */
export function normalizeDefaultWatermarkId(id: string | null | undefined): string {
  if (!id || !id.trim()) return WM_BUILTIN_BADGE_ID;
  // 旧版本把反白存成了独立资源，现在合并成同一枚 + tone
  if (id.startsWith("builtin:badge-inverse")) return WM_BUILTIN_BADGE_ID;
  return id;
}

/** 内置 + 用户资源，供 listWatermarks 统一返回 */
export function withBuiltinWatermarks(list: WatermarkAsset[]): WatermarkAsset[] {
  const ids = new Set(list.map((a) => a.id));
  return [...BUILTIN_WATERMARKS.filter((b) => !ids.has(b.id)), ...list];
}
