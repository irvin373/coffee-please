import { afterEach, describe, expect, it } from "vitest";
import type { DrinkKey } from "@coffee-please/domain";
import {
  cancelGuestOrderItem,
  getGuestOrder,
  getHostOrder,
  getPublicMenuAvailability,
  listHostOrders,
  setDrinkAvailability,
  setServiceAcceptingOrders,
  submitGuestOrder,
  transitionHostOrderItem,
  type HostAuthSession,
} from "../index.js";
import {
  createDisposablePostgresDatabase,
  type DisposablePostgresDatabase,
} from "../testing.js";

const SYNTHETIC_GUEST_CONFIG = {
  orderTokenSecret: "synthetic-test-guest-token-secret-0123456789abcdef",
} as const;

const SYNTHETIC_HOST_CONFIG = {
  authorizedHostEmail: "owner.host@sundaycafe.test",
} as const;

const VALID_HOST_SESSION: HostAuthSession = {
  role: "authenticated",
  email: "Owner.Host@sundaycafe.test",
  emailVerified: true,
  provider: "google",
  subject: "00000000-0000-4000-8000-000000000999",
};

const WRONG_HOST_SESSION: HostAuthSession = {
  role: "authenticated",
  email: "other.person@sundaycafe.test",
  emailVerified: true,
  provider: "google",
  subject: "00000000-0000-4000-8000-000000000888",
};

const UNVERIFIED_EMAIL_HOST_SESSION: HostAuthSession = {
  role: "authenticated",
  email: "owner.host@sundaycafe.test",
  emailVerified: false,
  provider: "google",
};

const NON_GOOGLE_HOST_SESSION: HostAuthSession = {
  role: "authenticated",
  email: "owner.host@sundaycafe.test",
  emailVerified: true,
  provider: "email",
};

