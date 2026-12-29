import { create } from "zustand";
import type { AnyEntryKind, Settings } from "../types";
import { api, type StashGroup } from "../lib/api";

const PAGE_SIZE = 20;

interface ClipboardState {
  entries: Record<number, import("../types").ClipboardEntry>;
  order: number[];
  total: number;
  page: number;
  elapsedMs: number;
  kinds: [string, number][];
  /** 全库「置顶 / 收藏」条目数：为 0 时筛选栏不摆对应的 chip */
  pinnedCount: number;
  favoriteCount: number;
  loading: boolean;
  loadingMore: boolean;
  /** 审计 A4：最近一次列表/搜索请求的失败原因；成功后自动清空，供 UI 显示错误态 + 重试 */
  error: string | null;
  kind: AnyEntryKind | "sensitive" | "";
  favoriteOnly: boolean;
  /** 只看置顶：与 favoriteOnly 二选一（开一个自动关掉另一个） */
  pinnedOnly: boolean;
  q: string;
  selectedId: number | null;
  /** 审计 A5：keyset 分页游标（上一页最后一条 pinned/favorite/ts/id）；null=从头开始 */
  cursor: { pinned: number; ts: number; id: number } | null;
  /** 日期筛选：本地日界毫秒时间戳（闭区间）；两者都为 null 表示不限日期 */
  dateFrom: number | null;
  dateTo: number | null;
  /** 资料夹模式：筛选栏第一颗常驻标签，内容独立于剪贴板历史 */
  stashMode: boolean;
  setStashMode: (b: boolean) => void;
  /** 三个源：资料夹 / 剪切板 / 收藏。切换源 = 清空所有筛选 */
  switchSource: (src: "stash" | "clip" | "fav") => void;
  /** 资料夹源内的筛选（与剪贴板筛选彼此独立，切换源时一起清空） */
  stashKind: string;
  stashStarOnly: boolean;
  setStashKind: (k: string) => void;
  setStashStarOnly: (b: boolean) => void;
  /** 资料夹各类型计数（由 StashView 加载后回填，供 chip 显示） */
  stashCounts: [string, number][];
  setStashCounts: (c: [string, number][]) => void;
  /** 用户自建的分组（由 StashView 加载后回填，供筛选 chip 渲染） */
  stashGroups: StashGroup[];
  setStashGroups: (g: StashGroup[]) => void;
  /** 当前选中的分组筛选：null = 全部，0 = 未分组，其他 = 组 id */
  stashGroup: number | null;
  setStashGroup: (g: number | null) => void;
  settings: Settings;
  /** 拉取列表；返回是否成功（失败时保留旧数据并写 `error`） */
  fetch: (opts?: { reset?: boolean }) => Promise<boolean>;
  /** 审计 A5：剪贴板新条目事件用增量刷新（合并首页 + 保留已加载页与滚动位置），不整表 reset */
  refreshInPlace: () => Promise<boolean>;
  loadMore: () => Promise<void>;
  setKind: (k: AnyEntryKind | "sensitive" | "") => void;
  setFavoriteOnly: (b: boolean) => void;
  setPinnedOnly: (b: boolean) => void;
  setQ: (q: string) => void;
  /** 应用日期区间（毫秒，已含本地日界；失败回滚筛选状态） */
  setDateRange: (from: number | null, to: number | null) => void;
  /** 清除日期筛选并刷新列表 */
  clearDateRange: () => void;
  select: (id: number | null) => void;
  removeFromList: (id: number) => void;
  /** 置顶/取消置顶：乐观更新（置顶条目立即挪到列表头），失败回滚并抛出 */
  togglePinned: (id: number) => Promise<void>;
  /** 收藏/取消收藏：乐观更新（只改标记，排序由后端 favorite 次键决定），失败回滚并抛出 */
  toggleFavorite: (id: number) => Promise<void>;
  /** 仅刷新筛选 chip 的计数（删除/收藏后使用），不改动列表与分页 */
  refreshKinds: () => Promise<void>;
  clearState: () => void;
}

let fetchSeq = 0;
let stateRaceRetries = 0;

/** 从当前已加载列表推导 keyset 游标（兼容旧状态/事件合并后的状态） */
function cursorFromState(s: ClipboardState): { pinned: number; ts: number; id: number } | null {
  const lastId = s.order[s.order.length - 1];
  const last = lastId != null ? s.entries[lastId] : null;
  return last
    ? { pinned: last.pinned ? 1 : 0, ts: last.ts, id: last.id }
    : null;
}

