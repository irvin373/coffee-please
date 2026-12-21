import {
  ORDER_ITEM_STATUS_LABELS_ES,
  formatCustomizationSummaryEs,
  getRecipe,
} from "@coffee-please/domain";
import type { GuestOrderView } from "@coffee-please/server";
import { ActionButton, StatusBadge } from "@coffee-please/ui";
import { useEffect, useRef, useState } from "react";

type TrackingResponse =
  | { ok: true; order: GuestOrderView }
  | { ok: false; code: string; order?: GuestOrderView };

const ACCESS_DENIED = "No podemos mostrar este pedido desde este navegador.";
const UPDATE_FAILED = "No se pudo actualizar el pedido. Vuelve a intentarlo.";

export function GuestTracking({
  orderId,
  initialOrder,
}: {
  orderId: string;
  initialOrder?: GuestOrderView;
}) {
  const [order, setOrder] = useState(initialOrder);
  const [busy, setBusy] = useState(!initialOrder);
  const [error, setError] = useState<string>();
  const active = useRef<AbortController | null>(null);

  async function updateOrder(itemId?: string) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const path = `/api/guest/orders/${encodeURIComponent(orderId)}`;
    setBusy(true);
    setError(undefined);

    try {
      const response = await fetch(
        itemId ? `${path}/items/${encodeURIComponent(itemId)}/cancel` : path,
        {
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
          signal,
          ...(itemId ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          } : {}),
        },
      );
      const result: TrackingResponse = await response.json();
      if (signal.aborted) return;

      if (response.ok && result.ok && result.order?.id === orderId) {
        setOrder(result.order);
      } else if (!result.ok && result.code === "STATE_TRANSITION_CONFLICT" && result.order?.id === orderId) {
        setOrder(result.order);
        setError("Esta bebida ya no se puede cancelar.");
      } else if (!result.ok && (result.code === "GUEST_ACCESS_DENIED" || result.code === "ORDER_ITEM_NOT_FOUND")) {
        setOrder(undefined);
        setError(ACCESS_DENIED);
      } else {
        setError(UPDATE_FAILED);
      }
    } catch {
      if (!signal.aborted) setError(UPDATE_FAILED);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    if (!initialOrder) void updateOrder();
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [orderId, initialOrder]);

  return (
    <section aria-label="Seguimiento del pedido" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {order ? (
          <p className="min-w-0 wrap-anywhere text-sm text-[var(--cp-ink-muted)]">
            Nombre para retirar: <strong>{order.pickupName}</strong>
          </p>
        ) : null}
        <ActionButton variant="secondary" disabled={busy} onClick={() => void updateOrder()}>
          Actualizar estado
        </ActionButton>
      </div>
      {busy ? <p role="status" className="text-sm">Actualizando el pedido…</p> : null}
      {error ? <p role="alert" className="text-sm font-semibold">{error}</p> : null}
      {order ? (
        <ul role="list" className="m-0 list-none space-y-3 p-0">
          {order.items.map((item, index) => {
            const name = getRecipe(item.recipeKey).labelEs;
            return (
              <li
                key={item.id}
                className="space-y-2 rounded-[var(--cp-radius-card)] border-2 border-[var(--cp-border)] bg-[var(--cp-surface)] p-3.5 sm:p-4"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="cp-display-heading text-lg sm:text-xl">{name}</h2>
                  <StatusBadge
                    label={ORDER_ITEM_STATUS_LABELS_ES[item.status]}
                    tone={item.status === "cancelled" ? "closed" : "open"}
                  />
                </div>
                <p className="text-sm text-[var(--cp-ink-muted)]">
                  {formatCustomizationSummaryEs(item.recipeKey, item.customization)}
                </p>
                {item.status === "received" ? (
                  <ActionButton
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void updateOrder(item.id)}
                  >
                    Cancelar<span className="cp-visually-hidden">{` ${name} (bebida ${index + 1})`}</span>
                  </ActionButton>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
