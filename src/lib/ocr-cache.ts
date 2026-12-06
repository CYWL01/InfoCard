/**
 * OCR 缓存工具（任务三）
 *
 * - 缓存键：有 path 用 path；dataUrl 用 SHA-256 哈希；det/rec 局部框选 = 原图标识 + lang + 归一化框。
 * - 载荷归一化：兼容新旧投递格式（旧 `OcrDoc` / 新 `{ doc, sourceRef, cacheKey, mode, box }`）。
 * - 读写落盘缓存：通过后端命令，前端不解析 payload（后端原样存取）。
 */

import type { OcrBox, OcrDelivery, OcrDoc, OcrPayload, OcrSourceRef } from "../types";
import { api } from "./api";

/** 稳定哈希（Web Crypto，异步），无外部依赖 */
export async function hashString(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** 构造 VLM 路线缓存键：path 优先，否则 dataUrl 哈希；纳入 mode（同图不同排版分别缓存） */
export async function vlmCacheKey(
  sourceRef: OcrSourceRef,
  mode: "text" | "table" | "markdown" | "faithful",
): Promise<string> {
  const base = sourceRef.kind === "path" ? `path:${sourceRef.value}` : `data:${await hashString(sourceRef.value)}`;
  return `vlm|${mode}|${base}`;
}

/** 构造 det/rec 局部框选缓存键：原图标识 + lang + 归一化框（物理像素归一化） */
export async function detRecCacheKey(
  sourceRef: OcrSourceRef,
  lang: string,
  box: OcrBox,
): Promise<string> {
  const base =
    sourceRef.kind === "path" || sourceRef.kind === "cachePath"
      ? `path:${sourceRef.value}`
      : `data:${await hashString(sourceRef.value)}`;
  const region = [box.x, box.y, box.w, box.h].map((n) => n.toFixed(4)).join(",");
  return `detrec|${lang}|${base}|${region}`;
}

/** 把投递内容归一化为新包装载荷（兼容旧格式） */
export function normalizeDelivery(raw: OcrDelivery | string): OcrPayload {
  const parsed: OcrDelivery = typeof raw === "string" ? (JSON.parse(raw) as OcrDelivery) : raw;
  // 新格式：有 doc 字段
  if (parsed && typeof parsed === "object" && "doc" in parsed) {
    const payload = parsed as OcrPayload;
    if (payload.doc && typeof payload.doc.text === "string") return payload;
  }
  // 旧格式：直接 OcrDoc
  return { doc: parsed as OcrDoc };
}

/** 读取落盘缓存，返回归一化载荷；无缓存返回 null */
export async function readCache(key: string): Promise<OcrPayload | null> {
  try {
    const raw = await api.ocrCacheGet(key);
    if (!raw) return null;
    return normalizeDelivery(raw);
  } catch {
    return null;
  }
}

/** 写 / 覆盖落盘缓存（后端负责广播 ocr-cache-updated） */
export async function writeCache(key: string, payload: OcrPayload, route: "vlm" | "det-rec"): Promise<void> {
  await api.ocrCachePut(key, JSON.stringify(payload), route);
}

/** 判断载荷是否为有效正式结果（非空文本、非占位） */
export function isUsableDoc(payload: OcrPayload): boolean {
  return !payload.pending && !!payload.doc && payload.doc.text.trim().length > 0;
}
