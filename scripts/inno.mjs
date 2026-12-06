/**
 * 用 Inno Setup 打包（替代 NSIS）。
 *
 * 为什么不用 NSIS：单个 NSIS 安装包上限 2GB，内置的 OCR 模型 + 智能整理模型
 * 加起来已经超过。Inno Setup 没有这个限制，产物仍是单个 exe 安装包。
 *
 * 用法：
 *   npm run installer              # 构建 + 打包 + 复制到桌面
 *   npm run installer -- --out "D:\x"
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const argv = process.argv.slice(2);
const outIdx = argv.indexOf("--out");
const outDir = outIdx >= 0 ? argv[outIdx + 1] : path.join(homedir(), "Desktop");
const DIST = path.join(root, "dist-installer");

const log = (m) => console.log(`\x1b[36m[installer]\x1b[0m ${m}`);
const fail = (m) => {
  console.error(`\x1b[31m[installer] 失败：${m}\x1b[0m`);
  process.exit(1);
};

/** 找到 ISCC.exe：winget 默认装在用户目录 */
function findIscc() {
  const cands = [
    path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Inno Setup 6", "ISCC.exe"),
    "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
    "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
  ];
  return cands.find((p) => p && existsSync(p));
}

const iscc = findIscc();
if (!iscc) fail("没找到 ISCC.exe，先装 Inno Setup 6（winget install JRSoftware.InnoSetup）");

log("构建应用（--no-bundle）…");
const b = spawnSync(
  process.execPath,
  [path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js"), "build", "--no-bundle"],
  { cwd: root, stdio: "inherit", shell: false, env: { ...process.env, CARGO_NET_OFFLINE: "true" } },
);
if (b.status !== 0) fail(`tauri build 退出码 ${b.status}`);

log("Inno Setup 打包…");
const s = spawnSync(iscc, [path.join(root, "installer", "infocard.iss")], {
  cwd: path.join(root, "installer"),
  stdio: "inherit",
  shell: false,
});
if (s.status !== 0) fail(`ISCC 退出码 ${s.status}`);

const setup = readdirSync(DIST).find((f) => f.endsWith(".exe"));
if (!setup) fail(`${DIST} 里没有产物`);

mkdirSync(outDir, { recursive: true });
const target = path.join(outDir, setup);
copyFileSync(path.join(DIST, setup), target);
log(`完成：${target}  (${(statSync(target).size / 1048576).toFixed(0)} MB)`);