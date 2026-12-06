import { Search, X } from "../lib/phosphor-icons";
import { useEffect, useRef, useState } from "react";
import { useI18nStore } from "../store/i18n";
import { useClipboardStore } from "../store/clipboard";

export default function SearchBar() {
  const t = useI18nStore((s) => s.t);
  const q = useClipboardStore((s) => s.q);
  const setQ = useClipboardStore((s) => s.setQ);
  const fetch = useClipboardStore((s) => s.fetch);
  const stashMode = useClipboardStore((s) => s.stashMode);
  const [local, setLocal] = useState(q);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const composing = useRef(false);

  useEffect(() => {
    setLocal(q);
  }, [q]);

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const commitSearch = (v: string) => {
    setQ(v);
    if (timer.current) clearTimeout(timer.current);
    // 资料夹模式下搜索只过滤资料夹本地内容，不查剪贴板历史
    if (useClipboardStore.getState().stashMode) return;
    timer.current = setTimeout(() => {
      // The store already guards overlapping requests with its own sequence
      // number, so no extra client-side sequence is needed here.
      void fetch({ reset: true });
    }, 220);
  };

  const onChange = (v: string) => {
    setLocal(v);
    // 拼音输入过程中不拿半成品发起查询；等 compositionend 再统一提交。
    if (composing.current) return;
    commitSearch(v);
  };

  return (
    <div className="search-bar">
      <Search size={15} className="search-icon" />
      <input
        className="search-input"
        value={local}
        onChange={(e) => onChange(e.target.value)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={(e) => {
          composing.current = false;
          commitSearch(e.currentTarget.value);
        }}
        placeholder={stashMode ? "搜索资料夹" : t("searchPlaceholder")}
      />
      {local && (
        <button className="icon-btn" onClick={() => onChange("")} aria-label="clear">
          <X size={14} />
        </button>
      )}
    </div>
  );
}