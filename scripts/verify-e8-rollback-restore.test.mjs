import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  RESTORE_BEFORE_ACCESS_STEPS,
  RETENTION_CRON_JOB_NAME,
  ROLLBACK_REHEARSAL_STEPS,
  assertRehearsalVerdict,
  evaluateRestoreBeforeAccess,
  evaluateRollbackRehearsal,
  parseOrderRetentionStatusLine,
  summarizeHostReportingWindows,
} from "./lib/e8-rollback-restore-model.mjs";

function buildValidRollbackEvidence(overrides = {}) {
  return {
    steps: [...ROLLBACK_REHEARSAL_STEPS],
    acceptingOrdersBeforeRollback: true,
    acceptingOrdersDuringRollback: false,
    closedCheckoutRejected: true,
    closedCheckoutCode: "SERVICE_CLOSED",
    guestReadDuringRollbackSucceeded: true,
    hostQueueReadDuringRollbackSucceeded: true,
    initialActiveItems: 3,
    reconciledUnderHttpOnlyPosture: true,
    e6TriggersActive: true,
    e7TablesPresent: true,
    additiveSchemaErrors: 0,
    realtimeSignalsEmittedDuringRollback: 4,
    guestCancelledItems: 1,
    hostCompletedItems: 2,
    remainingActiveItems: 0,
    automaticDestructiveActionTaken: false,
    reporting: {
      expectedFulfilledOrders: 2,
      actualFulfilledOrders: 2,
      expectedServedDrinks: 3,
      actualServedDrinks: 3,
      cancelledItemsCountedAsServed: 0,
    },
    acceptingOrdersAfterReopen: true,
    reopenedCheckoutSucceeded: true,
    knownPickupNames: [
      "RollbackPickupAlpha",
      "RollbackPickupBravo",
      "RollbackPickupPostReopen",
    ],
    ...overrides,
  };
}

function buildSampleReportingWindows() {
  return [
    {
      fulfilledOrders: 1,
      servedDrinks: 1,
      timedDrinks: 1,
      averagePreparationSeconds: 60,
      breakdown: [
        {
          day: "2026-09-18",
          recipeKey: "latte",
          sweetness: "none",
          ice: "none",
          extraShot: false,
          servedDrinks: 1,
          timedDrinks: 1,
          averagePreparationSeconds: 60,
        },
      ],
      history: [],
    },
    {
      fulfilledOrders: 2,
      servedDrinks: 3,
      timedDrinks: 3,
      averagePreparationSeconds: 80,
      breakdown: [
        {
          day: "2026-12-19",
          recipeKey: "americano",
          sweetness: "low",
          ice: "none",
          extraShot: true,
          servedDrinks: 1,
          timedDrinks: 1,
          averagePreparationSeconds: 90,
        },
        {
          day: "2026-12-19",
          recipeKey: "latte",
          sweetness: "none",
          ice: "none",
          extraShot: false,
          servedDrinks: 1,
          timedDrinks: 1,
          averagePreparationSeconds: 120,
        },
        {
          day: "2026-12-22",
          recipeKey: "cold_brew",
          sweetness: "medium",
          ice: "normal",
          extraShot: false,
          servedDrinks: 1,
          timedDrinks: 1,
          averagePreparationSeconds: 30,
        },
      ],
      history: [
        {
          day: "2026-12-22",
          items: [
            {
              recipeKey: "cold_brew",
              sweetness: "medium",
              ice: "normal",
              extraShot: false,
              status: "ready",
            },
          ],
        },
        {
          day: "2026-12-19",
          items: [
            {
              recipeKey: "americano",
              sweetness: "low",
              ice: "none",
              extraShot: true,
              status: "ready",
            },
            {
              recipeKey: "latte",
              sweetness: "none",
              ice: "none",
              extraShot: false,
              status: "ready",
            },
          ],
        },
        {
          day: "2026-12-19",
          items: [
            {
              recipeKey: "espresso",
              sweetness: "none",
              ice: "none",
              extraShot: false,
              status: "cancelled",
            },
          ],
        },
      ],
    },
  ];
}

