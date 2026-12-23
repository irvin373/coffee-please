import { randomUUID } from "node:crypto";
import {
  serializeCanonicalCheckoutPayload,
  validateOrderCheckoutInput,
  validateSubmissionKey,
  type DrinkKey,
  type OrderCheckoutItemInput,
  type OrderCheckoutValidationErrorCode,
  type OrderItemStatus,
} from "@coffee-please/domain";
import { assertServerOnly } from "./boundary.js";
import {
  deriveCanonicalPayloadDigest,
  deriveOrderBearerToken,
  deriveOrderSubmissionDigest,
  deriveOrderTokenDigest,
} from "./crypto.js";
import type { SqlDatabase, SqlQueryExecutor } from "./db.js";
import {
  UUID_PATTERN,
  buildGuestOrderView,
  type GuestOrderView,
  type RawOrderItemRow,
} from "./order-types.js";

export interface GuestTokenConfig {
  readonly orderTokenSecret: string;
}

export interface GuestSubmitOrderInput {
  readonly submissionKey: string;
  readonly pickupName: string;
  readonly items: readonly OrderCheckoutItemInput[];
}

export interface GuestOrderCredentials {
  readonly orderId: string;
  readonly orderToken: string;
}

export interface GuestCancelOrderItemInput extends GuestOrderCredentials {
  readonly itemId: string;
}

export type SubmitGuestOrderResult =
  | {
      readonly ok: true;
      readonly created: boolean;
      readonly orderToken: string;
      readonly order: GuestOrderView;
    }
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_SUBMISSION_KEY"
        | OrderCheckoutValidationErrorCode
        | "SERVICE_CLOSED"
        | "SUBMISSION_PAYLOAD_CONFLICT"
        | "ORDER_ACCESS_EXPIRED"
        | "ORDER_ACCESS_REVOKED";
      readonly reason?: string;
    }
  | {
      readonly ok: false;
      readonly code: "DRINKS_UNAVAILABLE";
      readonly unavailableRecipeKeys: readonly DrinkKey[];
    };

export type GetGuestOrderResult =
  | {
      readonly ok: true;
      readonly order: GuestOrderView;
    }
  | {
      readonly ok: false;
      readonly code: "GUEST_ACCESS_DENIED";
    };

export type CancelGuestOrderItemResult =
  | {
      readonly ok: true;
      readonly cancelledItemId: string;
      readonly order: GuestOrderView;
    }
  | {
      readonly ok: false;
      readonly code: "GUEST_ACCESS_DENIED" | "ORDER_ITEM_NOT_FOUND";
    }
  | {
      readonly ok: false;
      readonly code: "STATE_TRANSITION_CONFLICT";
      readonly currentStatus: OrderItemStatus;
      readonly order: GuestOrderView;
    };

interface GuestSubmitRpcPayload {
  readonly ok: boolean;
  readonly code?: string;
  readonly created?: boolean;
  readonly order_id?: string;
  readonly created_at?: string;
  readonly expires_at?: string;
  readonly revision?: number;
  readonly pickup_name?: string;
  readonly items?: readonly RawOrderItemRow[];
  readonly unavailable_recipe_keys?: readonly DrinkKey[];
}

async function readGuestOrderInTransaction(
  tx: SqlQueryExecutor,
  orderId: string,
): Promise<GuestOrderView | null> {
  const orderResult = await tx.query<{
    id: string;
    created_at: Date | string;
    revision: number;
  }>(
    `SELECT id, created_at, revision
     FROM public.orders
     WHERE id = $1`,
    [orderId],
  );

  const orderRow = orderResult.rows[0];
  if (!orderRow) {
    return null;
  }

  const nameResult = await tx.query<{
    name: string;
    expires_at: Date | string;
  }>(
    `SELECT name, expires_at
     FROM public.pickup_names
     WHERE order_id = $1`,
    [orderId],
  );

  const nameRow = nameResult.rows[0];
  if (!nameRow) {
    return null;
  }

  const itemsResult = await tx.query<RawOrderItemRow>(
    `SELECT
       id,
       order_id,
       position,
       recipe_key,
       sweetness,
       ice,
       extra_shot,
       ice_cream,
       status,
       started_at,
       ready_at,
       cancelled_at
     FROM public.order_items
     WHERE order_id = $1
     ORDER BY position ASC`,
    [orderId],
  );

  return buildGuestOrderView({
    id: orderRow.id,
    createdAt: orderRow.created_at,
    expiresAt: nameRow.expires_at,
    revision: orderRow.revision,
    pickupName: nameRow.name,
    itemRows: itemsResult.rows,
  });
}

