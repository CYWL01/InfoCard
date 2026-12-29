import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import {
  ChevronRight,
  Clipboard,
  Download,
  Eraser,
  ExternalLink,
  FileText,
  FolderOpen,
  Github,
  Globe,
  ImagePlus,
  Info,
  Key,
  Layers,
  Moon,
  Palette as PaletteIcon,
  Plus,
  RefreshCw,
  Languages,
  Cube,
  Search,
  Sun,
  Trash2,
  Upload,
  User,
  Wrench,
  Settings2,
  X,
  Pencil,
} from "../../lib/phosphor-icons";
import BrandMark from "../../components/BrandMark";
import Modal from "../../components/Modal";
import SelectField from "../../components/SelectField";
import Toasts from "../../components/Toasts";
import { api, getDataRoot, saveBackgroundImage, setDataRoot, toLocalUrl, type LogLineEntry } from "../../lib/api";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { blobToBase64 } from "../../lib/ocr-export";
import { isBuiltinWatermarkId, normalizeDefaultWatermarkId } from "../../lib/watermark-builtin";
import { refreshSettings, useClipboardStore } from "../../store/clipboard";
import { useI18nStore } from "../../store/i18n";
import { useThemeStore, type LogoColor, type Theme } from "../../store/theme";
import { useSurfaceStore } from "../../store/surface";
import { useEditorPrefsStore } from "../../store/editorPrefs";
import { useBackgroundStore } from "../../store/background";
import { useToastStore } from "../../store/toast";
import type { BackgroundAsset, BackupStats, Settings, WatermarkAsset } from "../../types";
import { formatBytes, formatBytesApprox } from "../../lib/format-bytes";
import {
  ALL_SIZE_STATES,
  DEFAULT_SIZE,
  SIZE_STATE_LABEL,
  W_MIN,
  W_MAX,
  H_MIN,
  H_MAX,
  type SizeState,
  type WinSize,
  explicitSizeFromSettings,
  effectiveSize,
  validateSize,
  sizeToPatch,
  loadCurrentState,
  clearTunedSize,
} from "../../lib/window-size-config";

/** 预设尺寸标记：值等于出厂默认 = 默认值，否则 = 已保存（拖动会直接写回） */
type SizeStatus = "default" | "saved";
const SIZE_STATUS_TEXT: Record<SizeStatus, string> = {
  default: "默认值",
  saved: "已保存",
};

/** 清空数据选项按 1→5 从左到右排列（2 列网格行优先） */
const CLEAR_PART_LABEL = {
  entries: "剪贴板数据",
  ocr: "OCR 缓存数据",
  logs: "日志数据",
  cards: "信息卡片数据",
  stash: "资料夹数据",
} as const;

function sizeStatusOf(s: Partial<Settings> | null | undefined, state: SizeState): SizeStatus {
  const e = explicitSizeFromSettings(s, state);
  const d = DEFAULT_SIZE[state];
  return e && (e.w !== d.w || e.h !== d.h) ? "saved" : "default";
}
import {
  ActionBar,
  ActionRow,
  DangerRow,
  GroupTitle,
  KeycapRow,
  SECTION_GROUPS,
  Segmented,
  SECTION_NAV,
  SettingRow,
  SettingSection,
  Toggle,
  type SectionId,
} from "./settings-ui";import "./settings.css";

/** 侧边栏图标：无彩色、随文字明暗，选中时继承强调色反白 */
const NAV_ICONS: Record<SectionId, ReactNode> = {
  "sec-general": <Wrench size={15} />,
  "sec-look": <PaletteIcon size={15} />,
  "sec-models": <Cube size={15} />,
  "sec-watermark": <Layers size={15} />,
  "sec-keys": <Key size={15} />,
  "sec-data": <Settings2 size={15} />,
  "sec-about": <Info size={15} />,
};
const DEFAULT_SETTINGS: Settings = {
  mask_sensitive: true,
  stash_mask_sensitive: true,
  autohide: true,
  winv_takeover: true,
  autostart: false,
  default_watermark_id: "",
  default_watermark_mode: "tile",
  clipboard_w: null,
  clipboard_h: null,
  infocard_narrow_w: null,
  infocard_narrow_h: null,
  infocard_wide_w: null,
  infocard_wide_h: null,
  stash_shortcut: "Win+W",
  stash_shortcut_enabled: true,
  card_shortcut: "Alt+W",
  card_shortcut_enabled: true,
  card_wide_shortcut: "Alt+E",
  card_wide_shortcut_enabled: true,
};

/** 读成 base64（不带 data: 前缀），交给 Rust 落盘 */
function fileToBase64(f: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result || "");
      resolve(s.includes(",") ? s.slice(s.indexOf(",") + 1) : s);
    };
    r.onerror = () => reject(new Error("读取图片失败"));
    r.readAsDataURL(f);
  });
}

/**
 * 背景图导入压缩：先缩到最长边 1920px，再转 WebP(q=0.82)。
 * 原图较小或浏览器不支持时回退原文件，Rust 端会做魔数校验。
 */
async function prepareBackgroundImage(f: File): Promise<{ dataB64: string; ext: string }> {
  if (typeof createImageBitmap === "function") {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(f);
      const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(bitmap, 0, 0, w, h);
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, "image/webp", 0.82)
        );
        if (blob) return { dataB64: await fileToBase64(blob), ext: "webp" };
      }
    } catch {
      /* 回退原文件 */
    } finally {
      bitmap?.close?.();
    }
  }
  const ext = (f.name.split(".").pop() || "jpg").toLowerCase();
  return { dataB64: await fileToBase64(f), ext };
}

/** 快速粘贴默认键位：第 1~9 条 Alt+1…Alt+9，第 10 条 Alt+0 */
const DEFAULT_ALT_KEYS = ["Alt+1", "Alt+2", "Alt+3", "Alt+4", "Alt+5", "Alt+6", "Alt+7", "Alt+8", "Alt+9", "Alt+0"];

/** 可录制的快捷键目标；alt0…alt9 对应快速粘贴的第 1~10 条 */
type RecTarget = "shot" | "show" | "stash" | "card" | "cardwide" | "pin" | `alt${number}`;

type ModelSourceItem = { id: string; label: string; mirror: string; note: string };

type ModelCatalogItem = {
  id: string;
  name: string;
  params: string;
  quant: string;
  file: string;
  size_mb: number;
  size_bytes: number;
  tier: string;
  homepage: string;
  hf_url: string;
  hardware: string;
  note: string;
  source: string;
  mirror: string;
  sources: ModelSourceItem[];
  downloaded: boolean;
  active: boolean;
  bundled: boolean;
  bundled_present: boolean;
  path: string;
};

type OcrOptionItem = {
  id: string;
  name: string;
  subtitle: string;
  size_mb: number;
  size_bytes: number;
  sources: ModelSourceItem[];
  installed: boolean;
  active: boolean;
  requires_runtime: boolean;
  runtime_ready: boolean;
  pros: string;
  cons: string;
  note: string;
  model_path: string;
  mmproj_path: string;
};

type EngineState = {
  backend: "cuda" | "vulkan" | "cpu";
  device: string;
  reason: string;
  runtime_gpu: boolean;
  runtime_cuda: boolean;
  runtime_vulkan: boolean;
  force_cpu: boolean;
  devices: { id: string; name: string; backend: string; total_mb: number; free_mb: number; discrete: boolean }[];
  hybrid: boolean;
  multi_gpu: boolean;
  cpu_threads: number;
  model_mb: number;
  vram_free_mb: number;
  ram_total_mb: number;
  ram_avail_mb: number;
};

type OcrUpdateState = {
  ok: boolean;
  has_update: boolean;
  current: string;
  latest: string;
  latest_date: string;
  url: string;
  hf_url: string;
  builtin_model: string;
  builtin_mmproj: string;
  builtin_model_sha256: string;
  builtin_mmproj_sha256: string;
  builtin_bytes: number;
  message: string;
};

const OCR_PROJECT_URL = "https://github.com/xiaomi-research/Xiaomi-OCR-0";
const OCR_HF_URL = "https://huggingface.co/xiaomi-research/Xiaomi-OCR-0";
const APP_RELEASES_URL = "https://github.com/CYWL01/InfoCard/releases";
const MODEL_TIERS = ["轻量", "均衡", "高质量", "旗舰"] as const;
const TIER_HINTS: Record<(typeof MODEL_TIERS)[number], string> = {
  轻量: "随包或小体积，速度快，适合短句与低配机器",
  均衡: "质量与速度平衡，大多数机器推荐",
  高质量: "长文与正式文本更稳，需要更多显存或内存",
  旗舰: "更强质量，体积大，请按本机显存与内存谨慎评估",
};

function tierSlug(tier: string): string {
  if (tier === "轻量") return "light";
  if (tier === "均衡") return "balanced";
  if (tier === "高质量") return "quality";
  if (tier === "旗舰") return "flagship";
  return "other";
}

function engineBackendLabel(backend: EngineState["backend"]): string {
  return backend === "cuda" ? "CUDA" : backend === "vulkan" ? "Vulkan" : "CPU";
}

/** Auto-planner outcome label shown in the engine strip. */
function enginePlanLabel(engine: EngineState): string {
  if (engine.force_cpu) return "手动锁定只用 CPU";
  if (engine.backend === "cpu") return "CPU 兜底";
  if (engine.multi_gpu) return `多卡 ${engineBackendLabel(engine.backend)}（${engine.devices.length} 张）`;
  if (engine.hybrid) return "GPU + CPU 混合分层";
  return `整卡 ${engineBackendLabel(engine.backend)}`;
}

function formatMb(mb: number, empty = "未知"): string {
  if (!Number.isFinite(mb) || mb <= 0) return empty;
  return formatBytes(mb * 1024 * 1024).text;
}

function modelBytes(m: Pick<ModelCatalogItem, "size_bytes" | "size_mb">): number {
  return m.size_bytes > 0 ? m.size_bytes : Math.max(0, m.size_mb) * 1024 * 1024;
}

type ModelFit = {
  level: "full" | "hybrid" | "cpu" | "low" | "pending";
  label: string;
  detail: string;
};

/** Evaluate a model against the current user's GPU/VRAM and system memory. */
function evaluateModelFit(model: ModelCatalogItem, engine: EngineState | null): ModelFit {
  if (!engine) {
    return { level: "pending", label: "检测中…", detail: "等待读取当前硬件信息" };
  }
  const bytes = modelBytes(model);
  const modelMb = Math.max(1, bytes / (1024 * 1024));
  const modelText = formatBytes(bytes || modelMb * 1024 * 1024).text;
  const ramTotal = engine.ram_total_mb || 0;
  const ramAvail = engine.ram_avail_mb || ramTotal;
  const gpus = engine.devices.filter(
    (d) =>
      d.discrete &&
      ((d.backend === "cuda" && engine.runtime_cuda) || (d.backend === "vulkan" && engine.runtime_vulkan)),
  );
  const vramFree = gpus.reduce((sum, d) => sum + Math.max(0, d.free_mb), 0);
  const vramTotal = gpus.reduce((sum, d) => sum + Math.max(0, d.total_mb), 0);
  const cpuFit = (): ModelFit => {
    if (ramTotal > 0 && ramTotal < modelMb + 1536) {
      return {
        level: "low",
        label: "内存可能不足",
        detail: `模型约 ${modelText}，当前系统内存 ${formatMb(ramTotal)}，可能无法加载或非常卡顿`,
      };
    }
    if (ramTotal > 0 && ramAvail < modelMb + 1024) {
      return {
        level: "low",
        label: "内存可能不足",
        detail: `模型约 ${modelText}，当前可用内存仅 ${formatMb(ramAvail)}（总内存 ${formatMb(ramTotal)}），建议先关闭占内存的程序`,
      };
    }
    return {
      level: "cpu",
      label: "纯 CPU",
      detail: ramTotal > 0
        ? `无可用独显或当前锁定 CPU，由 CPU 运行（可用内存 ${formatMb(ramAvail)}），速度较慢`
        : "无可用独显或当前锁定 CPU，由 CPU 运行，速度较慢",
    };
  };

  if (engine.force_cpu) {
    const cpu = cpuFit();
    return { ...cpu, detail: `已手动锁定「只用 CPU」；${cpu.detail}` };
  }
  if (gpus.length === 0 || vramFree <= 0) {
    return cpuFit();
  }
  const backendName = engineBackendLabel(engine.backend === "cpu" ? "cpu" : engine.backend);
  if (vramFree >= modelMb + 1280) {
    return {
      level: "full",
      label: "整卡运行",
      detail: `可用显存 ${formatMb(vramFree)}，可完整容纳约 ${modelText} 的模型（${backendName} 单卡/多卡）`,
    };
  }
  const usableVram = Math.max(0, vramFree - 1024);
  const spillMb = Math.max(modelMb - usableVram, 0);
  const ramNeed = spillMb + 1024;
  if (ramTotal > 0 && ramTotal < ramNeed + 512) {
    return {
      level: "low",
      label: "内存可能不足",
      detail: `可用显存 ${formatMb(vramFree)} 不足以整卡容纳约 ${modelText}，混合运行还需要系统内存约 ${formatMb(ramNeed)}，当前总内存仅 ${formatMb(ramTotal)}`,
    };
  }
  if (ramAvail < ramNeed) {
    return {
      level: "low",
      label: "内存可能不足",
      detail: `可用显存 ${formatMb(vramFree)} 不足整卡，混合运行需要约 ${formatMb(ramNeed)} 可用内存，当前仅剩 ${formatMb(ramAvail)}`,
    };
  }
  if (vramFree >= 1024 || vramTotal >= 2048) {
    return {
      level: "hybrid",
      label: "GPU + CPU 混合",
      detail: `可用显存 ${formatMb(vramFree)} 不足以整卡容纳约 ${modelText}，由显卡分担部分层、系统内存承担其余层（可用内存 ${formatMb(ramAvail)}）`,
    };
  }
  return cpuFit();
}

/**
 * 文本水印缩略图自适应字号：锁定容器宽高，二分求解不溢出的最大字号（7px–28px），
 * 短文本自动放大、长文本自动缩小并换行，保证完整显示不截断。
 */
