import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { api, toLocalUrl } from "../../lib/api";
import { detRecCacheKey, isUsableDoc, readCache, vlmCacheKey, writeCache } from "../../lib/ocr-cache";
import AnnotIcon from "../../components/annotation/AnnotIcon";
import {
  AnnotDock,
  AnnotPanel,
  AnnotRange,
  AnnotSeg,
  AnnotSep,
  AnnotSwatches,
  AnnotToolButton,
  PANEL_W,
  placePanelNear,
} from "../../components/annotation/annot-ui";
import WatermarkPanel, { type WmPanelPatch } from "../../components/annotation/WatermarkPanel";
import { useI18nStore } from "../../store/i18n";
import type {
  OcrDoc,
  OcrPayload,
  PinBounds,
  PinInfo,
  SnapRect,
  SnapTargets,
  WatermarkAsset,
} from "../../types";
import {
  ANNOT_COLORS,
  ANNOT_STROKES,
  DEFAULT_TEXT_STYLE,
  TEXT_SIZE,
  WM_DEFAULTS,
  WM_IMAGE_SIZE,
  drawSelection,
  drawShapes,
  drawWatermark,
  hitHandle,
  hitTestShape,
  loadWatermarkImage,
  moveShape,
  resizeShape,
  wmLayerOf,
  wmTintOf,
  wmSpecOf,
  sampleRelLuminance,
  wmSampleRegionOf,
  type Bounds,
  type Shape,
  type Tool,
  type WmLayer,
} from "../shot/annot";
import { mixedFontCss } from "../../lib/shotFonts";
import { normalizeDefaultWatermarkId } from "../../lib/watermark-builtin";
import "../../styles/pin.css";

/** 整幅平均相对亮度缓存（铺满水印用）；按图片对象缓存，64×64 采样一次 */
const pinLumaCache = new WeakMap<HTMLImageElement, number>();

/**
 * 内置徽标「自动」用色的采样亮度：单个模式取水印落点那一块，铺满取整幅。
 * natW 是图片原始宽，cssW 是当前绘制宽（换算 CSS → 原图像素）。
 */
function pinWmLuminance(
  img: HTMLImageElement | null,
  layer: WmLayer,
  area: Bounds,
  natW: number,
  cssW: number,
): number {
  if (!img) return 0;
  const region = wmSampleRegionOf(layer, area);
  if (!region) {
    const hit = pinLumaCache.get(img);
    if (hit !== undefined) return hit;
    const v = sampleRelLuminance(img);
    pinLumaCache.set(img, v);
    return v;
  }
  const k = cssW > 0 ? natW / cssW : 1;
  return sampleRelLuminance(img, {
    x: region.x * k,
    y: region.y * k,
    w: region.w * k,
    h: region.h * k,
  });
}

/** 与后端 PIN_MIN_WIDTH_LOGICAL / PIN_PAD_LOGICAL 保持一致（逻辑像素） */
const MIN_WIDTH_LOGICAL = 64;const MAX_WIDTH_LOGICAL = 6000;
/** 鼠标靠近图片边框多少逻辑像素内开始命中等比缩放 */
const EDGE_HIT_LOGICAL = 6;
/** R5 软磁吸阈值（逻辑像素） */
const SNAP_LOGICAL = 12;

/** 标注工具集：Tool / 色板 / 笔宽档位统一来自 shot/annot（唯一一份定义） */
type DrawTool = "pen" | "rect" | "ellipse" | "arrow" | "mosaic" | "ocr";

/** 命中的边（可组合：靠角时同时命中两条边） */
type Edge = { left: boolean; right: boolean; top: boolean; bottom: boolean };