export async function submitGuestOrder(
  db: SqlDatabase,
  config: GuestTokenConfig,
  input: GuestSubmitOrderInput,
): Promise<SubmitGuestOrderResult> {
  assertServerOnly();

  const keyValidation = validateSubmissionKey(input.submissionKey);
  if (!keyValidation.valid) {
    return {
      ok: false,
      code: keyValidation.code,
      reason: keyValidation.reason,
    };
  }

  const checkoutValidation = validateOrderCheckoutInput({
    pickupName: input.pickupName,
    items: input.items,
  });
  if (!checkoutValidation.valid) {
    return {
      ok: false,
      code: checkoutValidation.code,
      reason: checkoutValidation.reason,
    };
  }

  const normalizedSubmissionKey = keyValidation.normalizedKey;
  const normalizedCheckout = checkoutValidation.value;
  const canonicalPayload = serializeCanonicalCheckoutPayload(normalizedCheckout);

  const candidateOrderId = randomUUID();
  const submissionDigest = deriveOrderSubmissionDigest(
    config.orderTokenSecret,
    normalizedSubmissionKey,
  );
  const candidateBearerToken = deriveOrderBearerToken(
    config.orderTokenSecret,
    candidateOrderId,
    normalizedSubmissionKey,
  );
  const candidateTokenDigest = deriveOrderTokenDigest(
    config.orderTokenSecret,
    candidateBearerToken,
  );
  const payloadDigest = deriveCanonicalPayloadDigest(canonicalPayload);

  const itemsJson = JSON.stringify(
    normalizedCheckout.items.map((item) => ({
      id: randomUUID(),
      recipe_key: item.recipeKey,
      sweetness: item.customization.sweetness,
      ice: item.customization.ice,
      extra_shot: item.customization.extraShot,
      ice_cream: item.customization.iceCream ?? null,
    })),
  );

  const rpcOutcome = await db.withTransaction(
    { role: "coffee_guest_app" },
    async (tx) => {
      const result = await tx.query<{ result: GuestSubmitRpcPayload }>(
        `SELECT public.guest_submit_order($1::uuid, $2, $3, $4, $5, $6::jsonb) AS result`,
        [
          candidateOrderId,
          submissionDigest,
          candidateTokenDigest,
          payloadDigest,
          normalizedCheckout.pickupName,
          itemsJson,
        ],
      );
      return result.rows[0]?.result;
    },
  );

  if (!rpcOutcome) {
    throw new Error("guest_submit_order returned no payload.");
  }

  if (!rpcOutcome.ok) {
    if (rpcOutcome.code === "DRINKS_UNAVAILABLE") {
      return {
        ok: false,
        code: "DRINKS_UNAVAILABLE",
        unavailableRecipeKeys: rpcOutcome.unavailable_recipe_keys ?? [],
      };
    }

    if (
      rpcOutcome.code === "SERVICE_CLOSED" ||
      rpcOutcome.code === "SUBMISSION_PAYLOAD_CONFLICT" ||
      rpcOutcome.code === "ORDER_ACCESS_EXPIRED" ||
      rpcOutcome.code === "ORDER_ACCESS_REVOKED" ||
      rpcOutcome.code === "INVALID_SUBMISSION_KEY" ||
      rpcOutcome.code === "INVALID_PICKUP_NAME" ||
      rpcOutcome.code === "EMPTY_ORDER" ||
      rpcOutcome.code === "TOO_MANY_ITEMS" ||
      rpcOutcome.code === "UNKNOWN_RECIPE"
    ) {
      return { ok: false, code: rpcOutcome.code };
    }

    throw new Error(
      `Unexpected guest_submit_order failure code: ${String(rpcOutcome.code)}`,
    );
  }

  const resolvedOrderId = rpcOutcome.order_id!;
  const resolvedBearerToken =
    resolvedOrderId === candidateOrderId
      ? candidateBearerToken
      : deriveOrderBearerToken(
          config.orderTokenSecret,
          resolvedOrderId,
          normalizedSubmissionKey,
        );

  return {
    ok: true,
    created: Boolean(rpcOutcome.created),
    orderToken: resolvedBearerToken,
    order: buildGuestOrderView({
      id: resolvedOrderId,
      createdAt: rpcOutcome.created_at!,
      expiresAt: rpcOutcome.expires_at!,
      revision: rpcOutcome.revision ?? 1,
      pickupName: rpcOutcome.pickup_name ?? normalizedCheckout.pickupName,
      itemRows: rpcOutcome.items ?? [],
    }),
  };
}

