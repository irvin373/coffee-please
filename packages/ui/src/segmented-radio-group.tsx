"use client";

export interface SegmentedRadioOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

export interface SegmentedRadioGroupProps<T extends string> {
  name: string;
  legend: string;
  hideLegend?: boolean;
  value: T;
  options: readonly SegmentedRadioOption<T>[];
  onChange: (nextValue: T) => void;
  columns?: "two" | "two-to-four";
  emphasis?: "primary" | "secondary";
}

export function SegmentedRadioGroup<T extends string>({
  name,
  legend,
  hideLegend = false,
  value,
  options,
  onChange,
  columns = "two-to-four",
  emphasis = "secondary",
}: SegmentedRadioGroupProps<T>) {
  const gridClass =
    columns === "two"
      ? "grid grid-cols-2 gap-1.5"
      : "grid grid-cols-2 gap-1.5 sm:grid-cols-4";

  return (
    <fieldset className="m-0 min-w-0 border-0 p-0">
      <legend
        className={
          hideLegend
            ? "cp-visually-hidden"
            : "mb-1.5 px-0 text-sm font-bold text-[var(--cp-ink)]"
        }
      >
        {legend}
      </legend>
      <div className={gridClass}>
        {options.map((option) => {
          const isSelected = option.value === value;
          const activeClasses =
            emphasis === "primary"
              ? "bg-[var(--cp-ink)] text-[var(--cp-surface)] border-[var(--cp-ink)] font-bold"
              : "bg-[var(--cp-surface-subtle)] text-[var(--cp-ink)] border-[var(--cp-ink)] font-bold";
          const inactiveClasses =
            "bg-[var(--cp-surface)] text-[var(--cp-ink)] border-[var(--cp-border-subtle)] hover:bg-[var(--cp-surface-subtle)]/60 font-semibold";

          return (
            <label
              key={option.value}
              className={`cp-choice-label inline-flex items-center justify-center gap-1 rounded-2xl border-2 px-2.5 py-2 text-center text-sm leading-tight ${
                isSelected ? activeClasses : inactiveClasses
              }`}
            >
              <input
                type="radio"
                name={name}
                value={option.value}
                checked={isSelected}
                onChange={() => onChange(option.value)}
                className="cp-visually-hidden"
              />
              {isSelected ? (
                <span aria-hidden="true" className="shrink-0 font-extrabold">
                  ✓
                </span>
              ) : null}
              <span>{option.label}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
