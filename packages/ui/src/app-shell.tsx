import type { ReactNode } from "react";

export interface AppShellProps {
  brand: string;
  subtitle: string;
  title: string;
  status?: ReactNode;
  headerAction?: ReactNode;
  wordmark?: boolean;
  footerText: string;
  density?: "playful" | "compact";
  children: ReactNode;
}

export function AppShell({
  brand,
  subtitle,
  title,
  status,
  headerAction,
  wordmark = false,
  footerText,
  density = "playful",
  children,
}: AppShellProps) {
  const maxWidthClass =
    density === "compact" ? "max-w-2xl" : "max-w-md lg:max-w-4xl";

  return (
    <div className="min-h-dvh bg-[var(--cp-bg)] text-[var(--cp-ink)]">
      <a
        href="#contenido-principal"
        className="cp-visually-hidden cp-skip-link"
      >
        Saltar al contenido principal
      </a>

      <div
        className={`mx-auto flex min-h-dvh w-full ${maxWidthClass} flex-col px-3.5 py-4 sm:px-5`}
      >
        <header className="flex flex-wrap items-center justify-between gap-2.5 border-b-2 border-[var(--cp-border)] pb-3.5">
          <div className="min-w-0">
            {wordmark ? (
              <p className="cp-wordmark pb-1.5" aria-label={brand}>
                Coffee
                <br />
                Please
              </p>
            ) : (
              <p className="text-lg font-bold tracking-tight text-[var(--cp-ink)]">
                {brand}
              </p>
            )}
            <p className="mt-1 text-xs font-medium text-[var(--cp-ink-muted)] sm:text-sm">
              {subtitle}
            </p>
          </div>
          {status || headerAction ? (
            <div className="flex flex-wrap items-center gap-2">
              {status ? <div className="shrink-0">{status}</div> : null}
              {headerAction ? <div className="shrink-0">{headerAction}</div> : null}
            </div>
          ) : null}
        </header>

        <main className="flex-1 py-5">
          <h1
            id="contenido-principal"
            tabIndex={-1}
            className="cp-display-heading mb-4 text-2xl text-[var(--cp-ink)] focus:outline-none sm:text-3xl"
          >
            {title}
          </h1>
          <div className="space-y-4">{children}</div>
        </main>

        <footer className="border-t border-[var(--cp-border-subtle)] pt-3.5 text-xs text-[var(--cp-ink-muted)]">
          <p>{footerText}</p>
        </footer>
      </div>
    </div>
  );
}
