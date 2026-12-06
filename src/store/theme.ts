import { create } from "zustand";

/**
 * 主题模型：theme(明/暗) × palette(主题色) 两个正交维度。
 * - theme：明亮 light / 暗色 dark，唯一入口 html[data-theme]（见 tokens.css）。
 * - palette：7 套内置精品主题色 + 自定义，入口 html[data-palette]。
 *   所有色系共享同一套中性玻璃/背景配方，只替换强调色族（--gold/--jade/--brand-*）。
 * 旧版 ic_skin 古典皮肤已在 localStorage 迁移逻辑折叠到 theme。
 */
export type Theme = "light" | "dark";

/** 2026-12 · 7 套精品主题色 + 自定义（每套都支持明/暗） */
export type Palette = "liquid" | "mint" | "apricot" | "twilight" | "forest" | "graphite" | "cinnabar" | "custom";

export interface PaletteMeta {
  id: Palette;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  /** [底色, 玻璃面, 主强调, 次强调] */
  swatch: [string, string, string, string];
}

/** 7 套内置主题色：liquid（macOS 系统蓝）为默认，高饱和版，文字对比度仍按 WCAG AA 校验 */
export const PALETTES: PaletteMeta[] = [
  {
    id: "liquid",
    nameZh: "系统蓝",
    nameEn: "macOS Blue",
    descZh: "macOS 原生系统蓝 + 冰雾青，干净利落的默认质感",
    descEn: "Native macOS blue with icy cyan, crisp and familiar",
    swatch: ["#CFE6FF", "#F1F7FF", "#007AFF", "#64D2FF"],
  },
  {
    id: "mint",
    nameZh: "薄荷青",
    nameEn: "Mint Fresh",
    descZh: "高饱和青绿 + 暖杏，鲜活自然",
    descEn: "Vivid mint teal and warm apricot, fresh and natural",
    swatch: ["#CFF5EC", "#EFF9F6", "#00A88F", "#FFC79A"],
  },
  {
    id: "apricot",
    nameZh: "暖杏橙",
    nameEn: "Warm Apricot",
    descZh: "高饱和亮橙 + 苔绿，温暖有活力",
    descEn: "Vivid bright orange and moss green, warm and lively",
    swatch: ["#FFE0CE", "#FDF5EE", "#E05A1F", "#8CCB8E"],
  },
  {
    id: "twilight",
    nameZh: "暮光紫",
    nameEn: "Twilight Violet",
    descZh: "高饱和亮紫 + 雾粉，鲜活雅致",
    descEn: "Vivid bright violet and misty rose, elegant and lively",
    swatch: ["#EADFFF", "#F5F2FB", "#7B3FE4", "#FF9ACB"],
  },
  {
    id: "forest",
    nameZh: "墨绿",
    nameEn: "Ink Forest",
    descZh: "高饱和翠绿 + 麦金，沉稳出众",
    descEn: "Vivid emerald green and wheat gold, steady and striking",
    swatch: ["#D3F3E3", "#F2F7F3", "#147A52", "#E8BE5A"],
  },
  {
    id: "graphite",
    nameZh: "石墨灰",
    nameEn: "Graphite",
    descZh: "高饱和钢蓝 + 冰蓝，中性利落",
    descEn: "Vivid steel blue and ice blue, neutral and crisp",
    swatch: ["#DCEBF7", "#F6F8FA", "#2E6FA8", "#82C3EB"],
  },
  {
    id: "cinnabar",
    nameZh: "朱砂红",
    nameEn: "Cinnabar Red",
    descZh: "高饱和朱砂红 + 暖金，温暖醒目的东方气质",
    descEn: "Vivid cinnabar red and warm gold, striking with an eastern touch",
    swatch: ["#FBE9E6", "#FFF6F3", "#C8352E", "#E8B96B"],
  },
  {
    id: "custom",
    nameZh: "自定义",
    nameEn: "Custom",
    descZh: "自定义背景、玻璃、主色、辅色、文字",
    descEn: "Customize background, glass, accent, secondary and text",
    swatch: ["#F1F7FF", "#FFFFFF", "#5B8DEF", "#A8D8E8"],
  },
];

/** 内置色系（不含自定义），供图标/标注等需要固定色值的地方使用 */
export const BUILTIN_PALETTES: Palette[] = ["liquid", "mint", "apricot", "twilight", "forest", "graphite", "cinnabar"];

export function paletteById(id: string): PaletteMeta {
  return PALETTES.find((p) => p.id === id) ?? PALETTES[0];
}

/** 截图标注默认色 / 预设色，跟随应用配色 */
export const PALETTE_ANNOTATION: Record<
  Palette,
  { accent: string; accentRgb: string; secondary: string; presets: string[] }
