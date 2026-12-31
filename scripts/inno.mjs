/**
 * 用 Inno Setup 打包（替代 NSIS）。
 *
 * 为什么不用 NSIS：单个 NSIS 安装包上限 2GB，内置的 OCR 模型 + 智能整理模型
 * 加起来已经超过。Inno Setup 没有这个限制，产物仍是单个 exe 安装包。
 *
 * 用法：
 *   npm run installer                 # 完整版（含翻译模型，约 2.6 GB）
 *   npm run installer -- --lite       # 轻量版（只含 OCR + 运行时 + GPU 运行时，约 1.1 GB）
 *   npm run installer -- --minimal    # 极简版（仅本体 + 使用说明，不含任何模型与运行时）
 *   npm run installer -- --out "D:\x"
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
// 版本号单一来源：package.json（tauri.conf.json / Cargo.toml 与之同步，发版只改这一处）
const APP_VER = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
if (!APP_VER) {
  console.error("\x1b[31m[installer] 失败：package.json 里没有 version\x1b[0m");
  process.exit(1);
}
const argv = process.argv.slice(2);
const outIdx = argv.indexOf("--out");
const outDir = outIdx >= 0 ? argv[outIdx + 1] : path.join(homedir(), "Desktop");
const DIST = path.join(root, "dist-installer");
// 默认联网构建（干净机器第一次编译必须拉 crates.io）；确实要离线再加 --offline
const offline = argv.includes("--offline");
// 模型没放齐时默认拒绝出包：宁可报错，也不产出一个装完 OCR / 翻译不能用的安装包
const allowNoModels = argv.includes("--allow-missing-models");
// 轻量版：不带翻译模型（GitHub Release 单文件 2 GiB 上限）
const lite = argv.includes("--lite");
// 极简版：不带 OCR / 翻译模型、不带 llama.cpp 与 GPU 运行时；即使 resources 里有模型也不打进包
const minimal = argv.includes("--minimal");
if (minimal && lite) {
  console.error("\x1b[31m[installer] 失败：--minimal 与 --lite 不能同时使用（极简版已不含任何模型）\x1b[0m");
  process.exit(1);
}
const OUT_NAME = minimal
  ? `InfoCard_${APP_VER}_x64_setup_minimal.exe`
  : lite
    ? `InfoCard_${APP_VER}_x64_setup_lite.exe`
    : `InfoCard_${APP_VER}_x64_setup.exe`;

const log = (m) => console.log(`\x1b[36m[installer]\x1b[0m ${m}`);
const fail = (m) => {
  console.error(`\x1b[31m[installer] 失败：${m}\x1b[0m`);
  process.exit(1);
};

/** 打包前核对模型与运行时：缺了明确报错，而不是静默出个残包 */
function checkModels() {
  if (minimal) {
    log("极简版不打包模型与运行时，跳过模型核对。");
    return;
  }
  const res = path.join(root, "src-tauri", "resources");
  const need = [
    ["OCR 主权重", path.join(res, "vlm", "models", "Xiaomi-OCR-0.Q4_K_M.gguf"), "504.8 MB"],
    ["OCR 视觉投影层", path.join(res, "vlm", "models", "Xiaomi-OCR-0.mmproj-bf16.gguf"), "197.7 MB"],
    ["llama.cpp 运行时", path.join(res, "vlm", "bin", "llama-server.exe"), "llama-server 与 CPU/Vulkan/CUDA 后端"],
    ["Vulkan 后端", path.join(res, "vlm", "bin", "ggml-vulkan.dll"), "约 41 MB"],
    ["CUDA 推理内核", path.join(res, "vlm", "bin", "ggml-cuda.dll"), "llama.cpp CUDA 12.4 构建"],
    ["CUDA Runtime", path.join(res, "vlm", "bin", "cudart64_12.dll"), "cudart-llama cuda 12.4 包"],
    ["CUDA cuBLAS", path.join(res, "vlm", "bin", "cublas64_12.dll"), "cudart-llama cuda 12.4 包"],
    ["CUDA cuBLASLt", path.join(res, "vlm", "bin", "cublasLt64_12.dll"), "约 470 MB，cudart-llama cuda 12.4 包"],
  ];
  if (!lite) {
    need.unshift([
      "翻译 / 智能整理模型",
      path.join(res, "textai", "models", "MiniCPM5-2B-Q4_K_M.gguf"),
      "1489 MB",
    ]);
  }
  const missing = need.filter(([, p]) => !existsSync(p));
  if (!missing.length) return;
  const lines = missing.map(([name, p, size]) => `  · ${name}（${size}）→ ${p}`);
  if (allowNoModels) {
    log("以下文件缺失，按 --allow-missing-models 继续（打出的包将没有 OCR / 翻译）：");
    lines.forEach((l) => console.log(l));
    return;
  }
  fail(
    `模型或运行时没放齐，拒绝打包：\n${lines.join("\n")}\n\n` +
      (lite
        ? "  轻量版只需要 vlm 目录（OCR 模型 + 运行时）就位。\n"
        : "  按 README 第 8 步把 textai / vlm 两个目录放到 src-tauri\\resources\\；\n" +
          "  只想要不带翻译模型的轻量包，加 --lite。\n") +
      "  只想验证构建链路、不在乎功能，可加 --allow-missing-models 跳过这项检查。",
  );
}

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

checkModels();

log(`构建应用（--no-bundle）${offline ? "，离线模式" : ""}…`);
const b = spawnSync(
  process.execPath,
  [path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js"), "build", "--no-bundle"],
  {
    cwd: root,
    stdio: "inherit",
    shell: false,
    env: offline ? { ...process.env, CARGO_NET_OFFLINE: "true" } : process.env,
  },
);
if (b.status !== 0) fail(`tauri build 退出码 ${b.status}`);

log("构建提权热键助手（infocard-hotkey.exe）…");
const h = spawnSync("cargo", ["build", "--release", "--bin", "infocard-hotkey"], {
  cwd: path.join(root, "src-tauri"),
  stdio: "inherit",
  env: offline ? { ...process.env, CARGO_NET_OFFLINE: "true" } : process.env,
});
if (h.status !== 0) fail(`助手构建失败，退出码 ${h.status}`);

log(`Inno Setup 打包${minimal ? "（极简版）" : lite ? "（轻量版）" : ""}…`);
const s = spawnSync(
  iscc,
  [
    ...(minimal ? ["/DMinimal=1"] : lite ? ["/DLITE=1"] : []),
    `/DAppVer=${APP_VER}`,
    path.join(root, "installer", "infocard.iss"),
  ],
  {
    cwd: path.join(root, "installer"),
    stdio: "inherit",
    shell: false,
  },
);
if (s.status !== 0) fail(`ISCC 退出码 ${s.status}`);

const built = path.join(DIST, OUT_NAME);
if (!existsSync(built)) {
  const avail = readdirSync(DIST).join(", ");
  fail(`没找到 ${OUT_NAME}（dist-installer 里现有：${avail}）`);
}

mkdirSync(outDir, { recursive: true });
const target = path.join(outDir, OUT_NAME);
copyFileSync(built, target);
log(`完成：${target}  (${(statSync(target).size / 1048576).toFixed(0)} MB)`);
