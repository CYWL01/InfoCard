#!/usr/bin/env node
/**
 * InfoCard 品牌资源生成器（唯一入口）。
 *
 * 矢量真源：src/assets/brand/{app-icon,wordmark}.svg、src/assets/brand/logo/{logo-mark,logo-mark-dark}.svg
 * 用法：npm run icon:gen
 *
 * 产物：
 * - src/assets/brand/*.png        应用图标 / 字标位图
 * - src/assets/brand/logo/*.png   各尺寸 logo（浅色 + 深色）
 * - public/favicon.png            网页/窗口图标
 * - src-tauri/icons/              各平台打包图标（调用 tauri icon）
 *
 * 旧版橄榄绿 iC / Noto Serif 字标已彻底移除，本脚本不会重新生成它们。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const brandDir = path.join(root, 'src', 'assets', 'brand');
const logoDir = path.join(brandDir, 'logo');
const iconsDir = path.join(root, 'src-tauri', 'icons');

async function rasterize(svgName, outName, width, viewWidth = 512, viewHeight = 512, outDir = brandDir) {
  const svg = fs.readFileSync(path.join(brandDir, svgName));
  fs.mkdirSync(outDir, { recursive: true });
  await sharp(svg, { density: 72 * (width / viewWidth) })
    .resize(width, Math.round(width * viewHeight / viewWidth), { fit: 'fill' })
    .png()
    .toFile(path.join(outDir, outName));
}

/* 1. 应用图标与字标 */
for (const size of [16, 32, 64, 128, 256, 512, 1024]) {
  await rasterize('app-icon.svg', `app-icon-${size}.png`, size);
}
await rasterize('wordmark.svg', 'wordmark.png', 1400, 700, 240);

/* 2. logo 各尺寸（统一进 brand/logo） */
for (const size of [64, 128, 256, 512]) {
  await rasterize('logo/logo-mark.svg', `logo-mark-${size}.png`, size, 512, 512, logoDir);
}
for (const size of [256, 512]) {
  await rasterize('logo/logo-mark-dark.svg', `logo-mark-dark-${size}.png`, size, 512, 512, logoDir);
}

/* 3. favicon */
fs.copyFileSync(path.join(brandDir, 'app-icon-32.png'), path.join(root, 'public', 'favicon.png'));
const distFavicon = path.join(root, 'dist', 'favicon.png');
if (fs.existsSync(path.dirname(distFavicon))) {
  fs.copyFileSync(path.join(brandDir, 'app-icon-32.png'), distFavicon);
}

/* 4. Tauri 平台图标 */
fs.mkdirSync(iconsDir, { recursive: true });
const tauriCli = path.join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const result = spawnSync(
  process.execPath,
  [tauriCli, 'icon', path.join(brandDir, 'app-icon-1024.png'), '--output', iconsDir],
  { cwd: root, stdio: 'inherit' },
);
if (result.status !== 0) {
  throw new Error(`tauri icon 生成失败，退出码 ${result.status}`);
}

console.log('完成：全部品牌资源已由新版矢量源生成。');
