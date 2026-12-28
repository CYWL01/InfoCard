import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/react";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { api, toLocalUrl } from "../../lib/api";
import { kindLabelZh } from "../../lib/format";
import { useI18nStore } from "../../store/i18n";
import { isCodeKind, codeLang } from "../../types";
import {
  Save, X, Check, FileCode2,
  AlignLeft, Code as CodeIcon, FileText,
  Maximize as MaximizeIcon, Minimize2 as RestoreIcon,
  Copy, Download, RefreshCw, Minus, Plus, Languages,
} from "../../lib/phosphor-icons";
import RichTextEditor from "../../components/rich/RichTextEditor";
import MathField, { type MathFieldHandle } from "../../components/rich/MathField";
import HandwriteMath from "../../components/rich/HandwriteMath";
import { RICH_TOOLBAR, TABLE_TOOLBAR, ORDERED_VARIANTS, BULLET_VARIANTS, setOrderedVariant, setBulletVariant, TableStyleMenu } from "../../components/rich/rich-toolbar";
import type { OrderedVariant, BulletVariant } from "../../components/rich/RichTextEditor";
import {
  htmlToMarkdown, htmlToPlainText, markdownToHtml,
  blocksToClipboardHtml, blocksToClipboardText, blocksToPlainText, parseOcrMarkdown, hasSuspiciousMath,
} from "../../lib/ocr-richtext";
import { stripClipboardHeader, stripPlainHeader } from "../../lib/html";
import { exportDocument, formatAvailable, htmlToExportDoc, codeToExportDoc, docToMarkdown, hydrateExportImages } from "../../lib/export";
import type { ExportDoc, ExportFormat } from "../../lib/export/types";
import { useToastStore } from "../../store/toast";
import { normalizeDelivery } from "../../lib/ocr-cache";
import { collectDocUnits, applyDocUnits } from "../../lib/docTranslate";
import type { OcrBox, OcrMode, OcrSourceRef, TransSegment } from "../../types";
import { useEditorPrefsStore } from "../../store/editorPrefs";
import katex from "katex";
import {
  FULL_MATH_TEMPLATES,
  MATH_GRID_KINDS,
  adjustMathGrid,
  buildMathGrid,
  hasMathGrid,
  type MathGridKind,
  type MathGridOp,
} from "../../lib/math-templates";
import "katex/dist/katex.min.css";
import "./editor.css";

/** 置顶图标：图钉（描边/实心两态，与窗口按钮其余图标一致；不用 emoji） */
function PinIcon({ size = 14, filled = false, off = false }: { size?: number; filled?: boolean; off?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.5 3.5h5l-.7 5.2 3.2 3.1H6.9l3.3-3.1z" />
      <path d="M12 11.8V20" />
      {/* 未置顶：与主界面 PinOff 一致的斜线，一眼能看出当前是关的 */}
      {off ? <path d="M4 4l16 16" /> : null}
    </svg>
  );
}

/** 统一编辑器来源：条目编辑 / OCR 识别结果 / 资料夹条目 / 翻译（同一窗口，仅标题与按钮不同） */
type Source = "entry" | "ocr" | "stash" | "translate";

/**
 * 文本 → 段落 HTML（文本视图是无格式视图）：
 * 逐行转义后包成 <p>，空行留一个空段落撑开间距，不解析任何 Markdown 记号。
 */
function plainToHtml(text: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return text
    .split(/\r?\n/)
    .map((line) => `<p>${line.trim() ? esc(line) : "<br>"}</p>`)
    .join("");
}
/** 归一化后的进度 state：VLM 用 progress 百分比，det/rec 用 attempt/total 归一化 */
type Progress = { phase: string; stage: string; progress: number; elapsedMs: number };
type VlmProgressPayload = {
  phase: string;
  stage: string;
  progress: number;
  elapsedMs: number;
  requestId?: string;
};
type DetRecProgressPayload = {
  phase: string;
  lang: string;
  attempt: number;
  total: number;
  elapsedMs: number;
  chars?: number;
  requestId?: string;
};
const phaseText: Record<string, string> = {
  start: "准备识别",
  attempt: "正在识别",
  loading: "加载 OCR 引擎",
  generating: "正在识别并排版",
  done: "识别完成",
  fail: "识别失败",
};

/** 公式弹窗常用模板：点击即插入光标处，完整多行对齐也可一键生成 */
/* 模板一律插空档：点「分式」直接得到两个空占位框、光标落在第一格。
   占位必须用 MathLive 的 \placeholder{}——写成 \frac{}{} 是空组，渲染出来什么都没有，
   看着就是"点了没反应"。 */
const MATH_TEMPLATES = [
  { label: "分式", latex: "\\frac{\\placeholder{}}{\\placeholder{}}" },
  { label: "根号", latex: "\\sqrt{\\placeholder{}}" },
  { label: "求和", latex: "\\sum_{i=1}^{n}\\placeholder{}" },
  { label: "上下标", latex: "\\placeholder{}^{\\placeholder{}}_{\\placeholder{}}" },
  { label: "多行对齐", latex: "\\begin{aligned}\\placeholder{} &= \\placeholder{}\\\\ \\placeholder{} &= \\placeholder{}\\end{aligned}" },
];

/* \placeholder{} 只有 MathLive 认识：KaTeX 预览用 \phantom{0} 顶位，落库/导出前整段去掉，
   否则 KaTeX 会报未定义命令、Word 导出也拿不到 OMML。 */
const PLACEHOLDER_CMD = /\\placeholder\s*\{[^{}]*\}/g;
const latexForPreview = (raw: string) => raw.replace(PLACEHOLDER_CMD, "\\phantom{0}");
const latexForStore = (raw: string) => raw.replace(PLACEHOLDER_CMD, "").replace(/[ \t]{2,}/g, " ").trim();

/* ---------------- Monaco worker 配置（代码编辑器） ---------------- */
// 用相对路径绕过 monaco-editor 的 exports 限制（子路径默认不导出）。
// 四个 worker 按 label 分发：JSON/CSS/HTML 才能做断网校验；TS 只保留语法高亮，
// 不引入 vs/language/typescript，因此不产出 6.7MB 的 ts.worker。
import EditorWorker from "../../../node_modules/monaco-editor/esm/vs/editor/editor.worker.js?worker";
import JsonWorker from "../../../node_modules/monaco-editor/esm/vs/language/json/json.worker.js?worker";
import CssWorker from "../../../node_modules/monaco-editor/esm/vs/language/css/css.worker.js?worker";
import HtmlWorker from "../../../node_modules/monaco-editor/esm/vs/language/html/html.worker.js?worker";

type MonacoNs = typeof import("monaco-editor");
let monacoPromise: Promise<MonacoNs> | null = null;

function getMonaco(): Promise<MonacoNs> {
  if (!monacoPromise) {
    (self as unknown as { MonacoEnvironment: { getWorker: (_id: string, label: string) => Worker } }).MonacoEnvironment = {
      getWorker: (_id: string, label: string) => {
        const l = (label || "").toLowerCase();
        if (l === "json") return new JsonWorker();
        if (l === "css" || l === "scss" || l === "less") return new CssWorker();
        if (l === "html" || l === "handlebars" || l === "razor") return new HtmlWorker();
        return new EditorWorker();
      },
    };
    // 必须在 monaco-editor 之前注入官方简体中文语言包，查找/替换等控件才会显示中文。
    // zh-cn.js 是自执行脚本，导入即写入 globalThis._VSCODE_NLS_MESSAGES。
    monacoPromise = (async () => {
      try {
        // @ts-ignore —— 用相对路径绕过 monaco-editor 的 exports 限制
        await import("../../../node_modules/monaco-editor/esm/vs/nls/lang/zh-cn.js");
        (globalThis as unknown as { _VSCODE_NLS_LANGUAGE: string })._VSCODE_NLS_LANGUAGE = "zh-cn";
      } catch {
        // 语言包缺失时回退英文，不影响编辑功能
      }
      // 按需引入：核心 API + 基础语法高亮 tokenizer + JSON/CSS/HTML 语言服务。
      // 用 Promise.all 并行加载，避免串行等待。
      const contributions = [
        // @ts-ignore 纯副作用模块（注册语言 tokenizer / 校验服务），无类型声明
        import("../../../node_modules/monaco-editor/esm/vs/basic-languages/monaco.contribution.js"),
        // @ts-ignore
        import("../../../node_modules/monaco-editor/esm/vs/language/json/monaco.contribution.js"),
        // @ts-ignore
        import("../../../node_modules/monaco-editor/esm/vs/language/css/monaco.contribution.js"),
        // @ts-ignore
        import("../../../node_modules/monaco-editor/esm/vs/language/html/monaco.contribution.js"),
      ];
      const [api] = await Promise.all([
        import("../../../node_modules/monaco-editor/esm/vs/editor/editor.api.js") as unknown as Promise<MonacoNs>,
        ...contributions,
      ]);
      return api;
    })();
  }
  return monacoPromise;
}

/* ---------------- Monaco 主题：代码页固定暗色（用户确认，恢复最初方案） ---------------- */
const IC_CODE_THEME = "infocard-code-dark";
// 编辑器字体：内置两款（英文/数字 JetBrains Mono，中文更纱黑体 SC）
const IC_CODE_FONT = '"ICJetBrainsMono", "ICSarasaMono", monospace';

function defineIcCodeTheme(monaco: MonacoNs) {
  // 固定深底浅字，不随主窗明/暗主题变化；富文本页仍跟随主题。
  monaco.editor.defineTheme(IC_CODE_THEME, {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#1D1B18",
      "editor.foreground": "#EDE7DD",
      "editorLineNumber.foreground": "#8D8578",
      "editorLineNumber.activeForeground": "#D8CFC2",
      "editorCursor.foreground": "#64D2FF",
      "editor.selectionBackground": "#54402E",
      "editor.inactiveSelectionBackground": "#3E3328",
      "editor.lineHighlightBackground": "#26231F",
      "editorIndentGuide.background1": "#3D3832",
      "editorWidget.background": "#26231F",
      "editorWidget.border": "#3D3832",
      "editorGutter.background": "#1D1B18",
      "editorSuggestWidget.background": "#26231F",
      "editorSuggestWidget.border": "#3D3832",
      "editorHoverWidget.background": "#26231F",
      "editorHoverWidget.border": "#3D3832",
      "input.background": "#1D1B18",
      "input.foreground": "#EDE7DD",
      "input.border": "#3D3832",
      "focusBorder": "#007AFF",
    },
  });
}

/* ---------------- 富文本编辑器由 components/rich/RichTextEditor 提供 ---------------- */

type Content = {
  kind: string;
  text: string;
  html?: string | null;
  image_path?: string | null;
};

const LANG_MAP: Record<string, string> = {
  javascript: "javascript",
  js: "javascript",
  typescript: "typescript",
  ts: "typescript",
  python: "python",
  rust: "rust",
  go: "go",
  java: "java",
  csharp: "csharp",
  cpp: "cpp",
  c: "cpp",
  sql: "sql",
  json: "json",
  css: "css",
  html: "html",
  bash: "shell",
  shell: "shell",
  xml: "xml",
  yaml: "yaml",
  markdown: "markdown",
  php: "php",
};

const escapeDocLine = (line: string) =>
  line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/* 源码 / 文本视图共用的可编辑面：和排版视图同一套结构 ——
   contenteditable 的分块正文 + CSS counter 行号，
   不再是原生 <textarea>，所以没有浏览器自绘的边框/焦点框；
   行号逻辑也同排版：一个逻辑行一个块一个号，折行不产生新号。 */
function DocRichArea({
  value,
  onChange,
  className,
  ariaLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  className: string;
  ariaLabel: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 正在输入时不重建，否则光标会跳
    if (document.activeElement === el) return;
    const html =
      value
        .split("\n")
        .map((line) => `<div>${escapeDocLine(line)}</div>`)
        .join("") || "<div></div>";
    if (el.innerHTML !== html) el.innerHTML = html;
  }, [value]);

  return (
    <div
      ref={ref}
      className={`ee-doc-blocks ${className}`}
      contentEditable
      suppressContentEditableWarning
      spellCheck={false}
      role="textbox"
      aria-multiline="true"
      aria-label={ariaLabel}
      onInput={(e) => onChange(e.currentTarget.innerText.replace(/\r/g, ""))}
      onPaste={(e) => {
        e.preventDefault();
        const text = e.clipboardData.getData("text/plain");
        document.execCommand("insertText", false, text);
      }}
    />
  );
}

