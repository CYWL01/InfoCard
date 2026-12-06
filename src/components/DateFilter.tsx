import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Calendar, ChevronLeft, ChevronRight } from "../lib/phosphor-icons";
import { api } from "../lib/api";
import { useI18nStore } from "../store/i18n";
import { useClipboardStore } from "../store/clipboard";

/* =========================================================================
   剪贴板日期筛选
   - 入口在 FilterChips 里，和类型/置顶/敏感筛选组合使用；
   - 面板只突出“有记录”的日期并显示当日数量（数据来自后端 history_days 聚合）；
   - 区间为本地日界毫秒时间戳，含开始/结束当天（00:00:00.000 ~ 23:59:59.999）；
   - 支持反选（先点较晚日期，再点更早日期会交换首尾）、清除、应用。
   ========================================================================= */

const pad2 = (n: number) => String(n).padStart(2, "0");

/** 毫秒时间戳 → 本地日期 key（YYYY-MM-DD） */
function dayKeyOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseKey(key: string): { y: number; m: number; d: number } {
  const [y, m, d] = key.split("-").map(Number);
  return { y, m: m - 1, d };
}

/** 本地日界：当天 00:00:00.000 */
function startOfDay(key: string): number {
  const { y, m, d } = parseKey(key);
  return new Date(y, m, d, 0, 0, 0, 0).getTime();
}

/** 本地日界：当天 23:59:59.999（含首尾） */
function endOfDay(key: string): number {
  const { y, m, d } = parseKey(key);
  return new Date(y, m, d, 23, 59, 59, 999).getTime();
}

function formatDay(ms: number): string {
  return new Date(ms).toLocaleDateString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
  });
}

