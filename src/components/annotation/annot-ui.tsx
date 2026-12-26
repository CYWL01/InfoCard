/**
 * 标注器 UI 基件（截图 Alt+Q 覆盖窗 与 贴图右键标注 共用同一份实现）
 * ---------------------------------------------------------------------------
 * 工具坞、属性面板外壳、数值行（滑块 + 手填）、色板、分段控件都只在这里写一次，
 * 样式全部走 components/annotation/annot.css 的 an-* 类与设计令牌。
 * 页面层只保留各自宿主逻辑：截图=取景/长截图，贴图=窗口尺寸/缩放/吸附，
 * 界面差异只允许通过 props（工具列表、按钮插槽、面板标题）表达。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import "./annot.css";
import AnnotIcon, { type AnnotIconName } from "./AnnotIcon";

/* ============================== 工具坞 ============================== */

export function AnnotDock({
  children,
  className = "",
  dockRef,
  onPointerDown,
}: {
  children: ReactNode;
  className?: string;
  dockRef?: Ref<HTMLDivElement>;
  onPointerDown?: (e: ReactPointerEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      ref={dockRef}
      className={`an-scope an-dock${className ? " " + className : ""}`}
      onPointerDown={onPointerDown}
    >
      {children}
    </div>
  );
}

export function AnnotToolButton({
  icon,
  iconSize = 18,
  label,
  active = false,
  disabled = false,
  primary = false,
  danger = false,
  onClick,
  btnRef,
  className = "",
}: {
  icon: AnnotIconName;
  iconSize?: number;
  label: string;
  active?: boolean;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
  onClick?: () => void;
  btnRef?: Ref<HTMLButtonElement>;
  className?: string;
}) {
  const cls = [
    "an-tool",
    active ? "is-active" : "",
    primary ? "is-primary" : "",
    danger ? "is-danger" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      ref={btnRef}
      type="button"
      className={cls}
      title={label}
      aria-label={label}
      aria-pressed={active || undefined}
      disabled={disabled}
      onClick={onClick}
    >
      <AnnotIcon name={icon} size={iconSize} />
    </button>
  );
}

export function AnnotSep() {
  return <span className="an-dock-sep" />;
}

/* ============================== 面板外壳 ============================== */

/**
 * 浮动属性面板：位置由页面给（跟随鼠标 / 停靠在窗口某侧都行），
 * 顶部一条把手可拖动，拖动位移回抛给页面自己保存。
 */
/** 面板尺寸兜底：算位置时先按这些值当外框，真实尺寸拿到后再对齐一次 */
export const PANEL_W = 252;
export const PANEL_H = 320;

/**
 * 把面板放到鼠标旁边，并且**永远完整留在可视区内**：
 * 右边放不开就翻到鼠标左侧，下边放不开就翻到上方，最后再整体钳进边界。
 * 截图与贴图都用这一份，别再各写一套钳制（会出「移一下就没了」）。
 */
export function placePanelNear(
  x: number,
  y: number,
  size: { w: number; h: number } = { w: PANEL_W, h: PANEL_H },
  view: { w: number; h: number } = { w: window.innerWidth, h: window.innerHeight },
): { x: number; y: number } {
  const GAP = 12;
  const OFF = 4;
  const w = Math.min(size.w, Math.max(120, view.w - 8));
  const h = Math.min(size.h, Math.max(120, view.h - 8));
  let left = x + GAP;
  if (left + w > view.w - OFF) left = x - GAP - w;
  if (left < OFF) left = OFF;
  let top = y + GAP;
  if (top + h > view.h - OFF) top = y - GAP - h;
  if (top < OFF) top = OFF;
  return { x: Math.round(left), y: Math.round(top) };
}

export function AnnotPanel({
  title,
  pos,
  onMove,
  onDelete,
  onClose,
  deleteLabel = "删除",
  children,
  panelRef,
  bodyRef,
  hidden = false,
  className = "",
  width,
}: {
  title: ReactNode;
  pos: { x: number; y: number };
  onMove?: (next: { x: number; y: number }) => void;
  onDelete?: () => void;
  /** 右上角关闭按钮：面板一律可关（用户要求「可拖动、可关闭」） */
  onClose?: () => void;
  deleteLabel?: string;
  children: ReactNode;
  panelRef?: Ref<HTMLDivElement>;
  bodyRef?: Ref<HTMLDivElement>;
  hidden?: boolean;
  className?: string;
  width?: number;
}) {
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);

  const onHeadDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button")) return;
    e.stopPropagation();
    e.preventDefault();
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: pos.x, oy: pos.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onHeadMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    onMove?.({ x: d.ox + (e.clientX - d.sx), y: d.oy + (e.clientY - d.sy) });
  };
  const onHeadUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
  };

  const style: CSSProperties = {
    left: pos.x,
    top: pos.y,
    visibility: hidden ? "hidden" : "visible",
    ...(width ? { width } : null),
  };

  return (
    <div
      ref={panelRef}
      className={`an-scope an-float an-panel ${className}`.trim()}
      style={style}
      /* 面板里的任何按下都不能冒泡到画布：否则画布会当成"点了空白"清掉选中，
         选区虚线就没了（用户批注：第一次打开右键面板后虚线就看不见了） */
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.stopPropagation();
        e.preventDefault();
      }}
    >
      <div
        className="an-head"
        title="拖动面板"
        onPointerDown={onHeadDown}
        onPointerMove={onHeadMove}
        onPointerUp={onHeadUp}
        onPointerCancel={onHeadUp}
      >
        <span className="an-grip" aria-hidden="true" />
        <span className="an-title">{title}</span>
        {onDelete && (
          <button
            type="button"
            className="an-btn is-ghost is-danger"
            style={{ height: 22, padding: "0 6px" }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={onDelete}
          >
            {deleteLabel}
          </button>
        )}
        {onClose && (
          <button
            type="button"
            className="an-btn is-ghost an-close"
            title="关闭面板"
            aria-label="关闭面板"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={onClose}
          >
            <AnnotIcon name="x" size={12} />
          </button>
        )}
      </div>
      <div
        ref={bodyRef}
        className="an-body"
        onWheel={(e) => e.stopPropagation()}
        onTouchMove={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}

/* ============================== 字段与数值 ============================== */

export function AnnotField({
  label,
  children,
  off = false,
}: {
  label: ReactNode;
  children: ReactNode;
  off?: boolean;
}) {
  return (
    <div className={`an-field${off ? " is-off" : ""}`}>
      <span className="an-field-label">{label}</span>
      <div className="an-field-ctrl">{children}</div>
    </div>
  );
}

function clamp(v: number, min: number, max: number) {
  return Math.min(max, Math.max(min, v));
}

/**
 * 数值行的核心：滑块 + 数值框（不带标签，方便塞进各处自己的行布局）。
 * - 两者双向同步：滑块快调、数值框精确输入；
 * - 不传 max = “工具本身没有硬上限”（字号/线宽/间距这类）：滑块走**对数行程**，
 *   低段精细（拖一点点只动一点点）、右端有一个明确的度（SLIDER_CAP），
 *   再大的值由数值框直接填 —— 不会再出现“拖一小段数值飙到两千多”或
 *   “滑块头在最左边、数值却是 2154”这种位置与数值对不上的情况。
 */
const SLIDER_CAP = 400;

export function AnnotRangeInput({
  value,
  min = 0,
  max,
  step = 1,
  suffix,
  onChange,
  disabled = false,
  inputWidth,
  ariaLabel,
}: {
  value: number;
  min?: number;
  /** 硬上限；不传 = 没有硬上限，滑块用对数行程 + SLIDER_CAP 的度 */
  max?: number;
  step?: number;
  suffix?: string;
  onChange: (v: number) => void;
  disabled?: boolean;
  inputWidth?: number;
  ariaLabel?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const safe = Number.isFinite(value) ? value : min;
  const log = max == null;
  /** 对数行程的下界（不能取 0，取 1 让 0 附近仍可拖到） */
  const lo = Math.max(1, min);
  const cap = Math.max(lo + 1, SLIDER_CAP);
  const r = Math.log(cap / lo);
  const toPos = (v: number) => (log ? (Math.log(Math.max(lo, v) / lo) / r) * 1000 : v);
  const fromPos = (p: number) => (log ? lo * Math.pow(cap / lo, p / 1000) : p);
  const hi = log ? 1000 : (max as number);
  const pos = clamp(toPos(safe), log ? 0 : min, hi);
  const pct = hi === (log ? 0 : min) ? 0 : ((pos - (log ? 0 : min)) / (hi - (log ? 0 : min))) * 100;

  const commit = () => {
    if (draft == null) return;
    const n = Number(draft.replace(/[^\d.\-]/g, ""));
    setDraft(null);
    if (!Number.isFinite(n)) return;
    const next = max != null ? clamp(n, min, max) : Math.max(min, n);
    if (next !== value) onChange(next);
  };

  return (
    <>
      <input
        className="an-range"
        type="range"
        min={log ? 0 : min}
        max={hi}
        step={log ? 1 : step}
        value={pos}
        disabled={disabled}
        aria-label={ariaLabel}
        style={{ ["--pct" as string]: `${pct}%` } as CSSProperties}
        onChange={(e) => {
          const raw = fromPos(Number(e.target.value));
          const v = step >= 1 ? Math.round(raw / step) * step : Math.round(raw * 100) / 100;
          if (v !== value) onChange(v);
        }}
      />
      <input
        className="an-num"
        type="text"
        inputMode="decimal"
        value={draft ?? String(Math.round(safe * 100) / 100)}
        disabled={disabled}
        aria-label={ariaLabel}
        style={inputWidth ? { width: inputWidth } : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
            (e.currentTarget as HTMLInputElement).blur();
          } else if (e.key === "Escape") {
            setDraft(null);
            (e.currentTarget as HTMLInputElement).blur();
          }
          e.stopPropagation();
        }}
      />
      {suffix ? <span className="an-unit">{suffix}</span> : null}
    </>
  );
}

