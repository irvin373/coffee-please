import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertReleaseReadinessVerdict,
  evaluatePreviewIsolation,
  evaluateSmokeSuite,
  evaluateTwoDrinkJourney,
} from "./lib/e8-release-readiness-model.mjs";

function buildValidStackSmoke(label, adminOrigin) {
  return {
    label,
    guestHomeStatus: 200,
    adminHomeStatus: 200,
    guestMenuStatus: 200,
    guestMenuCacheControl: "private, no-store",
    guestMenuDrinkCount: 12,
    unauthAdminOperationsStatus: 401,
    unauthAdminOperationsCacheControl: "private, no-store",
    unauthAdminReportingStatus: 401,
    unauthAdminReportingCacheControl: "private, no-store",
    unauthAdminRealtimeStatus: 401,
    crossOriginGuestCheckoutStatus: 403,
    crossOriginAdminLoginStatus: 403,
    adminLoginRedirectStatus: 303,
    adminLoginCallbackUrl: `${adminOrigin}/auth/callback`,
    adminLoginPkceMethod: "s256",
    expectedAdminCallbackUrl: `${adminOrigin}/auth/callback`,
    menuRealtimeStatus: 200,
    menuRealtimeCacheControl: "private, no-store",
    menuRealtimeTopic: "coffee:menu",
    retentionOverdueNames: 0,
    retentionOverdueOrders: 0,
  };
}

function buildValidIsolationEvidence(overrides = {}) {
  return {
    misconfiguredPreview: {
      guestPrepareStatus: 503,
      guestMenuRealtimeStatus: 503,
      guestCheckoutEnabledInHtml: false,
      prodOrdersAfterProbe: 0,
    },
    devOrdersCount: 3,
    prodOrdersCount: 0,
    prodPickupNamesCount: 0,
    prodHostActiveQueueCount: 0,
    crossEnvGuestOrderReadStatus: 404,
    crossEnvGuestOrderReadCode: "GUEST_ACCESS_DENIED",
    crossEnvGuestRealtimeCredStatus: 404,
    crossEnvAdminOperationsStatus: 401,
    crossEnvAdminReportingStatus: 401,
    crossEnvAdminRealtimeStatus: 401,
    wrongHostOnProdRedirectedDenied: true,
    wrongHostOnProdOperationsStatus: 401,
    devTokenOnProdRealtimeOrderStatus: "CHANNEL_ERROR",
    devTokenOnProdRealtimeHostStatus: "CHANNEL_ERROR",
    devTokenOnProdRealtimeMenuStatus: "CHANNEL_ERROR",
    ...overrides,
  };
}

function buildValidJourneyEvidence(overrides = {}) {
  return {
    customizedDrinks: [
      {
        recipeKey: "capuchino",
        temperature: "hot",
        sweetness: "high",
        ice: "none",
        extraShot: true,
      },
      {
        recipeKey: "cold_brew_agua_con_gas",
        temperature: "cold",
        sweetness: "medium",
        ice: "extra",
        extraShot: false,
      },
    ],
    cartSummariesDistinct: true,
    availabilityToggleObservedLive: true,
    sameNameSecondGuestDeniedHttpStatus: 404,
    sameNameSecondGuestDeniedRealtimeStatus: "CHANNEL_ERROR",
    sameNameSecondGuestSawReadyAlert: false,
    cueCountAfterFirstReady: 1,
    cueCountAfterVisibilityReconcile: 1,
    reloadEmittedHistoricalAlert: false,
    idleReads: {
      guestA: 0,
      guestB: 0,
      host: 0,
    },
    outageReconnectBannerObserved: true,
    cueCountAfterReconnectReady: 2,
    reconnectAlertDrinkName: "Cold Brew con agua con gas",
    reconnectDuplicatedFirstDrinkAlert: false,
    expiryBoundary: {
      beforeExpiryGetStatus: 200,
      atExpiryGetStatus: 404,
      atExpiryRealtimeStatus: 404,
      atExpiryCancelStatus: 404,
      retainedNamesBeforeCleanup: 1,
      postExpiryRealtimeMessagesDelivered: 0,
    },
    reporting: {
      status: 200,
      cacheControl: "private, no-store",
      fulfilledOrders: 2,
      servedDrinks: 3,
      timedDrinks: 3,
      averagePreparationSeconds: 4,
      breakdownRecipes: ["americano", "capuchino", "cold_brew_agua_con_gas"],
      historyItemStatuses: ["ready", "ready", "ready"],
    },
    knownPickupNames: ['Lucía "Preview"', "Mismo Nombre", "Expira Pronto"],
    inspectedPayloads: {
      reportingJson: '{"ok":true,"report":{"fulfilledOrders":2,"servedDrinks":3}}',
      reportingPageText: "Informes Historial anónimo Capuchino Cold Brew con agua con gas",
    },
    ...overrides,
  };
}

