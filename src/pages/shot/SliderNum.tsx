import { useEffect, useRef, useState, type CSSProperties } from "react";

/**
 * 截图面板统一的「拉杆 + 手动输入」数值行。
 *
 * 两条硬约束（用户明确提出）：
 * 1. 拉杆与数字输入必须并存——拖快、输入准；
 * 2. 字号 / 间距 / 圆角这类没有天然上限的量，拉杆不能撞到上限就停：
 *    不传 max 即「无上限」，拖到右端时行程自动再扩 1.5 倍，输入框可直接填任意值。
 *    只有 0–100% 这类本身有界的量才传 max。
 */
export interface RangeNumProps {
  value: number;
  onChange: (n: number) => void;
  min?: number;
  /** 硬上限；不传 = 无上限（行程随拖动自动扩展） */
  max?: number;
  step?: number;
  unit?: string;
  decimals?: number;
  disabled?: boolean;
  ariaLabel?: string;
  /** 数字框宽度（px），默认 56 */
  inputWidth?: number;
}

function clamp(n: number, a: number, b: number): number {
  return Math.min(b, Math.max(a, n));
}

function fmt(n: number, decimals: number): string {
  if (!Number.isFinite(n)) return "0";
  return decimals > 0 ? n.toFixed(decimals).replace(/\.?0+$/, "") : String(Math.round(n));
}

/** 拉杆 + 数字输入：无上限时行程自动增长，数字框永远可以填更大 */
export function RangeNum({
  value,
  onChange,
  min = 0,
  max,
  step = 1,
  unit,
  decimals = 0,
  disabled,
  ariaLabel,
  inputWidth = 56,
}: RangeNumProps) {
  const safe = Number.isFinite(value) ? value : min;
  // 无上限模式的当前行程终点（拖到底就扩）
  const [ceiling, setCeiling] = useState(() => Math.max(min + 200, Math.ceil(Math.abs(safe) * 2) + 1));
  const growRef = useRef(ceiling);
  const hi = max != null ? max : Math.max(ceiling, Math.ceil(safe));
  if (max == null && hi !== growRef.current) growRef.current = hi;

  const [draft, setDraft] = useState(fmt(safe, decimals));
  useEffect(() => {
    setDraft(fmt(safe, decimals));
  }, [safe, decimals]);

  const pct = hi > min ? clamp(((safe - min) / (hi - min)) * 100, 0, 100) : 0;

  const commit = (n: number) => {
    if (!Number.isFinite(n)) return;
    const v = Math.max(min, max != null ? Math.min(max, n) : n);
    // 填了比行程更大的值 → 行程跟着长，滑块不会卡在最右端
    if (max == null && v > ceiling) setCeiling(Math.ceil(v * 1.2));
    onChange(decimals > 0 ? Number(v.toFixed(decimals)) : Math.round(v));
  };

  const onSlide = (raw: string) => {
    const v = Number(raw);
    if (max == null && v >= ceiling) setCeiling(Math.max(Math.ceil(ceiling * 1.5), Math.ceil(ceiling) + 10));
    commit(v);
  };

  return (
    <>
      <input
        className="shot-range"
        type="range"
        min={min}
        max={hi}
        step={step}
        value={clamp(safe, min, hi)}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-valuetext={`${fmt(safe, decimals)}${unit ? ` ${unit}` : ""}`}
        style={{ "--pct": `${pct}%` } as CSSProperties}
        onChange={(e) => onSlide(e.target.value)}
      />
      <input
        className="shot-num-input"
        type="number"
        min={min}
        max={max}
        step={step}
        value={draft}
        disabled={disabled}
        aria-label={ariaLabel}
        style={{ width: inputWidth }}
        onChange={(e) => {
          const raw = e.target.value;
          setDraft(raw);
          const n = Number(raw);
          if (raw.trim() !== "" && Number.isFinite(n)) commit(n);
        }}
        onBlur={() => setDraft(fmt(safe, decimals))}
      />
      {unit ? <span className="shot-style-unit">{unit}</span> : null}
    </>
  );
}

/** 带标签的一整行（详细样式卡片外的场景用） */
export interface SliderNumProps extends RangeNumProps {
  label: string;
  /** 兼容旧调用：历史上用 inputMin/inputMax 给数字框放宽范围，现在统一走 min / max */
  inputMin?: number;
  inputMax?: number;
}

export function SliderNum({ label, disabled, inputMin, min, max, ...rest }: SliderNumProps) {
  return (
    <div className={`shot-style-row shot-slider-row${disabled ? " disabled" : ""}`}>
      <span className="shot-slider-label">{label}</span>
      <RangeNum
        {...rest}
        min={inputMin ?? min}
        max={max}
        disabled={disabled}
        ariaLabel={label}
      />
    </div>
  );
}

export default SliderNum;