/** 边缘命中的光标反馈 */
function cursorForEdge(e: Edge): string {
  const h = e.left || e.right;
  const v = e.top || e.bottom;
  if (h && v) return (e.left && e.top) || (e.right && e.bottom) ? "nwse-resize" : "nesw-resize";
  if (h) return "ew-resize";
  if (v) return "ns-resize";
  return "grab";
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** 贴图缩放时把标注跟随图片等比缩放，保持标注与画面相对位置不变 */
function scaleShapeForZoom(s: Shape, k: number): Shape {
  if (Math.abs(k - 1) < 0.00001) return s;
  switch (s.kind) {
    case "pen":
      return {
        ...s,
        points: s.points.map(([x, y]) => [x * k, y * k] as [number, number]),
        width: s.width * k,
      };
    case "rect":
    case "ellipse":
      return { ...s, x: s.x * k, y: s.y * k, w: s.w * k, h: s.h * k, width: s.width * k };
    case "arrow":
      return {
        ...s,
        x1: s.x1 * k,
        y1: s.y1 * k,
        x2: s.x2 * k,
        y2: s.y2 * k,
        width: s.width * k,
      };
    case "text":
      return {
        ...s,
        x: s.x * k,
        y: s.y * k,
        size: s.size * k,
        ...(s.w != null ? { w: s.w * k } : {}),
      };
    case "mosaic":
      return {
        ...s,
        x: s.x * k,
        y: s.y * k,
        w: s.w * k,
        h: s.h * k,
        block: s.block * k,
      };
  }
}

interface Gesture {
  kind: "drag" | "resize";
  /** resize 手势命中的边（决定锚点方向） */
  edge?: Edge;
  pointerId: number;
  startScreenX: number;
  startScreenY: number;
  start: PinBounds;
  /** 拖动窗口时读取的磁吸目标（物理像素） */
  snap: SnapTargets | null;
  moved: boolean;
}

interface MoveGesture {
  pointerId: number;
  startX: number;
  startY: number;
  index: number;
  orig: Shape;
  moved: boolean;
}

interface DrawGesture {
  pointerId: number;
  startX: number;
  startY: number;
  tool: DrawTool;
  shape?: Shape;
}

interface OcrGesture {
  pointerId: number;
  startX: number;
  startY: number;
}

interface WmGesture {
  pointerId: number;
  startX: number;
  startY: number;
  ox: number;
  oy: number;
}

/** 工具按钮图标（内联 SVG，避免为小窗口再拉一套图标依赖） */
/** 最近吸附线：返回使窗口图像边缘对齐所需的位移（物理像素）。
 *  `pad` 是同款贴图窗口四周的透明留白（阴影/描边）：别的贴图给的是**窗口**矩形，
 *  不扣掉这层留白就会两两各留 3px，看起来就是「中间有缝、也对不齐」。 */
function snapDelta(
  rect: { x: number; y: number; w: number; h: number },
  targets: SnapTargets,
  threshold: number,
  pad = 0,
): { dx: number; dy: number } {
  const srcX = [rect.x, rect.x + rect.w / 2, rect.x + rect.w];
  const srcY = [rect.y, rect.y + rect.h / 2, rect.y + rect.h];
  const tgtX: number[] = [
    targets.work_area.x,
    targets.work_area.x + targets.work_area.w / 2,
    targets.work_area.x + targets.work_area.w,
  ];
  const tgtY: number[] = [
    targets.work_area.y,
    targets.work_area.y + targets.work_area.h / 2,
    targets.work_area.y + targets.work_area.h,
  ];
  const pushRect = (r: SnapRect, inset = 0) => {
    const x = r.x + inset;
    const y = r.y + inset;
    const w = Math.max(1, r.w - inset * 2);
    const h = Math.max(1, r.h - inset * 2);
    tgtX.push(x, x + w / 2, x + w);
    tgtY.push(y, y + h / 2, y + h);
  };
  // 其他贴图：窗口矩形扣掉留白 → 与自己的图像边缘同一基准
  for (const r of targets.pins) pushRect(r, pad);
  // 其他窗口/工作区：可见边缘就是图像该贴的线，不再内缩
  for (const r of targets.windows) pushRect(r);
  let dx = 0;
  let dy = 0;
  let bestX = threshold;
  for (const s of srcX) {
    for (const t of tgtX) {
      const d = t - s;
      if (Math.abs(d) <= bestX) {
        bestX = Math.abs(d);
        dx = d;
      }
    }
  }
  let bestY = threshold;
  for (const s of srcY) {
    for (const t of tgtY) {
      const d = t - s;
      if (Math.abs(d) <= bestY) {
        bestY = Math.abs(d);
        dy = d;
      }
    }
  }
  return { dx, dy };
}

/**
 * 贴图浮窗页面（窗口 label = "pin-<n>"）。
 *
 * 交互（拖动 / 边框边缘等比缩放 / 滚轮缩放 / 右键菜单 / 标注 / 磁吸）全部通过后端
 * 自定义命令完成，因此不需要任何 core:window 能力，也不做 SetWindowRgn 硬裁切。
 */
export default function PinPage() {
  // 界面只保留中文
  const L = useCallback((zh: string, _en?: string) => zh, []);
  const label = useMemo(() => {
    try {
      return getCurrentWindow().label;
    } catch {
      return "";
    }
  }, []);
  const [info, setInfo] = useState<PinInfo | null>(null);
  const [opacity, setOpacity] = useState(1);
  const [status, setStatus] = useState("");
  const [loadError, setLoadError] = useState(false);
  /** 根容器光标：悬停边框 / 缩放拖动时按对应方向反馈，空串回退 CSS 的 grab */
  const [cursor, setCursor] = useState("");
  /** tauri.conf.json 静态窗口 label="pin"（首个贴图复用）；pin-pool-* 是预热池；其余为运行时 pin-<n> */
  const isStatic = label === "pin";
  /** 预热池窗口：空闲时保持隐藏并监听 pin-attached，被复用后加载新图再显示 */
  const isPool = label.startsWith("pin-pool-");

  /* ---------------- 标注模式状态 ---------------- */
  const [annotating, setAnnotating] = useState(false);
  /** 进入标注时的底图（当前视图，通常是已标注图；保证再次标注不会丢上一次的成果） */
  const [annotationBase, setAnnotationBase] = useState<string | null>(null);
  const [tool, setTool] = useState<Tool>("select");
  const [color, setColor] = useState(ANNOT_COLORS[0]);
  const [stroke, setStroke] = useState(3);
  const [shapes, setShapes] = useState<Shape[]>([]);
  const [draft, setDraft] = useState<Shape | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  /** 右键属性面板：跟随鼠标出现，可拖动（与截图标注同一套 AnnotPanel） */
  const [ctxPos, setCtxPos] = useState<{ x: number; y: number } | null>(null);
  const [ocrRect, setOcrRect] = useState<Bounds | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);
  /** 大模型 OCR：贴图创建后自动识别，结果缓存供右键查看；进度条贴边显示 */
  const [vlmDoc, setVlmDoc] = useState<OcrPayload | null>(null);
  const [vlmBusy, setVlmBusy] = useState(false);
  const [vlmProgress, setVlmProgress] = useState<{ stage: string; progress: number } | null>(null);
  const vlmDocRef = useRef<OcrPayload | null>(null);
  const vlmPathRef = useRef<string>("");
  /** 图上可选文本层已随轻量检测引擎一并下线（大模型不返回坐标），这里只保留文字输入草稿。 */
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; value: string } | null>(null);
  /** Esc 取消文字输入时置位，避免随后 blur 又把它提交 */
  const textCancelRef = useRef(false);
  const textDraftRef = useRef<{ x: number; y: number; value: string } | null>(null);
  const [histIdx, setHistIdx] = useState(0);
  const [histLen, setHistLen] = useState(1);
  const [imgReady, setImgReady] = useState(false);
  const [canvasSize, setCanvasSize] = useState({ w: 0, h: 0 });
  /** 标注态图片区 CSS 宽度：工具坞扩宽窗口时图片保持该宽度，不随窗口拉伸 */
  const [annotImageCssW, setAnnotImageCssW] = useState(0);
  /** 水印参数（与截图一致的多层模型，参数随工具面板实时生效） */
  // 默认无水印：右键“标注”只进入标注工具，点“水印”才按设置默认资源铺第一层。
  const [wmMode, setWmMode] = useState<"tile" | "single">(WM_DEFAULTS.mode);
  const [wmText, setWmText] = useState(WM_DEFAULTS.text);
  const [wmSize, setWmSize] = useState(WM_DEFAULTS.size);
  const [wmColor, setWmColor] = useState(WM_DEFAULTS.color);
  const [wmAlpha, setWmAlpha] = useState(WM_DEFAULTS.alpha);
  const [wmAngle, setWmAngle] = useState(WM_DEFAULTS.angle);
  const [wmGapX, setWmGapX] = useState(WM_DEFAULTS.gapX);
  const [wmGapY, setWmGapY] = useState(WM_DEFAULTS.gapY);
  const [wmOffset, setWmOffset] = useState({ x: WM_DEFAULTS.offsetX, y: WM_DEFAULTS.offsetY });
  /** 设置窗口维护的水印资源库（与截图共用同一套资源） */
  const [wmAssets, setWmAssets] = useState<WatermarkAsset[]>([]);
  const [wmAssetId, setWmAssetId] = useState<string | undefined>(undefined);
  const [wmImage, setWmImage] = useState<string | undefined>(undefined);
  /** 已添加的水印图层（可多层叠加，与截图一致） */
  const [wmLayers, setWmLayers] = useState<WmLayer[]>([]);
  /** 当前面板正在编辑的图层 id（null = 还没有图层） */
  const [wmSelId, setWmSelId] = useState<string | null>(null);
  const wmSeqRef = useRef(0);
  const wmLayersRef = useRef<WmLayer[]>([]);
  wmLayersRef.current = wmLayers;
  const wmSelIdRef = useRef<string | null>(null);
  wmSelIdRef.current = wmSelId;
  /** 设置里选择的默认水印资源 / 模式（截图与贴图共用） */
  const [defaultWmId, setDefaultWmId] = useState("");
  const [defaultWmMode, setDefaultWmMode] = useState<"tile" | "single">("tile");
  /** 水印参数是否已初始化（关闭后再开会话内保留用户上一次设置） */
  const wmConfiguredRef = useRef(false);
  /** 供右键菜单 effect 引用（effect 定义在 enableWatermark 之前，避免依赖重排） */
  const enableWatermarkRef = useRef<() => void>(() => {});

  const rootRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  /** 标注工具坞：位于图片区域之外，高度变化时同步扩展/收缩窗口，图片显示尺寸保持不变 */
  const dockRef = useRef<HTMLDivElement>(null);
  /** 上一次工具坞高度（物理像素），用于计算窗口高度增量 */
  const dockHeightRef = useRef(0);
  /** 标注态为容纳工具坞而增加的窗口宽度（物理像素），退出标注时收回 */
  const dockWidthRef = useRef(0);
  /** 标注态图片区宽度（物理像素），随滚轮/边缘缩放更新 */
  const imageWidthRef = useRef(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const baseImgRef = useRef<HTMLImageElement>(null);
  /** 马赛克底图：与截图一样用 fetch+createImageBitmap 得到同源位图，
   *  直接用 asset.localhost 的 <img> 采样会污染 canvas，导致保存标注 toDataURL 抛 SecurityError */
  const mosaicBitmapRef = useRef<ImageBitmap | null>(null);
  const [bitmapTick, setBitmapTick] = useState(0);
  const boundsRef = useRef<PinBounds | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  /** 贴图吸附开关（设置 → 快捷键 → 贴图）；缺省视为开启 */
  const snapEnabledRef = useRef(true);
  /** 中键拖动手势的 pointerId（仅标注态启用），用于原生捕获阶段事件分流 */
  const middlePointerRef = useRef<number | null>(null);
  const moveRef = useRef<MoveGesture | null>(null);
  const drawRef = useRef<DrawGesture | null>(null);
  const ocrRef = useRef<OcrGesture | null>(null);
  const wmRef = useRef<WmGesture | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingRef = useRef<PinBounds | null>(null);
  const readyRef = useRef(false);
  const statusTimerRef = useRef<number | null>(null);
  const shapesRef = useRef<Shape[]>([]);
  const historyRef = useRef<Shape[][]>([[]]);
  const histIdxRef = useRef(0);
  /** 进入标注前用户看到的图（切视图时用于兜底恢复） */
  const annotatingRef = useRef(false);
  annotatingRef.current = annotating;
  const ctxPosRef = useRef<{ x: number; y: number } | null>(null);
  ctxPosRef.current = ctxPos;
  const dpr = () => window.devicePixelRatio || 1;

  const showStatus = useCallback((msg: string) => {
    setStatus(msg);
    if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = window.setTimeout(() => setStatus(""), 1800);
  }, []);

  const shownSrc = annotating && annotationBase ? annotationBase : info?.path ?? "";

  /** 供事件回调（菜单动作）读取最新 showStatus，避免把回调塞进依赖数组。 */
  const showStatusRef = useRef(showStatus);
  showStatusRef.current = showStatus;

  const flushBounds = useCallback(() => {
    rafRef.current = null;
    const b = pendingRef.current;
    pendingRef.current = null;
    if (!b) return;
    void api.setPinBounds(label, b).catch(() => {});
  }, [label]);

  const scheduleBounds = useCallback(
    (b: PinBounds, opts?: { scaleImage?: boolean }) => {
      const scale = dpr();
      const pad = (info?.pad ?? 3) * scale;
      const extra = dockWidthRef.current;
      // 标注态真正缩放图片时，标注内容/文字/水印相位同步等比缩放；
      // 工具坞仅为容纳工具条而扩宽窗口时图片尺寸不变，不能缩放标注。
      const prev = boundsRef.current;
      const imageChanged =
        opts?.scaleImage !== false && annotatingRef.current && dockHeightRef.current > 0;
      if (prev && imageChanged) {
        const prevW = Math.max(1, prev.width - pad * 2 - extra);
        const nextW = Math.max(1, b.width - pad * 2 - extra);
        const k = nextW / prevW;
        if (Math.abs(k - 1) > 0.0005) {
          const scaled = shapesRef.current.map((s) => scaleShapeForZoom(s, k));
          shapesRef.current = scaled;
          setShapes(scaled);
          historyRef.current = historyRef.current.map((h) => h.map((s) => scaleShapeForZoom(s, k)));
          setDraft((d) => (d ? scaleShapeForZoom(d, k) : d));
          setOcrRect((r) => (r ? { ...r, x: r.x * k, y: r.y * k, w: r.w * k, h: r.h * k } : r));
          // 水印各图层的相位同步等比缩放，避免窗口变大后水印错位
          setWmLayers((ls) =>
            ls.map((l) => ({ ...l, offsetX: l.offsetX * k, offsetY: l.offsetY * k })),
          );
          setWmOffset((o) => ({ x: o.x * k, y: o.y * k }));
        }
      }
      if (annotatingRef.current && opts?.scaleImage !== false) {
        const w = Math.max(1, b.width - pad * 2 - extra);
        if (Math.abs(w - imageWidthRef.current) > 0.5) {
          imageWidthRef.current = w;
          setAnnotImageCssW(w / scale);
        }
      }
      boundsRef.current = b;
      pendingRef.current = b;
      if (rafRef.current == null) rafRef.current = requestAnimationFrame(flushBounds);
    },
    [flushBounds, info?.pad],
  );

  /** 退出标注：收回为工具坞增加的窗口高/宽，图片保持用户当前缩放尺寸 */
  const shrinkDock = useCallback(() => {
    const h = dockHeightRef.current;
    const w = dockWidthRef.current;
    dockHeightRef.current = 0;
    dockWidthRef.current = 0;
    const b = boundsRef.current;
    if (!b || (!h && !w)) return;
    scheduleBounds(
      {
        ...b,
        x: b.x + w / 2,
        width: Math.max(1, b.width - w),
        height: Math.max(1, b.height - h),
      },
      { scaleImage: false },
    );
  }, [scheduleBounds]);

  const notifyReady = useCallback(() => {
    if (readyRef.current) return;
    readyRef.current = true;
    void api.pinReady(label).catch(() => {});
    void api
      .getPinBounds(label)
      .then((b) => {
        boundsRef.current = b;
      })
      .catch(() => {});
  }, [label]);

  /* ---------------- 标注历史 ---------------- */
  const setShapesBoth = useCallback((next: Shape[]) => {
    shapesRef.current = next;
    setShapes(next);
  }, []);

  const pushHistory = useCallback((next: Shape[]) => {
    const hist = historyRef.current.slice(0, histIdxRef.current + 1);
    hist.push(next);
    // 最多保留 60 步，避免长时间标注吃内存
    if (hist.length > 61) hist.shift();
    historyRef.current = hist;
    histIdxRef.current = hist.length - 1;
    setHistIdx(histIdxRef.current);
    setHistLen(hist.length);
    setShapesBoth(next);
  }, [setShapesBoth]);

  const commitShapes = useCallback(
    (next: Shape[]) => {
      pushHistory(next);
      setSel(null);
    },
    [pushHistory],
  );

  const undo = useCallback(() => {
    if (histIdxRef.current <= 0) return;
    histIdxRef.current -= 1;
    setHistIdx(histIdxRef.current);
    setShapesBoth(historyRef.current[histIdxRef.current]);
    setSel(null);
  }, [setShapesBoth]);

  const redo = useCallback(() => {
    if (histIdxRef.current >= historyRef.current.length - 1) return;
    histIdxRef.current += 1;
    setHistIdx(histIdxRef.current);
    setShapesBoth(historyRef.current[histIdxRef.current]);
    setSel(null);
  }, [setShapesBoth]);

  /** 重置标注编辑态（进入/退出/放弃都走这里） */
  const resetAnnotationState = useCallback(() => {
    setShapesBoth([]);
    historyRef.current = [[]];
    histIdxRef.current = 0;
    setHistIdx(0);
    setHistLen(1);
    setDraft(null);
    setSel(null);
    setOcrRect(null);
    textDraftRef.current = null;
    setTextDraft(null);
    setWmOffset({ x: 0, y: 0 });
    // 水印层随标注会话重置：进入标注从干净状态开始，保存烘焙后也不残留
    setWmLayers([]);
    setWmSelId(null);
    wmSeqRef.current = 0;
    wmConfiguredRef.current = false;
    shapesRef.current = [];
    moveRef.current = null;
    drawRef.current = null;
    ocrRef.current = null;
    wmRef.current = null;
  }, [setShapesBoth]);

  const enterAnnotation = useCallback(
    (initialTool: Tool = "select") => {
      if (!info) return;
      resetAnnotationState();
      const el = baseImgRef.current;
      setImgReady(!!(el && el.complete && el.naturalWidth > 0));
      setAnnotationBase(info.path);
      setTool(initialTool);
      const scale = dpr();
      const pad = (info.pad ?? 3) * scale;
      const b = boundsRef.current;
      const w = b ? Math.max(1, b.width - pad * 2) : el?.getBoundingClientRect().width ?? 0;
      imageWidthRef.current = w;
      setAnnotImageCssW(w / scale);
      dockWidthRef.current = 0;
      setAnnotating(true);
    },
    [info, resetAnnotationState],
  );

  const cancelAnnotation = useCallback(() => {
    annotatingRef.current = false;
    setAnnotating(false);
    setAnnotationBase(null);
    resetAnnotationState();
    setTool("select");
    shrinkDock();
  }, [resetAnnotationState, shrinkDock]);

  /** 大模型 OCR：静默识别当前贴图，结果缓存；同一张图不重复识别。返回缓存或新结果。 */
  const runVlm = useCallback(
    async (openWindow: boolean): Promise<OcrPayload | null> => {
      const path = info?.path ?? "";
      if (!path) return null;
      const sourceRef = { kind: "path" as const, value: path };
      const cacheKey = await vlmCacheKey(sourceRef, "faithful");
      // 第一层：内存缓存（同一张图已识别过）：直接复用结果，绝不重复识别。
      if (vlmDocRef.current && vlmPathRef.current === path) {
        const cached = vlmDocRef.current;
        const payload = { ...cached, sourceRef, cacheKey, mode: "faithful" as const };
        if (openWindow && cached.doc.text) await api.ocrOpenResult(payload);
        return payload;
      }
      // 第二层：落盘缓存（重启后内存为空也要命中）
      const diskCached = await readCache(cacheKey);
      if (diskCached && isUsableDoc(diskCached)) {
        const payload = { ...diskCached, sourceRef, cacheKey, mode: "faithful" as const };
        vlmDocRef.current = payload;
        vlmPathRef.current = path;
        setVlmDoc(payload);
        if (openWindow) await api.ocrOpenResult(payload);
        return payload;
      }
      if (vlmBusy) return vlmDocRef.current;
      setVlmBusy(true);
      setVlmProgress({ stage: "准备识别", progress: 2 });
      try {
        const requestId = crypto.randomUUID();
        // openWindow 时投空占位（带 requestId）供编辑器显示进度
        if (openWindow) {
          await api.ocrOpenResult({
            doc: { text: "", lang: "vlm", lines: [] },
            sourceRef,
            cacheKey,
            mode: "faithful",
            pending: true,
            requestId,
          });
        }
        const doc = await api.ocrVlmRecognize(path, "faithful", requestId);
        const payload: OcrPayload = { doc, sourceRef, cacheKey, mode: "faithful", requestId };
        vlmDocRef.current = payload;
        vlmPathRef.current = path;
        setVlmDoc(payload);
        if (openWindow && doc.text) await api.ocrOpenResult(payload);
        // 仅成功且非空才写缓存（取消 / 报错不污染）
        if (doc.text) await writeCache(cacheKey, payload, "vlm");
        return payload;
      } catch (e) {
        if (openWindow) showStatus(`OCR 识别失败：${String(e)}`);
        return vlmDocRef.current;
      } finally {
        setVlmBusy(false);
        setVlmProgress(null);
      }
    },
    [info, vlmBusy, showStatus],
  );

  const runVlmRef = useRef(runVlm);
  runVlmRef.current = runVlm;
  /** 贴图吸附开关：从设置读一次（缺省开启）。拖动开始时按此判断是否取磁吸目标。 */
  useEffect(() => {
    void api
      .getSettings()
      .then((s) => {
        snapEnabledRef.current = s.pin_snap_enabled !== false;
      })
      .catch(() => {});
  }, []);

  /** 大模型识别进度：贴边显示阶段与百分比。 */
  useEffect(() => {
    let un = () => {};
    void listen<{ phase: string; stage: string; progress: number }>("vlm-progress", (e) => {
      const p = e.payload;
      if (p.phase === "done" || p.phase === "fail") setVlmProgress(null);
      else setVlmProgress({ stage: p.stage, progress: p.progress });
    }).then((f) => (un = f));
    return () => un();
  }, []);

  /** 其他窗口覆盖 OCR 缓存后：清本窗口内存缓存，等下次手动识别。 */
  useEffect(() => {
    let un = () => {};
    void listen<{ cacheKey?: string | null }>("ocr-cache-updated", () => {
      vlmDocRef.current = null;
      vlmPathRef.current = "";
      setVlmDoc(null);
    }).then((f) => (un = f));
    return () => un();
  }, []);

  // 独立右键菜单的动作回投：进来先关菜单窗（菜单自己也会关，这里做幂等兜底）。
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    void listen<{ action: string; tool?: Tool; value?: number }>(
      "pin-menu-action",
      (e) => {
        if (!alive) return;
        const a = e.payload;
        // 透明度滑块需连续调节，菜单保持打开；其余动作点完即关。
        if (a.action !== "opacity") void api.closePinMenu();
        if (a.action === "annotate") {
          // “标注”只进入标注工具；只有“水印”才按设置默认资源铺第一层。
          // enterAnnotation 会重置水印层，所以这里直接铺第一层（无需判断图层数）。
          enterAnnotation(a.tool === "watermark" ? "watermark" : "select");
          if (a.tool === "watermark") enableWatermarkRef.current();
        } else if (a.action === "opacity" && typeof a.value === "number") {
          setOpacity(Math.min(1, Math.max(0, a.value)));
        } else if (a.action === "ocr-open") {
          // 右键 OCR：打开结果窗口。若已有缓存直接显示，否则现场识别（带进度）。
          void runVlmRef.current(true);
        } else if (a.action === "translate") {
          // 右键翻译：优先吃已有 OCR 缓存，不重复识别；只出译文，不改贴图。
          void (async () => {
            try {
              const payload = await runVlmRef.current(false);
              const text = payload?.doc?.text ?? "";
              if (!text.trim()) {
                showStatusRef.current?.("未识别到文字，无法翻译");
                return;
              }
              await api.editorTranslateText(text);
            } catch (e) {
              showStatusRef.current?.(`翻译失败：${String(e)}`);
            }
          })();
        }
      },
    ).then((f) => {
      if (alive) unlisten = f;
      else f();
    });
    // 透明度跨菜单会话保留。
    // ⚠️ 不得用 Number(null)：空值会得到 0 → 贴图被设成全透明、看起来像“贴图没出现”。
    const raw = localStorage.getItem(`ic_pin_opacity_${label}`);
    if (raw !== null && raw !== "") {
      const saved = Number(raw);
      if (Number.isFinite(saved) && saved >= 0 && saved <= 1) setOpacity(saved);
    }
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [label, enterAnnotation]);

  // 挂载：透明根样式 + 取贴图信息。
  // - 静态窗口 "pin"（tauri.conf 随应用启动创建）此时可能还没有贴图：保持隐藏，
  //   等后端复用后发来的 pin-attached 事件（隐藏窗定时器可能被节流，事件优先）+ 轮询兜底；
  // - 运行时窗口 pin-<n>：创建时后端已写入信息，直接读取并在图片 onLoad 后显示。
  useEffect(() => {
    document.documentElement.classList.add("pin-window");
    let cancelled = false;
    let pollId: number | undefined;
    let fallbackId: number | undefined;
    let unlisten: (() => void) | undefined;

    const tryLoad = async () => {
      try {
        const v = await api.getPinInfo(label);
        if (cancelled) return;
        // 预热池窗口会被反复复用：每次拿到新数据都重置 ready，
        // 让图片 onLoad 再次触发 pin-ready 把窗口显示出来。
        if (isPool) readyRef.current = false;
        // 复用窗口贴新图时恢复不透明：opacity 按 label 存，池 label 会被反复使用，
        // 若上一次把这扇窗调到 0，新图会继承 0 而完全看不见。
        setOpacity(1);
        setLoadError(false);
        setInfo(v);
        if (pollId != null) {
          window.clearInterval(pollId);
          pollId = undefined;
        }
        if (fallbackId != null) window.clearTimeout(fallbackId);
        fallbackId = window.setTimeout(notifyReady, 1200);
      } catch (e) {
        // 静态窗口 / 预热池窗口尚未贴图 → 保持隐藏，等 pin-attached
        if (cancelled || isStatic || isPool) return;
        setLoadError(true);
        showStatus(String(e));
        notifyReady();
      }
    };

    void tryLoad();
    if (isStatic || isPool) {
      pollId = window.setInterval(() => void tryLoad(), 800);
    } else {
      fallbackId = window.setTimeout(notifyReady, 900);
    }
    void listen("pin-attached", () => void tryLoad()).then((f) => {
      if (cancelled) f();
      else unlisten = f;
    });

    return () => {
      cancelled = true;
      if (pollId != null) window.clearInterval(pollId);
      if (fallbackId != null) window.clearTimeout(fallbackId);
      unlisten?.();
      document.documentElement.classList.remove("pin-window");
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    };
  }, [label, isStatic, isPool, notifyReady, showStatus]);

  // 缩放尺寸跟随卡片（标注画布坐标 = CSS 像素）
  useEffect(() => {
    const el = cardRef.current;
    if (!el || !annotating) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setCanvasSize({ w: Math.round(r.width), h: Math.round(r.height) });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [annotating]);

  // 水印资源 / 默认设置：挂载时取一次，设置页变更通过 wm-changed 事件刷新（与截图共用同一套设置）
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const apply = () => {
      void Promise.all([api.listWatermarks(), api.getSettings()])
        .then(([list, cfg]) => {
          if (cancelled) return;
          setWmAssets(list);
          setDefaultWmId(normalizeDefaultWatermarkId(cfg.default_watermark_id));
          setDefaultWmMode(cfg.default_watermark_mode === "single" ? "single" : "tile");
        })
        .catch(() => {
          /* 水印资源读取失败不阻断贴图 */
        });
    };
    apply();
    void listen("wm-changed", apply).then((f) => {
      if (cancelled) f();
      else unlisten = f;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  /** 新增一层水印（沿用当前模板参数），并选中它 */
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
      ...init,
    });
    setWmLayers((prev) => [...prev, layer]);
    setWmSelId(id);
    wmConfiguredRef.current = true;
    return id;
  }, [wmMode, wmText, wmSize, wmColor, wmAlpha, wmAngle, wmGapX, wmGapY, wmOffset, wmImage, wmAssetId]);

  /** 删除一层；删完则清空水印 */
  const removeWmLayer = useCallback((id: string) => {
    const rest = wmLayersRef.current.filter((l) => l.id !== id);
    setWmLayers(rest);
    if (rest.length === 0) {
      wmConfiguredRef.current = false;
      setWmSelId(null);
      setTool("select");
      return;
    }
    if (wmSelIdRef.current === id) selectWmLayerRef.current(rest[rest.length - 1].id);
  }, []);

  /** 选中某层并把它的参数载入面板 */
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
  const selectWmLayerRef = useRef(selectWmLayer);
  selectWmLayerRef.current = selectWmLayer;

  /** 清空全部水印图层 */
  const clearWmLayers = useCallback(() => {
    setWmLayers([]);
    setWmSelId(null);
    wmConfiguredRef.current = false;
    setTool("select");
  }, []);

  /**
   * 启用画布水印：默认资源与模式取自设置（截图与贴图共用）。
   * 水印铺满整个贴图并被裁切，没有独立矩形框。首次启用 = 添加第一层。
   */
  const enableWatermark = useCallback(
    async (assetOverride?: WatermarkAsset | null) => {
      const asset =
        assetOverride !== undefined
          ? assetOverride
          : defaultWmId
            ? wmAssets.find((a) => a.id === defaultWmId) ?? null
            : null;
      let text = WM_DEFAULTS.text;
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
      const mode: "tile" | "single" = defaultWmMode === "single" ? "single" : "tile";
      const alpha = mode === "single" ? 0.55 : WM_DEFAULTS.alpha;
      const angle = mode === "single" ? 0 : WM_DEFAULTS.angle;
      setWmText(text);
      setWmImage(image);
      setWmAssetId(assetId);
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
      addWmLayer({
        mode,
        text,
        alpha,
        angle,
        size,
        color: WM_DEFAULTS.color,
        gapX: WM_DEFAULTS.gapX,
        gapY: WM_DEFAULTS.gapY,
        offsetX: 0,
        offsetY: 0,
        ...(image ? { image } : {}),
        ...(assetId ? { assetId } : {}),
      });
    },
    [defaultWmId, defaultWmMode, wmAssets, addWmLayer],
  );
  enableWatermarkRef.current = () => {
    void enableWatermark();
  };

  /** 面板修改参数：写回当前选中图层 */
  const applyWm = useCallback((patch: Partial<WmLayer>) => {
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
    const id = wmSelIdRef.current;
    if (id == null) return;
    setWmLayers((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  }, []);

  /** 从设置窗口维护的资源库选择文字/图片水印 */
  const chooseWmAsset = useCallback(
    async (id: string) => {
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
    },
    [wmAssets, wmSize, applyWm],
  );

  // 马赛克底图：与截图一致，用同源 ImageBitmap 采样，避免 asset.localhost 图片污染画布
  useEffect(() => {
    if (!annotating || !shownSrc) return;
    let alive = true;
    void fetch(toLocalUrl(shownSrc))
      .then((r) => r.blob())
      .then((b) => createImageBitmap(b))
      .then((bm) => {
        if (!alive) {
          bm.close();
          return;
        }
        mosaicBitmapRef.current?.close();
        mosaicBitmapRef.current = bm;
        setBitmapTick((t) => t + 1);
      })
      .catch(() => {});
    return () => {
      alive = false;
      mosaicBitmapRef.current?.close();
      mosaicBitmapRef.current = null;
    };
  }, [annotating, shownSrc]);

  // 标注预览：只画标注图层（底图由 <img> 显示），马赛克从同源位图采样
  useEffect(() => {
    if (!annotating) return;
    const cv = canvasRef.current;
    if (!cv) return;
    const cw = canvasSize.w;
    const ch = canvasSize.h;
    if (cw <= 0 || ch <= 0) return;
    const ratio = dpr();
    const bw = Math.max(1, Math.round(cw * ratio));
    const bh = Math.max(1, Math.round(ch * ratio));
    if (cv.width !== bw || cv.height !== bh) {
      cv.width = bw;
      cv.height = bh;
    }
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, bw, bh);
    ctx.scale(ratio, ratio);
    const img = baseImgRef.current;
    const bitmap = mosaicBitmapRef.current;
    const source = bitmap ?? img;
    const natW = img?.naturalWidth ?? bitmap?.width ?? 0;
    const natH = img?.naturalHeight ?? bitmap?.height ?? 0;
    const scale = imgReady && natW > 0 && cw > 0 ? natW / cw : 1;
    const list = draft ? [...shapes, draft] : shapes;
    let skipMosaic: number | undefined;
    if (draft && draft.kind === "mosaic") skipMosaic = list.length - 1;
    drawShapes(
      ctx,
      list,
      imgReady ? source : null,
      natW || 1,
      natH || 1,
      scale,
      skipMosaic != null
        ? { skipMosaic, mosaicHint: "rgba(10, 132, 255, 0.22)" }
        : undefined,
    );
    // 水印画在最上层，逐层叠加（与截图一致）
    const wmArea: Bounds = { x: 0, y: 0, w: cw, h: ch };
    for (const layer of wmLayers) {
      const tint = wmTintOf(layer, pinWmLuminance(img, layer, wmArea, img?.naturalWidth ?? 1, cw));
      const spec = wmSpecOf(layer);
      drawWatermark(ctx, tint ? { ...spec, tintColor: tint } : spec, wmArea);
    }
    // 选区虚线随底图明暗切换（深底白线 / 浅底近黑线），与截图标注同一套判定
    // 按住形状移动/缩放的那一下 sel 可能还没刷新，用当前手势目标兜住，框和锚点不会消失
    const liveSel = sel ?? moveRef.current?.index ?? null;
    if (liveSel != null && shapes[liveSel]) {
      const luma = img ? (pinLumaCache.get(img) ?? sampleRelLuminance(img)) : 0.5;
      drawSelection(ctx, shapes[liveSel], luma < 0.5 ? "rgba(255, 255, 255, 0.95)" : "rgba(17, 24, 39, 0.9)");
    }
    if (ocrRect && (ocrRect.w > 1 || ocrRect.h > 1)) {
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "rgba(10, 132, 255, 0.95)";
      ctx.strokeRect(ocrRect.x + 0.5, ocrRect.y + 0.5, ocrRect.w, ocrRect.h);
      ctx.setLineDash([]);
      ctx.restore();
    }
  }, [annotating, canvasSize, shapes, draft, sel, ocrRect, imgReady, wmLayers, bitmapTick]);

  // Esc / Delete / Ctrl+Z 等标注快捷键；非标注态 Esc 关菜单/贴图
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      const inField =
        !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
      if (e.key === "Escape") {
        if (textDraftRef.current) {
          textCancelRef.current = true;
          textDraftRef.current = null;
          setTextDraft(null);
          return;
        }
        // 先退右键属性面板，再退选中，最后才退出标注（逐层退出）
        if (ctxPosRef.current) {
          ctxPosRef.current = null;
          setCtxPos(null);
          return;
        }
        if (annotatingRef.current && sel != null) {
          setSel(null);
          return;
        }
        if (annotatingRef.current) {
          cancelAnnotation();
          return;
        }
        void api.closePin(label).catch(() => {});
        return;
      }
      if (!annotatingRef.current || inField) return;
      if ((e.key === "Delete" || e.key === "Backspace") && sel != null) {
        e.preventDefault();
        commitShapes(shapesRef.current.filter((_, i) => i !== sel));
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.key.toLowerCase() === "y" || (e.shiftKey && e.key.toLowerCase() === "z"))
      ) {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [label, sel, commitShapes, undo, redo, cancelAnnotation]);

  // 工具坞在图片区域之外：其高度变化只扩展/收缩窗口，不挤压图片。
  // 图片区高度 = 窗口高度 - 上下 pad - 工具坞高度，因此图片显示尺寸保持用户缩放后的大小。
  useEffect(() => {
    if (!annotating) return;
    const el = dockRef.current;
    if (!el) return;
    const apply = () => {
      const h = Math.round(el.getBoundingClientRect().height * dpr());
      const delta = h - dockHeightRef.current;
      dockHeightRef.current = h;
      if (!delta) return;
      const b = boundsRef.current;
      if (!b) return;
      scheduleBounds({ ...b, height: Math.max(1, b.height + delta) });
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [annotating, scheduleBounds]);

  // 工具坞宽度自适应：只扩宽窗口容纳工具条/颜色条/水印面板，图片区宽度保持不变。
  useEffect(() => {
    if (!annotating) return;
    const el = dockRef.current;
    if (!el) return;
    const apply = () => {
      const scale = dpr();
      const pad = (info?.pad ?? 3) * scale;
      const base = imageWidthRef.current + pad * 2;
      let needCss = 0;
      for (const child of Array.from(el.children) as HTMLElement[]) {
        const r = child.getBoundingClientRect();
        if (r.width > needCss) needCss = r.width;
      }
      if (!needCss) return;
      // 12px = .pin-dock 左右各 6px padding
      const need = Math.ceil((needCss + 12) * scale) + pad * 2;
      const next = Math.max(0, need - base);
      const delta = next - dockWidthRef.current;
      if (!delta) return;
      dockWidthRef.current = next;
      const b = boundsRef.current;
      if (!b) return;
      scheduleBounds(
        { ...b, x: b.x - delta / 2, width: Math.max(1, b.width + delta) },
        { scaleImage: false },
      );
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [annotating, info?.pad, scheduleBounds, tool, wmLayers.length]);

  // 画布尺寸跟随图片区（工具坞出现/工具切换导致高度变化时重新对齐标注坐标）
  useEffect(() => {
    if (!annotating) return;
    const el = cardRef.current;
    if (!el) return;
    const apply = () => {
      const r = el.getBoundingClientRect();
      setCanvasSize({ w: Math.round(r.width), h: Math.round(r.height) });
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [annotating]);

  // 水印工具：滚轮调整当前水印图层的大小（捕获阶段拦截，面板内不拦截），与截图一致
  useEffect(() => {
    if (tool !== "watermark" || wmLayers.length === 0) return;
    const onWheel = (e: WheelEvent) => {
      const t = e.target;
      if (t instanceof Element && t.closest(".pin-wm-panel")) return;
      e.preventDefault();
      e.stopPropagation();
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
  }, [tool, wmLayers.length]);

  // 滚轮缩放：标注态同样可用；标注内容在 scheduleBounds 中按比例跟随。
  // 水印工具下滚轮交给上面的水印处理器（已 stopPropagation），这里不再缩放窗口。
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const b = boundsRef.current;
      if (!b) return;
      const scale = dpr();
      const pad = (info?.pad ?? 3) * scale;
      const dockH = annotatingRef.current ? dockHeightRef.current : 0;
      const dockW = annotatingRef.current ? dockWidthRef.current : 0;
      const imgW = Math.max(1, b.width - pad * 2 - dockW);
      const imgH = Math.max(1, b.height - pad * 2 - dockH);
      const factor = Math.exp(-e.deltaY * 0.0015);
      const min = MIN_WIDTH_LOGICAL * scale;
      const max = MAX_WIDTH_LOGICAL * scale;
      const nextImgW = Math.min(max, Math.max(min, imgW * factor));
      const nextImgH = nextImgW * (imgH / imgW);
      const width = nextImgW + pad * 2 + dockW;
      const height = nextImgH + pad * 2 + dockH;
      scheduleBounds({
        x: b.x + (b.width - width) / 2,
        y: b.y + (b.height - height) / 2,
        width,
        height,
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [scheduleBounds, info?.pad]);

  /** 命中测试：指针是否落在图片边框 EDGE_HIT_LOGICAL 像素内（角上可同时命中两条边） */
  const hitEdge = (clientX: number, clientY: number): Edge | null => {
    // 命中图片区（不是整个窗口）：工具坞在图片外面，不会被误判成缩放边缘。
    const r = cardRef.current?.getBoundingClientRect();
    if (!r) return null;
    const x1 = r.left;
    const y1 = r.top;
    const x2 = r.right;
    const y2 = r.bottom;
    const t = EDGE_HIT_LOGICAL;
    const left = clientX >= x1 - t && clientX <= x1 + t;
    const right = clientX >= x2 - t && clientX <= x2 + t;
    const top = clientY >= y1 - t && clientY <= y1 + t;
    const bottom = clientY >= y2 - t && clientY <= y2 + t;
    if (!left && !right && !top && !bottom) return null;
    if ((left || right) && (clientY < y1 - t || clientY > y2 + t)) return null;
    if ((top || bottom) && (clientX < x1 - t || clientX > x2 + t)) return null;
    return { left, right, top, bottom };
  };

  const beginWindowGesture = (
    kind: "drag" | "resize",
    edge: Edge | undefined,
    e: ReactPointerEvent,
  ) => {
    const target = e.currentTarget as HTMLElement;
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    setCursor(kind === "resize" && edge ? cursorForEdge(edge) : "grabbing");
    const startScreenX = e.screenX;
    const startScreenY = e.screenY;
    const pointerId = e.pointerId;
    const begin = (b: PinBounds) => {
      gestureRef.current = {
        kind,
        edge,
        pointerId,
        startScreenX,
        startScreenY,
        start: b,
        snap: null,
        moved: false,
      };
      if (kind === "drag" && snapEnabledRef.current) {
        // 拖动开始后异步取磁吸目标；取不到就不吸附，不影响拖动
        void api
          .listSnapTargets(label)
          .then((t) => {
            const g = gestureRef.current;
            if (g && g.pointerId === pointerId) g.snap = t;
          })
          .catch(() => {});
      }
    };
    const cached = boundsRef.current;
    if (cached) begin(cached);
    else
      void api
        .getPinBounds(label)
        .then((b) => {
          boundsRef.current = b;
          begin(b);
        })
        .catch(() => {});
  };

  const onRootPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    // 点回贴图时收起独立菜单窗（hide 是幂等的）
    void api.closePinMenu();
    const target = e.target as HTMLElement;
    // 浮层（工具条/面板/文字输入）+ 可选文本行自己处理事件，不启动窗口拖拽
    if (target.closest(".pin-float, .pin-text-input, .pin-grip, .pin-text-line")) return;
    if (annotating) {
      onCanvasPointerDown(e);
      return;
    }
    const edge = hitEdge(e.clientX, e.clientY);
    beginWindowGesture(edge ? "resize" : "drag", edge ?? undefined, e);
  };

  const canvasPoint = (e: ReactPointerEvent): { x: number; y: number } | null => {
    const cv = canvasRef.current;
    if (!cv) return null;
    const r = cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const onCanvasPointerDown = (e: ReactPointerEvent) => {
    const p = canvasPoint(e);
    if (!p) return;
    const root = rootRef.current;
    try {
      root?.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (tool === "select") {
      // 先命中已选图形的锚点，再命中图形本身
      if (sel != null && shapes[sel]) {
        const h = hitHandle(shapes[sel], p.x, p.y);
        if (h != null) {
          moveRef.current = {
            pointerId: e.pointerId,
            startX: p.x,
            startY: p.y,
            index: sel,
            orig: shapes[sel],
            moved: false,
          };
          return;
        }
      }
      for (let i = shapes.length - 1; i >= 0; i--) {
        if (hitTestShape(shapes[i], p.x, p.y)) {
          setSel(i);
          moveRef.current = {
            pointerId: e.pointerId,
            startX: p.x,
            startY: p.y,
            index: i,
            orig: shapes[i],
            moved: false,
          };
          return;
        }
      }
      setSel(null);
      // 标注态 + 选择工具：点在图片空白处时拖动窗口（C1）。
      // 此时 root 已捕获该 pointer，beginWindowGesture 再次捕获同一元素不冲突。
      beginWindowGesture("drag", undefined, e);
      return;
    }
    if (tool === "watermark") {
      // 水印：拖动只改变当前图层的图案相位（offset），不创建标注、不显示矩形框
      const cur = wmLayersRef.current.find((l) => l.id === wmSelIdRef.current);
      wmRef.current = {
        pointerId: e.pointerId,
        startX: p.x,
        startY: p.y,
        ox: cur?.offsetX ?? 0,
        oy: cur?.offsetY ?? 0,
      };
      return;
    }
    if (tool === "text") {
      setSel(null);
      textCancelRef.current = false;
      const next = { x: p.x, y: p.y, value: "" };
      textDraftRef.current = next;
      setTextDraft(next);
      return;
    }
    if (tool === "ocr") {
      setSel(null);
      ocrRef.current = { pointerId: e.pointerId, startX: p.x, startY: p.y };
      setOcrRect({ x: p.x, y: p.y, w: 0, h: 0 });
      return;
    }
    // 画笔/矩形/圆形/箭头/马赛克
    setSel(null);
    const base = { color, width: stroke };
    let next: Shape;
    if (tool === "pen") next = { kind: "pen", points: [[p.x, p.y]], ...base };
    else if (tool === "rect")
      next = { kind: "rect", x: p.x, y: p.y, w: 0, h: 0, ...base };
    else if (tool === "ellipse")
      next = { kind: "ellipse", x: p.x, y: p.y, w: 0, h: 0, ...base };
    else if (tool === "arrow")
      next = { kind: "arrow", x1: p.x, y1: p.y, x2: p.x, y2: p.y, ...base };
    else next = { kind: "mosaic", x: p.x, y: p.y, w: 0, h: 0, block: 12 };
    drawRef.current = { pointerId: e.pointerId, startX: p.x, startY: p.y, tool, shape: next };
    setDraft(next);
  };

  const onCanvasPointerMove = (e: ReactPointerEvent) => {
    const p = canvasPoint(e);
    if (!p) return;
    const mv = moveRef.current;
    if (mv && mv.pointerId === e.pointerId) {
      const dx = p.x - mv.startX;
      const dy = p.y - mv.startY;
      if (!mv.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      mv.moved = true;
      const next = shapesRef.current.slice();
      next[mv.index] = moveShape(mv.orig, dx, dy);
      setShapesBoth(next);
      return;
    }
    const dr = drawRef.current;
    if (dr && dr.pointerId === e.pointerId && dr.shape) {
      const s = dr.shape;
      let next: Shape = s;
      if (s.kind === "pen") {
        const pts = s.points;
        const last = pts[pts.length - 1];
        if (Math.hypot(p.x - last[0], p.y - last[1]) < 1.5) return;
        next = { ...s, points: [...pts, [p.x, p.y]] };
      } else if (s.kind === "rect" || s.kind === "ellipse" || s.kind === "mosaic") {
        next = {
          ...s,
          x: Math.min(dr.startX, p.x),
          y: Math.min(dr.startY, p.y),
          w: Math.abs(p.x - dr.startX),
          h: Math.abs(p.y - dr.startY),
        };
      } else if (s.kind === "arrow") {
        next = { ...s, x2: p.x, y2: p.y };
      }
      dr.shape = next;
      setDraft(next);
      return;
    }
    const og = ocrRef.current;
    if (og && og.pointerId === e.pointerId) {
      setOcrRect({
        x: Math.min(og.startX, p.x),
        y: Math.min(og.startY, p.y),
        w: Math.abs(p.x - og.startX),
        h: Math.abs(p.y - og.startY),
      });
      return;
    }
    const wg = wmRef.current;
    if (wg && wg.pointerId === e.pointerId) {
      const id = wmSelIdRef.current;
      const ox = wg.ox + (p.x - wg.startX);
      const oy = wg.oy + (p.y - wg.startY);
      setWmOffset({ x: ox, y: oy });
      setWmLayers((prev) =>
        prev.map((l) => (l.id === id ? { ...l, offsetX: ox, offsetY: oy } : l)),
      );
    }
  };

  /** 把标注烘焙进底图（原图保留在 pin_store，供右键切换） */
  const bakeAnnotation = useCallback(async () => {
    const img = baseImgRef.current;
    const cv = canvasRef.current;
    if (!img || !cv || !info) return;
    const cw = cv.clientWidth;
    const ch = cv.clientHeight;
    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    if (!cw || !ch || !natW || !natH) {
      showStatus("图片尚未加载完成");
      return;
    }
    // 含马赛克时必须用同源位图：asset.localhost 的 <img> 会污染画布，
    // 让 toDataURL 抛 SecurityError，表现为“标注保存失败/马赛克用不了”。
    if (!mosaicBitmapRef.current && shapesRef.current.some((s) => s.kind === "mosaic")) {
      try {
        const blob = await (await fetch(toLocalUrl(shownSrc))).blob();
        mosaicBitmapRef.current = await createImageBitmap(blob);
      } catch {
        /* 解码失败时保持回退，由下方保存失败的提示说明 */
      }
    }
    const source = mosaicBitmapRef.current ?? img;
    const out = document.createElement("canvas");
    out.width = natW;
    out.height = natH;
    const ctx = out.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(source, 0, 0, natW, natH);
    const scale = natW / cw;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    drawShapes(ctx, shapesRef.current, source, natW, natH, scale);
    // 水印逐层叠加烘焙进图片（与截图一致）
    const bakeArea: Bounds = { x: 0, y: 0, w: cw, h: ch };
    for (const layer of wmLayersRef.current) {
      const pinTint = wmTintOf(
        layer,
        pinWmLuminance(baseImgRef.current, layer, bakeArea, natW, cw),
      );
      const pinSpec = wmSpecOf(layer);
      drawWatermark(ctx, pinTint ? { ...pinSpec, tintColor: pinTint } : pinSpec, bakeArea);
    }
    annotatingRef.current = false;
    setAnnotating(false);
    shrinkDock();
    try {
      const updated = await api.setPinAnnotation(label, out.toDataURL("image/png"));
      setInfo(updated);
      setAnnotationBase(null);
      resetAnnotationState();
      setTool("select");
      showStatus("标注已保存");
    } catch (e) {
      // 保存失败：回到编辑态，标注不丢
      setAnnotating(true);
      showStatus(String(e));
    }
  }, [info, label, shownSrc, resetAnnotationState, shrinkDock, showStatus, L]);

  const runOcr = useCallback(
    async (rect: Bounds) => {
      const img = baseImgRef.current;
      if (!img || !img.naturalWidth) {
        showStatus("图片尚未加载完成");
        return;
      }
      const scale = img.naturalWidth / (img.clientWidth || img.naturalWidth);
      const w = Math.max(1, Math.round(rect.w * scale));
      const h = Math.max(1, Math.round(rect.h * scale));
      const sx = clamp(Math.round(rect.x * scale), 0, Math.max(0, img.naturalWidth - 1));
      const sy = clamp(Math.round(rect.y * scale), 0, Math.max(0, img.naturalHeight - 1));
      const sw = Math.max(1, Math.min(w, img.naturalWidth - sx));
      const sh = Math.max(1, Math.min(h, img.naturalHeight - sy));
      const cv = document.createElement("canvas");
      cv.width = sw;
      cv.height = sh;
      const ctx = cv.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      const data = cv.toDataURL("image/png");
      setOcrBusy(true);
      showStatus("正在识别文字…");
      try {
        const imgPath = info?.path ?? "";
        const sourceRef = imgPath
          ? ({ kind: "path" as const, value: imgPath })
          : ({ kind: "dataUrl" as const, value: shownSrc });
        // 归一化框（物理像素 / 原图尺寸），用于缓存键与刷新重新裁剪
        const box = {
          x: sx / img.naturalWidth,
          y: sy / img.naturalHeight,
          w: sw / img.naturalWidth,
          h: sh / img.naturalHeight,
        };
        const cacheKey = await detRecCacheKey(sourceRef, "auto", box);
        const cached = await readCache(cacheKey);
        const requestId = crypto.randomUUID();
        let doc: OcrDoc;
        if (cached && isUsableDoc(cached)) {
          doc = cached.doc;
        } else {
          doc = await api.ocrVlmRecognize(data, "faithful", requestId);
          if (doc.text) await writeCache(cacheKey, { doc, sourceRef, box }, "vlm");
        }
        await api.ocrOpenResult({ doc, sourceRef, cacheKey, box, requestId });
        showStatus(L(`已识别 ${doc.lines.length} 行`, `Recognized ${doc.lines.length} lines`));
      } catch (e) {
        showStatus(String(e));
      } finally {
        setOcrBusy(false);
      }
    },
    [showStatus, L],
  );

  const onRootPointerUp = (e: ReactPointerEvent) => {
    // 中键手势由原生捕获阶段处理
    if (middlePointerRef.current === e.pointerId) return;
    // 窗口手势
    const g = gestureRef.current;
    if (g && e.pointerId === g.pointerId) {
      gestureRef.current = null;
      setCursor("");
      if (rafRef.current != null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (pendingRef.current) {
        const b = pendingRef.current;
        pendingRef.current = null;
        void api.setPinBounds(label, b).catch(() => {});
      }
      try {
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      return;
    }
    if (!annotating) return;
    const mv = moveRef.current;
    if (mv && mv.pointerId === e.pointerId) {
      moveRef.current = null;
      if (mv.moved) pushHistory(shapesRef.current);
      try {
        rootRef.current?.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      return;
    }
    const dr = drawRef.current;
    if (dr && dr.pointerId === e.pointerId) {
      drawRef.current = null;
      const s = dr.shape;
      setDraft(null);
      if (!s) return;
      const ok =
        s.kind === "pen"
          ? s.points.length >= 2
          : s.kind === "arrow"
            ? Math.hypot(s.x2 - s.x1, s.y2 - s.y1) >= 4
            : s.kind === "rect" || s.kind === "ellipse"
              ? s.w >= 4 && s.h >= 4
              : s.kind === "text"
                ? (s.w ?? 0) >= 4
                : s.kind === "mosaic"
                  ? s.w >= 4 && s.h >= 4
                  : false;
      if (ok) commitShapes([...shapesRef.current, s]);
      try {
        rootRef.current?.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      return;
    }
    const og = ocrRef.current;
    if (og && og.pointerId === e.pointerId) {
      ocrRef.current = null;
      const rect = ocrRect;
      setOcrRect(null);
      try {
        rootRef.current?.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      const img = baseImgRef.current;
      const full: Bounds = {
        x: 0,
        y: 0,
        w: img?.clientWidth ?? canvasSize.w,
        h: img?.clientHeight ?? canvasSize.h,
      };
      const area = rect && rect.w >= 4 && rect.h >= 4 ? rect : full;
      void runOcr(area);
      return;
    }
    const wg = wmRef.current;
    if (wg && wg.pointerId === e.pointerId) {
      wmRef.current = null;
      try {
        rootRef.current?.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      return;
    }
  };

  const onRootPointerMove = (e: ReactPointerEvent) => {
    // 窗口手势（左键空白拖动 / 中键拖动 / 缩放）优先于标注画布：
    // 只要存在匹配的 gesture，就先推进窗口，不再被 annotating 或 middle 过滤截断。
    const g = gestureRef.current;
    if (g && e.pointerId === g.pointerId) {
      // 中键事件由原生捕获阶段驱动，这里不再重复 preventDefault，只推进手势
      const scale = dpr();
      const dx = (e.screenX - g.startScreenX) * scale;
      const dy = (e.screenY - g.startScreenY) * scale;
      if (!g.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      g.moved = true;
      const { start, edge } = g;
      if (g.kind === "drag") {
        let next: PinBounds = { x: start.x + dx, y: start.y + dy, width: start.width, height: start.height };
        // R5：Alt 全程关闭吸附；否则按图像边缘（而非阴影留白）做 8 逻辑像素软吸附
        if (!e.altKey && g.snap && snapEnabledRef.current) {
          const pad = (info?.pad ?? 3) * scale;
          const dockH = annotatingRef.current ? dockHeightRef.current : 0;
          const dockW = annotatingRef.current ? dockWidthRef.current : 0;
          const visual = {
            x: next.x + pad,
            y: next.y + pad,
            w: Math.max(1, next.width - pad * 2 - dockW),
            h: Math.max(1, next.height - pad * 2 - dockH),
          };
          const d = snapDelta(visual, g.snap, SNAP_LOGICAL * scale, pad);
          next = { ...next, x: next.x + d.dx, y: next.y + d.dy };
        }
        scheduleBounds(next);
        return;
      }
      if (!edge) return;
      // 拖哪条边就以对侧图片边为锚点等比缩放；角上同时命中两条边时取相对变化更大的一轴。
      // 计算始终基于图片区（扣除 pad 与工具坞高度），工具坞不会参与/干扰缩放。
      const pad = (info?.pad ?? 3) * scale;
      const dockH = annotatingRef.current ? dockHeightRef.current : 0;
      const dockW = annotatingRef.current ? dockWidthRef.current : 0;
      const imgW = Math.max(1, start.width - pad * 2 - dockW);
      const imgH = Math.max(1, start.height - pad * 2 - dockH);
      const dW = (edge.left ? -dx : 0) + (edge.right ? dx : 0);
      const dH = (edge.top ? -dy : 0) + (edge.bottom ? dy : 0);
      const min = MIN_WIDTH_LOGICAL * scale;
      const max = MAX_WIDTH_LOGICAL * scale;
      const minH = MIN_WIDTH_LOGICAL * scale * (imgH / imgW) * 0.35;
      // 缩放一律等比（用户批注：贴图很窄时缩放并不是等比）。
      // 拖角取相对变化更大的一轴；拖单条边也按那一轴的相对变化整体缩放另一轴，
      // 锚点放在被拖边的对侧，图片不再被单向拉变形。
      let nextImgW: number;
      let nextImgH: number;
      if (dW !== 0 || dH !== 0) {
        const sW = dW !== 0 ? (imgW + dW) / imgW : 1;
        const sH = dH !== 0 ? (imgH + dH) / imgH : 1;
        const s = dW !== 0 && dH !== 0
          ? (Math.abs(dW) / imgW >= Math.abs(dH) / imgH ? sW : sH)
          : dW !== 0 ? sW : sH;
        nextImgW = Math.min(max, Math.max(min, imgW * s));
        nextImgH = Math.max(minH * 0.35, nextImgW * (imgH / imgW));
      } else {
        return;
      }
      const width = nextImgW + pad * 2 + dockW;
      const height = nextImgH + pad * 2 + dockH;
      const oldLeft = start.x + pad;
      const oldTop = start.y + pad;
      const oldRight = oldLeft + imgW;
      const oldBottom = oldTop + imgH;
      const nextLeft = edge.right
        ? oldLeft
        : edge.left
          ? oldRight - nextImgW
          : oldLeft + (imgW - nextImgW) / 2;
      const nextTop = edge.bottom
        ? oldTop
        : edge.top
          ? oldBottom - nextImgH
          : oldTop + (imgH - nextImgH) / 2;
      scheduleBounds({ x: nextLeft - pad, y: nextTop - pad, width, height });
      return;
    }
    // 中键事件由原生捕获阶段处理，避免与 React 事件重复移动/覆盖光标
    if (middlePointerRef.current === e.pointerId) return;
    if (annotating) {
      if (moveRef.current || drawRef.current || ocrRef.current || wmRef.current) {
        onCanvasPointerMove(e);
        return;
      }
      const edgeCursor = tool === "select" ? "" : "crosshair";
      setCursor((prev) => (prev === edgeCursor ? prev : edgeCursor));
      return;
    }
    if (!gestureRef.current) {
      const edge = hitEdge(e.clientX, e.clientY);
      const next = edge ? cursorForEdge(edge) : "";
      setCursor((prev) => (prev === next ? prev : next));
    }
  };

  // 让原生捕获阶段调用最新版的交互处理，避免 useEffect([]) 闭包过期
  const beginWindowGestureRef = useRef(beginWindowGesture);
  beginWindowGestureRef.current = beginWindowGesture;
  const onRootPointerMoveRef = useRef(onRootPointerMove);
  onRootPointerMoveRef.current = onRootPointerMove;
  const onRootPointerUpRef = useRef(onRootPointerUp);
  onRootPointerUpRef.current = onRootPointerUp;

  // 中键拖动：只在标注态启用；必须在捕获阶段拦截浮层（工具条/颜色条/水印面板），
  // 同时阻止 Chromium 的中键自动滚动。非标注态完全不响应中键。
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onDown = (e: PointerEvent) => {
      if (e.button !== 1 || !annotatingRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      middlePointerRef.current = e.pointerId;
      beginWindowGestureRef.current("drag", undefined, e as unknown as ReactPointerEvent);
    };
    const onMove = (e: PointerEvent) => {
      if (middlePointerRef.current !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      onRootPointerMoveRef.current(e as unknown as ReactPointerEvent);
    };
    const onUp = (e: PointerEvent) => {
      if (middlePointerRef.current !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      middlePointerRef.current = null;
      onRootPointerUpRef.current(e as unknown as ReactPointerEvent);
    };
    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 1 && annotatingRef.current) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const onAuxClick = (e: MouseEvent) => {
      if (annotatingRef.current) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    root.addEventListener("pointerdown", onDown, true);
    root.addEventListener("pointermove", onMove, true);
    root.addEventListener("pointerup", onUp, true);
    root.addEventListener("pointercancel", onUp, true);
    root.addEventListener("mousedown", onMouseDown, true);
    root.addEventListener("auxclick", onAuxClick, true);
    return () => {
      root.removeEventListener("pointerdown", onDown, true);
      root.removeEventListener("pointermove", onMove, true);
      root.removeEventListener("pointerup", onUp, true);
      root.removeEventListener("pointercancel", onUp, true);
      root.removeEventListener("mousedown", onMouseDown, true);
      root.removeEventListener("auxclick", onAuxClick, true);
    };
  }, []);

  const commitText = () => {
    const td = textDraftRef.current;
    if (textCancelRef.current) {
      textCancelRef.current = false;
      textDraftRef.current = null;
      setTextDraft(null);
      return;
    }
    if (!td) return;
    const value = td.value.trim();
    // 空内容保留输入框：textarea autoFocus 后 pointerup 会让焦点短暂移走，
    // 若在这里清空，刚点出来的输入框会在 2ms 内消失，看起来像“文字工具用不了”。
    if (!value) return;
    // 先清空：Enter 提交后 textarea 失焦还会再触发一次 blur，避免重复添加
    textDraftRef.current = null;
    setTextDraft(null);
    const shape: Shape = {
      kind: "text",
      x: td.x,
      y: td.y,
      text: td.value,
      color,
      size: TEXT_SIZE,
      style: { ...DEFAULT_TEXT_STYLE, outlineColor: "#111827", outlineWidth: 2 },
    };
    commitShapes([...shapesRef.current, shape]);
  };

  const drawTools: { id: Tool; zh: string; en: string }[] = [
    { id: "select", zh: "选择", en: "Select" },
    { id: "pen", zh: "画笔", en: "Pen" },
    { id: "rect", zh: "矩形", en: "Rectangle" },
    { id: "ellipse", zh: "圆形", en: "Ellipse" },
    { id: "arrow", zh: "箭头", en: "Arrow" },
    { id: "text", zh: "文字", en: "Text" },
    { id: "mosaic", zh: "马赛克", en: "Mosaic" },
    { id: "watermark", zh: "水印", en: "Watermark" },
    { id: "ocr", zh: "OCR 识别", en: "OCR" },
  ];
  const showStyleBar = tool === "pen" || tool === "rect" || tool === "ellipse" || tool === "arrow" || tool === "text";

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
  const effWmTone = selWm?.tone ?? "auto";

  return (
    <div
      ref={rootRef}
      className={`pin-root${annotating ? " annotating" : ""}`}
      style={
        {
          ...(cursor ? { cursor } : {}),
          ...(annotating && annotImageCssW > 0 ? { "--pin-image-w": `${annotImageCssW}px` } : {}),
        } as React.CSSProperties
      }
      onPointerDown={onRootPointerDown}
      onPointerMove={onRootPointerMove}
      onPointerUp={onRootPointerUp}
      onPointerCancel={onRootPointerUp}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        // 标注态：右键就地弹出属性面板（贴鼠标、可拖、可关），位置统一走 placePanelNear，
        // 靠近窗口哪条边都翻到另一侧，不会再被窗口裁掉一半而"看着不见了"
        if (annotatingRef.current) {
          const r = rootRef.current?.getBoundingClientRect();
          const vb = {
            w: r?.width ?? window.innerWidth,
            h: r?.height ?? window.innerHeight,
          };
          const p = placePanelNear(
            e.clientX - (r?.left ?? 0),
            e.clientY - (r?.top ?? 0),
            { w: PANEL_W, h: Math.min(vb.h - 16, 340) },
            vb,
          );
          setCtxPos(p);
          return;
        }
        // 独立置顶菜单窗：用物理屏幕坐标，CSS 坐标需乘 DPI。
        const scale = dpr();
        void api.openPinMenu(label, e.screenX * scale, e.screenY * scale).catch(() => {});
      }}
    >
      <div className="pin-card" ref={cardRef} style={{ opacity }}>
        {info && !loadError ? (
          <img
            ref={baseImgRef}
            className="pin-image"
            src={toLocalUrl(shownSrc)}
            alt=""
            draggable={false}
            onLoad={() => {
              setImgReady(true);
              const el = cardRef.current;
              if (el && annotating) {
                const r = el.getBoundingClientRect();
                setCanvasSize({ w: Math.round(r.width), h: Math.round(r.height) });
              }
              notifyReady();
            }}
            onError={() => {
              setLoadError(true);
              showStatus("贴图加载失败");
              notifyReady();
            }}
          />
        ) : (
          <div className="pin-error">{loadError ? "贴图加载失败" : "…"}</div>
        )}
        {vlmBusy && vlmProgress && (
          <div className="pin-vlm-progress" title="大模型 OCR 识别中">
            <div
              className="pin-vlm-progress-bar"
              style={{ width: `${Math.max(3, vlmProgress.progress)}%` }}
            />
            <span>{vlmProgress.stage} · {vlmProgress.progress}%</span>
          </div>
        )}
        {annotating && <canvas ref={canvasRef} className="pin-canvas" />}
        {annotating && textDraft && (
          <textarea
            className="pin-text-input"
            autoFocus
            value={textDraft.value}
            placeholder={"输入文字，Enter 确认"}
            style={{
              // 字形样式与 commitText 的 canvas 绘制同源：20px 混合字体 + 2px 深色描边，
              // paint-order 让白字芯盖在描边上，所见即所得。
              fontFamily: mixedFontCss(),
              fontSize: `${TEXT_SIZE}px`,
              fontWeight: 600,
              color,
              WebkitTextStrokeWidth: "2px",
              WebkitTextStrokeColor: "#111827",
              paintOrder: "stroke fill",
              left: clamp(textDraft.x, 0, Math.max(0, canvasSize.w - 130)),
              top: clamp(textDraft.y, 0, Math.max(0, canvasSize.h - 40)),
            } as React.CSSProperties}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => {
              const next = textDraftRef.current
                ? { ...textDraftRef.current, value: e.target.value }
                : { x: textDraft.x, y: textDraft.y, value: e.target.value };
              textDraftRef.current = next;
              setTextDraft(next);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                commitText();
              } else if (e.key === "Escape") {
                e.preventDefault();
                textCancelRef.current = true;
                textDraftRef.current = null;
                setTextDraft(null);
              }
            }}
            onBlur={() => commitText()}
          />
        )}
        {status && <div className="pin-status">{status}</div>}
      </div>

      {annotating && (
        <div className="pin-dock" ref={dockRef}>
          <AnnotDock onPointerDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="an-tool is-grip"
              title={L("拖动窗口（也可在图片空白处按住拖动，或按中键拖动）", "Drag window (or drag empty image area / middle button)")}
              onPointerDown={(e) => {
                e.stopPropagation();
                beginWindowGesture("drag", undefined, e);
              }}
            >
              <AnnotIcon name="grip" size={16} />
            </button>
            {drawTools.map((t) => (
              <AnnotToolButton
                key={t.id}
                icon={t.id}
                iconSize={16}
                label={L(t.zh, t.en)}
                active={tool === t.id}
                disabled={ocrBusy && t.id === "ocr"}
                onClick={() => {
                  setTextDraft(null);
                  setOcrRect(null);
                  // 从工具栏点“水印”与右键菜单“水印”同源：首次启用按设置默认资源铺第一层。
                  if (t.id === "watermark" && wmLayersRef.current.length === 0) {
                    enableWatermarkRef.current();
                  }
                  setTool(t.id);
                  setSel(null);
                }}
              />
            ))}
            <AnnotSep />
            <AnnotToolButton icon="undo" iconSize={16} label="撤销" disabled={histIdx <= 0} onClick={undo} />
            <AnnotToolButton
              icon="redo"
              iconSize={16}
              label="重做"
              disabled={histIdx >= histLen - 1}
              onClick={redo}
            />
            <AnnotToolButton
              icon="trash"
              iconSize={16}
              label="删除选中"
              disabled={sel == null}
              onClick={() => {
                if (sel == null) return;
                commitShapes(shapesRef.current.filter((_, i) => i !== sel));
              }}
            />
            <AnnotSep />
            <AnnotToolButton icon="check" iconSize={16} label="保存标注" primary onClick={() => void bakeAnnotation()} />
            <AnnotToolButton icon="x" iconSize={16} label="放弃标注" danger onClick={cancelAnnotation} />
          </AnnotDock>
          {showStyleBar && (
            <AnnotDock className="pin-stylebar" onPointerDown={(e) => e.stopPropagation()}>
              <AnnotSwatches colors={ANNOT_COLORS} value={color} onChange={setColor} />
              <AnnotSep />
              {ANNOT_STROKES.map((w) => (
                <button
                  key={w}
                  type="button"
                  className={`an-tool${stroke === w ? " is-active" : ""}`}
                  title={`${w}px`}
                  style={{ minWidth: 24, height: 24 }}
                  onClick={() => setStroke(w)}
                >
                  <span className="an-dot" style={{ width: w + 2, height: w + 2 }} />
                </button>
              ))}
            </AnnotDock>
          )}

          {tool === "watermark" && (
            <WatermarkPanel
              variant="pin"
              extraClass="pin-float"
              onRootPointerDown={(e) => e.stopPropagation()}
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
                tile: "平铺",
                single: "单个",
                resource: "资源",
                customText: "自定义文字",
                text: "文字",
                color: "颜色",
                clearAll: "清除全部水印",
                hint: "水印铺满贴图并被裁切；+ 叠加新图层，编号切换要编辑的那层：拖动画布移动图案，滚轮调大小",
              }}
              presetColors={ANNOT_COLORS}
              lightSwatch="#ffffff"
              renderNums={() => (
                <>
                  <AnnotRange label="大小" min={8} max={400} value={effWmSize} onChange={(v) => applyWm({ size: v })} />
                  <AnnotRange
                    label="透明度"
                    min={0}
                    max={100}
                    suffix="%"
                    value={Math.round(effWmAlpha * 100)}
                    onChange={(v) => applyWm({ alpha: v / 100 })}
                  />
                  <AnnotRange
                    label="角度"
                    min={-180}
                    max={180}
                    suffix="°"
                    value={effWmAngle}
                    onChange={(v) => applyWm({ angle: v })}
                  />
                  {effWmMode === "tile" && (
                    <>
                      <AnnotRange label="横向间距" min={0} max={400} value={effWmGapX} onChange={(v) => applyWm({ gapX: v })} />
                      <AnnotRange label="纵向间距" min={0} max={400} value={effWmGapY} onChange={(v) => applyWm({ gapY: v })} />
                    </>
                  )}
                </>
              )}
              onSelectLayer={selectWmLayer}
              onAddLayer={() => addWmLayer()}
              onRemoveLayer={removeWmLayer}
              onClearAll={clearWmLayers}
              onApply={(patch: WmPanelPatch) => applyWm(patch)}
              onChooseAsset={(value) => void chooseWmAsset(value)}
            />
          )}
        </div>
      )}

      {/* 右键属性面板：与截图标注共用 AnnotPanel，跟随鼠标出现、拖标题可移动 */}
      {annotating && ctxPos && (
        <AnnotPanel
          title={L(drawTools.find((t) => t.id === tool)?.zh ?? "属性", "Properties")}
          pos={ctxPos}
          onDelete={
            sel == null
              ? undefined
              : () => {
                  commitShapes(shapesRef.current.filter((_, i) => i !== sel));
                  setCtxPos(null);
                }
          }
          deleteLabel="删除本层"
          width={252}
          onMove={(next) => {
            // 拖动也钳在窗口内：拖到边上不会把面板"拖丢"
            const r = rootRef.current?.getBoundingClientRect();
            const vb = { w: r?.width ?? window.innerWidth, h: r?.height ?? window.innerHeight };
            const w = PANEL_W;
            const h = Math.min(vb.h - 8, 340);
            setCtxPos({
              x: Math.round(Math.max(2, Math.min(next.x, vb.w - w - 2))),
              y: Math.round(Math.max(2, Math.min(next.y, vb.h - h - 2))),
            });
          }}
          onClose={() => setCtxPos(null)}
        >
          <div className="an-group">
            <div className="an-group-head">
              <span className="an-group-title">颜色</span>
            </div>
            <AnnotSwatches colors={ANNOT_COLORS} value={color} onChange={setColor} />
          </div>
          <div className="an-sep" />
          <div className="an-group">
            <div className="an-group-head">
              <span className="an-group-title">粗细</span>
            </div>
            <AnnotSeg
              options={ANNOT_STROKES.map((w) => ({ value: w, label: `${w}px` }))}
              value={stroke}
              onChange={setStroke}
            />
          </div>
          <div className="an-sep" />
          <div className="an-group">
            <div className="an-group-head">
              <span className="an-group-title">操作</span>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" className="an-btn" style={{ flex: 1 }} onClick={undo} disabled={histIdx <= 0}>
                撤销
              </button>
              <button type="button" className="an-btn" style={{ flex: 1 }} onClick={() => setCtxPos(null)}>
                关闭
              </button>
            </div>
          </div>
        </AnnotPanel>
      )}

    </div>
  );
}


