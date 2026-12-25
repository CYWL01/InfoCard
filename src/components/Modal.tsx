import { AnimatePresence, motion } from "framer-motion";
import { useEffect, type ReactNode } from "react";

interface ModalProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  /** 打开时是否允许 Esc 关闭（默认否，确认类弹窗保持现状） */
  esc?: boolean;
}

export default function Modal({ open, title, onClose, children, footer, wide, esc }: ModalProps) {
  useEffect(() => {
    if (!open || !esc) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, esc, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <motion.div
            className={wide ? "modal modal-wide" : "modal"}
            initial={{ scale: 0.95, y: 16, opacity: 0, filter: "blur(6px)" }}
            animate={{ scale: 1, y: 0, opacity: 1, filter: "blur(0)" }}
            exit={{ scale: 0.96, y: 8, opacity: 0, filter: "blur(4px)" }}
            transition={{ type: "spring", stiffness: 320, damping: 26 }}
          >
            {title && (
              <div className="modal-header">
                <div className="modal-title">{title}</div>
                <button className="icon-btn close-btn" onClick={onClose} aria-label="close">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M18 6 6 18M6 6l12 12" />
                  </svg>
                </button>
              </div>
            )}
            {!title && (
              <button className="icon-btn modal-close-float close-btn" onClick={onClose} aria-label="close">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            )}
            <div className="modal-body">{children}</div>
            {footer && <div className="modal-footer">{footer}</div>}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}