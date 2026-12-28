/**
 * 整条公式模板：一键插入完整公式的内容与结构，不含 \placeholder 空位。
 * 供公式弹窗、工具栏一键入口、公式键盘「整条模板」分页共用，
 * 统一走公式节点落库与导出链路（KaTeX 预览 / MathLive / DOCX OMML）。
 */
export type FullMathTemplate = {
  label: string;
  latex: string;
  /** 复杂多行/分式公式默认独立成块；简单恒等式可内联 */
  display?: boolean;
};

export const FULL_MATH_TEMPLATES: FullMathTemplate[] = [
  { label: "二次方程求根", latex: "x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}", display: true },
  { label: "勾股定理", latex: "a^2 + b^2 = c^2" },
  { label: "二项式定理", latex: "(a + b)^n = \\sum_{k=0}^{n} \\binom{n}{k} a^{n-k} b^k", display: true },
  { label: "欧拉公式", latex: "e^{i\\pi} + 1 = 0" },
  { label: "三角恒等式", latex: "\\sin^2\\theta + \\cos^2\\theta = 1" },
  { label: "和差角公式", latex: "\\sin(\\alpha + \\beta) = \\sin\\alpha\\cos\\beta + \\cos\\alpha\\sin\\beta", display: true },
  { label: "对数换底", latex: "\\log_a b = \\frac{\\ln b}{\\ln a}" },
  { label: "导数定义", latex: "f'(x) = \\lim_{h \\to 0} \\frac{f(x+h) - f(x)}{h}", display: true },
  { label: "微积分基本定理", latex: "\\int_a^b f'(x)\\,dx = f(b) - f(a)", display: true },
  { label: "高斯积分", latex: "\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}", display: true },
  { label: "正态分布密度", latex: "f(x) = \\frac{1}{\\sigma\\sqrt{2\\pi}} e^{-\\frac{(x-\\mu)^2}{2\\sigma^2}}", display: true },
  { label: "泰勒展开", latex: "f(x) = \\sum_{n=0}^{\\infty} \\frac{f^{(n)}(a)}{n!}(x-a)^n", display: true },
  { label: "排列与组合", latex: "A_n^m = \\frac{n!}{(n-m)!},\\quad C_n^m = \\frac{n!}{m!(n-m)!}", display: true },
  { label: "等差数列求和", latex: "\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}", display: true },
  { label: "两点间距离", latex: "d = \\sqrt{(x_2 - x_1)^2 + (y_2 - y_1)^2}", display: true },
  { label: "向量点积", latex: "\\mathbf{a} \\cdot \\mathbf{b} = \\|\\mathbf{a}\\|\\,\\|\\mathbf{b}\\|\\cos\\theta", display: true },
  { label: "欧姆定律", latex: "U = IR" },
  { label: "平方差公式", latex: "a^2 - b^2 = (a + b)(a - b)" },
];

/** 可自由增减行列数的多占位公式结构 */
export type MathGridKind =
  | "pmatrix"
  | "bmatrix"
  | "vmatrix"
  | "Bmatrix"
  | "Vmatrix"
  | "matrix"
  | "cases"
  | "aligned"
  | "gathered"
  | "system"
  | "array";

export type MathGridOp = "addRow" | "removeRow" | "addCol" | "removeCol";

export const MATH_GRID_KINDS: {
  id: MathGridKind;
  label: string;
  defaultRows: number;
  defaultCols: number;
  /** 是否支持列数调整（gathered 固定单列） */
  allowCols: boolean;
}[] = [
  { id: "pmatrix", label: "圆括号矩阵", defaultRows: 2, defaultCols: 2, allowCols: true },
  { id: "bmatrix", label: "方括号矩阵", defaultRows: 2, defaultCols: 2, allowCols: true },
  { id: "vmatrix", label: "行列式", defaultRows: 2, defaultCols: 2, allowCols: true },
  { id: "Bmatrix", label: "花括号矩阵", defaultRows: 2, defaultCols: 2, allowCols: true },
  { id: "Vmatrix", label: "双竖线矩阵", defaultRows: 2, defaultCols: 2, allowCols: true },
  { id: "matrix", label: "无括号矩阵", defaultRows: 2, defaultCols: 2, allowCols: true },
  { id: "cases", label: "分段函数", defaultRows: 2, defaultCols: 2, allowCols: true },
  { id: "aligned", label: "多行对齐", defaultRows: 2, defaultCols: 2, allowCols: true },
  { id: "system", label: "方程组", defaultRows: 2, defaultCols: 2, allowCols: true },
  { id: "gathered", label: "多行居中", defaultRows: 2, defaultCols: 1, allowCols: false },
  { id: "array", label: "自定义阵列", defaultRows: 2, defaultCols: 2, allowCols: true },
];

