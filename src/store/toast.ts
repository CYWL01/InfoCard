import { create } from "zustand";
import { api } from "../lib/api";

export type ToastKind = "ok" | "err" | "info";

export interface Toast {
  id: number;
  kind: ToastKind;
  msg: string;
  tag?: string;
}

interface ToastState {
  toasts: Toast[];
  push: (msg: string, kind?: ToastKind, tag?: string) => void;
  remove: (id: number) => void;
}

/** 所有提示由主窗外侧的独立 toast 窗口显示，不再占用主界面。 */
export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  push: (msg, kind = "ok") => {
    void api.showToast(msg, kind).catch(() => {});
  },
  remove: () => set({ toasts: [] }),
}));
