import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { api, toLocalUrl } from "../../lib/api";
import SelectField from "../../components/SelectField";
import { useI18nStore } from "../../store/i18n";
import type { OcrDoc, PinBounds, PinInfo, SnapRect, SnapTargets } from "../../types";
import {
  DEFAULT_TEXT_STYLE,
  TEXT_SIZE,
  drawSelection,
  drawShapes,
  drawWatermark,
  hitHandle,
  hitTestShape,
  moveShape,
  resizeShape,
  type Bounds,
  type Shape,
  type WatermarkSpec,
} from "../shot/annot";
import { mixedFontCss } from "../../lib/shotFonts";
import "../../styles/pin.css";

/** 与后端 PIN_MIN_WIDTH_LOGICAL / PIN_PAD_LOGICAL 保持一致（逻辑像素） */
const MIN_WIDTH_LOGICAL = 64;
const MAX_WIDTH_LOGICAL = 6000;
/** 鼠标靠近图片边框多少逻辑像素内开始命中等比缩放 */
const EDGE_HIT_LOGICAL = 6;
/** R5 软磁吸阈值（逻辑像素） */
const SNAP_LOGICAL = 8;

/** 标注工具集（与截图覆盖层保持一致，另加 OCR） */
type Tool =
  | "select"
  | "pen"
  | "rect"
  | "ellipse"
  | "arrow"
  | "text"
  | "mosaic"
  | "watermark"
  | "ocr";
type DrawTool = "pen" | "rect" | "ellipse" | "arrow" | "mosaic" | "ocr";

const ANNOT_COLORS = ["#ff3b30", "#ffcc00", "#34c759", "#0a84ff", "#af52de", "#ffffff", "#111827"];
const ANNOT_STROKES = [2, 3, 5, 8];

/** 水印默认参数（与截图覆盖层一致的观感） */
const WM_DEFAULTS = {
  text: "InfoCard",
  size: 28,
  color: "#808080",
  alpha: 0.18,
  angle: 30,
  gapX: 120,
  gapY: 80,
  mode: "tile" as "tile" | "single",
};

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
function ToolIcon({ name }: { name: Tool | "undo" | "redo" | "check" | "x" | "trash" | "grip" }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {name === "select" && <path d="M5 3l6.5 16 2.3-6.2 6.2-2.3L5 3z" />}
      {name === "pen" && (
        <>
          <path d="M4 20l4.2-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20z" />
          <path d="M13.5 6.5l3 3" />
        </>
      )}
      {name === "rect" && <rect x="4" y="5" width="16" height="14" rx="1.5" />}
      {name === "ellipse" && <circle cx="12" cy="12" r="8" />}
      {name === "arrow" && (
        <>
          <path d="M5 19L19 5" />
          <path d="M11 5h8v8" />
        </>
      )}
      {name === "text" && (
        <>
          <path d="M5 6V4h14v2" />
          <path d="M12 4v16" />
          <path d="M9 20h6" />
        </>
      )}
      {name === "mosaic" && (
        <>
          <rect x="4" y="4" width="7" height="7" />
          <rect x="13" y="4" width="7" height="7" />
          <rect x="4" y="13" width="7" height="7" />
          <rect x="13" y="13" width="7" height="7" />
        </>
      )}
      {name === "watermark" && (
        <>
          <path d="M12 3s6 6.2 6 10.2A6 6 0 0 1 6 13.2C6 9.2 12 3 12 3z" />
          <path d="M9.5 13.5a2.5 2.5 0 0 0 2.5 2.5" />
        </>
      )}
      {name === "ocr" && (
        <>
          <path d="M4 8V5h3M17 5h3v3M20 16v3h-3M7 19H4v-3" />
          <path d="M8 9h3M8 12h8M8 15h5" />
        </>
      )}
      {name === "undo" && (
        <>
          <path d="M8 8L3 12l5 4" />
          <path d="M3 12h10a5 5 0 0 1 5 5v1" />
        </>
      )}
      {name === "redo" && (
        <>
          <path d="M16 8l5 4-5 4" />
          <path d="M21 12H11a5 5 0 0 0-5 5v1" />
        </>
      )}
      {name === "check" && <path d="M5 12.5l4.5 4.5L19 7.5" />}
      {name === "x" && <path d="M6 6l12 12M18 6L6 18" />}
      {name === "trash" && (
        <>
          <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />
        </>
      )}
      {name === "grip" && (
        <>
          <circle cx="9" cy="7" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="15" cy="7" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="9" cy="12" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="15" cy="12" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="9" cy="17" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="15" cy="17" r="1.1" fill="currentColor" stroke="none" />
        </>
      )}
    </svg>
  );
}

