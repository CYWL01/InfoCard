import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Building2, Layers, Maximize2, Minimize2, Plus, Search } from "../../lib/phosphor-icons";
import TitleBar from "../../components/TitleBar";
import EmptyState from "../../components/EmptyState";
import ScrollJumpButtons from "../../components/ScrollJumpButtons";
import Toasts from "../../components/Toasts";
import CardEditor from "./CardEditor";
import CardView from "./CardView";
import { api } from "../../lib/api";
import { useWindowState } from "../../store/window";
import { useClipboardStore } from "../../store/clipboard";
import {
  type SizeState,
  type WinSize,
  explicitSizeFromSettings,
  DEFAULT_SIZE,
} from "../../lib/window-size-config";
import { loadSizeState } from "../../lib/windowSize";
import { useI18nStore } from "../../store/i18n";
import { useToastStore } from "../../store/toast";
import { emptyCard } from "../../types";
import type { CompanyCard } from "../../types";

export default function InfoCardPage({ onBack }: { onBack: () => void }) {
  const t = useI18nStore((s) => s.t);
  const push = useToastStore((s) => s.push);
  const [cards, setCards] = useState<CompanyCard[]>([]);
  const [q, setQ] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [mode, setMode] = useState<"blank" | "view" | "edit">("blank");
  const [viewing, setViewing] = useState<CompanyCard | null>(null);
  // V6：卡片列表滚动容器 ref（供搜索栏右侧的回到顶/底按钮使用）
  const cardListRef = useRef<HTMLDivElement>(null);
  // V4：布局状态提升到共享 store（App 拖拽微调需按 state 细分）
  const layout = useWindowState((s) => s.infoLayout);
  const setLayout = useWindowState((s) => s.setInfoLayout);

  const toggleLayout = useCallback(() => {
    setLayout(layout === "narrow" ? "wide" : "narrow");
  }, [layout, setLayout]);

  const layoutReady = useRef(false);
  useEffect(() => {
    // 首次挂载由 App 恢复该页面保存的尺寸；只有用户主动切换布局才改尺寸。
    if (!layoutReady.current) {
      layoutReady.current = true;
      return;
    }
    const state: SizeState = layout === "wide" ? "infocard_wide" : "infocard_narrow";
    const cfg = useClipboardStore.getState().settings;
    const explicit = explicitSizeFromSettings(cfg, state);
    const tuned = loadSizeState(state);
    // 拖动过的尺寸优先，没拖过才用设置里的预设
    const size: WinSize = tuned ?? explicit ?? DEFAULT_SIZE[state];
    void (layout === "wide" ? api.setWide(size.w, size.h) : api.setNarrow(size.w, size.h));
  }, [layout]);

  useEffect(() => {
    // 历史示例卡片由后端一次性恢复（用户确认），前端不再做删除/清理。
    api
      .listCards()
      .then((r) => {
        setCards(r.cards);
        setMode("blank");
        setSelectedId(null);
        setViewing(null);
      })
      .catch((err) => push(String(err), "err"));
  }, [push]);

  const filtered = useMemo(() => {
    const k = q.trim().toLowerCase();
    if (!k) return cards;
    return cards.filter((c) => c.company.name.toLowerCase().includes(k));
  }, [cards, q]);

  const openCard = async (id: number) => {
    setSelectedId(id);
    try {
      const c = await api.getCard(id);
      if (!c) {
        setViewing(null);
        setMode("blank");
        return;
      }
      setViewing(c);
      setMode("view");
    } catch (e) {
      push(String(e), "err");
    }
  };

  const onSaved = (card: CompanyCard) => {
    setCards((cs) => {
      const exists = cs.some((c) => c.id === card.id);
      return exists
        ? cs.map((c) => (c.id === card.id ? card : c)).sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        : [card, ...cs];
    });
    setSelectedId(card.id ?? null);
    setViewing(card);
    setMode("view");
  };

  const onDeleted = () => {
    const remaining = cards.filter((c) => c.id !== selectedId);
    setCards(remaining);
    setSelectedId(null);
    setViewing(null);
    setMode("blank");
  };

  const backToList = () => {
    setMode("blank");
    setViewing(null);
    setSelectedId(null);
  };

  const onToolbarBack = () => {
    if (layout === "narrow" && mode !== "blank") {
      backToList();
      return;
    }
    onBack();
  };

  const showList = layout === "wide" || mode === "blank";
  const showDetail = layout === "wide" || mode !== "blank";

  return (
    <div className={`cardpage ${layout}`}>
      <TitleBar mode="cards" onCards={onBack} onClipboard={onBack} onSettings={() => void api.openSettings()} />
      {/*
        窄列详情/编辑态不渲染顶部工具栏：切换宽版按钮已移入详情卡（编辑卡片左侧），
        返回/编辑也在详情卡内，顶部只留一条空栏没有意义。列表/空态仍保留完整工具栏。
      */}
      <div className={`cardpage-toolbar${layout === "narrow" && mode !== "blank" ? " compact" : ""}`}>
        <button className="btn btn-ghost" onClick={onToolbarBack}>
          <ArrowLeft size={15} />
          {layout === "narrow" && mode !== "blank" ? t("backToList") : t("backToClip")}
        </button>
        <div className="search-with-jump cardpage-search-row">
          <div className="cardpage-search">
            <Search size={14} className="search-icon" />
            <input
              className="search-input"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("searchCard")}
            />
          </div>
          <ScrollJumpButtons targetRef={cardListRef} />
        </div>
        <span className="cards-count">{t("cardsTotal", { n: cards.length })}</span>
        <button
          className="icon-btn"
          title={layout === "narrow" ? t("layoutWide") : t("layoutNarrow")}
          onClick={toggleLayout}
        >
          {layout === "narrow" ? <Maximize2 size={15} /> : <Minimize2 size={15} />}
        </button>
        <button
          className="btn btn-primary"
          onClick={() => {
            setSelectedId(null);
            setViewing(emptyCard());
            setMode("edit");
          }}
        >
          <Plus size={15} />
          {t("newCard")}
        </button>
      </div>

      <div className="cardpage-body">
        {showList && (
          <aside className="card-list-pane">
            {filtered.length === 0 ? (
              <EmptyState
                icon={<Building2 size={26} />}
                title={t("noCards")}
                sub={t("noCardsSub")}
              />
            ) : (
              <div className="card-list" ref={cardListRef}>
                {filtered.map((c) => (
                  <button
                    key={c.id}
                    className={`card-list-item ${selectedId === c.id ? "active" : ""}`}
                    onClick={() => c.id != null && void openCard(c.id)}
                  >
                    <div className="cli-head">
                      <span className="cli-name">{c.company.name}</span>
                      {c.company.status && (
                        <span className={`status-chip ${c.company.status === "存续" ? "ok" : ""}`}>
                          {c.company.status}
                        </span>
                      )}
                    </div>
                    <div className="cli-sub">
                      {c.company.credit_code && <span className="mono">{c.company.credit_code}</span>}
                      {c.company.industry && <span>{c.company.industry}</span>}
                    </div>
                    {c.shareholders.length > 0 && (
                      <div className="cli-foot">
                        {c.shareholders.slice(0, 3).map((s, i) => (
                          <span key={i} className="cli-sh">{s.name}{s.ratio ? ` ${s.ratio}%` : ""}</span>
                        ))}
                      </div>
                    )}
                  </button>
                ))}
              </div>
            )}
          </aside>
        )}

        {showDetail && (
          <main className="card-editor-pane">
            {mode === "edit" && viewing ? (
              <Suspense fallback={<div className="loading-wrap"><span className="spinner" /></div>}>
                <CardEditor
                  key={viewing.id ?? "new"}
                  initial={viewing}
                  onSaved={onSaved}
                  onDeleted={onDeleted}
                  onBackToList={backToList}
                />
              </Suspense>
            ) : mode === "view" && viewing ? (
              <CardView
                card={viewing}
                onEdit={() => setMode("edit")}
                onBackToList={backToList}
                layout={layout}
                onToggleLayout={toggleLayout}
              />
            ) : (
              <EmptyState
                icon={<Layers size={26} />}
                title={t("selectCardHint")}
                sub={t("selectCardHintSub")}
              />
            )}
          </main>
        )}
      </div>

      <Toasts />
    </div>
  );
}