/**
 * 按指定 NSIS 压缩算法构建安装包。
 *
 * 用法（由 package.json 的 tauri:build:* 命令调用）：
 *   node scripts/tauri-build.mjs <algorithm> [额外参数...]
 *
 * 算法：
 *   lzma  —— 压缩率最高，包最小，最慢（Tauri 默认）
 *   zlib  —— 速度与体积平衡，推荐日常使用
 *   bzip2 —— 压缩率略高于 zlib，但更慢、更耗内存
 *   none  —— 不压缩，打包最快，包体积最大（临时测试用）
 *
 * 实现说明：Windows 下 npm script 直接内联 JSON 会遭遇 cmd.exe 引号转义问题，
 * 因此用 Node 以「参数数组」方式调用 Tauri CLI（shell: false），JSON 作为单个
 * 参数原样传递。Tauri 的 -c 配置是深度合并，只会覆盖 compression 一个字段，
 * tauri.conf.json 里 nsis 的 installMode / languages / template 等均保留。
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const algorithm = (process.argv[2] || "").toLowerCase();
const extraArgs = process.argv.slice(3);

const ALLOWED = ["lzma", "zlib", "bzip2", "none"];
if (!ALLOWED.includes(algorithm)) {
  console.error(
    `[tauri-build] 无效的压缩算法: "${algorithm || "(空)"}"\n` +
      `可选值: ${ALLOWED.join(" / ")}`,
  );
  process.exit(2);
}

const config = JSON.stringify({
  bundle: { windows: { nsis: { compression: algorithm } } },
});
const tauriBin = fileURLToPath(new URL("../node_modules/@tauri-apps/cli/tauri.js", import.meta.url));

console.log(`[tauri-build] NSIS 压缩算法: ${algorithm}`);
console.log(`[tauri-build] 覆盖配置: ${config}`);

const result = spawnSync(process.execPath, [tauriBin, "build", "-c", config, ...extraArgs], {
  stdio: "inherit",
  shell: false,
});

if (result.error) {
  console.error("[tauri-build] 启动失败:", result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
