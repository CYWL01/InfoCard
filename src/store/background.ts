import { create } from "zustand";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { Palette } from "./theme";

/** 背景来源：内置预设图 / 用户导入图片 / 纯色（无图） */
export type BgKind = "preset" | "image" | "plain";

export interface BgSettings {
  kind: BgKind;
  preset: string;
  imagePath: string | null;
  /** 底图模糊半径 px */
  blur: number;
  /** 压在图上的中性蒙版浓度 0-1（用于控制文字对比度） */
  scrim: number;
  /** 用户导入图的版本号，用于击穿 WebView2 的 asset:// 缓存 */
  version: number;
  /**
   * 配色是否跟随壁纸：开启时选中某张预设壁纸会同步切到它的配套配色；
   * 用户一旦在外观里手动选配色，这里会被置为 false，之后换壁纸不再覆盖。
   */
  followPalette: boolean;
}

export interface BgPreset {
  id: string;
  name: string;
  nameEn: string;
  file: string;
  /** 该壁纸的配套配色（选中时自动切换） */
  palette: Palette;
  /** 暗色主题下使用的图（没有则沿用同一张，靠蒙版压暗） */
  darkFile?: string;
}

/**
 * 12 张内置壁纸，按色相环排列：9 个色相各一张 + 3 个无彩（冷白 / 浅灰 / 中灰）。
 * spring/outdoor/summer/talltree 四个旧 id 保留在原位，老用户的壁纸选择不会失效。
 */
export const BG_PRESETS: BgPreset[] = [
  { id: "spring", name: "麦纸", nameEn: "Wheat Paper", file: "/wallpaper/preset-1.jpg", palette: "amber" },
  { id: "outdoor", name: "橄榄园", nameEn: "Olive Grove", file: "/wallpaper/preset-2.jpg", palette: "olive" },
  { id: "summer", name: "松苔", nameEn: "Pine Moss", file: "/wallpaper/preset-3.jpg", palette: "forest" },
  { id: "talltree", name: "水青石", nameEn: "Celadon Stone", file: "/wallpaper/preset-4.jpg", palette: "mint" },
  { id: "night", name: "晴蓝", nameEn: "Clear Blue", file: "/wallpaper/preset-5.jpg", palette: "liquid" },
  { id: "violet", name: "藤紫", nameEn: "Wisteria Violet", file: "/wallpaper/preset-6.jpg", palette: "twilight" },
  { id: "mauve", name: "藕荷", nameEn: "Lotus Mauve", file: "/wallpaper/preset-7.jpg", palette: "orchid" },
  { id: "rose", name: "胭脂", nameEn: "Rouge Pink", file: "/wallpaper/preset-8.jpg", palette: "cinnabar" },
  { id: "clay", name: "赤陶窑", nameEn: "Terracotta Kiln", file: "/wallpaper/preset-9.jpg", palette: "apricot" },
  { id: "limemist", name: "石灰雾", nameEn: "Lime Mist", file: "/wallpaper/preset-10.jpg", palette: "coolgray" },
  { id: "graphite", name: "石墨灰", nameEn: "Graphite Grey", file: "/wallpaper/preset-11.jpg", palette: "graphite" },
  { id: "charcoal", name: "月白", nameEn: "Moon White", file: "/wallpaper/preset-12.jpg", palette: "charcoal" },
];

export const BG_DEFAULTS: BgSettings = {
  kind: "preset",
  preset: "spring",
  imagePath: null,
  blur: 24,
  scrim: 0.46,
  version: 0,
  followPalette: true,
};

const KEY = "ic_bg_settings_v2";

const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, Number(n) || 0));

function normalize(v: Partial<BgSettings>, base: BgSettings = BG_DEFAULTS): BgSettings {
  const kind: BgKind = v.kind === "image" || v.kind === "plain" || v.kind === "preset" ? v.kind : base.kind;
  return {
    kind,
    preset: typeof v.preset === "string" && v.preset ? v.preset : base.preset,
    imagePath: typeof v.imagePath === "string" && v.imagePath ? v.imagePath : v.imagePath === null ? null : base.imagePath,
    blur: clamp(v.blur ?? base.blur, 0, 60),
    scrim: clamp(v.scrim ?? base.scrim, 0, 0.85),
    version: Number.isFinite(v.version) ? Number(v.version) : base.version,
    followPalette: typeof v.followPalette === "boolean" ? v.followPalette : base.followPalette,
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

/** 把背景设置写到 :root 的 CSS 变量；theme 决定暗色下用哪张预设、蒙版用什么颜色 */
export function applyBackgroundVars(theme: "light" | "dark", s: BgSettings, customBg?: string) {
  const root = document.documentElement;
  const dark = theme === "dark";

  let url: string | null = null;
  if (s.kind === "preset") {
    const p = BG_PRESETS.find((x) => x.id === s.preset) ?? BG_PRESETS[0];
    url = dark && p.darkFile ? p.darkFile : p.file;
  } else if (s.kind === "image") {
    url = s.imagePath ? assetUrl(s.imagePath, s.version) : null;
  }

  if (url) {
    root.style.setProperty("--bg-image", `url("${url}")`);
  } else {
    // 纯色模式：交给 --bg 兜底
    root.style.setProperty("--bg-image", "none");
    if (customBg) root.style.setProperty("--bg", customBg);
  }

  root.style.setProperty("--bg-blur", `${s.blur}px`);
  // 暗色下同一张亮图需要更重的蒙版才压得住
  const alpha = dark ? Math.min(0.85, s.scrim + 0.22) : s.scrim;
  const base = dark ? "10, 12, 16" : "250, 247, 242";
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
