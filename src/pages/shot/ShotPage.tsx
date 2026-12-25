import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as RPointerEvent,
} from "react";
import ReactCrop, { type PercentCrop, type PixelCrop } from "react-image-crop";
import "react-image-crop/dist/ReactCrop.css";
import { listen } from "@tauri-apps/api/event";
import { api, toLocalUrl } from "../../lib/api";
import type { Shape as AnnotShape } from "./annot";

const ANNOT_KIND_ZH: Record<AnnotShape["kind"], string> = {
  pen: "画笔",
  rect: "矩形",
  ellipse: "椭圆",
  arrow: "箭头",
  text: "文字",
  mosaic: "马赛克",
};
import { locateFrameInCanvas } from "./longStitch";
import { isUsableDoc, readCache, vlmCacheKey, writeCache } from "../../lib/ocr-cache";
import { useI18nStore, type I18nKey } from "../../store/i18n";
import { normalizeDefaultWatermarkId, type WatermarkTone } from "../../lib/watermark-builtin";
import { PALETTE_ANNOTATION, useThemeStore } from "../../store/theme";
import type { ShotInit, ShotWindowInfo, WatermarkAsset } from "../../types";
import {
  DEFAULT_FILL_STYLE,
  DEFAULT_TEXT_STYLE,
  TEXT_SIZE,
  drawDraftBox,
  drawSelection,
  drawShapes,
  drawTextEditGuide,
  drawWatermark,
  hitHandle,
  hitTestShape,
  layoutText,
  loadWatermarkImage,
  measureTextWidth,
  sampleRelLuminance,
  wmSampleRegionOf,
  moveShape,
  resizeShape,
  rgbaOf,
  wmTintOf,
  setAnnotationFontFamily,
  textEditHandles,
  textPadOf,
  WM_DEFAULTS,
  WM_IMAGE_SIZE,
  wmLayerOf,
  wmSpecOf,
  type Bounds,
  type FillStyle,
  type Shape,
  type ShadowStyle,
  type TextStyle,
  type WmLayer,
} from "./annot";
import "./shot.css";
import { RangeNum, SliderNum } from "./SliderNum";
import SelectField from "../../components/SelectField";
import AnnotIcon from "../../components/annotation/AnnotIcon";
import WatermarkPanel, { type WmPanelPatch } from "../../components/annotation/WatermarkPanel";
import {
  DEFAULT_MIXED,
  ensureFontsLoaded,
  mixedFontCss,
  setMixedFonts,
} from "../../lib/shotFonts";

const FULL: PercentCrop = { unit: "%", x: 0, y: 0, width: 100, height: 100 };

/** 每张截图结束/取消后，下一次开启全部回到这些默认值 */
const DEFAULTS = { color: "#FF3B30", stroke: 3, textSize: TEXT_SIZE, block: 12 };

/** 蜂窝格半径下限：再小就看不出是蜂窝，只会糊成一片 */
const CELL_MIN = 6;

/**
 * 标注固定色板（2026-11-24）：不再随主题配色变化。
 * 朱红为默认色并置顶；白色保留但需在 UI 上加描边以便浅底可见。
 * 顺序：朱红 / 琥珀 / 青绿 / 天蓝 / 紫 / 墨黑 / 白。
 */
const ANNOTATION_PRESETS = [
  "#FF3B30",
  "#FF9F0A",
  "#34C759",
  "#0A84FF",
  "#AF52DE",
  "#1C1C28",
  "#FFFFFF",
] as const;
const LIGHT_SWATCH = "#FFFFFF";

/** 水印资源/默认设置在 shot WebView 生命周期内只拉一次；设置变更由 wm-changed 事件失效 */
type WmSettingsSnapshot = {
  assets: WatermarkAsset[];
  defaultId: string;
  defaultMode: "tile" | "single";
};
let wmSnapshot: WmSettingsSnapshot | null = null;
let wmSnapshotPromise: Promise<WmSettingsSnapshot> | null = null;
function loadWmSettings(force = false): Promise<WmSettingsSnapshot> {
  if (!force && wmSnapshot) return Promise.resolve(wmSnapshot);
  if (!force && wmSnapshotPromise) return wmSnapshotPromise;
  wmSnapshotPromise = Promise.all([api.listWatermarks(), api.getSettings()])
    .then(([list, cfg]) => {
      const snap: WmSettingsSnapshot = {
        assets: list,
        defaultId: normalizeDefaultWatermarkId(cfg.default_watermark_id),
        defaultMode: cfg.default_watermark_mode === "single" ? "single" : "tile",
      };
      wmSnapshot = snap;
      return snap;
    })
    .finally(() => {
      wmSnapshotPromise = null;
    });
  return wmSnapshotPromise;
}
function invalidateWmSettings() {
  wmSnapshot = null;
}

type Tool = "select" | "pen" | "rect" | "ellipse" | "arrow" | "text" | "mosaic" | "watermark";
const TOOLS: { id: Tool; labelKey: I18nKey }[] = [
  { id: "select", labelKey: "shotToolSelect" },
  { id: "pen", labelKey: "shotToolPen" },
  { id: "rect", labelKey: "shotToolRect" },
  { id: "ellipse", labelKey: "shotToolEllipse" },
  { id: "arrow", labelKey: "shotToolArrow" },
  { id: "text", labelKey: "shotToolText" },
  { id: "mosaic", labelKey: "shotToolMosaic" },
  { id: "watermark", labelKey: "shotToolWatermark" },
];

/**
 * 预览画布像素预算：16K（15360×8640 ≈ 1.3 亿像素）一次性按 dpr 渲染会直接吃掉数 GB 显存，
 * 这里把「逻辑尺寸 × 有效 dpr」限制在预算内，超出时按比例降采样（坐标仍是逻辑像素）。
 * 12MP 足够 4K@100% 保持 1:1，同时 8K/16K 也只分配 ~12MP 的后备缓冲。
 */
const PREVIEW_PIXEL_BUDGET = 12_000_000;

/**
 * 选区 / 标注框的墨色：按底图平均感知亮度在「白」与「近黑」之间二选一。
 * 深色截图原来那条纯白虚线与底图贴色、几乎看不见；这里保持单色单线，只换颜色。
 * 结果按底图对象缓存，32×32 缩略图采样一次即可。
 */
function frameInk(cache: { bmp: CanvasImageSource | null; ink: string }, bmp: CanvasImageSource): string {
  if (cache.bmp === bmp) return cache.ink;
  cache.ink = frameIsDark(bmp) ? "rgba(255, 255, 255, 0.95)" : "rgba(24, 26, 30, 0.86)";
  cache.bmp = bmp;
  return cache.ink;
}

/** 底图平均亮度是否偏暗（32×32 缩略图采样，够用且几乎无成本） */
function frameIsDark(bmp: CanvasImageSource): boolean {
  try {
    const cv = document.createElement("canvas");
    cv.width = 32;
    cv.height = 32;
    const g = cv.getContext("2d", { willReadFrequently: true });
    if (!g) return true;
    g.drawImage(bmp, 0, 0, 32, 32);
    const d = g.getImageData(0, 0, 32, 32).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) {
      sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    }
    return sum / (d.length / 4) / 255 < 0.5;
  } catch {
    return true;
  }
}

/**
 * 内置水印「自动」用色的采样：取水印实际覆盖的那块（单个模式）或整幅（铺满），
 * 换算成位图坐标后算平均相对亮度。area 是 CSS 坐标，bmpW 是位图宽，vw 是画布 CSS 宽。
 */
function wmAutoLuminance(bmp: CanvasImageSource | null, layer: WmLayer, area: Bounds, bmpW: number, vw: number): number {
  if (!bmp) return 1;
  const region = wmSampleRegionOf(layer, area);
  if (!region) return sampleRelLuminance(bmp);
  const k = vw > 0 ? bmpW / vw : 1;
  return sampleRelLuminance(bmp, {
    x: region.x * k,
    y: region.y * k,
    w: region.w * k,
    h: region.h * k,
  });
}

/** 十六进制色 → "r, g, b"（给 CSS rgba() 用） */
function hexToRgbTriple(hex: string, fallback: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

/**
 * 面板落位（R7）：贴选区、不压在选区上。
 * - 先看左右两侧：能放下就取空隙更大的一侧（面板贴在图片旁边，不掉到图片下方）
 * - 左右都放不下，再退到下方 / 上方，同样取空隙更大者
 * - 四边都放不下（选区几乎占满屏）→ 退化到屏幕四角中离选区最远的一角
 * - 无选区时贴右上角，避开工具栏
 */
function placePanelNearSelection(
  crop: { x: number; y: number; width: number; height: number } | null,
  pw: number,
  ph: number,
): { x: number; y: number } {
  const m = 8;
  const gap = 12;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pw2 = Math.min(pw, vw - m * 2);
  const ph2 = Math.min(ph, vh - m * 2);
  const clampX = (x: number) => Math.max(m, Math.min(x, vw - pw2 - m));
  const clampY = (y: number) => Math.max(m, Math.min(y, vh - ph2 - m));

  if (!crop || crop.width <= 1 || crop.height <= 1) {
    return { x: clampX(vw - pw2 - 16), y: clampY(72) };
  }

  const spaces = {
    below: vh - (crop.y + crop.height) - m,
    above: crop.y - m,
    right: vw - (crop.x + crop.width) - m,
    left: crop.x - m,
  } as const;
  const fits = {
    below: spaces.below >= ph2 + gap,
    above: spaces.above >= ph2 + gap,
    right: spaces.right >= pw2 + gap,
    left: spaces.left >= pw2 + gap,
  } as const;

  // 贴图一侧优先（左右看哪边空隙大），左右都放不下才退到上下
  const sideSides = ["right", "left"] as const;
  const topBottom = ["below", "above"] as const;
  let best: "right" | "left" | "below" | "above" | null = null;
  let bestSpace = -1;
  for (const group of [sideSides, topBottom]) {
    for (const side of group) {
      if (!fits[side]) continue;
      if (spaces[side] > bestSpace) {
        bestSpace = spaces[side];
        best = side;
      }
    }
    if (best) break;
  }

  if (best === "below") {
    return {
      x: clampX(crop.x + crop.width - pw2),
      y: clampY(crop.y + crop.height + gap),
    };
  }
  if (best === "above") {
    return {
      x: clampX(crop.x + crop.width - pw2),
      y: clampY(crop.y - ph2 - gap),
    };
  }
  if (best === "right") {
    return {
      x: clampX(crop.x + crop.width + gap),
      y: clampY(crop.y + (crop.height - ph2) / 2),
    };
  }
  if (best === "left") {
    return {
      x: clampX(crop.x - pw2 - gap),
      y: clampY(crop.y + (crop.height - ph2) / 2),
    };
  }

  // 四边都放不下：四角里挑「与选区分离最远」的一角
  const corners = [
    { x: m, y: m },
    { x: vw - pw2 - m, y: m },
    { x: m, y: vh - ph2 - m },
    { x: vw - pw2 - m, y: vh - ph2 - m },
  ];
  let pick = corners[0];
  let pickScore = -1;
  for (const c of corners) {
    const sepX = Math.max(0, crop.x - (c.x + pw2), c.x - (crop.x + crop.width));
    const sepY = Math.max(0, crop.y - (c.y + ph2), c.y - (crop.y + crop.height));
    const score = sepX + sepY;
    if (score > pickScore) {
      pickScore = score;
      pick = c;
    }
  }
  return { x: clampX(pick.x), y: clampY(pick.y) };
}

/** 8 锚点对应的缩放光标（0 左上 / 1 上中 / 2 右上 / 3 左中 / 4 右中 / 5 左下 / 6 下中 / 7 右下） */
const CURSOR_BY_HANDLE = [  "nwse-resize",
  "ns-resize",
  "nesw-resize",
  "ew-resize",
  "ew-resize",
  "nesw-resize",
  "ns-resize",
  "nwse-resize",
];

function cursorForHandle(s: Shape | undefined, handle: number): string {
  // 箭头两端点是自由拖动的端点，给 move 光标
  if (s?.kind === "arrow") return "move";
  return CURSOR_BY_HANDLE[handle] ?? "default";
}

/** 文字编辑中锚点外扩的距离（不遮挡输入区） */
const EDIT_RING_PAD = 8;
/** 投影开启时的默认参数（全部可调） */
const DEFAULT_SHADOW: ShadowStyle = { color: "#000000", alpha: 0.4, blur: 8, offsetX: 2, offsetY: 2 };

/** 文字快速模板：精简为 5 个高频项，白字黑描边为默认 */
const TEXT_TEMPLATES: { id: string; labelKey: I18nKey; color: string; style: Partial<TextStyle> }[] = [
  {
    id: "white-outline",
    labelKey: "tplWhiteOutline",
    color: "#FFFFFF",
    style: { outlineColor: "#000000", outlineAlpha: 1, outlineWidth: 3 },
  },
  { id: "plain", labelKey: "tplPlain", color: "#FF3B30", style: {} },
  {
    id: "yellow-bg",
    labelKey: "tplYellowBg",
    color: "#111111",
    style: { bg: "#ffe066", bgAlpha: 1, bgRadius: 4, bgPadding: 6 },
  },
  {
    id: "dark-bg",
    labelKey: "tplDarkBg",
    color: "#ffffff",
    style: { bg: "#111111", bgAlpha: 0.85, bgRadius: 6, bgPadding: 6 },
  },
  {
    id: "card",
    labelKey: "tplCard",
    color: "#111111",
    style: {
      bg: "#ffffff",
      bgAlpha: 0.96,
      bgRadius: 12,
      bgPadding: 10,
      borderColor: "#111111",
      borderAlpha: 0.12,
      borderWidth: 1,
      borderRadius: 12,
      shadow: { color: "#000000", alpha: 0.3, blur: 10, offsetX: 0, offsetY: 4 },
    },
  },
];
/** 编辑中 6 个锚点的光标（左上/右上/左中/右中/左下/右下） */
const CURSOR_EDIT_HANDLE = [
  "nwse-resize",
  "nesw-resize",
  "ew-resize",
  "ew-resize",
  "nesw-resize",
  "nwse-resize",
];

type BitmapEntry = { path: string; bitmap: ImageBitmap };

/** 文字编辑器状态：shapeIndex 为空表示新建，w 有值表示多行（拖拽宽度） */
type TextEdit = {
  x: number;
  y: number;
  value: string;
  color: string;
  size: number;
  w?: number;
  style?: TextStyle;
  shapeIndex?: number;
};

/** 后端 ShotWindowInfo.content（网页内容区，物理像素，同一坐标系） */
type WinContent = { x: number; y: number; w: number; h: number };
type ShotWin = ShotWindowInfo & { content?: WinContent | null };
/** 映射到覆盖层 CSS 坐标的窗口矩形 */
type WinCssRect = ShotWin & {
  cssX: number;
  cssY: number;
  cssW: number;
  cssH: number;
  contentCss?: { x: number; y: number; w: number; h: number } | null;
};
/** 窗口识别模式：auto=悬停整窗、进入内容区自动高亮内容区；window/content=Tab 强制 */
type PickMode = "auto" | "window" | "content";
/** 桌面识别：按光标位置决定选区（整屏含任务栏 / 工作区不含任务栏 / 只有任务栏） */
type DeskPick = "full" | "work" | "taskbar";
/** 显示器矩形（已映射到覆盖层 CSS 坐标） */
type MonCssRect = {
  x: number;
  y: number;
  w: number;
  h: number;
  work: { x: number; y: number; w: number; h: number };
  cursor: boolean;
};
type HoverPick = {
  left: number;
  top: number;
  width: number;
  height: number;
  mode: "window" | "content" | "desktop" | "work" | "taskbar";
  title: string;
};

/** 图层选区 → 覆盖层 CSS 矩形（无有效选区时 = 整帧） */
function layerCssRect(
  pct: PercentCrop | null,
  vw: number,
  vh: number,
): { x: number; y: number; w: number; h: number } {
  const valid = !!pct && pct.width > 0.1 && pct.height > 0.1;
  if (!valid) return { x: 0, y: 0, w: vw, h: vh };
  const p = pct as PercentCrop;
  return {
    x: Math.max(0, (p.x / 100) * vw),
    y: Math.max(0, (p.y / 100) * vh),
    w: Math.min(vw, (p.width / 100) * vw),
    h: Math.min(vh, (p.height / 100) * vh),
  };
}

/** 选中后的拖动/缩放手势 */
type Gesture =
  | { mode: "move"; index: number; orig: Shape; sx: number; sy: number; copied?: boolean }
  | { mode: "resize"; index: number; handle: number; orig: Shape };

function cloneShape(s: Shape): Shape {
  return JSON.parse(JSON.stringify(s)) as Shape;
}

/** 编辑文字时拖锚点改宽度的临时手势 */
type EditGesture = { handle: number; orig: TextEdit; box: Bounds; pad: number };

/** 文字自然宽度（按 \n 分行取最长一行） */
function textNaturalWidth(text: string, size: number): number {
  return Math.max(1, ...text.split("\n").map((l) => measureTextWidth(l, size)));
}

function textMaxWidth(x: number, pad: number): number {
  return Math.max(60, window.innerWidth - x - pad - 20);
}

/** 单行文字超屏时自动转为换行宽度 w（不改文字内容） */
function normalizeTextForScreen(te: TextEdit): TextEdit {
  if (te.w) return te;
  const pad = textPadOf(te.style);
  const maxW = textMaxWidth(te.x, pad);
  if (textNaturalWidth(te.value, te.size) <= maxW) return te;
  return { ...te, w: Math.round(maxW) };
}

/** 编辑中文字框（含背景 padding 的外框） */
function textEditBox(te: TextEdit): Bounds {
  const lay = layoutText({ text: te.value, size: te.size, w: te.w });
  const pad = textPadOf(te.style);
  return {
    x: te.x - pad,
    y: te.y - pad,
    w: Math.max(24, (te.w ?? lay.width) + pad * 2),
    h: Math.max(8, lay.height + pad * 2),
  };
}

function hitTextEditHandle(box: Bounds, x: number, y: number): number | null {
  const pts = textEditHandles(box, EDIT_RING_PAD);
  for (let i = 0; i < pts.length; i++) {
    if (Math.abs(x - pts[i][0]) <= 8 && Math.abs(y - pts[i][1]) <= 8) return i;
  }
  return null;
}

function kindToTool(s: Shape): Tool {
  return s.kind;
}

/** data URL → ImageBitmap（WebView2 的 fetch 对超长 data URL 会失败，走 <img>） */
function decodeShotFrame(dataUrl: string): Promise<ImageBitmap> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      createImageBitmap(img).then(resolve, reject);
    };
    img.onerror = () => reject(new Error("滚动帧解码失败"));
    img.src = dataUrl;
  });
}


/** 数值输入框：滑杆负责快速调，这里可键入任意正整数（界面上限已取消，仅做安全钳制） */
function NumField({
  value,
  min,
  onCommit,
  label,
}: {
  value: number;
  min: number;
  onCommit: (n: number) => void;
  label: string;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => {
    setDraft(String(value));
  }, [value]);
  const onChange = (raw: string) => {
    setDraft(raw);
    const n = Math.round(Number(raw));
    if (Number.isFinite(n) && n >= min) onCommit(Math.min(100000, n));
  };
  return (
    <input
      className="shot-num-input"
      type="number"
      min={min}
      step={1}
      value={draft}
      aria-label={label}
      onChange={(e) => onChange(e.target.value)}
      onBlur={() => setDraft(String(value))}
    />
  );
}

/** 样式面板的一行开关 */
function StyleToggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="shot-style-row shot-style-toggle">
      <span>{label}</span>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

