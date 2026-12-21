import type { OrderItemStatus } from "./constants.js";

export type OrderActor = "host" | "guest";

export type OrderProgressState = "in_progress" | "complete" | "cancelled";

export interface OrderProgressSummary {
  state: OrderProgressState;
  readyCount: number;
  activeCount: number;
  totalCount: number;
}

export function canTransitionOrderItemStatus(
  from: OrderItemStatus,
  to: OrderItemStatus,
  actor: OrderActor,
): boolean {
  if (from === "received" && to === "preparing") {
    return actor === "host";
  }
  if (from === "received" && to === "cancelled") {
    return actor === "host" || actor === "guest";
  }
  if (from === "preparing" && (to === "ready" || to === "cancelled")) {
    return actor === "host";
  }
  return false;
}

export function deriveOrderProgress(
  statuses: readonly OrderItemStatus[],
): OrderProgressSummary {
  const totalCount = statuses.length;
  let readyCount = 0;
  let activeCount = 0;

  for (const status of statuses) {
    if (status === "cancelled") {
      continue;
    }
    activeCount += 1;
    if (status === "ready") {
      readyCount += 1;
    }
  }

  if (activeCount === 0) {
    return {
      state: "cancelled",
      readyCount: 0,
      activeCount: 0,
      totalCount,
    };
  }

  if (readyCount === activeCount) {
    return {
      state: "complete",
      readyCount,
      activeCount,
      totalCount,
    };
  }

  return {
    state: "in_progress",
    readyCount,
    activeCount,
    totalCount,
  };
}
