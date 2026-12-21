import { Slot } from "@radix-ui/react-slot";
import type { ButtonHTMLAttributes } from "react";

export type ActionButtonVariant = "primary" | "secondary";

export interface ActionButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ActionButtonVariant;
  asChild?: boolean;
}

const VARIANT_CLASSES: Record<ActionButtonVariant, string> = {
  primary:
    "bg-[var(--cp-accent)] text-[var(--cp-accent-ink)] hover:bg-[var(--cp-accent-hover)] border-transparent",
  secondary:
    "bg-[var(--cp-surface)] text-[var(--cp-ink)] border-[var(--cp-border)] hover:bg-[var(--cp-surface-subtle)]",
};

export function ActionButton({
  variant = "primary",
  asChild = false,
  type = "button",
  className = "",
  ...props
}: ActionButtonProps) {
  const Comp = asChild ? Slot : "button";

  return (
    <Comp
      {...(asChild ? {} : { type })}
      className={`cp-action-button cp-focus-ring inline-flex items-center justify-center rounded-full border px-4 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50 ${VARIANT_CLASSES[variant]} ${className}`.trim()}
      {...props}
    />
  );
}
