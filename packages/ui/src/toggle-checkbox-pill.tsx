"use client";

export interface ToggleCheckboxPillProps {
  label: string;
  checked: boolean;
  onChange: (nextChecked: boolean) => void;
}

export function ToggleCheckboxPill({
  label,
  checked,
  onChange,
}: ToggleCheckboxPillProps) {
  return (
    <label
      className={`cp-choice-label inline-flex w-full items-center justify-center gap-1.5 rounded-2xl border-2 px-4 py-2 text-sm ${
        checked
          ? "border-[var(--cp-ink)] bg-[var(--cp-surface-subtle)] font-bold text-[var(--cp-ink)]"
          : "border-[var(--cp-border-subtle)] bg-[var(--cp-surface)] font-semibold text-[var(--cp-ink)] hover:bg-[var(--cp-surface-subtle)]/60"
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="cp-visually-hidden"
      />
      {checked ? (
        <span aria-hidden="true" className="shrink-0 font-extrabold">
          ✓
        </span>
      ) : (
        <span aria-hidden="true" className="shrink-0 font-bold">
          +
        </span>
      )}
      <span>{label}</span>
    </label>
  );
}
