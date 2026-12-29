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

/** 标注工具（唯一一份定义，截图/贴图共用） */
export type Tool =
  | "select"
  | "pen"
  | "rect"
  | "ellipse"
  | "arrow"
  | "text"
  | "mosaic"
  | "watermark"
  | "ocr";

/** 标注固定色板：不随主题变，朱红默认并置顶，白色靠描边保证浅底可见 */
export const ANNOT_COLORS = [
  "#FF3B30",
  "#FFCC00",
  "#34C759",
  "#0A84FF",
  "#AF52DE",
  "#111827",
  "#FFFFFF",
];

/** 笔宽档位 */
export const ANNOT_STROKES = [2, 3, 5, 8];

export const DEFAULT_TEXT_STYLE: TextStyle = {
  bgAlpha: 1,
  bgRadius: 6,
  bgPadding: 8,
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
      /** 六边形格的半径（px）。马赛克只有「无源蜂窝」一种做法，不读被遮挡像素 */
      block: number;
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
  /**
   * 给图片水印上色（只对内置单色矢量徽标生效）。
   * 传色值即按该色重绘一份缓存画布；不传则原样贴（用户自制图片不能被改色）。
   */
  tintColor?: string;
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
 * 图片水印的默认高度。徽标是 3:1 的横版（标记 + 字标 + 副标），
 * 沿用文字水印的 28px 会把副标糊成一团，所以图片资源单独给一个起步尺寸。
 */
export const WM_IMAGE_SIZE = 56;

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
  /** 内置徽标用色：自动（按底图亮度）/ 深墨 / 白 */
  tone?: "auto" | "ink" | "white";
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

/**
 * 内置徽标「自动」用色的分界（相对亮度）：
 * 由白（L=1.0）与深墨 #3A3D42（L≈0.046）的 WCAG 对比度相等处解出，
 * (1.05/(L+0.05)) = ((L+0.05)/0.096) → L ≈ 0.268。
 * 旧的「平均亮度 <0.5 判白」在中间灰上会给出对比度更差的白色，故改用对比度择优。
 */
export const WM_TONE_SPLIT = 0.268;

/** sRGB 单通道 → 线性值 */
function srgbToLinear(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/**
 * 采样区域的平均相对亮度（WCAG）。region 用源位图坐标，越界部分自动裁掉；
 * 不传则取整幅。64×64 缩略图足够判断深浅，成本可忽略。
 */
/**
 * 采样区域的平均相对亮度（WCAG）；失败（如跨域图片污染画布 / 位图未就绪 / 采样区全透明）返回 null，
 * 避免调用方把「采样失败」误判成纯白背景。
 */
export function sampleRelLuminanceOrNull(bmp: CanvasImageSource, region?: Bounds): number | null {
  try {
    const cv = document.createElement("canvas");
    cv.width = 32;
    cv.height = 32;
    const g = cv.getContext("2d", { willReadFrequently: true });
    if (!g) return null;
    if (region) {
      if (region.w < 1 || region.h < 1) return null;
      g.drawImage(bmp, region.x, region.y, region.w, region.h, 0, 0, 32, 32);
    } else {
      g.drawImage(bmp, 0, 0, 32, 32);
    }
    const d = g.getImageData(0, 0, 32, 32).data;
    let sum = 0;
    let weight = 0;
    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3] / 255;
      if (a < 0.08) continue;
      sum +=
        a *
        (0.2126 * srgbToLinear(d[i]) + 0.7152 * srgbToLinear(d[i + 1]) + 0.0722 * srgbToLinear(d[i + 2]));
      weight += a;
    }
    if (weight <= 0.01) return null;
    return sum / weight;
  } catch {
    return null;
  }
}

export function sampleRelLuminance(bmp: CanvasImageSource, region?: Bounds): number {
  return sampleRelLuminanceOrNull(bmp, region) ?? 1;
}

