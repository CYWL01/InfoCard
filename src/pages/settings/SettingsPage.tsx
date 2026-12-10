import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Clipboard,
  Download,
  Eraser,
  ExternalLink,
  FileText,
  Folder,
  FolderOpen,
  Github,
  Image,
  ImagePlus,
  Info,
  Key,
  Layers,
  ListRestart,
  Moon,
  Palette as PaletteIcon,
  Plus,
  RefreshCw,
  ScanText,
  Languages,
  Cube,
  Sun,
  Trash2,
  Upload,
  Wrench,
  X,
  Pencil,
} from "../../lib/phosphor-icons";
import Modal from "../../components/Modal";
import SelectField from "../../components/SelectField";
import Toasts from "../../components/Toasts";
import { api, getDataRoot, saveBackgroundImage, setDataRoot, toLocalUrl, type LogLineEntry } from "../../lib/api";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { blobToBase64 } from "../../lib/ocr-export";
import { refreshSettings, useClipboardStore } from "../../store/clipboard";
import { useI18nStore } from "../../store/i18n";
import { PALETTES, useThemeStore, type LogoColor, type Palette, type Theme } from "../../store/theme";
import { useGlassStore, type GlassSkin } from "../../store/glass";
import { useSurfaceStore, type Surface, FRESH_INSTALL_KEY } from "../../store/surface";
import { useEditorPrefsStore } from "../../store/editorPrefs";
import { BG_DEFAULTS, BG_PRESETS, useBackgroundStore } from "../../store/background";
import { CUSTOM_DEFAULTS, useCustomStore, type CustomPalette } from "../../store/custom";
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

function sizeStatusOf(s: Partial<Settings> | null | undefined, state: SizeState): SizeStatus {
  const e = explicitSizeFromSettings(s, state);
  const d = DEFAULT_SIZE[state];
  return e && (e.w !== d.w || e.h !== d.h) ? "saved" : "default";
}
import {
  ActionBar,
  ActionRow,
  ChoiceCard,
  DangerRow,
  GroupTitle,
  KeycapRow,
  SECTION_GROUPS,
  Segmented,
  SettingRow,
  SettingSection,
  SliderRow,
  Toggle,
  type SectionId,
} from "./settings-ui";import "./settings.css";

/** 侧边栏图标：无彩色、随文字明暗，选中时继承强调色反白 */
const NAV_ICONS: Record<SectionId, ReactNode> = {
  "st-appearance": <PaletteIcon size={15} />,
  "st-bg": <Image size={15} />,
  "st-clipboard": <Clipboard size={15} />,
  "st-stash": <Folder size={15} />,
  "st-ocr": <ScanText size={15} />,
  "st-translate": <Languages size={15} />,
  "st-model": <Cube size={15} />,
  "st-watermark": <Layers size={15} />,
  "st-shortcuts": <Key size={15} />,
  "st-data": <FolderOpen size={15} />,
  "st-maintenance": <Wrench size={15} />,
  "st-about": <Info size={15} />,
};

