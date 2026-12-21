import type { ReactNode } from "react";

export interface SurfaceCardProps {
  title?: string;
  headingLevel?: 2 | 3;
  children: ReactNode;
}

export function SurfaceCard({
  title,
  headingLevel = 2,
  children,
}: SurfaceCardProps) {
  const HeadingTag = headingLevel === 3 ? "h3" : "h2";

  return (
    <section className="rounded-[var(--cp-radius-card)] border border-[var(--cp-border)] bg-[var(--cp-surface)] p-4 shadow-xs">
      {title ? (
        <HeadingTag className="mb-2 text-base font-semibold text-[var(--cp-ink)]">
          {title}
        </HeadingTag>
      ) : null}
      <div className="space-y-2 text-sm text-[var(--cp-ink-muted)]">
        {children}
      </div>
    </section>
  );
}
