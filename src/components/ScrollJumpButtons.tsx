import type { RefObject } from "react";
import { ChevronDown, ChevronUp } from "../lib/phosphor-icons";

/**
 * V6：搜索栏右侧的「回到顶部 / 滚动到底部」图标按钮（仅图标）。
 *
 * 用户确认「一直显示」：内容不足一屏也常驻，因此不做滚动监听 / 可滚动性判断，
 * 无内部状态。点击时直接对目标滚动容器调用 scrollTo 平滑滚动。
 */
export default function ScrollJumpButtons({
  targetRef,
}: {
  targetRef: RefObject<HTMLElement | null>;
}) {
  const jump = (top: number) => {
    const el = targetRef.current;
    if (!el) return;
    el.scrollTo({ top, behavior: "smooth" });
  };

  return (
    <span className="scroll-jump" role="group" aria-label="滚动位置">
      <button
        type="button"
        className="scroll-jump-btn"
        title="回到顶部"
        aria-label="回到顶部"
        onClick={() => jump(0)}
      >
        <ChevronUp size={16} />
      </button>
      <button
        type="button"
        className="scroll-jump-btn"
        title="滚动到底部"
        aria-label="滚动到底部"
        onClick={() => jump(targetRef.current?.scrollHeight ?? 0)}
      >
        <ChevronDown size={16} />
      </button>
    </span>
  );
}
