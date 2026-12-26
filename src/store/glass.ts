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

/* 玻璃质感档位（heavy / clear）与 glass-clear.css 已随「只保留实色」整体下线：
   材质只有一个实色配方，不再有档位切换。下面这些参数只服务 applyGlassVars 的历史变量写入
   （实色模式下这些变量会被清掉，交由 solid-skin.css 接管）。 */

const KEY = "ic_glass_settings_liquid_v3";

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
    patch: (p: Partial<GlassSettings>) => void;
    reset: () => void;
    hydrate: () => void;
  }
>((set, get) => ({
  ...load(),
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
  reset: () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(GLASS_DEFAULTS));
    } catch {}
    set({ ...GLASS_DEFAULTS });
  },
  hydrate: () => set({ ...load() }),
}));

/**
 * 把参数写成 CSS 变量。
 * - 结构层（导航/列表/工具栏）：--glass + --glass-blur
 * - 内容层（正文面板/卡片/设置区/弹窗）：--glass-content + --glass-content-blur
 * - 文字底衬：--glass-veil（承载文字用的中性薄纱，保证小字可读）
 */
/**
 * 玻璃材质已下线（只保留实色）。此函数现在只做一件事：
 * 清掉老版本可能残留的内联玻璃变量，避免它们盖住 solid-skin.css 的实色配方。
 * 参数保留是为了不改调用方签名；新增代码不要再往这里加变量写入。
 */
export function applyGlassVars(
  _theme: "light" | "dark",
  _g: GlassSettings,
  _tint?: string,
  _surface?: string,
) {
  const root = document.documentElement;
  for (const key of [
    "--glass-content", "--settings-glass-bg", "--glass-content-blur",
    "--glass", "--glass-blur", "--glass-veil",
    "--ds-fill-content", "--ds-fill-nav", "--ds-fill-control", "--ds-fill-transient",
    "--ds-blur-content", "--ds-blur-nav", "--ds-blur-control", "--ds-blur-transient",
    "--ds-veil-alpha",
  ]) {
    root.style.removeProperty(key);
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
