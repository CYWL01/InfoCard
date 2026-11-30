import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname ?? new URL("..", import.meta.url).pathname, "..");
const script = resolve(root, "scripts/verify_export.py");
const fixtures = [
  resolve(root, "scripts/fixtures/export/sample.xlsx"),
  resolve(root, "scripts/fixtures/export/sample.docx"),
  resolve(root, "scripts/fixtures/export/sample.csv"),
];

// 回归测试必须真实执行：缺任何前置条件都非 0 退出，并说明怎么补。
if (!existsSync(script)) {
  console.error("[verify-export] 失败：缺少 scripts/verify_export.py。请恢复该文件后重试。");
  process.exit(1);
}
const missing = fixtures.filter((p) => !existsSync(p));
if (missing.length) {
  console.error("[verify-export] 失败：缺少样品文件：");
  for (const p of missing) console.error("  - " + p);
  console.error("请恢复 scripts/fixtures/export/sample.{xlsx,docx,csv} 后重试。");
  process.exit(1);
}

const py = spawnSync("python", ["--version"], { encoding: "utf8" });
const python = py.status === 0 ? "python" : "py";
const py2 = spawnSync(python, ["--version"], { encoding: "utf8" });
if (py2.status !== 0 || py2.error) {
  console.error("[verify-export] 失败：未找到 Python。请安装 Python 3 并加入 PATH 后重试。");
  process.exit(1);
}
const result = spawnSync(python, [script, ...fixtures], { stdio: "inherit", cwd: root });
if (result.error) {
  console.error(`[verify-export] 失败：无法启动 Python（${result.error.message}）`);
  process.exit(1);
}
if (result.status !== 0) {
  console.error(`[verify-export] 失败：导出回归用例返回 ${result.status}`);
  process.exit(result.status ?? 1);
}
console.log("[verify-export] 通过：导出回归用例全部 PASS");
process.exit(0);
