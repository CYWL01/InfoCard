import type { CSSProperties } from "react";

/**
 * InfoCard 品牌标记：蓝色圆角方块 + 白色开口卡片 / I 字标 + 冰青定位点。
 * 与桌面图标、favicon 使用同一套几何，适合 16–48px 的界面内场景。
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
  return (
    <span
      className={`brand-mark${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size, ...style }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 512 512" width="100%" height="100%" focusable="false">
        <path
          d="M416 192V152Q416 96 360 96H152Q96 96 96 152V360Q96 416 152 416H360Q416 416 416 360V320"
          fill="none"
          stroke="currentColor"
          strokeWidth="38"
          strokeLinecap="round"
        />
        <rect x="232" y="176" width="48" height="160" rx="24" fill="currentColor" />
        <circle cx="416" cy="256" r="18" fill="var(--brand-dot, #64D2FF)" />
      </svg>
    </span>
  );
}
