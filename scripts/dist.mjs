/**
 * 打包并复制到桌面。
 *
 * 就是 `npm run tauri:build` 外面套一层：构建完成后把
 * src-tauri/target/release/bundle/nsis/InfoCard_2.0.0_x64-setup.exe
 * 复制到桌面并命名为 InfoCard_2.0.0_x64_setup.exe。
 *
 * 用法：
 *   npm run release                  # tauri build（lzma，包最小）+ 放桌面
 *   npm run release:fast             # tauri build（zlib，快）+ 放桌面
 *   npm run release -- --out "D:\x"  # 指定产物目录，默认桌面
 *
 * 不想要桌面副本时直接 `npm run tauri:build`，产物在 bundle\nsis\ 里。
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const argv = process.argv.slice(2);
const outIdx = argv.indexOf("--out");
const outDir = outIdx >= 0 ? argv[outIdx + 1] : path.join(homedir(), "Desktop");
const fast = argv.includes("--fast");
const BUNDLE = path.join(
  root,
  "src-tauri",
  "target",
  "release",
  "bundle",
  "nsis",
  "InfoCard_2.0.0_x64-setup.exe",
);
const OUT_FILE = path.join(outDir, "InfoCard_2.0.0_x64_setup.exe");

const log = (m) => console.log(`\x1b[36m[release]\x1b[0m ${m}`);
const fail = (m) => {
  console.error(`\x1b[31m[release] 失败：${m}\x1b[0m`);
  process.exit(1);
};

log(fast ? "tauri build（zlib，快）…" : "tauri build（lzma，包最小）…");
const r = spawnSync(
  process.execPath,
  [
    path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js"),
    "build",
    "-c",
    JSON.stringify({ bundle: { windows: { nsis: { compression: fast ? "zlib" : "lzma" } } } }),
  ],
  { cwd: root, stdio: "inherit", shell: false, env: { ...process.env, CARGO_NET_OFFLINE: "true" } },
);
if (r.status !== 0) fail(`tauri build 退出码 ${r.status}`);
if (!existsSync(BUNDLE)) fail(`没找到 ${BUNDLE}`);

mkdirSync(outDir, { recursive: true });
copyFileSync(BUNDLE, OUT_FILE);
log(`完成：${OUT_FILE}  (${(statSync(OUT_FILE).size / 1048576).toFixed(1)} MB)`);