/**
 * PDF 导出（v4 第 7 节，只保留图片式）：内容区渲染成图 → A4 切片分页 → PDF。
 * 不走系统打印、不带窗口 UI、文字不可选中（提示用户）。
 * 切片点吸附到 break-inside:avoid 元素边界，避免拦腰切断表格行/图片/公式。
 */
import type { ExportDoc, ExportResult } from "./types";
import { buildRenderHost, captureStyle, isCanvasBlank, prepareRenderHost, removeRenderHost } from "./render-to-image";

/** A4 可用高度（px @96dpi）：297mm - 上下各 12mm ≈ 1030px */
const A4_USABLE_PX = 1030;
const PAGE_W_PX = 794;
const PAGE_H_PX = 1123;

export async function buildPdf(doc: ExportDoc): Promise<ExportResult> {
  const [{ toCanvas }, { jsPDF }] = await Promise.all([
    import("html-to-image"),
    import("jspdf"),
  ]);
  const host = await buildRenderHost(doc, { forPdf: true });
  try {
    await prepareRenderHost(host);
    const pixelRatio = 2;
    const canvas = await toCanvas(host, {
      pixelRatio,
      backgroundColor: "#ffffff",
      cacheBust: true,
      style: captureStyle,
    });
    if (isCanvasBlank(canvas)) throw new Error("PDF 渲染为空白，未写出文件");

    // 切片：按 A4 可用高度切，切片点吸附到元素边界
    const slicePx = A4_USABLE_PX * pixelRatio;
    const breaks = collectBreakPoints(host, pixelRatio);
    const slices: { y: number; h: number }[] = [];
    let y = 0;
    while (y < canvas.height) {
      let h = Math.min(slicePx, canvas.height - y);
      // 找 [y+h-60, y+h+60] 范围内最近的吸附点
      const near = breaks.find((b) => b > y + h * 0.6 && b <= y + h + 60);
      if (near) h = near - y;
      slices.push({ y, h });
      y += h;
    }

    const pdf = new jsPDF({ orientation: "portrait", unit: "px", format: [PAGE_W_PX, PAGE_H_PX], compress: true });
    const pageW = pdf.internal.pageSize.getWidth();
    const pageH = pdf.internal.pageSize.getHeight();

    slices.forEach((slice, i) => {
      if (i > 0) pdf.addPage();
      // 把切片绘制到临时 canvas
      const tmp = document.createElement("canvas");
      tmp.width = canvas.width;
      tmp.height = slice.h;
      const ctx = tmp.getContext("2d");
      if (!ctx) return;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, tmp.width, tmp.height);
      ctx.drawImage(canvas, 0, slice.y, canvas.width, slice.h, 0, 0, canvas.width, slice.h);
      const img = tmp.toDataURL("image/jpeg", 0.9);
      const ratio = pageW / canvas.width;
      pdf.addImage(img, "JPEG", 0, 48, canvas.width * ratio, slice.h * ratio);
    });

    const buf = pdf.output("arraybuffer");
    return { data: new Uint8Array(buf), ext: "pdf", filterName: "PDF 文件" };
  } finally {
    removeRenderHost(host);
  }
}

/** 收集 break-inside:avoid 元素（表格行、图片、公式块）的底部 y 坐标（canvas 像素） */
function collectBreakPoints(host: HTMLElement, pixelRatio: number): number[] {
  const pts: number[] = [];
  const hostRect = host.getBoundingClientRect();
  host.querySelectorAll("tr, img, .katex-display, pre").forEach((el) => {
    const r = el.getBoundingClientRect();
    pts.push(Math.round((r.bottom - hostRect.top) * pixelRatio));
  });
  return pts.sort((a, b) => a - b);
}
