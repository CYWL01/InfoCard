import { useMemo, useState } from "react";
import { ArrowLeft, Plus, Trash2 } from "../../lib/phosphor-icons";
import type { ChangeRecord, CompanyCard, Shareholder } from "../../types";
import { emptyCard } from "../../types";
import { useI18nStore } from "../../store/i18n";
import { useToastStore } from "../../store/toast";
import { api } from "../../lib/api";
import SecNav from "./SecNav";

type Errors = Record<string, string>;

const CREDIT_RE = /^[0-9A-Z]{18}$/;
const ID_RE = /^[0-9X]{18}$/;
const PHONE_RE = /^1[3-9]\d{9}$|^\+?[\d\s-]{7,20}$/;

export default function CardEditor({
  initial,
  onSaved,
  onDeleted,
  onBackToList,
}: {
  initial: CompanyCard;
  onSaved: (card: CompanyCard) => void;
  onDeleted: () => void;
  onBackToList?: () => void;
}) {
  const t = useI18nStore((s) => s.t);
  const push = useToastStore((s) => s.push);
  const [card, setCard] = useState<CompanyCard>(() => ({
    ...emptyCard(),
    ...initial,
    legal_person: { ...emptyCard().legal_person!, ...initial.legal_person },
    finance: { ...emptyCard().finance!, ...initial.finance },
    shareholders: [...(initial.shareholders ?? [])],
    history: [...(initial.history ?? [])],
  }));
  const [errors, setErrors] = useState<Errors>({});

  const dirty = useMemo(() => JSON.stringify(card) !== JSON.stringify(initial), [card, initial]);
  const isNew = initial.id == null;

  const setCompany = (patch: Partial<CompanyCard["company"]>) =>
    setCard((c) => ({ ...c, company: { ...c.company, ...patch } }));
  const setLegal = (patch: Partial<NonNullable<CompanyCard["legal_person"]>>) =>
    setCard((c) => ({
      ...c,
      legal_person: { ...(c.legal_person ?? emptyCard().legal_person!), ...patch },
    }));
  const setFinance = (patch: Partial<NonNullable<CompanyCard["finance"]>>) =>
    setCard((c) => ({ ...c, finance: { ...(c.finance ?? emptyCard().finance!), ...patch } }));
  const setShareholder = (i: number, patch: Partial<Shareholder>) =>
    setCard((c) => ({
      ...c,
      shareholders: c.shareholders.map((s, j) => (j === i ? { ...s, ...patch } : s)),
    }));
  const setChange = (i: number, patch: Partial<ChangeRecord>) =>
    setCard((c) => ({
      ...c,
      history: c.history.map((s, j) => (j === i ? { ...s, ...patch } : s)),
    }));

  const validate = (): Errors => {
    const e: Errors = {};
    const co = card.company;
    if (!co.name.trim()) e["name"] = t("fieldRequired");
    if (co.credit_code.trim() && !CREDIT_RE.test(co.credit_code.trim().toUpperCase()))
      e["credit_code"] = t("fieldCreditInvalid");
    const lp = card.legal_person ?? emptyCard().legal_person!;
    if (lp.id_card.trim() && !ID_RE.test(lp.id_card.trim().toUpperCase()))
      e["lp_id_card"] = t("fieldIdInvalid");
    if (lp.phone.trim() && !PHONE_RE.test(lp.phone.trim())) e["lp_phone"] = t("fieldPhoneInvalid");
    card.shareholders.forEach((sh, i) => {
      if (sh.ratio.trim() && (isNaN(Number(sh.ratio)) || Number(sh.ratio) < 0 || Number(sh.ratio) > 100))
        e[`sh_ratio_${i}`] = t("fieldRatioInvalid");
    });
    return e;
  };

  const save = () => {
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length > 0) {
      const first = Object.keys(e)[0];
      const el = document.querySelector(`[data-field="${first}"]`) as HTMLElement | null;
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
      el?.focus();
      return;
    }
    const out: CompanyCard = {
      ...card,
      company: {
        ...card.company,
        credit_code: card.company.credit_code.trim().toUpperCase(),
        credit_code_short: (card.company.credit_code_short.trim() ||
          card.company.credit_code.trim().slice(0, 15)).toUpperCase(),
      },
    };
    api
      .saveCard(out)
      .then((id) => {
        push(t("saved"));
        onSaved({ ...out, id });
      })
      .catch((err) => push(String(err), "err"));
  };

  const del = () => {
    if (!card.id) return;
    if (!confirm(t("deleteCardText"))) return;
    api
      .deleteCard(card.id)
      .then(() => {
        push(t("deleted"));
        onDeleted();
      })
      .catch((err) => push(String(err), "err"));
  };

  return (
    <div className="editor">
      <div className="detail-filter-card">
        <div className="detail-filter-top">
          {onBackToList && (
            <button className="btn btn-ghost detail-back" onClick={onBackToList}>
              <ArrowLeft size={14} />
              {t("backToList")}
            </button>
          )}
        </div>
        <div className="detail-filter-divider" />
        <div className="detail-filter-company">
          <span className="chip active">
            {card.company.name || (isNew ? t("newCard") : t("editCard"))}
          </span>
          {card.company.status && (
            <span className={`status-chip ${card.company.status === "存续" ? "ok" : ""}`}>
              {card.company.status}
            </span>
          )}
        </div>
        <SecNav />
      </div>

      <div className="detail-content-card">
      <section id="sec-base" className="editor-sec">
        <h3>{t("cardSectionBase")}</h3>
        <div className="grid-2">
          <Field label={t("fieldName")} required error={errors["name"]} field="name">
            <input
              className="input"
              value={card.company.name}
              onChange={(e) => setCompany({ name: e.target.value })}
            />
          </Field>
          <Field label={t("fieldCreditCode")} error={errors["credit_code"]} field="credit_code">
            <input
              className="input mono"
              value={card.company.credit_code}
              maxLength={18}
              placeholder="91310000XXXXXXXXXXXXXXXX"
              onChange={(e) => setCompany({ credit_code: e.target.value.toUpperCase() })}
            />
          </Field>
          <Field label={t("fieldCreditCodeShort")} field="credit_code_short">
            <input
              className="input mono"
              value={card.company.credit_code_short}
              maxLength={15}
              placeholder={card.company.credit_code.slice(0, 15)}
              onChange={(e) => setCompany({ credit_code_short: e.target.value })}
            />
          </Field>
          <Field label={t("fieldLegalPerson")} field="legal_person">
            <input
              className="input"
              value={card.company.legal_person}
              onChange={(e) => setCompany({ legal_person: e.target.value })}
            />
          </Field>
          <Field label={t("fieldRegCapital")} field="registered_capital">
            <input
              className="input"
              value={card.company.registered_capital}
              placeholder="500"
              onChange={(e) => setCompany({ registered_capital: e.target.value })}
            />
          </Field>
          <Field label={t("fieldEstablish")} field="establish_date">
            <input
              className="input"
              value={card.company.establish_date}
              placeholder="2020-01-01"
              onChange={(e) => setCompany({ establish_date: e.target.value })}
            />
          </Field>
          <Field label={t("fieldStatus")} field="status">
            <input
              className="input"
              value={card.company.status}
              onChange={(e) => setCompany({ status: e.target.value })}
            />
          </Field>
          <Field label={t("fieldCompanyType")} field="company_type">
            <input
              className="input"
              value={card.company.company_type}
              onChange={(e) => setCompany({ company_type: e.target.value })}
            />
          </Field>
          <Field label={t("fieldRegAuthority")} field="registration_authority">
            <input
              className="input"
              value={card.company.registration_authority}
              onChange={(e) => setCompany({ registration_authority: e.target.value })}
            />
          </Field>
          <Field label={t("fieldApproval")} field="approval_date">
            <input
              className="input"
              value={card.company.approval_date}
              placeholder="2024-06-30"
              onChange={(e) => setCompany({ approval_date: e.target.value })}
            />
          </Field>
          <Field label={t("fieldIndustry")} field="industry">
            <input
              className="input"
              value={card.company.industry}
              onChange={(e) => setCompany({ industry: e.target.value })}
            />
          </Field>
        </div>
        <Field label={t("fieldScope")} field="scope">
          <textarea
            className="input"
            rows={3}
            value={card.company.scope}
            onChange={(e) => setCompany({ scope: e.target.value })}
          />
        </Field>
        <Field label={t("fieldAddress")} field="address">
          <textarea
            className="input"
            rows={2}
            value={card.company.address}
            onChange={(e) => setCompany({ address: e.target.value })}
          />
        </Field>
      </section>

      <section id="sec-legal" className="editor-sec">
        <h3>{t("cardSectionLegal")}</h3>
        <div className="grid-2">
          <Field label={t("fieldLegalName")} field="lp_name">
            <input
              className="input"
              value={card.legal_person?.name ?? ""}
              onChange={(e) => setLegal({ name: e.target.value })}
            />
          </Field>
          <Field label={t("fieldIdCard")} error={errors["lp_id_card"]} field="lp_id_card">
            <input
              className="input mono"
              value={card.legal_person?.id_card ?? ""}
              maxLength={18}
              onChange={(e) => setLegal({ id_card: e.target.value.toUpperCase() })}
            />
          </Field>
          <Field label={t("fieldPosition")} field="lp_position">
            <input
              className="input"
              value={card.legal_person?.position ?? ""}
              onChange={(e) => setLegal({ position: e.target.value })}
            />
          </Field>
          <Field label={t("fieldPhone")} error={errors["lp_phone"]} field="lp_phone">
            <input
              className="input mono"
              value={card.legal_person?.phone ?? ""}
              onChange={(e) => setLegal({ phone: e.target.value })}
            />
          </Field>
        </div>
        <Field label={t("fieldAddress")} field="lp_address">
          <input
            className="input"
            value={card.legal_person?.address ?? ""}
            onChange={(e) => setLegal({ address: e.target.value })}
          />
        </Field>
      </section>

      <section id="sec-shareholders" className="editor-sec">
        <h3>{t("cardSectionShareholders")}</h3>
        {card.shareholders.map((sh, i) => (
          <div className="row-card" key={i}>
            <div className="grid-2">
              <Field label={t("fieldLegalName")} field={`sh_name_${i}`}>
                <input className="input" value={sh.name} onChange={(e) => setShareholder(i, { name: e.target.value })} />
              </Field>
              <Field label={t("fieldRatio")} error={errors[`sh_ratio_${i}`]} field={`sh_ratio_${i}`}>
                <input className="input mono" value={sh.ratio} onChange={(e) => setShareholder(i, { ratio: e.target.value })} />
              </Field>
              <Field label={t("fieldAmount")} field={`sh_amount_${i}`}>
                <input className="input mono" value={sh.amount} onChange={(e) => setShareholder(i, { amount: e.target.value })} />
              </Field>
              <Field label={t("fieldMethod")} field={`sh_method_${i}`}>
                <input className="input" value={sh.method} onChange={(e) => setShareholder(i, { method: e.target.value })} />
              </Field>
              <Field label={t("fieldInvestType")} field={`sh_type_${i}`}>
                <input className="input" value={sh.type} onChange={(e) => setShareholder(i, { type: e.target.value })} />
              </Field>
              <Field label={t("fieldDate")} field={`sh_date_${i}`}>
                <input className="input" value={sh.date} placeholder="2020-01-01" onChange={(e) => setShareholder(i, { date: e.target.value })} />
              </Field>
            </div>
            <button
              className="icon-btn row-del"
              onClick={() =>
                setCard((c) => ({ ...c, shareholders: c.shareholders.filter((_, j) => j !== i) }))
              }
            >
              <Trash2 size={14} />
            </button>
          </div>
        ))}
        <button
          className="btn btn-secondary add-row"
          onClick={() =>
            setCard((c) => ({
              ...c,
              shareholders: [...c.shareholders, { name: "", ratio: "", amount: "", method: "", type: "", date: "" }],
            }))
          }
        >
          <Plus size={14} />
          {t("addShareholder")}
        </button>
      </section>

      <section id="sec-finance" className="editor-sec">
        <h3>{t("cardSectionFinance")}</h3>
        <div className="grid-2">
          <Field label={t("fieldRegCapital")} field="fin_reg">
            <input className="input mono" value={card.finance?.registered_capital ?? ""} onChange={(e) => setFinance({ registered_capital: e.target.value })} />
          </Field>
          <Field label={t("fieldPaidCapital")} field="fin_paid">
            <input className="input mono" value={card.finance?.paid_capital ?? ""} onChange={(e) => setFinance({ paid_capital: e.target.value })} />
          </Field>
        </div>
        <Field label={t("fieldAnnualReport")} field="fin_report">
          <input className="input" value={card.finance?.annual_report ?? ""} placeholder="2024 年度报告" onChange={(e) => setFinance({ annual_report: e.target.value })} />
        </Field>
      </section>

      <section id="sec-history" className="editor-sec">
        <h3>{t("cardSectionHistory")}</h3>
        {card.history.map((ch, i) => (
          <div className="row-card" key={i}>
            <div className="grid-2">
              <Field label={t("fieldDate")} field={`ch_date_${i}`}>
                <input className="input" value={ch.date} onChange={(e) => setChange(i, { date: e.target.value })} />
              </Field>
              <Field label={t("fieldChangeItem")} field={`ch_item_${i}`}>
                <input className="input" value={ch.item} onChange={(e) => setChange(i, { item: e.target.value })} />
              </Field>
              <Field label={t("fieldBefore")} field={`ch_before_${i}`}>
                <input className="input" value={ch.before} onChange={(e) => setChange(i, { before: e.target.value })} />
              </Field>
              <Field label={t("fieldAfter")} field={`ch_after_${i}`}>
                <input className="input" value={ch.after} onChange={(e) => setChange(i, { after: e.target.value })} />
              </Field>
            </div>
            <button className="icon-btn row-del" onClick={() => setCard((c) => ({ ...c, history: c.history.filter((_, j) => j !== i) }))}>
              <Trash2 size={14} />
            </button>
          </div>
        ))}
        <button
          className="btn btn-secondary add-row"
          onClick={() => setCard((c) => ({ ...c, history: [...c.history, { date: "", item: "", before: "", after: "" }] }))}
        >
          <Plus size={14} />
          {t("addChange")}
        </button>
      </section>

      <div className="editor-savebar">
        {dirty && <span className="dirty-dot" title={t("unsaved")} />}
        {!isNew && (
          <button className="btn btn-secondary" onClick={del}>
            <Trash2 size={14} />
            {t("delete")}
          </button>
        )}
        <button className="btn btn-primary" onClick={save}>
          {t("saveCard2")}
        </button>
      </div>
      </div>
    </div>
  );
}

function Field({
  label,
  required,
  error,
  field,
  children,
}: {
  label: string;
  required?: boolean;
  error?: string;
  field: string;
  children: React.ReactNode;
}) {
  return (
    <label className="field" data-field={field}>
      <span className="field-label">
        {label}
        {required && <span style={{ color: "var(--err)" }}> *</span>}
      </span>
      {children}
      {error && <span className="error-text">{error}</span>}
    </label>
  );
}