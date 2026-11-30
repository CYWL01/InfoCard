/**
 * PNG 导出（v4 第 10 节）：内容区渲染成 PNG，pixelRatio 2–3，超长分段拼接。
 */
import type { ExportDoc, ExportResult } from "./types";
import { buildRenderHost, captureStyle, isCanvasBlank, prepareRenderHost, removeRenderHost } from "./render-to-image";

export async function buildPng(doc: ExportDoc): Promise<ExportResult> {
  const { toCanvas } = await import("html-to-image");
  const host = await buildRenderHost(doc);
  try {
    await prepareRenderHost(host);
    const canvas = await toCanvas(host, {
      pixelRatio: 2,
      backgroundColor: "#ffffff",
      cacheBust: true,
      style: captureStyle,
    });
    if (isCanvasBlank(canvas)) throw new Error("PNG 渲染为空白，未写出文件");
    const dataUrl = canvas.toDataURL("image/png");
    const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { data: bytes, ext: "png", filterName: "PNG 图片" };
  } finally {
    removeRenderHost(host);
  }
}