/**
 * 水印自身覆盖的采样框（源位图坐标外的 CSS 坐标，调用方按比例换算）。
 * 铺满模式返回 undefined（代表整幅）；单个模式取水印落点周围 2 倍水印高的方框，
 * 这样「白底大图 + 右下角深色水印」不会因为整图偏亮而给深墨、也不会判反。
 */
export function wmSampleRegionOf(l: WmLayer, area: Bounds): Bounds | undefined {
  if (l.mode !== "single") return undefined;
  const side = Math.max(8, Math.max(4, l.size) * 2);
  const cx = area.x + area.w / 2 + l.offsetX;
  const cy = area.y + area.h / 2 + l.offsetY;
  return { x: cx - side / 2, y: cy - side / 2, w: side, h: side };
}

/**
 * 内置徽标的实际用色：auto 由「水印覆盖区域」的相对亮度 + 对比度择优决定
 * （深底→白，中等灰与浅底→深墨）。非内置资源（用户自制的 PNG/SVG/文字）返回
 * undefined，不做任何改色。
 */
export function wmTintOf(l: WmLayer, luminance: number): string | undefined {
  if (!l.assetId || !l.assetId.startsWith("builtin:")) return undefined;
  if (l.tone === "ink") return "#3A3D42";
  if (l.tone === "white") return "#FFFFFF";
  return luminance < WM_TONE_SPLIT ? "#FFFFFF" : "#3A3D42";
}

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

/**
 * 给单色图片水印换成指定颜色：画进离屏画布后 source-in 铺色。
 * 内置徽标是纯单色矢量，所以任意颜色都能干净替换；结果按「源 + 颜色」缓存。
 */
const wmTintCache = new Map<string, HTMLCanvasElement>();

export function tintWatermarkImage(img: HTMLImageElement, color: string): HTMLCanvasElement | HTMLImageElement {
  if (!color) return img;
  const key = `${img.currentSrc || img.src}|${color}`;
  const hit = wmTintCache.get(key);
  if (hit) return hit;
  const w = Math.max(1, img.naturalWidth || img.width);
  const h = Math.max(1, img.naturalHeight || img.height);
  const cv = document.createElement("canvas");
  cv.width = w;
  cv.height = h;
  const g = cv.getContext("2d");
  if (!g) return img;
  g.drawImage(img, 0, 0, w, h);
  g.globalCompositeOperation = "source-in";
  g.fillStyle = color;
  g.fillRect(0, 0, w, h);
  wmTintCache.set(key, cv);
  return cv;
}

