import type { ReactNode } from "react";
import { Check, RefreshCw } from "../../lib/phosphor-icons";

/**
 * 设置页布局原语（2026-11-23 全量重构）。
 * 纯受控、零业务逻辑：条件渲染与事件都留在 SettingsPage 的 section 拼装层。
 * P0 阶段输出现有类名以保证结构等价；P1 统一切到语义类名。
 */

export type SectionId =
  | "st-appearance"
  | "st-bg"
  | "st-clipboard"
  | "st-stash"
  | "st-ocr"
  | "st-translate"
  | "st-model"
  | "st-watermark"
  | "st-shortcuts"
  | "st-data"
  | "st-maintenance"
  | "st-about";

/** 顺序 = 使用频率：常用行为在前，危险/低频运维动作沉到底部 */
export const SECTION_NAV: ReadonlyArray<readonly [SectionId, string]> = [
  ["st-appearance", "外观"],
  ["st-bg", "背景"],
  ["st-clipboard", "剪贴板"],
  ["st-stash", "资料区"],
  ["st-ocr", "OCR识别"],
  ["st-translate", "翻译"],
  ["st-model", "模型"],
  ["st-watermark", "水印资源"],
  ["st-shortcuts", "快捷键"],
  ["st-data", "数据目录"],
  ["st-maintenance", "维护"],
  ["st-about", "关于"],
];

export const SECTION_IDS: SectionId[] = SECTION_NAV.map(([id]) => id);

/** 侧边栏分组（2026-12 双栏重构）：常用 → 功能 → 系统，危险项永远在最后 */
export const SECTION_GROUPS: ReadonlyArray<{
  title: string;
  items: ReadonlyArray<readonly [SectionId, string]>;
}> = [
  {
    title: "通用",
    items: [
      ["st-appearance", "外观"],
      ["st-bg", "背景"],
      ["st-clipboard", "剪贴板"],
      ["st-stash", "资料区"],
    ],
  },
  {
    title: "功能",
    items: [
      ["st-ocr", "OCR识别"],
  ["st-translate", "翻译"],
  ["st-model", "模型"],
      ["st-watermark", "水印资源"],
      ["st-shortcuts", "快捷键"],
    ],
  },
  {
    title: "系统",
    items: [
      ["st-data", "数据目录"],
      ["st-maintenance", "维护"],
      ["st-about", "关于"],
    ],
  },
];

export function SettingSection({
  id,
  title,
  desc,
  active = false,
  children,
}: {
  id: SectionId;
  /** 保留参数供后续需要时使用；内容区不再渲染任何标题 */
  title?: string;
  desc?: string;
  /** 当前选中的分区：由设置页按 activeSection 传入，CSS 据此只显示一个分区 */
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={`st-section${active ? " is-active" : ""}`} id={id}>
      {title && (
        <div className="st-section-head">
          <div className="st-section-title">{title}</div>
          {desc && <div className="st-section-desc">{desc}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/** 分区内部不再出现小标题（2026-12-02）：内容区只保留分区大标题 + 说明，行直接连排 */
export function GroupTitle({ children: _children }: { children: ReactNode }) {
  return null;
}

/**
 * 行外壳（2026-12-02 统一）：所有分区共用同一套几何——
 * 左「标签 + 说明」列，右「控件」列；行内 10px/4px，行间由通栏发丝线分隔。
 * 开关、滑块、动作、危险、快捷键都复用这一个外壳，只有右侧内容不同。
 */
function Row({
  label,
  sub,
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
  const cls = `st-row${stack ? " is-stack" : ""}${className ? ` ${className}` : ""}`;
  const body = (
    <>
      <div className="st-row-main">
        <div className="st-row-label">{label}</div>
        {sub ? <div className="st-row-sub">{sub}</div> : null}
      </div>
      {children ? <div className="st-row-control">{children}</div> : null}
    </>
  );
  if (asButton) {
    return (
      <button type="button" className={cls} onClick={onClick} aria-label={ariaLabel} aria-pressed={ariaPressed}>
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
  label: string;
  sub?: string;
  value: number;
  min: number;
  max: number;
  format: (n: number) => string;
  onChange: (n: number) => void;
  /** 传了就在数值右侧出现一键复位按钮（图标按钮） */
  onReset?: () => void;
  resetTitle?: string;
}) {
  return (
    <Row label={label} sub={sub} className="st-row-slider">
      <input
        className="glass-range"
        type="range"
        min={min}
        max={max}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="st-slider-value">{format(value)}</span>
      {onReset ? (
        <button
          type="button"
          className="st-slider-reset"
          title={resetTitle ?? "恢复默认"}
          onClick={onReset}
        >
          <RefreshCw size={13} />
        </button>
      ) : null}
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
  enabled,
  onToggle,
  onStartRecord,
  onReset,
  onBlocked,
}: {
  keys: string[];
  recording: boolean;
  desc: ReactNode;
  /** 该热键是否启用（关闭时不匹配、不吞键） */
  enabled: boolean;
  onToggle: (v: boolean) => void;
  onStartRecord: () => void;
  onReset: () => void;
  onBlocked?: () => void;
}) {
  return (
    <Row label={desc} className="st-row-keys">
      <div className="st-kbd-line">
        <button
          type="button"
          className={`switch${enabled ? " on" : ""} st-kbd-switch`}
          onClick={() => onToggle(!enabled)}
          aria-pressed={enabled}
          aria-label="启用该快捷键"
          title={enabled ? "已启用，点击关闭" : "已关闭，点击启用"}
        >
          <i />
        </button>
        <button
          type="button"
          className={`st-kbd-btn${recording ? " is-recording" : ""}${enabled ? "" : " is-off"}`}
          onClick={() => (enabled ? onStartRecord() : onBlocked?.())}
          title={enabled ? "点击后按下新的组合键" : "已关闭，先打开开关再改键"}
          aria-pressed={enabled}
        >
          {recording
            ? "请按下快捷键…"
            : keys.map((k) => (
                <span className="st-kbd" key={k}>
                  {k}
                </span>
              ))}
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
  sub: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <Row
      asButton
      label={label}
      sub={sub}
      className={`st-row-toggle${value ? " is-on" : ""}`}
      onClick={() => onChange(!value)}
      ariaLabel={label}
      ariaPressed={value}
    >
      <span className={`switch ${value ? "on" : ""}`}>
        <i />
      </span>
    </Row>
  );
}

export function ActionBar({ children }: { children: ReactNode }) {
  return <div className="st-actions">{children}</div>;
}

/**
 * 动作行：说明在左、按钮组在右。
 * 同一组的按钮放在一行（窄窗自动换行），既省纵向空间，也让「同名动作」相邻。
 */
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
  sub,
  disabled,
  onConfirm,
  icon,
  children,
}: {
  label: string;
  sub: string;
  disabled?: boolean;
  onConfirm: () => void;
  icon: ReactNode;
  /** 次要清理动作（如「清理 OCR 缓存」），与主危险按钮同行 */
  children?: ReactNode;
}) {
  return (
    <Row label={label} sub={sub} className="st-row-danger">
      {children}
      <button type="button" className="btn btn-danger" disabled={disabled} onClick={onConfirm}>
        {icon}
        {"清空全部记录"}
      </button>
    </Row>
  );
}


