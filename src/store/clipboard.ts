import { create } from "zustand";
import type { AnyEntryKind, Settings } from "../types";
import { api } from "../lib/api";

const PAGE_SIZE = 20;

interface ClipboardState {
  entries: Record<number, import("../types").ClipboardEntry>;
  order: number[];
  total: number;
  page: number;
  elapsedMs: number;
  kinds: [string, number][];
  loading: boolean;
  loadingMore: boolean;
  /** 审计 A4：最近一次列表/搜索请求的失败原因；成功后自动清空，供 UI 显示错误态 + 重试 */
  error: string | null;
  kind: AnyEntryKind | "sensitive" | "";
  favoriteOnly: boolean;
  q: string;
  selectedId: number | null;
  /** 审计 A5：keyset 分页游标（上一页最后一条 favorite/ts/id）；null=从头开始 */
  cursor: { favorite: number; ts: number; id: number } | null;
  /** 日期筛选：本地日界毫秒时间戳（闭区间）；两者都为 null 表示不限日期 */
  dateFrom: number | null;
  dateTo: number | null;
  settings: Settings;
  /** 拉取列表；返回是否成功（失败时保留旧数据并写 `error`） */
  fetch: (opts?: { reset?: boolean }) => Promise<boolean>;
  /** 审计 A5：剪贴板新条目事件用增量刷新（合并首页 + 保留已加载页与滚动位置），不整表 reset */
  refreshInPlace: () => Promise<boolean>;
  loadMore: () => Promise<void>;
  setKind: (k: AnyEntryKind | "sensitive" | "") => void;
  setFavoriteOnly: (b: boolean) => void;
  setQ: (q: string) => void;
  /** 应用日期区间（毫秒，已含本地日界；失败回滚筛选状态） */
  setDateRange: (from: number | null, to: number | null) => void;
  /** 清除日期筛选并刷新列表 */
  clearDateRange: () => void;
  select: (id: number | null) => void;
  removeFromList: (id: number) => void;
  bump: (id: number) => void;
  /** 仅刷新筛选 chip 的计数（删除/收藏后使用），不改动列表与分页 */
  refreshKinds: () => Promise<void>;
  clearState: () => void;
}

let fetchSeq = 0;
let stateRaceRetries = 0;

/** 从当前已加载列表推导 keyset 游标（兼容旧状态/事件合并后的状态） */
function cursorFromState(s: ClipboardState): { favorite: number; ts: number; id: number } | null {
  const lastId = s.order[s.order.length - 1];
  const last = lastId != null ? s.entries[lastId] : null;
  return last ? { favorite: last.favorite ? 1 : 0, ts: last.ts, id: last.id } : null;
}

export const useClipboardStore = create<ClipboardState>((set, get) => ({
  entries: {},
  order: [],
  total: 0,
  page: 0,
  elapsedMs: 0,
  kinds: [],
  loading: false,
  loadingMore: false,
  error: null,
  kind: "",
  favoriteOnly: false,
  q: "",
  selectedId: null,
  cursor: null,
  dateFrom: null,
  dateTo: null,
  settings: {
    mask_sensitive: true,
    autohide: true,
    winv_takeover: true,
    ocr_lang: "auto",
    autostart: false,
    default_watermark_id: "",
    default_watermark_mode: "tile",
  },

  fetch: async (opts) => {
    const reset = opts?.reset ?? true;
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
        q: s.q,
        cursor_favorite: cursor?.favorite,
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
          error: null,
          cursor: last ? { favorite: last.favorite ? 1 : 0, ts: last.ts, id: last.id } : null,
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
          elapsedMs: res.elapsed_ms,
          error: null,
          cursor: last ? { favorite: last.favorite ? 1 : 0, ts: last.ts, id: last.id } : null,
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
  setFavoriteOnly: (b) => {
    const prev = get().favoriteOnly;
    const prevSel = get().selectedId;
    set({ favoriteOnly: b, selectedId: null });
    void get()
      .fetch({ reset: true })
      .then((ok) => {
        if (!ok && get().favoriteOnly === b) set({ favoriteOnly: prev, selectedId: prevSel });
      });
  },
  setQ: (q) => set({ q }),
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
  bump: (id) => {
    const s = get();
    if (!s.entries[id]) return;
    // A7：收藏筛选下不本地重排（排序由后端 favorite DESC, ts DESC 决定，等事件刷新）；
    // 非筛选态只把条目挪到列表头。
    if (s.favoriteOnly) return;
    set((st) => ({ order: [id, ...st.order.filter((x) => x !== id)] }));
  },
  refreshKinds: async () => {
    // A3：删除/收藏后刷新 chip 计数。kinds 与筛选条件无关，用 page_size=1 的最小
    // 请求换取后端返回的 kind_counts，避免整表 reset 造成滚动位置丢失。
    try {
      const res = await api.getEntries({ page: 1, page_size: 1 });
      set((st) => ({ kinds: res.kinds ?? st.kinds }));
    } catch {
      // 计数刷新失败不影响主流程，等下一次事件刷新自愈
    }
  },
  clearState: () => {
    // A1：完整复位到初始值（含 kinds/loadingMore/selectedId/q/kind/favoriteOnly），
    // 否则清空全部后筛选 chip、搜索词、分页标志会残留，且 loadingMore 可能永久卡住。
    ++fetchSeq;
    set({
      entries: {},
      order: [],
      total: 0,
      page: 0,
      elapsedMs: 0,
      kinds: [],
      loading: false,
      loadingMore: false,
      error: null,
      selectedId: null,
      cursor: null,
      q: "",
      kind: "",
      favoriteOnly: false,
      dateFrom: null,
      dateTo: null,
    });
  },
}));

export async function refreshSettings() {
  const cfg = await api.getSettings();
  useClipboardStore.setState({ settings: cfg });
}
