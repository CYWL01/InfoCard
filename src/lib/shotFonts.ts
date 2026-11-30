/**
 * InfoCard · 截图标注字体模块
 * ---------------------------------------------------------
 * 内置 2 款 SIL OFL 1.1 可商用字体（全部本地打包，运行时不联网）：
 *   - JetBrains Mono（等宽）        ICJetBrainsMono —— 英文字母与数字
 *   - Sarasa Mono SC（更纱黑体）  ICSarasaMono   —— 中文与标点
 *
 * 基础 @font-face 定义在 src/styles/fonts.css（本模块会自动 import）。
 * 按字符混合字体的 @font-face（family 固定为 "ICTextMixed"）在运行时
 * 由 setMixedFonts() 注入到 <style id="ic-mixed-fonts">，用 unicode-range
 * 把「英文字母 / 数字 / CJK / 其它」分别映射到所选字体的 woff2 文件，
 * 因此同一段文字可以「英文/数字 JetBrains Mono + 中文更纱黑体」。
 *
 * 授权：字体均以 SIL Open Font License 1.1 分发，许可全文见
 * src/assets/fonts/licenses/，来源见根目录 THIRD_PARTY_LICENSES.md。
 *
 * 典型用法：
 *   import {
 *     SHOT_FONTS, DEFAULT_MIXED, setMixedFonts, fontCssFor,
 *     ensureFontsLoaded, mixedFontCss, MIXED_FONT_FAMILY,
 *   } from "@/lib/shotFonts";
 *
 *   await ensureFontsLoaded();                 // canvas 测量前等待字体就绪
 *   const mixed = setMixedFonts(DEFAULT_MIXED); // -> "ICTextMixed"
 *   el.style.fontFamily = mixed;
 *   ctx.font = `600 24px ${fontCssFor("wenkai")}`;     // 整体覆盖用单款字体
 */

import "../styles/fonts.css";

import jetBrainsMonoRegularUrl from "../assets/fonts/JetBrainsMono-Regular.woff2?url";
import jetBrainsMonoSemiBoldUrl from "../assets/fonts/JetBrainsMono-SemiBold.woff2?url";
import sarasaMonoRegularUrl from "../assets/fonts/ICSarasaMono-Regular.woff2?url";
import sarasaMonoSemiBoldUrl from "../assets/fonts/ICSarasaMono-SemiBold.woff2?url";

/* ============================ 类型与常量 ============================ */

export type ShotFontId = "jetbrains" | "wenkai";

export interface ShotFontMeta {
  id: ShotFontId;
  /** 中文名（用于界面展示） */
  nameZh: string;
  /** 英文名（用于界面展示） */
  nameEn: string;
  /** CSS / canvas 中使用的 family 名（基础整体覆盖 family） */
  family: string;
  /** 该字体实际打包进项目的字重（canvas / document.fonts.load 使用） */
  weights?: number[];
}

/** 混合字体映射：每一类字符使用哪款字体 */
export interface MixedFontMapping {
  /** 英文字母 A-Z a-z */
  latin: ShotFontId;
  /** 数字 0-9 */
  digits: ShotFontId;
  /** 中日韩文字（含假名、CJK 扩展、兼容区） */
  cjk: ShotFontId;
  /** 其余字符（标点、符号等）兜底 */
  fallback: ShotFontId;
}

export const DEFAULT_MIXED = {
  latin: "jetbrains",
  digits: "jetbrains",
  cjk: "wenkai",
  fallback: "wenkai",
} as const;

/** 混合字体注入的 <style> 元素 id */
export const MIXED_FONT_STYLE_ID = "ic-mixed-fonts";

/** 混合字体的 family 名（固定，不随映射变化） */
export const MIXED_FONT_FAMILY = "ICTextMixed";

export const SHOT_FONTS: ShotFontMeta[] = [
  {
    id: "jetbrains",
    nameZh: "JetBrains Mono",
    nameEn: "JetBrains Mono",
    family: "ICJetBrainsMono",
    weights: [400, 600],
  },
  {
    id: "wenkai",
    nameZh: "更纱黑体 SC",
    nameEn: "Sarasa Mono SC",
    family: "ICSarasaMono",
    weights: [400, 600],
  },
];

