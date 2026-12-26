import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import katex from "katex";
import { api } from "../../lib/api";
import "katex/dist/katex.min.css";
import "../../styles/math-keyboard.css";

/**
 * 公式屏幕键盘（独立 Tauri 窗口 math-keyboard）
 *
 * 设计口径：这不是「软键盘仿真」，而是一块结构键盘——
 * 每个键显示的是它插入后长什么样（分式、根号、上下标、求和、多行对齐、占位符），
 * 图形足够大、一眼能认；单击即把 LaTeX 结构交给编辑器（emit "math-key-insert"），
 * 光标落在最该填的那个空格里（结构里都用 \placeholder{}）。
 */
type Key = {
  /** 键面显示的 LaTeX（也是插入的 LaTeX，除非另有 insert） */
  latex: string;
  label: string;
  insert?: string;
};

type Group = { title: string; keys: Key[] };

const GROUPS: Group[] = [
  {
    title: "分式与根号",
    keys: [
      { label: "分式", latex: "\\frac{\\placeholder{}}{\\placeholder{}}" },
      { label: "斜分式", latex: "\\placeholder{}/\\placeholder{}" },
      { label: "平方根", latex: "\\sqrt{\\placeholder{}}" },
      { label: "n 次根", latex: "\\sqrt[\\placeholder{}]{\\placeholder{}}" },
    ],
  },
  {
    title: "上下标",
    keys: [
      { label: "上标", latex: "\\placeholder{}^{\\placeholder{}}" },
      { label: "下标", latex: "\\placeholder{}_{\\placeholder{}}" },
      { label: "上下标", latex: "\\placeholder{}_{\\placeholder{}}^{\\placeholder{}}" },
      { label: "组合数", latex: "\\binom{\\placeholder{}}{\\placeholder{}}" },
    ],
  },
  {
    title: "求和与积分",
    keys: [
      { label: "求和", latex: "\\sum_{\\placeholder{}}^{\\placeholder{}}\\placeholder{}" },
      { label: "连乘", latex: "\\prod_{\\placeholder{}}^{\\placeholder{}}\\placeholder{}" },
      { label: "积分", latex: "\\int_{\\placeholder{}}^{\\placeholder{}}\\placeholder{}\\,d\\placeholder{}" },
      { label: "极限", latex: "\\lim_{\\placeholder{}\\to\\placeholder{}}\\placeholder{}" },
    ],
  },
  {
    title: "排版与占位",
    keys: [
      { label: "多行对齐", latex: "\\begin{aligned}\\placeholder{} &= \\placeholder{} \\\\ \\placeholder{} &= \\placeholder{}\\end{aligned}" },
      { label: "括号组", latex: "\\left(\\placeholder{}\\right)" },
      { label: "矩阵 2×2", latex: "\\begin{pmatrix}\\placeholder{} & \\placeholder{} \\\\ \\placeholder{} & \\placeholder{}\\end{pmatrix}" },
      { label: "占位符", latex: "\\placeholder{}" },
    ],
  },
  {
    title: "常用符号",
    keys: [
      { label: "π", latex: "\\pi " },
      { label: "±", latex: "\\pm " },
      { label: "≤", latex: "\\le " },
      { label: "≥", latex: "\\ge " },
      { label: "≠", latex: "\\ne " },
      { label: "≈", latex: "\\approx " },
      { label: "×", latex: "\\times " },
      { label: "÷", latex: "\\div " },
      { label: "∞", latex: "\\infty " },
      { label: "α", latex: "\\alpha " },
      { label: "β", latex: "\\beta " },
      { label: "θ", latex: "\\theta " },
      { label: "Δ", latex: "\\Delta " },
      { label: "∑", latex: "\\sum " },
      { label: "°", latex: "^{\\circ}" },
      { label: "箭头", latex: "\\to " },
    ],
  },
];

/** 结构键预览：静态 KaTeX（不交互、不可选中），保证大而清晰 */
function Preview({ latex, big }: { latex: string; big: boolean }) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(latex, {
        throwOnError: false,
        displayMode: big,
        output: "html",
        // \placeholder 是 KaTeX 没有的宏，不定义会在每个键上报错（整窗看起来就是一片空白）
        macros: { "\\placeholder": "\\square" },
        strict: false,
      });
    } catch (e) {
      void api.logLine(`[mathkbd] katex fail latex=${latex} err=${String(e)}`);
      return latex;
    }
  }, [latex, big]);
  return <span className="mk-preview" dangerouslySetInnerHTML={{ __html: html }} />;
}

export default function MathKeyboardPage() {
  const [pressed, setPressed] = useState<string | null>(null);
  const pressedTimer = useRef<number | null>(null);

  const send = useCallback((key: Key) => {
    void emit("math-key-insert", key.insert ?? key.latex);
    setPressed(key.label);
    if (pressedTimer.current) window.clearTimeout(pressedTimer.current);
    pressedTimer.current = window.setTimeout(() => setPressed(null), 140);
  }, []);

  useEffect(() => () => {
    if (pressedTimer.current) window.clearTimeout(pressedTimer.current);
  }, []);

  // 临时探针：确认这个窗口到底渲染出了什么（空白问题定位用，定位完删除）
  useEffect(() => {
    const probe = (tag: string) => {
      const root = document.querySelector(".mk-root") as HTMLElement | null;
      const r = root?.getBoundingClientRect();
      const keys = document.querySelectorAll(".mk-key").length;
      void api.logLine(
        `[mathkbd] ${tag} win=${window.innerWidth}x${window.innerHeight} dpr=${window.devicePixelRatio} ` +
          `root=${r ? `${Math.round(r.width)}x${Math.round(r.height)}@${Math.round(r.left)},${Math.round(r.top)}` : "none"} ` +
          `keys=${keys} bg=${root ? getComputedStyle(root).backgroundColor : "-"} vis=${document.visibilityState} theme=${document.documentElement.dataset.theme ?? "-"}`,
      );
    };
    probe("mount");
    const t1 = window.setTimeout(() => probe("t+400ms"), 400);
    const t2 = window.setTimeout(() => probe("t+1600ms"), 1600);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, []);

  const close = useCallback(() => {
    void emit("math-key-close", null);
    try {
      void getCurrentWindow().close();
    } catch {
      /* ignore */
    }
  }, []);

  return (
    <div className="mk-root">
      <div className="mk-titlebar" data-tauri-drag-region>
        <span className="mk-title" data-tauri-drag-region>公式键盘</span>
        <span className="mk-hint" data-tauri-drag-region>点结构即插入 · 可拖到任意位置</span>
        <button type="button" className="mk-close" title="关闭键盘" onClick={close}>
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
            <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" fill="none" />
          </svg>
        </button>
      </div>

      <div className="mk-body">
        {GROUPS.map((g) => (
          <section className="mk-group" key={g.title}>
            <div className="mk-group-title">{g.title}</div>
            <div className={g.title === "常用符号" ? "mk-grid is-symbols" : "mk-grid"}>
              {g.keys.map((k) => (
                <button
                  key={`${g.title}-${k.label}`}
                  type="button"
                  className={`mk-key${pressed === k.label ? " is-pressed" : ""}`}
                  title={k.label}
                  onClick={() => send(k)}
                >
                  <Preview latex={k.latex} big={g.title !== "常用符号"} />
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
