import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteStaticCopy } from "vite-plugin-static-copy";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [
    react(),
    viteStaticCopy({
      targets: [
        {
          src: "node_modules/@vscode/vscode-languagedetection/model/model.json",
          dest: "vscode-model",
          rename: { stripBase: true },
        },
        {
          src: "node_modules/@vscode/vscode-languagedetection/model/group1-shard1of1.bin",
          dest: "vscode-model",
          rename: { stripBase: true },
        },
        {
          // MathJax es5 单文件（DOCX 公式转换用）：不进打包图（2MB 文件在 Windows
          // esbuild 下会触发临时文件 Access denied），改为静态复制 + script 加载。
          src: "node_modules/mathjax/es5/tex-mml-chtml.js",
          dest: "mathjax",
          rename: { stripBase: true },
        },
        {
          // MathLive 所见即所得公式编辑器的 KaTeX 字体（math-field 渲染用）
          src: "node_modules/mathlive/fonts/*",
          dest: "mathlive-fonts",
          rename: { stripBase: true },
        },
        {
          // R11 手写识别：ONNX Runtime Web 的 WASM 内核（离线加载，不走 CDN）。
          // 实测（CDP Network，Edg/158 + numThreads=1 + wasm EP）只请求 jsep 变体；
          // 其余 asyncify/jspi/默认变体共 ~60MB 从不加载，不再随包复制。
          src: "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm",
          dest: "ort-wasm",
          rename: { stripBase: true },
        },
        {
          src: "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs",
          dest: "ort-wasm",
          rename: { stripBase: true },
        },
      ],
    }),
  ],
  clearScreen: false,
  server: {
    // 显式绑 IPv4：Windows 上 localhost 有时只解析到 ::1，WebView2 走 127.0.0.1
    // 就会 ERR_CONNECTION_REFUSED（主窗口空白 + 自愈重载失败）。
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // docx-math-converter 的 browser 字段把 mathjax 指向 2MB es5 文件，
      // 该文件的 esbuild 打包在 Windows 下失败；alias 到 shim，运行时从
      // window.MathJax（index.html 静态 script）取。
      mathjax: fileURLToPath(new URL("./src/lib/export/mathjax-shim.ts", import.meta.url)),
    },
  },
  build: {
    // WebView2 内核足够新，无需降级到 es2021；
    // target 一旦不是 esnext，Vite 会把每个产物 chunk 都塞给 esbuild 转译，
    // 主 chunk 约 14MB 会触发 esbuild 的大输入临时文件路径（部分 Windows 环境下删除失败）。
    target: "esnext",
    // 用 terser 压缩（纯 JS 实现），避免再走 esbuild 的大字符串 transform。
    minify: "terser",
    sourcemap: false,
    chunkSizeWarningLimit: 5000,
  },
});