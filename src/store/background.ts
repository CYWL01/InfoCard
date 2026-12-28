import { create } from "zustand";
import { convertFileSrc } from "@tauri-apps/api/core";

/** 背景来源：内置预设图 / 用户导入图片 / 纯色（无图） */
export type BgKind = "plain" | "image";

export interface BgSettings {
  kind: BgKind;
  imagePath: string | null;
  /** 底图模糊半径 px */
  blur: number;
  /** 压在图上的中性蒙版浓度 0-1（用于控制文字对比度） */
  scrim: number;
  /** 用户导入图的版本号，用于击穿 WebView2 的 asset:// 缓存 */
  version: number;
  /**
   * 兼容旧设置字段：记录用户曾在当前壁纸上手动选过配色。
   * 12 套主题色 / 自定义配色已删除，字段仅保留以免旧数据读取异常。
   */
  accentManual: boolean;
}

/* 12 张内置预设壁纸已全部删除（2026-12-26 用户口径）：
   背景只保留两种——① 实色（跟随主题明暗）② 用户自己导入的图片。
   预设壁纸、它们的配套配色映射、以及角落植物纹样一并下线。 */

export const BG_DEFAULTS: BgSettings = {
  kind: "plain",
  imagePath: null,
  blur: 0,
  scrim: 0.32,
  version: 0,
  accentManual: false,
};

const KEY = "ic_bg_settings_v2";

const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, Number(n) || 0));

function normalize(v: Partial<BgSettings>, base: BgSettings = BG_DEFAULTS): BgSettings {
  const kind: BgKind = v.kind === "image" || v.kind === "plain" ? v.kind : base.kind;
  return {
    kind,
    imagePath: typeof v.imagePath === "string" && v.imagePath ? v.imagePath : v.imagePath === null ? null : base.imagePath,
    blur: clamp(v.blur ?? base.blur, 0, 60),
    scrim: clamp(v.scrim ?? base.scrim, 0, 0.85),
    version: Number.isFinite(v.version) ? Number(v.version) : base.version,
    accentManual: typeof v.accentManual === "boolean" ? v.accentManual : base.accentManual,
  };
}

function load(): BgSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...BG_DEFAULTS };
    return normalize(JSON.parse(raw) as Partial<BgSettings>);
  } catch {
    return { ...BG_DEFAULTS };
  }
}

function persist(data: BgSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(data));
  } catch {
    /* ignore */
  }
}

type BgStore = BgSettings & {
  patch: (p: Partial<BgSettings>) => void;
  applyRemote: (p: Partial<BgSettings>) => void;
  reset: () => void;
  hydrate: () => void;
};

export const useBackgroundStore = create<BgStore>((set, get) => ({
  ...load(),
  patch: (p) => {
    const data = normalize(p, { ...get(), ...p });
    persist(data);
    set(data);
  },
  /** 后端 bg-changed 事件入口：只覆盖事件带来的字段，其余保留当前窗口设置 */
  applyRemote: (p) => {
    const data = normalize(p, get());
    persist(data);
    set(data);
  },
  reset: () => {
    persist(BG_DEFAULTS);
    set({ ...BG_DEFAULTS });
  },
  hydrate: () => set({ ...load() }),
}));

/** 把背景设置写到 :root 的 CSS 变量；theme 决定蒙版基色的是暖暗还是奶白 */
export function applyBackgroundVars(theme: "light" | "dark", s: BgSettings) {
  const root = document.documentElement;
  const dark = theme === "dark";

  let url: string | null = null;
  if (s.kind === "image") {
    url = s.imagePath ? assetUrl(s.imagePath, s.version) : null;
  }

  // Image mode: the uploaded picture replaces the theme window background.
  // CSS keys off data-bg to make page-level containers transparent while panels stay solid.
  root.setAttribute("data-bg", url ? "image" : "plain");

  if (url) {
    root.style.setProperty("--bg-image", `url("${url}")`);
  } else {
    // 纯色模式：交给 --bg 兜底
    root.style.setProperty("--bg-image", "none");
  }

  // 植物纹样跟随预设壁纸，随预设一起下线
  root.style.setProperty("--bg-plant", "none");

  root.style.setProperty("--bg-blur", `${s.blur}px`);
  // 纯色模式不需要蒙版；只有图片背景才叠主题色蒙版，让明暗切换在图片上同样生效。
  const base = dark ? "15, 15, 17" : "242, 242, 240";
  const alpha = url ? (dark ? Math.min(0.85, s.scrim + 0.14) : s.scrim) : 0;
  root.style.setProperty("--bg-scrim", `rgba(${base}, ${alpha.toFixed(3)})`);
}

/** 本地绝对路径 -> asset 协议 URL（Tauri 打包后可用；浏览器预览时原样返回） */
function assetUrl(path: string, version: number): string {
  let url: string;
  try {
    url = convertFileSrc(path);
  } catch {
    url = path;
  }
  if (!version) return url;
  return `${url}${url.includes("?") ? "&" : "?"}v=${version}`;
}


