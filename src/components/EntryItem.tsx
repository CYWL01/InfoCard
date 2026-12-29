import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion } from "framer-motion";
import { listen } from "@tauri-apps/api/event";
import {
  File as FileIcon,
  Cloud,
  FileText,
  Files,
  Image as ImageIcon,
  Trash2,
  Braces,
  Code,
  Link,
  Key,
  Eye,
  EyeOff,
  Envelope,
  Phone,
  Pin,
  Star,
  EllipsisVertical,
} from "../lib/phosphor-icons";
import type { AnyEntryKind, ClipboardEntry, PasteMode } from "../types";
import { isCodeKind, codeLang } from "../types";
import { api, toLocalUrl } from "../lib/api";
import { isUsableDoc, readCache, vlmCacheKey, writeCache } from "../lib/ocr-cache";
import { timeAgo, fmtSize, langDisplay, maskSensitive, isSensitiveEntry } from "../lib/format";
import { useI18nStore } from "../store/i18n";
import { useToastStore } from "../store/toast";
import { useClipboardStore } from "../store/clipboard";
import { canPinAsNote, exportTextNoteImage } from "../lib/note-pin";
import { exportEntryImage } from "../lib/image-export";

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function kindLabel(
  kind: AnyEntryKind,
  t: (k: "kindText" | "kindRich" | "kindRtf" | "kindImage" | "kindFile" | "kindUrl" | "kindEmail" | "kindPhone" | "kindCode" | "kindToken" | "kindNetdisk") => string
): string {
  const lang = isCodeKind(kind) ? codeLang(kind) : null;
  if (lang) return `${t("kindCode")} · ${langDisplay(lang)}`;
  switch (kind) {
    case "text":
    case "rich":
    case "rtf":
      // text/rich/rtf 合并显示为「文本」；底层 kind 仍保留在数据/搜索里
      return t("kindText");
    case "image":
      return t("kindImage");
    case "file":
      return t("kindFile");
    case "url":
      return t("kindUrl");
    case "email":
      return t("kindEmail");
    case "phone":
      return t("kindPhone");
    case "code":
      return t("kindCode");
    case "token":
      return t("kindToken");
    case "netdisk":
      return t("kindNetdisk");
    default:
      return t("kindText");
  }
}

function highlightUrls(text: string) {
  // URL正则表达式（支持http/https/ftp）
  const urlRegex = /(https?:\/\/|ftp:\/\/)[^\s<>"{}|\\^`\[\]]+/gi;
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match;

  while ((match = urlRegex.exec(text)) !== null) {
    // 添加URL之前的文本
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    // 添加URL链接
    const url = match[0];
    parts.push(
      <a
        key={match.index}
        href="#"
        className="entry-link"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          api.openUrl(url).catch(() => {
            useToastStore.getState().push("打开链接失败", "err");
          });
        }}
      >
        {url}
      </a>
    );
    lastIndex = match.index + url.length;
  }

  // 添加剩余文本
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return parts.length > 0 ? parts : text;
}

export function highlight(text: string, q: string, max = 240) {
  const parts: React.ReactNode[] = [];
  // 保留换行符，但将连续空白压缩为一个空格（保留单个换行）
  const trimmed = text.replace(/[ \t]+/g, " ").trim();
  const target = trimmed.length > max ? trimmed.slice(0, max) + "…" : trimmed;
  if (!q.trim()) {
    // 无搜索词时，将换行符转换为 <br/> 标签，并检测URL
    return target.split("\n").map((line, i) => (
      <React.Fragment key={i}>
        {i > 0 && <br />}
        {highlightUrls(line)}
      </React.Fragment>
    ));
  }
  const esc = escapeRegExp(q.trim());
  const re = new RegExp(`(${esc})`, "ig");
  const segs = target.split(re);
  segs.forEach((s, i) => {
    // split with a capturing group puts matches at odd indexes; do not use
    // a global RegExp's test() here because it advances lastIndex and makes
    // highlighting depend on previous calls.
    if (s && i % 2 === 1) {
      parts.push(
        <mark key={i} className="hl-term">
          {s}
        </mark>
      );
    } else if (s) {
      // 将换行符转换为 <br/> 标签，并检测URL
      parts.push(
        <span key={i}>
          {s.split("\n").map((line, j) => (
            <React.Fragment key={j}>
              {j > 0 && <br />}
              {highlightUrls(line)}
            </React.Fragment>
          ))}
        </span>
      );
    }
  });
  return <>{parts}</>;
}