export default function EntryEditorPage() {
  const t = useI18nStore((s) => s.t);
  const push = useToastStore((s) => s.push);
  const [id, setId] = useState<number | null>(null);
  const [content, setContent] = useState<Content | null>(null);
  const [source, setSource] = useState<Source>("entry");
  const [ocrLang, setOcrLang] = useState("");
  const [progress, setProgress] = useState<Progress | null>(null);
  /** OCR 刷新上下文：进入编辑器时由 loadOcr 保存，刷新本地闭环使用 */
  const [ocrSourceRef, setOcrSourceRef] = useState<OcrSourceRef | null>(null);
  const [ocrCacheKey, setOcrCacheKey] = useState("");
  const [ocrMode, setOcrMode] = useState<OcrMode>("faithful");
  const [ocrBox, setOcrBox] = useState<OcrBox | null>(null);
  const [ocrPending, setOcrPending] = useState(false);
  /** 当前识别会话 requestId：进度事件只认它（外部投递由 loadOcr 设置，本地刷新由 doRefreshOcr 设置） */
  const activeRequestIdRef = useRef<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const exportWrapRef = useRef<HTMLDivElement | null>(null);
  const [savedPath, setSavedPath] = useState("");
  const [toolTick, setToolTick] = useState(0);
  // 公式插入 / 编辑弹窗：mathEditPos=null 表示插入，否则为已有公式节点位置
  const [mathOpen, setMathOpen] = useState(false);
  const [mathLatex, setMathLatex] = useState("");
  const [mathDisplay, setMathDisplay] = useState(false);
  const [mathEditPos, setMathEditPos] = useState<number | null>(null);
  // R8：源码与可视化公式同屏双向同步（syncLock 防止两边 onChange 循环触发）
  const mathSyncLock = useRef(false);
  // R11：手写识别状态
  const [mathHandwritingOpen, setMathHandwritingOpen] = useState(false);
  const mathFieldRef = useRef<MathFieldHandle | null>(null);
  const [gridKind, setGridKind] = useState<MathGridKind>("pmatrix");
  const [gridRows, setGridRows] = useState(2);
  const [gridCols, setGridCols] = useState(2);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportStage, setExportStage] = useState("");
  const [exportPercent, setExportPercent] = useState(0);
  const mathImageFallback = useEditorPrefsStore((s) => s.mathImageFallback);
  const [mode, setMode] = useState<"rich" | "code">("rich");
  /** 资料夹图片条目：编辑器内大图查看的缩放倍率（1 = 适应窗口） */
  const [imgZoom, setImgZoom] = useState(1);
  // 窗口状态：最大化 / 真全屏（用于工具栏按钮图标与点击切换）
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  /** 列表样式小菜单：null 关闭；kind 决定显示编号还是符号；x/y 是 portal 到 body 的视口坐标 */
  const [listMenu, setListMenu] = useState<null | { kind: "ol" | "ul"; x: number; y: number }>(null);
  /** 工具栏「整条公式模板」一键插入菜单 */
  const [mathTplMenu, setMathTplMenu] = useState<null | { x: number; y: number }>(null);

  // 工具栏下拉菜单：portal 到 body 用固定坐标，彻底躲开工具栏的 overflow 裁剪（点开就被遮住的问题）。
  useEffect(() => {
    if (!listMenu && !mathTplMenu) return;
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest?.(".ee-list-menu") || el?.closest?.(".ee-list-btn-caret") || el?.closest?.(".ee-quick-menu")) return;
      setListMenu(null);
      setMathTplMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setListMenu(null);
      setMathTplMenu(null);
    };
    const onScroll = () => { setListMenu(null); setMathTplMenu(null); };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [listMenu, mathTplMenu]);
  const winRef = useRef(getCurrentWindow());
  // 缩放仅作用于编辑内容（不缩放窗口 UI）：富文本字号 / 代码字号
  const [richZoom, setRichZoom] = useState(1);
  const [codeZoom, setCodeZoom] = useState(1);
  const codeTextRef = useRef("");
  const monacoRef = useRef<import("monaco-editor").editor.IStandaloneCodeEditor | null>(null);
  const codeHostRef = useRef<HTMLDivElement | null>(null);
  const lockTokenRef = useRef(false);

  // 加载目标条目：改为「长期事件驱动」。
  // 窗口是预创建的，页面只挂载一次；旧实现 take 一次 + 3s 超时后放弃，
  // 导致第二次双击发出的 editor-open 无人接收 → 空白/加载失败。
  // 现在：每次 editor-open 都重新取目标并加载，监听全程不退订。
  const loadTarget = useCallback(
    async (hintId?: number) => {
      // 原子拉取：事件与 focus 可能并发触发，takeTarget 取走即清空，天然幂等。
      // 无目标时静默返回，绝不 setLoading(false) 打断正在进行的加载或已有内容。
      let target = hintId && hintId !== 0 ? hintId : 0;
      if (!target) {
        try {
          target = (await api.editorTakeTarget()) ?? 0;
        } catch {
          target = 0;
        }
      }
      if (!target) return;
      const isStash = target < 0;
      const realId = Math.abs(target);
      setLoading(true);
      try {
        const c = isStash ? await api.stashGetContent(realId) : await api.getEntryContent(realId);
        setSource(isStash ? "stash" : "entry");
        setId(realId);
        setContent(c);
        // 置顶状态跟着条目走：这条上次置顶过，重开还是置顶
        const onTop = !isStash && !!(c as { on_top?: boolean }).on_top;
        setPinned(onTop);
        void winRef.current.setAlwaysOnTop(onTop).catch(() => {});
        setSavedPath("");
        setImgZoom(1);
        // 换条目：视图回到排版，并清空上一份排版 HTML，避免拿旧内容渲染新条目
        syncedKeyRef.current = "";
        setLayoutHtml("");
        setRichView("layout");
        lockTokenRef.current = c.kind === "token";
        const code = isCodeKind(c.kind as never);
        setMode(code ? "code" : "rich");
        codeTextRef.current = c.text ?? "";
      } catch (e) {
        push(t("editorLoadFail") + ": " + String(e), "err");
        setContent(null);
      } finally {
        setLoading(false);
      }
    },
    [push, t],
  );

  /** 加载 OCR 识别结果（与条目编辑共用同一窗口/同一编辑器，仅来源不同） */
  const loadOcr = useCallback(async () => {
    let raw: string | null = null;
    try {
      raw = await api.ocrTakeResult();
    } catch {
      raw = null;
    }
    if (!raw) return;
    try {
      // 兼容新旧载荷：旧格式直接 OcrDoc，新格式 { doc, sourceRef, cacheKey, mode, box }
      const payload = normalizeDelivery(raw);
      const doc = payload.doc;
      const md = doc.text ?? "";
      setSource("ocr");
      setOcrLang(doc.lang ?? "");
      // 保存 OCR 上下文，供刷新本地闭环使用（take 即清空，仅此一次可读）
      setOcrSourceRef(payload.sourceRef ?? null);
      setOcrCacheKey(payload.cacheKey ?? "");
      setOcrMode(payload.mode ?? "faithful");
      setOcrBox(payload.box ?? null);
      setOcrPending(!!payload.pending);
      // 空占位：先把进度条点亮到「准备识别」，之后由 vlm-progress 事件推进
      if (payload.pending) {
        setProgress({ phase: "start", stage: "准备识别", progress: 2, elapsedMs: 0 });
      } else {
        setProgress(null);
      }
      // 外部投递带 requestId 时，用它过滤进度（空占位阶段进度条可显示）
      if (payload.requestId) activeRequestIdRef.current = payload.requestId;
      setId(null);
      // image_path 仅字段一致性（编辑器无下游读取方），刷新回传走 ocrSourceRef
      const pathRef = payload.sourceRef?.kind === "path" || payload.sourceRef?.kind === "cachePath"
        ? payload.sourceRef.value
        : null;
      setContent({ kind: "ocr", text: md, html: null, image_path: pathRef });
      syncedKeyRef.current = "";
      setLayoutHtml("");
      setRichView("layout");
      setMode("rich");
      setSavedPath("");
      setCopied(false);
      setLoading(false);
    } catch (e) {
      void api.logLine(`[editor/ocr] parse fail: ${e}`);
    }
  }, []);

  /** 编辑器内刷新：按保存的上下文重新识别，成功则本地闭环更新 state + 覆盖落盘缓存 */
  const doRefreshOcr = useCallback(async () => {
    if (refreshing) return;
    if (!ocrSourceRef || !ocrSourceRef.value) {
      push("原图不可用，无法刷新", "err");
      return;
    }
    const id = crypto.randomUUID();
    activeRequestIdRef.current = id;
    setRefreshing(true);
    setProgress({ phase: "start", stage: "准备识别", progress: 2, elapsedMs: 0 });
    try {
      let text = "";
      let lang = "vlm";
      let lines: import("../../types").OcrLine[] = [];
      if (ocrLang === "vlm") {
        // VLM 路线：显式回传原 mode，避免退化为默认 text
        const doc = await api.ocrVlmRecognize(ocrSourceRef.value, ocrMode, id);
        text = doc.text;
        lang = doc.lang;
        lines = doc.lines;
      } else {
        // 区域刷新：按归一化框从原图裁出选区，再交给大模型识别（轻量引擎已移除）
        if (!ocrBox) {
          push("原图区域缺失，无法刷新", "err");
          return;
        }
        const url = ocrSourceRef.kind === "dataUrl"
          ? ocrSourceRef.value
          : toLocalUrl(ocrSourceRef.value);
        const res = await fetch(url);
        const blob = await res.blob();
        const fullDataUrl = await new Promise<string>((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result));
          fr.onerror = () => reject(fr.error);
          fr.readAsDataURL(blob);
        });
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error("加载原图失败"));
          img.src = fullDataUrl;
        });
        const sx = Math.round(ocrBox.x * img.naturalWidth);
        const sy = Math.round(ocrBox.y * img.naturalHeight);
        const sw = Math.max(1, Math.round(ocrBox.w * img.naturalWidth));
        const sh = Math.max(1, Math.round(ocrBox.h * img.naturalHeight));
        const cv = document.createElement("canvas");
        cv.width = sw;
        cv.height = sh;
        const ctx = cv.getContext("2d");
        if (!ctx) throw new Error("无法裁剪原图");
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
        const doc = await api.ocrVlmRecognize(cv.toDataURL("image/png"), "faithful", id);
        text = doc.text;
        lang = doc.lang;
        lines = doc.lines;
      }
      if (!text.trim()) {
        push("识别结果为空，未覆盖缓存", "err");
        return;
      }
      const doc = { text, lang, lines };
      // 本地闭环：直接更新编辑器 state，不绕 ocrOpenResult / LAST_DOC
      setContent({ kind: "ocr", text, html: null, image_path: ocrSourceRef.kind === "path" ? ocrSourceRef.value : null });
      setOcrLang(lang);
      setOcrPending(false);
      syncedKeyRef.current = "";
      // 覆盖落盘缓存（后端广播 ocr-cache-updated）
      if (ocrCacheKey) {
        const payload: import("../../types").OcrPayload = {
          doc,
          sourceRef: ocrSourceRef,
          cacheKey: ocrCacheKey,
          mode: ocrMode,
          box: ocrBox,
        };
        await api.ocrCachePut(ocrCacheKey, JSON.stringify(payload), lang === "vlm" ? "vlm" : "det-rec");
      }
      push("刷新完成");
    } catch (e) {
      // 取消 / 锁竞争等失败：按本 ID 收口，不写缓存
      const msg = String(e);
      push(msg.includes("已取消") ? "刷新已取消" : `刷新失败：${msg}`, "err");
    } finally {
      activeRequestIdRef.current = null;
      setRefreshing(false);
      setProgress(null);
    }
  }, [refreshing, ocrSourceRef, ocrCacheKey, ocrMode, ocrBox, ocrLang, push]);

  /** loadTranslatePayload 定义在后面（依赖 doTranslate），这里用 ref 让挂载期事件回调拿到最新实现 */
  const loadTranslatePayloadRef = useRef<(raw: string | null) => Promise<boolean>>(async () => false);

  useEffect(() => {
    let alive = true;
    // 首次：窗口创建时后端可能已写入 target（先 open 再挂载的时序）
    void (async () => {
      // 翻译载荷优先：它自带正文，不依赖条目 id
      let rawTrans: string | null = null;
      try {
        rawTrans = await api.editorTakeTranslate();
      } catch {
        rawTrans = null;
      }
      if (alive && rawTrans && (await loadTranslatePayloadRef.current(rawTrans))) return;
      let first = 0;
      try {
        first = (await api.editorTakeTarget()) ?? 0;
      } catch {
        first = 0;
      }
      if (alive && first > 0) await loadTarget(first);
      else if (alive) {
        // 无条目目标时尝试 OCR 结果（避免 OCR 投递先于监听发出的竞态）
        await loadOcr();
        if (alive) setLoading(false);
      }
    })();
    // 长期监听两类投递信号：双击编辑（editor-open）与 OCR 结果（ocr-result）。
    // 不依赖前端 emit 的跨窗口 payload（WebView2 下不可靠），统一走后端 take 原子拉取：
    // 事件与 focus 可能同时触发，但 take 取走即清空，天然幂等不重复加载。
    const pullTarget = () => { if (alive) void loadTarget(); };
    const pullOcr = () => { if (alive) void loadOcr(); };
    const pullTranslate = () => {
      if (!alive) return;
      void api.editorTakeTranslate().then((raw) => { if (alive) void loadTranslatePayloadRef.current(raw); }).catch(() => {});
    };
    let unlistenEntry: (() => void) | undefined;
    let unlistenOcr: (() => void) | undefined;
    let unlistenTrans: (() => void) | undefined;
    void listen("editor-open", pullTarget).then((fn) => {
      if (alive) unlistenEntry = fn;
      else fn();
    });
    void listen("ocr-result", pullOcr).then((fn) => {
      if (alive) unlistenOcr = fn;
      else fn();
    });
    void listen("editor-translate", pullTranslate).then((fn) => {
      if (alive) unlistenTrans = fn;
      else fn();
    });
    // 翻译进度：分块串行时显示「第 n/m 段」
    let unlistenTransProgress: (() => void) | undefined;
    void listen<{ phase: string; index?: number; total?: number; message?: string }>("translate-progress", (e) => {
      if (!alive) return;
      const p = e.payload;
      if (p.phase === "queued") {
        setTransProgress(null);
        setTransStage("排队中，等待上一个任务结束…");
      } else if (p.phase === "loading") {
        setTransProgress(null);
        setTransStage("正在加载本地模型（首次约 3～10 秒）");
      } else if (p.phase === "generating") {
        setTransProgress(p.total ? { index: p.index ?? 1, total: p.total } : null);
        setTransStage(
          p.total && p.total > 1 ? `正在翻译 · 第 ${p.index ?? 1}/${p.total} 段` : "正在翻译",
        );
      } else if (p.phase === "partial") {
        setTransProgress(null);
        setTransStage("部分段落未译出");
      } else if (p.phase === "done" || p.phase === "fail" || p.phase === "cancelled") {
        setTransProgress(null);
        setTransStage("");
      }
    }).then((fn) => {
      if (alive) unlistenTransProgress = fn;
      else fn();
    });
    // OCR 进度：VLM / det-rec 两套事件分别定义载荷，按 requestId 只认本次刷新（E12/H2）
    let unlistenVlmProgress: (() => void) | undefined;
    let unlistenDetProgress: (() => void) | undefined;
    void listen<VlmProgressPayload>("vlm-progress", (e) => {
      if (!alive || !activeRequestIdRef.current) return;
      const p = e.payload;
      if (p.requestId !== activeRequestIdRef.current) return;
      if (p.phase === "done" || p.phase === "fail") setOcrPending(false);
      setProgress({
        phase: p.phase,
        stage: phaseText[p.stage] ?? p.stage ?? "识别中",
        progress: typeof p.progress === "number" ? p.progress : 0,
        elapsedMs: p.elapsedMs,
      });
    }).then((fn) => {
      if (alive) unlistenVlmProgress = fn;
      else fn();
    });
    void listen<DetRecProgressPayload>("ocr-progress", (e) => {
      if (!alive || !activeRequestIdRef.current) return;
      const p = e.payload;
      if (p.requestId !== activeRequestIdRef.current) return;
      const pct = p.total > 0 ? Math.min(100, Math.round((p.attempt / p.total) * 100)) : 0;
      setProgress({
        phase: p.phase,
        stage: phaseText[p.phase] ?? "正在识别",
        progress: pct,
        elapsedMs: p.elapsedMs,
      });
    }).then((fn) => {
      if (alive) unlistenDetProgress = fn;
      else fn();
    });
    // 兜底：窗口每次获得焦点时尝试拉取（覆盖事件在页面就绪前发出的竞态）
    const pull = () => { pullTarget(); pullOcr(); };
    window.addEventListener("focus", pull);
    return () => {
      alive = false;
      unlistenEntry?.();
      unlistenOcr?.();
      unlistenTrans?.();
      unlistenTransProgress?.();
      unlistenVlmProgress?.();
      unlistenDetProgress?.();
      window.removeEventListener("focus", pull);
    };
  }, [loadTarget, loadOcr]);

  // 代码模式：挂载 Monaco
  useEffect(() => {
    if (mode !== "code" || !codeHostRef.current || !content) return;
    let disposed = false;
    let resizeObs: ResizeObserver | null = null;
    let layoutRaf = 0;
    void getMonaco().then((monaco) => {
      if (disposed || !codeHostRef.current) return;
      defineIcCodeTheme(monaco);
      const langRaw = codeLang(content.kind as never) || "";
      const language = LANG_MAP[langRaw.toLowerCase()] || "plaintext";
      const editor = monaco.editor.create(codeHostRef.current, {
        value: codeTextRef.current,
        language,
        theme: IC_CODE_THEME,
        // 关闭 automaticLayout：它内部也用 ResizeObserver，与下方手写观察器重复，
        // 窗口拖动时会双重触发布局重算造成卡顿。这里只保留一处并用 rAF 节流。
        automaticLayout: false,
        fontSize: Math.round(15 * codeZoom),
        lineHeight: Math.round(24 * codeZoom),
        lineNumbers: "on",
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        renderLineHighlight: "all",
        tabSize: 4,
        // 自动换行：长行不再横向溢出，内容可读（用户反馈“看不清”的根因之一）
        wordWrap: "on",
        fontFamily: IC_CODE_FONT,
      });
      monacoRef.current = editor;
      editor.onDidChangeModelContent(() => {
        codeTextRef.current = editor.getValue();
      });
      // 单一尺寸观察器 + rAF 节流：拖动窗口每帧最多布局一次，消除卡顿
      resizeObs = new ResizeObserver(() => {
        if (layoutRaf) return;
        layoutRaf = requestAnimationFrame(() => {
          layoutRaf = 0;
          if (monacoRef.current) monacoRef.current.layout();
        });
      });
      resizeObs.observe(codeHostRef.current);
    });
    return () => {
      disposed = true;
      if (layoutRaf) cancelAnimationFrame(layoutRaf);
      resizeObs?.disconnect();
      monacoRef.current?.dispose();
      monacoRef.current = null;
    };
  }, [mode, content]);

  // 富文本：与 OCR 共用同一个编辑器内核
  const [richEditor, setRichEditor] = useState<Editor | null>(null);
  const richEditorRef = useRef<Editor | null>(null);
  richEditorRef.current = richEditor;
  const [richView, setRichView] = useState<"layout" | "plain" | "source">("layout");
  const [sourceMd, setSourceMd] = useState("");
  const [plainText, setPlainText] = useState("");
  /** 排版视图的当前 HTML：切到纯文本/源码时编辑器会卸载，切回来靠它还原 */
  const [layoutHtml, setLayoutHtml] = useState("");
  /** 文档里是否已有表格：决定表格工具行是否常显（不能靠光标位置判断） */
  const hasTable = useMemo(() => /<table[\s>]/i.test(layoutHtml || content?.html || ""), [layoutHtml, content?.html]);
  /** 已灌进编辑器的内容 key（`id:mode`）。同一窗口会接连打开不同条目，
      因此要按 key 判断"是否需要重灌"，而不是只跑一次。 */
  const syncedKeyRef = useRef("");
  /** 源码↔排版无损往返：未修改源码时用快照 HTML 精确还原，避免使用有损 Markdown 解析 */
  const sourceSnapshotRef = useRef("");
  const htmlSnapshotRef = useRef("");
  /** 行号开关（设置 → 编辑器）；关闭后三视图都不画行号栏 */
  const showLineNumbers = useEditorPrefsStore((s) => s.showLineNumbers);

  /* ---------------- 翻译（本地文本模型，中英双向） ----------------
   * 产品口径：翻译按钮与编辑器一体，译文写进编辑区，顶部「原文 / 译文」切换；
   * 不写回条目、不改剪贴板、不动原图。译文缓存在 localStorage，重开窗口可复用。
   */
  const TRANS_DRAFT_KEY = "ic_trans_draft_v2";
  const [translating, setTranslating] = useState(false);
  const [hasTranslation, setHasTranslation] = useState(false);
  const [transView, setTransView] = useState<"original" | "translated">("original");
  const [transTarget, setTransTarget] = useState<"auto" | "zh" | "en">("auto");
  /** 本次（或上次）实际使用的目标语言，来自后端判定，用于显示「自动：中 → 英」 */
  const [transDetected, setTransDetected] = useState<"zh" | "en">("en");
  /** 分段译文：原文与译文一一对应，切换视图、重翻单段都基于它 */
  const [transSegs, setTransSegs] = useState<TransSegment[] | null>(null);
  const [transProgress, setTransProgress] = useState<{ index: number; total: number } | null>(null);
  /** 翻译阶段文案（加载模型 / 第 n 段 / 部分未译出） */
  const [transStage, setTransStage] = useState<string>("");
  /** 在译文里手动改过的内容：切回原文再切回来时保留，但不回写原文 */
  const transEditedRef = useRef<string | null>(null);

  /** 结构化翻译的产物：原文 JSON / 译文 JSON / 单元清单 / 各单元结果。
      表格行列、合并、列宽、样式全在这两棵树里，切换视图只换树，不会走 Markdown。 */
  const [transDocSrc, setTransDocSrc] = useState<any | null>(null);
  const [transDocOut, setTransDocOut] = useState<any | null>(null);
  const [transUnits, setTransUnits] = useState<{ id: string; text: string }[] | null>(null);
  const [transBadUnitIds, setTransBadUnitIds] = useState<string[]>([]);
  const transResultsRef = useRef<Map<string, string>>(new Map());

  /** 按段拼接一侧文本：cont=true 用单换行，否则用空行，段数与原文永远一致 */
  const joinSegs = useCallback((segs: TransSegment[], side: "src" | "trans") => {
    let out = "";
    for (const s of segs) {
      if (out) out += s.cont ? "\n" : "\n\n";
      out += (side === "src" ? s.src : s.trans).trimEnd();
    }
    return out;
  }, []);

  /** 取当前编辑区的 Markdown（翻译的输入永远以用户眼前看到的内容为准） */
  const currentMarkdown = useCallback((): string => {
    if (mode === "code") return monacoRef.current?.getValue() ?? codeTextRef.current;
    if (richView === "layout" && richEditor) return htmlToMarkdown(richEditor.getHTML());
    if (richView === "source") return sourceMd;
    return sourceMd || content?.text || "";
  }, [mode, richView, richEditor, sourceMd, content]);

  /** 把一份 Markdown 灌进编辑器（三个视图一起同步，避免切视图后内容回退） */
  const applyMarkdown = useCallback((md: string) => {
    const html = markdownToHtml(md);
    setSourceMd(md);
    setLayoutHtml(html);
    setPlainText(htmlToPlainText(html));
    sourceSnapshotRef.current = md;
    htmlSnapshotRef.current = html;
    richEditor?.commands.setContent(html, { emitUpdate: false });
  }, [richEditor]);

  const doTranslate = useCallback(async (textOverride?: string, target?: "auto" | "zh" | "en") => {
    if (translating) return;
    if (mode === "code") {
      push("代码条目不支持翻译，请先切到排版视图", "err");
      return;
    }
    const tgt = target ?? transTarget;

    /* ---------- 结构化通道：排版视图里直接翻文档树 ----------
       表格行列/合并/列宽、列表层级、标题级别、内联格式全部由同一棵树带过去，
       模型只接触"文字"，所以翻完的表格还是原来那张可编辑的表。 */
    if (!textOverride && mode === "rich" && richView === "layout" && richEditor) {
      const srcDoc = richEditor.getJSON();
      const plan = collectDocUnits(srcDoc);
      if (!plan.units.length) {
        push("没有可翻译的文字内容", "err");
        return;
      }
      setTranslating(true);
      setTransProgress(null);
      setTransStage("正在加载本地模型");
      try {
        const res = await api.translateUnits(plan.units, tgt);
        const map = new Map<string, string>(res.units.map((u) => [u.id, u.text]));
        transResultsRef.current = map;
        const { doc: outDoc } = applyDocUnits(srcDoc, plan.units, map, {
          targetZh: res.target === "zh",
        });
        const bad = res.units.filter((u) => u.status !== "ok").map((u) => u.id);
        setTransDocSrc(srcDoc);
        setTransDocOut(outDoc);
        setTransUnits(plan.units);
        setTransBadUnitIds(bad);
        setTransSegs(null);
        setTransDetected(res.target === "zh" ? "zh" : "en");
        transEditedRef.current = null;
        richEditor.commands.setContent(outDoc, { emitUpdate: false });
        const html = richEditor.getHTML();
        const md = htmlToMarkdown(html);
        setLayoutHtml(html);
        setPlainText(htmlToPlainText(html));
        setSourceMd(md);
        sourceSnapshotRef.current = md;
        htmlSnapshotRef.current = html;
        setHasTranslation(true);
        setTransView("translated");
        if (bad.length) {
          push(`${bad.length} 处未译出（已保留原文），可点「重翻未译出」补齐`, "err");
        } else {
          push(`翻译完成 · ${plan.units.length} 处 · ${res.target === "zh" ? "中" : "英"} · 格式原样保留`, "ok");
        }
      } catch (e) {
        const msg = String(e).includes("没有可用的本地文本模型")
          ? "翻译需要本地文本模型，请到「设置 → 模型」下载或指定一个 GGUF"
          : String(e).replace(/^Error:\s*/, "");
        push(msg, "err");
      } finally {
        setTranslating(false);
        setTransProgress(null);
        setTransStage("");
      }
      return;
    }

    const src = (textOverride ?? currentMarkdown()).trim();
    if (!src) {
      push("没有可翻译的内容", "err");
      return;
    }
    setTranslating(true);
    setTransProgress(null);
    setTransStage("正在加载本地模型");
    try {
      const res = await api.translateText(src, tgt);
      const segs = res.segments ?? [];
      setTransSegs(segs);
      setTransDocSrc(null);
      setTransDocOut(null);
      setTransUnits(null);
      setTransBadUnitIds([]);
      setTransDetected(res.target === "zh" ? "zh" : "en");
      transEditedRef.current = null;
      // 一次渲染到位：进度到 100% 时编辑器里必须是完整的全文，不留半截
      applyMarkdown(joinSegs(segs, "trans"));
      setHasTranslation(true);
      setTransView("translated");
      try {
        localStorage.setItem(TRANS_DRAFT_KEY, JSON.stringify({
          src, target: res.target, segments: segs, ts: Date.now(),
        }));
      } catch { /* 存不下就只保留本次会话 */ }
      const bad = segs.filter((s) => s.status !== "ok");
      if (bad.length) {
        push(`${bad.length} 段未译出（第 ${bad.map((s) => s.i).join("、")} 段已用原文占位），点段号可单独重翻`, "err");
      } else {
        push(`翻译完成 · ${segs.length} 段 · ${res.target === "zh" ? "中" : "英"} · 本地机翻`, "ok");
      }
    } catch (e) {
      const msg = String(e).includes("没有可用的本地文本模型")
        ? "翻译需要本地文本模型，请到「设置 → 模型」下载或指定一个 GGUF"
        : String(e).replace(/^Error:\s*/, "");
      push(msg, "err");
    } finally {
      setTranslating(false);
      setTransProgress(null);
      setTransStage("");
    }
  }, [translating, mode, currentMarkdown, transTarget, richEditor, layoutHtml, applyMarkdown, joinSegs, push]);

  /** 只重翻未译出的段（保留已译好的部分，不整篇重跑） */
  /** 重翻未译出的单元（结构化通道：只重跑那几处，其余译文和整棵树都不动） */
  const retryUnits = useCallback(async (ids: string[]) => {
    if (!transDocSrc || !transUnits || !richEditor || translating || !ids.length) return;
    setTranslating(true);
    setTransStage("正在重翻未译出的内容");
    try {
      const res = await api.translateRetryUnits(transUnits, ids, transDetected);
      const map = transResultsRef.current;
      for (const u of res.units) map.set(u.id, u.text);
      transResultsRef.current = map;
      const { doc: outDoc } = applyDocUnits(transDocSrc, transUnits, map, {
        targetZh: transDetected === "zh",
      });
      const bad = res.units.filter((u) => u.status !== "ok").map((u) => u.id);
      const prevBad = transBadUnitIds.filter((id) => !ids.includes(id));
      const stillBad = [...prevBad, ...bad];
      setTransBadUnitIds(stillBad);
      setTransDocOut(outDoc);
      transEditedRef.current = null;
      if (transView === "translated") {
        richEditor.commands.setContent(outDoc, { emitUpdate: false });
        const html = richEditor.getHTML();
        const md = htmlToMarkdown(html);
        setLayoutHtml(html);
        setPlainText(htmlToPlainText(html));
        setSourceMd(md);
        sourceSnapshotRef.current = md;
        htmlSnapshotRef.current = html;
      }
      if (stillBad.length) push(`仍有 ${stillBad.length} 处未译出`, "err");
      else push("未译出的内容已补齐", "ok");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    } finally {
      setTranslating(false);
      setTransStage("");
    }
  }, [transDocSrc, transUnits, richEditor, translating, transDetected, transBadUnitIds, transView, push]);

  const retrySegments = useCallback(async (indices: number[]) => {
    if (!transSegs || translating || !indices.length) return;
    setTranslating(true);
    setTransStage("正在重翻未译出的段落");
    try {
      const res = await api.translateRetrySegments(transSegs, indices, transDetected);
      const segs = res.segments ?? transSegs;
      setTransSegs(segs);
      transEditedRef.current = null;
      if (transView === "translated") applyMarkdown(joinSegs(segs, "trans"));
      const bad = segs.filter((s) => s.status !== "ok");
      if (bad.length) push(`仍有 ${bad.length} 段未译出：第 ${bad.map((s) => s.i).join("、")} 段`, "err");
      else push("未译出的段落已补齐", "ok");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    } finally {
      setTranslating(false);
      setTransStage("");
    }
  }, [transSegs, translating, transDetected, transView, applyMarkdown, joinSegs, push]);

  /** 原文 / 译文切换：结构化通道下直接换整棵文档树，表格结构两侧完全一致 */
  const switchTransView = useCallback((next: "original" | "translated") => {
    if (next === transView) return;
    if (transDocSrc && transDocOut && richEditor) {
      if (transView === "translated") transEditedRef.current = JSON.stringify(richEditor.getJSON());
      let json = next === "translated" ? transDocOut : transDocSrc;
      if (next === "translated" && transEditedRef.current) {
        try { json = JSON.parse(transEditedRef.current); } catch { /* 解析失败就用原始译文树 */ }
      }
      richEditor.commands.setContent(json, { emitUpdate: false });
      const html = richEditor.getHTML();
      const md = htmlToMarkdown(html);
      setLayoutHtml(html);
      setPlainText(htmlToPlainText(html));
      setSourceMd(md);
      sourceSnapshotRef.current = md;
      htmlSnapshotRef.current = html;
      setTransView(next);
      return;
    }
    if (!transSegs) return;
    if (transView === "translated") transEditedRef.current = currentMarkdown();
    if (next === "translated") {
      applyMarkdown(transEditedRef.current ?? joinSegs(transSegs, "trans"));
    } else {
      applyMarkdown(joinSegs(transSegs, "src"));
    }
    setTransView(next);
  }, [transView, transDocSrc, transDocOut, richEditor, transSegs, currentMarkdown, applyMarkdown, joinSegs]);

  /** 把翻译载荷灌进编辑器（其它窗口「翻译」按钮走这里）。target 为空则自动判向 */
  const loadTranslatePayload = useCallback(async (raw: string | null): Promise<boolean> => {
    if (!raw) return false;
    let payload: { text?: string; target?: string } = {};
    try {
      payload = JSON.parse(raw) as { text?: string; target?: string };
    } catch {
      return false;
    }
    const text = (payload.text ?? "").trim();
    if (!text) return false;
    const tgt: "auto" | "zh" | "en" = payload.target === "zh" || payload.target === "en" ? payload.target : "auto";
    setTransTarget(tgt);
    setSource("translate");
    setId(null);
    setLoading(false);
    setSavedPath("");
    setCopied(false);
    setImgZoom(1);
    setHasTranslation(false);
    setTransView("original");
    setTransSegs(null);
    setTransDocSrc(null);
    setTransDocOut(null);
    setTransUnits(null);
    setTransBadUnitIds([]);
    transResultsRef.current = new Map();
    transEditedRef.current = null;
    syncedKeyRef.current = "";
    setMode("rich");
    setRichView("layout");
    setContent({ kind: "text", text, html: null, image_path: null });
    applyMarkdown(text);
    // 命中同一段原文 + 同一语向的缓存才复用；语向不同宁可重译，避免「中文翻出来还是中文」
    try {
      const cached = JSON.parse(localStorage.getItem(TRANS_DRAFT_KEY) ?? "null") as
        | { src: string; target: string; segments: TransSegment[]; ts: number }
        | null;
      if (cached?.segments?.length) {
        const zhChars = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
        const letters = (text.match(/[A-Za-z\u4e00-\u9fff]/g) ?? []).length || 1;
        const expect = tgt === "auto" ? (zhChars / letters >= 0.2 ? "en" : "zh") : tgt;
        if (cached.src.trim() === text && cached.target === expect) {
          setTransSegs(cached.segments);
          setTransDetected(expect === "zh" ? "zh" : "en");
          applyMarkdown(joinSegs(cached.segments, "trans"));
          setHasTranslation(true);
          setTransView("translated");
          push("已用缓存的译文，可点翻译按钮重来一遍");
          return true;
        }
      }
    } catch { /* 缓存读取失败就走正常翻译 */ }
    // 结构化通道要求编辑器已就绪：把新内容灌进去后等一帧再译，避免退化成纯文本翻译
    window.setTimeout(() => {
      if (richEditorRef.current) void doTranslate(undefined, tgt);
      else void doTranslate(text, tgt);
    }, 260);
    return true;
  }, [applyMarkdown, doTranslate, joinSegs, push]);
  loadTranslatePayloadRef.current = loadTranslatePayload;

  // 打开编辑器就后台预热文本模型：点翻译时不再等冷启动
  useEffect(() => {
    if (mode === "code" || content?.kind === "image") return;
    const timer = window.setTimeout(() => { void api.translatePrewarm(); }, 1200);
    return () => window.clearTimeout(timer);
  }, [mode, content?.kind]);

  // content 到达后同步进共用编辑器；Markdown 原文（无 html）时也按 Markdown 解析
  useEffect(() => {
    if (!richEditor || !content || mode !== "rich") return;
    const key = `${id ?? 0}:${mode}`;
    if (syncedKeyRef.current === key) return;
    // 兜底：历史条目 / 旁路来源的 html、text 可能残留 CF_HTML 头（Version/StartHTML/SourceURL），
    // 打开编辑器时先剥掉再渲染。code 模式已在上面 return，不会被清洗影响源码。
    const cleanHtml = content.html ? stripClipboardHeader(content.html) : null;
    const cleanText = cleanHtml ? "" : stripPlainHeader(content.text ?? "");
    const html = cleanHtml || markdownToHtml(cleanText);
    const md = cleanHtml ? htmlToMarkdown(cleanHtml) : cleanText;
    richEditor.commands.setContent(html, { emitUpdate: false });
    setSourceMd(md);
    setPlainText(htmlToPlainText(html));
    setLayoutHtml(html);
    sourceSnapshotRef.current = md;
    htmlSnapshotRef.current = html;
    syncedKeyRef.current = key;

    // 换了一份内容：上一次的译文树与单元清单全部作废，避免把旧译文套到新文档上
    setTransDocSrc(null);
    setTransDocOut(null);
    setTransUnits(null);
    setTransBadUnitIds([]);
    setTransSegs(null);
    setHasTranslation(false);
    setTransView("original");
    transResultsRef.current = new Map();
    transEditedRef.current = null;
  }, [richEditor, content, mode, id]);

  /**
   * 三视图切换（排版 · 源码 · 文本，三者内容互通）
   * - 排版 ⇄ 源码：方案 B，谁改谁赢；源码未改动时用进源码前的 HTML 快照精确还原（表格合并/对齐/代码块不丢）
   * - 排版 → 文本：单向出口。文本是纯文本视图，编辑会丢掉全部格式；只能回排版（回排版时按纯文本重建版式）
   * - 源码 → 文本：把 Markdown 渲染后取纯文本；文本 → 源码不允许（按钮置灰）
   */
  const switchRichView = useCallback((next: "layout" | "plain" | "source") => {
    if (next === richView) return;
    if (richView === "plain" && next === "source") return;
    // 排版视图下 richEditor 才有实例；其余视图一律用 layoutHtml 兜底，不做实例守卫（否则按钮假死）
    const html = richEditor ? richEditor.getHTML() : layoutHtml;
    if (next === "layout") {
      if (richView === "source") {
        const restored = sourceMd === sourceSnapshotRef.current && htmlSnapshotRef.current
          ? htmlSnapshotRef.current
          : markdownToHtml(sourceMd);
        setLayoutHtml(restored);
      } else if (richView === "plain") {
        const rebuilt = plainToHtml(plainText);
        const md = htmlToMarkdown(rebuilt);
        setLayoutHtml(rebuilt);
        setSourceMd(md);
        sourceSnapshotRef.current = md;
        htmlSnapshotRef.current = rebuilt;
      }
      setRichView("layout");
      return;
    }
    if (richView === "layout") {
      if (next === "source") {
        const md = htmlToMarkdown(html);
        setSourceMd(md);
        sourceSnapshotRef.current = md;
        htmlSnapshotRef.current = html;
      } else {
        setPlainText(htmlToPlainText(html));
      }
      setLayoutHtml(html);
      setRichView(next);
      return;
    }
    // 源码 → 文本
    const srcHtml = sourceMd === sourceSnapshotRef.current && htmlSnapshotRef.current
      ? htmlSnapshotRef.current
      : markdownToHtml(sourceMd);
    setPlainText(htmlToPlainText(srcHtml));
    setRichView("plain");
  }, [richEditor, richView, sourceMd, layoutHtml, plainText]);


  const doSave = useCallback(async () => {
    if (id === null || saving) return;
    setSaving(true);
    try {
      let text: string;
      let html: string | null;
      if (mode === "code") {
        // 代码源码原样保存：代码里出现 "Version:" 等字样是合法内容，不能清洗
        text = monacoRef.current ? monacoRef.current.getValue() : codeTextRef.current;
        html = null;
      } else if (richView === "source") {
        html = stripClipboardHeader(markdownToHtml(sourceMd));
        text = htmlToPlainText(html);
      } else if (richView === "plain") {
        // 文本视图：内容本身就是纯文本，按行重建段落 HTML，不再解析 Markdown
        text = stripPlainHeader(plainText);
        html = stripClipboardHeader(plainToHtml(plainText));
      } else {
        html = stripClipboardHeader(richEditor ? richEditor.getHTML() : layoutHtml);
        text = stripPlainHeader(richEditor ? richEditor.getText() : htmlToPlainText(layoutHtml));
      }
      if (source === "stash") {
        await api.stashUpdateText(id, text);
      } else {
        await api.saveEntryText(id, text, html, lockTokenRef.current);
      }
      push(t("editorSaved"));
      // 条目保存：后端已 notify_clipboard；资料夹保存：直接刷新列表
      void api.closeEntryEditor();    } catch (e) {
      push(t("editorSaveFail") + ": " + String(e), "err");
    } finally {
      setSaving(false);
    }
  }, [id, saving, mode, richEditor, richView, sourceMd, push, t, source]);

  /** OCR 来源：当前 Markdown 源（编辑实时同步到 sourceMd，源码视图直接绑定 textarea） */
  const ocrMarkdown = sourceMd || content?.text || "";
  const suspiciousOcrMath = source === "ocr" && hasSuspiciousMath(ocrMarkdown);

  const doCopy = useCallback(async () => {
    try {
      if (mode === "code") {
        const code = monacoRef.current?.getValue() ?? codeTextRef.current;
        await api.ocrCopyRich(code, "");
      } else if (richView === "layout") {
        const blocks = parseOcrMarkdown(ocrMarkdown);
        if (blocks.length) {
          await api.ocrCopyRich(blocksToClipboardText(blocks), blocksToClipboardHtml(blocks));
        } else {
          await api.ocrCopyRich(richEditor?.getText() ?? htmlToPlainText(layoutHtml), "");
        }
      } else if (richView === "source") {
        await api.ocrCopyRich(ocrMarkdown, "");
      } else {
        await api.ocrCopyRich(plainText, "");
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch (e) {
      void api.logLine(`[editor] copy fail: ${e}`);
    }
  }, [mode, richView, ocrMarkdown, richEditor, layoutHtml, plainText]);

  /** 导出真源：强制锁 layout 视图，从 TipTap getJSON() 取快照，等待最后一帧事务/IME 结束后再导出。 */
  const getExportDoc = useCallback(async (fmt: ExportFormat): Promise<ExportDoc> => {
    const title = (source === "ocr" ? "OCR识别结果" : (content?.kind || "InfoCard"))
      .replace(/[\\/:*?"<>|]/g, " ").trim() || "InfoCard";
    let doc: ExportDoc;
    if (mode === "code") {
      doc = codeToExportDoc(monacoRef.current?.getValue() ?? codeTextRef.current, title);
    } else {
      if (richView !== "layout") setRichView("layout");
      let html: string;
      if (richEditor) {
        // getJSON 是结构真源；getHTML 是同一份文档的序列化，导出解析器消费 HTML。
        const json = richEditor.getJSON();
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        html = richEditor.getHTML();
      } else if (richView === "source") {
        html = sourceMd === sourceSnapshotRef.current && htmlSnapshotRef.current
          ? htmlSnapshotRef.current
          : markdownToHtml(sourceMd);
      } else {
        html = layoutHtml || markdownToHtml(ocrMarkdown);
      }
      doc = htmlToExportDoc(html, title);
    }
    // 图片节点 / align 公式截图：把相对 key 解析成二进制后再交给各格式生成器
    return hydrateExportImages(doc, fmt, { mathImageFallback });
  }, [mode, richView, richEditor, layoutHtml, sourceMd, ocrMarkdown, source, content, mathImageFallback]);

  const doExport = useCallback(async (fmt: ExportFormat) => {
    if (exporting) return;
    setExporting(true);
    setExportPercent(2);
    setExportStage("正在读取排版内容");
    try {
      const doc = await getExportDoc(fmt);
      setExportOpen(false);
      setExportStage("正在选择保存位置");
      const { path, warnings } = await exportDocument(doc, fmt, {
        mathImageFallback,
        onProgress: (percent, label) => { setExportPercent(percent); setExportStage(label); },
      });
      if (!path) return; // 用户在「另存为」里取消，不写文件也不提示
      setSavedPath(path);
      setExportPercent(100);
      setExportStage("导出完成");
      push(`已保存到 ${path.split(/[\\/]/).pop()}`);
      // 公式图片兜底提示（带序号，方便用户回去改）
      const mathImg = warnings.filter((w) => w.kind === "math-image" && w.index);
      if (mathImg.length) {
        push(`有 ${mathImg.length} 个公式以图片嵌入（序号 ${mathImg.map((w) => w.index).join("、")}），可手动替换`, "err");
      }
    } catch (e) {
      void api.logLine(`[editor] export fail: ${e}`);
      push("导出失败: " + String(e), "err");
    } finally {
      setExporting(false);
      setExportStage("");
      setExportPercent(0);
    }
  }, [getExportDoc, push, exporting, mathImageFallback]);

  /** R8：MathLive 可视化框变化时同步源码 state */
  const onMathFieldChange = useCallback((latex: string) => {
    if (mathSyncLock.current) return;
    setMathLatex(latex);
  }, []);

  /** R8：源码框变化时同步到 MathLive 可视化框 */
  const onMathSourceChange = useCallback((value: string) => {
    setMathLatex(value);
    mathSyncLock.current = true;
    mathFieldRef.current?.setValue(value);
    // MathLive 的 setValue 会同步派发 input，锁只需挡住本次同步；下一个事件循环释放
    window.setTimeout(() => { mathSyncLock.current = false; }, 0);
  }, []);

  /** 关闭公式弹窗：收起虚拟键盘、复位手写与同步状态 */
  const closeMathDialog = useCallback(() => {
    mathFieldRef.current?.hideVirtualKeyboard();
    setMathHandwritingOpen(false);
    setMathLatex("");
    setMathEditPos(null);
    mathSyncLock.current = false;
    setMathOpen(false);
    // 公式弹窗关了，屏幕键盘不能留在桌面上
    void api.closeMathKeyboard().catch(() => {});
  }, []);

  /**
   * 公式屏幕键盘：独立 Tauri 窗口（可拖、可跨显示器），贴着编辑器右侧落位。
   * 键面是放大后的结构图（分式/根号/上下标/求和/多行对齐/占位符），点了就往公式里插。
   */
  const openMathKeyboard = useCallback(async () => {
    try {
      const win = getCurrentWindow();
      const [pos, size, scale, monitor] = await Promise.all([
        win.outerPosition(),
        win.outerSize(),
        win.scaleFactor(),
        currentMonitor(),
      ]);
      const safeScale = scale > 0 ? scale : 1;
      const x0 = pos.x / safeScale;
      const y0 = pos.y / safeScale;
      const w0 = size.width / safeScale;
      const h0 = size.height / safeScale;
      const kbW = 560;
      const kbH = 300;
      const gap = 8;
      let x = x0 + w0 - 32;
      let y = y0 + Math.round(h0 * 0.16);
      if (monitor) {
        const ms = monitor.scaleFactor > 0 ? monitor.scaleFactor : 1;
        const mx = monitor.position.x / ms;
        const my = monitor.position.y / ms;
        const mw = monitor.size.width / ms;
        const mh = monitor.size.height / ms;
        x = Math.max(mx + gap, Math.min(x, mx + mw - kbW - gap));
        y = Math.max(my + gap, Math.min(y, my + mh - kbH - gap));
      }
      await api.openMathKeyboard(Math.round(x), Math.round(y));
    } catch (e) {
      void api.logLine(`[mathkbd] open fail: ${String(e)}`);
      push(`打开屏幕键盘失败：${String(e)}`, "err");
    }
  }, [push]);

  // 公式弹窗内对矩阵/cases/aligned/方程组等环境动态增减行列：
  // 优先调用 MathLive 原生命令保留光标位置；若未生效则回退到 LaTeX 环境改写。
  const runMathGridOp = useCallback(
    (op: MathGridOp) => {
      const cmdMap: Record<MathGridOp, "addRowAfter" | "removeRow" | "addColumnAfter" | "removeColumn"> = {
        addRow: "addRowAfter",
        removeRow: "removeRow",
        addCol: "addColumnAfter",
        removeCol: "removeColumn",
      };
      const mf = mathFieldRef.current;
      if (mf && mf.execCommand(cmdMap[op])) return;
      const cur = mf?.getValue() ?? mathLatex;
      const next = adjustMathGrid(cur, op);
      if (next && next !== cur) {
        onMathSourceChange(next);
        mf?.focus();
      }
    },
    [mathLatex, onMathSourceChange],
  );

  // 屏幕键盘把「点了哪个结构」发过来 → 插进当前公式（光标落在第一个占位符里）
  useEffect(() => {
    if (!mathOpen) return;
    let unInsert: (() => void) | undefined;
    let unGridOp: (() => void) | undefined;
    void listen<string>("math-key-insert", (ev) => {
      const latex = ev.payload;
      if (typeof latex !== "string" || !latex) return;
      const mf = mathFieldRef.current;
      if (mf) {
        mf.insert(latex);
        mf.focus();
      } else {
        setMathLatex((v) => `${v}${latex}`);
      }
    }).then((f) => {
      unInsert = f;
    });
    void listen<MathGridOp>("math-grid-op", (ev) => {
      const op = ev.payload;
      if (op === "addRow" || op === "removeRow" || op === "addCol" || op === "removeCol") {
        runMathGridOp(op);
      }
    }).then((f) => {
      unGridOp = f;
    });
    return () => {
      unInsert?.();
      unGridOp?.();
    };
  }, [mathOpen, runMathGridOp]);

  /** 打开公式弹窗：插入模式 */
  const openMathInsert = useCallback(() => {
    setMathEditPos(null);
    setMathLatex("");
    setMathDisplay(false);
    setMathHandwritingOpen(false);
    setMathOpen(true);
  }, []);

  /** 打开公式弹窗：编辑已有节点（保持行内/独立类型不变） */
  const openMathEdit = useCallback((latex: string, pos: number, display: boolean) => {
    setMathEditPos(pos);
    setMathLatex(latex);
    setMathDisplay(display);
    setMathHandwritingOpen(false);
    setMathOpen(true);
  }, []);

  /** 插入或更新公式：试渲染校验通过才写入 TipTap 节点 */
  const doInsertMath = useCallback(() => {
    if (!richEditor || !mathLatex.trim()) return;
    // 落库前把 MathLive 专用占位符去掉，KaTeX / Word 导出都认不出 \placeholder
    const latex = latexForStore(mathLatex);
    if (!latex) {
      push("公式里只有占位符，先填点内容", "err");
      return;
    }
    try {
      katex.renderToString(latex, { throwOnError: true, displayMode: mathDisplay });
    } catch {
      push("LaTeX 语法有误，请检查", "err");
      return;
    }
    const chain = richEditor.chain().focus();
    if (mathEditPos !== null) {
      const ok = mathDisplay
        ? chain.updateBlockMath({ latex, pos: mathEditPos }).run()
        : chain.updateInlineMath({ latex, pos: mathEditPos }).run();
      if (!ok) push("公式节点已变化，请重新点击公式编辑", "err");
    } else if (mathDisplay) {
      chain.insertBlockMath({ latex }).run();
    } else {
      chain.insertInlineMath({ latex }).run();
    }
    closeMathDialog();
  }, [richEditor, mathLatex, mathDisplay, mathEditPos, push, closeMathDialog]);

  /** 一键插入整条完整公式模板：内容与结构一次到位，直接落成公式节点 */
  const insertFullMath = useCallback((latex: string, display: boolean) => {
    if (!richEditor) return;
    try {
      katex.renderToString(latex, { throwOnError: true, displayMode: display });
    } catch {
      push("模板公式渲染失败，请检查 LaTeX", "err");
      return;
    }
    const chain = richEditor.chain().focus();
    if (display) chain.insertBlockMath({ latex }).run();
    else chain.insertInlineMath({ latex }).run();
  }, [richEditor, push]);

  /** 删除当前正在编辑的公式节点 */
  const doDeleteMath = useCallback(() => {
    if (!richEditor || mathEditPos === null) return;
    const ok = mathDisplay
      ? richEditor.chain().focus().deleteBlockMath({ pos: mathEditPos }).run()
      : richEditor.chain().focus().deleteInlineMath({ pos: mathEditPos }).run();
    if (!ok) push("公式节点已变化，请重新点击公式删除", "err");
    closeMathDialog();
  }, [richEditor, mathEditPos, mathDisplay, push, closeMathDialog]);

  const mathPreview = (() => {
    if (!mathLatex.trim()) return "";
    try {
      return katex.renderToString(latexForPreview(mathLatex), { throwOnError: true, displayMode: mathDisplay });
    } catch (e) {
      return `⚠ ${String(e).slice(0, 100)}`;
    }
  })();

  const doClose = useCallback(() => {
    void api.closeEntryEditor();
  }, []);

  // 同步窗口最大化/全屏状态（resized 事件在最大化、还原、进出全屏时都会触发）
  useEffect(() => {
    const win = winRef.current;
    const sync = () => {
      void Promise.all([win.isMaximized(), win.isFullscreen()])
        .then(([m, f]) => {
          setMaximized(m);
          setFullscreen(f);
        })
        .catch(() => {});
    };
    sync();
    let unlisten: (() => void) | undefined;
    let alive = true;
    void win.onResized(() => { if (alive) sync(); }).then((fn) => {
      if (alive) unlisten = fn;
      else fn();
    }).catch(() => {});
    return () => { alive = false; unlisten?.(); };
  }, []);

  // 标题栏拖动：纯手动单路径，与主窗 TitleBar 一致（不绑定原生 drag-region，避免双重进入）
  const startDrag = useCallback(() => {
    void winRef.current.startDragging().catch(() => {});
  }, []);

  // 置顶（always-on-top）：窗口级开关，随时切换；图标点亮表示已置顶
  const [pinned, setPinned] = useState(false);
  const togglePin = useCallback(() => {
    void (async () => {
      const next = !pinned;
      try {
        await winRef.current.setAlwaysOnTop(next);
        setPinned(next);
        // 写进条目数据：下次打开这条条目时按它恢复
        if (id && source === "entry") {
          await api.setEntryOnTop(id, next).catch(() => {
            push("置顶状态未能保存", "err");
          });
        }
        push(next ? "已置顶：窗口保持在最前面" : "已取消置顶", "ok");
      } catch {
        push("置顶失败，请重试", "err");
      }
    })();
  }, [pinned, push, id, source]);

  // 打开窗口时读一次真实置顶状态，图标与窗口行为保持一致
  useEffect(() => {
    void winRef.current.isAlwaysOnTop().then(setPinned).catch(() => {});
  }, []);

  // 最大化 / 还原（保留任务栏、可继续拖动）
  const toggleMax = useCallback(() => {
    const win = winRef.current;
    void (async () => {
      try {
        if (await win.isFullscreen()) await win.setFullscreen(false);
        await win.toggleMaximize();
        setMaximized(await win.isMaximized());
        setFullscreen(false);
      } catch { /* ignore */ }
    })();
  }, []);

  // 真全屏 F11 式（隐藏标题栏与任务栏，Esc 退出；无按钮，仅键盘 F11 触发）
  const applyFullscreen = useCallback(() => {
    const win = winRef.current;
    void (async () => {
      try {
        const next = !(await win.isFullscreen());
        if (next && (await win.isMaximized())) await win.unmaximize();
        await win.setFullscreen(next);
        setFullscreen(next);
        setMaximized(next ? false : await win.isMaximized());
      } catch { /* ignore */ }
    })();
  }, []);

  // 内容缩放：仅作用于编辑内容字号，不缩放窗口 UI。
  // 富文本 13px × richZoom；代码 13px × codeZoom（Monaco updateOptions 同步）。
  const applyZoom = useCallback((nextRich: number, nextCode: number) => {
    const clamp = (n: number) => Math.min(2.5, Math.max(0.6, Math.round(n * 100) / 100));
    const r = clamp(nextRich);
    const c = clamp(nextCode);
    setRichZoom(r);
    setCodeZoom(c);
    const ed = monacoRef.current;
    if (ed) ed.updateOptions({ fontSize: Math.round(15 * c), lineHeight: Math.round(24 * c) });
  }, []);

  useEffect(() => {
    const body = document.querySelector(".ee-body");
    const onWheel = (ev: Event) => {
      const e = ev as WheelEvent;
      if (!e.ctrlKey && !e.metaKey) return;
      // Monaco 会在自身容器 stopPropagation 吞掉 wheel，必须在捕获阶段提前拦截，
      // 否则代码页 Ctrl+滚轮缩放失效（富文本页无此问题）。
      e.preventDefault();
      e.stopPropagation();
      const delta = e.deltaY < 0 ? 0.1 : -0.1;
      if (mode === "code") applyZoom(richZoom, codeZoom + delta);
      else applyZoom(richZoom + delta, codeZoom);
    };
    body?.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => body?.removeEventListener("wheel", onWheel, { capture: true });
  }, [mode, richZoom, codeZoom, applyZoom]);

  // 导出菜单：点击菜单以外任意位置即关闭（含标题栏按钮、正文、工具栏）
  useEffect(() => {
    if (!exportOpen) return;
    const onDown = (e: PointerEvent) => {
      const wrap = exportWrapRef.current;
      if (wrap && !wrap.contains(e.target as Node)) setExportOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [exportOpen]);

  // 快捷键 Ctrl+S 保存 / Esc 关闭 / Ctrl+± 缩放 / Ctrl+0 复位
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void doSave();
      } else if (e.key === "F11") {
        // F11 切换真全屏（阻止浏览器/WebView 默认全屏）
        e.preventDefault();
        applyFullscreen();
      } else if (e.key === "Escape") {
        e.preventDefault();
        // 导出菜单打开时 Esc 只关菜单；否则真全屏下退出全屏，再否则关闭窗口
        if (exportOpen) setExportOpen(false);
        else if (fullscreen) void winRef.current.setFullscreen(false).then(() => setFullscreen(false)).catch(() => {});
        else doClose();
      } else if (e.ctrlKey || e.metaKey) {
        if (e.key === "+" || e.key === "=") {
          e.preventDefault();
          if (mode === "code") applyZoom(richZoom, codeZoom + 0.1);
          else applyZoom(richZoom + 0.1, codeZoom);
        } else if (e.key === "-" || e.key === "_") {
          e.preventDefault();
          if (mode === "code") applyZoom(richZoom, codeZoom - 0.1);
          else applyZoom(richZoom - 0.1, codeZoom);
        } else if (e.key === "0") {
          e.preventDefault();
          applyZoom(1, 1);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [doSave, doClose, mode, richZoom, codeZoom, applyZoom, fullscreen, applyFullscreen, exportOpen]);

  // Ctrl/⌘ 按住状态：仅此状态下链接才显示手指光标，其余时候保持正常文本光标。
  // 键盘松开 / 窗口失焦都要清除，避免「粘住」导致光标一直是手型。
  const [ctrlHeld, setCtrlHeld] = useState(false);
  useEffect(() => {
    const sync = (e: KeyboardEvent | Event) => {
      if (e instanceof KeyboardEvent) setCtrlHeld(e.ctrlKey || e.metaKey);
      else setCtrlHeld(false);
    };
    const onKey = (e: KeyboardEvent) => sync(e);
    const onBlur = () => setCtrlHeld(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const kindLabelText = content ? content.kind : "";
  // 进度条显示：外部投递进度（空占位）与本次刷新进度都显示
  const busy = !!progress && progress.phase !== "done" && progress.phase !== "fail";

  // 代码条目整窗暗色（富文本保持跟随主题）
  const darkWindow = mode === "code" && content !== null;

  return (
    <div className={`ee-root${darkWindow ? " ee-dark" : ""}${maximized ? " ee-maximized" : ""}${fullscreen ? " ee-fullscreen" : ""}${ctrlHeld ? " ee-ctrl-down" : ""}`}>
      <header
        className="ee-titlebar"
        onMouseDown={(e) => {
          // 只认左键；点在按钮上时不触发窗口拖动（与主窗 TitleBar 策略一致）
          if (e.button !== 0) return;
          if ((e.target as HTMLElement).closest("button")) return;
          startDrag();
        }}
      >
        <div className="ee-title">
          {source === "ocr" ? <FileText size={15} /> : <FileCode2 size={15} />}
          <span>
            {source === "ocr"
              ? "OCR 识别结果"
              : source === "stash"
                ? "资料夹 · 编辑"
                : source === "translate"
                  ? "翻译"
                  : t("entryEditorTitle")}
          </span>
          {source === "ocr" ? (
            <span className="ee-kind">{ocrLang === "vlm" ? "大模型" : ocrLang}</span>
          ) : (
            kindLabelText && <span className="ee-kind">{kindLabelZh(kindLabelText)}</span>
          )}
          {hasTranslation && <span className="ee-kind ee-kind-trans">{transView === "translated" ? "译文" : "原文"}</span>}
        </div>
        <div className="ee-actions">
          {content?.kind !== "image" && mode !== "code" && (
            <>
              <div className="ee-trans-dir" role="group" aria-label="翻译方向">
                {([
                  ["auto", "自动", `自动判定：${transDetected === "zh" ? "英 → 中" : "中 → 英"}`],
                  ["en", "中→英", "强制把中文译成英文"],
                  ["zh", "英→中", "强制把英文译成中文"],
                ] as const).map(([key, label, hint]) => (
                  <button
                    key={key}
                    type="button"
                    className={transTarget === key ? "on" : ""}
                    title={hint}
                    onClick={() => setTransTarget(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {hasTranslation && (
                <div className="ee-view-switch ee-trans-switch" aria-label="原文与译文">
                  <button
                    type="button"
                    className={transView === "original" ? "on" : ""}
                    onClick={() => switchTransView("original")}
                    title="查看原文"
                  >
                    <span>原文</span>
                  </button>
                  <button
                    type="button"
                    className={transView === "translated" ? "on" : ""}
                    onClick={() => switchTransView("translated")}
                    title="查看译文"
                  >
                    <span>译文</span>
                  </button>
                </div>
              )}
              <button
                type="button"
                className={`ee-win-btn ee-trans-btn${translating ? " on" : ""}`}
                onClick={() => {
                  if (translating) {
                    void api.translateCancel();
                    setTransStage("正在取消…");
                    return;
                  }
                  void doTranslate();
                }}
                title={translating ? "取消翻译" : "翻译：本地模型，中英互译，仅供参考"}
                aria-label={translating ? "取消翻译" : "翻译"}
              >
                {translating ? <X size={15} /> : <Languages size={15} />}
              </button>
            </>
          )}
          {source === "ocr" && (
            <button
              type="button"
              className="ee-win-btn"
              onClick={() => void doRefreshOcr()}
              disabled={refreshing}
              title="刷新识别结果"
              aria-label="刷新识别结果"
            >
              <RefreshCw size={15} />
            </button>
          )}
          {source === "entry" && id !== null && (
            <button type="button" className="ee-save" onClick={() => void doSave()} disabled={loading || saving}>
              {saving ? <Check size={14} /> : <Save size={14} />}
              <span>{saving ? t("editorSaving") : t("save")}</span>
            </button>
          )}
          {source === "stash" && content?.kind !== "image" && (
            <button type="button" className="ee-save" onClick={() => void doSave()} disabled={loading || saving}>
              {saving ? <Check size={14} /> : <Save size={14} />}
              <span>{saving ? t("editorSaving") : t("save")}</span>
            </button>
          )}
          {content?.kind !== "image" && (
          <button type="button" className={`ee-win-btn${copied ? " on" : ""}`} onClick={() => void doCopy()} title="复制全部" aria-label="复制全部">
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </button>
          )}
          {content?.kind !== "image" && (
          <div className="ee-export-wrap" ref={exportWrapRef}>
            <button
              type="button"
              className={`ee-win-btn${exportOpen ? " on" : ""}`}
              onClick={() => setExportOpen((v) => !v)}
              title="导出"
              aria-label="导出"
            >
              <Download size={15} />
            </button>
            {exportOpen && (
              <div className="ee-export-menu">
                <div className="ee-export-hint" title="所有公式（含多行对齐）均导出为可编辑的 Word 公式（OMML）">公式均为可编辑 Word 公式</div>
                <button onClick={() => void doExport("txt")}>TXT 纯文本</button>
                <button onClick={() => void doExport("md")}>Markdown</button>
                {mode !== "code" && <button onClick={() => void doExport("csv")}>CSV 表格</button>}
                {mode !== "code" && <button onClick={() => void doExport("xlsx")}>Excel 表格 (.xlsx)</button>}
                {mode !== "code" && <button onClick={() => void doExport("docx")}>Word 文档 (.docx)</button>}
                <button onClick={() => void doExport("html")}>HTML 网页</button>
                <button onClick={() => void doExport("png")}>PNG 图片</button>
                <button onClick={() => void doExport("pdf")}>PDF（图片式）</button>
              </div>
            )}
          </div>
          )}
          <button
            type="button"
            className={`ee-win-btn${pinned ? " on" : ""}`}
            onClick={togglePin}
            title={pinned ? "取消置顶" : "置顶（窗口保持在最前面）"}
            aria-label={pinned ? "取消置顶" : "置顶"}
            aria-pressed={pinned}
          >
            {/* 与主界面标题栏同一个状态表达：开=实心图钉，关=斜线图钉 */}
            <PinIcon size={15} filled={pinned} off={!pinned} />
          </button>
          <button
            type="button"
            className="ee-win-btn"
            onClick={toggleMax}
            title={maximized ? "还原" : "最大化"}
            aria-label={maximized ? "还原" : "最大化"}
          >
            {maximized ? <RestoreIcon size={14} /> : <MaximizeIcon size={14} />}
          </button>
          <button type="button" className="ee-win-btn ee-win-close" onClick={doClose} title={t("close")} aria-label={t("close")}>
            <X size={16} />
          </button>
        </div>
      </header>

      {source === "ocr" && (busy || ocrPending) && progress && (
        <div className="ee-progress">
          <div className="ee-progress-bar" style={{ width: `${Math.max(4, progress.progress)}%` }} />
          <span className="ee-progress-label">{progress.stage} · {progress.progress}%</span>
        </div>
      )}
      {translating && (
        <div className="ee-progress ee-trans-progress">
          <div
            className="ee-progress-bar"
            style={{ width: transProgress ? `${Math.round((transProgress.index / transProgress.total) * 100)}%` : "8%" }}
          />
          <span className="ee-progress-label">
            {transStage || (transProgress ? `正在翻译 · 第 ${transProgress.index}/${transProgress.total} 段` : "正在翻译")}
          </span>
          <button type="button" className="ee-progress-cancel" onClick={() => void api.translateCancel()}>
            取消
          </button>
        </div>
      )}
      {!translating && hasTranslation && (
        (transUnits && transBadUnitIds.length > 0) ||
        (transSegs && transSegs.some((s) => s.status !== "ok"))
      ) && (
        <div className="ee-trans-bad" role="status">
          <span>未译出：</span>
          {transUnits ? (
            <span className="ee-trans-bad-count">{transBadUnitIds.length} 处（已保留原文）</span>
          ) : (
            (transSegs ?? []).filter((s) => s.status !== "ok").map((s) => (
              <button key={s.i} type="button" onClick={() => void retrySegments([s.i])} title="只重翻这一段">
                第 {s.i} 段
              </button>
            ))
          )}
          <button
            type="button"
            className="ee-trans-bad-all"
            onClick={() =>
              transUnits
                ? void retryUnits(transBadUnitIds)
                : void retrySegments((transSegs ?? []).filter((s) => s.status !== "ok").map((s) => s.i))
            }
          >
            重翻未译出
          </button>
        </div>
      )}
      {exporting && (
        <div className="ee-export-progress" role="status" aria-live="polite">
          <div className="ee-export-progress-bar" style={{ width: `${Math.max(4, exportPercent)}%` }} />
          <span className="ee-export-progress-label">{exportStage} · {exportPercent}%</span>
        </div>
      )}

      <div className="ee-body">
        {loading ? (
          <div className="ee-loading"><span className="spinner" /></div>
        ) : content === null ? (
          <div className="ee-empty">从列表双击条目打开</div>
        ) : content.kind === "image" && content.image_path ? (
          <div className="ee-image-view">
            <div className="ee-image-bar">
              <button
                type="button"
                className="ee-win-btn"
                title="缩小"
                onClick={() => setImgZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
              >
                <Minus size={14} />
              </button>
              <span className="ee-image-zoom">{Math.round(imgZoom * 100)}%</span>
              <button
                type="button"
                className="ee-win-btn"
                title="放大"
                onClick={() => setImgZoom((z) => Math.min(6, +(z + 0.25).toFixed(2)))}
              >
                <Plus size={14} />
              </button>
              <button type="button" className="ee-image-fit" onClick={() => setImgZoom(1)}>
                适应窗口
              </button>
            </div>
            <div className="ee-image-stage">
              <img
                src={toLocalUrl(content.image_path)}
                alt=""
                draggable={false}
                style={{ transform: `scale(${imgZoom})` }}
                onWheel={(e) => {
                  e.preventDefault();
                  setImgZoom((z) => Math.min(6, Math.max(0.25, +(z + (e.deltaY < 0 ? 0.15 : -0.15)).toFixed(2))));
                }}
              />
            </div>
          </div>
        ) : mode === "code" ? (
          <div ref={codeHostRef} className="ee-code-host" />
        ) : (
          <div className="ee-rich-wrap">
            <div className="ee-toolbar-row">
              <div className="ee-toolbar" role="toolbar" aria-label="富文本格式">
                {(() => { void toolTick; return null; })()}
                {RICH_TOOLBAR.map((btn) =>
                  btn.key.startsWith("sep") ? (
                    <span key={btn.key} className="ee-toolbar-sep" aria-hidden="true" />
                  ) : btn.key === "formula" ? (
                    <div key={btn.key} className="ee-list-btn-wrap">
                      <button
                        type="button"
                        className="ee-toolbar-btn"
                        title={btn.title}
                        disabled={!richEditor || richView !== "layout"}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => openMathInsert()}
                      >
                        {btn.icon}
                      </button>
                      <button
                        type="button"
                        className="ee-list-btn-caret"
                        title="整条公式模板：一键插入完整公式（内容与结构）"
                        disabled={!richEditor || richView !== "layout"}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(ev) => {
                          const r = ev.currentTarget.getBoundingClientRect();
                          setMathTplMenu((prev) => prev ? null : { x: Math.max(6, Math.min(r.left - 140, window.innerWidth - 230)), y: r.bottom + 4 });
                        }}
                      >▾</button>
                    </div>
                  ) : btn.key === "ol" || btn.key === "ul" ? (
                    <div key={btn.key} className="ee-list-btn-wrap">
                      <button
                        type="button"
                        className={`ee-toolbar-btn${richEditor && btn.active?.(richEditor) ? " active" : ""}`}
                        title={btn.title}
                        disabled={!richEditor || richView !== "layout"}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => { richEditor && btn.run(richEditor); }}
                      >
                        {btn.icon}
                      </button>
                      <button
                        type="button"
                        className="ee-list-btn-caret"
                        title={btn.key === "ol" ? "选择编号样式（1./a./i./A.）" : "选择项目符号（•/◦/▪）"}
                        disabled={!richEditor || richView !== "layout"}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(ev) => {
                          const kind = btn.key as "ol" | "ul";
                          const r = ev.currentTarget.getBoundingClientRect();
                          setListMenu(listMenu?.kind === kind ? null : { kind, x: r.left, y: r.bottom + 4 });
                        }}
                      >▾</button>
                    </div>
                  ) : (
                    <button
                      key={btn.key}
                      type="button"
                      className={`ee-toolbar-btn${richEditor && btn.active?.(richEditor) ? " active" : ""}`}
                      title={btn.title}
                      disabled={!richEditor || richView !== "layout"}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        richEditor && btn.run(richEditor);
                      }}
                    >
                      {btn.icon}
                    </button>
                  ),
                )}
              </div>
              <div className="ee-view-switch" aria-label="内容视图">
                <button
                  type="button"
                  className={richView === "layout" ? "on" : ""}
                  title="排版"
                  onClick={() => switchRichView("layout")}
                ><FileText size={13} /><span>排版</span></button>
                <button
                  type="button"
                  className={richView === "source" ? "on" : ""}
                  title={richView === "plain" ? "文本视图是无格式出口，不能再切到源码" : "源码（Markdown）"}
                  disabled={richView === "plain"}
                  onClick={() => switchRichView("source")}
                ><CodeIcon size={13} /><span>源码</span></button>
                <button
                  type="button"
                  className={richView === "plain" ? "on" : ""}
                  title="文本（纯文本，编辑会去掉所有格式）"
                  onClick={() => switchRichView("plain")}
                ><AlignLeft size={13} /><span>文本</span></button>
              </div>
            </div>
            {/* 列表样式菜单：portal 到窗口 body，固定定位，浮在工具栏之上不被裁剪 */}
            {listMenu && createPortal(
              <div
                className="ee-list-menu"
                style={{ position: "fixed", left: listMenu.x, top: listMenu.y }}
                onMouseDown={(e) => e.stopPropagation()}
              >
                {(listMenu.kind === "ol" ? ORDERED_VARIANTS : BULLET_VARIANTS).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    title={opt.hint}
                    onClick={() => {
                      if (!richEditor) return;
                      if (listMenu.kind === "ol") setOrderedVariant(richEditor, opt.value as OrderedVariant);
                      else setBulletVariant(richEditor, opt.value as BulletVariant);
                      setListMenu(null);
                    }}
                  >{opt.label}</button>
                ))}
              </div>,
              document.body,
            )}
            {/* 整条公式模板：一键插入完整公式节点，与结构片段弹窗互补 */}
            {mathTplMenu && createPortal(
              <div
                className="ee-quick-menu"
                style={{ position: "fixed", left: mathTplMenu.x, top: mathTplMenu.y }}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <div className="ee-quick-menu-title">整条公式模板 · 一键插入</div>
                {FULL_MATH_TEMPLATES.map((t) => (
                  <button
                    key={t.label}
                    type="button"
                    title={t.latex}
                    onClick={() => {
                      insertFullMath(t.latex, !!t.display);
                      setMathTplMenu(null);
                    }}
                  >{t.label}</button>
                ))}
              </div>,
              document.body,
            )}
            {/* 表格工具：文档里有表格就常显（不再等光标落到单元格里才冒出来） */}
            {mode === "rich" && richView === "layout" && hasTable && (
              <div className="ee-table-toolbar" role="toolbar" aria-label="表格工具">
                {TABLE_TOOLBAR.map((btn) =>
                  btn.icon === null ? (
                    <span key={btn.key} className="ee-toolbar-sep" aria-hidden="true" />
                  ) : (
                    <button
                      key={btn.key}
                      type="button"
                      className={`ee-table-tool-btn${richEditor && btn.active?.(richEditor) ? " active" : ""}`}
                      title={btn.title}
                      aria-label={btn.label ?? btn.title}
                      disabled={!richEditor || !!btn.disabled?.(richEditor)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => richEditor && btn.run(richEditor)}
                    >
                      {btn.icon}
                      {btn.label && <span className="ee-table-tool-label">{btn.label}</span>}
                    </button>
                  ),
                )}
                {/* 边框 / 底色：只在表格工具栏出现，右键菜单不再有 */}
                <span className="ee-toolbar-sep" aria-hidden="true" />
                <TableStyleMenu editor={richEditor} />
              </div>
            )}
            {/* 文本视图的常驻提示条：独立区域，在滚动区之外，正文永远压不到它下面 */}
            {richView === "plain" && (
              <div className="ee-plain-note">
                纯文本视图 · 在此编辑会去掉所有格式（粗体、表格、列表、公式），返回排版时按纯文本重建
              </div>
            )}
            <div className="ee-rich-scroll">
              <div
                className="ee-rich-zoom"
                data-view={richView}
                style={{
                  fontSize: `${17.5 * richZoom}px`,
                  lineHeight: 1.8,
                  ["--ee-line-num-size" as string]: `${16 * richZoom}px`,
                  ["--ee-line-num-width" as string]: `${2.4 * 17.5 * richZoom}px`,
                }}
              >
                {richView === "layout" ? (
                  <RichTextEditor
                    initialHtml={layoutHtml || content.html || markdownToHtml(content.text)}
                    placeholder={source === "ocr" ? "OCR 识别内容可直接编辑…" : "在此编辑内容…"}
                    onReady={setRichEditor}
                    onUpdate={(html) => {
                      const md = htmlToMarkdown(html);
                      setSourceMd(md);
                      setLayoutHtml(html);
                      sourceSnapshotRef.current = md;
                      htmlSnapshotRef.current = html;
                    }}
                    onSelectionUpdate={() => setToolTick((n) => n + 1)}
                    onOpenUrl={(url) => void api.openUrl(url).catch(() => push("打开链接失败", "err"))}
                    onEditMath={openMathEdit}
                    onImageError={(msg) => push(msg, "err")}
                  />
                ) : richView === "source" ? (
                  <div className="ee-src-wrap">
                    <DocRichArea
                      value={sourceMd}
                      onChange={setSourceMd}
                      className="ee-source-editor"
                      ariaLabel="Markdown 源码"
                    />
                  </div>
                ) : (
                  <div className="ee-plain-wrap">
                    <DocRichArea
                      value={plainText}
                      onChange={setPlainText}
                      className="ee-plain-editor"
                      ariaLabel="纯文本"
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      <footer className="ee-footer">
        {hasTranslation && <span className="ee-trans-hint">本地机翻，仅供参考</span>}
        {source === "ocr" ? (
          <>
            <span className="ee-saved" title={savedPath}>
              {savedPath ? `已保存到 ${savedPath.split(/[\\/]/).pop()}` : (ocrMarkdown ? `${ocrMarkdown.length} 字符 · 可直接编辑 · 表格右键可操作行列` : "等待识别")}
            </span>
            {suspiciousOcrMath && <span className="ee-suspicious-math" title="公式结构可能不完整，点击公式可重新编辑">公式识别可疑 · 请点击校对</span>}
            <span>{t("editorRichMode")} · {Math.round(richZoom * 100)}%</span>
          </>
        ) : (
          <>
            <span>{mode === "code" ? t("editorCodeMode") : t("editorRichMode")} · {Math.round((mode === "code" ? codeZoom : richZoom) * 100)}%</span>
            <span>{t("editorHint")}</span>
          </>
        )}
      </footer>

      {mathOpen && (
        <div
          className="ee-math-overlay"
          onMouseDown={(e) => {
            // R10：只点遮罩空白处才关闭；点弹窗/虚拟键盘不关闭
            if (e.target === e.currentTarget) closeMathDialog();
          }}
        >
          <div
            className="ee-math-dialog"
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                if (mathHandwritingOpen) setMathHandwritingOpen(false);
                else closeMathDialog();
              } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                doInsertMath();
              }
            }}
          >
            <div className="ee-math-title">
              {mathEditPos === null ? "插入公式" : "编辑公式"}
              <span className="ee-math-title-hint">在上方公式里点一下即可定位光标 · Ctrl+Enter 保存 · Esc 关闭</span>
            </div>
            <div className="ee-math-mode">
              <button type="button" className={!mathDisplay ? "on" : ""} disabled={mathEditPos !== null} onClick={() => setMathDisplay(false)}>行内</button>
              <button type="button" className={mathDisplay ? "on" : ""} disabled={mathEditPos !== null} onClick={() => setMathDisplay(true)}>独立</button>
              {mathEditPos !== null && <span className="ee-math-mode-note">编辑时保持原公式类型</span>}
              <button type="button" className="ee-math-source-toggle" onClick={() => void openMathKeyboard()}>屏幕键盘</button>
              <button type="button" className="ee-math-source-toggle" onClick={() => setMathHandwritingOpen((v) => !v)}>
                {mathHandwritingOpen ? "收起手写" : "手写公式"}
              </button>
            </div>
            <div className="ee-math-templates">
              {MATH_TEMPLATES.map((t) => (
                <button key={t.label} type="button" onClick={() => {
                  const mf = mathFieldRef.current;
                  if (mf) mf.insert(t.latex);
                  else setMathLatex((v) => (v ? `${v}\n${t.latex}` : t.latex));
                }}>{t.label}</button>
              ))}
              {/* 占位符：单独一个按钮，光标处直接插一个灰底方块（MathLive 的 \placeholder{}） */}
              <button
                type="button"
                className="ee-math-ph-btn"
                title="插入空占位框：先在键盘上点结构（分式/根号等），空格处再用它"
                onClick={() => {
                  const mf = mathFieldRef.current;
                  if (mf) mf.insert("\\placeholder{}");
                  else setMathLatex((v) => (v ? `${v}\\placeholder{}` : "\\placeholder{}"));
                }}
              >占位符 □</button>
            </div>
            {/* 动态行列结构生成器：矩阵 / 分段函数 / 多行对齐 / 方程组 / 阵列均支持任意 m×n 与后续 +/− 行列 */}
            {(() => {
              const meta = MATH_GRID_KINDS.find((g) => g.id === gridKind) ?? MATH_GRID_KINDS[0];
              const insertGrid = (r = gridRows, c = gridCols) => {
                const latex = buildMathGrid(gridKind, r, meta.allowCols ? c : 1);
                const mf = mathFieldRef.current;
                if (mf) {
                  mf.insert(latex);
                  mf.focus();
                } else {
                  setMathLatex((v) => (v ? `${v}\n${latex}` : latex));
                }
              };
              const canEditGrid = hasMathGrid(mathLatex);
              return (
                <div className="ee-math-grid-bar">
                  <span className="ee-math-grid-label">行列结构</span>
                  <select
                    className="ee-math-grid-select"
                    value={gridKind}
                    aria-label="公式结构类型"
                    onChange={(e) => {
                      const nextKind = e.target.value as MathGridKind;
                      const nextMeta = MATH_GRID_KINDS.find((g) => g.id === nextKind);
                      setGridKind(nextKind);
                      if (nextMeta && !nextMeta.allowCols) setGridCols(1);
                      else if (nextMeta && gridCols < 2) setGridCols(nextMeta.defaultCols);
                    }}
                  >
                    {MATH_GRID_KINDS.map((g) => (
                      <option key={g.id} value={g.id}>{g.label}</option>
                    ))}
                  </select>
                  <label className="ee-math-grid-dim">
                    <span>行</span>
                    <input
                      type="number"
                      min={1}
                      max={12}
                      value={gridRows}
                      onChange={(e) => setGridRows(Math.max(1, Math.min(12, Number(e.target.value) || 1)))}
                    />
                  </label>
                  {meta.allowCols && (
                    <label className="ee-math-grid-dim">
                      <span>列</span>
                      <input
                        type="number"
                        min={1}
                        max={12}
                        value={gridCols}
                        onChange={(e) => setGridCols(Math.max(1, Math.min(12, Number(e.target.value) || 1)))}
                      />
                    </label>
                  )}
                  <button type="button" className="ee-math-grid-insert" onClick={() => insertGrid()}>
                    插入 {gridRows}×{meta.allowCols ? gridCols : 1}
                  </button>
                  <span className="ee-math-grid-sep" aria-hidden="true" />
                  {(meta.allowCols ? [[2, 2], [3, 3], [4, 4]] : [[2, 1], [3, 1], [4, 1]]).map(([r, c]) => (
                    <button
                      key={`${r}x${c}`}
                      type="button"
                      className="ee-math-grid-preset"
                      title={`快速插入 ${r}×${c}`}
                      onClick={() => { setGridRows(r); setGridCols(c); insertGrid(r, c); }}
                    >{meta.allowCols ? `${r}×${c}` : `${r}行`}</button>
                  ))}
                  {canEditGrid && (
                    <>
                      <span className="ee-math-grid-sep" aria-hidden="true" />
                      <button type="button" className="ee-math-grid-op" title="增加一行" onClick={() => runMathGridOp("addRow")}>+行</button>
                      <button type="button" className="ee-math-grid-op" title="减少一行" onClick={() => runMathGridOp("removeRow")}>−行</button>
                      <button type="button" className="ee-math-grid-op" title="增加一列" onClick={() => runMathGridOp("addCol")}>+列</button>
                      <button type="button" className="ee-math-grid-op" title="减少一列" onClick={() => runMathGridOp("removeCol")}>−列</button>
                    </>
                  )}
                </div>
              );
            })()}
            <div className="ee-math-full-tpls">
              <span className="ee-math-full-tpls-label">整条模板 · 一键插入完整公式</span>
              <div className="ee-math-full-tpls-row">
                {FULL_MATH_TEMPLATES.map((t) => (
                  <button key={t.label} type="button" title={t.latex} onClick={() => {
                    const mf = mathFieldRef.current;
                    if (mf) mf.insert(t.latex);
                    else setMathLatex((v) => (v ? `${v}\n${t.latex}` : t.latex));
                  }}>{t.label}</button>
                ))}
              </div>
            </div>
            {mathHandwritingOpen ? (
              <HandwriteMath
                onRecognized={(latex) => {
                  onMathSourceChange(latex);
                  setMathHandwritingOpen(false);
                  mathFieldRef.current?.focus();
                }}
                onClose={() => setMathHandwritingOpen(false)}
              />
            ) : null}
            <div className="ee-math-split">
              <div className="ee-math-split-col">
                <div className="ee-math-split-label">所见即所得</div>
                {/* 整个框都是点击区：点空白处也要把光标送进公式，避免"这一片点不进去" */}
                <div
                  className="ee-math-field-wrap"
                  onMouseDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    const field = e.currentTarget.querySelector("math-field") as
                      | (HTMLElement & { focus?: () => void })
                      | null;
                    field?.focus?.();
                  }}
                >
                  <MathField
                    ref={mathFieldRef}
                    initialValue={mathLatex}
                    onChange={onMathFieldChange}
                  />
                </div>
              </div>
              <div className="ee-math-split-col">
                <div className="ee-math-split-label">LaTeX 源码（可直接改）</div>
                <textarea
                  className="ee-math-input"
                  value={mathLatex}
                  onChange={(e) => onMathSourceChange(e.target.value)}
                  placeholder="例如 \\frac{a}{b} 或 \\sum_{i=1}^{n} i；多行请用 \\begin{aligned}...\\end{aligned}"
                  spellCheck={false}
                />
              </div>
            </div>
            <div className={`ee-math-preview${mathPreview.startsWith("⚠") ? " invalid" : ""}`}
              dangerouslySetInnerHTML={{ __html: mathPreview || "<span class='ee-math-hint'>实时预览</span>" }}
            />
            <div className="ee-math-actions">
              {mathEditPos !== null && <button type="button" className="danger" onClick={doDeleteMath}>删除</button>}
              <button type="button" onClick={closeMathDialog}>取消</button>
              <button type="button" className="primary" onClick={doInsertMath} disabled={!mathLatex.trim() || mathPreview.startsWith("⚠")}>
                {mathEditPos === null ? "插入" : "保存"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 纯文本按空行分段转成 <p>，保留换行；URL 转成真正的 <a>，使 Ctrl+点击可跳转 */
function escapeHtmlToParagraphs(text: string): string {
  // 先转义HTML特殊字符（URL 里的 & 会变 &amp;，在 href 属性中仍是正确编码）
  const esc = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  // 把 http/https/ftp URL 包成 <a>（TipTap autolink 对 setContent 注入的静态 HTML 不生效，
  // 必须在这里生成真实锚点，否则 Ctrl+点击拿不到 href）。尾随标点不并入链接。
  const withLinks = esc.replace(
    /\b((?:https?|ftp):\/\/[^\s<>"']+)/gi,
    (whole, url: string) => {
      const trail = url.match(/[.,;:!?)\]}，。；：！？）】]+$/)?.[0] ?? "";
      const href = trail ? url.slice(0, -trail.length) : url;
      return `<a href="${href}">${href}</a>${trail}`;
    },
  );
  return withLinks
    .split(/\n\s*\n/)
    .map((para) => `<p>${para.split("\n").join("<br>")}</p>`)
    .join("");
}