> = {
  liquid: {
    accent: "#007AFF",
    accentRgb: "0, 122, 255",
    secondary: "#64D2FF",
    presets: ["#5B8DEF", "#A8D8E8", "#86BBFF", "#FF3B30", "#FFCC00", "#FFFFFF", "#142B53"],
  },
  mint: {
    accent: "#3E9C8F",
    accentRgb: "62, 156, 143",
    secondary: "#F0C9A8",
    presets: ["#3E9C8F", "#F0C9A8", "#86BBFF", "#FF3B30", "#FFCC00", "#FFFFFF", "#142B53"],
  },
  apricot: {
    accent: "#C4714E",
    accentRgb: "196, 113, 78",
    secondary: "#9DB89B",
    presets: ["#C4714E", "#9DB89B", "#86BBFF", "#FF3B30", "#FFCC00", "#FFFFFF", "#142B53"],
  },
  twilight: {
    accent: "#7C6BB0",
    accentRgb: "124, 107, 176",
    secondary: "#E3BFD4",
    presets: ["#7C6BB0", "#E3BFD4", "#86BBFF", "#FF3B30", "#FFCC00", "#FFFFFF", "#142B53"],
  },
  forest: {
    accent: "#3F6B5B",
    accentRgb: "63, 107, 91",
    secondary: "#C9A96A",
    presets: ["#3F6B5B", "#C9A96A", "#86BBFF", "#FF3B30", "#FFCC00", "#FFFFFF", "#142B53"],
  },
  graphite: {
    accent: "#5A6472",
    accentRgb: "90, 100, 114",
    secondary: "#AFC4D8",
    presets: ["#5A6472", "#AFC4D8", "#86BBFF", "#FF3B30", "#FFCC00", "#FFFFFF", "#142B53"],
  },
  cinnabar: {
    accent: "#C8352E",
    accentRgb: "200, 53, 46",
    secondary: "#E8B96B",
    presets: ["#C8352E", "#E8B96B", "#86BBFF", "#FF3B30", "#FFCC00", "#FFFFFF", "#142B53"],
  },
  custom: {
    accent: "#5B8DEF",
    accentRgb: "91, 141, 239",
    secondary: "#A8D8E8",
    presets: ["#5B8DEF", "#A8D8E8", "#86BBFF", "#FF3B30", "#FFCC00", "#FFFFFF", "#142B53"],
  },
};


/** 兼容旧的皮肤 id 类型 */
export type SkinId = Theme;

export interface Skin {
  id: Theme;
  /**
   * 兼容编辑器命令面板的旧 i18n key（i18n.ts 不在本次修改范围）。
   * dark 复用旧深色皮肤名，light 复用旧浅色皮肤名。
   */
  nameKey: "skinXuanjin" | "skinCuiyu";
  /** [主强调, 次强调, 底色] */
  swatch: [string, string, string];
}

const DARK: Skin = {
  id: "dark",
  nameKey: "skinXuanjin",
  swatch: ["#3B82F6", "#93C5FD", "#0B0C0F"], 
};

const LIGHT: Skin = {
  id: "light",
  nameKey: "skinCuiyu",
  swatch: ["#2563EB", "#60A5FA", "#F7F8FA"], 
};

/** 两套主题（只含 light/dark） */
export const SKINS: Skin[] = [DARK, LIGHT];

export const SKIN_IDS = SKINS.map((s) => s.id);

export function skinById(id: string): Skin {
  return SKINS.find((s) => s.id === id) ?? DARK;
}

/** 旧 6 套皮肤中属于“明亮”的 id（其余深色 id → dark） */
const LEGACY_LIGHT_SKINS = ["cuiyu", "tenghuang", "huaqing"];

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

function safeRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/**
 * 解析初始主题：
 * 1. 新 key ic_theme（light/dark）优先；
 * 2. 旧 key ic_skin：旧 light 皮肤（cuiyu/tenghuang/huaqing）→ light，其余 → dark（旧数据保持原样，不篡改历史选择）；
 * 3. 全新安装默认 light 明亮。
 * 迁移完成后写入 ic_theme 并移除 ic_skin。
 */
export function resolveInitialTheme(): Theme {
  const saved = safeGet("ic_theme");
  if (saved === "light" || saved === "dark") {
    safeRemove("ic_skin");
    return saved;
  }
  const legacySkin = safeGet("ic_skin");
  if (legacySkin) {
    const theme: Theme = LEGACY_LIGHT_SKINS.includes(legacySkin) ? "light" : "dark";
    safeSet("ic_theme", theme);
    safeRemove("ic_skin");
    return theme;
  }
  // 全新安装：默认明亮
  safeSet("ic_theme", "light");
  return "light";
}

/** 合法 palette id 白名单（含自定义） */
const PALETTE_IDS: Palette[] = PALETTES.map((p) => p.id);

/**
 * 解析初始配色。
 * 2026-12 起默认改为 macOS 系统蓝（liquid 重配色）：旧版本默认 mint 一次性迁移到 liquid，
 * 迁移后用户仍可随时切回薄荷青或其它主题色。
 */
export function resolveInitialPalette(): Palette {
  const saved = safeGet("ic_palette");
  if (!safeGet("ic_palette_mac_default")) {
    safeSet("ic_palette_mac_default", "1");
    if (!saved || saved === "mint") {
      safeSet("ic_palette", "liquid");
      return "liquid";
    }
  }
  if (saved && (PALETTE_IDS as string[]).includes(saved)) return saved as Palette;
  safeSet("ic_palette", "liquid");
  return "liquid";
}

interface ThemeState {
  theme: Theme;
  /** 7 套精品主题色 + 自定义；与 theme 正交 */
  palette: Palette;
  /** 兼容字段：与 theme 同值 */
  skin: Theme;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
  setPalette: (palette: Palette) => void;
  /** 兼容旧调用：等价于 setTheme */
  setSkin: (id: SkinId) => void;
}

export const useThemeStore = create<ThemeState>((set, get) => {
  const theme = resolveInitialTheme();
  const palette = resolveInitialPalette();
  return {
    theme,
    palette,
    skin: theme,
    setTheme: (next) => {
      if (next !== "light" && next !== "dark") return;
      safeSet("ic_theme", next);
      set({ theme: next, skin: next });
    },
    toggleTheme: () => get().setTheme(get().theme === "dark" ? "light" : "dark"),
    setPalette: (next) => {
      if (!(PALETTE_IDS as string[]).includes(next)) return;
      safeSet("ic_palette", next);
      set({ palette: next });
    },
    setSkin: (id) => get().setTheme(id),
  };
});
