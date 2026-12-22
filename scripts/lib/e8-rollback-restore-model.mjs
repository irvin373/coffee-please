export const ROLLBACK_REHEARSAL_STEPS = Object.freeze([
  "open-intake-and-seed-inflight-orders",
  "close-intake",
  "verify-closed-intake-rejects-checkout",
  "reconcile-inflight-orders-http-only",
  "reopen-intake-and-verify-checkout",
]);

export const RESTORE_BEFORE_ACCESS_STEPS = Object.freeze([
  "restore-snapshot-with-intake-closed",
  "verify-expired-guest-token-denied-before-purge",
  "purge-retention-in-separate-transactions",
  "verify-zero-overdue-status",
  "verify-surviving-and-purged-records",
  "compare-pre-restore-and-post-cleanup-reporting",
  "enable-pg-cron-and-verify-succeeded-run",
  "open-intake-after-readiness",
]);

export const REQUIRED_RESTORE_CLOSED_PHASES = Object.freeze([
  "restore",
  "prePurgeCheck",
  "retentionCleanup",
  "statusCheck",
  "reportingComparison",
  "initialCronRun",
]);

// Matches supabase/ops/install-order-retention.sql and supabase/ops/order-retention-status.sql.
export const RETENTION_CRON_JOB_NAME = "coffee-order-retention";

export function parseOrderRetentionStatusLine(rawLine) {
  if (typeof rawLine !== "string") {
    throw new TypeError("Expected a status line string from order-retention-status.sql.");
  }
  const singleLine = rawLine.replace(/\r?\n$/, "");
  if (singleLine.length === 0 || /[\r\n]/.test(singleLine)) {
    throw new Error(
      "Expected a single non-empty status line from order-retention-status.sql.",
    );
  }

  const parts = singleLine.split("|");
  if (parts.length !== 8) {
    throw new Error(
      `Expected 8 pipe-delimited columns from order-retention-status.sql, received ${parts.length}.`,
    );
  }
  const [
    overdueNamesRaw,
    overdueOrdersRaw,
    oldestNameSecondsRaw,
    oldestOrderSecondsRaw,
    activeRaw,
    lastRunStatus,
    lastFinishedAt,
    lastSuccessAt,
  ] = parts;

  if (!/^\d+$/.test(overdueNamesRaw) || !/^\d+$/.test(overdueOrdersRaw)) {
    throw new Error(
      "overdue_names and overdue_orders must be non-negative integer strings.",
    );
  }

  if (
    !/^\d+(?:\.\d+)?$/.test(oldestNameSecondsRaw) ||
    !/^\d+(?:\.\d+)?$/.test(oldestOrderSecondsRaw)
  ) {
    throw new Error(
      "oldest_name_seconds and oldest_order_seconds must be finite non-negative numeric strings.",
    );
  }

  if (activeRaw !== "" && activeRaw !== "t" && activeRaw !== "f") {
    throw new Error(
      `Invalid pg_cron active flag in order-retention-status.sql output: ${activeRaw}`,
    );
  }

  const overdueNames = Number(overdueNamesRaw);
  const overdueOrders = Number(overdueOrdersRaw);
  const oldestNameSeconds = Number(oldestNameSecondsRaw);
  const oldestOrderSeconds = Number(oldestOrderSecondsRaw);

  if (
    !Number.isSafeInteger(overdueNames) ||
    !Number.isSafeInteger(overdueOrders) ||
    !Number.isFinite(oldestNameSeconds) ||
    !Number.isFinite(oldestOrderSeconds)
  ) {
    throw new Error("Numeric values in order-retention-status.sql output are out of range.");
  }

  return {
    overdueNames,
    overdueOrders,
    oldestNameSeconds,
    oldestOrderSeconds,
    jobPresent: activeRaw === "t" || activeRaw === "f",
    active: activeRaw === "t",
    lastRunStatus,
    lastFinishedAt,
    lastSuccessAt,
    rawStatusLine: singleLine,
  };
}