const kindIcons = {
  text: FileText,
  rich: Braces,
  rtf: Braces,
  image: ImageIcon,
  file: FileIcon,
  url: Link,
  email: Envelope,
  phone: Phone,
  code: Code,
  token: Key,
  netdisk: Cloud,
} as const;

// 解析文本中的所有URL
function extractUrls(text: string): string[] {
  const urlRegex = /(https?:\/\/|ftp:\/\/)[^\s<>"{}|\\^`\[\]]+/gi;
  const urls: string[] = [];
  let match;
  while ((match = urlRegex.exec(text)) !== null) {
    urls.push(match[0]);
  }
  return [...new Set(urls)]; // 去重
}

interface Props {
  entry: ClipboardEntry;
  q: string;
}

/**
 * 删除动画期间给虚拟列表容器加 .reflowing：
 * 让下方兄弟卡片通过 transform 过渡平滑上移补位，而不是瞬间跳位。
 * 用计数支持短时间内连续删除多张卡片；动画窗口结束后自动移除 class，
 * 避免常驻 transition 影响滚动跟手性。
 */
let reflowCount = 0;
let reflowTimer = 0;
function beginReflow() {
  window.clearTimeout(reflowTimer);
  reflowCount += 1;
  document.querySelector(".list-virtual")?.classList.add("reflowing");
}
function endReflow() {
  reflowCount = Math.max(0, reflowCount - 1);
  window.clearTimeout(reflowTimer);
  if (reflowCount === 0) {
    // 留出兄弟卡片补位过渡的时间（对齐 200ms 退出/补位动画）再撤掉 class，之后不再干扰滚动
    reflowTimer = window.setTimeout(() => {
      if (reflowCount === 0) document.querySelector(".list-virtual")?.classList.remove("reflowing");
    }, 220);
  }
}

function EntryItemInner({ entry, q }: Props) {
  const t = useI18nStore((s) => s.t);
  const push = useToastStore((s) => s.push);
  const removeFromList = useClipboardStore((s) => s.removeFromList);
  const togglePinned = useClipboardStore((s) => s.togglePinned);
  const toggleFavorite = useClipboardStore((s) => s.toggleFavorite);
  const maskOn = useClipboardStore((s) => s.settings.mask_sensitive);
  const [menuOpen, setMenuOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  // 卡片上只留 5 颗按钮，其余低频动作（粘贴方式 / 收进资料夹 / 导出 / OCR / 翻译）全进这一颗下拉菜单。
  // 菜单 portal 到 body 上用 fixed 定位：列表是 overflow 滚动容器，留在卡片里会被裁掉，
  // 也会被相邻卡片的层叠上下文压住——不论卡片在哪个位置，菜单都要能完整露出来。
  const menuBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  // OCR 为秒级操作（auto 最坏 15s）：识别期间禁用按钮并显示“识别中…”，避免连点排队
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrStage, setOcrStage] = useState("");
  const singleClickTimerRef = useRef<number>(0);

  // OCR 进度：监听大模型 vlm-progress 事件（阶段 + 百分比）
  useEffect(() => {
    if (!ocrBusy) return;
    let un = () => {};
    void listen<{ phase: string; stage?: string; progress?: number }>("vlm-progress", (e) => {
      const p = e.payload;
      if (p.phase === "done" || p.phase === "fail") setOcrStage("");
      else if (p.stage) setOcrStage(`${p.stage}${p.progress != null ? ` ${p.progress}%` : ""}`);
    }).then((fn) => {
      un = fn;
    });
    return () => un();
  }, [ocrBusy]);

  // 菜单定位：贴着触发按钮向下展开；下方放不下就翻到上方，左右也夹在窗内（不留半个菜单）。
  const placeMenu = useCallback(() => {
    const btn = menuBtnRef.current;
    const el = menuRef.current;
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const w = el?.offsetWidth ?? 180;
    const h = el?.offsetHeight ?? 0;
    const vw = window.innerWidth || 400;
    const vh = window.innerHeight || 600;
    const GAP = 4;
    const EDGE = 8;
    const left = Math.min(Math.max(EDGE, r.left), Math.max(EDGE, vw - w - EDGE));
    let top = r.bottom + GAP;
    if (h > 0 && top + h > vh - EDGE) {
      const up = r.top - GAP - h;
      top = up >= EDGE ? up : Math.max(EDGE, vh - h - EDGE);
    }
    setMenuPos((prev) =>
      prev && Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5
        ? prev
        : { left, top },
    );
  }, []);

  // 打开后先按按钮位置落位，再按菜单真实尺寸夹一次（layoutEffect 里做，不会闪）
  useLayoutEffect(() => {
    if (menuOpen) placeMenu();
  }, [menuOpen, placeMenu]);

  // 菜单开着时跟着滚动 / 缩放重新贴按钮；点菜单外任意位置或按 Esc 收起
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      const el = e.target as Node | null;
      if (!el) return;
      if (menuRef.current?.contains(el)) return;
      if (menuBtnRef.current?.contains(el)) return;
      setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", placeMenu, true);
    window.addEventListener("resize", placeMenu);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", placeMenu, true);
      window.removeEventListener("resize", placeMenu);
    };
  }, [menuOpen, placeMenu]);

  const doOpenUrl = async (t0: string) => {
    const url = t0.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? t0;
    try {
      await api.openUrl(url);
    } catch (e) {
      push(String(e), "err");
    }
  };

  const doOpenAllUrls = async () => {
    if (!entry.text) return;
    const urls = extractUrls(entry.text);
    if (urls.length === 0) {
      push(t("noUrl"), "err");
      return;
    }
    // 逐个打开URL（避免浏览器阻止多窗口）
    for (const url of urls) {
      try {
        await api.openUrl(url);
      } catch {
        // 忽略单个URL的错误
      }
    }
    push(t("openedUrls", { count: urls.length }));
  };

  const handleCardClick = (e: React.MouseEvent) => {
    // Ctrl+左键：URL类型直接在浏览器打开（立即执行）
    if (e.button === 0 && e.ctrlKey && (entry.kind === "url" || (entry.kind as string) === "netdisk") && entry.text) {
      e.stopPropagation();
      e.preventDefault();
      void doOpenUrl(entry.text);
      return;
    }
    // 普通左键单击：延迟等待双击判定后执行粘贴
    if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
      e.stopPropagation();
      e.preventDefault();
      window.clearTimeout(singleClickTimerRef.current);
      singleClickTimerRef.current = window.setTimeout(() => {
        singleClickTimerRef.current = 0;
        const mode: PasteMode = entry.kind === "file" ? "file" : "paste";
        void doPaste(mode);
      }, 260);
      return;
    }
  };

  /** 双击：图片直接贴到桌面（贴图浮窗），其余走独立编辑器；同时取消排队中的单击粘贴 */
  const handleCardDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    window.clearTimeout(singleClickTimerRef.current);
    singleClickTimerRef.current = 0;
    if (entry.kind === "image") {
      if (!entry.image_path) return;
      // 双击图片 = 直接贴图：省略 rect，1:1 居中贴到光标所在显示器。
      void api.showPin(entry.image_path).catch((err) => {
        push(String(err), "err");
      });
    } else {
      void api.openEntryEditor(entry.id).catch((err) => {
        push(String(err), "err");
      });
    }
  };

  const Kind = entry.kind as AnyEntryKind;
  // text/rich/rtf 统一成「文本」badge（颜色/图标与纯 text 一致）
  const badgeKind: AnyEntryKind =
    Kind === "rich" || Kind === "rtf" ? "text" : Kind;
  const badgeLabel = kindLabel(Kind, t);
  const Icon = kindIcons[isCodeKind(badgeKind) ? "code" : badgeKind] ?? FileText;
  const preview = useMemo(() => {
    if (entry.kind === "image") {
      return entry.image_path ? (
        <img
          className="entry-image"
          src={toLocalUrl(entry.image_path)}
          alt=""
          loading="lazy"
          draggable={false}
        />
      ) : null;
    }
    if (entry.kind === "file") {
      const names = entry.file_names ?? entry.files ?? [];
      return (
        <div className="entry-files">
          {names.slice(0, 3).map((n, i) => (
            <span key={i} className="entry-file-row">
              <Files size={12} />
              {n}
            </span>
          ))}
          {names.length > 3 && <span className="entry-more">+{names.length - 3}</span>}
        </div>
      );
    }
    const raw = entry.text ?? entry.snippet ?? "";
    const body = maskOn && !reveal && isSensitiveEntry(entry) ? maskSensitive(raw) : raw;
    return <div className="entry-text">{highlight(body, q)}</div>;
  }, [entry, q, maskOn, reveal]);

  const doPaste = async (mode: PasteMode) => {
    try {
      const ok = await api.pasteEntry(entry.id, mode);
      if (ok) {
        push(t("pasted"));
        // 已输入到目标窗口：强制收起（即使窗口处于置顶/刚调整过尺寸也要消失）
        void api.hideWindow(true);
      } else {
        push(t("noTarget"), "err");
      }
    } catch (e) {
      push(String(e), "err");
    } finally {
      setMenuOpen(false);
    }
  };

  // 收藏 / 置顶（两个独立标记）：乐观更新在 store 里做，失败只提示不改数据
  const doTogglePinned = async () => {
    try {
      await togglePinned(entry.id);
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    }
  };
  const doToggleFavorite = async () => {
    try {
      await toggleFavorite(entry.id);
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    }
  };

  const doDelete = async () => {
    if (removing) return;
    setRemoving(true);
    beginReflow();
    // 后端删除与退出动画并行发出，不再先等动画时长再请求；
    // 退出动画（200ms）播完后再从本地列表移除，避免组件提前卸载把动画截断。
    const req = api.deleteEntry(entry.id);
    await new Promise<void>((r) => window.setTimeout(r, 200));
    try {
      await req;
      removeFromList(entry.id);
      // A3：删除后立即刷新筛选 chip 计数，不再依赖可能丢失的广播事件
      void useClipboardStore.getState().refreshKinds();
      push(t("deleted"));
    } catch (e) {
      push(String(e), "err");
      setRemoving(false);
    } finally {
      // endReflow 会安排后撤掉 class，覆盖兄弟卡片的 transform 补位过渡
      endReflow();
    }
  };

  // 收进资料夹：复制一份到资料夹（独立存储，删剪贴板条目不影响到它）
  const doStash = async () => {
    try {
      await api.stashAddEntry(entry.id);
      push("已收进资料夹");
    } catch (e) {
      push(String(e), "err");
    }
  };

  const doOcr = async () => {
    if (!entry.image_path) return;
    if (ocrBusy) {
      void api.ocrVlmCancel();
      push(t("ocrCancelRequested"));
      return;
    }
    setOcrBusy(true);
    setOcrStage("");
    push(t("ocrRunning"));
    try {
      const sourceRef = { kind: "path" as const, value: entry.image_path! };
      const cacheKey = await vlmCacheKey(sourceRef, "faithful");
      // 命中缓存：直接投完整包装载荷（含源图 / 缓存键），不重复识别
      const cached = await readCache(cacheKey);
      if (cached && isUsableDoc(cached)) {
        await api.ocrOpenResult({
          ...cached,
          sourceRef: cached.sourceRef ?? sourceRef,
          cacheKey,
          mode: "faithful",
        });
        push(t("ocrDone"));
        return;
      }
      // 大模型 OCR：先投空占位（带 requestId 供进度过滤），识别 → 文本写剪贴板 → 打开结果窗口显示
      const requestId = crypto.randomUUID();
      await api.ocrOpenResult({ doc: { text: "", lang: "vlm", lines: [] }, sourceRef, cacheKey, mode: "faithful" as const, pending: true, requestId });
      const doc = await api.ocrVlmRecognize(entry.image_path, "faithful", requestId);
      if (doc.text) {
        const payload = { doc, sourceRef, cacheKey, mode: "faithful" as const, requestId };
        await api.ocrOpenResult(payload);
        // 仅成功且非空才写缓存（不写进 finally，避免取消 / 报错污染）
        await writeCache(cacheKey, payload, "vlm");
      }
      push(t("ocrDone"));
    } catch (e) {
      const msg = String(e);
      if (msg.includes("已取消")) {
        push(t("ocrCancelled"));
      } else if (msg.includes("未安装") || msg.includes("组件")) {
        push("OCR 组件未安装，请重新运行安装包并勾选 OCR", "err");
      } else {
        push(msg, "err");
      }
    } finally {
      setOcrBusy(false);
      setOcrStage("");
    }
  };

  /** 翻译：文本类直送编辑器；图片类先 OCR（优先吃缓存）再送 */
  const doTranslate = async () => {
    try {
      let text = "";
      if (entry.kind === "image") {
        if (!entry.image_path) {
          push("图片路径缺失，无法翻译", "err");
          return;
        }
        const sourceRef = { kind: "path" as const, value: entry.image_path };
        const cacheKey = await vlmCacheKey(sourceRef, "faithful");
        const cached = await readCache(cacheKey);
        if (cached && isUsableDoc(cached)) text = cached.doc?.text ?? "";
        if (!text.trim()) {
          push(t("ocrRunning"));
          const doc = await api.ocrVlmRecognize(entry.image_path, "faithful", crypto.randomUUID());
          text = doc.text ?? "";
        }
        if (!text.trim()) {
          push("未识别到文字，无法翻译", "err");
          return;
        }
      } else {
        text = (await api.getEntryText(entry.id)) ?? "";
      }
      if (!text.trim()) {
        push("没有可翻译的内容", "err");
        return;
      }
      await api.editorTranslateText(text);
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    }
  };

  /** 贴图：图片卡 = 把图片贴到桌面（和双击同一条路）；短文本/链接 = 贴出可编辑的迷你编辑器 */
  const doPinNote = async () => {
    if (pinBusy) return;
    setPinBusy(true);
    try {
      if (entry.kind === "image") {
        if (!entry.image_path) throw new Error("图片路径缺失，无法贴图");
        await api.showPin(entry.image_path);
        return;
      }
      const full = (await api.getEntryText(entry.id)) ?? entry.text ?? entry.snippet ?? "";
      await api.showNotePin(full, entry.id);
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    } finally {
      setPinBusy(false);
    }
  };

  /** 短文本导出为图片（可选择带水印/不带水印；保存到安装目录\exports\ 或回退目录） */
  const doExportImage = async (watermark: boolean) => {
    if (exporting) return;
    setExporting(true);
    try {
      let path = "";
      if (entry.kind === "image") {
        if (!entry.image_path) throw new Error("图片路径缺失，无法导出");
        path = await exportEntryImage(entry.image_path, watermark);
      } else {
        const full = (await api.getEntryText(entry.id)) ?? entry.text ?? entry.snippet ?? "";
        path = await exportTextNoteImage(full, watermark);
      }
      push(`已导出${watermark ? "带水印" : "无水印"}图片：${path}`, "ok");
    } catch (e) {
      push(String(e).replace(/^Error:\s*/, ""), "err");
    } finally {
      setExporting(false);
    }
  };

  const modes: { mode: PasteMode; label: string }[] =
    entry.kind === "file"
      ? [
          { mode: "file", label: t("pasteFiles") },
          { mode: "path", label: t("pastePath") },
          { mode: "filename", label: t("pasteFileName") },
        ]
      : entry.kind === "image"
        ? [
            { mode: "paste", label: t("pasteImage") },
            { mode: "path", label: t("pastePath") },
            { mode: "filename", label: t("pasteFileName") },
          ]
        : [{ mode: "paste", label: t("pasteAndCopy") }];

  const dragData = async (ev: React.DragEvent) => {
    ev.dataTransfer.effectAllowed = "copy";
    ev.dataTransfer.setDragImage(ev.currentTarget as Element, 16, 16);
    if (entry.kind === "image" && entry.image_path) {
      const fileUri = "file:///" + entry.image_path.replace(/\\/g, "/");
      ev.dataTransfer.setData("text/uri-list", fileUri);
      ev.dataTransfer.setData("text/plain", entry.image_path);
    } else if (entry.kind === "file") {
      const txt = await api.getEntryText(entry.id);
      if (!txt) return;
      const lines = txt.split(/\r?\n/).filter(Boolean);
      if (lines.length) ev.dataTransfer.setData("text/uri-list", `file:///${lines[0].replace(/\\/g, "/")}`);
      ev.dataTransfer.setData("text/plain", txt);
    } else {
      const txt = await api.getEntryText(entry.id);
      if (!txt) return;
      ev.dataTransfer.setData("text/plain", txt);
    }
  };

  // 每张卡片只显示一个类型徽章（kind badge）。
  // 后端 classify_tags 追加的语言/来源/敏感等信息仍保留在数据与搜索里，
  // 但卡片上不再渲染任何额外标签（"链接 + 英文"、敏感标签等），避免视觉重复。

  const canNote = canPinAsNote(entry);
  // 图片卡同样要有「贴图」按钮：双击就是贴图，按钮走同一条路（贴到桌面）
  const canPin = canNote || (entry.kind === "image" && !!entry.image_path);
  // 导出为图片对所有卡统一成一条入口：图片卡导图，文本/链接卡导成图片
  const canExport = entry.kind === "image" ? !!entry.image_path : canNote;

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 12, scale: 0.98 }}
      animate={{ opacity: removing ? 0 : 1, y: removing ? -8 : 0, scale: removing ? 0.95 : 1 }}
      exit={{ opacity: 0, scale: 0.95, y: -8 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
    >
      <div
        className={`card entry${entry.favorite ? " favorite" : ""}${entry.pinned ? " pinned" : ""}`}
        draggable
        onDragStart={dragData}
        onClick={handleCardClick}
        onDoubleClick={handleCardDoubleClick}
        title={entry.kind === "url" ? t("ctrlClickHint") : t("clickToPaste")}
      >
      <div className="entry-body">
        <div className="entry-head">
          <span className={`entry-kind kind-${isCodeKind(badgeKind) ? "code" : badgeKind}`}>
            <Icon size={12} />
            {badgeLabel}
          </span>
          {/* 卡片头部的标记徽标：置顶和收藏各一枚（青绿箭头 / 金黄星星），
              两个标记同时成立时两枚都在，不是只留一枚 */}
          {(entry.pinned || entry.favorite) && (
            <span className="entry-marks">
              {entry.pinned && (
                <span
                  className="entry-pin-badge"
                  title={t("pinnedBadge")}
                  aria-label={t("pinnedBadge")}
                >
                  <ArrowUp size={11} />
                </span>
              )}
              {entry.favorite && (
                <span
                  className="entry-fav-badge"
                  title={t("favoriteBadge")}
                  aria-label={t("favoriteBadge")}
                >
                  <Star size={11} weight="fill" />
                </span>
              )}
            </span>
          )}
          <span className="entry-meta">
            <span>{timeAgo(entry.ts)}</span>
            {entry.size > 0 && <span className="dot">·</span>}
            {entry.size > 0 && <span>{fmtSize(entry.size)}</span>}
          </span>
        </div>

        <div className="entry-preview">{preview}</div>

        <div className="entry-foot">
          {/* 来源与动作按钮同一行：左边来源占满剩余宽度、单行省略，右边五颗按钮仍靠右。
              按钮默认隐身但占位不变，所以鼠标进出卡片时来源宽度不会跳。 */}
          {entry.source && entry.source !== "未知" && (
            <div className="entry-source-inline" title={entry.source}>
              {entry.source}
            </div>
          )}
          {/* 整行动作按钮拦掉 click + dblclick：双击下拉菜单/贴图/置顶/收藏/删除
              都不许漏到卡片上（卡片双击是贴图或打开编辑器） */}
          <div
            className={`entry-actions${menuOpen ? " menu-open" : ""}`}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {maskOn && isSensitiveEntry(entry) && (
              <button
                className="icon-btn"
                title={reveal ? t("hide") : t("reveal")}
                onClick={() => setReveal((v) => !v)}
              >
                {reveal ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            )}
            {/* 下拉菜单：卡片上只留 5 颗按钮，粘贴方式 / 收进资料夹 / 导出 / OCR / 翻译都收进这里。
                用 portal 挂到 body + fixed 定位，才能保证在任何位置都完整显示、且层级高于主窗口内容 */}
            <button
              ref={menuBtnRef}
              className={`icon-btn more ${menuOpen ? "active" : ""}`}
              title="更多操作"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <ChevronDown />
            </button>
            {menuOpen &&
              createPortal(
                <div
                  ref={menuRef}
                  className="card-menu"
                  role="menu"
                  aria-label="更多操作"
                  style={{
                    left: menuPos?.left ?? 0,
                    top: menuPos?.top ?? 0,
                    visibility: menuPos ? "visible" : "hidden",
                  }}
                  // 菜单里的双击 / 单击都不能漏到卡片上（双击卡片是贴图/编辑）
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  {/* 粘贴方式：单击卡片就是粘贴，只有多种方式时才需要在这里选 */}
                  {modes.length > 1 && (
                    <div className="card-menu-group">
                      {modes.map((m) => (
                        <button
                          key={m.mode}
                          type="button"
                          role="menuitem"
                          onClick={() => void doPaste(m.mode)}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  )}
                  {entry.kind === "url" && entry.text && extractUrls(entry.text).length > 1 && (
                    <div className="card-menu-group">
                      <button type="button" role="menuitem" onClick={() => void doOpenAllUrls()}>
                        {t("openAllUrls")}
                      </button>
                    </div>
                  )}
                  <div className="card-menu-group">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        void doStash();
                      }}
                    >
                      收进资料夹
                    </button>
                    {canExport && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          disabled={exporting}
                          onClick={() => {
                            setMenuOpen(false);
                            void doExportImage(true);
                          }}
                        >
                          {exporting ? "正在导出图片…" : "导出为图片（带水印）"}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          disabled={exporting}
                          onClick={() => {
                            setMenuOpen(false);
                            void doExportImage(false);
                          }}
                        >
                          {exporting ? "正在导出图片…" : "导出为图片（不带水印）"}
                        </button>
                      </>
                    )}
                    {entry.kind === "image" && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          void doOcr();
                        }}
                        title={
                          ocrBusy
                            ? `${t("ocrRunning")}${ocrStage ? ` ${ocrStage}` : ""} · ${t("ocrCancel")}`
                            : t("ocr")
                        }
                      >
                        {ocrBusy ? t("ocrCancel") : t("ocr")}
                      </button>
                    )}
                    {entry.kind !== "file" &&
                      entry.kind !== "url" &&
                      (entry.kind as string) !== "netdisk" && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMenuOpen(false);
                            void doTranslate();
                          }}
                        >
                          翻译
                        </button>
                      )}
                  </div>
                </div>,
                document.body,
              )}
            {/* 贴图：贴到桌面（图片 = 原图贴到桌面；文本/链接 = 可编辑的迷你编辑器） */}
            {canPin && (
              <button
                className="icon-btn"
                title={pinBusy ? "正在贴图…" : "贴图（贴到桌面，可点击可编辑）"}
                disabled={pinBusy}
                onClick={() => void doPinNote()}
              >
                <Pin size={16} />
              </button>
            )}
            {/* 置顶 / 收藏：两个独立标记。置顶只管排序，收藏只管筛选，互不影响 */}
            <button
              className={`icon-btn pin ${entry.pinned ? "active" : ""}`}
              title={entry.pinned ? t("unpin") : t("pin")}
              aria-pressed={entry.pinned}
              onClick={() => void doTogglePinned()}
            >
              <ArrowUp />
            </button>
            <button
              className={`icon-btn fav ${entry.favorite ? "active" : ""}`}
              title={entry.favorite ? t("unfavorite") : t("favorite")}
              aria-pressed={entry.favorite}
              onClick={() => void doToggleFavorite()}
            >
              <Star size={16} weight={entry.favorite ? "fill" : "regular"} />
            </button>
            <button className="icon-btn del" title={t("delete")} onClick={() => void doDelete()}>
              <Trash2 size={16} />
            </button>
          </div>
        </div>
      </div>
    </div>
  </motion.div>
);
}

/** 下拉菜单图标：一根向下的 chevron（下拉的通用语义，不用三点省略号） */
function ChevronDown({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

/** 置顶图标：一根向上的箭头（和「贴图」的图钉区分开）。
    激活态靠按钮底色 + 卡片描边表达，不在箭头上面再加横线——小尺寸下那一道线
    会和箭头挤成「不」字的形状，反而看不清。 */
function ArrowUp({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 20V5" />
      <path d="m6 11 6-6 6 6" />
    </svg>
  );
}

const EntryItem = memo(EntryItemInner);
export default EntryItem;