export const SHOT_FONT_IDS: ShotFontId[] = SHOT_FONTS.map((font) => font.id);

/* ============================ 字体文件表 ============================ */

interface FontFiles {
  /** 常规（400）woff2/ttf 的 Vite URL */
  regular: string;
  /** 半粗（600）woff2/ttf 的 Vite URL（没有则不生成 600 的 @font-face） */
  semibold?: string;
}

/** 文件 URL 通过 Vite `?url` 导入，构建后会替换为带 hash 的静态资源地址 */
const FONT_FILES: Record<ShotFontId, FontFiles> = {
  jetbrains: { regular: jetBrainsMonoRegularUrl, semibold: jetBrainsMonoSemiBoldUrl },
  // 更纱黑体 SC 打包 400 / 600 两档真字面（不再依赖浏览器合成粗体）
  wenkai: { regular: sarasaMonoRegularUrl, semibold: sarasaMonoSemiBoldUrl },
};

/** 各字体作为「整体覆盖」时追加的本地/系统回退族 */
const SYSTEM_FALLBACKS: Record<ShotFontId, string[]> = {
  // JetBrains Mono 无中文字形，中文交给内置的 Sarasa Mono SC，再落到系统等宽字体
  jetbrains: ["JetBrains Mono", "ICSarasaMono", "Cascadia Code", "Consolas", "monospace"],
  wenkai: ["Sarasa Mono SC", "Source Han Sans SC", "Microsoft YaHei", "sans-serif"],
};

/**
 * 混合模式的 unicode-range。
 *
 * 注意：同一个 family 的多条 @font-face 若 unicode-range 重叠，浏览器按
 * 「后定义者优先」解析（Chromium / WebKit 实测如此），因此不能把兜底的
 * U+0000-10FFFF 直接写在最后，否则它会盖掉前面所有分类。这里把「其它字符」
 * 写成 U+0000-10FFFF 的补集（相对字母 / 数字 / CJK 三类），四类范围两两互斥，
 * 任何解析顺序下都能正确选面，等价于「其余全部兜底」。
 */
const MIXED_RANGES: ReadonlyArray<readonly [keyof MixedFontMapping, string]> = [
  ["latin", "U+0041-005A, U+0061-007A"],
  ["digits", "U+0030-0039"],
  // 注意：兼容区完整写法是 U+F900-FAFF（必须带 U+ 前缀，否则整条 unicode-range 会被浏览器丢弃）
  ["cjk", "U+2E80-9FFF, U+3400-4DBF, U+F900-FAFF"],
  [
    "fallback",
    // U+0000-10FFFF 去掉 A-Z a-z 0-9 与 CJK 三段后的补集
    "U+0000-002F, U+003A-0040, U+005B-0060, U+007B-2E7F, U+A000-F8FF, U+FB00-10FFFF",
  ],
];

/* ============================ 工具函数 ============================ */

const metaById = (id: ShotFontId): ShotFontMeta => {
  const meta = SHOT_FONTS.find((font) => font.id === id);
  if (!meta) {
    throw new Error(`[shotFonts] 未知字体 id: ${String(id)}`);
  }
  return meta;
};

/** 根据 URL 扩展名推断 @font-face 的 format()，同时兼容 woff2 与 ttf/otf */
const fontFormat = (url: string): "woff2" | "woff" | "truetype" | "opentype" => {
  const clean = url.split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith(".woff2")) return "woff2";
  if (clean.endsWith(".woff")) return "woff";
  if (clean.endsWith(".otf")) return "opentype";
  return "truetype";
};

const resolveMapping = (mapping: Partial<MixedFontMapping>): MixedFontMapping => ({
  ...DEFAULT_MIXED,
  ...mapping,
});

/* ============================ 混合字体 ============================ */

