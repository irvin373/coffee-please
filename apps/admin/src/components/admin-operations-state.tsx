import { useCallback, useEffect, useRef, useState } from "react";
import type { DrinkKey, OrderItemStatus } from "@coffee-please/domain";
import type { HostOrderView } from "@coffee-please/server";
import {
  createNewOrderAlertTracker,
  playForegroundCue,
  subscribeRealtimeTopic,
  type RealtimeConnectionStatus,
  type RealtimePublicConfig,
  type RealtimeSubscriptionHandle,
} from "@coffee-please/ui";

export interface OperationsSnapshot {
  ok: true;
  service: { acceptingOrders: boolean; revision: number };
  drinks: readonly { recipeKey: DrinkKey; available: boolean }[];
  orders: readonly HostOrderView[];
}

export type OperationAction =
  | { action: "set-service"; acceptingOrders: boolean }
  | { action: "set-drink"; recipeKey: DrinkKey; available: boolean }
  | {
      action: "transition-item";
      orderId: string;
      itemId: string;
      expectedFromStatus: OrderItemStatus;
      toStatus: OrderItemStatus;
    };

type OperationFailure = { ok: false; code: string };

const OPERATIONS_URL = "/api/admin/operations";
const CONFLICT = "El estado de la bebida cambió antes de aplicar la acción.";
const READ_FAILED = "No se pudo actualizar el panel. Vuelve a intentarlo.";
const WRITE_FAILED = "No se pudo guardar el cambio. Actualiza el panel antes de intentarlo de nuevo.";

export function useAdminOperations(realtimeConfig?: RealtimePublicConfig) {
  const [snapshot, setSnapshot] = useState<OperationsSnapshot | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [liveStatus, setLiveStatus] = useState<RealtimeConnectionStatus | undefined>(
    realtimeConfig ? "connecting" : undefined,
  );
  const [newOrderAlert, setNewOrderAlert] = useState<string>();
  const activeRequest = useRef<AbortController | null>(null);
  const subscriptionRef = useRef<RealtimeSubscriptionHandle | null>(null);
  const pendingReconcileRef = useRef(false);
  const signedOutRef = useRef(false);
  const highestServiceRevisionRef = useRef(-Infinity);
  const highestOrderRevisionsRef = useRef(new Map<string, number>());
  const newOrderTrackerRef = useRef(createNewOrderAlertTracker());

  const run = useCallback(async (action?: OperationAction) => {
    // Keep this lock through the follow-up read, including clicks before React re-renders.
    if (activeRequest.current) {
      if (!action) {
        pendingReconcileRef.current = true;
      }
      return;
    }

    const controller = new AbortController();
    activeRequest.current = controller;
    const { signal } = controller;
    setBusy(true);
    setMessage("");

    function clearSession() {
      signedOutRef.current = true;
      pendingReconcileRef.current = false;
      highestOrderRevisionsRef.current.clear();
      subscriptionRef.current?.stop();
      subscriptionRef.current = null;
      setSnapshot(null);
      setNewOrderAlert(undefined);
      setSignedOut(true);
    }

    let writePending = action !== undefined;
    let conflict = false;

    try {
      if (action) {
        const response = await fetch(OPERATIONS_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(action),
          signal,
        });
        if (signal.aborted) return;
        if (response.status === 401) {
          clearSession();
          return;
        }

        const body: { ok: true } | OperationFailure = await response.json();
        if (signal.aborted) return;
        conflict =
          response.status === 409 && body?.ok === false && body.code === "STATE_TRANSITION_CONFLICT";
        if (!conflict && (!response.ok || body?.ok !== true)) {
          throw new Error("Admin operation was not confirmed");
        }
        writePending = false;
      }

      const response = await fetch(OPERATIONS_URL, {
        method: "GET",
        cache: "no-store",
        signal,
      });
      if (signal.aborted) return;
      if (response.status === 401) {
        clearSession();
        return;
      }

      const body: OperationsSnapshot | OperationFailure = await response.json();
      if (signal.aborted) return;
      if (!response.ok || body?.ok !== true) {
        throw new Error("Admin snapshot was not confirmed");
      }

      const hasRegressedOrder = body.orders.some(
        (order) => order.revision < (highestOrderRevisionsRef.current.get(order.id) ?? -Infinity),
      );
      if (body.service.revision >= highestServiceRevisionRef.current && !hasRegressedOrder) {
        highestServiceRevisionRef.current = body.service.revision;
        for (const order of body.orders) {
          highestOrderRevisionsRef.current.set(order.id, order.revision);
        }
        setSnapshot(body);
        const arrived = newOrderTrackerRef.current.observe(body.orders);
        if (arrived.length > 0) {
          setNewOrderAlert(
            arrived.length === 1
              ? "Nuevo pedido recibido en la cola."
              : `${arrived.length} nuevos pedidos recibidos en la cola.`,
          );
          playForegroundCue("new-order");
        }
      }
      setNeedsRefresh(false);
      if (conflict) setMessage(`${CONFLICT} El panel se actualizó.`);
    } catch {
      if (signal.aborted) return;
      setNeedsRefresh(true);
      setMessage(
        writePending ? WRITE_FAILED : conflict ? `${CONFLICT} ${READ_FAILED}` : READ_FAILED,
      );
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        setBusy(false);
        if (pendingReconcileRef.current && !signedOutRef.current && !signal.aborted) {
          pendingReconcileRef.current = false;
          void run();
        }
      }
    }
  }, []);

  useEffect(() => {
    signedOutRef.current = false;
    pendingReconcileRef.current = false;
    highestServiceRevisionRef.current = -Infinity;
    highestOrderRevisionsRef.current.clear();
    newOrderTrackerRef.current = createNewOrderAlertTracker();

    // Subscribe before fetching an authorized snapshot when Realtime is configured.
    if (realtimeConfig) {
      const subscription = subscribeRealtimeTopic({
        publicConfig: realtimeConfig,
        topic: "coffee:host",
        credentialUrl: "/api/admin/realtime",
        onReconcile: () => {
          void run();
        },
        onStatusChange: (status) => {
          setLiveStatus(status);
        },
        onCredentialDenied: () => {
          setLiveStatus("denied");
          void run();
        },
      });
      subscriptionRef.current = subscription;
    } else {
      void run();
    }

    return () => {
      subscriptionRef.current?.stop();
      subscriptionRef.current = null;
      pendingReconcileRef.current = false;
      activeRequest.current?.abort();
      activeRequest.current = null;
    };
  }, [run, realtimeConfig]);

  return { snapshot, signedOut, busy, message, needsRefresh, liveStatus, newOrderAlert, run };
}
