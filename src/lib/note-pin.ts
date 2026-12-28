/**
 * 文字贴图（无窗口迷你编辑器）与「短文本导出带水印图片」共用逻辑。
 *
 * - 只有「短内容类」条目才有资格贴图/导出图片：
 *   url / netdisk / email / phone 直接算短文本；text / rich / rtf 需 ≤200 字且 ≤6 行。
 * - 贴图本身是真实文本 DOM（见 NotePinPage），这里只负责资格判断 + 导出 PNG 的离屏绘制。
 */
import { api } from "./api";
import {
  WM_DEFAULTS,
  WM_IMAGE_SIZE,
  drawWatermark,
  loadWatermarkImage,
  wmLayerOf,
  wmSpecOf,
  wmTintOf,
  type WmLayer,
} from "../pages/shot/annot";
import { normalizeDefaultWatermarkId } from "./watermark-builtin";

export const NOTE_SHORT_MAX_CHARS = 200;
export const NOTE_SHORT_MAX_LINES = 6;

export interface NoteEligibleEntry {
  kind: string;
  text?: string | null;
  snippet?: string | null;
}

/** 是否显示「贴图 / 导出图片」按钮的短内容卡片 */
export function canPinAsNote(entry: NoteEligibleEntry): boolean {
  const kind = entry.kind;
  if (kind === "url" || kind === "netdisk" || kind === "email" || kind === "phone") return true;
  if (kind === "text" || kind === "rich" || kind === "rtf") {
    const raw = (entry.text ?? entry.snippet ?? "").trim();
    if (!raw) return false;
    const chars = Array.from(raw).length;
    const lines = raw.split(/\r?\n/).length;
    return chars <= NOTE_SHORT_MAX_CHARS && lines <= NOTE_SHORT_MAX_LINES;
  }
  return false;
}

/** 正文里的可点击链接（http/https/ftp），与剪贴板卡片预览保持同一套识别规则 */
export function extractNoteLinks(text: string): string[] {
  // 遇到空格、中文/全角字符即截断（避免把后面的中文说明吞进链接）
  const re = /(https?:\/\/|ftp:\/\/)[^\s<>"{}|\\^`\[\]\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const u = m[0].replace(/[，。；、）)】\]}>"'.,;!?]+$/u, "");
    if (u && !out.includes(u)) out.push(u);
  }
  return out;
}

