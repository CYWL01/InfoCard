import { create } from "zustand";
import { hexToRgb } from "./custom";

/** 玻璃参数：主界面 / 设置面板 / 信息卡片共用一套（content* / struct*） */
export interface GlassSettings {
  contentOpacity: number; // 内容面板不透明度 0.12 - 0.72（真玻璃）
  contentBlur: number; // 内容面板模糊 0 - 28
  structOpacity: number; // 导航/列表透明度 0.05 - 0.60
  structBlur: number; // 导航/列表模糊 0 - 24
}

export const GLASS_DEFAULTS: GlassSettings = {
  contentOpacity: 0.34,
  contentBlur: 20,
  structOpacity: 0.16,
  structBlur: 14,
};

/**
 * 玻璃质感档位（2026-11-26）：同一套参数体系下的两档预设。
 * - heavy：现有"厚重"配方，取 GLASS_DEFAULTS，玻璃参数零变化（老样式原样保留）。
 * - clear：更通透的配方，面板更薄、模糊更少，背景纹理更清楚；
 *   组件级差异（搜索框去模糊、chip 透明、统一圆角）由 glass-clear.css 承担。
 * 档位只决定"配方"，四个滑块仍可继续微调；切档会套用该档推荐值。
 */
export type GlassSkin = "heavy" | "clear";

export const GLASS_SKIN_PRESETS: Record<GlassSkin, GlassSettings> = {
  heavy: { ...GLASS_DEFAULTS },
  clear: { contentOpacity: 0.18, contentBlur: 12, structOpacity: 0.10, structBlur: 6 },
};

const KEY = "ic_glass_settings_liquid_v3";
const SKIN_KEY = "ic_glass_skin";

/** 初始档位：读不到或非法一律回落 heavy（保证老用户界面像素不变） */
export function resolveInitialGlassSkin(): GlassSkin {
  try {
    return localStorage.getItem(SKIN_KEY) === "clear" ? "clear" : "heavy";
  } catch {
    return "heavy";
  }
}

const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, Number(n) || 0));

function load(): GlassSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...GLASS_DEFAULTS };
    const v = JSON.parse(raw) as Partial<GlassSettings>;
    return {
      contentOpacity: clamp(v.contentOpacity ?? GLASS_DEFAULTS.contentOpacity, 0.12, 0.72),
      contentBlur: clamp(v.contentBlur ?? GLASS_DEFAULTS.contentBlur, 0, 28),
      structOpacity: clamp(v.structOpacity ?? GLASS_DEFAULTS.structOpacity, 0.05, 0.6),
      structBlur: clamp(v.structBlur ?? GLASS_DEFAULTS.structBlur, 0, 24),
    };
  } catch {
    return { ...GLASS_DEFAULTS };
  }
}

export const useGlassStore = create<
  GlassSettings & {
    skin: GlassSkin;
    patch: (p: Partial<GlassSettings>) => void;
    setSkin: (s: GlassSkin) => void;
    reset: () => void;
    hydrate: () => void;
  }
>((set, get) => ({
  ...load(),
  skin: resolveInitialGlassSkin(),
  patch: (p) => {
    const next = { ...get(), ...p };
    const data: GlassSettings = {
      contentOpacity: clamp(next.contentOpacity, 0.12, 0.72),
      contentBlur: clamp(next.contentBlur, 0, 28),
      structOpacity: clamp(next.structOpacity, 0.05, 0.6),
      structBlur: clamp(next.structBlur, 0, 24),
    };
    try {
      localStorage.setItem(KEY, JSON.stringify(data));
    } catch {}
    set(data);
  },
  /** 切档：写入档位 + 立即套用该档推荐参数（之后仍可拖滑块微调） */
  setSkin: (s) => {
    const preset = GLASS_SKIN_PRESETS[s] ?? GLASS_SKIN_PRESETS.heavy;
    try {
      localStorage.setItem(SKIN_KEY, s);
      localStorage.setItem(KEY, JSON.stringify(preset));
    } catch {}
    set({ ...preset, skin: s });
  },
  reset: () => {
    const preset = GLASS_SKIN_PRESETS[get().skin] ?? { ...GLASS_DEFAULTS };
    try {
      localStorage.setItem(KEY, JSON.stringify(preset));
    } catch {}
    set({ ...preset });
  },
  hydrate: () => set({ ...load(), skin: resolveInitialGlassSkin() }),
}));

/**
 * 把参数写成 CSS 变量。
 * - 结构层（导航/列表/工具栏）：--glass + --glass-blur
 * - 内容层（正文面板/卡片/设置区/弹窗）：--glass-content + --glass-content-blur
 * - 文字底衬：--glass-veil（承载文字用的中性薄纱，保证小字可读）
 */
