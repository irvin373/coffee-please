export const APP_TIMEZONE = "America/La_Paz" as const;
export const GUEST_ACCESS_TTL_HOURS = 24 as const;
export const ANONYMIZED_HISTORY_RETENTION_DAYS = 90 as const;

export const DRINK_KEYS = [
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
] as const;

export type DrinkKey = (typeof DRINK_KEYS)[number];

export const SWEETNESS_LEVELS = ["none", "low", "medium", "high"] as const;
export type SweetnessLevel = (typeof SWEETNESS_LEVELS)[number];

export const SWEETNESS_LEVEL_LABELS_ES: Record<SweetnessLevel, string> = {
  none: "Sin azúcar",
  low: "Poco",
  medium: "Medio",
  high: "Alto",
};

export const ICE_LEVELS = ["none", "low", "normal", "extra"] as const;
export type IceLevel = (typeof ICE_LEVELS)[number];

export const ICE_LEVEL_LABELS_ES: Record<IceLevel, string> = {
  none: "Sin hielo",
  low: "Poco",
  normal: "Normal",
  extra: "Extra",
};

export const ORDER_ITEM_STATUSES = [
  "received",
  "preparing",
  "ready",
  "cancelled",
] as const;
export type OrderItemStatus = (typeof ORDER_ITEM_STATUSES)[number];

export const ORDER_ITEM_STATUS_LABELS_ES: Record<OrderItemStatus, string> = {
  received: "Recibido",
  preparing: "En preparación",
  ready: "Listo",
  cancelled: "Cancelado",
};

export type ServiceStatus = "open" | "closed";

export const SERVICE_STATUS_LABELS_ES: Record<ServiceStatus, string> = {
  open: "Abierto",
  closed: "Cerrado",
};

export type AppTarget = "guest" | "admin";
