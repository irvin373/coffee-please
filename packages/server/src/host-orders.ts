import {
  RECIPES,
  canTransitionOrderItemStatus,
  type DrinkKey,
  type IceLevel,
  type SweetnessLevel,
  type OrderItemStatus,
} from "@coffee-please/domain";
import { assertServerOnly } from "./boundary.js";
import type { SqlDatabase, SqlQueryExecutor } from "./db.js";
import {
  UUID_PATTERN,
  buildHostOrderView,
  type HostOrderView,
  type RawOrderItemRow,
} from "./order-types.js";

export interface HostAuthConfig {
  readonly authorizedHostEmail: string;
}

export interface HostAuthSession {
  readonly role: "authenticated" | "anon";
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly provider: string | null;
  readonly providers?: readonly string[];
  readonly subject?: string | null;
}

export interface HostUnauthorizedFailure {
  readonly ok: false;
  readonly code: "HOST_UNAUTHORIZED";
  readonly message: "Wrong host denied";
}

export type HostIdentityVerificationResult =
  | {
      readonly authorized: true;
      readonly normalizedEmail: string;
    }
  | {
      readonly authorized: false;
      readonly code: "HOST_UNAUTHORIZED";
      readonly message: "Wrong host denied";
    };

export type SetServiceAcceptingOrdersResult =
  | {
      readonly ok: true;
      readonly acceptingOrders: boolean;
      readonly serviceRevision: number;
    }
  | HostUnauthorizedFailure;

export type SetDrinkAvailabilityResult =
  | {
      readonly ok: true;
      readonly recipeKey: DrinkKey;
      readonly available: boolean;
    }
  | HostUnauthorizedFailure
  | {
      readonly ok: false;
      readonly code: "UNKNOWN_RECIPE";
    };

export type ListHostOrdersResult =
  | {
      readonly ok: true;
      readonly orders: readonly HostOrderView[];
    }
  | HostUnauthorizedFailure;

export type GetHostOrderResult =
  | {
      readonly ok: true;
      readonly order: HostOrderView;
    }
  | HostUnauthorizedFailure
  | {
      readonly ok: false;
      readonly code: "ORDER_NOT_FOUND";
    };

export interface TransitionHostOrderItemInput {
  readonly orderId: string;
  readonly itemId: string;
  readonly expectedFromStatus: OrderItemStatus;
  readonly toStatus: OrderItemStatus;
}

export type TransitionHostOrderItemResult =
  | {
      readonly ok: true;
      readonly itemId: string;
      readonly order: HostOrderView;
    }
  | HostUnauthorizedFailure
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_STATE_TRANSITION"
        | "ORDER_NOT_FOUND"
        | "ORDER_ITEM_NOT_FOUND";
    }
  | {
      readonly ok: false;
      readonly code: "STATE_TRANSITION_CONFLICT";
      readonly currentStatus: OrderItemStatus;
      readonly order: HostOrderView;
    };

const WRONG_HOST_FAILURE: HostUnauthorizedFailure = {
  ok: false,
  code: "HOST_UNAUTHORIZED",
  message: "Wrong host denied",
};

function requireConfiguredAuthorizedHostEmail(config: HostAuthConfig): string {
  assertServerOnly();
  if (
    typeof config.authorizedHostEmail !== "string" ||
    config.authorizedHostEmail.trim().length === 0
  ) {
    throw new Error("Missing required ADMIN_AUTHORIZED_HOST_EMAIL configuration.");
  }
  return config.authorizedHostEmail.trim().toLowerCase();
}