function formatFullDay(key: string): string {
  const { y, m, d } = parseKey(key);
  return new Date(y, m, d).toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

interface Cell {
  key: string;
  day: number;
}

const WEEKDAYS_ZH = ["一", "二", "三", "四", "五", "六", "日"];

export default function DateFilter() {
  const t = useI18nStore((s) => s.t);
  const dateFrom = useClipboardStore((s) => s.dateFrom);
  const dateTo = useClipboardStore((s) => s.dateTo);
  const setDateRange = useClipboardStore((s) => s.setDateRange);
  const clearDateRange = useClipboardStore((s) => s.clearDateRange);
  const stashMode = useClipboardStore((s) => s.stashMode);

  const [open, setOpen] = useState(false);
  const [days, setDays] = useState<Map<string, number> | null>(null);
  const [loading, setLoading] = useState(false);
  const [view, setView] = useState(() => {
    const now = new Date();
    return { y: now.getFullYear(), m: now.getMonth() };
  });
  const [draftStart, setDraftStart] = useState<string | null>(null);
  const [draftEnd, setDraftEnd] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [panelPos, setPanelPos] = useState<{
    left: number;
    top: number;
    width: number;
    maxHeight: number;
  } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** 打开面板时只自动定位一次月份，避免用户翻月后被数据加载覆盖 */
  const viewPinnedRef = useRef(false);

  const active = dateFrom != null;

  const summary = useMemo(() => {
    if (dateFrom == null) return "";
    const from = formatDay(dateFrom);
    const to = formatDay(dateTo ?? dateFrom);
    return from === to ? from : t("dateRangeLabel", { a: from, b: to });
  }, [dateFrom, dateTo, t]);

  /** 历史数据的最早/最晚日期（history_days 已按升序返回） */
  const historyRange = useMemo(() => {
    if (!days || days.size === 0) return null;
    const keys = [...days.keys()].sort();
    return { from: keys[0], to: keys[keys.length - 1] };
  }, [days]);

  const jumpToMonthOf = useCallback((key: string | null | undefined) => {
    if (!key) return;
    const { y, m } = parseKey(key);
    setView({ y, m });
  }, []);

  const openPanel = useCallback(() => {
    setDraftStart(dateFrom != null ? dayKeyOf(dateFrom) : null);
    setDraftEnd(dateTo != null ? dayKeyOf(dateTo) : null);
    setHover(null);
    viewPinnedRef.current = false;
    if (dateFrom != null) jumpToMonthOf(dayKeyOf(dateFrom));
    setOpen(true);
  }, [dateFrom, dateTo, jumpToMonthOf]);

  /** 面板始终展开在筛选栏下方，并在窗口内水平居中 */
  const placePanel = useCallback(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const anchor = (wrap.closest(".filter-row") as HTMLElement | null) ?? wrap;
    const r = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.round(Math.max(160, Math.min(320, vw - 16)));
    const left = Math.round(Math.min(Math.max((vw - width) / 2, 8), Math.max(8, vw - width - 8)));
    let top = Math.round(r.bottom + 8);
    let maxHeight = Math.round(vh - top - 12);
    // 极矮窗口：优先保证面板可用，必要时上移并限制高度
    if (maxHeight < 240) {
      maxHeight = Math.max(120, Math.min(240, vh - 24));
      top = Math.max(8, vh - maxHeight - 12);
    }
    setPanelPos({ left, top, width, maxHeight });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPanelPos(null);
      return;
    }
    placePanel();
    const onMove = () => placePanel();
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    return () => {
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
    };
  }, [open, placePanel]);

  // 打开时拉取历史日期聚合（后端 GROUP BY，不在前端拉全量再统计）
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    // 资料夹源下显示资料夹自己的日期分布，剪贴板源沿用历史聚合
    const loadDays = stashMode ? api.stashHistoryDays() : api.getHistoryDays();
    loadDays
      .then((list) => {
        if (cancelled) return;
        setDays(new Map(list));
        if (!viewPinnedRef.current) {
          // 无已选区间时定位到最近有记录的一天，减少翻月
          const fallback = list.length ? list[list.length - 1][0] : null;
          jumpToMonthOf(dateTo != null ? dayKeyOf(dateTo) : dateFrom != null ? dayKeyOf(dateFrom) : fallback);
          viewPinnedRef.current = true;
        }
      })
      .catch(() => {
        if (!cancelled) setDays(new Map());
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, dateFrom, dateTo, jumpToMonthOf, stashMode]);

  // 外点 / Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const cells = useMemo<Cell[]>(() => {
    const first = new Date(view.y, view.m, 1);
    const offset = (first.getDay() + 6) % 7; // 周一开头
    const dim = new Date(view.y, view.m + 1, 0).getDate();
    const out: Cell[] = [];
    for (let i = 0; i < offset; i++) {
      // 用 0 占位交给渲染层跳过
      out.push({ key: "", day: 0 });
    }
    for (let d = 1; d <= dim; d++) {
      out.push({ key: `${view.y}-${pad2(view.m + 1)}-${pad2(d)}`, day: d });
    }
    while (out.length % 7 !== 0) out.push({ key: "", day: 0 });
    // 固定 6 行（42 格）：切换月份时面板尺寸不跳动
    while (out.length < 42) out.push({ key: "", day: 0 });
    return out;
  }, [view]);

  const rangeEnd = useMemo(() => {
    if (draftEnd) return draftEnd;
    if (draftStart && hover && hover >= draftStart) return hover;
    return null;
  }, [draftEnd, draftStart, hover]);

  const pick = (key: string) => {
    if (!days?.has(key)) return;
    if (!draftStart || draftEnd) {
      // 新一轮选择：先记开始
      setDraftStart(key);
      setDraftEnd(null);
      setHover(null);
      return;
    }
    if (key < draftStart) {
      // 反选：先点较晚日期，再点更早日期 → 交换首尾
      setDraftEnd(draftStart);
      setDraftStart(key);
    } else {
      setDraftEnd(key);
    }
    setHover(null);
  };

  const apply = () => {
    if (!draftStart) return;
    const endKey = draftEnd ?? draftStart;
    setDateRange(startOfDay(draftStart), endOfDay(endKey));
    setOpen(false);
  };

  const clear = () => {
    setDraftStart(null);
    setDraftEnd(null);
    setHover(null);
    clearDateRange();
    setOpen(false);
  };

  const weekdays = WEEKDAYS_ZH;
  const monthLabel = new Date(view.y, view.m, 1).toLocaleDateString(
    "zh-CN",
    { year: "numeric", month: "long" },
  );

  const shiftMonth = (delta: number) => {
    setView((v) => {
      const d = new Date(v.y, v.m + delta, 1);
      return { y: d.getFullYear(), m: d.getMonth() };
    });
    viewPinnedRef.current = true;
  };

  const draftText = draftStart
    ? draftEnd
      ? t("dateRangeLabel", { a: formatDay(startOfDay(draftStart)), b: formatDay(startOfDay(draftEnd)) })
      : formatDay(startOfDay(draftStart))
    : "";

  return (
    <div className="date-filter" ref={wrapRef}>
      <button
        type="button"
        className={`chip date-chip${active ? " active" : ""}`}
        onClick={() => (open ? setOpen(false) : openPanel())}
        title={t("dateFilter")}
        aria-expanded={open}
      >
        <Calendar size={12} />
        {t("dateFilter")}
        {active && summary ? <span className="date-chip-value">{summary}</span> : null}
      </button>

      {open && (
        <div
          ref={panelRef}
          className="date-panel"
          role="dialog"
          aria-label={t("dateFilter")}
          style={{
            left: panelPos?.left ?? 0,
            top: panelPos?.top ?? 0,
            width: panelPos?.width ?? 320,
            maxHeight: panelPos?.maxHeight,
            visibility: panelPos ? "visible" : "hidden",
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="date-panel-head">
            <button type="button" className="date-nav" onClick={() => shiftMonth(-1)} aria-label="previous month">
              <ChevronLeft size={14} />
            </button>
            <span className="date-month">{monthLabel}</span>
            <button type="button" className="date-nav" onClick={() => shiftMonth(1)} aria-label="next month">
              <ChevronRight size={14} />
            </button>
          </div>

          <div className="date-week" aria-hidden="true">
            {weekdays.map((w) => (
              <span key={w} className="date-week-label">
                {w}
              </span>
            ))}
          </div>

          <div className="date-grid">
            {cells.map((c, idx) => {
              if (!c.key) return <span key={`blank-${idx}`} className="date-cell blank" aria-hidden="true" />;
              const count = days?.get(c.key) ?? 0;
              const disabled = count <= 0 || loading;
              const isStart = draftStart === c.key;
              const isEnd = draftEnd === c.key;
              const inRange =
                !!draftStart && !!rangeEnd && c.key >= draftStart && c.key <= rangeEnd;
              return (
                <button
                  key={c.key}
                  type="button"
                  className={[
                    "date-cell",
                    disabled ? "empty" : "has-data",
                    inRange ? "in-range" : "",
                    isStart || isEnd ? "edge" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  disabled={disabled}
                  onClick={() => pick(c.key)}
                  onMouseEnter={() => {
                    if (draftStart && !draftEnd) setHover(c.key);
                  }}
                  onMouseLeave={() => setHover(null)}
                  aria-label={`${c.key}${count > 0 ? ` (${count})` : ""}`}
                  aria-pressed={isStart || isEnd}
                >
                  <span className="date-cell-day">{c.day}</span>
                  {count > 0 && <span className="date-cell-count">{count > 99 ? "99+" : count}</span>}
                </button>
              );
            })}
          </div>

          <div className="date-history-range" title={historyRange ? `${historyRange.from} ~ ${historyRange.to}` : undefined}>
            {loading
              ? "…"
              : historyRange
                ? t("dateHistoryRange", {
                    a: formatFullDay(historyRange.from),
                    b: formatFullDay(historyRange.to),
                  })
                : t("dateHistoryNone")}
          </div>

          <div className="date-panel-foot">
            <span className={`date-hint${draftText ? " chosen" : ""}`}>
              {loading ? "…" : draftText || t("datePickHint")}
            </span>
            <div className="date-actions">
              <button type="button" className="chip date-clear" onClick={clear} disabled={!active && !draftStart}>
                {t("dateClear")}
              </button>
              <button type="button" className="chip date-apply" onClick={apply} disabled={!draftStart}>
                {t("dateApply")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
