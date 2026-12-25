import { isValidElement, useId, type CSSProperties, type ReactNode } from "react";
import { RefreshCw } from "../../lib/phosphor-icons";

/**
 * 设置页 UI 原语（HTML 1:1 对齐版）。
 * DOM 结构与类名以 uupm-settings-preview.html 为唯一基准；
 * 保留旧 st-* 类名作为兼容别名与全局样式对消锚点。
 * 纯受控、零业务逻辑；条件渲染与事件都留在 SettingsPage 的 section 拼装层。
 */

/** 7 个域 */
export type SectionId =
  | "sec-general"
  | "sec-look"
  | "sec-models"
  | "sec-watermark"
  | "sec-keys"
  | "sec-data"
  | "sec-about";

export const SECTION_NAV: ReadonlyArray<readonly [SectionId, string]> = [
  ["sec-general", "通用"],
  ["sec-look", "外观"],
  ["sec-models", "模型"],
  ["sec-watermark", "水印资源"],
  ["sec-keys", "快捷键"],
  ["sec-data", "数据与维护"],
  ["sec-about", "关于"],
];

export const SECTION_IDS: SectionId[] = SECTION_NAV.map(([id]) => id);

export const SECTION_GROUPS: ReadonlyArray<{
  title: string;
  items: ReadonlyArray<readonly [SectionId, string]>;
}> = [
  {
    title: "设置",
    items: SECTION_NAV,
  },
];

/** 域容器：无卡片、无域标题条，title 仅作无障碍标签。 */
export function SettingSection({
  id,
  title,
  active = false,
  children,
}: {
  id: string;
  title?: string;
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className={`domain st-section${active ? " is-active" : ""}`}
      id={id}
      aria-label={title}
    >
      <div className="st-section-body">{children}</div>
    </section>
  );
}

/** 纯间隔标记：发丝线 + 28px 呼吸空间，不渲染任何文字。 */
export function GroupTitle({ children: _children }: { children?: ReactNode; heading?: boolean }) {
  return <div className="gap st-group-gap" aria-hidden="true" />;
}

