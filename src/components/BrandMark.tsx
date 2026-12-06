import type { CSSProperties } from "react";

/**
 * InfoCard 品牌标记：圆角方块 + 开口卡片 / I 字标 + 定位点。
 * 与桌面图标、favicon 使用同一套几何。
 *
 * 尺寸分两档：≥22px 用完整图形，更小的尺寸去掉定位点并加粗描边，
 * 否则 18px 下 38/512 的描边只剩 1px，糊成一片。
 *
 * 底色由 html[data-logo] 决定（settings → 外观 → Logo 底色）：
 * brand = 固定品牌蓝（默认）/ accent = 跟随主题色 / dark = 中性深色。
 */
export default function BrandMark({
  size = 22,
  className,
  style,
}: {
  size?: number;
  className?: string;
  style?: CSSProperties;
}) {
  const compact = size < 22;
  return (
    <span
      className={`brand-mark${compact ? " brand-mark-compact" : ""}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size, ...style }}
      aria-hidden="true"
    >
      {/* 固定比例，不依赖容器的 padding —— 之前用 percentage padding 让内容区高度归零，图形直接消失 */}
      <svg viewBox="0 0 512 512" width="78%" height="78%" focusable="false">
        <path
          d="M416 192V152Q416 96 360 96H152Q96 96 96 152V360Q96 416 152 416H360Q416 416 416 360V320"
          fill="none"
          stroke="currentColor"
          strokeWidth={compact ? 52 : 38}
          strokeLinecap="round"
        />
        <rect
          x="232"
          y="176"
          width={compact ? 52 : 48}
          height="160"
          rx="24"
          fill="currentColor"
        />
        {compact ? null : <circle cx="416" cy="256" r="18" fill="var(--brand-dot, #64D2FF)" />}
      </svg>
    </span>
  );
}