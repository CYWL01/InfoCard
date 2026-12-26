import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useThemeStore } from "./store/theme";
import { useGlassStore } from "./store/glass";
import { useSurfaceStore } from "./store/surface";
import { useEditorPrefsStore } from "./store/editorPrefs";
import { api } from "./lib/api";
import "./styles/fonts.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/animations.css";
import "./styles/pages.css";
import "./styles/glass-surfaces.css";
import "./styles/glass-system.css";
import "./styles/controls.css";
import "./styles/glass-clear.css";
import "./styles/readability.css";
import "./styles/cardpage-surface.css";
import "./styles/filterbar-unify.css";
import "./styles/solid-skin.css";
import "./styles/editor-readability.css";
import "./styles/polish.css";
import "./styles/surface-parity.css";

// 首屏写入主题（含 ic_skin → ic_theme 迁移），避免挂载前无配色
try {
  const st = useThemeStore.getState();
  document.documentElement.setAttribute("data-theme", st.theme);
  document.documentElement.setAttribute("data-palette", st.palette === "custom" ? "liquid" : st.palette);
  document.documentElement.setAttribute("data-logo", st.logoColor);
  document.documentElement.setAttribute("data-glass", useGlassStore.getState().skin);
  document.documentElement.setAttribute("data-surface", useSurfaceStore.getState().surface);
  document.documentElement.setAttribute("data-show-line-numbers", useEditorPrefsStore.getState().showLineNumbers ? "true" : "false");
} catch {
  /* ignore */
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);

// 首帧渲染后拆掉 index.html 里的启动占位，避免它压在新界面上
requestAnimationFrame(() => {
  const splash = document.getElementById("boot-splash");
  if (splash) splash.remove();
});

// 启动兜底：确保主窗在 Tauri IPC/托盘就绪后套用当前配色的窗口、托盘和快捷方式图标。
try {
  const runIcon = (attempt: number) => {
    void api.setAppIcon(useThemeStore.getState().palette).catch(() => {
      if (attempt < 4) window.setTimeout(() => runIcon(attempt + 1), 900);
    });
  };
  // 任意窗口先就绪就先应用；后端按配色去重，只完整更新一次快捷方式
  window.setTimeout(() => runIcon(0), 900);
} catch {
  /* ignore */
}
