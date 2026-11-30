import { create } from "zustand";

export type Page = "clipboard" | "infocard";
export type InfoLayout = "narrow" | "wide";

interface WindowState {
  page: Page;
  setPage: (p: Page) => void;
  /** 信息卡片页布局（窄列 / 宽版），供尺寸恢复与拖拽微调按 state 细分 */
  infoLayout: InfoLayout;
  setInfoLayout: (l: InfoLayout) => void;
}

export const useWindowState = create<WindowState>((set) => ({
  page: "clipboard",
  setPage: (p) => set({ page: p }),
  infoLayout: "narrow",
  setInfoLayout: (l) => set({ infoLayout: l }),
}));