/**
 * 数值行：滑块 + 右侧数值框，两者双向同步。
 * 数值框可以直接打字（回车/失焦生效，非法输入回滚），滑块负责快速试探。
 */
export function AnnotRange({
  label,
  value,
  min,
  max,
  step = 1,
  suffix,
  onChange,
  disabled = false,
}: {
  label: string;
  value: number;
  min: number;
  max?: number;
  step?: number;
  suffix?: string;
  onChange: (v: number) => void;
  disabled?: boolean;
}) {
  return (
    <AnnotField label={label}>
      <AnnotRangeInput
        value={value}
        min={min}
        max={max}
        step={step}
        suffix={suffix}
        onChange={onChange}
        disabled={disabled}
        ariaLabel={label}
      />
    </AnnotField>
  );
}

/** 纯数字框（宽/字号这类不需要滑块的值） */
export function AnnotNum({
  label,
  value,
  min,
  max,
  suffix = "px",
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  suffix?: string;
  onChange: (v: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft == null) return;
    const n = Number(draft.replace(/[^\d.\-]/g, ""));
    setDraft(null);
    if (!Number.isFinite(n)) return;
    const next = clamp(n, min, max);
    if (next !== value) onChange(next);
  };
  return (
    <AnnotField label={label}>
      <input
        className="an-num"
        type="text"
        inputMode="decimal"
        value={draft ?? String(Math.round(value * 100) / 100)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
            (e.currentTarget as HTMLInputElement).blur();
          } else if (e.key === "Escape") {
            setDraft(null);
            (e.currentTarget as HTMLInputElement).blur();
          }
          e.stopPropagation();
        }}
      />
      {suffix ? <span className="an-unit">{suffix}</span> : null}
    </AnnotField>
  );
}