function buildValidRestoreEvidence(overrides = {}) {
  const report = summarizeHostReportingWindows(buildSampleReportingWindows());
  return {
    steps: [...RESTORE_BEFORE_ACCESS_STEPS],
    acceptingOrdersBeforeOpen: false,
    intakeClosedPhases: {
      restore: true,
      prePurgeCheck: true,
      retentionCleanup: true,
      statusCheck: true,
      reportingComparison: true,
      initialCronRun: true,
    },
    preCleanup: {
      expiredGuestTokenRejected: true,
      expiredPickupNamePhysicallyPresent: true,
      overdueNames: 4,
      overdueOrders: 2,
    },
    expectedDeletedNames: 4,
    expectedDeletedOrders: 2,
    cleanupPasses: [
      { deletedNames: 4, deletedOrders: 2, separateTransaction: true },
      { deletedNames: 0, deletedOrders: 0, separateTransaction: true },
    ],
    postCleanupStatus: {
      overdueNames: 0,
      overdueOrders: 0,
      oldestNameSeconds: 0,
      oldestOrderSeconds: 0,
      rawStatusLine: "0|0|0|0||||",
    },
    postCleanupRecords: {
      freshPickupNamesCount: 1,
      freshGuestTokenReadable: true,
      survivingUnder90dOrdersCount: 3,
      expiredPickupNamesCount: 0,
      expiredOrdersCount: 0,
      expiredOrderItemsCount: 0,
      expiredOrderAccessCount: 0,
    },
    preRestoreReport: structuredClone(report),
    postCleanupReport: structuredClone(report),
    scheduler: {
      jobName: RETENTION_CRON_JOB_NAME,
      jobPresent: true,
      active: true,
      lastRunStatus: "succeeded",
      lastSuccessAt: "2026-12-22 04:55:00+00",
      succeededBeforeOpen: true,
    },
    acceptingOrdersAfterOpen: true,
    knownPickupNames: [
      "FreshSyntheticLabel",
      "MidFulfilledSyntheticLabel",
      "MidCancelledSyntheticLabel",
      "OldFulfilledSyntheticLabel",
      "OldCancelledSyntheticLabel",
    ],
    ...overrides,
  };
}

