/**
 * 表格边框统一格式：`{width}px {style} {color}`，例如 `1.5px dashed #007AFF`。
 * 编辑器属性（data-bd-*）、HTML 导出、DOCX 导出共用同一套解析，保证所见即所得。
 */
export type BorderSide4 = "top" | "right" | "bottom" | "left";
export type BorderStyleName = "solid" | "dashed" | "dotted" | "double" | "none";
export type CellBorders = Partial<Record<BorderSide4, string>>;

export const BORDER_SIDES: BorderSide4[] = ["top", "right", "bottom", "left"];

export function formatBorder(width: number, style: BorderStyleName, color: string): string {
  if (style === "none") return "none";
  return `${width}px ${style} ${color}`;
}

export function parseBorder(value: string | null | undefined): {
  width: number;
  style: BorderStyleName;
  color: string;
} | null {
  if (!value) return null;
  const s = value.trim();
  if (s === "none" || s === "hidden") return { width: 0, style: "none", color: "#d9e2dc" };
  // 兼容旧的 `2px #111827` 格式（无 style）
  const m = /^([\d.]+)px(?:\s+(solid|dashed|dotted|double|none))?(?:\s+(#[0-9a-fA-F]{3,8}|rgba?\([^)]*\)))?$/.exec(s);
  if (!m) return null;
  return {
    width: Number(m[1]) || 1,
    style: (m[2] as BorderStyleName) || "solid",
    color: m[3] || "#d9e2dc",
  };
}

/** 任意 CSS 颜色转 docx 需要的 6 位十六进制（不带 #），失败回退 000000 */
export function borderColorHex(color: string): string {
  const c = color.trim();
  if (/^#[0-9a-fA-F]{3}$/.test(c)) {
    return (c[1] + c[1] + c[2] + c[2] + c[3] + c[3]).toUpperCase();
  }
  if (/^#[0-9a-fA-F]{6,8}$/.test(c)) return c.slice(1, 7).toUpperCase();
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c);
  if (rgb) {
    return [rgb[1], rgb[2], rgb[3]]
      .map((v) => Math.max(0, Math.min(255, Number(v))).toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();
  }
  return "000000";
}

/** CSS 颜色转 #RRGGBB（供 color input 与底色使用） */
export function toHexColor(color: string, fallback = "#007AFF"): string {
  const c = color.trim();
  if (/^#[0-9a-fA-F]{3}$/.test(c)) return `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}`.toLowerCase();
  if (/^#[0-9a-fA-F]{6,8}$/.test(c)) return `#${c.slice(1, 7)}`.toLowerCase();
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c);
  if (rgb) {
    return `#${[rgb[1], rgb[2], rgb[3]]
      .map((v) => Math.max(0, Math.min(255, Number(v))).toString(16).padStart(2, "0"))
      .join("")}`;
  }
  return fallback;
}
