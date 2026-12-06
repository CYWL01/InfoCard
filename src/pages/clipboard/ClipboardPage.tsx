import { useCallback, useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { RotateCw, Upload } from "../../lib/phosphor-icons";
import TitleBar from "../../components/TitleBar";
import SearchBar from "../../components/SearchBar";
import ScrollJumpButtons from "../../components/ScrollJumpButtons";
import FilterChips from "../../components/FilterChips";
import StashView from "../../components/StashView";
import EntryItem from "../../components/EntryItem";
import EmptyState from "../../components/EmptyState";
import Toasts from "../../components/Toasts";
import { api, onClipboardUpdated } from "../../lib/api";
import { ensureLang } from "../../lib/langModel";
import { useClipboardStore, refreshSettings } from "../../store/clipboard";
import { useI18nStore } from "../../store/i18n";
import { useToastStore } from "../../store/toast";
import type { ClipboardEntry } from "../../types";

export default function ClipboardPage({ onCards }: { onCards: () => void }) {
  const t = useI18nStore((s) => s.t);
  const push = useToastStore((s) => s.push);
  const s = useClipboardStore();
  const parentRef = useRef<HTMLDivElement>(null);
  /** 资料夹列表的滚动容器（上下跳转按钮共用同一组件） */
  const stashScrollRef = useRef<HTMLDivElement | null>(null);
  const [dropping, setDropping] = useState(false);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autohideRef = useRef(s.settings.autohide);
  autohideRef.current = s.settings.autohide;

  const rowEstimator = useCallback((i: number) => {
    const id = s.order[i];
    const e = s.entries[id];
    return e?.kind === "image" ? 190 : 126;
  }, [s.order, s.entries]);

  const virtualizer = useVirtualizer({
    count: s.order.length,
    getScrollElement: () => parentRef.current,
    estimateSize: rowEstimator,
    overscan: 6,
    getItemKey: (i) => s.order[i],
    measureElement: (el) => el.getBoundingClientRect().height,
  });

  // initial load + settings
  useEffect(() => {
    void s.fetch({ reset: true });
    void refreshSettings();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 从设置窗口回到主窗时刷新设置（打码/失焦隐藏/Win+V/OCR 语言即时生效）
  useEffect(() => {
    const onFocus = () => void refreshSettings();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // 事件刷新（审计 A5）：
  // - 新剪贴板条目：列表在顶部时正常 reset（新条目可见）；已向下翻页时走增量首页合并，
  //   保留已加载页与滚动位置（不再每条复制都跳回顶部）。
  // - 编辑器保存/删除/置顶（clipboard-updated）：可能需要整表 reset（删除/改排序），
  //   但先记录 scrollTop、状态落地后再恢复，避免每次保存都丢失浏览位置。
  const newClipboardEvent = useCallback(() => {
    const st = useClipboardStore.getState();
    if (st.loading) return; // 已有 reset 在途（首屏/切换筛选），交给它
    const el = parentRef.current;
    if (!el || el.scrollTop < 80 || st.order.length === 0) {
      void st.fetch({ reset: true });
    } else {
      void st.refreshInPlace();
    }
  }, []);

  useEffect(() => {
    const un = listen("clipboard", () => newClipboardEvent());
    return () => {
      un.then((f) => f());
    };
  }, [newClipboardEvent]);

  const refreshPreservingScroll = useCallback(() => {
    const el = parentRef.current;
    const top = el?.scrollTop ?? 0;
    void useClipboardStore
      .getState()
      .fetch({ reset: true })
      .then((ok) => {
        if (!ok || top <= 0) return;
        // 等虚拟列表按新数据测量完再恢复位置（两帧）
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const cur = parentRef.current;
            if (!cur) return;
            cur.scrollTop = Math.min(top, Math.max(0, cur.scrollHeight - cur.clientHeight));
          }),
        );
      });
  }, []);

  // 编辑器窗保存/删除/置顶后刷新本窗口列表（保留滚动位置）
  useEffect(() => {
    const off = onClipboardUpdated(() => refreshPreservingScroll());
    return off;
  }, [refreshPreservingScroll]);

  // 审计 A4：列表/搜索失败时 toast 一次（错误态本身由下方 banner 常驻 + 重试按钮提供）
  const lastError = useRef<string | null>(null);
  useEffect(() => {
    if (!s.error) {
      lastError.current = null;
      return;
    }
    if (lastError.current === s.error) return;
    lastError.current = s.error;
    push(`${t("loadFailed")}: ${s.error}`, "err");
  }, [s.error, push, t]);

  // 截图完成/失败提示
  useEffect(() => {
    const unDone = listen<string>("shot-done", () => push(t("shotDone")));
    const unErr = listen<string>("shot-error", (e) =>
      push(`${t("shotError")}: ${e.payload}`, "err"),
    );
    return () => {
      void unDone.then((f) => f());
      void unErr.then((f) => f());
    };
  }, [push, t]);

  // native drag-drop
  useEffect(() => {
    const win = getCurrentWindow();
    const un = win.onDragDropEvent((e) => {
      if (e.payload.type === "over") {
        setDropping(true);
      } else if (e.payload.type === "leave") {
        setDropping(false);
      } else if (e.payload.type === "drop") {
        setDropping(false);
        const paths = e.payload.paths;
        if (paths.length) {
          const isStash = useClipboardStore.getState().stashMode;
          if (isStash) {
            // 拖入的图片同样要选「图片类型」：交给资料夹视图的导入弹层处理
            if (paths.some((p) => /\.(png|jpg|jpeg|gif|webp|bmp)$/i.test(p))) {
              window.dispatchEvent(new CustomEvent("ic-stash-import", { detail: { paths } }));
              return;
            }
            api
              .stashAddPaths(paths)
              .then(() => push(t("imported")))
              .catch((err) => push(String(err), "err"));
            return;
          }
          api
            .importFiles(paths)
            .then(() => {
              push(t("imported"));
              useClipboardStore.getState().fetch({ reset: true });
            })
            .catch((err) => push(String(err), "err"));
        }
      }
    });
    return () => {
      un.then((f) => f());
    };
  }, [push, t]);

  // Win+V 固定回剪切板：切换源后把列表滚回顶部（旧位置在新源里没有意义）
  useEffect(() => {
    const onReset = () => {
      const el = parentRef.current;
      if (el) el.scrollTop = 0;
      const s2 = stashScrollRef.current;
      if (s2) s2.scrollTop = 0;
    };
    window.addEventListener("ic-clip-reset-scroll", onReset);
    return () => window.removeEventListener("ic-clip-reset-scroll", onReset);
  }, []);

  // 剪贴板页 Esc：隐藏主窗到托盘（不退出进程）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      void api.hideWindow();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // blur auto-hide (clipboard page only, skip when pinned or dragging)
  useEffect(() => {
    const win = getCurrentWindow();
    let lastMouseDown = 0;
    const onPointerDown = () => { lastMouseDown = Date.now(); };
    const onBlur = () => {
      if (!autohideRef.current) return;
      if (Date.now() - lastMouseDown < 300) return;
      if (blurTimer.current) clearTimeout(blurTimer.current);
      // 先同步挂定时器，pin 检查放到回调里做：
      // 原来 await isAlwaysOnTop() 是一次 IPC 往返，会推迟定时器挂载时机；
      // 500ms → 220ms 让"点别处自动收起"更跟手，仍留足防误触窗口的缓冲。
      blurTimer.current = setTimeout(() => {
        void win.isAlwaysOnTop().then((pinned) => {
          if (pinned) return;
          void api.hideWindow();
        });
      }, 220);
    };
    const onFocus = () => {
      if (blurTimer.current) {
        clearTimeout(blurTimer.current);
        blurTimer.current = null;
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      // 组件卸载（如切到卡片页）时清掉待触发的隐藏定时器，避免窗口莫名消失
      if (blurTimer.current) {
        clearTimeout(blurTimer.current);
        blurTimer.current = null;
      }
    };
  }, []);

  // infinite scroll
  // A2：滚动监听必须在 list-viewport 真正挂载后再绑定——首屏空态/加载中时 ref 为 null，
  // 若只在 mount 时绑定一次，列表稍后渲染出来也永远没有监听（无限滚动失效）。
  // 这里用 order.length>0 作为依赖，列表出现/消失时重新绑定。
  const listMounted = s.order.length > 0;
  useEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    const onScroll = () => {
      const near = el.scrollTop + el.clientHeight >= el.scrollHeight - 120;
      if (near) void useClipboardStore.getState().loadMore();
    };
    el.addEventListener("scroll", onScroll);
    return () => el.removeEventListener("scroll", onScroll);
  }, [listMounted]);

  // 对新粘贴/加载的代码条目用 VS Code 内核补测语言（模型权威，写回 DB）
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const st = useClipboardStore.getState();
      for (const id of st.order) {
        const e = st.entries[id];
        if (e && e.kind.startsWith("code")) void ensureLang(e);
      }
    }, 800);
    return () => window.clearTimeout(timer);
  }, [s.order, s.entries, s.kind, s.q]);

  const items = s.order.map((id) => s.entries[id]).filter(Boolean);
  // 日期筛选也算“有筛选条件”：空态不能显示成“剪贴板还没有内容”
  const hasFilter =
    !!s.q || !!s.kind || s.favoriteOnly || s.dateFrom != null || s.dateTo != null;

  return (
    <div className="clipboard-page">
      <TitleBar
        mode={s.stashMode ? "stash" : "clipboard"}
        onCards={onCards}
        onSettings={() => void api.openSettings()}
      />
      <div className="clipboard-toolbar">
        <div className="search-with-jump">
          <SearchBar />
          {s.stashMode ? (
            <ScrollJumpButtons targetRef={stashScrollRef} />
          ) : (
            <ScrollJumpButtons targetRef={parentRef} />
          )}
        </div>
        <FilterChips />
        {/* 资料夹模式这行不显示：「独立于剪贴板历史」已挪到筛选栏打码按钮右侧 */}
        {!s.stashMode && (
          <div className="result-line">
            <span>{s.loading ? "…" : t("results", { n: s.total, ms: s.elapsedMs })}</span>
          </div>
        )}
      </div>

      {s.stashMode && <StashView scrollRef={stashScrollRef} />}

      {!s.stashMode && s.error && (
        <div className="load-error" role="alert">
          <span className="load-error-text" title={s.error}>
            {t("loadFailed")}: {s.error}
          </span>
          <button className="chip" onClick={() => void s.fetch({ reset: true })}>
            <RotateCw size={12} />
            {t("retry")}
          </button>
        </div>
      )}

      {!s.stashMode && (s.loading && items.length === 0 ? (
        <div className="loading-wrap">
          <span className="spinner" />
        </div>
      ) : items.length === 0 ? (
        // 审计 A4：加载失败时不再显示“剪贴板还没有内容/没有匹配条目”误导文案，
        // 错误态由上方 banner + 重试按钮承担。
        s.error ? null : (
          <EmptyState
            title={s.total === 0 && !hasFilter ? t("empty") : t("noResult")}
            sub={s.total === 0 && !hasFilter ? t("emptySub") : t("noResultSub")}
          />
        )
      ) : (
        <div className="list-viewport" ref={parentRef}>
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }} className="list-virtual">
            {virtualizer.getVirtualItems().map((vi) => {
              const entry = s.entries[vi.key as number];
              if (!entry) return null;
              return (
                <div
                  key={vi.key}
                  ref={virtualizer.measureElement}
                  data-index={vi.index}
                  className="list-slot"
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vi.start}px)`,
                  }}
                >
                  <EntryItem entry={entry} q={s.q} />
                </div>
              );
            })}
          </div>
          {s.loadingMore && (
            <div className="loading-more">
              <span className="spinner" />
            </div>
          )}
        </div>
      ))}

      {dropping && (
        <div className="drop-overlay">
          <Upload size={30} />
          <span>{t("dropHint")}</span>
        </div>
      )}

      <Toasts />
    </div>
  );
}
