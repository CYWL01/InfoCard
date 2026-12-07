import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../../lib/api";
import "../../styles/pin.css";

/**
 * 贴图右键菜单（独立置顶透明窗 pin-menu）。
 * 菜单不再属于贴图 WebView，因此会永远盖在贴图之上；具体操作通过后端命令回投给目标贴图。
 *
 * 关键：动作一律走 api.pinMenuAction（后端 emit_to），不用前端跨窗 emitTo —— WebView2 下
 * 跨窗 emit 会偶发丢失且错误被吞，表现为“点菜单没反应/卡住”。target 也以 invoke 取值为准，
 * pin-menu-open 事件只作为 info 快速刷新通道。
 */
export default function PinMenuPage() {
  const [label, setLabel] = useState<string>("");
  const [opacity, setOpacity] = useState(1);

  const close = useCallback(() => {
    void api.closePinMenu();
  }, []);

  /** 每次动作前重新取 target，避免挂载时 event 丢失导致目标为空。返回是否有效。 */
  const refreshTarget = useCallback(async (): Promise<string> => {
    try {
      const t = await api.pinMenuTarget();
      if (t) setLabel(t);
      return t ?? "";
    } catch {
      return "";
    }
  }, []);

  /** 动作走后端精确投递；投递完再关菜单（贴图窗收到后会幂等再关一次）。 */
  const dispatch = useCallback(
    (action: string, extra: { tool?: string; value?: number } = {}) => {
      void (async () => {
        const target = await refreshTarget();
        if (!target) {
          close();
          return;
        }
        try {
          await api.pinMenuAction(action, extra.tool, extra.value);
        } finally {
          close();
        }
      })();
    },
    [refreshTarget, close],
  );

  const load = useCallback(async (next: string) => {
    if (!next) return;
    setLabel(next);
    const saved = Number(localStorage.getItem(`ic_pin_opacity_${next}`));
    setOpacity(Number.isFinite(saved) && saved >= 0 && saved <= 1 ? saved : 1);
  }, []);

  // 透明窗口根样式；target 以 invoke 取值为准，事件仅作 info 快速刷新。
  useEffect(() => {
    document.documentElement.classList.add("pin-window");
    let alive = true;
    let unlisten: (() => void) | undefined;
    void api
      .pinMenuTarget()
      .then((v) => (alive ? load(v ?? "") : undefined))
      .catch(() => {});
    void listen<string>("pin-menu-open", (e) => {
      if (alive) void load(e.payload);
    }).then((f) => {
      if (alive) unlisten = f;
      else f();
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      alive = false;
      unlisten?.();
      window.removeEventListener("keydown", onKey);
      document.documentElement.classList.remove("pin-window");
    };
  }, [load, close]);

  const runCopy = async () => {
    const target = await refreshTarget();
    if (target) await api.copyPinImage(target).catch(() => false);
    close();
  };

  const runSave = async () => {
    const target = await refreshTarget();
    if (target) await api.savePinImage(target).catch(() => "");
    close();
  };

  /**
   * 透明度滑块：连续调节期间菜单必须保持打开，所以不走会在 finally 里 close() 的
   * 通用 dispatch，直接投递动作即可（贴图端也会对 opacity 跳过关闭）。
   */
  const changeOpacity = (value: number) => {
    setOpacity(value);
    if (!label) return;
    localStorage.setItem(`ic_pin_opacity_${label}`, String(value));
    void api.pinMenuAction("opacity", undefined, value).catch(() => {});
  };

  const closeAll = async () => {
    await api.closeAllPins().catch(() => {});
    close();
  };

  const closePin = async () => {
    const target = await refreshTarget();
    if (target) await api.closePin(target).catch(() => {});
    close();
  };

  return (
    <div className="pin-menu-host" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="pin-menu" role="menu" aria-label="贴图操作">
        <button type="button" role="menuitem" onClick={() => void runCopy()}>复制</button>
        <button type="button" role="menuitem" onClick={() => void runSave()}>保存为 PNG</button>
        <div className="pin-menu-sep" />
        <button type="button" role="menuitem" onClick={() => dispatch("annotate", { tool: "select" })}>
          标注
        </button>
        <button type="button" role="menuitem" onClick={() => dispatch("annotate", { tool: "watermark" })}>
          水印
        </button>
        <button type="button" role="menuitem" onClick={() => dispatch("ocr-open")}>
          OCR 识别
        </button>
        <button type="button" role="menuitem" onClick={() => dispatch("translate")}>
          翻译
        </button>
        <div className="pin-menu-sep" />
        <div className="pin-menu-head">
          透明度
          <span className="pin-menu-opacity-val">{Math.round(opacity * 100)}%</span>
        </div>
        <div className="pin-menu-slider">
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={Math.round(opacity * 100)}
            aria-label="透明度"
            onChange={(e) => changeOpacity(Number(e.target.value) / 100)}
          />
        </div>
        <div className="pin-menu-sep" />
        <button type="button" role="menuitem" onClick={() => void closeAll()}>关闭所有贴图</button>
        <button type="button" role="menuitem" className="danger" onClick={() => void closePin()}>关闭</button>
      </div>
    </div>
  );
}
