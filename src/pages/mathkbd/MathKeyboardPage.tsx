import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { emit } from "@tauri-apps/api/event";
import katex from "katex";
import { api } from "../../lib/api";
import {
  FULL_MATH_TEMPLATES,
  MATH_GRID_KINDS,
  buildMathGrid,
  type MathGridKind,
  type MathGridOp,
} from "../../lib/math-templates";
import "katex/dist/katex.min.css";
import "../../styles/math-keyboard.css";

/**
 * 公式屏幕键盘（独立 Tauri 窗口 math-keyboard）
 *
 * 结构键显示插入后的样子（\placeholder{} 渲染成空方框），单击把 LaTeX
 * 交给公式弹窗插入；分类页覆盖常用符号、结构与整条公式模板，避免一屏滚不完。
 */
type Key = {
  latex: string;
  label: string;
  insert?: string;
};

type Tab = {
  title: string;
  /** structure = 大号结构键，symbol = 密集符号键，template = 整条完整公式 */
  kind: "structure" | "symbol" | "template";
  groups: { title: string; keys: Key[] }[];
};

const sym = (pairs: [string, string][]): Key[] =>
  pairs.map(([label, latex]) => ({ label, latex }));

const str = (pairs: [string, string][]): Key[] =>
  pairs.map(([label, latex]) => ({ label, latex }));

