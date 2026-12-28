import { create } from "zustand";

/**
 * 主题模型：只保留明 / 暗两套主题，唯一入口 html[data-theme]（见 tokens.css）。
 * 明亮为质感奶白体系，暗色为柔和暖暗体系；强调色由 tokens.css 统一提供 Logo 蓝。
 * 旧版 ic_skin 皮肤与 ic_palette 主题色已在 localStorage 迁移逻辑中折叠 / 忽略。
 */
export type Theme = "light" | "dark";

/** 截图 / 标注的固定默认色（Logo 蓝：主蓝 #007AFF / 次蓝 #64D2FF；叠在用户截图上的高对比元素保留固定对比色） */
export const DEFAULT_ANNOTATION: {
  accent: string;
  accentRgb: string;
  secondary: string;
  presets: string[];
} = {
  accent: "#007AFF",
  accentRgb: "0, 122, 255",
  secondary: "#64D2FF",
  presets: ["#007AFF", "#64D2FF", "#FF3B30", "#FFCC00", "#FFFFFF", "#2B2620", "#8A5A36"],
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
  swatch: ["#007AFF", "#64D2FF", "#1D1B18"],
};

const LIGHT: Skin = {
  id: "light",
  nameKey: "skinCuiyu",
  swatch: ["#007AFF", "#64D2FF", "#F3EDE4"],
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

/** Logo 方块底色：固定品牌暖色 / 跟随主题色 / 中性深色 */
export type LogoColor = "brand" | "accent" | "dark";

const LOGO_COLORS: LogoColor[] = ["brand", "accent", "dark"];

export function resolveInitialLogoColor(): LogoColor {
  const saved = safeGet("ic_logo_color");
  if (saved && (LOGO_COLORS as string[]).includes(saved)) return saved as LogoColor;
  return "brand";
}

interface ThemeState {
  theme: Theme;
  /** 品牌标记方块底色 */
  logoColor: LogoColor;
  /** 兼容字段：与 theme 同值 */
  skin: Theme;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
  setLogoColor: (color: LogoColor) => void;
  /** 兼容旧调用：等价于 setTheme */
  setSkin: (id: SkinId) => void;
}

export const useThemeStore = create<ThemeState>((set, get) => {
  const theme = resolveInitialTheme();
  const logoColor = resolveInitialLogoColor();
  return {
    theme,
    logoColor,
    skin: theme,
    setTheme: (next) => {
      if (next !== "light" && next !== "dark") return;
      safeSet("ic_theme", next);
      set({ theme: next, skin: next });
    },
    toggleTheme: () => get().setTheme(get().theme === "dark" ? "light" : "dark"),
    setSkin: (id) => get().setTheme(id),
    setLogoColor: (next) => {
      if (!(LOGO_COLORS as string[]).includes(next)) return;
      safeSet("ic_logo_color", next);
      set({ logoColor: next });
    },
  };
});
