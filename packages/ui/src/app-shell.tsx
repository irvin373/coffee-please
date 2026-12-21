import type { ReactNode } from "react";

export interface AppShellProps {
  brand: string;
  subtitle: string;
  title: string;
  status?: ReactNode;
  footerText: string;
  density?: "playful" | "compact";
  children: ReactNode;
}

export function AppShell({
  brand,
  subtitle,
  title,
  status,
  footerText,
  density = "playful",
  children,
}: AppShellProps) {
  const maxWidthClass = density === "compact" ? "max-w-2xl" : "max-w-md";

  return (
    <div className="min-h-dvh bg-[var(--cp-bg)] text-[var(--cp-ink)]">
      <a
        href="#contenido-principal"
        className="cp-visually-hidden cp-skip-link"
      >
        Saltar al contenido principal
      </a>

      <div
        className={`mx-auto flex min-h-dvh w-full ${maxWidthClass} flex-col px-4 py-5`}
      >
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--cp-border)] pb-4">
          <div className="min-w-0">
            <p className="text-lg font-bold tracking-tight text-[var(--cp-ink)]">
              {brand}
            </p>
            <p className="text-sm text-[var(--cp-ink-muted)]">{subtitle}</p>
          </div>
          {status ? <div className="shrink-0">{status}</div> : null}
        </header>

        <main className="flex-1 py-6">
          <h1
            id="contenido-principal"
            tabIndex={-1}
            className="mb-4 text-2xl font-bold tracking-tight text-[var(--cp-ink)] focus:outline-none"
          >
            {title}
          </h1>
          <div className="space-y-4">{children}</div>
        </main>

        <footer className="border-t border-[var(--cp-border)] pt-4 text-xs text-[var(--cp-ink-muted)]">
          <p>{footerText}</p>
        </footer>
      </div>
    </div>
  );
}