describe("evaluateRollbackRehearsal", () => {
  it("accepts a complete failed-release rollback rehearsal that reconciles in-flight drinks and reopens cleanly", () => {
    const result = evaluateRollbackRehearsal(buildValidRollbackEvidence());
    assert.equal(result.ok, true, `Unexpected errors: ${result.errors.join("; ")}`);
    assert.deepEqual(result.errors, []);
  });

  it("rejects rollback rehearsal when intake remains open during rollback", () => {
    const result = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({ acceptingOrdersDuringRollback: true }),
    );
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes("acceptingOrdersDuringRollback")));
  });

  it("rejects rollback rehearsal when new guest checkouts do not fail closed with SERVICE_CLOSED", () => {
    const allowedCheckout = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({ closedCheckoutRejected: false }),
    );
    assert.equal(allowedCheckout.ok, false);
    assert.ok(allowedCheckout.errors.some((err) => err.includes("closedCheckoutRejected")));

    const wrongCode = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({ closedCheckoutCode: "DRINKS_UNAVAILABLE" }),
    );
    assert.equal(wrongCode.ok, false);
    assert.ok(wrongCode.errors.some((err) => err.includes("SERVICE_CLOSED")));
  });

  it("rejects rollback rehearsal when any active received or preparing drink remains stranded", () => {
    const result = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({ remainingActiveItems: 1 }),
    );
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes("remainingActiveItems")));
  });

  it("rejects rollback rehearsal when additive E6/E7 schema objects fail during HTTP-only SQL operations", () => {
    const schemaErrorResult = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({ additiveSchemaErrors: 1 }),
    );
    assert.equal(schemaErrorResult.ok, false);
    assert.ok(schemaErrorResult.errors.some((err) => err.includes("additiveSchemaErrors")));

    const inactiveTriggerResult = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({
        e6TriggersActive: false,
        realtimeSignalsEmittedDuringRollback: 0,
      }),
    );
    assert.equal(inactiveTriggerResult.ok, false);
    assert.ok(inactiveTriggerResult.errors.some((err) => err.includes("e6TriggersActive")));
  });

  it("rejects rollback rehearsal when required steps are missing or out of order", () => {
    const missingStep = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({
        steps: ROLLBACK_REHEARSAL_STEPS.filter((step) => step !== "close-intake"),
      }),
    );
    assert.equal(missingStep.ok, false);
    assert.ok(missingStep.errors.some((err) => err.includes("steps")));

    const outOfOrder = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({
        steps: [
          ROLLBACK_REHEARSAL_STEPS[0],
          ROLLBACK_REHEARSAL_STEPS[3],
          ROLLBACK_REHEARSAL_STEPS[1],
          ROLLBACK_REHEARSAL_STEPS[2],
          ROLLBACK_REHEARSAL_STEPS[4],
        ],
      }),
    );
    assert.equal(outOfOrder.ok, false);
    assert.ok(outOfOrder.errors.some((err) => err.includes("steps")));
  });

  it("rejects rollback rehearsal when automatic destructive data actions occur or reporting drifts", () => {
    const destructiveResult = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({ automaticDestructiveActionTaken: true }),
    );
    assert.equal(destructiveResult.ok, false);
    assert.ok(
      destructiveResult.errors.some((err) => err.includes("automaticDestructiveActionTaken")),
    );

    const driftResult = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({
        reporting: {
          expectedFulfilledOrders: 2,
          actualFulfilledOrders: 3,
          expectedServedDrinks: 3,
          actualServedDrinks: 4,
          cancelledItemsCountedAsServed: 1,
        },
      }),
    );
    assert.equal(driftResult.ok, false);
    assert.ok(driftResult.errors.some((err) => err.includes("reporting")));
  });

  it("rejects rollback rehearsal when intake does not reopen cleanly or leaks pickup names", () => {
    const failedReopen = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({ reopenedCheckoutSucceeded: false }),
    );
    assert.equal(failedReopen.ok, false);
    assert.ok(failedReopen.errors.some((err) => err.includes("reopenedCheckoutSucceeded")));

    const leakedName = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({
        debugSummary: "Reconciled order for RollbackPickupAlpha",
      }),
    );
    assert.equal(leakedName.ok, false);
    assert.ok(leakedName.errors.some((err) => err.includes("pickup name")));
  });
});