export async function defaultWatermarkLayer(): Promise<WmLayer> {
  let cfg: Awaited<ReturnType<typeof api.getSettings>> | null = null;
  let assets: Awaited<ReturnType<typeof api.listWatermarks>> = [];
  try {
    [assets, cfg] = await Promise.all([api.listWatermarks(), api.getSettings()]);
  } catch {
    /* 设置/资源读取失败时退回默认文字水印 */
  }
  const defaultId = normalizeDefaultWatermarkId(cfg?.default_watermark_id);
  const asset = assets.find((a) => a.id === defaultId) ?? null;
  const mode: "tile" | "single" = cfg?.default_watermark_mode === "single" ? "single" : "tile";
  let text = "InfoCard";
  let image: string | undefined;
  let assetId: string | undefined;
  if (asset?.kind === "text" && asset.text) {
    text = asset.text;
    assetId = asset.id;
  } else if (asset?.kind === "image" && asset.data_url) {
    image = asset.data_url;
    assetId = asset.id;
    try {
      await loadWatermarkImage(image);
    } catch {
      image = undefined;
      assetId = undefined;
    }
  }
  const alpha = mode === "single" ? 0.55 : WM_DEFAULTS.alpha;
  const angle = mode === "single" ? 0 : WM_DEFAULTS.angle;
  const size = image ? WM_IMAGE_SIZE : WM_DEFAULTS.size;
  return wmLayerOf({
    id: "note-export",
    mode,
    text,
    size,
    color: WM_DEFAULTS.color,
    alpha,
    angle,
    gapX: WM_DEFAULTS.gapX,
    gapY: WM_DEFAULTS.gapY,
    offsetX: 0,
    offsetY: 0,
    ...(image ? { image } : {}),
    ...(assetId ? { assetId } : {}),
    tone: "auto",
  });
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

const EXPORT_CSS_W = 640;
const EXPORT_SCALE = 2;
const EXPORT_FONT = '24px "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", sans-serif';
const EXPORT_LINE_H = 40;
const EXPORT_OUTER = 16;
const EXPORT_PAD = 28;

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const para of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (!para) {
      lines.push("");
      continue;
    }
    // 英文/URL 连成一个词整体换行，中文逐字可断；超长单词再按字符硬切
    const tokens = para.match(/[A-Za-z0-9_\-./:?=&%#@+~]+|\s+|[^\sA-Za-z0-9_\-./:?=&%#@+~]/gu) ?? Array.from(para);
    let cur = "";
    for (const tok of tokens) {
      const next = cur + tok;
      if (!cur && ctx.measureText(tok).width > maxWidth) {
        let piece = "";
        for (const ch of Array.from(tok)) {
          if (piece && ctx.measureText(piece + ch).width > maxWidth) {
            lines.push(piece);
            piece = ch;
          } else {
            piece += ch;
          }
        }
        cur = piece;
      } else if (cur && ctx.measureText(next).width > maxWidth) {
        lines.push(cur.trimEnd());
        cur = /^\s+$/.test(tok) ? "" : tok;
        if (cur && ctx.measureText(cur).width > maxWidth) {
          let piece = "";
          for (const ch of Array.from(cur)) {
            if (piece && ctx.measureText(piece + ch).width > maxWidth) {
              lines.push(piece);
              piece = ch;
            } else {
              piece += ch;
            }
          }
          cur = piece;
        }
      } else {
        cur = next;
      }
    }
    lines.push(cur.trimEnd());
  }
  return lines.length ? lines : [""];
}

/**
 * 把短文本渲染成一张带水印的 PNG（data URL）。
 * 固定浅色纸卡风格（导出图不随应用明暗主题抖动，便于分享）；水印沿用设置里选中的资源与平铺/单枚模式。
 */
export async function renderTextNoteImage(
  input: string,
  opts: { watermark?: boolean } = {},
): Promise<string> {
  const text = input.replace(/\r\n?/g, "\n").trim();
  if (!text) throw new Error("没有可导出的内容");
  const probe = document.createElement("canvas").getContext("2d");
  if (!probe) throw new Error("当前环境无法创建画布");
  probe.font = EXPORT_FONT;
  const maxTextW = EXPORT_CSS_W - (EXPORT_OUTER + EXPORT_PAD) * 2;
  const lines = wrapCanvasText(probe, text, maxTextW);
  const cssH = Math.max(128, EXPORT_OUTER * 2 + EXPORT_PAD * 2 + lines.length * EXPORT_LINE_H);

  const cv = document.createElement("canvas");
  cv.width = Math.round(EXPORT_CSS_W * EXPORT_SCALE);
  cv.height = Math.round(cssH * EXPORT_SCALE);
  const ctx = cv.getContext("2d");
  if (!ctx) throw new Error("当前环境无法创建画布");
  ctx.scale(EXPORT_SCALE, EXPORT_SCALE);

  // 外层浅灰底 + 白色圆角卡片
  ctx.fillStyle = "#F2F2F0";
  ctx.fillRect(0, 0, EXPORT_CSS_W, cssH);
  const cardX = EXPORT_OUTER;
  const cardY = EXPORT_OUTER;
  const cardW = EXPORT_CSS_W - EXPORT_OUTER * 2;
  const cardH = cssH - EXPORT_OUTER * 2;
  ctx.save();
  ctx.shadowColor = "rgba(0, 0, 0, 0.10)";
  ctx.shadowBlur = 14;
  ctx.shadowOffsetY = 4;
  roundRectPath(ctx, cardX, cardY, cardW, cardH, 16);
  ctx.fillStyle = "#FFFFFF";
  ctx.fill();
  ctx.restore();
  roundRectPath(ctx, cardX, cardY, cardW, cardH, 16);
  ctx.strokeStyle = "#E4E4E1";
  ctx.lineWidth = 1;
  ctx.stroke();

  // 文本
  ctx.fillStyle = "#1F2328";
  ctx.font = EXPORT_FONT;
  ctx.textBaseline = "top";
  const tx = cardX + EXPORT_PAD;
  const ty = cardY + EXPORT_PAD;
  lines.forEach((line, i) => ctx.fillText(line, tx, ty + i * EXPORT_LINE_H));

  // 水印（沿用设置里的默认资源与模式；浅色纸卡 → 内置徽标自动用深墨色）
  // 2026-12-28：导出时可选择「带水印 / 不带水印」；不带水印时只出干净的纸卡正文。
  if (opts.watermark !== false) {
    try {
      try {
        await document.fonts?.ready;
      } catch {
        /* 字体不阻塞导出 */
      }
      const layer = await defaultWatermarkLayer();
      const tint = wmTintOf(layer, 0.95);
      const spec = wmSpecOf(layer);
      drawWatermark(ctx, tint ? { ...spec, tintColor: tint } : spec, {
        x: 0,
        y: 0,
        w: EXPORT_CSS_W,
        h: cssH,
      });
    } catch {
      /* 水印资源异常不阻断导出（至少导出纯文本卡片） */
    }
  }
  return cv.toDataURL("image/png");
}

/** 渲染并保存到「图片\InfoCard」，返回保存后的完整路径 */
export async function exportTextNoteImage(text: string, watermark = true): Promise<string> {
  const dataUrl = await renderTextNoteImage(text, { watermark });
  return api.saveTextImage(dataUrl);
}
