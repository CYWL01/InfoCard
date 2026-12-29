import { Cloud, Code2, Envelope, FileText, Files, Folder, Image, Inbox, Link, Phone, ShieldAlert, Star, ArrowUp, Eye, EyeOff } from "../lib/phosphor-icons";
import { useRef, useState } from "react";
import type { EntryKind } from "../types";
import { kindLabelZh } from "../lib/format";
import { api } from "../lib/api";
import { useToastStore } from "../store/toast";
import { useI18nStore } from "../store/i18n";
import { useClipboardStore } from "../store/clipboard";
import DateFilter from "./DateFilter";

type FilterKind = EntryKind | "sensitive" | "" | "netdisk";

/** 分组浮层宽度，用于贴边时收进窗口内 */
const POP_W = 236;

/**
 * 筛选栏分两层：
 *  - 第一行：源组（资料夹 / 剪切板，互斥，切源即清空所有筛选）+ 打码开关；
 *    剪切板源在行尾追加日期筛选，资料夹源不显示日期。
 *  - 第二行：源内筛选（剪切板：置顶 / 收藏标记 + 类型 chip；资料夹：分组标签，再点取消）
 */
export default function FilterChips() {
  const t = useI18nStore((s) => s.t);
  const kind = useClipboardStore((s) => s.kind);
  const setKind = useClipboardStore((s) => s.setKind);
  const stashMode = useClipboardStore((s) => s.stashMode);
  const favoriteOnly = useClipboardStore((s) => s.favoriteOnly);
  const setFavoriteOnly = useClipboardStore((s) => s.setFavoriteOnly);
  const pinnedOnly = useClipboardStore((s) => s.pinnedOnly);
  const setPinnedOnly = useClipboardStore((s) => s.setPinnedOnly);
  const pinnedCount = useClipboardStore((s) => s.pinnedCount);
  const favoriteCount = useClipboardStore((s) => s.favoriteCount);
  const switchSource = useClipboardStore((s) => s.switchSource);
  const kinds = useClipboardStore((s) => s.kinds);
  const stashCounts = useClipboardStore((s) => s.stashCounts);
  const stashKind = useClipboardStore((s) => s.stashKind);
  const setStashKind = useClipboardStore((s) => s.setStashKind);
  const stashGroups = useClipboardStore((s) => s.stashGroups);
  const stashGroup = useClipboardStore((s) => s.stashGroup);
  const setStashGroup = useClipboardStore((s) => s.setStashGroup);
  const setStashGroups = useClipboardStore((s) => s.setStashGroups);
  const stashMask = useClipboardStore((s) => s.settings.stash_mask_sensitive);
  const clipMask = useClipboardStore((s) => s.settings.mask_sensitive);
  const push = useToastStore((s) => s.push);

  // 重命名分组：贴着分组标签弹出的小浮层（新建/删除分组已搬到资料夹面板工具栏）
  const [dlg, setDlg] = useState<{ mode: "rename"; id?: number; value: string } | null>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number; h: number } | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const openDlg = (
    el: HTMLElement,
    next: { mode: "rename"; id?: number; value: string },
  ) => {
    const r = el.getBoundingClientRect();
    setAnchor({ x: r.left, y: r.bottom + 6, h: r.height });
    setDlg(next);
  };

  const reloadGroups = async () => {
    try {
      setStashGroups(await api.stashGroups());
    } catch (e) {
      push(String(e), "err");
    }
  };

  const submitDlg = async () => {
    if (!dlg) return;
    const n = dlg.value.trim();
    if (!n) {
      setDlg(null);
      return;
    }
    try {
      if (dlg.id != null) await api.stashGroupRename(dlg.id, n);
      await reloadGroups();
      setDlg(null);
    } catch (e) {
      push(String(e), "err");
    }
  };

  const source: "stash" | "clip" = stashMode ? "stash" : "clip";

  // 两颗标记 chip 只在「真有置顶/收藏条目」时出现；正激活的那颗即使计数暂时归零也保留，
  // 否则取消掉最后一条置顶后，筛选还开着却没有入口可关。
  const showPin = pinnedCount > 0 || pinnedOnly;
  const showFav = favoriteCount > 0 || favoriteOnly;

  // 打码开关跟着当前源走：资料夹切 stash_mask_sensitive，剪切板切 mask_sensitive
  const maskOn = stashMode ? stashMask : clipMask;
  const applyMask = (v: boolean, toStash: boolean) => {
    useClipboardStore.setState((st) => ({
      settings: toStash
        ? { ...st.settings, stash_mask_sensitive: v }
        : { ...st.settings, mask_sensitive: v },
    }));
    void api
      .setSettings(toStash ? { stash_mask_sensitive: v } : { mask_sensitive: v })
      .catch((e) => {
        useClipboardStore.setState((st) => ({
          settings: toStash
            ? { ...st.settings, stash_mask_sensitive: !v }
            : { ...st.settings, mask_sensitive: !v },
        }));
        push(String(e), "err");
      });
  };
  const toggleMask = () => applyMask(!maskOn, stashMode);

  const iconFor = (k: FilterKind) => {
    switch (k) {
      case "":
        return <Inbox size={12} />;
      case "text":
      case "rich":
      case "rtf":
        return <FileText size={12} />;
      case "image":
        return <Image size={12} />;
      case "file":
        return <Files size={12} />;
      case "url":
        return <Link size={12} />;
      case "netdisk":
        return <Cloud size={12} />;
      case "code":
        return <Code2 size={12} />;
      case "sensitive":
        return <ShieldAlert size={12} />;
      case "email":
        return <Envelope size={12} />;
      case "phone":
        return <Phone size={12} />;
      default:
        return null;
    }
  };

  const label = (k: string) => {
    if (!k) return t("filterAll");
    return kindLabelZh(k);
  };

  // 剪贴板：text + rich + rtf 合并为「文本」，token 隐藏
  const clipFilters: [FilterKind, number][] = (() => {
    if (stashMode) return [];
    const merged = new Map<FilterKind, number>();
    for (const [k, n] of kinds) {
      const key: FilterKind = k === "rich" || k === "rtf" ? "text" : (k as FilterKind);
      merged.set(key, (merged.get(key) ?? 0) + n);
    }
    return [...merged.entries()].filter(([k]) => k !== "token");
  })();

  // 资料夹：文本类合并，图片/文件/链接/代码各自一项
  const stashFilters: [FilterKind, number][] = (() => {
    if (!stashMode) return [];
    const merged = new Map<FilterKind, number>();
    for (const [k, n] of stashCounts) {
      const key: FilterKind =
        k === "rich" || k === "rtf" ? "text" : k.startsWith("code") ? "code" : (k as FilterKind);
      merged.set(key, (merged.get(key) ?? 0) + n);
    }
    return [...merged.entries()].filter(([k]) => k !== "token" && k !== "sensitive");
  })();

  const filters = stashMode ? stashFilters : clipFilters;
  const sensitive = filters.find(([k]) => k === "sensitive");
  const others = filters.filter(([k]) => k !== "sensitive");
  const ordered = [...(sensitive ? [sensitive] : []), ...others];

  const activeKind = stashMode ? stashKind : kind;
  const onKind = (k: FilterKind) => {
    if (stashMode) {
      setStashKind(stashKind === k ? "" : (k as string));
      return;
    }
    // 再点一次已激活的类型 chip = 取消该筛选，回到该源全量
    setKind(kind === k ? "" : (k as never));
  };

  return (
    <div className="filter-row">
      <div className="filter-chips">
        <div className="chip-group source-group" role="tablist" aria-label="内容源">
          <button
            className={`chip source-chip ${source === "stash" ? "active" : ""}`}
            onClick={() => switchSource("stash")}
            title="资料夹（独立于剪贴板历史）"
            role="tab"
            aria-selected={source === "stash"}
          >
            <Folder size={12} />
            资料夹
          </button>
          <button
            className={`chip source-chip ${source === "clip" ? "active" : ""}`}
            onClick={() => switchSource("clip")}
            title="剪切板历史"
            role="tab"
            aria-selected={source === "clip"}
          >
            <Inbox size={12} />
            剪切板
          </button>
        </div>

        <span className="chip-sep" aria-hidden="true" />

        {/* 打码开关：跟着当前源走——资料夹管资料区，剪切板管敏感信息 */}
        <button
          className={`chip chip-mask chip-act ${maskOn ? "active" : ""}`}
          onClick={toggleMask}
          title={
            stashMode
              ? maskOn
                ? "资料区已打码（点击显示原文）"
                : "资料区未打码（点击开启打码）"
              : maskOn
                ? "敏感信息已打码（点击显示原文）"
                : "敏感信息未打码（点击开启打码）"
          }
          aria-pressed={maskOn}
          aria-label={stashMode ? "资料区打码" : "敏感信息打码"}
        >
          {maskOn ? <Eye size={13} /> : <EyeOff size={13} />}
        </button>

        {/* 日期筛选只在剪切板源显示，放在第一行右侧 */}
        {!stashMode && <DateFilter />}

        {/* 置顶 / 收藏：紧挨日期按钮右侧，纯图标（无文字），默认隐身、鼠标进筛选栏才浮现。
            只在库里真有该类条目时才出现，且两颗二选一（点一个即取代另一个）。 */}
        {!stashMode && (showPin || showFav) && (
          <span className="chip-group marker-group">
            {showPin && (
              <button
                className={`chip chip-act chip-marker chip-pin ${pinnedOnly ? "active" : ""}`}
                onClick={() => setPinnedOnly(!pinnedOnly)}
                title={pinnedOnly ? "取消置顶筛选" : "只看置顶的条目"}
                aria-label={t("pinnedOnly")}
                aria-pressed={pinnedOnly}
              >
                <ArrowUp size={13} />
              </button>
            )}
            {showFav && (
              <button
                className={`chip chip-act chip-marker chip-fav ${favoriteOnly ? "active" : ""}`}
                onClick={() => setFavoriteOnly(!favoriteOnly)}
                title={favoriteOnly ? "取消收藏筛选" : "只看收藏的条目"}
                aria-label={t("favoriteOnly")}
                aria-pressed={favoriteOnly}
              >
                <Star size={13} />
              </button>
            )}
          </span>
        )}

        {(!stashMode || stashGroups.length > 0) && (
        <div className="chip-group filter-group">
          {/* 置顶 / 收藏两颗标记已移到第一行日期按钮右侧，这一行从这里开始就是类型筛选，
              因此不再有前导竖线。 */}
          {/* 第二行：类型筛选 / 资料夹分组标签 */}
          {stashMode && stashGroups.length > 0 && (
            <button
              className={`chip ${stashGroup === null ? "active" : ""}`}
              onClick={() => setStashGroup(null)}
              title="显示全部资料"
            >
              <Inbox size={12} />
              全部
            </button>
          )}
          {stashMode &&
            stashGroups.map((g) => (
              <button
                key={g.id}
                className={`chip ${stashGroup === g.id ? "active" : ""}`}
                data-group-id={g.id}
                onClick={() => setStashGroup(stashGroup === g.id ? null : g.id)}
                onDoubleClick={(e) =>
                  openDlg(e.currentTarget, { mode: "rename", id: g.id, value: g.name })
                }
                title={`只看分组「${g.name}」；把卡片拖到这个标签上可直接归类；双击改名`}
              >
                <Folder size={12} />
                {g.name}
              </button>
            ))}
          {stashMode && stashGroups.length > 0 && (
            <button
              className={`chip ${stashGroup === 0 ? "active" : ""}`}
              data-group-id={0}
              onClick={() => setStashGroup(stashGroup === 0 ? null : 0)}
              title="只看还没归组的资料"
            >
              <Inbox size={12} />
              未分组
            </button>
          )}
          {!stashMode &&
            ordered.map(([k, n]) => (
              <button
                key={k}
                className={`chip ${activeKind === k ? "active" : ""}`}
                onClick={() => onKind(k)}
              >
                {iconFor(k)}
                {label(k)}
                {n > 0 && <span className="chip-count">{n}</span>}
              </button>
            ))}
        </div>
      )}
      </div>

      {dlg && anchor && (
        <>
          {/* 点浮层外面就收起来（不压黑屏，只是抓点击） */}
          <div className="stash-pop-catch" onClick={() => setDlg(null)} />
          <div
            className="stash-pop"
            style={{
              left: Math.max(
                8,
                Math.min(anchor.x, (window.innerWidth || 400) - POP_W - 8),
              ),
              top: anchor.y,
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") setDlg(null);
            }}
          >
            <div className="stash-pop-title">重命名分组</div>
            <textarea
              ref={inputRef}
              className="stash-pop-input"
              autoFocus
              rows={1}
              value={dlg.value}
              onChange={(e) => setDlg({ ...dlg, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void submitDlg();
                }
              }}
              placeholder="分组名"
            />
            <div className="stash-pop-actions">
              <button className="stash-tool" onClick={() => setDlg(null)}>
                取消
              </button>
              <button className="stash-tool primary" onClick={() => void submitDlg()}>
                保存
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