describe("summarizeHostReportingWindows and evaluateRestoreBeforeAccess", () => {
  it("summarizes disjoint read_host_reporting windows into canonical totals, daily rollups, and drink rollups", () => {
    const summary = summarizeHostReportingWindows(buildSampleReportingWindows());
    assert.equal(summary.fulfilledOrders, 3);
    assert.equal(summary.servedDrinks, 4);
    assert.equal(summary.timedDrinks, 4);
    assert.equal(summary.averagePreparationSeconds, 75);
    assert.deepEqual(summary.daily, [
      {
        day: "2026-09-18",
        servedDrinks: 1,
        timedDrinks: 1,
        averagePreparationSeconds: 60,
      },
      {
        day: "2026-12-19",
        servedDrinks: 2,
        timedDrinks: 2,
        averagePreparationSeconds: 105,
      },
      {
        day: "2026-12-22",
        servedDrinks: 1,
        timedDrinks: 1,
        averagePreparationSeconds: 30,
      },
    ]);
    assert.deepEqual(summary.drinks, [
      {
        recipeKey: "americano",
        sweetness: "low",
        ice: "none",
        extraShot: true,
        servedDrinks: 1,
        timedDrinks: 1,
        averagePreparationSeconds: 90,
      },
      {
        recipeKey: "cold_brew",
        sweetness: "medium",
        ice: "normal",
        extraShot: false,
        servedDrinks: 1,
        timedDrinks: 1,
        averagePreparationSeconds: 30,
      },
      {
        recipeKey: "latte",
        sweetness: "none",
        ice: "none",
        extraShot: false,
        servedDrinks: 2,
        timedDrinks: 2,
        averagePreparationSeconds: 90,
      },
    ]);
  });

  it("accepts a complete restore-before-access rehearsal including multi-pass cleanup ending in zero deletions", () => {
    const singleBatch = evaluateRestoreBeforeAccess(buildValidRestoreEvidence());
    assert.equal(singleBatch.ok, true, `Unexpected errors: ${singleBatch.errors.join("; ")}`);

    const multiBatch = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        expectedDeletedNames: 1205,
        expectedDeletedOrders: 1200,
        cleanupPasses: [
          { deletedNames: 1205, deletedOrders: 1000, separateTransaction: true },
          { deletedNames: 0, deletedOrders: 200, separateTransaction: true },
          { deletedNames: 0, deletedOrders: 0, separateTransaction: true },
        ],
      }),
    );
    assert.equal(multiBatch.ok, true, `Unexpected errors: ${multiBatch.errors.join("; ")}`);
  });

  it("rejects restore rehearsal when intake opens early during any pre-readiness phase", () => {
    const openFlag = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({ acceptingOrdersBeforeOpen: true }),
    );
    assert.equal(openFlag.ok, false);
    assert.ok(openFlag.errors.some((err) => err.includes("acceptingOrdersBeforeOpen")));

    const openDuringCron = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        intakeClosedPhases: {
          restore: true,
          prePurgeCheck: true,
          retentionCleanup: true,
          statusCheck: true,
          reportingComparison: true,
          initialCronRun: false,
        },
      }),
    );
    assert.equal(openDuringCron.ok, false);
    assert.ok(openDuringCron.errors.some((err) => err.includes("initialCronRun")));
  });

  it("rejects restore rehearsal when expired >=24h guest token is not denied prior to physical cleanup", () => {
    const result = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        preCleanup: {
          expiredGuestTokenRejected: false,
          expiredPickupNamePhysicallyPresent: true,
          overdueNames: 4,
          overdueOrders: 2,
        },
      }),
    );
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes("expiredGuestTokenRejected")));
  });

  it("rejects restore rehearsal when cleanup_order_retention omits the terminal {0, 0} pass, shares a transaction, or mismatches expected deletion counts", () => {
    const missingTerminalZeroPass = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        cleanupPasses: [
          { deletedNames: 4, deletedOrders: 2, separateTransaction: true },
        ],
      }),
    );
    assert.equal(missingTerminalZeroPass.ok, false);
    assert.ok(missingTerminalZeroPass.errors.some((err) => err.includes("terminal")));

    const sharedTx = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        cleanupPasses: [
          { deletedNames: 4, deletedOrders: 2, separateTransaction: false },
          { deletedNames: 0, deletedOrders: 0, separateTransaction: true },
        ],
      }),
    );
    assert.equal(sharedTx.ok, false);
    assert.ok(sharedTx.errors.some((err) => err.includes("separateTransaction")));

    const countMismatch = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        expectedDeletedOrders: 3,
      }),
    );
    assert.equal(countMismatch.ok, false);
    assert.ok(countMismatch.errors.some((err) => err.includes("expectedDeletedOrders")));
  });

  it("rejects restore rehearsal when order-retention-status.sql reports remaining overdue names or orders", () => {
    const overdueResult = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        postCleanupStatus: {
          overdueNames: 1,
          overdueOrders: 0,
          oldestNameSeconds: 45,
          oldestOrderSeconds: 0,
          rawStatusLine: "1|0|45|0||||",
        },
      }),
    );
    assert.equal(overdueResult.ok, false);
    assert.ok(overdueResult.errors.some((err) => err.includes("overdueNames")));
  });

  it("rejects restore rehearsal when expired rows survive purge or fresh/<90d rows are destroyed", () => {
    const survivingExpired = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        postCleanupRecords: {
          freshPickupNamesCount: 1,
          freshGuestTokenReadable: true,
          survivingUnder90dOrdersCount: 3,
          expiredPickupNamesCount: 0,
          expiredOrdersCount: 1,
          expiredOrderItemsCount: 1,
          expiredOrderAccessCount: 1,
        },
      }),
    );
    assert.equal(survivingExpired.ok, false);
    assert.ok(survivingExpired.errors.some((err) => err.includes("expiredOrdersCount")));

    const lostFresh = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        postCleanupRecords: {
          freshPickupNamesCount: 0,
          freshGuestTokenReadable: false,
          survivingUnder90dOrdersCount: 3,
          expiredPickupNamesCount: 0,
          expiredOrdersCount: 0,
          expiredOrderItemsCount: 0,
          expiredOrderAccessCount: 0,
        },
      }),
    );
    assert.equal(lostFresh.ok, false);
    assert.ok(lostFresh.errors.some((err) => err.includes("freshPickupNamesCount")));
  });

  it("rejects restore rehearsal when pre-restore and post-cleanup read_host_reporting totals, daily, or drinks diverge", () => {
    const base = buildValidRestoreEvidence();
    const driftedDrinks = structuredClone(base.postCleanupReport);
    driftedDrinks.drinks[0].servedDrinks += 1;

    const driftResult = evaluateRestoreBeforeAccess({
      ...base,
      postCleanupReport: driftedDrinks,
    });
    assert.equal(driftResult.ok, false);
    assert.ok(driftResult.errors.some((err) => err.includes("drinks")));

    const driftedTotals = structuredClone(base.postCleanupReport);
    driftedTotals.fulfilledOrders += 1;
    const totalDriftResult = evaluateRestoreBeforeAccess({
      ...base,
      postCleanupReport: driftedTotals,
    });
    assert.equal(totalDriftResult.ok, false);
    assert.ok(totalDriftResult.errors.some((err) => err.includes("fulfilledOrders")));
  });

  it("rejects restore rehearsal when pg_cron has not succeeded before intake reopens", () => {
    const unverifiedCron = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        scheduler: {
          jobName: RETENTION_CRON_JOB_NAME,
          jobPresent: true,
          active: true,
          lastRunStatus: "failed",
          lastSuccessAt: "",
          succeededBeforeOpen: false,
        },
      }),
    );
    assert.equal(unverifiedCron.ok, false);
    assert.ok(unverifiedCron.errors.some((err) => err.includes("lastRunStatus")));
  });

  it("rejects restore rehearsal when any pickup-name string leaks into status, report, or evidence summaries", () => {
    const base = buildValidRestoreEvidence();
    const leaked = evaluateRestoreBeforeAccess({
      ...base,
      postCleanupStatus: {
        ...base.postCleanupStatus,
        rawStatusLine: "0|0|0|0|OldFulfilledSyntheticLabel|||",
      },
    });
    assert.equal(leaked.ok, false);
    assert.ok(leaked.errors.some((err) => err.includes("pickup name")));
  });

  it("parses order-retention-status.sql pipe-delimited output before and after pg_cron installation", () => {
    const unscheduled = parseOrderRetentionStatusLine("4|2|8121600.25|432000.5||||");
    assert.deepEqual(unscheduled, {
      overdueNames: 4,
      overdueOrders: 2,
      oldestNameSeconds: 8121600.25,
      oldestOrderSeconds: 432000.5,
      jobPresent: false,
      active: false,
      lastRunStatus: "",
      lastFinishedAt: "",
      lastSuccessAt: "",
      rawStatusLine: "4|2|8121600.25|432000.5||||",
    });

    const scheduled = parseOrderRetentionStatusLine(
      "0|0|0|0|t|succeeded|2026-12-22 04:55:00+00|2026-12-22 04:55:00+00",
    );
    assert.deepEqual(scheduled, {
      overdueNames: 0,
      overdueOrders: 0,
      oldestNameSeconds: 0,
      oldestOrderSeconds: 0,
      jobPresent: true,
      active: true,
      lastRunStatus: "succeeded",
      lastFinishedAt: "2026-12-22 04:55:00+00",
      lastSuccessAt: "2026-12-22 04:55:00+00",
      rawStatusLine: "0|0|0|0|t|succeeded|2026-12-22 04:55:00+00|2026-12-22 04:55:00+00",
    });
  });

  it("assertRehearsalVerdict passes on clean verdicts and throws detailed invariant violations on failure", () => {
    assert.doesNotThrow(() => {
      assertRehearsalVerdict("rollback rehearsal", { ok: true, errors: [] });
    });

    assert.throws(
      () => {
        assertRehearsalVerdict("restore rehearsal", {
          ok: false,
          errors: ["overdueNames must equal 0", "lastRunStatus must equal succeeded"],
        });
      },
      /restore rehearsal failed: overdueNames must equal 0; lastRunStatus must equal succeeded/,
    );
  });

  it("enforces applying E7 retention migration before cleanup when a restored backup predates E7", () => {
    const missingMigration = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        backupPredatesE7: true,
        retentionMigrationAppliedBeforeCleanup: false,
      }),
    );
    assert.equal(missingMigration.ok, false);
    assert.ok(
      missingMigration.errors.some((err) =>
        err.includes("retentionMigrationAppliedBeforeCleanup"),
      ),
    );

    const appliedMigration = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        backupPredatesE7: true,
        retentionMigrationAppliedBeforeCleanup: true,
      }),
    );
    assert.equal(appliedMigration.ok, true, appliedMigration.errors.join("; "));
  });
});

