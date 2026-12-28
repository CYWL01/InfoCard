/**
 * 剪贴板「图片」卡片的导出：把原图渲染成 PNG，可选择是否叠加当前默认水印。
 * - 不带水印：按原图像素 1:1 输出（PNG）；
 * - 带水印：沿用设置里的默认水印资源与平铺/单枚模式，内置徽标按图片亮度自动选深墨/白。
 */
import { api, toLocalUrl } from "./api";
import { drawWatermark, sampleRelLuminance, wmSpecOf, wmTintOf } from "../pages/shot/annot";
import { defaultWatermarkLayer } from "./note-pin";

export async function exportEntryImage(imagePath: string, watermark = true): Promise<string> {
  const resp = await fetch(toLocalUrl(imagePath));
  if (!resp.ok) throw new Error("读取图片失败");
  const blob = await resp.blob();
  const bmp = await createImageBitmap(blob);
  try {
    const cv = document.createElement("canvas");
    cv.width = bmp.width;
    cv.height = bmp.height;
    const ctx = cv.getContext("2d");
    if (!ctx) throw new Error("当前环境无法创建画布");
    ctx.drawImage(bmp, 0, 0);
    if (watermark) {
      try {
        const layer = await defaultWatermarkLayer();
        const lum = sampleRelLuminance(cv);
        const tint = wmTintOf(layer, lum);
        const spec = wmSpecOf(layer);
        drawWatermark(ctx, tint ? { ...spec, tintColor: tint } : spec, {
          x: 0,
          y: 0,
          w: cv.width,
          h: cv.height,
        });
      } catch {
        /* 水印资源异常不阻断导出（至少导出原图） */
      }
    }
    const dataUrl = cv.toDataURL("image/png");
    return await api.saveTextImage(dataUrl);
  } finally {
    try {
      bmp.close();
    } catch {
      /* ignore */
    }
  }
}
