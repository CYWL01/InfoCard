/**
 * 标注工具（唯一实现）
 *
 * 截图页与贴图页都只是宿主：给底图、给画布尺寸、给结果区，拿回烘焙好的画布。
 * 工具内部拥有：工具状态机、全部手势（绘制 / 选中 / 移动 / 缩放 / 文字锚点）、
 * 撤销历史、文字编辑、马赛克、水印图层、选区墨色判定、工具坞、属性面板、右键面板、
 * 水印面板、Esc 分层、Ctrl+C/V。
 *
 * 本文件从 ShotPage 的标注实现整段抽出，行为保持一致；只是把「视口坐标」改成
 * 由宿主传入的 stage 局部坐标，宿主传 stage=视口 时与原来的截图行为完全等价。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  forwardRef,
  useImperativeHandle,
} from "react";
import type { CSSProperties, PointerEvent as RPointerEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ANNOT_COLORS,
  DEFAULT_FILL_STYLE,
  DEFAULT_TEXT_STYLE,
  TEXT_SIZE,
  WM_DEFAULTS,
  WM_IMAGE_SIZE,
  drawDraftBox,
  drawSelection,
  drawShapes,
  drawTextEditGuide,
  drawWatermark,
  hitHandle,
  hitShapeFrame,
  hitTestShape,
  layoutText,
  measureTextWidth,
  moveShape,
  resizeShape,
  resizeTextBox,
  sampleRelLuminance,
  sampleRelLuminanceOrNull,
  shapeBounds,
  textEditHandles,
  textPadOf,
  wmLayerOf,
  wmSampleRegionOf,
  wmSpecOf,
  wmTintOf,
  loadWatermarkImage,
  rgbaOf,
  type Bounds,
  type FillStyle,
  type ShadowStyle,
  type Shape,
  type TextStyle,
  type Tool,
  type WmLayer,
} from "../../pages/shot/annot";
import {
  AnnotDock,
  AnnotPanel,
  AnnotRangeInput,
  AnnotSep,
  AnnotToolButton,
  useEscLayers,
} from "./annot-ui";
import WatermarkPanel, { type WmPanelPatch } from "./WatermarkPanel";
import { useI18nStore } from "../../store/i18n";
import type { I18nKey } from "../../store/i18n";
import type { WatermarkAsset } from "../../types";
import "./annotator.css";

/* ───────────────────────── 常量与纯函数 ───────────────────────── */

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

const CELL_MIN = 4;
const DEFAULTS = { color: "#FF3B30", stroke: 3, textSize: TEXT_SIZE, cell: 10 };
const LIGHT_SWATCH = "#FFFFFF";
/** 样式面板落位固定尺寸（测不到时用） */
const PANEL_W = 320;
const PANEL_H = 320;
/** 预览画布像素预算 */
const PREVIEW_PIXEL_BUDGET = 12_000_000;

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
    for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    return sum / (d.length / 4) / 255 < 0.5;
  } catch {
    return true;
  }
}

function frameInk(cache: { bmp: CanvasImageSource | null; ink: string }, bmp: CanvasImageSource): string {
  if (cache.bmp === bmp) return cache.ink;
  cache.ink = frameIsDark(bmp) ? "rgba(255, 255, 255, 0.95)" : "rgba(24, 26, 30, 0.86)";
  cache.bmp = bmp;
  return cache.ink;
}

function wmAutoLuminance(
  bmp: CanvasImageSource | null,
  layer: WmLayer,
  area: Bounds,
  bmpW: number,
  stageW: number,
): number {
  if (!bmp) return 1;
  const region = wmSampleRegionOf(layer, area);
  if (!region) return sampleRelLuminance(bmp);
  const k = stageW > 0 ? bmpW / stageW : 1;
  return sampleRelLuminance(bmp, { x: region.x * k, y: region.y * k, w: region.w * k, h: region.h * k });
}

function placePanelNear(
  x: number,
  y: number,
  panel: { w: number; h: number },
  stage: { w: number; h: number },
): { x: number; y: number } {
  const m = 8;
  const pw = Math.min(panel.w, stage.w - m * 2);
  const ph = Math.min(panel.h, stage.h - m * 2);
  let left = x + 12;
  let top = y + 12;
  if (left + pw > stage.w - m) left = x - pw - 12;
  if (top + ph > stage.h - m) top = y - ph - 12;
  return {
    x: Math.round(Math.max(m, Math.min(left, stage.w - pw - m))),
    y: Math.round(Math.max(m, Math.min(top, stage.h - ph - m))),
  };
}

function placePanelNearArea(area: Bounds | null, pw: number, ph: number, stage: { w: number; h: number }) {
  const m = 8;
  const gap = 12;
  const pw2 = Math.min(pw, stage.w - m * 2);
  const ph2 = Math.min(ph, stage.h - m * 2);
  const clampX = (x: number) => Math.max(m, Math.min(x, stage.w - pw2 - m));
  const clampY = (y: number) => Math.max(m, Math.min(y, stage.h - ph2 - m));
  if (!area || area.w <= 1 || area.h <= 1) return { x: clampX(stage.w - pw2 - 16), y: clampY(72) };
  const spaces = {
    below: stage.h - (area.y + area.h) - m,
    above: area.y - m,
    right: stage.w - (area.x + area.w) - m,
    left: area.x - m,
  } as const;
  const fits = {
    below: spaces.below >= ph2 + gap,
    above: spaces.above >= ph2 + gap,
    right: spaces.right >= pw2 + gap,
    left: spaces.left >= pw2 + gap,
  } as const;
  let best: "right" | "left" | "below" | "above" | null = null;
  let bestSpace = -1;
  for (const group of [["right", "left"], ["below", "above"]] as const) {
    for (const side of group) {
      if (!fits[side]) continue;
      if (spaces[side] > bestSpace) {
        bestSpace = spaces[side];
        best = side;
      }
    }
    if (best) break;
  }
  if (best === "below") return { x: clampX(area.x + area.w - pw2), y: clampY(area.y + area.h + gap) };
  if (best === "above") return { x: clampX(area.x + area.w - pw2), y: clampY(area.y - ph2 - gap) };
  if (best === "right") return { x: clampX(area.x + area.w + gap), y: clampY(area.y + (area.h - ph2) / 2) };
  if (best === "left") return { x: clampX(area.x - pw2 - gap), y: clampY(area.y + (area.h - ph2) / 2) };
  const corners = [
    { x: m, y: m },
    { x: stage.w - pw2 - m, y: m },
    { x: m, y: stage.h - ph2 - m },
    { x: stage.w - pw2 - m, y: stage.h - ph2 - m },
  ];
  let pick = corners[0];
  let pickScore = -1;
  for (const c of corners) {
    const sepX = Math.max(0, area.x - (c.x + pw2), c.x - (area.x + area.w));
    const sepY = Math.max(0, area.y - (c.y + ph2), c.y - (area.y + area.h));
    if (sepX + sepY > pickScore) {
      pickScore = sepX + sepY;
      pick = c;
    }
  }
  return { x: clampX(pick.x), y: clampY(pick.y) };
}

const CURSOR_BY_HANDLE = [
  "nwse-resize",
  "ns-resize",
  "nesw-resize",
  "ew-resize",
  "ew-resize",
  "nesw-resize",
  "ns-resize",
  "nwse-resize",
];
const CURSOR_EDIT_HANDLE = CURSOR_BY_HANDLE;

function cursorForHandle(s: Shape | undefined, handle: number): string {
  if (s?.kind === "arrow") return "move";
  return CURSOR_BY_HANDLE[handle] ?? "default";
}

/** 点是否落在形状外框内（含少量容差）。已选中的形状用它判定「按下即可拖动」。 */
function insideBounds(s: Shape, x: number, y: number, pad = 6): boolean {
  const b = shapeBounds(s);
  return x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;
}

const EDIT_RING_PAD = 8;
const DEFAULT_SHADOW: ShadowStyle = { color: "#000000", alpha: 0.4, blur: 8, offsetX: 2, offsetY: 2 };

