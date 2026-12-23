import {
  deriveOrderProgress,
  type DrinkCustomization,
  type DrinkKey,
  type IceLevel,
  type OrderItemStatus,
  type OrderProgressSummary,
  type SweetnessLevel,
} from "@coffee-please/domain";

export interface StoredOrderItemView {
  readonly id: string;
  readonly orderId: string;
  readonly position: number;
  readonly recipeKey: DrinkKey;
  readonly customization: Readonly<DrinkCustomization>;
  readonly status: OrderItemStatus;
  readonly startedAt: string | null;
  readonly readyAt: string | null;
  readonly cancelledAt: string | null;
}

export interface GuestOrderView {
  readonly id: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revision: number;
  readonly pickupName: string;
  readonly items: readonly StoredOrderItemView[];
  readonly progress: OrderProgressSummary;
}

export interface HostOrderView {
  readonly id: string;
  readonly createdAt: string;
  readonly revision: number;
  readonly pickupName: string | null;
  readonly items: readonly StoredOrderItemView[];
  readonly progress: OrderProgressSummary;
}

export interface RawOrderItemRow {
  readonly id: string;
  readonly order_id: string;
  readonly position: number;
  readonly recipe_key: DrinkKey;
  readonly sweetness: SweetnessLevel;
  readonly ice: IceLevel;
  readonly extra_shot: boolean;
  readonly ice_cream?: "chocolate" | "vanilla" | null;
  readonly status: OrderItemStatus;
  readonly started_at: Date | string | null;
  readonly ready_at: Date | string | null;
  readonly cancelled_at: Date | string | null;
}

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function toIsoUtcString(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return new Date(value).toISOString();
}

export function toOptionalIsoUtcString(
  value: Date | string | null | undefined,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toIsoUtcString(value);
}

export function mapOrderItemRow(row: RawOrderItemRow): StoredOrderItemView {
  return {
    id: row.id,
    orderId: row.order_id,
    position: Number(row.position),
    recipeKey: row.recipe_key,
    customization: {
      sweetness: row.sweetness,
      ice: row.ice,
      extraShot: Boolean(row.extra_shot),
      ...(row.ice_cream ? { iceCream: row.ice_cream } : {}),
    },
    status: row.status,
    startedAt: toOptionalIsoUtcString(row.started_at),
    readyAt: toOptionalIsoUtcString(row.ready_at),
    cancelledAt: toOptionalIsoUtcString(row.cancelled_at),
  };
}

export function buildGuestOrderView(params: {
  readonly id: string;
  readonly createdAt: Date | string;
  readonly expiresAt: Date | string;
  readonly revision: number;
  readonly pickupName: string;
  readonly itemRows: readonly RawOrderItemRow[];
}): GuestOrderView {
  const items = params.itemRows.map(mapOrderItemRow);
  return {
    id: params.id,
    createdAt: toIsoUtcString(params.createdAt),
    expiresAt: toIsoUtcString(params.expiresAt),
    revision: Number(params.revision),
    pickupName: params.pickupName,
    items,
    progress: deriveOrderProgress(items.map((item) => item.status)),
  };
}

export function buildHostOrderView(params: {
  readonly id: string;
  readonly createdAt: Date | string;
  readonly revision: number;
  readonly pickupName: string | null;
  readonly itemRows: readonly RawOrderItemRow[];
}): HostOrderView {
  const items = params.itemRows.map(mapOrderItemRow);
  return {
    id: params.id,
    createdAt: toIsoUtcString(params.createdAt),
    revision: Number(params.revision),
    pickupName: params.pickupName,
    items,
    progress: deriveOrderProgress(items.map((item) => item.status)),
  };
}