function WmThumbText({ text }: { text: string }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const spanRef = useRef<HTMLSpanElement>(null);
  const [fontSize, setFontSize] = useState(18);

  useEffect(() => {
    const wrap = wrapRef.current;
    const span = spanRef.current;
    if (!wrap || !span) return;
    const fit = () => {
      const style = window.getComputedStyle(wrap);
      const padX = parseFloat(style.paddingLeft || "0") + parseFloat(style.paddingRight || "0");
      const padY = parseFloat(style.paddingTop || "0") + parseFloat(style.paddingBottom || "0");
      const maxW = Math.max(12, wrap.clientWidth - padX);
      const maxH = Math.max(12, wrap.clientHeight - padY);
      const minFs = 7;
      const maxFs = 28;
      const prev = span.style.fontSize;
      const prevWrap = span.style.overflowWrap;
      const prevBreak = span.style.wordBreak;
      const search = (loInit: number, hiInit: number) => {
        let lo = loInit;
        let hi = hiInit;
        let hit = 0;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          span.style.fontSize = `${mid}px`;
          if (span.scrollWidth <= maxW + 1 && span.scrollHeight <= maxH + 1) {
            hit = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        return hit;
      };
      // 先尝试不拆单词（让 "infocard" 这类短英文尽量一行完整放大显示）
      span.style.overflowWrap = "normal";
      span.style.wordBreak = "normal";
      let best = search(11, maxFs);
      // 放不下时允许任意处换行，一直缩到 7px 保证全文完整可见
      if (!best) {
        span.style.overflowWrap = "anywhere";
        span.style.wordBreak = "break-word";
        best = search(minFs, maxFs) || minFs;
      }
      span.style.fontSize = prev;
      span.style.overflowWrap = prevWrap;
      span.style.wordBreak = prevBreak;
      setFontSize((cur) => (cur === best ? cur : best));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [text]);

  return (
    <div ref={wrapRef} className="st-wm-thumb-text" title={text}>
      <span
        ref={spanRef}
        style={{
          fontSize,
          display: "inline-block",
          maxWidth: "100%",
          overflowWrap: "anywhere",
          wordBreak: "break-word",
          lineHeight: 1.18,
          textAlign: "center",
        }}
      >
        {text}
      </span>
    </div>
  );
}

export default function SettingsPage() {
  const t = useI18nStore((s) => s.t);
  const theme = useThemeStore((s) => s.theme);
  const setTheme = useThemeStore((s) => s.setTheme);
  const logoColor = useThemeStore((s) => s.logoColor);
  const setLogoColor = useThemeStore((s) => s.setLogoColor);
  const surface = useSurfaceStore((s) => s.surface);
  const showLineNumbers = useEditorPrefsStore((s) => s.showLineNumbers);
  const setShowLineNumbers = useEditorPrefsStore((s) => s.setShowLineNumbers);
  const bg = useBackgroundStore();
  const [bgImporting, setBgImporting] = useState(false);
  /** 批量导入进度，如 3/8；空串表示没在导入 */
  const [bgProgress, setBgProgress] = useState("");
  const [activeSection, setActiveSection] = useState<SectionId>("sec-general");
  const paneRef = useRef<HTMLDivElement | null>(null);
  const push = useToastStore((s) => s.push);

  const [dataRoot, setDataRootState] = useState("");
  useEffect(() => {
    void getDataRoot().then(setDataRootState).catch(() => {});
  }, []);
  /** 日志目录：与数据目录同一套「路径 + 打开」行 */
  const [logDir, setLogDir] = useState("");
  useEffect(() => {
    void api.getLogDir().then(setLogDir).catch(() => {});
  }, []);
  /** 导出图片目录：安装目录\exports\（不可写时回退数据目录\exports\），与标题栏「打开导出文件夹」同源 */
  const [exportDir, setExportDir] = useState("");
  useEffect(() => {
    void api.getExportDir().then(setExportDir).catch(() => {});
  }, []);
  /** 顶部搜索：命中项跨域显示，不命中的行临时收起 */
  const [query, setQuery] = useState("");
  /** B3：命中数量，用于「N 项匹配」与无结果空态 */
  const [searchHits, setSearchHits] = useState(0);
  /** B3：Ctrl+F 直接聚焦顶部搜索框 */
  const searchRef = useRef<HTMLInputElement | null>(null);
  /** 模型中心（原「模型」分区）改成弹窗，从资料夹/编辑器/关于里按需打开 */
  /** 检查更新：比对 GitHub Release 的 tag_name 与当前版本 */
  const [updateState, setUpdateState] = useState<{
    state: "idle" | "checking" | "latest" | "newer" | "error";
    version?: string;
    url?: string;
    message?: string;
  }>({ state: "idle" });
  const checkUpdate = useCallback(async () => {
    setUpdateState({ state: "checking" });
    try {
      const res = await api.checkUpdate();
      if (!res.ok) {
        setUpdateState({ state: "error", message: res.message ?? "无法连接 GitHub" });
        return;
      }
      setUpdateState(
        res.newer
          ? { state: "newer", version: res.latest, url: res.url }
          : { state: "latest", version: res.latest, url: res.url },
      );
    } catch (e) {
      setUpdateState({ state: "error", message: String(e) });
    }
  }, []);
  /**
   * 顶部搜索：不另建索引，直接在已渲染的 DOM 上按行过滤——
   * 命中行保留，未命中行隐藏；没有任何命中的块整块隐藏；有命中但不在当前域的块也显示出来。
   */
  useEffect(() => {
    const root = paneRef.current;
    if (!root) return;
    const q = query.trim().toLowerCase();
    const sections = Array.from(root.querySelectorAll<HTMLElement>(".st-pane-inner > .st-section"));
    const ROW_SEL =
      ".st-row, .st-appearance-modes, .st-about-hero, .st-about-link-row, .st-trans-notes, .st-glossary, .st-engine-strip, .st-model-card, .st-model-center, .st-winsize, .st-winsize-row, .st-bg-grid, .st-bg-import-grid, .st-wm-grid, .st-wm-card, .st-wm-tools, .st-altpaste, .st-backup-panel, .st-ai-actions, .st-actions";
    let total = 0;
    for (const sec of sections) {
      const rows = Array.from(sec.querySelectorAll<HTMLElement>(ROW_SEL));
      if (!q) {
        sec.classList.remove("is-search-on", "is-search-hit");
        rows.forEach((r) => r.classList.remove("is-search-hidden", "is-search-match"));
        continue;
      }
      let hits = 0;
      for (const r of rows) {
        const hit = (r.textContent ?? "").toLowerCase().includes(q);
        r.classList.toggle("is-search-hidden", !hit);
        r.classList.toggle("is-search-match", hit);
        if (hit) hits += 1;
      }
      sec.classList.add("is-search-on");
      sec.classList.toggle("is-search-hit", hits > 0);
      total += hits;
    }
    setSearchHits(total);
  }, [query, activeSection, dataRoot, logDir]);

  /* B3：Ctrl+F 聚焦搜索，Esc 清空并退出；不影响各域自己的按键 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (e.key === "Escape" && document.activeElement === searchRef.current) {
        setQuery("");
        searchRef.current?.blur();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* C4：Alt+1…7 直接跳到对应域（顺序与左栏一致） */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const index = Number(e.key) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= SECTION_NAV.length) return;
      e.preventDefault();
      setActiveSection(SECTION_NAV[index][0]);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const chooseDataRoot = useCallback(async () => {
    try {
      const dir = await openDialog({ directory: true, multiple: false, title: "选择数据目录" });
      if (typeof dir !== "string") return;
      setDataRootState(await setDataRoot(dir));
      push("数据目录已设置，重启后生效");
    } catch (e) {
      push("设置数据目录失败: " + String(e), "err");
    }
  }, [push]);
  const resetDataRoot = useCallback(async () => {
    try {
      setDataRootState(await setDataRoot(""));
      push("已恢复安装根 data 目录，重启后生效");
    } catch (e) {
      push("恢复数据目录失败: " + String(e), "err");
    }
  }, [push]);

  const loadGallery = useCallback(async () => {
    try {
      const list = await api.listBackgrounds();
      setBgGallery(list.items);
      setBgSelectedId(list.selected_id);
    } catch { /* 图库读取失败不阻断设置页 */ }
  }, []);

  const importBackground = useCallback(
    async (files: File[]) => {
      if (bgImporting || files.length === 0) return;
      setBgImporting(true);
      setBgProgress(`0/${files.length}`);
      let added = 0;
      let lastPath = "";
      try {
        for (const [index, f] of files.entries()) {
          setBgProgress(`${index + 1}/${files.length}`);
          if (f.size > 20 * 1024 * 1024) { push(`${f.name}：图片超过 20MB，已跳过`, "err"); continue; }
          const prepared = await prepareBackgroundImage(f);
          const version = Date.now();
          const name = f.name.replace(/\.[^.]+$/, "");
          lastPath = await saveBackgroundImage(prepared.dataB64, prepared.ext, version, name);
          added += 1;
        }
        if (added > 0) {
          const version = Date.now();
          bg.patch({ kind: "image", imagePath: lastPath, version, accentManual: false });
          await loadGallery();
          push(`已添加 ${added} 张背景图`);
        }
      } catch (err) {
        push(String(err), "err");
      } finally {
        setBgImporting(false);
        setBgProgress("");
      }
    },
    [bg, bgImporting, push, loadGallery]
  );

  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  // V4 窗口尺寸：三态输入草稿（字符串便于编辑），随 settings 显式配置同步
  const [sizeDraft, setSizeDraft] = useState<Record<SizeState, { w: string; h: string }>>(() => ({
    clipboard: { w: String(DEFAULT_SIZE.clipboard.w), h: String(DEFAULT_SIZE.clipboard.h) },
    infocard_narrow: { w: String(DEFAULT_SIZE.infocard_narrow.w), h: String(DEFAULT_SIZE.infocard_narrow.h) },
    infocard_wide: { w: String(DEFAULT_SIZE.infocard_wide.w), h: String(DEFAULT_SIZE.infocard_wide.h) },
  }));
  const [sizeStatus, setSizeStatus] = useState<Record<SizeState, SizeStatus>>({
    clipboard: "default",
    infocard_narrow: "default",
    infocard_wide: "default",
  });
  const [vlmRunning, setVlmRunning] = useState(false);
  // OCR 模型文件是否就位（决定「未安装」与「已就位·未加载」）
  const [vlmFilesReady, setVlmFilesReady] = useState(false);
  /** 「模型」分区：OCR 模型完整信息（自定义/内置、大小、是否回退） */
  const [ocrInfo, setOcrInfo] = useState<{
    runtime_ready: boolean;
    files_ready: boolean;
    running: boolean;
    builtin: boolean;
    model: string;
    model_path: string;
    mmproj: string;
    mmproj_path: string;
    model_mb: number;
    fallback: boolean;
  } | null>(null);
  /** 模型操作进行中（检测、卸载、换模型），按钮统一禁用防重复点 */
  const [modelBusy, setModelBusy] = useState(false);
  // 智能整理组件：{installed, running, model, model_mb}
  const [aiStatus, setAiStatus] = useState<{ installed: boolean; running: boolean; model: string; model_mb: number; builtin: boolean } | null>(null);
  /** 术语表文件概况（数据目录 glossary.txt：路径 / 条数 / 修改时间） */
  const [glossary, setGlossary] = useState<{ path: string; lines: number; mtime: number; exists: boolean } | null>(null);
  /** 本地模型导入：待测路径、是否在试译、上一次的校验结果 */
  const [importPath, setImportPath] = useState("");
  const [importProbing, setImportProbing] = useState(false);
  const [importResult, setImportResult] = useState<{
    ok: boolean;
    chat_template: boolean;
    name: string;
    size_mb: number;
    items: { src: string; out: string; ok: boolean; note: string }[];
    reason: string;
    applied: boolean;
  } | null>(null);
  /** 运行后端：现在用显卡还是 CPU、为什么这么选 */
  const [engine, setEngine] = useState<EngineState | null>(null);
  /** 可选模型清单（内置 / 可下载升级档） */
  const [models, setModels] = useState<ModelCatalogItem[]>([]);
  /** OCR 模型选项（默认完整包 + 社区新版） */
  const [ocrOpts, setOcrOpts] = useState<OcrOptionItem[]>([]);
  /** Remaining disk space (MB) on the model directory volume; hint only. */
  const [diskFreeMb, setDiskFreeMb] = useState<number | null>(null);
  /** Result of checking the official Xiaomi-OCR-0 upstream. */
  const [ocrUpdate, setOcrUpdate] = useState<OcrUpdateState | null>(null);
  const [ocrChecking, setOcrChecking] = useState(false);
  /** 正在下载的模型与进度（事件驱动，切页面也会继续） */
  const [dl, setDl] = useState<{ id: string; source?: string; percent: number; phase: string; message: string } | null>(null);
  /** Download panel target model id; null = closed */
  const [dlPanelId, setDlPanelId] = useState<string | null>(null);
  /** Per-model selected download source id (defaults to the first source) */
  const [dlSources, setDlSources] = useState<Record<string, string>>({});
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 能力与边界弹窗：按功能单独看（ocr / stash / trans） */
  const [limitsFor, setLimitsFor] = useState<"ocr" | "stash" | "trans" | null>(null);
  const [backupOptions, setBackupOptions] = useState({ entries: true, cards: true, watermarks: true, background: true, stash: true });
  const [backupPanelOpen, setBackupPanelOpen] = useState(false);
  const [lastExportAt, setLastExportAt] = useState<string | null>(null);
  const [bgGallery, setBgGallery] = useState<BackgroundAsset[]>([]);
  const [bgSelectedId, setBgSelectedId] = useState("");
  const [bgRenaming, setBgRenaming] = useState<string | null>(null);
  const [bgRenameDraft, setBgRenameDraft] = useState("");
  const [wmRenaming, setWmRenaming] = useState<string | null>(null);
  const [wmRenameDraft, setWmRenameDraft] = useState("");
  /** 应用真实版本号（来自 tauri.conf.json，源头是 package.json，不在这里写死） */
  const [appVersion, setAppVersion] = useState("");
  const [backupStats, setBackupStats] = useState<BackupStats | null>(null);
  const [backupStatsLoading, setBackupStatsLoading] = useState(false);
  const [backupProgress, setBackupProgress] = useState<{ percent: number; phase: string; message?: string } | null>(null);
  const [wmAssets, setWmAssets] = useState<WatermarkAsset[]>([]);
  /** 目录扫描时未导入的文件及原因（内嵌分组下方黄字提示，不弹窗） */
  const [wmSkipped, setWmSkipped] = useState<string[]>([]);
  const [bgSkipped, setBgSkipped] = useState<string[]>([]);
  const [wmFilter, setWmFilter] = useState<"all" | "text" | "image">("all");
  const [wmName, setWmName] = useState("");
  const [wmText, setWmText] = useState("");
  /** B5：空态「添加文字水印」按钮把焦点送到这个输入框 */
  const wmTextRef = useRef<HTMLInputElement | null>(null);
  const [shotKey, setShotKey] = useState("Alt+Q");
  const [showKey, setShowKey] = useState("Win+V");
  const [stashKey, setStashKey] = useState("Win+W");
  const [cardKey, setCardKey] = useState("Alt+W");
  const [cardWideKey, setCardWideKey] = useState("Alt+E");
  const [recording, setRecording] = useState<RecTarget | null>(null);
  /** 热键启用开关：show（剪贴板）复用 settings.winv_takeover，其余独立存 */
  const [hkOn, setHkOn] = useState({ shot: true, stash: true, card: true, cardwide: true, altpaste: false, pin: true });
  /** Alt+数字快速粘贴的 10 个键位（第 1~10 条） */
  const [altKeys, setAltKeys] = useState<string[]>(DEFAULT_ALT_KEYS);
  const [pinKey, setPinKey] = useState("Ctrl+O");
  const [ocrStats, setOcrStats] = useState<{ entries: number; sourceBytes: number } | null>(null);
  /** 操作日志（最近 N 条，时间倒序） */
  const [logs, setLogs] = useState<LogLineEntry[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [confirmClearLogs, setConfirmClearLogs] = useState(false);
  const [clearParts, setClearParts] = useState<Record<"entries" | "cards" | "stash" | "logs" | "ocr", boolean>>({
    entries: true, ocr: true, logs: true, cards: false, stash: false,
  });
  const [confirmSelectedClear, setConfirmSelectedClear] = useState(false);

  /** 日志只保留最近 N 条，磁盘由后端按 2MB × 4 份轮转，内存不随操作累积 */
  const LOG_LIMIT = 300;
  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    setLogsError(null);
    try {
      setLogs(await api.getLogs(LOG_LIMIT));
    } catch (e) {
      setLogsError(String(e));
    } finally {
      setLogsLoading(false);
    }
  }, []);

  /** 重新统计「剪贴板数据 / 信息卡片 / 资料夹」的条数与体积。
      清空动作之后必须重拉：这些数字是备份统计，不会自己跟着数据库走。 */
  const refreshBackupStats = useCallback(async () => {
    try {
      setBackupStats(await api.getBackupStats());
    } catch {
      // 统计失败不影响清空结果本身，保持旧值即可
    }
  }, []);

  // 版本号随包走，取一次就够；取不到时页面不显示 pill，不写兜底字面量
  useEffect(() => {
    void getVersion().then(setAppVersion).catch(() => {});
  }, []);

  // 进入数据与维护页立即读一次；仅窗口可见时每 3 秒静默刷新，
  // 且内容未变化时不触发重新渲染，避免全量记录带来额外内存/CPU 开销。
  useEffect(() => {
    if (activeSection !== "sec-data") return;
    void loadLogs();
    void refreshBackupStats();
    void api.ocrCacheStats().then(setOcrStats).catch(() => {});
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void api.getLogs(LOG_LIMIT).then((next) => {
        setLogs((prev) => (
          prev.length === next.length
          && prev[0]?.ts === next[0]?.ts
          && prev[0]?.detail === next[0]?.detail
        ) ? prev : next);
      }).catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [activeSection, loadLogs, refreshBackupStats]);

  const clearLogs = useCallback(async () => {
    try {
      await api.clearLogs();
      push("日志已清空", "ok");
      await loadLogs();
    } catch (e) {
      push(String(e), "err");
    }
  }, [loadLogs]);

  const refreshOcrStats = useCallback(async () => {
    try {
      setOcrStats(await api.ocrCacheStats());
    } catch {
      setOcrStats(null);
    }
  }, []);
  const pendingShortcutRef = useRef<{ shot: string; show: string } | null>(null);
  const recordingRef = useRef<RecTarget | null>(null);

  // 界面只保留中文
  const L = useCallback((zh: string, _en?: string) => zh, []);

  /** 五个全局热键互斥：返回被哪个功能占用 */
  const conflictOf = useCallback(
    (combo: string, except: "shot" | "show" | "stash" | "card" | "cardwide" | "pin"): string | null => {
      const all: [typeof except, string, string][] = [
        ["shot", shotKey, "区域截图"],
        ["show", showKey, "唤出剪贴板"],
        ["stash", stashKey, "打开资料夹"],
        ["card", cardKey, "打开信息卡片（窄版）"],
        ["cardwide", cardWideKey, "打开信息卡片（宽版）"],
        ["pin", pinKey, "隐藏所有贴图"],
      ];
      for (const [id, key, label] of all) {
        if (id !== except && key === combo) return label;
      }
      return null;
    },
    [shotKey, showKey, stashKey, cardKey, cardWideKey, pinKey]
  );

  const saveShortcut = useCallback(
    (which: "shot" | "show", combo: string) => {
      const taken = conflictOf(combo, which);
      if (taken) {
        push(`该组合已被「${taken}」占用`, "err");
        return;
      }
      const nextShot = which === "shot" ? combo : shotKey;
      const nextShow = which === "show" ? combo : showKey;
      // 乐观更新：键帽先变，持久化走后台 IPC；失败由事件或 catch 回滚。
      pendingShortcutRef.current = { shot: shotKey, show: showKey };
      setShotKey(nextShot);
      setShowKey(nextShow);
      push("快捷键已更新");
      void api.setShortcuts(nextShot, nextShow).catch((e) => {
        const old = pendingShortcutRef.current;
        if (old) {
          setShotKey(old.shot);
          setShowKey(old.show);
          pendingShortcutRef.current = null;
        }
        push(String(e), "err");
      });
    },
    [push, shotKey, showKey, conflictOf]
  );

  const saveStashShortcut = useCallback(
    (combo: string) => {
      const taken = conflictOf(combo, "stash");
      if (taken) {
        push(`该组合已被「${taken}」占用`, "err");
        return;
      }
      const prev = stashKey;
      setStashKey(combo);
      push("资料夹快捷键已更新");
      void api.setStashHotkey(combo, true).catch((e) => {
        setStashKey(prev);
        push(String(e), "err");
      });
    },
    [push, stashKey, conflictOf],
  );

  const savePinShortcut = useCallback(
    (combo: string) => {
      const taken = conflictOf(combo, "pin");
      if (taken) {
        push(`该组合已被「${taken}」占用`, "err");
        return;
      }
      const prev = pinKey;
      // 先写后端、成功后再改界面：失败时界面显示的键必须还是真实生效的那个
      void api
        .setPinShortcut(combo, hkOn.pin)
        .then(() => {
          setPinKey(combo);
          push("隐藏所有贴图快捷键已更新");
        })
        .catch((e) => {
          setPinKey(prev);
          push(String(e), "err");
        });
    },
    [push, pinKey, conflictOf, hkOn.pin],
  );

  const saveCardShortcut = useCallback(
    (which: "card" | "cardwide", combo: string) => {
      const taken = conflictOf(combo, which);
      if (taken) {
        push(`该组合已被「${taken}」占用`, "err");
        return;
      }
      const isWide = which === "cardwide";
      const prev = isWide ? cardWideKey : cardKey;
      const setKey = isWide ? setCardWideKey : setCardKey;
      setKey(combo);
      push(isWide ? "宽版信息卡片快捷键已更新" : "信息卡片快捷键已更新");
      void api.setCardHotkey(which === "cardwide" ? 1 : 0, combo, true).catch((e) => {
        setKey(prev);
        push(String(e), "err");
      });
    },
    [push, cardKey, cardWideKey, conflictOf],
  );

  /** 冲突检查：5 个全局热键 + 其余快速粘贴键位 */
  const altConflictOf = useCallback(
    (combo: string, index: number): string | null => {
      if (!combo) return null;
      const globals: [string, string][] = [
        ["区域截图", shotKey],
        ["唤出剪贴板", showKey],
        ["打开资料夹", stashKey],
        ["打开信息卡片（窄版）", cardKey],
        ["打开信息卡片（宽版）", cardWideKey],
        ["隐藏所有贴图", pinKey],
      ];
      for (const [label, key] of globals) {
        if (key === combo) return label;
      }
      for (let i = 0; i < altKeys.length; i++) {
        if (i !== index && altKeys[i] === combo) return `快速粘贴 第 ${i + 1} 条`;
      }
      return null;
    },
    [shotKey, showKey, stashKey, cardKey, cardWideKey, pinKey, altKeys]
  );

  /** 写入快速粘贴的某个键位；combo 为空表示停用该位。
   *  先写后端、成功后再更新界面——否则界面显示新键、实际注册的还是旧键，用户看到的就是「改了没反应」。 */
  const saveAltKey = useCallback(
    (index: number, combo: string) => {
      const taken = altConflictOf(combo, index);
      if (taken) {
        push(`该组合已被「${taken}」占用`, "err");
        return;
      }
      const next = [...altKeys];
      next[index] = combo;
      void api
        .setAltPasteKeys(next, hkOn.altpaste)
        .then(() => {
          setAltKeys(next);
          push(combo ? `第 ${index + 1} 条已改为 ${combo}` : `第 ${index + 1} 条已停用`);
        })
        .catch((e) => push(String(e), "err"));
    },
    [altKeys, altConflictOf, push, hkOn.altpaste]
  );

  const resetAltKey = useCallback(
    (index: number) => {
      const combo = DEFAULT_ALT_KEYS[index];
      const next = [...altKeys];
      next[index] = combo;
      void api
        .setAltPasteKeys(next, hkOn.altpaste)
        .then(() => {
          setAltKeys(next);
          push(`快速粘贴第 ${index + 1} 条已恢复默认 ${combo}`);
        })
        .catch((e) => push(String(e), "err"));
    },
    [altKeys, push, hkOn.altpaste]
  );

  /** 10 个快速粘贴键位是否有偏离默认的值 */
  const hasCustomAlt = altKeys.some((k, i) => k !== DEFAULT_ALT_KEYS[i]);

  /** 一次性把 10 个键位全部恢复默认 */
  const resetAllAltKeys = useCallback(() => {
    const next = [...DEFAULT_ALT_KEYS];
    void api
      .setAltPasteKeys(next, hkOn.altpaste)
      .then(() => {
        setAltKeys(next);
        push("快速粘贴 10 个键位已全部恢复默认");
      })
      .catch((e) => push(String(e), "err"));
  }, [push, hkOn.altpaste]);

  // 2026-12-28：默认运行日志不再记录设置页的逐次点击/切换/输入（噪声太大）。
  // 只保留错误、自动降级与少数不可逆操作，具体由各功能在失败分支自行上报。

  useEffect(() => {
    void api.getLastExportAt().then(setLastExportAt).catch(() => {});
    void refreshOcrStats();
    void loadGallery();
  }, [loadGallery, refreshOcrStats]);

  // 导出进度事件（V3）：任务完成后清除进度条
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void listen<{ phase: string; percent?: number; message?: string }>("backup-progress", (e) => {
      const p = e.payload;
      if (p.phase === "done" || p.phase === "cancelled") {
        setBackupProgress(null);
      } else {
        setBackupProgress({ percent: p.percent ?? 0, phase: p.phase, message: p.message });
      }
    }).then((fn) => { unlisten = fn; });
    return () => { unlisten?.(); };
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen<{ ok: boolean; err?: string }>("shortcut-save-result", (e) => {
      if (e.payload.ok) {
        pendingShortcutRef.current = null;
        return;
      }
      const old = pendingShortcutRef.current;
      if (old) {
        setShotKey(old.shot);
        setShowKey(old.show);
        pendingShortcutRef.current = null;
      }
      push(e.payload.err || "快捷键保存失败", "err");
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [push]);

  // 快速粘贴的两个后端事件：注册被占用、粘贴没送达——都要在界面上说出来
  useEffect(() => {
    let unReg: (() => void) | null = null;
    let unFail: (() => void) | null = null;
    let disposed = false;
    void listen<string>("alt-paste-register-error", (e) => {
      push(`${e.payload}，请换一个组合`, "err");
    }).then((fn) => {
      if (disposed) fn();
      else unReg = fn;
    });
    void listen<string>("alt-paste-failed", (e) => {
      push(`快速粘贴失败：${e.payload}`, "err");
    }).then((fn) => {
      if (disposed) fn();
      else unFail = fn;
    });
    return () => {
      disposed = true;
      unReg?.();
      unFail?.();
    };
  }, [push]);

  useEffect(() => {
    void api.getShortcuts().then(([a, b]) => { setShotKey(a); setShowKey(b); }).catch(() => {});
    void api.getStashHotkey().then(([k]) => { if (k) setStashKey(k); }).catch(() => {});
    void api.getCardHotkey(0).then(([k]) => { if (k) setCardKey(k); }).catch(() => {});
    void api.getCardHotkey(1).then(([k]) => { if (k) setCardWideKey(k); }).catch(() => {});
    void api.getPinShortcut().then((k) => { if (k) setPinKey(k); }).catch(() => {});
    void api
      .getHotkeyStates()
      .then((s) =>
        setHkOn({ shot: s.shot, stash: s.stash, card: s.card, cardwide: s.card_wide, altpaste: s.alt_paste, pin: s.pin })
      )
      .catch(() => {});
  }, []);

  // 一次录制只调用两次挂起 IPC：进入 true、退出 false；挂载/卸载不额外往返。
  useEffect(() => {
    if (recording) {
      recordingRef.current = recording;
      void api.setHotkeysSuspended(true).catch(() => {});
    } else if (recordingRef.current) {
      recordingRef.current = null;
      void api.setHotkeysSuspended(false).catch(() => {});
    }
  }, [recording]);

  useEffect(
    () => () => {
      if (recordingRef.current) {
        recordingRef.current = null;
        void api.setHotkeysSuspended(false).catch(() => {});
      }
    },
    []
  );

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") { setRecording(null); return; }
      if (["Alt", "Control", "Shift", "Meta"].includes(e.key)) return;
      const parts: string[] = [];
      if (e.ctrlKey) parts.push("Ctrl");
      if (e.altKey) parts.push("Alt");
      if (e.shiftKey) parts.push("Shift");
      if (e.metaKey) parts.push("Win");
      let k = e.key;
      if (k === " ") k = "Space";
      else if (k.length === 1) k = k.toUpperCase();
      else if (!/^F([1-9]|1[0-2])$/.test(k) && !["Tab", "Enter", "Backspace", "Escape"].includes(k)) return;
      if (k === "Escape") k = "Esc";
      // 快速粘贴键位允许单独按 Backspace 清空（其余组合必须有修饰键）
      if (recording.startsWith("alt") && k === "Backspace") {
        saveAltKey(Number(recording.slice(3)), "");
        setRecording(null);
        return;
      }
      if (parts.length === 0 && !/^F([1-9]|1[0-2])$/.test(k)) {
        push("请加上 Ctrl / Alt / Shift / Win，或使用 F1–F12", "err");
        setRecording(null);
        return;
      }
      parts.push(k);
      const combo = parts.join("+");
      const which = recording;
      setRecording(null);
      if (which.startsWith("alt")) {
        const idx = Number(which.slice(3));
        // 录到 Backspace 视为清空该位
        saveAltKey(idx, k === "Backspace" ? "" : combo);
        return;
      }
      if (which === "stash") saveStashShortcut(combo);
      else if (which === "pin") savePinShortcut(combo);
      else if (which === "card" || which === "cardwide") saveCardShortcut(which, combo);
      else void saveShortcut(which as "shot" | "show", combo);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, shotKey, showKey, stashKey, cardKey, cardWideKey, pinKey, saveShortcut, saveStashShortcut, saveCardShortcut, savePinShortcut, saveAltKey]);

  // 读取设置 + OCR 引擎状态
  const load = useCallback(async () => {
    try {
      const cfg = await api.getSettings();
      setSettings(cfg);
      if (Array.isArray(cfg.alt_paste_keys) && cfg.alt_paste_keys.length > 0) {
        const keys = DEFAULT_ALT_KEYS.map((d, i) => cfg.alt_paste_keys?.[i] ?? d);
        setAltKeys(keys);
      }
    } catch (e) {
      push(String(e), "err");
    }
    try {
      setVlmRunning(await api.ocrVlmStatus());
      setVlmFilesReady(await api.ocrVlmFilesReady());
      setOcrInfo(await api.ocrVlmInfo());
    } catch {
      /* 引擎未启动属正常（按需加载） */
    }
    try {
      setAiStatus(await api.textAiStatus());
    } catch {
      /* 未选模型属正常 */
    }
    try {
      setEngine(await api.engineInfo());
    } catch {
      /* 没有推理运行时（如极简版）时引擎信息不可用，不影响模型清单 */
    }
    try {
      const [cat, opts] = await Promise.all([api.modelCatalog(), api.ocrOptions()]);
      setModels(cat);
      setOcrOpts(opts);
      void api.modelDiskFree().then(setDiskFreeMb).catch(() => {});
      const running = await api.modelDownloadState();
      setDl((cur) => cur ?? (running ? { id: running, percent: 0, phase: "progress", message: "正在下载" } : null));
    } catch {
      /* 模型清单读取失败不影响其它分区 */
    }
    try {
      setWmAssets(await api.listWatermarks());
    } catch {
      /* 水印资源读取失败不阻断设置页 */
    }
  }, [push]);

  useEffect(() => {
    void load();
  }, [load]);

  // 主窗口拖动 → 后端实时广播尺寸：对应行数字跟随当前实际尺寸，并记为已保存
  useEffect(() => {
    let un: (() => void) | null = null;
    void listen<{ state: SizeState; w: number; h: number }>("win-size-changed", (e) => {
      const { state, w, h } = e.payload;
      const size = validateSize(w, h);
      if (!size) return;
      const patch = sizeToPatch(state, size);
      setSettings((prev) => ({ ...prev, ...patch }));
      setSizeDraft((d) => ({ ...d, [state]: { w: String(size.w), h: String(size.h) } }));
    }).then((fn) => {
      un = fn;
    });
    return () => {
      un?.();
    };
  }, []);

  // 用 settings 显式配置同步三态输入草稿（缺省显示写死默认值）
  useEffect(() => {
    setSizeDraft({
      clipboard: (() => { const s = effectiveSize(settings, "clipboard"); return { w: String(s.w), h: String(s.h) }; })(),
      infocard_narrow: (() => { const s = effectiveSize(settings, "infocard_narrow"); return { w: String(s.w), h: String(s.h) }; })(),
      infocard_wide: (() => { const s = effectiveSize(settings, "infocard_wide"); return { w: String(s.w), h: String(s.h) }; })(),
    });
    setSizeStatus({
      clipboard: sizeStatusOf(settings, "clipboard"),
      infocard_narrow: sizeStatusOf(settings, "infocard_narrow"),
      infocard_wide: sizeStatusOf(settings, "infocard_wide"),
    });
  }, [settings]);

  // Esc：先关确认框，再隐藏窗口
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (confirmClear) {
        setConfirmClear(false);
      } else {
        void api.hideSettings();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmClear]);

  const hide = () => void api.hideSettings();

  /** 切换分区：每个分区独立显示，切换后内容回到顶部（不做整页连续滚动） */
  const selectSection = (id: SectionId) => {
    setActiveSection(id);
    paneRef.current?.scrollTo({ top: 0 });
  };

  /** 乐观更新 + 失败回滚（设置失败时重新拉取真实值） */
  const patch = async (next: Partial<Settings>, optimistic: Partial<Settings>) => {
    setSettings((prev) => ({ ...prev, ...optimistic }));
    try {
      await api.setSettings({
        mask_sensitive: next.mask_sensitive,
        stash_mask_sensitive: next.stash_mask_sensitive,
        autohide: next.autohide,
        winv_takeover: next.winv_takeover,
        default_watermark_id: next.default_watermark_id,
        default_watermark_mode: next.default_watermark_mode,
        clipboard_w: next.clipboard_w,
        clipboard_h: next.clipboard_h,
        infocard_narrow_w: next.infocard_narrow_w,
        infocard_narrow_h: next.infocard_narrow_h,
        infocard_wide_w: next.infocard_wide_w,
        infocard_wide_h: next.infocard_wide_h,
      });
      void refreshSettings();
    } catch (e) {
      push(String(e), "err");
      await load();
    }
  };

  /** 选择智能整理用的本地模型文件 */
  const pickAiModel = async () => {
    try {
      const sel = await openDialog({
        multiple: false,
        filters: [{ name: "GGUF 模型", extensions: ["gguf"] }],
      });
      if (!sel || Array.isArray(sel)) return;
      await api.textAiSetModel(sel as string);
      setAiStatus(await api.textAiStatus());
      push("智能整理组件已就绪");
    } catch (e) {
      push(String(e), "err");
    }
  };

  const clearAiModel = async () => {
    try {
      await api.textAiSetModel(null);
      setAiStatus(await api.textAiStatus());
      push("已恢复为内置模型", "info");
    } catch (e) {
      push(String(e), "err");
    }
  };

  /** 「模型」分区：刷新两套模型的实时状态 */
  const refreshModelStatus = async () => {
    setModelBusy(true);
    try {
      const info = await api.ocrVlmInfo();
      setOcrInfo(info);
      setVlmRunning(info.running);
      setVlmFilesReady(info.files_ready);
      setAiStatus(await api.textAiStatus());
      setOcrOpts(await api.ocrOptions());
      push("模型状态已刷新", "info");
    } catch (e) {
      push(String(e), "err");
    } finally {
      setModelBusy(false);
    }
  };

  /** 模型清单 + 运行后端：下载 / 切换之后统一刷新 */
  const refreshModels = async () => {
    try {
      const [cat, opts] = await Promise.all([api.modelCatalog(), api.ocrOptions()]);
      setModels(cat);
      setOcrOpts(opts);
      setAiStatus(await api.textAiStatus());
      setEngine(await api.engineInfo());
      void api.modelDiskFree().then(setDiskFreeMb).catch(() => {});
    } catch {
      /* 引擎未启动不影响清单展示 */
    }
  };

  /** Refresh disk free space whenever the model manager panel opens. */
  useEffect(() => {
    if (dlPanelId === null) return;
    void api.modelDiskFree().then(setDiskFreeMb).catch(() => {});
    // 极简版 / 没有运行时的情况下 engineInfo 可能失败，打开面板时兜底重新拉一次清单与 OCR 选项
    void refreshModels();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dlPanelId]);

  /** Check the official Xiaomi-OCR-0 repo for a possible newer commit / release. */
  const checkOcrUpdate = async () => {
    if (ocrChecking) return;
    setOcrChecking(true);
    try {
      const res = await api.ocrModelCheckUpdate();
      setOcrUpdate(res);
      if (!res.ok) push("检查 OCR 模型更新失败，请查看卡片中的网络提示", "err");
      else push(res.has_update ? "检测到上游可能有更新，请查看卡片说明" : "已检查：暂未发现 OCR 模型更新迹象", "info");
    } catch (e) {
      push(`检查 OCR 模型更新失败：${String(e).replace(/^Error:\s*/, "")}`, "err");
    } finally {
      setOcrChecking(false);
    }
  };

  /** 载入术语表文件概况（打开设置页读一次） */
  useEffect(() => {
    void api
      .translateGlossaryInfo()
      .then((g) => setGlossary(g))
      .catch(() => {});
  }, []);

  /** 下载进度事件：下载在后台线程里跑，切走分区再回来也能接着看 */
  useEffect(() => {
    let off: (() => void) | undefined;
    void listen<{ id: string; source?: string; phase: string; percent?: number; message?: string }>(
      "model-download",
      (e) => {
        const p = e.payload;
        const isOcrDl = p.id === "ocr-default" || p.id === "ocr-community";
        if (p.phase === "done") {
          setDl(null);
          void refreshModels();
          if (isOcrDl) {
            void api.ocrVlmInfo().then((info) => {
              setOcrInfo(info);
              setVlmRunning(info.running);
              setVlmFilesReady(info.files_ready);
            }).catch(() => {});
            push(p.message || "OCR 模型已就绪", "ok");
          } else {
            push("模型下载完成，可在「下载与管理模型」中启用", "ok");
          }
          return;
        }
        if (p.phase === "error") {
          setDl(null);
          const msg = p.message || "下载失败";
          if (msg.includes("已取消")) push(msg, "info");
          else if (isOcrDl) push(`${msg}（可切换下载来源后重试）`, "err");
          else push(`${msg}（若为网络受限，可切换魔搭 / HuggingFace / hf-mirror 来源，或自备代理、加速环境）`, "err");
          return;
        }
        if (p.phase === "cancelled") {
          setDl(null);
          push("已取消下载，进度已保留，下次接着下", "info");
          return;
        }
        setDl({ id: p.id, source: p.source, percent: p.percent ?? 0, phase: p.phase, message: p.message ?? "" });
      },
    ).then((fn) => { off = fn; });
    return () => off?.();
  }, [push]);

  /** 用系统默认程序打开术语表文件 */
  const openGlossary = async () => {
    try {
      await api.translateGlossaryOpen();
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    }
  };

  /** 重新读一次术语表文件（改完不用重启） */
  const reloadGlossary = async () => {
    try {
      const g = await api.translateGlossaryReload();
      setGlossary(g);
      push(`翻译术语表已重新载入：${g.lines} 条`, "ok");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    }
  };

  /** 恢复默认术语表 */
  const resetGlossary = async () => {
    try {
      setGlossary(await api.translateGlossaryReset());
      push("翻译术语表已恢复默认", "ok");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    }
  };

  /** Download a model from the chosen static source (resumable). */
  const downloadModel = async (id: string, source?: string) => {
    if (dl) return;
    const target = models.find((m) => m.id === id);
    if (target) {
      const needBytes = modelBytes(target);
      const freeBytes = (diskFreeMb ?? 0) * 1024 * 1024;
      if (diskFreeMb && diskFreeMb > 0 && needBytes > freeBytes) {
        push(
          `${target.name} 约 ${formatBytes(needBytes).text}，模型目录磁盘剩余 ${formatBytes(freeBytes).text}，空间可能不足；仍会继续下载，建议先清理空间`,
          "info",
        );
      }
    }
    const sourceId = source ?? (target ? sourceFor(target) : "");
    setDl({ id, source: sourceId, percent: 0, phase: "start", message: "开始下载" });
    try {
      await api.modelDownload(id, sourceId || undefined);
    } catch (e) {
      const msg = String(e).replace(/^Error:\s*/, "");
      push(`${msg}（若为网络受限，可切换魔搭 / HuggingFace 来源，或自备代理、加速环境）`, "err");
    } finally {
      setDl(null);
      await refreshModels();
    }
  };

  const sourceFor = (m: ModelCatalogItem): string => {
    const list = m.sources ?? [];
    const picked = dlSources[m.id];
    if (picked && list.some((s) => s.id === picked)) return picked;
    return list[0]?.id ?? "";
  };

  const sourceLabel = (m: { sources?: ModelSourceItem[] }, id?: string): string => {
    const hit = (m.sources ?? []).find((s) => s.id === id);
    return hit?.label ?? id ?? "";
  };

  /** Open the model manager panel focused on the relevant model. */
  const openModelPanel = () => {
    const target =
      (dl && models.find((m) => m.id === dl.id)) ||
      models.find((m) => m.active) ||
      models.find((m) => !m.bundled && !m.downloaded) ||
      models[0];
    setDlPanelId(target?.id ?? "__catalog__");
  };

  /** 切换当前使用的文本模型 */
  const useModel = async (id: string) => {
    setModelBusy(true);
    try {
      await api.modelUse(id);
      await refreshModels();
      push("已切换模型，下次翻译自动用新模型（旧的已卸载）", "ok");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    } finally {
      setModelBusy(false);
    }
  };

  /** 删除已下载的模型文件 */
  const removeModel = async (id: string) => {
    setModelBusy(true);
    try {
      await api.modelRemove(id);
      await refreshModels();
      push("模型文件已删除", "info");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    } finally {
      setModelBusy(false);
    }
  };

  /** 仅刷新 OCR 状态与选项（不弹「模型状态已刷新」提示） */
  const refreshOcrOnly = async () => {
    try {
      const info = await api.ocrVlmInfo();
      setOcrInfo(info);
      setVlmRunning(info.running);
      setVlmFilesReady(info.files_ready);
      setOcrOpts(await api.ocrOptions());
    } catch {
      /* 状态刷新失败不阻断 */
    }
  };

  /** 下载 OCR 模型：默认完整包（含运行时）或社区新版（仅权重） */
  const downloadOcr = async (opt: OcrOptionItem, source?: string) => {
    if (dl) return;
    const sourceId = source || dlSources[opt.id] || opt.sources[0]?.id || "";
    setDl({ id: opt.id, source: sourceId, percent: 0, phase: "start", message: "开始下载" });
    try {
      await api.ocrDownload(opt.id, sourceId || undefined);
    } catch (e) {
      push(`${String(e).replace(/^Error:\s*/, "")}（可切换下载来源后重试）`, "err");
    } finally {
      setDl(null);
      await refreshModels();
      await refreshOcrOnly();
    }
  };

  /** 启用已下载的社区新版 OCR（成对设置主模型 + mmproj） */
  const useOcrCommunity = async (opt: OcrOptionItem) => {
    if (modelBusy || dl) return;
    setModelBusy(true);
    try {
      await api.ocrVlmSetModel(opt.model_path, opt.mmproj_path);
      await refreshModels();
      await refreshOcrOnly();
      push("已切换为社区新版 OCR（与内置默认不是同一份模型；可随时点「恢复内置」）", "ok");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    } finally {
      setModelBusy(false);
    }
  };

  /** 删除社区新版 OCR 权重（使用中需先恢复内置） */
  const removeOcrCommunity = async () => {
    if (modelBusy || dl) return;
    setModelBusy(true);
    try {
      await api.ocrCommunityRemove();
      await refreshModels();
      await refreshOcrOnly();
      push("社区新版 OCR 权重已删除（内置默认模型不受影响）", "info");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    } finally {
      setModelBusy(false);
    }
  };

  /** 强制只用 CPU / 恢复自动（排查显卡兼容问题时的逃生口） */
  const toggleForceCpu = async (force: boolean) => {
    setModelBusy(true);
    try {
      await api.engineSetForceCpu(force);
      setEngine(await api.engineInfo());
      push(
        force
          ? "已切换为只用 CPU（手动兜底，性能通常更慢）"
          : "已恢复自动选择（按当前硬件规划最优后端）",
        "info",
      );
    } catch (e) {
      push(String(e), "err");
    } finally {
      setModelBusy(false);
    }
  };

  /** 换了显卡或更新驱动后重新检测 */
  const redetectEngine = async () => {
    setModelBusy(true);
    try {
      await api.engineRedetect();
      setEngine(await api.engineInfo());
      await refreshModels();
      push("已重新检测当前硬件与运行后端", "info");
    } catch (e) {
      push(String(e), "err");
    } finally {
      setModelBusy(false);
    }
  };

  /** 卸载 OCR 引擎（释放内存） */
  const unloadOcr = async () => {
    setModelBusy(true);
    try {
      await api.ocrVlmUnload();
      await refreshModelStatus();
      push("OCR 引擎已卸载，内存已释放", "info");
    } catch (e) {
      push(String(e), "err");
    } finally {
      setModelBusy(false);
    }
  };

  /** 卸载文本引擎（翻译 / 智能整理共用） */
  const unloadTextAi = async () => {
    setModelBusy(true);
    try {
      await api.textAiUnload();
      setAiStatus(await api.textAiStatus());
      push("文本引擎已卸载，内存已释放", "info");
    } catch (e) {
      push(String(e), "err");
    } finally {
      setModelBusy(false);
    }
  };

  /** 导入本地 GGUF 当翻译模型：先结构校验 + 三句试译，不过再让用户决定是否强制启用 */
  const importModel = async (force = false) => {
    try {
      let path = importPath;
      if (!path) {
        const picked = await openDialog({
          multiple: false,
          title: "选择 GGUF 模型文件",
          filters: [{ name: "GGUF 模型", extensions: ["gguf"] }],
        });
        if (!picked || Array.isArray(picked)) return;
        path = picked as string;
      }
      setModelBusy(true);
      setImportProbing(true);
      push(force ? "正在按你的选择强制启用…" : "正在校验并试译（首次加载模型约 5～20 秒）", "info");
      const res = await api.textAiImportModel(path, force);
      setImportPath(path);
      setImportResult(res);
      await refreshModels();
      if (res.applied && res.ok) push(res.reason || "模型已导入并生效", "ok");
      else if (res.applied) push(res.reason || "模型已强制启用", "info");
      else push("这个模型没通过校验，可以看下面的原因再决定是否强制启用", "err");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    } finally {
      setModelBusy(false);
      setImportProbing(false);
    }
  };

  /** 更换 OCR 模型：主模型 + mmproj 必须成对 */
  const pickOcrModel = async () => {
    try {
      const main = await openDialog({
        multiple: false,
        title: "选择 OCR 主模型（.gguf）",
        filters: [{ name: "GGUF 模型", extensions: ["gguf"] }],
      });
      if (!main || Array.isArray(main)) return;
      const proj = await openDialog({
        multiple: false,
        title: "选择视觉投影文件（mmproj .gguf）",
        filters: [{ name: "GGUF 模型", extensions: ["gguf"] }],
      });
      if (!proj || Array.isArray(proj)) return;
      setModelBusy(true);
      await api.ocrVlmSetModel(main as string, proj as string);
      await refreshModelStatus();
      push("OCR 模型已更换，首次识别时会加载新模型", "info");
    } catch (e) {
      push(String(e), "err");
    } finally {
      setModelBusy(false);
    }
  };

  /** 恢复内置 OCR 模型 */
  const restoreOcrModel = async () => {
    setModelBusy(true);
    try {
      await api.ocrVlmClearModel();
      await refreshModelStatus();
      push("已恢复内置 OCR 模型", "info");
    } catch (e) {
      push(String(e), "err");
    } finally {
      setModelBusy(false);
    }
  };

  /** 状态 → 四档颜色（绿运行中 / 蓝已就位未加载 / 灰未安装 / 红异常） */
  const ocrState = (() => {
    if (!ocrInfo) return { level: "unknown", text: "检测中…" };
    if (!ocrInfo.runtime_ready) return { level: "missing", text: "未安装（运行时缺失）" };
    if (ocrInfo.fallback) return { level: "error", text: "异常 · 自定义模型失败，已回退内置" };
    if (ocrInfo.running) return { level: "running", text: "运行中（已载入内存）" };
    if (ocrInfo.files_ready) return { level: "idle", text: "已就位 · 未加载" };
    return { level: "missing", text: "未安装（模型文件缺失）" };
  })();
  const textState = (() => {
    if (!aiStatus) return { level: "unknown", text: "检测中…" };
    if (aiStatus.running) return { level: "running", text: "运行中（已载入内存）" };
    if (aiStatus.installed) return { level: "idle", text: "已就位 · 未加载" };
    return { level: "missing", text: "未安装" };
  })();

  const HK_LABEL: Record<"shot" | "show" | "stash" | "card" | "cardwide" | "altpaste" | "pin", string> = {
    shot: "截图",
    show: "剪贴板",
    stash: "资料夹",
    card: "信息卡片（窄版）",
    cardwide: "信息卡片（宽版）",
    altpaste: "Alt+数字快速粘贴",
    pin: "隐藏所有贴图",
  };

  /** 单个热键启停：关闭后 hook 不再匹配该组合（不吞键），Win+V 关闭即交还系统面板 */
  const toggleHotkey = useCallback(
    (kind: "shot" | "show" | "stash" | "card" | "cardwide" | "altpaste" | "pin", v: boolean) => {
      if (kind === "show") {
        void patch({ winv_takeover: v }, { winv_takeover: v });
        push(v ? "剪贴板快捷键已启用，接管系统 Win+V" : "剪贴板快捷键已关闭，系统 Win+V 已还原");
        return;
      }
      const prev = hkOn[kind];
      setHkOn((s) => ({ ...s, [kind]: v }));
      push(v ? `${HK_LABEL[kind]}快捷键已启用` : `${HK_LABEL[kind]}快捷键已关闭`);
      void api.setHotkeyEnabled(kind, v).catch((e) => {
        setHkOn((s) => ({ ...s, [kind]: prev }));
        push(String(e), "err");
      });
    },
    [hkOn, patch, push],
  );

  /** V4 保存某状态的窗口尺寸：校验 → 写 settings.json → 当前状态立即生效 */
  const saveWindowSizeFor = async (state: SizeState) => {
    const draft = sizeDraft[state];
    const size = validateSize(parseInt(draft.w, 10), parseInt(draft.h, 10));
    if (!size) {
      push(`${SIZE_STATE_LABEL[state]}尺寸无效：宽 ${W_MIN}–${W_MAX}，高 ${H_MIN}–${H_MAX}`, "err");
      return;
    }
    const next = sizeToPatch(state, size);
    setSizeDraft((d) => ({ ...d, [state]: { w: String(size.w), h: String(size.h) } }));
    try {
      await patch(next, next);
      // 保存是明确动作：清掉该状态此前的拖拽记忆，否则下次启动又被拖动值压回去
      clearTunedSize(state);
      setSizeStatus((s) => ({ ...s, [state]: "saved" }));
      // 该状态正是 main 当前显示状态时立即生效
      if (loadCurrentState() === state) {
        if (state === "clipboard") await api.setMainSize(size.w, size.h);
        else if (state === "infocard_narrow") await api.setNarrow(size.w, size.h);
        else await api.setWide(size.w, size.h);
      }
      push(`${SIZE_STATE_LABEL[state]}尺寸已保存${loadCurrentState() === state ? "并生效" : "，下次进入生效"}`);
    } catch (e) {
      push(String(e), "err");
    }
  };

  /** V4 恢复某状态尺寸为写死默认 */
  const resetWindowSizeFor = async (state: SizeState) => {
    const next = sizeToPatch(state, null); // null → 默认值
    try {
      await patch(next, next);
      // 恢复默认同时清掉拖拽记忆，回到出厂尺寸
      clearTunedSize(state);
      setSizeStatus((s) => ({ ...s, [state]: "default" }));
      const size = DEFAULT_SIZE[state];
      setSizeDraft((d) => ({ ...d, [state]: { w: String(size.w), h: String(size.h) } }));
      if (loadCurrentState() === state) {
        if (state === "clipboard") await api.setMainSize(size.w, size.h);
        else if (state === "infocard_narrow") await api.setNarrow(size.w, size.h);
        else await api.setWide(size.w, size.h);
      }
      push(`${SIZE_STATE_LABEL[state]}尺寸已恢复默认（${size.w} × ${size.h}）`);
    } catch (e) {
      push(String(e), "err");
    }
  };

  const toggleAutostart = async (value: boolean) => {
    setSettings((prev) => ({ ...prev, autostart: value }));
    try {
      const applied = await api.setAutostart(value);
      setSettings((prev) => ({ ...prev, autostart: applied }));
    } catch (e) {
      push(String(e), "err");
      await load();
    }
  };

  const clearAll = async () => {
    setBusy(true);
    try {
      await api.clearAll();
      useClipboardStore.getState().clearState();
      setConfirmClear(false);
      push("已清空全部剪贴板记录与 OCR 缓存");
      // 界面上的条数必须跟着真实数据走：清空后立即重拉统计
      await Promise.all([refreshBackupStats(), refreshOcrStats()]);
      await loadLogs();
    } catch (e) {
      push(String(e), "err");
    } finally {
      setBusy(false);
    }
  };

  const runSelectedClear = async () => {
    const parts = (Object.keys(clearParts) as Array<keyof typeof clearParts>).filter((k) => clearParts[k]);
    if (!parts.length) {
      push("请先勾选要清空的数据", "err");
      return;
    }
    setBusy(true);
    try {
      await api.clearSelectedData(parts);
      if (parts.includes("entries") || parts.includes("cards") || parts.includes("stash")) {
        useClipboardStore.getState().clearState();
      }
      setConfirmSelectedClear(false);
      push(`已清空：${parts.map((k) => CLEAR_PART_LABEL[k]).join("、")}`);
      // 界面上的条数必须跟着真实数据走：清空后立即重拉统计（含剪贴板/信息卡片/资料夹）
      await Promise.all([refreshBackupStats(), refreshOcrStats()]);
      await loadLogs();
    } catch (e) {
      push(String(e), "err");
    } finally {
      setBusy(false);
    }
  };

  const themeOptions = useMemo(
    () => [
      { id: "light" as Theme, label: "明亮", icon: <Sun size={14} /> },
      { id: "dark" as Theme, label: "暗色", icon: <Moon size={14} /> },
    ],
    [L],
  );

  const reloadWm = async () => {
    try {
      setWmAssets(await api.listWatermarks());
    } catch (e) {
      push(String(e), "err");
    }
  };

  /**
   * 扫描水印目录：用户直接把 PNG / SVG 丢进文件夹时靠这里补进资源库。
   * silent=false 表示用户手动点「刷新」，会有结果提示。
   */
  const scanWatermarks = async (silent = true) => {
    try {
      const r = await api.rescanWatermarks();
      setWmSkipped(r.skipped);
      if (r.added || r.removed) {
        await reloadWm();
        if (!silent) push(`水印目录已同步：新增 ${r.added} 个，移除 ${r.removed} 个`);
      } else if (!silent) {
        push(r.skipped.length ? "水印目录没有可导入的新文件" : "水印目录已是最新");
      }
    } catch (e) {
      if (!silent) push(String(e), "err");
    }
  };

  /** 扫描背景图目录，逻辑同上 */
  const scanBackgrounds = async (silent = true) => {
    try {
      const r = await api.rescanBackgrounds();
      setBgSkipped(r.skipped);
      if (r.added || r.removed) {
        await loadGallery();
        if (!silent) push(`背景图目录已同步：新增 ${r.added} 张，移除 ${r.removed} 张`);
      } else if (!silent) {
        push(r.skipped.length ? "背景图目录没有可导入的新图片" : "背景图目录已是最新");
      }
    } catch (e) {
      if (!silent) push(String(e), "err");
    }
  };

  // 进设置页先扫一次目录；窗口从后台切回来也扫一次（用户可能刚往文件夹里丢了图）
  useEffect(() => {
    void scanWatermarks(true);
    void scanBackgrounds(true);
    const onFocus = () => {
      void scanWatermarks(true);
      void scanBackgrounds(true);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
    // 只挂一次：两个扫描函数每次渲染都会重建，不放进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const addTextWm = async () => {
    const name = wmName.trim();
    const text = wmText.trim();
    if (!name || !text) {
      push("请填写水印名称和水印文本", "err");
      return;
    }
    try {
      await api.saveTextWatermark(name, wmText);
      setWmName("");
      setWmText("");
      await reloadWm();
      push("文本水印已添加");
    } catch (e) {
      push(String(e), "err");
    }
  };

  /** 批量保存图片水印：一次可传多张，逐张读入，最后统一刷新与提示 */
  const addImageWms = async (files: File[]) => {
    if (files.length === 0) return;
    const single = files.length === 1;
    let added = 0;
    const skipped: string[] = [];
    for (const file of files) {
      const isSvg = /\.svg$/i.test(file.name) || file.type === "image/svg+xml";
      if (isSvg && file.size > 4 * 1024 * 1024) { skipped.push(`${file.name}（SVG 超过 4MB）`); continue; }
      if (!isSvg && file.size > 12 * 1024 * 1024) { skipped.push(`${file.name}（超过 12MB）`); continue; }
      if (!isSvg && /\.(jpe?g|webp|gif|bmp)$/i.test(file.name)) { skipped.push(`${file.name}（水印只收透明底 PNG / SVG）`); continue; }
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ""));
          reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
          reader.readAsDataURL(file);
        });
        const name = single && wmName.trim() ? wmName.trim() : file.name.replace(/\.[^.]+$/, "");
        await api.saveImageWatermark(name, dataUrl);
        added += 1;
      } catch {
        skipped.push(file.name);
      }
    }
    setWmName("");
    if (added > 0) await reloadWm();
    if (added > 0 && skipped.length === 0) {
      push(single ? "图片水印已添加" : `已添加 ${added} 张图片水印`);
    } else if (added > 0) {
      push(`已添加 ${added} 张，跳过 ${skipped.length} 张：${skipped.slice(0, 3).join("、")}`, "err");
    } else {
      push(`没有可用图片：${skipped.slice(0, 3).join("、")}`, "err");
    }
  };

  const delWm = async (id: string) => {
    try {
      await api.deleteWatermark(id);
      await reloadWm();
    } catch (e) {
      push(String(e), "err");
    }
  };

  const doExportBackup = async () => {
    setBusy(true);
    setBackupProgress({ percent: 0, phase: "start" });
    try {
      const json = await api.exportBackup({
        ...backupOptions,
        // 资料夹排版偏好（列表/网格）随备份带走，导入后由前端应用
        stash_layout: (localStorage.getItem("infocard.stash.layout") === "grid" ? "grid" : "list"),
      });
      const blob = new Blob([json], { type: "application/json" });
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}_${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
      const name = `InfoCard备份_${stamp}.json`;
      const path = await api.saveExportFile(name, await blobToBase64(blob));
      setLastExportAt(new Date().toISOString());
      setBackupPanelOpen(false);
      push(`备份已导出：${path.split(/[\\/]/).pop()}`);
    } catch (e) {
      const msg = String(e);
      push(msg.includes("取消") ? "导出已取消" : msg, msg.includes("取消") ? "info" : "err");
    } finally {
      setBackupProgress(null);
      setBusy(false);
    }
  };

  const doImportBackup = async (file: File) => {
    if (file.size > 256 * 1024 * 1024) {
      push("备份文件不能超过 256MB", "err");
      return;
    }
    setBusy(true);
    try {
      const json = await file.text();
      const res = await api.importBackup(json);
      const parts = [
        `新增 ${res.added}`, `跳过 ${res.skipped}`,
        ...(res.updated ? [`更新 ${res.updated}`] : []),
        ...(res.cards_added ? [`卡片新增 ${res.cards_added}`] : []),
        ...(res.cards_updated ? [`卡片更新 ${res.cards_updated}`] : []),
        ...(res.stash_added ? [`资料夹新增 ${res.stash_added}`] : []),
        ...(res.stash_skipped ? [`资料夹跳过 ${res.stash_skipped}`] : []),
        ...(res.stash_failed ? [`资料夹失败 ${res.stash_failed}`] : []),
        ...(res.failed ? [`失败 ${res.failed}`] : []),
      ];
      push(`导入完成：${parts.join("，")}`);
      // 导入的资料夹状态（顺序/星标/排版）落到本机
      try {
        const obj = JSON.parse(json) as { stash_state?: { layout?: string } };
        const l = obj.stash_state?.layout;
        if (l === "grid" || l === "list") localStorage.setItem("infocard.stash.layout", l);
      } catch { /* JSON 解析失败由后端报错 */ }
      // 本次备份不含哪些类别（按实际字段判定）
      try {
        const obj = JSON.parse(json) as Record<string, unknown>;
        const labels: [string, string][] = [
          ["entries", "剪贴板记录"], ["cards", "信息卡片"],
          ["watermarks", "水印"], ["backgrounds", "背景图"], ["stash", "资料夹"],
        ];
        const absent = labels.filter(([k]) => obj[k] === undefined).map(([, l]) => l);
        if (absent.length) push(`本次备份不含：${absent.join(" / ")}`, "info");
      } catch { /* JSON 解析失败由后端报错 */ }
      for (const f of (res.failures ?? []).slice(0, 5)) {
        push(`第 ${f.index} 条（${f.name}）：${f.reason}`, "err");
      }
      void useClipboardStore.getState().fetch({ reset: true });
    } catch (e) {
      push(String(e), "err");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-window">
      <header className="titlebar st-titlebar" data-tauri-drag-region>
        <h1 className="st-title" data-tauri-drag-region>{"设置"}</h1>
        <button className="icon-btn close-btn" onClick={hide} title={t("close")}>
          <X size={16} />
        </button>
      </header>

      <div className="body st-body">
        <aside className="sidebar st-sidebar" aria-label={"设置分类"}>
          <div className="st-sidebar-groups">
            {SECTION_GROUPS.map((group) => (
              <div className="st-nav-group" key={group.title}>
                {group.items.map(([id, label]) => (
                  <button
                    key={id}
                    className={`nav-item st-nav-item ${activeSection === id ? "is-active" : ""}`}
                    onClick={() => selectSection(id)}
                    aria-current={activeSection === id ? "page" : undefined}
                  >
                    <span className="st-nav-icon">{NAV_ICONS[id]}</span>
                    <span className="st-nav-label">{label}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        </aside>
        <main className="main st-pane">
          <div className="searchbar st-searchbar">
            <div className="search-wrap">
              <Search size={16} className="st-searchbar-icon" />
              <input
                ref={searchRef}
                className="st-searchbar-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索设置项…"
                aria-label="搜索设置项"
              />
              {query ? (
                <button className="search-clear show st-searchbar-clear" onClick={() => setQuery("")} title="清空搜索">
                  <X size={15} />
                </button>
              ) : null}
            </div>
          </div>
          <div className="scroll st-pane-scroll st-scroll" ref={paneRef}>
            <div className="pane st-pane-inner" data-active={activeSection}>
        {query.trim() && searchHits === 0 ? (
          <div className="st-search-empty">
            <span>{`没有匹配「${query.trim()}」的设置项`}</span>
            <button className="btn btn-secondary btn-sm" onClick={() => setQuery("")}>清空搜索</button>
          </div>
        ) : null}
        {/* 通用：常用行为开关集中在这里 */}
        <SettingSection
          id="blk-general"
          active={activeSection === "sec-general"}
          title="通用"
        >
          <div className="st-block">
            <div className="st-block-head">
              <h3>基础行为</h3>
            </div>
            <div className="st-block-body">
          <div className="st-toggle-grid">
          <div className="st-row-toggle st-theme-cell" role="group" aria-label="主题外观">
            <span className="st-row-label">主题外观</span>
            <span className="st-row-control">
              <Segmented options={themeOptions} value={theme} onChange={setTheme} />
            </span>
          </div>
          <Toggle
            label={t("autostart")}
            value={settings.autostart}
            onChange={(v) => void toggleAutostart(v)}
          />
          <Toggle
            label={t("autohide")}
            value={settings.autohide}
            onChange={(v) => void patch({ autohide: v }, { autohide: v })}
          />
          <Toggle
            label={t("winvTakeover")}
            value={settings.winv_takeover}
            onChange={(v) => void patch({ winv_takeover: v }, { winv_takeover: v })}
          />
          <Toggle
            label="贴图吸附窗口边缘"
            value={settings.pin_snap_enabled !== false}
            onChange={(v) => {
              setSettings((s) => ({ ...s, pin_snap_enabled: v }));
              void api
                .setPinSnapEnabled(v)
                .then(() => push(v ? "贴图吸附已开启" : "贴图吸附已关闭", "ok"))
                .catch((e) => {
                  setSettings((s) => ({ ...s, pin_snap_enabled: !v }));
                  push(String(e), "err");
                });
            }}
          />
          <Toggle
            label="编辑器显示行号"
            value={showLineNumbers}
            onChange={setShowLineNumbers}
          />
          </div>
            </div>
          </div>

          <div className="st-block">
            <div className="st-block-head">
              <h3 title="按窗口当前状态分别记住尺寸">预设尺寸</h3>
            </div>
            <div className="st-block-body">
            <div className="st-winsize">
              {ALL_SIZE_STATES.map((state) => {
                const draft = sizeDraft[state];
                const def = DEFAULT_SIZE[state];
                return (
                  <div className="st-winsize-row" key={state}>
                    <div className="st-winsize-head">
                      <span className="st-winsize-label">{SIZE_STATE_LABEL[state]}</span>
                      <span className={`st-winsize-status is-${sizeStatus[state] === "saved" ? "saved" : "default"}`}>
                        {SIZE_STATUS_TEXT[sizeStatus[state]]}
                      </span>
                    </div>
                    <div className="st-winsize-fields">
                      <label className="st-winsize-field">
                        <span>宽</span>
                        <input
                          type="number"
                          min={W_MIN}
                          max={W_MAX}
                          value={draft.w}
                          aria-label={`${SIZE_STATE_LABEL[state]}宽度`}
                          onChange={(e) => setSizeDraft((d) => ({ ...d, [state]: { ...d[state], w: e.target.value } }))}
                          onKeyDown={(e) => { if (e.key === "Enter") void saveWindowSizeFor(state); }}
                        />
                        <i>px</i>
                      </label>
                      <span className="st-winsize-x" aria-hidden="true">×</span>
                      <label className="st-winsize-field">
                        <span>高</span>
                        <input
                          type="number"
                          min={H_MIN}
                          max={H_MAX}
                          value={draft.h}
                          aria-label={`${SIZE_STATE_LABEL[state]}高度`}
                          onChange={(e) => setSizeDraft((d) => ({ ...d, [state]: { ...d[state], h: e.target.value } }))}
                          onKeyDown={(e) => { if (e.key === "Enter") void saveWindowSizeFor(state); }}
                        />
                        <i>px</i>
                      </label>
                    </div>
                    <div className="st-winsize-btns">
                      <button className="btn btn-secondary btn-sm st-winsize-save" onClick={() => void saveWindowSizeFor(state)}>保存</button>
                      <button
                        className="btn btn-secondary btn-sm st-winsize-reset"
                        title={`恢复默认 ${def.w} × ${def.h}`}
                        onClick={() => void resetWindowSizeFor(state)}
                      >
                        恢复默认
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            </div>
          </div>
        </SettingSection>

        {/* 壁纸 */}
        <SettingSection
          id="blk-bg"
          active={activeSection === "sec-look"}
          title="背景"
        >
          <div className="st-block">
            <div className="st-block-head">
              <h3>我的图片</h3>
              <span
                className="st-wm-dir-tip"
                title="只支持 PNG / JPG / WebP（单张不超过 20MB）；也可以直接把图片放进壁纸文件夹，回到这里会自动识别"
              >
                {"只支持 PNG / JPG / WebP（≤20MB），也可直接把图片丢进壁纸文件夹"}
              </span>
              <div className="st-folder-actions">
                <button
                  className="btn btn-secondary btn-sm"
                  title="在资源管理器中打开背景图文件夹，可直接把图片放进去"
                  onClick={() => {
                    void api.openBackgroundFolder().catch((e) => push(String(e), "err"));
                  }}
                >
                  <FolderOpen size={13} />
                  {"打开文件夹"}
                </button>
                <button
                  className="btn btn-secondary btn-sm"
                  title="重新扫描文件夹，识别刚放进去的图片"
                  onClick={() => void scanBackgrounds(false)}
                >
                  <RefreshCw size={13} />
                  {"刷新"}
                </button>
              </div>
            </div>
            <div className="st-block-body">
          <div className="st-bg-import-grid">
            <label
              className={`st-bg-import-card${bgImporting ? " is-busy" : ""}`}
            >
              <span className="st-bg-import-icon"><ImagePlus size={16} /></span>
              <span>{bgImporting ? (bgProgress ? `导入中 ${bgProgress}` : "导入中…") : "导入图片"}</span>
              <small>支持多选</small>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                hidden
                disabled={bgImporting}
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.currentTarget.value = "";
                  if (files.length) void importBackground(files);
                }}
              />
            </label>

            <div
              className={`st-bg-gallery-item st-bg-default-item${bg.kind !== "image" ? " is-active" : ""}`}
            >
              <button
                className="st-bg-gallery-thumb st-bg-default-thumb"
                title="默认：跟随主题纯色，不启用图片背景"
                onClick={() => {
                  const version = Date.now();
                  void api.clearBackground(version).then(() => {
                    bg.patch({ kind: "plain", imagePath: null, version, accentManual: false });
                    setBgSelectedId("");
                  }).catch((e) => push(String(e), "err"));
                }}
              >
                <span className="st-bg-default-miniwin" aria-hidden="true">
                  <span className="st-bg-default-mw-bar"><i></i><i></i><i></i></span>
                  <span className="st-bg-default-mw-body">
                    <span className="st-bg-default-mw-side" />
                    <span className="st-bg-default-mw-main"><b></b><b></b><b></b></span>
                  </span>
                </span>
              </button>
              <div className="st-bg-gallery-meta">
                <span className="st-bg-gallery-name st-bg-default-name">默认（纯色）</span>
              </div>
            </div>

            {bgGallery.map((it) => (
              <div
                key={it.id}
                className={`st-bg-gallery-item${bg.kind === "image" && it.id === bgSelectedId ? " is-active" : ""}`}
              >
                <button
                  className="st-bg-gallery-thumb"
                  title="设为当前背景"
                  onClick={() => {
                    const version = Date.now();
                    void api.selectBackground(it.id, version).then(() => {
                      bg.patch({ kind: "image", imagePath: it.path, version, accentManual: false });
                      setBgSelectedId(it.id);
                    }).catch((e) => push(String(e), "err"));
                  }}
                  style={{ backgroundImage: `url("${toLocalUrl(it.path)}")` }}
                />
                <div className="st-bg-gallery-meta">
                {bgRenaming === it.id ? (
                  <input
                    className="st-bg-gallery-rename"
                    autoFocus
                    value={bgRenameDraft}
                    onChange={(e) => setBgRenameDraft(e.target.value)}
                    onBlur={() => {
                      const name = bgRenameDraft.trim();
                      if (name) {
                        void api.renameBackground(it.id, name).then(() => {
                          setBgGallery((g) => g.map((x) => x.id === it.id ? { ...x, name } : x));
                          push("已重命名背景图");
                        }).catch((e) => push(String(e), "err"));
                      }
                      setBgRenaming(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                      if (e.key === "Escape") { setBgRenameDraft(it.name); setBgRenaming(null); }
                    }}
                  />
                ) : (
                  <button
                    className="st-bg-gallery-name"
                    title={it.name}
                    onDoubleClick={() => { setBgRenaming(it.id); setBgRenameDraft(it.name); }}
                    onClick={() => setBgRenaming(it.id)}
                  >
                    {it.name || it.file}
                  </button>
                )}
                <div className="st-bg-gallery-tools">
                  <button title="重命名" onClick={() => { setBgRenaming(it.id); setBgRenameDraft(it.name); }}>
                    <Pencil size={11} />
                  </button>
                  <button title="删除" onClick={() => {
                    const version = Date.now();
                    void api.deleteBackground(it.id, version).then(async () => {
                      await loadGallery();
                      if (it.id === bgSelectedId) {
                        const list = await api.listBackgrounds();
                        const sel = list.items.find((x) => x.id === list.selected_id);
                        if (sel) {
                          bg.patch({ kind: "image", imagePath: sel.path, version, accentManual: false });
                        } else {
                          // 图库已空：回落到跟随主题的纯色底
                          bg.patch({ kind: "plain", imagePath: null, version, accentManual: false });
                        }
                      }
                      push("已删除背景图");
                    }).catch((e) => push(String(e), "err"));
                  }}>
                    <Trash2 size={11} />
                  </button>
                </div>
                </div>
              </div>
            ))}
          </div>
              {bgSkipped.length > 0 && (
                <div className="st-dir-warn">
                  {"以下文件未识别（只收 PNG / JPG / WebP，单张不超过 20MB）："}
                  {bgSkipped.slice(0, 6).join("、")}
                  {bgSkipped.length > 6 ? ` 等 ${bgSkipped.length} 个` : ""}
                </div>
              )}
            </div>
          </div>
        </SettingSection>
        <SettingSection
          id="blk-watermark"
          active={activeSection === "sec-watermark"}
          title="水印资源"
        >
          <div className="st-block">
            <div className="st-block-head">
              <h3>新建水印</h3>
              <span
                className="st-wm-dir-tip"
                title="只支持透明底 PNG / SVG；也可以直接把图片放进水印文件夹，回到这里会自动识别"
              >
                {"只支持透明底 PNG / SVG，也可直接把图片丢进水印文件夹"}
              </span>
              <div className="st-folder-actions">
                <button
                  className="btn btn-secondary btn-sm"
                  title="在资源管理器中打开水印文件夹，可直接把透明底 PNG / SVG 放进去"
                  onClick={() => {
                    void api.openWatermarkFolder().catch((e) => push(String(e), "err"));
                  }}
                >
                  <FolderOpen size={13} />
                  {"打开文件夹"}
                </button>
                <button
                  className="btn btn-secondary btn-sm"
                  title="重新扫描文件夹，识别刚放进去的 PNG / SVG"
                  onClick={() => void scanWatermarks(false)}
                >
                  <RefreshCw size={13} />
                  {"刷新"}
                </button>
              </div>
            </div>
            <div className="st-block-body">
              <div className="st-wm-tools">
                <div className="st-wm-fields">
                  <input
                    className="st-input"
                    placeholder={"名称（必填）"}
                    aria-label="水印名称（必填）"
                    aria-required="true"
                    required
                    value={wmName}
                    onChange={(e) => setWmName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter") return;
                      if (wmName.trim() && wmText.trim()) void addTextWm();
                      else if (wmName.trim()) wmTextRef.current?.focus();
                    }}
                  />
                  <input
                    ref={wmTextRef}
                    className="st-input"
                    placeholder={"水印文本（必填）"}
                    aria-label="水印文本（必填）"
                    aria-required="true"
                    required
                    value={wmText}
                    onChange={(e) => setWmText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && wmName.trim() && wmText.trim()) void addTextWm();
                    }}
                  />
                  <div className="st-wm-add-row">
                    <button
                      className="st-wm-add btn-primary"
                      disabled={!wmName.trim() || !wmText.trim()}
                      title={!wmName.trim() || !wmText.trim() ? "请先填写水印名称和水印文本" : "添加文本水印"}
                      onClick={() => void addTextWm()}
                    >
                      <Plus size={14} />
                      {"添加文本"}
                    </button>
                    <label className="st-wm-add btn-secondary" title="可一次选择多张图片（按住 Ctrl/Shift 多选）">
                      <ImagePlus size={14} />
                      {"上传水印图片"}
                      <input
                        type="file"
                        accept="image/png,image/svg+xml"
                        multiple
                        hidden
                        onChange={(e) => {
                          const files = Array.from(e.target.files ?? []);
                          e.currentTarget.value = "";
                          if (files.length) void addImageWms(files);
                        }}
                      />
                    </label>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="st-block">
            <div className="st-block-head">
              <h3>已有水印 <em>{wmAssets.length}</em></h3>
              <div className="st-wm-mode">
                <Segmented
                  options={[
                    { id: "tile" as const, label: "平铺" },
                    { id: "single" as const, label: "单独一个" },
                  ]}
                  value={settings.default_watermark_mode === "single" ? "single" : "tile"}
                  onChange={(v) => {
                    void patch({ default_watermark_mode: v }, { default_watermark_mode: v });
                  }}
                />
              </div>
              <div className="st-wm-filter">
                {([
                  ["all", "全部"],
                  ["text", "文本"],
                  ["image", "图片"],
                ] as const).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={`st-wm-filter-chip${wmFilter === k ? " active" : ""}`}
                    onClick={() => setWmFilter(k)}
                  >
                    {label}
                    <span>
                      {k === "all"
                        ? wmAssets.length
                        : wmAssets.filter((a) => a.kind === k).length}
                    </span>
                  </button>
                ))}
              </div>
            </div>
            <div className="st-block-body">
              <div className="st-wm-grid">
                {wmAssets
                  .filter((a) => wmFilter === "all" || a.kind === wmFilter)
                  .map((a) => (
                    <div
                      className={`st-wm-card${normalizeDefaultWatermarkId(settings.default_watermark_id) === a.id ? " is-default" : ""}`}
                      key={a.id}
                      title="点击设为默认水印"
                      onClick={() => {
                        if (normalizeDefaultWatermarkId(settings.default_watermark_id) === a.id) return;
                        void patch({ default_watermark_id: a.id }, { default_watermark_id: a.id });
                        push(`已把「${a.name}」设为默认水印`);
                      }}
                    >
                      <div className="st-wm-top">
                        {normalizeDefaultWatermarkId(settings.default_watermark_id) === a.id ? (
                          <span className="st-wm-badge">默认</span>
                        ) : null}
                        <span className={`st-wm-type-tag is-${a.kind}`}>
                          {a.kind === "image" ? "图片" : "文本"}
                        </span>
                      </div>
                      <div className={`st-wm-thumb${isBuiltinWatermarkId(a.id) ? " is-badge" : ""}`}>
                        {a.kind === "image" && a.data_url ? (
                          <img src={a.data_url} alt="" />
                        ) : (
                          <WmThumbText text={a.text || "文"} />
                        )}
                      </div>
                      <div className="st-wm-meta">
                        <div className="st-wm-name-row">
                          {wmRenaming === a.id ? (
                            <input
                              className="st-input st-wm-rename"
                              autoFocus
                              onClick={(e) => e.stopPropagation()}
                              value={wmRenameDraft}
                              onChange={(e) => setWmRenameDraft(e.target.value)}
                              onBlur={() => {
                                const name = wmRenameDraft.trim();
                                if (name) {
                                  void api.renameWatermark(a.id, name).then(() => {
                                    setWmAssets((list) => list.map((x) => x.id === a.id ? { ...x, name } : x));
                                    push("已重命名水印");
                                  }).catch((e) => push(String(e), "err"));
                                }
                                setWmRenaming(null);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") e.currentTarget.blur();
                                if (e.key === "Escape") { setWmRenameDraft(a.name); setWmRenaming(null); }
                              }}
                            />
                          ) : (
                            <div
                              className="st-wm-name"
                              title={
                                isBuiltinWatermarkId(a.id)
                                  ? "内置资源，随版本更新"
                                  : a.kind === "text" && a.text && a.text !== a.name ? a.text : "双击重命名"
                              }
                              onClick={(e) => e.stopPropagation()}
                              onDoubleClick={() => {
                                if (isBuiltinWatermarkId(a.id)) return;
                                setWmRenaming(a.id);
                                setWmRenameDraft(a.name);
                              }}
                            >
                              {a.name}
                            </div>
                          )}
                          {isBuiltinWatermarkId(a.id) ? (
                            <span className="st-wm-builtin">内置</span>
                          ) : (
                          <div className="st-wm-actions">
                            <button
                              className="icon-btn"
                              title="重命名"
                              onClick={(e) => { e.stopPropagation(); setWmRenaming(a.id); setWmRenameDraft(a.name); }}
                            >
                              <Pencil size={14} />
                            </button>
                            <button
                              className="icon-btn is-danger"
                              title={t("delete")}
                              onClick={(e) => { e.stopPropagation(); void delWm(a.id); }}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
              </div>
              {wmSkipped.length > 0 && (
                <div className="st-dir-warn">
                  {"以下文件未导入（只收透明底 PNG / SVG，SVG 需为纯图形）："}
                  {wmSkipped.slice(0, 6).join("、")}
                  {wmSkipped.length > 6 ? ` 等 ${wmSkipped.length} 个` : ""}
                </div>
              )}
            </div>
          </div>
        </SettingSection>

        {/* 模型 ① 功能与模型：一屏看完谁在用哪个模型 */}
        <SettingSection
          id="blk-models"
          active={activeSection === "sec-models"}
          title="模型与功能"
        >
          <div className="st-block">
            <div className="st-block-head">
              <h3>模型与功能</h3>
              <button className="btn btn-primary btn-sm" disabled={modelBusy} onClick={() => void refreshModelStatus()}>
                <RefreshCw size={13} />
                {"检测模型状态"}
              </button>
            </div>
            <div className="st-block-body">
              <div
                className="st-engine-strip"
                title="推理引擎是本地模型运行的加速后端（CUDA / Vulkan / CPU），只影响运行速度，不影响文字识别与翻译质量。"
              >
                <div className="st-engine-top">
                  <div className="st-engine-heading">
                    <span className="st-engine-label">推理引擎</span>
                    <span className="st-engine-desc">
                      本地推理加速 · 默认自动选择，按当前显卡与内存规划后端；只用 CPU 仅作手动兜底
                    </span>
                  </div>
                  <div className="st-engine-controls">
                    <div className="st-engine-mode" role="group" aria-label="推理引擎模式">
                      <button
                        type="button"
                        className={engine && !engine.force_cpu ? "is-active" : ""}
                        aria-pressed={!!engine && !engine.force_cpu}
                        onClick={() => {
                          if (engine?.force_cpu) void toggleForceCpu(false);
                        }}
                        disabled={modelBusy || !engine}
                        title="自动按当前硬件选择 CUDA / Vulkan / GPU+CPU 混合 / CPU 兜底"
                      >
                        自动选择
                      </button>
                      <button
                        type="button"
                        className={engine?.force_cpu ? "is-active" : ""}
                        aria-pressed={!!engine?.force_cpu}
                        onClick={() => {
                          if (engine && !engine.force_cpu) void toggleForceCpu(true);
                        }}
                        disabled={modelBusy || !engine}
                        title="仅作为显卡兼容排查或手动兜底，性能通常更慢"
                      >
                        只用 CPU
                      </button>
                    </div>
                    <button className="st-engine-redetect" onClick={() => void redetectEngine()} disabled={modelBusy}>
                      <RefreshCw size={12} />
                      重新检测
                    </button>
                  </div>
                </div>
                {engine ? (
                  <div className="st-engine-meta">
                    <span className="st-engine-chip is-primary">设备：{engine.device}</span>
                    <span className="st-engine-chip">后端：{engineBackendLabel(engine.backend)}</span>
                    <span className="st-engine-chip">自动规划：{enginePlanLabel(engine)}</span>
                    <span className="st-engine-chip">CPU 线程：{engine.cpu_threads}</span>
                    <span className="st-engine-chip">
                      内存：{formatMb(engine.ram_avail_mb)} 可用 / {formatMb(engine.ram_total_mb)}
                    </span>
                    <span className="st-engine-chip">
                      运行时：CUDA {engine.runtime_cuda ? "可用" : "无"} · Vulkan {engine.runtime_vulkan ? "可用" : "无"}
                    </span>
                    <span className="st-engine-reason">{engine.reason}</span>
                  </div>
                ) : (
                  <div className="st-engine-meta">
                    <span className="st-engine-reason">正在检测当前显卡、显存与系统内存…</span>
                  </div>
                )}
              </div>

              <div className="st-model-card">
                <div className="st-model-head">
                  <div className="st-model-identity">
                    <div className="st-model-name">
                      <span className="st-model-title">{ocrInfo?.builtin === false ? ocrInfo.model : "Xiaomi-OCR-0"}</span>
                      <span className="st-model-scope">
                        {ocrInfo?.builtin === false
                          ? "来源：自定义本地"
                          : ocrInfo?.runtime_ready && ocrInfo?.files_ready
                            ? "来源：内置本地"
                            : "来源：未内置"}
                      </span>
                      <span className="st-model-quant">Q4_K_M</span>
                    </div>
                    <div className="st-model-purpose">截图文字识别 / 图片转文字</div>
                  </div>
                  <div className="st-model-head-actions">
                    <button className="st-fn-more" onClick={() => setLimitsFor("ocr")}>能力与边界</button>
                    <button
                      className={`st-model-download-btn${dl && (dl.id === "ocr-default" || dl.id === "ocr-community") ? " is-active" : ""}`}
                      onClick={openModelPanel}
                    >
                      {ocrInfo && (!ocrInfo.runtime_ready || !ocrInfo.files_ready) ? "下载模型" : "模型中心"}
                    </button>
                    <button className="st-model-main-btn" onClick={() => void pickOcrModel()} disabled={modelBusy}>更换模型</button>
                  </div>
                </div>
                <div className={`st-model-status is-${ocrState.level}`}>
                  <span className="st-model-dot" />
                  <span className="st-model-status-text">{ocrState.text}</span>
                  <div className="st-model-actions">
                    <button className="ghost" onClick={() => void unloadOcr()} disabled={modelBusy || !ocrInfo?.running}>卸载</button>
                    {ocrInfo?.builtin === false && (
                      <button className="ghost" onClick={() => void restoreOcrModel()} disabled={modelBusy}>恢复内置</button>
                    )}
                  </div>
                </div>
                {ocrInfo && (!ocrInfo.runtime_ready || !ocrInfo.files_ready) && (
                  <div className="st-net-note">
                    <Info size={13} />
                    <span>
                      未检测到完整的 OCR 运行时 / 模型：点「下载模型」打开模型中心，下载默认 OCR 包（含运行时，约 1.47 GB）即可补齐；已有运行时也可下载社区新版 OCR 权重（约 754 MB）。
                    </span>
                  </div>
                )}
                <div className="st-ocr-extra">
                  <div className="st-ocr-links">
                    <button
                      type="button"
                      className="st-text-link"
                      onClick={() => void api.openUrl(OCR_PROJECT_URL).catch((e) => push(String(e), "err"))}
                    >
                      <Github size={13} />
                      项目主页（GitHub）
                    </button>
                    <button
                      type="button"
                      className="st-text-link"
                      onClick={() => void api.openUrl(OCR_HF_URL).catch((e) => push(String(e), "err"))}
                    >
                      <ExternalLink size={13} />
                      HuggingFace 模型页
                    </button>
                    <button
                      type="button"
                      className="st-ocr-check-btn"
                      onClick={() => void checkOcrUpdate()}
                      disabled={modelBusy || ocrChecking}
                    >
                      <RefreshCw size={12} />
                      {ocrChecking ? "检测中…" : "检测模型更新"}
                    </button>
                  </div>
                  {ocrUpdate && (
                    <div
                      className={`st-ocr-update-result ${
                        !ocrUpdate.ok ? "is-error" : ocrUpdate.has_update ? "is-warn" : "is-ok"
                      }`}
                    >
                      <div className="st-ocr-update-title">
                        {!ocrUpdate.ok ? "检查失败" : ocrUpdate.has_update ? "可能有更新" : "暂未发现更新迹象"}
                        {ocrUpdate.current ? <span> · 当前：{ocrUpdate.current}</span> : null}
                      </div>
                      <div className="st-ocr-update-msg">{ocrUpdate.message}</div>
                      {ocrInfo?.builtin === false && (
                        <div className="st-ocr-update-msg">
                          当前正在使用自定义 OCR 模型；更新检测只针对官方 Xiaomi-OCR-0。
                        </div>
                      )}
                    </div>
                  )}
                  <div className="st-net-note">
                    <Info size={13} />
                    <span>
                      项目主页与更新检测依赖 GitHub（HuggingFace 为备用参考）。部分网络环境下可能需要自备代理或加速工具；若自动检测失败，可直接手动打开项目主页查看。内置模型不会自动替换：如确认有新权重，请自行下载后成对更换主模型与 mmproj。
                    </span>
                  </div>
                </div>
              </div>

              <div className="st-model-card">
                <div className="st-model-head">
                  <div className="st-model-identity">
                    <div className="st-model-name">
                      <span className="st-model-title">
                        {(aiStatus?.model ? aiStatus.model.replace(/\.gguf$/i, "") : "MiniCPM5-2B").replace(/[-_]Q4_K_M$/i, "")}
                      </span>
                      <span className="st-model-scope">
                        {!aiStatus?.installed
                          ? "来源：未内置"
                          : aiStatus?.builtin === false
                            ? "来源：自定义本地"
                            : "来源：内置本地"}
                      </span>
                      <span className="st-model-quant">Q4_K_M</span>
                    </div>
                    <div className="st-model-purpose">资料夹智能整理 / 翻译</div>
                  </div>
                  <div className="st-model-head-actions">
                    <button className="st-fn-more" onClick={() => setLimitsFor("stash")}>整理边界</button>
                    <button className="st-fn-more" onClick={() => setLimitsFor("trans")}>翻译边界</button>
                    <button className={`st-model-download-btn${dl ? " is-active" : ""}`} onClick={openModelPanel}>
                      {dl ? `下载中 ${dl.percent}%` : "下载与管理模型"}
                    </button>
                    <button className="st-model-main-btn" onClick={() => void pickAiModel()} disabled={modelBusy}>更换模型</button>
                  </div>
                </div>
                <div className={`st-model-status is-${textState.level}`}>
                  <span className="st-model-dot" />
                  <span className="st-model-status-text">{textState.text}</span>
                  <div className="st-model-actions">
                    <button className="ghost" onClick={() => void unloadTextAi()} disabled={modelBusy || !aiStatus?.running}>卸载</button>
                    {aiStatus?.installed && !aiStatus.builtin && (
                      <button className="ghost" onClick={() => void clearAiModel()} disabled={modelBusy}>恢复内置</button>
                    )}
                  </div>
                </div>
                <div className="st-model-import">
                  <div className="st-model-import-actions">
                    <button
                      type="button"
                      className="primary"
                      onClick={() => void importModel()}
                      disabled={modelBusy || importProbing}
                    >
                      {importProbing ? "校验中…" : "导入本地模型…"}
                    </button>
                    {importPath && <span className="st-model-import-path" title={importPath}>{importPath.split(/[\\/]/).pop()}</span>}
                  </div>
                  {importResult && (
                    <div className={`st-model-probe${importResult.ok ? " is-ok" : " is-bad"}`}>
                      <div className="st-model-probe-title">
                        {importResult.name}
                        <span className="st-model-quant">{importResult.size_mb ? `约 ${Math.round(importResult.size_mb / 100) / 10} GB` : ""}</span>
                        <span className="st-model-ver-tag">{importResult.applied ? "已启用" : "未启用"}</span>
                      </div>
                      {importResult.items.map((it, i) => (
                        <div key={i} className={`st-model-probe-row${it.ok ? "" : " is-bad"}`}>
                          <span className="st-model-probe-mark">{it.ok ? "✓" : "✕"}</span>
                          <span className="st-model-probe-src">{it.src}</span>
                          <span className="st-model-probe-out">{it.out || it.note}</span>
                        </div>
                      ))}
                      <div className="st-model-probe-reason">{importResult.reason}</div>
                      {!importResult.ok && (
                        <div className="st-model-probe-risk">
                          强制启用的后果：可能"翻完还是原文"、可能中途失败，导出/翻译结果需自己复核；该模型不会出现在推荐位。
                          一次都没通过、或者根本不是指令模型的，即使强制启用也基本不能用。
                          <button type="button" onClick={() => void importModel(true)} disabled={modelBusy || importProbing}>
                            我知道风险，强制启用
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                <div className="st-glossary">
                  <div className="st-glossary-body">
                    <div className="st-glossary-head">
                      <span className="st-glossary-name">翻译术语表</span>
                      <span className="st-glossary-badge">
                        {glossary ? `${glossary.lines} 条` : "读取中"}
                      </span>
                    </div>
                    <div className="st-glossary-path" title={glossary?.path ?? ""}>
                      {glossary?.path ?? "正在定位文件…"}
                    </div>
                  </div>
                  <div className="st-glossary-actions">
                    <button type="button" className="ghost" onClick={() => void openGlossary()}>
                      打开文件
                    </button>
                    <button type="button" className="ghost" onClick={() => void reloadGlossary()}>
                      重新加载
                    </button>
                    <button type="button" className="ghost" onClick={() => void resetGlossary()}>
                      恢复默认
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </SettingSection>



        {/* 快捷键 */}
<SettingSection
          id="blk-shortcuts"
          active={activeSection === "sec-keys"}
          title="快捷键"
        >
          <div className="st-block">
            <div className="st-block-head">
              <h3>主要功能</h3>
            </div>
            <div className="st-block-body">
          <KeycapRow
            keys={shotKey.split("+")}
            recording={recording === "shot"}
            desc="区域截图 / 标注"
            enabled={hkOn.shot}
            onToggle={(v) => toggleHotkey("shot", v)}
            onBlocked={() => push("截图快捷键已关闭，先打开左侧开关", "err")}
            onStartRecord={() => setRecording("shot")}
            onReset={() => void saveShortcut("shot", "Alt+Q")}
          />
          <KeycapRow
            keys={showKey.split("+")}
            recording={recording === "show"}
            desc="唤出剪贴板历史"
            enabled={settings.winv_takeover}
            onToggle={(v) => toggleHotkey("show", v)}
            onBlocked={() => push("剪贴板快捷键已关闭，先打开左侧开关", "err")}
            onStartRecord={() => setRecording("show")}
            onReset={() => void saveShortcut("show", "Win+V")}
          />
          <KeycapRow
            keys={stashKey.split("+")}
            recording={recording === "stash"}
            desc="打开资料夹"
            enabled={hkOn.stash}
            onToggle={(v) => toggleHotkey("stash", v)}
            onBlocked={() => push("资料夹快捷键已关闭，先打开左侧开关", "err")}
            onStartRecord={() => setRecording("stash")}
            onReset={() => saveStashShortcut("Win+W")}
          />
          <KeycapRow
            keys={cardKey.split("+")}
            recording={recording === "card"}
            desc="打开信息卡片（窄版）"
            enabled={hkOn.card}
            onToggle={(v) => toggleHotkey("card", v)}
            onBlocked={() => push("信息卡片快捷键已关闭，先打开左侧开关", "err")}
            onStartRecord={() => setRecording("card")}
            onReset={() => saveCardShortcut("card", "Alt+W")}
          />
          <KeycapRow
            keys={cardWideKey.split("+")}
            recording={recording === "cardwide"}
            desc="打开信息卡片（宽版）"
            enabled={hkOn.cardwide}
            onToggle={(v) => toggleHotkey("cardwide", v)}
            onBlocked={() => push("宽版快捷键已关闭，先打开左侧开关", "err")}
            onStartRecord={() => setRecording("cardwide")}
            onReset={() => saveCardShortcut("cardwide", "Alt+E")}
          />
          <KeycapRow
            keys={pinKey.split("+")}
            recording={recording === "pin"}
            desc="隐藏 / 显示所有贴图"
            enabled={hkOn.pin}
            onToggle={(v) => toggleHotkey("pin", v)}
            onBlocked={() => push("贴图快捷键已关闭，先打开左侧开关", "err")}
            onStartRecord={() => setRecording("pin")}
                onReset={() => savePinShortcut("Ctrl+O")}
              />
            </div>
          </div>
          <div className="st-block st-altpaste-block">
            <div className="st-block-head st-altpaste-head">
              <h3>Alt+1 ~ Alt+0 快速粘贴</h3>
              <div className="st-altpaste-toolbar">
            <div
              className="st-altpaste-master"
              title="把剪贴板历史第 1–10 条直接粘贴到当前窗口（Alt+0 是第 10 条）。开启后会抢占其他软件的 Alt+数字，全屏应用（游戏、全屏视频）运行时自动暂停。"
            >
              <button
                type="button"
                className={`switch${hkOn.altpaste ? " on" : ""}`}
                aria-pressed={hkOn.altpaste}
                aria-label="快速粘贴总开关"
                title={
                  hkOn.altpaste
                    ? "已启用，点击关闭全部快速粘贴"
                    : "已关闭，点击启用全部快速粘贴"
                }
                onClick={() => toggleHotkey("altpaste", !hkOn.altpaste)}
              >
                <i />
              </button>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm st-altpaste-reset-all"
              disabled={!hkOn.altpaste || !hasCustomAlt}
              title="一次性把 10 个键位恢复为 Alt+1…Alt+9、Alt+0"
              onClick={resetAllAltKeys}
            >
              全部恢复默认
            </button>
          </div>
            </div>
            <div className="st-block-body">
          <div
            className={`st-altpaste${hkOn.altpaste ? "" : " is-off"}`}
            aria-label="快速粘贴键位"
          >
            {altKeys.map((k, i) => (
              <div
                key={i}
                className={`st-altpaste-item${recording === `alt${i}` ? " recording" : ""}${k ? "" : " off"}`}
              >
                <button
                  type="button"
                  className="st-altpaste-key"
                  title={
                    k
                      ? `${k} · 点击改键；录制时按 Backspace 可停用该位`
                      : "未设置，点击添加按键"
                  }
                  onClick={() => setRecording(`alt${i}`)}
                >
                  {recording === `alt${i}` ? (
                    <span className="st-kbd">按下按键…</span>
                  ) : k ? (
                    k.split("+").map((part) => (
                      <span className="st-kbd" key={part}>
                        {part}
                      </span>
                    ))
                  ) : (
                    <span className="st-kbd">未设置</span>
                  )}
                </button>
                <button
                  type="button"
                  className="st-altpaste-reset"
                  title={`第 ${i + 1} 条恢复默认 ${DEFAULT_ALT_KEYS[i]}`}
                  disabled={!hkOn.altpaste}
                  onClick={() => resetAltKey(i)}
                >
                  恢复默认
                </button>
              </div>
            ))}
          </div>
            </div>
          </div>
                    {!hkOn.shot && !settings.winv_takeover && !hkOn.stash && !hkOn.card && !hkOn.cardwide && !hkOn.altpaste ? (
            <p className="st-shortcut-hint">全部快捷键已关闭，只能从主界面按钮或托盘菜单进入各功能。</p>
          ) : null}
        </SettingSection>

        {/* 数据目录与日志目录 */}
        <SettingSection
          id="blk-data"
          active={activeSection === "sec-data"}
          title="数据与日志"
        >
          <div className="st-block">
            <div className="st-block-head">
              <h3>存储路径</h3>
            </div>
            <div className="st-block-body">
          <div className="st-data-paths">
            <div className="st-data-path-row">
              <span className="st-data-path-label">数据目录（剪贴板 · 信息卡片 · 资料夹）</span>
              <div className="st-data-path-controls">
                <div className="st-data-root" title={dataRoot}>{dataRoot || "读取中…"}</div>
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={!dataRoot}
                  onClick={() => void api.openDir(dataRoot).catch((e) => push(String(e), "err"))}
                  title="在资源管理器中打开数据目录"
                >
                  <FolderOpen size={13} />
                  {"打开"}
                </button>
                <button className="btn btn-secondary btn-sm" onClick={() => void chooseDataRoot()}>修改路径</button>
                <button className="btn btn-secondary btn-sm" onClick={() => void resetDataRoot()}>恢复默认路径</button>
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={busy}
                  onClick={() => {
                    setBackupPanelOpen(true);
                    setBackupStatsLoading(true);
                    void api.getBackupStats().then(setBackupStats).catch(() => setBackupStats(null))
                      .finally(() => setBackupStatsLoading(false));
                  }}
                >
                  <Download size={13} />
                  {"导出"}
                </button>
                <label className="btn btn-secondary btn-sm st-wm-upload" title="导入备份">
                  <Upload size={13} />
                  {"导入"}
                  <input
                    type="file"
                    accept="application/json,.json"
                    hidden
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.currentTarget.value = "";
                      if (f) void doImportBackup(f);
                    }}
                  />
                </label>
              </div>
            </div>
            <div className="st-data-path-row">
              <span className="st-data-path-label">日志目录</span>
              <div className="st-data-path-controls">
                <div className="st-data-root" title={logDir}>{logDir || "读取中…"}</div>
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={!logDir}
                  onClick={() => void api.openDir(logDir).catch((e) => push(String(e), "err"))}
                  title="在资源管理器中打开日志目录"
                >
                  <FolderOpen size={13} />
                  {"打开"}
                </button>
                <button className="btn btn-danger btn-sm" onClick={() => setConfirmClearLogs(true)}>清空</button>
              </div>
            </div>
            <div className="st-data-path-row">
              <span className="st-data-path-label">导出图片目录（带水印 / 无水印）</span>
              <div className="st-data-path-controls">
                <div className="st-data-root" title={exportDir}>{exportDir || "读取中…"}</div>
                <button
                  className="btn btn-secondary btn-sm"
                  disabled={!exportDir}
                  onClick={() => void api.openExportDir().then((p) => setExportDir(p)).catch((e) => push(String(e), "err"))}
                  title="在资源管理器中打开导出图片目录"
                >
                  <FolderOpen size={13} />
                  {"打开"}
                </button>
              </div>
            </div>
          </div>
            </div>
          </div>
        </SettingSection>

        {/* 维护 */}
        <SettingSection
          id="blk-maintenance"
          active={activeSection === "sec-data"}
          title="维护"
        >
          <div className="st-block">
            <div className="st-block-head st-clear-head">
              <h3>清空数据</h3>
              <div className="st-clear-head-actions">
                <button
                  className="btn btn-danger btn-sm"
                  disabled={busy || !Object.values(clearParts).some(Boolean)}
                  onClick={() => setConfirmSelectedClear(true)}
                >
                  <Eraser size={13} />
                  {"一键清空"}
                </button>
              </div>
            </div>
            <div className="st-block-body">
          <div className="st-clear-panel">
            <div className="st-clear-panel-title">选择要清空的数据</div>
            <div className="st-clear-options">
              {(Object.keys(CLEAR_PART_LABEL) as Array<keyof typeof CLEAR_PART_LABEL>).map((k) => {
                const count = k === "entries" ? backupStats?.entries.count
                  : k === "cards" ? backupStats?.cards.count
                  : k === "stash" ? backupStats?.stash.count
                  : k === "logs" ? logs.length
                  : ocrStats?.entries;
                const unit = k === "cards" || k === "stash" ? "个" : "条";
                return (
                  <button
                    type="button"
                    className={`st-clear-option${clearParts[k] ? " is-selected" : ""}`}
                    key={k}
                    aria-pressed={clearParts[k]}
                    onClick={() => setClearParts((prev) => ({ ...prev, [k]: !prev[k] }))}
                  >
                    <span>{CLEAR_PART_LABEL[k]}</span>
                    {count != null ? <em>{count} {unit}</em> : null}
                  </button>
                );
              })}
            </div>
          </div>
            </div>
          </div>
          <div className="st-block">
            <div className="st-block-head st-log-head">
              <h3>运行日志</h3>
              <div className="st-data-log-actions">
                <button className="btn btn-secondary btn-sm" disabled={logsLoading} onClick={() => void loadLogs()}>
                  <RefreshCw size={13} />
                  {"刷新日志"}
                </button>
                <button className="btn btn-danger btn-sm" disabled={logsLoading} onClick={() => setConfirmClearLogs(true)}>
                  <Trash2 size={13} />
                  {"清空日志"}
                </button>
              </div>
            </div>
            <div className="st-block-body">
          {logsError && <div className="st-log-error">{"日志读取失败：" + logsError}</div>}
          <div className="st-log-list" role="log">
            {logsLoading && logs.length === 0 ? (
              <div className="st-log-empty">{"读取中…"}</div>
            ) : logs.length === 0 ? (
              <div className="st-log-empty">{"暂无日志"}</div>
            ) : (
              logs.map((l, i) => (
                <div className="st-log-item" key={`${l.ts}-${i}`}>
                  <span className="st-log-ts">{l.ts}</span>
                  <span className={`st-log-level ${l.level}`}>{l.level === "error" ? "错误" : l.level === "warn" ? "警告" : "信息"}</span>
                  <span className="st-log-action">{l.action}</span>
                  <span className="st-log-detail" title={l.detail}>{l.detail}</span>
                </div>
              ))
            )}
          </div>
            </div>
          </div>
        </SettingSection>

        {/* 关于 */}
        <SettingSection
          id="blk-about"
          active={activeSection === "sec-about"}
          title="关于"
        >
          <div className="st-about-hero">
            <div className="st-about-hero-main">
              <BrandMark size={46} className="st-about-brand" />
              <div className="st-about-hero-text">
                <div className="st-about-title-row">
                  <h2>InfoCard</h2>
                  {appVersion ? <span className="st-about-ver-pill">v{appVersion}</span> : null}
                  <span
                    className={`st-update-tag ${
                      updateState.state === "error"
                        ? "is-error"
                        : updateState.state === "newer"
                          ? "is-newer"
                          : "is-latest"
                    }`}
                  >
                    {updateState.state === "checking"
                      ? "检查中…"
                      : updateState.state === "error"
                        ? "检查失败"
                        : updateState.state === "newer"
                          ? "有新版本"
                          : "已是最新"}
                  </span>
                </div>
                <p className="st-about-tagline">
                  {"本地优先的 Windows 效率套件：剪贴板 · 截图标注 · 贴图 · 信息卡片"}
                </p>
              </div>
            </div>
            <div className="st-about-hero-actions">
              <button
                className="btn btn-primary btn-sm"
                disabled={updateState.state === "checking"}
                onClick={() => void checkUpdate()}
              >
                <RefreshCw size={13} />
                {updateState.state === "checking" ? "检查中…" : "检查更新"}
              </button>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  void api.openManual().catch((e) => push(String(e), "err"));
                }}
              >
                <FileText size={13} />
                {"使用说明"}
              </button>
              <button
                className="btn btn-secondary btn-sm"
                title={"打开数据目录（里面有「说明.txt / 说明.html」讲清每个子目录用途）"}
                onClick={() => {
                  void api.openDataDir().catch((e) => push(String(e), "err"));
                }}
              >
                <FolderOpen size={13} />
                {"打开数据目录"}
              </button>
              <button
                className="btn btn-secondary btn-sm"
                title={"直接打开数据目录里的「说明.html」：每个子目录是什么、能不能删"}
                onClick={() => {
                  void api.openDataReadme().catch((e) => push(String(e), "err"));
                }}
              >
                <FileText size={13} />
                {"数据目录说明"}
              </button>
            </div>
            {(updateState.state === "newer" || updateState.state === "error") && (
              <div className={`st-about-status${updateState.state === "error" ? " is-error" : ""}`}>
                <span className="st-about-status-text">
                  {updateState.state === "error"
                    ? `检查更新失败：${updateState.message ?? "未知原因"}（GitHub 访问可能需要自备代理或加速环境）`
                    : `发现新版本 ${updateState.version ?? ""}`}
                </span>
                {updateState.state === "newer" && updateState.url ? (
                  <button
                    className="btn btn-primary btn-sm"
                    onClick={() => void api.openUrl(updateState.url!).catch((e) => push(String(e), "err"))}
                  >
                    <ExternalLink size={13} />
                    {"打开 Release 页"}
                  </button>
                ) : null}
              </div>
            )}
            <div className="st-net-note st-about-net-note">
              <Info size={13} />
              <span>
                检查更新与 GitHub 链接依赖 GitHub 服务；部分网络环境下可能需要自备代理或加速工具。若自动检查失败，可手动打开 GitHub Releases 查看最新版本与下载方式。
              </span>
              <button
                type="button"
                className="st-text-link"
                onClick={() => void api.openUrl(APP_RELEASES_URL).catch((e) => push(String(e), "err"))}
              >
                <ExternalLink size={13} />
                手动打开发布页
              </button>
            </div>
          </div>
          <div className="st-block">
            <div className="st-block-head">
              <h3>相关链接</h3>
            </div>
            <div className="st-block-body">
              <div className="st-about-link-list">
                <button
                  type="button"
                  className="st-about-link-row"
                  aria-label="打开官网"
                  onClick={() => {
                    void api.openUrl("https://cywl01.github.io/infocard.html").catch((e) => push(String(e), "err"));
                  }}
                >
                  <span className="st-about-link-icon"><Globe size={18} /></span>
                  <span className="st-about-link-text">
                    <span className="st-about-link-label">官网</span>
                    <span className="st-about-link-value">cywl01.github.io/infocard</span>
                  </span>
                  <ExternalLink size={15} className="st-about-link-arrow" />
                </button>
                <button
                  type="button"
                  className="st-about-link-row"
                  aria-label="打开作者主页"
                  onClick={() => {
                    void api.openUrl("https://github.com/CYWL01").catch((e) => push(String(e), "err"));
                  }}
                >
                  <span className="st-about-link-icon"><User size={18} /></span>
                  <span className="st-about-link-text">
                    <span className="st-about-link-label">作者</span>
                    <span className="st-about-link-value">CYWL01</span>
                  </span>
                  <ExternalLink size={15} className="st-about-link-arrow" />
                </button>
                <button
                  type="button"
                  className="st-about-link-row"
                  aria-label="打开 GitHub 仓库"
                  onClick={() => {
                    void api.openUrl("https://github.com/CYWL01/InfoCard").catch((e) => push(String(e), "err"));
                  }}
                >
                  <span className="st-about-link-icon"><Github size={18} /></span>
                  <span className="st-about-link-text">
                    <span className="st-about-link-label">GitHub 仓库</span>
                    <span className="st-about-link-value">CYWL01/infocard</span>
                  </span>
                  <ExternalLink size={15} className="st-about-link-arrow" />
                </button>
              </div>
            </div>
          </div>
        </SettingSection>

        </div>
          </div>
        </main>
      </div>

      <Modal
        open={limitsFor !== null}
        title={
          limitsFor === "ocr"
            ? "截图文字识别 · 能做什么，做不到什么"
            : limitsFor === "stash"
              ? "资料夹智能整理 · 能做什么，做不到什么"
              : "翻译 · 能做什么，做不到什么"
        }
        onClose={() => setLimitsFor(null)}
        footer={
          <button className="btn btn-secondary" onClick={() => setLimitsFor(null)}>
            关闭
          </button>
        }
      >
        {limitsFor === "ocr" ? (
<div className="st-trans-notes">
            <p>
              <b>能做什么</b>
            </p>
            <ul>
              <li>截图、贴图、剪贴板图片、资料夹图片四类来源都能识别，结果可直接进编辑器排版、翻译或复制。</li>
              <li>普通段落按行还原；表格转成 Markdown 表格，行列与表头保留。</li>
              <li>公式、手写、图文混排尽量按原结构输出；中英混排不用指定语言。</li>
            </ul>
            <p>
              <b>做不到什么</b>
            </p>
            <ul>
              <li>靠视觉模型认字，小字、低分辨率、强噪点、艺术字的准确率会明显下降。</li>
              <li>合并单元格多、层级复杂的表格可能与原版对不上；图表里的数值不会被读出来。</li>
              <li>不保证逐字正确，密钥、卡号、公式这类关键内容请对照原图核对。</li>
            </ul>
          </div>
        ) : null}
        {limitsFor === "stash" ? (
<div className="st-trans-notes">
            <p>
              <b>能做什么</b>
            </p>
            <ul>
              <li>把一大段粘进来的内容（微信联系人、地址、清单、会议纪要……）拆成字段、条目或要点，按版式排好再存进资料区。</li>
              <li>存好之后可按分组、类型、日期检索。</li>
            </ul>
            <p>
              <b>做不到什么</b>
            </p>
            <ul>
              <li>依赖原文本身的结构；图片要先 OCR 再整理，直接丢截图进去效果差。</li>
              <li>长文本分块处理，跨块的信息关联较弱；专业领域的判断不做担保。</li>
            </ul>
          </div>
        ) : null}
        {limitsFor === "trans" ? (
<div className="st-trans-notes">
            <p>
              <b>能做什么</b>
            </p>
            <ul>
              <li>中英双向互译（中文→英文、英文→中文），默认自动判断方向，也可手动指定。</li>
              <li>
                <b>格式原样保留</b>：翻译只换成文字，表格的行列、合并单元格、列宽表头，列表层级、标题级别、粗体与链接都不动；
                翻完的表格还是可编辑的表格。
              </li>
              <li>长文本按块翻译，某块失败只保留该块原文并标注数量，可单独重翻，已译好的部分不重跑。</li>
              <li>截图 / 图片先本地 OCR 再翻译（翻的是图里的文字，图片文件名与路径不动）；剪贴板条目、资料卡片右键即可翻译。</li>
            </ul>
            <p>
              <b>做不到什么</b>
            </p>
            <ul>
              <li>只有 2B 参数的小模型，属「本地机翻」，不追求出版级质量，别当专业译者的替代品。</li>
              <li>合同、专利、医学、法律等正式文本请务必人工复核后再使用。</li>
              <li>术语靠「翻译术语表」统一，没登记的专有名词仍可能前后叫法不同。</li>
              <li>除中英外的其他语种属实验性能力，可能出现乱译、漏译或原样返回。</li>
              <li>结果仅供参考，代码、命令、专有名词请核对原文。</li>
            </ul>
            <p className="st-trans-privacy">
              所有翻译都在本机完成：不联网、不上传内容、不留存译文到云端。模型状态见「打开模型中心」。
            </p>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={confirmClear}
        title={t("clearAll")}
        onClose={() => setConfirmClear(false)}
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setConfirmClear(false)}>
              {t("cancel")}
            </button>
            <button className="btn btn-danger" disabled={busy} onClick={() => void clearAll()}>
              {"清空全部记录"}
            </button>
          </>
        }
      >
        <p style={{ fontSize: 13, color: "var(--text-2)", lineHeight: 1.7 }}>
          {"会清空：全部剪贴板记录、信息卡片、资料夹条目与 OCR 识别缓存，数据库和图片文件一并删除，无法恢复。偏好设置、水印资源与背景图不受影响。"}
        </p>
      </Modal>

      <Modal
        open={confirmSelectedClear}
        title={"一键清空"}
        onClose={() => setConfirmSelectedClear(false)}
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setConfirmSelectedClear(false)}>
              {t("cancel")}
            </button>
            <button className="btn btn-danger" disabled={busy} onClick={() => void runSelectedClear()}>
              {"确认清空"}
            </button>
          </>
        }
      >
        <p style={{ fontSize: 13, color: "var(--text-2)", lineHeight: 1.7 }}>
          {`将清空已勾选的：${(Object.keys(clearParts) as Array<keyof typeof clearParts>).filter((k) => clearParts[k]).map((k) => CLEAR_PART_LABEL[k]).join("、") || "（未勾选）"}。此操作不可恢复。`}
        </p>
      </Modal>

      <Modal
        open={backupPanelOpen}
        title={"备份导出"}
        wide
        esc
        onClose={() => setBackupPanelOpen(false)}
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setBackupPanelOpen(false)}>
              {t("cancel")}
            </button>
            {busy ? (
              <button className="btn btn-secondary" onClick={() => void api.cancelBackup()}>
                取消导出
              </button>
            ) : (
              <button className="btn btn-primary" onClick={() => void doExportBackup()}>
                开始导出
              </button>
            )}
          </>
        }
      >
        <div className="st-export-panel">
          <div className="st-export-panel-title">选择要导出的内容（默认全选）</div>
          {backupStatsLoading ? (
            <div className="st-backup-stats-loading">统计中…</div>
          ) : (
            <div className="st-export-options">
              {([
                ["entries", "剪贴板记录", "entries", "剪贴板历史记录，含富文本与插图"],
                ["cards", "信息卡片", "cards", "已保存的信息卡片"],
                ["watermarks", "水印", "watermarks", "水印资源，文本与图片，含元数据"],
                ["background", "背景图", "background", "自定义背景图库，可多张"],
                ["stash", "资料夹", "stash", "资料夹条目，含顺序 / 星标 / 排版状态"],
              ] as const).map(([key, label, statKey, tip]) => {
                const stat = backupStats?.[statKey];
                const unit = key === "entries" ? "条" : key === "background" ? "张" : "个";
                return (
                  <button
                    type="button"
                    key={key}
                    className={`st-export-option${backupOptions[key] ? " is-selected" : ""}`}
                    aria-pressed={backupOptions[key]}
                    title={tip}
                    onClick={() =>
                      setBackupOptions((o) => ({ ...o, [key]: !o[key] }))
                    }
                  >
                    <span className="st-export-option-label">{label}</span>
                    {stat ? (
                      <span className="st-export-option-stat">
                        {stat.count} {unit} · {formatBytesApprox(stat.bytes)}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
          {backupStats ? (
            <div className="st-export-total">
              已选 {Object.values(backupOptions).filter(Boolean).length} 项，预计约{" "}
              {formatBytes(
                (backupOptions.entries ? backupStats.entries.bytes : 0)
                + (backupOptions.cards ? backupStats.cards.bytes : 0)
                + (backupOptions.watermarks ? backupStats.watermarks.bytes : 0)
                + (backupOptions.background ? backupStats.background.bytes : 0)
                + (backupOptions.stash ? backupStats.stash.bytes : 0)
              ).text}
            </div>
          ) : null}
          {backupStats &&
            (backupOptions.entries ? backupStats.entries.bytes : 0)
              + (backupOptions.cards ? backupStats.cards.bytes : 0)
              + (backupOptions.watermarks ? backupStats.watermarks.bytes : 0)
              + (backupOptions.background ? backupStats.background.bytes : 0)
              + (backupOptions.stash ? backupStats.stash.bytes : 0) > 64 * 1024 * 1024 ? (
              <div className="st-backup-bigwarn">备份较大，导出可能需要一点时间。</div>
            ) : null}
          {backupProgress ? (
            <div className="st-backup-progress">
              <div className="st-backup-progress-bar">
                <div className="st-backup-progress-fill" style={{ width: `${backupProgress.percent}%` }} />
              </div>
              <div className="st-backup-progress-label">
                {backupProgress.message ??
                  (backupProgress.phase === "start" ? "准备中…" : `导出中 ${backupProgress.percent}%`)}
              </div>
            </div>
          ) : null}
          {lastExportAt ? (
            <div className="st-export-last">
              上次导出：{new Date(lastExportAt).toLocaleString("zh-CN")}
            </div>
          ) : null}
        </div>
      </Modal>

      <Modal
        open={confirmClearLogs}
        title={"清空日志"}
        onClose={() => setConfirmClearLogs(false)}
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setConfirmClearLogs(false)}>
              {t("cancel")}
            </button>
            <button
              className="btn btn-danger"
              disabled={logsLoading}
              onClick={() => {
                setConfirmClearLogs(false);
                void clearLogs();
              }}
            >
              {"清空日志"}
            </button>
          </>
        }
      >
        <p style={{ fontSize: 13, color: "var(--text-2)" }}>
          将删除全部运行日志，此操作不可恢复。是否继续？
        </p>
      </Modal>

      <Modal
        open={dlPanelId !== null}
        title="下载与管理模型"
        onClose={() => setDlPanelId(null)}
        esc
        footer={
          <button className="btn btn-secondary" onClick={() => setDlPanelId(null)}>
            关闭
          </button>
        }
      >
        <div className="st-dl-panel">
          <div className="st-dl-panel-note">
            管理 OCR 与本地文本模型：默认模型随完整版内置，轻量版 / 极简版缺什么就在下面下载补齐；文本模型支持魔搭 ModelScope、HuggingFace 官方与 hf-mirror 国内镜像，OCR 默认包支持 GitHub Release 官方与国内加速镜像；关闭面板不会中断下载。
          </div>
          <div className="st-dl-guide">
            <div className="st-dl-guide-title">模型选择要求</div>
            <ul>
              <li>文本模型同时承担「翻译」与「资料夹智能整理」；需要是 llama.cpp 可加载的 GGUF 指令/对话模型（带 chat template）。</li>
              <li>清单只列出可选档位，不内置、不限制下载，是否使用由你按本机显存与内存自行决定；每个模型下方会按当前硬件动态显示「整卡运行 / GPU + CPU 混合 / 纯 CPU / 内存可能不足」。</li>
              <li>拿不准时建议先用默认 2B（完整版内置；轻量版 / 极简版可下载）或「均衡」档；也可以直接导入本地 GGUF，应用会做结构校验与试译后再启用。</li>
              <li>OCR 主模型与 mmproj 必须版本匹配；极简版首次补齐 OCR 请下载「默认版（含运行时）」；已有运行时的机器可另下「社区新版」仅权重（约 754 MB）。</li>
              <li>社区新版与内置默认版不是同一份模型文件，实测速度基本持平、识别质量互有胜负；下载源锁定本次验证的 revision，上游后续变化由后续版本适配更新。关闭本面板不会中断下载，重新打开可继续查看进度。</li>
            </ul>
          </div>
          <div className="st-net-note">
            <Info size={13} />
            <span>
              网络提示：魔搭 ModelScope 与 hf-mirror 国内通常可直接下载；HuggingFace 官方源与 GitHub 相关页面在部分网络环境下可能需要自备代理或加速工具，OCR 默认包可切到 ghfast.top / gh-proxy.com / ghproxy.net 国内加速。下载失败可切换来源；也可以手动下载后通过本地导入 / 更换模型使用。
            </span>
          </div>
          {diskFreeMb !== null && diskFreeMb > 0 && (
            <div className="st-dl-disk">
              模型目录所在磁盘剩余约 {formatMb(diskFreeMb)}；下载前会检查空间，只提示不阻止下载。
            </div>
          )}
          <div className="st-dl-tier-group">
            <div className="st-dl-tier-head">
              <span className="st-dl-tier is-balanced">OCR 模型</span>
              <span className="st-dl-tier-hint">极简版 / 轻量版缺什么下什么：默认包含运行时，社区新版仅权重</span>
            </div>
            {ocrOpts.map((o) => {
              const isDl = dl?.id === o.id;
              const pickedSrc = dlSources[o.id];
              const srcId =
                pickedSrc && o.sources.some((s) => s.id === pickedSrc)
                  ? pickedSrc
                  : o.sources[0]?.id ?? "";
              const shownSource =
                o.sources.find((s) => s.id === (isDl && dl?.source ? dl.source : srcId)) ??
                o.sources[0];
              const needRuntime = o.requires_runtime && !o.runtime_ready;
              const busyOcr = modelBusy || !!dl;
              return (
                <div
                  key={o.id}
                  className={`st-dl-model${isDl ? " is-focus" : ""}${o.active ? " is-active" : ""}`}
                >
                  <div className="st-dl-model-head">
                    <div className="st-dl-model-title">
                      <span className="st-dl-model-name">{o.name}</span>
                      {o.active && <span className="st-model-ver-tag">使用中</span>}
                      {o.installed && !o.active && (
                        <span className="st-model-ver-params">已下载</span>
                      )}
                    </div>
                    <div className="st-dl-model-actions">
                      {isDl ? (
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => void api.modelDownloadCancel()}
                        >
                          取消下载
                        </button>
                      ) : o.active ? (
                        <>
                          <span className="st-model-ver-badge">已启用</span>
                          {o.id === "ocr-community" && (
                            <button
                              className="btn btn-secondary btn-sm"
                              onClick={() => void restoreOcrModel()}
                              disabled={busyOcr}
                            >
                              恢复内置
                            </button>
                          )}
                        </>
                      ) : o.installed ? (
                        o.id === "ocr-community" ? (
                          <>
                            <button
                              className="btn btn-primary btn-sm"
                              onClick={() => void useOcrCommunity(o)}
                              disabled={busyOcr || needRuntime}
                              title={
                                needRuntime
                                  ? "需要先安装 OCR 运行时（下载默认 OCR 包或安装轻量版/完整版）"
                                  : undefined
                              }
                            >
                              使用
                            </button>
                            <button
                              className="btn btn-secondary btn-sm"
                              onClick={() => void removeOcrCommunity()}
                              disabled={busyOcr}
                            >
                              删除
                            </button>
                          </>
                        ) : (
                          <span className="st-model-ver-badge">已安装</span>
                        )
                      ) : (
                        <button
                          className="btn btn-primary btn-sm"
                          onClick={() => void downloadOcr(o, srcId)}
                          disabled={busyOcr || needRuntime}
                          title={
                            needRuntime
                              ? "请先下载默认 OCR 包（含运行时）或安装轻量版/完整版"
                              : undefined
                          }
                        >
                          下载
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="st-dl-model-note">{o.subtitle}</div>
                  <div className="st-dl-model-note">
                    <b>优点</b> {o.pros}
                  </div>
                  <div className="st-dl-model-note">
                    <b>不足</b> {o.cons}
                  </div>
                  {o.note && <div className="st-dl-model-hardware">{o.note}</div>}
                  {needRuntime && (
                    <div className="st-dl-disk-warn">
                      尚未检测到 OCR 运行时：请先下载上面的「默认版（含运行时）」（或安装轻量版/完整版），再使用社区新版；仅下权重无法识别。
                    </div>
                  )}
                  <div className="st-dl-model-meta">
                    <span>
                      <b>大小</b> 约 {formatBytes(o.size_bytes).text}
                    </span>
                    <span>
                      <b>来源</b> {shownSource ? `${shownSource.label}（${shownSource.mirror}）` : "—"}
                    </span>
                    <span>
                      <b>状态</b> {o.active ? "使用中" : o.installed ? "已下载" : "未安装"}
                    </span>
                  </div>
                  {o.id === "ocr-community" && (
                    <div className="st-dl-model-links">
                      <button
                        type="button"
                        className="st-text-link"
                        onClick={() =>
                          void api
                            .openUrl("https://hf-mirror.com/prithivMLmods/Xiaomi-OCR-0-GGUF")
                            .catch((e) => push(String(e), "err"))
                        }
                      >
                        <ExternalLink size={12} />
                        量化社区仓库（hf-mirror）
                      </button>
                      <button
                        type="button"
                        className="st-text-link"
                        onClick={() =>
                          void api
                            .openUrl("https://huggingface.co/prithivMLmods/Xiaomi-OCR-0-GGUF")
                            .catch((e) => push(String(e), "err"))
                        }
                      >
                        <Github size={12} />
                        HuggingFace 原仓库
                      </button>
                    </div>
                  )}
                  {o.sources.length > 0 && !isDl && (
                    <div className="st-dl-sources">
                      <span className="st-dl-sources-label">下载来源</span>
                      <div className="st-dl-source-opts">
                        {o.sources.map((s) => (
                          <button
                            key={s.id}
                            type="button"
                            className={`st-dl-source-btn${srcId === s.id ? " is-active" : ""}`}
                            title={s.note}
                            onClick={() => setDlSources((prev) => ({ ...prev, [o.id]: s.id }))}
                            disabled={!!dl}
                          >
                            {s.label}
                            <span>{s.mirror}</span>
                          </button>
                        ))}
                      </div>
                      {shownSource?.note && (
                        <div className="st-dl-source-note">{shownSource.note}</div>
                      )}
                    </div>
                  )}
                  {isDl && (
                    <div className="st-dl-wrap">
                      <div className="st-dl-track">
                        <div
                          className="st-dl-fill"
                          style={{ width: `${Math.max(2, dl.percent)}%` }}
                        />
                      </div>
                      <span className="st-dl-label">
                        {dl.phase === "extract"
                          ? "解压中…"
                          : dl.phase === "verify"
                            ? "校验文件…"
                            : `${dl.percent}% · ${dl.message}`}
                        {dl.source ? ` · ${sourceLabel(o, dl.source)}` : ""}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {models.length === 0 ? (
            <div className="st-dl-panel-empty">正在读取模型清单…</div>
          ) : (
            MODEL_TIERS.map((tier) => {
              const list = models.filter((m) => m.tier === tier);
              if (list.length === 0) return null;
              return (
                <div className="st-dl-tier-group" key={tier}>
                  <div className="st-dl-tier-head">
                    <span className={`st-dl-tier is-${tierSlug(tier)}`}>{tier}</span>
                    <span className="st-dl-tier-hint">{TIER_HINTS[tier]}</span>
                  </div>
                  {list.map((m) => {
                    const isDl = dl?.id === m.id;
                    const sourceId = sourceFor(m);
                    const sources = m.sources ?? [];
                    const shownSource =
                      sources.find((s) => s.id === (isDl && dl?.source ? dl.source : sourceId)) ??
                      sources[0];
                    const fit = evaluateModelFit(m, engine);
                    const sizeBytes = modelBytes(m);
                    const sizeText = formatBytes(sizeBytes).text;
                    const diskShort =
                      !m.downloaded &&
                      !(m.bundled && m.bundled_present) &&
                      !!diskFreeMb &&
                      diskFreeMb > 0 &&
                      sizeBytes > diskFreeMb * 1024 * 1024;
                    return (
                      <div
                        key={m.id}
                        className={`st-dl-model${m.id === dlPanelId ? " is-focus" : ""}${m.active ? " is-active" : ""}`}
                      >
                        <div className="st-dl-model-head">
                          <div className="st-dl-model-title">
                            <span className="st-dl-model-name">{m.name}</span>
                            <span className="st-model-quant">{m.quant}</span>
                            <span className="st-model-ver-params">{m.params}</span>
                            {m.bundled && (
                              <span className="st-model-ver-params">
                                {m.bundled_present ? "默认 · 内置" : "默认"}
                              </span>
                            )}
                            {m.active && <span className="st-model-ver-tag">使用中</span>}
                          </div>
                          <div className="st-dl-model-actions">
                            {isDl ? (
                              <button className="btn btn-secondary btn-sm" onClick={() => void api.modelDownloadCancel()}>
                                取消下载
                              </button>
                            ) : m.active ? (
                              <span className="st-model-ver-badge">已启用</span>
                            ) : m.downloaded ? (
                              <>
                                <button className="btn btn-primary btn-sm" onClick={() => void useModel(m.id)} disabled={modelBusy}>
                                  使用
                                </button>
                                {(!m.bundled || !m.bundled_present) && (
                                  <button className="btn btn-secondary btn-sm" onClick={() => void removeModel(m.id)} disabled={modelBusy}>
                                    删除
                                  </button>
                                )}
                              </>
                            ) : m.bundled && m.bundled_present ? (
                              <span className="st-model-ver-badge">随安装包内置</span>
                            ) : (
                              <button
                                className="btn btn-primary btn-sm"
                                onClick={() => void downloadModel(m.id, sourceId)}
                                disabled={modelBusy || !!dl}
                              >
                                下载
                              </button>
                            )}
                          </div>
                        </div>
                        <div className={`st-model-fit is-${fit.level}`} title={fit.detail}>
                          <span className="st-model-fit-label">本机适配：{fit.label}</span>
                          <span className="st-model-fit-detail">{fit.detail}</span>
                        </div>
                        {m.note && <div className="st-dl-model-note">{m.note}</div>}
                        {m.hardware && (
                          <div className="st-dl-model-hardware">
                            <b>建议硬件</b> {m.hardware}
                          </div>
                        )}
                        {sources.length > 0 && !isDl && (
                          <div className="st-dl-sources">
                            <span className="st-dl-sources-label">下载来源</span>
                            <div className="st-dl-source-opts">
                              {sources.map((s) => (
                                <button
                                  key={s.id}
                                  type="button"
                                  className={`st-dl-source-btn${sourceId === s.id ? " is-active" : ""}`}
                                  title={s.note}
                                  onClick={() => setDlSources((prev) => ({ ...prev, [m.id]: s.id }))}
                                  disabled={!!dl}
                                >
                                  {s.label}
                                  <span>{s.mirror}</span>
                                </button>
                              ))}
                            </div>
                            {sources.find((s) => s.id === sourceId)?.note && (
                              <div className="st-dl-source-note">{sources.find((s) => s.id === sourceId)?.note}</div>
                            )}
                          </div>
                        )}
                        <div className="st-dl-model-meta">
                          <span>
                            <b>来源</b> {m.bundled_present ? "随安装包内置" : shownSource ? `${shownSource.label}（${shownSource.mirror}）` : m.source}
                          </span>
                          {sizeBytes > 0 && (
                            <span>
                              <b>大小</b> 约 {sizeText}
                            </span>
                          )}
                          {m.downloaded && <span><b>状态</b> 已下载</span>}
                        </div>
                        {diskShort && (
                          <div className="st-dl-disk-warn">
                            模型目录磁盘剩余约 {formatMb(diskFreeMb ?? 0)}，小于模型体积 {sizeText}，空间可能不足（仍可下载，建议先清理空间）。
                          </div>
                        )}
                        {(m.homepage || m.hf_url) && (
                          <div className="st-dl-model-links">
                            {m.homepage && (
                              <button
                                type="button"
                                className="st-text-link"
                                onClick={() => void api.openUrl(m.homepage).catch((e) => push(String(e), "err"))}
                              >
                                <ExternalLink size={12} />
                                项目主页（ModelScope）
                              </button>
                            )}
                            {m.hf_url && (
                              <button
                                type="button"
                                className="st-text-link"
                                onClick={() => void api.openUrl(m.hf_url).catch((e) => push(String(e), "err"))}
                              >
                                <Github size={12} />
                                HuggingFace 模型页
                              </button>
                            )}
                          </div>
                        )}
                        {m.downloaded && m.path && (
                          <div className="st-dl-model-path" title={m.path}>
                            已保存到：{m.path}
                          </div>
                        )}
                        {isDl && (
                          <div className="st-dl-wrap">
                            <div className="st-dl-track">
                              <div className="st-dl-fill" style={{ width: `${Math.max(2, dl.percent)}%` }} />
                            </div>
                            <span className="st-dl-label">
                              {dl.phase === "verify" ? "校验文件…" : `${dl.percent}% · ${dl.message}`}
                              {dl.source ? ` · ${sourceLabel(m, dl.source)}` : ""}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>
      </Modal>

      <Toasts />
    </div>
  );
}
