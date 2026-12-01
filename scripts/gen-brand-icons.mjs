#!/usr/bin/env node
/**
 * 统一品牌图标生成器。
 *
 * 设计规范（2026-12-01 确认）：
 * - 配色固定为橄榄绿渐变 #ACC1A2 → #3F5A42，不随主题变色。
 * - 大图标（桌面快捷方式 / 安装器 / 128px 及以上）：InfoCard 衬线文字标。
 * - 小图标（窗口 / 托盘 / favicon / 32px 及以下）：IC 字母标记。
 * - 字形取自系统字体 Noto Serif SC（SIL OFL 1.1 开源），通过 opentype.js
 *   提取为矢量 path 内嵌到 SVG，产物不含任何字体依赖，规避商业字体版权风险。
 *
 * 用法：node scripts/gen-brand-icons.mjs
 * 依赖：npm install --no-save sharp opentype.js
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import opentype from "opentype.js";
import sharp from "sharp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FONT_PATH = "C:/Windows/Fonts/NotoSerifSC-VF.ttf";
const FONT_LICENSE_HEADER =
  "Noto Serif SC — SIL Open Font License 1.1 (https://scripts.sil.org/OFL)";

const C = {
  gradTop: "#ACC1A2",
  gradBottom: "#3F5A42",
  inkLight: "#F8F3E8",
  inkGold: "#E8D8B9",
  dot: "#C9A46A",
  stroke: "#FFFFFF",
};

function loadFont() {
  const buf = fs.readFileSync(FONT_PATH);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return opentype.parse(ab);
}

/**
 * 取一段文字的完整 SVG path。
 * 注意：opentype.js 的 font.getPath(text) 对可变字体只返回首个字形，
 * 因此必须逐字取 path 并按 advanceWidth 累加定位。
 */
function glyphPath(font, text, fontSize = 100) {
  let x = 0;
  let d = "";
  for (const ch of text) {
    const g = font.charToGlyph(ch);
    const one = g.getPath(x, 0, fontSize).toPathData(2);
    if (one) d += one + " ";
    x += (g.advanceWidth * fontSize) / font.unitsPerEm;
  }
  return d.trim();
}

/**
 * 生成水平居中、按目标宽度自适应的文字组。
 * 不同字体字宽不同，不能硬编码 x 坐标，否则会裁切。
 * @returns {{path:string, scale:number}} scale 用于 transform 缩放
 */
function fitText(font, text, targetWidth, fontSize = 100) {
  const advance = font.getAdvanceWidth(text, fontSize);
  return { path: glyphPath(font, text, fontSize), scale: targetWidth / advance };
}

/**
 * 构造图标 SVG。
 * @param {"mark"|"wordmark"} kind  mark=IC 小标；wordmark=InfoCard 大标
 * @param {number} size 输出画布边长
 */