const DEFAULT_SETTINGS: Settings = {
  mask_sensitive: true,
  stash_mask_sensitive: true,
  autohide: true,
  winv_takeover: true,
  ocr_lang: "auto",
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

export default function SettingsPage() {
  const t = useI18nStore((s) => s.t);
  const theme = useThemeStore((s) => s.theme);
  const setTheme = useThemeStore((s) => s.setTheme);
  const palette = useThemeStore((s) => s.palette);
  const setPalette = useThemeStore((s) => s.setPalette);
  const logoColor = useThemeStore((s) => s.logoColor);
  const setLogoColor = useThemeStore((s) => s.setLogoColor);
  const glass = useGlassStore();
  const surface = useSurfaceStore((s) => s.surface);
  const setSurface = useSurfaceStore((s) => s.setSurface);
  const showLineNumbers = useEditorPrefsStore((s) => s.showLineNumbers);
  const setShowLineNumbers = useEditorPrefsStore((s) => s.setShowLineNumbers);
  const custom = useCustomStore();
  const bg = useBackgroundStore();
  const [customOpen, setCustomOpen] = useState(false);
  const [bgImporting, setBgImporting] = useState(false);
  const [activeSection, setActiveSection] = useState<SectionId>("st-appearance");
  const paneRef = useRef<HTMLDivElement | null>(null);
  const [customDraft, setCustomDraft] = useState<CustomPalette>({ ...CUSTOM_DEFAULTS });
  const [customBefore, setCustomBefore] = useState<CustomPalette>({ ...CUSTOM_DEFAULTS });
  const openCustom = () => {
    const snap = { background: custom.background, glass: custom.glass, primary: custom.primary, secondary: custom.secondary, text: custom.text };
    setCustomBefore(snap);
    setCustomDraft(snap);
    setCustomOpen(true);
  };
  const patchCustom = (patch: Partial<CustomPalette>) => {
    const next = { ...customDraft, ...patch };
    setCustomDraft(next);
    custom.patch(patch);
  };
  const push = useToastStore((s) => s.push);

  const [dataRoot, setDataRootState] = useState("");
  useEffect(() => {
    void getDataRoot().then(setDataRootState).catch(() => {});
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
      let added = 0;
      let lastPath = "";
      try {
        for (const f of files) {
          if (f.size > 20 * 1024 * 1024) { push(`${f.name}：图片超过 20MB，已跳过`, "err"); continue; }
          const prepared = await prepareBackgroundImage(f);
          const version = Date.now();
          const name = f.name.replace(/\.[^.]+$/, "");
          lastPath = await saveBackgroundImage(prepared.dataB64, prepared.ext, version, name);
          added += 1;
        }
        if (added > 0) {
          const version = Date.now();
          bg.patch({ kind: "image", imagePath: lastPath, version });
          await loadGallery();
          // 导入图即时取一套主色配色，用户之后仍可在外观里自行改。
          try {
            const p = await api.extractPalette(lastPath);
            custom.patch(p);
            setPalette("custom");
            push(`已添加 ${added} 张背景图，已按图片自动配色`);
          } catch {
            push(`已添加 ${added} 张背景图，已设为当前`);
          }
        }
      } catch (err) {
        push(String(err), "err");
      } finally {
        setBgImporting(false);
      }
    },
    [bg, bgImporting, push, loadGallery, custom, setPalette]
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
  const [engine, setEngine] = useState<{
    backend: "vulkan" | "cpu";
    device: string;
    reason: string;
    runtime_gpu: boolean;
    force_cpu: boolean;
    devices: { id: string; name: string; free_mb: number; discrete: boolean }[];
  } | null>(null);
  /** 可选模型清单（内置 / 可从魔搭下载的升级档） */
  const [models, setModels] = useState<
    {
      id: string;
      name: string;
      params: string;
      quant: string;
      file: string;
      size_mb: number;
      note: string;
      source: string;
      mirror: string;
      downloaded: boolean;
      active: boolean;
      bundled: boolean;
      path: string;
    }[]
  >([]);
  /** 正在下载的模型与进度（事件驱动，切页面也会继续） */
  const [dl, setDl] = useState<{ id: string; percent: number; phase: string; message: string } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [backupOptions, setBackupOptions] = useState({ entries: true, cards: true, watermarks: true, background: true, stash: true });
  const [backupPanelOpen, setBackupPanelOpen] = useState(false);
  const [lastExportAt, setLastExportAt] = useState<string | null>(null);
  const [bgGallery, setBgGallery] = useState<BackgroundAsset[]>([]);
  const [bgSelectedId, setBgSelectedId] = useState("");
  const [bgRenaming, setBgRenaming] = useState<string | null>(null);
  const [bgRenameDraft, setBgRenameDraft] = useState("");
  const [wmRenaming, setWmRenaming] = useState<string | null>(null);
  const [wmRenameDraft, setWmRenameDraft] = useState("");
  const [backupStats, setBackupStats] = useState<BackupStats | null>(null);
  const [backupStatsLoading, setBackupStatsLoading] = useState(false);
  const [backupProgress, setBackupProgress] = useState<{ percent: number; phase: string; message?: string } | null>(null);
  const [wmAssets, setWmAssets] = useState<WatermarkAsset[]>([]);
  const [wmName, setWmName] = useState("");
  const [wmText, setWmText] = useState("");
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

  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    setLogsError(null);
    try {
      setLogs(await api.getLogs(300));
    } catch (e) {
      setLogsError(String(e));
    } finally {
      setLogsLoading(false);
    }
  }, []);

  const clearLogs = useCallback(async () => {
    try {
      await api.clearLogs();
      push("日志已清空", "ok");
      void loadLogs();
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

  const resetAltKeys = useCallback(() => {
    void api
      .setAltPasteKeys(DEFAULT_ALT_KEYS, hkOn.altpaste)
      .then(() => {
        setAltKeys(DEFAULT_ALT_KEYS);
        push("快速粘贴按键已恢复默认");
      })
      .catch((e) => push(String(e), "err"));
  }, [push, hkOn.altpaste]);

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
      setModels(await api.modelCatalog());
      const running = await api.modelDownloadState();
      setDl((cur) => cur ?? (running ? { id: running, percent: 0, phase: "progress", message: "正在下载" } : null));
    } catch {
      /* 引擎/模型清单读取失败不影响其它分区 */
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
        ocr_lang: next.ocr_lang,
        default_watermark_id: next.default_watermark_id,
        default_watermark_mode: next.default_watermark_mode,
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
      setModels(await api.modelCatalog());
      setAiStatus(await api.textAiStatus());
      setEngine(await api.engineInfo());
    } catch {
      /* 引擎未启动不影响清单展示 */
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
    void listen<{ id: string; phase: string; percent?: number; message?: string }>(
      "model-download",
      (e) => {
        const p = e.payload;
        if (p.phase === "done") {
          setDl(null);
          void refreshModels();
          push("模型下载完成，点「使用」即可生效", "ok");
          return;
        }
        if (p.phase === "error") {
          setDl(null);
          push(p.message || "下载失败", "err");
          return;
        }
        if (p.phase === "cancelled") {
          setDl(null);
          push("已取消下载，进度已保留，下次接着下", "info");
          return;
        }
        setDl({ id: p.id, percent: p.percent ?? 0, phase: p.phase, message: p.message ?? "" });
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
      push(`术语表已重新载入：${g.lines} 条`, "ok");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    }
  };

  /** 恢复默认术语表 */
  const resetGlossary = async () => {
    try {
      setGlossary(await api.translateGlossaryReset());
      push("术语表已恢复默认", "ok");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    }
  };

  /** 下载某个可选模型（魔搭镜像，支持断点续传） */
  const downloadModel = async (id: string) => {
    if (dl) return;
    setDl({ id, percent: 0, phase: "start", message: "开始下载" });
    try {
      await api.modelDownload(id);
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    } finally {
      setDl(null);
      await refreshModels();
    }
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

  /** 强制只用 CPU / 恢复自动（排查显卡兼容问题时的逃生口） */
  const toggleForceCpu = async (force: boolean) => {
    setModelBusy(true);
    try {
      await api.engineSetForceCpu(force);
      setEngine(await api.engineInfo());
      push(force ? "已切换为只用 CPU" : "已恢复自动（有独显就用显卡）", "info");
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
      push("已重新检测运行后端", "info");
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
      void refreshOcrStats();
    } catch (e) {
      push(String(e), "err");
    } finally {
      setBusy(false);
    }
  };

  const rebuild = async () => {
    setBusy(true);
    try {
      await api.rebuildIndex();
      push(t("rebuilt"));
    } catch (e) {
      push(String(e), "err");
    } finally {
      setBusy(false);
    }
  };

  const reclassify = async () => {
    setBusy(true);
    try {
      const n = await api.reclassifyAll();
      push(t("reclassifyDone", { n }));
      void useClipboardStore.getState().refreshKinds();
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

  const addTextWm = async () => {
    const name = wmName.trim() || wmText.trim().slice(0, 12);
    try {
      await api.saveTextWatermark(name, wmText);
      setWmName("");
      setWmText("");
      await reloadWm();
      push("文字水印已添加");
    } catch (e) {
      push(String(e), "err");
    }
  };

  const addImageWm = async (file: File) => {
    if (file.size > 12 * 1024 * 1024) {
      push("图片不能超过 12MB", "err");
      return;
    }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
        reader.readAsDataURL(file);
      });
      await api.saveImageWatermark(wmName.trim() || file.name.replace(/\.[^.]+$/, ""), dataUrl);
      setWmName("");
      await reloadWm();
      push("图片水印已添加");
    } catch (e) {
      push(String(e), "err");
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
      <header className="st-titlebar" data-tauri-drag-region>
        <span className="st-title" data-tauri-drag-region>{"设置"}</span>
        <button className="icon-btn close-btn" onClick={hide} title={t("close")}>
          <X size={16} />
        </button>
      </header>

      <div className="st-body">
        <aside className="st-sidebar" aria-label={"设置分类"}>
          <div className="st-sidebar-groups">
            {SECTION_GROUPS.map((group) => (
              <div className="st-nav-group" key={group.title}>
                <div className="st-nav-group-title">{group.title}</div>
                {group.items.map(([id, label]) => (
                  <button
                    key={id}
                    className={`st-nav-item ${activeSection === id ? "is-active" : ""}`}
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
        <main className="st-pane">
          <div className="st-pane-scroll st-scroll" ref={paneRef}>
            <div className="st-pane-inner" data-active={activeSection}>
        {/* 外观 */}
        <SettingSection id="st-appearance" active={activeSection === "st-appearance"} title="外观" desc="主题、材质、窗口尺寸与配色，决定整个应用的样子。">
          <GroupTitle>{"主题与材质"}</GroupTitle>
          <SettingRow label="主题" sub="明亮 / 暗色，与主题色自由组合">
            <Segmented options={themeOptions} value={theme} onChange={setTheme} />
          </SettingRow>
          <SettingRow label="界面材质" sub="玻璃 = 液态毛玻璃；实色 = macOS 原生配色（明/暗各一套，主题色只决定强调色），跟随上方主题">
            <Segmented
              options={[
                { id: "glass" as Surface, label: "玻璃" },
                { id: "solid" as Surface, label: "实色" },
              ]}
              value={surface}
              onChange={(v) => {
                const next = v as Surface;
                /* 全新安装第一次切到玻璃：壁纸与主题色一次性一起换成藕荷（preset-7 mauve + orchid），
                   之后再切材质完全按用户自己的选择，不再干预。 */
                if (next === "glass" && !localStorage.getItem("ic_glass_first_done")) {
                  const fresh = localStorage.getItem(FRESH_INSTALL_KEY) === "1";
                  if (fresh) {
                    try {
                      localStorage.setItem("ic_glass_first_done", "1");
                    } catch {
                      /* ignore */
                    }
                    bg.patch({ kind: "preset", preset: "mauve", followPalette: true });
                    setPalette("orchid");
                  }
                }
                setSurface(next);
              }}
            />
          </SettingRow>
          <GroupTitle>{"编辑器"}</GroupTitle>
          <Toggle
            label="编辑器显示行号"
            sub="排版视图左侧显示段落序号；关闭后内容区更干净（OCR 表格场景推荐关闭）"
            value={showLineNumbers}
            onChange={setShowLineNumbers}
          />
          <GroupTitle>{"窗口尺寸"}</GroupTitle>
          <SettingRow
            label="预设尺寸"
            sub="剪贴板与资料夹共用第一组窗口尺寸；信息卡片分窄列 / 宽版两组（逻辑像素，宽 320–3840 / 高 400–2160）。手动拖动窗口会实时把当前尺寸写回这里并记为已保存；也可手动改完点保存立即生效；恢复默认只影响当前这一行。"
            stack
          >
            <div className="st-winsize">
              {ALL_SIZE_STATES.map((state) => {
                const draft = sizeDraft[state];
                const def = DEFAULT_SIZE[state];
                return (
                  <div className="st-winsize-row" key={state}>
                    <span className="st-winsize-label">{SIZE_STATE_LABEL[state]}</span>
                    <label className="st-winsize-field">
                      宽
                      <input
                        type="number"
                        min={W_MIN}
                        max={W_MAX}
                        value={draft.w}
                        onChange={(e) => setSizeDraft((d) => ({ ...d, [state]: { ...d[state], w: e.target.value } }))}
                        onKeyDown={(e) => { if (e.key === "Enter") void saveWindowSizeFor(state); }}
                      />
                      <i>px</i>
                    </label>
                    <label className="st-winsize-field">
                      高
                      <input
                        type="number"
                        min={H_MIN}
                        max={H_MAX}
                        value={draft.h}
                        onChange={(e) => setSizeDraft((d) => ({ ...d, [state]: { ...d[state], h: e.target.value } }))}
                        onKeyDown={(e) => { if (e.key === "Enter") void saveWindowSizeFor(state); }}
                      />
                      <i>px</i>
                    </label>
                    <button className="btn btn-primary btn-sm" onClick={() => void saveWindowSizeFor(state)}>保存</button>
                    <button
                      className="btn btn-secondary btn-sm"
                      title={`恢复默认 ${def.w} × ${def.h}`}
                      onClick={() => void resetWindowSizeFor(state)}
                    >
                      恢复默认
                    </button>
                    <span className={`st-winsize-state is-${sizeStatus[state]}`}>
                      {SIZE_STATUS_TEXT[sizeStatus[state]]}
                    </span>
                    <span className="st-winsize-def">默认 {def.w} × {def.h}</span>
                  </div>
                );
              })}
            </div>
          </SettingRow>
          <GroupTitle>{"主题色"}</GroupTitle>
          <SettingRow label="配色方案" sub="12 套内置配色 + 自定义 · 与 12 张壁纸一一对应，全应用贯穿" stack>
            <div className="st-palette-grid">
              {PALETTES.map((p: (typeof PALETTES)[number]) => (
                <ChoiceCard
                  key={p.id}
                  variant="palette"
                  active={palette === p.id}
                  title={p.nameZh}
                  desc={p.descZh}
                  onClick={() => {
                    setPalette(p.id as Palette);
                    // 手动选配色 = 不再跟随壁纸，之后换壁纸不会覆盖这里的选择。
                    if (bg.followPalette) bg.patch({ followPalette: false });
                    if (p.id === "custom") openCustom();
                  }}
                  media={
                    <span className="st-palette-swatches">
                      {p.swatch.map((c) => (
                        <i key={c} style={{ background: c }} />
                      ))}
                    </span>
                  }
                />
              ))}
            </div>
          </SettingRow>
          <SettingRow
            label="Logo 底色"
            sub="标题栏与关于页的品牌标记方块。默认固定品牌蓝，换主题色时 logo 保持不变；想让它与配色同步可选「跟随主题色」"
          >
            <Segmented
              options={[
                { id: "brand", label: "品牌蓝" },
                { id: "accent", label: "跟随主题" },
                { id: "dark", label: "中性深色" },
              ]}
              value={logoColor}
              onChange={(v) => setLogoColor(v as LogoColor)}
            />
          </SettingRow>
          {surface === "glass" ? (
            <>
              <GroupTitle>{"玻璃参数"}</GroupTitle>
              <SettingRow
                label="玻璃质感"
                sub="厚重 = 现有配方原样保留；通透 = 面板更薄、模糊更少、卡片单层，背景更清楚"
              >
                <Segmented
                  options={[
                    { id: "heavy", label: "厚重" },
                    { id: "clear", label: "通透" },
                  ]}
                  value={glass.skin}
                  onChange={(v) => glass.setSkin(v as GlassSkin)}
                />
              </SettingRow>
              <SliderRow
                label="内容表面不透明度"
                sub="数值越低玻璃感越强；文字对比度会自动补偿"
                value={Math.round(glass.contentOpacity * 100)}
                min={12}
                max={72}
                format={(n) => `${n}%`}
                onChange={(n) => glass.patch({ contentOpacity: n / 100 })}
              />
              <SliderRow
                label="内容表面模糊"
                sub="真实玻璃的背景模糊半径，0 为关闭"
                value={glass.contentBlur}
                min={0}
                max={28}
                format={(n) => `${n}px`}
                onChange={(n) => glass.patch({ contentBlur: n })}
              />
              <SliderRow
                label="导航/列表透明度"
                sub="标题栏、工具栏、卡片列表、标签栏（与主界面共用一套）"
                value={Math.round(glass.structOpacity * 100)}
                min={5}
                max={60}
                format={(n) => `${n}%`}
                onChange={(n) => glass.patch({ structOpacity: n / 100 })}
              />
              <SliderRow
                label="导航/列表模糊"
                sub="导航层玻璃的背景模糊半径"
                value={glass.structBlur}
                min={0}
                max={24}
                format={(n) => `${n}px`}
                onChange={(n) => glass.patch({ structBlur: n })}
              />
              <ActionBar>
                <button className="btn btn-secondary" onClick={() => glass.reset()}>
                  <RefreshCw size={13} />
                  {"恢复默认玻璃参数"}
                </button>
                {palette === "custom" && (
                  <button className="btn btn-secondary" onClick={openCustom}>
                    {"编辑自定义颜色"}
                  </button>
                )}
              </ActionBar>
            </>
          ) : null}
        </SettingSection>

        {/* 背景 */}
        <SettingSection id="st-bg" active={activeSection === "st-bg"} title="背景" desc="选择壁纸或自定义图片，并调节模糊与蒙版浓度。">
          <div className="st-bg-grid">
            {BG_PRESETS.map((p) => (
              <ChoiceCard
                key={p.id}
                variant="bg"
                active={bg.kind === "preset" && bg.preset === p.id}
                title={p.name}
                checkSize={12}
                titleAttr={p.name}
                onClick={() => {
                  bg.patch({ kind: "preset", preset: p.id });
                  if (bg.followPalette) {
                    setPalette(p.palette);
                    push(`已切换壁纸与配色：${p.name}`);
                  }
                }}
                media={<span className="st-bg-thumb" style={{ backgroundImage: `url("${p.file}")` }} />}
              />
            ))}
          </div>
          <Toggle
            label="配色跟随壁纸"
            sub="选中预设壁纸时自动切到配套配色；在外观里手动选过配色后会自动关闭，可在此重新打开"
            value={bg.followPalette}
            onChange={(v) => bg.patch({ followPalette: v })}
          />
          <GroupTitle>{"观感"}</GroupTitle>
          <SliderRow
            label="背景模糊"
            sub="底图的磨砂程度；越大越抽象，越看不出原图"
            value={bg.blur}
            min={0}
            max={60}
            format={(n) => `${n}px`}
            onChange={(n) => bg.patch({ blur: n })}
            onReset={() => bg.patch({ blur: BG_DEFAULTS.blur })}
          />
          <SliderRow
            label="背景蒙版浓度"
            sub="压暗/提亮底图，控制文字对比度"
            value={Math.round(bg.scrim * 100)}
            min={0}
            max={85}
            format={(n) => `${n}%`}
            onChange={(n) => bg.patch({ scrim: n / 100 })}
            onReset={() => bg.patch({ scrim: BG_DEFAULTS.scrim })}
          />
          <div className="st-bg-import-grid">
            <label className={`st-bg-import-card${bgImporting ? " is-busy" : ""}`}>
              <ImagePlus size={18} />
              <span>{bgImporting ? "导入中…" : "导入图片"}</span>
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
                      bg.patch({ kind: "image", imagePath: it.path, version });
                      setBgSelectedId(it.id);
                    }).catch((e) => push(String(e), "err"));
                  }}
                  style={{ backgroundImage: `url("${toLocalUrl(it.path)}")` }}
                />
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
                        if (list.selected_id) {
                          const sel = list.items.find((x) => x.id === list.selected_id);
                          if (sel) bg.patch({ kind: "image", imagePath: sel.path, version });
                        } else {
                          bg.patch({ kind: "preset", preset: BG_PRESETS[0].id, imagePath: null, version });
                        }
                      }
                      push("已删除背景图");
                    }).catch((e) => push(String(e), "err"));
                  }}>
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </SettingSection>

        {/* 剪贴板 */}
        <SettingSection id="st-clipboard" active={activeSection === "st-clipboard"} title="剪贴板" desc="敏感内容保护、Win+V 接管与开机自启等行为开关。">
          <GroupTitle>{"行为"}</GroupTitle>
          <Toggle
            label={t("sensitive")}
            sub={t("sensitiveSub")}
            value={settings.mask_sensitive}
            onChange={(v) => void patch({ mask_sensitive: v }, { mask_sensitive: v })}
          />
          <Toggle
            label={t("autohide")}
            sub={t("autohideSub")}
            value={settings.autohide}
            onChange={(v) => void patch({ autohide: v }, { autohide: v })}
          />
          <Toggle
            label={t("winvTakeover")}
            sub={t("winvTakeoverSub")}
            value={settings.winv_takeover}
            onChange={(v) => void patch({ winv_takeover: v }, { winv_takeover: v })}
          />
          <Toggle
            label={t("autostart")}
            sub={t("autostartSub")}
            value={settings.autostart}
            onChange={(v) => void toggleAutostart(v)}
          />
        </SettingSection>

        {/* 资料区 */}
        <SettingSection
          id="st-stash"
          active={activeSection === "st-stash"}
          title="资料区"
          desc="资料夹（收藏的资料、图片与文件）的相关设置。"
        >
          <GroupTitle>{"内容保护"}</GroupTitle>
          <Toggle
            label="默认打码"
            sub="资料夹里的邮箱、手机号、卡号等默认以 * 显示；筛选栏源切换右侧的眼睛按钮可随时单独切换"
            value={settings.stash_mask_sensitive}
            onChange={(v) =>
              void patch({ stash_mask_sensitive: v }, { stash_mask_sensitive: v })
            }
          />
          <GroupTitle>{"智能整理"}</GroupTitle>
          <SettingRow
            label="使用的模型"
            sub="MiniCPM5-2B（Q4_K_M，本地）· 完全离线，按需加载"
          >
            <span className="st-model-tag">本地模型</span>
          </SettingRow>
          <div className="st-func-notes">
            <p>
              把一大段粘进来的内容（微信联系人、地址、清单、会议纪要……）自动拆成字段、条目或要点，
              按版式排好再存进资料区，之后可按分组、类型、日期检索。
            </p>
            <p className="st-func-hint">模型状态、来源与升级方式，见「设置 → 模型」。</p>
          </div>
        </SettingSection>

        {/* OCR */}
        <SettingSection
          id="st-ocr"
          active={activeSection === "st-ocr"}
          title="OCR识别"
          desc="从图片里读出内容：不只是文字，表格、公式、手写、版面结构都能保留。"
        >
          <GroupTitle>{"引擎"}</GroupTitle>
          <SettingRow
            label="使用的模型"
            sub="Xiaomi-OCR-0（Q4_K_M，本地）· 完全离线，按需加载"
          >
            <span className="st-model-tag">本地模型</span>
          </SettingRow>
          <div className="st-func-notes">
            <p>
              截图、贴图、剪贴板图片、资料夹图片都能识别：普通段落按行还原，表格还原为 Markdown 表格，
              公式与手写尽量保留原样，识别结果可直接进编辑器排版、翻译或复制。
            </p>
            <p className="st-func-hint">模型状态、来源与升级方式，见「设置 → 模型」。</p>
          </div>
        </SettingSection>

        {/* 翻译 */}
        <SettingSection
          id="st-translate"
          active={activeSection === "st-translate"}
          title="翻译"
          desc="用本机小模型做中英互译：截图、剪贴板、资料卡片、图片、OCR 结果都能译，译文只在编辑器里看，不改原文。"
        >
          <GroupTitle>{"模型"}</GroupTitle>
          <SettingRow
            label="使用的模型"
            sub="MiniCPM5-2B（Q4_K_M，本地）· 与智能整理共用，完全离线，按需加载"
          >
            <span className="st-model-tag">本地模型</span>
          </SettingRow>
          <GroupTitle>{"术语表"}</GroupTitle>
          <div className="st-glossary">
            <div className="st-glossary-body">
              <div className="st-glossary-head">
                <span className="st-glossary-name">术语表.txt</span>
                <span className="st-glossary-badge">
                  {glossary ? `${glossary.lines} 条` : "读取中"}
                </span>
              </div>
              <div className="st-glossary-path" title={glossary?.path ?? ""}>
                {glossary?.path ?? "正在定位文件…"}
              </div>
              <p className="st-glossary-tip">
                一行一条，写成 <code>原文=译法</code>，<code>#</code> 开头为注释。登记的词在翻译时会强制使用你给的写法，
                不会一段叫 Library、一段叫 Resources。改完保存，点「重新加载」即刻生效，不用重启。
              </p>
              <div className="st-glossary-meta">
                {glossary?.mtime
                  ? `最后修改：${new Date(glossary.mtime * 1000).toLocaleString()}`
                  : "文件尚未创建，点「恢复默认」会生成一份带注释的模板"}
                <span className="st-glossary-dot">·</span>
                内置 14 条已写入文件，可直接增删改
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

          <GroupTitle>{"能力与边界"}</GroupTitle>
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
              <li>术语靠「术语表」统一，没登记的专有名词仍可能前后叫法不同。</li>
              <li>除中英外的其他语种属实验性能力，可能出现乱译、漏译或原样返回。</li>
              <li>结果仅供参考，代码、命令、专有名词请核对原文。</li>
            </ul>
            <p className="st-trans-privacy">
              所有翻译都在本机完成：不联网、不上传内容、不留存译文到云端。模型状态见「设置 → 模型」。
            </p>
          </div>
        </SettingSection>

        {/* 模型 */}
        <SettingSection
          id="st-model"
          active={activeSection === "st-model"}
          title="模型"
          desc="InfoCard 用到的全部 AI 模型都在本机运行，不联网、不上传内容。这里看它们是什么、从哪来、怎么升级、现在是什么状态。"
        >
          <GroupTitle>{"运行后端"}</GroupTitle>
          <div className="st-model-card">
            <div className="st-model-body">
              <div className="st-model-name">
                {engine ? (engine.backend === "vulkan" ? engine.device : "CPU 推理") : "检测中…"}
                <span className="st-model-scope">
                  {engine?.backend === "vulkan" ? "显卡加速 · Vulkan" : "CPU"}
                </span>
              </div>
              <div className="st-model-meta">为什么这样用：{engine?.reason ?? "正在检测本机硬件…"}</div>
              <div className="st-model-meta">
                检测到的设备：
                {engine?.devices?.length
                  ? engine.devices.map((d) => `${d.name}（${d.discrete ? "独显" : "集显"}）`).join("、")
                  : "没有 Vulkan 设备"}
              </div>
              <div className="st-model-meta">
                显卡只决定快慢，不影响功能：没有独显、驱动太旧或显存被占满时自动改用 CPU，识别与翻译照常可用。
              </div>
            </div>
            <div className={`st-model-status is-${engine?.backend === "vulkan" ? "running" : "idle"}`}>
              <span className="st-model-dot" />
              <span className="st-model-status-text">
                {engine?.backend === "vulkan" ? "已启用显卡加速" : "使用 CPU 推理"}
              </span>
              <div className="st-model-actions">
                <button onClick={() => void redetectEngine()} disabled={modelBusy}>重新检测</button>
                <button className="ghost" onClick={() => void toggleForceCpu(!engine?.force_cpu)} disabled={modelBusy}>
                  {engine?.force_cpu ? "恢复自动" : "只用 CPU"}
                </button>
              </div>
            </div>
          </div>

          <GroupTitle>{"按需加载"}</GroupTitle>
          <div className="st-func-notes">
            <p>
              模型不在应用启动时载入，第一次用到对应功能才读进内存，闲置后自动释放。
              所以「已就位 · 未加载」是正常状态，不代表坏了；第一次使用会多等一会儿。
            </p>
          </div>

          <GroupTitle>{"OCR 模型"}</GroupTitle>
          <div className="st-model-card">
            <div className="st-model-body">
              <div className="st-model-name">
                {ocrInfo?.builtin === false ? ocrInfo.model : "Xiaomi-OCR-0"}
                <span className="st-model-quant">Q4_K_M</span>
                <span className="st-model-scope">{ocrInfo?.builtin === false ? "自定义 · 本地" : "内置 · 本地"}</span>
              </div>
              <div className="st-model-meta">
                用于：OCR识别（截图 / 贴图 / 图片文字与表格识别）
                {ocrInfo?.model_mb ? ` · 约 ${Math.round(ocrInfo.model_mb / 100) / 10} GB` : ""}
              </div>
              <div className="st-model-meta">
                来源：Xiaomi-OCR-0（小米开源，llama.cpp mtmd 兼容 GGUF + mmproj）
              </div>
              <div className="st-model-links">
                <button onClick={() => void api.openUrl("https://github.com/xiaomi-research/Xiaomi-OCR-0")}>GitHub</button>
                <button onClick={() => void api.openUrl("https://www.modelscope.cn/models/SeerRay-Lab/Xiaomi-OCR-0")}>魔搭</button>
                <button onClick={() => void api.openUrl("https://huggingface.co/SeerRay-Lab/Xiaomi-OCR-0")}>HF</button>
              </div>
              <div className="st-model-meta">
                升级方式：安装新版 InfoCard 覆盖安装即可（内置模型随包更新，设置与数据保留）。
                要换自己的模型，点右侧「更换模型」，需同时选主模型与视觉投影（mmproj）两个 .gguf。
              </div>
            </div>
            <div className={`st-model-status is-${ocrState.level}`}>
              <span className="st-model-dot" />
              <span className="st-model-status-text">{ocrState.text}</span>
              <div className="st-model-actions">
                <button onClick={() => void refreshModelStatus()} disabled={modelBusy}>检测</button>
                <button onClick={() => void unloadOcr()} disabled={modelBusy || !ocrInfo?.running}>卸载</button>
                <button onClick={() => void pickOcrModel()} disabled={modelBusy}>更换模型</button>
                {ocrInfo?.builtin === false && (
                  <button className="ghost" onClick={() => void restoreOcrModel()} disabled={modelBusy}>恢复内置</button>
                )}
              </div>
            </div>
          </div>

          <GroupTitle>{"文本模型（翻译 / 智能整理）"}</GroupTitle>
          <div className="st-model-card">
            <div className="st-model-body">
              <div className="st-model-name">
                {aiStatus?.model ? aiStatus.model.replace(/\.gguf$/i, "") : "MiniCPM5-2B"}
                <span className="st-model-quant">Q4_K_M</span>
                <span className="st-model-scope">{aiStatus?.builtin === false ? "自定义 · 本地" : "内置 · 本地"}</span>
              </div>
              <div className="st-model-meta">
                用于：翻译（中英互译）、智能整理（资料区结构化）
                {aiStatus?.model_mb ? ` · 约 ${Math.round(aiStatus.model_mb / 100) / 10} GB` : ""}
              </div>
              <div className="st-model-meta">
                来源：MiniCPM5-2B（面壁智能开源，GGUF 量化版）
              </div>
              <div className="st-model-links">
                <button onClick={() => void api.openUrl("https://huggingface.co/openbmb")}>HF</button>
                <button onClick={() => void api.openUrl("https://www.modelscope.cn/organization/OpenBMB")}>魔搭</button>
              </div>
              <div className="st-model-versions">
                {models.map((m) => (
                  <div key={m.id} className={`st-model-ver${m.active ? " is-active" : ""}`}>
                    <div className="st-model-ver-main">
                      <div className="st-model-ver-title">
                        <span className="st-model-ver-name">{m.name}</span>
                        <span className="st-model-quant">{m.quant}</span>
                        <span className="st-model-ver-params">{m.params}</span>
                        {m.active && <span className="st-model-ver-tag">使用中</span>}
                      </div>
                      <div className="st-model-ver-note">{m.note}</div>
                      <div className="st-model-ver-meta">
                        {m.size_mb ? `约 ${Math.round(m.size_mb / 100) / 10} GB · ` : ""}
                        {m.source}
                      </div>
                    </div>
                    <div className="st-model-ver-actions">
                      {dl?.id === m.id ? (
                        <button className="ghost" onClick={() => void api.modelDownloadCancel()}>
                          取消 {dl.percent}%
                        </button>
                      ) : m.active ? (
                        <span className="st-model-ver-badge">已启用</span>
                      ) : m.downloaded ? (
                        <button onClick={() => void useModel(m.id)} disabled={modelBusy}>使用</button>
                      ) : (
                        <button onClick={() => void downloadModel(m.id)} disabled={modelBusy || !!dl}>
                          下载
                        </button>
                      )}
                      {!m.bundled && m.downloaded && !m.active && (
                        <button className="ghost" onClick={() => void removeModel(m.id)} disabled={modelBusy}>
                          删除
                        </button>
                      )}
                    </div>
                    {dl?.id === m.id && (
                      <div className="st-dl-wrap">
                        <div className="st-dl-track">
                          <div className="st-dl-fill" style={{ width: `${Math.max(2, dl.percent)}%` }} />
                        </div>
                        <span className="st-dl-label">
                          {dl.phase === "verify" ? "校验文件…" : `${dl.percent}% · ${dl.message}`}
                        </span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
              <div className="st-model-meta">
                升级方式：点上面的「下载」——走魔搭（ModelScope）国内镜像，支持断点续传，
                下完点「使用」立即生效，不用重装、不用重启；想回内置模型点「删除」再切回 MiniCPM5-2B 即可。
              </div>
              <div className="st-model-import">
                <div className="st-model-import-head">
                  <b>用别的模型</b>
                  <span>
                    任何 llama.cpp 兼容的 .gguf 都能导入，但必须是指令（Instruct / Chat）模型。
                    导入时会读一次文件结构，再实跑三句中英试译，通过才设为当前模型。
                  </span>
                </div>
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
            </div>
            <div className={`st-model-status is-${textState.level}`}>
              <span className="st-model-dot" />
              <span className="st-model-status-text">{textState.text}</span>
              <div className="st-model-actions">
                <button onClick={() => void refreshModelStatus()} disabled={modelBusy}>检测</button>
                <button onClick={() => void unloadTextAi()} disabled={modelBusy || !aiStatus?.running}>卸载</button>
                <button onClick={() => void pickAiModel()} disabled={modelBusy}>更换模型</button>
                {aiStatus?.installed && !aiStatus.builtin && (
                  <button className="ghost" onClick={() => void clearAiModel()} disabled={modelBusy}>恢复内置</button>
                )}
              </div>
            </div>
          </div>

          <GroupTitle>{"升级与替换之后"}</GroupTitle>
          <div className="st-func-notes">
            <p>
              内置模型：随安装包发布，覆盖安装即完成升级，旧设置、历史与资料都保留。
              自定义模型：文件放在任意目录，路径记在本机设置里；换模型后识别 / 翻译的质量与速度由新模型决定，
              InfoCard 不做保证，配错或起不来会自动回退内置并在这里提示。
            </p>
            <p className="st-func-hint">仅支持 llama.cpp 兼容的 .gguf；OCR 还必须有配套的 mmproj 视觉投影文件。</p>
          </div>
        </SettingSection>

        {/* 水印资源 */}
        <SettingSection id="st-watermark" active={activeSection === "st-watermark"} title="水印资源" desc="管理文字与图片水印，设置默认资源与排布方式。">
          <GroupTitle>{"默认"}</GroupTitle>
          <SettingRow label="默认水印资源">
            <SelectField
              className="st-input"
              value={settings.default_watermark_id || ""}
              onChange={(v) => {
                void patch({ default_watermark_id: v }, { default_watermark_id: v });
              }}
              ariaLabel="默认水印资源"
              options={[
                { value: "", label: "InfoCard（内置）" },
                ...wmAssets.map((a) => ({ value: a.id, label: a.name })),
              ]}
            />
          </SettingRow>
          <SettingRow label="水印默认模式">
            <SelectField
              className="st-input"
              value={settings.default_watermark_mode === "single" ? "single" : "tile"}
              onChange={(value) => {
                const v = value === "single" ? "single" : "tile";
                void patch({ default_watermark_mode: v }, { default_watermark_mode: v });
              }}
              ariaLabel="水印默认模式"
              options={[
                { value: "tile", label: "平铺（文档式排列）" },
                { value: "single", label: "单独一个" },
              ]}
            />
          </SettingRow>
          <GroupTitle>{"资源列表"}</GroupTitle>
          <div className="st-wm-tools">
            <input
              className="st-input"
              placeholder={"名称（可留空）"}
              value={wmName}
              onChange={(e) => setWmName(e.target.value)}
            />
            <input
              className="st-input"
              placeholder={"水印文字"}
              value={wmText}
              onChange={(e) => setWmText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && wmText.trim()) void addTextWm();
              }}
            />
            <button
              className="st-wm-add"
              disabled={!wmText.trim()}
              onClick={() => void addTextWm()}
            >
              <Plus size={13} />
              {"添加文字"}
            </button>
            <label className="st-wm-add">
              <ImagePlus size={13} />
              {"上传图片"}
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.currentTarget.value = "";
                  if (f) void addImageWm(f);
                }}
              />
            </label>
          </div>
          {wmAssets.length === 0 ? (
            <div className="st-wm-empty">
              {"暂无资源，添加后可在截图/贴图水印工具中选择"}
            </div>
          ) : (
            <div className="st-wm-grid">
              {wmAssets.map((a) => (
                <div
                  className={`st-wm-card${settings.default_watermark_id === a.id ? " is-default" : ""}`}
                  key={a.id}
                >
                  <div className="st-wm-thumb">
                    {a.kind === "image" && a.data_url ? (
                      <img src={a.data_url} alt="" />
                    ) : (
                      <span className="st-wm-thumb-text">{a.text?.slice(0, 2) || "文"}</span>
                    )}
                  </div>
                  <div className="st-wm-meta">
                    {wmRenaming === a.id ? (
                      <input
                        className="st-input st-wm-rename"
                        autoFocus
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
                        title="双击重命名"
                        onDoubleClick={() => { setWmRenaming(a.id); setWmRenameDraft(a.name); }}
                      >
                        {a.name}
                      </div>
                    )}
                    <div className="st-wm-kind">
                      {a.kind === "image" ? "图片" : "文字"}
                      {a.kind === "text" && a.text ? ` · ${a.text.slice(0, 18)}` : ""}
                      {settings.default_watermark_id === a.id ? (
                        <span className="st-wm-badge">{"默认"}</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="st-wm-actions">
                    <button
                      className="icon-btn"
                      title="重命名"
                      onClick={() => { setWmRenaming(a.id); setWmRenameDraft(a.name); }}
                    >
                      <Pencil size={14} />
                    </button>
                    <button
                      className="icon-btn"
                      title={t("delete")}
                      onClick={() => void delWm(a.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </SettingSection>


        {/* 快捷键 */}
        <SettingSection id="st-shortcuts" active={activeSection === "st-shortcuts"} title="快捷键" desc="截图、唤出剪贴板、打开资料夹与信息卡片的全局按键。每行左侧开关关闭后该组合不再被拦截。">
          <GroupTitle>{"全局快捷键"}</GroupTitle>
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
          <p className="st-shortcut-hint">
            {"一个键双向切换：第一次按把桌面上的全部贴图收起来（位置、缩放、标注都保留），再按一次原样放回。关闭开关后 Ctrl+O 交还前台程序。"}
          </p>
          {/* Alt+1 ~ Alt+0：总开关 + 10 个可改键的键位，行样式与上方快捷键一致 */}
          <SettingRow
            label="Alt+1 ~ Alt+0 快速粘贴"
            sub="直接把剪贴板历史第 1–10 条粘贴到当前窗口（Alt+0 是第 10 条）。顺序按当前列表算（含搜索与筛选），用掉某条不会改变历史顺序、也不会新增记录；停留在资料夹时同样作用于剪贴板历史。"
            className="st-row-altpaste"
          >
            <div className="st-kbd-line">
              <button
                type="button"
                className={`switch${hkOn.altpaste ? " on" : ""} st-kbd-switch`}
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
              <button
                type="button"
                className="st-shortcut-reset"
                onClick={resetAltKeys}
                disabled={!hkOn.altpaste}
              >
                {"恢复默认"}
              </button>
            </div>
          </SettingRow>
          <div
            className={`st-altpaste${hkOn.altpaste ? "" : " is-off"}`}
            aria-label="快速粘贴键位"
          >
            {altKeys.map((k, i) => (
              <button
                type="button"
                key={i}
                className={`st-altpaste-item${recording === `alt${i}` ? " recording" : ""}${k ? "" : " off"}`}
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
                <span className="st-altpaste-desc">第 {i + 1} 条</span>
              </button>
            ))}
          </div>
          <p className="st-shortcut-hint">
            {"默认关闭。开启后在整个系统生效，会抢占其他软件（如 Photoshop、部分 IDE）的 Alt+数字；检测到全屏应用（游戏、全屏视频）运行时自动暂停，按键交还前台程序。窗口开着时按下快捷键，会先把焦点还给进入 InfoCard 之前的窗口再粘贴。"}
          </p>
          {!hkOn.shot && !settings.winv_takeover && !hkOn.stash && !hkOn.card && !hkOn.cardwide && !hkOn.altpaste ? (
            <p className="st-shortcut-hint">全部快捷键已关闭，只能从主界面按钮或托盘菜单进入各功能。</p>
          ) : null}
          <GroupTitle>{"贴图"}</GroupTitle>
          <Toggle
            label="贴图吸附窗口边缘"
            sub="拖动贴图时，靠近屏幕边缘、其他窗口或别的贴图 12px 内自动吸齐；按住 Alt 可临时关闭吸附"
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
        </SettingSection>

        {/* 数据目录 */}
        <SettingSection id="st-data" active={activeSection === "st-data"} title="数据目录" desc="数据库、图片、索引与日志的存放位置。">
          <GroupTitle>{"存储位置"}</GroupTitle>
          <SettingRow
            label="当前数据目录"
            sub="数据库、图片、索引、日志、WebView 配置都保存在这里；不使用 %APPDATA%"
            stack
          >
            <div className="st-data-root" title={dataRoot}>{dataRoot || "读取中…"}</div>
          </SettingRow>
          <ActionRow label="目录操作">
            <button className="btn btn-secondary" onClick={() => void chooseDataRoot()}>
              自定义目录…
            </button>
            <button className="btn btn-secondary" onClick={() => void resetDataRoot()}>
              恢复安装根 data
            </button>
          </ActionRow>
        </SettingSection>


        {/* 维护 */}
        <SettingSection id="st-maintenance" active={activeSection === "st-maintenance"} title="维护" desc="备份、索引重建、图标修复与数据清理。">
          <GroupTitle>{"备份"}</GroupTitle>
          <ActionRow
            label="数据备份"
            sub="导出为单个 JSON（可勾选记录 / 卡片 / 水印 / 背景 / 资料夹）；导入为合并模式，只增不删"
          >
            <button className="btn btn-secondary" disabled={busy} onClick={() => {
              setBackupPanelOpen((v) => {
                if (!v) {
                  setBackupStatsLoading(true);
                  void api.getBackupStats().then(setBackupStats).catch(() => setBackupStats(null))
                    .finally(() => setBackupStatsLoading(false));
                }
                return !v;
              });
            }}>
              <Download size={13} />
              {"导出备份"}
            </button>
            <label className="btn btn-secondary st-wm-upload">
              <Upload size={13} />
              {"导入备份"}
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
          </ActionRow>
          {backupPanelOpen && (
            <div className="st-backup-panel">
              <div className="st-backup-panel-title">选择要导出的内容（默认全选）</div>
              {backupStatsLoading && <div className="st-backup-stats-loading">统计中…</div>}
              {([
                ["entries", "剪贴板记录（含富文本插图）", "entries"],
                ["cards", "信息卡片", "cards"],
                ["watermarks", "水印（文字与图片，含元数据）", "watermarks"],
                ["background", "背景图（自定义图库，可多张）", "background"],
                ["stash", "资料夹（条目 + 顺序/星标/排版）", "stash"],
              ] as const).map(([key, label, statKey]) => {
                const stat = backupStats?.[statKey];
                return (
                  <div key={key} className="st-backup-option-wrap">
                    <label className="st-backup-option">
                      <input
                        type="checkbox"
                        checked={backupOptions[key]}
                        onChange={(e) => setBackupOptions((o) => ({ ...o, [key]: e.target.checked }))}
                      />
                      <span className="st-backup-option-label">{label}</span>
                      {stat && (
                        <span className="st-backup-option-stat">
                          {stat.count} {key === "entries" ? "条" : key === "background" ? "张" : "个"} · {formatBytesApprox(stat.bytes)}
                        </span>
                      )}
                    </label>
                    {stat && stat.parts.length > 1 && stat.count > 0 && (
                      <div className="st-backup-option-parts">
                        {stat.parts.map((p) => (
                          <span key={p.key}>{p.label} {p.count} · {formatBytes(p.bytes).text}</span>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
              {backupStats && (
                <div className="st-backup-total">
                  已选 {Object.values(backupOptions).filter(Boolean).length} 项，预计约{" "}
                  {formatBytes(
                    (backupOptions.entries ? backupStats.entries.bytes : 0)
                    + (backupOptions.cards ? backupStats.cards.bytes : 0)
                    + (backupOptions.watermarks ? backupStats.watermarks.bytes : 0)
                    + (backupOptions.background ? backupStats.background.bytes : 0)
                    + (backupOptions.stash ? backupStats.stash.bytes : 0)
                  ).text}
                </div>
              )}
              {backupStats && (
                (backupOptions.entries ? backupStats.entries.bytes : 0)
                + (backupOptions.cards ? backupStats.cards.bytes : 0)
                + (backupOptions.watermarks ? backupStats.watermarks.bytes : 0)
                + (backupOptions.background ? backupStats.background.bytes : 0)
                + (backupOptions.stash ? backupStats.stash.bytes : 0) > 64 * 1024 * 1024
              ) && <div className="st-backup-bigwarn">备份较大，导出可能需要一点时间。</div>}
              {backupProgress && (
                <div className="st-backup-progress">
                  <div className="st-backup-progress-bar">
                    <div className="st-backup-progress-fill" style={{ width: `${backupProgress.percent}%` }} />
                  </div>
                  <div className="st-backup-progress-label">
                    {backupProgress.message ?? (backupProgress.phase === "start" ? "准备中…" : `导出中 ${backupProgress.percent}%`)}
                  </div>
                </div>
              )}
              <div className="st-backup-actions">
                <button className="btn btn-primary" disabled={busy} onClick={() => void doExportBackup()}>
                  开始导出
                </button>
                {busy && (
                  <button className="btn btn-secondary" onClick={() => void api.cancelBackup()}>
                    取消导出
                  </button>
                )}
              </div>
            </div>
          )}
          <div className="st-backup-note">
            <div><strong>备份内容</strong>（导出时可勾选）：剪贴板记录（含富文本插图）、信息卡片、水印（文字与图片）、背景图、资料夹（含顺序/星标/排版状态）。</div>
            <div><strong>不包含</strong>：偏好设置与快捷键。</div>
            <div><strong>注意</strong>：敏感内容（令牌、密码等）只在本应用内打码显示，数据库与备份文件<strong>都是明文</strong>，资料夹里可能存密码、证件照，请勿上传公共网盘或转发他人。</div>
            <div><strong>导入为合并模式</strong>：只增不删；同名信息卡片以备份版本覆盖，背景图追加到图库并设为当前，不删除已有背景。</div>
            {lastExportAt ? (
              <div className="st-backup-last">上次导出：{new Date(lastExportAt).toLocaleString("zh-CN")}</div>
            ) : (
              <div className="st-backup-last st-backup-warn">尚未导出过备份，建议尽快导出一份。</div>
            )}
          </div>
          <GroupTitle>{"索引与图标"}</GroupTitle>
          <ActionRow
            label="索引与分类"
            sub="内容大改或类型判定有更新时执行；耗时随记录量增长"
          >
            <button className="btn btn-secondary" disabled={busy} onClick={() => void rebuild()}>
              <RefreshCw size={13} />
              {t("rebuild")}
            </button>
            <button className="btn btn-secondary" disabled={busy} onClick={() => void reclassify()}>
              <ListRestart size={13} />
              {"重新分类历史条目"}
            </button>
          </ActionRow>
          <ActionRow
            label="桌面/任务栏图标"
            sub="切换主题色后同步快捷方式图标；图标缓存没刷新时可手动修复"
          >
            <button
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => {
                void api
                  .setAppIcon(palette, true)
                  .then(() => push("桌面/任务栏图标已刷新", "ok"))
                  .catch((e) => push(String(e), "err"));
              }}
            >
              <RefreshCw size={13} />
              {"修复桌面/任务栏图标"}
            </button>
          </ActionRow>
          <GroupTitle>{"危险操作"}</GroupTitle>
          <ActionRow
            label="OCR 缓存"
            sub={
              ocrStats
                ? `本地识别结果缓存：${ocrStats.entries} 条 · ${formatBytes(ocrStats.sourceBytes).text}。缓存用来让同一张图二次识别秒出结果，删掉不影响功能，只是下次要重新识别。`
                : "统计本地识别结果缓存占用的空间（读取中…）"
            }
          >
            <button
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => {
                void api.ocrCacheClear()
                  .then(() => {
                    push("OCR 缓存已清空", "ok");
                    // 清完立刻重算一次，统计行不给用户留旧数字
                    return refreshOcrStats();
                  })
                  .catch((e) => push(String(e), "err"));
              }}
            >
              <Trash2 size={13} />
              {"清理 OCR 缓存"}
            </button>
          </ActionRow>
          <DangerRow
            label="清空数据"
            sub="删除全部剪贴板记录并清空 OCR 缓存（不可恢复）"
            disabled={busy}
            onConfirm={() => setConfirmClear(true)}
            icon={<Eraser size={13} />}
          />
          <GroupTitle>{"操作日志"}</GroupTitle>
          <ActionRow
            label="运行记录"
            sub="记录剪贴板入库、删除、清空、备份与各类设置操作；仅保存类型、来源与短摘要，敏感内容打码"
          >
            <button className="btn btn-secondary" disabled={logsLoading} onClick={() => void loadLogs()}>
              <RefreshCw size={13} />
              {"刷新日志"}
            </button>
            <button className="btn btn-danger" disabled={logsLoading} onClick={() => setConfirmClearLogs(true)}>
              <Trash2 size={13} />
              {"清空日志"}
            </button>
          </ActionRow>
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
                  <span className={`st-log-level ${l.level}`}>{l.level === "error" ? "错误" : "信息"}</span>
                  <span className="st-log-action">{l.action}</span>
                  <span className="st-log-detail">{l.detail}</span>
                </div>
              ))
            )}
          </div>
        </SettingSection>

        {/* 关于 */}
        <SettingSection id="st-about" active={activeSection === "st-about"} title="关于" desc="版本、作者与项目信息。">
          <GroupTitle>{"信息"}</GroupTitle>
          <SettingRow label="使用说明" sub="按当前版本功能编写，浏览器打开，可离线查看或转发">
            <button
              className="btn btn-secondary"
              onClick={() => {
                void api.openManual().catch((e) => push(String(e), "err"));
              }}
            >
              <FileText size={13} />
              {"打开使用说明"}
            </button>
          </SettingRow>
          <SettingRow label="官网" sub="在线介绍页，含下载地址与版本说明">
            <button
              className="btn btn-secondary"
              style={{ whiteSpace: "nowrap" }}
              onClick={() => {
                void api
                  .openUrl("https://cywl01.github.io/infocard.html")
                  .catch((e) => push(String(e), "err"));
              }}
            >
              <ExternalLink size={13} />
              {"cywl01.github.io/infocard"}
            </button>
          </SettingRow>
          <SettingRow label="作者" sub="CYWL01 · InfoCard 的设计与开发">
            <button
              className="btn btn-secondary"
              onClick={() => {
                void api.openUrl("https://github.com/CYWL01").catch((e) => push(String(e), "err"));
              }}
            >
              <Github size={13} />
              {"CYWL01 · GitHub"}
            </button>
          </SettingRow>
          <SettingRow label="GitHub 仓库" sub="查看源码、更新日志与问题反馈">
            <button
              className="btn btn-secondary"
              onClick={() => {
                void api.openUrl("https://github.com/CYWL01/InfoCard").catch((e) => push(String(e), "err"));
              }}
            >
              <Github size={13} />
              {"GitHub 仓库"}
            </button>
          </SettingRow>
          <SettingRow label="版本" sub="InfoCard · 本地优先的剪贴板与信息卡片工具">
            <span className="st-about-version">v2.1.0</span>
          </SettingRow>
        </SettingSection>
            </div>
          </div>
        </main>
      </div>

      <Modal
        open={customOpen}
        title={"自定义配色"}
        onClose={() => { custom.patch(customBefore); setCustomOpen(false); }}
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => { custom.patch(customBefore); setCustomOpen(false); }}>
              {t("cancel")}
            </button>
            <button className="btn btn-secondary" onClick={() => { custom.reset(); setCustomDraft({ ...CUSTOM_DEFAULTS }); }}>
              {"恢复液态光学"}
            </button>
            <button className="btn btn-primary" onClick={() => setCustomOpen(false)}>
              {"保存"}
            </button>
          </>
        }
      >
        <div className="st-custom-colors">
          {[
            ["background", "背景色", "窗口底色、渐变、光斑"],
            ["glass", "玻璃底色", "标题栏、卡片、详情、弹窗玻璃"],
            ["primary", "主强调色", "主按钮、选中态、焦点边框"],
            ["secondary", "次强调色", "外发光、次标签、Toast 图标"],
            ["text", "文字色", "标题、正文、字段值"],
          ].map(([key, label, desc]) => (
            <label className="st-custom-color-row" key={key}>
              <span className="st-color-preview" style={{ background: (customDraft as any)[key] }} />
              <span className="st-row-main">
                <span className="st-row-label">{label}</span>
                <span className="st-row-sub">{desc}</span>
              </span>
              <input
                type="color"
                value={(customDraft as any)[key]}
                onChange={(e) => patchCustom({ [key]: e.target.value } as Partial<CustomPalette>)}
              />
              <input
                className="st-color-hex"
                value={(customDraft as any)[key]}
                onChange={(e) => {
                  const v = e.target.value;
                  if (/^#[0-9a-fA-F]{6}$/.test(v)) patchCustom({ [key]: v } as Partial<CustomPalette>);
                  else setCustomDraft({ ...customDraft, [key]: v } as CustomPalette);
                }}
              />
            </label>
          ))}
        </div>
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
              {t("confirm")}
            </button>
          </>
        }
      >
        <p style={{ fontSize: 13, color: "var(--text-2)" }}>{t("clearConfirm")}</p>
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
              {t("confirm")}
            </button>
          </>
        }
      >
        <p style={{ fontSize: 13, color: "var(--text-2)" }}>
          将删除全部运行日志，此操作不可恢复。是否继续？
        </p>
      </Modal>

      <Toasts />
    </div>
  );
}


