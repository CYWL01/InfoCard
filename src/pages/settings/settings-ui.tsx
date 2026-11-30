import type { ReactNode } from "react";
import { Check } from "../../lib/phosphor-icons";

/**
 * 设置页布局原语（2026-11-23 全量重构）。
 * 纯受控、零业务逻辑：条件渲染与事件都留在 SettingsPage 的 section 拼装层。
 * P0 阶段输出现有类名以保证结构等价；P1 统一切到语义类名。
 */

export type SectionId =
  | "st-appearance"
  | "st-bg"
  | "st-ocr"
  | "st-clipboard"
  | "st-watermark"
  | "st-maintenance"
  | "st-data"
  | "st-shortcuts";

export const SECTION_NAV: ReadonlyArray<readonly [SectionId, string]> = [
  ["st-appearance", "外观"],
  ["st-bg", "背景"],
  ["st-ocr", "文字识别"],
  ["st-clipboard", "剪贴板"],
  ["st-watermark", "水印资源"],
  ["st-maintenance", "维护"],
  ["st-data", "数据目录"],
  ["st-shortcuts", "快捷键"],
];

export const SECTION_IDS: SectionId[] = SECTION_NAV.map(([id]) => id);

export function SettingSection({ id, title, children }: { id: SectionId; title: string; children: ReactNode }) {
  return (
    <section className="st-section" id={id}>
      <div className="st-section-title">{title}</div>
      {children}
    </section>
  );
}

export function SettingRow({
  label,
  sub,
  children,
  className = "",
  stack = false,
}: {
  label: ReactNode;
  sub?: ReactNode;
  children?: ReactNode;
  className?: string;
  stack?: boolean;
}) {
  return (
    <div className={`${stack ? "st-palette-row" : "st-row"} ${className}`.trim()}>
      <div className="st-row-main">
        <div className="st-row-label">{label}</div>
        {sub ? <div className="st-row-sub">{sub}</div> : null}
      </div>
      {children}
    </div>
  );
}

export function SliderRow({
  label,
  sub,
  value,
  min,
  max,
  format,
  onChange,
}: {
  label: string;
  sub?: string;
  value: number;
  min: number;
  max: number;
  format: (n: number) => string;
  onChange: (n: number) => void;
}) {
  return (
    <div className="st-glass-row">
      <div className="st-row-main">
        <div className="st-row-label">{label}</div>
        {sub ? <div className="st-row-sub">{sub}</div> : null}
      </div>
      <div className="st-glass-control">
        <input
          className="glass-range"
          type="range"
          min={min}
          max={max}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
        />
        <span>{format(value)}</span>
      </div>
    </div>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
}: {
  options: ReadonlyArray<{ id: T; label: string; icon?: ReactNode }>;
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="st-seg">
      {options.map((opt) => (
        <button
          key={opt.id}
          type="button"
          className={`st-seg-btn ${value === opt.id ? "active" : ""}`}
          onClick={() => onChange(opt.id)}
        >
          {opt.icon}
          {opt.label}
          {value === opt.id ? <Check size={12} /> : null}
        </button>
      ))}
    </div>
  );
}

export function ChoiceCard({
  variant,
  active,
  title,
  desc,
  media,
  checkSize = 13,
  onClick,
  titleAttr,
}: {
  variant: "palette" | "bg";
  active: boolean;
  title: string;
  desc?: string;
  media: ReactNode;
  checkSize?: number;
  onClick: () => void;
  titleAttr?: string;
}) {
  return (
    <button
      type="button"
      className={`${variant === "palette" ? "st-palette-card" : "st-bg-card"} ${active ? "active" : ""}`.trim()}
      onClick={onClick}
      title={titleAttr}
    >
      {media}
      <span className={variant === "palette" ? "st-palette-name" : "st-bg-name"}>{title}</span>
      {desc ? <span className="st-palette-desc">{desc}</span> : null}
      {active ? (
        <Check size={checkSize} className={variant === "palette" ? "st-palette-check" : "st-bg-check"} />
      ) : null}
    </button>
  );
}

export function KeycapRow({
  keys,
  recording,
  desc,
  onStartRecord,
  onReset,
}: {
  keys: string[];
  recording: boolean;
  desc: ReactNode;
  onStartRecord: () => void;
  onReset: () => void;
}) {
  return (
    <div className="st-shortcut">
      <button
        type="button"
        className={`st-kbd-btn ${recording ? "is-recording" : ""}`}
        onClick={onStartRecord}
      >
        {recording
          ? "请按下快捷键…"
          : keys.map((k) => (
              <span className="st-kbd" key={k}>
                {k}
              </span>
            ))}
      </button>
      <span className="st-shortcut-desc">{desc}</span>
      <button type="button" className="st-shortcut-reset" onClick={onReset}>
        {"恢复默认"}
      </button>
    </div>
  );
}

export function Toggle({
  label,
  sub,
  value,
  onChange,
}: {
  label: string;
  sub: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button type="button" className="toggle-row" onClick={() => onChange(!value)}>
      <span className="toggle-info">
        <span className="toggle-label">{label}</span>
        <span className="toggle-sub">{sub}</span>
      </span>
      <span className={`switch ${value ? "on" : ""}`}>
        <i />
      </span>
    </button>
  );
}

export function ActionBar({ children }: { children: ReactNode }) {
  return <div className="st-actions">{children}</div>;
}

export function DangerRow({
  label,
  sub,
  disabled,
  onConfirm,
  icon,
}: {
  label: string;
  sub: string;
  disabled?: boolean;
  onConfirm: () => void;
  icon: ReactNode;
}) {
  return (
    <div className="st-danger-zone">
      <div className="st-row-main">
        <div className="st-row-label">{label}</div>
        <div className="st-row-sub">{sub}</div>
      </div>
      <button type="button" className="btn btn-danger" disabled={disabled} onClick={onConfirm}>
        {icon}
        {"清空全部记录"}
      </button>
    </div>
  );
}
