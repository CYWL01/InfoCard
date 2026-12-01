#!/usr/bin/env node
/**
 * @deprecated 品牌图标生成已统一到 scripts/gen-brand-icons.mjs。
 * 保留本文件只为兼容旧调用；运行它会委托给新脚本生成全套统一图标。
 */
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const script = path.join(__dirname, "gen-brand-icons.mjs");
const result = spawnSync(process.execPath, [script], { stdio: "inherit" });
process.exit(result.status ?? 1);
