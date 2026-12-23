import {
  GUEST_ACCESS_TTL_HOURS,
  type DrinkKey,
  type OrderItemStatus,
} from "./constants.js";
import {
  RECIPES,
  validateDrinkCustomization,
  type DrinkCustomization,
} from "./recipes.js";

export const GUEST_ACCESS_TTL_MS = GUEST_ACCESS_TTL_HOURS * 60 * 60 * 1000;
export const PICKUP_NAME_MAX_LENGTH = 80 as const;
export const MIN_SUBMISSION_KEY_LENGTH = 16 as const;
export const MAX_SUBMISSION_KEY_LENGTH = 256 as const;
export const MAX_ORDER_ITEMS = 24 as const;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const SUBMISSION_KEY_PATTERN = /^[\x21-\x7E]{16,256}$/;

export interface OrderCheckoutItemInput {
  readonly recipeKey: DrinkKey;
  readonly customization: DrinkCustomization;
}

export interface OrderCheckoutInput {
  readonly pickupName: string;
  readonly items: readonly OrderCheckoutItemInput[];
}

export interface NormalizedOrderCheckoutItem {
  readonly recipeKey: DrinkKey;
  readonly customization: Readonly<DrinkCustomization>;
}

export interface NormalizedOrderCheckout {
  readonly pickupName: string;
  readonly items: readonly NormalizedOrderCheckoutItem[];
}

export type PickupNameValidationResult =
  | { readonly valid: true; readonly normalizedName: string }
  | {
      readonly valid: false;
      readonly code: "INVALID_PICKUP_NAME";
      readonly reason: string;
    };

export type SubmissionKeyValidationResult =
  | { readonly valid: true; readonly normalizedKey: string }
  | {
      readonly valid: false;
      readonly code: "INVALID_SUBMISSION_KEY";
      readonly reason: string;
    };

export type OrderCheckoutValidationErrorCode =
  | "INVALID_PICKUP_NAME"
  | "EMPTY_ORDER"
  | "TOO_MANY_ITEMS"
  | "UNKNOWN_RECIPE"
  | "INVALID_CUSTOMIZATION";

export type OrderCheckoutValidationResult =
  | { readonly valid: true; readonly value: NormalizedOrderCheckout }
  | {
      readonly valid: false;
      readonly code: OrderCheckoutValidationErrorCode;
      readonly reason: string;
      readonly itemIndex?: number;
    };

export interface OrderItemTimestampRecord {
  readonly status: OrderItemStatus;
  readonly startedAt: Date | null;
  readonly readyAt: Date | null;
  readonly cancelledAt: Date | null;
}

export interface GuestAccessWindow {
  readonly expiresAt: Date;
  readonly revokedAt?: Date | null;
}

export function validatePickupName(rawName: string): PickupNameValidationResult {
  if (typeof rawName !== "string") {
    return {
      valid: false,
      code: "INVALID_PICKUP_NAME",
      reason: "Pickup name must be a string.",
    };
  }

  if (CONTROL_CHAR_PATTERN.test(rawName)) {
    return {
      valid: false,
      code: "INVALID_PICKUP_NAME",
      reason: "Pickup name cannot contain control characters.",
    };
  }

  const normalizedName = rawName.trim();
  if (normalizedName.length === 0) {
    return {
      valid: false,
      code: "INVALID_PICKUP_NAME",
      reason: "Pickup name cannot be empty.",
    };
  }

  if (normalizedName.length > PICKUP_NAME_MAX_LENGTH) {
    return {
      valid: false,
      code: "INVALID_PICKUP_NAME",
      reason: `Pickup name cannot exceed ${PICKUP_NAME_MAX_LENGTH} characters.`,
    };
  }

  return { valid: true, normalizedName };
}

export function validateSubmissionKey(
  rawKey: string,
): SubmissionKeyValidationResult {
  if (typeof rawKey !== "string") {
    return {
      valid: false,
      code: "INVALID_SUBMISSION_KEY",
      reason: "Submission key must be a string.",
    };
  }

  const normalizedKey = rawKey.trim();
  if (
    normalizedKey.length < MIN_SUBMISSION_KEY_LENGTH ||
    normalizedKey.length > MAX_SUBMISSION_KEY_LENGTH ||
    !SUBMISSION_KEY_PATTERN.test(normalizedKey)
  ) {
    return {
      valid: false,
      code: "INVALID_SUBMISSION_KEY",
      reason: `Submission key must be ${MIN_SUBMISSION_KEY_LENGTH}-${MAX_SUBMISSION_KEY_LENGTH} printable non-whitespace ASCII characters.`,
    };
  }

  return { valid: true, normalizedKey };
}

