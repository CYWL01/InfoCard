import { mixedFontCss } from "../../lib/shotFonts";

export type ShadowStyle = {
  color: string;
  alpha: number;
  blur: number;
  offsetX: number;
  offsetY: number;
};

/** 文字样式（全部可选；undefined = 关闭） */
export type TextStyle = {
  bg?: string;
  bgAlpha: number;
  bgRadius: number;
  bgPadding: number;
  borderColor?: string;
  borderAlpha: number;
  borderWidth: number;
  borderRadius: number;
  outlineColor?: string;
  outlineAlpha: number;
  outlineWidth: number;
  shadow?: ShadowStyle;
};

/** 矩形/圆形样式 */
export type FillStyle = {
  fill?: string;
  fillAlpha: number;
  borderAlpha: number;
  shadow?: ShadowStyle;
};

export const DEFAULT_TEXT_STYLE: TextStyle = {
  bgAlpha: 1,
  bgRadius: 6,
  bgPadding: 6,
  borderAlpha: 1,
  borderWidth: 2,
  borderRadius: 6,
  outlineAlpha: 1,
  outlineWidth: 2,
};

export const DEFAULT_FILL_STYLE: FillStyle = {
  fillAlpha: 0.3,
  borderAlpha: 1,
};

export type Shape =
  | { kind: "pen"; points: [number, number][]; color: string; width: number }
  | {
      kind: "rect" | "ellipse";
      x: number;
      y: number;
      w: number;
      h: number;
      color: string;
      width: number;
      style?: FillStyle;
    }
  | {
      kind: "arrow";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      color: string;
      width: number;
    }
  | {
      kind: "text";
      x: number;
      y: number;
      text: string;
      color: string;
      size: number;
      /** 多行文本的换行宽度；缺省 = 单行 */
      w?: number;
      style?: TextStyle;
    }
  | {
      kind: "mosaic";
      x: number;
      y: number;
      w: number;
      h: number;
      block: number;
      /** 像素化或模糊；缺省 = 像素化 */
      mode?: "mosaic" | "blur";
    };

/** 水印：不属于标注图层，始终铺满当前截图选区（不可被拖动出框、无选区边框） */
export type WatermarkSpec = {
  text: string;
  size: number;
  color: string;
  alpha: number;
  /** 角度（度） */
  angle: number;
  gapX: number;
  gapY: number;
  mode: "tile" | "single";
  /** 图片水印 dataURL（设置窗口资源库） */
  image?: string;
  /** 选中的水印资源 id（设置窗口管理） */
  assetId?: string;
  /** 图案相位偏移（拖动水印时改变；始终裁切在选区内） */
  offsetX: number;
  offsetY: number;
};

/** 水印默认参数（平铺模式：斜向铺满选区）— 截图与贴图共用，保证观感一致 */
export const WM_DEFAULTS = {
  text: "InfoCard",
  size: 28,
  color: "#808080",
  alpha: 0.18,
  angle: 30,
  gapX: 120,
  gapY: 80,
  mode: "tile" as "tile" | "single",
  offsetX: 0,
  offsetY: 0,
};

/**
 * 水印图层：每个图层是一份独立完整参数（可多层叠加，各自 tile/single）。
 * 截图与贴图共用同一图层模型，行为保持一致。
 */
export type WmLayer = {
  id: string;
  mode: "tile" | "single";
  text: string;
  size: number;
  color: string;
  alpha: number;
  angle: number;
  gapX: number;
  gapY: number;
  image?: string;
  assetId?: string;
  offsetX: number;
  offsetY: number;
};

/** 用默认值补齐一个水印图层 */
export function wmLayerOf(base: Partial<WmLayer> & { id: string }): WmLayer {
  return {
    mode: WM_DEFAULTS.mode,
    text: WM_DEFAULTS.text,
    size: WM_DEFAULTS.size,
    color: WM_DEFAULTS.color,
    alpha: WM_DEFAULTS.alpha,
    angle: WM_DEFAULTS.angle,
    gapX: WM_DEFAULTS.gapX,
    gapY: WM_DEFAULTS.gapY,
    offsetX: WM_DEFAULTS.offsetX,
    offsetY: WM_DEFAULTS.offsetY,
    ...base,
  };
}