export function verifyAuthorizedHostIdentity(
  session: HostAuthSession | null | undefined,
  config: HostAuthConfig,
): HostIdentityVerificationResult {
  const configuredEmail = requireConfiguredAuthorizedHostEmail(config);

  if (!session || session.role !== "authenticated") {
    return {
      authorized: false,
      code: "HOST_UNAUTHORIZED",
      message: "Wrong host denied",
    };
  }

  if (!session.emailVerified || typeof session.email !== "string") {
    return {
      authorized: false,
      code: "HOST_UNAUTHORIZED",
      message: "Wrong host denied",
    };
  }

  const providerIsGoogle =
    session.provider === "google" ||
    (Array.isArray(session.providers) && session.providers.includes("google"));

  if (!providerIsGoogle) {
    return {
      authorized: false,
      code: "HOST_UNAUTHORIZED",
      message: "Wrong host denied",
    };
  }

  const candidateEmail = session.email.trim().toLowerCase();
  if (candidateEmail.length === 0 || candidateEmail !== configuredEmail) {
    return {
      authorized: false,
      code: "HOST_UNAUTHORIZED",
      message: "Wrong host denied",
    };
  }

  return {
    authorized: true,
    normalizedEmail: candidateEmail,
  };
}

function buildHostSessionSettings(
  session: HostAuthSession,
  config: HostAuthConfig,
): Record<string, string> {
  const providers =
    session.providers ?? (session.provider ? [session.provider] : []);

  return {
    "app.authorized_host_email": config.authorizedHostEmail.trim(),
    "request.jwt.claims": JSON.stringify({
      role: session.role,
      sub: session.subject ?? null,
      email: session.email,
      email_verified: session.emailVerified,
      app_metadata: {
        provider: session.provider,
        providers,
      },
    }),
  };
}

async function assertDatabaseHostAuthorized(
  tx: SqlQueryExecutor,
): Promise<boolean> {
  const check = await tx.query<{ authorized: boolean }>(
    `SELECT public.is_authorized_host() AS authorized`,
  );
  return Boolean(check.rows[0]?.authorized);
}

