import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { listen } from "@tauri-apps/api/event";
import {
  File as FileIcon,
  Cloud,
  FileText,
  Files,
  FolderOpen,
  FolderPlus,
  Image as ImageIcon,
  Trash2,
  Clipboard,
  Braces,
  Code,
  Link,
  ExternalLink,
  Key,
  Eye,
  EyeOff,
  ScanText,
  Languages,
  Envelope,
  Phone,
  X,
  Pin,
  Pencil,
  Download,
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
import ExportChoice from "./ExportChoice";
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
  const bump = useClipboardStore((s) => s.bump);
  const maskOn = useClipboardStore((s) => s.settings.mask_sensitive);
  const [menuOpen, setMenuOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportChoiceOpen, setExportChoiceOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const pasteMenuRef = useRef<HTMLSpanElement | null>(null);
  const exportMenuRef = useRef<HTMLSpanElement | null>(null);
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

  // 粘贴下拉菜单 / 图片导出下拉：点击菜单外任意位置（或按 Esc）自动收起（2026-12-28 需求）
  useEffect(() => {
    if (!menuOpen && !exportMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (menuOpen && !(pasteMenuRef.current && t && pasteMenuRef.current.contains(t))) {
        setMenuOpen(false);
      }
      if (exportMenuOpen && !(exportMenuRef.current && t && exportMenuRef.current.contains(t))) {
        setExportMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        setExportMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [menuOpen, exportMenuOpen]);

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

  /** 编辑：打开现有编辑器（图片卡为图片预览/缩放窗口） */
  const doEdit = () => {
    void api.openEntryEditor(entry.id).catch((e) => push(String(e), "err"));
  };

  /** 短文本/链接类贴图：贴出「无窗口迷你编辑器」（可点击、可编辑的真实文本贴图） */
  const doPinNote = async () => {
    if (pinBusy) return;
    setPinBusy(true);
    try {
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

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 12, scale: 0.98 }}
      animate={{ opacity: removing ? 0 : 1, y: removing ? -8 : 0, scale: removing ? 0.95 : 1 }}
      exit={{ opacity: 0, scale: 0.95, y: -8 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
    >
      <div
        className="card entry"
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
          <span className="entry-meta">
            <span>{timeAgo(entry.ts)}</span>
            {entry.size > 0 && <span className="dot">·</span>}
            {entry.size > 0 && <span>{fmtSize(entry.size)}</span>}
          </span>
        </div>

        <div className="entry-preview">{preview}</div>

        <div className="entry-foot">
          <div className="entry-actions" onClick={(e) => e.stopPropagation()}>
            {maskOn && isSensitiveEntry(entry) && (
              <button
                className="icon-btn"
                title={reveal ? t("hide") : t("reveal")}
                onClick={() => setReveal((v) => !v)}
              >
                {reveal ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            )}
            {entry.kind === "image" ? (
              <>
                <button
                  className="icon-btn"
                  title={t("pastePath")}
                  onClick={() => void doPaste("path")}
                >
                  <FolderOpen size={16} />
                </button>
                <button
                  className="icon-btn"
                  title={t("pasteFileName")}
                  onClick={() => void doPaste("filename")}
                >
                  <FileIcon size={16} />
                </button>
                <button
                  className="icon-btn"
                  title={
                    ocrBusy
                      ? `${t("ocrRunning")}${ocrStage ? ` ${ocrStage}` : ""} · ${t("ocrCancel")}`
                      : t("ocr")
                  }
                  onClick={() => void doOcr()}
                >
                  {ocrBusy ? <X size={16} /> : <ScanText size={16} />}
                </button>
                <span className="paste-menu-wrap export-menu-wrap" ref={exportMenuRef}>
                  <button
                    className="icon-btn"
                    title={exporting ? "正在导出图片…" : "导出为图片（可选带水印/不带水印）"}
                    disabled={exporting}
                    aria-haspopup="menu"
                    aria-expanded={exportMenuOpen}
                    onClick={() => setExportMenuOpen((v) => !v)}
                  >
                    <Download size={16} />
                  </button>
                  {exportMenuOpen && (
                    <div className="paste-menu export-menu" role="menu" aria-label="导出为图片">
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setExportMenuOpen(false);
                          void doExportImage(true);
                        }}
                      >
                        带水印
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setExportMenuOpen(false);
                          void doExportImage(false);
                        }}
                      >
                        不带水印
                      </button>
                    </div>
                  )}
                </span>
              </>
            ) : (
              <>
                <button
                  className="icon-btn entry-action-paste"
                  title={modes[0].label}
                  onClick={() => void doPaste(modes[0].mode)}
                >
                  <Clipboard size={16} />
                </button>
                {modes.length > 1 && (
                  <span className="paste-menu-wrap" ref={pasteMenuRef}>
                    <button
                      className="icon-btn"
                      title="更多粘贴方式"
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      onClick={() => setMenuOpen((v) => !v)}
                    >
                      <Chevron />
                    </button>
                    {menuOpen && (
                      <div className="paste-menu">
                        {modes.map((m) => (
                          <button key={m.mode} onClick={() => void doPaste(m.mode)}>
                            {m.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </span>
                )}
              </>
            )}
            {entry.kind === "url" && entry.text && extractUrls(entry.text).length > 1 && (
              <button
                className="icon-btn"
                title={t("openAllUrls")}
                onClick={() => void doOpenAllUrls()}
              >
                <ExternalLink size={16} />
              </button>
            )}
            {canNote && (
              <>
                <button
                  className="icon-btn"
                  title={pinBusy ? "正在贴图…" : "贴图（贴到桌面，可点击可编辑）"}
                  disabled={pinBusy}
                  onClick={() => void doPinNote()}
                >
                  <Pin size={16} />
                </button>
                <button
                  className="icon-btn"
                  title={exporting ? "正在导出图片…" : "导出为图片（可选带水印/不带水印）"}
                  disabled={exporting}
                  onClick={() => setExportChoiceOpen(true)}
                >
                  <Download size={16} />
                </button>
              </>
            )}
            <button
              className="icon-btn stash-add"
              title="收进资料夹"
              onClick={() => void doStash()}
            >
              <FolderPlus size={16} />
            </button>
            {entry.kind !== "file" && entry.kind !== "url" && (entry.kind as string) !== "netdisk" && (
              <button
                className="icon-btn"
                title="翻译（本地模型，中英互译，仅供参考）"
                onClick={() => void doTranslate()}
              >
                <Languages size={16} />
              </button>
            )}
            <button className="icon-btn" title="编辑" onClick={doEdit}>
              <Pencil size={16} />
            </button>
            <button className="icon-btn del" title={t("delete")} onClick={() => void doDelete()}>
              <Trash2 size={16} />
            </button>
          </div>
        </div>
        {entry.source && entry.source !== "未知" && (
          <div className="entry-source-below" title={entry.source}>
            {entry.source}
          </div>
        )}
      </div>
      <ExportChoice
        open={exportChoiceOpen}
        busy={exporting}
        onClose={() => setExportChoiceOpen(false)}
        onChoose={(wm) => {
          setExportChoiceOpen(false);
          void doExportImage(wm);
        }}
      />
    </div>
  </motion.div>
);
}

function Chevron() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

const EntryItem = memo(EntryItemInner);
export default EntryItem;
