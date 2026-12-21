import { describe, expect, it } from "vitest";
import {
  DRINK_KEYS,
  GUEST_ACCESS_TTL_MS,
  ORDER_ITEM_STATUSES,
  RECIPES,
  canTransitionOrderItemStatus,
  computeGuestAccessExpiresAt,
  getSortedDistinctRecipeKeys,
  isGuestAccessActive,
  serializeCanonicalCheckoutPayload,
  validateOrderCheckoutInput,
  validateOrderItemTimestamps,
  validatePickupName,
  validateSubmissionKey,
  type DrinkKey,
  type OrderActor,
  type OrderItemStatus,
} from "../index.js";

describe("E3 domain · pickup name & submission key validation", () => {
  it.each([
    ["Ana", true, "Ana"],
    ["  Ana María  ", true, "Ana María"],
    ["José-Luis", true, "José-Luis"],
    ["", false, null],
    ["   \t\n  ", false, null],
    ["Ana\u0000", false, null],
    ["Ana\nBeto", false, null],
    ["A".repeat(80), true, "A".repeat(80)],
    ["A".repeat(81), false, null],
  ])(
    "validates pickup name %j -> valid=%s",
    (input, expectedValid, expectedNormalized) => {
      const result = validatePickupName(input);
      expect(result.valid).toBe(expectedValid);
      if (result.valid) {
        expect(result.normalizedName).toBe(expectedNormalized);
      }
    },
  );

  it.each([
    ["sub_0123456789abcdef", true],
    ["  550e8400-e29b-41d4-a716-446655440000  ", true],
    ["short-key-12345", false],
    ["", false],
    ["has space inside 1234567890", false],
    ["k".repeat(257), false],
  ])("validates submission key %j -> valid=%s", (rawKey, expectedValid) => {
    const result = validateSubmissionKey(rawKey);
    expect(result.valid).toBe(expectedValid);
  });
});

describe("E3 domain · table-driven recipe constraints & checkout normalization", () => {
  const hotKeys = DRINK_KEYS.filter((key) => !RECIPES[key].allowsIce);
  const coldKeys = DRINK_KEYS.filter((key) => RECIPES[key].allowsIce);

  it.each(hotKeys)(
    "rejects non-none ice and accepts extraShot on hot recipe %s",
    (hotKey) => {
      const invalidIce = validateOrderCheckoutInput({
        pickupName: "Ana",
        items: [
          {
            recipeKey: hotKey,
            customization: { sweetness: "low", ice: "normal", extraShot: false },
          },
        ],
      });
      expect(invalidIce.valid).toBe(false);

      const validExtraShot = validateOrderCheckoutInput({
        pickupName: "Ana",
        items: [
          {
            recipeKey: hotKey,
            customization: { sweetness: "high", ice: "none", extraShot: true },
          },
        ],
      });
      expect(validExtraShot.valid).toBe(true);
    },
  );

  it.each(coldKeys)(
    "rejects extraShot and accepts all ice levels on cold recipe %s",
    (coldKey) => {
      const invalidExtra = validateOrderCheckoutInput({
        pickupName: "Ana",
        items: [
          {
            recipeKey: coldKey,
            customization: { sweetness: "none", ice: "extra", extraShot: true },
          },
        ],
      });
      expect(invalidExtra.valid).toBe(false);

      const validCold = validateOrderCheckoutInput({
        pickupName: "Ana",
        items: [
          {
            recipeKey: coldKey,
            customization: { sweetness: "medium", ice: "low", extraShot: false },
          },
        ],
      });
      expect(validCold.valid).toBe(true);
    },
  );

  it("rejects empty carts and unknown recipe keys", () => {
    expect(
      validateOrderCheckoutInput({ pickupName: "Ana", items: [] }).valid,
    ).toBe(false);

    expect(
      validateOrderCheckoutInput({
        pickupName: "Ana",
        items: [
          {
            recipeKey: "mocha_inventado" as DrinkKey,
            customization: { sweetness: "low", ice: "none", extraShot: false },
          },
        ],
      }).valid,
    ).toBe(false);
  });

  it("sorts distinct recipe keys lexicographically for deterministic transaction lock ordering", () => {
    const keys = getSortedDistinctRecipeKeys([
      {
        recipeKey: "latte",
        customization: { sweetness: "low", ice: "none", extraShot: false },
      },
      {
        recipeKey: "americano",
        customization: { sweetness: "none", ice: "none", extraShot: true },
      },
      {
        recipeKey: "latte",
        customization: { sweetness: "high", ice: "none", extraShot: true },
      },
      {
        recipeKey: "cold_brew",
        customization: { sweetness: "none", ice: "normal", extraShot: false },
      },
    ]);

    expect(keys).toEqual(["americano", "cold_brew", "latte"]);
  });

  it("produces identical canonical payloads after trimming pickup name and distinct payloads on any field change", () => {
    const first = validateOrderCheckoutInput({
      pickupName: "  Ana  ",
      items: [
        {
          recipeKey: "capuchino",
          customization: { sweetness: "low", ice: "none", extraShot: true },
        },
      ],
    });
    const second = validateOrderCheckoutInput({
      pickupName: "Ana",
      items: [
        {
          recipeKey: "capuchino",
          customization: { sweetness: "low", ice: "none", extraShot: true },
        },
      ],
    });
    const changedOption = validateOrderCheckoutInput({
      pickupName: "Ana",
      items: [
        {
          recipeKey: "capuchino",
          customization: { sweetness: "medium", ice: "none", extraShot: true },
        },
      ],
    });

    expect(first.valid && second.valid && changedOption.valid).toBe(true);
    if (first.valid && second.valid && changedOption.valid) {
      expect(serializeCanonicalCheckoutPayload(first.value)).toBe(
        serializeCanonicalCheckoutPayload(second.value),
      );
      expect(serializeCanonicalCheckoutPayload(first.value)).not.toBe(
        serializeCanonicalCheckoutPayload(changedOption.value),
      );
    }
  });
});