/** 水印图层 → drawWatermark 参数 */
export function wmSpecOf(l: WmLayer): WatermarkSpec {
  return {
    text: l.text,
    size: l.size,
    color: l.color,
    alpha: l.alpha,
    angle: l.angle,
    gapX: l.gapX,
    gapY: l.gapY,
    mode: l.mode,
    ...(l.image ? { image: l.image } : {}),
    ...(l.assetId ? { assetId: l.assetId } : {}),
    offsetX: l.offsetX,
    offsetY: l.offsetY,
  };
}

export const TEXT_SIZE = 20;

export type Bounds = { x: number; y: number; w: number; h: number };

/** 文字背景/边框存在时，内容框向外扩的 padding */
export function textPadOf(style?: TextStyle): number {
  if (!style) return 0;
  return style.bg || style.borderColor ? Math.max(0, style.bgPadding ?? 6) : 0;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

/** 把 #rgb/#rrggbb 颜色与透明度合并成 rgba()；非 hex 原样返回 */
export function rgbaOf(color: string, alpha = 1): string {
  const a = clamp01(alpha);
  if (a >= 1) return color;
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(color);
  if (!m) return color;
  let hex = m[1];
  if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function applyShadow(ctx: CanvasRenderingContext2D, sh: ShadowStyle) {
  ctx.shadowColor = rgbaOf(sh.color, sh.alpha);
  ctx.shadowBlur = Math.max(0, sh.blur);
  ctx.shadowOffsetX = sh.offsetX;
  ctx.shadowOffsetY = sh.offsetY;
}

function clearShadow(ctx: CanvasRenderingContext2D) {
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
}

/** 圆角矩形路径（不使用 ctx.roundRect，兼容性更稳） */
function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
) {
  const r = Math.max(0, Math.min(radius, Math.min(Math.abs(w), Math.abs(h)) / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

export { roundRectPath };

/** 当前截图会话的标注字体：null = 默认按字符混合（ICTextMixed） */
let annotationFontFamily: string | null = null;
let defaultMixedFontFamily = mixedFontCss();

export function setAnnotationFontFamily(family: string | null) {
  annotationFontFamily = family;
}

export function currentAnnotationFontFamily(): string {
  return annotationFontFamily ?? defaultMixedFontFamily;
}

export function fontOf(size: number): string {
  return `600 ${size}px ${currentAnnotationFontFamily()}`;
}

/* ===================== 图片水印 ===================== */

const wmImageCache = new Map<string, HTMLImageElement>();

/** 预加载图片水印，返回可用于 canvas 的 HTMLImageElement */
export function loadWatermarkImage(src: string): Promise<HTMLImageElement> {
  const hit = wmImageCache.get(src);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      wmImageCache.set(src, img);
      resolve(img);
    };
    img.onerror = () => reject(new Error("水印图片加载失败"));
    img.src = src;
  });
}

/** 图片水印按高度 size 缩放后的宽高 */
export function watermarkImageSize(src: string, size: number): { w: number; h: number } {
  const img = wmImageCache.get(src);
  if (!img || !img.naturalWidth || !img.naturalHeight) return { w: size, h: size };
  const h = Math.max(4, size);
  const w = (img.naturalWidth / img.naturalHeight) * h;
  return { w, h };
}

/**
 * 绘制水印：始终裁切在截图选区内。
 * - 平铺模式铺满整个选区，移动 = 改变图案相位（offsetX/offsetY），不会出现独立矩形框；
 * - 单枚模式在选区中心（+偏移）画一枚，同样被裁切在选区内；
 * - size 由滚轮/设置调整。
 */
export function drawWatermark(
  ctx: CanvasRenderingContext2D,
  spec: WatermarkSpec,
  area: { x: number; y: number; w: number; h: number },
) {
  if (area.w <= 1 || area.h <= 1) return;
  const img = spec.image ? wmImageCache.get(spec.image) : null;
  const hasText = spec.text.trim().length > 0;
  if (!img && !hasText) return;
  const rad = (spec.angle * Math.PI) / 180;
  const size = Math.max(4, spec.size);
  const imgH = size;
  const imgW = img
    ? (img.naturalWidth / Math.max(1, img.naturalHeight)) * imgH
    : 0;
  ctx.save();
  ctx.beginPath();
  ctx.rect(area.x, area.y, area.w, area.h);
  ctx.clip();
  ctx.globalAlpha = Math.max(0, Math.min(1, spec.alpha));
  if (!img) {
    ctx.fillStyle = spec.color;
    ctx.font = fontOf(size);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
  }
  const drawOne = (x: number, y: number) => {
    if (img) ctx.drawImage(img, x - imgW / 2, y - imgH / 2, imgW, imgH);
    else ctx.fillText(spec.text, x, y);
  };
  const cx = area.x + area.w / 2 + spec.offsetX;
  const cy = area.y + area.h / 2 + spec.offsetY;
  ctx.translate(cx, cy);
  ctx.rotate(rad);
  if (spec.mode === "single") {
    drawOne(0, 0);
  } else {
    const oneW = img ? imgW : Math.max(1, ctx.measureText(spec.text).width);
    const stepX = Math.max(size, oneW + Math.max(0, spec.gapX));
    const stepY = Math.max(size, size + Math.max(0, spec.gapY));
    // 循环边界 = 选区中心到四角的最大距离 + 一格，旋转后仍能铺满
    const reach = Math.hypot(area.w, area.h) / 2 + Math.max(stepX, stepY);
    for (let yy = -reach; yy <= reach; yy += stepY) {
      for (let xx = -reach; xx <= reach; xx += stepX) {
        drawOne(xx, yy);
      }
    }
  }
  ctx.restore();
}

let measureCtx: CanvasRenderingContext2D | null = null;

function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (!measureCtx) {
    const cv = document.createElement("canvas");
    measureCtx = cv.getContext("2d");
  }
  return measureCtx;
}

