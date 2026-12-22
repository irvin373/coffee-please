import {
  ORDER_ITEM_STATUS_LABELS_ES,
  formatCustomizationSummaryEs,
  getRecipe,
} from "@coffee-please/domain";
import type { GuestOrderView } from "@coffee-please/server";
import {
  ActionButton,
  StatusBadge,
  createReadyDrinkAlertTracker,
  createSnapshotReconciler,
  playForegroundCue,
  subscribeRealtimeTopic,
  type RealtimeConnectionStatus,
  type RealtimePublicConfig,
  type RealtimeSubscriptionHandle,
} from "@coffee-please/ui";
import { useCallback, useEffect, useRef, useState } from "react";

type TrackingResponse =
  | { ok: true; order: GuestOrderView }
  | { ok: false; code: string; order?: GuestOrderView };

const ACCESS_DENIED = "No podemos mostrar este pedido desde este navegador.";
const UPDATE_FAILED = "No se pudo actualizar el pedido. Vuelve a intentarlo.";

export function GuestTracking({
  orderId,
  initialOrder,
  realtimeConfig,
}: {
  orderId: string;
  initialOrder?: GuestOrderView;
  realtimeConfig?: RealtimePublicConfig;
}) {
  const [order, setOrder] = useState(initialOrder);
  const [busy, setBusy] = useState(!initialOrder);
  const [error, setError] = useState<string>();
  const [readyAlert, setReadyAlert] = useState<string>();
  const [liveStatus, setLiveStatus] = useState<RealtimeConnectionStatus | undefined>(
    realtimeConfig ? "connecting" : undefined,
  );
  const active = useRef<AbortController | null>(null);
  const highestRevisionRef = useRef(initialOrder?.revision ?? -Infinity);
  const alertTrackerRef = useRef(createReadyDrinkAlertTracker(initialOrder));
  const subscriptionRef = useRef<RealtimeSubscriptionHandle | null>(null);
  const reconcilerRef = useRef<ReturnType<typeof createSnapshotReconciler<GuestOrderView>> | null>(null);

  const acceptOrder = useCallback((nextOrder: GuestOrderView) => {
    if (nextOrder.revision < highestRevisionRef.current) {
      return;
    }
    highestRevisionRef.current = nextOrder.revision;
    setOrder(nextOrder);
    const freshReady = alertTrackerRef.current.observe(nextOrder);
    if (freshReady.length > 0) {
      const names = freshReady.map((entry) => getRecipe(entry.recipeKey as GuestOrderView["items"][number]["recipeKey"]).labelEs);
      setReadyAlert(
        names.length === 1
          ? `Tu ${names[0]} está listo para retirar.`
          : `Tus bebidas están listas para retirar: ${names.join(", ")}.`,
      );
      playForegroundCue("ready");
    }
  }, []);

  const denyOrder = useCallback(() => {
    subscriptionRef.current?.stop();
    subscriptionRef.current = null;
    setOrder(undefined);
    setReadyAlert(undefined);
    setError(ACCESS_DENIED);
  }, []);

  async function updateOrder(itemId?: string) {
    if (!itemId && realtimeConfig && reconcilerRef.current) {
      await reconcilerRef.current.request();
      return;
    }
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
        acceptOrder(result.order);
      } else if (!result.ok && result.code === "STATE_TRANSITION_CONFLICT" && result.order?.id === orderId) {
        acceptOrder(result.order);
        setError("Esta bebida ya no se puede cancelar.");
      } else if (!result.ok && (result.code === "GUEST_ACCESS_DENIED" || result.code === "ORDER_ITEM_NOT_FOUND")) {
        denyOrder();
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
    highestRevisionRef.current = initialOrder?.revision ?? -Infinity;
    alertTrackerRef.current = createReadyDrinkAlertTracker(initialOrder);
    setReadyAlert(undefined);

    if (!realtimeConfig) {
      if (!initialOrder) void updateOrder();
      return () => {
        active.current?.abort();
        active.current = null;
      };
    }

    const path = `/api/guest/orders/${encodeURIComponent(orderId)}`;
    const reconciler = createSnapshotReconciler<GuestOrderView>({
      async read(signal) {
        setBusy(true);
        const response = await fetch(path, {
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
          signal,
        });
        const result: TrackingResponse = await response.json();
        if (response.ok && result.ok && result.order?.id === orderId) {
          return result.order;
        }
        if (!result.ok && (result.code === "GUEST_ACCESS_DENIED" || result.code === "ORDER_ITEM_NOT_FOUND")) {
          const deniedError = new Error(ACCESS_DENIED);
          deniedError.name = "GuestAccessDenied";
          throw deniedError;
        }
        throw new Error(UPDATE_FAILED);
      },
      accept(snapshot) {
        setError(undefined);
        setBusy(false);
        acceptOrder(snapshot);
      },
      onError(err) {
        setBusy(false);
        if (err instanceof Error && err.name === "GuestAccessDenied") {
          denyOrder();
          return;
        }
        setError(UPDATE_FAILED);
      },
    });
    reconcilerRef.current = reconciler;

    // Subscribe before fetching an authorized snapshot; join/error triggers reconciliation.
    const subscription = subscribeRealtimeTopic({
      publicConfig: realtimeConfig,
      topic: `coffee:order:${orderId.trim().toLowerCase()}`,
      credentialUrl: `/api/guest/orders/${encodeURIComponent(orderId)}/realtime`,
      onReconcile: () => {
        void reconciler.request();
      },
      onStatusChange: (status) => {
        setLiveStatus(status);
      },
      onCredentialDenied: () => {
        setLiveStatus("denied");
        void reconciler.request();
      },
    });
    subscriptionRef.current = subscription;

    return () => {
      subscription.stop();
      subscriptionRef.current = null;
      reconciler.stop();
      reconcilerRef.current = null;
      active.current?.abort();
      active.current = null;
    };
  }, [orderId, initialOrder, realtimeConfig, acceptOrder, denyOrder]);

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
      {readyAlert ? (
        <p
          data-testid="guest-ready-alert"
          role="status"
          aria-live="polite"
          className="rounded-xl border-2 border-[var(--cp-border)] bg-[var(--cp-status-open-bg)] px-3.5 py-2.5 text-sm font-bold text-[var(--cp-status-open-ink)]"
        >
          {readyAlert}
        </p>
      ) : null}
      {liveStatus === "stale" ? (
        <p data-testid="guest-live-status" role="status" className="text-xs font-semibold text-[var(--cp-ink-muted)]">
          Reconectando actualizaciones en vivo. Puedes usar Actualizar estado.
        </p>
      ) : liveStatus === "denied" ? (
        <p data-testid="guest-live-status" role="status" className="text-xs font-semibold text-[var(--cp-ink-muted)]">
          Actualizaciones en vivo no disponibles. Usa Actualizar estado.
        </p>
      ) : null}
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
