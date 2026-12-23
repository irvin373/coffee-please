import { describe, expect, it } from "vitest";
import {
  ANONYMIZED_HISTORY_RETENTION_DAYS,
  APP_TIMEZONE,
  DRINK_KEYS,
  GUEST_ACCESS_TTL_HOURS,
  ICE_LEVEL_LABELS_ES,
  ORDER_ITEM_STATUS_LABELS_ES,
  SERVICE_STATUS_LABELS_ES,
  SWEETNESS_LEVEL_LABELS_ES,
  canTransitionOrderItemStatus,
  deriveOrderProgress,
  type OrderActor,
  type OrderItemStatus,
} from "../index.js";

describe("@coffee-please/domain constants", () => {
  it("defines the 12 stable drink keys from docs/stack.md without duplicates", () => {
    expect(DRINK_KEYS).toHaveLength(13);
    expect(new Set(DRINK_KEYS).size).toBe(13);
    expect(DRINK_KEYS).toEqual([
      "latte",
      "espresso",
      "americano",
      "capuchino",
      "flat_white",
      "cold_brew",
      "dalgona",
      "frappe_pequeno",
      "milk_brew",
      "cold_brew_agua_con_gas",
      "cold_brew_soda_pomelo",
      "cold_brew_jugo_naranja",
      "viennese_coffee",
    ]);
  });

  it("exposes Spanish labels for options, statuses, and service state", () => {
    expect(SWEETNESS_LEVEL_LABELS_ES).toEqual({
      none: "Sin azúcar",
      low: "Poco",
      medium: "Medio",
      high: "Alto",
    });
    expect(ICE_LEVEL_LABELS_ES).toEqual({
      none: "Sin hielo",
      low: "Poco",
      normal: "Normal",
      extra: "Extra",
    });
    expect(ORDER_ITEM_STATUS_LABELS_ES).toEqual({
      received: "Recibido",
      preparing: "En preparación",
      ready: "Listo",
      cancelled: "Cancelado",
    });
    expect(SERVICE_STATUS_LABELS_ES).toEqual({
      open: "Abierto",
      closed: "Cerrado",
    });
  });

  it("pins the host timezone and retention windows from docs/data-model.md", () => {
    expect(APP_TIMEZONE).toBe("America/La_Paz");
    expect(GUEST_ACCESS_TTL_HOURS).toBe(24);
    expect(ANONYMIZED_HISTORY_RETENTION_DAYS).toBe(90);
  });
});

describe("canTransitionOrderItemStatus", () => {
  const cases: Array<[OrderItemStatus, OrderItemStatus, OrderActor, boolean]> = [
    ["received", "preparing", "host", true],
    ["received", "preparing", "guest", false],
    ["received", "cancelled", "host", true],
    ["received", "cancelled", "guest", true],
    ["received", "ready", "host", false],
    ["preparing", "ready", "host", true],
    ["preparing", "ready", "guest", false],
    ["preparing", "cancelled", "host", true],
    ["preparing", "cancelled", "guest", false],
    ["preparing", "received", "host", false],
    ["ready", "cancelled", "host", false],
    ["ready", "preparing", "host", false],
    ["cancelled", "received", "host", false],
    ["cancelled", "ready", "host", false],
  ];

  it.each(cases)(
    "transition %s -> %s by %s is %s",
    (from, to, actor, expected) => {
      expect(canTransitionOrderItemStatus(from, to, actor)).toBe(expected);
    },
  );
});

describe("deriveOrderProgress", () => {
  it("marks an order as cancelled when all items are cancelled", () => {
    expect(deriveOrderProgress(["cancelled", "cancelled"])).toEqual({
      state: "cancelled",
      readyCount: 0,
      activeCount: 0,
      totalCount: 2,
    });
  });

  it("marks an order as complete when all non-cancelled items are ready", () => {
    expect(deriveOrderProgress(["ready", "cancelled"])).toEqual({
      state: "complete",
      readyCount: 1,
      activeCount: 1,
      totalCount: 2,
    });
  });

  it("tracks partial readiness for multi-drink orders", () => {
    expect(deriveOrderProgress(["ready", "preparing", "received"])).toEqual({
      state: "in_progress",
      readyCount: 1,
      activeCount: 3,
      totalCount: 3,
    });
  });
});
