import { Layers, Pin, PinOff, Sun, Moon, Settings } from "../lib/phosphor-icons";
import { useI18nStore } from "../store/i18n";
import { useThemeStore } from "../store/theme";
import { useToastStore } from "../store/toast";
import { api } from "../lib/api";
import BrandMark from "./BrandMark";
import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

interface Props {
  onCards: () => void;
  onClipboard?: () => void;
  onSettings?: () => void;
  /** clipboard = 剪贴板历史；stash = 资料夹；cards = 信息卡片 */
  mode: "clipboard" | "cards" | "stash";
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
  // 标题随页签走：资料夹 / 剪贴板 / 信息卡片
  const titleText =
    mode === "cards"
      ? "InfoCard " + t("infoCards")
      : mode === "stash"
        ? "InfoCard 资料夹"
        : "InfoCard " + t("appTitle");
  const onBarMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as Element).closest("button, .titlebar-brand")) return;
    // 先向后端登记“正在拖动”保护（拖动期间系统焦点会短暂离开主窗，不能触发失焦隐藏），
    // 登记完成后再启动原生拖动；后端在鼠标左键松开后自动解除保护。
    void api
      .beginMainDrag()
      .catch(() => {})
      .finally(() => {
        void getCurrentWindow().startDragging();
      });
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
        <BrandMark size={18} className="titlebar-mark" />
        <span className="titlebar-name">{titleText}</span>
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
