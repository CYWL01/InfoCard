import { ArrowLeft, Eye, EyeOff, Maximize2, Minimize2, Pencil } from "../../lib/phosphor-icons";
import { useState } from "react";
import type { CompanyCard } from "../../types";
import { maskSensitive } from "../../lib/format";
import { api } from "../../lib/api";
import { useI18nStore } from "../../store/i18n";
import { useToastStore } from "../../store/toast";
import SecNav from "./SecNav";

function isSensitiveField(label: string, value: string): boolean {
  if (!value) return false;
  if (maskSensitive(value) !== value) return true;
  return /身份证|手机|电话|银行卡|card|phone/i.test(label);
}

function Val({
  label,
  value,
  reveal,
  mono,
}: {
  label: string;
  value: string;
  reveal: boolean;
  mono?: boolean;
}) {
  const t = useI18nStore((s) => s.t);
  const push = useToastStore((s) => s.push);
  if (!value || !value.trim()) {
    return <div className="cv-val empty">—</div>;
  }
  const sensitive = isSensitiveField(label, value);
  const display = sensitive && !reveal ? maskSensitive(value) : value;
  const onPaste = async () => {
    try {
      const ok = await api.pasteText(value);
      if (ok) push(t("pasted"));
      else push(t("copied"));
    } catch (e) {
      push(String(e), "err");
    }
  };
  return (
    <button type="button" className={`cv-val${mono ? " mono" : ""}`} title={t("clickPasteHint")} onClick={() => void onPaste()}>
      {display}
    </button>
  );
}

function Row({
  label,
  value,
  reveal,
  mono,
}: {
  label: string;
  value: string;
  reveal: boolean;
  mono?: boolean;
}) {
  return (
    <div className="cv-field">
      <div className="cv-label">{label}</div>
      <Val label={label} value={value} reveal={reveal} mono={mono} />
    </div>
  );
}

