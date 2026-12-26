import { create } from "zustand";

/**
 * 界面材质：**只有实色一套**（2026-12-26 起，玻璃材质整体下线）。
 *
 * 历史：曾经有 glass（液态玻璃，还分厚重/通透两档）与 solid（实色）两种可切换材质。
 * 玻璃材质带来的是：同一个面板在不同窗口看起来不一样、浅色画面上半透明底衬看不清字、
 * 一堆 !important 叠层互相打架。用户拍板：玻璃相关的全部删掉，只保留实色。
 *
 * 现在唯一材质是 solid，没有开关。`Surface` 类型保留，是因为
 * shot / pin / toast 三个功能例外窗的**窗口本体**仍然必须透明（否则看不到屏幕/底图），
 * 但窗口里的面板、工具坞、属性面板一律走实色配方，不再有半透明玻璃。
 */
export type Surface = "solid";

const KEY = "ic_surface_mode";

/** 全新安装标记：安装后第一次启动时写入（保留给一次性引导用） */
export const FRESH_INSTALL_KEY = "ic_fresh_install";

/** 恒为实色：忽略历史保存值，老用户的 glass 偏好统一收敛到 solid。 */
export function resolveInitialSurface(): Surface {
  try {
    if (localStorage.getItem(KEY) !== "solid") localStorage.setItem(KEY, "solid");
  } catch {
    /* ignore */
  }
  return "solid";
}

interface SurfaceState {
  surface: Surface;
  hydrate: () => void;
}

export const useSurfaceStore = create<SurfaceState>((set) => ({
  surface: "solid",
  hydrate: () => set({ surface: resolveInitialSurface() }),
}));
