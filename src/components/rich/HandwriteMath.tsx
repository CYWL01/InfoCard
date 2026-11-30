/**
 * R11 手写公式输入（ink-on / CoMER，Apache-2.0，浏览器端离线识别）。
 *
 * 用户用鼠标/触控在画布写公式，笔迹经 CoMER INT8 ONNX 识别为 LaTeX，
 * 交回公式弹窗填入 MathLive。模型放在 public/models/comer/（本地，不联网）。
 *
 * R15：多行笔迹先分行再逐行识别（否则方程组被压成单行必然误识别）；
 * 支持按笔画撤销（按钮 + Ctrl+Z）与放大画布。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import * as ort from "onnxruntime-web";
import {
  InferenceEngine, preprocessStrokes, isStrokeMeaningful, loadVocab,
} from "ink-on/core";
import type { Stroke, Vocab, RecognitionResult } from "ink-on/core";
import {
  splitHandwriting, assembleRecognizedLatex, scaleStrokes,
} from "../../lib/handwrite-lines";

interface Props {
  /** 识别到 LaTeX 后回调 */
  onRecognized: (latex: string) => void;
  /** 关闭手写面板 */
  onClose: () => void;
}

type EngineState = "idle" | "loading" | "ready" | "error";

const SMALL = { w: 640, h: 320 };
const BIG = { w: 1280, h: 640 };
const MAX_HISTORY = 80;

