import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import ReactCrop, { type PercentCrop, type PixelCrop } from "react-image-crop";
import "react-image-crop/dist/ReactCrop.css";
import { listen } from "@tauri-apps/api/event";
import { api, toLocalUrl } from "../../lib/api";
import { locateFrameInCanvas } from "./longStitch";
import { isUsableDoc, readCache, vlmCacheKey, writeCache } from "../../lib/ocr-cache";
import { useI18nStore } from "../../store/i18n";
import { normalizeDefaultWatermarkId } from "../../lib/watermark-builtin";
import { DEFAULT_ANNOTATION } from "../../store/theme";
import type { ShotInit, ShotWindowInfo, WatermarkAsset } from "../../types";
import { setAnnotationFontFamily } from "./annot";
import "./shot.css";
import Annotator, { type AnnotatorHandle } from "../../components/annotation/Annotator";
import { AnnotSep, AnnotToolButton } from "../../components/annotation/annot-ui";
import {
  DEFAULT_MIXED,
  ensureFontsLoaded,
  mixedFontCss,
  setMixedFonts,
} from "../../lib/shotFonts";


const FULL: PercentCrop = { unit: "%", x: 0, y: 0, width: 100, height: 100 };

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




/** 十六进制色 → "r, g, b"（给 CSS rgba() 用） */
function hexToRgbTriple(hex: string, fallback: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

type BitmapEntry = { path: string; bitmap: ImageBitmap };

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


/* 数值行统一走 components/annotation/annot-ui.tsx 的 AnnotRangeInput
   （滑块 + 手填数字、无上限时行程自动增长），这里不再另留一套封装 */

export default function ShotPage() {
  const t = useI18nStore((s) => s.t);

  const annotation = DEFAULT_ANNOTATION;

  const [init, setInit] = useState<ShotInit | null>(null);
  const [src, setSrc] = useState("");
  const [crop, setCrop] = useState<PixelCrop>();
  const [pct, setPct] = useState<PercentCrop | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sizePos, setSizePos] = useState<{ left: number; top: number } | null>(null);
  /** 尺寸胶囊是否退化到选区内（此时用半透明磨砂底，保证不遮挡框内画面） */
  const [sizeInside, setSizeInside] = useState(false);
  const [cursor, setCursor] = useState("default");
  const [wmAssets, setWmAssets] = useState<WatermarkAsset[]>([]);
  /** 设置里选择的默认水印资源 id（空 = 内置带副标徽标，见 normalizeDefaultWatermarkId） */
  const [defaultWmId, setDefaultWmId] = useState("");
  /** 设置里选择的默认水印模式（tile = 文档式平铺 / single = 单独一个） */
  const [defaultWmMode, setDefaultWmMode] = useState<"tile" | "single">("tile");
  const [windowRects, setWindowRects] = useState<WinCssRect[]>([]);
  /** 显示器矩形：悬停桌面时按光标所在屏幕与屏幕位置高亮（含/不含任务栏、或只有任务栏） */
  const [monitorRects, setMonitorRects] = useState<MonCssRect[]>([]);
  const [hoverPick, setHoverPick] = useState<HoverPick | null>(null);
  /** 整窗/内容区识别模式（Tab 切换） */
  const [pickMode, setPickMode] = useState<PickMode>("auto");
  const [bitmapTick, setBitmapTick] = useState(0);
  /** 底图就绪后才淡入覆盖层内容，消除激活瞬间的黑屏/空白闪烁 */
  const [frameVisible, setFrameVisible] = useState(false);
  const srcRef = useRef("");
  const initRef = useRef<ShotInit | null>(null);
  const readyPathRef = useRef("");
  const imgRef = useRef<HTMLImageElement | null>(null);
  const windowRectsKeyRef = useRef("");
  /** 窗口识别请求节流：key = 本次请求的会话+视口，at = 上次发起时间（毫秒） */
  const windowLoadRef = useRef<{ key: string; at: number }>({ key: "", at: 0 });
  /** 桌面识别用的显示器矩形（ref 供事件回调同步读取） */
  const monitorRectsRef = useRef<MonCssRect[]>([]);
  /** 最近一次指针位置：模式变化后就地重算高亮 */
  const pointerPosRef = useRef<{ x: number; y: number } | null>(null);
  /** 激活瞬间的光标位置（物理像素），用户未移动鼠标时也能立刻高亮光标下窗口 */
  const cursorPhysRef = useRef<{ x: number; y: number } | null>(null);
  const sizeRef = useRef<HTMLDivElement | null>(null);
  /** 独立标注工具（唯一实现）：截图页只做宿主 */
  const annotatorRef = useRef<AnnotatorHandle | null>(null);
  const cancelingRef = useRef(false);
  const cropRef = useRef<PixelCrop | undefined>(undefined);
  const cropReadyRef = useRef(false);
  const winClickRef = useRef<{ id: number; sx: number; sy: number; moved: boolean } | null>(null);
  const bitmapRef = useRef<BitmapEntry | null>(null);
  const shotRootRef = useRef<HTMLDivElement | null>(null);
  const bitmapPromiseRef = useRef<{ path: string; promise: Promise<BitmapEntry> } | null>(null);

  /** 长截图：采集态 / 是否已框选 / 长图实际物理高度 */
  const [longMode, setLongMode] = useState(false);
  const [longReady, setLongReady] = useState(false);
  const [longHeight, setLongHeight] = useState(0);
  /** 长截图实时预览（纯预览，不带按钮；直接画在截图覆盖层里，保证一定可见） */
  const [longPreviewUrl, setLongPreviewUrl] = useState("");
  const [longPreviewPx, setLongPreviewPx] = useState(0);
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
    setCursor("default");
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
    windowLoadRef.current = { key: "", at: 0 };
    pointerPosRef.current = null;
    cursorPhysRef.current = null;
    setHoverPick(null);
    setPickMode("auto");
    winClickRef.current = null;
    srcRef.current = "";
    setInit(null);
    setSrc("");
    setCrop(undefined);
    setPct(null);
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
      cursorPhysRef.current =
        typeof next.cursor_x === "number" && typeof next.cursor_y === "number"
          ? { x: next.cursor_x, y: next.cursor_y }
          : null;
      srcRef.current = frameSource(next, true);
      setInit(next);
      setSrc(srcRef.current);
    },
    [frameSource, resetLocal],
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
    // 冻结帧（事件通道丢失 / 渲染器挂起后恢复），主动补拉一次，避免「空白覆盖层 + spinner」。
    const unShown = listen("shot-shown", () => {
      const el = imgRef.current;
      const imgReady = !!initRef.current && !!el && el.complete && el.naturalWidth > 0;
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

  // 标注字体：默认按字符混合；字体就绪后强制重绘一次，避免用回退字体测量
  useEffect(() => {
    let cancelled = false;
    void ensureFontsLoaded().then(() => {
      if (cancelled) return;
      setMixedFonts(DEFAULT_MIXED);
      setAnnotationFontFamily(mixedFontCss());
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
    annotatorRef.current?.commitText();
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
    let failed = false;
    try {
      const sel = layerCssRect(pctRef.current, vw, vh);
      const hasSel = !!pctRef.current && pctRef.current.width > 0.1 && pctRef.current.height > 0.1;
      const hasAnno = !!annotatorRef.current?.hasAnnotations();
      // 快路径：没有标注、没有水印 → 后端直接按选区裁剪，省一次前端合成与 PNG 编码
      if (action === "copy" && !hasAnno && !longCanvasRef.current) {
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
      // 长截图：长图当底图，标注沿用 CSS 坐标；多出来的高度向上补进结果区
      const longCv = longCanvasRef.current;
      const baseBmp: CanvasImageSource = longCv && longBaseRef.current.w > 0 ? longCv : bmp;
      const baseW = longCv ? longCv.width : bmp.width;
      const baseH = longCv ? longCv.height : bmp.height;
      const yShift = longCv ? Math.max(0, longCv.height - longBaseRef.current.h) : 0;
      // 长截图这里取"可视屏以上那一段也算进来"，其余情况就是选区本身
      const box = yShift > 0
        ? { x: sel.x, y: sel.y - yShift / K, w: sel.w, h: sel.h + yShift / K }
        : sel;
      // 合成全部交给标注工具：底图 + 标注 + 水印，一次调用
      const cv = annotatorRef.current?.bakeRect(box, {
        bitmap: baseBmp,
        bmpW: baseW,
        bmpH: baseH,
        baseViewportY: 0,
      });
      if (!cv) throw new Error("canvas unavailable");
      const cw = cv.width;
      const ch = cv.height;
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
      failed = true;
      setError(String(e));
      void api.logLine(`[shot-ui] finish error: ${String(e)} (${marks.join(" ")})`).catch(() => {});
    } finally {
      window.clearTimeout(watchdog);
      watchdog = 0;
      if (ownsBitmap) bmp?.close();
      // 无条件复位：成功路径若 initRef 已被替换（resetLocal 未执行），
      // busy 卡 true 会让之后所有 cancel 被守卫静默拦下
      setBusy(false);
      // 2026-12-28：正常成功的逐次耗时不再写入运行日志；只有慢到可能影响体验（>2s）才留一条线索。
      const total = Math.round(performance.now() - t0);
      if (!failed && total > 2000) {
        void api
          .logLine(`[shot-ui] finish slow ${action} ${marks.join(" ")} total=${total}`)
          .catch(() => {});
      }
    }
  }, [busy, releaseSourcePixels, resetLocal]);

  // 全局 Enter 完成兜底：穿透期间键盘焦点在底层窗口，shot WebView 收不到 Enter，
  // 由 Rust 全局 hook 检测后 emit long-finish，这里用 ref 调用最新 finish。
  const finishRef = useRef(finish);
  finishRef.current = finish;
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;

  // 尺寸胶囊落位：优先放选区外侧（上 → 下 → 右 → 左），保证不压住框选内容；
  // 四周都被屏幕边缘占满时，才退回框内，并切到半透明磨砂底（.is-inside）。
  useLayoutEffect(() => {
    const label = sizeRef.current;
    const ready = crop && pct && pct.width > 0.1 && pct.height > 0.1;
    if (!label || !ready) {
      setSizePos(null);
      setSizeInside(false);
      return;
    }
    const m = 8;
    const sg = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const sw = label.offsetWidth;
    const sh = label.offsetHeight;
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
      if (inView(c.x, c.y)) {
        next = { left: Math.round(c.x), top: Math.round(c.y) };
        break;
      }
    }
    if (next) {
      setSizeInside(false);
    } else {
      next = {
        left: Math.round(Math.max(m, Math.min(crop.x + 6, vw - sw - m))),
        top: Math.round(Math.max(m, Math.min(crop.y + 6, vh - sh - m))),
      };
      setSizeInside(true);
    }
    setSizePos((prev) =>
      prev && Math.abs(prev.left - next!.left) < 1 && Math.abs(prev.top - next!.top) < 1
        ? prev
        : next,
    );
  }, [crop, pct]);

  // 键盘：Enter 完成截图并写剪贴板（焦点在任何控件上也生效），Esc 取消。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        void finishRef.current?.("copy");
      } else if (e.key === "Escape") {
        e.preventDefault();
        cancelRef.current?.();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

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
    // Throttle retries for the same key (failure or empty list) so pointermove
    // does not spam IPC, while still allowing the list to self-heal.
    const guard = windowLoadRef.current;
    const now = Date.now();
    if (guard.key === key && now - guard.at < 400) return;
    guard.key = key;
    guard.at = now;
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
      // Only cache a usable result: an empty list usually means the overlay was
      // still settling, and caching it would degrade every hover to desktop mode.
      windowRectsKeyRef.current = mapped.length > 0 ? key : "";
      setWindowRects(mapped);
    } catch (err) {
      windowRectsKeyRef.current = "";
      console.warn("[shot] listShotWindows failed", err);
    }
  }, []);

  /** 按屏幕位置决定桌面选区（桌面识别唯一入口）：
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
    const barH = monBottom - workBottom;
    if (barH >= 8 && y >= workBottom) {
      return { rect: { x: mon.x, y: workBottom, w: mon.w, h: barH }, pick: "taskbar" };
    }
    const edge = Math.max(24, Math.min(96, barH >= 8 ? barH : 48));
    const nearEdge = y <= mon.y + edge || x <= mon.x + edge || x >= mon.x + mon.w - edge;
    if (nearEdge) {
      return { rect: { x: mon.x, y: mon.y, w: mon.w, h: mon.h }, pick: "full" };
    }
    return { rect: { x: mon.work.x, y: mon.work.y, w: mon.work.w, h: mon.work.h }, pick: "work" };
  };

  useEffect(() => {
    if (pickMode !== "auto") void loadWindowRects();
  }, [pickMode, loadWindowRects]);

  // Preload window/monitor geometry as soon as a frame is prepared, and reload
  // after the overlay settles its final size. Without this the first hover can
  // race an empty list and fall back to desktop picking for the whole session.
  useEffect(() => {
    if (!init) return;
    let alive = true;
    const kick = () => {
      if (!alive) return;
      void loadWindowRects();
      void loadMonitorRectsRef.current();
    };
    const raf = requestAnimationFrame(kick);
    const timer = window.setTimeout(kick, 200);
    window.addEventListener("resize", kick);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      window.removeEventListener("resize", kick);
    };
  }, [init, loadWindowRects]);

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
      if (e.target instanceof Element && e.target.closest(".an-dock-wrap, .an-float, .an-panel")) return;
      void loadWindowRects();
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
      void loadWindowRects();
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
    // 激活瞬间 / 几何数据到位后立即算一次高亮：优先用最近的实时指针位置，
    // 没有移动过鼠标时回退到后端记录的激活光标位置（换算成覆盖层 CSS 坐标），
    // 这样用户不必先动一下鼠标或点击才能看到窗口识别结果。
    if (!cropReadyRef.current) {
      let pos = pointerPosRef.current;
      if (!pos) {
        const c = cursorPhysRef.current;
        const cur = initRef.current;
        const vw = Math.max(1, window.innerWidth);
        const vh = Math.max(1, window.innerHeight);
        if (c && cur && cur.width > 0 && cur.height > 0) {
          pos = {
            x: (c.x - cur.x) / (cur.width / vw),
            y: (c.y - cur.y) / (cur.height / vh),
          };
        }
      }
      if (pos) {
        const p = pick(pos.x, pos.y);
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
      }
    }
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp);
    };
  }, [busy, init, windowRects, monitorRects, pickMode, loadWindowRects, loadMonitorRects]);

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






  /** 新增一层水印（沿用当前模板参数），并选中它 */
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
    return () => {
      alive = false;
      unsubs.forEach((fn) => fn());
    };
  }, [longMode, applyLongFrame, endLongCapture]);

  const selW = init && pct ? Math.round((pct.width / 100) * init.width) : 0;
  const selH = init && pct ? Math.round((pct.height / 100) * init.height) : 0;
  const cropReady = !!crop && !!pct && pct.width > 0.1 && pct.height > 0.1;
  /** 交给标注工具的底图（马赛克采样 / 烘焙共用） */
  const annotBmp = bitmapRef.current?.bitmap ?? null;
  const annotBmpW = annotBmp?.width ?? 0;
  const annotBmpH = annotBmp?.height ?? 0;
  void bitmapTick; // 位图解码完成后触发重渲染，让上面三个值保持最新
  /** 交给标注工具的结果区：有选区就是选区，没有就是整屏 */
  const annotArea = useMemo(
    () => (crop && crop.width > 0.1 && crop.height > 0.1
      ? { x: crop.x, y: crop.y, w: crop.width, h: crop.height }
      : null),
    [crop],
  );

  return (
    <div
      ref={shotRootRef}
      className={`shot-root${frameVisible ? " is-ready" : ""}`}
      // data-cursor 供 CSS 以 !important 穿透 ReactCrop 自带的 cursor 覆盖
      data-cursor={cursor !== "default" ? cursor : undefined}
      style={
        {
          cursor,
          "--shot-accent": annotation.accent,
          "--shot-accent-rgb": annotation.accentRgb,
          // 辅助色（随主题色）：预设色板与选中态高光用
          "--shot-secondary": annotation.secondary,
          "--shot-secondary-rgb": hexToRgbTriple(annotation.secondary, "168, 216, 232"),
        } as CSSProperties
      }
      onContextMenu={(e) => e.preventDefault()}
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
          className={`shot-crop${cropReady ? " sel-active" : ""}`}
          disabled={busy || longMode}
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


      {/* Entering screenshot mode dims the captured frame until a selection exists,
          so the user can tell the overlay is active. */}
      {src && !cropReady && <div className="shot-dim" aria-hidden="true" />}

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

          {/* 标注 = 独立工具：截图页只给底图、结果区（选区）和结果画布 */}
          <Annotator
            ref={annotatorRef}
            bitmap={annotBmp}
            bmpW={annotBmpW}
            bmpH={annotBmpH}
            stage={{ w: window.innerWidth, h: window.innerHeight }}
            area={annotArea}
            accent={annotation.accent}
            accentRgb={annotation.accentRgb}
            secondary={annotation.secondary}
            dock="near"
            escToCancel
            watermark={{ assets: wmAssets, defaultId: defaultWmId, defaultMode: defaultWmMode }}
            onInk={(ink) => {
              shotRootRef.current?.style.setProperty("--sel-ink", ink);
            }}
            requestBitmap={() => {
              void ensureBitmap().catch(() => {});
            }}
            actions={
              <>
                <AnnotToolButton
                  icon="long"
                  label={
                    longMode
                      ? longReady
                        ? "完成长截图采集，进入标注"
                        : "取消长截图"
                      : "长截图：框选后滚动鼠标，画面随滚动增减"
                  }
                  active={longMode}
                  className="an-icon-btn"
                  onClick={toggleLongMode}
                />
                <AnnotSep />
                <AnnotToolButton
                  icon="ocr"
                  label="OCR 识别：图片与文字都写入剪贴板，并打开结果窗口"
                  className="an-icon-btn"
                  onClick={() => void finish("ocr")}
                />
                <AnnotToolButton
                  icon="translate"
                  label="翻译：识别选区文字并翻译（本地模型，中英互译，仅供参考；不写入剪贴板）"
                  className="an-icon-btn"
                  onClick={() => void finish("translate")}
                />
                <AnnotToolButton
                  icon="pin"
                  label="贴到桌面"
                  className="an-icon-btn"
                  onClick={() => void finish("pin")}
                />
              </>
            }
            confirmLabel={t("confirm")}
            cancelLabel={t("cancel")}
            onConfirm={() => void finish()}
            onCancel={() => void cancel()}
          />
        </>
      )}
    </div>
  );
}