export function applyGlassVars(
  theme: "light" | "dark",
  g: GlassSettings,
  tint?: string,
  surface: "glass" | "solid" = "glass",
) {
  const root = document.documentElement;
  // 非玻璃实色皮肤：清除运行时写入的玻璃变量，让 solid-skin.css 的实色配方接管。
  // 必须显式 removeProperty —— 内联样式优先级高于样式表，残留会盖住实色层。
  if (surface === "solid") {
    for (const key of [
      "--glass-content", "--settings-glass-bg", "--glass-content-blur",
      "--glass", "--glass-blur", "--glass-veil",
      "--ds-fill-content", "--ds-fill-nav", "--ds-fill-control", "--ds-fill-transient",
      "--ds-blur-content", "--ds-blur-nav", "--ds-blur-control", "--ds-blur-transient",
      "--ds-veil-alpha",
    ]) {
      root.style.removeProperty(key);
    }
    return;
  }
  const dark = theme === "dark";
  const contentRgb = tint ? hexToRgb(tint).join(",") : dark ? "20,43,83" : "255,255,255";
  const settingsRgb = tint
    ? hexToRgb(dark ? mixHex(tint, "#142B53", 0.72) : mixHex(tint, "#FFFFFF", 0.30)).join(",")
    : dark ? "19,39,67" : "245,250,255";
  const structRgb = tint ? hexToRgb(tint).join(",") : "255,255,255";
  // 暗色下白玻璃按比例压低（约三分之一），避免深色底上读作黑块
  const structAlpha = dark ? Math.max(0.05, g.structOpacity * 0.24) : g.structOpacity;
  const contentOpacity = g.contentOpacity;
  const contentBlur = g.contentBlur;
  const structBlur = g.structBlur;
  // 真实玻璃：内容层半透 + 模糊；薄衬随透明度自适应，随后由 contrast.ts 精修。
  const veilAlpha = Math.min(0.28, Math.max(0.08, 0.18 - contentOpacity * 0.12));
  const controlAlpha = Math.min(0.62, contentOpacity + 0.06);
  const transientAlpha = Math.min(0.72, contentOpacity + 0.12);
  const navAlpha = Math.max(0.03, structAlpha);
  root.style.setProperty("--glass-content", `rgba(${contentRgb},${contentOpacity})`);
  root.style.setProperty("--settings-glass-bg", `rgba(${settingsRgb},${dark ? 0.66 : 0.58})`);
  root.style.setProperty("--glass-content-blur", `${contentBlur}px`);
  root.style.setProperty("--glass", `rgba(${structRgb},${navAlpha})`);
  root.style.setProperty("--glass-blur", `${structBlur}px`);
  root.style.setProperty("--glass-veil", `rgba(${dark ? "0,0,0" : "255,255,255"},${veilAlpha.toFixed(3)})`);

  // 功能例外窗（shot/pin/toast）的材质配方由 [data-window] 作用域决定，
  // 内联样式会压过样式表，因此这里不能覆盖它们的 --ds-* token。
  const windowKind = root.dataset.window;
  const isException = windowKind === "shot" || windowKind === "pin" || windowKind === "toast";
  if (!isException) {
    // 设计系统 token：由运行时玻璃参数驱动，页面只需挂载 .ds-glass-*。
    root.style.setProperty("--ds-fill-content", `rgba(${contentRgb},${contentOpacity})`);
    root.style.setProperty("--ds-fill-nav", `rgba(${structRgb},${navAlpha})`);
    root.style.setProperty("--ds-fill-control", `rgba(${contentRgb},${controlAlpha})`);
    root.style.setProperty("--ds-fill-transient", `rgba(${contentRgb},${transientAlpha})`);
    root.style.setProperty("--ds-blur-content", `${contentBlur}px`);
    root.style.setProperty("--ds-blur-nav", `${structBlur}px`);
    root.style.setProperty("--ds-blur-control", `${Math.max(6, Math.min(12, contentBlur - 8))}px`);
    // 临时浮层（弹窗/菜单）背景模糊更大，保证面板文字从壁纸里凸出来
    root.style.setProperty("--ds-blur-transient", `${Math.min(32, contentBlur + 8)}px`);
    root.style.setProperty("--ds-veil-alpha", veilAlpha.toFixed(3));
  }
}

function mixHex(a: string, b: string, t: number): string {
  const toRgb = (hex: string) => {
    const raw = hex.replace("#", "");
    const value = raw.length === 3 ? raw.split("").map((x) => x + x).join("") : raw;
    return [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16));
  };
  const A = toRgb(a);
  const B = toRgb(b);
  return `#${A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
}
