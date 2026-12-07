import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { api, toLocalUrl, type StashItem } from "../lib/api";
import { isUsableDoc, readCache, vlmCacheKey } from "../lib/ocr-cache";
import { maskSensitive } from "../lib/format";
import { useClipboardStore } from "../store/clipboard";
import { useToastStore } from "../store/toast";
import {
  Folder,
  ImagePlus,
  Pencil,
  Trash2,
  Upload,
  X,
  Languages,
  Copy,
} from "../lib/phosphor-icons";

/** 分组浮层宽度，用于贴边时收进窗口内 */
const POP_W = 236;

/** 图片类扩展名（与后端 is_image_ext 保持一致） */
function isImagePath(p: string): boolean {
  return /\.(png|jpg|jpeg|gif|webp|bmp)$/i.test(p);
}

function fileNameOf(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function kindMatches(kind: string, filter: string): boolean {
  if (!filter) return true;
  if (filter === "text") return kind === "text" || kind === "rich" || kind === "rtf";
  if (filter === "code") return kind === "code" || kind.startsWith("code");
  return kind === filter;
}

interface DragState {
  id: number;
  x: number;
  y: number;
  active: boolean;
}

export default function StashView({ scrollRef }: { scrollRef?: { current: HTMLDivElement | null } }) {
  const push = useToastStore((s) => s.push);
  const q = useClipboardStore((s) => s.q);
  const stashKind = useClipboardStore((s) => s.stashKind);
  const dateFrom = useClipboardStore((s) => s.dateFrom);
  const dateTo = useClipboardStore((s) => s.dateTo);
  const setStashCounts = useClipboardStore((s) => s.setStashCounts);
  // 分组：作为筛选标签渲染在筛选栏里，选中态也放 store，两处共用同一份状态
  const groups = useClipboardStore((s) => s.stashGroups);
  const setGroups = useClipboardStore((s) => s.setStashGroups);
  const groupFilter = useClipboardStore((s) => s.stashGroup);
  const setGroupFilter = useClipboardStore((s) => s.setStashGroup);
  // 资料区打码开关（设置里的「默认打码」＋筛选栏眼睛按钮，同一个键）
  const maskOn = useClipboardStore((s) => s.settings.stash_mask_sensitive);

  const [items, setItems] = useState<StashItem[]>([]);
  // 正在播放退出动画的条目 id（与剪贴板同款：淡出 + 轻微上移缩小，200ms）
  const [removingIds, setRemovingIds] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  // 批量
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [moveOpen, setMoveOpen] = useState(false);
  // 分组：重命名弹窗（新建/管理入口在筛选栏与选择模式里）
  const [dlg, setDlg] = useState<{ mode: "rename"; id: number; value: string } | null>(null);
  // 分组工具（从筛选栏搬进面板工具栏）：新建 / 批量删除
  const [gpop, setGpop] = useState<{ kind: "create" | "delete"; x: number; y: number } | null>(null);
  const [gname, setGname] = useState("");
  const [gdel, setGdel] = useState<number[]>([]);
  // 卡片右键菜单（翻译等操作入口）
  const [ctxMenu, setCtxMenu] = useState<{ id: number; x: number; y: number } | null>(null);

  // 拖拽
  const dragRef = useRef<DragState | null>(null);
  const [draggingId, setDraggingId] = useState<number | null>(null);
  const dropRef = useRef<{ id: number; after: boolean } | null>(null);
  const [dropHint, setDropHint] = useState<{ id: number; after: boolean } | null>(null);
  // 拖到分组标题上
  const [groupHover, setGroupHover] = useState<number | null>(null);
  const groupDropRef = useRef<number | null>(null);
  // 点击/双击判定
  const clickTimer = useRef<number | null>(null);
  const suppressClick = useRef(false);
  const localBodyRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(() => {
    void Promise.all([api.stashList(), api.stashGroups()])
      .then(([list, gs]) => {
        setItems(list);
        setGroups(gs);
        const counts = new Map<string, number>();
        for (const it of list) counts.set(it.kind, (counts.get(it.kind) ?? 0) + 1);
        setStashCounts([...counts.entries()]);
      })
      .catch((e) => push(String(e), "err"));
  }, [push, setStashCounts]);

  useEffect(() => {
    load();
  }, [load]);

  // 独立新建窗关闭/收进后刷新列表
  useEffect(() => {
    let off: (() => void) | null = null;
    void listen("stash-new-closed", () => load()).then((f) => {
      off = f;
    });
    return () => off?.();
  }, [load]);

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return items.filter((it) => {
      if (groupFilter != null && (it.group_id ?? 0) !== groupFilter) return false;
      if (stashKind && !kindMatches(it.kind, stashKind)) return false;
      if (dateFrom != null && it.created_at < dateFrom) return false;
      if (dateTo != null && it.created_at > dateTo) return false;
      if (!kw) return true;
      const text = (it.text ?? "").toLowerCase();
      const files = (it.files_json ?? "").toLowerCase();
      return text.includes(kw) || files.includes(kw) || it.kind.includes(kw);
    });
  }, [items, q, stashKind, dateFrom, dateTo, groupFilter]);

  const hasFilter = !!q.trim() || !!stashKind || dateFrom != null || dateTo != null || groupFilter != null;

  const refreshGroups = async () => {
    try {
      setGroups(await api.stashGroups());
    } catch (e) {
      push(String(e), "err");
    }
  };

  const submitDialog = async () => {
    if (!dlg) return;
    const n = dlg.value.trim();
    if (!n) {
      setDlg(null);
      return;
    }
    try {
      await api.stashGroupRename(dlg.id, n);
      setDlg(null);
      await refreshGroups();
      load();
    } catch (e) {
      push(String(e), "err");
    }
  };

  const deleteGroup = async (id: number, name: string) => {
    if (!window.confirm(`删除分组「${name}」？组内资料会回到「未分组」，不会被删除。`)) return;
    try {
      await api.stashGroupDelete(id);
      if (groupFilter === id) setGroupFilter(null);
      await refreshGroups();
      load();
    } catch (e) {
      push(String(e), "err");
    }
  };

  const assignToGroup = async (ids: number[], gid: number) => {
    if (!ids.length) return;
    try {
      await api.stashGroupAssign(ids, gid);
      setMoveOpen(false);
      setSelected(new Set());
      setSelectMode(false);
      load();
    } catch (e) {
      push(String(e), "err");
    }
  };

  /** 分组浮层：新建 / 批量删除，贴着触发按钮弹出 */
  const openGroupPop = (kind: "create" | "delete", el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    setGpop({ kind, x: r.left, y: r.bottom + 6 });
    if (kind === "create") setGname("");
    else setGdel([]);
  };

  /** 一次可以建多个：换行、逗号、分号、顿号都算分隔 */
  const createGroups = async () => {
    const names = gname
      .split(/[\n,，、;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    setGpop(null);
    if (!names.length) return;
    try {
      let lastId = 0;
      for (const n of names) {
        const id = await api.stashGroupCreate(n);
        if (id) lastId = Number(id);
      }
      await refreshGroups();
      if (lastId) setGroupFilter(lastId);
      load();
    } catch (e) {
      push(String(e), "err");
    }
  };

  const removeGroups = async () => {
    if (!gdel.length) return;
    try {
      for (const id of gdel) await api.stashGroupDelete(id);
      if (groupFilter != null && gdel.includes(groupFilter)) setGroupFilter(null);
      setGpop(null);
      setGdel([]);
      await refreshGroups();
      load();
    } catch (e) {
      push(String(e), "err");
    }
  };

  const paste = (it: StashItem) => {
    if (selectMode) {
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(it.id)) next.delete(it.id);
        else next.add(it.id);
        return next;
      });
      return;
    }
    const mode = it.kind === "image" ? "paste" : it.kind === "file" ? "file" : "paste";
    api
      .stashPaste(it.id, mode as never)
      .then((ok) => {
        if (ok) void api.hideWindow(true);
        else push("已复制到剪贴板，请手动粘贴", "err");
      })
      .catch((e) => push(String(e), "err"));
  };

  /** 双击：文本进编辑器（与剪贴板同款窗口），图片在编辑器里看大图，文件直接打开 */
  const openEntry = (it: StashItem) => {
    if (selectMode) return;
    if (it.kind === "file") {
      const files: string[] = it.files_json ? JSON.parse(it.files_json) : [];
      if (files[0]) {
        api
          .stashPaste(it.id, "file" as never)
          .catch((e) => push(String(e), "err"));
      }
      return;
    }
    api.openStashEditor(it.id).catch((e) => push(String(e), "err"));
  };

  const onCardClick = (it: StashItem) => {
    if (selectMode) {
      paste(it);
      return;
    }
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (clickTimer.current) return; // 双击的第二下：交给 dblclick
    clickTimer.current = window.setTimeout(() => {
      clickTimer.current = null;
      paste(it);
    }, 220);
  };

  const onCardDoubleClick = (it: StashItem) => {
    if (clickTimer.current) {
      window.clearTimeout(clickTimer.current);
      clickTimer.current = null;
    }
    openEntry(it);
  };

  const doImport = async (paths: string[], imageType: string | null) => {
    setBusy(true);
    try {
      await api.stashAddPaths(paths, imageType);
      load();
    } catch (e) {
      push(String(e), "err");
    } finally {
      setBusy(false);
    }
  };

  const importFiles = async () => {
    let picked: string | string[] | null = null;
    try {
      picked = await openDialog({ multiple: true, title: "导入图片 / 文件" });
    } catch (e) {
      // 权限/对话框异常时不能再静默：明确告诉用户失败原因
      push(`无法打开文件选择框：${String(e)}`, "err");
      return;
    }
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    if (!paths.length) return;
    // 导入即入库：不询问图片分类，资料夹里没有分类维度，只有用户自己建的分组
    await doImport(paths, null);
  };

  // 剪贴板页拖入图片时直接导入（同样不做分类）
  useEffect(() => {
    const onDropPaths = (e: Event) => {
      const paths = (e as CustomEvent<{ paths: string[] }>).detail?.paths ?? [];
      if (paths.length) void doImport(paths, null);
    };
    window.addEventListener("ic-stash-import", onDropPaths as EventListener);
    return () => window.removeEventListener("ic-stash-import", onDropPaths as EventListener);
  }, []);

  // 筛选栏里批量删掉了分组：条目回到未分组，这里重新取一遍列表
  useEffect(() => {
    const onGroups = () => load();
    window.addEventListener("ic-stash-groups", onGroups);
    return () => window.removeEventListener("ic-stash-groups", onGroups);
  }, [load]);

  const remove = async (id: number) => {
    setRemovingIds((prev) => new Set(prev).add(id));
    // 后端删除与退出动画并行，动画播完（200ms）再从列表移除；失败回滚条目
    const req = api.stashDelete(id);
    await new Promise<void>((r) => window.setTimeout(r, 200));
    try {
      await req;
      setItems((prev) => prev.filter((x) => x.id !== id));
      setSelected((prev) => {
        const n = new Set(prev);
        n.delete(id);
        return n;
      });
    } catch (e) {
      setRemovingIds((prev) => {
        const n = new Set(prev);
        n.delete(id);
        return n;
      });
      push(String(e), "err");
    }
  };

  /** 右键「翻译」：文本类直送编辑器；图片类先吃 OCR 缓存，没有则现场识别。只出译文，不改卡片。 */
  const doTranslate = async (it: StashItem) => {
    try {
      let text = "";
      if (it.kind === "image") {
        if (!it.image_path) {
          push("图片路径缺失，无法翻译", "err");
          return;
        }
        const sourceRef = { kind: "path" as const, value: it.image_path };
        const cacheKey = await vlmCacheKey(sourceRef, "faithful");
        const cached = await readCache(cacheKey);
        if (cached && isUsableDoc(cached)) text = cached.doc?.text ?? "";
        if (!text.trim()) {
          const doc = await api.ocrVlmRecognize(it.image_path, "faithful", crypto.randomUUID());
          text = doc.text ?? "";
        }
        if (!text.trim()) {
          push("未识别到文字，无法翻译", "err");
          return;
        }
      } else {
        const c = await api.stashGetContent(it.id);
        text = c.text ?? "";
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

  const batchDelete = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    try {
      await api.stashDeleteMany(ids);
      push(`已删除 ${ids.length} 条`);
      setSelected(new Set());
      setSelectMode(false);
      load();
    } catch (e) {
      push(String(e), "err");
    }
  };

  /** 资料夹批量导出已下线：导出能力统一收进设置里的「导出备份」，这里不再保留 JSON 导出入口 */

  /** 拖拽：按住卡片移动 >6px 才进入拖拽态（低于 6px 仍算点击粘贴） */
  const onCardPointerDown = (e: React.PointerEvent, it: StashItem) => {
    if (selectMode || q.trim()) return; // 选择模式 / 搜索时禁用拖拽
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest(".stash-op")) return;
    dragRef.current = { id: it.id, x: e.clientX, y: e.clientY, active: false };
  };

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (!d.active) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6) return;
        d.active = true;
        setDraggingId(d.id);
        document.body.style.userSelect = "none";
        document.body.classList.add("stash-dragging");
      }
      const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
      // 拖到分组标题上 → 归入该组
      const gHead = el?.closest("[data-group-id]") as HTMLElement | null;
      if (gHead) {
        const gid = Number(gHead.dataset.groupId);
        dropRef.current = null;
        setDropHint(null);
        groupDropRef.current = gid;
        setGroupHover(gid);
        return;
      }
      groupDropRef.current = null;
      setGroupHover(null);
      const card = el?.closest("[data-stash-id]") as HTMLElement | null;
      if (!card) return;
      const id = Number(card.dataset.stashId);
      if (!id || id === d.id) {
        dropRef.current = null;
        setDropHint(null);
        return;
      }
      const r = card.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      dropRef.current = { id, after };
      setDropHint({ id, after });
    };
    const onUp = () => {
      const d = dragRef.current;
      dragRef.current = null;
      document.body.style.userSelect = "";
      document.body.classList.remove("stash-dragging");
      const hint = dropRef.current;
      const targetGroup = groupDropRef.current;
      dropRef.current = null;
      groupDropRef.current = null;
      setDropHint(null);
      setGroupHover(null);
      setDraggingId(null);
      if (!d || !d.active) return;
      suppressClick.current = true; // 拖完不触发点击粘贴
      if (targetGroup != null) {
        api
          .stashGroupAssign([d.id], targetGroup)
          .then(() => load())
          .catch((e) => push(String(e), "err"));
        return;
      }
      if (!hint) return;
      const list = filtered.filter((x) => x.id !== d.id);
      let idx = list.findIndex((x) => x.id === hint.id);
      if (idx < 0) return;
      if (hint.after) idx += 1;
      const prev = list[idx - 1];
      const next = list[idx];
      let ord: number;
      if (!prev && next) ord = next.ord - 1;
      else if (prev && !next) ord = prev.ord + 1;
      else if (prev && next) ord = (prev.ord + next.ord) / 2;
      else return;
      api
        .stashReorder(d.id, ord)
        .then(() => load())
        .catch((e) => push(String(e), "err"));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.userSelect = "";
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered]);

  useEffect(() => () => {
    if (clickTimer.current) window.clearTimeout(clickTimer.current);
  }, []);

  const allSelected = filtered.length > 0 && filtered.every((x) => selected.has(x.id));

  const renderCard = (it: StashItem) => {
    const files: string[] = it.files_json ? JSON.parse(it.files_json) : [];
    const isSel = selected.has(it.id);
    const rawText = it.text ?? "";
    const maskedText = maskOn ? maskSensitive(rawText) : rawText;
    // 资料夹只对文本打码；图片一律原样显示（2026-12 起不再按类型遮盖）
    const imgHidden = false;
    const removing = removingIds.has(it.id);
    return (
      <motion.div
        key={it.id}
        layout
        animate={{ opacity: removing ? 0 : 1, y: removing ? -8 : 0, scale: removing ? 0.95 : 1 }}
        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      >
      <div
        data-stash-id={it.id}
        className={[
          "stash-card",
          it.kind === "image" ? "is-image" : "",
          it.kind === "file" ? "is-file" : "",
          draggingId === it.id ? "dragging" : "",
          dropHint?.id === it.id ? (dropHint.after ? "drop-after" : "drop-before") : "",
          selectMode ? "selectable" : "",
          isSel ? "selected" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        onClick={() => onCardClick(it)}
        onDoubleClick={() => onCardDoubleClick(it)}
        onContextMenu={(e) => {
          e.preventDefault();
          setCtxMenu({ id: it.id, x: e.clientX, y: e.clientY });
        }}
        onPointerDown={(e) => onCardPointerDown(e, it)}
        title={rawText || files.join("\n") || ""}
      >
        {it.kind === "image" && it.image_path ? (
          <div className={`stash-thumb-wrap ${imgHidden ? "masked" : ""}`}>
            <img className="stash-thumb" src={toLocalUrl(it.image_path)} alt="" draggable={false} />
            {imgHidden && <span className="stash-thumb-mask">双击查看</span>}
          </div>
        ) : it.kind === "file" ? (
          <div className="stash-file">
            <Upload size={13} />
            <span>{files.length === 1 ? fileNameOf(files[0]) : `${files.length} 个文件`}</span>
          </div>
        ) : (
          <p className="stash-text">{maskedText}</p>
        )}
      </div>
      </motion.div>
    );
  };

  return (
    <div className="stash-view">
      <div className="stash-head">
        <span className="stash-count">
          {filtered.length} 项{selectMode && selected.size > 0 ? ` · 已选 ${selected.size}` : ""}
        </span>
        <div className="stash-tools">
          <button className="stash-tool" onClick={() => void importFiles()} title="导入图片 / 文件" disabled={busy}>
            导入
          </button>
          <button
            className="stash-tool"
            onClick={() => void api.openStashNew()}
            title="新建一条资料（新窗口里手写或粘贴）"
          >
            新建
          </button>
          <button
            className="stash-tool"
            onClick={(e) => openGroupPop("create", e.currentTarget)}
            title="新建分组标签（可一次填多个名字）"
          >
            新建分组
          </button>
          <button
            className="stash-tool"
            onClick={(e) => openGroupPop("delete", e.currentTarget)}
            title="删除分组（可多选，组内资料回到未分组）"
          >
            删除分组
          </button>
          <button
            className={`stash-tool ${selectMode ? "primary" : ""}`}
            onClick={() => {
              setSelectMode((v) => !v);
              setSelected(new Set());
            }}
            title="批量管理"
          >
            选择
          </button>
        </div>
      </div>

      {selectMode && (
        <div className="stash-batchbar">
          <span>已选 {selected.size}</span>
          <button
            className="stash-tool"
            onClick={() =>
              setSelected(allSelected ? new Set() : new Set(filtered.map((x) => x.id)))
            }
          >
            {allSelected ? "取消全选" : "全选"}
          </button>
          <button
            className="stash-tool"
            onClick={() => setMoveOpen((v) => !v)}
            disabled={!selected.size}
          >
            <Folder size={12} />
            移到分组
          </button>
          <button className="stash-tool danger" onClick={() => void batchDelete()} disabled={!selected.size}>
            <Trash2 size={12} />
            删除
          </button>
          <button
            className="stash-tool"
            onClick={() => {
              setSelectMode(false);
              setSelected(new Set());
              setMoveOpen(false);
            }}
          >
            退出
          </button>
        </div>
      )}

      {selectMode && moveOpen && (
        <div className="stash-movebar stash-movegroups">
          <span>移到：</span>
          {groups.map((g) => (
            <span key={g.id} className="stash-gtag">
              <button className="stash-gtag-name" onClick={() => void assignToGroup([...selected], g.id)}>
                <Folder size={11} />
                {g.name}
              </button>
              <button
                className="stash-op"
                onClick={() => setDlg({ mode: "rename", id: g.id, value: g.name })}
                title="重命名分组"
              >
                <Pencil size={11} />
              </button>
              <button
                className="stash-op"
                onClick={() => void deleteGroup(g.id, g.name)}
                title="删除分组（组内资料回到未分组）"
              >
                <Trash2 size={11} />
              </button>
            </span>
          ))}
          {groups.length === 0 && <span className="stash-gpanel-hint">还没有分组</span>}
          <button className="stash-tool" onClick={() => void assignToGroup([...selected], 0)}>
            未分组
          </button>
        </div>
      )}

      {ctxMenu && (
        <>
          <div
            className="stash-pop-catch"
            onClick={() => setCtxMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setCtxMenu(null);
            }}
          />
          <div
            className="stash-pop stash-ctx"
            style={{
              left: Math.max(8, Math.min(ctxMenu.x, (window.innerWidth || 400) - 168)),
              top: ctxMenu.y,
            }}
          >
            {(() => {
              const it = items.find((x) => x.id === ctxMenu.id);
              if (!it) return null;
              return (
                <>
                  <button
                    className="stash-ctx-item"
                    onClick={() => {
                      setCtxMenu(null);
                      void doTranslate(it);
                    }}
                  >
                    <Languages size={14} />
                    翻译
                  </button>
                  <button
                    className="stash-ctx-item"
                    onClick={() => {
                      setCtxMenu(null);
                      void api
                        .stashCopyMany([it.id])
                        .then(() => push("已复制到剪贴板"))
                        .catch((e) => push(String(e), "err"));
                    }}
                  >
                    <Copy size={14} />
                    复制
                  </button>
                  <button
                    className="stash-ctx-item"
                    onClick={() => {
                      setCtxMenu(null);
                      void api
                        .openStashEditor(it.id)
                        .catch((e) => push(String(e), "err"));
                    }}
                  >
                    <Pencil size={14} />
                    编辑
                  </button>
                  <button
                    className="stash-ctx-item danger"
                    onClick={() => {
                      setCtxMenu(null);
                      void remove(it.id);
                    }}
                  >
                    <Trash2 size={14} />
                    删除
                  </button>
                </>
              );
            })()}
          </div>
        </>
      )}

      {gpop && (
        <>
          <div className="stash-pop-catch" onClick={() => setGpop(null)} />
          <div
            className="stash-pop"
            style={{
              left: Math.max(8, Math.min(gpop.x, (window.innerWidth || 400) - POP_W - 8)),
              top: gpop.y,
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") setGpop(null);
            }}
          >
            {gpop.kind === "create" ? (
              <>
                <div className="stash-pop-title">新建分组</div>
                <textarea
                  className="stash-pop-input"
                  autoFocus
                  rows={3}
                  value={gname}
                  onChange={(e) => setGname(e.target.value)}
                  placeholder="一行一个分组名，回车换行"
                />
                <div className="stash-pop-hint">回车换行，填完点「创建」一次建好</div>
                <div className="stash-pop-actions">
                  <button className="stash-tool" onClick={() => setGpop(null)}>
                    取消
                  </button>
                  <button className="stash-tool primary" onClick={() => void createGroups()}>
                    创建
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="stash-pop-title">
                  <span>删除分组</span>
                  {groups.length > 0 && (
                    <button
                      className="stash-pop-all"
                      onClick={() =>
                        setGdel(gdel.length === groups.length ? [] : groups.map((g) => g.id))
                      }
                    >
                      {gdel.length === groups.length ? "取消全选" : "全选"}
                    </button>
                  )}
                </div>
                <div className="stash-pop-list">
                  {groups.length === 0 && <div className="stash-pop-empty">还没有分组</div>}
                  {groups.map((g) => (
                    <label key={g.id} className="stash-pop-row">
                      <input
                        type="checkbox"
                        checked={gdel.includes(g.id)}
                        onChange={(e) =>
                          setGdel((prev) =>
                            e.target.checked ? [...prev, g.id] : prev.filter((x) => x !== g.id),
                          )
                        }
                      />
                      <span>{g.name}</span>
                    </label>
                  ))}
                </div>
                <div className="stash-pop-hint">组内资料会回到「未分组」，不会被删除</div>
                <div className="stash-pop-actions">
                  <button className="stash-tool" onClick={() => setGpop(null)}>
                    取消
                  </button>
                  <button
                    className="stash-tool danger"
                    disabled={!gdel.length}
                    onClick={() => void removeGroups()}
                  >
                    {gdel.length ? `删除 ${gdel.length} 个` : "删除"}
                  </button>
                </div>
              </>
            )}
          </div>
        </>
      )}

      {dlg && (
        <div className="stash-dlg-mask" onClick={() => setDlg(null)}>
          <div className="stash-dlg" onClick={(e) => e.stopPropagation()}>
            <div className="stash-dlg-title">重命名分组</div>
            <input
              className="stash-dlg-input"
              autoFocus
              value={dlg.value}
              onChange={(e) => setDlg({ ...dlg, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submitDialog();
                if (e.key === "Escape") setDlg(null);
              }}
              placeholder="分组名"
            />
            <div className="stash-dlg-actions">
              <button className="stash-tool" onClick={() => setDlg(null)}>
                取消
              </button>
              <button className="stash-tool primary" onClick={() => void submitDialog()}>
                保存
              </button>
            </div>
          </div>
        </div>
      )}
      <div className="stash-body" ref={(el) => { localBodyRef.current = el; if (scrollRef) scrollRef.current = el; }}>
        {filtered.length === 0 ? (
          <div className="stash-empty">
            <Folder size={26} />
            <p>
              {groupFilter != null
                ? groupFilter === 0
                  ? "这里还没有未归组的资料"
                  : "这个分组还是空的"
                : hasFilter
                  ? "没有匹配的资料"
                  : "资料夹还是空的"}
            </p>
            <span>
              {groupFilter != null
                ? "把卡片拖到筛选栏的分组标签上就能归类；点「全部」回到全量。"
                : hasFilter
                  ? "换个筛选条件，或点一下已选中的标签清空筛选。"
                  : "点面板上的「新建」手写或一次贴多条，或「导入」图片与文件；也可在剪贴板条目上点文件夹图标收进来。"}
            </span>
          </div>
        ) : (
          <div className="stash-cards">{filtered.map((it) => renderCard(it))}</div>
        )}
      </div>
    </div>
  );
}
