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
import { api, getDataRoot, saveBackgroundImage, setDataRoot, toLocalUrl } from "../../lib/api";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { blobToBase64 } from "../../lib/ocr-export";
import { refreshSettings, useClipboardStore } from "../../store/clipboard";
import { useI18nStore } from "../../store/i18n";
import { PALETTES, useThemeStore, type LogoColor, type Palette, type Theme } from "../../store/theme";
import { useGlassStore, type GlassSkin } from "../../store/glass";
import { useSurfaceStore, type Surface } from "../../store/surface";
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
type RecTarget = "shot" | "show" | "stash" | "card" | "cardwide" | `alt${number}`;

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
  const [vlmReady, setVlmReady] = useState(false);
  // 智能整理组件：{installed, running, model, model_mb}
  const [aiStatus, setAiStatus] = useState<{ installed: boolean; running: boolean; model: string; model_mb: number; builtin: boolean } | null>(null);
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
  const [hkOn, setHkOn] = useState({ shot: true, stash: true, card: true, cardwide: true, altpaste: false });
  /** Alt+数字快速粘贴的 10 个键位（第 1~10 条） */
  const [altKeys, setAltKeys] = useState<string[]>(DEFAULT_ALT_KEYS);
  const pendingShortcutRef = useRef<{ shot: string; show: string } | null>(null);
  const recordingRef = useRef<RecTarget | null>(null);

  // 界面只保留中文
  const L = useCallback((zh: string, _en?: string) => zh, []);

  /** 五个全局热键互斥：返回被哪个功能占用 */
  const conflictOf = useCallback(
    (combo: string, except: "shot" | "show" | "stash" | "card" | "cardwide"): string | null => {
      const all: [typeof except, string, string][] = [
        ["shot", shotKey, "区域截图"],
        ["show", showKey, "唤出剪贴板"],
        ["stash", stashKey, "打开资料夹"],
        ["card", cardKey, "打开信息卡片（窄版）"],
        ["cardwide", cardWideKey, "打开信息卡片（宽版）"],
      ];
      for (const [id, key, label] of all) {
        if (id !== except && key === combo) return label;
      }
      return null;
    },
    [shotKey, showKey, stashKey, cardKey, cardWideKey]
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
      ];
      for (const [label, key] of globals) {
        if (key === combo) return label;
      }
      for (let i = 0; i < altKeys.length; i++) {
        if (i !== index && altKeys[i] === combo) return `快速粘贴 第 ${i + 1} 条`;
      }
      return null;
    },
    [shotKey, showKey, stashKey, cardKey, cardWideKey, altKeys]
  );

  /** 写入快速粘贴的某个键位；combo 为空表示停用该位 */
  const saveAltKey = useCallback(
    (index: number, combo: string) => {
      const taken = altConflictOf(combo, index);
      if (taken) {
        push(`该组合已被「${taken}」占用`, "err");
        return;
      }
      const prev = altKeys;
      const next = [...altKeys];
      next[index] = combo;
      setAltKeys(next);
      push(combo ? `第 ${index + 1} 条已改为 ${combo}` : `第 ${index + 1} 条已停用`);
      void api.setAltPasteKeys(next, hkOn.altpaste).catch((e) => {
        setAltKeys(prev);
        push(String(e), "err");
      });
    },
    [altKeys, altConflictOf, push, hkOn.altpaste]
  );

  const resetAltKeys = useCallback(() => {
    const prev = altKeys;
    setAltKeys(DEFAULT_ALT_KEYS);
    push("快速粘贴按键已恢复默认");
    void api.setAltPasteKeys(DEFAULT_ALT_KEYS, hkOn.altpaste).catch((e) => {
      setAltKeys(prev);
      push(String(e), "err");
    });
  }, [altKeys, push, hkOn.altpaste]);

  useEffect(() => {
    void api.getLastExportAt().then(setLastExportAt).catch(() => {});
    void loadGallery();
  }, [loadGallery]);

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

  useEffect(() => {
    void api.getShortcuts().then(([a, b]) => { setShotKey(a); setShowKey(b); }).catch(() => {});
    void api.getStashHotkey().then(([k]) => { if (k) setStashKey(k); }).catch(() => {});
    void api.getCardHotkey(0).then(([k]) => { if (k) setCardKey(k); }).catch(() => {});
    void api.getCardHotkey(1).then(([k]) => { if (k) setCardWideKey(k); }).catch(() => {});
    void api
      .getHotkeyStates()
      .then((s) =>
        setHkOn({ shot: s.shot, stash: s.stash, card: s.card, cardwide: s.card_wide, altpaste: s.alt_paste })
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
      else if (which === "card" || which === "cardwide") saveCardShortcut(which, combo);
      else void saveShortcut(which as "shot" | "show", combo);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, shotKey, showKey, stashKey, cardKey, cardWideKey, saveShortcut, saveStashShortcut, saveCardShortcut, saveAltKey]);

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
      setVlmReady(await api.ocrVlmStatus());
    } catch {
      /* 引擎未启动属正常（按需加载） */
    }
    try {
      setAiStatus(await api.textAiStatus());
    } catch {
      /* 未选模型属正常 */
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

  const HK_LABEL: Record<"shot" | "show" | "stash" | "card" | "cardwide" | "altpaste", string> = {
    shot: "截图",
    show: "剪贴板",
    stash: "资料夹",
    card: "信息卡片（窄版）",
    cardwide: "信息卡片（宽版）",
    altpaste: "Alt+数字快速粘贴",
  };

  /** 单个热键启停：关闭后 hook 不再匹配该组合（不吞键），Win+V 关闭即交还系统面板 */
  const toggleHotkey = useCallback(
    (kind: "shot" | "show" | "stash" | "card" | "cardwide" | "altpaste", v: boolean) => {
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
        <SettingSection id="st-appearance" title="外观" desc="主题、材质、窗口尺寸与配色，决定整个应用的样子。">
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
              onChange={(v) => setSurface(v as Surface)}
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
        <SettingSection id="st-bg" title="背景" desc="选择壁纸或自定义图片，并调节模糊与蒙版浓度。">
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
        <SettingSection id="st-clipboard" title="剪贴板" desc="敏感内容保护、Win+V 接管与开机自启等行为开关。">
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
        <SettingSection id="st-stash" title="资料区" desc="资料夹内容的默认打码。">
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
            label="本地小模型"
            sub="让「新建资料」能读懂一大段内容，自动分出字段 / 条目 / 要点并按版式排好。模型随安装包内置，完全本地运行，不联网、不留存内容；也可以换成自己的 GGUF。"
          >
            <div className="st-ai-actions">
              <span className={`st-ocr-engine ${aiStatus?.installed ? "ready" : ""}`}>
                {aiStatus?.installed
                  ? `${aiStatus.builtin ? "已内置" : "自定义模型"}${
                      aiStatus.model_mb ? ` · ${Math.round(aiStatus.model_mb / 100) / 10}GB` : ""
                    }`
                  : "未安装"}
              </span>
              <button className="st-ai-btn" onClick={() => void pickAiModel()}>
                更换模型
              </button>
              {aiStatus?.installed && !aiStatus.builtin && (
                <button className="st-ai-btn ghost" onClick={() => void clearAiModel()}>
                  恢复内置
                </button>
              )}
            </div>
          </SettingRow>
        </SettingSection>

        {/* OCR */}
        <SettingSection id="st-ocr" title="文字识别" desc="本地离线 OCR 引擎、模型来源与识别语言。">
          <GroupTitle>{"引擎"}</GroupTitle>
          <SettingRow
            label="OCR 引擎"
            sub="Xiaomi-OCR-0 · 本地离线大模型（Q4_K_M）"
          >
            <span className={`st-ocr-engine ${vlmReady ? "ready" : ""}`}>
              {vlmReady ? "就绪" : "按需加载"}
            </span>
          </SettingRow>
          <SettingRow label="模型来源" sub="点击打开官网，可查看版本 / 更新模型">
            <div className="st-ocr-links">
              <button onClick={() => void api.openUrl("https://github.com/xiaomi-research/Xiaomi-OCR-0")}>GitHub</button>
              <button onClick={() => void api.openUrl("https://www.modelscope.cn/models/SeerRay-Lab/Xiaomi-OCR-0")}>魔搭</button>
              <button onClick={() => void api.openUrl("https://huggingface.co/SeerRay-Lab/Xiaomi-OCR-0")}>HF</button>
            </div>
          </SettingRow>
        </SettingSection>

        {/* 水印资源 */}
        <SettingSection id="st-watermark" title="水印资源" desc="管理文字与图片水印，设置默认资源与排布方式。">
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
        <SettingSection id="st-shortcuts" title="快捷键" desc="截图、唤出剪贴板、打开资料夹与信息卡片的全局按键。每行左侧开关关闭后该组合不再被拦截。">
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
          {/* Alt+1 ~ Alt+0：只作用于剪贴板历史，默认关闭 */}
          <SettingRow
            label="Alt+1 ~ Alt+0 快速粘贴"
            sub="直接把剪贴板历史第 1–10 条粘贴到当前窗口（Alt+0 是第 10 条）。顺序按当前列表算（含搜索与筛选），用掉某条不会改变历史顺序、也不会新增记录；停留在资料夹时同样作用于剪贴板历史。"
          >
            <span
              className={`switch ${hkOn.altpaste ? "on" : ""} st-kbd-switch`}
              role="switch"
              aria-checked={hkOn.altpaste}
              aria-label="启用 Alt+数字快速粘贴"
              tabIndex={0}
              title={hkOn.altpaste ? "已启用，点击关闭" : "已关闭，点击启用"}
              onClick={() => toggleHotkey("altpaste", !hkOn.altpaste)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  toggleHotkey("altpaste", !hkOn.altpaste);
                }
              }}
            >
              <i />
            </span>
          </SettingRow>
          <div className="st-altpaste" aria-label="快速粘贴按键">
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
                <span className="st-kbd">{recording === `alt${i}` ? "按下按键…" : k || "未设置"}</span>
                <span className="st-altpaste-desc">第 {i + 1} 条</span>
              </button>
            ))}
          </div>
          <div className="st-altpaste-actions">
            <button type="button" className="st-link-btn" onClick={resetAltKeys}>
              {"恢复默认按键"}
            </button>
          </div>
          <p className="st-shortcut-hint">
            {"默认关闭。开启后在整个系统生效，会抢占其他软件（如 Photoshop、部分 IDE）的 Alt+数字；检测到全屏应用（游戏、全屏视频）运行时自动暂停，按键交还前台程序。窗口开着时按下快捷键，会先把焦点还给进入 InfoCard 之前的窗口再粘贴。"}
          </p>
          {!hkOn.shot && !settings.winv_takeover && !hkOn.stash && !hkOn.card && !hkOn.cardwide && !hkOn.altpaste ? (
            <p className="st-shortcut-hint">全部快捷键已关闭，只能从主界面按钮或托盘菜单进入各功能。</p>
          ) : null}
        </SettingSection>

        {/* 数据目录 */}
        <SettingSection id="st-data" title="数据目录" desc="数据库、图片、索引与日志的存放位置。">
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
        <SettingSection id="st-maintenance" title="维护" desc="备份、索引重建、图标修复与数据清理。">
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
          <DangerRow
            label="清空数据"
            sub="删除全部剪贴板记录并清空 OCR 缓存（不可恢复）"
            disabled={busy}
            onConfirm={() => setConfirmClear(true)}
            icon={<Eraser size={13} />}
          >
            <button
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => {
                void api.ocrCacheClear()
                  .then(() => push("OCR 缓存已清空", "ok"))
                  .catch((e) => push(String(e), "err"));
              }}
            >
              <Trash2 size={13} />
              {"清理 OCR 缓存"}
            </button>
          </DangerRow>
        </SettingSection>

        {/* 关于 */}
        <SettingSection id="st-about" title="关于" desc="版本、作者与项目信息。">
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
            <span className="st-about-version">v2.0.0</span>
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

      <Toasts />
    </div>
  );
}
