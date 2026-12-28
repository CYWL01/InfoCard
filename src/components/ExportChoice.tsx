/**
 * 导出为图片时的水印选择弹层（剪贴板卡片 + 文字贴图标题栏共用）。
 * 通过 Portal 挂到 document.body，避免被列表虚拟化/卡片的 transform 裁剪。
 */
import { useEffect } from "react";
import { createPortal } from "react-dom";
import "../styles/export-choice.css";

interface Props {
  open: boolean;
  busy?: boolean;
  onClose: () => void;
  onChoose: (watermark: boolean) => void;
}

export default function ExportChoice({ open, busy, onClose, onChoose }: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  if (!open) return null;
  return createPortal(
    <div
      className="export-choice-backdrop"
      onPointerDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="export-choice" role="dialog" aria-modal="true" aria-label="导出为图片">
        <div className="export-choice-title">导出为图片</div>
        <div className="export-choice-desc">选择这次导出的图片是否带水印</div>
        <div className="export-choice-actions">
          <button
            type="button"
            className="export-choice-btn is-primary"
            disabled={busy}
            onClick={() => onChoose(true)}
          >
            带水印
          </button>
          <button
            type="button"
            className="export-choice-btn"
            disabled={busy}
            onClick={() => onChoose(false)}
          >
            不带水印
          </button>
        </div>
        <button type="button" className="export-choice-cancel" onClick={onClose}>取消</button>
      </div>
    </div>,
    document.body,
  );
}
