import { AnimatePresence, motion } from "framer-motion";
import { useToastStore } from "../store/toast";

export default function Toasts() {
  const toasts = useToastStore((s) => s.toasts);
  return (
    <div className="toast-wrap">
      <AnimatePresence>
        {toasts.map((t) => (
          <motion.div
            key={t.tag ? `tag-${t.tag}` : `id-${t.id}`}
            className={`toast ${t.kind}`}
            initial={{ opacity: 0, y: -12, scale: 0.96, filter: "blur(4px)" }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
            exit={{ opacity: 0, y: -8, scale: 0.97 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
          >
            {t.msg}
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}