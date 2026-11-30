import { useEffect, useState } from "react";

/**
 * 截图面板统一的「滑块 + 数字输入」行。
 *
 * 目标：所有数值项既能拖动快速调（滑块），又能键入精确值（数字框）。
 * - `min` / `max` 是滑块行程；数字框允许比滑块更宽的范围
 *   （`inputMin` / `inputMax`，用于投影偏移这类需要输入大值的项），
 *   这样「保留数字精确输入」不会因为滑块上限被截断。
 * - 值超出滑块行程时，滑块停在上限/下限，但数字框仍显示真实值。
 */
export interface SliderNumProps {
  label: string;
  value: number;
  onChange: (n: number) => void;
  /** 滑块下限（默认 0） */
  min?: number;
  /** 滑块上限（缺省时按当前值自适应，仅作兜底） */
  max?: number;
  /** 滑块步进（默认 1） */
  step?: number;
  /** 数字框允许的更宽下限（默认同 min） */
  inputMin?: number;
  /** 数字框允许的更宽上限（默认 100000） */
  inputMax?: number;
  unit?: string;
  /** 数字框小数位（默认 0：整数） */
  decimals?: number;
  disabled?: boolean;
}

const HARD_MAX = 100000;

function clamp(n: number, a: number, b: number): number {
  return Math.min(b, Math.max(a, n));
}

function fmt(n: number, decimals: number): string {
  if (!Number.isFinite(n)) return "0";
  return decimals > 0 ? n.toFixed(decimals).replace(/\.?0+$/, "") : String(Math.round(n));
}

export function SliderNum({
  label,
  value,
  onChange,
  min = 0,
  max,
  step = 1,
  inputMin,
  inputMax,
  unit,
  decimals = 0,
  disabled,
}: SliderNumProps) {
  const safe = Number.isFinite(value) ? value : min;
  // 滑块行程：默认按当前值兜底，保证任何调用点都有可拖动范围
  const lo = Math.min(min, Math.round(safe));
  const hi = Math.max(max ?? Math.max(min + 100, Math.round(Math.abs(safe)) + 10), lo + 1);
  const typedLo = Math.min(inputMin ?? lo, lo);
  const typedHi = Math.max(inputMax ?? HARD_MAX, hi);
  const [draft, setDraft] = useState(() => fmt(safe, decimals));

  // 外部值变化（切形状 / 撤销重做 / 预设）时同步输入框
  useEffect(() => {
    setDraft(fmt(safe, decimals));
  }, [safe, decimals]);

  const commit = (n: number) => {
    if (!Number.isFinite(n)) return;
    onChange(clamp(decimals > 0 ? n : Math.round(n), typedLo, typedHi));
  };

  const onType = (raw: string) => {
    setDraft(raw);
    const n = Number(raw);
    if (raw.trim() !== "" && Number.isFinite(n)) commit(n);
  };

  return (
    <div className={`shot-style-row shot-slider-row${disabled ? " disabled" : ""}`}>
      <span className="shot-slider-label">{label}</span>
      <input
        className="shot-range"
        type="range"
        min={lo}
        max={hi}
        step={step}
        value={clamp(safe, lo, hi)}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => commit(Number(e.target.value))}
      />
      <input
        className="shot-num-input"
        type="number"
        step={decimals > 0 ? Math.pow(10, -decimals) : 1}
        min={typedLo}
        max={typedHi}
        value={draft}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onType(e.target.value)}
        onBlur={() => setDraft(fmt(safe, decimals))}
      />
      {unit ? <em className="shot-style-unit">{unit}</em> : null}
    </div>
  );
}

export default SliderNum;