/**
 * 生成混合字体的全部 @font-face 规则。
 * 同一 family（ICTextMixed）下按 unicode-range 拆分，浏览器按字符自动选面。
 * 每个范围同时给出 400 与 600（仅当该字体真的有 600 文件），
 * 缺少字重的组合由浏览器合成粗体。
 */
const buildMixedFontFaceCss = (mapping: Partial<MixedFontMapping>): string => {
  const resolved = resolveMapping(mapping);
  const rules: string[] = [];

  for (const [slot, unicodeRange] of MIXED_RANGES) {
    const files = FONT_FILES[resolved[slot]];
    const faces: Array<[string, number]> = [[files.regular, 400]];
    if (files.semibold) faces.push([files.semibold, 600]);

    for (const [url, weight] of faces) {
      rules.push(
        `@font-face{` +
          `font-family:"${MIXED_FONT_FAMILY}";` +
          `font-style:normal;` +
          `font-weight:${weight};` +
          `font-display:swap;` +
          `src:url("${url}") format("${fontFormat(url)}");` +
          `unicode-range:${unicodeRange};` +
          `}`,
      );
    }
  }

  return rules.join("\n");
};

/**
 * 注入 / 更新 <style id="ic-mixed-fonts"> 中的混合 @font-face 规则。
 *
 * @param mapping 各类字符使用的字体 id，未传的槽位沿用 DEFAULT_MIXED
 * @returns 固定返回 family 名 "ICTextMixed"
 *
 * @example
 *   const family = setMixedFonts({ cjk: "wenkai" }); // 中文使用更纱黑体 SC
 *   ctx.font = `600 20px "${family}"`;                  // 或直接使用 mixedFontCss()
 */
export function setMixedFonts(mapping: Partial<MixedFontMapping> = DEFAULT_MIXED): string {
  const css = buildMixedFontFaceCss(mapping);

  if (typeof document !== "undefined") {
    const parent = document.head ?? document.documentElement;
    let style = document.getElementById(MIXED_FONT_STYLE_ID) as HTMLStyleElement | null;
    if (!style) {
      style = document.createElement("style");
      style.id = MIXED_FONT_STYLE_ID;
      style.setAttribute("data-ic", "mixed-fonts");
      parent.appendChild(style);
    }
    // 仅在内容变化时写入，避免无意义的样式重算
    if (style.textContent !== css) {
      style.textContent = css;
    }
  }

  return MIXED_FONT_FAMILY;
}

/**
 * setMixedFonts 的别名（任务板上的旧命名 applyMixedFonts 仍然可用）。
 * 同样是幂等的注入 / 更新，返回 "ICTextMixed"。
 */
export const applyMixedFonts = setMixedFonts;

/**
 * 检测浏览器是否支持「多个同 family @font-face + unicode-range」。
 * 不支持时 {@link mixedFontCss} 会自动退化为 font-family 列表。
 */
let unicodeRangeSupport: boolean | null = null;
export function supportsUnicodeRangeFaces(): boolean {
  if (typeof document === "undefined") return false;
  // WebView2 / Chromium / WebKit 均支持同 family + unicode-range 的多 @font-face。
  // 早期用 FontFace.unicodeRange 探针在 WebView2 上会误判为 false，导致混合字体
  // 退化成普通 family 列表（数字/中文选错面），因此这里直接按现代浏览器处理。
  unicodeRangeSupport = true;
  return unicodeRangeSupport;
}

/**
 * 不支持 unicode-range 多 @font-face 时的兜底：返回按优先级排列的
 * font-family 列表（去重后的所选基础 family + 通用回退）。
 * 浏览器 / canvas 仍可借助逐字符字体回退近似实现混合效果：
 * 例如 JetBrains Mono 缺少汉字时自动落到更纱黑体 SC。
 */
export function mixedFontStack(mapping: Partial<MixedFontMapping> = DEFAULT_MIXED): string {
  const resolved = resolveMapping(mapping);
  const ids: ShotFontId[] = [resolved.latin, resolved.digits, resolved.cjk, resolved.fallback];

  const families = Array.from(new Set(ids)).map((id) => `"${metaById(id).family}"`);
  families.push("sans-serif");
  return families.join(", ");
}

