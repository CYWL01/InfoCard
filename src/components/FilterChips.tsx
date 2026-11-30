import { Cloud, Code2, FileText, Files, Image, Inbox, Link, Star, ShieldAlert } from "../lib/phosphor-icons";
import type { EntryKind } from "../types";
import { useI18nStore } from "../store/i18n";
import { useClipboardStore } from "../store/clipboard";
import DateFilter from "./DateFilter";

type FilterKind = EntryKind | "sensitive" | "" | "netdisk";

export default function FilterChips() {
  const t = useI18nStore((s) => s.t);
  const kind = useClipboardStore((s) => s.kind);
  const setKind = useClipboardStore((s) => s.setKind);
  const favoriteOnly = useClipboardStore((s) => s.favoriteOnly);
  const setFavoriteOnly = useClipboardStore((s) => s.setFavoriteOnly);
  const kinds = useClipboardStore((s) => s.kinds);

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
      default:
        return null;
    }
  };

  const label = (k: string) => {
    switch (k) {
      case "":
        return t("filterAll");
      case "text":
        return t("kindText");
      case "rich":
        return t("kindRich");
      case "rtf":
        return t("kindRtf");
      case "image":
        return t("kindImage");
      case "file":
        return t("kindFile");
      case "url":
        return t("kindUrl");
      case "netdisk":
        return t("kindNetdisk");
      case "code":
        return t("kindCode");
      case "token":
        return t("kindToken");
      case "sensitive":
        return t("kindSensitive");
      default:
        return k;
    }
  };

  const kindFilters: [FilterKind, number][] = (() => {
    // text + rich + rtf 合并为一个「文本」分类（底层 kind 保留，仅筛选/计数/展示合并）；
    // token 仍隐藏；其它类型原样保留。
    const merged = new Map<FilterKind, number>();
    for (const [k, n] of kinds) {
      const key: FilterKind =
        k === "rich" || k === "rtf" ? "text" : (k as FilterKind);
      merged.set(key, (merged.get(key) ?? 0) + n);
    }
    return [...merged.entries()].filter(([k]) => k !== "token");
  })();
  const sensitive = kindFilters.find(([k]) => k === "sensitive");
  const others = kindFilters.filter(([k]) => k !== "sensitive");

  return (
    <div className="filter-row">
      <div className="filter-chips">
        <button
          key="all"
          className={`chip ${kind === "" ? "active" : ""}`}
          onClick={() => setKind("")}
        >
          {iconFor("")}
          {label("")}
        </button>
        <button
          key="favorite"
          className={`chip ${favoriteOnly ? "active" : ""}`}
          onClick={() => setFavoriteOnly(!favoriteOnly)}
          title={t("favoriteOnly")}
        >
          <Star size={12} />
          {t("favoriteOnly")}
        </button>
        <DateFilter />
        {[...(sensitive ? [sensitive] : []), ...others].map(([k, n]) => (
          <button
            key={k}
            className={`chip ${kind === k ? "active" : ""}`}
            onClick={() => setKind(k)}
          >
            {iconFor(k)}
            {label(k)}
            {n >= 0 && <span className="chip-count">{n}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}
