import { create } from "zustand";

/**
 * 界面材质维度（2026-11-28）：与 theme(明/暗)、palette(主题色) 正交。
 * - glass：现有液态玻璃（厚重 / 通透两档由 glass.skin 控制）。
 * - solid：非玻璃实色皮肤，明暗各一套，跟随 theme。
 *   实色皮肤去毛玻璃、面板不透明，但保留边框/阴影/圆角/间距的层次感。
 *
 * 唯一入口 html[data-surface]；shot / pin / toast 三个功能例外窗强制 glass，
 * 由 App.tsx 在写属性时按窗口类型决定（它们必须透明看到底图）。
 */
export type Surface = "glass" | "solid";

const KEY = "ic_surface_mode";

/** 默认玻璃；读不到或非法一律回落 glass，保证老用户界面像素不变 */
export function resolveInitialSurface(): Surface {
  try {
    return localStorage.getItem(KEY) === "solid" ? "solid" : "glass";
  } catch {
    return "glass";
  }
}

interface SurfaceState {
  surface: Surface;
  setSurface: (s: Surface) => void;
  hydrate: () => void;
}

export const useSurfaceStore = create<SurfaceState>((set) => ({
  surface: resolveInitialSurface(),
  setSurface: (s) => {
    if (s !== "glass" && s !== "solid") return;
    try {
      localStorage.setItem(KEY, s);
    } catch {
      /* ignore */
    }
    set({ surface: s });
  },
  hydrate: () => set({ surface: resolveInitialSurface() }),
}));
