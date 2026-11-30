import { Layers, Pin, PinOff, Sun, Moon, Settings } from "../lib/phosphor-icons";
import { useI18nStore } from "../store/i18n";
import { useThemeStore } from "../store/theme";
import { useToastStore } from "../store/toast";
import { api } from "../lib/api";
import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

interface Props {
  onCards: () => void;
  onClipboard?: () => void;
  onSettings?: () => void;
  mode: "clipboard" | "cards";
}

export default function TitleBar({ onCards, onClipboard, onSettings, mode }: Props) {
  const t = useI18nStore((s) => s.t);
  const theme = useThemeStore((s) => s.theme);
  const toggleTheme = useThemeStore((s) => s.toggleTheme);
  const push = useToastStore((s) => s.push);
  const [topmost, setTopmost] = useState(false);

  useEffect(() => {
    api.getTopmost().then(setTopmost).catch(() => {});
  }, []);

  const toggleTop = async () => {
    try {
      const on = await api.toggleTopmost();
      setTopmost(on);
    } catch (e) {
      push(String(e), "err", "topmost");
    }
  };

  const isDark = theme === "dark";
  const onBarMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as Element).closest("button, .titlebar-brand")) return;
    void getCurrentWindow().startDragging();
  };

  return (
    <div className="titlebar" onMouseDown={onBarMouseDown}>
      <div
        className="titlebar-brand"
        onClick={() => {
          if (mode === "cards") onClipboard?.();
          else onCards();
        }}
        title={mode === "cards" ? t("appTitle") : t("infoCards")}
        style={{ cursor: "pointer" }}
      >
        <span className="titlebar-name">
          {mode === "cards" ? "InfoCard " + t("infoCards") : "InfoCard " + t("appTitle")}
        </span>
      </div>
      <div className="titlebar-actions">
        <button
          className={`icon-btn tb-layers ${mode === "cards" ? "active" : ""}`}
          title={t("infoCards")}
          onClick={() => (mode === "cards" ? onClipboard?.() : onCards())}
        >
          <Layers size={15} />
        </button>
        <button
          className={`icon-btn tb-pin ${topmost ? "active" : ""}`}
          title={topmost ? t("unpinTopmost") : t("topmost")}
          onClick={() => void toggleTop()}
        >
          {topmost ? <Pin size={15} /> : <PinOff size={15} />}
        </button>
        <button
          className="icon-btn tb-theme"
          title={isDark ? "切换到明亮主题" : "切换到暗色主题"}
          onClick={toggleTheme}
        >
          {isDark ? <Sun size={15} /> : <Moon size={15} />}
        </button>
        {onSettings && (
          <button className="icon-btn tb-settings" title={t("settings")} onClick={onSettings}>
            <Settings size={15} />
          </button>
        )}
      </div>
    </div>
  );
}