export function measureTextWidth(text: string, size: number): number {
  const ctx = getMeasureCtx();
  if (!ctx) return text.length * size * 0.6;
  ctx.font = fontOf(size);
  return ctx.measureText(text).width;
}

/** 贪心换行：优先按词，超长 token（无空格英文/拼音等）强制按字符拆分 */
function wrapLine(text: string, maxWidth: number, ctx: CanvasRenderingContext2D): string[] {
  const out: string[] = [];
  let line = "";
  const tokens = text.match(/[^\s]+|\s+/g) ?? [];
  for (const tok of tokens) {
    if (line && ctx.measureText(line + tok).width > maxWidth) {
      out.push(line);
      line = "";
    }
    if (ctx.measureText(tok).width > maxWidth) {
      // 单个 token 本身超宽：按字符切到放得下为止
      let rest = tok;
      while (rest.length > 1 && ctx.measureText(rest).width > maxWidth) {
        let cut = rest.length - 1;
        while (cut > 1 && ctx.measureText(rest.slice(0, cut)).width > maxWidth) cut--;
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      line = rest;
    } else {
      line += tok;
    }
  }
  out.push(line);
  return out;
}

export function layoutText(s: {
  text: string;
  size: number;
  w?: number;
}): { lines: string[]; lineHeight: number; width: number; height: number } {
  const lineHeight = Math.round(Math.max(8, s.size) * 1.25);
  const ctx = getMeasureCtx();
  if (!ctx) {
    const lines = s.text.split("\n");
    return {
      lines,
      lineHeight,
      width: Math.max(1, ...lines.map((l) => l.length * s.size * 0.6)),
      height: Math.max(1, lines.length * lineHeight),
    };
  }
  ctx.font = fontOf(s.size);
  const lines: string[] = [];
  for (const seg of s.text.split("\n")) {
    if (s.w && s.w > 0) lines.push(...wrapLine(seg, s.w, ctx));
    else lines.push(seg);
  }
  return {
    lines,
    lineHeight,
    width: Math.max(1, ...lines.map((l) => ctx.measureText(l).width)),
    height: Math.max(1, lines.length * lineHeight),
  };
}

export function shapeBounds(s: Shape): Bounds {
  if (s.kind === "pen") {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of s.points) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
    const pad = s.width / 2 + 1;
    return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
  }
  if (s.kind === "arrow") {
    const pad = Math.max(6, s.width);
    return {
      x: Math.min(s.x1, s.x2) - pad,
      y: Math.min(s.y1, s.y2) - pad,
      w: Math.abs(s.x2 - s.x1) + pad * 2,
      h: Math.abs(s.y2 - s.y1) + pad * 2,
    };
  }
  if (s.kind === "text") {
    const lay = layoutText(s);
    const pad = textPadOf(s.style);
    // 多行文本框：bounds 用换行宽度 w（即使某行较短），便于角标/边柄覆盖整个框
    const contentW = s.w && s.w > 0 ? s.w : lay.width;
    return {
      x: s.x - pad,
      y: s.y - pad,
      w: Math.max(8, contentW + pad * 2),
      h: Math.max(8, lay.height + pad * 2),
    };
  }
  return { x: s.x, y: s.y, w: s.w, h: s.h };
}

function distToSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function hitTestShape(s: Shape, x: number, y: number): boolean {
  if (s.kind === "pen") {
    const tol = Math.max(s.width / 2, 6);
    if (s.points.length === 0) return false;
    if (s.points.length === 1) return Math.hypot(x - s.points[0][0], y - s.points[0][1]) <= tol;
    for (let i = 1; i < s.points.length; i++) {
      if (distToSeg(x, y, s.points[i - 1][0], s.points[i - 1][1], s.points[i][0], s.points[i][1]) <= tol) {
        return true;
      }
    }
    return false;
  }
  if (s.kind === "arrow") {
    return distToSeg(x, y, s.x1, s.y1, s.x2, s.y2) <= Math.max(6, s.width);
  }
  const b = shapeBounds(s);
  const pad = 4;
  return x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;
}

/** 8 锚点：0 左上 / 1 上中 / 2 右上 / 3 左中 / 4 右中 / 5 左下 / 6 下中 / 7 右下；箭头为两端点 */
export function handlePoints(s: Shape): [number, number][] {
  if (s.kind === "arrow") {
    return [
      [s.x1, s.y1],
      [s.x2, s.y2],
    ];
  }
  const b = shapeBounds(s);
  return [
    [b.x, b.y],
    [b.x + b.w / 2, b.y],
    [b.x + b.w, b.y],
    [b.x, b.y + b.h / 2],
    [b.x + b.w, b.y + b.h / 2],
    [b.x, b.y + b.h],
    [b.x + b.w / 2, b.y + b.h],
    [b.x + b.w, b.y + b.h],
  ];
}

export function hitHandle(s: Shape, x: number, y: number): number | null {
  const pts = handlePoints(s);
  for (let i = 0; i < pts.length; i++) {
    // 文本框高度自动，隐藏上中/下中两个无效锚点
    if (s.kind === "text" && (i === 1 || i === 6)) continue;
    if (Math.abs(x - pts[i][0]) <= 7 && Math.abs(y - pts[i][1]) <= 7) return i;
  }
  return null;
}

export function moveShape(s: Shape, dx: number, dy: number): Shape {
  if (s.kind === "pen") {
    return { ...s, points: s.points.map(([x, y]) => [x + dx, y + dy] as [number, number]) };
  }
  if (s.kind === "arrow") {
    return { ...s, x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy };
  }
  return { ...s, x: s.x + dx, y: s.y + dy };
}

