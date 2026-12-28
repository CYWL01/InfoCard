import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";

export type SelectOption = { value: string; label: string };

type SelectFieldProps = {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  className?: string;
  ariaLabel?: string;
  disabled?: boolean;
  variant?: "standard" | "annot";
};

export default function SelectField({
  value,
  options,
  onChange,
  className = "",
  ariaLabel,
  disabled = false,
  variant = "standard",
}: SelectFieldProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(Math.max(0, options.findIndex((option) => option.value === value)));
  const [rect, setRect] = useState<DOMRect | null>(null);
  const selected = options.find((option) => option.value === value) ?? options[0];

  const close = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const openMenu = (index = Math.max(0, options.findIndex((option) => option.value === value))) => {
    if (disabled || options.length === 0) return;
    const trigger = triggerRef.current;
    if (!trigger) return;
    setRect(trigger.getBoundingClientRect());
    setActiveIndex(index);
    setOpen(true);
  };

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const update = () => setRect(triggerRef.current?.getBoundingClientRect() ?? null);
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) close();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (open) optionRefs.current[activeIndex]?.focus();
  }, [open, activeIndex]);

  const choose = (option: SelectOption) => {
    onChange(option.value);
    close(true);
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openMenu();
    } else if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      open ? close() : openMenu();
    }
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let next = activeIndex;
    if (event.key === "ArrowDown") next = (activeIndex + 1) % options.length;
    else if (event.key === "ArrowUp") next = (activeIndex - 1 + options.length) % options.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = options.length - 1;
    else if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (options[activeIndex]) choose(options[activeIndex]);
      return;
    } else return;
    event.preventDefault();
    setActiveIndex(next);
    optionRefs.current[next]?.focus();
  };

  const menu = open && rect && createPortal(
    <div
      ref={menuRef}
      className={`select-field-menu select-field-menu--${variant}`}
      role="listbox"
      aria-label={ariaLabel}
      style={{
        position: "fixed",
        left: Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(rect.width, 180) - 8)),
        top: rect.bottom + Math.min(240, options.length * 36 + 8) > window.innerHeight - 8
          ? Math.max(8, rect.top - Math.min(240, options.length * 36 + 8) - 4)
          : rect.bottom + 4,
        minWidth: rect.width,
        maxWidth: `calc(100vw - 16px)`,
        maxHeight: Math.min(240, window.innerHeight - 16),
      }}
      onKeyDown={handleMenuKeyDown}
    >
      {options.map((option, index) => (
        <button
          key={option.value}
          ref={(node) => { optionRefs.current[index] = node; }}
          type="button"
          role="option"
          aria-selected={option.value === value}
          className={`select-field-option${option.value === value ? " is-selected" : ""}`}
          onMouseEnter={() => setActiveIndex(index)}
          onClick={() => choose(option)}
        >
          <span>{option.label}</span>
          {option.value === value && <span className="select-field-check" aria-hidden="true">✓</span>}
        </button>
      ))}
    </div>,
    document.body,
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`select-field-trigger ${className}`.trim()}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => open ? close() : openMenu()}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="select-field-value">{selected?.label ?? ""}</span>
        <svg className="select-field-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
      </button>
      {menu}
    </>
  );
}