/** 图片或离屏画布的固有尺寸（上色后是 canvas，没有 naturalWidth） */
function imageIntrinsic(src: HTMLImageElement | HTMLCanvasElement): { w: number; h: number } {
  if (src instanceof HTMLCanvasElement) return { w: src.width, h: src.height };
  return { w: src.naturalWidth || src.width, h: src.naturalHeight || src.height };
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
  const rawImg = spec.image ? wmImageCache.get(spec.image) : null;
  // 内置单色徽标按 tone 现上色；用户自制图片不传 tintColor，原样贴
  const img = rawImg && spec.tintColor ? tintWatermarkImage(rawImg, spec.tintColor) : rawImg;
  const hasText = spec.text.trim().length > 0;
  if (!img && !hasText) return;
  const rad = (spec.angle * Math.PI) / 180;
  const size = Math.max(4, spec.size);
  const imgH = size;
  const imgW = img ? (imageIntrinsic(img).w / Math.max(1, imageIntrinsic(img).h)) * imgH : 0;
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
    // 文字框按**实际文字宽度**收口：拖出很宽的输入宽度时，背景/边框不再比文字宽一截，
    // 四边留白相等、文字在框里居中（用户批注「应该把文字居中，为什么是靠边的」）
    const contentW = lay.width;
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

/**
 * 形状「框线」命中：只有当点贴在描边/线本身附近时才算命中，框内空白一律不算。
 * 用于绘制工具激活时的拖动判定——画完矩形后抓边线能移动，而框内空白仍归新建，
 * 这样才能在已有矩形内部继续画圆/写字。容差与锚点判定（±7px）对齐取 8px。
 */
export function hitShapeFrame(s: Shape, x: number, y: number, tol = 8): boolean {
  // 画笔与箭头本来就是"线"，直接复用既有的线段距离判定
  if (s.kind === "pen" || s.kind === "arrow") return hitTestShape(s, x, y);
  const b = shapeBounds(s);
  const inOuter =
    x >= b.x - tol && x <= b.x + b.w + tol && y >= b.y - tol && y <= b.y + b.h + tol;
  if (!inOuter) return false;
  if (s.kind === "mosaic") {
    // 马赛克是实心覆盖块，没有可辨认的边线，整块都算可拖
    return true;
  }
  if (s.kind === "ellipse") {
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    const rx = Math.max(b.w / 2, 0.5);
    const ry = Math.max(b.h / 2, 0.5);
    const r = Math.hypot((x - cx) / rx, (y - cy) / ry);
    // 用短半轴把归一化距离换算回像素，椭圆越扁误差越小
    return Math.abs(r - 1) * Math.min(rx, ry) <= tol;
  }
  // 矩形与文字：外圈 ±tol 的窄环算框线，环内（框里）留给新建 / 编辑
  const inInner =
    x >= b.x + tol && x <= b.x + b.w - tol && y >= b.y + tol && y <= b.y + b.h - tol;
  return !inInner;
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

/**
 * 文本 8 锚点缩放（编辑期与选中态共用同一套语义）：
 * - 左右中（3/4）：调整换行宽度 w，字号不变；
 * - 上下中（1/6）：按高度等比调整字号 size，对边固定；
 * - 四角（0/2/5/7）：按高度等比调整字号 size，同时按比例缩放/约束宽度 w，对角固定。
 */
export function resizeTextBox(
  orig: { x: number; y: number; text: string; size: number; w?: number; style?: TextStyle },
  ob: Bounds,
  handle: number,
  nx: number,
  ny: number,
  maxWidth?: number,
): { x: number; y: number; size: number; w?: number } {
  const pad = textPadOf(orig.style);
  const left = handle === 0 || handle === 3 || handle === 5;
  const right = handle === 2 || handle === 4 || handle === 7;
  const top = handle === 0 || handle === 1 || handle === 2;
  const bottom = handle === 5 || handle === 6 || handle === 7;

  // 纯水平拖动（左中/右中）：只改换行宽度
  if (!top && !bottom) {
    let x1 = ob.x;
    let x2 = ob.x + ob.w;
    if (left) x1 = nx;
    if (right) x2 = nx;
    const minOuter = 24 + pad * 2;
    if (x2 - x1 < minOuter) {
      if (left) x1 = x2 - minOuter;
      else x2 = x1 + minOuter;
    }
    const rawW = Math.max(24, Math.round(x2 - x1 - pad * 2));
    const contentW = maxWidth != null ? Math.min(rawW, Math.max(24, Math.round(maxWidth))) : rawW;
    const contentX = Math.round(left ? x2 - pad - contentW : x1 + pad);
    return { x: contentX, y: orig.y, size: orig.size, w: contentW };
  }

  // 垂直或四角拖动：按高度比例等比缩放字号
  const origLay = layoutText({ text: orig.text, size: orig.size, w: orig.w });
  const origH = Math.max(8, origLay.height);
  const fixedBottom = ob.y + ob.h;
  const fixedTop = ob.y;
  const targetOuterH = top ? fixedBottom - ny : ny - fixedTop;
  const targetContentH = Math.max(8, targetOuterH - pad * 2);
  const ratio = Math.max(0.25, targetContentH / origH);
  const nextSize = Math.max(10, Math.min(200, Math.round(orig.size * ratio)));
  const sizeScale = nextSize / Math.max(1, orig.size);

  let nextW = orig.w;
  if ((left || right) && orig.w != null) {
    const scaled = Math.max(24, Math.round(orig.w * sizeScale));
    nextW = maxWidth != null ? Math.min(scaled, Math.max(24, Math.round(maxWidth))) : scaled;
  }

  const nextLay = layoutText({ text: orig.text, size: nextSize, w: nextW });
  const nextY = Math.round(top ? fixedBottom - pad - nextLay.height : fixedTop + pad);
  const fixedRight = ob.x + ob.w;
  const nextOuterW = Math.max(24, (nextW ?? nextLay.width) + pad * 2);
  const nextX = Math.round(left ? fixedRight - nextOuterW + pad : ob.x + pad);

  return {
    x: nextX,
    y: nextY,
    size: nextSize,
    ...(nextW != null ? { w: nextW } : {}),
  };
}

export function resizeShape(s: Shape, handle: number, nx: number, ny: number): Shape {
  if (s.kind === "arrow") {
    return handle === 0 ? { ...s, x1: nx, y1: ny } : { ...s, x2: nx, y2: ny };
  }
  const ob = shapeBounds(s);

  if (s.kind === "text") {
    const next = resizeTextBox(s, ob, handle, nx, ny);
    return {
      ...s,
      x: next.x,
      y: next.y,
      size: next.size,
      ...(next.w != null ? { w: next.w } : {}),
    };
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

/**
 * 绘制选区：仅一圈白/近黑高对比虚线 + 锚点方块，无任何额外实线衬底/光环。
 * 明暗底图都能清晰辨认且不会随底图出现彩色边。
 */
export function drawSelection(ctx: CanvasRenderingContext2D, s: Shape, _ink = "rgba(255, 255, 255, 0.95)") {
  ctx.save();
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  if (s.kind !== "arrow") {
    const b = shapeBounds(s);
    const x = b.x - 3.5;
    const y = b.y - 3.5;
    const w = b.w + 7;
    const h = b.h + 7;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 5]);
    ctx.lineDashOffset = 0;
    ctx.strokeStyle = "#ffffff";
    ctx.strokeRect(x, y, w, h);
    ctx.lineDashOffset = -5;
    ctx.strokeStyle = "#111318";
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;
  }
  const pts = handlePoints(s);
  for (let i = 0; i < pts.length; i++) {
    const [hx, hy] = pts[i];
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(hx - 4, hy - 4, 8, 8);
    ctx.lineWidth = 1;
    ctx.strokeStyle = "#111318";
    ctx.strokeRect(hx - 4, hy - 4, 8, 8);
  }
  ctx.restore();
}

function drawDashedBox(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  ink = "rgba(255, 255, 255, 0.95)",
) {
  ctx.save();
  ctx.lineWidth = 1;
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = ink;
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
  ctx.setLineDash([]);
  ctx.restore();
}

export function drawDraftBox(ctx: CanvasRenderingContext2D, b: Bounds, ink?: string) {
  if (b.w <= 0 || b.h <= 0) return;
  drawDashedBox(ctx, b.x, b.y, b.w, b.h, ink);
}

/** 文字编辑中的 8 个外框锚点：与选中态索引一致（0左上 1上中 2右上 3左中 4右中 5左下 6下中 7右下） */
export function textEditHandles(b: Bounds, ringPad = 8): [number, number][] {
  const x = b.x - ringPad;
  const y = b.y - ringPad;
  const w = b.w + ringPad * 2;
  const h = b.h + ringPad * 2;
  return [
    [x, y],
    [x + w / 2, y],
    [x + w, y],
    [x, y + h / 2],
    [x + w, y + h / 2],
    [x, y + h],
    [x + w / 2, y + h],
    [x + w, y + h],
  ];
}

/** 编辑文字时绘制 8 个外扩锚点方块（虚线框由 DOM .an-text-guide 仅画单圈高对比虚线，无其他框） */
export function drawTextEditGuide(ctx: CanvasRenderingContext2D, b: Bounds, ringPad = 8) {
  ctx.save();
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  for (const [hx, hy] of textEditHandles(b, ringPad)) {
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#111318";
    ctx.lineWidth = 1;
    ctx.fillRect(hx - 4, hy - 4, 8, 8);
    ctx.strokeRect(hx - 4, hy - 4, 8, 8);
  }
  ctx.restore();
}

/* ------------------------------------------------------------------
 * 无源蜂窝马赛克（honeycomb）
 * 这是马赛克唯一的做法：完全不读取被遮挡区域的像素。
 * 画面只由「六边形网格 + 一条彩虹色带」算出，因此同一块区域无论底下
 * 是身份证号还是银行卡，输出像素完全一致 —— 不存在可被反推的信息。
 * 唯一采样的像素在**框外**一圈环带（16px），只用来把彩虹整体转到
 * 背景色的对侧，保证遮罩一眼能看出来（可读性），不泄漏框内内容。
 * ------------------------------------------------------------------ */

const HONEY_ANCHORS = [
  "#7C4DFF", "#4A6BFF", "#2BB8F0", "#22C79B",
  "#8FD64A", "#FFCB3D", "#FF8A3D", "#FF4D7D",
] as const;

function hexRgb(h: string): [number, number, number] {
  const v = parseInt(h.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

/** 锚色平滑插值成 256 级色带（避开 HSV 全色相环里的土黄/橄榄段） */
const HONEY_LUT: [number, number, number][] = (() => {
  const stops = HONEY_ANCHORS.map(hexRgb);
  const out: [number, number, number][] = [];
  const N = 256;
  for (let i = 0; i < N; i++) {
    const t = (i / (N - 1)) * (stops.length - 1);
    const a = Math.floor(t);
    const b = Math.min(stops.length - 1, a + 1);
    const f = t - a;
    out.push([
      Math.round(stops[a][0] + (stops[b][0] - stops[a][0]) * f),
      Math.round(stops[a][1] + (stops[b][1] - stops[a][1]) * f),
      Math.round(stops[a][2] + (stops[b][2] - stops[a][2]) * f),
    ]);
  }
  return out;
})();

const HONEY_ARC_MID_HUE = (() => {
  const [r, g, b] = HONEY_LUT[128];
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  if (mx === mn) return 0;
  const d = mx - mn;
  let h: number;
  if (mx === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (mx === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return h * 360;
})();

/** 色带取色：t∈[0,1]，shiftDeg 为整体色相偏移，mul 为明度系数（做缝用） */
function honeyCss(t: number, shiftDeg: number, mul = 1): string {
  const tt = (((t + shiftDeg / 360) % 1) + 1) % 1;
  const c = HONEY_LUT[Math.min(255, Math.max(0, Math.round(tt * 255)))];
  const r = Math.min(255, Math.round(c[0] * mul));
  const g = Math.min(255, Math.round(c[1] * mul));
  const b = Math.min(255, Math.round(c[2] * mul));
  return `rgb(${r},${g},${b})`;
}

let ringTmp: HTMLCanvasElement | null = null;

/** 蜂窝色相偏移缓存（按形状引用 + 框位置），避免每帧重算环带、也避免改动 shape 对象 */
const honeyShiftCache = new WeakMap<Shape, { key: string; shift: number }>();

/**
 * 只读框外环带的平均色相（按饱和度×明度加权做圆周平均）。
 * 框内一个像素都不碰；返回 null 表示环带几乎无色（纯黑白底）。
 */
function ringHueShift(
  bitmap: CanvasImageSource,
  bitmapW: number,
  bitmapH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  scale: number,
): number {
  const pad = 16 * scale;
  const strips: [number, number, number, number][] = [
    [(x * scale) - pad, (y * scale) - pad, (w * scale) + pad * 2, pad], // 上
    [(x * scale) - pad, (y + h) * scale, (w * scale) + pad * 2, pad], // 下
    [(x * scale) - pad, y * scale, pad, h * scale], // 左
    [(x + w) * scale, y * scale, pad, h * scale], // 右
  ];
  if (!ringTmp) ringTmp = document.createElement("canvas");
  const cv = ringTmp;
  cv.width = 96;
  cv.height = 96;
  const c = cv.getContext("2d", { willReadFrequently: true });
  if (!c) return 0;
  let hx = 0;
  let hy = 0;
  let wsum = 0;
  for (const [sx, sy, sw, sh] of strips) {
    const cx = Math.max(0, Math.min(bitmapW, Math.round(sx)));
    const cy = Math.max(0, Math.min(bitmapH, Math.round(sy)));
    const cw = Math.max(0, Math.min(bitmapW - cx, Math.round(sw)));
    const ch = Math.max(0, Math.min(bitmapH - cy, Math.round(sh)));
    if (cw < 2 || ch < 2) continue;
    c.clearRect(0, 0, 96, 96);
    c.drawImage(bitmap, cx, cy, cw, ch, 0, 0, 24, 24);
    const data = c.getImageData(0, 0, 24, 24).data;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] / 255;
      const g = data[i + 1] / 255;
      const b = data[i + 2] / 255;
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      const d = mx - mn;
      const sat = mx === 0 ? 0 : d / mx;
      const hue =
        d === 0 ? 0 : mx === r ? ((g - b) / d + (g < b ? 6 : 0)) / 6
        : mx === g ? ((b - r) / d + 2) / 6
        : ((r - g) / d + 4) / 6;
      const wt = sat * (0.25 + mx);
      hx += Math.cos(hue * Math.PI * 2) * wt;
      hy += Math.sin(hue * Math.PI * 2) * wt;
      wsum += wt;
    }
  }
  if (wsum < 1e-3) return 0;
  const bgHue = ((Math.atan2(hy, hx) / (Math.PI * 2)) * 360 + 360) % 360;
  // 把色带中段转到背景色相的对侧：色彩永远离背景 ≥ 90°
  return (bgHue + 180 - HONEY_ARC_MID_HUE + 720) % 360;
}

/**
 * 蜂窝马赛克：六边形铺砌，每格颜色只由格心在「主方向」上的位置决定（不读任何图像像素）。
 * 主方向 = 选框长边：宽 ≥ 高时横向（左→右），高 > 宽时纵向（上→下，格子随之转 90°）。
 * 缝 = 同色压暗的整块底（沿主方向分段渐变），实体格收缩 4.5% 让缝宽均匀 ≈1px。
 * 不用 stroke：描边在非整数 DPR / 导出缩放下粗细会跳，还会在裁剪边界留残条。
 */
function drawHoneycomb(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  cell: number,
  shiftDeg: number,
) {
  // 主方向：长边。接近正方形（比值 < 1.15）一律走横向，避免来回跳。
  const vertical = h > w * 1.15;
  let R = Math.max(3, cell);
  // 主方向要至少放得下 3 个格：放不下就降档，别只剩一列
  const span = vertical ? h : w;
  while (span / (Math.sqrt(3) * R) < 3.2 && R > 6) R = Math.max(6, R * 0.82);
  // 沿主方向的格距 = √3·R（也是六边形的外接直径），垂直方向的行距 = 1.5·R
  const pitchMain = Math.sqrt(3) * R;
  const pitchCross = 1.5 * R;
  const mainLen = Math.max(1, vertical ? h : w);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  // 底（缝）：同色压暗，沿主方向 24 段渐变铺满 —— 缝隙里也不会露白，颜色随位置走
  const seamGrad = vertical
    ? ctx.createLinearGradient(0, y, 0, y + mainLen)
    : ctx.createLinearGradient(x, 0, x + mainLen, 0);
  for (let i = 0; i <= 24; i++) {
    seamGrad.addColorStop(i / 24, honeyCss(i / 24, shiftDeg, 0.7));
  }
  ctx.fillStyle = seamGrad;
  ctx.fillRect(x, y, w, h);
  // 每格都是纯色；顶点角度：横向=尖顶六边形，纵向=平顶六边形（转 30°）
  const baseA = vertical ? 0 : -90;
  const drawCell = (cx: number, cy: number, t: number) => {
    ctx.beginPath();
    for (let k = 0; k < 6; k++) {
      const a = ((60 * k + baseA) * Math.PI) / 180;
      const px = cx + Math.cos(a) * R * 0.945;
      const py = cy + Math.sin(a) * R * 0.945;
      if (k === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fillStyle = honeyCss(t, shiftDeg, 1);
    ctx.fill();
  };
  // 网格锚定在框左上角，并向外多铺一圈，保证四周边缘也被格子压满（不留深色带）
  if (!vertical) {
    const rows = Math.ceil(h / pitchCross) + 2;
    const cols = Math.ceil(w / pitchMain) + 2;
    for (let ri = -1; ri <= rows; ri++) {
      const cy = y + ri * pitchCross - R;
      const off = Math.abs(ri) % 2 === 1 ? pitchMain / 2 : 0;
      for (let ci = -1; ci <= cols; ci++) {
        const cx = x + ci * pitchMain + off;
        // 位置不取到 1：色带首尾同色，取 1 会让边缘回卷成首色，出现杂色残条
        const t = Math.min(0.9975, Math.max(0, (cx - x) / mainLen));
        drawCell(cx, cy, t);
      }
    }
  } else {
    const cols = Math.ceil(w / pitchCross) + 2;
    const rows = Math.ceil(h / pitchMain) + 2;
    for (let ci = -1; ci <= cols; ci++) {
      const cx = x + ci * pitchCross - R;
      const off = Math.abs(ci) % 2 === 1 ? pitchMain / 2 : 0;
      for (let ri = -1; ri <= rows; ri++) {
        const cy = y + ri * pitchMain + off;
        const t = Math.min(0.9975, Math.max(0, (cy - y) / mainLen));
        drawCell(cx, cy, t);
      }
    }
  }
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
      // 背景/边框按实际文字宽度画，四边留白一致，文字居中而不是贴左边
      const bw = lay.width + pad * 2;
      const bh = lay.height + pad * 2;
      ctx.font = fontOf(s.size);
      ctx.textBaseline = "middle";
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
      /* 每一行都按内容框**居中**排：单行时和原来一致，多行长短不一时
         不再整体贴左边（用户批注「没有居中」） */
      const cx = s.x + lay.width / 2;
      ctx.textAlign = "center";
      for (let li = 0; li < lay.lines.length; li++) {
        const line = lay.lines[li];
        // 行垂直居中：文字块（含底框）四边留白一致，字在框里上下居中
        const ly = s.y + li * lay.lineHeight + lay.lineHeight / 2;
        if (st.outlineColor && st.outlineWidth > 0) {
          ctx.strokeStyle = rgbaOf(st.outlineColor, st.outlineAlpha);
          ctx.lineWidth = st.outlineWidth;
          ctx.strokeText(line, cx, ly);
        }
        ctx.fillStyle = s.color;
        ctx.fillText(line, cx, ly);
      }
      ctx.textAlign = "left";
      if (!st.bg && st.shadow) clearShadow(ctx);
    } else if (s.kind === "mosaic") {
      if (opts?.skipMosaic === i) {
        // 拖拽/缩放中的马赛克：虚线框 + 框内半透明主题色覆盖，
        // 让用户一眼看到当前框住的区域（松手后才真正绘制）。
        if (opts?.mosaicHint) {
          ctx.fillStyle = opts.mosaicHint;
          ctx.fillRect(s.x, s.y, s.w, s.h);
        }
        drawDashedBox(ctx, s.x, s.y, s.w, s.h);
      } else {
        // 无源蜂窝：色相偏移按框位置缓存，框一变就重算（只读框外环带，框内一个像素都不取样）
        const key = `${Math.round(s.x)},${Math.round(s.y)},${Math.round(s.w)},${Math.round(s.h)}`;
        const hit = honeyShiftCache.get(s);
        let shift = hit && hit.key === key ? hit.shift : 0;
        if (bitmap && (!hit || hit.key !== key)) {
          shift = ringHueShift(bitmap, bitmapW, bitmapH, s.x, s.y, s.w, s.h, scale);
          honeyShiftCache.set(s, { key, shift });
        }
        drawHoneycomb(ctx, s.x, s.y, s.w, s.h, s.block, shift);
      }
    }
    ctx.restore();
  }
}
