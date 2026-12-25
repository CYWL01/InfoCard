import { create } from "zustand";

/**
 * 编辑器显示偏好（2026-11-28）：行号开关。
 * 唯一入口 html[data-show-line-numbers]，由 App.tsx 在主题 effect 中写入；
 * editor-readability.css 据此显示 / 隐藏排版视图的块行号。
 * 默认开启（沿用现有行为），读不到一律按开启处理。
 */
const KEY = "ic_show_line_numbers";
/** 公式图片兜底开关：关闭后 align/gather 导出为 OMML/LaTeX 文本，不插图片 */
const MATH_IMG_KEY = "ic_math_image_fallback";

export function resolveShowLineNumbers(): boolean {
  try {
    // 默认值改为「开启」：清掉历史遗留的关闭标记，只做一次
    const MIGRATED = "ic_linenum_default_on";
    if (localStorage.getItem(MIGRATED) !== "1") {
      localStorage.removeItem(KEY);
      localStorage.setItem(MIGRATED, "1");
    }
    return localStorage.getItem(KEY) !== "false";
  } catch {
    return true;
  }
}

export function resolveMathImageFallback(): boolean {
  try {
    return localStorage.getItem(MATH_IMG_KEY) !== "false";
  } catch {
    return true;
  }
}

interface EditorPrefsState {
  showLineNumbers: boolean;
  mathImageFallback: boolean;
  setShowLineNumbers: (v: boolean) => void;
  setMathImageFallback: (v: boolean) => void;
  hydrate: () => void;
}

export const useEditorPrefsStore = create<EditorPrefsState>((set) => ({
  showLineNumbers: resolveShowLineNumbers(),
  mathImageFallback: resolveMathImageFallback(),
  setShowLineNumbers: (v) => {
    try {
      localStorage.setItem(KEY, v ? "true" : "false");
    } catch {
      /* ignore */
    }
    set({ showLineNumbers: v });
  },
  setMathImageFallback: (v) => {
    try {
      localStorage.setItem(MATH_IMG_KEY, v ? "true" : "false");
    } catch {
      /* ignore */
    }
    set({ mathImageFallback: v });
  },
  hydrate: () => set({
    showLineNumbers: resolveShowLineNumbers(),
    mathImageFallback: resolveMathImageFallback(),
  }),
}));