function parseGuestSessionSettings(
  config: GuestTokenConfig,
  credentials: GuestOrderCredentials,
): { readonly orderId: string; readonly settings: Record<string, string> } | null {
  const orderId = credentials.orderId?.trim() ?? "";
  const rawToken = credentials.orderToken?.trim() ?? "";

  if (!UUID_PATTERN.test(orderId) || rawToken.length === 0) {
    return null;
  }

  const tokenDigest = deriveOrderTokenDigest(config.orderTokenSecret, rawToken);
  return {
    orderId,
    settings: {
      "app.guest_order_id": orderId,
      "app.guest_token_digest": tokenDigest,
    },
  };
}

export async function getGuestOrder(
  db: SqlDatabase,
  config: GuestTokenConfig,
  credentials: GuestOrderCredentials,
): Promise<GetGuestOrderResult> {
  assertServerOnly();
  const parsed = parseGuestSessionSettings(config, credentials);
  if (!parsed) {
    return { ok: false, code: "GUEST_ACCESS_DENIED" };
  }

  const order = await db.withTransaction(
    {
      role: "coffee_guest_app",
      settings: parsed.settings,
    },
    (tx) => readGuestOrderInTransaction(tx, parsed.orderId),
  );

  if (!order) {
    return { ok: false, code: "GUEST_ACCESS_DENIED" };
  }

  return { ok: true, order };
}

export async function cancelGuestOrderItem(
  db: SqlDatabase,
  config: GuestTokenConfig,
  input: GuestCancelOrderItemInput,
): Promise<CancelGuestOrderItemResult> {
  assertServerOnly();
  const parsed = parseGuestSessionSettings(config, input);
  const itemId = input.itemId?.trim() ?? "";

  if (!parsed) {
    return { ok: false, code: "GUEST_ACCESS_DENIED" };
  }
  if (!UUID_PATTERN.test(itemId)) {
    return { ok: false, code: "ORDER_ITEM_NOT_FOUND" };
  }

  return db.withTransaction(
    {
      role: "coffee_guest_app",
      settings: parsed.settings,
    },
    async (tx) => {
      const visibleOrder = await tx.query<{ id: string }>(
        `SELECT id FROM public.orders WHERE id = $1`,
        [parsed.orderId],
      );
      if (visibleOrder.rows.length === 0) {
        return { ok: false, code: "GUEST_ACCESS_DENIED" } as const;
      }

      const lockedItem = await tx.query<{
        id: string;
        status: OrderItemStatus;
      }>(
        `SELECT id, status
         FROM public.order_items
         WHERE id = $1 AND order_id = $2
         FOR UPDATE`,
        [itemId, parsed.orderId],
      );

      const targetItem = lockedItem.rows[0];
      if (!targetItem) {
        return { ok: false, code: "ORDER_ITEM_NOT_FOUND" } as const;
      }

      if (targetItem.status !== "received") {
        const currentOrder = await readGuestOrderInTransaction(
          tx,
          parsed.orderId,
        );
        if (!currentOrder) {
          return { ok: false, code: "GUEST_ACCESS_DENIED" } as const;
        }
        return {
          ok: false,
          code: "STATE_TRANSITION_CONFLICT",
          currentStatus: targetItem.status,
          order: currentOrder,
        } as const;
      }

      await tx.query(
        `UPDATE public.order_items
         SET status = 'cancelled',
             cancelled_at = public.effective_now()
         WHERE id = $1
           AND order_id = $2
           AND status = 'received'`,
        [itemId, parsed.orderId],
      );

      const updatedOrder = await readGuestOrderInTransaction(
        tx,
        parsed.orderId,
      );
      if (!updatedOrder) {
        return { ok: false, code: "GUEST_ACCESS_DENIED" } as const;
      }

      return {
        ok: true,
        cancelledItemId: itemId,
        order: updatedOrder,
      } as const;
    },
  );
}