export default function CardView({ card, onEdit, onBackToList, layout = "narrow", onToggleLayout }: { card: CompanyCard; onEdit: () => void; onBackToList?: () => void; layout?: "narrow" | "wide"; onToggleLayout?: () => void }) {
  const t = useI18nStore((s) => s.t);
  const [reveal, setReveal] = useState(false);
  const co = card.company;
  const lp = card.legal_person;

  return (
    <div className="card-view">
      <div className="detail-filter-card">
        <div className="detail-filter-top">
          {onBackToList && (
            <button className="btn btn-ghost detail-back" onClick={onBackToList}>
              <ArrowLeft size={14} />
              {t("backToList")}
            </button>
          )}
          {onToggleLayout && (
            <button
              type="button"
              className="icon-btn detail-layout"
              title={layout === "narrow" ? t("layoutWide") : t("layoutNarrow")}
              onClick={onToggleLayout}
            >
              {layout === "narrow" ? <Maximize2 size={14} /> : <Minimize2 size={14} />}
            </button>
          )}
          <button type="button" className="btn btn-primary detail-edit" onClick={onEdit}>
            <Pencil size={14} />
            {t("editCard")}
          </button>
        </div>
        <div className="detail-filter-divider" />
        <div className="detail-filter-company">
          {/* 公司名是"卡标题"，不是筛选 chip：用文本层级表达，避免同屏出现三种尺寸的胶囊 */}
          <span className="detail-company-name">{co.name || t("editCard")}</span>
          {co.status && (
            <span className={`status-chip ${co.status === "存续" ? "ok" : ""}`}>{co.status}</span>
          )}
          <button
            type="button"
            className="icon-btn"
            title={reveal ? t("hide") : t("reveal")}
            onClick={() => setReveal((v) => !v)}
          >
            {reveal ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        </div>
        <SecNav />
      </div>

      <div className="detail-content-card">
      <section id="sec-base" className="editor-sec">
        <h3>{t("cardSectionBase")}</h3>
        <div className="grid-2">
          <Row label={t("fieldName")} value={co.name} reveal={reveal} />
          <Row label={t("fieldCreditCode")} value={co.credit_code} reveal={reveal} mono />
          <Row label={t("fieldCreditCodeShort")} value={co.credit_code_short} reveal={reveal} mono />
          <Row label={t("fieldLegalPerson")} value={co.legal_person} reveal={reveal} />
          <Row label={t("fieldRegCapital")} value={co.registered_capital} reveal={reveal} mono />
          <Row label={t("fieldEstablish")} value={co.establish_date} reveal={reveal} mono />
          <Row label={t("fieldStatus")} value={co.status} reveal={reveal} />
          <Row label={t("fieldCompanyType")} value={co.company_type} reveal={reveal} />
          <Row label={t("fieldRegAuthority")} value={co.registration_authority} reveal={reveal} />
          <Row label={t("fieldApproval")} value={co.approval_date} reveal={reveal} mono />
          <Row label={t("fieldIndustry")} value={co.industry} reveal={reveal} />
        </div>
        <Row label={t("fieldScope")} value={co.scope} reveal={reveal} />
        <Row label={t("fieldAddress")} value={co.address} reveal={reveal} />
      </section>

      <section id="sec-legal" className="editor-sec">
        <h3>{t("cardSectionLegal")}</h3>
        <div className="grid-2">
          <Row label={t("fieldLegalName")} value={lp?.name ?? ""} reveal={reveal} />
          <Row label={t("fieldIdCard")} value={lp?.id_card ?? ""} reveal={reveal} mono />
          <Row label={t("fieldPosition")} value={lp?.position ?? ""} reveal={reveal} />
          <Row label={t("fieldPhone")} value={lp?.phone ?? ""} reveal={reveal} mono />
        </div>
        <Row label={t("fieldAddress")} value={lp?.address ?? ""} reveal={reveal} />
      </section>

      <section id="sec-shareholders" className="editor-sec">
        <h3>{t("cardSectionShareholders")}</h3>
        {card.shareholders.length === 0 ? (
          <Row label="" value="" reveal={reveal} />
        ) : (
          card.shareholders.map((sh, i) => (
            <div className="row-card" key={i}>
              <div className="grid-2">
                <Row label={t("fieldLegalName")} value={sh.name} reveal={reveal} />
                <Row label={t("fieldRatio")} value={sh.ratio ? `${sh.ratio}%` : ""} reveal={reveal} mono />
                <Row label={t("fieldAmount")} value={sh.amount} reveal={reveal} mono />
                <Row label={t("fieldMethod")} value={sh.method} reveal={reveal} />
                <Row label={t("fieldInvestType")} value={sh.type} reveal={reveal} />
                <Row label={t("fieldDate")} value={sh.date} reveal={reveal} mono />
              </div>
            </div>
          ))
        )}
      </section>

      <section id="sec-finance" className="editor-sec">
        <h3>{t("cardSectionFinance")}</h3>
        <div className="grid-2">
          <Row label={t("fieldRegCapital")} value={card.finance?.registered_capital ?? ""} reveal={reveal} mono />
          <Row label={t("fieldPaidCapital")} value={card.finance?.paid_capital ?? ""} reveal={reveal} mono />
          <Row label={t("fieldAnnualReport")} value={card.finance?.annual_report ?? ""} reveal={reveal} />
        </div>
      </section>

      <section id="sec-history" className="editor-sec">
        <h3>{t("cardSectionHistory")}</h3>
        {card.history.length === 0 ? (
          <Row label="" value="" reveal={reveal} />
        ) : (
          card.history.map((h, i) => (
            <div className="row-card" key={i}>
              <div className="grid-2">
                <Row label={t("fieldDate")} value={h.date} reveal={reveal} mono />
                <Row label={t("fieldChangeItem")} value={h.item} reveal={reveal} />
                <Row label={t("fieldBefore")} value={h.before} reveal={reveal} />
                <Row label={t("fieldAfter")} value={h.after} reveal={reveal} />
              </div>
            </div>
          ))
        )}
      </section>
      </div>
    </div>
  );
}