describe("E3 domain · exhaustive state transition & timestamp invariants", () => {
  const allowedSet = new Set([
    "received->preparing:host",
    "received->cancelled:host",
    "received->cancelled:guest",
    "preparing->ready:host",
    "preparing->cancelled:host",
  ]);

  const actors: readonly OrderActor[] = ["host", "guest"];
  const matrix: Array<[OrderItemStatus, OrderItemStatus, OrderActor, boolean]> =
    [];
  for (const from of ORDER_ITEM_STATUSES) {
    for (const to of ORDER_ITEM_STATUSES) {
      for (const actor of actors) {
        matrix.push([
          from,
          to,
          actor,
          allowedSet.has(`${from}->${to}:${actor}`),
        ]);
      }
    }
  }

  it.each(matrix)(
    "exhaustive matrix %s -> %s by %s === %s",
    (from, to, actor, expected) => {
      expect(canTransitionOrderItemStatus(from, to, actor)).toBe(expected);
    },
  );

  const t0 = new Date("2026-12-21T14:00:00.000Z");
  const t1 = new Date("2026-12-21T14:02:00.000Z");
  const t2 = new Date("2026-12-21T14:05:00.000Z");

  it.each([
    ["received", null, null, null, true],
    ["received", t0, null, null, false],
    ["preparing", t0, null, null, true],
    ["preparing", null, null, null, false],
    ["preparing", t0, t1, null, false],
    ["ready", t0, t1, null, true],
    ["ready", null, t1, null, false],
    ["ready", t2, t1, null, false],
    ["ready", t0, t1, t2, false],
    ["cancelled", null, null, t0, true],
    ["cancelled", t0, null, t1, true],
    ["cancelled", t1, null, t0, false],
    ["cancelled", t0, t1, t2, false],
    ["cancelled", null, null, null, false],
  ] as const)(
    "validates item timestamps for status=%s -> %s",
    (status, startedAt, readyAt, cancelledAt, expectedValid) => {
      expect(
        validateOrderItemTimestamps({
          status,
          startedAt,
          readyAt,
          cancelledAt,
        }),
      ).toBe(expectedValid);
    },
  );
});

describe("E3 domain · 24-hour UTC expiry boundaries with controlled clock", () => {
  const createdAt = new Date("2026-12-21T15:00:00.000Z");
  const expiresAt = computeGuestAccessExpiresAt(createdAt);

  it("computes exact creation + 24 hours UTC deadline regardless of local DST/midnight", () => {
    expect(GUEST_ACCESS_TTL_MS).toBe(24 * 60 * 60 * 1000);
    expect(expiresAt.toISOString()).toBe("2026-12-22T15:00:00.000Z");
  });

  it.each([
    ["at creation", "2026-12-21T15:00:00.000Z", null, true],
    ["1 ms before 24h deadline", "2026-12-22T14:59:59.999Z", null, true],
    ["at exact 24h deadline", "2026-12-22T15:00:00.000Z", null, false],
    ["1 ms after 24h deadline", "2026-12-22T15:00:00.001Z", null, false],
    [
      "before deadline but revoked",
      "2026-12-21T16:00:00.000Z",
      "2026-12-21T15:30:00.000Z",
      false,
    ],
  ])(
    "%s (%s) -> active=%s",
    (_label, clockIso, revokedIso, expectedActive) => {
      const clock = () => new Date(clockIso);
      expect(
        isGuestAccessActive(
          {
            expiresAt,
            revokedAt: revokedIso ? new Date(revokedIso) : null,
          },
          clock,
        ),
      ).toBe(expectedActive);
    },
  );
});
