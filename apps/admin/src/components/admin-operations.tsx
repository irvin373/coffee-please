import {
  canTransitionOrderItemStatus,
  DRINK_KEYS,
  formatCustomizationSummaryEs,
  getRecipe,
  ORDER_ITEM_STATUS_LABELS_ES,
} from "@coffee-please/domain";
import type { HostOrderView } from "@coffee-please/server";
import { ActionButton, type ActionButtonProps, StatusBadge, SurfaceCard } from "@coffee-please/ui";
import type { OperationAction, OperationsSnapshot } from "./admin-operations-state";

const QUEUE_ACTIONS = [
  { toStatus: "preparing", label: "Preparar" },
  { toStatus: "ready", label: "Marcar listo" },
  { toStatus: "cancelled", label: "Cancelar bebida" },
] as const;

export function OperationButton({
  blocked,
  onClick,
  ...props
}: ActionButtonProps & { blocked: boolean }) {
  return (
    <ActionButton
      {...props}
      aria-disabled={blocked || undefined}
      className={`aria-disabled:cursor-not-allowed aria-disabled:opacity-60 ${props.className ?? ""}`}
      onClick={blocked ? undefined : onClick}
    />
  );
}

interface OperationControls {
  blocked: boolean;
  write: (action: OperationAction) => void;
}

export function ServiceControl({
  acceptingOrders,
  blocked,
  write,
}: OperationControls & { acceptingOrders: boolean }) {
  return (
    <SurfaceCard title="Servicio">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-xs">
          {acceptingOrders
            ? "El menú admite pedidos nuevos."
            : "El menú no admite pedidos nuevos. La cola sigue disponible."}
        </p>
        <OperationButton
          blocked={blocked}
          onClick={() => write({ action: "set-service", acceptingOrders: !acceptingOrders })}
        >
          {acceptingOrders ? "Cerrar servicio" : "Abrir servicio"}
        </OperationButton>
      </div>
    </SurfaceCard>
  );
}

export function DrinkAvailability({
  drinks,
  blocked,
  write,
}: OperationControls & { drinks: OperationsSnapshot["drinks"] }) {
  const availability = new Map(drinks.map(({ recipeKey, available }) => [recipeKey, available]));
  return (
    <SurfaceCard title="Disponibilidad">
      <p>Elige qué bebidas se pueden pedir del catálogo.</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {DRINK_KEYS.map((recipeKey) => {
          const available = availability.get(recipeKey);
          const label = getRecipe(recipeKey).labelEs;
          return (
            <OperationButton
              key={recipeKey}
              blocked={blocked || available === undefined}
              variant="secondary"
              className="w-full gap-2"
              aria-label={`Disponibilidad de ${label}`}
              aria-pressed={available}
              onClick={() => write({ action: "set-drink", recipeKey, available: !available })}
            >
              <span className="mr-auto text-left">{label}</span>
              <span className="text-xs font-medium" aria-hidden={available !== undefined}>
                {available === undefined ? "Sin datos" : available ? "Disponible" : "No disponible"}
              </span>
            </OperationButton>
          );
        })}
      </div>
    </SurfaceCard>
  );
}

export function OrderQueue({
  orders,
  blocked,
  write,
}: OperationControls & { orders: OperationsSnapshot["orders"] }) {
  return (
    <SurfaceCard title="Cola de bebidas">
      {orders.length === 0 ? <p>No hay bebidas en la cola.</p> : null}
      {orders.map((order) => (
        <OrderGroup key={order.id} order={order} blocked={blocked} write={write} />
      ))}
    </SurfaceCard>
  );
}

function OrderGroup({ order, blocked, write }: OperationControls & { order: HostOrderView }) {
  const reference = order.id.slice(0, 8);
  return (
    <article className="rounded-lg border border-[var(--cp-border)]">
      <h3 className="bg-[var(--cp-surface-subtle)] px-3 py-2 font-semibold text-[var(--cp-ink)]">
        {order.pickupName ? `Pedido de ${order.pickupName}` : `Pedido ${reference}`}
      </h3>
      <ul role="list" className="divide-y divide-[var(--cp-border-subtle)]">
        {order.items.map((item, index) => {
          const recipeLabel = getRecipe(item.recipeKey).labelEs;
          const actions = QUEUE_ACTIONS.filter(({ toStatus }) =>
            canTransitionOrderItemStatus(item.status, toStatus, "host"),
          );
          return (
            <li key={item.id} className="space-y-2 px-3 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-semibold text-[var(--cp-ink)]">{recipeLabel}</h4>
                <StatusBadge label={ORDER_ITEM_STATUS_LABELS_ES[item.status]} />
              </div>
              <p>{formatCustomizationSummaryEs(item.recipeKey, item.customization)}</p>
              {actions.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {actions.map(({ toStatus, label }) => (
                    <OperationButton
                      key={toStatus === "cancelled" ? "cancel" : "advance"}
                      blocked={blocked}
                      variant={toStatus === "cancelled" ? "secondary" : "primary"}
                      aria-label={`${label} ${recipeLabel}, bebida ${index + 1} del pedido ${reference}`}
                      onClick={() => write({
                        action: "transition-item",
                        orderId: order.id,
                        itemId: item.id,
                        expectedFromStatus: item.status,
                        toStatus,
                      })}
                    >
                      {label}
                    </OperationButton>
                  ))}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </article>
  );
}
