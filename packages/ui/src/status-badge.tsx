export type StatusBadgeTone = "open" | "closed" | "info";

export interface StatusBadgeProps {
  label: string;
  tone?: StatusBadgeTone;
}

const TONE_CLASSES: Record<StatusBadgeTone, string> = {
  open: "bg-[var(--cp-status-open-bg)] text-[var(--cp-status-open-ink)] border-[var(--cp-status-open-ink)]/20",
  closed:
    "bg-[var(--cp-status-closed-bg)] text-[var(--cp-status-closed-ink)] border-[var(--cp-status-closed-ink)]/20",
  info: "bg-[var(--cp-status-info-bg)] text-[var(--cp-status-info-ink)] border-[var(--cp-border)]",
};

export function StatusBadge({ label, tone = "info" }: StatusBadgeProps) {
  return (
    <span
      className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-semibold ${TONE_CLASSES[tone]}`}
    >
      <span
        aria-hidden="true"
        className="inline-block h-2 w-2 rounded-full bg-current"
      />
      <span>{label}</span>
    </span>
  );
}