/** 样式面板的颜色行 */
function StyleColor({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className={`shot-style-row${disabled ? " disabled" : ""}`}>
      <span>{label}</span>
      <input
        type="color"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

/** 样式面板的数值行：统一「滑块快速调 + 数字框精确输入」（0 或负数也允许，例如投影偏移） */
function StyleNum({
  label,
  value,
  onChange,
  min = 0,
  max,
  unit,
  inputMin,
  inputMax,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  unit?: string;
  /** 数字框允许更宽的范围（滑块仍按 min/max） */
  inputMin?: number;
  inputMax?: number;
}) {
  const fallbackMax = Math.max(min + 100, Math.round(Math.abs(value)) + 20);
  return (
    <SliderNum
      label={label}
      value={value}
      min={min}
      max={max ?? fallbackMax}
      unit={unit}
      inputMin={inputMin}
      inputMax={inputMax}
      onChange={onChange}
    />
  );
}

/**
 * 详细样式卡片外壳（2026-11-24 重构）：标题行放开关，勾选后两列网格展示参数。
 * 关闭时只留标题行，大幅压缩面板高度。
 */
function StyleGroupCard({
  label,
  checked,
  onChange,
  children,
  fixed,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  children?: React.ReactNode;
  /** 固定项（如边框透明度）：无开关，始终展开 */
  fixed?: boolean;
}) {
  return (
    <div className={`shot-style-card${checked ? " on" : ""}`}>
      <div className="shot-style-card-head">
        <span>{label}</span>
        {fixed ? null : (
          <button
            type="button"
            className={`shot-mini-switch${checked ? " on" : ""}`}
            aria-label={label}
            aria-pressed={checked}
            onClick={() => onChange(!checked)}
          >
            <i />
          </button>
        )}
      </div>
      {checked && <div className="shot-style-card-grid">{children}</div>}
    </div>
  );
}

/** 卡片内的紧凑颜色项：色块 + 标签（保留原生取色器） */
function MiniColorItem({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="shot-mini-item">
      <span>{label}</span>
      <input type="color" value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} />
    </label>
  );
}

/** 卡片内的紧凑数字项：label + 可键入数字框 + 单位（不用滑块，省横向空间） */
/**
 * 详细样式卡片里的数值项：标签 + 拉杆 + 数字框 + 单位。
 * 不传 max 即无上限（拉杆拖到底自动延长行程），只有 0–100% 这类才给 max。
 */
function MiniNumItem({
  label,
  value,
  onChange,
  min = 0,
  max,
  unit,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  unit?: string;
}) {
  // 百分比天然有界（0–100），其余（字号 / 圆角 / 内边距 / 线宽）不设上限
  const hardMax = max ?? (unit === "%" ? 100 : undefined);
  return (
    <div className="shot-mini-item">
      <span className="shot-mini-label">{label}</span>
      <div className="shot-mini-row">
        <RangeNum
          value={value}
          onChange={onChange}
          min={min}
          max={hardMax}
          unit={unit}
          ariaLabel={label}
          inputWidth={48}
        />
      </div>
    </div>
  );
}

export default function ShotPage() {
  const t = useI18nStore((s) => s.t);

  const palette = useThemeStore((s) => s.palette);
  const annotation = PALETTE_ANNOTATION[palette];
  // 色板固定为 7 色（不随主题变化）；主题仅保留给水印提示 / 面板强调色使用
  const presetColors: readonly string[] = ANNOTATION_PRESETS;

  // 标注默认色固定为醒目朱红（明暗背景都清晰），不随主题配色变化；已有形状不受影响
  useEffect(() => {
    setColor(DEFAULTS.color);
  }, [palette]);
  const [init, setInit] = useState<ShotInit | null>(null);
  const [src, setSrc] = useState("");
  const [crop, setCrop] = useState<PixelCrop>();
  const [pct, setPct] = useState<PercentCrop | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [barPos, setBarPos] = useState<{ left: number; top: number } | null>(null);
  const [sizePos, setSizePos] = useState<{ left: number; top: number } | null>(null);
  /** 尺寸胶囊是否退化到选区内（此时用半透明磨砂底，保证不遮挡框内画面） */
  const [sizeInside, setSizeInside] = useState(false);
  const [tool, setTool] = useState<Tool>("select");
  const [color, setColor] = useState(DEFAULTS.color);
  const [stroke, setStroke] = useState(DEFAULTS.stroke);
  const [textSize, setTextSize] = useState(DEFAULTS.textSize);
  const [block, setBlock] = useState(DEFAULTS.block);
  const [shapes, setShapes] = useState<Shape[]>([]);
  const [draft, setDraft] = useState<Shape | null>(null);
  const [textEdit, setTextEditState] = useState<TextEdit | null>(null);
  const [textPreview, setTextPreview] = useState<Bounds | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [cursor, setCursor] = useState("default");
  const [textStyle, setTextStyle] = useState<TextStyle>({ ...DEFAULT_TEXT_STYLE });
  /** 当前文字预设 id（用于快捷样式选中态），默认白字黑描边 */
  const [activeTpl, setActiveTpl] = useState<string>("white-outline");
  const [fillStyle, setFillStyle] = useState<FillStyle>({ ...DEFAULT_FILL_STYLE });
  const [styleOpen, setStyleOpen] = useState(false);
  const [ctxOpen, setCtxOpen] = useState(false);
  const [ctxPos, setCtxPos] = useState<{ x: number; y: number } | null>(null);
  /** 用户手动拖过面板后置位：之后任何工具切换 / 参数修改都不再自动重排 */
  const ctxDraggedRef = useRef(false);
  /** 水印是否启用（水印不是标注图层，始终铺满选区，无独立框） */
  const [wmEnabled, setWmEnabled] = useState(false);
  const [wmMode, setWmMode] = useState<"tile" | "single">(WM_DEFAULTS.mode);
  const [wmText, setWmText] = useState(WM_DEFAULTS.text);
  const [wmSize, setWmSize] = useState(WM_DEFAULTS.size);
  const [wmColor, setWmColor] = useState(WM_DEFAULTS.color);
  const [wmAlpha, setWmAlpha] = useState(WM_DEFAULTS.alpha);
  const [wmAngle, setWmAngle] = useState(WM_DEFAULTS.angle);
  const [wmGapX, setWmGapX] = useState(WM_DEFAULTS.gapX);
  const [wmGapY, setWmGapY] = useState(WM_DEFAULTS.gapY);
  const [wmOffset, setWmOffset] = useState({ x: WM_DEFAULTS.offsetX, y: WM_DEFAULTS.offsetY });
  const [wmAssets, setWmAssets] = useState<WatermarkAsset[]>([]);
  const [wmAssetId, setWmAssetId] = useState<string | undefined>(undefined);
  /** 内置徽标用色：自动（按底图亮度）/ 深墨 / 白 */
  const [wmTone, setWmTone] = useState<WatermarkTone>("auto");
  const [wmImage, setWmImage] = useState<string | undefined>(undefined);
  /** 已添加的水印图层（可多层叠加） */
  const [wmLayers, setWmLayers] = useState<WmLayer[]>([]);
  /** 当前面板正在编辑的图层 id（null = 还没有图层） */
  const [wmSelId, setWmSelId] = useState<string | null>(null);
  const wmSeqRef = useRef(0);
  const wmLayersRef = useRef<WmLayer[]>([]);
  wmLayersRef.current = wmLayers;
  const wmSelIdRef = useRef<string | null>(null);
  wmSelIdRef.current = wmSelId;
  /** 设置里选择的默认水印资源 id（空 = 内置带副标徽标，见 normalizeDefaultWatermarkId） */
  const [defaultWmId, setDefaultWmId] = useState("");
  /** 设置里选择的默认水印模式（tile = 文档式平铺 / single = 单独一个） */
  const [defaultWmMode, setDefaultWmMode] = useState<"tile" | "single">("tile");
  const [fontTick, setFontTick] = useState(0);
  const [windowRects, setWindowRects] = useState<WinCssRect[]>([]);
  /** 显示器矩形：悬停桌面时按光标所在屏幕与屏幕位置高亮（含/不含任务栏、或只有任务栏） */
  const [monitorRects, setMonitorRects] = useState<MonCssRect[]>([]);
  const [hoverPick, setHoverPick] = useState<HoverPick | null>(null);
  /** 整窗/内容区识别模式（Tab 切换） */
  const [pickMode, setPickMode] = useState<PickMode>("auto");
  const [historyPos, setHistoryPos] = useState(0);
  const [historyLen, setHistoryLen] = useState(1);
  const [bitmapTick, setBitmapTick] = useState(0);
  /** 底图就绪后才淡入覆盖层内容，消除激活瞬间的黑屏/空白闪烁 */
  const [frameVisible, setFrameVisible] = useState(false);
  const ctxOpenRef = useRef(false);
  const srcRef = useRef("");
  const initRef = useRef<ShotInit | null>(null);
  const readyPathRef = useRef("");
  const imgRef = useRef<HTMLImageElement | null>(null);
  const windowRectsKeyRef = useRef("");
  /** 桌面识别用的显示器矩形（ref 供事件回调同步读取） */
  const monitorRectsRef = useRef<MonCssRect[]>([]);
  /** 最近一次指针位置：模式变化后就地重算高亮 */
  const pointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const sizeRef = useRef<HTMLDivElement | null>(null);
  const annotRef = useRef<HTMLCanvasElement | null>(null);
  const ctxPanelRef = useRef<HTMLDivElement | null>(null);
  /** 工具栏所选朝向（below/above）：只在选区变化时重新决策 */
  const barSideRef = useRef<"below" | "above" | null>(null);
  const cancelingRef = useRef(false);
  const shapesRef = useRef<Shape[]>([]);
  const draftRef = useRef<Shape | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const textEditRef = useRef<TextEdit | null>(null);
  const selRef = useRef<number | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  /** Ctrl+C 复制的标注形状，供 Ctrl+V 粘贴 */
  const clipboardShapeRef = useRef<Shape | null>(null);
  const cropRef = useRef<PixelCrop | undefined>(undefined);
  const cropReadyRef = useRef(false);
  const textPreviewRef = useRef<Bounds | null>(null);
  const penPointsRef = useRef<[number, number][]>([]);
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const editGestureRef = useRef<EditGesture | null>(null);
  /** 水印拖动：记录指针起点与起始相位偏移 */
  const wmDragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  /** 水印参数是否已初始化（关闭后再开会话内保留用户上一次设置） */
  const wmConfiguredRef = useRef(false);
  const historyRef = useRef<Shape[][]>([[]]);
  const historyIndexRef = useRef(0);
  const historyTimerRef = useRef<number | null>(null);
  const winClickRef = useRef<{ id: number; sx: number; sy: number; moved: boolean } | null>(null);
  const bitmapRef = useRef<BitmapEntry | null>(null);
  /** 选区/标注框的墨色：由底图平均亮度决定（深色底→白，浅色底→近黑），只保留一条线 */
  const inkRef = useRef<{ bmp: CanvasImageSource | null; ink: string }>({
    bmp: null,
    ink: "rgba(255, 255, 255, 0.95)",
  });
  const shotRootRef = useRef<HTMLDivElement | null>(null);
  const bitmapPromiseRef = useRef<{ path: string; promise: Promise<BitmapEntry> } | null>(null);

  /** 长截图：采集态 / 是否已框选 / 长图实际物理高度 */
  const [longMode, setLongMode] = useState(false);
  const [longReady, setLongReady] = useState(false);
  const [longHeight, setLongHeight] = useState(0);
  /** 长截图实时预览（纯预览，不带按钮；直接画在截图覆盖层里，保证一定可见） */
  const [longPreviewUrl, setLongPreviewUrl] = useState("");
  const [longPreviewPx, setLongPreviewPx] = useState(0);
  /** 穿透期间由全局鼠标钩子驱动的 ✅/❌ 悬停高亮：0=无 1=完成 2=取消 */
  const [longHover, setLongHover] = useState(0);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const longModeRef = useRef(false);
  const longReadyRef = useRef(false);
  longModeRef.current = longMode;
  longReadyRef.current = longReady;
  const longCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const longViewRef = useRef<HTMLCanvasElement | null>(null);
  const longPrevRef = useRef<ImageData | null>(null);
  const longBaseRef = useRef({ w: 0, h: 0 });
  const longOffsetRef = useRef(0);
  /** 上一次接受的滚动量，作为等高列表行周期歧义时的速度先验 */
  const longShiftRef = useRef(0);
  const longBusyRef = useRef(false);
  /** 第一帧只作基线（真实画面 vs 冻结帧差异大），不参与拼接，避免初始跳变 */
  const longFirstFrameRef = useRef(true);
  /** 采集期间隐藏冻结帧 img，让用户看到并抓到底层真实滚动画面 */
  const [longCapturing, setLongCapturing] = useState(false);
  const longCapturingRef = useRef(false);
  longCapturingRef.current = longCapturing;
  const pctRef = useRef<PercentCrop | null>(null);

  const setTextEdit = useCallback((next: TextEdit | null) => {
    textEditRef.current = next;
    setTextEditState(next);
  }, []);

  const selectShape = useCallback((index: number | null) => {
    selRef.current = index;
    setSel(index);
  }, []);

  /** 按屏幕位置决定桌面选区（桌面识别唯一入口，托盘不再有独立整屏入口）：
   *  - 屏幕下方那条（任务栏本身）→ 只有任务栏
   *  - 屏幕上 / 左 / 右边 → 整屏（含任务栏）
   *  - 桌面其余区域 → 工作区（不含任务栏） */
  const deskPickAt = (
    mon: MonCssRect,
    x: number,
    y: number,
  ): { rect: { x: number; y: number; w: number; h: number }; pick: DeskPick } => {
    const monBottom = mon.y + mon.h;
    const workBottom = mon.work.y + mon.work.h;
    // 下方条：任务栏露在桌面上方时（常见：任务栏在底部）
    const barH = monBottom - workBottom;
    if (barH >= 8 && y >= workBottom) {
      return {
        rect: { x: mon.x, y: workBottom, w: mon.w, h: barH },
        pick: "taskbar",
      };
    }
    // 边缘条厚度：优先取任务栏实际高度，取不到时按 48px
    const edge = Math.max(24, Math.min(96, barH >= 8 ? barH : 48));
    const nearEdge =
      y <= mon.y + edge ||
      x <= mon.x + edge ||
      x >= mon.x + mon.w - edge;
    if (nearEdge) {
      return { rect: { x: mon.x, y: mon.y, w: mon.w, h: mon.h }, pick: "full" };
    }
    return {
      rect: { x: mon.work.x, y: mon.work.y, w: mon.work.w, h: mon.work.h },
      pick: "work",
    };
  };

  const updateShape = useCallback((index: number, next: Shape | ((prev: Shape) => Shape)) => {
    const list = shapesRef.current.slice();
    if (!list[index]) return;
    list[index] = typeof next === "function" ? next(list[index]) : next;
    shapesRef.current = list;
    setShapes(list);
  }, []);

  /** 把当前（或指定）形状列表压入历史；用于撤销/重做 */
  const recordHistory = useCallback((snap?: Shape[]) => {
    const list = (snap ?? shapesRef.current).slice();
    const h = historyRef.current.slice(0, historyIndexRef.current + 1);
    h.push(list);
    // 审计 D8：历史最多保留 100 步，避免长时间编辑内存膨胀
    while (h.length > 100) h.shift();
    historyRef.current = h;
    historyIndexRef.current = h.length - 1;
    setHistoryPos(h.length - 1);
    setHistoryLen(h.length);
  }, []);

  /** 拖滑杆时合并历史：静默 260ms 后再压一条，撤销不会逐 tick 后退 */
  const scheduleHistory = useCallback(() => {
    if (historyTimerRef.current != null) window.clearTimeout(historyTimerRef.current);
    historyTimerRef.current = window.setTimeout(() => {
      historyTimerRef.current = null;
      recordHistory();
    }, 260);
  }, [recordHistory]);

  const flushPendingHistory = useCallback(() => {
    if (historyTimerRef.current != null) {
      window.clearTimeout(historyTimerRef.current);
      historyTimerRef.current = null;
      recordHistory();
    }
  }, [recordHistory]);

  /** 新增一个标注形状（复制/粘贴共用） */
  const appendShape = useCallback((s: Shape, record = true) => {
    if (record) flushPendingHistory();
    const list = shapesRef.current.slice();
    list.push(s);
    shapesRef.current = list;
    setShapes(list);
    selectShape(list.length - 1);
    if (record) recordHistory(list);
    void api.logEvent("标注", `新增${ANNOT_KIND_ZH[s.kind] ?? s.kind}`);
  }, [flushPendingHistory, recordHistory, selectShape]);

  const deleteShape = useCallback((index: number) => {
    flushPendingHistory();
    const list = shapesRef.current.slice();
    if (index < 0 || index >= list.length) return;
    const removed = list[index];
    list.splice(index, 1);
    shapesRef.current = list;
    setShapes(list);
    const cur = selRef.current;
    if (cur === index) selectShape(null);
    else if (cur != null && cur > index) selectShape(cur - 1);
    recordHistory(list);
    void api.logEvent("标注", `删除${ANNOT_KIND_ZH[removed.kind] ?? "标注"}`);
  }, [flushPendingHistory, recordHistory, selectShape]);

  const resetLocal = useCallback(() => {
    // 长截图采集若仍在进行：停 Rust 轮询 + 恢复覆盖层鼠标 + 显示回冻结帧
    void api.longScrollEnd();
    setLongCapturing(false);
    setLongMode(false);
    setLongReady(false);
    initRef.current = null;
    readyPathRef.current = "";
    setFrameVisible(false);
    bitmapPromiseRef.current = null;
    bitmapRef.current?.bitmap.close();
    bitmapRef.current = null;
    shapesRef.current = [];
    setShapes([]);
    draftRef.current = null;
    setDraft(null);
    textEditRef.current = null;
    setTextEditState(null);
    textPreviewRef.current = null;
    setTextPreview(null);
    startRef.current = null;
    penPointsRef.current = [];
    selRef.current = null;
    setSel(null);
    gestureRef.current = null;
    editGestureRef.current = null;
    setDragging(false);
    setCursor("default");
    // 每张截图结束/取消后，工具与全部样式参数回到默认
    setColor(DEFAULTS.color);
    setStroke(DEFAULTS.stroke);
    setTextSize(DEFAULTS.textSize);
    setBlock(DEFAULTS.block);
    setTextStyle({ ...DEFAULT_TEXT_STYLE });
    setActiveTpl("white-outline");
    setFillStyle({ ...DEFAULT_FILL_STYLE });
    setStyleOpen(false);
    setCtxOpen(false);
    setCtxPos(null);
    setWmEnabled(false);
    setWmMode(WM_DEFAULTS.mode);
    setWmText(WM_DEFAULTS.text);
    setWmSize(WM_DEFAULTS.size);
    setWmColor(WM_DEFAULTS.color);
    setWmAlpha(WM_DEFAULTS.alpha);
    setWmAngle(WM_DEFAULTS.angle);
    setWmGapX(WM_DEFAULTS.gapX);
    setWmGapY(WM_DEFAULTS.gapY);
    setWmOffset({ x: WM_DEFAULTS.offsetX, y: WM_DEFAULTS.offsetY });
    setWmAssetId(undefined);
    setWmImage(undefined);
    setWmLayers([]);
    setWmSelId(null);
    wmDragRef.current = null;
    wmConfiguredRef.current = false;
    setFontTick((n) => n + 1);
    setLongMode(false);
    setLongReady(false);
    setLongHeight(0);
    setLongPreviewUrl("");
    setLongPreviewPx(0);
    longCanvasRef.current = null;
    longViewRef.current = null;
    longPrevRef.current = null;
    longBaseRef.current = { w: 0, h: 0 };
    longOffsetRef.current = 0;
    longBusyRef.current = false;
    longFirstFrameRef.current = true;
    setWindowRects([]);
    setMonitorRects([]);
    windowRectsKeyRef.current = "";
    setHoverPick(null);
    setPickMode("auto");
    winClickRef.current = null;
    historyRef.current = [[]];
    historyIndexRef.current = 0;
    setHistoryPos(0);
    setHistoryLen(1);
    setTool("select");
    srcRef.current = "";
    setInit(null);
    setSrc("");
    setCrop(undefined);
    setPct(null);
    setBarPos(null);
    setSizePos(null);
    setBusy(false);
    setError("");
  }, []);

  /** 冻结帧优先用后端内存直传的 data URL；旧数据回退 asset 文件 URL。 */
  const frameSource = useCallback((frame: ShotInit, bust = false) => {
    if (frame.data_url) return frame.data_url;
    return `${toLocalUrl(frame.path)}${bust ? `?t=${Date.now()}` : ""}`;
  }, []);

  /**
   * 把冻结帧解码成 ImageBitmap。
   * 关键：后端内存直传的 data URL 可达 700KB+，WebView2 的 fetch() 对超长 data URL
   * 会立即 `TypeError: Failed to fetch`（2026-11-24 实测），但 <img> 标签能正常加载。
   * 所以 data URL 一律走 <img> + createImageBitmap，彻底绕开 fetch；
   * 只有旧 asset 文件 URL 才用 fetch（路径短，且不会污染 canvas）。
   */
  const decodeFrameBitmap = useCallback(
    async (frame: ShotInit): Promise<ImageBitmap> => {
      const src = frameSource(frame);
      if (frame.data_url) {
        let img = imgRef.current;
        const reusable =
          !!img && img.src === src && img.complete && img.naturalWidth > 0;
        if (!reusable) {
          img = new Image();
          img.src = src;
          if (typeof img.decode === "function") {
            try {
              await img.decode();
            } catch {
              /* decode 失败时退回 onload 兜底 */
            }
          }
          if (!img.complete || img.naturalWidth === 0) {
            await new Promise<void>((resolve, reject) => {
              const el = img as HTMLImageElement;
              el.onload = () => resolve();
              el.onerror = () => reject(new Error(t("shotError")));
            });
          }
        }
        return await createImageBitmap(img as HTMLImageElement);
      }
      const res = await fetch(src);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await createImageBitmap(await res.blob());
    },
    [frameSource, t],
  );

  const prepare = useCallback(
    (next: ShotInit) => {
      const prev = initRef.current;
      if (prev && prev.path === next.path) {
        // 同一帧重复通知：图片还没真正就绪时换时间戳重载，避免只显示 spinner；
        // 已就绪则只补一次 ready，让强制显示的覆盖层出现，标注与面板参数原样保留。
        const el = imgRef.current;
        if (!el || !el.complete || el.naturalWidth === 0) {
          readyPathRef.current = "";
          setFrameVisible(false);
          srcRef.current = frameSource(next, true);
          setSrc(srcRef.current);
        } else {
          void api.shotReady().catch(() => {});
        }
        return;
      }
      // 会话恒为单帧：任何新的 prepare 都意味着一个全新会话，整体重置。
      resetLocal();
      cancelingRef.current = false;
      initRef.current = next;
      srcRef.current = frameSource(next, true);
      setInit(next);
      setSrc(srcRef.current);
    },
    [frameSource, resetLocal],
  );

  // 标注字体：默认按字符混合；字体就绪后强制重绘一次，避免用回退字体测量
  useEffect(() => {
    let cancelled = false;
    void ensureFontsLoaded().then(() => {
      if (cancelled) return;
      setMixedFonts(DEFAULT_MIXED);
      setAnnotationFontFamily(mixedFontCss());
      setFontTick((n) => n + 1);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // 水印资源：挂载时取一次，设置页变更通过 wm-changed 失效；不再随每次截图重拉。
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    const apply = (s: WmSettingsSnapshot) => {
      if (cancelled) return;
      setWmAssets(s.assets);
      setDefaultWmId(s.defaultId);
      setDefaultWmMode(s.defaultMode);
    };
    void loadWmSettings().then(apply).catch(() => {
      /* 水印资源/默认选择读取失败不阻断截图 */
    });
    void listen("wm-changed", () => {
      invalidateWmSettings();
      void loadWmSettings(true).then(apply).catch(() => {});
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // 拉取冻结帧原始像素：asset 协议的 <img> 会污染 canvas，需走 fetch -> ImageBitmap
  const ensureBitmap = useCallback(async (): Promise<BitmapEntry> => {
    const current = initRef.current;
    if (!current) throw new Error(t("shotError"));
    const cached = bitmapRef.current;
    if (cached && cached.path === current.path) return cached;
    const inflight = bitmapPromiseRef.current;
    if (inflight && inflight.path === current.path) return inflight.promise;

    const promise = (async () => {
      const bitmap = await decodeFrameBitmap(current);
      if (initRef.current?.path !== current.path) {
        bitmap.close();
        throw new Error(t("shotError"));
      }
      const entry: BitmapEntry = { path: current.path, bitmap };
      bitmapRef.current = entry;
      return entry;
    })();

    bitmapPromiseRef.current = { path: current.path, promise };
    // 失败不能静默吞掉：马赛克画不出内容的根因常常就是这里，必须留下日志
    void promise.catch((e) => {
      void api.logLine(`[shot-ui] ensureBitmap fail: ${String(e)}`).catch(() => {});
    });
    try {
      const entry = await promise;
      setBitmapTick((n) => n + 1);
      return entry;
    } finally {
      if (bitmapPromiseRef.current?.promise === promise) bitmapPromiseRef.current = null;
    }
  }, [decodeFrameBitmap, t]);

  // 取消必须零等待：本地状态立即清空（渲染器忙时 await IPC 会拖慢体感 1-2 秒），
  // 后端隐藏覆盖窗交给后台 fire-and-forget；全局 Esc 钩子也会并行 finalize。
  const cancel = useCallback(() => {
    if (cancelingRef.current || busy) return;
    cancelingRef.current = true;
    resetLocal();
    cancelingRef.current = false;
    // 不等待往返：窗口隐藏由后端 IPC 完成，本地 UI 不阻塞在它上面。
    void api.cancelShot().catch(() => {});
  }, [busy, resetLocal]);

  const addShape = useCallback((shape: Shape) => {
    flushPendingHistory();
    const next = [...shapesRef.current, shape];
    shapesRef.current = next;
    setShapes(next);
    recordHistory(next);
    void api.logEvent("标注", `绘制${ANNOT_KIND_ZH[shape.kind] ?? shape.kind}`);
  }, [flushPendingHistory, recordHistory]);

  const undo = useCallback(() => {
    flushPendingHistory();
    if (textEditRef.current) {
      setTextEdit(null);
      return;
    }
    if (historyIndexRef.current <= 0) return;
    historyIndexRef.current -= 1;
    const snap = historyRef.current[historyIndexRef.current].slice();
    shapesRef.current = snap;
    setShapes(snap);
    selectShape(null);
    setHistoryPos(historyIndexRef.current);
  }, [flushPendingHistory, selectShape, setTextEdit]);

  const redo = useCallback(() => {
    flushPendingHistory();
    if (textEditRef.current) {
      setTextEdit(null);
      return;
    }
    if (historyIndexRef.current >= historyRef.current.length - 1) return;
    historyIndexRef.current += 1;
    const snap = historyRef.current[historyIndexRef.current].slice();
    shapesRef.current = snap;
    setShapes(snap);
    selectShape(null);
    setHistoryPos(historyIndexRef.current);
  }, [flushPendingHistory, selectShape, setTextEdit]);

  /** 提交文字编辑：新建则追加，编辑已有则更新；空内容丢弃（编辑已有=删除） */
  const commitText = useCallback(() => {
    const raw = textEditRef.current;
    if (!raw) return;
    setTextEdit(null);
    const te = normalizeTextForScreen(raw);
    const text = te.value.trim() ? te.value : "";
    if (te.shapeIndex != null) {
      if (!text) {
        deleteShape(te.shapeIndex);
        return;
      }
      updateShape(te.shapeIndex, (prev) =>
        prev.kind === "text"
          ? {
              ...prev,
              text,
              color: te.color,
              size: te.size,
              x: te.x,
              ...(te.w ? { w: te.w } : {}),
              ...(te.style ? { style: te.style } : {}),
            }
          : prev,
      );
      recordHistory();
      return;
    }
    if (!text) return;
    const index = shapesRef.current.length;
    addShape({
      kind: "text",
      x: te.x,
      y: te.y,
      text,
      color: te.color,
      size: te.size,
      ...(te.w ? { w: te.w } : {}),
      style: te.style ?? { ...textStyle },
    });
    // 画完自动选中，可直接拖锚点实时调整
    selectShape(index);
  }, [addShape, deleteShape, recordHistory, selectShape, setTextEdit, textStyle, updateShape]);

  /** 双击已选中的文字：原位打开编辑器（编辑中也可以拖锚点改宽度） */
  const openTextEditorForShape = useCallback(
    (index: number) => {
      const s = shapesRef.current[index];
      if (!s || s.kind !== "text") return;
      setTextEdit(
        normalizeTextForScreen({
          x: s.x,
          y: s.y,
          w: s.w,
          value: s.text,
          color: s.color,
          size: s.size,
          style: s.style ?? { ...DEFAULT_TEXT_STYLE },
          shapeIndex: index,
        }),
      );
    },
    [setTextEdit],
  );

  // 事件回调走 ref，事件监听只订阅一次：prepare 的依赖会随编辑状态频繁变化，
  // 反复 retry 订阅会漏掉后端在退订间隙推来的 shot-prepare。
  const prepareRef = useRef(prepare);
  useEffect(() => {
    prepareRef.current = prepare;
  }, [prepare]);

  // 后端事件：shot-prepare = 新会话的冻结帧（会话恒为单帧，任何 prepare 都整体重置）
  useEffect(() => {
    const unPrepare = listen<ShotInit>("shot-prepare", (e) => prepareRef.current(e.payload));
    // 补偿通道：覆盖窗被 800ms 兜底强制显示时后端会发 shot-shown；若此时前端仍未拿到
    // 冻结帧（事件通道丢失 / 渲染器挂起后恢复），主动补拉一次，避免"空白覆盖层 + spinner"。
    const unShown = listen("shot-shown", () => {
      const el = imgRef.current;
      const imgReady =
        !!initRef.current && !!el && el.complete && el.naturalWidth > 0;
      if (imgReady) return;
      void api
        .takeShotInit()
        .then((p) => {
          if (p) prepareRef.current(p);
        })
        .catch(() => {});
    });
    // 覆盖窗可能在页面监听就绪前收到 prepare 事件，挂载后主动补拉
    void api
      .takeShotInit()
      .then((p) => {
        if (p && initRef.current?.path !== p.path) prepareRef.current(p);
      })
      .catch(() => {});
    return () => {
      void unPrepare.then((f) => f());
      void unShown.then((f) => f());
    };
  }, []);

  /**
   * 导出后销毁原始像素：关闭前端位图句柄、清掉后端冻结帧缓存。
   * 打码已经烧进导出的 PNG，原图此后没有任何用途，留着只是给攻击面开门。
   */
  const releaseSourcePixels = useCallback((bmp?: ImageBitmap | null) => {
    bitmapPromiseRef.current = null;
    const entry = bitmapRef.current;
    bitmapRef.current = null;
    if (entry) {
      try {
        entry.bitmap.close();
      } catch {
        /* 已关闭则忽略 */
      }
    }
    if (bmp && (!entry || bmp !== entry.bitmap)) {
      try {
        bmp.close();
      } catch {
        /* 已关闭则忽略 */
      }
    }
    void api.dropShotFrame();
  }, []);

  /**
   * 确认：把「选区矩形」内的底图 + 全部标注合成为一张图。
   * - 输出画布只覆盖选区（不再整帧合成），标注后导出体积/编码耗时大幅下降；
   * - 优先复用 ensureBitmap 缓存的位图，避免 finish 时再 fetch 一次整帧；
   * - 分段计时 + 8s 看门狗：任何一段卡住都会打日志并强制复位 busy，避免一直转圈。
   */
  const finish = useCallback(async (action: "copy" | "pin" | "ocr" | "translate" = "copy") => {
    if (busy || cancelingRef.current) return;
    commitText();
    const current = initRef.current;
    if (!current) return;
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    setBusy(true);
    setError("");
    const t0 = performance.now();
    const marks: string[] = [];
    const mark = (label: string) => {
      marks.push(`${label}=${Math.round(performance.now() - t0)}`);
    };
    let watchdog = window.setTimeout(() => {
      void api
        .logLine(`[shot-ui] finish watchdog 8s: ${marks.join(" ")}`)
        .catch(() => {});
      setError("截图完成超时，请重试");
      setBusy(false);
    }, 8000);
    let ownsBitmap = false;
    let bmp: ImageBitmap | null = null;
    let exportBmp: ImageBitmap | null = null;
    try {
      const sel = layerCssRect(pctRef.current, vw, vh);
      const hasSel = !!pctRef.current && pctRef.current.width > 0.1 && pctRef.current.height > 0.1;
      const list = shapesRef.current;
      // 快路径：没有标注且没有水印 → 后端直接按选区裁剪，省一次前端合成与 PNG 编码
      if (
        action === "copy" &&
        list.length === 0 &&
        !wmEnabled &&
        !textEditRef.current &&
        !longCanvasRef.current
      ) {
        if (hasSel) {
          const p = pctRef.current as PercentCrop;
          await api.finishShot({ x: p.x, y: p.y, width: p.width, height: p.height });
        } else {
          await api.finishShot({ x: FULL.x, y: FULL.y, width: FULL.width, height: FULL.height });
        }
        mark("api");
        if (initRef.current === current) resetLocal();
        return;
      }
      // 底图像素：优先复用已解码缓存（finish 不 close 它），否则 fetch + AbortController 超时
      const cached = bitmapRef.current;
      if (cached && cached.path === current.path) {
        bmp = cached.bitmap;
      } else {
        // data URL 走 <img> 解码，绕开 WebView2 fetch 对超长 data URL 的限制
        bmp = await decodeFrameBitmap(current);
        ownsBitmap = true;
      }
      mark("bitmap");
      const K = Math.max(0.01, bmp.width / vw); // 覆盖层 CSS 像素 → 冻结帧物理像素
      // 长截图：长图作为底图，标注沿用 CSS 选区坐标，映射到长图底部那一屏
      const longCv = longCanvasRef.current;
      if (longCv && longBaseRef.current.w > 0) {
        exportBmp = await createImageBitmap(longCv);
      }
      const baseBmp = exportBmp ?? bmp;
      const yShift = exportBmp ? exportBmp.height - longBaseRef.current.h : 0;
      const cw = exportBmp ? exportBmp.width : Math.max(1, Math.round(sel.w * K));
      const ch = exportBmp ? exportBmp.height : Math.max(1, Math.round(sel.h * K));
      const cv = document.createElement("canvas");
      cv.width = cw;
      cv.height = ch;
      const ctx = cv.getContext("2d");
      if (!ctx) throw new Error("canvas unavailable");
      // 只合成选区矩形：坐标系平移到选区左上角。
      // 长截图时长图底图整体比选区高 yShift，前面多出的行必须从 y=0 开始保留；
      // 之前裁剪从 sel.y 起，变换后正好落在 y=yShift，导致顶部整段被裁成透明（显示为黑）。
      ctx.setTransform(K, 0, 0, K, -sel.x * K, -sel.y * K + yShift);
      ctx.beginPath();
      ctx.rect(
        sel.x,
        exportBmp ? sel.y - yShift / K : sel.y,
        sel.w,
        sel.h + (exportBmp ? yShift / K : 0),
      );
      ctx.clip();
      ctx.drawImage(
        baseBmp,
        0,
        0,
        baseBmp.width,
        baseBmp.height,
        exportBmp ? sel.x : 0,
        exportBmp ? sel.y - yShift / K : 0,
        exportBmp ? baseBmp.width / K : vw,
        exportBmp ? baseBmp.height / K : vh,
      );
      drawShapes(ctx, list, baseBmp, baseBmp.width, baseBmp.height, K);
      // 水印最后画（逐层叠加），并裁切在选区内（与预览一致）
      const wmArea: Bounds = {
        x: sel.x,
        y: exportBmp ? sel.y - yShift / K : sel.y,
        w: sel.w,
        h: sel.h + (exportBmp ? yShift / K : 0),
      };
      for (const layer of wmLayers) {
        const tint = wmTintOf(layer, wmAutoLuminance(baseBmp, layer, wmArea, baseBmp.width, vw));
        const spec = wmSpecOf(layer);
        drawWatermark(ctx, tint ? { ...spec, tintColor: tint } : spec, wmArea);
      }
      mark("draw");
      const dataUrl = cv.toDataURL("image/png");
      mark("encode");
      // 图已合成完：立刻销毁原始像素，导出之后不再有任何一份"未打码的原图"留在内存里。
      // 顺序很关键：必须在 toDataURL 之后（之前还需要像素），在后续 IPC 之前。
      releaseSourcePixels(bmp);
      if (action === "pin") {
        await api.showPin(dataUrl, {
          x: Math.round(current.x + sel.x * K),
          y: Math.round(current.y + sel.y * K),
          width: cw,
          height: ch,
        });
        // 贴图已创建：先本地复位让用户立刻回到主界面，关覆盖层放后台做，
        // 不再串行等待 cancelShot（原先这段也计入贴图耗时）。
        if (initRef.current === current) resetLocal();
        void api.cancelShot().catch(() => {});
      } else if (action === "translate") {
        /* 截图翻译：只出译文，不写剪贴板、不落剪贴板记录（产品口径：只翻译不替换、不写回） */
        const sourceRef = { kind: "dataUrl" as const, value: dataUrl };
        const cacheKey = await vlmCacheKey(sourceRef, "faithful");
        const cached = await readCache(cacheKey);
        let text = cached && isUsableDoc(cached) ? (cached.doc?.text ?? "") : "";
        if (!text.trim()) {
          if (initRef.current === current) resetLocal();
          const doc = await api.ocrVlmRecognize(dataUrl, "faithful", crypto.randomUUID());
          mark("vlm");
          text = doc.text ?? "";
        }
        if (!text.trim()) {
          setError("未识别到文字，无法翻译");
          return;
        }
        await api.editorTranslateText(text);
        mark("api");
      } else if (action === "ocr") {
        // finishShotImage 只写剪贴板、不落盘（旧注释"入库"不实）。
        // 先写剪贴板，再把原图落盘到缓存目录拿可持久化路径（必须在 resetLocal 前，之后 dataUrl 失效）。
        await api.finishShotImage(dataUrl);
        mark("shot-saved");
        // 原图落盘：无论是否命中缓存都要落盘，保证事后可刷新（D2 / H5）
        let cachePath = "";
        try {
          cachePath = await api.saveOcrSourceImage(dataUrl);
        } catch {
          cachePath = "";
        }
        const sourceRef = cachePath
          ? ({ kind: "cachePath" as const, value: cachePath })
          : ({ kind: "dataUrl" as const, value: dataUrl });
        const cacheKey = await vlmCacheKey(sourceRef, "faithful");
        // 命中缓存：直接投完整包装载荷，不重复识别
        const cached = await readCache(cacheKey);
        if (cached && isUsableDoc(cached)) {
          await api.ocrOpenResult({
            ...cached,
            sourceRef: cached.sourceRef ?? sourceRef,
            cacheKey,
            mode: "faithful",
          });
          if (initRef.current === current) resetLocal();
          return;
        }
        if (initRef.current === current) resetLocal();
        // 大模型 OCR：先投空占位（带 requestId 供进度过滤），识别 → 写剪贴板 → 打开结果窗口
        const requestId = crypto.randomUUID();
        await api.ocrOpenResult({
          doc: { text: "", lang: "vlm", lines: [] },
          sourceRef,
          cacheKey,
          mode: "faithful",
          pending: true,
          requestId,
        });
        const doc = await api.ocrVlmRecognize(dataUrl, "faithful", requestId);
        mark("vlm");
        // 识别文本已由后端写入剪贴板；这里只打开结果窗口
        if (doc.text) {
          const payload = { doc, sourceRef, cacheKey, mode: "faithful" as const, requestId };
          await api.ocrOpenResult(payload);
          await writeCache(cacheKey, payload, "vlm");
        }
      } else {
        await api.finishShotImage(dataUrl);
      }
      mark("api");
      // 窗口已隐藏，清理整个会话
      if (initRef.current === current) resetLocal();
    } catch (e) {
      setError(String(e));
      void api.logLine(`[shot-ui] finish error: ${String(e)} (${marks.join(" ")})`).catch(() => {});
    } finally {
      window.clearTimeout(watchdog);
      watchdog = 0;
      if (ownsBitmap) bmp?.close();
      exportBmp?.close();
      // 无条件复位：成功路径若 initRef 已被替换（resetLocal 未执行），
      // busy 卡 true 会让之后所有 cancel 被守卫静默拦下
      setBusy(false);
      void api
        .logLine(`[shot-ui] finish ${action} ${marks.join(" ")} total=${Math.round(performance.now() - t0)}`)
        .catch(() => {});
    }
  }, [busy, commitText, releaseSourcePixels, resetLocal, wmLayers]);

  // 全局 Enter 完成兜底：穿透期间键盘焦点在底层窗口，shot WebView 收不到 Enter，
  // 由 Rust 全局 hook 检测后 emit long-finish，这里用 ref 调用最新 finish。
  const finishRef = useRef(finish);
  finishRef.current = finish;
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;

  // 工具栏跟随选区（R7）：位置只在「选区变化」时重算，
  // 换工具 / 改粗细 / 展开设置栏等都不再重新锚定，避免肉眼可见的跳动。
  // 上/下翻转决策也只在选区变化时做一次，之后不再因高度变化来回翻。
  useLayoutEffect(() => {
    const bar = barRef.current;
    const label = sizeRef.current;
    const ready = crop && pct && pct.width > 0.1 && pct.height > 0.1;
    if (!bar || !label || !ready) {
      setBarPos(null);
      setSizePos(null);
      setSizeInside(false);
      barSideRef.current = null;
      return;
    }
    const m = 8;
    const gap = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const bw = bar.offsetWidth;
    const bh = bar.offsetHeight;
    if (!barSideRef.current) {
      barSideRef.current = crop.y + crop.height + gap + bh > vh - m ? "above" : "below";
    }
    let top = barSideRef.current === "below" ? crop.y + crop.height + gap : crop.y - bh - gap;
    if (top < m) {
      barSideRef.current = "below";
      top = crop.y + crop.height + gap;
    }
    if (top + bh > vh - m && barSideRef.current === "below") {
      const upTop = crop.y - bh - gap;
      if (upTop >= m) {
        barSideRef.current = "above";
        top = upTop;
      }
    }
    const left = Math.max(m, Math.min(crop.x + crop.width - bw, vw - bw - m));
    top = Math.max(m, Math.min(top, vh - bh - m));
    setBarPos((prev) =>
      prev && Math.abs(prev.left - Math.round(left)) < 1 && Math.abs(prev.top - Math.round(top)) < 1
        ? prev
        : { left: Math.round(left), top: Math.round(top) },
    );

    // 尺寸胶囊：优先放选区外侧（上 → 下 → 右 → 左），保证不压住框选内容；
    // 四周都被屏幕边缘或工具栏占满时，才退回框内，并切到半透明磨砂底（.is-inside），
    // 让背后的像素透出来，文字仍然可读。
    const sw = label.offsetWidth;
    const sh = label.offsetHeight;
    const sg = 6;
    const overlapsBar = (x: number, y: number) =>
      x < left + bw && x + sw > left && y < top + bh && y + sh > top;
    const inView = (x: number, y: number) =>
      x >= m && y >= m && x + sw <= vw - m && y + sh <= vh - m;
    const outside = [
      { x: crop.x, y: crop.y - sh - sg },
      { x: crop.x, y: crop.y + crop.height + sg },
      { x: crop.x + crop.width + sg, y: crop.y },
      { x: crop.x - sw - sg, y: crop.y },
    ];
    let next: { left: number; top: number } | null = null;
    for (const c of outside) {
      if (inView(c.x, c.y) && !overlapsBar(c.x, c.y)) {
        next = { left: Math.round(c.x), top: Math.round(c.y) };
        break;
      }
    }
    if (next) {
      setSizeInside(false);
    } else {
      // 兜底：框内左上角；与工具栏相交时改放框内左下角
      let ix = crop.x + 6;
      let iy = crop.y + 6;
      if (overlapsBar(ix, iy)) {
        iy = crop.y + crop.height - sh - 6;
      }
      next = {
        left: Math.round(Math.max(m, Math.min(ix, vw - sw - m))),
        top: Math.round(Math.max(m, Math.min(iy, vh - sh - m))),
      };
      setSizeInside(true);
    }
    setSizePos((prev) =>
      prev && Math.abs(prev.left - next!.left) < 1 && Math.abs(prev.top - next!.top) < 1
        ? prev
        : next,
    );
  }, [crop, pct]);

  // 工具栏宽度/高度因设置栏展开而变时，只做一次越界收回，不重新锚定
  useEffect(() => {
    const bar = barRef.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      setBarPos((prev) => {
        if (!prev) return prev;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const m = 8;
        const bw = bar.offsetWidth;
        const bh = bar.offsetHeight;
        const left = Math.max(m, Math.min(prev.left, vw - bw - m));
        const top = Math.max(m, Math.min(prev.top, vh - bh - m));
        return left === prev.left && top === prev.top ? prev : { left, top };
      });
    });
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);

  // 键盘：文字编辑中由编辑器自己处理（Enter 换行 / Ctrl+Enter 提交 / Esc 退出）；
  // 非编辑状态 Enter 一律完成截图并写剪贴板（焦点在任何设置控件上也生效），Esc 取消。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (textEditRef.current) return;
      // 焦点在下拉菜单/下拉触发器时，Enter 与 Esc 归下拉自己处理（否则选资源会顺带「完成截图」退出）
      const target0 = e.target as Element | null;
      if (target0 && target0.closest && target0.closest(".select-field-menu, .select-field-trigger")) return;
      // Tab：未框选时在「整窗 / 内容区」识别模式间切换（auto → 整窗 → 内容区 → auto）。
      // 桌面选区不看 Tab，完全由光标位置决定（中间 / 上左下边 / 下方任务栏）。
      if (e.key === "Tab" && !cropReadyRef.current) {
        e.preventDefault();
        setPickMode((prev) =>
          prev === "auto" ? "window" : prev === "window" ? "content" : "auto",
        );
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        void cancel();
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        void finish();
        return;
      }
      // 焦点在设置栏的数值框/滑杆时，不触发全局 Delete/Backspace/Ctrl+Z
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && selRef.current != null) {
        const s = shapesRef.current[selRef.current];
        if (s) {
          e.preventDefault();
          clipboardShapeRef.current = cloneShape(s);
          void api.logEvent("标注", `复制${ANNOT_KIND_ZH[s.kind] ?? "标注"}`);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v" && clipboardShapeRef.current) {
        e.preventDefault();
        appendShape(moveShape(cloneShape(clipboardShapeRef.current), 12, 12));
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        redo();
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && selRef.current != null) {
        e.preventDefault();
        deleteShape(selRef.current);
        return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [appendShape, cancel, deleteShape, finish, redo, undo]);

  // 右键属性面板：点面板外关闭
  useEffect(() => {
    ctxOpenRef.current = ctxOpen;
    if (!ctxOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target;
      // 下拉菜单挂在外层 body（SelectField 的 portal），不算「面板外」，否则点选项会先关面板、点击丢失
      if (t instanceof Element && t.closest(".shot-ctx-panel, .shot-bar-wrap, .select-field-menu, .modal-backdrop, .ds-popover")) return;
      setCtxOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [ctxOpen]);

  // 属性面板落位（R7）：打开时按「选区附近空隙最大的一侧」算一次位置，
  // 之后不再自动移动；只有内容高度变化导致越界时做一次收回（不重排）。
  useLayoutEffect(() => {
    if (!ctxOpen || ctxDraggedRef.current) return;
    const el = ctxPanelRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const pos = placePanelNearSelection(crop ?? null, r.width, r.height);
    setCtxPos((prev) =>
      prev && Math.abs(prev.x - pos.x) < 1 && Math.abs(prev.y - pos.y) < 1 ? prev : pos,
    );
  }, [ctxOpen, crop]);

  useEffect(() => {
    if (!ctxOpen || ctxDraggedRef.current) return;
    const el = ctxPanelRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const m = 8;
      const r = el.getBoundingClientRect();
      setCtxPos((prev) => {
        if (!prev) return prev;
        const x = Math.max(m, Math.min(prev.x, vw - r.width - m));
        const y = Math.max(m, Math.min(prev.y, vh - r.height - m));
        return Math.abs(x - prev.x) < 1 && Math.abs(y - prev.y) < 1 ? prev : { x, y };
      });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ctxOpen]);

  // 面板关闭即忘掉「用户拖动过」标记：下次打开重新按空隙落位，
  // 打开之后再拖动才固定（对应「打开后位置固定、可自行拖动」）。
  useEffect(() => {
    if (!ctxOpen) ctxDraggedRef.current = false;
  }, [ctxOpen]);

  // 拖动面板（R7）：指针在面板头部按下即进入拖拽，松手后位置固定
  const startPanelDrag = useCallback(
    (
      e: React.PointerEvent<HTMLDivElement>,
      getPos: () => { x: number; y: number },
      setPos: (p: { x: number; y: number }) => void,
      markDragged: { current: boolean },
    ) => {
      e.preventDefault();
      e.stopPropagation();
      const el = (e.currentTarget as HTMLElement).parentElement;
      const w = el?.offsetWidth ?? 0;
      const h = el?.offsetHeight ?? 0;
      const start = getPos();
      const sx = e.clientX;
      const sy = e.clientY;
      markDragged.current = true;
      const move = (ev: PointerEvent) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const m = 8;
        const x = Math.max(m, Math.min(start.x + (ev.clientX - sx), vw - w - m));
        const y = Math.max(m, Math.min(start.y + (ev.clientY - sy), vh - h - m));
        setPos({ x, y });
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    },
    [],
  );

  // 记录选区状态供 window 捕获阶段命中测试使用
  useEffect(() => {
    cropRef.current = crop;
    pctRef.current = pct;
    cropReadyRef.current = !!crop && !!pct && pct.width > 0.1 && pct.height > 0.1;
  }, [crop, pct]);

  // 选择工具：window 捕获阶段处理「角柄缩放 / 形状拖动 / 空区取消选中」
  // 空区不阻止事件，ReactCrop 的拖动选区保持原行为
  useEffect(() => {
    const isUiTarget = (target: EventTarget | null) =>
      target instanceof Element &&
      !!target.closest(
        ".shot-bar-wrap, .shot-ctx-panel, .shot-text-input, .shot-textarea, .ReactCrop__drag-handle",
      );

    const onDown = (e: PointerEvent) => {
      if (busy || e.button !== 0) return;
      if (isUiTarget(e.target)) return;
      if (!cropReadyRef.current) return;
      const x = e.clientX;
      const y = e.clientY;
      // 文字编辑中：先命中编辑框外侧锚点（不提交、不丢焦点）
      if (textEditRef.current) {
        const te = textEditRef.current;
        const box = textEditBox(te);
        const handle = hitTextEditHandle(box, x, y);
        if (handle != null) {
          e.preventDefault();
          e.stopPropagation();
          editGestureRef.current = {
            handle,
            orig: te,
            box,
            pad: textPadOf(te.style),
          };
          setDragging(true);
          setCursor(CURSOR_EDIT_HANDLE[handle] ?? "default");
          return;
        }
        commitText();
      }
      const cr = cropRef.current;
      if (!cr) return;
      // 所有工具通用：自动选中形状的锚点优先，缩放时拦截绘制
      const cur = selRef.current;
      if (cur != null) {
        const s = shapesRef.current[cur];
        if (s) {
          const handle = hitHandle(s, x, y);
          if (handle != null) {
            e.preventDefault();
            e.stopPropagation();
            gestureRef.current = { mode: "resize", index: cur, handle, orig: s };
            setDragging(true);
            setCursor(cursorForHandle(s, handle));
            return;
          }
        }
      }
      // Ctrl+Alt（或 Ctrl+Alt+Shift）：拖出一份副本，原标注不动
      const startMove = (i: number, s: Shape, copy: boolean) => {
        let index = i;
        let orig = s;
        if (copy) {
          orig = cloneShape(s);
          appendShape(orig, false);
          index = shapesRef.current.length - 1;
        } else if (selRef.current !== i) {
          selectShape(i);
        }
        gestureRef.current = { mode: "move", index, orig, sx: x, sy: y, copied: copy };
        setDragging(true);
        setCursor("move");
      };
      const copyDrag = (e.ctrlKey || e.metaKey) && e.altKey;
      // 画完锚点还在时：任意工具下拖形状内部=移动
      if (cur != null) {
        const s = shapesRef.current[cur];
        if (s && hitTestShape(s, x, y)) {
          e.preventDefault();
          e.stopPropagation();
          startMove(cur, s, copyDrag);
          return;
        }
      }
      if (tool !== "select") return; // 其余情况交给绘制层
      for (let i = shapesRef.current.length - 1; i >= 0; i--) {
        const s = shapesRef.current[i];
        if (!hitTestShape(s, x, y)) continue;
        e.preventDefault();
        e.stopPropagation();
        startMove(i, s, copyDrag);
        return;
      }
      if (selRef.current != null) selectShape(null);
    };

    const onDbl = (e: MouseEvent) => {
      // 文字工具下画完后仍停留在 text，双击必须也能二次编辑；
      // 其余绘制工具下双击保持只在 select 生效，避免与绘制冲突。
      if (busy || (tool !== "select" && tool !== "text")) return;
      if (isUiTarget(e.target)) return;
      const list = shapesRef.current;
      for (let i = list.length - 1; i >= 0; i--) {
        const s = list[i];
        if (s.kind !== "text" || !hitTestShape(s, e.clientX, e.clientY)) continue;
        e.preventDefault();
        e.stopPropagation();
        selectShape(i);
        openTextEditorForShape(i);
        return;
      }
    };

    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("dblclick", onDbl, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("dblclick", onDbl, true);
    };
  }, [appendShape, busy, commitText, openTextEditorForShape, selectShape, tool]);

  // 选中手势的实时移动/缩放；空闲时在形状/角柄上给出光标反馈
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const g = gestureRef.current;
      if (g) {
        const x = e.clientX;
        const y = e.clientY;
        let next: Shape;
        if (g.mode === "move") {
          let dx = x - g.sx;
          let dy = y - g.sy;
          // Shift：横平竖直约束（与 Ctrl+Alt 复制可同时生效）
          if (e.shiftKey) {
            if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
            else dx = 0;
          }
          next = moveShape(g.orig, dx, dy);
        } else {
          next = resizeShape(g.orig, g.handle, x, y);
        }
        updateShape(g.index, next);
        return;
      }
      const eg = editGestureRef.current;
      if (eg) {
        const nx = e.clientX;
        const left = eg.handle === 0 || eg.handle === 2 || eg.handle === 4;
        const right = eg.handle === 1 || eg.handle === 3 || eg.handle === 5;
        let x1 = eg.box.x;
        let x2 = eg.box.x + eg.box.w;
        if (left) x1 = nx;
        if (right) x2 = nx;
        const minOuter = 24 + eg.pad * 2;
        if (x2 - x1 < minOuter) {
          if (left) x1 = x2 - minOuter;
          else x2 = x1 + minOuter;
        }
        const contentW = Math.max(24, Math.round(x2 - x1 - eg.pad * 2));
        const contentX = Math.round(x1 + eg.pad);
        setTextEdit({
          ...eg.orig,
          x: contentX,
          w: Math.min(contentW, Math.max(24, textMaxWidth(contentX, eg.pad))),
        });
        return;
      }
      if (busy || !cropReadyRef.current) return;
      // 界面控件不显示锚点光标
      const t = e.target;
      if (t instanceof Element && t.closest(".shot-bar-wrap, .shot-ctx-panel, .shot-text-input, .shot-textarea")) {
        setCursor((prev) => (prev === "default" ? prev : "default"));
        return;
      }
      // 文字编辑中：外侧锚点光标
      if (textEditRef.current) {
        const box = textEditBox(textEditRef.current);
        const h = hitTextEditHandle(box, e.clientX, e.clientY);
        setCursor(h != null ? CURSOR_EDIT_HANDLE[h] ?? "default" : "default");
        return;
      }
      const x = e.clientX;
      const y = e.clientY;
      let nextCursor = "default";
      const cur = selRef.current;
      if (cur != null) {
        const s = shapesRef.current[cur];
        if (s) {
          const handle = hitHandle(s, x, y);
          if (handle != null) nextCursor = cursorForHandle(s, handle);
          else if (hitTestShape(s, x, y)) nextCursor = "move";
        }
      }
      if (nextCursor === "default" && tool === "select") {
        for (let i = shapesRef.current.length - 1; i >= 0; i--) {
          if (hitTestShape(shapesRef.current[i], x, y)) {
            nextCursor = "move";
            break;
          }
        }
      }
      setCursor((prev) => (prev === nextCursor ? prev : nextCursor));
    };

    const onUp = () => {
      const hadGesture = gestureRef.current != null;
      const hadEdit = editGestureRef.current != null;
      gestureRef.current = null;
      editGestureRef.current = null;
      if (hadGesture) {
        flushPendingHistory();
        recordHistory();
      }
      if (hadGesture || hadEdit) setDragging(false);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [busy, flushPendingHistory, recordHistory, tool, updateShape]);

  // 桌面（整屏）识别：显示器几何 → 覆盖层 CSS 坐标。
  // 与窗口识别同一套换算：用覆盖层实际的物理/CSS 像素比线性映射，多屏各自成一块。
  const loadMonitorRects = useCallback(async (): Promise<MonCssRect[]> => {
    const current = initRef.current;
    if (!current) return monitorRectsRef.current;
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    try {
      const mons = await api.listShotMonitors();
      const kx = current.width / vw;
      const ky = current.height / vh;
      const clamp = (a: number, b: number, limit: number) => {
        const lo = Math.max(0, Math.min(limit, a));
        const hi = Math.max(0, Math.min(limit, b));
        return { lo, len: Math.max(0, hi - lo) };
      };
      const mapped: MonCssRect[] = [];
      for (const m of mons) {
        const mx = clamp((m.x - current.x) / kx, (m.x + m.w - current.x) / kx, vw);
        const my = clamp((m.y - current.y) / ky, (m.y + m.h - current.y) / ky, vh);
        if (mx.len < 8 || my.len < 8) continue;
        const wk = {
          x: (m.work_x - current.x) / kx,
          y: (m.work_y - current.y) / ky,
        };
        const wx = Math.max(0, Math.min(vw, wk.x));
        const wy = Math.max(0, Math.min(vh, wk.y));
        mapped.push({
          x: mx.lo,
          y: my.lo,
          w: mx.len,
          h: my.len,
          work: {
            x: wx,
            y: wy,
            w: Math.max(0, Math.min(vw, wk.x + m.work_w / kx) - wx),
            h: Math.max(0, Math.min(vh, wk.y + m.work_h / ky) - wy),
          },
          cursor: m.cursor,
        });
      }
      monitorRectsRef.current = mapped;
      setMonitorRects(mapped);
      return mapped;
    } catch {
      return monitorRectsRef.current;
    }
  }, []);
  const loadMonitorRectsRef = useRef(loadMonitorRects);
  loadMonitorRectsRef.current = loadMonitorRects;

  // Alt+Q 自动识别窗口：后端物理几何 → 覆盖层 CSS 坐标。
  // 混合 DPI：不要用「光标所在显示器 scale」，用覆盖层实际的物理/ CSS 像素比
  // （init.width / window.innerWidth）做线性映射，整窗与内容区都在同一坐标系里。
  // 改为按需加载：进入 Tab 选窗模式或首次悬停时才做这次 IPC，不占截图首帧路径。
  const loadWindowRects = useCallback(async () => {
    const current = initRef.current;
    if (!current) return;
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const key = `${current.path}:${vw}x${vh}`;
    if (windowRectsKeyRef.current === key) return;
    windowRectsKeyRef.current = key;
    try {
      const wins = await api.listShotWindows();
      const kx = current.width / vw; // 每个 CSS 像素对应的物理像素
      const ky = current.height / vh;
      const clampW = (x1: number, x2: number, limit: number) => {
        const a = Math.max(0, Math.min(limit, x1));
        const b = Math.max(0, Math.min(limit, x2));
        return { a, len: Math.max(0, b - a) };
      };
      const mapped: WinCssRect[] = [];
      for (const w of wins as ShotWin[]) {
        const xx = clampW((w.x - current.x) / kx, (w.x + w.w - current.x) / kx, vw);
        const yy = clampW((w.y - current.y) / ky, (w.y + w.h - current.y) / ky, vh);
        if (xx.len < 8 || yy.len < 8) continue;
        let contentCss: WinCssRect["contentCss"] = null;
        if (w.content) {
          const cx = clampW((w.content.x - current.x) / kx, (w.content.x + w.content.w - current.x) / kx, vw);
          const cy = clampW((w.content.y - current.y) / ky, (w.content.y + w.content.h - current.y) / ky, vh);
          if (cx.len >= 24 && cy.len >= 24) {
            contentCss = { x: cx.a, y: cy.a, w: cx.len, h: cy.len };
          }
        }
        mapped.push({
          ...w,
          cssX: xx.a,
          cssY: yy.a,
          cssW: xx.len,
          cssH: yy.len,
          contentCss,
        });
      }
      setWindowRects(mapped);
    } catch {
      windowRectsKeyRef.current = "";
    }
  }, []);

  useEffect(() => {
    if (pickMode !== "auto") void loadWindowRects();
  }, [pickMode, loadWindowRects]);

  // 未框选时：悬停整窗高亮；进入网页内容区自动改为内层内容区高亮（auto 模式）。
  // Tab 在「整窗 / 内容区」间切换（auto→整窗→内容区→auto）；单击按当前高亮区域选区。
  useEffect(() => {
    const inside = (
      r: { x: number; y: number; w: number; h: number },
      x: number,
      y: number,
    ) => x >= r.x && y >= r.y && x <= r.x + r.w && y <= r.y + r.h;
    const pick = (x: number, y: number): HoverPick | null => {
      // Z 序靠前的优先（后端按 EnumWindows 顺序给出）
      const hit = windowRects.find(
        (w) => x >= w.cssX && y >= w.cssY && x <= w.cssX + w.cssW && y <= w.cssY + w.cssH,
      );
      if (!hit) {
        // 桌面上没有任何窗口 → 按光标位置识别桌面：桌面中间=不含任务栏，
        // 上/左/右边缘=含任务栏，下方那条=只有任务栏。
        const mon = monitorRects.find(
          (m) => x >= m.x && y >= m.y && x <= m.x + m.w && y <= m.y + m.h,
        );
        if (!mon) return null;
        const { rect: r, pick: kind } = deskPickAt(mon, x, y);
        if (r.w < 8 || r.h < 8) return null;
        return {
          left: r.x,
          top: r.y,
          width: r.w,
          height: r.h,
          mode: kind === "taskbar" ? "taskbar" : kind === "full" ? "desktop" : "work",
          title: kind === "taskbar" ? "任务栏" : "桌面",
        };
      }
      let mode: "window" | "content" = "window";
      if (pickMode === "content") {
        mode = hit.contentCss ? "content" : "window";
      } else if (pickMode === "auto") {
        if (hit.contentCss && inside(hit.contentCss, x, y)) mode = "content";
      }
      const r = mode === "content" && hit.contentCss ? hit.contentCss : null;
      return r
        ? { left: r.x, top: r.y, width: r.w, height: r.h, mode, title: hit.title }
        : {
            left: hit.cssX,
            top: hit.cssY,
            width: hit.cssW,
            height: hit.cssH,
            mode: "window",
            title: hit.title,
          };
    };
    const onDown = (e: PointerEvent) => {
      if (busy || e.button !== 0) return;
      if (cropReadyRef.current) return;
      if (e.target instanceof Element && e.target.closest(".shot-bar-wrap, .shot-ctx-panel")) return;
      if (windowRects.length === 0) void loadWindowRects();
      if (monitorRects.length === 0) void loadMonitorRects();
      const p = pick(e.clientX, e.clientY);
      if (!p) return;
      winClickRef.current = { id: 0, sx: e.clientX, sy: e.clientY, moved: false };
    };
    const onMove = (e: PointerEvent) => {
      pointerPosRef.current = { x: e.clientX, y: e.clientY };
      const wc = winClickRef.current;
      if (wc && !wc.moved && Math.hypot(e.clientX - wc.sx, e.clientY - wc.sy) > 5) {
        wc.moved = true;
      }
      if (cropReadyRef.current) {
        setHoverPick((prev) => (prev == null ? prev : null));
        return;
      }
      if (windowRects.length === 0) void loadWindowRects();
      if (monitorRects.length === 0) void loadMonitorRects();
      const p = pick(e.clientX, e.clientY);
      setHoverPick((prev) => {
        if (!p) return prev == null ? prev : null;
        if (
          prev &&
          prev.left === p.left &&
          prev.top === p.top &&
          prev.width === p.width &&
          prev.height === p.height &&
          prev.mode === p.mode
        ) {
          return prev;
        }
        return p;
      });
    };
    const onUp = (e: PointerEvent) => {
      const wc = winClickRef.current;
      winClickRef.current = null;
      if (!wc || wc.moved) return;
      const p = pick(e.clientX, e.clientY);
      if (!p || p.width < 1 || p.height < 1) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const nextCrop = {
        unit: "px" as const,
        x: p.left,
        y: p.top,
        width: p.width,
        height: p.height,
      };
      const nextPct = {
        unit: "%" as const,
        x: (p.left / vw) * 100,
        y: (p.top / vh) * 100,
        width: (p.width / vw) * 100,
        height: (p.height / vh) * 100,
      };
      // 同步 ref：随后可能立刻切图层/确认，不能等 effect
      cropRef.current = nextCrop;
      pctRef.current = nextPct;
      cropReadyRef.current = p.width >= 1 && p.height >= 1;
      setCrop(nextCrop);
      setPct(nextPct);
      setHoverPick(null);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp);
    // 模式/桌面状态变化（如 Tab 切「含/不含任务栏」）后，用最近指针位置就地重算高亮，
    // 免得用户必须再动一下鼠标才能看到切换结果。
    if (!cropReadyRef.current && pointerPosRef.current) {
      const p = pick(pointerPosRef.current.x, pointerPosRef.current.y);
      setHoverPick(p);
    }
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp);
    };
  }, [busy, windowRects, monitorRects, pickMode, loadWindowRects, loadMonitorRects]);

  // 冻结帧解码完成后再显示窗口，避免"先截屏再弹窗"的闪烁感
  const onImgLoad = () => {
    const el = imgRef.current;
    if (!el) return;
    const current = initRef.current;
    if (!current || readyPathRef.current === current.path) return;
    // onLoad 已表示图片解码可用，不再 decode() 做第二次整图解码。
    if (readyPathRef.current === current.path) return;
    readyPathRef.current = current.path;
    // 底图已解码：先让覆盖层内容淡入（消除激活闪烁），再通知后端 ready。
    setFrameVisible(true);
    window.setTimeout(() => {
      void api.shotReady().catch(() => {});
    }, 32);
  };

  // 预览画布：与导出共用 drawShapes，所见即所得（裁剪到选区）
  // 高 DPI / 超大分辨率：全部坐标仍是逻辑像素（CSS px），只把画布后备缓冲按
  // 「像素预算」限制有效 dpr，避免 16K 屏一次性分配数亿像素的预览画布。
  useEffect(() => {
    const cv = annotRef.current;
    if (!cv) return;
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const ready = !!crop && !!pct && pct.width > 0.1 && pct.height > 0.1;
    const rawDpr = window.devicePixelRatio || 1;
    const budgetDpr = Math.sqrt(PREVIEW_PIXEL_BUDGET / (vw * vh));
    // 不做 0.25 下限：32K 级别的屏也必须在预算内分配
    const dpr = Math.max(0.05, Math.min(rawDpr, budgetDpr));
    if (!ready) {
      // 未选区时不保留全屏缓冲（超大分辨率下这块内存很可观）
      if (cv.width !== 1 || cv.height !== 1) {
        cv.width = 1;
        cv.height = 1;
      }
      return;
    }
    const bw = Math.max(1, Math.round(vw * dpr));
    const bh = Math.max(1, Math.round(vh * dpr));
    if (cv.width !== bw || cv.height !== bh) {
      cv.width = bw;
      cv.height = bh;
    }
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, bw, bh);
    // 标注不再裁剪到选区：选区外的标注也能在预览中看到（导出仍按选区裁剪）
    ctx.save();
    try {
      ctx.scale(dpr, dpr);
      const bmp = bitmapRef.current?.bitmap ?? null;
      const ink = bmp ? frameInk(inkRef.current, bmp) : inkRef.current.ink;
      shotRootRef.current?.style.setProperty("--sel-ink", ink);
      const editingIndex = textEdit?.shapeIndex ?? null;
      // 编辑中：用 textEdit 的实时值生成 ghost 样式层（背景/边框/投影跟随输入框），字形交给 textarea
      let list = shapes;
      let skipText: number | undefined = editingIndex ?? undefined;
      if (textEdit) {
        const ghost: Shape = {
          kind: "text",
          x: textEdit.x,
          y: textEdit.y,
          text: textEdit.value,
          color: textEdit.color,
          size: textEdit.size,
          ...(textEdit.w ? { w: textEdit.w } : {}),
          // ghost 只画可选底板；剥离 border/shadow 避免与外扩 guide 形成同心双圈。
          // 底板边框属装饰性"所见即所得"取舍：编辑时只显示填充，提交后才出现边框。
          style: {
            ...DEFAULT_TEXT_STYLE,
            ...textEdit.style,
            borderColor: undefined,
            borderWidth: 0,
            borderAlpha: 0,
            shadow: undefined,
          },
        };
        if (editingIndex != null) {
          list = shapes.slice();
          list[editingIndex] = ghost;
        } else {
          skipText = shapes.length;
          list = [...shapes, ghost];
        }
      }
      const drawList = draft ? [...list, draft] : list;
      // 拖拽中的马赛克 / 正在拖动缩放的马赛克：只画虚线框，露出原图（导出始终是成品）
      let skipMosaic: number | undefined;
      if (draft && draft.kind === "mosaic") skipMosaic = drawList.length - 1;
      else if (dragging && sel != null && shapes[sel]?.kind === "mosaic") skipMosaic = sel;
      drawShapes(
        ctx,
        drawList,
        bmp,
        bmp?.width ?? 1,
        bmp?.height ?? 1,
        bmp ? bmp.width / vw : 1,
        skipMosaic != null || skipText != null
          ? {
              ...(skipMosaic != null ? { skipMosaic } : {}),
              ...(skipText != null ? { skipText } : {}),
              // 马赛克拖拽中的选区提示：半透明主题色覆盖（配合虚线框）
              ...(skipMosaic != null ? { mosaicHint: `rgba(${annotation.accentRgb}, 0.22)` } : {}),
            }
          : undefined,
      );
      if (textPreview) drawDraftBox(ctx, textPreview, ink);
      // 马赛克拖动/缩放时 drawShapes 已在精确边界画单框，这里若再画 drawSelection
      // 会叠出第二个外扩框（锚点"好几圈"根因）；松手后 sel 仍在，选区框自动恢复。
      if (!textEdit && sel != null && shapes[sel] && shapes[sel].kind !== "mosaic") {
        drawSelection(ctx, shapes[sel], ink);
      }
      // 水印画在最上层，逐层叠加，并且只在截图选区内循环出现（选区未确定时铺满整个取景画面）
      if (wmLayers.length > 0) {
        const areaCss = ready
          ? { x: crop!.x, y: crop!.y, w: crop!.width, h: crop!.height }
          : { x: 0, y: 0, w: vw, h: vh };
        for (const layer of wmLayers) {
          const tint = wmTintOf(layer, wmAutoLuminance(bmp, layer, areaCss, bmp?.width ?? 1, vw));
          const spec = wmSpecOf(layer);
          drawWatermark(ctx, tint ? { ...spec, tintColor: tint } : spec, areaCss);
        }
      }
    } finally {
      ctx.restore();
    }
    // 编辑中：外扩锚点框画在裁剪区之外，保证靠近边缘时锚点仍可见
    if (textEdit) {
      const lay = layoutText({ text: textEdit.value, size: textEdit.size, w: textEdit.w });
      const pad = textPadOf(textEdit.style);
      const box: Bounds = {
        x: textEdit.x - pad,
        y: textEdit.y - pad,
        w: Math.max(24, (textEdit.w ?? lay.width) + pad * 2),
        h: Math.max(8, lay.height + pad * 2),
      };
      ctx.save();
      ctx.scale(dpr, dpr);
      drawTextEditGuide(ctx, box, EDIT_RING_PAD);
      ctx.restore();
    }
  }, [shapes, draft, crop, pct, bitmapTick, sel, dragging, textEdit, textPreview, fontTick, wmLayers]);

  // 水印工具：滚轮调整当前水印图层的大小（捕获阶段拦截，避免被画布/裁剪层吃掉；面板与工具栏内不拦截）
  useEffect(() => {
    if (tool !== "watermark" || !wmEnabled) return;
    const onWheel = (e: WheelEvent) => {
      const t = e.target;
      if (
        t instanceof Element &&
        t.closest(".shot-bar-wrap, .shot-ctx-panel, .shot-textarea, .shot-text-input")
      ) {
        return;
      }
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0015);
      const id = wmSelIdRef.current;
      setWmLayers((prev) =>
        prev.map((l) =>
          l.id === id ? { ...l, size: Math.max(8, Math.min(400, Math.round(l.size * factor))) } : l,
        ),
      );
    };
    window.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => window.removeEventListener("wheel", onWheel, true);
  }, [tool, wmEnabled]);

  // 首次使用马赛克时加载原始像素；失败不再静默吞掉——按指数退避重试，
  // 否则只有切走再切回工具才会重新拉取（表现为「马赛克只剩虚线框」）。
  useEffect(() => {
    const needed = tool === "mosaic" || shapes.some((s) => s.kind === "mosaic");
    if (!needed) return;
    if (bitmapRef.current?.path === initRef.current?.path) return;
    let cancelled = false;
    let attempt = 0;
    let timer = 0;
    const run = () => {
      void ensureBitmap()
        .then(() => {
          attempt = 0;
        })
        .catch(() => {
          if (cancelled) return;
          attempt += 1;
          if (attempt > 4) return; // 根因已打日志，避免无限重试
          timer = window.setTimeout(run, Math.min(4000, 300 * 2 ** (attempt - 1)));
        });
    };
    run();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [tool, shapes, bitmapTick, ensureBitmap]);

  const onPointerDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (longModeRef.current || tool === "select" || !cropReady || busy) return;
    if (tool === "watermark") {
      // 水印：拖动只改变当前图层的图案相位（offset），全程裁切在截图选区内；不创建标注、不显示矩形框。
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const cur = wmLayersRef.current.find((l) => l.id === wmSelIdRef.current);
      wmDragRef.current = { x: e.clientX, y: e.clientY, ox: cur?.offsetX ?? 0, oy: cur?.offsetY ?? 0 };
      return;
    }
    // 阻止浏览器在 pointerdown 默认动作里把焦点抢回 body，否则文字输入框会立即失焦
    e.preventDefault();
    if (selRef.current != null) selectShape(null);
    const x = e.clientX;
    const y = e.clientY;
    if (tool === "text") {
      // 双击已有文字做二次编辑：命中文字时本次 down 不启动新建，
      // 否则双击的第一次 down/up 会先建出一个空文字框，把编辑意图吞掉。
      for (let i = shapesRef.current.length - 1; i >= 0; i--) {
        const sp = shapesRef.current[i];
        if (sp.kind === "text" && hitTestShape(sp, x, y)) return;
      }
      commitText();
      selectShape(null);
      e.currentTarget.setPointerCapture(e.pointerId);
      startRef.current = { x, y };
      const box = { x, y, w: 0, h: 0 };
      textPreviewRef.current = box;
      setTextPreview(box);
      return;
    }
    if (tool === "mosaic") void ensureBitmap().catch(() => {});
    e.currentTarget.setPointerCapture(e.pointerId);
    startRef.current = { x, y };
    const base = { color, width: stroke };
    let next: Shape;
    if (tool === "pen") {
      next = { kind: "pen", points: [[x, y]], ...base };
      penPointsRef.current = [[x, y]];
    } else if (tool === "rect")
      next = { kind: "rect", x, y, w: 0, h: 0, ...base, style: { ...fillStyle } };
    else if (tool === "ellipse")
      next = { kind: "ellipse", x, y, w: 0, h: 0, ...base, style: { ...fillStyle } };
    else if (tool === "arrow") next = { kind: "arrow", x1: x, y1: y, x2: x, y2: y, ...base };
    else
      next = {
        kind: "mosaic",
        x,
        y,
        w: 0,
        h: 0,
        block,
      };
    draftRef.current = next;
    setDraft(next);
  };

  const onPointerMove = (e: RPointerEvent<HTMLDivElement>) => {
    if (tool === "watermark") {
      const wd = wmDragRef.current;
      if (!wd) return;
      const id = wmSelIdRef.current;
      const ox = wd.ox + (e.clientX - wd.x);
      const oy = wd.oy + (e.clientY - wd.y);
      setWmLayers((prev) => prev.map((l) => (l.id === id ? { ...l, offsetX: ox, offsetY: oy } : l)));
      return;
    }
    if (tool === "text") {
      const st = startRef.current;
      if (!st) return;
      const box = {
        x: Math.min(st.x, e.clientX),
        y: Math.min(st.y, e.clientY),
        w: Math.abs(e.clientX - st.x),
        h: Math.abs(e.clientY - st.y),
      };
      textPreviewRef.current = box;
      setTextPreview(box);
      return;
    }
    const s = draftRef.current;
    const st = startRef.current;
    if (!s || !st) return;
    const x = e.clientX;
    const y = e.clientY;
    let next: Shape = s;
    if (s.kind === "pen") {
      const full = penPointsRef.current;
      const last = full[full.length - 1] ?? [st.x, st.y];
      if (Math.hypot(x - last[0], y - last[1]) < 1.5) return;
      full.push([x, y]);
      // Shift：两点直线；松开 Shift 回到自由笔迹（完整点集保留）
      next = { ...s, points: e.shiftKey ? [full[0], [x, y]] : full.slice() };
    } else if (s.kind === "rect" || s.kind === "ellipse") {
      if (e.shiftKey) {
        const side = Math.max(Math.abs(x - st.x), Math.abs(y - st.y));
        next = {
          ...s,
          x: x < st.x ? st.x - side : st.x,
          y: y < st.y ? st.y - side : st.y,
          w: side,
          h: side,
        };
      } else {
        next = {
          ...s,
          x: Math.min(st.x, x),
          y: Math.min(st.y, y),
          w: Math.abs(x - st.x),
          h: Math.abs(y - st.y),
        };
      }
    } else if (s.kind === "mosaic") {
      next = {
        ...s,
        x: Math.min(st.x, x),
        y: Math.min(st.y, y),
        w: Math.abs(x - st.x),
        h: Math.abs(y - st.y),
      };
    } else if (s.kind === "arrow") {
      next = { ...s, x2: x, y2: y };
    }
    draftRef.current = next;
    setDraft(next);
  };

  const endDraw = (discard: boolean) => {
    let s = draftRef.current;
    draftRef.current = null;
    startRef.current = null;
    penPointsRef.current = [];
    setDraft(null);
    if (!s || discard) return;
    let ok: boolean;
    if (s.kind === "pen") ok = s.points.length >= 2;
    else if (s.kind === "arrow") ok = Math.hypot(s.x2 - s.x1, s.y2 - s.y1) >= 4;
    else if (s.kind === "text") ok = false;
    else ok = s.w >= 4 && s.h >= 4;
    if (ok) {
      const index = shapesRef.current.length;
      addShape(s);
      // 画笔首次画完不显示锚点；再次点击选中后才显示，可继续移动/缩放/改样式。
      if (s.kind !== "pen") selectShape(index);
      else selectShape(null);
    }
  };

  /** 文字工具抬起：位移 <6px → 单行；否则按拖出宽度开多行 textarea */
  const endText = () => {
    const st = startRef.current;
    const box = textPreviewRef.current;
    startRef.current = null;
    textPreviewRef.current = null;
    setTextPreview(null);
    if (!st) return;
    const moved = box ? Math.hypot(box.w, box.h) : 0;
    const baseStyle = { ...textStyle };
    if (box && moved >= 6) {
      setTextEdit(
        normalizeTextForScreen({
          x: box.x,
          y: box.y,
          w: Math.max(24, Math.round(box.w)),
          value: "",
          color,
          size: textSize,
          style: baseStyle,
        }),
      );
    } else {
      setTextEdit(
        normalizeTextForScreen({
          x: st.x,
          y: st.y,
          value: "",
          color,
          size: textSize,
          style: baseStyle,
        }),
      );
    }
  };

  /** 新增一层水印（沿用当前模板参数），并选中它 */
  const addWmLayer = (init?: Partial<WmLayer>) => {
    wmSeqRef.current += 1;
    const id = `wm${wmSeqRef.current}`;
    const layer = wmLayerOf({
      id,
      mode: wmMode,
      text: wmText,
      size: wmSize,
      color: wmColor,
      alpha: wmAlpha,
      angle: wmAngle,
      gapX: wmGapX,
      gapY: wmGapY,
      offsetX: wmOffset.x,
      offsetY: wmOffset.y,
      ...(wmImage ? { image: wmImage } : {}),
      ...(wmAssetId ? { assetId: wmAssetId } : {}),
      tone: wmTone,
      ...init,
    });
    setWmLayers((prev) => [...prev, layer]);
    setWmSelId(id);
    setWmEnabled(true);
    wmConfiguredRef.current = true;
    return id;
  };

  /** 删除一层；删完则关闭水印并回到选择工具 */
  const removeWmLayer = (id: string) => {
    const rest = wmLayersRef.current.filter((l) => l.id !== id);
    setWmLayers(rest);
    if (rest.length === 0) {
      setWmEnabled(false);
      wmConfiguredRef.current = false;
      setWmSelId(null);
      selectTool("select");
      return;
    }
    if (wmSelIdRef.current === id) selectWmLayer(rest[rest.length - 1].id);
  };

  /** 选中某层并把它的参数载入面板 */
  const selectWmLayer = (id: string) => {
    const l = wmLayersRef.current.find((x) => x.id === id);
    if (!l) return;
    setWmSelId(id);
    setWmMode(l.mode);
    setWmText(l.text);
    setWmSize(l.size);
    setWmColor(l.color);
    setWmAlpha(l.alpha);
    setWmAngle(l.angle);
    setWmGapX(l.gapX);
    setWmGapY(l.gapY);
    setWmImage(l.image);
    setWmAssetId(l.assetId);
    setWmOffset({ x: l.offsetX, y: l.offsetY });
  };

  /**
   * 启用画布水印：默认资源与平铺/单独模式取自设置（可在设置窗口修改）。
   * 水印不是标注图层——启用后始终铺满当前截图选区并被选区裁切，没有独立矩形框。
   */
  const enableWatermark = async (assetOverride?: WatermarkAsset | null) => {
    setWmEnabled(true);
    wmConfiguredRef.current = true;
    const asset =
      assetOverride !== undefined
        ? assetOverride
        : defaultWmId
          ? wmAssets.find((a) => a.id === defaultWmId) ?? null
          : null;
    let text = "InfoCard";
    let image: string | undefined;
    let assetId: string | undefined;
    if (asset?.kind === "text" && asset.text) {
      text = asset.text;
      assetId = asset.id;
    } else if (asset?.kind === "image" && asset.data_url) {
      image = asset.data_url;
      assetId = asset.id;
      try {
        await loadWatermarkImage(image);
      } catch {
        image = undefined;
        assetId = undefined;
      }
    }
    setWmText(text);
    setWmImage(image);
    setWmAssetId(assetId);
    const mode: "tile" | "single" = defaultWmMode === "single" ? "single" : "tile";
    const alpha = mode === "single" ? 0.55 : WM_DEFAULTS.alpha;
    const angle = mode === "single" ? 0 : WM_DEFAULTS.angle;
    setWmMode(mode);
    setWmAlpha(alpha);
    setWmAngle(angle);
    setWmGapX(WM_DEFAULTS.gapX);
    setWmGapY(WM_DEFAULTS.gapY);
    setWmOffset({ x: 0, y: 0 });
    setWmColor(WM_DEFAULTS.color);
    // 图片水印（徽标）按待见尺寸起步，文字水印仍用 WM_DEFAULTS.size
    const size = image ? WM_IMAGE_SIZE : WM_DEFAULTS.size;
    setWmSize(size);
    // 首次启用 = 添加第一层水印（之后可用「＋ 添加一层」叠加更多）
    addWmLayer({
      mode,
      text,
      alpha,
      angle,
      ...(image ? { image } : {}),
      ...(assetId ? { assetId } : {}),
      size,
      color: WM_DEFAULTS.color,
      gapX: WM_DEFAULTS.gapX,
      gapY: WM_DEFAULTS.gapY,
      offsetX: 0,
      offsetY: 0,
    });
  };

  /** 长截图：首次框选时建立长图画布，尺寸随选区固定，之后只改高度 */
  const initLongCanvas = useCallback((c: PixelCrop) => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth) return;
    const K = img.naturalWidth / Math.max(1, window.innerWidth);
    const sw = Math.max(1, Math.round(c.width * K));
    const sh = Math.max(1, Math.round(c.height * K));
    if (longCanvasRef.current && longBaseRef.current.w === sw && longBaseRef.current.h === sh) return;
    const cv = document.createElement("canvas");
    cv.width = sw;
    cv.height = sh;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    // 白底兜底：即使某一帧位移检测留了缝，也不会变成透明/黑条
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, sw, sh);
    ctx.drawImage(img, Math.round(c.x * K), Math.round(c.y * K), sw, sh, 0, 0, sw, sh);
    longCanvasRef.current = cv;
    longPrevRef.current = ctx.getImageData(0, 0, sw, sh);
    longBaseRef.current = { w: sw, h: sh };
    longOffsetRef.current = 0;
    setLongHeight(sh);
    setLongReady(true);
  }, []);

  /** 把当前长图压缩成缩略图，实时画在截图覆盖层内的纯预览面板（不阻塞主拼接） */
  const pushLongPreview = useCallback((_busy = false) => {
    const cv = longCanvasRef.current;
    if (!cv) return;
    try {
      const maxW = 240;
      const scale = Math.min(1, maxW / cv.width);
      const tw = Math.max(1, Math.round(cv.width * scale));
      const th = Math.max(1, Math.round(cv.height * scale));
      const thumb = document.createElement("canvas");
      thumb.width = tw;
      thumb.height = th;
      thumb.getContext("2d")?.drawImage(cv, 0, 0, cv.width, cv.height, 0, 0, tw, th);
      setLongPreviewUrl(thumb.toDataURL("image/jpeg", 0.72));
      setLongPreviewPx(Math.max(0, cv.height));
    } catch {
      /* 预览失败不影响采集 */
    }
  }, []);

  /**
   * 长截图：接收 Rust 轮询推来的真实帧 → 与已拼接长图求绝对位置 → 向下增长 / 向上回退。
   * 覆盖层在采集期间已鼠标穿透，滚轮直接滚底层窗口；这里的帧是滚动后的真实画面。
   */
  const applyLongFrame = useCallback(async (dataUrl: string) => {
    if (!longCapturingRef.current) return;
    if (longBusyRef.current) return;
    const cv = longCanvasRef.current;
    const img = imgRef.current;
    if (!cv || !img) return;
    const { w: bw, h: bh } = longBaseRef.current;
    if (bw <= 0 || bh <= 0) return;
    longBusyRef.current = true;
    try {
      const bmp = await decodeShotFrame(dataUrl);
      const frame = document.createElement("canvas");
      frame.width = bw;
      frame.height = bh;
      const fctx = frame.getContext("2d", { willReadFrequently: true });
      if (!fctx) throw new Error("canvas unavailable");
      fctx.drawImage(bmp, 0, 0, bw, bh);
      bmp.close();
      const nextData = fctx.getImageData(0, 0, bw, bh);
      // 第一帧：真实画面与冻结帧基线差异巨大（日志里 shift≈541），
      // 不作为滚动位移，只用真实画面重画长图顶部作为新基线。
      if (longFirstFrameRef.current) {
        longFirstFrameRef.current = false;
        longPrevRef.current = nextData;
        const fctx2 = cv.getContext("2d");
        if (fctx2) {
          fctx2.clearRect(0, 0, bw, cv.height);
          fctx2.fillStyle = "#ffffff";
          fctx2.fillRect(0, 0, bw, cv.height);
          fctx2.drawImage(frame, 0, 0);
        }
        const view0 = longViewRef.current;
        if (view0) {
          if (view0.width !== bw || view0.height !== bh) {
            view0.width = bw;
            view0.height = bh;
          }
          view0.getContext("2d")?.drawImage(frame, 0, 0);
        }
        void api.logLine("[shot-ui] long first frame baseline set").catch(() => {});
        pushLongPreview();
        return;
      }
      // 画布锚定：把当前帧与已拼接长图底部重叠区对齐，求它在长图中的绝对 Y
      const anchor = longOffsetRef.current;
      const cctx = cv.getContext("2d", { willReadFrequently: true });
      if (!cctx) throw new Error("canvas unavailable");
      const canvasData = cctx.getImageData(0, 0, cv.width, cv.height);
      const off = locateFrameInCanvas(canvasData, nextData, anchor, longShiftRef.current);
      if (off === null) {
        // 匹配不可信：保留上次锚点，绝不用新帧覆盖参考帧，避免漏掉滚动量
        void api.logLine(`[shot-ui] long frame unmatched (anchor=${anchor})`).catch(() => {});
        return;
      }
      const delta = off - anchor;
      void api.logLine(`[shot-ui] long offset=${off} delta=${delta}`).catch(() => {});
      longPrevRef.current = nextData;
      longShiftRef.current = delta;
      let finalCv = cv;
      if (delta !== 0) {
        const newH = Math.max(1, off + bh);
        const merged = document.createElement("canvas");
        merged.width = bw;
        merged.height = newH;
        const mctx = merged.getContext("2d", { willReadFrequently: true });
        if (!mctx) throw new Error("canvas unavailable");
        mctx.fillStyle = "#ffffff";
        mctx.fillRect(0, 0, bw, newH);
        mctx.drawImage(cv, 0, 0);
        // 从 off 处整帧覆盖：重叠区用最新像素刷新，尾部补出新滚出的内容，逐帧自愈误差
        mctx.drawImage(frame, 0, off);
        finalCv = merged;
        longCanvasRef.current = merged;
        longOffsetRef.current = off;
        setLongHeight(newH);
      }
      // 视口预览始终显示长图底部一屏，滚动时画面跟着走
      const view = longViewRef.current;
      if (view) {
        if (view.width !== bw || view.height !== bh) {
          view.width = bw;
          view.height = bh;
        }
        view
          .getContext("2d")
          ?.drawImage(finalCv, 0, Math.max(0, finalCv.height - bh), bw, bh, 0, 0, bw, bh);
      }
    } catch (e) {
      void api.logLine(`[shot-ui] long frame fail: ${String(e)}`).catch(() => {});
    } finally {
      longBusyRef.current = false;
      pushLongPreview();
    }
  }, [pushLongPreview]);

  /** 结束长截图采集：停 Rust 轮询 + 恢复覆盖层鼠标 + 显示回冻结帧 */
  const endLongCapture = useCallback(() => {
    void api.longScrollEnd();
    setLongCapturing(false);
  }, []);

  /** 工具栏长截图按钮：用当前选区开始滚动采集，再次点击结束采集进入标注 */
  const toggleLongMode = useCallback(() => {
    if (longMode) {
      endLongCapture();
      setLongMode(false);
      return;
    }
    const cr = cropRef.current;
    const img = imgRef.current;
    if (!cr || !img || cr.width <= 4 || cr.height <= 4) {
      setError("请先框选区域，再开启长截图");
      return;
    }
    setError("");
    setLongMode(true);
    setTool("select");
    setStyleOpen(false);
    setCtxOpen(false);
    longCanvasRef.current = null;
    longPrevRef.current = null;
    longBaseRef.current = { w: 0, h: 0 };
    longOffsetRef.current = 0;
    longShiftRef.current = 0;
    longFirstFrameRef.current = true;
    setLongHeight(0);
    setLongPreviewUrl("");
    setLongPreviewPx(0);
    // 保留当前选区，直接用它初始化长图
    initLongCanvas(cr);
    pushLongPreview();
    // 通知 Rust：覆盖层穿透 + 启动轮询抓帧；前端隐藏冻结帧看真实画面。
    // 同时把 ✅/❌ 的物理屏幕矩形交给全局鼠标钩子——穿透期间 WebView 收不到点击，
    // 由钩子命中这两个矩形后 emit long-preview-finish / long-preview-cancel。
    const K = img.naturalWidth / Math.max(1, window.innerWidth);
    const cur = initRef.current;
    const kx = cur ? cur.width / Math.max(1, window.innerWidth) : K;
    const ky = cur ? cur.height / Math.max(1, window.innerHeight) : K;
    const screenRect = (el: HTMLButtonElement | null) => {
      if (!el || !cur) return { x: -1, y: -1, w: 0, h: 0 };
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(cur.x + r.left * kx),
        y: Math.round(cur.y + r.top * ky),
        w: Math.max(1, Math.round(r.width * kx)),
        h: Math.max(1, Math.round(r.height * ky)),
      };
    };
    void api
      .longScrollBegin({
        x: Math.round(cr.x * K),
        y: Math.round(cr.y * K),
        w: Math.round(cr.width * K),
        h: Math.round(cr.height * K),
        buttons: {
          confirm: screenRect(confirmBtnRef.current),
          cancel: screenRect(cancelBtnRef.current),
        },
      })
      .then(() => setLongCapturing(true))
      .catch((e) => {
        void api.longScrollEnd();
        setLongCapturing(false);
        setLongMode(false);
        setError(`长截图启动失败: ${String(e)}`);
      });
  }, [longMode, initLongCanvas, endLongCapture, pushLongPreview]);

  // 接收 Rust 轮询推来的真实帧 + 全局 Enter / 预览窗按钮 完成兜底
  useEffect(() => {
    if (!longMode) return;
    let alive = true;
    const unsubs: Array<() => void> = [];
    void listen<string>("long-frame", (e) => {
      if (alive) void applyLongFrame(e.payload);
    }).then((fn) => (alive ? unsubs.push(fn) : fn()));
    const doFinish = () => {
      if (!alive) return;
      endLongCapture();
      void finishRef.current("copy");
    };
    void listen("long-finish", doFinish).then((fn) => (alive ? unsubs.push(fn) : fn()));
    void listen("long-preview-finish", doFinish).then((fn) => (alive ? unsubs.push(fn) : fn()));
    void listen("long-preview-cancel", () => {
      if (alive) void cancelRef.current();
    }).then((fn) => (alive ? unsubs.push(fn) : fn()));
    void listen<number>("long-toolbar-hover", (e) => {
      if (alive) setLongHover(e.payload);
    }).then((fn) => (alive ? unsubs.push(fn) : fn()));
    return () => {
      alive = false;
      unsubs.forEach((fn) => fn());
      setLongHover(0);
    };
  }, [longMode, applyLongFrame, endLongCapture]);

  const selectTool = (next: Tool) => {
    if (textEditRef.current) commitText();
    if (longModeRef.current) setLongMode(false);
    if (next !== "select") selectShape(null);
    setStyleOpen(false);
    setCtxOpen(false);
    setTool(next);
    // 文字工具默认「白字 + 黑描边」：截图深浅不定，白字黑边在任意背景上都清晰。
    // 注意：这个白色只服务于文字；切回标注工具时会重置朱红，不会传染给箭头等标注。
    if (next === "text") {
      setColor("#FFFFFF");
      setActiveTpl("white-outline");
      setTextStyle({
        ...DEFAULT_TEXT_STYLE,
        outlineColor: "#000000",
        outlineWidth: 3,
        outlineAlpha: 1,
      });
    }
    // 标注工具：切回时标注色总是重置为默认朱红，绝不继承文字工具的白色
    if (
      next === "pen" ||
      next === "rect" ||
      next === "ellipse" ||
      next === "arrow" ||
      next === "mosaic"
    ) {
      setColor(DEFAULTS.color);
    }
    if (next === "watermark" && wmLayersRef.current.length === 0) {
      void enableWatermark();
    }
  };

  const selW = init && pct ? Math.round((pct.width / 100) * init.width) : 0;
  const selH = init && pct ? Math.round((pct.height / 100) * init.height) : 0;
  const cropReady = !!crop && !!pct && pct.width > 0.1 && pct.height > 0.1;

  // 选中形状后，设置栏按该形状属性显示并可实时写回
  const selectedShape = sel != null ? shapes[sel] ?? null : null;
  const shownTool: Tool | null = selectedShape
    ? kindToTool(selectedShape)
    : tool !== "select"
      ? tool
      : null;
  const effColor = selectedShape && "color" in selectedShape ? selectedShape.color : color;
  const effStroke = selectedShape && "width" in selectedShape ? selectedShape.width : stroke;
  const effTextSize = selectedShape?.kind === "text" ? selectedShape.size : textSize;
  const effBlock = selectedShape?.kind === "mosaic" ? selectedShape.block : block;

  // 样式面板：选中文字/矩形/椭圆时按该形状显示，否则按工具默认样式
  const selText = selectedShape?.kind === "text" ? selectedShape : null;
  const selFill =
    selectedShape && (selectedShape.kind === "rect" || selectedShape.kind === "ellipse")
      ? selectedShape
      : null;
  const effTextStyle: TextStyle = selText
    ? { ...DEFAULT_TEXT_STYLE, ...selText.style }
    : textStyle;
  const effFillStyle: FillStyle = selFill
    ? { ...DEFAULT_FILL_STYLE, ...selFill.style }
    : fillStyle;
  // 水印参数：面板读写「当前选中的那一层」；没有图层时退回模板参数
  const selWm = wmLayers.find((l) => l.id === wmSelId) ?? null;
  const effWmMode = selWm?.mode ?? wmMode;
  const effWmText = selWm?.text ?? wmText;
  const effWmSize = selWm?.size ?? wmSize;
  const effWmColor = selWm?.color ?? wmColor;
  const effWmAlpha = selWm?.alpha ?? wmAlpha;
  const effWmAngle = selWm?.angle ?? wmAngle;
  const effWmGapX = selWm?.gapX ?? wmGapX;
  const effWmGapY = selWm?.gapY ?? wmGapY;
  const effWmImage = selWm ? selWm.image : wmImage;
  const effWmAssetId = selWm ? selWm.assetId : wmAssetId;
  const effWmTone: WatermarkTone = selWm?.tone ?? wmTone;

  const applyWm = (patch: {
    mode?: "tile" | "single";
    text?: string;
    size?: number;
    color?: string;
    alpha?: number;
    angle?: number;
    gapX?: number;
    gapY?: number;
    image?: string | undefined;
    assetId?: string | undefined;
    tone?: WatermarkTone;
  }) => {
    setWmEnabled(true);
    if (patch.mode !== undefined) setWmMode(patch.mode);
    if (patch.text !== undefined) setWmText(patch.text);
    if (patch.size !== undefined) setWmSize(patch.size);
    if (patch.color !== undefined) setWmColor(patch.color);
    if (patch.alpha !== undefined) setWmAlpha(patch.alpha);
    if (patch.angle !== undefined) setWmAngle(patch.angle);
    if (patch.gapX !== undefined) setWmGapX(patch.gapX);
    if (patch.gapY !== undefined) setWmGapY(patch.gapY);
    if ("image" in patch) setWmImage(patch.image);
    if ("assetId" in patch) setWmAssetId(patch.assetId);
    if (patch.tone !== undefined) setWmTone(patch.tone);
    // 写回当前选中的图层（多图层时只影响这一层）
    const id = wmSelIdRef.current;
    if (id == null) return;
    setWmLayers((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  };

  /** 从设置窗口维护的资源库选择文字/图片水印 */
  const chooseWmAsset = async (id: string) => {
    if (id === "custom") {
      applyWm({ image: undefined, assetId: undefined });
      return;
    }
    const asset = wmAssets.find((a) => a.id === id);
    if (!asset) return;
    if (asset.kind === "text") {
      applyWm({ text: asset.text ?? "", image: undefined, assetId: asset.id });
      return;
    }
    if (!asset.data_url) return;
    try {
      await loadWatermarkImage(asset.data_url);
      // 从文字水印切到图片：默认 28px 的徽标看不清，自动抬到图片起步尺寸
      applyWm({
        image: asset.data_url,
        assetId: asset.id,
        ...(wmSize <= WM_DEFAULTS.size ? { size: WM_IMAGE_SIZE } : {}),
      });
    } catch {
      /* 图片加载失败：保持原状态 */
    }
  };

  const applyColor = (c: string) => {
    setColor(c);
    const i = selRef.current;
    if (i != null) {
      updateShape(i, (prev) => ("color" in prev ? { ...prev, color: c } : prev));
      scheduleHistory();
    }
    const te = textEditRef.current;
    if (te) setTextEdit({ ...te, color: c });
  };
  const applyStroke = (n: number) => {
    setStroke(n);
    const i = selRef.current;
    if (i == null) return;
    updateShape(i, (prev) => ("width" in prev ? { ...prev, width: n } : prev));
    scheduleHistory();
  };
  const applyTextSize = (n: number) => {
    setTextSize(n);
    const i = selRef.current;
    if (i != null) {
      updateShape(i, (prev) => (prev.kind === "text" ? { ...prev, size: n } : prev));
      scheduleHistory();
    }
    const te = textEditRef.current;
    if (te) setTextEdit(normalizeTextForScreen({ ...te, size: n }));
  };
  const applyBlock = (n: number) => {
    setBlock(n);
    const i = selRef.current;
    if (i == null) return;
    updateShape(i, (prev) => (prev.kind === "mosaic" ? { ...prev, block: n } : prev));
    scheduleHistory();
  };
  const applyTextStyle = (patch: Partial<TextStyle>) => {
    setTextStyle((prev) => ({ ...prev, ...patch }));
    const i = selRef.current;
    if (i != null) {
      updateShape(i, (prev) =>
        prev.kind === "text"
          ? { ...prev, style: { ...DEFAULT_TEXT_STYLE, ...prev.style, ...patch } }
          : prev,
      );
      scheduleHistory();
    }
    const te = textEditRef.current;
    if (te) {
      setTextEdit({ ...te, style: { ...DEFAULT_TEXT_STYLE, ...te.style, ...patch } });
    }
  };
  const applyFillStyle = (patch: Partial<FillStyle>) => {
    setFillStyle((prev) => ({ ...prev, ...patch }));
    const i = selRef.current;
    if (i == null) return;
    updateShape(i, (prev) =>
      prev.kind === "rect" || prev.kind === "ellipse"
        ? { ...prev, style: { ...DEFAULT_FILL_STYLE, ...prev.style, ...patch } }
        : prev,
    );
    scheduleHistory();
  };
  const applyTextShadow = (patch: Partial<ShadowStyle>) => {
    applyTextStyle({ shadow: { ...(effTextStyle.shadow ?? DEFAULT_SHADOW), ...patch } });
  };
  const applyTextTemplate = (id: string, colorValue: string, style: Partial<TextStyle>) => {
    const next: TextStyle = { ...DEFAULT_TEXT_STYLE, ...style };
    setActiveTpl(id);
    setTextStyle(next);
    setColor(colorValue);
    const i = selRef.current;
    if (i != null) {
      updateShape(i, (prev) =>
        prev.kind === "text" ? { ...prev, color: colorValue, style: next } : prev,
      );
      scheduleHistory();
    }
    const te = textEditRef.current;
    if (te) setTextEdit({ ...te, color: colorValue, style: next });
  };
  const applyFillShadow = (patch: Partial<ShadowStyle>) => {
    applyFillStyle({ shadow: { ...(effFillStyle.shadow ?? DEFAULT_SHADOW), ...patch } });
  };

  // 文字工具新建/切换输入框时确保取得焦点与文本插入光标
  useEffect(() => {
    if (textEdit) textAreaRef.current?.focus({ preventScroll: true });
  }, [Boolean(textEdit), textEdit?.x, textEdit?.y, textEdit?.w]);

  // 编辑文字超屏后内部滚动时，光标在末尾则自动跟随到底部
  useEffect(() => {
    const el = textAreaRef.current;
    if (!el) return;
    if (el.selectionStart === el.value.length && el.scrollHeight > el.clientHeight) {
      el.scrollTop = el.scrollHeight;
    }
  }, [textEdit?.value, textEdit?.size, textEdit?.w]);

  return (
    <div
      ref={shotRootRef}
      className={`shot-root${frameVisible ? " is-ready" : ""}`}
      // data-cursor 供 CSS 以 !important 穿透 ReactCrop 自带的 cursor 覆盖
      data-cursor={cursor !== "default" ? cursor : undefined}
      style={
        {
          ...(tool === "select" ? { cursor } : {}),
          "--shot-accent": annotation.accent,
          "--shot-accent-rgb": annotation.accentRgb,
          // 辅助色（随主题色）：预设色板与选中态高光用
          "--shot-secondary": annotation.secondary,
          "--shot-secondary-rgb": hexToRgbTriple(annotation.secondary, "168, 216, 232"),
        } as CSSProperties
      }
      onContextMenu={(e) => {
        e.preventDefault();
        if (!cropReady) return;
        if (textEditRef.current) commitText();
        const x = e.clientX;
        const y = e.clientY;
        let hit: number | null = null;
        for (let i = shapesRef.current.length - 1; i >= 0; i--) {
          if (hitTestShape(shapesRef.current[i], x, y)) {
            hit = i;
            break;
          }
        }
        if (hit != null) {
          selectShape(hit);
        } else if (tool === "select") {
          setCtxOpen(false);
          return;
        }
        setStyleOpen(true);
        // 位置由 useLayoutEffect 按「选区附近空隙最大的一侧」统一落位（R7），
        // 这里不再用鼠标坐标，避免右键点在哪面板就跳哪。
        ctxDraggedRef.current = false;
        setCtxPos(null);
        setCtxOpen(true);
      }}
    >
      {src ? (
        <ReactCrop
          crop={crop}
          onChange={(c, pc) => {
            // 同步写 ref：命中测试与导出直接读 ref，不能等 effect 延迟一拍
            cropRef.current = c;
            pctRef.current = pc;
            cropReadyRef.current = !!c && !!pc && pc.width > 0.1 && pc.height > 0.1;
            setCrop(c);
            setPct(pc);
            if (longModeRef.current && c && c.width > 4 && c.height > 4) initLongCanvas(c);
          }}
          className={`shot-crop${cropReady && tool !== "select" ? " sel-active" : ""}`}
          disabled={tool !== "select" || busy || longMode}
        >
          <div className="shot-stage">
            <img
              ref={imgRef}
              className={`shot-img${longCapturing ? " long-hidden" : ""}`}
              src={src}
              alt=""
              draggable={false}
              onLoad={onImgLoad}
              onError={() => {
                // 解码/加载失败也要让后端把覆盖层重新显示出来，避免一直隐藏
                readyPathRef.current = "";
                window.setTimeout(() => {
                  void api.shotReady().catch(() => {});
                }, 32);
              }}
            />
            {(longMode || longReady) && crop && (
              <canvas
                ref={longViewRef}
                className={`shot-long-view${longCapturing ? " long-hidden" : ""}`}
                style={{
                  left: crop.x,
                  top: crop.y,
                  width: crop.width,
                  height: crop.height,
                }}
              />
            )}
          </div>
        </ReactCrop>
      ) : (
        <div className="shot-loading">
          <span className="spinner" />
        </div>
      )}

      <canvas ref={annotRef} className="shot-annot" />

      {!cropReady && hoverPick && (
        <div
          className={`shot-window-hl${hoverPick.mode === "content" ? " content" : ""}${hoverPick.mode === "desktop" || hoverPick.mode === "work" || hoverPick.mode === "taskbar" ? " desktop" : ""}`}
          style={{
            left: hoverPick.left,
            top: hoverPick.top,
            width: hoverPick.width,
            height: hoverPick.height,
          }}
        >
          <span style={hoverPick.top < 28 ? { top: 2, bottom: "auto" } : undefined}>
            {hoverPick.title}
            <em className="shot-window-hl-mode">
              {hoverPick.mode === "desktop"
                ? "整屏 · 含任务栏"
                : hoverPick.mode === "work"
                  ? "桌面 · 不含任务栏"
                  : hoverPick.mode === "taskbar"
                    ? "只有任务栏"
                    : hoverPick.mode === "content"
                      ? "内容区"
                      : "整窗"}
            </em>
          </span>
        </div>
      )}

      {tool !== "select" && (
        <div
          className={`shot-draw-layer${tool === "text" ? " text" : ""}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={() => {
            wmDragRef.current = null;
            if (tool === "text") endText();
            else endDraw(false);
          }}
          onPointerCancel={() => {
            wmDragRef.current = null;
            if (tool === "text") {
              startRef.current = null;
              textPreviewRef.current = null;
              setTextPreview(null);
            }
            endDraw(true);
          }}
        />
      )}

      {textEdit &&
        (() => {
          const lay = layoutText({ text: textEdit.value, size: textEdit.size, w: textEdit.w });
          const lh = Math.max(8, lay.lineHeight);
          // 光标（caret）始终与文字颜色反差：color 供 caret-color: currentColor 使用，
          // 字形填充由 -webkit-text-fill-color 保持原色，避免白字白光标/黑字黑光标看不见。
          const caretContrast = (() => {
            const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(textEdit.color);
            if (!m) return "#ff3b30";
            const hex = m[1].length === 3 ? m[1].split("").map((c) => c + c).join("") : m[1];
            const r = parseInt(hex.slice(0, 2), 16);
            const g = parseInt(hex.slice(2, 4), 16);
            const b = parseInt(hex.slice(4, 6), 16);
            return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.55 ? "#111114" : "#ffffff";
          })();
          const font = {
            fontFamily: mixedFontCss(),
            fontWeight: 600,
            fontSize: `${textEdit.size}px`,
            lineHeight: `${lh}px`,
            color: caretContrast,
            WebkitTextFillColor: textEdit.color,
            caretColor: "currentColor",
          };
          // 字形样式与 canvas drawShapes 的 text 分支同源（所见即所得）：
          // canvas 先 strokeText 后 fillText，CSS 用 paint-order 对齐这个顺序，白字芯不被描边压细。
          const st: TextStyle = { ...DEFAULT_TEXT_STYLE, ...textEdit.style };
          const strokeCss = st.outlineColor && st.outlineWidth > 0
            ? {
                WebkitTextStrokeWidth: `${st.outlineWidth}px`,
                WebkitTextStrokeColor: rgbaOf(st.outlineColor, st.outlineAlpha),
                paintOrder: "stroke fill",
              }
            : {};
          // canvas 仅对无底板的字形投影（annot.ts:833）；有底板时投影画在底板上，textarea 不加 shadow
          const shadowCss = !st.bg && st.shadow
            ? {
                textShadow: `${st.shadow.offsetX}px ${st.shadow.offsetY}px ${Math.max(0, st.shadow.blur)}px ${rgbaOf(st.shadow.color, st.shadow.alpha)}`,
              }
            : {};
          // 画布用 textBaseline=top，输入框文字在行盒内垂直居中，补偿半行差
          const top = textEdit.y - (lh - textEdit.size) / 2;
          const pad = textPadOf(textEdit.style);
          const maxW = textMaxWidth(textEdit.x, pad);
          const natural = Math.max(
            40,
            ...textEdit.value.split("\n").map((l) => measureTextWidth(l, textEdit.size)),
          );
          const width = textEdit.w
            ? Math.min(Math.max(24, textEdit.w), maxW)
            : Math.min(natural + 4, maxW);
          const maxH = Math.max(lh, window.innerHeight - top - 16);
          const height = Math.min(Math.max(lh, lay.height), maxH);
          const overflowY = lay.height > maxH ? "auto" : "hidden";
          // 输入区域虚线框：DOM 元素 + mix-blend-mode:difference 直接与真实底图逐像素反色，
          // 浅底呈深色、深底呈浅色，始终一条线且明暗都清晰（canvas 透明层无法做这种混合）。
          const guideBox = {
            left: textEdit.x - pad - EDIT_RING_PAD,
            top: textEdit.y - pad - EDIT_RING_PAD,
            width: Math.max(24, (textEdit.w ?? lay.width) + pad * 2) + EDIT_RING_PAD * 2,
            height: Math.max(8, lay.height + pad * 2) + EDIT_RING_PAD * 2,
          };
          // 所见即所得：字形样式与 canvas drawText 完全一致，底板/边框由 canvas ghost 绘制，
          // textarea 自身无边框无底板（旧的 --ta-plate/ring/shadow 样式变量是死代码，已移除）。
          return (
            <>
              <div className="shot-text-guide" style={guideBox} />
              <textarea
              ref={textAreaRef}
              className="shot-textarea"
              style={{
                ...font,
                ...strokeCss,
                ...shadowCss,
                left: textEdit.x,
                top,
                width,
                height,
                overflowY,
              } as React.CSSProperties}
              value={textEdit.value}
              autoFocus
              spellCheck={false}
              onChange={(e) => {
                let next: TextEdit = { ...textEdit, value: e.target.value };
                // 单行文字超过屏幕宽度：自动转为可换行的多行文本（用 w 实现，不改内容）
                if (!next.w) {
                  const limit = textMaxWidth(next.x, pad);
                  if (textNaturalWidth(next.value, next.size) > limit) {
                    next = { ...next, w: Math.round(limit) };
                  }
                }
                setTextEdit(next);
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Escape") {
                  e.preventDefault();
                  setTextEdit(null);
                } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  commitText();
                }
                // 单独 Enter 保持默认换行（手动换行）
              }}
              onBlur={() => commitText()}
              onPointerDown={(e) => e.stopPropagation()}
              />
            </>
          );
        })()}

      {busy && (
        <div className="shot-busy">
          <span className="spinner" />
        </div>
      )}

      {error && <div className="shot-error">{error}</div>}

      {longMode && longReady && (
        <div className="shot-long-preview" aria-label="长截图实时预览">
          <div className="shot-long-preview-head">
            <span>长截图预览</span>
            <span>{longPreviewPx > 0 ? `${longPreviewPx}px` : "等待滚动…"}</span>
          </div>
          <div className="shot-long-preview-body">
            {longPreviewUrl ? (
              <img src={longPreviewUrl} alt="长截图实时预览" draggable={false} />
            ) : (
              <span className="shot-long-preview-empty">滚动鼠标开始拼接</span>
            )}
          </div>
        </div>
      )}

      {longMode && (
        <div className="shot-long-tip">
          {longReady
            ? `长截图采集中 · 高度 ${longHeight}px · 滚动鼠标增减画面 · 点工具栏 ✅ 完成 / ❌ 取消（Enter / Esc 同样有效）`
            : "长截图：请框选一个区域"}
        </div>
      )}

      {cropReady && (
        <>
          <div
            ref={sizeRef}
            className={`shot-size${sizeInside ? " is-inside" : ""}`}
            style={{
              left: sizePos?.left ?? 0,
              top: sizePos?.top ?? 0,
              visibility: sizePos ? "visible" : "hidden",
            }}
          >
            {selW} × {longReady || (longHeight > 0 && !longMode) ? longHeight : selH}
          </div>

          <div
            ref={barRef}
            className="shot-bar-wrap"
            style={{
              left: barPos?.left ?? 0,
              top: barPos?.top ?? 0,
              visibility: barPos ? "visible" : "hidden",
            }}
          >
            <div className="shot-toolbar">
              {TOOLS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`shot-icon-btn${tool === item.id ? " active" : ""}`}
                  title={t(item.labelKey)}
                  aria-label={t(item.labelKey)}
                  onClick={() => selectTool(item.id)}
                >
                  <AnnotIcon name={item.id} size={18} />
                </button>
              ))}
              <span className="shot-sep" />
              <button
                type="button"
                className={`shot-icon-btn${longMode ? " active" : ""}`}
                title={
                  longMode
                    ? longReady
                      ? "完成长截图采集，进入标注"
                      : "取消长截图"
                    : "长截图：框选后滚动鼠标，画面随滚动增减"
                }
                aria-label="长截图"
                onClick={toggleLongMode}
              >
                <AnnotIcon name="long" size={18} />
              </button>
              <span className="shot-sep" />
              <button
                type="button"
                className="shot-icon-btn"
                title={t("shotUndo")}
                aria-label={t("shotUndo")}
                disabled={historyPos <= 0}
                onClick={undo}
              >
                <AnnotIcon name="undo" size={18} />
              </button>
              <button
                type="button"
                className="shot-icon-btn"
                title={t("shotRedo")}
                aria-label={t("shotRedo")}
                disabled={historyPos >= historyLen - 1}
                onClick={redo}
              >
                <AnnotIcon name="redo" size={18} />
              </button>
              <span className="shot-sep" />
              <button
                type="button"
                className="shot-icon-btn shot-ocr"
                title={"OCR 识别：图片与文字都写入剪贴板，并打开结果窗口"}
                aria-label={"OCR 识别"}
                onClick={() => void finish("ocr")}
              >
                <AnnotIcon name="ocr" size={18} />
              </button>
              <button
                type="button"
                className="shot-icon-btn shot-translate"
                title={"翻译：识别选区文字并翻译（本地模型，中英互译，仅供参考；不写入剪贴板）"}
                aria-label={"翻译"}
                onClick={() => void finish("translate")}
              >
                <AnnotIcon name="translate" size={18} />
              </button>
              <button
                type="button"
                className="shot-icon-btn shot-pin"
                title={"贴到桌面"}
                aria-label={"贴到桌面"}
                onClick={() => void finish("pin")}
              >
                <AnnotIcon name="pin" size={18} />
              </button>
              <button
                ref={confirmBtnRef}
                type="button"
                className={`shot-icon-btn shot-confirm${longHover === 1 ? " long-hover" : ""}`}
                title={t("confirm")}
                aria-label={t("confirm")}
                onClick={() => void finish()}
              >
                <AnnotIcon name="check" size={18} />
              </button>
              <button
                ref={cancelBtnRef}
                type="button"
                className={`shot-icon-btn shot-cancel${longHover === 2 ? " long-hover" : ""}`}
                title={t("cancel")}
                aria-label={t("cancel")}
                onClick={() => void cancel()}
              >
                <AnnotIcon name="x" size={18} />
              </button>
            </div>

          {ctxOpen && shownTool && (
            <div
              ref={ctxPanelRef}
              className="shot-ctx-panel"
              style={{
                left: ctxPos?.x ?? 0,
                top: ctxPos?.y ?? 0,
                visibility: ctxPos ? "visible" : "hidden",
              }}
            >
              <div
                className="shot-ctx-head shot-drag-handle"
                title={"拖动面板"}
                onPointerDown={(e) =>
                  startPanelDrag(
                    e,
                    () => ctxPos ?? { x: 0, y: 0 },
                    setCtxPos,
                    ctxDraggedRef,
                  )
                }
              >
                <span className="shot-grip" aria-hidden="true" />
                <span className="shot-ctx-title">
                  {t(TOOLS.find((x) => x.id === shownTool)?.labelKey ?? "shotToolSelect")}
                </span>
                {sel != null && (
                  <button
                    type="button"
                    className="shot-ctx-delete"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => deleteShape(sel)}
                  >
                    {t("delete")}
                  </button>
                )}
              </div>
              {/* 属性区独立滚动：wheel/touch 只阻止冒泡，不 preventDefault，保证内部滚动与输入正常 */}
              <div
                className="shot-ctx-body"
                onWheel={(e) => e.stopPropagation()}
                onTouchMove={(e) => e.stopPropagation()}
              >
            {shownTool === "text" && (
              <div className="shot-tpl-row">
                {TEXT_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className={`shot-tpl-btn${activeTpl === tpl.id ? " active" : ""}`}
                    onClick={() => applyTextTemplate(tpl.id, tpl.color, tpl.style)}
                  >
                    {t(tpl.labelKey)}
                  </button>
                ))}
              </div>
            )}
            {shownTool === "watermark" && (
              <WatermarkPanel
                variant="shot"
                layers={wmLayers}
                selId={wmSelId}
                selWm={selWm}
                assets={wmAssets}
                eff={{
                  mode: effWmMode,
                  text: effWmText,
                  size: effWmSize,
                  color: effWmColor,
                  alpha: effWmAlpha,
                  angle: effWmAngle,
                  gapX: effWmGapX,
                  gapY: effWmGapY,
                  image: effWmImage,
                  assetId: effWmAssetId,
                  tone: effWmTone,
                }}
                labels={{
                  tile: t("wmTile"),
                  single: t("wmSingle"),
                  resource: "资源",
                  customText: "自定义文字",
                  text: t("wmText"),
                  color: t("shotColor"),
                  clearAll: "清除全部水印",
                  hint: "水印始终铺满选区并被选区裁切；+ 叠加新图层，编号切换要编辑的那层：拖动画布移动图案，滚轮调大小",
                }}
                presetColors={presetColors}
                lightSwatch={LIGHT_SWATCH}
                renderNums={() => (
                  <div className="shot-wm-nums">
                    <StyleNum label={t("wmSize")} value={effWmSize} min={8} unit="px" onChange={(v) => applyWm({ size: v })} />
                    <StyleNum label={t("wmAlpha")} value={Math.round(effWmAlpha * 100)} min={0} max={100} unit="%" onChange={(v) => applyWm({ alpha: v / 100 })} />
                    <StyleNum label={t("wmAngle")} value={effWmAngle} min={-180} max={180} unit="°" onChange={(v) => applyWm({ angle: v })} />
                    {effWmMode === "tile" && (
                      <>
                        <StyleNum label={t("wmGapX")} value={effWmGapX} min={0} unit="px" onChange={(v) => applyWm({ gapX: v })} />
                        <StyleNum label={t("wmGapY")} value={effWmGapY} min={0} unit="px" onChange={(v) => applyWm({ gapY: v })} />
                      </>
                    )}
                  </div>
                )}
                onSelectLayer={selectWmLayer}
                onAddLayer={() => addWmLayer()}
                onRemoveLayer={removeWmLayer}
                onClearAll={() => {
                  setWmLayers([]);
                  setWmSelId(null);
                  setWmEnabled(false);
                  wmConfiguredRef.current = false;
                  selectTool("select");
                }}
                onApply={(patch: WmPanelPatch) => applyWm(patch)}
                onChooseAsset={(value) => void chooseWmAsset(value)}
              />
            )}
            {shownTool && (
              <div className="shot-bar-settings shot-ctx-fields">
                {(shownTool === "pen" ||
                  shownTool === "rect" ||
                  shownTool === "ellipse" ||
                  shownTool === "arrow" ||
                  shownTool === "text") && (
                  <div className="shot-ctx-field">
                    <span className="shot-ctx-label">{t("shotColor")}</span>
                    <div className="shot-ctx-control shot-ctx-swatches">
                      {presetColors.map((c) => (
                        <button
                          key={c}
                          type="button"
                          className={`shot-swatch${c.toUpperCase() === LIGHT_SWATCH ? " shot-swatch-light" : ""}${effColor.toLowerCase() === c.toLowerCase() ? " active" : ""}`}
                          style={{ background: c }}
                          title={c}
                          aria-label={c}
                          onClick={() => applyColor(c)}
                        />
                      ))}
                      <input
                        className="shot-color-input"
                        type="color"
                        value={effColor}
                        aria-label={t("shotColor")}
                        onChange={(e) => applyColor(e.target.value)}
                      />
                    </div>
                  </div>
                )}

                {(shownTool === "pen" ||
                  shownTool === "rect" ||
                  shownTool === "ellipse" ||
                  shownTool === "arrow") && (
                  <div className="shot-ctx-field">
                    <span className="shot-ctx-label">{t("shotWidth")}</span>
                    <div className="shot-ctx-control shot-ctx-numrow">
                      <input
                        className="shot-width-input"
                        type="range"
                        min={1}
                        max={Math.max(200, effStroke * 2)}
                        step={1}
                        value={effStroke}
                        aria-label={t("shotWidth")}
                        onChange={(e) => applyStroke(Number(e.target.value))}
                      />
                      <NumField value={effStroke} min={1} onCommit={applyStroke} label={t("shotWidth")} />
                      <span className="shot-style-unit">px</span>
                      <span className="shot-style-preview">
                        <span style={{ height: Math.min(effStroke, 12), background: effColor }} />
                      </span>
                    </div>
                  </div>
                )}

                {shownTool === "text" && (
                  <div className="shot-ctx-field">
                    <span className="shot-ctx-label">{t("shotFontSize")}</span>
                    <div className="shot-ctx-control shot-ctx-numrow">
                      <input
                        className="shot-width-input"
                        type="range"
                        min={8}
                        max={Math.max(600, effTextSize * 2)}
                        step={1}
                        value={effTextSize}
                        aria-label={t("shotFontSize")}
                        onChange={(e) => applyTextSize(Number(e.target.value))}
                      />
                      <NumField value={effTextSize} min={8} onCommit={applyTextSize} label={t("shotFontSize")} />
                      <span className="shot-style-unit">px</span>
                      <span className="shot-style-preview">
                        <span
                          style={{
                            height: "auto",
                            background: "transparent",
                            color: effColor,
                            fontSize: Math.max(10, Math.min(effTextSize, 26)),
                          }}
                        >
                          Aa
                        </span>
                      </span>
                    </div>
                  </div>
                )}

                {shownTool === "mosaic" && (
                  <>
                    <div className="shot-ctx-field">
                      <span className="shot-ctx-label">{t("shotCellSize")}</span>
                      <div className="shot-ctx-control shot-ctx-numrow">
                        <input
                          className="shot-width-input"
                          type="range"
                          min={CELL_MIN}
                          max={Math.max(100, effBlock)}
                          step={1}
                          value={effBlock}
                          aria-label={t("shotCellSize")}
                          onChange={(e) => applyBlock(Number(e.target.value))}
                        />
                        <NumField
                          value={effBlock}
                          min={CELL_MIN}
                          onCommit={applyBlock}
                          label={t("shotCellSize")}
                        />
                        <span className="shot-style-unit">px</span>
                        <span className="shot-style-preview">
                          <span
                            style={{
                              height: 10,
                              background:
                                "repeating-linear-gradient(90deg,#7C4DFF 0 6px,#2BB8F0 6px 12px,#22C79B 12px 18px,#FFCB3D 18px 24px,#FF4D7D 24px 30px)",
                            }}
                          />
                        </span>
                      </div>
                    </div>
                    <div className="shot-ctx-field">
                      <span className="shot-ctx-label">提示</span>
                      <div className="shot-ctx-control">
                        <span className="shot-hint-note">
                          蜂窝为无源遮罩：不读取被遮内容，框外自动取色避开背景
                        </span>
                      </div>
                    </div>
                  </>
                )}

                {(shownTool === "text" || shownTool === "rect" || shownTool === "ellipse") && (
                  <div className="shot-ctx-field shot-ctx-field-detail">
                    <span className="shot-ctx-label">详细样式</span>
                    <div className="shot-ctx-control">
                      <button
                        type="button"
                        className={`shot-style-toggle${styleOpen ? " active" : ""}`}
                        title={t("shotStyle")}
                        aria-label={t("shotStyle")}
                        onClick={() => setStyleOpen((v) => !v)}
                      >
                        {styleOpen ? "收起" : "展开"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {styleOpen &&
              shownTool &&
              (shownTool === "text" || shownTool === "rect" || shownTool === "ellipse") && (
                <div className="shot-style-section-wrap">
                  {shownTool === "text" ? (
                    <>
                      <StyleGroupCard
                        label={t("styleBackground")}
                        checked={!!effTextStyle.bg}
                        onChange={(on) =>
                          applyTextStyle({ bg: on ? (effTextStyle.bg ?? "#ffffff") : undefined })
                        }
                      >
                        <MiniColorItem
                          label={t("shotColor")}
                          value={effTextStyle.bg ?? "#ffffff"}
                          onChange={(v) => applyTextStyle({ bg: v })}
                        />
                        <MiniNumItem
                          label={t("styleAlpha")}
                          value={Math.round(effTextStyle.bgAlpha * 100)}
                          min={0}
                          unit="%"
                          onChange={(v) => applyTextStyle({ bgAlpha: v / 100 })}
                        />
                        <MiniNumItem
                          label={t("styleRadius")}
                          value={effTextStyle.bgRadius}
                          min={0}
                          unit="px"
                          onChange={(v) => applyTextStyle({ bgRadius: v })}
                        />
                        <MiniNumItem
                          label={t("stylePadding")}
                          value={effTextStyle.bgPadding}
                          min={0}
                          unit="px"
                          onChange={(v) => applyTextStyle({ bgPadding: v })}
                        />
                      </StyleGroupCard>

                      <StyleGroupCard
                        label={t("styleBorder")}
                        checked={!!effTextStyle.borderColor}
                        onChange={(on) =>
                          applyTextStyle({
                            borderColor: on ? (effTextStyle.borderColor ?? effColor) : undefined,
                          })
                        }
                      >
                        <MiniColorItem
                          label={t("shotColor")}
                          value={effTextStyle.borderColor ?? "#111111"}
                          onChange={(v) => applyTextStyle({ borderColor: v })}
                        />
                        <MiniNumItem
                          label={t("styleAlpha")}
                          value={Math.round(effTextStyle.borderAlpha * 100)}
                          min={0}
                          unit="%"
                          onChange={(v) => applyTextStyle({ borderAlpha: v / 100 })}
                        />
                        <MiniNumItem
                          label={t("shotWidth")}
                          value={effTextStyle.borderWidth}
                          min={0}
                          unit="px"
                          onChange={(v) => applyTextStyle({ borderWidth: v })}
                        />
                        <MiniNumItem
                          label={t("styleRadius")}
                          value={effTextStyle.borderRadius}
                          min={0}
                          unit="px"
                          onChange={(v) => applyTextStyle({ borderRadius: v })}
                        />
                      </StyleGroupCard>

                      <StyleGroupCard
                        label={t("styleOutline")}
                        checked={!!effTextStyle.outlineColor}
                        onChange={(on) =>
                          applyTextStyle({
                            outlineColor: on ? (effTextStyle.outlineColor ?? "#000000") : undefined,
                          })
                        }
                      >
                        <MiniColorItem
                          label={t("shotColor")}
                          value={effTextStyle.outlineColor ?? "#000000"}
                          onChange={(v) => applyTextStyle({ outlineColor: v })}
                        />
                        <MiniNumItem
                          label={t("styleAlpha")}
                          value={Math.round(effTextStyle.outlineAlpha * 100)}
                          min={0}
                          unit="%"
                          onChange={(v) => applyTextStyle({ outlineAlpha: v / 100 })}
                        />
                        <MiniNumItem
                          label={t("shotWidth")}
                          value={effTextStyle.outlineWidth}
                          min={0}
                          unit="px"
                          onChange={(v) => applyTextStyle({ outlineWidth: v })}
                        />
                      </StyleGroupCard>

                      <StyleGroupCard
                        label={t("styleShadow")}
                        checked={!!effTextStyle.shadow}
                        onChange={(on) =>
                          applyTextStyle({
                            shadow: on ? (effTextStyle.shadow ?? { ...DEFAULT_SHADOW }) : undefined,
                          })
                        }
                      >
                        <MiniColorItem
                          label={t("shotColor")}
                          value={effTextStyle.shadow?.color ?? "#000000"}
                          onChange={(v) => applyTextShadow({ color: v })}
                        />
                        <MiniNumItem
                          label={t("styleAlpha")}
                          value={Math.round((effTextStyle.shadow?.alpha ?? 0.4) * 100)}
                          min={0}
                          unit="%"
                          onChange={(v) => applyTextShadow({ alpha: v / 100 })}
                        />
                        <MiniNumItem
                          label={t("styleBlur")}
                          value={effTextStyle.shadow?.blur ?? 8}
                          min={0}
                          unit="px"
                          onChange={(v) => applyTextShadow({ blur: v })}
                        />
                        <MiniNumItem
                          label={t("styleOffsetX")}
                          value={effTextStyle.shadow?.offsetX ?? 2}
                          min={-100000}
                          unit="px"
                          onChange={(v) => applyTextShadow({ offsetX: v })}
                        />
                        <MiniNumItem
                          label={t("styleOffsetY")}
                          value={effTextStyle.shadow?.offsetY ?? 2}
                          min={-100000}
                          unit="px"
                          onChange={(v) => applyTextShadow({ offsetY: v })}
                        />
                      </StyleGroupCard>
                    </>
                  ) : (
                    <>
                      <StyleGroupCard
                        label={t("styleFill")}
                        checked={!!effFillStyle.fill}
                        onChange={(on) =>
                          applyFillStyle({ fill: on ? (effFillStyle.fill ?? effColor) : undefined })
                        }
                      >
                        <MiniColorItem
                          label={t("shotColor")}
                          value={effFillStyle.fill ?? "#ffffff"}
                          onChange={(v) => applyFillStyle({ fill: v })}
                        />
                        <MiniNumItem
                          label={t("styleAlpha")}
                          value={Math.round(effFillStyle.fillAlpha * 100)}
                          min={0}
                          unit="%"
                          onChange={(v) => applyFillStyle({ fillAlpha: v / 100 })}
                        />
                      </StyleGroupCard>
                      <StyleGroupCard label={t("styleBorderAlpha")} checked={true} onChange={() => {}} fixed>
                        <MiniNumItem
                          label={t("styleAlpha")}
                          value={Math.round(effFillStyle.borderAlpha * 100)}
                          min={0}
                          unit="%"
                          onChange={(v) => applyFillStyle({ borderAlpha: v / 100 })}
                        />
                      </StyleGroupCard>
                      <StyleGroupCard
                        label={t("styleShadow")}
                        checked={!!effFillStyle.shadow}
                        onChange={(on) =>
                          applyFillStyle({
                            shadow: on ? (effFillStyle.shadow ?? { ...DEFAULT_SHADOW }) : undefined,
                          })
                        }
                      >
                        <MiniColorItem
                          label={t("shotColor")}
                          value={effFillStyle.shadow?.color ?? "#000000"}
                          onChange={(v) => applyFillShadow({ color: v })}
                        />
                        <MiniNumItem
                          label={t("styleAlpha")}
                          value={Math.round((effFillStyle.shadow?.alpha ?? 0.4) * 100)}
                          min={0}
                          unit="%"
                          onChange={(v) => applyFillShadow({ alpha: v / 100 })}
                        />
                        <MiniNumItem
                          label={t("styleBlur")}
                          value={effFillStyle.shadow?.blur ?? 8}
                          min={0}
                          unit="px"
                          onChange={(v) => applyFillShadow({ blur: v })}
                        />
                        <MiniNumItem
                          label={t("styleOffsetX")}
                          value={effFillStyle.shadow?.offsetX ?? 2}
                          min={-100000}
                          unit="px"
                          onChange={(v) => applyFillShadow({ offsetX: v })}
                        />
                        <MiniNumItem
                          label={t("styleOffsetY")}
                          value={effFillStyle.shadow?.offsetY ?? 2}
                          min={-100000}
                          unit="px"
                          onChange={(v) => applyFillShadow({ offsetY: v })}
                        />
                      </StyleGroupCard>
                    </>
                  )}
                </div>
              )}
              </div>
            </div>
          )}
          </div>
        </>
      )}
    </div>
  );
}