const EDITABLE_ENV_RE = /\\begin\{(pmatrix|bmatrix|vmatrix|Bmatrix|Vmatrix|matrix|cases|aligned|align\*?|gathered|gather\*?|array)\}/;

const clampGrid = (n: number) => Math.max(1, Math.min(12, Math.round(n || 1)));

/** 生成指定结构与行列数的 LaTeX（默认使用 MathLive \placeholder{} 空位） */
export function buildMathGrid(
  kind: MathGridKind,
  rows: number,
  cols: number,
  cell = "\\placeholder{}",
): string {
  const r = clampGrid(rows);
  const c = kind === "gathered" ? 1 : clampGrid(cols);
  const makeRow = () => {
    if ((kind === "aligned" || kind === "system") && c === 2) {
      return `${cell} &= ${cell}`;
    }
    return Array.from({ length: c }, () => cell).join(" & ");
  };
  const body = Array.from({ length: r }, makeRow).join(" \\\\ ");
  if (kind === "system") {
    return `\\left\\{\\begin{aligned}${body}\\end{aligned}\\right.`;
  }
  if (kind === "array") {
    const spec = "c".repeat(c);
    return `\\begin{array}{${spec}}${body}\\end{array}`;
  }
  return `\\begin{${kind}}${body}\\end{${kind}}`;
}

/** 判断 LaTeX 是否包含可增减行列的环境 */
export function hasMathGrid(latex: string): boolean {
  return EDITABLE_ENV_RE.test(latex);
}

type EnvSpan = {
  env: string;
  start: number;
  bodyStart: number;
  bodyEnd: number;
  end: number;
  arraySpecRange?: [number, number];
};

const EDITABLE_ENVS = new Set([
  "pmatrix",
  "bmatrix",
  "vmatrix",
  "Bmatrix",
  "Vmatrix",
  "matrix",
  "cases",
  "aligned",
  "align",
  "align*",
  "gathered",
  "gather",
  "gather*",
  "array",
]);

/** 按顶层嵌套深度查找目标可编辑环境（优先取最后一个，方便连续扩缩刚插入的结构） */
function findEditableEnv(latex: string): EnvSpan | null {
  const tokenRe = /\\(begin|end)\{([a-zA-Z*]+)\}/g;
  const stack: { env: string; start: number; bodyStart: number; arraySpecRange?: [number, number] }[] = [];
  let last: EnvSpan | null = null;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(latex)) !== null) {
    const kind = m[1];
    const env = m[2];
    if (kind === "begin") {
      let bodyStart = m.index + m[0].length;
      let arraySpecRange: [number, number] | undefined;
      if (env === "array" && latex[bodyStart] === "{") {
        let depth = 1;
        let i = bodyStart + 1;
        while (i < latex.length && depth > 0) {
          if (latex[i] === "{" && latex[i - 1] !== "\\") depth++;
          else if (latex[i] === "}" && latex[i - 1] !== "\\") depth--;
          i++;
        }
        if (depth === 0) {
          arraySpecRange = [bodyStart + 1, i - 1];
          bodyStart = i;
        }
      }
      stack.push({ env, start: m.index, bodyStart, arraySpecRange });
    } else {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].env !== env) continue;
        const open = stack[i];
        stack.length = i;
        if (EDITABLE_ENVS.has(env)) {
          last = {
            env,
            start: open.start,
            bodyStart: open.bodyStart,
            bodyEnd: m.index,
            end: m.index + m[0].length,
            arraySpecRange: open.arraySpecRange,
          };
        }
        break;
      }
    }
  }
  return last;
}