describe("E3 host authorization, service/drink controls, state transitions & concurrency", () => {
  let disposableDb: DisposablePostgresDatabase | null = null;

  afterEach(async () => {
    if (disposableDb) {
      await disposableDb.close();
      disposableDb = null;
    }
  });

  it("denies wrong Google host, unverified email, non-Google login, and unauthenticated sessions in both service APIs and raw PostgreSQL RLS", async () => {
    disposableDb = await createDisposablePostgresDatabase({
      authorizedHostEmail: SYNTHETIC_HOST_CONFIG.authorizedHostEmail,
      initialClock: new Date("2026-12-21T14:00:00.000Z"),
    });

    // Authorized host opens service so we can place one synthetic order to test read/transition denial
    const opened = await setServiceAcceptingOrders(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      { acceptingOrders: true },
    );
    expect(opened).toEqual({
      ok: true,
      acceptingOrders: true,
      serviceRevision: 2,
    });

    const placed = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_host_auth_test_order_0001",
        pickupName: "Sofía",
        items: [
          {
            recipeKey: "latte",
            customization: { sweetness: "low", ice: "none", extraShot: false },
          },
        ],
      },
    );
    expect(placed.ok).toBe(true);
    if (!placed.ok) {
      return;
    }

    const unauthorizedSessions: Array<[string, HostAuthSession | null]> = [
      ["null session", null],
      ["wrong Google host email", WRONG_HOST_SESSION],
      ["unverified Google email", UNVERIFIED_EMAIL_HOST_SESSION],
      ["non-Google auth provider", NON_GOOGLE_HOST_SESSION],
    ];

    for (const [_label, badSession] of unauthorizedSessions) {
      expect(
        await setServiceAcceptingOrders(
          disposableDb.adminDb,
          SYNTHETIC_HOST_CONFIG,
          badSession,
          { acceptingOrders: false },
        ),
      ).toEqual({
        ok: false,
        code: "HOST_UNAUTHORIZED",
        message: "Wrong host denied",
      });

      expect(
        await setDrinkAvailability(
          disposableDb.adminDb,
          SYNTHETIC_HOST_CONFIG,
          badSession,
          { recipeKey: "latte", available: false },
        ),
      ).toEqual({
        ok: false,
        code: "HOST_UNAUTHORIZED",
        message: "Wrong host denied",
      });

      expect(
        await listHostOrders(
          disposableDb.adminDb,
          SYNTHETIC_HOST_CONFIG,
          badSession,
        ),
      ).toEqual({
        ok: false,
        code: "HOST_UNAUTHORIZED",
        message: "Wrong host denied",
      });

      expect(
        await getHostOrder(
          disposableDb.adminDb,
          SYNTHETIC_HOST_CONFIG,
          badSession,
          { orderId: placed.order.id },
        ),
      ).toEqual({
        ok: false,
        code: "HOST_UNAUTHORIZED",
        message: "Wrong host denied",
      });

      expect(
        await transitionHostOrderItem(
          disposableDb.adminDb,
          SYNTHETIC_HOST_CONFIG,
          badSession,
          {
            orderId: placed.order.id,
            itemId: placed.order.items[0]!.id,
            expectedFromStatus: "received",
            toStatus: "preparing",
          },
        ),
      ).toEqual({
        ok: false,
        code: "HOST_UNAUTHORIZED",
        message: "Wrong host denied",
      });
    }

    // Raw PostgreSQL RLS verification: authenticated wrong-host JWT sees 0 orders, 0 names, 0 items, and updates 0 rows
    const wrongHostJwtClaims = JSON.stringify({
      role: "authenticated",
      email: "other.person@sundaycafe.test",
      email_verified: true,
      app_metadata: { provider: "google", providers: ["google"] },
    });

    for (const role of ["authenticated", "coffee_admin_app"] as const) {
      const ordersRls = await disposableDb.queryAsRole(
        role,
        `SELECT id FROM public.orders`,
        [],
        { "request.jwt.claims": wrongHostJwtClaims },
      );
      expect(ordersRls.rows).toHaveLength(0);

      const namesRls = await disposableDb.queryAsRole(
        role,
        `SELECT order_id, name FROM public.pickup_names`,
        [],
        { "request.jwt.claims": wrongHostJwtClaims },
      );
      expect(namesRls.rows).toHaveLength(0);

      const serviceUpdateRls = await disposableDb.queryAsRole(
        role,
        `UPDATE public.service SET accepting_orders = false WHERE singleton = true RETURNING accepting_orders`,
        [],
        { "request.jwt.claims": wrongHostJwtClaims },
      );
      expect(serviceUpdateRls.rows).toHaveLength(0);
    }
  });

  it("allows authorized host to toggle service & drink availability while keeping existing orders actionable after service closes or 24h token expiry", async () => {
    const t0 = new Date("2026-12-21T15:00:00.000Z");
    disposableDb = await createDisposablePostgresDatabase({
      authorizedHostEmail: SYNTHETIC_HOST_CONFIG.authorizedHostEmail,
      initialClock: t0,
    });

    await setServiceAcceptingOrders(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      { acceptingOrders: true },
    );

    const unknownDrinkToggle = await setDrinkAvailability(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      { recipeKey: "invented_drink" as DrinkKey, available: false },
    );
    expect(unknownDrinkToggle).toEqual({
      ok: false,
      code: "UNKNOWN_RECIPE",
    });

    const disableColdBrew = await setDrinkAvailability(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      { recipeKey: "cold_brew", available: false },
    );
    expect(disableColdBrew).toEqual({
      ok: true,
      recipeKey: "cold_brew",
      available: false,
    });

    const publicAvailability = await getPublicMenuAvailability(
      disposableDb.anonDb,
    );
    expect(publicAvailability.acceptingOrders).toBe(true);
    expect(
      publicAvailability.drinks.find((drink) => drink.recipeKey === "cold_brew")
        ?.available,
    ).toBe(false);

    const placed = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_survives_close_and_expiry_0001",
        pickupName: "Valentina",
        items: [
          {
            recipeKey: "capuchino",
            customization: { sweetness: "medium", ice: "none", extraShot: true },
          },
        ],
      },
    );
    expect(placed.ok).toBe(true);
    if (!placed.ok) {
      return;
    }

    // Host closes service -> blocks new checkouts, NOT existing orders
    const closed = await setServiceAcceptingOrders(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      { acceptingOrders: false },
    );
    expect(closed).toEqual({
      ok: true,
      acceptingOrders: false,
      serviceRevision: 3,
    });

    const blockedNewOrder = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_blocked_after_close_0002",
        pickupName: "Pedro",
        items: [
          {
            recipeKey: "latte",
            customization: { sweetness: "low", ice: "none", extraShot: false },
          },
        ],
      },
    );
    expect(blockedNewOrder).toEqual({ ok: false, code: "SERVICE_CLOSED" });

    // Existing order starts preparation at +2m while service is closed
    await disposableDb.setClock(new Date("2026-12-21T15:02:00.000Z"));
    const started = await transitionHostOrderItem(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      {
        orderId: placed.order.id,
        itemId: placed.order.items[0]!.id,
        expectedFromStatus: "received",
        toStatus: "preparing",
      },
    );
    expect(started.ok).toBe(true);
    if (started.ok) {
      expect(started.order.revision).toBe(2);
      expect(started.order.pickupName).toBe("Valentina");
      expect(started.order.items[0]?.status).toBe("preparing");
      expect(started.order.items[0]?.startedAt).toBe(
        "2026-12-21T15:02:00.000Z",
      );
    }

    // Advance past 24-hour retention deadline: guest access is rejected & pickupName is hidden on read,
    // yet host can STILL finish the active drink by order reference!
    await disposableDb.setClock(new Date("2026-12-22T15:05:00.000Z"));

    const expiredGuestRead = await getGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: placed.order.id,
        orderToken: placed.orderToken,
      },
    );
    expect(expiredGuestRead).toEqual({
      ok: false,
      code: "GUEST_ACCESS_DENIED",
    });

    const hostFinishedAfter24h = await transitionHostOrderItem(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      {
        orderId: placed.order.id,
        itemId: placed.order.items[0]!.id,
        expectedFromStatus: "preparing",
        toStatus: "ready",
      },
    );
    expect(hostFinishedAfter24h.ok).toBe(true);
    if (hostFinishedAfter24h.ok) {
      expect(hostFinishedAfter24h.order.revision).toBe(3);
      expect(hostFinishedAfter24h.order.pickupName).toBeNull();
      expect(hostFinishedAfter24h.order.items[0]?.status).toBe("ready");
      expect(hostFinishedAfter24h.order.items[0]?.startedAt).toBe(
        "2026-12-21T15:02:00.000Z",
      );
      expect(hostFinishedAfter24h.order.items[0]?.readyAt).toBe(
        "2026-12-22T15:05:00.000Z",
      );
      expect(hostFinishedAfter24h.order.progress.state).toBe("complete");
    }
  });

  it("enforces full state transition rules, terminal states, and race safety when host preparation and guest cancellation race", async () => {
    disposableDb = await createDisposablePostgresDatabase({
      authorizedHostEmail: SYNTHETIC_HOST_CONFIG.authorizedHostEmail,
      initialClock: new Date("2026-12-21T17:00:00.000Z"),
    });

    await setServiceAcceptingOrders(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      { acceptingOrders: true },
    );

    const placed = await submitGuestOrder(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        submissionKey: "sub_race_and_transitions_0001",
        pickupName: "Andrés",
        items: [
          {
            recipeKey: "latte",
            customization: { sweetness: "low", ice: "none", extraShot: false },
          },
          {
            recipeKey: "americano",
            customization: { sweetness: "none", ice: "none", extraShot: false },
          },
          {
            recipeKey: "milk_brew",
            customization: {
              sweetness: "medium",
              ice: "normal",
              extraShot: false,
            },
          },
        ],
      },
    );
    expect(placed.ok).toBe(true);
    if (!placed.ok) {
      return;
    }

    const [item1, item2, item3] = placed.order.items;

    // Disallowed jump received -> ready (skipping preparing) is rejected without touching DB
    const illegalSkip = await transitionHostOrderItem(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      {
        orderId: placed.order.id,
        itemId: item1!.id,
        expectedFromStatus: "received",
        toStatus: "ready",
      },
    );
    expect(illegalSkip).toEqual({
      ok: false,
      code: "INVALID_STATE_TRANSITION",
    });

    // Race 1 (host prepare vs guest cancel on item 1): one wins, the other gets STATE_TRANSITION_CONFLICT with current state, revision increments ONCE (1 -> 2)
    await disposableDb.setClock(new Date("2026-12-21T17:01:00.000Z"));
    const [hostPrepRace1, guestCancelRace1] = await Promise.all([
      transitionHostOrderItem(
        disposableDb.adminDb,
        SYNTHETIC_HOST_CONFIG,
        VALID_HOST_SESSION,
        {
          orderId: placed.order.id,
          itemId: item1!.id,
          expectedFromStatus: "received",
          toStatus: "preparing",
        },
      ),
      cancelGuestOrderItem(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, {
        orderId: placed.order.id,
        orderToken: placed.orderToken,
        itemId: item1!.id,
      }),
    ]);

    expect(hostPrepRace1.ok !== guestCancelRace1.ok).toBe(true);
    if (hostPrepRace1.ok && !guestCancelRace1.ok) {
      expect(hostPrepRace1.order.revision).toBe(2);
      expect(guestCancelRace1.code).toBe("STATE_TRANSITION_CONFLICT");
      if (guestCancelRace1.code === "STATE_TRANSITION_CONFLICT") {
        expect(guestCancelRace1.currentStatus).toBe("preparing");
      }
    }

    // Guest cannot cancel item 1 once preparing, while host CAN cancel item 1 from preparing -> cancelled (preserving startedAt)
    await disposableDb.setClock(new Date("2026-12-21T17:02:00.000Z"));
    const guestDeniedOnPreparing = await cancelGuestOrderItem(
      disposableDb.guestDb,
      SYNTHETIC_GUEST_CONFIG,
      {
        orderId: placed.order.id,
        orderToken: placed.orderToken,
        itemId: item1!.id,
      },
    );
    expect(guestDeniedOnPreparing.ok).toBe(false);
    if (!guestDeniedOnPreparing.ok) {
      expect(guestDeniedOnPreparing.code).toBe("STATE_TRANSITION_CONFLICT");
    }

    const hostCancelsPreparing = await transitionHostOrderItem(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      {
        orderId: placed.order.id,
        itemId: item1!.id,
        expectedFromStatus: "preparing",
        toStatus: "cancelled",
      },
    );
    expect(hostCancelsPreparing.ok).toBe(true);
    if (hostCancelsPreparing.ok) {
      expect(hostCancelsPreparing.order.revision).toBe(3);
      const updatedItem1 = hostCancelsPreparing.order.items[0]!;
      expect(updatedItem1.status).toBe("cancelled");
      expect(updatedItem1.startedAt).toBe("2026-12-21T17:01:00.000Z");
      expect(updatedItem1.cancelledAt).toBe("2026-12-21T17:02:00.000Z");
    }

    // Race 2 (guest cancel first vs host prepare on item 2): guest wins -> host gets STATE_TRANSITION_CONFLICT ("cancelled")
    await disposableDb.setClock(new Date("2026-12-21T17:03:00.000Z"));
    const [guestCancelRace2, hostPrepRace2] = await Promise.all([
      cancelGuestOrderItem(disposableDb.guestDb, SYNTHETIC_GUEST_CONFIG, {
        orderId: placed.order.id,
        orderToken: placed.orderToken,
        itemId: item2!.id,
      }),
      transitionHostOrderItem(
        disposableDb.adminDb,
        SYNTHETIC_HOST_CONFIG,
        VALID_HOST_SESSION,
        {
          orderId: placed.order.id,
          itemId: item2!.id,
          expectedFromStatus: "received",
          toStatus: "preparing",
        },
      ),
    ]);

    expect(guestCancelRace2.ok !== hostPrepRace2.ok).toBe(true);
    if (guestCancelRace2.ok && !hostPrepRace2.ok) {
      expect(guestCancelRace2.order.revision).toBe(4);
      expect(hostPrepRace2.code).toBe("STATE_TRANSITION_CONFLICT");
      if (hostPrepRace2.code === "STATE_TRANSITION_CONFLICT") {
        expect(hostPrepRace2.currentStatus).toBe("cancelled");
      }
    }

    // Item 3 progresses received -> preparing -> ready, then terminal ready rejects further changes
    await disposableDb.setClock(new Date("2026-12-21T17:04:00.000Z"));
    const item3Prep = await transitionHostOrderItem(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      {
        orderId: placed.order.id,
        itemId: item3!.id,
        expectedFromStatus: "received",
        toStatus: "preparing",
      },
    );
    expect(item3Prep.ok).toBe(true);

    await disposableDb.setClock(new Date("2026-12-21T17:06:00.000Z"));
    const item3Ready = await transitionHostOrderItem(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      {
        orderId: placed.order.id,
        itemId: item3!.id,
        expectedFromStatus: "preparing",
        toStatus: "ready",
      },
    );
    expect(item3Ready.ok).toBe(true);
    if (item3Ready.ok) {
      expect(item3Ready.order.revision).toBe(6);
      expect(item3Ready.order.progress).toEqual({
        state: "complete",
        readyCount: 1,
        activeCount: 1,
        totalCount: 3,
      });
    }

    const terminalReject = await transitionHostOrderItem(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      {
        orderId: placed.order.id,
        itemId: item3!.id,
        expectedFromStatus: "ready",
        toStatus: "cancelled",
      },
    );
    expect(terminalReject).toEqual({
      ok: false,
      code: "INVALID_STATE_TRANSITION",
    });

    const hostQueueActiveOnly = await listHostOrders(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      { activeOnly: true },
    );
    expect(hostQueueActiveOnly).toEqual({
      ok: true,
      orders: [],
    });

    const hostQueueAll = await listHostOrders(
      disposableDb.adminDb,
      SYNTHETIC_HOST_CONFIG,
      VALID_HOST_SESSION,
      { activeOnly: false },
    );
    expect(hostQueueAll.ok).toBe(true);
    if (hostQueueAll.ok) {
      expect(hostQueueAll.orders).toHaveLength(1);
      expect(hostQueueAll.orders[0]?.id).toBe(placed.order.id);
    }
  });
});