/**
 * 返回 canvas / CSS 可直接使用的混合字体 font-family 字符串。
 * 支持 unicode-range 时是 `"ICTextMixed", <回退列表>`；
 * 不支持时退化为 {@link mixedFontStack} 的 family 列表。
 *
 * @example ctx.font = `600 24px ${mixedFontCss()}`;
 */
export function mixedFontCss(mapping: Partial<MixedFontMapping> = DEFAULT_MIXED): string {
  if (supportsUnicodeRangeFaces()) {
    return `"${MIXED_FONT_FAMILY}", ${mixedFontStack(mapping)}`;
  }
  return mixedFontStack(mapping);
}

/* ============================ 整体覆盖 ============================ */

/** 仅返回基础 family 名，例如 "ICSarasaMono"（写入 CSS 变量时用） */
export function fontFamilyFor(id: ShotFontId): string {
  return metaById(id).family;
}

/**
 * 返回 canvas ctx.font 可用的 font-family 字符串（整体覆盖为单款字体）。
 * 已带引号 + 本地/系统回退，可直接拼接字号：
 *
 * @example
 *   ctx.font = `600 24px ${fontCssFor("wenkai")}`;
 *   el.style.fontFamily = fontCssFor("wenkai");
 */
export function fontCssFor(id: ShotFontId): string {
  const meta = metaById(id);
  const families = [`"${meta.family}"`, ...SYSTEM_FALLBACKS[id]];
  return families.join(", ");
}

/* ============================ 字体就绪 ============================ */

/** 用于触发字体加载的样例文本：覆盖西文、数字、常用 CJK 与标点 */
const SAMPLE_TEXT = "ABCabc0123456789中文测试，。！？";

/**
 * 等待字体加载完成（canvas 测量 / 截图前必须调用，否则测量值或绘制字形会退化）。
 * 内部对每个 family 的常用字重做 document.fonts.load，再 await document.fonts.ready。
 *
 * @param ids 需要预热的字体，默认全部 2 款
 */
export async function ensureFontsLoaded(ids: ShotFontId[] = SHOT_FONT_IDS): Promise<void> {
  if (typeof document === "undefined" || !document.fonts) return;

  const jobs: Array<Promise<unknown>> = [];

  for (const id of new Set(ids)) {
    const meta = metaById(id);
    const weights = meta.weights && meta.weights.length > 0 ? meta.weights : [400];
    for (const weight of weights) {
      jobs.push(
        document.fonts.load(`${weight} 16px "${meta.family}"`, SAMPLE_TEXT).catch(() => [] as FontFace[]),
      );
    }
  }

  // 若混合字族已注入，一并预热（400 / 600 都尝试，缺字重的由合成粗体兜底）
  if (document.getElementById(MIXED_FONT_STYLE_ID)) {
    for (const weight of [400, 600]) {
      jobs.push(
        document.fonts
          .load(`${weight} 16px "${MIXED_FONT_FAMILY}"`, SAMPLE_TEXT)
          .catch(() => [] as FontFace[]),
      );
    }
  }

  try {
    await Promise.all(jobs);
    await document.fonts.ready;
  } catch {
    // 个别字重缺失不应阻断绘制，继续使用已就绪字体
  }
}

/* ============================ 默认混合 ============================ */

/**
 * 立即按 DEFAULT_MIXED 注入混合字体规则（幂等）。
 * 模块加载时会自动调用一次，保证「默认混合」开箱生效；
 * 之后随时可用 setMixedFonts() 覆盖为其它映射。
 */
export function ensureDefaultMixedFonts(): string {
  return setMixedFonts(DEFAULT_MIXED);
}

// 浏览器环境下模块加载即注入默认混合规则；无 document（SSR / 测试）时跳过
if (typeof document !== "undefined") {
  try {
    ensureDefaultMixedFonts();
  } catch {
    /* 忽略：注入失败时仍可手动调用 setMixedFonts */
  }
}
