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

/** 全新安装标记：安装后第一次启动时写入，用于「首次切到玻璃才换成藕荷」这类一次性引导 */
export const FRESH_INSTALL_KEY = "ic_fresh_install";

/** 全新安装默认实色 solid；已保存过的值原样尊重（老用户玻璃偏好不丢失）。 */
export function resolveInitialSurface(): Surface {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === "solid" || saved === "glass") return saved;
    // 无历史值 → 新安装，落库为实色
    localStorage.setItem(KEY, "solid");
    localStorage.setItem(FRESH_INSTALL_KEY, "1");
    return "solid";
  } catch {
    return "solid";
  }
}

/**
 * 实色模式的强调色统一来自 palette（默认 palette 即 macOS 系统蓝 liquid），
 * 用户切换主题色时实色/玻璃同步变化，不再有单独的「固定蓝」锁。
 */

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