/* ============================== 色板 / 分段 ============================== */

export function AnnotSwatches({
  colors,
  value,
  onChange,
  allowCustom = true,
}: {
  colors: readonly string[];
  value: string;
  onChange: (c: string) => void;
  allowCustom?: boolean;
}) {
  const cur = value.toLowerCase();
  return (
    <div className="an-swatches">
      {colors.map((c) => (
        <button
          key={c}
          type="button"
          className={`an-swatch${cur === c.toLowerCase() ? " is-active" : ""}`}
          style={{ background: c }}
          title={c}
          aria-label={c}
          onClick={() => onChange(c)}
        />
      ))}
      {allowCustom && (
        <input
          className="an-color-pick"
          type="color"
          value={/^#[0-9a-f]{6}$/i.test(value) ? value : "#ff3b30"}
          title="自定义颜色"
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  );
}

export function AnnotSeg<T extends string | number>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: ReactNode }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="an-seg">
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          className={`an-seg-btn${o.value === value ? " is-active" : ""}`}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** 右键/跟随鼠标浮层：把位置夹进可视区，避免贴边时半截在屏外 */
export function useFloatingPos(initial: { x: number; y: number }) {
  const [pos, setPos] = useState(initial);
  const clampToViewport = useCallback((x: number, y: number, w = 320, h = 420) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    return {
      x: Math.max(8, Math.min(x, vw - w - 8)),
      y: Math.max(8, Math.min(y, vh - h - 8)),
    };
  }, []);
  return { pos, setPos, clampToViewport };
}

/** Esc 语义：先退出当前状态（编辑文字 → 选中 → 当前工具），页面只需给 handlers */
export function useEscLayers(handlers: { active: boolean; run: () => boolean }[]) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      for (const h of handlers) {
        if (h.active && h.run()) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [handlers]);
}
