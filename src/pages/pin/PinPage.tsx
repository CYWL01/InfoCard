import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import { PhysicalPosition, PhysicalSize } from "@tauri-apps/api/dpi";
import { listen } from "@tauri-apps/api/event";
import { api, toLocalUrl } from "../../lib/api";
import { isUsableDoc, readCache, vlmCacheKey, writeCache } from "../../lib/ocr-cache";
import AnnotIcon from "../../components/annotation/AnnotIcon";
import Annotator, { type AnnotatorHandle } from "../../components/annotation/Annotator";
import { type Tool } from "../shot/annot";
import { normalizeDefaultWatermarkId } from "../../lib/watermark-builtin";
import type {
  OcrPayload,
  PinBounds,
  PinInfo,
  SnapRect,
  SnapTargets,
  WatermarkAsset,
} from "../../types";
import "../../styles/pin.css";

/** 与后端 PIN_MIN_WIDTH_LOGICAL / PIN_PAD_LOGICAL 保持一致（逻辑像素） */
const MIN_WIDTH_LOGICAL = 64;
const MAX_WIDTH_LOGICAL = 6000;
/** 鼠标靠近图片边框多少逻辑像素内开始命中等比缩放 */
const EDGE_HIT_LOGICAL = 6;
/** R5 软磁吸阈值（逻辑像素） */
const SNAP_LOGICAL = 12;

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
  /** 右键入口决定的初始工具 / 是否直接铺一层水印，交给标注工具处理 */
  const [annotationInit, setAnnotationInit] = useState<{ tool: Tool; watermark: boolean }>({
    tool: "select",
    watermark: false,
  });
  /** 工具坞容器：标注工具经 portal 把工具条挂进这里（贴图页只提供位置） */
  const [dockEl, setDockEl] = useState<HTMLDivElement | null>(null);
  const [wmAssets, setWmAssets] = useState<WatermarkAsset[]>([]);
  /** 大模型 OCR：贴图创建后自动识别，结果缓存供右键查看；进度条贴边显示 */
  const [, setVlmDoc] = useState<OcrPayload | null>(null);
  const [vlmBusy, setVlmBusy] = useState(false);
  const [vlmProgress, setVlmProgress] = useState<{ stage: string; progress: number } | null>(null);
  const vlmDocRef = useRef<OcrPayload | null>(null);
  const vlmPathRef = useRef<string>("");
  /** 图上可选文本层已随轻量检测引擎一并下线（大模型不返回坐标），这里只保留文字输入草稿。 */
  const [imgReady, setImgReady] = useState(false);
  const [canvasSize, setCanvasSize] = useState({ w: 0, h: 0 });
  /** 标注态图片区 CSS 宽度：工具坞扩宽窗口时图片保持该宽度，不随窗口拉伸 */
  const [annotImageCssW, setAnnotImageCssW] = useState(0);
  /** 设置里选择的默认水印资源 / 模式（截图与贴图共用） */
  const [defaultWmId, setDefaultWmId] = useState("");
  const [defaultWmMode, setDefaultWmMode] = useState<"tile" | "single">("tile");

  const rootRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  /** 上一次工具坞高度（物理像素），用于计算窗口高度增量 */
  const dockHeightRef = useRef(0);
  /** 标注态为容纳工具坞而增加的窗口宽度（物理像素），退出标注时收回 */
  const dockWidthRef = useRef(0);
  /** 标注态图片区宽度（物理像素），随滚轮/边缘缩放更新 */
  const imageWidthRef = useRef(0);
  const baseImgRef = useRef<HTMLImageElement>(null);
  /** 马赛克底图：与截图一样用 fetch+createImageBitmap 得到同源位图，
   *  直接用 asset.localhost 的 <img> 采样会污染 canvas，导致保存标注 toDataURL 抛 SecurityError */
  const mosaicBitmapRef = useRef<ImageBitmap | null>(null);
  const [, setBitmapTick] = useState(0);
  const boundsRef = useRef<PinBounds | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  /** 贴图吸附开关（设置 → 快捷键 → 贴图）；缺省视为开启 */
  const snapEnabledRef = useRef(true);
  /** 中键拖动手势的 pointerId（仅标注态启用），用于原生捕获阶段事件分流 */
  const middlePointerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingRef = useRef<PinBounds | null>(null);
  const readyRef = useRef(false);
  const statusTimerRef = useRef<number | null>(null);
  /** 进入标注前用户看到的图（切视图时用于兜底恢复） */
  const annotatingRef = useRef(false);
  annotatingRef.current = annotating;
  /** 标注态放大窗口前的原始几何（物理像素） */
  const savedGeomRef = useRef<{ w: number; h: number; x: number; y: number } | null>(null);
  /** 同步上锁：一进标注就停止把 bounds 回写后端（savedGeomRef 要异步读窗口才拿得到）。
      锁不住的话：放大窗口 → 内容 bounds 把窗口拽回原尺寸 → 又需要放大，互相打架会卡死。 */
  const annotExpandRef = useRef(false);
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
    // 标注放大的宿主窗：窗口尺寸由我们自己控制，不再让内容 bounds 拽窗口
    if (annotExpandRef.current || savedGeomRef.current) return;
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
        // 标注内容由标注工具自己按 stage 尺寸缩放绘制，这里不再手动缩放 shapes
        void k;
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

  /** 标注工具（唯一实现）的句柄与当前工具：页面只做宿主 */
  const annotatorRef = useRef<AnnotatorHandle | null>(null);
  const toolRef = useRef<Tool>("select");

  /* ── 标注态窗口放大 ──────────────────────────────────────────────
     截图窗之所以不觉得面板被"框住"，是因为它本身就是全屏遮罩层，空间够。
     贴图窗只有一张图那么大，同一个属性面板塞进去就必然被窗口尺寸挤住——
     这不是标注工具内核的差别，是宿主窗口给的空间差别。
     所以进标注态时把贴图窗撑到能装下面板（不超过当前显示器），退出时还原原尺寸/位置。 */
  const expandForAnnotate = useCallback(async () => {
    annotExpandRef.current = true;
    try {
      const win = getCurrentWindow();
      const scale = await win.scaleFactor();
      const size = await win.outerSize();
      const pos = await win.outerPosition();
      savedGeomRef.current = { w: size.width, h: size.height, x: pos.x, y: pos.y };
      const needW = Math.round(760 * scale);
      const needH = Math.round(620 * scale);
      if (size.width >= needW && size.height >= needH) return; // 已经够大，不折腾
      let w = Math.max(size.width, needW);
      let h = Math.max(size.height, needH);
      let x = pos.x;
      let y = pos.y;
      const monitor = await currentMonitor();
      if (monitor) {
        const mw = monitor.size.width;
        const mh = monitor.size.height;
        const mx = monitor.position.x;
        const my = monitor.position.y;
        w = Math.min(w, mw);
        h = Math.min(h, mh);
        x = Math.min(Math.max(x, mx), mx + mw - w);
        y = Math.min(Math.max(y, my), my + mh - h);
      }
      await win.setSize(new PhysicalSize(w, h));
      await win.setPosition(new PhysicalPosition(x, y));
      const after = await win.outerSize();
      void api.logLine(`[pin-annot] expand ${size.width}x${size.height} -> want ${w}x${h} got ${after.width}x${after.height}`);
    } catch (e) {
      // 能力/权限不足时 setSize 会拒绝：必须留痕，否则看起来像"什么都没发生"
      void api.logLine(`[pin-annot] expand fail: ${String(e)}`);
    }
  }, []);

  const restoreAfterAnnotate = useCallback(async () => {
    annotExpandRef.current = false;
    const g = savedGeomRef.current;
    if (!g) return;
    savedGeomRef.current = null;
    try {
      const win = getCurrentWindow();
      await win.setSize(new PhysicalSize(g.w, g.h));
      await win.setPosition(new PhysicalPosition(g.x, g.y));
      // 放大期间 bounds 没回写后端，这里一次性把后端几何复原成原来的贴图
      boundsRef.current = { x: g.x, y: g.y, width: g.w, height: g.h };
      await api
        .setPinBounds(label, { x: g.x, y: g.y, width: Math.max(1, g.w), height: Math.max(1, g.h) })
        .catch(() => {});
    } catch {
      /* ignore */
    }
  }, [label]);

  const enterAnnotation = useCallback(
    (initialTool: Tool = "select", withWatermark = false) => {
      if (!info) return;
      setAnnotationInit({ tool: initialTool, watermark: withWatermark });
      const el = baseImgRef.current;
      setImgReady(!!(el && el.complete && el.naturalWidth > 0));
      setAnnotationBase(info.path);
      const scale = dpr();
      const pad = (info.pad ?? 3) * scale;
      const b = boundsRef.current;
      const w = b ? Math.max(1, b.width - pad * 2) : el?.getBoundingClientRect().width ?? 0;
      imageWidthRef.current = w;
      setAnnotImageCssW(w / scale);
      dockWidthRef.current = 0;
      annotatingRef.current = true;
      setAnnotating(true);
      void expandForAnnotate();
    },
    [expandForAnnotate, info],
  );

  const cancelAnnotation = useCallback(() => {
    annotatingRef.current = false;
    setAnnotating(false);
    setAnnotationBase(null);
    shrinkDock();
    void restoreAfterAnnotate();
  }, [restoreAfterAnnotate, shrinkDock]);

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
          // “标注”只进入标注工具；只有“水印”才按设置默认资源铺第一层（由标注工具自己铺）。
          enterAnnotation(a.tool === "watermark" ? "watermark" : "select", a.tool === "watermark");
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


  // 标注内的 Esc / Delete / Ctrl+Z 由标注工具自己分层处理，这里只管非标注态：Esc 关菜单 / 关贴图
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || annotatingRef.current) return;
      void api.closePinMenu().catch(() => {});
      void api.closePin(label).catch(() => {});
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [label]);

  // 工具坞在图片区域之外：其高度变化只扩展/收缩窗口，不挤压图片。
  // 图片区高度 = 窗口高度 - 上下 pad - 工具坞高度，因此图片显示尺寸保持用户缩放后的大小。
  useEffect(() => {
    if (!annotating) return;
    const el = dockEl;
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
  }, [annotating, scheduleBounds, dockEl]);

  // 工具坞宽度自适应：只扩宽窗口容纳工具条/颜色条/水印面板，图片区宽度保持不变。
  useEffect(() => {
    if (!annotating) return;
    const el = dockEl;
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
  }, [annotating, info?.pad, scheduleBounds, dockEl]);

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
    // 工具坞（拖动把手/工具条）自己处理事件，不启动窗口拖拽
    if (target.closest(".pin-grip, .pin-dock")) return;
    if (annotating) {
      // 标注态：选择工具下按图片空白处拖动窗口（命中形状/锚点时工具已拦截，不会走到这里）
      if (toolRef.current === "select") beginWindowGesture("drag", undefined, e);
      return;
    }
    const edge = hitEdge(e.clientX, e.clientY);
    beginWindowGesture(edge ? "resize" : "drag", edge ?? undefined, e);
  };


  /** 把标注工具合成好的画布写回贴图（原图保留在 pin_store，供右键切换） */
  const bakeAnnotation = useCallback(async () => {
    const cv = annotatorRef.current?.bake();
    if (!cv) {
      showStatus("图片尚未加载完成");
      return;
    }
    try {
      const updated = await api.setPinAnnotation(label, cv.toDataURL("image/png"));
      setInfo(updated);
      cancelAnnotation();
      showStatus("标注已保存");
    } catch (e) {
      // 保存失败：留在标注态，标注不丢
      showStatus(String(e));
    }
  }, [cancelAnnotation, label, showStatus]);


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
    if (annotating) return;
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
        {annotating && (
          <Annotator
            key={annotationBase ?? "annot"}
            ref={annotatorRef}
            bitmap={mosaicBitmapRef.current ?? (imgReady ? baseImgRef.current : null)}
            bmpW={baseImgRef.current?.naturalWidth ?? 0}
            bmpH={baseImgRef.current?.naturalHeight ?? 0}
            stage={canvasSize}
            area={canvasSize.w > 0 && canvasSize.h > 0 ? { x: 0, y: 0, w: canvasSize.w, h: canvasSize.h } : null}
            accent="#0a84ff"
            accentRgb="10, 132, 255"
            secondary="#a8d8e8"
            dock="inline"
            dockPortal={dockEl}
            initialTool={annotationInit.tool}
            initialWatermark={annotationInit.watermark}
            leading={
              <button
                type="button"
                className="an-tool is-grip pin-grip"
                title="拖动窗口（也可在图片空白处按住拖动，或按中键拖动）"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  beginWindowGesture("drag", undefined, e);
                }}
              >
                <AnnotIcon name="grip" size={16} />
              </button>
            }
            confirmLabel="保存标注"
            cancelLabel="放弃标注"
            watermark={{ assets: wmAssets, defaultId: defaultWmId, defaultMode: defaultWmMode }}
            onToolChange={(next) => {
              toolRef.current = next;
            }}
            onConfirm={() => void bakeAnnotation()}
            onCancel={cancelAnnotation}
          />
        )}
        {status && <div className="pin-status">{status}</div>}
      </div>

      <div className="pin-dock" ref={setDockEl} />

    </div>
  );
}