export function validateOrderCheckoutInput(
  input: OrderCheckoutInput,
): OrderCheckoutValidationResult {
  const nameResult = validatePickupName(input.pickupName);
  if (!nameResult.valid) {
    return nameResult;
  }

  if (!Array.isArray(input.items) || input.items.length === 0) {
    return {
      valid: false,
      code: "EMPTY_ORDER",
      reason: "Order must include at least one drink.",
    };
  }

  if (input.items.length > MAX_ORDER_ITEMS) {
    return {
      valid: false,
      code: "TOO_MANY_ITEMS",
      reason: `Order cannot exceed ${MAX_ORDER_ITEMS} drinks.`,
    };
  }

  const normalizedItems: NormalizedOrderCheckoutItem[] = [];

  for (let index = 0; index < input.items.length; index += 1) {
    const item = input.items[index];
    if (!item || !Object.hasOwn(RECIPES, item.recipeKey)) {
      return {
        valid: false,
        code: "UNKNOWN_RECIPE",
        reason: "Unknown drink recipe key.",
        itemIndex: index,
      };
    }

    const customizationCheck = validateDrinkCustomization(
      item.recipeKey,
      item.customization,
    );
    if (!customizationCheck.valid) {
      return {
        valid: false,
        code: "INVALID_CUSTOMIZATION",
        reason: customizationCheck.reason,
        itemIndex: index,
      };
    }

    normalizedItems.push({
      recipeKey: item.recipeKey,
      customization: {
        sweetness: item.customization.sweetness,
        ice: item.customization.ice,
        extraShot: item.customization.extraShot,
        ...(item.customization.iceCream ? { iceCream: item.customization.iceCream } : {}),
      },
    });
  }

  return {
    valid: true,
    value: {
      pickupName: nameResult.normalizedName,
      items: normalizedItems,
    },
  };
}

export function getSortedDistinctRecipeKeys(
  items: readonly Pick<OrderCheckoutItemInput, "recipeKey">[],
): readonly DrinkKey[] {
  const distinct = new Set<DrinkKey>();
  for (const item of items) {
    distinct.add(item.recipeKey);
  }
  return [...distinct].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

export function serializeCanonicalCheckoutPayload(
  checkout: NormalizedOrderCheckout,
): string {
  return JSON.stringify({
    pickupName: checkout.pickupName,
    items: checkout.items.map((item) => ({
      recipeKey: item.recipeKey,
      sweetness: item.customization.sweetness,
      ice: item.customization.ice,
      extraShot: item.customization.extraShot,
      ...(item.customization.iceCream ? { iceCream: item.customization.iceCream } : {}),
    })),
  });
}

export function computeGuestAccessExpiresAt(createdAt: Date): Date {
  return new Date(createdAt.getTime() + GUEST_ACCESS_TTL_MS);
}

export function isGuestAccessActive(
  accessWindow: GuestAccessWindow,
  clock: () => Date = () => new Date(),
): boolean {
  if (accessWindow.revokedAt != null) {
    return false;
  }
  return clock().getTime() < accessWindow.expiresAt.getTime();
}

export function validateOrderItemTimestamps(
  record: OrderItemTimestampRecord,
): boolean {
  const { status, startedAt, readyAt, cancelledAt } = record;

  switch (status) {
    case "received":
      return startedAt === null && readyAt === null && cancelledAt === null;
    case "preparing":
      return startedAt !== null && readyAt === null && cancelledAt === null;
    case "ready":
      return (
        startedAt !== null &&
        readyAt !== null &&
        cancelledAt === null &&
        readyAt.getTime() >= startedAt.getTime()
      );
    case "cancelled":
      return (
        cancelledAt !== null &&
        readyAt === null &&
        (startedAt === null || cancelledAt.getTime() >= startedAt.getTime())
      );
    default:
      return false;
  }
}