/**
 * 把拖拽点映射成新的 bbox（对角固定，最小 4px）。
 * 锚点索引：0 左上 / 1 上中 / 2 右上 / 3 左中 / 4 右中 / 5 左下 / 6 下中 / 7 右下
 */
function boxFromHandle(ob: Bounds, handle: number, nx: number, ny: number) {
  let x1 = ob.x;
  let y1 = ob.y;
  let x2 = ob.x + ob.w;
  let y2 = ob.y + ob.h;
  if (handle === 0 || handle === 3 || handle === 5) x1 = nx;
  if (handle === 2 || handle === 4 || handle === 7) x2 = nx;
  if (handle === 0 || handle === 1 || handle === 2) y1 = ny;
  if (handle === 5 || handle === 6 || handle === 7) y2 = ny;
  if (x2 - x1 < 4) {
    if (handle === 0 || handle === 3 || handle === 5) x1 = x2 - 4;
    else x2 = x1 + 4;
  }
  if (y2 - y1 < 4) {
    if (handle === 0 || handle === 1 || handle === 2) y1 = y2 - 4;
    else y2 = y1 + 4;
  }
  return { x1, y1, x2, y2, nw: x2 - x1, nh: y2 - y1 };
}

export function resizeShape(s: Shape, handle: number, nx: number, ny: number): Shape {
  if (s.kind === "arrow") {
    return handle === 0 ? { ...s, x1: nx, y1: ny } : { ...s, x2: nx, y2: ny };
  }
  const ob = shapeBounds(s);

  if (s.kind === "text") {
    // 文本框：只改换行宽度，字号不变、高度随行数自动；上中/下中柄无效
    if (handle === 1 || handle === 6) return s;
    const pad = textPadOf(s.style);
    const left = handle === 0 || handle === 3 || handle === 5;
    const right = handle === 2 || handle === 4 || handle === 7;
    let x1 = ob.x;
    let x2 = ob.x + ob.w;
    if (left) x1 = nx;
    if (right) x2 = nx;
    const minOuter = 24 + pad * 2;
    if (x2 - x1 < minOuter) {
      if (left) x1 = x2 - minOuter;
      else x2 = x1 + minOuter;
    }
    const contentW = Math.max(24, Math.round(x2 - x1 - pad * 2));
    return { ...s, x: Math.round(x1 + pad), w: contentW };
  }

  const box = boxFromHandle(ob, handle, nx, ny);

  if (s.kind === "pen") {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [px, py] of s.points) {
      minX = Math.min(minX, px);
      minY = Math.min(minY, py);
      maxX = Math.max(maxX, px);
      maxY = Math.max(maxY, py);
    }
    const ow = maxX - minX;
    const oh = maxY - minY;
    const sx = ow > 0 ? box.nw / ow : 1;
    const sy = oh > 0 ? box.nh / oh : 1;
    return {
      ...s,
      points: s.points.map(
        ([px, py]) => [box.x1 + (px - minX) * sx, box.y1 + (py - minY) * sy] as [number, number],
      ),
    };
  }

  return { ...s, x: box.x1, y: box.y1, w: box.nw, h: box.nh };
}

export function drawSelection(ctx: CanvasRenderingContext2D, s: Shape) {
  ctx.save();
  if (s.kind !== "arrow") {
    const b = shapeBounds(s);
    const x = b.x - 3.5;
    const y = b.y - 3.5;
    const w = b.w + 7;
    const h = b.h + 7;
    // 单框：一条白色虚线 + 同一笔的深色衬底。shadowBlur=0 让深色紧贴白线，
    // 不再外扩成可见的第二圈（锚点"好几圈"的根因之一）。
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.95)";
    ctx.shadowColor = "rgba(0, 0, 0, 0.75)";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
  }
  const pts = handlePoints(s);
  for (let i = 0; i < pts.length; i++) {
    // 文本框隐藏上中/下中锚点（高度自动）
    if (s.kind === "text" && (i === 1 || i === 6)) continue;
    const [hx, hy] = pts[i];
    ctx.fillStyle = "#fff";
    ctx.strokeStyle = "rgba(0, 0, 0, 0.65)";
    ctx.lineWidth = 1;
    ctx.fillRect(hx - 4, hy - 4, 8, 8);
    ctx.strokeRect(hx - 4, hy - 4, 8, 8);
  }
  ctx.restore();
}