/** 行原语：与 HTML 的 .row / .row.label-top / .row.actions 几何一致。 */
function Row({
  label,
  sub: _sub,
  children,
  className = "",
  stack = false,
  asButton = false,
  onClick,
  ariaLabel,
  ariaPressed,
}: {
  label: ReactNode;
  sub?: ReactNode;
  children?: ReactNode;
  className?: string;
  stack?: boolean;
  asButton?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
  ariaPressed?: boolean;
}) {
  const cls = `row${stack ? " label-top" : ""}${className ? ` ${className}` : ""} st-row${stack ? " is-stack" : ""}`;
  const body = (
    <>
      <span className="row-label st-row-label">{label}</span>
      {children ? <div className="row-control st-row-control">{children}</div> : null}
    </>
  );
  if (asButton) {
    return (
      <button
        type="button"
        className={cls}
        onClick={onClick}
        aria-label={ariaLabel}
        aria-checked={ariaPressed}
        role="switch"
      >
        {body}
      </button>
    );
  }
  return <div className={cls}>{body}</div>;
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
    <Row label={label} sub={sub} className={className} stack={stack}>
      {children}
    </Row>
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
  onReset,
  resetTitle,
}: {
  label: ReactNode;
  sub?: string;
  value: number;
  min: number;
  max: number;
  format: (n: number) => string;
  onChange: (n: number) => void;
  onReset?: () => void;
  resetTitle?: string;
}) {
  const inputId = useId();
  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  return (
    <Row label={<label htmlFor={inputId}>{label}</label>} sub={sub} className="st-row-slider">
      <div className="slider-row">
        <span className="slider-end">{format(min)}</span>
        <input
          id={inputId}
          className="glass-range"
          type="range"
          min={min}
          max={max}
          value={value}
          aria-valuetext={format(value)}
          style={{ "--pct": `${pct}%` } as CSSProperties}
          onChange={(e) => onChange(Number(e.target.value))}
        />
        <span className="slider-end">{format(max)}</span>
        <span className="slider-val st-slider-value">{format(value)}</span>
        {onReset ? (
          <button
            type="button"
            className="st-slider-reset"
            title={resetTitle ?? "恢复默认"}
            aria-label={resetTitle ?? "恢复默认"}
            onClick={onReset}
          >
            <RefreshCw size={13} />
          </button>
        ) : null}
      </div>
    </Row>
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
  const activeIndex = Math.max(0, options.findIndex((o) => o.id === value));
  return (
    <div
      className="seg st-seg"
      role="group"
      style={{ "--seg-ratio": 1 / options.length, "--seg-index": activeIndex } as CSSProperties}
    >
      <span className="st-seg-thumb" aria-hidden="true" />
      {options.map((opt) => (
        <button
          key={opt.id}
          type="button"
          className={`st-seg-btn ${value === opt.id ? "active" : ""}`}
          aria-pressed={value === opt.id}
          onClick={() => onChange(opt.id)}
        >
          {opt.icon}
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function ChoiceCard({
  variant,
  active,
  title,
  media,
  accentColor,
  onClick,
}: {
  variant: "palette" | "bg";
  active: boolean;
  title: string;
  media: ReactNode;
  accentColor?: string;
  onClick: () => void;
}) {
  const base = variant === "palette" ? "st-palette-card" : "st-bg-card";
  return (
    <button
      type="button"
      className={`choice${variant === "bg" ? " bg-choice" : ""}${active ? " active" : ""} ${base}${active ? " active" : ""}`}
      style={accentColor ? ({ "--hover-border": accentColor } as CSSProperties) : undefined}
      aria-pressed={active}
      onClick={onClick}
    >
      {media}
      <span className={`choice-name ${variant === "palette" ? "st-palette-name" : "st-bg-name"}`}>{title}</span>
    </button>
  );
}

export function KeycapRow({
  keys,
  recording,
  desc,
  enabled,
  onToggle,
  onStartRecord,
  onReset,
  onBlocked,
}: {
  keys: string[];
  recording: boolean;
  desc: ReactNode;
  enabled: boolean;
  onToggle: (v: boolean) => void;
  onStartRecord: () => void;
  onReset: () => void;
  onBlocked?: () => void;
}) {
  return (
    <Row label={desc} className="st-row-keys">
      <div className="kbd-line st-kbd-line">
        <button
          type="button"
          className={`keycap-btn st-kbd-btn${recording ? " is-recording" : ""}${enabled ? "" : " is-off"}`}
          onClick={() => (enabled ? onStartRecord() : onBlocked?.())}
          aria-label={recording ? "请按下组合键，Esc 取消" : `快捷键 ${keys.join("+")}，点击改键`}
          aria-pressed={recording}
        >
          {recording
            ? "请按下组合键，Esc 取消"
            : keys.map((k) => (
                <span className="kbd st-kbd" key={k}>
                  {k}
                </span>
              ))}
        </button>
        <button
          type="button"
          className={`switch${enabled ? " on" : ""} st-kbd-switch`}
          onClick={() => onToggle(!enabled)}
          role="switch"
          aria-checked={enabled}
          aria-label="启用该快捷键"
        >
          <i />
        </button>
        <button
          type="button"
          className="st-shortcut-reset"
          onClick={onReset}
          disabled={!enabled}
        >
          {"恢复默认"}
        </button>
      </div>
    </Row>
  );
}

export function Toggle({
  label,
  sub,
  value,
  onChange,
}: {
  label: string;
  sub?: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <Row
      asButton
      label={label}
      sub={sub}
      className={`toggle st-row-toggle${value ? " is-on" : ""}`}
      onClick={() => onChange(!value)}
      ariaLabel={label}
      ariaPressed={value}
    >
      <span className="switch-hit st-row-control">
        <span className={`switch ${value ? "on" : ""}`} aria-hidden="true">
          <i />
        </span>
      </span>
    </Row>
  );
}

export function ActionBar({ children }: { children: ReactNode }) {
  return <div className="st-actions">{children}</div>;
}

/** 动作行：说明在左、按钮组在右。 */
export function ActionRow({
  label,
  sub,
  children,
  tone = "normal",
}: {
  label: string;
  sub?: string;
  children: ReactNode;
  tone?: "normal" | "danger";
}) {
  return (
    <Row
      label={label}
      sub={sub}
      className={`st-row-actions${tone === "danger" ? " is-danger" : ""}`}
    >
      {children}
    </Row>
  );
}

export function DangerRow({
  label,
  disabled,
  onConfirm,
  icon,
  children,
}: {
  label: string;
  disabled?: boolean;
  onConfirm: () => void;
  icon: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Row label={label} className="st-row-danger">
      {children}
      <button
        type="button"
        className="btn btn-danger"
        disabled={disabled}
        aria-label={label}
        onClick={onConfirm}
      >
        {icon}
        {"清空全部记录"}
      </button>
    </Row>
  );
}

/** 兼容旧调用：isValidElement 保留供未来条件渲染使用 */
void isValidElement;
