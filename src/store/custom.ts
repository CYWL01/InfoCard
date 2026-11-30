import { create } from "zustand";

export interface CustomPalette {
  background: string;
  glass: string;
  primary: string;
  secondary: string;
  text: string;
}

export const CUSTOM_DEFAULTS: CustomPalette = {
  background: "#F1F7FF",
  glass: "#FFFFFF",
  primary: "#5B8DEF",
  secondary: "#A8D8E8",
  text: "#142B53",
};

const KEY = "ic_custom_palette";
export const hexToRgb = (hex: string): [number, number, number] => {
  const m = hex.replace("#", "");
  const n = m.length === 3 ? m.split("").map((c) => c + c).join("") : m.padEnd(6, "0").slice(0, 6);
  const v = parseInt(n, 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
};
const rgba = (hex: string, a: number) => `rgba(${hexToRgb(hex).join(",")},${a})`;
const mix = (a: string, b: string, t: number) => {
  const A = hexToRgb(a);
  const B = hexToRgb(b);
  return `#${A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
};
const luminance = (hex: string) => {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrastRatio = (a: string, b: string) => {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};
const accessibleActiveColor = (hex: string) => {
  if (contrastRatio(hex, "#FFFFFF") >= 4.5) return hex;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 20; i += 1) {
    const mid = (low + high) / 2;
    if (contrastRatio(mix(hex, "#000000", mid), "#FFFFFF") >= 4.5) high = mid;
    else low = mid;
  }
  return mix(hex, "#000000", high);
};
const accessibleTextColor = (hex: string, dark: boolean) => {
  const surface = dark ? "#191E27" : "#F8FAFD";
  if (contrastRatio(hex, surface) >= 4.5) return hex;
  const endpoint = dark ? "#FFFFFF" : "#000000";
  let low = 0;
  let high = 1;
  for (let i = 0; i < 20; i += 1) {
    const mid = (low + high) / 2;
    if (contrastRatio(mix(hex, endpoint, mid), surface) >= 4.5) high = mid;
    else low = mid;
  }
  return mix(hex, endpoint, high);
};

function load(): CustomPalette {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...CUSTOM_DEFAULTS };
    const v = JSON.parse(raw) as Partial<CustomPalette>;
    return {
      background: v.background || CUSTOM_DEFAULTS.background,
      glass: v.glass || CUSTOM_DEFAULTS.glass,
      primary: v.primary || CUSTOM_DEFAULTS.primary,
      secondary: v.secondary || CUSTOM_DEFAULTS.secondary,
      text: v.text || CUSTOM_DEFAULTS.text,
    };
  } catch {
    return { ...CUSTOM_DEFAULTS };
  }
}

export const useCustomStore = create<
  CustomPalette & { patch: (p: Partial<CustomPalette>) => void; reset: () => void; hydrate: () => void }
>((set, get) => ({
  ...load(),
  patch: (p) => {
    const next = { ...get(), ...p };
    const data: CustomPalette = {
      background: next.background,
      glass: next.glass,
      primary: next.primary,
      secondary: next.secondary,
      text: next.text,
    };
    try { localStorage.setItem(KEY, JSON.stringify(data)); } catch {}
    set(data);
  },
  reset: () => {
    try { localStorage.setItem(KEY, JSON.stringify(CUSTOM_DEFAULTS)); } catch {}
    set({ ...CUSTOM_DEFAULTS });
  },
  hydrate: () => set({ ...load() }),
}));

/** 把自定义 5 色派生为液态光学的 CSS 变量。 */
export function applyCustomVars(c: CustomPalette, preserveBackgroundImage = false) {
  const root = document.documentElement;
  const textColor = accessibleTextColor(c.text, root.dataset.theme === "dark");
  const onPrimary = luminance(c.primary) > 0.55 ? "#0E1A2E" : "#F7FBFF";
  root.style.setProperty("--bg", c.background);
  root.style.setProperty("--bg-rgb", hexToRgb(c.background).join(", "));
  // 用户导入了图片背景时不要覆盖 --bg-image，否则调玻璃参数会把图冲掉。
  if (!preserveBackgroundImage) {
    root.style.setProperty("--bg-image", `radial-gradient(900px 620px at 8% 0%, ${rgba(c.primary, .38)}, transparent 64%), radial-gradient(760px 560px at 100% 14%, ${rgba(c.secondary, .42)}, transparent 62%), linear-gradient(135deg, ${c.background} 0%, ${mix(c.background, "#FFFFFF", .28)} 55%, ${mix(c.background, c.secondary, .10)} 100%)`);
  }
  root.style.setProperty("--blob-1", rgba(c.primary, .42));
  root.style.setProperty("--blob-2", rgba(c.secondary, .40));
  root.style.setProperty("--gold", c.primary);
  root.style.setProperty("--gold-rgb", hexToRgb(c.primary).join(", "));
  root.style.setProperty("--jade", c.primary);
  root.style.setProperty("--jade-rgb", hexToRgb(c.primary).join(", "));
  root.style.setProperty("--jade-hover", mix(c.primary, "#000000", .16));
  root.style.setProperty("--accent", c.primary);
  root.style.setProperty("--accent-rgb", hexToRgb(c.primary).join(", "));
  root.style.setProperty("--accent-grad", `linear-gradient(135deg, ${mix(c.primary, "#FFFFFF", .24)} 0%, ${c.primary} 100%)`);
  root.style.setProperty("--accent-text", onPrimary);
  root.style.setProperty("--active-bg", accessibleActiveColor(c.primary));
  root.style.setProperty("--active-fg", "#FFFFFF");
  root.style.setProperty("--text-1", textColor);
  root.style.setProperty("--text", textColor);
  root.style.setProperty("--text-2", mix(textColor, c.background, .34));
  root.style.setProperty("--text-3", mix(textColor, c.background, .52));
  root.style.setProperty("--border", rgba(textColor, .18));
  root.style.setProperty("--border-strong", rgba(c.primary, .46));
  root.style.setProperty("--border-card", rgba(c.glass, .72));
  root.style.setProperty("--glass-border", rgba(c.glass, .38));
  root.style.setProperty("--glow-gold", rgba(c.primary, .48));
  root.style.setProperty("--glow-jade", rgba(c.secondary, .38));
}

export function clearCustomVars() {
  const root = document.documentElement;
  for (const k of ["--bg","--bg-rgb","--bg-image","--blob-1","--blob-2","--gold","--gold-rgb","--jade","--jade-rgb","--jade-hover","--accent","--accent-rgb","--accent-grad","--accent-text","--active-bg","--active-fg","--text-1","--text","--text-2","--text-3","--border","--border-strong","--border-card","--glass-border","--glow-gold","--glow-jade"]) {
    root.style.removeProperty(k);
  }
}
