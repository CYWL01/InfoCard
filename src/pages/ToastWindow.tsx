import { useEffect, useState } from "react";
import type { CSSProperties } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, toLocalUrl } from "../lib/api";
import "../styles/toast-window.css";

/**
 * 悬浮提示（独立透明窗口）。
 *
 * 透明窗口的 backdrop-filter 采不到桌面像素，所以后端在显示前先抓一小块屏幕
 * 当底图（bg），这里用「底图 + 大模糊 + 中性遮罩」合成真玻璃观感。
 */
export default function ToastWindow() {
  const [msg, setMsg] = useState("");
  const [kind, setKind] = useState("info");
  const [bg, setBg] = useState("");
  useEffect(() => {
    document.documentElement.classList.add("toast-window");
    let un: (() => void) | undefined;
    void listen<[string, string, string]>("toast-message", (e) => {
      const [text, k, image] = e.payload;
      setMsg(text);
      setKind(k || "info");
      if (image) setBg(image);
    }).then((f) => (un = f));
    // 首次事件可能在页面挂载前到达，补读最近一条（不含底图，退化为中性玻璃）
    void api
      .getLastToast()
      .then((v) => {
        if (v) {
          setMsg(v[0]);
          setKind(v[1] || "info");
        }
      })
      .catch(() => {});
    // 不再轮询：toast-message 事件已覆盖运行时推送，挂载时补读一次兜底。
    return () => {
      un?.();
    };
  }, []);
  if (!msg) return null;
  return (
    <div
      className={`float-toast ${kind}${bg ? " has-bg" : ""}`}
      style={bg ? ({ "--toast-bg": `url("${toLocalUrl(bg)}")` } as CSSProperties) : undefined}
    >
      <span className="float-toast-dot" />
      <span className="float-toast-msg">{msg}</span>
    </div>
  );
}
