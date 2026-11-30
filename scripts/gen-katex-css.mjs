/**
 * 生成自包含 KaTeX CSS：把 katex.min.css 中的 woff2 字体内联为 base64。
 * 供 HTML 导出单文件使用（换机器不变形，不依赖外部字体文件）。
 * 只保留 woff2 格式（WebView2/现代浏览器均支持），体积约 400KB。
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cssPath = resolve(root, "node_modules/katex/dist/katex.min.css");
const fontDir = resolve(root, "node_modules/katex/dist/fonts");
const outPath = resolve(root, "src/lib/export/katex-inline-css.ts");

if (!existsSync(cssPath)) {
  console.error("[gen-katex-css] 找不到 katex.min.css");
  process.exit(1);
}

let css = readFileSync(cssPath, "utf8");
// 每个 @font-face 的 src 三段 woff2/woff/ttf → 只保留内联 woff2
css = css.replace(/url\(fonts\/([^)]+\.woff2)\)\s*format\("woff2"\),\s*url\(fonts\/[^)]+\.woff\)\s*format\("woff"\),\s*url\(fonts\/[^)]+\.ttf\)\s*format\("truetype"\)/g,
  (_m, name) => {
    const buf = readFileSync(resolve(fontDir, name));
    return `url(data:font/woff2;base64,${buf.toString("base64")}) format("woff2")`;
  });
// 兜底：若还有其它 fonts/ 引用，直接内联对应文件
css = css.replace(/url\(fonts\/([^)]+)\)/g, (_m, name) => {
  const p = resolve(fontDir, name);
  if (!existsSync(p)) return "url(about:blank)";
  const ext = name.endsWith(".woff2") ? "woff2" : name.endsWith(".woff") ? "woff" : "truetype";
  return `url(data:font/${ext};base64,${readFileSync(p).toString("base64")}) format("${ext}")`;
});

const ts = `/* 由 scripts/gen-katex-css.mjs 自动生成，请勿手改 */
export const KATEX_CSS = ${JSON.stringify(css)};
`;
writeFileSync(outPath, ts, "utf8");
console.log(`[gen-katex-css] 写出 ${outPath} (${(ts.length / 1024).toFixed(0)} KB)`);
