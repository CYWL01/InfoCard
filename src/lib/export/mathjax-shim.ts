/**
 * MathJax shim：docx-math-converter 的 browser 字段把 mathjax 映射到 es5 单文件，
 * 该 2MB 文件在 Windows + esbuild 下打包会触发临时文件 "Access is denied"。
 * 这里把它 alias 成轻量模块：真正的 MathJax 由 index.html 的静态 <script> 挂到
 * window.MathJax，shim 只暴露 converter 需要的 init()/tex2mml 入口。
 *
 * converter 源码用法（浏览器分支）：
 *   MathJax = window.MathJax;              // mathJaxReady()
 *   MathJax.tex2mml(latex)                 // latex2MathMl()
 * Node 分支才走 mathjax.init()，浏览器不会调用，故 shim 的 init 仅兜底。
 */
interface MathJaxLike {
  tex2mml?: (latex: string) => string;
  startup?: { promise: Promise<void> };
  init?: (cfg: unknown) => Promise<MathJaxLike>;
}

function globalMathJax(): MathJaxLike {
  return (window as unknown as { MathJax?: MathJaxLike }).MathJax ?? {};
}

import { ensureMathJax } from "./mathjax-loader";

const shim = {
  /** 浏览器分支兜底：等 MathJax 懒加载完成 */
  async init(_cfg?: unknown): Promise<MathJaxLike> {
    const loaded = (await ensureMathJax()) as MathJaxLike | null;
    const mj = loaded ?? globalMathJax();
    if (mj.startup?.promise) await mj.startup.promise;
    return mj;
  },
  tex2mml(latex: string): string {
    const mj = globalMathJax();
    if (!mj.tex2mml) throw new Error("MathJax 未加载");
    return mj.tex2mml(latex);
  },
};

export default shim;