const TEXT_TEMPLATES: { id: string; labelKey: I18nKey; color: string; style: Partial<TextStyle> }[] = [
  {
    id: "white-outline",
    labelKey: "tplWhiteOutline",
    color: "#FFFFFF",
    style: { outlineColor: "#000000", outlineAlpha: 1, outlineWidth: 3 },
  },
  { id: "plain", labelKey: "tplPlain", color: "#FF3B30", style: {} },
  { id: "yellow-bg", labelKey: "tplYellowBg", color: "#111111", style: { bg: "#ffe066", bgAlpha: 1, bgRadius: 4, bgPadding: 6 } },
  { id: "dark-bg", labelKey: "tplDarkBg", color: "#ffffff", style: { bg: "#111111", bgAlpha: 0.85, bgRadius: 6, bgPadding: 6 } },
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

type Gesture =
  | { mode: "move"; index: number; orig: Shape; sx: number; sy: number; copied?: boolean }
  | { mode: "resize"; index: number; handle: number; orig: Shape };

type EditGesture =
  | { mode: "resize"; handle: number; orig: TextEdit; box: Bounds; pad: number }
  | { mode: "move"; orig: TextEdit; sx: number; sy: number };

function cloneShape(s: Shape): Shape {
  return JSON.parse(JSON.stringify(s)) as Shape;
}

/* ───────────────────────── 对外契约 ───────────────────────── */

export type AnnotatorHandle = {
  /** 把「底图 + 标注 + 水印」按结果区合成到自然分辨率画布；无内容时返回底图裁剪 */
  bake(): HTMLCanvasElement | null;
  /** 按指定 CSS 矩形合成（长截图：要看可视屏以外的整段）；可临时覆盖底图与偏移 */
  bakeRect(
    box: Bounds,
    ov?: { bitmap?: CanvasImageSource | null; bmpW?: number; bmpH?: number; baseViewportY?: number },
  ): HTMLCanvasElement | null;
  hasAnnotations(): boolean;
  commitText(): void;
  undo(): void;
  redo(): void;
  clearAll(): void;
};

export type AnnotatorProps = {
  /** 底图（马赛克取样、水印取色、烘焙合成都用它）；为 null 时马赛克降级为纯遮罩 */
  bitmap: CanvasImageSource | null;
  bmpW: number;
  bmpH: number;
  /** 画布 CSS 尺寸（截图=视口；贴图=图片显示区） */
  stage: { w: number; h: number };
  /** 结果区（截图=选区；贴图=整幅 = null 视作整幅） */
  area: Bounds | null;
  /** 底图在 stage 顶部的自然像素偏移（长截图：当前可视那一屏在长图中的位置） */
  baseViewportY?: number;
  accent: string;
  accentRgb: string;
  secondary: string;
  /** near=浮在结果区附近（截图）；inline=排在容器里（贴图） */
  dock?: "near" | "inline";
  /** 工具坞挂到宿主指定容器（贴图页在图片外单独一条坞） */
  dockPortal?: HTMLElement | null;
  /** 坞最前面的宿主按钮（贴图的「拖动窗口」把手） */
  leading?: ReactNode;
  /** 进入时的初始工具 */
  initialTool?: Tool;
  /** 进入时是否直接铺一层默认水印（右键菜单「水印」入口） */
  initialWatermark?: boolean;
  /** 工具切换回调（宿主据此决定空白处拖动是移动窗口还是画标注） */
  onToolChange?: (tool: Tool) => void;
  /** 宿主额外工具按钮，插在工具组之后 */
  tools?: ReactNode;
  /** 宿主额外动作按钮（OCR / 翻译 / 贴到桌面…），插在确认键之前 */
  actions?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  watermark?: { assets: WatermarkAsset[]; defaultId: string; defaultMode: "tile" | "single" };
  onConfirm: () => void;
  onCancel: () => void;
  onDockResize?: (size: { w: number; h: number }) => void;
  /** 选区/锚点墨色变化（宿主把它写到自己的 CSS 变量上，给选区框用） */
  onInk?: (ink: string) => void;
  /** 需要原始像素但宿主还没给（马赛克）时请求 */
  requestBitmap?: () => void;
  /** Esc 是否直接取消（贴图页关窗另有处理时传 false） */
  escToCancel?: boolean;
};

/* ───────────────────────── 样式面板小件 ───────────────────────── */

function StyleNum({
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
  const hardMax = max ?? (unit === "%" ? 100 : undefined);
  return (
    <div className="an-field is-slider">
      <span className="an-field-label">{label}</span>
      <AnnotRangeInput value={value} min={min} max={hardMax} suffix={unit} ariaLabel={label} onChange={onChange} />
    </div>
  );
}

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
  children?: ReactNode;
  fixed?: boolean;
}) {
  return (
    <div className={`an-style-card${checked ? " on" : ""}`}>
      <div className="an-style-card-head">
        <span>{label}</span>
        {fixed ? null : (
          <button
            type="button"
            className={`an-mini-switch${checked ? " on" : ""}`}
            aria-label={label}
            aria-pressed={checked}
            onClick={() => onChange(!checked)}
          >
            <i />
          </button>
        )}
      </div>
      {checked && <div className="an-style-card-grid">{children}</div>}
    </div>
  );
}

function MiniColorItem({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="an-field-ctrl">
      <span>{label}</span>
      <input type="color" value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} />
    </label>
  );
}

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
  const hardMax = max ?? (unit === "%" ? 100 : undefined);
  return (
    <div className="an-field-ctrl">
      <span className="an-field-label">{label}</span>
      <div className="an-field">
        <AnnotRangeInput value={value} onChange={onChange} min={min} max={hardMax} suffix={unit} ariaLabel={label} inputWidth={48} />
      </div>
    </div>
  );
}

/* ───────────────────────── 组件 ───────────────────────── */