const TABS: Tab[] = [
  {
    title: "结构",
    kind: "structure",
    groups: [
      {
        title: "分式与根号",
        keys: str([
          ["分式", "\\frac{\\placeholder{}}{\\placeholder{}}"],
          ["斜分式", "\\placeholder{}/\\placeholder{}"],
          ["平方根", "\\sqrt{\\placeholder{}}"],
          ["n 次根", "\\sqrt[\\placeholder{}]{\\placeholder{}}"],
          ["繁分式", "\\dfrac{\\placeholder{}}{\\placeholder{}}"],
        ]),
      },
      {
        title: "上下标与修饰",
        keys: str([
          ["上标", "\\placeholder{}^{\\placeholder{}}"],
          ["下标", "\\placeholder{}_{\\placeholder{}}"],
          ["上下标", "\\placeholder{}_{\\placeholder{}}^{\\placeholder{}}"],
          ["上划线", "\\overline{\\placeholder{}}"],
          ["下划线", "\\underline{\\placeholder{}}"],
          ["帽号", "\\hat{\\placeholder{}}"],
          ["向量", "\\vec{\\placeholder{}}"],
          ["点号", "\\dot{\\placeholder{}}"],
        ]),
      },
      {
        title: "求和与积分",
        keys: str([
          ["求和", "\\sum_{\\placeholder{}}^{\\placeholder{}}\\placeholder{}"],
          ["连乘", "\\prod_{\\placeholder{}}^{\\placeholder{}}\\placeholder{}"],
          ["积分", "\\int_{\\placeholder{}}^{\\placeholder{}}\\placeholder{}\\,d\\placeholder{}"],
          ["极限", "\\lim_{\\placeholder{}\\to\\placeholder{}}\\placeholder{}"],
          ["二重积分", "\\iint_{\\placeholder{}}\\placeholder{}\\,d\\placeholder{}"],
          ["曲线积分", "\\oint_{\\placeholder{}}\\placeholder{}"],
          ["导数", "\\frac{d\\placeholder{}}{d\\placeholder{}}"],
          ["偏导", "\\frac{\\partial\\placeholder{}}{\\partial\\placeholder{}}"],
        ]),
      },
      {
        title: "括号与对齐",
        keys: str([
          ["圆括号", "\\left(\\placeholder{}\\right)"],
          ["方括号", "\\left[\\placeholder{}\\right]"],
          ["花括号", "\\left\\{\\placeholder{}\\right\\}"],
          ["绝对值", "\\left|\\placeholder{}\\right|"],
          ["多行对齐", "\\begin{aligned}\\placeholder{} &= \\placeholder{} \\\\ \\placeholder{} &= \\placeholder{}\\end{aligned}"],
          ["分段函数", "\\begin{cases}\\placeholder{} & \\placeholder{} \\\\ \\placeholder{} & \\placeholder{}\\end{cases}"],
          ["矩阵 2×2", "\\begin{pmatrix}\\placeholder{} & \\placeholder{} \\\\ \\placeholder{} & \\placeholder{}\\end{pmatrix}"],
          ["占位符", "\\placeholder{}"],
        ]),
      },
    ],
  },
  {
    title: "希腊字母",
    kind: "symbol",
    groups: [
      {
        title: "小写",
        keys: sym([
          ["α", "\\alpha "], ["β", "\\beta "], ["γ", "\\gamma "], ["δ", "\\delta "],
          ["ε", "\\varepsilon "], ["ζ", "\\zeta "], ["η", "\\eta "], ["θ", "\\theta "],
          ["ι", "\\iota "], ["κ", "\\kappa "], ["λ", "\\lambda "], ["μ", "\\mu "],
          ["ν", "\\nu "], ["ξ", "\\xi "], ["π", "\\pi "], ["ρ", "\\rho "],
          ["σ", "\\sigma "], ["τ", "\\tau "], ["υ", "\\upsilon "], ["φ", "\\varphi "],
          ["χ", "\\chi "], ["ψ", "\\psi "], ["ω", "\\omega "], ["ϑ", "\\vartheta "],
        ]),
      },
      {
        title: "大写",
        keys: sym([
          ["Γ", "\\Gamma "], ["Δ", "\\Delta "], ["Θ", "\\Theta "], ["Λ", "\\Lambda "],
          ["Ξ", "\\Xi "], ["Π", "\\Pi "], ["Σ", "\\Sigma "], ["Υ", "\\Upsilon "],
          ["Φ", "\\Phi "], ["Ψ", "\\Psi "], ["Ω", "\\Omega "], ["∞", "\\infty "],
        ]),
      },
    ],
  },
  {
    title: "运算关系",
    kind: "symbol",
    groups: [
      {
        title: "四则与比较",
        keys: sym([
          ["±", "\\pm "], ["∓", "\\mp "], ["×", "\\times "], ["÷", "\\div "],
          ["⋅", "\\cdot "], ["∘", "\\circ "], ["≤", "\\le "], ["≥", "\\ge "],
          ["≪", "\\ll "], ["≫", "\\gg "], ["≠", "\\ne "], ["≈", "\\approx "],
          ["≡", "\\equiv "], ["∼", "\\sim "], ["≃", "\\simeq "], ["∝", "\\propto "],
          ["=", "= "], ["<", "< "], [">", "> "], ["°", "^{\\circ}"],
        ]),
      },
      {
        title: "集合与逻辑",
        keys: sym([
          ["∈", "\\in "], ["∉", "\\notin "], ["⊂", "\\subset "], ["⊃", "\\supset "],
          ["⊆", "\\subseteq "], ["⊇", "\\supseteq "], ["∪", "\\cup "], ["∩", "\\cap "],
          ["⋃", "\\bigcup "], ["⋂", "\\bigcap "], ["∅", "\\emptyset "], ["∀", "\\forall "],
          ["∃", "\\exists "], ["∄", "\\nexists "], ["∴", "\\therefore "], ["∵", "\\because "],
          ["¬", "\\neg "], ["∧", "\\wedge "], ["∨", "\\vee "], ["⊕", "\\oplus "],
          ["⊗", "\\otimes "], ["⊥", "\\perp "], ["∥", "\\parallel "], ["∠", "\\angle "],
        ]),
      },
    ],
  },
  {
    title: "微积分",
    kind: "symbol",
    groups: [
      {
        title: "算子与符号",
        keys: sym([
          ["∑", "\\sum "], ["∏", "\\prod "], ["∫", "\\int "], ["∬", "\\iint "],
          ["∭", "\\iiint "], ["∮", "\\oint "], ["lim", "\\lim "], ["∂", "\\partial "],
          ["∇", "\\nabla "], ["∞", "\\infty "], ["d", "\\,d"], ["′", "'"],
          ["¯", "\\overline{\\placeholder{}}"], ["^", "^{\\placeholder{}}"], ["_", "_{\\placeholder{}}"], ["√", "\\sqrt{\\placeholder{}}"],
        ]),
      },
      {
        title: "常用微积分式",
        keys: str([
          ["∑_{i=1}^n", "\\sum_{i=1}^{n}\\placeholder{}"],
          ["∫_a^b", "\\int_{a}^{b}\\placeholder{}\\,dx"],
          ["lim_{x→0}", "\\lim_{x\\to 0}\\placeholder{}"],
          ["d/dx", "\\frac{d}{dx}\\placeholder{}"],
          ["∂/∂x", "\\frac{\\partial}{\\partial x}\\placeholder{}"],
          ["组合数", "\\binom{\\placeholder{}}{\\placeholder{}}"],
        ]),
      },
    ],
  },
  {
    title: "矩阵排版",
    kind: "structure",
    groups: [
      {
        title: "矩阵与行列式",
        keys: str([
          ["2×2 圆括号", buildMathGrid("pmatrix", 2, 2)],
          ["3×3 圆括号", buildMathGrid("pmatrix", 3, 3)],
          ["4×4 圆括号", buildMathGrid("pmatrix", 4, 4)],
          ["方括号 2×2", buildMathGrid("bmatrix", 2, 2)],
          ["方括号 3×3", buildMathGrid("bmatrix", 3, 3)],
          ["行列式 2×2", buildMathGrid("vmatrix", 2, 2)],
          ["行列式 3×3", buildMathGrid("vmatrix", 3, 3)],
          ["花括号矩阵", buildMathGrid("Bmatrix", 2, 2)],
          ["双竖线矩阵", buildMathGrid("Vmatrix", 2, 2)],
          ["无括号矩阵", buildMathGrid("matrix", 2, 2)],
          ["分段函数", buildMathGrid("cases", 2, 2)],
          ["多行对齐", buildMathGrid("aligned", 2, 2)],
          ["方程组", buildMathGrid("system", 2, 2)],
          ["多行居中", buildMathGrid("gathered", 3, 1)],
          ["自定义阵列", buildMathGrid("array", 2, 2)],
          ["上括号", "\\overbrace{\\placeholder{}}^{\\placeholder{}}"],
          ["下括号", "\\underbrace{\\placeholder{}}_{\\placeholder{}}"],
        ]),
      },
    ],
  },
  {
    title: "箭头几何",
    kind: "symbol",
    groups: [
      {
        title: "箭头",
        keys: sym([
          ["→", "\\to "], ["←", "\\leftarrow "], ["↔", "\\leftrightarrow "], ["⇒", "\\Rightarrow "],
          ["⇐", "\\Leftarrow "], ["⇔", "\\Leftrightarrow "], ["↦", "\\mapsto "], ["↗", "\\nearrow "],
          ["↘", "\\searrow "], ["↑", "\\uparrow "], ["↓", "\\downarrow "], ["⇄", "\\rightleftarrows "],
        ]),
      },
      {
        title: "几何与运算",
        keys: sym([
          ["△", "\\triangle "], ["□", "\\square "], ["⊥", "\\perp "], ["∥", "\\parallel "],
          ["∠", "\\angle "], ["°", "^{\\circ}"], ["⊙", "\\odot "], ["⊗", "\\otimes "],
          ["⊕", "\\oplus "], ["⊂", "\\subset "], ["∪", "\\cup "], ["∩", "\\cap "],
        ]),
      },
    ],
  },
  {
    title: "整条模板",
    kind: "template",
    groups: [
      {
        title: "点击即插入完整公式（内容与结构一次到位）",
        keys: FULL_MATH_TEMPLATES.map((t) => ({ label: t.label, latex: t.latex })),
      },
    ],
  },
];