describe("E8 S3 smoke checks, preview isolation, and two-drink journey model", () => {
  it("accepts clean smoke checks across both Development and Production stacks", () => {
    const verdict = evaluateSmokeSuite({
      development: buildValidStackSmoke("development", "http://localhost:3201"),
      production: buildValidStackSmoke("production", "http://localhost:3203"),
    });
    assert.equal(verdict.ok, true);
    assert.deepEqual(verdict.errors, []);
  });

  it("rejects smoke checks on missing no-store headers, wrong OAuth callback, or unclosed admin endpoints", () => {
    const verdict = evaluateSmokeSuite({
      development: {
        ...buildValidStackSmoke("development", "http://localhost:3201"),
        guestMenuCacheControl: "public, max-age=60",
        adminLoginCallbackUrl: "http://localhost:9999/auth/callback",
      },
      production: {
        ...buildValidStackSmoke("production", "http://localhost:3203"),
        unauthAdminReportingStatus: 200,
        retentionOverdueNames: 2,
      },
    });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.errors.some((e) => /cache-control/i.test(e)));
    assert.ok(verdict.errors.some((e) => /callback/i.test(e)));
    assert.ok(verdict.errors.some((e) => /unauthAdminReportingStatus/i.test(e)));
    assert.ok(verdict.errors.some((e) => /overdue/i.test(e)));
  });

  it("accepts complete preview-vs-production isolation evidence", () => {
    const verdict = evaluatePreviewIsolation(buildValidIsolationEvidence());
    assert.equal(verdict.ok, true);
    assert.deepEqual(verdict.errors, []);
  });

  it("rejects preview isolation if production receives preview orders, misconfigured preview stays open, or cross-env credentials subscribe", () => {
    const verdict = evaluatePreviewIsolation(
      buildValidIsolationEvidence({
        misconfiguredPreview: {
          guestPrepareStatus: 200,
          guestMenuRealtimeStatus: 200,
          guestCheckoutEnabledInHtml: true,
          prodOrdersAfterProbe: 1,
        },
        prodOrdersCount: 1,
        crossEnvAdminOperationsStatus: 200,
        devTokenOnProdRealtimeOrderStatus: "SUBSCRIBED",
      }),
    );
    assert.equal(verdict.ok, false);
    assert.ok(verdict.errors.some((e) => /misconfiguredPreview/i.test(e)));
    assert.ok(verdict.errors.some((e) => /prodOrdersCount/i.test(e)));
    assert.ok(verdict.errors.some((e) => /crossEnvAdminOperationsStatus/i.test(e)));
    assert.ok(verdict.errors.some((e) => /SUBSCRIBED|Realtime/i.test(e)));
  });

  it("accepts a complete E1-E7 two-drink customized synthetic journey with zero PII leakage", () => {
    const verdict = evaluateTwoDrinkJourney(buildValidJourneyEvidence());
    assert.equal(verdict.ok, true);
    assert.deepEqual(verdict.errors, []);
  });

  it("rejects two-drink journey on uncustomized drinks, idle polling, duplicate alerts, post-expiry broadcasts, or leaked pickup names", () => {
    const verdict = evaluateTwoDrinkJourney(
      buildValidJourneyEvidence({
        customizedDrinks: [
          {
            recipeKey: "latte",
            temperature: "hot",
            sweetness: "low",
            ice: "none",
            extraShot: false,
          },
        ],
        idleReads: { guestA: 2, guestB: 0, host: 1 },
        cueCountAfterFirstReady: 2,
        expiryBoundary: {
          beforeExpiryGetStatus: 200,
          atExpiryGetStatus: 404,
          atExpiryRealtimeStatus: 404,
          atExpiryCancelStatus: 404,
          retainedNamesBeforeCleanup: 1,
          postExpiryRealtimeMessagesDelivered: 1,
        },
        inspectedPayloads: {
          reportingJson: '{"leak":"Order for Lucía \\"Preview\\""}',
          reportingPageText: "Informes",
        },
      }),
    );
    assert.equal(verdict.ok, false);
    assert.ok(verdict.errors.some((e) => /two.*drinks|customizedDrinks/i.test(e)));
    assert.ok(verdict.errors.some((e) => /idle/i.test(e)));
    assert.ok(verdict.errors.some((e) => /cueCountAfterFirstReady/i.test(e)));
    assert.ok(verdict.errors.some((e) => /postExpiryRealtimeMessagesDelivered/i.test(e)));
    assert.ok(verdict.errors.some((e) => /pickup name/i.test(e)));
  });

  it("assertReleaseReadinessVerdict throws detailed errors when any verdict fails", () => {
    assert.doesNotThrow(() =>
      assertReleaseReadinessVerdict("smoke", { ok: true, errors: [] }),
    );
    assert.throws(
      () =>
        assertReleaseReadinessVerdict("isolation", {
          ok: false,
          errors: ["prodOrdersCount expected 0"],
        }),
      /isolation.*prodOrdersCount expected 0/i,
    );
  });
});