export const useClipboardStore = create<ClipboardState>((set, get) => ({
  entries: {},
  order: [],
  total: 0,
  page: 0,
  elapsedMs: 0,
  kinds: [],
  pinnedCount: 0,
  favoriteCount: 0,
  loading: false,
  loadingMore: false,
  error: null,
  kind: "",
  favoriteOnly: false,
  pinnedOnly: false,
  q: "",
  selectedId: null,
  cursor: null,
  dateFrom: null,
  dateTo: null,
  stashMode: false,
  stashKind: "",
  stashStarOnly: false,
  stashCounts: [],
  stashGroups: [],
  stashGroup: null,
  settings: {
    mask_sensitive: true,
    stash_mask_sensitive: true,
    autohide: true,
    winv_takeover: true,
    autostart: false,
    default_watermark_id: "",
    default_watermark_mode: "tile",
    stash_shortcut: "Win+W",
    stash_shortcut_enabled: true,
    card_shortcut: "Alt+W",
    card_shortcut_enabled: true,
    card_wide_shortcut: "Alt+E",
    card_wide_shortcut_enabled: true,
  },

  fetch: async (opts) => {
    const reset = opts?.reset ?? true;
    // 资料夹源下不查剪贴板（列表由 StashView 自取）
    if (get().stashMode) return false;
    const s = get();
    const nextPage = reset ? 1 : s.page + 1;
    const cursor = reset ? null : s.cursor ?? cursorFromState(s);
    const mySeq = ++fetchSeq;
    set({ loading: reset, loadingMore: !reset, error: null });
    try {
      const res = await api.getEntries({
        page: nextPage,
        page_size: PAGE_SIZE,
        kind: s.kind,
        favorite_only: s.favoriteOnly,
        pinned_only: s.pinnedOnly,
        q: s.q,
        cursor_pinned: cursor?.pinned,
        cursor_ts: cursor?.ts,
        cursor_id: cursor?.id,
        date_from: s.dateFrom ?? undefined,
        date_to: s.dateTo ?? undefined,
      });
      if (mySeq !== fetchSeq) return false;
      set((st) => {
        const entries = { ...st.entries };
        const order = reset ? [] : [...st.order];
        const seen = new Set(order);
        for (const e of res.entries) {
          entries[e.id] = e;
          if (!seen.has(e.id)) {
            order.push(e.id);
            seen.add(e.id);
          }
        }
        const lastId = order[order.length - 1];
        const last = lastId != null ? entries[lastId] : null;
        return {
          entries,
          order,
          total: res.total,
          page: nextPage,
          elapsedMs: res.elapsed_ms,
          kinds: res.kinds ?? [],
          pinnedCount: res.pinned_count ?? 0,
          favoriteCount: res.favorite_count ?? 0,
          error: null,
          cursor: last ? { pinned: last.pinned ? 1 : 0, ts: last.ts, id: last.id } : null,
        };
      });
      stateRaceRetries = 0;
      return true;
    } catch (e) {
      // 审计 A4：请求失败时不清空旧数据（reset 也不清），只记录错误；由 UI 显示错误态 + 重试。
      const msg = String(e);
      if (mySeq === fetchSeq) set({ error: msg });
      // 启动早期主窗可能先于 Tauri setup 的 AppState manage：自动重试，避免“加载失败”停在首屏
      if (msg.includes("state not managed") && stateRaceRetries < 4) {
        stateRaceRetries += 1;
        window.setTimeout(() => {
          void get().fetch({ reset: true });
        }, 500 * stateRaceRetries);
      }
      return false;
    } finally {
      if (mySeq === fetchSeq) set({ loading: false, loadingMore: false });
    }
  },

  refreshInPlace: async () => {
    // 审计 A5：OFFSET 分页 + 每条剪贴板事件 reset:true 会把用户已加载的页/滚动位置全部丢掉。
    // 新条目事件用“拉首页并合并”代替整表 reset：首页数据覆盖 entries、新 id 插到头部，
    // 已有 order 顺序和 page 计数保留，滚动位置不跳回顶部。
    const s = get();
    // 已有 reset 在途（首屏/切换筛选）时交给它，避免把旧筛选数据和新筛选首页混在一起。
    if (s.loading) return false;
    const mySeq = ++fetchSeq;
    // 本次刷新会重新拉首页，在途的 loadMore 结果作废；同时清掉它的 loading 标志，
    // 否则被 fetchSeq 失效的请求 finally 不执行，loadingMore 会永久卡 true。
    set({ loadingMore: false });
    try {
      const res = await api.getEntries({
        page: 1,
        page_size: PAGE_SIZE,
        kind: s.kind,
        favorite_only: s.favoriteOnly,
        pinned_only: s.pinnedOnly,
        q: s.q,
        date_from: s.dateFrom ?? undefined,
        date_to: s.dateTo ?? undefined,
      });
      if (mySeq !== fetchSeq) return false;
      set((st) => {
        const entries = { ...st.entries };
        for (const e of res.entries) entries[e.id] = e;
        const head = res.entries.map((e) => e.id);
        const headSet = new Set(head);
        const rest = st.order.filter((id) => !headSet.has(id));
        const nextOrder = [...head, ...rest];
        const lastId = nextOrder[nextOrder.length - 1];
        const last = lastId != null ? entries[lastId] : null;
        return {
          entries,
          order: nextOrder,
          total: res.total,
          kinds: res.kinds ?? st.kinds,
          pinnedCount: res.pinned_count ?? st.pinnedCount,
          favoriteCount: res.favorite_count ?? st.favoriteCount,
          elapsedMs: res.elapsed_ms,
          error: null,
          cursor: last ? { pinned: last.pinned ? 1 : 0, ts: last.ts, id: last.id } : null,
        };
      });
      return true;
    } catch (e) {
      if (mySeq === fetchSeq) set({ error: String(e) });
      return false;
    }
  },

  loadMore: async () => {
    const s = get();
    if (s.loading || s.loadingMore || s.order.length >= s.total) return;
    await s.fetch({ reset: false });
  },

  setKind: (k) => {
    const prev = get().kind;
    const prevSel = get().selectedId;
    set({ kind: k, selectedId: null });
    void get()
      .fetch({ reset: true })
      .then((ok) => {
        // 审计 A4：筛选切换失败时回滚 chip，避免“新 chip 高亮 + 旧筛选数据”的错配。
        // 只有当前仍停在该筛选时才回滚，避免快速连续点击时旧请求覆盖新选择。
        if (!ok && get().kind === k) set({ kind: prev, selectedId: prevSel });
      });
  },
  setPinnedOnly: (b) => {
    // 置顶 / 收藏是二选一的筛选：开一个就自动关掉另一个，不存在「既置顶又收藏」的组合态
    const prevPin = get().pinnedOnly;
    const prevFav = get().favoriteOnly;
    const prevSel = get().selectedId;
    set({ pinnedOnly: b, favoriteOnly: b ? false : prevFav, selectedId: null });
    void get()
      .fetch({ reset: true })
      .then((ok) => {
        if (!ok && get().pinnedOnly === b)
          set({ pinnedOnly: prevPin, favoriteOnly: prevFav, selectedId: prevSel });
      });
  },
  setFavoriteOnly: (b) => {
    const prevFav = get().favoriteOnly;
    const prevPin = get().pinnedOnly;
    const prevSel = get().selectedId;
    set({ favoriteOnly: b, pinnedOnly: b ? false : prevPin, selectedId: null });
    void get()
      .fetch({ reset: true })
      .then((ok) => {
        if (!ok && get().favoriteOnly === b)
          set({ favoriteOnly: prevFav, pinnedOnly: prevPin, selectedId: prevSel });
      });
  },
  setQ: (q) => set({ q }),
  setStashMode: (b) => set({ stashMode: b, selectedId: null }),
  switchSource: (src) => {
    // 两个源互斥：资料夹 / 剪切板。点任一颗（包括当前已选中的那颗）都回到该源的全量状态。
    // 清空所有筛选（类型 / 置顶 / 收藏 / 日期 / 搜索词）与剪贴板分页游标。
    ++fetchSeq;
    set({
      stashMode: src === "stash",
      favoriteOnly: false,
      pinnedOnly: false,
      kind: "",
      stashKind: "",
      stashGroup: null,
      stashStarOnly: false,
      q: "",
      dateFrom: null,
      dateTo: null,
      selectedId: null,
      page: 0,
      order: [],
      entries: {},
      cursor: null,
      total: 0,
      error: null,
    });
    if (src !== "stash") void get().fetch({ reset: true });
  },
  setStashKind: (k) =>
    set((st) => ({ stashKind: st.stashKind === k ? "" : k, selectedId: null })),
  setStashStarOnly: (b) => set({ stashStarOnly: b, selectedId: null }),
  setStashCounts: (c) => set({ stashCounts: c }),
  setStashGroups: (g) => set({ stashGroups: g }),
  setStashGroup: (g) => set({ stashGroup: g, selectedId: null }),
  setDateRange: (from, to) => {
    const prevFrom = get().dateFrom;
    const prevTo = get().dateTo;
    const prevSel = get().selectedId;
    set({ dateFrom: from, dateTo: to, selectedId: null });
    void get()
      .fetch({ reset: true })
      .then((ok) => {
        // 与 setKind 相同的失败回滚策略：只有仍停在本次选择时才回滚
        if (!ok && get().dateFrom === from && get().dateTo === to) {
          set({ dateFrom: prevFrom, dateTo: prevTo, selectedId: prevSel });
        }
      });
  },
  clearDateRange: () => {
    const prevFrom = get().dateFrom;
    const prevTo = get().dateTo;
    set({ dateFrom: null, dateTo: null });
    void get()
      .fetch({ reset: true })
      .then((ok) => {
        if (!ok && get().dateFrom === null && get().dateTo === null) {
          set({ dateFrom: prevFrom, dateTo: prevTo });
        }
      });
  },
  select: (id) => set({ selectedId: id }),
  removeFromList: (id) => {
    set((st) => {
      const entries = { ...st.entries };
      delete entries[id]; // A6：同步删除条目快照，避免 map 无界增长
      return {
        entries,
        order: st.order.filter((x) => x !== id),
        total: Math.max(0, st.total - 1),
        selectedId: st.selectedId === id ? null : st.selectedId,
        // A1：兜底清掉可能卡住的 loading 标志（删除时若有 loadMore 在途）
        loadingMore: false,
      };
    });
    // A2：删到当前页为空但后端仍有数据（total>0）时自动补拉，
    // 否则 list-viewport 被空态替换、滚动监听消失，用户再也看不到剩余条目。
    const st = get();
    if (st.order.length === 0 && st.total > 0 && !st.loading) {
      void get().fetch({ reset: true });
    }
  },
  togglePinned: async (id) => {
    const e = get().entries[id];
    if (!e) return;
    const next = !e.pinned;
    // 乐观更新：标记立即生效；置顶条目同时挪到列表头（与后端 pinned DESC 一致）
    set((st) => {
      const entries = { ...st.entries, [id]: { ...e, pinned: next } };
      const order = next ? [id, ...st.order.filter((x) => x !== id)] : st.order;
      return { entries, order };
    });
    try {
      await api.pinnedEntry(id, next);
      void get().refreshKinds();
    } catch (err) {
      set((st) => ({ entries: { ...st.entries, [id]: { ...e, pinned: !next } } }));
      if (next) void get().fetch({ reset: true });
      throw err;
    }
  },
  toggleFavorite: async (id) => {
    const e = get().entries[id];
    if (!e) return;
    const next = !e.favorite;
    set((st) => ({ entries: { ...st.entries, [id]: { ...e, favorite: next } } }));
    try {
      await api.favoriteEntry(id, next);
      void get().refreshKinds();
      // 收藏源里取消收藏 → 该条目应离开列表；其余情况交给事件刷新重新排序
      if (get().favoriteOnly && !next) void get().fetch({ reset: true });
    } catch (err) {
      set((st) => ({ entries: { ...st.entries, [id]: { ...e, favorite: !next } } }));
      throw err;
    }
  },
  refreshKinds: async () => {
    // A3：删除/收藏后刷新 chip 计数。kinds 与筛选条件无关，用 page_size=1 的最小
    // 请求换取后端返回的 kind_counts，避免整表 reset 造成滚动位置丢失。
    try {
      const res = await api.getEntries({ page: 1, page_size: 1 });
      set((st) => ({
        kinds: res.kinds ?? st.kinds,
        pinnedCount: res.pinned_count ?? st.pinnedCount,
        favoriteCount: res.favorite_count ?? st.favoriteCount,
      }));
    } catch {
      // 计数刷新失败不影响主流程，等下一次事件刷新自愈
    }
  },
  clearState: () => {
    // A1：完整复位到初始值（含 kinds/loadingMore/selectedId/q/kind/favoriteOnly/pinnedOnly），
    // 否则清空全部后筛选 chip、搜索词、分页标志会残留，且 loadingMore 可能永久卡住。
    ++fetchSeq;
    set({
      entries: {},
      order: [],
      total: 0,
      page: 0,
      elapsedMs: 0,
      kinds: [],
      pinnedCount: 0,
      favoriteCount: 0,
      loading: false,
      loadingMore: false,
      error: null,
      selectedId: null,
      cursor: null,
      q: "",
      kind: "",
      favoriteOnly: false,
      pinnedOnly: false,
      dateFrom: null,
      dateTo: null,
      stashKind: "",
      stashStarOnly: false,
      stashGroup: null,
    });
  },
}));

export async function refreshSettings() {
  const cfg = await api.getSettings();
  useClipboardStore.setState({ settings: cfg });
}

/**
 * Alt+1~Alt+0 需要「屏幕上第 N 条」：把可见顺序（含搜索/筛选，仅剪贴板源）
 * 同步给后端。资料夹源不参与，快捷键始终对应剪贴板历史。
 */
let lastPushedOrder = "";
useClipboardStore.subscribe((s) => {
  const key = s.order.join(",");
  if (key === lastPushedOrder) return;
  lastPushedOrder = key;
  void api.setPasteOrder(s.order).catch(() => {});
});