function drawDashedBox(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
  ctx.save();
  ctx.lineWidth = 1;
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.95)";
  // 单框：虚线自带一层紧贴的深色衬底，浅色截图上也清晰（blur=0，不外扩成第二圈）
  ctx.shadowColor = "rgba(0, 0, 0, 0.75)";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
  ctx.setLineDash([]);
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.restore();
}

export function drawDraftBox(ctx: CanvasRenderingContext2D, b: Bounds) {
  if (b.w <= 0 || b.h <= 0) return;
  drawDashedBox(ctx, b.x, b.y, b.w, b.h);
}

/** 文字编辑中的外框锚点：四角 + 左右边中点（上下中隐藏，高度自动） */
export function textEditHandles(b: Bounds, ringPad = 8): [number, number][] {
  const x = b.x - ringPad;
  const y = b.y - ringPad;
  const w = b.w + ringPad * 2;
  const h = b.h + ringPad * 2;
  return [
    [x, y],
    [x + w, y],
    [x, y + h / 2],
    [x + w, y + h / 2],
    [x, y + h],
    [x + w, y + h],
  ];
}

/** 编辑文字时绘制外扩的锚点方块（虚线框由 DOM .shot-text-guide 用 difference 反色绘制，
 *  这样白虚线能与真实底图逐像素混合，明暗背景都清晰且只有一层）。 */
export function drawTextEditGuide(ctx: CanvasRenderingContext2D, b: Bounds, ringPad = 8) {
  for (const [hx, hy] of textEditHandles(b, ringPad)) {
    ctx.fillStyle = "#fff";
    ctx.strokeStyle = "rgba(0, 0, 0, 0.65)";
    ctx.lineWidth = 1;
    ctx.fillRect(hx - 4, hy - 4, 8, 8);
    ctx.strokeRect(hx - 4, hy - 4, 8, 8);
  }
}

let mosaicTmp: HTMLCanvasElement | null = null;

/**
 * 马赛克：先把源图区域缩到 (w/block × h/block)，再关掉平滑放大回去。
 * scale = 位图原生像素 / CSS 像素。
 */
function drawMosaic(
  ctx: CanvasRenderingContext2D,
  bitmap: CanvasImageSource,
  bitmapW: number,
  bitmapH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  block: number,
  scale: number,
) {
  const sx = Math.max(0, Math.min(bitmapW, Math.round(x * scale)));
  const sy = Math.max(0, Math.min(bitmapH, Math.round(y * scale)));
  const sw = Math.max(1, Math.min(bitmapW - sx, Math.round(w * scale)));
  const sh = Math.max(1, Math.min(bitmapH - sy, Math.round(h * scale)));
  const tw = Math.max(1, Math.ceil(w / block));
  const th = Math.max(1, Math.ceil(h / block));
  if (!mosaicTmp) mosaicTmp = document.createElement("canvas");
  const tmp = mosaicTmp;
  tmp.width = tw;
  tmp.height = th;
  const tctx = tmp.getContext("2d");
  if (!tctx) return;
  tctx.clearRect(0, 0, tw, th);
  tctx.imageSmoothingEnabled = true;
  tctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, tw, th);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(tmp, 0, 0, tw, th, x, y, w, h);
  ctx.restore();
}

