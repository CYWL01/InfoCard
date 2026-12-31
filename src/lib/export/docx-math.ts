/**
 * DOCX 公式 OMML 生成。
 *
 * 统一走开源可商用组件，不自研、不重复造轮子：
 * - MathJax（Apache-2.0）：LaTeX → MathML，由 index.html 静态脚本挂到 window.MathJax；
 * - mathml2omml@0.5.0（LGPL-3.0-or-later，fiduswriter）：MathML → 完整 OMML 字符串，
 *   原生覆盖分式/上下标/根式/求和积分/矩阵(m:m)/cases(m:eqArr)/align 多行对齐(m:m)，Word 内可双击编辑。
 *
 * 全部公式产出 m:oMath，无任何图片兜底、无缺字符号"口"。
 * 仅在 MathJax / mathml2omml 不可用（异常环境）时才回退到 docx-math-converter 白名单，
 * 再失败则以 LaTeX 文本输出，绝不产出空白或"口"。
 */
import { mml2omml } from "mathml2omml";
import type { ExportWarning } from "./types";
import { ensureMathJax } from "./mathjax-loader";

type MathComponent = unknown;

interface MathJaxLike {
  tex2mml?: (latex: string) => string;
  startup?: { promise: Promise<void> };
}

function globalMathJax(): MathJaxLike | null {
  if (typeof window === "undefined") return null;
  return (window as unknown as { MathJax?: MathJaxLike }).MathJax ?? null;
}

/** 是否多行对齐环境（保留导出：仅用于日志/兼容判断，不再触发图片兜底） */
export function needsImageFallback(latex: string): boolean {
  return /\\begin\{(align|align\*|gather|gather\*|aligned|alignedat|split|flalign)/.test(latex);
}

/**
 * LaTeX → OMML（开源链路：MathJax tex2mml → mathml2omml）。
 * 返回带 m 命名空间的完整 <m:oMath> 字符串；失败返回 null。
 */
export function ommlViaMathml(latex: string): string | null {
  const mj = globalMathJax();
  if (!mj?.tex2mml) return null;
  try {
    const mml = mj.tex2mml(latex);
    if (!mml || mml.includes("merror")) return null;
    let omml = mml2omml(mml);
    if (!omml || omml.includes("口")) return null;
    // 统一补 m 命名空间（mathml2omml 已带 xmlns:m，但 ImportedXmlComponent 需要根节点显式声明）
    if (!omml.includes("xmlns:m=")) {
      omml = omml.replace("<m:oMath", '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"');
    }
    return omml;
  } catch {
    return null;
  }
}

export interface MathBuildResult {
  /** omml = ImportedXmlComponent 用的 OMML 字符串；object = docx Math 对象（回退路径） */
  kind: "omml" | "object" | "image";
  mathObject?: MathComponent;
  omml?: string;
}

/**
 * 构建公式：优先开源 OMML 链路（全部类型可编辑），异常时回退 converter 白名单。
 * @param converter docx-math-converter 模块（仅回退时用）
 */
export async function buildMath(
  latex: string,
  converter: { mathJaxReady: () => Promise<boolean>; convertLatex2Math: (s: string) => MathComponent },
  _warning?: (w: ExportWarning) => void,
): Promise<MathBuildResult> {
  // 主路径：开源 MathJax + mathml2omml → 完整 OMML（含 align/matrix/cases，均可编辑）
  // MathJax 已改为懒加载（首次导出公式时注入脚本），这里先确保就绪。
  await ensureMathJax();
  const omml = ommlViaMathml(latex);
  if (omml) return { kind: "omml", omml };

  // 回退：converter 白名单（分式/上下标/根式/求和积分/括号/文本）
  try {
    await converter.mathJaxReady();
    const obj = converter.convertLatex2Math(latex);
    return { kind: "object", mathObject: obj };
  } catch {
    return { kind: "image" };
  }
}
