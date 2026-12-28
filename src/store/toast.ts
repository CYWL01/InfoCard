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

let fallbackSeq = 0;

/** 所有提示优先由主窗外侧的独立 toast 窗口显示；若 IPC 失败则回落到页内 <Toasts />，确保不丢失反馈。 */
export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  push: (msg, kind = "ok", tag) => {
    void api.showToast(msg, kind).catch(() => {
      const id = ++fallbackSeq;
      set((s) => ({
        toasts: [
          ...(tag ? s.toasts.filter((t) => t.tag !== tag) : s.toasts),
          { id, kind, msg, tag },
        ],
      }));
      window.setTimeout(() => {
        set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
      }, 2400);
    });
  },
  remove: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));