/** 结构键预览：静态 KaTeX（不交互、不可选中），保证大而清晰 */
function Preview({ latex, big, template, label }: { latex: string; big: boolean; template: boolean; label: string }) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(latex, {
        throwOnError: false,
        displayMode: false,
        output: "html",
        // \placeholder 是 KaTeX 没有的宏，不定义会在每个键上报错（整窗看起来就是一片空白）
        macros: { "\\placeholder": "\\square" },
        strict: false,
      });
    } catch (e) {
      void api.logLine(`[mathkbd] katex fail latex=${latex} err=${String(e)}`);
      return latex;
    }
  }, [latex]);
  return (
    <>
      {template && <span className="mk-tpl-label">{label}</span>}
      <span className="mk-preview" data-big={big ? "1" : undefined} dangerouslySetInnerHTML={{ __html: html }} />
    </>
  );
}

export default function MathKeyboardPage() {
  const [tab, setTab] = useState(0);
  const [pressed, setPressed] = useState<string | null>(null);
  const [gridKind, setGridKind] = useState<MathGridKind>("pmatrix");
  const [gridRows, setGridRows] = useState(2);
  const [gridCols, setGridCols] = useState(2);
  const pressedTimer = useRef<number | null>(null);
  const current = TABS[tab] ?? TABS[0];
  const gridMeta = MATH_GRID_KINDS.find((g) => g.id === gridKind) ?? MATH_GRID_KINDS[0];

  const send = useCallback((key: Key) => {
    void emit("math-key-insert", key.insert ?? key.latex);
    setPressed(key.label);
    if (pressedTimer.current) window.clearTimeout(pressedTimer.current);
    pressedTimer.current = window.setTimeout(() => setPressed(null), 140);
  }, []);

  const sendGridOp = useCallback((op: MathGridOp) => {
    void emit("math-grid-op", op);
  }, []);

  useEffect(() => () => {
    if (pressedTimer.current) window.clearTimeout(pressedTimer.current);
  }, []);

  const close = useCallback(() => {
    void api.closeMathKeyboard().catch((e) => {
      void api.showToast(`关闭公式键盘失败：${String(e)}`, "err").catch(() => {});
    });
  }, []);

  return (
    <div className="mk-root">
      <div className="mk-titlebar" data-tauri-drag-region>
        <span className="mk-title" data-tauri-drag-region>公式键盘</span>
        <span className="mk-hint" data-tauri-drag-region>点结构或整条模板即插入 · 可拖到任意位置</span>
        <button type="button" className="mk-close" title="关闭键盘" onClick={close}>
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
            <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" fill="none" />
          </svg>
        </button>
      </div>

      <div className="mk-tabs" role="tablist" aria-label="公式分类">
        {TABS.map((t, i) => (
          <button
            key={t.title}
            type="button"
            role="tab"
            aria-selected={i === tab}
            className={`mk-tab${i === tab ? " active" : ""}`}
            onClick={() => setTab(i)}
          >
            {t.title}
          </button>
        ))}
      </div>

      <div className="mk-body">
        {current.title === "矩阵排版" && (
          <div className="mk-grid-builder">
            <select
              value={gridKind}
              aria-label="矩阵或对齐结构类型"
              onChange={(e) => {
                const nextKind = e.target.value as MathGridKind;
                const nextMeta = MATH_GRID_KINDS.find((g) => g.id === nextKind);
                setGridKind(nextKind);
                if (nextMeta && !nextMeta.allowCols) setGridCols(1);
                else if (nextMeta && gridCols < 2) setGridCols(nextMeta.defaultCols);
              }}
            >
              {MATH_GRID_KINDS.map((g) => (
                <option key={g.id} value={g.id}>{g.label}</option>
              ))}
            </select>
            <label>
              行
              <input
                type="number"
                min={1}
                max={12}
                value={gridRows}
                onChange={(e) => setGridRows(Math.max(1, Math.min(12, Number(e.target.value) || 1)))}
              />
            </label>
            {gridMeta.allowCols && (
              <label>
                列
                <input
                  type="number"
                  min={1}
                  max={12}
                  value={gridCols}
                  onChange={(e) => setGridCols(Math.max(1, Math.min(12, Number(e.target.value) || 1)))}
                />
              </label>
            )}
            <button
              type="button"
              className="mk-grid-btn is-primary"
              onClick={() => send({ label: "自定义", latex: buildMathGrid(gridKind, gridRows, gridMeta.allowCols ? gridCols : 1) })}
            >
              插入 {gridRows}×{gridMeta.allowCols ? gridCols : 1}
            </button>
            <button type="button" className="mk-grid-btn" title="给当前公式环境加一行" onClick={() => sendGridOp("addRow")}>+行</button>
            <button type="button" className="mk-grid-btn" title="从当前公式环境删一行" onClick={() => sendGridOp("removeRow")}>−行</button>
            <button type="button" className="mk-grid-btn" title="给当前公式环境加一列" onClick={() => sendGridOp("addCol")}>+列</button>
            <button type="button" className="mk-grid-btn" title="从当前公式环境删一列" onClick={() => sendGridOp("removeCol")}>−列</button>
          </div>
        )}
        {current.groups.map((g) => (
          <section className="mk-group" key={`${current.title}-${g.title}`}>
            <div className="mk-group-title">{g.title}</div>
            <div className={`mk-grid is-${current.kind}`}>
              {g.keys.map((k) => (
                <button
                  key={`${g.title}-${k.label}`}
                  type="button"
                  className={`mk-key${pressed === k.label ? " is-pressed" : ""}`}
                  title={k.label}
                  onClick={() => send(k)}
                >
                  <Preview latex={k.latex} label={k.label} big={current.kind === "structure"} template={current.kind === "template"} />
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