const Annotator = forwardRef<AnnotatorHandle, AnnotatorProps>(function Annotator(props, ref) {
  const {
    bitmap,
    bmpW,
    bmpH,
    stage,
    area,
    baseViewportY = 0,
    accent,
    accentRgb,
    secondary,
    dock = "near",
    dockPortal,
    leading,
    initialTool,
    initialWatermark,
    onToolChange,
    tools,
    actions,
    confirmLabel,
    cancelLabel,
    watermark,
    onConfirm,
    onCancel,
    onDockResize,
    onInk,
    requestBitmap,
    escToCancel = true,
  } = props;
  const t = useI18nStore((s) => s.t);

  const areaRef = useRef<Bounds | null>(area);
  areaRef.current = area;
  const stageRef = useRef(stage);
  stageRef.current = stage;

  // 工具与样式
  const [tool, setTool] = useState<Tool>(initialTool ?? "select");
  const [color, setColor] = useState(DEFAULTS.color);
  const [stroke, setStroke] = useState(DEFAULTS.stroke);
  const [textSize, setTextSize] = useState(DEFAULTS.textSize);
  const [block, setBlock] = useState(DEFAULTS.cell);
  const [textStyle, setTextStyle] = useState<TextStyle>({ ...DEFAULT_TEXT_STYLE });
  const [fillStyle, setFillStyle] = useState<FillStyle>({ ...DEFAULT_FILL_STYLE });
  const [activeTpl, setActiveTpl] = useState("white-outline");
  const [styleOpen, setStyleOpen] = useState(false);

  // 标注
  const [shapes, setShapes] = useState<Shape[]>([]);
  const [draft, setDraft] = useState<Shape | null>(null);
  const [textEdit, setTextEdit] = useState<TextEdit | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  const [textPreview, setTextPreview] = useState<Bounds | null>(null);
  const [dragging, setDragging] = useState(false);
  const [cursor, setCursor] = useState("default");

  // 历史
  const [historyPos, setHistoryPos] = useState(0);
  const [historyLen, setHistoryLen] = useState(1);

  // 面板
  const [ctxOpen, setCtxOpen] = useState(false);
  const [ctxPos, setCtxPos] = useState<{ x: number; y: number } | null>(null);

  // 水印
  const [wmLayers, setWmLayers] = useState<WmLayer[]>([]);
  const [wmSelId, setWmSelId] = useState<string | null>(null);
  const [wmEnabled, setWmEnabled] = useState(false);
  const [wmMode, setWmMode] = useState<"tile" | "single">("tile");
  const [wmText, setWmText] = useState("InfoCard");
  const [wmSize, setWmSize] = useState<number>(WM_DEFAULTS.size);
  const [wmColor, setWmColor] = useState<string>(WM_DEFAULTS.color);
  const [wmAlpha, setWmAlpha] = useState<number>(WM_DEFAULTS.alpha);
  const [wmAngle, setWmAngle] = useState<number>(WM_DEFAULTS.angle);
  const [wmGapX, setWmGapX] = useState<number>(WM_DEFAULTS.gapX);
  const [wmGapY, setWmGapY] = useState<number>(WM_DEFAULTS.gapY);
  const [wmImage, setWmImage] = useState<string | undefined>(undefined);
  const [wmAssetId, setWmAssetId] = useState<string | undefined>(undefined);
  const [wmOffset, setWmOffset] = useState({ x: 0, y: 0 });
  const [wmTone] = useState<"auto" | "light" | "dark">("auto");

  // refs
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const ctxPanelRef = useRef<HTMLDivElement>(null);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);

  const shapesRef = useRef<Shape[]>(shapes);
  shapesRef.current = shapes;
  const selRef = useRef<number | null>(sel);
  selRef.current = sel;
  const textEditRef = useRef<TextEdit | null>(textEdit);
  textEditRef.current = textEdit;
  const draftRef = useRef<Shape | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const penPointsRef = useRef<[number, number][]>([]);
  const gestureRef = useRef<Gesture | null>(null);
  const editGestureRef = useRef<EditGesture | null>(null);
  const wmDragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const wmSelIdRef = useRef<string | null>(null);
  wmSelIdRef.current = wmSelId;
  const wmLayersRef = useRef<WmLayer[]>(wmLayers);
  wmLayersRef.current = wmLayers;
  const wmSeqRef = useRef(0);
  const wmConfiguredRef = useRef(false);
  const clipboardRef = useRef<Shape | null>(null);
  const textPreviewRef = useRef<Bounds | null>(null);

  const historyRef = useRef<Shape[][]>([[]]);
  const historyIndexRef = useRef(0);
  const pendingHistoryRef = useRef(0);
  const pendingTimerRef = useRef(0);

  const inkCacheRef = useRef<{ bmp: CanvasImageSource | null; ink: string }>({
    bmp: null,
    ink: "rgba(255, 255, 255, 0.95)",
  });
  const [ink, setInk] = useState("rgba(255, 255, 255, 0.95)");

  /** 指针 → stage 局部坐标 */
  const posOf = useCallback((clientX: number, clientY: number) => {
    const r = rootRef.current?.getBoundingClientRect();
    return { x: clientX - (r?.left ?? 0), y: clientY - (r?.top ?? 0) };
  }, []);

  const isUiTarget = (target: EventTarget | null) =>
    target instanceof Element && !!target.closest(".an-dock, .an-panel, .an-textarea");

  /* ───── 历史 ───── */
  const recordHistory = useCallback((next?: Shape[]) => {
    const list = next ?? shapesRef.current;
    let cut = historyRef.current.slice(0, historyIndexRef.current + 1);
    const last = cut[cut.length - 1];
    if (last && last.length === list.length && JSON.stringify(last) === JSON.stringify(list)) return;
    cut = [...cut, list.slice()];
    if (cut.length > 200) cut = cut.slice(cut.length - 200);
    historyRef.current = cut;
    historyIndexRef.current = cut.length - 1;
    setHistoryPos(historyIndexRef.current);
    setHistoryLen(cut.length);
  }, []);

  const flushPendingHistory = useCallback(() => {
    if (pendingTimerRef.current) {
      window.clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = 0;
    }
    if (!pendingHistoryRef.current) return;
    pendingHistoryRef.current = 0;
    recordHistory();
  }, [recordHistory]);

  const scheduleHistory = useCallback(() => {
    pendingHistoryRef.current = 1;
    if (pendingTimerRef.current) window.clearTimeout(pendingTimerRef.current);
    pendingTimerRef.current = window.setTimeout(() => {
      pendingTimerRef.current = 0;
      if (!pendingHistoryRef.current) return;
      pendingHistoryRef.current = 0;
      recordHistory();
    }, 400);
  }, [recordHistory]);

  /* ───── 形状操作 ───── */
  const selectShape = useCallback((index: number | null) => {
    setSel(index);
    selRef.current = index;
    if (index == null) {
      setCtxOpen(false);
      setStyleOpen(false);
    }
  }, []);

  const updateShape = useCallback((index: number, updater: (prev: Shape) => Shape) => {
    setShapes((prev) => {
      const next = prev.slice();
      const cur = next[index];
      if (!cur) return prev;
      next[index] = updater(cur);
      shapesRef.current = next;
      return next;
    });
  }, []);

  const appendShape = useCallback(
    (shape: Shape, record = true) => {
      flushPendingHistory();
      const next = [...shapesRef.current, shape];
      shapesRef.current = next;
      setShapes(next);
      if (record) recordHistory(next);
    },
    [flushPendingHistory, recordHistory],
  );

  const deleteShape = useCallback(
    (index: number) => {
      flushPendingHistory();
      const next = shapesRef.current.filter((_, i) => i !== index);
      shapesRef.current = next;
      setShapes(next);
      selectShape(null);
      recordHistory(next);
    },
    [flushPendingHistory, recordHistory, selectShape],
  );

  const addShape = useCallback(
    (shape: Shape) => {
      flushPendingHistory();
      const next = [...shapesRef.current, shape];
      shapesRef.current = next;
      setShapes(next);
      recordHistory(next);
    },
    [flushPendingHistory, recordHistory],
  );

  const undo = useCallback(() => {
    flushPendingHistory();
    if (textEditRef.current) return setTextEdit(null);
    if (historyIndexRef.current <= 0) return;
    historyIndexRef.current -= 1;
    const snap = historyRef.current[historyIndexRef.current].slice();
    shapesRef.current = snap;
    setShapes(snap);
    selectShape(null);
    setHistoryPos(historyIndexRef.current);
  }, [flushPendingHistory, selectShape]);

  const redo = useCallback(() => {
    flushPendingHistory();
    if (textEditRef.current) return setTextEdit(null);
    if (historyIndexRef.current >= historyRef.current.length - 1) return;
    historyIndexRef.current += 1;
    const snap = historyRef.current[historyIndexRef.current].slice();
    shapesRef.current = snap;
    setShapes(snap);
    selectShape(null);
    setHistoryPos(historyIndexRef.current);
  }, [flushPendingHistory, selectShape]);

  /* ───── 文字 ───── */
  const textMaxWidth = useCallback((x: number, pad: number) => {
    return Math.max(60, stageRef.current.w - x - pad - 20);
  }, []);

  const normalizeText = useCallback(
    (te: TextEdit): TextEdit => {
      if (te.w) return te;
      const pad = textPadOf(te.style);
      const maxW = textMaxWidth(te.x, pad);
      const natural = Math.max(1, ...te.value.split("\n").map((l) => measureTextWidth(l, te.size)));
      return natural <= maxW ? te : { ...te, w: Math.round(maxW) };
    },
    [textMaxWidth],
  );

  const textEditBox = useCallback((te: TextEdit): Bounds => {
    const lay = layoutText({ text: te.value, size: te.size, w: te.w });
    const pad = textPadOf(te.style);
    return {
      x: te.x - pad,
      y: te.y - pad,
      w: Math.max(24, (te.w ?? lay.width) + pad * 2),
      h: Math.max(8, lay.height + pad * 2),
    };
  }, []);

  const hitTextEditHandle = useCallback((box: Bounds, x: number, y: number): number | null => {
    const pts = textEditHandles(box, EDIT_RING_PAD);
    for (let i = 0; i < pts.length; i++) if (Math.abs(x - pts[i][0]) <= 8 && Math.abs(y - pts[i][1]) <= 8) return i;
    return null;
  }, []);

  const commitText = useCallback(() => {
    const raw = textEditRef.current;
    if (!raw) return;
    setTextEdit(null);
    const te = normalizeText(raw);
    const value = te.value.trim() ? te.value : "";
    if (te.shapeIndex != null) {
      if (!value) return deleteShape(te.shapeIndex);
      updateShape(te.shapeIndex, (prev) =>
        prev.kind === "text"
          ? {
              ...prev,
              text: value,
              color: te.color,
              size: te.size,
              x: te.x,
              y: te.y,
              ...(te.w ? { w: te.w } : {}),
              ...(te.style ? { style: te.style } : {}),
            }
          : prev,
      );
      recordHistory();
      return;
    }
    if (!value) return;
    const index = shapesRef.current.length;
    addShape({
      kind: "text",
      x: te.x,
      y: te.y,
      text: value,
      color: te.color,
      size: te.size,
      ...(te.w ? { w: te.w } : {}),
      style: te.style ?? { ...textStyle },
    });
    selectShape(index);
  }, [addShape, deleteShape, normalizeText, recordHistory, selectShape, textStyle, updateShape]);

  const openTextEditorForShape = useCallback(
    (index: number) => {
      const s = shapesRef.current[index];
      if (!s || s.kind !== "text") return;
      setTextEdit(
        normalizeText({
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
    [normalizeText],
  );

  /* ───── 工具切换 ───── */
  const selectTool = useCallback(
    (next: Tool) => {
      if (textEditRef.current) commitText();
      if (next !== "select") selectShape(null);
      setStyleOpen(false);
      setCtxOpen(false);
      setTool(next);
      onToolChange?.(next);
      if (next === "text") {
        setColor("#FFFFFF");
        setActiveTpl("white-outline");
        setTextStyle({ ...DEFAULT_TEXT_STYLE, outlineColor: "#000000", outlineWidth: 3, outlineAlpha: 1 });
      }
      if (next === "pen" || next === "rect" || next === "ellipse" || next === "arrow" || next === "mosaic") {
        setColor(DEFAULTS.color);
      }
      if (next === "mosaic" && !bitmap && requestBitmap) requestBitmap();
      if (next === "watermark" && wmLayersRef.current.length === 0) void enableWatermark();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bitmap, commitText, requestBitmap, selectShape],
  );

  /* ───── 水印 ───── */
  const addWmLayer = useCallback((init?: Partial<WmLayer>) => {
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
      tone: wmTone as WmLayer["tone"],
      ...init,
    });
    setWmLayers((prev) => [...prev, layer]);
    setWmSelId(id);
    setWmEnabled(true);
    wmConfiguredRef.current = true;
    return id;
  }, [wmAlpha, wmAngle, wmAssetId, wmColor, wmGapX, wmGapY, wmImage, wmMode, wmOffset, wmSize, wmText, wmTone]);

  const selectWmLayer = useCallback((id: string) => {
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
  }, []);

  const removeWmLayer = useCallback(
    (id: string) => {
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
    },
    [selectTool, selectWmLayer],
  );

  const enableWatermark = useCallback(
    async (assetOverride?: WatermarkAsset | null) => {
      setWmEnabled(true);
      wmConfiguredRef.current = true;
      const assets = watermark?.assets ?? [];
      const defaultId = watermark?.defaultId ?? "";
      const defaultMode = watermark?.defaultMode ?? "tile";
      const asset =
        assetOverride !== undefined
          ? assetOverride
          : defaultId
            ? assets.find((a) => a.id === defaultId) ?? null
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
      const mode: "tile" | "single" = defaultMode === "single" ? "single" : "tile";
      const alpha = mode === "single" ? 0.55 : WM_DEFAULTS.alpha;
      const angle = mode === "single" ? 0 : WM_DEFAULTS.angle;
      setWmMode(mode);
      setWmAlpha(alpha);
      setWmAngle(angle);
      setWmGapX(WM_DEFAULTS.gapX);
      setWmGapY(WM_DEFAULTS.gapY);
      setWmOffset({ x: 0, y: 0 });
      setWmColor(WM_DEFAULTS.color);
      const size = image ? WM_IMAGE_SIZE : WM_DEFAULTS.size;
      setWmSize(size);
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
    },
    [addWmLayer, watermark],
  );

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
  const effWmTone = selWm?.tone ?? wmTone;

  // 进入即铺水印（右键菜单「水印」入口）
  const mountedRef = useRef(false);
  useEffect(() => {
    if (mountedRef.current) return;
    mountedRef.current = true;
    if (initialWatermark) void enableWatermark();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyWm = useCallback(
    (patch: WmPanelPatch) => {
      setWmEnabled(true);
      if (patch.mode !== undefined) setWmMode(patch.mode);
      if (patch.text !== undefined) setWmText(patch.text);
      if (patch.size !== undefined) setWmSize(patch.size);
      if (patch.color !== undefined) setWmColor(patch.color);
      if (patch.alpha !== undefined) setWmAlpha(patch.alpha);
      if (patch.angle !== undefined) setWmAngle(patch.angle);
      if (patch.gapX !== undefined) setWmGapX(patch.gapX);
      if (patch.gapY !== undefined) setWmGapY(patch.gapY);
      if ("image" in patch) setWmImage(patch.image as string | undefined);
      if ("assetId" in patch) setWmAssetId(patch.assetId as string | undefined);
      const id = wmSelIdRef.current;
      if (id == null) return;
      setWmLayers((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
    },
    [],
  );

  const chooseWmAsset = useCallback(
    async (id: string) => {
      if (id === "custom") return applyWm({ image: undefined, assetId: undefined });
      const asset = (watermark?.assets ?? []).find((a) => a.id === id);
      if (!asset) return;
      if (asset.kind === "text") return applyWm({ text: asset.text ?? "", image: undefined, assetId: asset.id });
      if (!asset.data_url) return;
      try {
        await loadWatermarkImage(asset.data_url);
        applyWm({
          image: asset.data_url,
          assetId: asset.id,
          ...(wmSize <= WM_DEFAULTS.size ? { size: WM_IMAGE_SIZE } : {}),
        });
      } catch {
        /* 图片加载失败：保持原状态 */
      }
    },
    [applyWm, watermark, wmSize],
  );

  /* ───── 样式写回 ───── */
  const selectedShape = sel != null ? shapes[sel] ?? null : null;
  const shownTool: Tool | null = selectedShape ? selectedShape.kind : tool !== "select" ? tool : null;

  /* 属性面板渲染后按真实尺寸再夹一次：贴图窗/小屏下永远留在可见区内 */
  useLayoutEffect(() => {
    if (!ctxOpen || !ctxPos) return;
    const el = ctxPanelRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const m = 8;
    const maxX = Math.max(m, window.innerWidth - r.width - m);
    const maxY = Math.max(m, window.innerHeight - r.height - m);
    const nx = Math.round(Math.max(m, Math.min(ctxPos.x, maxX)));
    const ny = Math.round(Math.max(m, Math.min(ctxPos.y, maxY)));
    if (nx !== ctxPos.x || ny !== ctxPos.y) setCtxPos({ x: nx, y: ny });
  }, [ctxOpen, ctxPos, shownTool]);
  const effColor = selectedShape && "color" in selectedShape ? selectedShape.color : color;
  const effStroke = selectedShape && "width" in selectedShape ? selectedShape.width : stroke;
  const effTextSize = selectedShape?.kind === "text" ? selectedShape.size : textSize;
  const effBlock = selectedShape?.kind === "mosaic" ? selectedShape.block : block;
  const selText = selectedShape?.kind === "text" ? selectedShape : null;
  const selFill = selectedShape && (selectedShape.kind === "rect" || selectedShape.kind === "ellipse") ? selectedShape : null;
  const effTextStyle: TextStyle = selText ? { ...DEFAULT_TEXT_STYLE, ...selText.style } : textStyle;
  const effFillStyle: FillStyle = selFill ? { ...DEFAULT_FILL_STYLE, ...selFill.style } : fillStyle;
  const presetColors = useMemo(() => ANNOT_COLORS, []);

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
    if (te) setTextEdit(normalizeText({ ...te, size: n }));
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
        prev.kind === "text" ? { ...prev, style: { ...DEFAULT_TEXT_STYLE, ...prev.style, ...patch } } : prev,
      );
      scheduleHistory();
    }
    const te = textEditRef.current;
    if (te) setTextEdit({ ...te, style: { ...DEFAULT_TEXT_STYLE, ...te.style, ...patch } });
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
  const applyTextShadow = (patch: Partial<ShadowStyle>) =>
    applyTextStyle({ shadow: { ...(effTextStyle.shadow ?? DEFAULT_SHADOW), ...patch } });
  const applyFillShadow = (patch: Partial<ShadowStyle>) =>
    applyFillStyle({ shadow: { ...(effFillStyle.shadow ?? DEFAULT_SHADOW), ...patch } });
  const applyTextTemplate = (id: string, colorValue: string, style: Partial<TextStyle>) => {
    const next: TextStyle = { ...DEFAULT_TEXT_STYLE, ...style };
    setActiveTpl(id);
    setTextStyle(next);
    setColor(colorValue);
    const i = selRef.current;
    if (i != null) {
      updateShape(i, (prev) => (prev.kind === "text" ? { ...prev, color: colorValue, style: next } : prev));
      scheduleHistory();
    }
    const te = textEditRef.current;
    if (te) setTextEdit({ ...te, color: colorValue, style: next });
  };

  /* ───── 渲染 ───── */
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const { w: vw, h: vh } = stage;
    const rawDpr = window.devicePixelRatio || 1;
    const budgetDpr = Math.sqrt(PREVIEW_PIXEL_BUDGET / Math.max(1, vw * vh));
    const dpr = Math.max(0.05, Math.min(rawDpr, budgetDpr));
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
    ctx.save();
    try {
      ctx.scale(dpr, dpr);
      const nextInk = bitmap ? frameInk(inkCacheRef.current, bitmap) : inkCacheRef.current.ink;
      if (nextInk !== inkCacheRef.current.ink || ink !== nextInk) {
        setInk(nextInk);
        onInk?.(nextInk);
      }
      const editingIndex = textEdit?.shapeIndex ?? null;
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
      let skipMosaic: number | undefined;
      if (draft && draft.kind === "mosaic") skipMosaic = drawList.length - 1;
      else if (dragging && sel != null && shapes[sel]?.kind === "mosaic") skipMosaic = sel;
      drawShapes(
        ctx,
        drawList,
        bitmap,
        bmpW || 1,
        bmpH || 1,
        bmpW && vw > 0 ? bmpW / vw : 1,
        skipMosaic != null || skipText != null
          ? {
              ...(skipMosaic != null ? { skipMosaic } : {}),
              ...(skipText != null ? { skipText } : {}),
              ...(skipMosaic != null ? { mosaicHint: `rgba(${accentRgb}, 0.22)` } : {}),
            }
          : undefined,
      );
      if (textPreview) drawDraftBox(ctx, textPreview, ink);
      const liveSel = sel ?? gestureRef.current?.index ?? null;
      if (!textEdit && liveSel != null && shapes[liveSel] && shapes[liveSel].kind !== "mosaic") {
        drawSelection(ctx, shapes[liveSel], ink);
      }
      if (wmLayers.length > 0) {
        const areaCss = area ?? { x: 0, y: 0, w: vw, h: vh };
        for (const layer of wmLayers) {
          const tint = wmTintOf(layer, wmAutoLuminance(bitmap, layer, areaCss, bmpW, vw));
          const spec = wmSpecOf(layer);
          drawWatermark(ctx, tint ? { ...spec, tintColor: tint } : spec, areaCss);
        }
      }
    } finally {
      ctx.restore();
    }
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
  }, [shapes, draft, area, stage, sel, dragging, textEdit, textPreview, wmLayers, bitmap, bmpW, bmpH, ink, accentRgb, onInk]);

  /* ───── 烘焙 ───── */
  const bakeRect = useCallback((
    box: Bounds,
    ov?: { bitmap?: CanvasImageSource | null; bmpW?: number; bmpH?: number; baseViewportY?: number },
  ): HTMLCanvasElement | null => {
    const { w: vw } = stageRef.current;
    const srcBmp = ov && "bitmap" in ov ? ov.bitmap ?? null : bitmap;
    const natW = ov?.bmpW ?? bmpW;
    const natH = ov?.bmpH ?? bmpH;
    const vy = ov?.baseViewportY ?? baseViewportY;
    const k = natW && vw > 0 ? natW / vw : 1;
    const w = Math.max(1, Math.round(box.w * k));
    const h = Math.max(1, Math.round(box.h * k));
    const cv = document.createElement("canvas");
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext("2d");
    if (!ctx) return null;
    // 1) 底图：按结果区裁剪（长截图用 baseViewportY 定位当前可视那一屏）
    if (srcBmp) {
      ctx.drawImage(
        srcBmp,
        Math.round(box.x * k),
        Math.round(vy + box.y * k),
        w,
        h,
        0,
        0,
        w,
        h,
      );
    }
    // 2) 标注：切到 CSS 像素坐标系，按自然/逻辑比例放大
    ctx.save();
    try {
      ctx.scale(k, k);
      ctx.translate(-box.x, -box.y);
      const list = shapesRef.current;
      if (list.length) drawShapes(ctx, list, srcBmp, natW || 1, natH || 1, k);
      const areaCss = { x: box.x, y: box.y, w: box.w, h: box.h };
      for (const layer of wmLayersRef.current) {
        const tint = wmTintOf(layer, wmAutoLuminance(srcBmp, layer, areaCss, natW, vw));
        const spec = wmSpecOf(layer);
        drawWatermark(ctx, tint ? { ...spec, tintColor: tint } : spec, areaCss);
      }
    } finally {
      ctx.restore();
    }
    return cv;
  }, [baseViewportY, bitmap, bmpH, bmpW]);

  const bake = useCallback((): HTMLCanvasElement | null => {
    const { w: vw, h: vh } = stageRef.current;
    const box = areaRef.current ?? { x: 0, y: 0, w: vw, h: vh };
    return bakeRect(box);
  }, [bakeRect]);

  useImperativeHandle(
    ref,
    () => ({
      bake,
      bakeRect,
      hasAnnotations: () => shapesRef.current.length > 0 || wmLayersRef.current.length > 0,
      commitText,
      undo,
      redo,
      clearAll: () => {
        shapesRef.current = [];
        setShapes([]);
        setWmLayers([]);
        setWmSelId(null);
        setWmEnabled(false);
        selectShape(null);
        recordHistory([]);
      },
    }),
    [bake, commitText, recordHistory, redo, selectShape, undo],
  );

  /* ───── 工具坞落位（near 模式） ───── */
  const [dockPos, setDockPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (dock !== "near") {
      setDockPos(null);
      return;
    }
    const el = dockRef.current;
    if (!el || !area || area.w < 1 || area.h < 1) {
      setDockPos(null);
      return;
    }
    const m = 8;
    const gap = 8;
    const { w: vw, h: vh } = stage;
    const bw = el.offsetWidth;
    const bh = el.offsetHeight;
    let top = area.y + area.h + gap;
    if (top + bh > vh - m) top = area.y - bh - gap;
    top = Math.max(m, Math.min(top, vh - bh - m));
    const left = Math.max(m, Math.min(area.x + area.w - bw, vw - bw - m));
    setDockPos((prev) =>
      prev && Math.abs(prev.left - Math.round(left)) < 1 && Math.abs(prev.top - Math.round(top)) < 1
        ? prev
        : { left: Math.round(left), top: Math.round(top) },
    );
  }, [area, dock, stage]);

  useEffect(() => {
    const el = dockRef.current;
    if (!el || !onDockResize) return;
    const report = () => onDockResize({ w: el.offsetWidth, h: el.offsetHeight });
    report();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, [onDockResize]);

  /* ───── 面板落位 ───── */
  /* 右键面板就落在鼠标处（openCtxPanel 里给视口坐标），这里不能再按「选中形状」重算一次，
     否则面板一打开就被挪到形状旁边（用户批注：右键面板没跟随鼠标）。 */

  /* ───── Esc 分层 ───── */
  useEscLayers([
    {
      active: !!ctxOpen,
      run: () => {
        setCtxOpen(false);
        return true;
      },
    },
    {
      active: styleOpen,
      run: () => {
        setStyleOpen(false);
        return true;
      },
    },
    {
      active: !!textEdit,
      run: () => {
        setTextEdit(null);
        return true;
      },
    },
    {
      active: tool !== "select",
      run: () => {
        setTool("select");
        selectShape(null);
        return true;
      },
    },
    {
      active: escToCancel,
      run: () => {
        onCancel();
        return true;
      },
    },
  ]);

  /* ───── 键盘 ───── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (textEditRef.current) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (e.key === "Enter") {
        e.preventDefault();
        return onConfirm();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && selRef.current != null) {
        const s = shapesRef.current[selRef.current];
        if (s) {
          e.preventDefault();
          clipboardRef.current = cloneShape(s);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v" && clipboardRef.current) {
        e.preventDefault();
        appendShape(moveShape(cloneShape(clipboardRef.current), 12, 12));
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
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [appendShape, deleteShape, onConfirm, redo, undo]);

  /** 事件全部走 root 统一捕获；按下后指针可能移出画布，root 仍持续收到 move/up */
  const capturePointer = (pointerId: number) => {
    try {
      rootRef.current?.setPointerCapture(pointerId);
    } catch {
      /* ignore */
    }
  };
  const releasePointer = (pointerId: number) => {
    try {
      if (rootRef.current?.hasPointerCapture(pointerId)) rootRef.current.releasePointerCapture(pointerId);
    } catch {
      /* ignore */
    }
  };

  /* ───── 选中：按下 / 双击 / 移动 ───── */
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || isUiTarget(e.target)) return;
      const { x, y } = posOf(e.clientX, e.clientY);
      if (textEditRef.current) {
        const te = textEditRef.current;
        const box = textEditBox(te);
        const handle = hitTextEditHandle(box, x, y);
        if (handle != null) {
          e.preventDefault();
          e.stopPropagation();
          capturePointer(e.pointerId);
          editGestureRef.current = { mode: "resize", handle, orig: te, box, pad: textPadOf(te.style) };
          setDragging(true);
          setCursor(CURSOR_EDIT_HANDLE[handle] ?? "default");
          return;
        }
        // 编辑期点击虚线框留白边带（不含文本框内部选字区）：拖动整体移动文本框
        const padOuter = EDIT_RING_PAD + 5;
        const inOuter =
          x >= box.x - padOuter &&
          x <= box.x + box.w + padOuter &&
          y >= box.y - padOuter &&
          y <= box.y + box.h + padOuter;
        const inInner =
          x >= te.x &&
          x <= te.x + Math.max(24, te.w ?? box.w) &&
          y >= te.y &&
          y <= te.y + Math.max(8, box.h - textPadOf(te.style) * 2);
        if (inOuter && !inInner) {
          e.preventDefault();
          e.stopPropagation();
          capturePointer(e.pointerId);
          editGestureRef.current = { mode: "move", orig: te, sx: x, sy: y };
          setDragging(true);
          setCursor("move");
          return;
        }
        commitText();
      }
      const cur = selRef.current;
      if (cur != null) {
        const s = shapesRef.current[cur];
        if (s && hitHandle(s, x, y) != null) {
          const handle = hitHandle(s, x, y)!;
          e.preventDefault();
          e.stopPropagation();
          capturePointer(e.pointerId);
          gestureRef.current = { mode: "resize", index: cur, handle, orig: s };
          setDragging(true);
          setCursor(cursorForHandle(s, handle));
          return;
        }
      }
      const startMove = (i: number, s: Shape, copy: boolean) => {
        let index = i;
        let orig = s;
        if (copy) {
          orig = cloneShape(s);
          appendShape(orig, false);
          index = shapesRef.current.length - 1;
        } else if (selRef.current !== i) selectShape(i);
        capturePointer(e.pointerId);
        gestureRef.current = { mode: "move", index, orig, sx: x, sy: y, copied: copy };
        setDragging(true);
        setCursor("move");
      };
      const copyDrag = (e.ctrlKey || e.metaKey) && e.altKey;
      // 绘制工具激活时，框内空白归新建（例如在已有矩形内部再画一个圆）；
      // 只有贴在当前选中形状的「框线」上才抓起来拖动，锚点缩放则任何工具下都生效。
      // 按住 Ctrl 仍可强制抓任意形状，切到「选择」工具则整框都可拖。
      const curShape = cur != null ? shapesRef.current[cur] : undefined;
      const pickAny = tool === "select" || e.ctrlKey || e.metaKey;
      const canPick = pickAny || (curShape != null && hitShapeFrame(curShape, x, y));
      if (canPick) {
        if (cur != null) {
          const s = shapesRef.current[cur];
          if (s && (hitTestShape(s, x, y) || insideBounds(s, x, y))) {
            e.preventDefault();
            e.stopPropagation();
            startMove(cur, s, copyDrag);
            return;
          }
        }
        // 其他形状只在「选择」工具或按住修饰键时才可抓，绘制工具下不抢新建
        if (pickAny) {
          for (let i = shapesRef.current.length - 1; i >= 0; i--) {
            const s = shapesRef.current[i];
            if (!hitTestShape(s, x, y)) continue;
            e.preventDefault();
            e.stopPropagation();
            startMove(i, s, copyDrag);
            return;
          }
        }
        if (tool === "select" && selRef.current != null) selectShape(null);
      }
    };

    const onDbl = (e: MouseEvent) => {
      // 文字对象：任意工具下都优先进入编辑，不因当前工具是矩形/画笔而失效
      if (isUiTarget(e.target)) return;
      const { x, y } = posOf(e.clientX, e.clientY);
      const list = shapesRef.current;
      for (let i = list.length - 1; i >= 0; i--) {
        const s = list[i];
        if (s.kind !== "text" || !hitTestShape(s, x, y)) continue;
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
  }, [appendShape, commitText, hitTextEditHandle, openTextEditorForShape, posOf, selectShape, textEditBox, tool]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const g = gestureRef.current;
      if (g) {
        const { x, y } = posOf(e.clientX, e.clientY);
        let next: Shape;
        if (g.mode === "move") {
          let dx = x - g.sx;
          let dy = y - g.sy;
          if (e.shiftKey) {
            if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
            else dx = 0;
          }
          next = moveShape(g.orig, dx, dy);
        } else {
          next = resizeShape(g.orig, g.handle, x, y);
        }
        updateShape(g.index, () => next);
        return;
      }
      const eg = editGestureRef.current;
      if (eg) {
        const { x: nx, y: ny } = posOf(e.clientX, e.clientY);
        if (eg.mode === "move") {
          let dx = nx - eg.sx;
          let dy = ny - eg.sy;
          if (e.shiftKey) {
            if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
            else dx = 0;
          }
          setTextEdit({
            ...eg.orig,
            x: Math.round(eg.orig.x + dx),
            y: Math.round(eg.orig.y + dy),
          });
          return;
        }
        const next = resizeTextBox(
          {
            x: eg.orig.x,
            y: eg.orig.y,
            text: eg.orig.value,
            size: eg.orig.size,
            w: eg.orig.w,
            style: eg.orig.style,
          },
          eg.box,
          eg.handle,
          nx,
          ny,
          textMaxWidth(eg.orig.x, eg.pad),
        );
        setTextEdit({
          ...eg.orig,
          x: next.x,
          y: next.y,
          size: next.size,
          ...(next.w != null ? { w: next.w } : {}),
        });
        return;
      }
      if (isUiTarget(e.target)) {
        setCursor((prev) => (prev === "default" ? prev : "default"));
        return;
      }
      if (textEditRef.current) {
        const te = textEditRef.current;
        const { x, y } = posOf(e.clientX, e.clientY);
        const box = textEditBox(te);
        const h = hitTextEditHandle(box, x, y);
        if (h != null) {
          setCursor(CURSOR_EDIT_HANDLE[h] ?? "default");
          return;
        }
        const padOuter = EDIT_RING_PAD + 5;
        const inOuter =
          x >= box.x - padOuter &&
          x <= box.x + box.w + padOuter &&
          y >= box.y - padOuter &&
          y <= box.y + box.h + padOuter;
        const inInner =
          x >= te.x &&
          x <= te.x + Math.max(24, te.w ?? box.w) &&
          y >= te.y &&
          y <= te.y + Math.max(8, box.h - textPadOf(te.style) * 2);
        setCursor(inOuter && !inInner ? "move" : "default");
        return;
      }
      const { x, y } = posOf(e.clientX, e.clientY);
      let nextCursor = "default";
      const pickAny = tool === "select" || e.ctrlKey || e.metaKey;
      const cur = selRef.current;
      if (cur != null) {
        const s = shapesRef.current[cur];
        if (s) {
          const handle = hitHandle(s, x, y);
          if (handle != null) nextCursor = cursorForHandle(s, handle);
          // 绘制工具下只有框线给「可移动」光标，框内空白保持绘制光标，避免误以为能拖
          else if (pickAny ? hitTestShape(s, x, y) : hitShapeFrame(s, x, y)) nextCursor = "move";
        }
      }
      if (nextCursor === "default" && pickAny) {
        for (let i = shapesRef.current.length - 1; i >= 0; i--) {
          if (hitTestShape(shapesRef.current[i], x, y)) {
            nextCursor = "move";
            break;
          }
        }
      }
      setCursor((prev) => (prev === nextCursor ? prev : nextCursor));
    };

    const onUp = (e: PointerEvent) => {
      const hadGesture = gestureRef.current != null;
      const hadEdit = editGestureRef.current != null;
      gestureRef.current = null;
      editGestureRef.current = null;
      wmDragRef.current = null;
      releasePointer(e.pointerId);
      if (hadGesture) {
        flushPendingHistory();
        recordHistory();
      }
      if (hadGesture || hadEdit) setDragging(false);
    };

    // Capture phase: while a drawing tool is active, .an-draw's React
    // onPointerMove stops bubbling. Window capture keeps move/resize alive.
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    return () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
    };
  }, [flushPendingHistory, hitTextEditHandle, posOf, recordHistory, textEditBox, textMaxWidth, tool, updateShape]);

  /* ───── 绘制手势 ───── */
  const onPointerDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (tool === "select") return;
    if (tool === "watermark") {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const cur = wmLayersRef.current.find((l) => l.id === wmSelIdRef.current);
      wmDragRef.current = { x: e.clientX, y: e.clientY, ox: cur?.offsetX ?? 0, oy: cur?.offsetY ?? 0 };
      return;
    }
    e.preventDefault();
    if (selRef.current != null) selectShape(null);
    const { x, y } = posOf(e.clientX, e.clientY);
    if (tool === "text") {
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
    e.currentTarget.setPointerCapture(e.pointerId);
    startRef.current = { x, y };
    const base = { color, width: stroke };
    let next: Shape;
    if (tool === "pen") {
      next = { kind: "pen", points: [[x, y]], ...base };
      penPointsRef.current = [[x, y]];
    } else if (tool === "rect") next = { kind: "rect", x, y, w: 0, h: 0, ...base, style: { ...fillStyle } };
    else if (tool === "ellipse") next = { kind: "ellipse", x, y, w: 0, h: 0, ...base, style: { ...fillStyle } };
    else if (tool === "arrow") next = { kind: "arrow", x1: x, y1: y, x2: x, y2: y, ...base };
    else next = { kind: "mosaic", x, y, w: 0, h: 0, block };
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
      const { x, y } = posOf(e.clientX, e.clientY);
      const box = { x: Math.min(st.x, x), y: Math.min(st.y, y), w: Math.abs(x - st.x), h: Math.abs(y - st.y) };
      textPreviewRef.current = box;
      setTextPreview(box);
      return;
    }
    const s = draftRef.current;
    const st = startRef.current;
    if (!s || !st) return;
    const { x, y } = posOf(e.clientX, e.clientY);
    let next: Shape = s;
    if (s.kind === "pen") {
      const full = penPointsRef.current;
      const last = full[full.length - 1] ?? [st.x, st.y];
      if (Math.hypot(x - last[0], y - last[1]) < 1.5) return;
      full.push([x, y]);
      next = { ...s, points: e.shiftKey ? [full[0], [x, y]] : full.slice() };
    } else if (s.kind === "rect" || s.kind === "ellipse") {
      if (e.shiftKey) {
        const side = Math.max(Math.abs(x - st.x), Math.abs(y - st.y));
        next = { ...s, x: x < st.x ? st.x - side : st.x, y: y < st.y ? st.y - side : st.y, w: side, h: side };
      } else {
        next = { ...s, x: Math.min(st.x, x), y: Math.min(st.y, y), w: Math.abs(x - st.x), h: Math.abs(y - st.y) };
      }
    } else if (s.kind === "mosaic") {
      next = { ...s, x: Math.min(st.x, x), y: Math.min(st.y, y), w: Math.abs(x - st.x), h: Math.abs(y - st.y) };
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
      if (s.kind !== "pen") selectShape(index);
      else selectShape(null);
    }
  };

  const endText = () => {
    const st = startRef.current;
    const box = textPreviewRef.current;
    startRef.current = null;
    textPreviewRef.current = null;
    setTextPreview(null);
    if (!st) return;
    const moved = box ? Math.hypot(box.w, box.h) : 0;
    if (box && moved >= 6) {
      setTextEdit(
        normalizeText({
          x: box.x,
          y: box.y,
          w: Math.max(24, Math.round(box.w)),
          value: "",
          color,
          size: textSize,
          style: { ...textStyle },
        }),
      );
    } else {
      setTextEdit(
        normalizeText({ x: st.x, y: st.y, value: "", color, size: textSize, style: { ...textStyle } }),
      );
    }
  };

  /* ───── 右键面板 ───── */
  useEffect(() => {
    if (!ctxOpen) return;
    const onDown = (e: PointerEvent) => {
      const tg = e.target;
      if (tg instanceof Element && tg.closest(".an-panel, .an-dock, .select-field-menu, .modal-backdrop, .ds-popover")) return;
      setCtxOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [ctxOpen]);

  /* ───── 水印滚轮 ───── */
  useEffect(() => {
    if (tool !== "watermark" || !wmEnabled) return;
    const onWheel = (e: WheelEvent) => {
      if (isUiTarget(e.target)) return;
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0015);
      const id = wmSelIdRef.current;
      setWmLayers((prev) =>
        prev.map((l) => (l.id === id ? { ...l, size: Math.max(8, Math.min(400, Math.round(l.size * factor))) } : l)),
      );
    };
    window.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => window.removeEventListener("wheel", onWheel, true);
  }, [tool, wmEnabled]);

  /* ───── 文字输入框焦点 ───── */
  useEffect(() => {
    if (textEdit) textAreaRef.current?.focus({ preventScroll: true });
  }, [Boolean(textEdit), textEdit?.x, textEdit?.y, textEdit?.w]);

  useEffect(() => {
    const el = textAreaRef.current;
    if (!el) return;
    if (el.selectionStart === el.value.length && el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight;
  }, [textEdit?.value, textEdit?.size, textEdit?.w]);

  /* ───── 面板内容 ───── */
  const panelBody = (
    <>
      {shownTool === "text" && (
        <div className="an-tpl-row">
          {TEXT_TEMPLATES.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              className={`an-tpl-btn${activeTpl === tpl.id ? " active" : ""}`}
              onClick={() => applyTextTemplate(tpl.id, tpl.color, tpl.style)}
            >
              {t(tpl.labelKey)}
            </button>
          ))}
        </div>
      )}

      {shownTool === "watermark" && (
        <WatermarkPanel
          layers={wmLayers}
          selId={wmSelId}
          selWm={selWm}
          assets={watermark?.assets ?? []}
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
            tone: effWmTone as never,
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
            <div className="an-wm-nums">
              <StyleNum label={t("wmSize")} value={effWmSize} min={8} unit="px" onChange={(v) => applyWm({ size: v })} />
              <StyleNum
                label={t("wmAlpha")}
                value={Math.round(effWmAlpha * 100)}
                min={0}
                max={100}
                unit="%"
                onChange={(v) => applyWm({ alpha: v / 100 })}
              />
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
        <div className="an-body an-fields">
          {(shownTool === "pen" || shownTool === "rect" || shownTool === "ellipse" || shownTool === "arrow" || shownTool === "text") && (
            <div className="an-field">
              <span className="an-field-label">{t("shotColor")}</span>
              <div className="an-field-ctrl is-swatches">
                {presetColors.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`an-swatch${c.toUpperCase() === LIGHT_SWATCH ? " an-swatch-light" : ""}${effColor.toLowerCase() === c.toLowerCase() ? " active" : ""}`}
                    style={{ background: c }}
                    title={c}
                    aria-label={c}
                    onClick={() => applyColor(c)}
                  />
                ))}
                <input
                  className="an-color-input"
                  type="color"
                  value={effColor}
                  aria-label={t("shotColor")}
                  onChange={(e) => applyColor(e.target.value)}
                />
              </div>
            </div>
          )}

          {(shownTool === "pen" || shownTool === "rect" || shownTool === "ellipse" || shownTool === "arrow") && (
            <div className="an-field">
              <span className="an-field-label">{t("shotWidth")}</span>
              <div className="an-field-ctrl is-numrow">
                <AnnotRangeInput value={effStroke} min={1} onChange={applyStroke} suffix="px" ariaLabel={t("shotWidth")} />
                <span className="an-style-preview">
                  <span style={{ height: Math.min(effStroke, 12), background: effColor }} />
                </span>
              </div>
            </div>
          )}

          {shownTool === "text" && (
            <div className="an-field">
              <span className="an-field-label">{t("shotFontSize")}</span>
              <div className="an-field-ctrl is-numrow">
                <AnnotRangeInput value={effTextSize} min={8} onChange={applyTextSize} suffix="px" ariaLabel={t("shotFontSize")} />
                <span className="an-style-preview">
                  <span style={{ height: "auto", background: "transparent", color: effColor, fontSize: Math.max(10, Math.min(effTextSize, 26)) }}>
                    Aa
                  </span>
                </span>
              </div>
            </div>
          )}

          {shownTool === "mosaic" && (
            <>
              <div className="an-field">
                <span className="an-field-label">{t("shotCellSize")}</span>
                <div className="an-field-ctrl is-numrow">
                  <AnnotRangeInput value={effBlock} min={CELL_MIN} onChange={applyBlock} suffix="px" ariaLabel={t("shotCellSize")} />
                  <span className="an-style-preview">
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
              <div className="an-field">
                <span className="an-field-label">提示</span>
                <div className="an-field-ctrl">
                  <span className="an-hint-note">蜂窝为无源遮罩：不读取被遮内容，框外自动取色避开背景</span>
                </div>
              </div>
            </>
          )}

          {(shownTool === "text" || shownTool === "rect" || shownTool === "ellipse") && (
            <div className="an-field is-detail">
              <span className="an-field-label">详细样式</span>
              <div className="an-field-ctrl">
                <button
                  type="button"
                  className={`an-style-toggle${styleOpen ? " active" : ""}`}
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

      {styleOpen && shownTool && (shownTool === "text" || shownTool === "rect" || shownTool === "ellipse") && (
        <div className="an-style-section-wrap">
          {shownTool === "text" ? (
            <>
              <StyleGroupCard
                label={t("styleBackground")}
                checked={!!effTextStyle.bg}
                onChange={(on) => applyTextStyle({ bg: on ? effTextStyle.bg ?? "#ffffff" : undefined })}
              >
                <MiniColorItem label={t("shotColor")} value={effTextStyle.bg ?? "#ffffff"} onChange={(v) => applyTextStyle({ bg: v })} />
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
                onChange={(on) => applyTextStyle({ borderColor: on ? effTextStyle.borderColor ?? effColor : undefined })}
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
                onChange={(on) => applyTextStyle({ outlineColor: on ? effTextStyle.outlineColor ?? "#000000" : undefined })}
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
                onChange={(on) => applyTextStyle({ shadow: on ? effTextStyle.shadow ?? { ...DEFAULT_SHADOW } : undefined })}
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
                onChange={(on) => applyFillStyle({ fill: on ? effFillStyle.fill ?? effColor : undefined })}
              >
                <MiniColorItem label={t("shotColor")} value={effFillStyle.fill ?? "#ffffff"} onChange={(v) => applyFillStyle({ fill: v })} />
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
                onChange={(on) => applyFillStyle({ shadow: on ? effFillStyle.shadow ?? { ...DEFAULT_SHADOW } : undefined })}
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
    </>
  );

  const cssVars = {
    "--an-accent": accent,
    "--an-accent-rgb": accentRgb,
    "--an-secondary": secondary,
    "--sel-ink": ink,
  } as CSSProperties;

  const renderDock = () => (
    <div
      ref={dockRef}
      className={`an-scope an-dock-wrap${dock === "near" ? " is-near" : ""}`}
      style={
        dock === "near"
          ? { ...cssVars, left: dockPos?.left ?? 0, top: dockPos?.top ?? 0, visibility: dockPos ? "visible" : "hidden" }
          : cssVars
      }
    >
      <AnnotDock className="an-toolbar an-dock" onPointerDown={(e) => e.stopPropagation()}>
        {leading}
        {TOOLS.map((item) => (
          <AnnotToolButton
            key={item.id}
            icon={item.id}
            label={t(item.labelKey)}
            active={tool === item.id}
            className="an-icon-btn"
            onClick={() => selectTool(item.id)}
          />
        ))}
        {tools ? (
          <>
            <AnnotSep />
            {tools}
          </>
        ) : null}
        <AnnotSep />
        <AnnotToolButton
          icon="undo"
          label={t("shotUndo")}
          disabled={historyPos <= 0}
          className="an-icon-btn"
          onClick={undo}
        />
        <AnnotToolButton
          icon="redo"
          label={t("shotRedo")}
          disabled={historyPos >= historyLen - 1}
          className="an-icon-btn"
          onClick={redo}
        />
        <AnnotSep />
        {actions}
        <AnnotToolButton
          icon="check"
          label={confirmLabel ?? t("confirm")}
          className="an-icon-btn an-confirm"
          onClick={onConfirm}
        />
        <AnnotToolButton
          icon="x"
          label={cancelLabel ?? t("cancel")}
          className="an-icon-btn an-cancel"
          onClick={onCancel}
        />
      </AnnotDock>
    </div>
  );

  return (
    <div
      ref={rootRef}
      className={`an-scope an-stage${dock === "inline" ? " is-inline" : ""}`}
      style={
        {
          ...cssVars,
          ...(cursor !== "default" ? { cursor } : {}),
          width: stage.w,
          height: stage.h,
        } as CSSProperties
      }
      data-cursor={cursor !== "default" ? cursor : undefined}
      onPointerDown={(e) => {
        // 标注工具区域内的任何按下都不冒泡到宿主（截图/贴图）：
        // 否则选择工具下点空白会触发贴图窗拖拽，绘制工具下会误拖窗口。
        // 贴图窗的窗口拖动只保留工具坞里的专用拖动手柄。
        e.stopPropagation();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        // Never let an annotation right-click bubble to the pin host, which
        // would otherwise open the separate pin-menu window at the same time.
        e.stopPropagation();
        if (!area) return;
        if (textEditRef.current) commitText();
        const { x, y } = posOf(e.clientX, e.clientY);
        let hit: number | null = null;
        for (let i = shapesRef.current.length - 1; i >= 0; i--) {
          if (hitTestShape(shapesRef.current[i], x, y)) {
            hit = i;
            break;
          }
        }
        if (hit != null) selectShape(hit);
        else if (tool === "select") {
          setCtxOpen(false);
          return;
        }
        setStyleOpen(true);
        // 面板跟着鼠标走（视口坐标，panel 挂在 body 上）
        setCtxPos(placePanelNear(e.clientX, e.clientY, { w: PANEL_W, h: PANEL_H }, { w: window.innerWidth, h: window.innerHeight }));
        setCtxOpen(true);
      }}
    >
      <canvas ref={canvasRef} className="an-canvas" style={{ width: stage.w, height: stage.h }} />

      {tool !== "select" && (
        <div
          className={`an-draw${tool === "text" ? " text" : ""}`}
          style={cursor !== "default" ? { cursor } : undefined}
          onPointerDown={(e) => {
            e.stopPropagation();
            onPointerDown(e);
          }}
          onPointerMove={(e) => {
            e.stopPropagation();
            onPointerMove(e);
          }}
          onPointerUp={(e) => {
            e.stopPropagation();
            wmDragRef.current = null;
            if (tool === "text") endText();
            else endDraw(false);
          }}
          onPointerCancel={(e) => {
            e.stopPropagation();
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
          const st: TextStyle = { ...DEFAULT_TEXT_STYLE, ...textEdit.style };
          const top = textEdit.y;
          const pad = textPadOf(textEdit.style);
          const maxW = textMaxWidth(textEdit.x, pad);
          const natural = Math.max(40, ...textEdit.value.split("\n").map((l) => measureTextWidth(l, textEdit.size)));
          const width = textEdit.w ? Math.min(Math.max(24, textEdit.w), maxW) : Math.min(natural + 4, maxW);
          const maxH = Math.max(lh, stage.h - top - 16);
          const height = Math.min(Math.max(lh, lay.height), maxH);
          const overflowY = lay.height > maxH ? "auto" : "hidden";
          // 光标颜色跟随「文字背后的真实底色」（优先取文字背景框色，否则真实采样底图像素并修正偏移）；
          // 采样失败返回 null，不再误判为纯白而导致深色底出现深色光标。
          const caretContrast = (() => {
            const lumOfHex = (hexRaw: string): number | null => {
              const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hexRaw.trim());
              if (!m) return null;
              const hex = m[1].length === 3 ? m[1].split("").map((c) => c + c).join("") : m[1];
              const toLin = (v: number) => {
                const s = v / 255;
                return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
              };
              return (
                0.2126 * toLin(parseInt(hex.slice(0, 2), 16)) +
                0.7152 * toLin(parseInt(hex.slice(2, 4), 16)) +
                0.0722 * toLin(parseInt(hex.slice(4, 6), 16))
              );
            };
            let bgLum: number | null = null;
            if (st.bg && (st.bgAlpha ?? 1) >= 0.4) {
              bgLum = lumOfHex(st.bg);
            }
            if (bgLum == null && bitmap && stage.w > 0 && bmpW > 0 && bmpH > 0) {
              const k = bmpW / stage.w;
              const sx = Math.max(0, Math.min(bmpW - 2, (textEdit.x - pad) * k));
              const sy = Math.max(0, Math.min(bmpH - 2, (top - baseViewportY - pad) * k));
              const sw = Math.max(2, Math.min(bmpW - sx, (width + pad * 2) * k));
              const sh = Math.max(2, Math.min(bmpH - sy, (height + pad * 2) * k));
              bgLum = sampleRelLuminanceOrNull(bitmap, { x: sx, y: sy, w: sw, h: sh });
            }
            if (bgLum != null) return bgLum >= 0.3 ? "#111114" : "#ffffff";
            // 无有效采样像素时按文字色反色/主题兜底，避免恒为黑色
            const textLum = lumOfHex(textEdit.color);
            if (textLum != null) return textLum >= 0.5 ? "#ffffff" : "#111114";
            return document.documentElement.getAttribute("data-theme") === "dark" ? "#ffffff" : "#111114";
          })();
          const strokeCss =
            st.outlineColor && st.outlineWidth > 0
              ? {
                  WebkitTextStrokeWidth: `${st.outlineWidth}px`,
                  WebkitTextStrokeColor: rgbaOf(st.outlineColor, st.outlineAlpha),
                  paintOrder: "stroke fill" as const,
                }
              : {};
          const shadowCss =
            !st.bg && st.shadow
              ? {
                  textShadow: `${st.shadow.offsetX}px ${st.shadow.offsetY}px ${Math.max(0, st.shadow.blur)}px ${rgbaOf(st.shadow.color, st.shadow.alpha)}`,
                }
              : {};
          const guideBox = {
            left: textEdit.x - pad - EDIT_RING_PAD,
            top: textEdit.y - pad - EDIT_RING_PAD,
            width: Math.max(24, (textEdit.w ?? lay.width) + pad * 2) + EDIT_RING_PAD * 2,
            height: Math.max(8, lay.height + pad * 2) + EDIT_RING_PAD * 2,
          };
          return (
            <>
              <div className="an-text-guide" style={guideBox} />
              <textarea
                ref={textAreaRef}
                className="an-textarea"
                style={
                  {
                    fontFamily: "inherit",
                    fontWeight: 600,
                    fontSize: `${textEdit.size}px`,
                    lineHeight: `${lh}px`,
                    color: caretContrast,
                    WebkitTextFillColor: textEdit.color,
                    caretColor: caretContrast,
                    ...strokeCss,
                    ...shadowCss,
                    left: textEdit.x,
                    top,
                    width,
                    height,
                    overflowY,
                  } as CSSProperties
                }
                value={textEdit.value}
                autoFocus
                spellCheck={false}
                onChange={(e) => {
                  let next: TextEdit = { ...textEdit, value: e.target.value };
                  if (!next.w) {
                    const limit = textMaxWidth(next.x, pad);
                    const nat = Math.max(1, ...next.value.split("\n").map((l) => measureTextWidth(l, next.size)));
                    if (nat > limit) next = { ...next, w: Math.round(limit) };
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
                }}
                onBlur={() => commitText()}
                onPointerDown={(e) => e.stopPropagation()}
              />
            </>
          );
        })()}

      {ctxOpen &&
        shownTool &&
        createPortal(
          /* 面板挂到 body：层级永远在所有宿主界面（工具坞、截图工具条、贴图卡片）之上；
             坐标用视口坐标，所以右键就落在鼠标处。 */
          <div className="an-layer">
            <AnnotPanel
              panelRef={ctxPanelRef}
              className="an-panel"
              title={t(TOOLS.find((x) => x.id === shownTool)?.labelKey ?? "shotToolSelect")}
              pos={ctxPos ?? { x: 0, y: 0 }}
              hidden={!ctxPos}
              onMove={(next) => {
                const el = ctxPanelRef.current;
                const r = el?.getBoundingClientRect();
                const w = r?.width ?? PANEL_W;
                const h = r?.height ?? PANEL_H;
                setCtxPos({
                  x: Math.round(Math.max(8, Math.min(next.x, window.innerWidth - w - 8))),
                  y: Math.round(Math.max(8, Math.min(next.y, window.innerHeight - h - 8))),
                });
              }}
              onDelete={sel == null ? undefined : () => deleteShape(sel)}
              deleteLabel={t("delete")}
              onClose={() => {
                setCtxOpen(false);
                setCtxPos(null);
              }}
            >
              {panelBody}
            </AnnotPanel>
          </div>,
          document.body,
        )}

      {dockPortal ? createPortal(renderDock(), dockPortal) : renderDock()}
    </div>
  );
});

export default Annotator;