export default function HandwriteMath({ onRecognized, onClose }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokesRef = useRef<Stroke[]>([]);
  const historyRef = useRef<Stroke[][]>([]);
  const drawingRef = useRef(false);
  const engineRef = useRef<InferenceEngine | null>(null);
  const vocabRef = useRef<Vocab | null>(null);
  const disposedRef = useRef(false);
  const [engineState, setEngineState] = useState<EngineState>("idle");
  const [engineMsg, setEngineMsg] = useState("");
  const [recognizing, setRecognizing] = useState(false);
  const [historyCount, setHistoryCount] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [canvasSize, setCanvasSize] = useState(SMALL);
  const [fullscreen, setFullscreen] = useState(false);
  const fullscreenRef = useRef(false);

  // 初始化识别引擎（懒加载，首次打开手写面板才加载模型）
  useEffect(() => {
    disposedRef.current = false;
    let started = false;
    const init = async () => {
      if (started) return;
      started = true;
      setEngineState("loading");
      setEngineMsg("正在加载手写识别模型…");
      try {
        // ORT 离线：WASM 内核从本地 ort-wasm/ 加载（viteStaticCopy 复制）。
        // R14：ink-on 模块顶层把 numThreads 硬编码成 hardwareConcurrency（多线程），
        // WebView2 无 crossOriginIsolated 会导致 wasm 回退加载失败（"Failed to create
        // ONNX sessions"）。已用 patch-package 把 ink-on 改为单线程；这里再强制一次，
        // 并确保 wasmPaths 是绝对 URL（worker 内解析相对路径会错位）。
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.wasmPaths = new URL("./ort-wasm/", document.baseURI).href;
        const vocab = await loadVocab("./models/comer/vocab.json");
        const engine = new InferenceEngine({
          encoderUrl: "./models/comer/encoder_int8.onnx",
          decoderUrl: "./models/comer/decoder_int8.onnx",
          beamWidth: 5,
          executionProvider: "wasm",
        });
        await engine.init();
        if (disposedRef.current) { engine.dispose(); return; }
        vocabRef.current = vocab;
        engineRef.current = engine;
        setEngineState("ready");
        setEngineMsg("");
      } catch (e) {
        if (disposedRef.current) return;
        setEngineState("error");
        // 把底层错误（如 CSP 拦截 wasm）显示出来，便于诊断；brew 短提示无效
        const detail = e instanceof Error ? e.message : String(e);
        setEngineMsg("手写模型加载失败：" + detail.slice(0, 160));
      }
    };
    void init();
    return () => {
      disposedRef.current = true;
      engineRef.current?.dispose();
      engineRef.current = null;
      // 面板关闭时不要留下全屏窗口
      if (fullscreenRef.current) void getCurrentWindow().setFullscreen(false).catch(() => {});
    };
  }, []);

  /** 整幅重绘（撤销、清空、切换尺寸后使用） */
  const redraw = useCallback(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.strokeStyle = "#111";
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const s of strokesRef.current) {
      const pts = s.points;
      if (!pts.length) continue;
      ctx.lineWidth = s.lineWidth;
      if (pts.length === 1) {
        ctx.fillStyle = "#111";
        ctx.beginPath();
        ctx.arc(pts[0].x, pts[0].y, Math.max(2, s.lineWidth / 2), 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    }
  }, []);

  // 画布尺寸变化（放大/还原）会清空 canvas，重绘已有笔迹
  useEffect(() => { redraw(); }, [redraw, canvasSize]);

  /** 快照入栈（深拷贝，避免后续 stroke 修改污染历史） */
  const pushHistory = useCallback(() => {
    historyRef.current.push(strokesRef.current.map((s) => ({
      ...s,
      points: s.points.map((p) => ({ ...p })),
    })));
    if (historyRef.current.length > MAX_HISTORY) historyRef.current.shift();
    setHistoryCount(historyRef.current.length);
  }, []);

  /** 上一步：撤销最近一笔（或一次清空） */
  const undo = useCallback(() => {
    const prev = historyRef.current.pop();
    if (!prev) return;
    strokesRef.current = prev;
    setHistoryCount(historyRef.current.length);
    setEngineMsg("");
    redraw();
  }, [redraw]);

  const clearCanvas = useCallback(() => {
    pushHistory();
    strokesRef.current = [];
    setEngineMsg("");
    redraw();
  }, [pushHistory, redraw]);

  /** 放大 / 还原：等比缩放笔迹与已保存的历史快照 */
  const toggleExpanded = useCallback(() => {
    const next = !expanded;
    const to = next ? BIG : SMALL;
    const sx = to.w / canvasSize.w;
    const sy = to.h / canvasSize.h;
    strokesRef.current = scaleStrokes(strokesRef.current, sx, sy);
    historyRef.current = historyRef.current.map((snapshot) => scaleStrokes(snapshot, sx, sy));
    setCanvasSize(to);
    setExpanded(next);
  }, [expanded, canvasSize]);

  /** 全屏：切换 Tauri 窗口全屏；首次全屏时同步切到大画布 */
  const toggleFullscreen = useCallback(async () => {
    const next = !fullscreen;
    try {
      await getCurrentWindow().setFullscreen(next);
      fullscreenRef.current = next;
      setFullscreen(next);
      if (next && !expanded) {
        const sx = BIG.w / canvasSize.w;
        const sy = BIG.h / canvasSize.h;
        strokesRef.current = scaleStrokes(strokesRef.current, sx, sy);
        historyRef.current = historyRef.current.map((snapshot) => scaleStrokes(snapshot, sx, sy));
        setCanvasSize(BIG);
        setExpanded(true);
      }
    } catch (e) {
      setEngineMsg("全屏切换失败：" + String(e).slice(0, 100));
    }
  }, [fullscreen, expanded, canvasSize]);

  // 手写面板打开期间接管 Ctrl+Z；Esc 依次退出全屏 → 还原放大 → 关闭面板。
  // capture + stopPropagation：避免事件继续传给公式弹窗/MathLive 的撤销逻辑。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        // 源码框 / MathLive 里的 Ctrl+Z 保留给它们自己的撤销
        const active = document.activeElement as HTMLElement | null;
        const tag = active?.tagName?.toLowerCase();
        if (tag === "textarea" || tag === "input" || tag === "math-field") return;
        e.preventDefault();
        e.stopPropagation();
        undo();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (fullscreen) {
          void getCurrentWindow().setFullscreen(false).catch(() => {});
          fullscreenRef.current = false;
          setFullscreen(false);
        } else if (expanded) setExpanded(false);
        else onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [undo, expanded, fullscreen, onClose]);

  // 画布坐标 → 笔迹点（按 CSS 显示尺寸换算到画布分辨率，放大后依然准确）
  const pointFromEvent = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const cv = canvasRef.current!;
    const rect = cv.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * cv.width,
      y: ((e.clientY - rect.top) / rect.height) * cv.height,
    };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    drawingRef.current = true;
    pushHistory();
    const p = pointFromEvent(e);
    const lineWidth = canvasSize.w >= BIG.w ? 6 : 3;
    strokesRef.current.push({ points: [p], lineWidth });
    const ctx = canvasRef.current?.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#111";
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    e.preventDefault();
    const p = pointFromEvent(e);
    const strokes = strokesRef.current;
    const cur = strokes[strokes.length - 1];
    if (!cur) return;
    const last = cur.points[cur.points.length - 1];
    cur.points.push(p);
    const ctx = canvasRef.current?.getContext("2d");
    if (ctx) {
      ctx.strokeStyle = "#111";
      ctx.lineWidth = cur.lineWidth;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    e.preventDefault();
    drawingRef.current = false;
  };

  /** 识别笔迹：多行先分行，逐行识别后拼装 cases / aligned */
  const doRecognize = useCallback(async () => {
    const engine = engineRef.current;
    const vocab = vocabRef.current;
    if (!engine || !vocab) {
      setEngineMsg("模型尚未就绪，请稍候");
      return;
    }
    if (!isStrokeMeaningful(strokesRef.current)) {
      setEngineMsg("请先在画布上写出公式");
      return;
    }
    setRecognizing(true);
    setEngineMsg("正在识别手写公式…");
    try {
      const { rows, hasLeftBrace } = splitHandwriting(strokesRef.current);
      const parts: string[] = [];
      for (const row of rows) {
        if (!isStrokeMeaningful(row)) continue;
        const input = preprocessStrokes(row);
        const result: RecognitionResult = await engine.recognize(input, vocab, "auto");
        // 某一行没识别出来时用 ? 占位，用户能在源码框里直观看到缺哪一行
        parts.push(result.latex?.trim() || "?");
      }
      const latex = assembleRecognizedLatex(parts, hasLeftBrace);
      if (disposedRef.current) return;
      if (latex) {
        onRecognized(latex);
      } else {
        setEngineMsg("未能识别，请写得更清楚后重试");
      }
    } catch (e) {
      setEngineMsg("识别失败：" + String(e).slice(0, 120));
    } finally {
      if (!disposedRef.current) setRecognizing(false);
    }
  }, [onRecognized]);

  const panel = (
    <div className={`ee-handwrite${expanded ? " expanded" : ""}`}>
      <div className="ee-handwrite-head">
        <span>手写公式{fullscreen ? "（全屏）" : expanded ? "（放大）" : ""}</span>
        <div className="ee-handwrite-head-actions">
          <button type="button" className="ee-handwrite-expand" onClick={() => void toggleFullscreen()}>
            {fullscreen ? "退出全屏" : "全屏"}
          </button>
          <button type="button" className="ee-handwrite-expand" onClick={toggleExpanded}>
            {expanded ? "还原" : "放大"}
          </button>
          <button type="button" className="ee-handwrite-close" onClick={onClose} title="关闭手写面板">✕</button>
        </div>
      </div>
      <canvas
        ref={canvasRef}
        className="ee-handwrite-canvas"
        tabIndex={0}
        width={canvasSize.w}
        height={canvasSize.h}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      />
      <div className="ee-handwrite-bar">
        <span className={`ee-handwrite-status${engineState === "error" ? " err" : ""}`}>
          {engineMsg || (engineState === "ready"
            ? "模型就绪 · 用鼠标或触控书写 · 多行自动分行 · Ctrl+Z 撤销"
            : engineMsg)}
        </span>
        <button type="button" onClick={undo} disabled={historyCount === 0} title="撤销上一笔 (Ctrl+Z)">上一步</button>
        <button type="button" onClick={clearCanvas}>清空</button>
        <button
          type="button"
          className="primary"
          onClick={() => void doRecognize()}
          disabled={engineState !== "ready" || recognizing}
        >
          {recognizing ? "识别中…" : "识别为公式"}
        </button>
      </div>
    </div>
  );

  // 放大时挂到 body，避开公式弹窗的滚动裁剪与层级限制
  return expanded ? createPortal(panel, document.body) : panel;
}