/** 最近吸附线：返回使窗口图像边缘对齐所需的位移（物理像素） */
function snapDelta(
  rect: { x: number; y: number; w: number; h: number },
  targets: SnapTargets,
  threshold: number,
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
  const pushRect = (r: SnapRect) => {
    tgtX.push(r.x, r.x + r.w / 2, r.x + r.w);
    tgtY.push(r.y, r.y + r.h / 2, r.y + r.h);
  };
  for (const r of targets.pins) pushRect(r);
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
  const [ocrRect, setOcrRect] = useState<Bounds | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);
  /** 大模型 OCR：贴图创建后自动识别，结果缓存供右键查看；进度条贴边显示 */
  const [vlmDoc, setVlmDoc] = useState<OcrDoc | null>(null);
  const [vlmBusy, setVlmBusy] = useState(false);
  const [vlmProgress, setVlmProgress] = useState<{ stage: string; progress: number } | null>(null);
  const vlmDocRef = useRef<OcrDoc | null>(null);
  const vlmPathRef = useRef<string>("");
  /** 图上可选文本层：VLM 文本按行对齐到 det 检测框，用户可直接框选复制 */
  const [textLayer, setTextLayer] = useState<{ text: string; x: number; y: number; w: number; h: number }[]>([]);
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; value: string } | null>(null);
  /** Esc 取消文字输入时置位，避免随后 blur 又把它提交 */
  const textCancelRef = useRef(false);
  const textDraftRef = useRef<{ x: number; y: number; value: string } | null>(null);
  const [histIdx, setHistIdx] = useState(0);
  const [histLen, setHistLen] = useState(1);
  const [imgReady, setImgReady] = useState(false);
  const [canvasSize, setCanvasSize] = useState({ w: 0, h: 0 });
  /** 水印参数（贴图里只有一层水印，参数随工具面板实时生效） */
  // 默认无水印：右键“标注”只进入标注工具，点“水印”才启用默认文字。
  const [wmText, setWmText] = useState("");
  const [wmSize, setWmSize] = useState(WM_DEFAULTS.size);
  const [wmColor, setWmColor] = useState(WM_DEFAULTS.color);
  const [wmAlpha, setWmAlpha] = useState(WM_DEFAULTS.alpha);
  const [wmAngle, setWmAngle] = useState(WM_DEFAULTS.angle);
  const [wmMode, setWmMode] = useState<"tile" | "single">(WM_DEFAULTS.mode);
  const [wmOffset, setWmOffset] = useState({ x: 0, y: 0 });

  const rootRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  /** 标注工具坞：位于图片区域之外，高度变化时同步扩展/收缩窗口，图片显示尺寸保持不变 */
  const dockRef = useRef<HTMLDivElement>(null);
  /** 上一次工具坞高度（物理像素），用于计算窗口高度增量 */
  const dockHeightRef = useRef(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const baseImgRef = useRef<HTMLImageElement>(null);
  /** 马赛克底图：与截图一样用 fetch+createImageBitmap 得到同源位图，
   *  直接用 asset.localhost 的 <img> 采样会污染 canvas，导致保存标注 toDataURL 抛 SecurityError */
  const mosaicBitmapRef = useRef<ImageBitmap | null>(null);
  const [bitmapTick, setBitmapTick] = useState(0);
  const boundsRef = useRef<PinBounds | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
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
  const wmTextRef = useRef(wmText);
  wmTextRef.current = wmText;

  const dpr = () => window.devicePixelRatio || 1;

  const showStatus = useCallback((msg: string) => {
    setStatus(msg);
    if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = window.setTimeout(() => setStatus(""), 1800);
  }, []);

  const shownSrc = annotating && annotationBase ? annotationBase : info?.path ?? "";

  const flushBounds = useCallback(() => {
    rafRef.current = null;
    const b = pendingRef.current;
    pendingRef.current = null;
    if (!b) return;
    void api.setPinBounds(label, b).catch(() => {});
  }, [label]);

  const scheduleBounds = useCallback(
    (b: PinBounds) => {
      // 标注态缩放窗口时，标注内容/文字/水印相位同步等比缩放，
      // 否则图片变大后标注仍停在原来的 CSS 坐标上，会与画面错位。
      const prev = boundsRef.current;
      if (prev && annotatingRef.current && dockHeightRef.current > 0) {
        const pad = (info?.pad ?? 3) * dpr();
        const prevW = Math.max(1, prev.width - pad * 2);
        const nextW = Math.max(1, b.width - pad * 2);
        const k = nextW / prevW;
        if (Math.abs(k - 1) > 0.0005) {
          const scaled = shapesRef.current.map((s) => scaleShapeForZoom(s, k));
          shapesRef.current = scaled;
          setShapes(scaled);
          historyRef.current = historyRef.current.map((h) => h.map((s) => scaleShapeForZoom(s, k)));
          setDraft((d) => (d ? scaleShapeForZoom(d, k) : d));
          setOcrRect((r) => (r ? { ...r, x: r.x * k, y: r.y * k, w: r.w * k, h: r.h * k } : r));
          setWmOffset((o) => ({ x: o.x * k, y: o.y * k }));
        }
      }
      boundsRef.current = b;
      pendingRef.current = b;
      if (rafRef.current == null) rafRef.current = requestAnimationFrame(flushBounds);
    },
    [flushBounds, info?.pad],
  );

  /** 退出标注：收回为工具坞增加的窗口高度，图片保持用户当前缩放尺寸 */
  const shrinkDock = useCallback(() => {
    const h = dockHeightRef.current;
    dockHeightRef.current = 0;
    if (!h) return;
    const b = boundsRef.current;
    if (!b) return;
    scheduleBounds({ ...b, height: Math.max(1, b.height - h) });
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
      setAnnotating(true);
    },
    [info, resetAnnotationState],
  );

  const cancelAnnotation = useCallback(() => {
    setAnnotating(false);
    setAnnotationBase(null);
    resetAnnotationState();
    setTool("select");
    shrinkDock();
  }, [resetAnnotationState, shrinkDock]);

  /** 用 det 框 + VLM 文本构建图上可选文本层（det 只负责定位，文本全来自大模型）。 */
  const buildTextLayer = useCallback(async (path: string, doc: OcrDoc) => {
    try {
      const res = await fetch(toLocalUrl(path));
      const blob = await res.blob();
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result));
        fr.onerror = () => reject(fr.error);
        fr.readAsDataURL(blob);
      });
      const boxes = await api.ocrDetBoxes(dataUrl);
      if (!boxes.length || !doc.text) return;
      const el = baseImgRef.current;
      const natW = el?.naturalWidth ?? 0;
      const dispW = el?.clientWidth ?? 0;
      if (!natW || !dispW) return;
      const scale = dispW / natW; // 物理像素 → 显示像素
      // VLM 文本按行拆分，去掉 Markdown 语法标记，按阅读顺序对齐到 det 框
      const rawLines = doc.text
        .split(/\r?\n/)
        .filter((l) => !/^\s*```/.test(l)) // 去掉 Markdown 代码围栏
        .map((l) => l.replace(/^\s*[|#>\-*]+\s*/, "").replace(/\s*\|\s*$/, "").trim())
        .filter(Boolean);
      if (!rawLines.length) return;
      const layer = boxes.map((b, i) => ({
        text: rawLines[i] ?? "",
        x: b.x * scale,
        y: b.y * scale,
        w: b.w * scale,
        h: b.h * scale,
      }));
      setTextLayer(layer);
    } catch {
      /* 文本层失败不影响结果窗口与缓存 */
    }
  }, []);

  /** 大模型 OCR：静默识别当前贴图，结果缓存；同一张图不重复识别。返回缓存或新结果。 */
  const runVlm = useCallback(
    async (openWindow: boolean): Promise<OcrDoc | null> => {
      const path = info?.path ?? "";
      if (!path) return null;
      if (!openWindow && vlmDocRef.current && vlmPathRef.current === path) {
        return vlmDocRef.current;
      }
      if (vlmBusy) return vlmDocRef.current;
      setVlmBusy(true);
      setVlmProgress({ stage: "准备识别", progress: 2 });
      try {
        const doc = await api.ocrVlmRecognize(path, "faithful");
        vlmDocRef.current = doc;
        vlmPathRef.current = path;
        setVlmDoc(doc);
        if (openWindow && doc.text) await api.ocrOpenResult(doc);
        // 后台补建图上可选文本层（不阻塞窗口显示）
        void buildTextLayer(path, doc);
        return doc;
      } catch (e) {
        if (openWindow) showStatus(`OCR 识别失败：${String(e)}`);
        return vlmDocRef.current;
      } finally {
        setVlmBusy(false);
        setVlmProgress(null);
      }
    },
    [info, vlmBusy, showStatus, buildTextLayer],
  );

  /** 贴图加载完成（info.path 变化）后自动后台识别一次，不弹窗。 */
  const autoVlmPathRef = useRef<string>("");
  const runVlmRef = useRef(runVlm);
  runVlmRef.current = runVlm;
  useEffect(() => {
    const path = info?.path ?? "";
    if (!path || path === autoVlmPathRef.current) return;
    autoVlmPathRef.current = path;
    setVlmDoc(null);
    vlmDocRef.current = null;
    // 等图片真正显示后再识别，避免抢占贴图显示时序
    const timer = window.setTimeout(() => void runVlmRef.current(false), 700);
    return () => window.clearTimeout(timer);
  }, [info?.path]);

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
          // “标注”只进入标注工具；只有“水印”才铺默认水印文字。
          if (a.tool === "watermark" && !wmTextRef.current.trim()) setWmText(WM_DEFAULTS.text);
          enterAnnotation(a.tool === "watermark" ? "watermark" : "select");
        } else if (a.action === "opacity" && typeof a.value === "number") {
          setOpacity(Math.min(1, Math.max(0, a.value)));
        } else if (a.action === "ocr-open") {
          // 右键 OCR：打开结果窗口。若已有缓存直接显示，否则现场识别（带进度）。
          void runVlmRef.current(true);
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

  const wmSpec = useCallback(
    (): WatermarkSpec => ({
      text: wmText,
      size: wmSize,
      color: wmColor,
      alpha: wmAlpha,
      angle: wmAngle,
      gapX: WM_DEFAULTS.gapX,
      gapY: WM_DEFAULTS.gapY,
      mode: wmMode,
      offsetX: wmOffset.x,
      offsetY: wmOffset.y,
    }),
    [wmText, wmSize, wmColor, wmAlpha, wmAngle, wmMode, wmOffset],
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
    if (wmText.trim()) drawWatermark(ctx, wmSpec(), { x: 0, y: 0, w: cw, h: ch });
    if (sel != null && shapes[sel]) drawSelection(ctx, shapes[sel]);
    if (ocrRect && (ocrRect.w > 1 || ocrRect.h > 1)) {
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "rgba(10, 132, 255, 0.95)";
      ctx.strokeRect(ocrRect.x + 0.5, ocrRect.y + 0.5, ocrRect.w, ocrRect.h);
      ctx.setLineDash([]);
      ctx.restore();
    }
  }, [annotating, canvasSize, shapes, draft, sel, ocrRect, imgReady, wmText, wmSpec, bitmapTick]);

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

  // 滚轮缩放：标注态同样可用；标注内容在 scheduleBounds 中按比例跟随。
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const b = boundsRef.current;
      if (!b) return;
      const scale = dpr();
      const pad = (info?.pad ?? 3) * scale;
      const dock = annotatingRef.current ? dockHeightRef.current : 0;
      const imgW = Math.max(1, b.width - pad * 2);
      const imgH = Math.max(1, b.height - pad * 2 - dock);
      const factor = Math.exp(-e.deltaY * 0.0015);
      const min = MIN_WIDTH_LOGICAL * scale;
      const max = MAX_WIDTH_LOGICAL * scale;
      const nextImgW = Math.min(max, Math.max(min, imgW * factor));
      const nextImgH = nextImgW * (imgH / imgW);
      const width = nextImgW + pad * 2;
      const height = nextImgH + pad * 2 + dock;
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
    if (e.button !== 0) return;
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
      if (kind === "drag") {
        // R5：拖动开始后异步取磁吸目标；取不到就不吸附，不影响拖动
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
    // 浮层（工具条/面板/文字输入）自己处理事件
    if (target.closest(".pin-float, .pin-text-input, .pin-grip")) return;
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
      return;
    }
    if (tool === "watermark") {
      wmRef.current = {
        pointerId: e.pointerId,
        startX: p.x,
        startY: p.y,
        ox: wmOffset.x,
        oy: wmOffset.y,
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
    else next = { kind: "mosaic", x: p.x, y: p.y, w: 0, h: 0, block: 9, mode: "mosaic" };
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
      setWmOffset({ x: wg.ox + (p.x - wg.startX), y: wg.oy + (p.y - wg.startY) });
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
    if (wmText.trim()) drawWatermark(ctx, wmSpec(), { x: 0, y: 0, w: cw, h: ch });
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
  }, [info, label, shownSrc, wmText, wmSpec, resetAnnotationState, shrinkDock, showStatus, L]);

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
        const doc = await api.ocrDataUrlDoc(data, "auto");
        await api.ocrOpenResult(doc);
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
    if (annotating) {
      if (moveRef.current || drawRef.current || ocrRef.current || wmRef.current) {
        onCanvasPointerMove(e);
        return;
      }
      const edgeCursor = tool === "select" ? "" : "crosshair";
      setCursor((prev) => (prev === edgeCursor ? prev : edgeCursor));
      return;
    }
    const g = gestureRef.current;
    if (!g || e.pointerId !== g.pointerId) {
      if (!g) {
        const edge = hitEdge(e.clientX, e.clientY);
        const next = edge ? cursorForEdge(edge) : "";
        setCursor((prev) => (prev === next ? prev : next));
      }
      return;
    }
    const scale = dpr();
    const dx = (e.screenX - g.startScreenX) * scale;
    const dy = (e.screenY - g.startScreenY) * scale;
    if (!g.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    g.moved = true;
    const { start, edge } = g;
    if (g.kind === "drag") {
      let next: PinBounds = { x: start.x + dx, y: start.y + dy, width: start.width, height: start.height };
      // R5：Alt 全程关闭吸附；否则按图像边缘（而非阴影留白）做 8 逻辑像素软吸附
      if (!e.altKey && g.snap) {
        const pad = (info?.pad ?? 3) * scale;
        const dock = annotatingRef.current ? dockHeightRef.current : 0;
        const visual = {
          x: next.x + pad,
          y: next.y + pad,
          w: Math.max(1, next.width - pad * 2),
          h: Math.max(1, next.height - pad * 2 - dock),
        };
        const d = snapDelta(visual, g.snap, SNAP_LOGICAL * scale);
        next = { ...next, x: next.x + d.dx, y: next.y + d.dy };
      }
      scheduleBounds(next);
      return;
    }
    if (!edge) return;
    // 拖哪条边就以对侧图片边为锚点等比缩放；角上同时命中两条边时取相对变化更大的一轴。
    // 计算始终基于图片区（扣除 pad 与工具坞高度），工具坞不会参与/干扰缩放。
    const pad = (info?.pad ?? 3) * scale;
    const dock = annotatingRef.current ? dockHeightRef.current : 0;
    const imgW = Math.max(1, start.width - pad * 2);
    const imgH = Math.max(1, start.height - pad * 2 - dock);
    const dW = (edge.left ? -dx : 0) + (edge.right ? dx : 0);
    const dH = (edge.top ? -dy : 0) + (edge.bottom ? dy : 0);
    const min = MIN_WIDTH_LOGICAL * scale;
    const max = MAX_WIDTH_LOGICAL * scale;
    let s: number;
    if (dW !== 0 && dH !== 0) {
      s =
        Math.abs(dW) / imgW >= Math.abs(dH) / imgH
          ? (imgW + dW) / imgW
          : (imgH + dH) / imgH;
    } else if (dW !== 0) {
      s = (imgW + dW) / imgW;
    } else if (dH !== 0) {
      s = (imgH + dH) / imgH;
    } else {
      return;
    }
    const nextImgW = Math.min(max, Math.max(min, imgW * s));
    const nextImgH = nextImgW * (imgH / imgW);
    const width = nextImgW + pad * 2;
    const height = nextImgH + pad * 2 + dock;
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
  };

  const close = () => void api.closePin(label).catch(() => {});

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

  return (
    <div
      ref={rootRef}
      className={`pin-root${annotating ? " annotating" : ""}`}
      style={cursor ? { cursor } : undefined}
      onPointerDown={onRootPointerDown}
      onPointerMove={onRootPointerMove}
      onPointerUp={onRootPointerUp}
      onPointerCancel={onRootPointerUp}
      onDoubleClick={(e) => {
        if (annotating) return;
        e.preventDefault();
        close();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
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
        {!annotating && textLayer.length > 0 && (
          <div className="pin-text-layer" aria-label="可选文字层">
            {textLayer.map((ln, i) =>
              ln.text ? (
                <span
                  key={i}
                  className="pin-text-line"
                  style={{ left: ln.x, top: ln.y, width: ln.w, height: ln.h }}
                >
                  {ln.text}
                </span>
              ) : null,
            )}
          </div>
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
          <div className="pin-float pin-toolbar" onPointerDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="pin-grip"
              title={"拖动窗口"}
              onPointerDown={(e) => {
                e.stopPropagation();
                beginWindowGesture("drag", undefined, e);
              }}
            >
              <ToolIcon name="grip" />
            </button>
            {drawTools.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`pin-tool${tool === t.id ? " active" : ""}`}
                title={L(t.zh, t.en)}
                aria-label={L(t.zh, t.en)}
                disabled={ocrBusy && t.id === "ocr"}
                onClick={() => {
                  setTextDraft(null);
                  setOcrRect(null);
                  // 从工具栏点“水印”与右键菜单“水印”同源：首次启用补默认文字，
                  // 否则面板里的大小/透明度/角度即便能调也看不到任何效果。
                  if (t.id === "watermark" && !wmTextRef.current.trim()) {
                    setWmText(WM_DEFAULTS.text);
                  }
                  setTool(t.id);
                  setSel(null);
                }}
              >
                <ToolIcon name={t.id} />
              </button>
            ))}
            <span className="pin-tool-sep" />
            <button
              type="button"
              className="pin-tool"
              title={"撤销"}
              disabled={histIdx <= 0}
              onClick={undo}
            >
              <ToolIcon name="undo" />
            </button>
            <button
              type="button"
              className="pin-tool"
              title={"重做"}
              disabled={histIdx >= histLen - 1}
              onClick={redo}
            >
              <ToolIcon name="redo" />
            </button>
            <button
              type="button"
              className="pin-tool"
              title={"删除选中"}
              disabled={sel == null}
              onClick={() => {
                if (sel == null) return;
                commitShapes(shapesRef.current.filter((_, i) => i !== sel));
              }}
            >
              <ToolIcon name="trash" />
            </button>
            <span className="pin-tool-sep" />
            <button
              type="button"
              className="pin-tool pin-ok"
              title={"保存标注"}
              onClick={() => void bakeAnnotation()}
            >
              <ToolIcon name="check" />
            </button>
            <button
              type="button"
              className="pin-tool pin-cancel"
              title={"放弃标注"}
              onClick={cancelAnnotation}
            >
              <ToolIcon name="x" />
            </button>
          </div>

          {showStyleBar && (
            <div className="pin-float pin-stylebar" onPointerDown={(e) => e.stopPropagation()}>
              {ANNOT_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`pin-swatch${color === c ? " active" : ""}`}
                  style={{ background: c }}
                  title={c}
                  onClick={() => setColor(c)}
                />
              ))}
              <span className="pin-tool-sep" />
              {ANNOT_STROKES.map((w) => (
                <button
                  key={w}
                  type="button"
                  className={`pin-stroke${stroke === w ? " active" : ""}`}
                  title={`${w}px`}
                  onClick={() => setStroke(w)}
                >
                  <span style={{ width: w + 2, height: w + 2 }} />
                </button>
              ))}
            </div>
          )}

          {tool === "watermark" && (
            <div className="pin-float pin-wm-panel" onPointerDown={(e) => e.stopPropagation()}>
              <div className="pin-wm-row">
                <span>{"文字"}</span>
                <input
                  className="pin-wm-text"
                  value={wmText}
                  onChange={(e) => setWmText(e.target.value)}
                  placeholder="InfoCard"
                />
              </div>
              <div className="pin-wm-row">
                <span>{"大小"}</span>
                <input
                  type="range"
                  min={8}
                  max={160}
                  value={wmSize}
                  onChange={(e) => setWmSize(Number(e.target.value))}
                />
                <em>{wmSize}</em>
              </div>
              <div className="pin-wm-row">
                <span>{"透明度"}</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(wmAlpha * 100)}
                  onChange={(e) => setWmAlpha(Number(e.target.value) / 100)}
                />
                <em>{Math.round(wmAlpha * 100)}%</em>
              </div>
              <div className="pin-wm-row">
                <span>{"角度"}</span>
                <input
                  type="range"
                  min={-90}
                  max={90}
                  value={wmAngle}
                  onChange={(e) => setWmAngle(Number(e.target.value))}
                />
                <em>{wmAngle}°</em>
              </div>
              <div className="pin-wm-row">
                <span>{"颜色"}</span>
                <input type="color" value={wmColor} onChange={(e) => setWmColor(e.target.value)} />
                <span className="pin-tool-sep" />
                <SelectField
                  className="pin-wm-select"
                  value={wmMode}
                  onChange={(value) => setWmMode(value === "single" ? "single" : "tile")}
                  ariaLabel="水印模式"
                  variant="shot"
                  options={[{ value: "tile", label: "平铺" }, { value: "single", label: "单个" }]}
                />
              </div>
              <div className="pin-wm-hint">
                {"拖动画布移动水印，滚轮不缩放"}
              </div>
            </div>
          )}
        </div>
      )}

    </div>
  );
}