function roundSeconds(value) {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

function hasExactSteps(actualSteps, expectedSteps) {
  return (
    Array.isArray(actualSteps) &&
    actualSteps.length === expectedSteps.length &&
    expectedSteps.every((step, index) => actualSteps[index] === step)
  );
}

function collectInspectableStrings(value, output, seen = new WeakSet()) {
  if (typeof value === "string") {
    output.push(value);
    return;
  }
  if (!value || typeof value !== "object") {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (const element of value) {
      collectInspectableStrings(element, output, seen);
    }
    return;
  }

  for (const [key, nested] of Object.entries(value)) {
    output.push(key);
    collectInspectableStrings(nested, output, seen);
  }
}

function collectPickupNameLeaks(evidence, errors) {
  if (
    !Array.isArray(evidence.knownPickupNames) ||
    evidence.knownPickupNames.length === 0 ||
    evidence.knownPickupNames.some(
      (name) => typeof name !== "string" || name.trim().length === 0,
    )
  ) {
    errors.push(
      "knownPickupNames must be a non-empty list of synthetic pickup names used during rehearsal.",
    );
    return;
  }

  const { knownPickupNames, ...inspectable } = evidence;
  const rawStrings = [];
  collectInspectableStrings(inspectable, rawStrings);
  const loweredStrings = rawStrings.map((entry) => entry.toLowerCase());
  const serialized = JSON.stringify(inspectable).toLowerCase();

  for (const rawName of knownPickupNames) {
    const normalized = rawName.trim().toLowerCase();
    if (
      loweredStrings.some((candidate) => candidate.includes(normalized)) ||
      serialized.includes(normalized)
    ) {
      errors.push("Serialized rehearsal summary leaked a synthetic pickup name.");
      return;
    }
  }
}

function collectWindowDays(report) {
  const days = [];
  if (typeof report.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(report.from)) {
    days.push(report.from);
  }
  if (typeof report.through === "string" && /^\d{4}-\d{2}-\d{2}$/.test(report.through)) {
    if (typeof report.from === "string" && report.through < report.from) {
      throw new Error(
        `Invalid read_host_reporting window range: ${report.from} > ${report.through}.`,
      );
    }
    days.push(report.through);
  }
  for (const line of report.breakdown ?? []) {
    if (line && line.day !== undefined && line.day !== null) {
      days.push(String(line.day));
    }
  }
  for (const entry of report.daily ?? []) {
    if (entry && entry.day !== undefined && entry.day !== null) {
      days.push(String(entry.day));
    }
  }
  for (const entry of report.history ?? []) {
    if (entry && entry.day !== undefined && entry.day !== null) {
      days.push(String(entry.day));
    }
  }
  return days;
}

export function summarizeHostReportingWindows(windows) {
  if (!Array.isArray(windows)) {
    throw new TypeError("Expected an array of read_host_reporting window payloads.");
  }

  let fulfilledOrders = 0;
  let servedDrinks = 0;
  let timedDrinks = 0;
  let totalDurationSeconds = 0;

  const dailyMap = new Map();
  const drinksMap = new Map();
  const breakdown = [];
  const observedSpans = [];

  for (const report of windows) {
    if (!report || typeof report !== "object") {
      throw new TypeError("Each read_host_reporting window must be an object.");
    }

    const windowDays = collectWindowDays(report).sort();
    if (windowDays.length > 0) {
      const minDay = windowDays[0];
      const maxDay = windowDays[windowDays.length - 1];
      for (const prior of observedSpans) {
        if (!(maxDay < prior.minDay || minDay > prior.maxDay)) {
          throw new Error(
            `Reporting windows must be disjoint; detected overlapping day spans [${prior.minDay}, ${prior.maxDay}] and [${minDay}, ${maxDay}].`,
          );
        }
      }
      observedSpans.push({ minDay, maxDay });
    }

    fulfilledOrders += Number(report.fulfilledOrders ?? 0);
    servedDrinks += Number(report.servedDrinks ?? 0);
    timedDrinks += Number(report.timedDrinks ?? 0);

    for (const line of report.breakdown ?? []) {
      const lineServed = Number(line.servedDrinks ?? 0);
      const lineTimed = Number(line.timedDrinks ?? 0);
      const lineAverage =
        line.averagePreparationSeconds === null ||
        line.averagePreparationSeconds === undefined
          ? null
          : Number(line.averagePreparationSeconds);
      const lineDuration =
        lineAverage !== null && lineTimed > 0 ? lineAverage * lineTimed : 0;

      totalDurationSeconds += lineDuration;

      breakdown.push({
        day: String(line.day),
        recipeKey: String(line.recipeKey),
        sweetness: String(line.sweetness),
        ice: String(line.ice),
        extraShot: Boolean(line.extraShot),
        servedDrinks: lineServed,
        timedDrinks: lineTimed,
        averagePreparationSeconds:
          lineAverage === null ? null : roundSeconds(lineAverage),
      });

      const dayEntry = dailyMap.get(line.day) ?? {
        day: String(line.day),
        servedDrinks: 0,
        timedDrinks: 0,
        durationSeconds: 0,
      };
      dayEntry.servedDrinks += lineServed;
      dayEntry.timedDrinks += lineTimed;
      dayEntry.durationSeconds += lineDuration;
      dailyMap.set(line.day, dayEntry);

      const drinkKey = [
        line.recipeKey,
        line.sweetness,
        line.ice,
        Boolean(line.extraShot),
      ].join("|");
      const drinkEntry = drinksMap.get(drinkKey) ?? {
        recipeKey: String(line.recipeKey),
        sweetness: String(line.sweetness),
        ice: String(line.ice),
        extraShot: Boolean(line.extraShot),
        servedDrinks: 0,
        timedDrinks: 0,
        durationSeconds: 0,
      };
      drinkEntry.servedDrinks += lineServed;
      drinkEntry.timedDrinks += lineTimed;
      drinkEntry.durationSeconds += lineDuration;
      drinksMap.set(drinkKey, drinkEntry);
    }
  }

  breakdown.sort((left, right) => {
    return (
      left.day.localeCompare(right.day) ||
      left.recipeKey.localeCompare(right.recipeKey) ||
      left.sweetness.localeCompare(right.sweetness) ||
      left.ice.localeCompare(right.ice) ||
      Number(left.extraShot) - Number(right.extraShot)
    );
  });

  const daily = [...dailyMap.values()]
    .sort((left, right) => left.day.localeCompare(right.day))
    .map((entry) => ({
      day: entry.day,
      servedDrinks: entry.servedDrinks,
      timedDrinks: entry.timedDrinks,
      averagePreparationSeconds:
        entry.timedDrinks > 0
          ? roundSeconds(entry.durationSeconds / entry.timedDrinks)
          : null,
    }));

  const drinks = [...drinksMap.values()]
    .sort((left, right) => {
      return (
        left.recipeKey.localeCompare(right.recipeKey) ||
        left.sweetness.localeCompare(right.sweetness) ||
        left.ice.localeCompare(right.ice) ||
        Number(left.extraShot) - Number(right.extraShot)
      );
    })
    .map((entry) => ({
      recipeKey: entry.recipeKey,
      sweetness: entry.sweetness,
      ice: entry.ice,
      extraShot: entry.extraShot,
      servedDrinks: entry.servedDrinks,
      timedDrinks: entry.timedDrinks,
      averagePreparationSeconds:
        entry.timedDrinks > 0
          ? roundSeconds(entry.durationSeconds / entry.timedDrinks)
          : null,
    }));

  const history = windows
    .flatMap((report) =>
      Array.isArray(report.history) ? structuredClone(report.history) : [],
    )
    .sort((left, right) => String(right.day).localeCompare(String(left.day)));

  return {
    fulfilledOrders,
    servedDrinks,
    timedDrinks,
    averagePreparationSeconds:
      timedDrinks > 0 ? roundSeconds(totalDurationSeconds / timedDrinks) : null,
    daily,
    drinks,
    breakdown,
    history,
  };
}

export function evaluateRollbackRehearsal(evidence) {
  const errors = [];
  if (!evidence || typeof evidence !== "object") {
    return { ok: false, errors: ["Rollback rehearsal evidence must be an object."] };
  }

  if (!hasExactSteps(evidence.steps, ROLLBACK_REHEARSAL_STEPS)) {
    errors.push(
      `Rollback rehearsal steps must match [${ROLLBACK_REHEARSAL_STEPS.join(", ")}] in order.`,
    );
  }

  if (evidence.acceptingOrdersBeforeRollback !== true) {
    errors.push("acceptingOrdersBeforeRollback must be true when seeding in-flight orders.");
  }

  if (evidence.acceptingOrdersDuringRollback !== false) {
    errors.push("acceptingOrdersDuringRollback must be false while reconciling rollback.");
  }

  if (evidence.closedCheckoutRejected !== true) {
    errors.push("closedCheckoutRejected must be true while intake is closed.");
  }

  if (evidence.closedCheckoutCode !== "SERVICE_CLOSED") {
    errors.push("Closed intake guest checkout must fail with code SERVICE_CLOSED.");
  }

  if (evidence.guestReadDuringRollbackSucceeded !== true) {
    errors.push("guestReadDuringRollbackSucceeded must be true for surviving in-flight orders.");
  }

  if (evidence.hostQueueReadDuringRollbackSucceeded !== true) {
    errors.push("hostQueueReadDuringRollbackSucceeded must be true during rollback.");
  }

  if (!Number.isInteger(evidence.initialActiveItems) || evidence.initialActiveItems < 1) {
    errors.push("initialActiveItems must be a positive integer.");
  }

  if (evidence.reconciledUnderHttpOnlyPosture !== true) {
    errors.push("reconciledUnderHttpOnlyPosture must be true.");
  }

  if (evidence.e6TriggersActive !== true) {
    errors.push("e6TriggersActive must be true while verifying additive E6 compatibility.");
  }

  if (evidence.e7TablesPresent !== true) {
    errors.push("e7TablesPresent must be true while verifying additive E7 compatibility.");
  }

  if (evidence.additiveSchemaErrors !== 0) {
    errors.push("additiveSchemaErrors must equal 0 during pre-E6/E7 HTTP-only SQL operations.");
  }

  if (
    !Number.isInteger(evidence.realtimeSignalsEmittedDuringRollback) ||
    evidence.realtimeSignalsEmittedDuringRollback < 1
  ) {
    errors.push(
      "realtimeSignalsEmittedDuringRollback must be positive to prove live E6 trigger execution.",
    );
  }

  if (
    !Number.isInteger(evidence.guestCancelledItems) ||
    evidence.guestCancelledItems < 1 ||
    !Number.isInteger(evidence.hostCompletedItems) ||
    evidence.hostCompletedItems < 1 ||
    evidence.guestCancelledItems + evidence.hostCompletedItems !== evidence.initialActiveItems
  ) {
    errors.push(
      "Reconciled guestCancelledItems and hostCompletedItems must account for all initialActiveItems.",
    );
  }

  if (evidence.remainingActiveItems !== 0) {
    errors.push("remainingActiveItems must equal 0 before reopening intake.");
  }

  if (evidence.automaticDestructiveActionTaken !== false) {
    errors.push(
      "automaticDestructiveActionTaken must be false; rollback must never drop or auto-restore data.",
    );
  }

  const reporting = evidence.reporting;
  if (
    !reporting ||
    typeof reporting !== "object" ||
    !Number.isInteger(reporting.expectedFulfilledOrders) ||
    reporting.expectedFulfilledOrders < 1 ||
    reporting.actualFulfilledOrders !== reporting.expectedFulfilledOrders ||
    !Number.isInteger(reporting.expectedServedDrinks) ||
    reporting.expectedServedDrinks < 1 ||
    reporting.actualServedDrinks !== reporting.expectedServedDrinks ||
    reporting.cancelledItemsCountedAsServed !== 0
  ) {
    errors.push(
      "Rollback reporting check detected drift or counted cancelled drinks as served.",
    );
  }

  if (evidence.acceptingOrdersAfterReopen !== true) {
    errors.push("acceptingOrdersAfterReopen must be true after rollback reconciliation.");
  }

  if (evidence.reopenedCheckoutSucceeded !== true) {
    errors.push("reopenedCheckoutSucceeded must be true after reopening intake.");
  }

  collectPickupNameLeaks(evidence, errors);

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function evaluateRestoreBeforeAccess(evidence) {
  const errors = [];
  if (!evidence || typeof evidence !== "object") {
    return { ok: false, errors: ["Restore rehearsal evidence must be an object."] };
  }

  if (!hasExactSteps(evidence.steps, RESTORE_BEFORE_ACCESS_STEPS)) {
    errors.push(
      `Restore rehearsal steps must match [${RESTORE_BEFORE_ACCESS_STEPS.join(", ")}] in order.`,
    );
  }

  if (evidence.acceptingOrdersBeforeOpen !== false) {
    errors.push(
      "acceptingOrdersBeforeOpen must remain false until cleanup, reporting check, and pg_cron succeed.",
    );
  }

  if (
    evidence.backupPredatesE7 === true &&
    evidence.retentionMigrationAppliedBeforeCleanup !== true
  ) {
    errors.push(
      "retentionMigrationAppliedBeforeCleanup must be true before cleanup when backupPredatesE7 is true.",
    );
  }

  const phases = evidence.intakeClosedPhases;
  if (!phases || typeof phases !== "object") {
    errors.push("intakeClosedPhases must record closed-intake enforcement across every phase.");
  } else {
    for (const phase of REQUIRED_RESTORE_CLOSED_PHASES) {
      if (phases[phase] !== true) {
        errors.push(`Intake must remain closed during restore phase ${phase}.`);
      }
    }
  }

  const preCleanup = evidence.preCleanup;
  if (!preCleanup || typeof preCleanup !== "object") {
    errors.push("preCleanup observations are required.");
  } else {
    if (preCleanup.expiredGuestTokenRejected !== true) {
      errors.push(
        "expiredGuestTokenRejected must be true on the restored snapshot even before cleanup runs.",
      );
    }
    if (preCleanup.expiredPickupNamePhysicallyPresent !== true) {
      errors.push(
        "expiredPickupNamePhysicallyPresent must be true before cleanup to prove read deadline independence.",
      );
    }
    if (!Number.isInteger(preCleanup.overdueNames) || preCleanup.overdueNames < 1) {
      errors.push("Restored snapshot fixture must start with overdueNames >= 1 before cleanup.");
    }
    if (!Number.isInteger(preCleanup.overdueOrders) || preCleanup.overdueOrders < 1) {
      errors.push("Restored snapshot fixture must start with overdueOrders >= 1 before cleanup.");
    }
  }

  const passes = evidence.cleanupPasses;
  if (!Array.isArray(passes) || passes.length < 2) {
    errors.push(
      "cleanupPasses must record at least one deletion pass followed by a terminal { deletedNames: 0, deletedOrders: 0 } pass.",
    );
  } else {
    let totalDeletedNames = 0;
    let totalDeletedOrders = 0;

    passes.forEach((pass, index) => {
      if (
        !pass ||
        typeof pass !== "object" ||
        !Number.isInteger(pass.deletedNames) ||
        pass.deletedNames < 0 ||
        !Number.isInteger(pass.deletedOrders) ||
        pass.deletedOrders < 0
      ) {
        errors.push(`cleanupPasses[${index}] must contain non-negative integer counts.`);
        return;
      }
      if (pass.separateTransaction !== true) {
        errors.push(
          `cleanupPasses[${index}] must execute in a separateTransaction (separateTransaction === true).`,
        );
      }
      if (index < passes.length - 1 && pass.deletedNames === 0 && pass.deletedOrders === 0) {
        errors.push(
          `Non-terminal cleanupPasses[${index}] returned zero deletions before the final pass.`,
        );
      }
      totalDeletedNames += pass.deletedNames;
      totalDeletedOrders += pass.deletedOrders;
    });

    const terminalPass = passes[passes.length - 1];
    if (
      !terminalPass ||
      terminalPass.deletedNames !== 0 ||
      terminalPass.deletedOrders !== 0
    ) {
      errors.push(
        "cleanup_order_retention() must repeat until a terminal pass returns { deletedNames: 0, deletedOrders: 0 }.",
      );
    }

    if (
      !Number.isInteger(evidence.expectedDeletedNames) ||
      evidence.expectedDeletedNames < 1 ||
      totalDeletedNames !== evidence.expectedDeletedNames
    ) {
      errors.push(
        `Total deletedNames (${totalDeletedNames}) did not match expectedDeletedNames (${String(evidence.expectedDeletedNames)}).`,
      );
    }

    if (
      !Number.isInteger(evidence.expectedDeletedOrders) ||
      evidence.expectedDeletedOrders < 1 ||
      totalDeletedOrders !== evidence.expectedDeletedOrders
    ) {
      errors.push(
        `Total deletedOrders (${totalDeletedOrders}) did not match expectedDeletedOrders (${String(evidence.expectedDeletedOrders)}).`,
      );
    }
  }

  const status = evidence.postCleanupStatus;
  if (!status || typeof status !== "object") {
    errors.push("postCleanupStatus from order-retention-status.sql is required.");
  } else {
    if (status.overdueNames !== 0) {
      errors.push("postCleanupStatus.overdueNames must equal 0.");
    }
    if (status.overdueOrders !== 0) {
      errors.push("postCleanupStatus.overdueOrders must equal 0.");
    }
    if (status.oldestNameSeconds !== 0) {
      errors.push("postCleanupStatus.oldestNameSeconds must equal 0.");
    }
    if (status.oldestOrderSeconds !== 0) {
      errors.push("postCleanupStatus.oldestOrderSeconds must equal 0.");
    }
  }

  const records = evidence.postCleanupRecords;
  if (!records || typeof records !== "object") {
    errors.push("postCleanupRecords observations are required.");
  } else {
    if (!Number.isInteger(records.freshPickupNamesCount) || records.freshPickupNamesCount < 1) {
      errors.push("freshPickupNamesCount must be >= 1 for surviving <24h orders.");
    }
    if (records.freshGuestTokenReadable !== true) {
      errors.push("freshGuestTokenReadable must be true for surviving <24h orders.");
    }
    if (
      !Number.isInteger(records.survivingUnder90dOrdersCount) ||
      records.survivingUnder90dOrdersCount < 2
    ) {
      errors.push("survivingUnder90dOrdersCount must preserve <90d anonymized order history.");
    }
    if (records.expiredPickupNamesCount !== 0) {
      errors.push("expiredPickupNamesCount must equal 0 after cleanup.");
    }
    if (records.expiredOrdersCount !== 0) {
      errors.push("expiredOrdersCount must equal 0 after cleanup.");
    }
    if (records.expiredOrderItemsCount !== 0) {
      errors.push("expiredOrderItemsCount must equal 0 after cleanup.");
    }
    if (records.expiredOrderAccessCount !== 0) {
      errors.push("expiredOrderAccessCount must equal 0 after cleanup.");
    }
  }

  const preReport = evidence.preRestoreReport;
  const postReport = evidence.postCleanupReport;
  if (!preReport || typeof preReport !== "object" || !postReport || typeof postReport !== "object") {
    errors.push("Both preRestoreReport and postCleanupReport are required.");
  } else {
    for (const [label, report] of [
      ["preRestoreReport", preReport],
      ["postCleanupReport", postReport],
    ]) {
      if (!Number.isInteger(report.fulfilledOrders) || report.fulfilledOrders < 1) {
        errors.push(`${label}.fulfilledOrders must be an integer >= 1.`);
      }
      if (
        !Number.isInteger(report.servedDrinks) ||
        !Number.isInteger(report.fulfilledOrders) ||
        report.servedDrinks < report.fulfilledOrders
      ) {
        errors.push(`${label}.servedDrinks must be an integer >= fulfilledOrders.`);
      }
      if (
        !Number.isInteger(report.timedDrinks) ||
        report.timedDrinks < 0 ||
        !Number.isInteger(report.servedDrinks) ||
        report.timedDrinks > report.servedDrinks
      ) {
        errors.push(`${label}.timedDrinks must satisfy 0 <= timedDrinks <= servedDrinks.`);
      }
      if (report.timedDrinks === 0) {
        if (report.averagePreparationSeconds !== null) {
          errors.push(`${label}.averagePreparationSeconds must be null when timedDrinks is 0.`);
        }
      } else if (
        typeof report.averagePreparationSeconds !== "number" ||
        !Number.isFinite(report.averagePreparationSeconds) ||
        report.averagePreparationSeconds < 0
      ) {
        errors.push(
          `${label}.averagePreparationSeconds must be a finite non-negative number when timedDrinks > 0.`,
        );
      }
      if (!Array.isArray(report.breakdown) || report.breakdown.length < 1) {
        errors.push(`${label}.breakdown must be a non-empty array.`);
      }
      if (report.daily !== undefined && (!Array.isArray(report.daily) || report.daily.length < 1)) {
        errors.push(`${label}.daily must be a non-empty array when provided.`);
      }
      if (report.drinks !== undefined && (!Array.isArray(report.drinks) || report.drinks.length < 1)) {
        errors.push(`${label}.drinks must be a non-empty array when provided.`);
      }
    }
    for (const metric of [
      "fulfilledOrders",
      "servedDrinks",
      "timedDrinks",
      "averagePreparationSeconds",
    ]) {
      if (preReport[metric] !== postReport[metric]) {
        errors.push(
          `Reporting mismatch on ${metric}: pre-restore ${String(preReport[metric])} !== post-cleanup ${String(postReport[metric])}.`,
        );
      }
    }
    for (const collection of ["daily", "drinks", "breakdown", "history"]) {
      if (preReport[collection] !== undefined || postReport[collection] !== undefined) {
        if (JSON.stringify(preReport[collection]) !== JSON.stringify(postReport[collection])) {
          errors.push(
            `Reporting mismatch on ${collection} between pre-restore and post-cleanup snapshots.`,
          );
        }
      }
    }
  }

  const scheduler = evidence.scheduler;
  if (!scheduler || typeof scheduler !== "object") {
    errors.push("pg_cron scheduler readiness observations are required.");
  } else {
    if (scheduler.jobName !== RETENTION_CRON_JOB_NAME) {
      errors.push(`scheduler.jobName must equal ${RETENTION_CRON_JOB_NAME}.`);
    }
    if (scheduler.jobPresent !== true) {
      errors.push("scheduler.jobPresent must be true.");
    }
    if (scheduler.active !== true) {
      errors.push("scheduler.active must be true.");
    }
    if (scheduler.lastRunStatus !== "succeeded") {
      errors.push("scheduler.lastRunStatus must equal succeeded before opening access.");
    }
    if (typeof scheduler.lastSuccessAt !== "string" || scheduler.lastSuccessAt.trim().length === 0) {
      errors.push("scheduler.lastSuccessAt must record a non-empty timestamp.");
    }
    if (scheduler.succeededBeforeOpen !== true) {
      errors.push("scheduler.succeededBeforeOpen must be true.");
    }
  }

  if (evidence.acceptingOrdersAfterOpen !== true) {
    errors.push("acceptingOrdersAfterOpen must be true once readiness checks pass.");
  }

  collectPickupNameLeaks(evidence, errors);

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function assertRehearsalVerdict(label, verdict) {
  if (!verdict || verdict.ok !== true) {
    const details =
      verdict && Array.isArray(verdict.errors) && verdict.errors.length > 0
        ? verdict.errors.join("; ")
        : "unknown invariant failure";
    throw new Error(`${label} failed: ${details}`);
  }
}