/** 按顶层分隔符切分（忽略 {} 与 \begin...\end 内部） */
function splitTopLevel(input: string, sep: "\\\\" | "&"): string[] {
  const parts: string[] = [];
  let brace = 0;
  let envDepth = 0;
  let curStart = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\\") {
      if (input.startsWith("\\begin{", i)) {
        envDepth++;
        i += 6;
        continue;
      }
      if (input.startsWith("\\end{", i)) {
        envDepth = Math.max(0, envDepth - 1);
        i += 4;
        continue;
      }
      if (sep === "\\\\" && brace === 0 && envDepth === 0 && input[i + 1] === "\\") {
        parts.push(input.slice(curStart, i));
        i += 1;
        curStart = i + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (sep === "&" && ch === "&" && brace === 0 && envDepth === 0) {
      parts.push(input.slice(curStart, i));
      curStart = i + 1;
    }
  }
  parts.push(input.slice(curStart));
  return parts;
}

/** 保持原有 `&=` 紧密排版，其余单元格用 ` & ` 连接 */
function joinRowCells(cells: string[]): string {
  if (!cells.length) return "";
  let out = cells[0];
  for (let i = 1; i < cells.length; i++) {
    const cur = cells[i];
    out += cur.startsWith("=") ? ` &${cur}` : ` & ${cur}`;
  }
  return out;
}

/** 对 LaTeX 中最后一个可编辑多行/多列环境执行 +行 / −行 / +列 / −列 */
export function adjustMathGrid(
  latex: string,
  op: MathGridOp,
  cell = "\\placeholder{}",
): string | null {
  const span = findEditableEnv(latex);
  if (!span) return null;
  const body = latex.slice(span.bodyStart, span.bodyEnd);
  const rawRows = splitTopLevel(body, "\\\\");
  const rows = rawRows.map((row) => splitTopLevel(row, "&").map((c) => c.trim()));
  if (!rows.length) return null;

  const isSingleColEnv = span.env === "gathered" || span.env === "gather" || span.env === "gather*";
  let maxCols = Math.max(1, ...rows.map((r) => r.length));
  if (isSingleColEnv) maxCols = 1;

  let nextBody: string;
  if (op === "addRow") {
    if (rows.length >= 12) return latex;
    const isAlignLike = span.env === "aligned" || span.env === "align" || span.env === "align*";
    const newRow = isAlignLike && maxCols === 2
      ? [cell, `= ${cell}`]
      : Array.from({ length: maxCols }, () => cell);
    nextBody = [...rawRows.map((r) => r.trim()), joinRowCells(newRow)].join(" \\\\ ");
  } else if (op === "removeRow") {
    if (rows.length <= 1) return latex;
    nextBody = rawRows.slice(0, -1).map((r) => r.trim()).join(" \\\\ ");
  } else if (op === "addCol") {
    if (isSingleColEnv || maxCols >= 12) return latex;
    for (const r of rows) {
      while (r.length < maxCols) r.push(cell);
      r.push(cell);
    }
    maxCols += 1;
    nextBody = rows.map(joinRowCells).join(" \\\\ ");
  } else {
    if (isSingleColEnv || maxCols <= 1) return latex;
    for (const r of rows) {
      if (r.length > 1) r.pop();
    }
    maxCols -= 1;
    nextBody = rows.map(joinRowCells).join(" \\\\ ");
  }

  let head = latex.slice(span.start, span.bodyStart);
  if (span.env === "array" && span.arraySpecRange) {
    const specStart = span.arraySpecRange[0] - span.start;
    const specEnd = span.arraySpecRange[1] - span.start;
    head = head.slice(0, specStart) + "c".repeat(maxCols) + head.slice(specEnd);
  }
  const tail = latex.slice(span.bodyEnd, span.end);
  return latex.slice(0, span.start) + head + nextBody + tail + latex.slice(span.end);
}
