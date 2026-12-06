import { useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { api } from "../../lib/api";
import { loadSplitPrefs, saveSplitPrefs, splitText, type SplitMode } from "../../lib/stash-split";
import { organizeToParts, parseOrganize, type OrgResult } from "../../lib/stash-organize";
import { useToastStore } from "../../store/toast";
import { Check, ChevronDown, Folder, Plus, Scissors, Wand2, X } from "../../lib/phosphor-icons";
import "./composer.css";

/** 拆分方式（词库匹配已下线）：全部平铺成按钮，一眼可见可选 */
const MODE_LABELS: [SplitMode, string][] = [
  ["auto", "自动拆分"],
  ["none", "不拆分"],
  ["sep", "按分隔符"],
  ["regex", "按正则"],
];

const KIND_LABEL: Record<string, string> = {
  record: "信息记录",
  list: "条目清单",
  prose: "一段叙述",
  mixed: "混合内容",
};

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 资料夹「新建」独立窗口：手写 + 自动拆分 + 预览 + 收进 */
export default function StashComposerPage() {
  const push = useToastStore((s) => s.push);
  const init = useMemo(() => loadSplitPrefs(), []);
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<SplitMode>(init.mode);
  const [sep, setSep] = useState(init.sep);
  const [regex, setRegex] = useState(init.regex);
  const [previewAll, setPreviewAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState("");
  // 智能整理结果（null = 未整理，走规则拆分）
  const [org, setOrg] = useState<OrgResult | null>(null);
  const [orgBusy, setOrgBusy] = useState(false);
  const [picked, setPicked] = useState<boolean[]>([]);
  // 收进哪个分组：null = 未分组
  const [groups, setGroups] = useState<{ id: number; name: string }[]>([]);
  const [targetGroup, setTargetGroup] = useState<number | null>(null);
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  // 自绘分组浮层：open / 键盘高亮项
  const [selOpen, setSelOpen] = useState(false);
  const [selIdx, setSelIdx] = useState(0);
  const selRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  /** 浮层选项：未分组 + 已有分组（展示顺序与键盘顺序一致） */
  const selItems = useMemo(
    () => [{ id: null as number | null, name: "未分组" }, ...groups.map((g) => ({ id: g.id as number | null, name: g.name }))],
    [groups],
  );
  const curGroupName = selItems.find((it) => it.id === targetGroup)?.name ?? "未分组";

  const computed = useMemo(() => splitText(draft, mode, sep, regex), [draft, mode, sep, regex]);

  /** 最终要收进的内容：整理过就用勾选结果，否则用规则拆分 */
  const finalParts = useMemo(
    () => (org ? organizeToParts(org, picked) : computed.parts),
    [org, picked, computed.parts],
  );

  /** 跑一次智能整理 */
  const runOrganize = async () => {
    if (orgBusy) return;
    const text = draft.trim();
    if (!text) {
      setErr("先输入要整理的内容");
      return;
    }
    setOrgBusy(true);
    setErr("");
    setDone("");
    try {
      const st = await api.textAiStatus();
      if (!st.installed) {
        setErr("智能整理模型不可用：请重新安装完整版 InfoCard，或在设置里指定模型");
        return;
      }
      const raw = await api.textAiStructurize(text);
      const r = parseOrganize(raw, draft);
      setOrg(r);
      setPicked(r.items.map(() => true));
    } catch (e) {
      setOrg(null);
      setErr(errMsg(e));
    } finally {
      setOrgBusy(false);
    }
  };

  const reloadGroups = async () => {
    try {
      setGroups(await api.stashGroups());
    } catch (e) {
      push(String(e), "err");
    }
  };

  useEffect(() => {
    void reloadGroups();
  }, []);

  /** 就地新建分组并选中它 */
  const createGroup = async () => {
    const n = newGroupName.trim();
    if (!n) {
      setNewGroupOpen(false);
      return;
    }
    try {
      const id = await api.stashGroupCreate(n);
      await reloadGroups();
      if (id) setTargetGroup(Number(id));
      setNewGroupOpen(false);
      setNewGroupName("");
    } catch (e) {
      push(String(e), "err");
    }
  };

  // 重复打开：重置草稿并聚焦输入
  useEffect(() => {
    let off: (() => void) | null = null;
    void listen("stash-new-open", () => {
      setDraft("");
      setOrg(null);
      setErr("");
      setDone("");
      setBusy(false);
    }).then((f) => {
      off = f;
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // 浮层 / 小弹层优先吃掉 Esc，避免一按就把整个窗口关掉
      if (newGroupOpen) {
        setNewGroupOpen(false);
        return;
      }
      if (selOpen) {
        setSelOpen(false);
        return;
      }
      void api.closeStashNew();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selOpen, newGroupOpen]);

  // 浮层打开时：点外部关闭（点在按钮上由按钮自己 toggle，不重复处理）
  useEffect(() => {
    if (!selOpen) return;
    const onDown = (e: MouseEvent) => {
      if (selRef.current?.contains(e.target as Node)) return;
      setSelOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [selOpen]);

  /** 打开浮层，键盘高亮定位到当前分组 */
  const openSel = () => {
    const i = selItems.findIndex((it) => it.id === targetGroup);
    setSelIdx(i < 0 ? 0 : i);
    setSelOpen(true);
  };
  // 浮层挂载后接管焦点，↑↓ / Enter 才会落到浮层上
  useEffect(() => {
    if (selOpen) popRef.current?.focus();
  }, [selOpen]);
  const pickGroup = (id: number | null) => {
    setTargetGroup(id);
    setSelOpen(false);
  };

  const commit = async () => {
    if (busy) return;
    const parts = finalParts;
    if (!parts.length) {
      setErr("内容为空");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      const ids = await api.stashAddMany(parts);
      // 选定分组时把刚收进的条目一并归组（未分组则跳过）
      if (targetGroup && ids.length) {
        await api.stashGroupAssign(ids.map(Number), targetGroup);
      }
      setDone(`已收进 ${ids.length || parts.length} 条`);
      void api.closeStashNew();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sn-root">
      <header
        className="sn-titlebar"
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          if ((e.target as HTMLElement).closest("button")) return;
          void getCurrentWindow().startDragging();
        }}
      >
        <span className="sn-title">
          <Scissors size={14} />
          新建资料
        </span>
        <button className="sn-close" onClick={() => void api.closeStashNew()} title="关闭" aria-label="关闭">
          <X size={15} />
        </button>
      </header>

      <div className="sn-body">
        {/* 1. 拆分设置在最上：平铺按钮组，参数输入框紧贴其下 */}
        <div className="sn-bar">
          <div className="sn-modes" role="group" aria-label="拆分方式">
            {MODE_LABELS.map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`sn-mode ${mode === k ? "active" : ""}`}
                aria-pressed={mode === k}
                onClick={() => {
                  setMode(k);
                  saveSplitPrefs({ mode: k });
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {mode === "sep" && (
            <input
              className="sn-input"
              value={sep}
              placeholder="分隔符，如 、"
              onChange={(e) => {
                setSep(e.target.value);
                saveSplitPrefs({ sep: e.target.value });
              }}
            />
          )}
          {mode === "regex" && (
            <input
              className="sn-input"
              value={regex}
              placeholder="正则，如 \\n"
              onChange={(e) => {
                setRegex(e.target.value);
                saveSplitPrefs({ regex: e.target.value });
              }}
            />
          )}
          <span className={`sn-note ${computed.parts.length ? "" : "warn"}`}>{computed.note}</span>
          <button
            type="button"
            className={`sn-org-btn ${orgBusy ? "busy" : ""} ${org ? "on" : ""}`}
            onClick={() => void runOrganize()}
            disabled={orgBusy}
            title="让本地小模型先读懂内容，再按字段 / 条目 / 要点排好"
          >
            <Wand2 size={13} />
            {orgBusy ? "整理中…" : org ? "重新整理" : "智能整理"}
          </button>
        </div>

        {/* 智能整理结果：可勾选、可放弃，勾选的才收进 */}
        {org && (
          <div className="sn-org">
            <div className="sn-org-head">
              <span className="sn-org-kind">{KIND_LABEL[org.kind] ?? "已整理"}</span>
              {org.title && <span className="sn-org-title">{org.title}</span>}
              <span className="sn-org-count">
                {picked.filter(Boolean).length}/{org.items.length}
              </span>
              <button
                type="button"
                className="sn-org-x"
                onClick={() => setOrg(null)}
                title="放弃整理结果，回到规则拆分"
                aria-label="放弃整理结果"
              >
                <X size={12} />
              </button>
            </div>
            {org.summary && <div className="sn-org-sum">{org.summary}</div>}
            <div className="sn-org-list">
              {org.items.map((it, i) => (
                <label key={`${i}-${it.text}`} className={`sn-org-item ${picked[i] ? "on" : ""}`}>
                  <input
                    type="checkbox"
                    checked={picked[i] !== false}
                    onChange={() => setPicked((p) => p.map((v, j) => (j === i ? !v : v)))}
                  />
                  {it.label && <span className="sn-org-lab">{it.label}</span>}
                  <span className="sn-org-txt">{it.text}</span>
                </label>
              ))}
            </div>
            {(org.dropped > 0 || org.junkCount > 0) && (
              <div className="sn-org-tip">
                {org.dropped > 0 && `${org.dropped} 段与原文对不上，已忽略`}
                {org.dropped > 0 && org.junkCount > 0 && " · "}
                {org.junkCount > 0 && `剔除 ${org.junkCount} 段无用内容`}
              </div>
            )}
          </div>
        )}

        {/* 2. 预览在上：有整理结果时不显示规则预览，避免两套结果互相干扰 */}
        {!org && computed.parts.length > 0 && (
          <div className="sn-preview">
            {(previewAll ? computed.parts : computed.parts.slice(0, 100)).map((p, i) => (
              <span key={i} className="sn-chip" title={p}>
                {p}
              </span>
            ))}
            {computed.parts.length > 100 && (
              <button className="sn-more" onClick={() => setPreviewAll((v) => !v)}>
                {previewAll ? "收起" : `还有 ${computed.parts.length - 100} 条`}
              </button>
            )}
          </div>
        )}

        {/* 3. 输入框在最下，吃掉剩余高度 */}
        <textarea
          autoFocus
          className="sn-textarea"
          value={draft}
          placeholder="粘贴或输入内容；一次贴多条会按选定的方式拆开（默认自动拆分）"
          onChange={(e) => {
            setDraft(e.target.value);
            if (org) setOrg(null);
          }}
        />

        {(err || done) && <div className={`sn-msg ${err ? "err" : ""}`}>{err || done}</div>}
      </div>

      <footer className="sn-footer">
        <div className="sn-sel" ref={selRef}>
          <button
            type="button"
            className={`sn-sel-btn ${selOpen ? "open" : ""}`}
            title="收进哪个分组"
            aria-haspopup="listbox"
            aria-expanded={selOpen}
            onClick={() => (selOpen ? setSelOpen(false) : openSel())}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter") {
                e.preventDefault();
                if (!selOpen) openSel();
              }
            }}
          >
            <Folder size={12} />
            <span className="sn-sel-cap">收进</span>
            <span className="sn-sel-val">{curGroupName}</span>
            <ChevronDown size={10} />
          </button>

          {selOpen && (
            <div
              className="sn-sel-pop"
              role="listbox"
              ref={popRef}
              tabIndex={-1}
              onKeyDown={(e) => {
                const n = selItems.length + 1; // 末项「新建分组」
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSelIdx((i) => (i + 1) % n);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSelIdx((i) => (i - 1 + n) % n);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  if (selIdx >= selItems.length) {
                    setSelOpen(false);
                    setNewGroupOpen(true);
                  } else {
                    pickGroup(selItems[selIdx].id);
                  }
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setSelOpen(false);
                }
              }}
            >
              {selItems.map((it, i) => (
                <button
                  key={it.id ?? "none"}
                  type="button"
                  role="option"
                  aria-selected={it.id === targetGroup}
                  className={`sn-sel-item ${it.id === targetGroup ? "on" : ""} ${selIdx === i ? "hover" : ""}`}
                  onMouseEnter={() => setSelIdx(i)}
                  onClick={() => pickGroup(it.id)}
                >
                  <span className="sn-sel-name">{it.name}</span>
                  {it.id === targetGroup && <Check size={11} />}
                </button>
              ))}
              <div className="sn-sel-sep" />
              <button
                type="button"
                className={`sn-sel-item new ${selIdx === selItems.length ? "hover" : ""}`}
                onMouseEnter={() => setSelIdx(selItems.length)}
                onClick={() => {
                  setSelOpen(false);
                  setNewGroupOpen(true);
                }}
              >
                <Plus size={11} />
                <span className="sn-sel-name">新建分组…</span>
              </button>
            </div>
          )}
        </div>
        <button className="sn-btn primary" onClick={() => void commit()} disabled={busy || !finalParts.length}>
          <Check size={13} />
          收进资料夹（{finalParts.length}）
        </button>
      </footer>

      {newGroupOpen && (
        <div className="sn-modal-mask" onClick={() => setNewGroupOpen(false)}>
          <div className="sn-modal" onClick={(e) => e.stopPropagation()}>
            <div className="sn-modal-title">新建分组</div>
            <input
              className="sn-input sn-modal-input"
              autoFocus
              value={newGroupName}
              placeholder="分组名"
              onChange={(e) => setNewGroupName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) void createGroup();
                if (e.key === "Escape") setNewGroupOpen(false);
              }}
            />
            <div className="sn-modal-actions">
              <button className="sn-btn" onClick={() => setNewGroupOpen(false)}>
                取消
              </button>
              <button className="sn-btn primary" onClick={() => void createGroup()}>
                创建
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