describe("S2 verifier regression probes (window overlap, status parsing, report completeness, and escaped PII leaks)", () => {
  it("rejects overlapping read_host_reporting windows instead of double-counting totals", () => {
    const overlappingWindow = {
      fulfilledOrders: 1,
      servedDrinks: 1,
      timedDrinks: 1,
      averagePreparationSeconds: 60,
      breakdown: [
        {
          day: "2026-11-15",
          recipeKey: "latte",
          sweetness: "none",
          ice: "none",
          extraShot: false,
          servedDrinks: 1,
          timedDrinks: 1,
          averagePreparationSeconds: 60,
        },
      ],
      history: [
        {
          day: "2026-11-15",
          items: [
            {
              recipeKey: "latte",
              sweetness: "none",
              ice: "none",
              extraShot: false,
              status: "ready",
            },
          ],
        },
      ],
    };

    assert.throws(
      () =>
        summarizeHostReportingWindows([
          overlappingWindow,
          structuredClone(overlappingWindow),
        ]),
      /overlap|duplicate|disjoint/i,
    );
  });

  it("produces identical descending history ordering regardless of disjoint window input order", () => {
    const [olderWindow, recentWindow] = buildSampleReportingWindows();
    const olderWithHistory = {
      ...olderWindow,
      history: [
        {
          day: "2026-10-15",
          items: [
            {
              recipeKey: "latte",
              sweetness: "none",
              ice: "none",
              extraShot: false,
              status: "ready",
            },
          ],
        },
      ],
    };

    const oldestFirst = summarizeHostReportingWindows([olderWithHistory, recentWindow]);
    const newestFirst = summarizeHostReportingWindows([recentWindow, olderWithHistory]);
    assert.deepEqual(newestFirst, oldestFirst);
    assert.deepEqual(
      newestFirst.history.map((entry) => entry.day),
      ["2026-12-22", "2026-12-19", "2026-12-19", "2026-10-15"],
    );
  });

  it("rejects malformed numeric, negative, empty, boolean, and multi-line inputs in parseOrderRetentionStatusLine", () => {
    for (const invalidLine of [
      "0corrupt|0bad|0junk|0trash|t|succeeded|2026-12-22 04:55:00+00|2026-12-22 04:55:00+00",
      "0.9|0|0|0|t|succeeded|2026-12-22 04:55:00+00|2026-12-22 04:55:00+00",
      "-1|0|0|0|t|succeeded|2026-12-22 04:55:00+00|2026-12-22 04:55:00+00",
      "0|0|-0.5|0|t|succeeded|2026-12-22 04:55:00+00|2026-12-22 04:55:00+00",
      "0|0|0|0|invalid|succeeded|2026-12-22 04:55:00+00|2026-12-22 04:55:00+00",
      "||||t|succeeded|2026-12-22 04:55:00+00|2026-12-22 04:55:00+00",
      "0|0|0|0|t|succeeded|2026-12-22 04:55:00+00|2026-12-22 04:55:00+00\nextra",
    ]) {
      assert.throws(
        () => parseOrderRetentionStatusLine(invalidLine),
        `Expected parseOrderRetentionStatusLine to throw for: ${invalidLine}`,
      );
    }
  });

  it("rejects incomplete or impossible preRestoreReport and postCleanupReport payloads", () => {
    const missingFields = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        preRestoreReport: { fulfilledOrders: 2 },
        postCleanupReport: { fulfilledOrders: 2 },
      }),
    );
    assert.equal(missingFields.ok, false);

    const zeroServedForFulfilled = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        preRestoreReport: {
          fulfilledOrders: 2,
          servedDrinks: 0,
          timedDrinks: 0,
          averagePreparationSeconds: null,
          breakdown: [],
        },
        postCleanupReport: {
          fulfilledOrders: 2,
          servedDrinks: 0,
          timedDrinks: 0,
          averagePreparationSeconds: null,
          breakdown: [],
        },
      }),
    );
    assert.equal(zeroServedForFulfilled.ok, false);
  });

  it("detects leaked synthetic pickup names containing double quotes or backslashes", () => {
    const quotedRollbackLeak = evaluateRollbackRehearsal(
      buildValidRollbackEvidence({
        knownPickupNames: ['Ana "La Jefa"'],
        debugSummary: 'Reconciled order for Ana "La Jefa"',
      }),
    );
    assert.equal(quotedRollbackLeak.ok, false);
    assert.ok(quotedRollbackLeak.errors.some((err) => err.includes("pickup name")));

    const backslashRestoreLeak = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        knownPickupNames: ["O\\Brien"],
        debugSummary: "Restored row for O\\Brien",
      }),
    );
    assert.equal(backslashRestoreLeak.ok, false);
    assert.ok(backslashRestoreLeak.errors.some((err) => err.includes("pickup name")));
  });

  it("rejects every individual closed-intake restore phase violation and premature zero cleanup pass", () => {
    for (const phase of [
      "restore",
      "prePurgeCheck",
      "retentionCleanup",
      "statusCheck",
      "reportingComparison",
      "initialCronRun",
    ]) {
      const base = buildValidRestoreEvidence();
      const verdict = evaluateRestoreBeforeAccess({
        ...base,
        intakeClosedPhases: {
          ...base.intakeClosedPhases,
          [phase]: false,
        },
      });
      assert.equal(verdict.ok, false, `Expected failure when ${phase} is not closed`);
    }

    const prematureZeroPass = evaluateRestoreBeforeAccess(
      buildValidRestoreEvidence({
        cleanupPasses: [
          { deletedNames: 0, deletedOrders: 0, separateTransaction: true },
          { deletedNames: 4, deletedOrders: 2, separateTransaction: true },
          { deletedNames: 0, deletedOrders: 0, separateTransaction: true },
        ],
      }),
    );
    assert.equal(prematureZeroPass.ok, false);
  });
});