async function readHostOrderInTransaction(
  tx: SqlQueryExecutor,
  orderId: string,
): Promise<HostOrderView | null> {
  const orderResult = await tx.query<{
    id: string;
    created_at: Date | string;
    revision: number;
    pickup_name: string | null;
  }>(
    `SELECT
       o.id,
       o.created_at,
       o.revision,
       pn.name AS pickup_name
     FROM public.orders o
     LEFT JOIN public.pickup_names pn ON pn.order_id = o.id
     WHERE o.id = $1`,
    [orderId],
  );

  const orderRow = orderResult.rows[0];
  if (!orderRow) {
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

  return buildHostOrderView({
    id: orderRow.id,
    createdAt: orderRow.created_at,
    revision: orderRow.revision,
    pickupName: orderRow.pickup_name ?? null,
    itemRows: itemsResult.rows,
  });
}

export async function setServiceAcceptingOrders(
  db: SqlDatabase,
  config: HostAuthConfig,
  session: HostAuthSession | null | undefined,
  input: { readonly acceptingOrders: boolean },
): Promise<SetServiceAcceptingOrdersResult> {
  assertServerOnly();
  const auth = verifyAuthorizedHostIdentity(session, config);
  if (!auth.authorized || !session) {
    return WRONG_HOST_FAILURE;
  }

  return db.withTransaction(
    {
      role: "coffee_admin_app",
      settings: buildHostSessionSettings(session, config),
    },
    async (tx) => {
      if (!(await assertDatabaseHostAuthorized(tx))) {
        return WRONG_HOST_FAILURE;
      }

      const currentResult = await tx.query<{
        accepting_orders: boolean;
        revision: number;
      }>(
        `SELECT accepting_orders, revision
         FROM public.service
         WHERE singleton = true
         FOR UPDATE`,
      );

      const current = currentResult.rows[0];
      if (!current) {
        throw new Error("Service availability singleton row is missing.");
      }

      if (Boolean(current.accepting_orders) === input.acceptingOrders) {
        return {
          ok: true,
          acceptingOrders: Boolean(current.accepting_orders),
          serviceRevision: Number(current.revision),
        } as const;
      }

      const updatedResult = await tx.query<{
        accepting_orders: boolean;
        revision: number;
      }>(
        `UPDATE public.service
         SET accepting_orders = $1,
             revision = revision + 1
         WHERE singleton = true
         RETURNING accepting_orders, revision`,
        [input.acceptingOrders],
      );

      const updated = updatedResult.rows[0];
      if (!updated) {
        return WRONG_HOST_FAILURE;
      }

      return {
        ok: true,
        acceptingOrders: Boolean(updated.accepting_orders),
        serviceRevision: Number(updated.revision),
      } as const;
    },
  );
}

export async function setDrinkAvailability(
  db: SqlDatabase,
  config: HostAuthConfig,
  session: HostAuthSession | null | undefined,
  input: { readonly recipeKey: DrinkKey; readonly available: boolean },
): Promise<SetDrinkAvailabilityResult> {
  assertServerOnly();
  const auth = verifyAuthorizedHostIdentity(session, config);
  if (!auth.authorized || !session) {
    return WRONG_HOST_FAILURE;
  }

  if (!Object.hasOwn(RECIPES, input.recipeKey)) {
    return { ok: false, code: "UNKNOWN_RECIPE" };
  }

  return db.withTransaction(
    {
      role: "coffee_admin_app",
      settings: buildHostSessionSettings(session, config),
    },
    async (tx) => {
      if (!(await assertDatabaseHostAuthorized(tx))) {
        return WRONG_HOST_FAILURE;
      }

      await tx.query(
        `SELECT recipe_key
         FROM public.drinks
         WHERE recipe_key = $1
         FOR UPDATE`,
        [input.recipeKey],
      );

      const updated = await tx.query<{
        recipe_key: DrinkKey;
        available: boolean;
      }>(
        `UPDATE public.drinks
         SET available = $2
         WHERE recipe_key = $1
         RETURNING recipe_key, available`,
        [input.recipeKey, input.available],
      );

      const row = updated.rows[0];
      if (!row) {
        return { ok: false, code: "UNKNOWN_RECIPE" } as const;
      }

      return {
        ok: true,
        recipeKey: row.recipe_key,
        available: Boolean(row.available),
      } as const;
    },
  );
}

export async function getHostOrder(
  db: SqlDatabase,
  config: HostAuthConfig,
  session: HostAuthSession | null | undefined,
  input: { readonly orderId: string },
): Promise<GetHostOrderResult> {
  assertServerOnly();
  const auth = verifyAuthorizedHostIdentity(session, config);
  if (!auth.authorized || !session) {
    return WRONG_HOST_FAILURE;
  }

  const orderId = input.orderId?.trim() ?? "";
  if (!UUID_PATTERN.test(orderId)) {
    return { ok: false, code: "ORDER_NOT_FOUND" };
  }

  return db.withTransaction(
    {
      role: "coffee_admin_app",
      settings: buildHostSessionSettings(session, config),
    },
    async (tx) => {
      if (!(await assertDatabaseHostAuthorized(tx))) {
        return WRONG_HOST_FAILURE;
      }

      const order = await readHostOrderInTransaction(tx, orderId);
      if (!order) {
        return { ok: false, code: "ORDER_NOT_FOUND" } as const;
      }

      return { ok: true, order } as const;
    },
  );
}

export async function listHostOrders(
  db: SqlDatabase,
  config: HostAuthConfig,
  session: HostAuthSession | null | undefined,
  options: { readonly activeOnly?: boolean } = {},
): Promise<ListHostOrdersResult> {
  assertServerOnly();
  const auth = verifyAuthorizedHostIdentity(session, config);
  if (!auth.authorized || !session) {
    return WRONG_HOST_FAILURE;
  }

  return db.withTransaction(
    {
      role: "coffee_admin_app",
      settings: buildHostSessionSettings(session, config),
    },
    async (tx) => {
      if (!(await assertDatabaseHostAuthorized(tx))) {
        return WRONG_HOST_FAILURE;
      }

      const orderHeaders = await tx.query<{
        id: string;
        created_at: Date | string;
        revision: number;
        pickup_name: string | null;
      }>(
        options.activeOnly
          ? `SELECT
               o.id,
               o.created_at,
               o.revision,
               pn.name AS pickup_name
             FROM public.orders o
             LEFT JOIN public.pickup_names pn ON pn.order_id = o.id
             WHERE EXISTS (
               SELECT 1
               FROM public.order_items oi
               WHERE oi.order_id = o.id
                 AND oi.status IN ('received', 'preparing')
             )
             ORDER BY o.created_at ASC, o.id ASC`
          : `SELECT
               o.id,
               o.created_at,
               o.revision,
               pn.name AS pickup_name
             FROM public.orders o
             LEFT JOIN public.pickup_names pn ON pn.order_id = o.id
             ORDER BY o.created_at ASC, o.id ASC`,
      );

      if (orderHeaders.rows.length === 0) {
        return { ok: true, orders: [] } as const;
      }

      const orderIds = orderHeaders.rows.map((row) => row.id);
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
         WHERE order_id = ANY($1::uuid[])
         ORDER BY order_id ASC, position ASC`,
        [orderIds],
      );

      const itemsByOrder = new Map<string, RawOrderItemRow[]>();
      for (const item of itemsResult.rows) {
        const list = itemsByOrder.get(item.order_id);
        if (list) {
          list.push(item);
        } else {
          itemsByOrder.set(item.order_id, [item]);
        }
      }

      const orders = orderHeaders.rows.map((header) =>
        buildHostOrderView({
          id: header.id,
          createdAt: header.created_at,
          revision: header.revision,
          pickupName: header.pickup_name ?? null,
          itemRows: itemsByOrder.get(header.id) ?? [],
        }),
      );

      return { ok: true, orders } as const;
    },
  );
}

export async function transitionHostOrderItem(
  db: SqlDatabase,
  config: HostAuthConfig,
  session: HostAuthSession | null | undefined,
  input: TransitionHostOrderItemInput,
): Promise<TransitionHostOrderItemResult> {
  assertServerOnly();
  const auth = verifyAuthorizedHostIdentity(session, config);
  if (!auth.authorized || !session) {
    return WRONG_HOST_FAILURE;
  }

  if (
    !canTransitionOrderItemStatus(
      input.expectedFromStatus,
      input.toStatus,
      "host",
    )
  ) {
    return { ok: false, code: "INVALID_STATE_TRANSITION" };
  }

  const orderId = input.orderId?.trim() ?? "";
  const itemId = input.itemId?.trim() ?? "";
  if (!UUID_PATTERN.test(orderId)) {
    return { ok: false, code: "ORDER_NOT_FOUND" };
  }
  if (!UUID_PATTERN.test(itemId)) {
    return { ok: false, code: "ORDER_ITEM_NOT_FOUND" };
  }

  return db.withTransaction(
    {
      role: "coffee_admin_app",
      settings: buildHostSessionSettings(session, config),
    },
    async (tx) => {
      if (!(await assertDatabaseHostAuthorized(tx))) {
        return WRONG_HOST_FAILURE;
      }

      const orderExists = await tx.query<{ id: string }>(
        `SELECT id FROM public.orders WHERE id = $1`,
        [orderId],
      );
      if (orderExists.rows.length === 0) {
        return { ok: false, code: "ORDER_NOT_FOUND" } as const;
      }

      const lockedItemResult = await tx.query<{
        id: string;
        status: OrderItemStatus;
      }>(
        `SELECT id, status
         FROM public.order_items
         WHERE id = $1 AND order_id = $2
         FOR UPDATE`,
        [itemId, orderId],
      );

      const lockedItem = lockedItemResult.rows[0];
      if (!lockedItem) {
        return { ok: false, code: "ORDER_ITEM_NOT_FOUND" } as const;
      }

      if (lockedItem.status !== input.expectedFromStatus) {
        const currentOrder = await readHostOrderInTransaction(tx, orderId);
        if (!currentOrder) {
          return { ok: false, code: "ORDER_NOT_FOUND" } as const;
        }
        return {
          ok: false,
          code: "STATE_TRANSITION_CONFLICT",
          currentStatus: lockedItem.status,
          order: currentOrder,
        } as const;
      }

      if (
        input.expectedFromStatus === "received" &&
        input.toStatus === "preparing"
      ) {
        await tx.query(
          `UPDATE public.order_items
           SET status = 'preparing',
               started_at = public.effective_now()
           WHERE id = $1 AND order_id = $2 AND status = 'received'`,
          [itemId, orderId],
        );
      } else if (
        input.expectedFromStatus === "received" &&
        input.toStatus === "cancelled"
      ) {
        await tx.query(
          `UPDATE public.order_items
           SET status = 'cancelled',
               cancelled_at = public.effective_now()
           WHERE id = $1 AND order_id = $2 AND status = 'received'`,
          [itemId, orderId],
        );
      } else if (
        input.expectedFromStatus === "preparing" &&
        input.toStatus === "ready"
      ) {
        await tx.query(
          `UPDATE public.order_items
           SET status = 'ready',
               ready_at = public.effective_now()
           WHERE id = $1 AND order_id = $2 AND status = 'preparing'`,
          [itemId, orderId],
        );
      } else if (
        input.expectedFromStatus === "preparing" &&
        input.toStatus === "cancelled"
      ) {
        await tx.query(
          `UPDATE public.order_items
           SET status = 'cancelled',
               cancelled_at = public.effective_now()
           WHERE id = $1 AND order_id = $2 AND status = 'preparing'`,
          [itemId, orderId],
        );
      }

      const updatedOrder = await readHostOrderInTransaction(tx, orderId);
      if (!updatedOrder) {
        return { ok: false, code: "ORDER_NOT_FOUND" } as const;
      }

      return {
        ok: true,
        itemId,
        order: updatedOrder,
      } as const;
    },
  );
}

interface ReportingCustomization {
  readonly recipeKey: DrinkKey;
  readonly sweetness: SweetnessLevel;
  readonly ice: IceLevel;
  readonly extraShot: boolean;
}

export interface HostReport {
  readonly fulfilledOrders: number;
  readonly servedDrinks: number;
  readonly timedDrinks: number;
  readonly averagePreparationSeconds: number | null;
  readonly breakdown: readonly (ReportingCustomization & {
    readonly day: string;
    readonly servedDrinks: number;
    readonly timedDrinks: number;
    readonly averagePreparationSeconds: number | null;
  })[];
  readonly history: readonly {
    readonly day: string;
    readonly items: readonly (ReportingCustomization & { readonly status: OrderItemStatus })[];
  }[];
}

type HostReportingResult =
  | { readonly ok: true; readonly report: HostReport }
  | { readonly ok: false; readonly code: "INVALID_REPORT_RANGE" }
  | HostUnauthorizedFailure;

function reportingDay(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return null;
  const day = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value ? day : null;
}

export async function readHostReporting(
  db: SqlDatabase,
  config: HostAuthConfig,
  session: HostAuthSession | null | undefined,
  range: { readonly from: string; readonly through: string },
): Promise<HostReportingResult> {
  assertServerOnly();
  if (!session || !verifyAuthorizedHostIdentity(session, config).authorized) return WRONG_HOST_FAILURE;

  const from = reportingDay(range.from);
  const through = reportingDay(range.through);
  if (from === null || through === null || through < from || through - from > 89 * 86_400_000) {
    return { ok: false, code: "INVALID_REPORT_RANGE" };
  }

  return db.withTransaction(
    { role: "coffee_admin_app", settings: buildHostSessionSettings(session, config) },
    async (tx) => {
      // The database verifies the configured host again inside the report function.
      const { rows } = await tx.query<{ report: HostReport | null }>(
        "SELECT public.read_host_reporting($1::date, $2::date) AS report",
        [range.from, range.through],
      );
      const report = rows[0]?.report;
      return report ? { ok: true, report } : WRONG_HOST_FAILURE;
    },
  );
}
