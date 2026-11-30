/**
 * LaTeX → 可读纯文本近似（Excel/CSV/TXT 用）。
 *
 * XLSX 单元格不支持 Word 那种可编辑 OMML 数学对象，因此按用户选择①，
 * 把公式转成可搜索、可复制的纯文本：Unicode √ ± × ÷ 与上下标。
 * 这是展示层降级，不改动任何 LaTeX 源码（Markdown/Word/HTML 仍是原样）。
 */

/** 把 LaTeX 命令参数花括号内容取出（支持一层嵌套） */
function arg(src: string, start: number): { text: string; end: number } {
  if (src[start] !== "{") return { text: src[start] ?? "", end: start + 1 };
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return { text: src.slice(start + 1, i), end: i + 1 };
    }
  }
  return { text: src.slice(start + 1), end: src.length };
}

const SUP: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵",
  "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻",
  "=": "⁼", "n": "ⁿ", "i": "ⁱ", "x": "ˣ", "y": "ʸ",
};
const SUB: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅",
  "6": "₆", "7": "₇", "8": "₈", "9": "₉", "+": "₊", "-": "₋",
  "=": "₌", "i": "ᵢ", "j": "ⱼ", "n": "ₙ", "x": "ₓ",
};

const SYMBOLS: Record<string, string> = {
  pm: "±", mp: "∓", times: "×", div: "÷", cdot: "·", ast: "∗",
  le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠",
  approx: "≈", equiv: "≡", propto: "∝", infty: "∞",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", theta: "θ", lambda: "λ",
  mu: "μ", pi: "π", sigma: "σ", phi: "φ", omega: "ω",
  sum: "Σ", prod: "Π", int: "∫", partial: "∂", nabla: "∇",
  to: "→", rightarrow: "→", leftarrow: "←", Rightarrow: "⇒",
  sin: "sin", cos: "cos", tan: "tan", log: "log", ln: "ln", lim: "lim",
  max: "max", min: "min", exp: "exp",
};

/** 递归渲染 LaTeX 片段 */
function render(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      // 转义字面字符 \{ \} \$ \\ 等
      const next = src[i + 1];
      if (next && "\\{}$&#%_".includes(next)) {
        out += next;
        i += 2;
        continue;
      }
      // 读取命令名
      const m = /^[A-Za-z]+/.exec(src.slice(i + 1));
      if (!m) { out += ch; i++; continue; }
      const cmd = m[0];
      const rest = i + 1 + cmd.length;
      if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
        const a = arg(src, rest);
        const b = arg(src, a.end);
        out += `(${render(a.text)})/(${render(b.text)})`;
        i = b.end;
        continue;
      }
      if (cmd === "sqrt") {
        const a = arg(src, rest);
        out += `√(${render(a.text)})`;
        i = a.end;
        continue;
      }
      if (cmd === "left" || cmd === "right" || cmd === "big" || cmd === "Big" || cmd === "biggg") { i = rest; continue; }
      if (cmd === "text" || cmd === "mathrm" || cmd === "operatorname") {
        const a = arg(src, rest);
        out += render(a.text);
        i = a.end;
        continue;
      }
      if (cmd === "begin" || cmd === "end") {
        const a = arg(src, rest);
        out += a.text === "aligned" || a.text === "gathered" ? " " : " ";
        i = a.end;
        continue;
      }
      if (cmd === "quad" || cmd === "qquad" || cmd === "," || cmd === ";" || cmd === "!" || cmd === " ") { out += " "; i = rest; continue; }
      out += SYMBOLS[cmd] ?? cmd;
      i = rest;
      continue;
    }
    if (ch === "{" || ch === "}") { i++; continue; }
    if (ch === "^" || ch === "_") {
      const a = arg(src, i + 1);
      const body = render(a.text);
      const map = ch === "^" ? SUP : SUB;
      if (/^[0-9+\-=nixyj]+$/.test(a.text)) {
        out += [...a.text].map((c) => map[c] ?? c).join("");
      } else {
        out += `${ch}(${body})`;
      }
      i = a.end;
      continue;
    }
    if (ch === "&" || ch === "$") { out += " "; i++; continue; }
    out += ch;
    i++;
  }
  return out;
}

/** LaTeX → 可读文本；清洗多余空白，保留换行（多行公式） */
export function mathToPlainText(latex: string): string {
  const text = render(latex)
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^\s+|\s+$/g, "");
  // 常见美化：多项式分式外层括号去掉（(x)/(y) → x/y 仅在分子分母都是单项时）
  return text
    .replace(/\(([0-9A-Za-z]+)\)\/\(([0-9A-Za-z]+)\)/g, "$1/$2")
    .replace(/\s*,\s*/g, ", ");
}
