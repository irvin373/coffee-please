import { afterEach, describe, expect, it } from "vitest";
import {
  cancelGuestOrderItem,
  deriveOrderTokenDigest,
  getGuestOrder,
  submitGuestOrder,
} from "../index.js";
import {
  createDisposablePostgresDatabase,
  type DisposablePostgresDatabase,
} from "../testing.js";

const SYNTHETIC_GUEST_CONFIG = {
  orderTokenSecret: "synthetic-test-guest-token-secret-0123456789abcdef",
} as const;

describe("E3 private guest checkout, idempotency, same-name isolation & 24h expiry", () => {
  let disposableDb: DisposablePostgresDatabase | null = null;

  afterEach(async () => {
    if (disposableDb) {
      await disposableDb.close();
      disposableDb = null;
    }
  });

  async function openServiceForTest(db: DisposablePostgresDatabase) {
    await db.ownerQuery(
      `UPDATE public.service SET accepting_orders = true, revision = revision + 1 WHERE singleton = true`,
    );
  }

  it("blocks checkout while service is closed and aborts entire multi-drink order if any drink is unavailable", async () => {
    disposableDb = await createDisposablePostgresDatabase({
      initialClock: new Date("2026-12-21T14:00:00.000Z"),
    });

    const closedAttempt = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_closed_service_0001",
        pickupName: "Camila",
        items: [
          {
            recipeKey: "latte",
            customization: { sweetness: "low", ice: "none", extraShot: false },
          },
        ],
      },
    );
    expect(closedAttempt).toEqual({ ok: false, code: "SERVICE_CLOSED" });

    await openServiceForTest(disposableDb);
    await disposableDb.ownerQuery(
      `UPDATE public.drinks SET available = false WHERE recipe_key = 'dalgona'`,
    );

    const partialUnavailableAttempt = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_unavailable_drink_0002",
        pickupName: "Camila",
        items: [
          {
            recipeKey: "latte",
            customization: { sweetness: "low", ice: "none", extraShot: false },
          },
          {
            recipeKey: "dalgona",
            customization: {
              sweetness: "medium",
              ice: "normal",
              extraShot: false,
            },
          },
        ],
      },
    );

    expect(partialUnavailableAttempt).toEqual({
      ok: false,
      code: "DRINKS_UNAVAILABLE",
      unavailableRecipeKeys: ["dalgona"],
    });

    const counts = await disposableDb.ownerQuery<{ count: string }>(
      `SELECT count(*)::text AS count FROM public.orders`,
    );
    expect(counts.rows[0]?.count).toBe("0");
  });

  it("stores only a verifier digest (never raw bearer token) and handles idempotent retries vs payload conflicts", async () => {
    const t0 = new Date("2026-12-21T15:00:00.000Z");
    disposableDb = await createDisposablePostgresDatabase({
      initialClock: t0,
    });
    await openServiceForTest(disposableDb);

    const [first, concurrentDuplicate] = await Promise.all([
      submitGuestOrder(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, {
        submissionKey: "sub_idempotent_retry_key_0001",
        pickupName: "  Mateo  ",
        items: [
          {
            recipeKey: "capuchino",
            customization: { sweetness: "low", ice: "none", extraShot: true },
          },
          {
            recipeKey: "cold_brew_soda_pomelo",
            customization: {
              sweetness: "none",
              ice: "extra",
              extraShot: false,
            },
          },
        ],
      }),
      submitGuestOrder(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, {
        submissionKey: "sub_idempotent_retry_key_0001",
        pickupName: "Mateo",
        items: [
          {
            recipeKey: "capuchino",
            customization: { sweetness: "low", ice: "none", extraShot: true },
          },
          {
            recipeKey: "cold_brew_soda_pomelo",
            customization: {
              sweetness: "none",
              ice: "extra",
              extraShot: false,
            },
          },
        ],
      }),
    ]);

    expect(first.ok).toBe(true);
    expect(concurrentDuplicate.ok).toBe(true);
    if (!first.ok || !concurrentDuplicate.ok) {
      return;
    }

    expect([first.created, concurrentDuplicate.created].sort()).toEqual([
      false,
      true,
    ]);
    expect(concurrentDuplicate.order.id).toBe(first.order.id);
    expect(concurrentDuplicate.orderToken).toBe(first.orderToken);
    expect(first.order.pickupName).toBe("Mateo");
    expect(first.order.expiresAt).toBe("2026-12-22T15:00:00.000Z");

    // Advance 2 hours and retry again: must return the single existing order WITHOUT extending expiresAt
    await disposableDb.advanceClockMs(2 * 60 * 60 * 1000);

    const laterRetry = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_idempotent_retry_key_0001",
        pickupName: "Mateo",
        items: [
          {
            recipeKey: "capuchino",
            customization: { sweetness: "low", ice: "none", extraShot: true },
          },
          {
            recipeKey: "cold_brew_soda_pomelo",
            customization: {
              sweetness: "none",
              ice: "extra",
              extraShot: false,
            },
          },
        ],
      },
    );

    expect(laterRetry.ok).toBe(true);
    if (laterRetry.ok) {
      expect(laterRetry.created).toBe(false);
      expect(laterRetry.order.id).toBe(first.order.id);
      expect(laterRetry.orderToken).toBe(first.orderToken);
      expect(laterRetry.order.expiresAt).toBe("2026-12-22T15:00:00.000Z");
    }

    // Same submission key with changed payload MUST conflict
    const changedPayloadConflict = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_idempotent_retry_key_0001",
        pickupName: "Mateo",
        items: [
          {
            recipeKey: "espresso",
            customization: { sweetness: "low", ice: "none", extraShot: false },
          },
        ],
      },
    );
    expect(changedPayloadConflict).toEqual({
      ok: false,
      code: "SUBMISSION_PAYLOAD_CONFLICT",
    });

    // Verify DB stores ONLY token_digest verifier, never raw bearer token, and total orders = 1
    const accessRows = await disposableDb.ownerQuery<{
      token_digest: string;
    }>(`SELECT token_digest FROM public.order_access`);
    expect(accessRows.rows).toHaveLength(1);
    expect(accessRows.rows[0]?.token_digest).not.toBe(first.orderToken);
    expect(accessRows.rows[0]?.token_digest).toBe(
      deriveOrderTokenDigest(
        SYNTHETIC_GUEST_CONFIG.orderTokenSecret,
        first.orderToken,
      ),
    );
  });

  it("enforces same-name guest isolation in both service operations and raw PostgreSQL RLS policies", async () => {
    disposableDb = await createDisposablePostgresDatabase({
      initialClock: new Date("2026-12-21T16:00:00.000Z"),
    });
    await openServiceForTest(disposableDb);

    const anaFirst = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_same_name_ana_first_0001",
        pickupName: "Ana",
        items: [
          {
            recipeKey: "latte",
            customization: { sweetness: "low", ice: "none", extraShot: false },
          },
          {
            recipeKey: "americano",
            customization: { sweetness: "none", ice: "none", extraShot: true },
          },
        ],
      },
    );

    const anaSecond = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_same_name_ana_second_0002",
        pickupName: "Ana",
        items: [
          {
            recipeKey: "cold_brew",
            customization: {
              sweetness: "none",
              ice: "normal",
              extraShot: false,
            },
          },
        ],
      },
    );

    expect(anaFirst.ok && anaSecond.ok).toBe(true);
    if (!anaFirst.ok || !anaSecond.ok) {
      return;
    }

    expect(anaFirst.order.id).not.toBe(anaSecond.order.id);
    expect(anaFirst.orderToken).not.toBe(anaSecond.orderToken);

    // Ana #1 cannot read Ana #2's order using Ana #1's token or without a token
    const crossRead = await getGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: anaSecond.order.id,
        orderToken: anaFirst.orderToken,
      },
    );
    expect(crossRead).toEqual({ ok: false, code: "GUEST_ACCESS_DENIED" });

    const missingTokenRead = await getGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: anaSecond.order.id,
        orderToken: "",
      },
    );
    expect(missingTokenRead).toEqual({
      ok: false,
      code: "GUEST_ACCESS_DENIED",
    });

    // Direct PostgreSQL RLS check as coffee_guest_app with Ana #1's token digest:
    // unfiltered SELECT on orders, pickup_names, and order_items MUST return ONLY Ana #1's rows!
    const anaFirstDigest = deriveOrderTokenDigest(
      SYNTHETIC_GUEST_CONFIG.orderTokenSecret,
      anaFirst.orderToken,
    );
    const rlsVisibleOrders = await disposableDb.queryAsRole<{ id: string }>(
      "coffee_guest_app",
      `SELECT id FROM public.orders`,
      [],
      {
        "app.guest_order_id": anaFirst.order.id,
        "app.guest_token_digest": anaFirstDigest,
      },
    );
    expect(rlsVisibleOrders.rows).toEqual([{ id: anaFirst.order.id }]);

    const rlsVisibleNames = await disposableDb.queryAsRole<{
      order_id: string;
      name: string;
    }>(`coffee_guest_app`, `SELECT order_id, name FROM public.pickup_names`, [], {
      "app.guest_order_id": anaFirst.order.id,
      "app.guest_token_digest": anaFirstDigest,
    });
    expect(rlsVisibleNames.rows).toEqual([
      { order_id: anaFirst.order.id, name: "Ana" },
    ]);

    // Ana #1 cannot cancel Ana #2's drink (neither via Ana #2's orderId nor via Ana #1's orderId + Ana #2's itemId)
    const anaSecondItemId = anaSecond.order.items[0]!.id;
    const crossOrderCancel = await cancelGuestOrderItem(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: anaSecond.order.id,
        orderToken: anaFirst.orderToken,
        itemId: anaSecondItemId,
      },
    );
    expect(crossOrderCancel).toEqual({
      ok: false,
      code: "GUEST_ACCESS_DENIED",
    });

    const crossItemCancel = await cancelGuestOrderItem(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: anaFirst.order.id,
        orderToken: anaFirst.orderToken,
        itemId: anaSecondItemId,
      },
    );
    expect(crossItemCancel).toEqual({
      ok: false,
      code: "ORDER_ITEM_NOT_FOUND",
    });

    // Verify Ana #2's order is completely untouched
    const anaSecondRead = await getGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: anaSecond.order.id,
        orderToken: anaSecond.orderToken,
      },
    );
    expect(anaSecondRead.ok).toBe(true);
    if (anaSecondRead.ok) {
      expect(anaSecondRead.order.revision).toBe(1);
      expect(anaSecondRead.order.items[0]?.status).toBe("received");
    }

    // Ana #1 CAN cancel her own received drink individually while leaving her second drink received
    const anaFirstCancel = await cancelGuestOrderItem(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: anaFirst.order.id,
        orderToken: anaFirst.orderToken,
        itemId: anaFirst.order.items[0]!.id,
      },
    );
    expect(anaFirstCancel.ok).toBe(true);
    if (anaFirstCancel.ok) {
      expect(anaFirstCancel.order.revision).toBe(2);
      expect(anaFirstCancel.order.items[0]?.status).toBe("cancelled");
      expect(anaFirstCancel.order.items[0]?.cancelledAt).toBe(
        "2026-12-21T16:00:00.000Z",
      );
      expect(anaFirstCancel.order.items[1]?.status).toBe("received");
      expect(anaFirstCancel.order.progress).toEqual({
        state: "in_progress",
        readyCount: 0,
        activeCount: 1,
        totalCount: 2,
      });
    }
  });

  it("rejects guest reads, cancellations, and retry renewals at or after exact 24-hour deadline or token revocation", async () => {
    const createdAt = new Date("2026-12-21T18:00:00.000Z");
    disposableDb = await createDisposablePostgresDatabase({
      initialClock: createdAt,
    });
    await openServiceForTest(disposableDb);

    const created = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_expiry_boundary_0001",
        pickupName: "Lucía",
        items: [
          {
            recipeKey: "flat_white",
            customization: { sweetness: "low", ice: "none", extraShot: false },
          },
        ],
      },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }

    // 1 ms before 24-hour deadline -> allowed
    await disposableDb.setClock(new Date("2026-12-22T17:59:59.999Z"));
    const justBeforeExpiry = await getGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: created.order.id,
        orderToken: created.orderToken,
      },
    );
    expect(justBeforeExpiry.ok).toBe(true);

    // Exact 24-hour deadline (even before physical row deletion!) -> rejected across read, cancel, and retry
    await disposableDb.setClock(new Date("2026-12-22T18:00:00.000Z"));

    const atExactDeadlineRead = await getGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: created.order.id,
        orderToken: created.orderToken,
      },
    );
    expect(atExactDeadlineRead).toEqual({
      ok: false,
      code: "GUEST_ACCESS_DENIED",
    });

    const atExactDeadlineCancel = await cancelGuestOrderItem(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: created.order.id,
        orderToken: created.orderToken,
        itemId: created.order.items[0]!.id,
      },
    );
    expect(atExactDeadlineCancel).toEqual({
      ok: false,
      code: "GUEST_ACCESS_DENIED",
    });

    const expiredRetryRenewal = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_expiry_boundary_0001",
        pickupName: "Lucía",
        items: [
          {
            recipeKey: "flat_white",
            customization: { sweetness: "low", ice: "none", extraShot: false },
          },
        ],
      },
    );
    expect(expiredRetryRenewal).toEqual({
      ok: false,
      code: "ORDER_ACCESS_EXPIRED",
    });

    // Also verify revocation before 24h deadline rejects guest access immediately
    await disposableDb.setClock(new Date("2026-12-22T19:00:00.000Z"));
    const secondOrder = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_revoked_token_0002",
        pickupName: "Diego",
        items: [
          {
            recipeKey: "espresso",
            customization: { sweetness: "none", ice: "none", extraShot: false },
          },
        ],
      },
    );
    expect(secondOrder.ok).toBe(true);
    if (!secondOrder.ok) {
      return;
    }

    await disposableDb.ownerQuery(
      `UPDATE public.order_access SET revoked_at = '2026-12-22T19:05:00.000Z' WHERE order_id = $1`,
      [secondOrder.order.id],
    );

    const revokedRead = await getGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: secondOrder.order.id,
        orderToken: secondOrder.orderToken,
      },
    );
    expect(revokedRead).toEqual({ ok: false, code: "GUEST_ACCESS_DENIED" });
  });
});
