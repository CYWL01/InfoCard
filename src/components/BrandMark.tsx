import type { CSSProperties } from "react";

/**
 * I1 品牌标记：苔藓玻璃方块 + 衬线 iC。
 * 大图标（桌面/安装器）使用完整 “Info / Card” 字标；这里用小尺寸 iC，
 * 与 ICO 的 16–48px 版本保持一致。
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
      style={{ width: size, height: size, fontSize: Math.round(size * 0.54), ...style }}
      aria-hidden="true"
    >
      <span className="brand-mark-i">i</span>
      <span className="brand-mark-c">C</span>
    </span>
  );
}
