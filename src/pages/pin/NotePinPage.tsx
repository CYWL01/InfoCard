/**
 * 文字贴图（无窗口迷你编辑器）——窗口 label = "pin-note-<n>"。
 *
 * 与图片贴图共用同一套透明置顶 pin 窗口 / pin_store / 隐藏显示 / 右键菜单；
 * 但内容不是图片，而是可点击、可编辑的真实文本：
 * - 浏览态：链接可点击（打开默认浏览器），文字可选中复制；
 * - 编辑态：双击正文或点铅笔，原地变为多行输入；自动保存（防抖 500ms + 失焦兜底），
 *   回写原剪贴板条目并更新 pin_store；Esc 退出编辑态（保存），非编辑态 Esc 关闭贴图；
 * - 可拖动（顶部握把）、可拖右边缘调宽度、高度随内容自适应；右键菜单由 PinMenuPage 精简提供。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { api } from "../../lib/api";
import { extractNoteLinks, exportTextNoteImage } from "../../lib/note-pin";
import { Pencil, Download, FolderOpen, X, Check } from "../../lib/phosphor-icons";
import type { PinBounds, PinInfo } from "../../types";
import ExportChoice from "../../components/ExportChoice";
import "../../styles/note-pin.css";

const MIN_W = 220;
const MAX_W = 560;
const AUTOSAVE_MS = 500;

function renderLinkedText(text: string, onOpen: (url: string) => void) {
  const re = /(https?:\/\/|ftp:\/\/)[^\s<>"{}|\\^`\[\]\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi;
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const raw = m[0];
    out.push(
      <a
        key={`lnk-${key++}`}
        href={raw}
        title="在默认浏览器中打开"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onOpen(raw);
        }}
        onDoubleClick={(e) => {
          // 双击链接也进入编辑，而不是打开两次
          e.preventDefault();
        }}
      >
        {raw}
      </a>,
    );
    last = m.index + raw.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.length ? out : text;
}

export default function NotePinPage() {
  const label = useMemo(() => {
    try {
      return getCurrentWindow().label;
    } catch {
      return "";
    }
  }, []);
  const [info, setInfo] = useState<PinInfo | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [text, setText] = useState("");
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [widthPx, setWidthPx] = useState(320);
  const [status, setStatus] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportChoiceOpen, setExportChoiceOpen] = useState(false);
  const [detached, setDetached] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const boundsRef = useRef<PinBounds | null>(null);
  const lastSizeRef = useRef({ w: 0, h: 0 });
  const readyRef = useRef(false);
  const widthRef = useRef(widthPx);
  widthRef.current = widthPx;
  const textRef = useRef("");
  textRef.current = text;
  const draftRef = useRef("");
  draftRef.current = draft;
  const editingRef = useRef(false);
  editingRef.current = editing;
  const entryIdRef = useRef<number | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const saveSeqRef = useRef(0);
  const exportingRef = useRef(false);
  const exportChoiceOpenRef = useRef(false);
  exportChoiceOpenRef.current = exportChoiceOpen;
  const statusTimerRef = useRef<number | null>(null);

  const showStatus = useCallback((msg: string, ms = 2200) => {
    setStatus(msg);
    if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = window.setTimeout(() => setStatus(""), ms);
  }, []);

  /* ---------------- 初始加载 + 透明窗口样式 ---------------- */
  useEffect(() => {
    document.documentElement.classList.add("pin-window");
    let alive = true;
    let unlisten: (() => void) | undefined;
    const tryLoad = async () => {
      try {
        const v = await api.getPinInfo(label);
        if (!alive) return;
        if ((v.kind ?? "image") !== "note") {
          setLoadError(true);
          return;
        }
        setLoadError(false);
        setInfo(v);
        const t = v.text ?? "";
        setText(t);
        setDraft(t);
        entryIdRef.current = v.entry_id ?? null;
        setDetached(!v.entry_id);
      } catch {
        if (alive) setLoadError(true);
      }
    };
    void tryLoad();
    void listen("pin-attached", () => void tryLoad()).then((f) => {
      if (alive) unlisten = f;
      else f();
    });
    return () => {
      alive = false;
      unlisten?.();
      document.documentElement.classList.remove("pin-window");
      if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    };
  }, [label]);

  /* ---------------- 窗口几何：宽度状态 + 内容高度自适应 ---------------- */
  const syncBounds = useCallback(() => {
    if (!label) return;
    const el = rootRef.current;
    if (!el) return;
    const b = boundsRef.current;
    if (!b) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = el.getBoundingClientRect();
    const w = Math.round(Math.max(MIN_W, widthRef.current) * dpr);
    const h = Math.round(Math.max(40, rect.height) * dpr);
    if (Math.abs(w - lastSizeRef.current.w) < 1 && Math.abs(h - lastSizeRef.current.h) < 1) return;
    lastSizeRef.current = { w, h };
    const next: PinBounds = { x: b.x, y: b.y, width: w, height: h };
    boundsRef.current = next;
    void api
      .setPinBounds(label, next)
      .then(() => {
        if (!readyRef.current) {
          readyRef.current = true;
          void api.pinReady(label).catch(() => {});
        }
      })
      .catch(() => {
        if (!readyRef.current) {
          readyRef.current = true;
          void api.pinReady(label).catch(() => {});
        }
      });
  }, [label]);

  useEffect(() => {
    if (!info || !label) return;
    let alive = true;
    const start = async () => {
      try {
        const b = await api.getPinBounds(label);
        if (!alive) return;
        boundsRef.current = b;
      } catch {
        /* ignore */
      }
      requestAnimationFrame(syncBounds);
    };
    void start();
    const el = rootRef.current;
    let ro: ResizeObserver | undefined;
    if (el && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        // 高度随内容/宽度变化 → 同步窗口尺寸（位置保持不变）
        requestAnimationFrame(syncBounds);
      });
      ro.observe(el);
    }
    return () => {
      alive = false;
      ro?.disconnect();
    };
  }, [info, label, syncBounds]);

  /* ---------------- 编辑 / 自动保存 ---------------- */
  const saveNow = useCallback(
    async (value: string, notify = false) => {
      const seq = ++saveSeqRef.current;
      try {
        const newId = await api.savePinNote(label, value);
        if (seq !== saveSeqRef.current) return true;
        entryIdRef.current = newId;
        if (newId == null) setDetached(true);
        else setDetached(false);
        if (notify) showStatus("已保存", 1200);
        return true;
      } catch (e) {
        showStatus("保存失败：" + String(e).replace(/^Error:\s*/, ""), 3200);
        return false;
      }
    },
    [label, showStatus],
  );

  const scheduleSave = useCallback(
    (value: string) => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        void saveNow(value, false);
      }, AUTOSAVE_MS);
    },
    [saveNow],
  );

  const startEdit = useCallback(() => {
    if (editingRef.current) return;
    void api.closePinMenu().catch(() => {});
    setDraft(textRef.current);
    draftRef.current = textRef.current;
    editingRef.current = true;
    setEditing(true);
  }, []);

  const finishEdit = useCallback(async () => {
    if (!editingRef.current) return;
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    editingRef.current = false;
    setEditing(false);
    const value = draftRef.current;
    setText(value);
    textRef.current = value;
    await saveNow(value, true);
  }, [saveNow]);

  const finishEditRef = useRef(finishEdit);
  finishEditRef.current = finishEdit;
  const exportRef = useRef<(watermark?: boolean) => Promise<void>>(async () => {});
  const startEditRef = useRef(startEdit);
  startEditRef.current = startEdit;

  // textarea 高度跟随内容（并触发外层 ResizeObserver 同步窗口高度）
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!editing || !ta) return;
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight}px`;
  }, [draft, editing, widthPx]);

  // 进入编辑：聚焦并把光标放到末尾
  useEffect(() => {
    if (!editing) return;
    const ta = taRef.current;
    if (!ta) return;
    const id = requestAnimationFrame(() => {
      ta.focus();
      const len = ta.value.length;
      try {
        ta.setSelectionRange(len, len);
      } catch {
        /* ignore */
      }
    });
    return () => cancelAnimationFrame(id);
  }, [editing]);

  /* ---------------- 导出带水印图片 ---------------- */
  const exportImage = useCallback(async (watermark = true) => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    try {
      const value = editingRef.current ? draftRef.current : textRef.current;
      const path = await exportTextNoteImage(value, watermark);
      showStatus(`已导出${watermark ? "带水印" : "无水印"}图片：${path}`, 3200);
    } catch (e) {
      showStatus("导出失败：" + String(e).replace(/^Error:\s*/, ""), 3200);
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  }, [showStatus]);
  exportRef.current = exportImage;

  const openLink = useCallback((url: string) => {
    void api.openUrl(url).catch((e) => showStatus("打开链接失败：" + String(e), 2600));
  }, [showStatus]);

  /* ---------------- 右键菜单动作（由独立 pin-menu 窗投递） ---------------- */
  useEffect(() => {
    let alive = true;
    let un: (() => void) | undefined;
    void listen<{ action: string; tool?: string | null; value?: number | null }>("pin-menu-action", (e) => {
      if (!alive) return;
      const a = e.payload?.action;
      if (a === "edit") {
        startEditRef.current();
      } else if (a === "open-link") {
        const cur = editingRef.current ? draftRef.current : textRef.current;
        const links = extractNoteLinks(cur);
        if (links[0]) openLink(links[0]);
      } else if (a === "export-image") {
        void exportRef.current(e.payload?.value !== 0);
      }
    }).then((f) => {
      if (alive) un = f;
      else f();
    });
    return () => {
      alive = false;
      un?.();
    };
  }, [openLink]);

  // Esc：编辑态 → 退出并保存；浏览态 → 关闭贴图（与图片贴图一致的 Esc 关闭）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (exportChoiceOpenRef.current) return; // 导出选择弹层自己处理 Esc
      if (editingRef.current) {
        e.preventDefault();
        e.stopPropagation();
        void finishEditRef.current();
      } else {
        void api.closePin(label).catch(() => {});
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [label]);

  /* ---------------- 拖动（顶部握把） ---------------- */
  const startDrag = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    void api.closePinMenu().catch(() => {});
    const target = e.currentTarget as HTMLElement;
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const startX = e.screenX;
    const startY = e.screenY;
    let start = boundsRef.current;
    let raf = 0;
    let last: PinBounds | null = null;
    const onMove = (ev: PointerEvent) => {
      if (!start) return;
      const dpr = window.devicePixelRatio || 1;
      const dx = (ev.screenX - startX) * dpr;
      const dy = (ev.screenY - startY) * dpr;
      last = { x: start.x + dx, y: start.y + dy, width: start.width, height: start.height };
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (last) {
            boundsRef.current = last;
            void api.setPinBounds(label, last).catch(() => {});
          }
        });
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (raf) cancelAnimationFrame(raf);
      if (last) {
        boundsRef.current = last;
        void api.setPinBounds(label, last).catch(() => {});
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    void (async () => {
      if (!start) {
        try {
          start = await api.getPinBounds(label);
          boundsRef.current = start;
          if (last == null) last = start;
        } catch {
          /* ignore */
        }
      }
    })();
  };

  /* ---------------- 拖右边缘调宽度 ---------------- */
  const startResize = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget as HTMLElement;
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const startX = e.screenX;
    const startW = widthRef.current;
    const onMove = (ev: PointerEvent) => {
      const next = Math.min(MAX_W, Math.max(MIN_W, Math.round(startW + (ev.screenX - startX))));
      if (next !== widthRef.current) {
        widthRef.current = next;
        setWidthPx(next);
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const closePin = () => {
    void api.closePinMenu().catch(() => {});
    void api.closePin(label).catch(() => {});
  };

  const openExportFolder = async () => {
    try {
      const p = await api.openExportDir();
      showStatus(`已打开导出文件夹：${p}`, 2600);
    } catch (e) {
      showStatus("打开导出文件夹失败：" + String(e).replace(/^Error:\s*/, ""), 3200);
    }
  };

  /** 标题栏整条都能拖动：按在工具按钮上时不触发拖动，其余区域（含六点/提示文字）都可以 */
  const onBarPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target && target.closest("button, a, input, textarea, .note-pin-tools")) return;
    startDrag(e);
  };

  const onContextMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // 编辑中打开右键菜单：先把当前草稿立即落盘，避免之后点菜单「关闭」丢掉最后几个字符
    if (editingRef.current) {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      void saveNow(draftRef.current, false);
    }
    void api.closePinMenu().catch(() => {});
    const scale = window.devicePixelRatio || 1;
    void api.openPinMenu(label, e.screenX * scale, e.screenY * scale).catch(() => {});
  };

  const content = text || "";
  const links = useMemo(() => extractNoteLinks(content), [content]);
  const hasLinks = links.length > 0;
  const editingNow = editing;

  return (
    <div
      ref={rootRef}
      className="note-pin-root"
      style={{ width: `${widthPx}px` }}
      onContextMenu={onContextMenu}
      onPointerDown={(e) => {
        if (e.button === 0) void api.closePinMenu().catch(() => {});
      }}
    >
      <div ref={cardRef} className={`note-pin-card${editing ? " is-editing" : ""}`}>
        <div className="note-pin-bar" onPointerDown={onBarPointerDown}>
          <button
            type="button"
            className="note-pin-grip"
            title="按住拖动贴图"
            aria-label="按住拖动贴图"
            onPointerDown={startDrag}
          >
            <svg width="12" height="16" viewBox="0 0 12 16" aria-hidden="true" fill="currentColor">
              <circle cx="3" cy="3" r="1.3" /><circle cx="9" cy="3" r="1.3" />
              <circle cx="3" cy="8" r="1.3" /><circle cx="9" cy="8" r="1.3" />
              <circle cx="3" cy="13" r="1.3" /><circle cx="9" cy="13" r="1.3" />
            </svg>
          </button>
          <span className="note-pin-hint">
            {editingNow ? "编辑中 · 自动保存" : detached ? "独立副本（原条目已删除）" : hasLinks ? "链接可点击 · 双击编辑" : "双击文字编辑"}
          </span>
          <div className="note-pin-tools">
            <button
              type="button"
              className={`note-pin-tool${editingNow ? " is-on" : ""}`}
              title={editingNow ? "完成编辑（Esc）" : "编辑"}
              aria-label={editingNow ? "完成编辑" : "编辑"}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => (editingNow ? void finishEdit() : startEdit())}
            >
              {editingNow ? <Check size={14} /> : <Pencil size={14} />}
            </button>
            <button
              type="button"
              className="note-pin-tool"
              title="导出为图片（可选带水印/不带水印）"
              aria-label="导出为图片"
              disabled={exporting}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setExportChoiceOpen(true)}
            >
              <Download size={14} />
            </button>
            <button
              type="button"
              className="note-pin-tool"
              title="打开导出文件夹（显示真实保存路径）"
              aria-label="打开导出文件夹"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void openExportFolder()}
            >
              <FolderOpen size={14} />
            </button>
            <button
              type="button"
              className="note-pin-tool"
              title="关闭贴图（Esc）"
              aria-label="关闭贴图"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                // 编辑中直接点 × 时先保存草稿再关窗，避免丢失最后不到 500ms 的输入
                if (editingRef.current) {
                  void finishEdit().then(() => closePin());
                } else {
                  closePin();
                }
              }}
            >
              <X size={14} />
            </button>
          </div>
        </div>
        {loadError && !info ? (
          <div className="note-pin-error">文字贴图加载失败<button type="button" className="note-pin-linkbtn" onClick={closePin}>关闭</button></div>
        ) : editing ? (
          <textarea
            ref={taRef}
            className="note-pin-input"
            value={draft}
            spellCheck={false}
            autoFocus
            aria-label="编辑贴图文字"
            onChange={(e) => {
              const v = e.target.value;
              setDraft(v);
              draftRef.current = v;
              scheduleSave(v);
            }}
            onBlur={() => {
              if (editingRef.current) void finishEdit();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                void finishEdit();
              } else if ((e.ctrlKey || e.metaKey) && (e.key === "Enter" || e.key.toLowerCase() === "s")) {
                e.preventDefault();
                e.stopPropagation();
                void finishEdit();
              }
            }}
          />
        ) : (
          <div
            className={`note-pin-content${hasLinks ? " has-links" : ""}`}
            onDoubleClick={(e) => {
              e.stopPropagation();
              startEdit();
            }}
          >
            {content ? renderLinkedText(content, openLink) : <span className="note-pin-empty">（空）</span>}
          </div>
        )}
        {status && <div className="note-pin-status" title={status}>{status}</div>}
      </div>
      <div
        className="note-pin-resize"
        title="拖动调整宽度"
        onPointerDown={startResize}
      />
      <ExportChoice
        open={exportChoiceOpen}
        busy={exporting}
        onClose={() => setExportChoiceOpen(false)}
        onChoose={(wm) => {
          setExportChoiceOpen(false);
          void exportImage(wm);
        }}
      />
    </div>
  );
}
