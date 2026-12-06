/**
 * 液态玻璃文字对比度守卫。
 * 读取当前窗口已经写好的 --bg-image / --bg-scrim，估算底图平均色，
 * 二分求出满足 WCAG AA 的最小中性薄衬 alpha，并写到 --ds-veil-alpha。
 * 用户自定义图片异步采样，失败时使用保守值，绝不阻塞首屏。
 */

type RGB = [number, number, number];

let generation = 0;
const sampled = new Map<string, RGB>();

// 内置预设的平均色近似值（足够用于薄衬估算；真正背景仍由 CSS 绘制）
const PRESET_RGB: Record<string, RGB> = {
  "preset-1": [222, 208, 174], // 麦纸
  "preset-2": [195, 203, 135], // 橄榄园
  "preset-3": [174, 198, 140], // 松苔
  "preset-4": [168, 202, 208], // 水青石
  "preset-5": [135, 167, 198], // 晴蓝
  "preset-6": [170, 157, 203], // 藤紫
  "preset-7": [201, 169, 195], // 藕荷
  "preset-8": [221, 170, 169], // 胭脂
  "preset-9": [208, 154, 130], // 赤陶窑
  "preset-10": [191, 194, 200], // 石灰雾
  "preset-11": [187, 187, 187], // 石墨灰
  "preset-12": [217, 219, 224], // 月白
};

function parseColor(raw: string): RGB | null {
  const value = raw.trim();
  if (!value) return null;
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
    if (full.length !== 6) return null;
    const n = parseInt(full, 16);
    if (Number.isNaN(n)) return null;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const match = value.match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function parseScrim(raw: string): { base: RGB; alpha: number } {
  const fallback: { base: RGB; alpha: number } = {
    base: [250, 247, 242],
    alpha: 0.3,
  };
  const value = raw.trim();
  if (!value || value === "none") return fallback;
  const base = parseColor(value.replace(/^rgba?\(/, ""));
  if (!base) return fallback;
  const alphaMatch = value.match(/,\s*([\d.]+)\s*\)$/);
  return { base, alpha: alphaMatch ? Number(alphaMatch[1]) : fallback.alpha };
}

function composited(bg: RGB, overlay: RGB, alpha: number): RGB {
  return bg.map((channel, index) => channel * (1 - alpha) + overlay[index] * alpha) as RGB;
}

function luminance([r, g, b]: RGB): number {
  const channel = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: RGB, b: RGB): number {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function solveAlpha(bg: RGB, veil: RGB, text: RGB, floor: number): number {
  if (contrastRatio(bg, text) >= 4.5) return floor;
  let low = floor;
  let high = 0.48;
  for (let i = 0; i < 20; i += 1) {
    const mid = (low + high) / 2;
    if (contrastRatio(composited(bg, veil, mid), text) >= 4.5) high = mid;
    else low = mid;
  }
  return Math.min(0.48, Math.max(floor, high));
}

/** 根据已写入的 CSS 变量重新计算薄衬 alpha。 */
export function applyContrastGuard(): void {
  const root = document.documentElement;
  // 功能例外窗使用自己的玻璃配方与文字底衬，不参与常规窗对比度守卫。
  const kind = root.dataset.window;
  if (kind === "shot" || kind === "pin" || kind === "toast") return;
  const styles = getComputedStyle(root);
  const theme: "light" | "dark" = root.dataset.theme === "dark" ? "dark" : "light";
  const veil: RGB = theme === "dark" ? [0, 0, 0] : [255, 255, 255];
  const defaultText: RGB = theme === "dark" ? [243, 247, 255] : [23, 38, 61];
  // 用最弱的次级文字做目标，保证小字/元信息在玻璃上也达到 AA。
  const text = parseColor(styles.getPropertyValue("--text-3"))
    ?? parseColor(styles.getPropertyValue("--text-2"))
    ?? parseColor(styles.getPropertyValue("--text-1"))
    ?? defaultText;
  const scrim = parseScrim(styles.getPropertyValue("--bg-scrim"));

  // 通透档（data-glass="clear"）面板更薄，薄衬下限抬到 .16，避免文字从壁纸里"掉"下去。
  const veilFloor = root.dataset.glass === "clear" ? 0.16 : 0.08;

  const rawBg = styles.getPropertyValue("--bg-image") || "";
  const urlMatch = rawBg.match(/url\(["']?([^"')]+)["']?\)/);
  const url = urlMatch?.[1] ?? "";

  const finish = (average: RGB) => {
    const bg = composited(average, scrim.base, scrim.alpha);
    const alpha = solveAlpha(bg, veil, text, veilFloor);
    root.style.setProperty("--ds-veil-alpha", alpha.toFixed(3));
    root.style.setProperty("--ds-text-on-glass", `rgb(${text.join(", ")})`);
  };

  // 用编号精确匹配，避免 preset-1 命中 preset-10/11/12。
  const presetNo = url.match(/preset-(\d+)/)?.[1];
  const presetRgb = presetNo ? PRESET_RGB[`preset-${presetNo}`] : undefined;
  if (presetRgb) {
    finish(presetRgb);
    return;
  }
  if (!url || url === "none") {
    finish(theme === "dark" ? [30, 36, 46] : [240, 244, 250]);
    return;
  }

  const cached = sampled.get(url);
  if (cached) {
    finish(cached);
    return;
  }

  // 先落一个保守值，保证首屏文字可读；图片加载完再精修。
  const mine = ++generation;
  finish(theme === "dark" ? [24, 30, 40] : [248, 250, 253]);

  const image = new Image();
  if (!url.startsWith("data:") && !url.startsWith("blob:")) image.crossOrigin = "anonymous";
  image.onload = () => {
    if (mine !== generation) return;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 32;
      canvas.height = 32;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(image, 0, 0, 32, 32);
      const data = ctx.getImageData(0, 0, 32, 32).data;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let i = 0; i < data.length; i += 4) {
        r += data[i];
        g += data[i + 1];
        b += data[i + 2];
      }
      const count = data.length / 4;
      const average: RGB = [r / count, g / count, b / count];
      sampled.set(url, average);
      finish(average);
    } catch {
      // asset 协议或跨域导致 canvas 污染：保留保守值。
    }
  };
  image.onerror = () => {
    // 采样失败：保留保守值。
  };
  image.src = url;
}
