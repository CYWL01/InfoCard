/**
 * MathJax 懒加载：仅 DOCX 导出公式时需要，不再由 index.html 同步加载。
 *
 * 以前 index.html 里用同步 <script src="/mathjax/tex-mml-chtml.js">（1.17MB）
 * 排在主模块之前，每个 WebView2（启动时共 10 个）首屏都要先加载、解析这份脚本，
 * 拖慢主界面首次显示。改为导出时按需注入一次，所有窗口共享同一 promise。
 */
interface MathJaxLike {
  tex2mml?: (latex: string) => string;
  startup?: { promise?: Promise<void> };
}

const MATHJAX_SRC = "/mathjax/tex-mml-chtml.js";

let loading: Promise<MathJaxLike | null> | null = null;

function current(): MathJaxLike | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { MathJax?: MathJaxLike };
  return w.MathJax && w.MathJax.tex2mml ? w.MathJax : null;
}

/** 确保 MathJax 已加载并可用于 tex2mml；失败返回 null（调用方走回退路径）。 */
export function ensureMathJax(): Promise<MathJaxLike | null> {
  const ready = current();
  if (ready) return Promise.resolve(ready);
  if (loading) return loading;
  loading = new Promise<MathJaxLike | null>((resolve) => {
    if (typeof document === "undefined") {
      resolve(null);
      return;
    }
    const done = async (ok: boolean) => {
      if (!ok) {
        loading = null; // 允许下次重试
        resolve(null);
        return;
      }
      const w = window as unknown as { MathJax?: MathJaxLike };
      try {
        if (w.MathJax?.startup?.promise) await w.MathJax.startup.promise;
      } catch {
        /* ignore */
      }
      resolve(current());
    };
    const existing = document.querySelector<HTMLScriptElement>(
      `script[data-mathjax="lazy"]`,
    );
    if (existing) {
      existing.addEventListener("load", () => void done(true), { once: true });
      existing.addEventListener("error", () => void done(false), { once: true });
      return;
    }
    const s = document.createElement("script");
    s.src = MATHJAX_SRC;
    s.async = true;
    s.dataset.mathjax = "lazy";
    s.onload = () => void done(true);
    s.onerror = () => void done(false);
    document.head.appendChild(s);
  });
  return loading;
}
