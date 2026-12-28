import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../lib/api";
import "../styles/toast-window.css";

/**
 * 悬浮提示（独立透明窗口）。
 * 保持现有窗口尺寸（360×112），使用半透明深灰圆角卡片与居中细线图标 + 白色文案。
 */
export default function ToastWindow() {
  const [msg, setMsg] = useState("");
  const [kind, setKind] = useState("info");
  useEffect(() => {
    document.documentElement.classList.add("toast-window");
    let un: (() => void) | undefined;
    void listen<[string, string, string]>("toast-message", (e) => {
      const [text, k] = e.payload;
      setMsg(text);
      setKind(k || "info");
    }).then((f) => (un = f));
    // 首次事件可能在页面挂载前到达，补读最近一条
    void api
      .getLastToast()
      .then((v) => {
        if (v) {
          setMsg(v[0]);
          setKind(v[1] || "info");
        }
      })
      .catch(() => {});
    return () => {
      un?.();
    };
  }, []);
  if (!msg) return null;
  return (
    <div className={`float-toast ${kind}`}>
      <span className="float-toast-icon" aria-hidden="true">
        {kind === "err" ? (
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
            <path d="M12 7v7" />
            <circle cx="12" cy="17.5" r="0.9" fill="currentColor" stroke="none" />
          </svg>
        ) : kind === "info" ? (
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
            <circle cx="12" cy="6.8" r="0.9" fill="currentColor" stroke="none" />
            <path d="M12 10.5v6.8" />
          </svg>
        ) : (
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 12.6l4.6 4.6L19 7.6" />
          </svg>
        )}
      </span>
      <span className="float-toast-msg">{msg}</span>
    </div>
  );
}
