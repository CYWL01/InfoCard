import { useEffect, useState } from "react";
import { useI18nStore } from "../../store/i18n";

export const CARD_SECTIONS = [
  { id: "sec-base", key: "cardSectionBase" },
  { id: "sec-legal", key: "cardSectionLegal" },
  { id: "sec-shareholders", key: "cardSectionShareholders" },
  { id: "sec-finance", key: "cardSectionFinance" },
  { id: "sec-history", key: "cardSectionHistory" },
] as const;

export function scrollToSection(id: string) {
  const pane =
    document.querySelector(".detail-content-card") ??
    document.querySelector(".card-editor-pane");
  const el = document.getElementById(id);
  if (!pane || !el) return;
  const top =
    el.getBoundingClientRect().top -
    pane.getBoundingClientRect().top +
    pane.scrollTop;
  pane.scrollTo({ top: Math.max(0, top - 4), behavior: "smooth" });
}

export default function SecNav() {
  const t = useI18nStore((s) => s.t);
  const [active, setActive] = useState("sec-base");

  useEffect(() => {
    const root =
      document.querySelector(".detail-content-card") ??
      document.querySelector(".card-editor-pane");
    if (!root) return;
    const onScroll = () => {
      const rootTop = root.getBoundingClientRect().top + 12;
      let cur: string = CARD_SECTIONS[0].id;
      for (const s of CARD_SECTIONS) {
        const el = document.getElementById(s.id);
        if (el && el.getBoundingClientRect().top <= rootTop + 8) cur = s.id;
      }
      setActive(cur);
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => root.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <nav className="sec-nav" aria-label="section">
      {CARD_SECTIONS.map((s) => (
        <button
          key={s.id}
          type="button"
          className={`chip sec-nav-chip${active === s.id ? " active" : ""}`}
          onClick={() => {
            setActive(s.id);
            scrollToSection(s.id);
          }}
        >
          {t(s.key)}
        </button>
      ))}
    </nav>
  );
}
