import type { Page } from "../store/window";
import {
  type SizeState,
  type WinSize,
  loadTunedSize,
  saveTunedSize,
} from "./window-size-config";

const KEY = (page: Page) => `ic_win_size_${page}`;

export function loadWindowSize(page: Page): WinSize | null {
  try {
    const raw = localStorage.getItem(KEY(page));
    if (!raw) return null;
    const v = JSON.parse(raw) as { w?: number; h?: number };
    if (!v || !v.w || !v.h || v.w < 320 || v.h < 480) return null;
    return { w: Math.round(v.w), h: Math.round(v.h) };
  } catch {
    return null;
  }
}

export function saveWindowSize(page: Page, w: number, h: number) {
  if (!w || !h) return;
  try {
    localStorage.setItem(KEY(page), JSON.stringify({ w: Math.round(w), h: Math.round(h) }));
  } catch {
    /* ignore */
  }
}

/** 按状态（clipboard / infocard_narrow / infocard_wide）读写拖拽微调尺寸 */
export const loadSizeState = (state: SizeState): WinSize | null => loadTunedSize(state);
export const saveSizeState = (state: SizeState, w: number, h: number): void => saveTunedSize(state, w, h);