function buildSvg(font, kind, size) {
  const rx = Math.round(size * 0.242); // 圆角半径，沿用现有 logo 的 62/256 比例
  const pad = Math.round(size * 0.008);
  const gradId = "g";

  const defs = `<defs>
  <linearGradient id="${gradId}" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="${C.gradTop}"/>
    <stop offset="1" stop-color="${C.gradBottom}"/>
  </linearGradient>
  <clipPath id="rc"><rect width="${size}" height="${size}" rx="${rx}"/></clipPath>
</defs>`;

  const bg = `<rect width="${size}" height="${size}" fill="url(#${gradId})"/>`;
  const sheen = `<ellipse cx="${size * 0.27}" cy="${size * 0.23}" rx="${size * 0.51}" ry="${size * 0.37}" fill="#ffffff" opacity=".12"/>`;
  const frame = `<rect x="${pad}" y="${pad}" width="${size - 2 * pad}" height="${size - 2 * pad}" rx="${rx - pad}" fill="none" stroke="${C.stroke}" stroke-opacity=".45" stroke-width="${Math.max(1, size / 128)}"/>`;

  let body = "";
  if (kind === "mark") {
    // IC：两个字母，I 米白 / C 浅金；整体居中于 256 设计坐标系
    const S = 256;
    const fs = 100;
    const i = fitText(font, "I", S * 0.20, fs);   // I 目标宽 51
    const c = fitText(font, "C", S * 0.34, fs);   // C 目标宽 87
    const gap = S * 0.035;
    const total = S * 0.20 + gap + S * 0.34;
    const x0 = (S - total) / 2;
    const baseline = S * 0.69;
    const scale = size / S;
    body = `<g transform="scale(${scale})">
      <g transform="translate(${x0},${baseline}) scale(${i.scale})"><path d="${i.path}" fill="${C.inkLight}"/></g>
      <g transform="translate(${x0 + S * 0.20 + gap},${baseline}) scale(${c.scale})"><path d="${c.path}" fill="${C.inkGold}"/></g>
    </g>`;
  } else {
    // InfoCard：两行文字 + 右上小圆点，居中于 512 设计坐标系
    const S = 512;
    const fs = 100;
    const row1 = fitText(font, "Info", S * 0.62, fs);
    const row2 = fitText(font, "Card", S * 0.62, fs);
    const x = (S - S * 0.62) / 2;
    const y1 = S * 0.49;
    const y2 = S * 0.75;
    const scale = size / S;
    // 小圆点放在右上角空白处（文字上方），避免与 "fo" 重叠
    body = `<g transform="scale(${scale})">
      <g transform="translate(${x},${y1}) scale(${row1.scale})"><path d="${row1.path}" fill="${C.inkLight}"/></g>
      <g transform="translate(${x},${y2}) scale(${row2.scale})"><path d="${row2.path}" fill="${C.inkGold}"/></g>
      <circle cx="${S * 0.80}" cy="${S * 0.24}" r="${S * 0.026}" fill="${C.dot}"/>
    </g>`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
${defs}
<g clip-path="url(#rc)">${bg}${sheen}${body}</g>
${frame}
</svg>`;
}

const svgComment = `<!-- ${FONT_LICENSE_HEADER} — 字形已转为 path，无字体依赖 -->\n`;

/** 写 SVG 源文件（assets/brand） */
function writeBrandSvgs(font) {
  const markSvg = buildSvg(font, "mark", 256);
  const wordSvg = buildSvg(font, "wordmark", 512);
  const dir = path.join(root, "src/assets/brand");
  fs.writeFileSync(path.join(dir, "logo-mark.svg"), svgComment + markSvg);
  fs.writeFileSync(path.join(dir, "logo-wordmark.svg"), svgComment + wordSvg);
  return { markSvg, wordSvg };
}

/** SVG → PNG buffer */
async function render(svg, size) {
  return sharp(Buffer.from(svg), { density: 384 })
    .resize(size, size, { fit: "contain" })
    .png()
    .toBuffer();
}

/** 写 PNG 文件 */
async function writePng(svg, file, size) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, await render(svg, size));
}

/** 生成多尺寸 ICO（内嵌 PNG，Windows 10+ 全尺寸支持） */
async function writeIco(entries, file) {
  const images = [];
  for (const [size, svg] of entries) {
    const png = await render(svg, size);
    images.push({ size, png });
  }
  const count = images.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  const dir = Buffer.alloc(16 * count);
  const blobs = [];
  let offset = 6 + 16 * count;
  images.forEach((im, i) => {
    const o = 16 * i;
    dir[o] = im.size === 256 ? 0 : im.size;
    dir[o + 1] = im.size === 256 ? 0 : im.size;
    dir[o + 2] = 0;
    dir[o + 3] = 0;
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(im.png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += im.png.length;
    blobs.push(im.png);
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([header, dir, ...blobs]));
}

/** 生成 ICNS（macOS，PNG 条目） */
async function writeIcns(entries, file) {
  const typeFor = {
    16: "icp4",
    32: "icp5",
    64: "icp6",
    128: "ic07",
    256: "ic08",
    512: "ic09",
    1024: "ic10",
  };
  const body = [];
  for (const [size, svg] of entries) {
    const type = typeFor[size];
    if (!type) continue;
    const png = await render(svg, size);
    const h = Buffer.alloc(8);
    h.write(type, 0, 4, "ascii");
    h.writeUInt32BE(png.length + 8, 4);
    body.push(h, png);
  }
  const all = Buffer.concat(body);
  const head = Buffer.alloc(8);
  head.write("icns", 0, 4, "ascii");
  head.writeUInt32BE(all.length + 8, 4);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([head, all]));
}

async function main() {
  console.log("加载字体:", FONT_PATH);
  const font = loadFont();

  const { markSvg, wordSvg } = writeBrandSvgs(font);
  console.log("已写 src/assets/brand/*.svg");

  const iconsDir = path.join(root, "src-tauri/icons");
  const brandDir = path.join(root, "src-tauri/brand-icons");

  // 尺寸选择：<=32 用 IC 小标；>=48 用 InfoCard 大标
  const svgFor = (s) => (s <= 32 ? markSvg : wordSvg);

  // 1) Tauri bundle 图标
  for (const s of [32, 128, 256, 64, 16, 24, 48]) {
    await writePng(svgFor(s), path.join(iconsDir, s === 256 ? "128x128@2x.png" : `${s}x${s}.png`), s);
  }
  await writePng(wordSvg, path.join(iconsDir, "icon.png"), 512);
  await writeIco(
    [16, 24, 32, 48, 64, 128, 256].map((s) => [s, svgFor(s)]),
    path.join(iconsDir, "icon.ico"),
  );
  await writeIcns(
    [16, 32, 64, 128, 256, 512, 1024].map((s) => [s, svgFor(s)]),
    path.join(iconsDir, "icon.icns"),
  );

  // 2) Windows 商店 / 磁贴图标（全部大标）
  for (const s of [30, 44, 71, 89, 107, 142, 150, 284, 310]) {
    await writePng(wordSvg, path.join(iconsDir, `Square${s}x${s}Logo.png`), s);
  }
  await writePng(wordSvg, path.join(iconsDir, "StoreLogo.png"), 50);

  // 3) 品牌色图标：四套目录保留（兼容代码引用），但图案/配色统一为橄榄绿
  const keys = ["liquid", "moss", "apricot", "salt"];
  for (const k of keys) {
    await writePng(markSvg, path.join(brandDir, `${k}.png`), 64);
    await writePng(wordSvg, path.join(brandDir, `shortcut-${k}.png`), 256);
    await writeIco([[64, markSvg]], path.join(brandDir, `${k}.ico`));
    await writeIco(
      [16, 24, 32, 48, 64, 128, 256].map((s) => [s, svgFor(s)]),
      path.join(brandDir, `shortcut-${k}.ico`),
    );
  }

  // 4) 品牌 PNG 位图 + favicon
  await writePng(markSvg, path.join(root, "src/assets/brand/logo-mark.png"), 256);
  await writePng(wordSvg, path.join(root, "src/assets/brand/logo-wordmark.png"), 512);
  await writePng(markSvg, path.join(root, "public/favicon.png"), 32);
  // 根目录 app-icon.png（旧青柠绿孤立图标）也统一为橄榄绿大标
  await writePng(wordSvg, path.join(root, "app-icon.png"), 1024);

  console.log("完成：全部图标已统一为橄榄绿，大 InfoCard / 小 IC。");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