/** 模糊：带外扩采样避免边缘透明，再 clip 回目标矩形 */
function drawBlur(
  ctx: CanvasRenderingContext2D,
  bitmap: CanvasImageSource,
  bitmapW: number,
  bitmapH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  scale: number,
) {
  const r = Math.max(1, radius);
  const pad = r * 2;
  const sx = Math.max(0, Math.round((x - pad) * scale));
  const sy = Math.max(0, Math.round((y - pad) * scale));
  const sw = Math.max(1, Math.min(bitmapW - sx, Math.round((w + pad * 2) * scale)));
  const sh = Math.max(1, Math.min(bitmapH - sy, Math.round((h + pad * 2) * scale)));
  const dx = sx / scale;
  const dy = sy / scale;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.filter = `blur(${r}px)`;
  ctx.drawImage(bitmap, sx, sy, sw, sh, dx, dy, sw / scale, sh / scale);
  ctx.restore();
}

/** 预览与导出共用同一套绘制逻辑，保证所见即所得 */
export function drawShapes(
  ctx: CanvasRenderingContext2D,
  shapes: Shape[],
  bitmap: CanvasImageSource | null,
  bitmapW: number,
  bitmapH: number,
  scale: number,
  opts?: { skipMosaic?: number; skipText?: number; mosaicHint?: string },
) {
  for (let i = 0; i < shapes.length; i++) {
    const s = shapes[i];
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (s.kind === "pen") {
      if (s.points.length < 2) {
        ctx.restore();
        continue;
      }
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width;
      ctx.beginPath();
      ctx.moveTo(s.points[0][0], s.points[0][1]);
      for (let p = 1; p < s.points.length; p++) {
        ctx.lineTo(s.points[p][0], s.points[p][1]);
      }
      ctx.stroke();
    } else if (s.kind === "rect" || s.kind === "ellipse") {
      const st = s.style ?? DEFAULT_FILL_STYLE;
      if (st.shadow) applyShadow(ctx, st.shadow);
      if (st.fill) {
        ctx.fillStyle = rgbaOf(st.fill, st.fillAlpha);
        if (s.kind === "rect") {
          ctx.fillRect(s.x, s.y, s.w, s.h);
        } else {
          ctx.beginPath();
          ctx.ellipse(
            s.x + s.w / 2,
            s.y + s.h / 2,
            Math.max(0.5, Math.abs(s.w) / 2),
            Math.max(0.5, Math.abs(s.h) / 2),
            0,
            0,
            Math.PI * 2,
          );
          ctx.fill();
        }
        if (st.shadow) clearShadow(ctx);
      }
      ctx.strokeStyle = rgbaOf(s.color, st.borderAlpha);
      ctx.lineWidth = s.width;
      if (s.kind === "rect") {
        ctx.strokeRect(s.x, s.y, s.w, s.h);
      } else {
        ctx.beginPath();
        ctx.ellipse(
          s.x + s.w / 2,
          s.y + s.h / 2,
          Math.max(0.5, Math.abs(s.w) / 2),
          Math.max(0.5, Math.abs(s.h) / 2),
          0,
          0,
          Math.PI * 2,
        );
        ctx.stroke();
      }
    } else if (s.kind === "arrow") {
      const dx = s.x2 - s.x1;
      const dy = s.y2 - s.y1;
      const len = Math.hypot(dx, dy);
      if (len < 1) {
        ctx.restore();
        continue;
      }
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy;
      const ny = ux;
      // 实心箭头（参考样式）：尾尖 → 杆末线性渐宽 → 尖角三角头，任意尺寸等比保形。
      // 1) 头长 = 全长 18%，短箭头保底 12px，最长不超过全长 42%（始终给杆留 ≥58%）；
      // 2) 头半宽 = 头长 × 0.30，尖角三角头（旧版 tan25° 太宽扁，不够利落）；
      // 3) 杆末半宽 = 头半宽 × 0.37 左右（杆:头 ≈ 1:2.7），线宽仅作温和调节 ——
      //    避免细线时杆退化成一根丝、粗线时撑成色块，始终维持参考图的匀称比例。
      const headLen = Math.min(Math.max(len * 0.18, 12), Math.max(4, len * 0.42));
      const headHalf = headLen * 0.30;
      const shaftHalf = Math.min(
        Math.max(s.width / 2, headHalf * 0.37),
        headHalf * 0.45,
      );
      const bx = s.x2 - ux * headLen;
      const by = s.y2 - uy * headLen;
      // 单一闭合多边形一次 fill：尾尖点 → 杆底(±) → 头底角(±) → 尖端，无接缝
      ctx.fillStyle = s.color;
      ctx.beginPath();
      ctx.moveTo(s.x1, s.y1);
      ctx.lineTo(bx + nx * shaftHalf, by + ny * shaftHalf);
      ctx.lineTo(bx + nx * headHalf, by + ny * headHalf);
      ctx.lineTo(s.x2, s.y2);
      ctx.lineTo(bx - nx * headHalf, by - ny * headHalf);
      ctx.lineTo(bx - nx * shaftHalf, by - ny * shaftHalf);
      ctx.closePath();
      ctx.fill();
    } else if (s.kind === "text") {
      const lay = layoutText(s);
      const st: TextStyle = { ...DEFAULT_TEXT_STYLE, ...s.style };
      const pad = textPadOf(s.style);
      const bx = s.x - pad;
      const by = s.y - pad;
      const bw = (s.w && s.w > 0 ? s.w : lay.width) + pad * 2;
      const bh = lay.height + pad * 2;
      ctx.font = fontOf(s.size);
      ctx.textBaseline = "top";
      if (st.bg) {
        if (st.shadow) applyShadow(ctx, st.shadow);
        ctx.fillStyle = rgbaOf(st.bg, st.bgAlpha);
        roundRectPath(ctx, bx, by, bw, bh, st.bgRadius);
        ctx.fill();
        if (st.shadow) clearShadow(ctx);
      }
      if (st.borderColor && st.borderWidth > 0) {
        ctx.strokeStyle = rgbaOf(st.borderColor, st.borderAlpha);
        ctx.lineWidth = st.borderWidth;
        roundRectPath(ctx, bx, by, bw, bh, st.borderRadius);
        ctx.stroke();
      }
      // 编辑中的文字：只画背景/边框（文字由 textarea 显示）
      if (opts?.skipText === i) {
        ctx.restore();
        continue;
      }
      // 无背景时投影作用在字形/描边上
      if (!st.bg && st.shadow) applyShadow(ctx, st.shadow);
      for (let li = 0; li < lay.lines.length; li++) {
        const line = lay.lines[li];
        const ly = s.y + li * lay.lineHeight;
        if (st.outlineColor && st.outlineWidth > 0) {
          ctx.strokeStyle = rgbaOf(st.outlineColor, st.outlineAlpha);
          ctx.lineWidth = st.outlineWidth;
          ctx.strokeText(line, s.x, ly);
        }
        ctx.fillStyle = s.color;
        ctx.fillText(line, s.x, ly);
      }
      if (!st.bg && st.shadow) clearShadow(ctx);
    } else if (s.kind === "mosaic") {
      if (opts?.skipMosaic === i || !bitmap) {
        // 拖拽/缩放中的马赛克：虚线框 + 框内半透明主题色覆盖，
        // 让用户一眼看到当前框住的区域（松手后才真正像素化）。
        if (opts?.mosaicHint) {
          ctx.fillStyle = opts.mosaicHint;
          ctx.fillRect(s.x, s.y, s.w, s.h);
        }
        drawDashedBox(ctx, s.x, s.y, s.w, s.h);
      } else if (s.mode === "blur") {
        drawBlur(ctx, bitmap, bitmapW, bitmapH, s.x, s.y, s.w, s.h, s.block, scale);
      } else {
        drawMosaic(ctx, bitmap, bitmapW, bitmapH, s.x, s.y, s.w, s.h, s.block, scale);
      }
    }
    ctx.restore();
  }
}
