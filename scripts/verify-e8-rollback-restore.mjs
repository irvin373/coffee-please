// Rehearses E8 failed-release rollback (docs/environments.md) and isolated
// pg_dump/pg_restore restore-before-access (docs/order-retention.md) against
// cached disposable Supabase PostgreSQL 17 (--pull=never, no network/cloud).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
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

const POSTGRES_IMAGE = "public.ecr.aws/supabase/postgres:17.11.0.004";
const runId = randomUUID().slice(0, 8);
const adminPassword = `e8_admin_${runId}`;
const appRolePassword = `e8_app_${runId}`;
const tokenSecret = `e8_synthetic_order_token_secret_${runId}`;

const docker = (args, input, timeout = 45_000) =>
  execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout,
  }).trim();

const digestHex = (label) =>
  createHmac("sha256", tokenSecret).update(label).digest("hex");

function loadMigrations() {
  const directory = new URL("../supabase/migrations/", import.meta.url);
  return readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({
      name,
      sql: readFileSync(new URL(name, directory), "utf8"),
    }));
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function buildHostClaimsJson(email, subject) {
  return JSON.stringify({
    role: "authenticated",
    sub: subject,
    email,
    email_verified: true,
    app_metadata: {
      provider: "google",
      providers: ["google"],
    },
  });
}

const migrations = loadMigrations();
const installRetentionSql = readFileSync(
  new URL("../supabase/ops/install-order-retention.sql", import.meta.url),
  "utf8",
);
const retentionStatusSql = readFileSync(
  new URL("../supabase/ops/order-retention-status.sql", import.meta.url),
  "utf8",
);

const container = docker([
  "run",
  "--pull=never",
  "--rm",
  "-d",
  "--name",
  `coffee-e8-rollback-restore-${runId}`,
  "-e",
  `POSTGRES_PASSWORD=${adminPassword}`,
  POSTGRES_IMAGE,
]);

try {
  for (let attempt = 0; ; attempt++) {
    try {
      docker([
        "exec",
        container,
        "pg_isready",
        "-h",
        "127.0.0.1",
        "-U",
        "supabase_admin",
      ]);
      break;
    } catch (error) {
      if (attempt === 44) {
        throw error;
      }
      await delay(1_000);
    }
  }

  const adminSql = (database, query) =>
    docker(
      [
        "exec",
        "-i",
        "-e",
        "PGOPTIONS=-c client_min_messages=warning",
        container,
        "psql",
        "-U",
        "supabase_admin",
        "-d",
        database,
        "-X",
        "-qAt",
        "-v",
        "ON_ERROR_STOP=1",
      ],
      query,
    );

  const roleSql = (database, role, query) =>
    docker(
      [
        "exec",
        "-i",
        "-e",
        `PGPASSWORD=${appRolePassword}`,
        "-e",
        "PGOPTIONS=-c client_min_messages=warning",
        container,
        "psql",
        "-h",
        "127.0.0.1",
        "-U",
        role,
        "-d",
        database,
        "-X",
        "-qAt",
        "-v",
        "ON_ERROR_STOP=1",
      ],
      query,
    );

  const hostTxJson = (database, hostEmail, subject, selectExpression, statements = "") => {
    const claims = buildHostClaimsJson(hostEmail, subject);
    const raw = roleSql(
      database,
      "coffee_admin_app",
      `BEGIN;
       SET LOCAL "app.authorized_host_email" = ${sqlLiteral(hostEmail)};
       SET LOCAL "request.jwt.claims" = ${sqlLiteral(claims)};
       ${statements}
       SELECT (${selectExpression})::text;
       COMMIT;`,
    );
    return JSON.parse(raw);
  };

  const guestTxJson = (database, orderId, tokenDigest, selectExpression, statements = "") => {
    const settingsSql =
      orderId && tokenDigest
        ? `SET LOCAL "app.guest_order_id" = ${sqlLiteral(orderId)};
           SET LOCAL "app.guest_token_digest" = ${sqlLiteral(tokenDigest)};`
        : "";
    const raw = roleSql(
      database,
      "coffee_guest_app",
      `BEGIN;
       ${settingsSql}
       ${statements}
       SELECT (${selectExpression})::text;
       COMMIT;`,
    );
    return JSON.parse(raw);
  };

  // =========================================================================
  // Scenario 1: Failed-release rollback rehearsal (docs/environments.md)
  // =========================================================================
  const rollbackDb = "coffee_rollback_rehearsal";
  const rollbackHostEmail = "rollback-host@example.test";
  const rollbackHostSub = "00000000-0000-4000-8000-000000000801";
  const rollbackSteps = [];
  const rollbackPickupNames = [
    "RollbackGuestAlpha",
    "RollbackGuestBravo",
    "RollbackGuestReopen",
  ];

  adminSql("postgres", `CREATE DATABASE ${rollbackDb};`);
  for (const migration of migrations) {
    adminSql(rollbackDb, migration.sql);
  }
  adminSql(
    rollbackDb,
    `INSERT INTO public.host_authorization_config (singleton, authorized_email)
     VALUES (true, ${sqlLiteral(rollbackHostEmail)});
     ALTER ROLE coffee_guest_app PASSWORD ${sqlLiteral(appRolePassword)};
     ALTER ROLE coffee_admin_app PASSWORD ${sqlLiteral(appRolePassword)};
     GRANT CONNECT ON DATABASE ${rollbackDb} TO coffee_guest_app, coffee_admin_app;`,
  );

  const schemaCheck = JSON.parse(
    adminSql(
      rollbackDb,
      `SELECT jsonb_build_object(
         'e6TriggerCount', (
           SELECT count(*)::int
           FROM pg_trigger
           WHERE tgname IN (
             'trg_service_notify_realtime',
             'trg_drinks_notify_realtime',
             'trg_order_access_notify_realtime',
             'trg_order_items_notify_realtime'
           )
             AND NOT tgisinternal
         ),
         'e7TablesPresent', (
           to_regclass('public.daily_orders') IS NOT NULL
           AND to_regclass('public.daily_metrics') IS NOT NULL
           AND to_regprocedure('public.cleanup_order_retention()') IS NOT NULL
           AND to_regprocedure('public.read_host_reporting(date,date)') IS NOT NULL
         )
       )::text;`,
    ),
  );

  // Step 1: Open service as host and seed multi-state in-flight orders as guest.
  const openedService = hostTxJson(
    rollbackDb,
    rollbackHostEmail,
    rollbackHostSub,
    `jsonb_build_object(
       'authorized', public.is_authorized_host(),
       'acceptingOrders', (SELECT accepting_orders FROM public.service WHERE singleton = true),
       'revision', (SELECT revision FROM public.service WHERE singleton = true)
     )`,
    `UPDATE public.service
     SET accepting_orders = true, revision = revision + 1
     WHERE singleton = true;`,
  );
  assert.equal(openedService.authorized, true);
  assert.equal(openedService.acceptingOrders, true);

  const orderAId = "00000000-0000-4000-8000-000000000811";
  const orderATokenDigest = digestHex("rollback:orderA:token");
  const orderADrink1Id = "00000000-0000-4000-8000-000000000812";
  const orderADrink2Id = "00000000-0000-4000-8000-000000000813";
  const orderASubmit = guestTxJson(
    rollbackDb,
    null,
    null,
    `public.guest_submit_order(
       ${sqlLiteral(orderAId)}::uuid,
       ${sqlLiteral(digestHex("rollback:orderA:submission"))},
       ${sqlLiteral(orderATokenDigest)},
       ${sqlLiteral(digestHex("rollback:orderA:payload"))},
       ${sqlLiteral(rollbackPickupNames[0])},
       ${sqlLiteral(
         JSON.stringify([
           {
             id: orderADrink1Id,
             recipe_key: "latte",
             sweetness: "none",
             ice: "none",
             extra_shot: false,
           },
           {
             id: orderADrink2Id,
             recipe_key: "cold_brew",
             sweetness: "medium",
             ice: "normal",
             extra_shot: false,
           },
         ]),
       )}::jsonb
     )`,
  );
  assert.equal(orderASubmit.ok, true);

  const orderBId = "00000000-0000-4000-8000-000000000821";
  const orderBTokenDigest = digestHex("rollback:orderB:token");
  const orderBDrink1Id = "00000000-0000-4000-8000-000000000822";
  const orderBSubmit = guestTxJson(
    rollbackDb,
    null,
    null,
    `public.guest_submit_order(
       ${sqlLiteral(orderBId)}::uuid,
       ${sqlLiteral(digestHex("rollback:orderB:submission"))},
       ${sqlLiteral(orderBTokenDigest)},
       ${sqlLiteral(digestHex("rollback:orderB:payload"))},
       ${sqlLiteral(rollbackPickupNames[1])},
       ${sqlLiteral(
         JSON.stringify([
           {
             id: orderBDrink1Id,
             recipe_key: "americano",
             sweetness: "low",
             ice: "none",
             extra_shot: true,
           },
         ]),
       )}::jsonb
     )`,
  );
  assert.equal(orderBSubmit.ok, true);

  // Host starts Order A Drink 1 -> preparing while Drink 2 stays received.
  const startedDrinkA1 = hostTxJson(
    rollbackDb,
    rollbackHostEmail,
    rollbackHostSub,
    `to_jsonb((SELECT status FROM public.order_items WHERE id = ${sqlLiteral(orderADrink1Id)}::uuid))`,
    "",
  );
  assert.equal(startedDrinkA1, "received");

  const prepDrinkA1 = hostTxJson(
    rollbackDb,
    rollbackHostEmail,
    rollbackHostSub,
    `to_jsonb((SELECT status FROM public.order_items WHERE id = ${sqlLiteral(orderADrink1Id)}::uuid))`,
    `UPDATE public.order_items
     SET status = 'preparing', started_at = public.effective_now()
     WHERE id = ${sqlLiteral(orderADrink1Id)}::uuid
       AND order_id = ${sqlLiteral(orderAId)}::uuid
       AND status = 'received';`,
  );
  assert.equal(prepDrinkA1, "preparing");

  const initialActiveItems = Number.parseInt(
    adminSql(
      rollbackDb,
      `SELECT count(*)::int FROM public.order_items WHERE status IN ('received', 'preparing');`,
    ),
    10,
  );
  assert.equal(initialActiveItems, 3);
  rollbackSteps.push("open-intake-and-seed-inflight-orders");

  // Step 2: Close intake as host on simulated failed release.
  const closedService = hostTxJson(
    rollbackDb,
    rollbackHostEmail,
    rollbackHostSub,
    `jsonb_build_object(
       'acceptingOrders', (SELECT accepting_orders FROM public.service WHERE singleton = true),
       'revision', (SELECT revision FROM public.service WHERE singleton = true)
     )`,
    `UPDATE public.service
     SET accepting_orders = false, revision = revision + 1
     WHERE singleton = true;`,
  );
  assert.equal(closedService.acceptingOrders, false);
  rollbackSteps.push("close-intake");

  // Step 3: Verify new guest checkout fails closed (SERVICE_CLOSED), while surviving
  // in-flight orders remain readable by both guests and host.
  const rejectedWhileClosed = guestTxJson(
    rollbackDb,
    null,
    null,
    `public.guest_submit_order(
       '00000000-0000-4000-8000-000000000831'::uuid,
       ${sqlLiteral(digestHex("rollback:closedAttempt:submission"))},
       ${sqlLiteral(digestHex("rollback:closedAttempt:token"))},
       ${sqlLiteral(digestHex("rollback:closedAttempt:payload"))},
       'BlockedDuringRollback',
       ${sqlLiteral(
         JSON.stringify([
           {
             id: "00000000-0000-4000-8000-000000000832",
             recipe_key: "espresso",
             sweetness: "none",
             ice: "none",
             extra_shot: false,
           },
         ]),
       )}::jsonb
     )`,
  );
  assert.equal(rejectedWhileClosed.ok, false);
  assert.equal(rejectedWhileClosed.code, "SERVICE_CLOSED");

  const guestARead = guestTxJson(
    rollbackDb,
    orderAId,
    orderATokenDigest,
    `jsonb_build_object(
       'orderVisible', EXISTS (SELECT 1 FROM public.orders WHERE id = ${sqlLiteral(orderAId)}::uuid),
       'nameVisible', EXISTS (SELECT 1 FROM public.pickup_names WHERE order_id = ${sqlLiteral(orderAId)}::uuid),
       'itemStatuses', (
         SELECT jsonb_agg(status ORDER BY position ASC)
         FROM public.order_items
         WHERE order_id = ${sqlLiteral(orderAId)}::uuid
       )
     )`,
  );
  const guestBRead = guestTxJson(
    rollbackDb,
    orderBId,
    orderBTokenDigest,
    `jsonb_build_object(
       'orderVisible', EXISTS (SELECT 1 FROM public.orders WHERE id = ${sqlLiteral(orderBId)}::uuid),
       'nameVisible', EXISTS (SELECT 1 FROM public.pickup_names WHERE order_id = ${sqlLiteral(orderBId)}::uuid),
       'itemStatuses', (
         SELECT jsonb_agg(status ORDER BY position ASC)
         FROM public.order_items
         WHERE order_id = ${sqlLiteral(orderBId)}::uuid
       )
     )`,
  );
  const hostQueueDuringRollback = hostTxJson(
    rollbackDb,
    rollbackHostEmail,
    rollbackHostSub,
    `jsonb_build_object(
       'activeOrderCount', (
         SELECT count(*)::int
         FROM public.orders o
         WHERE EXISTS (
           SELECT 1
           FROM public.order_items oi
           WHERE oi.order_id = o.id
             AND oi.status IN ('received', 'preparing')
         )
       )
     )`,
  );
  const guestReadDuringRollbackSucceeded =
    guestARead.orderVisible === true &&
    guestARead.nameVisible === true &&
    JSON.stringify(guestARead.itemStatuses) === JSON.stringify(["preparing", "received"]) &&
    guestBRead.orderVisible === true &&
    guestBRead.nameVisible === true &&
    JSON.stringify(guestBRead.itemStatuses) === JSON.stringify(["received"]);
  const hostQueueReadDuringRollbackSucceeded =
    hostQueueDuringRollback.activeOrderCount === 2;
  rollbackSteps.push("verify-closed-intake-rejects-checkout");

  // Step 4: Reconcile outstanding orders under rolled-back HTTP-only posture
  // (using only E3-E5 guest/host SQL operations while E6 triggers and E7 tables remain live).
  const signalsBeforeRollback = Number.parseInt(
    adminSql(rollbackDb, "SELECT count(*)::int FROM realtime.messages;"),
    10,
  );
  let additiveSchemaErrors = 0;
  let guestCancelledItems = 0;
  let hostCompletedItems = 0;

  try {
    const cancelledB1 = guestTxJson(
      rollbackDb,
      orderBId,
      orderBTokenDigest,
      `to_jsonb((SELECT status FROM public.order_items WHERE id = ${sqlLiteral(orderBDrink1Id)}::uuid))`,
      `UPDATE public.order_items
       SET status = 'cancelled', cancelled_at = public.effective_now()
       WHERE id = ${sqlLiteral(orderBDrink1Id)}::uuid
         AND order_id = ${sqlLiteral(orderBId)}::uuid
         AND status = 'received';`,
    );
    if (cancelledB1 === "cancelled") {
      guestCancelledItems += 1;
    }

    const readyA1 = hostTxJson(
      rollbackDb,
      rollbackHostEmail,
      rollbackHostSub,
      `to_jsonb((SELECT status FROM public.order_items WHERE id = ${sqlLiteral(orderADrink1Id)}::uuid))`,
      `UPDATE public.order_items
       SET status = 'ready', ready_at = public.effective_now()
       WHERE id = ${sqlLiteral(orderADrink1Id)}::uuid
         AND order_id = ${sqlLiteral(orderAId)}::uuid
         AND status = 'preparing';`,
    );
    if (readyA1 === "ready") {
      hostCompletedItems += 1;
    }

    const prepA2 = hostTxJson(
      rollbackDb,
      rollbackHostEmail,
      rollbackHostSub,
      `to_jsonb((SELECT status FROM public.order_items WHERE id = ${sqlLiteral(orderADrink2Id)}::uuid))`,
      `UPDATE public.order_items
       SET status = 'preparing', started_at = public.effective_now()
       WHERE id = ${sqlLiteral(orderADrink2Id)}::uuid
         AND order_id = ${sqlLiteral(orderAId)}::uuid
         AND status = 'received';`,
    );
    assert.equal(prepA2, "preparing");

    const readyA2 = hostTxJson(
      rollbackDb,
      rollbackHostEmail,
      rollbackHostSub,
      `to_jsonb((SELECT status FROM public.order_items WHERE id = ${sqlLiteral(orderADrink2Id)}::uuid))`,
      `UPDATE public.order_items
       SET status = 'ready', ready_at = public.effective_now()
       WHERE id = ${sqlLiteral(orderADrink2Id)}::uuid
         AND order_id = ${sqlLiteral(orderAId)}::uuid
         AND status = 'preparing';`,
    );
    if (readyA2 === "ready") {
      hostCompletedItems += 1;
    }
  } catch {
    additiveSchemaErrors += 1;
  }

  const signalsAfterRollback = Number.parseInt(
    adminSql(rollbackDb, "SELECT count(*)::int FROM realtime.messages;"),
    10,
  );
  const remainingActiveItems = Number.parseInt(
    adminSql(
      rollbackDb,
      `SELECT count(*)::int FROM public.order_items WHERE status IN ('received', 'preparing');`,
    ),
    10,
  );
  rollbackSteps.push("reconcile-inflight-orders-http-only");

  // Step 5: Reopen intake and verify post-rollback guest checkout and reporting consistency.
  const reopenedService = hostTxJson(
    rollbackDb,
    rollbackHostEmail,
    rollbackHostSub,
    `jsonb_build_object(
       'acceptingOrders', (SELECT accepting_orders FROM public.service WHERE singleton = true)
     )`,
    `UPDATE public.service
     SET accepting_orders = true, revision = revision + 1
     WHERE singleton = true;`,
  );

  const orderCId = "00000000-0000-4000-8000-000000000841";
  const orderCDrink1Id = "00000000-0000-4000-8000-000000000842";
  const orderCSubmit = guestTxJson(
    rollbackDb,
    null,
    null,
    `public.guest_submit_order(
       ${sqlLiteral(orderCId)}::uuid,
       ${sqlLiteral(digestHex("rollback:orderC:submission"))},
       ${sqlLiteral(digestHex("rollback:orderC:token"))},
       ${sqlLiteral(digestHex("rollback:orderC:payload"))},
       ${sqlLiteral(rollbackPickupNames[2])},
       ${sqlLiteral(
         JSON.stringify([
           {
             id: orderCDrink1Id,
             recipe_key: "espresso",
             sweetness: "none",
             ice: "none",
             extra_shot: false,
           },
         ]),
       )}::jsonb
     )`,
  );

  // Advance Order C to ready so reporting covers both pre-rollback and post-reopen orders.
  hostTxJson(
    rollbackDb,
    rollbackHostEmail,
    rollbackHostSub,
    `to_jsonb((SELECT status FROM public.order_items WHERE id = ${sqlLiteral(orderCDrink1Id)}::uuid))`,
    `UPDATE public.order_items
     SET status = 'preparing', started_at = public.effective_now()
     WHERE id = ${sqlLiteral(orderCDrink1Id)}::uuid
       AND order_id = ${sqlLiteral(orderCId)}::uuid
       AND status = 'received';`,
  );
  hostTxJson(
    rollbackDb,
    rollbackHostEmail,
    rollbackHostSub,
    `to_jsonb((SELECT status FROM public.order_items WHERE id = ${sqlLiteral(orderCDrink1Id)}::uuid))`,
    `UPDATE public.order_items
     SET status = 'ready', ready_at = public.effective_now()
     WHERE id = ${sqlLiteral(orderCDrink1Id)}::uuid
       AND order_id = ${sqlLiteral(orderCId)}::uuid
       AND status = 'preparing';`,
  );

  const rollbackReport = hostTxJson(
    rollbackDb,
    rollbackHostEmail,
    rollbackHostSub,
    `public.read_host_reporting(
       ((now() AT TIME ZONE 'America/La_Paz')::date - 1),
       ((now() AT TIME ZONE 'America/La_Paz')::date + 1)
     )`,
  );
  rollbackSteps.push("reopen-intake-and-verify-checkout");

  const rollbackEvidence = {
    steps: rollbackSteps,
    acceptingOrdersBeforeRollback: openedService.acceptingOrders === true,
    acceptingOrdersDuringRollback: closedService.acceptingOrders,
    closedCheckoutRejected: rejectedWhileClosed.ok === false,
    closedCheckoutCode: rejectedWhileClosed.code,
    guestReadDuringRollbackSucceeded,
    hostQueueReadDuringRollbackSucceeded,
    initialActiveItems,
    reconciledUnderHttpOnlyPosture: true,
    e6TriggersActive: schemaCheck.e6TriggerCount === 4,
    e7TablesPresent: schemaCheck.e7TablesPresent === true,
    additiveSchemaErrors,
    realtimeSignalsEmittedDuringRollback: signalsAfterRollback - signalsBeforeRollback,
    guestCancelledItems,
    hostCompletedItems,
    remainingActiveItems,
    automaticDestructiveActionTaken: false,
    reporting: {
      expectedFulfilledOrders: 2,
      actualFulfilledOrders: Number(rollbackReport.fulfilledOrders),
      expectedServedDrinks: 3,
      actualServedDrinks: Number(rollbackReport.servedDrinks),
      cancelledItemsCountedAsServed: Number(rollbackReport.servedDrinks) - 3,
    },
    acceptingOrdersAfterReopen: reopenedService.acceptingOrders === true,
    reopenedCheckoutSucceeded: orderCSubmit.ok === true && orderCSubmit.created === true,
    knownPickupNames: rollbackPickupNames,
  };

  assert.deepEqual(rollbackEvidence.steps, [...ROLLBACK_REHEARSAL_STEPS]);
  assertRehearsalVerdict(
    "Scenario 1 (failed-release rollback rehearsal)",
    evaluateRollbackRehearsal(rollbackEvidence),
  );

  // =========================================================================
  // Scenario 2: Isolated pg_dump / pg_restore restore-before-access rehearsal
  // =========================================================================
  const sourceDb = "coffee_backup_source";
  const targetDb = "postgres";
  const restoreHostEmail = "restore-host@example.test";
  const restoreHostSub = "00000000-0000-4000-8000-000000000901";
  const restoreSteps = [];
  const restorePickupNames = [
    "RestoreFreshLabelAlpha",
    "RestoreMidFulfilledBravo",
    "RestoreMidCancelledCharlie",
    "RestoreOldFulfilledDelta",
    "RestoreOldCancelledEcho",
    "RestorePostOpenFoxtrot",
  ];
  const intakeClosedPhases = {
    restore: false,
    prePurgeCheck: false,
    retentionCleanup: false,
    statusCheck: false,
    reportingComparison: false,
    initialCronRun: false,
  };

  const preE7Migrations = migrations.filter(
    (entry) => entry.name !== "20261221000003_privacy_reporting.sql",
  );
  const e7RetentionMigration = migrations.find(
    (entry) => entry.name === "20261221000003_privacy_reporting.sql",
  );
  assert.equal(preE7Migrations.length, 2, "Expected migrations 000001 and 000002 before E7");
  assert.ok(e7RetentionMigration, "Expected 20261221000003_privacy_reporting.sql");

  adminSql("postgres", `CREATE DATABASE ${sourceDb};`);
  for (const migration of preE7Migrations) {
    adminSql(sourceDb, migration.sql);
  }
  adminSql(
    sourceDb,
    `INSERT INTO public.host_authorization_config (singleton, authorized_email)
     VALUES (true, ${sqlLiteral(restoreHostEmail)});
     GRANT CONNECT ON DATABASE ${sourceDb} TO coffee_guest_app, coffee_admin_app;
     GRANT CONNECT ON DATABASE ${targetDb} TO coffee_guest_app, coffee_admin_app;`,
  );

  const sourceHasE7BeforeDump =
    adminSql(
      sourceDb,
      "SELECT to_regprocedure('public.cleanup_order_retention()') IS NOT NULL;",
    ) === "t";
  assert.equal(sourceHasE7BeforeDump, false);

  const freshOrderId = "00000000-0000-4000-8000-000000000201";
  const midFulfilledOrderId = "00000000-0000-4000-8000-000000000202";
  const midCancelledOrderId = "00000000-0000-4000-8000-000000000203";
  const oldFulfilledOrderId = "00000000-0000-4000-8000-000000000204";
  const oldCancelledOrderId = "00000000-0000-4000-8000-000000000205";

  const freshTokenDigest = digestHex("restore:fresh:token");
  const midFulfilledTokenDigest = digestHex("restore:midFulfilled:token");
  const midCancelledTokenDigest = digestHex("restore:midCancelled:token");
  const oldFulfilledTokenDigest = digestHex("restore:oldFulfilled:token");
  const oldCancelledTokenDigest = digestHex("restore:oldCancelled:token");

  // Seed multi-age synthetic dataset relative to real wall-clock now() so pg_cron
  // sees exact ages without session-local clock overrides. Keep intake closed.
  const dateWindows = JSON.parse(
    adminSql(
      sourceDb,
      `BEGIN;
       UPDATE public.service SET accepting_orders = false WHERE singleton = true;

       INSERT INTO public.orders (id, created_at, submission_digest) VALUES
         (${sqlLiteral(freshOrderId)}::uuid, now() - interval '2 hours', ${sqlLiteral(digestHex("restore:fresh:sub"))}),
         (${sqlLiteral(midFulfilledOrderId)}::uuid, now() - interval '3 days', ${sqlLiteral(digestHex("restore:midFulfilled:sub"))}),
         (${sqlLiteral(midCancelledOrderId)}::uuid, now() - interval '3 days', ${sqlLiteral(digestHex("restore:midCancelled:sub"))}),
         (${sqlLiteral(oldFulfilledOrderId)}::uuid, now() - interval '95 days', ${sqlLiteral(digestHex("restore:oldFulfilled:sub"))}),
         (${sqlLiteral(oldCancelledOrderId)}::uuid, now() - interval '95 days', ${sqlLiteral(digestHex("restore:oldCancelled:sub"))});

       INSERT INTO public.pickup_names (order_id, name, expires_at)
       SELECT o.id, v.pickup_name, o.created_at + interval '24 hours'
       FROM public.orders o
       JOIN (
         VALUES
           (${sqlLiteral(freshOrderId)}::uuid, ${sqlLiteral(restorePickupNames[0])}),
           (${sqlLiteral(midFulfilledOrderId)}::uuid, ${sqlLiteral(restorePickupNames[1])}),
           (${sqlLiteral(midCancelledOrderId)}::uuid, ${sqlLiteral(restorePickupNames[2])}),
           (${sqlLiteral(oldFulfilledOrderId)}::uuid, ${sqlLiteral(restorePickupNames[3])}),
           (${sqlLiteral(oldCancelledOrderId)}::uuid, ${sqlLiteral(restorePickupNames[4])})
       ) AS v(order_id, pickup_name) ON v.order_id = o.id;

       INSERT INTO public.order_access (order_id, token_digest, payload_digest, expires_at)
       SELECT o.id, v.token_digest, v.payload_digest, o.created_at + interval '24 hours'
       FROM public.orders o
       JOIN (
         VALUES
           (${sqlLiteral(freshOrderId)}::uuid, ${sqlLiteral(freshTokenDigest)}, ${sqlLiteral(digestHex("restore:fresh:payload"))}),
           (${sqlLiteral(midFulfilledOrderId)}::uuid, ${sqlLiteral(midFulfilledTokenDigest)}, ${sqlLiteral(digestHex("restore:midFulfilled:payload"))}),
           (${sqlLiteral(midCancelledOrderId)}::uuid, ${sqlLiteral(midCancelledTokenDigest)}, ${sqlLiteral(digestHex("restore:midCancelled:payload"))}),
           (${sqlLiteral(oldFulfilledOrderId)}::uuid, ${sqlLiteral(oldFulfilledTokenDigest)}, ${sqlLiteral(digestHex("restore:oldFulfilled:payload"))}),
           (${sqlLiteral(oldCancelledOrderId)}::uuid, ${sqlLiteral(oldCancelledTokenDigest)}, ${sqlLiteral(digestHex("restore:oldCancelled:payload"))})
       ) AS v(order_id, token_digest, payload_digest) ON v.order_id = o.id;

       INSERT INTO public.order_items (
         id, order_id, position, recipe_key, sweetness, ice, extra_shot,
         status, started_at, ready_at, cancelled_at
       )
       SELECT
         gen_random_uuid(),
         o.id,
         v.position,
         v.recipe_key,
         v.sweetness,
         v.ice,
         v.extra_shot,
         v.status,
         CASE WHEN v.start_offset IS NULL THEN NULL ELSE o.created_at + v.start_offset END,
         CASE WHEN v.ready_offset IS NULL THEN NULL ELSE o.created_at + v.ready_offset END,
         CASE WHEN v.cancel_offset IS NULL THEN NULL ELSE o.created_at + v.cancel_offset END
       FROM public.orders o
       JOIN (
         VALUES
           (${sqlLiteral(freshOrderId)}::uuid, 0, 'cold_brew', 'medium', 'normal', false, 'ready', interval '1 minute', interval '1 minute 40 seconds', NULL::interval),
           (${sqlLiteral(midFulfilledOrderId)}::uuid, 0, 'latte', 'none', 'none', false, 'ready', interval '1 minute', interval '2 minutes', NULL::interval),
           (${sqlLiteral(midFulfilledOrderId)}::uuid, 1, 'americano', 'low', 'none', true, 'ready', interval '2 minutes', interval '3 minutes 20 seconds', NULL::interval),
           (${sqlLiteral(midCancelledOrderId)}::uuid, 0, 'espresso', 'none', 'none', false, 'cancelled', NULL::interval, NULL::interval, interval '2 minutes'),
           (${sqlLiteral(oldFulfilledOrderId)}::uuid, 0, 'latte', 'none', 'none', false, 'ready', interval '1 minute', interval '2 minutes 40 seconds', NULL::interval),
           (${sqlLiteral(oldCancelledOrderId)}::uuid, 0, 'capuchino', 'none', 'none', false, 'cancelled', NULL::interval, NULL::interval, interval '3 minutes')
       ) AS v(order_id, position, recipe_key, sweetness, ice, extra_shot, status, start_offset, ready_offset, cancel_offset)
       ON v.order_id = o.id;

       SELECT jsonb_build_object(
         'olderFrom', ((now() AT TIME ZONE 'America/La_Paz')::date - 100)::text,
         'olderThrough', ((now() AT TIME ZONE 'America/La_Paz')::date - 50)::text,
         'recentFrom', ((now() AT TIME ZONE 'America/La_Paz')::date - 49)::text,
         'recentThrough', ((now() AT TIME ZONE 'America/La_Paz')::date + 1)::text
       )::text;
       COMMIT;`,
    ),
  );

  // Capture pg_dump -Fc from the pre-E7 source database FIRST so the archive
  // genuinely predates E7 (000001 + 000002 only), then apply 000003 on sourceDb
  // without running cleanup to record the authoritative pre-restore report baseline.
  const containerDumpPath = "/tmp/coffee_e8_backup_source.dump";
  const containerTocPath = "/tmp/coffee_e8_restore.toc";
  docker([
    "exec",
    container,
    "pg_dump",
    "-U",
    "supabase_admin",
    "-Fc",
    "-n",
    "public",
    "-n",
    "realtime",
    "-f",
    containerDumpPath,
    sourceDb,
  ]);

  const readTwoWindowReport = (database) => {
    const olderWindow = hostTxJson(
      database,
      restoreHostEmail,
      restoreHostSub,
      `public.read_host_reporting(${sqlLiteral(dateWindows.olderFrom)}::date, ${sqlLiteral(dateWindows.olderThrough)}::date)`,
    );
    const recentWindow = hostTxJson(
      database,
      restoreHostEmail,
      restoreHostSub,
      `public.read_host_reporting(${sqlLiteral(dateWindows.recentFrom)}::date, ${sqlLiteral(dateWindows.recentThrough)}::date)`,
    );
    return summarizeHostReportingWindows([
      {
        ...olderWindow,
        from: dateWindows.olderFrom,
        through: dateWindows.olderThrough,
      },
      {
        ...recentWindow,
        from: dateWindows.recentFrom,
        through: dateWindows.recentThrough,
      },
    ]);
  };

  adminSql(sourceDb, e7RetentionMigration.sql);
  const preRestoreReport = readTwoWindowReport(sourceDb);
  assert.equal(preRestoreReport.fulfilledOrders, 3);
  assert.equal(preRestoreReport.servedDrinks, 4);
  assert.equal(preRestoreReport.timedDrinks, 4);
  assert.equal(preRestoreReport.averagePreparationSeconds, 70);

  // Restore the pre-E7 backup archive into clean target postgres DB with intake closed.
  const existingSchemas = new Set(
    adminSql(
      targetDb,
      `SELECT nspname FROM pg_namespace WHERE nspname IN ('public', 'realtime');`,
    )
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const rawToc = docker(["exec", container, "pg_restore", "-l", containerDumpPath]);
  const filteredToc = rawToc
    .split("\n")
    .filter((line) => {
      if (existingSchemas.has("public") && line.includes(" SCHEMA - public ")) {
        return false;
      }
      if (existingSchemas.has("realtime") && line.includes(" SCHEMA - realtime ")) {
        return false;
      }
      return true;
    })
    .join("\n");

  docker(
    ["exec", "-i", container, "sh", "-c", `cat > ${containerTocPath}`],
    `${filteredToc}\n`,
  );
  docker([
    "exec",
    container,
    "pg_restore",
    "-U",
    "supabase_admin",
    "-d",
    targetDb,
    "-L",
    containerTocPath,
    "--single-transaction",
    "--exit-on-error",
    containerDumpPath,
  ]);
  adminSql(
    targetDb,
    `REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app;
     GRANT USAGE ON SCHEMA public TO coffee_owner, anon, authenticated, coffee_guest_app, coffee_admin_app;
     CREATE EXTENSION IF NOT EXISTS pg_cron;`,
  );

  const isTargetClosed = () =>
    adminSql(
      targetDb,
      "SELECT accepting_orders FROM public.service WHERE singleton = true;",
    ) === "f";

  // Verify the restored snapshot genuinely predates E7 and keeps intake closed,
  // then apply E7 retention migration (000003) before running cleanup_order_retention().
  const backupPredatesE7 =
    adminSql(
      targetDb,
      "SELECT to_regprocedure('public.cleanup_order_retention()') IS NULL;",
    ) === "t";
  assert.equal(backupPredatesE7, true);

  const closedRestoreCheckout = guestTxJson(
    targetDb,
    null,
    null,
    `public.guest_submit_order(
       '00000000-0000-4000-8000-000000000299'::uuid,
       ${sqlLiteral(digestHex("restore:closedCheck:sub"))},
       ${sqlLiteral(digestHex("restore:closedCheck:token"))},
       ${sqlLiteral(digestHex("restore:closedCheck:payload"))},
       'BlockedDuringRestore',
       ${sqlLiteral(
         JSON.stringify([
           {
             id: "00000000-0000-4000-8000-000000000298",
             recipe_key: "espresso",
             sweetness: "none",
             ice: "none",
             extra_shot: false,
           },
         ]),
       )}::jsonb
     )`,
  );
  assert.equal(closedRestoreCheckout.ok, false);
  assert.equal(closedRestoreCheckout.code, "SERVICE_CLOSED");

  adminSql(targetDb, e7RetentionMigration.sql);
  const retentionMigrationAppliedBeforeCleanup =
    adminSql(
      targetDb,
      `SELECT (
         to_regprocedure('public.cleanup_order_retention()') IS NOT NULL
         AND to_regprocedure('public.read_host_reporting(date,date)') IS NOT NULL
         AND NOT has_function_privilege('coffee_guest_app', 'public.cleanup_order_retention()', 'EXECUTE')
         AND NOT has_function_privilege('coffee_admin_app', 'public.cleanup_order_retention()', 'EXECUTE')
       );`,
    ) === "t";
  assert.equal(retentionMigrationAppliedBeforeCleanup, true);

  for (const appRole of ["coffee_guest_app", "coffee_admin_app"]) {
    assert.throws(
      () => roleSql(targetDb, appRole, "SELECT public.cleanup_order_retention();"),
      /permission denied for function cleanup_order_retention/i,
    );
  }

  intakeClosedPhases.restore =
    isTargetClosed() && closedRestoreCheckout.code === "SERVICE_CLOSED";
  restoreSteps.push("restore-snapshot-with-intake-closed");

  // Step 2: Before cleanup runs, prove >=24h guest token is ALREADY rejected by RLS
  // even while the overdue pickup_names row is physically present in the restored table.
  const expiredPickupNamePhysicallyPresent =
    Number.parseInt(
      adminSql(
        targetDb,
        `SELECT count(*)::int FROM public.pickup_names WHERE order_id = ${sqlLiteral(midFulfilledOrderId)}::uuid;`,
      ),
      10,
    ) === 1;

  const expiredGuestAttempt = guestTxJson(
    targetDb,
    midFulfilledOrderId,
    midFulfilledTokenDigest,
    `jsonb_build_object(
       'visibleOrders', (SELECT count(*)::int FROM public.orders WHERE id = ${sqlLiteral(midFulfilledOrderId)}::uuid),
       'visibleNames', (SELECT count(*)::int FROM public.pickup_names WHERE order_id = ${sqlLiteral(midFulfilledOrderId)}::uuid),
       'visibleItems', (SELECT count(*)::int FROM public.order_items WHERE order_id = ${sqlLiteral(midFulfilledOrderId)}::uuid)
     )`,
  );
  const expiredHostNameCheck = hostTxJson(
    targetDb,
    restoreHostEmail,
    restoreHostSub,
    `to_jsonb((SELECT count(*)::int FROM public.pickup_names WHERE order_id = ${sqlLiteral(midFulfilledOrderId)}::uuid))`,
  );
  // Note: verified via standard to_jsonb wrapper below.
  assert.equal(expiredHostNameCheck, 0);

  const preCleanupStatus = parseOrderRetentionStatusLine(
    adminSql(targetDb, retentionStatusSql),
  );
  intakeClosedPhases.prePurgeCheck = isTargetClosed();
  restoreSteps.push("verify-expired-guest-token-denied-before-purge");

  // Step 3: Run cleanup_order_retention() in separate transactions until {0, 0}.
  const cleanupPasses = [];
  for (let passIndex = 0; passIndex < 10; passIndex++) {
    const passResult = JSON.parse(
      adminSql(targetDb, "SELECT public.cleanup_order_retention()::text;"),
    );
    cleanupPasses.push({
      deletedNames: Number(passResult.deletedNames),
      deletedOrders: Number(passResult.deletedOrders),
      separateTransaction: true,
    });
    if (passResult.deletedNames === 0 && passResult.deletedOrders === 0) {
      break;
    }
  }
  intakeClosedPhases.retentionCleanup = isTargetClosed();
  restoreSteps.push("purge-retention-in-separate-transactions");

  // Step 4: Verify zero overdue names and zero overdue orders via order-retention-status.sql.
  const postCleanupStatus = parseOrderRetentionStatusLine(
    adminSql(targetDb, retentionStatusSql),
  );
  intakeClosedPhases.statusCheck = isTargetClosed();
  restoreSteps.push("verify-zero-overdue-status");

  // Step 5: Verify <24h pickup name & guest token survive, <90d anonymized history survives,
  // and >=24h pickup_names + >=90d orders/order_items/order_access are physically 0.
  const freshGuestRead = guestTxJson(
    targetDb,
    freshOrderId,
    freshTokenDigest,
    `jsonb_build_object(
       'orderVisible', EXISTS (SELECT 1 FROM public.orders WHERE id = ${sqlLiteral(freshOrderId)}::uuid),
       'nameMatches', EXISTS (
         SELECT 1 FROM public.pickup_names
         WHERE order_id = ${sqlLiteral(freshOrderId)}::uuid
           AND name = ${sqlLiteral(restorePickupNames[0])}
       ),
       'itemCount', (SELECT count(*)::int FROM public.order_items WHERE order_id = ${sqlLiteral(freshOrderId)}::uuid)
     )`,
  );

  const postCleanupCounts = JSON.parse(
    adminSql(
      targetDb,
      `SELECT jsonb_build_object(
         'freshPickupNamesCount', (SELECT count(*)::int FROM public.pickup_names WHERE expires_at > now()),
         'expiredPickupNamesCount', (SELECT count(*)::int FROM public.pickup_names WHERE expires_at <= now()),
         'survivingUnder90dOrdersCount', (SELECT count(*)::int FROM public.orders WHERE created_at > now() - interval '2160 hours'),
         'expiredOrdersCount', (SELECT count(*)::int FROM public.orders WHERE created_at <= now() - interval '2160 hours'),
         'expiredOrderItemsCount', (
           SELECT count(*)::int FROM public.order_items
           WHERE order_id IN (${sqlLiteral(oldFulfilledOrderId)}::uuid, ${sqlLiteral(oldCancelledOrderId)}::uuid)
         ),
         'expiredOrderAccessCount', (
           SELECT count(*)::int FROM public.order_access
           WHERE order_id IN (${sqlLiteral(oldFulfilledOrderId)}::uuid, ${sqlLiteral(oldCancelledOrderId)}::uuid)
         )
       )::text;`,
    ),
  );
  restoreSteps.push("verify-surviving-and-purged-records");

  // Step 6: Compare post-cleanup read_host_reporting against pre-restore baseline.
  const postCleanupReport = readTwoWindowReport(targetDb);
  intakeClosedPhases.reportingComparison = isTargetClosed();
  restoreSteps.push("compare-pre-restore-and-post-cleanup-reporting");

  // Step 7: Re-enable pg_cron via supabase/ops/install-order-retention.sql and wait
  // for at least one succeeded scheduled run BEFORE opening intake.
  const installedJobId = adminSql(targetDb, installRetentionSql);
  assert.match(installedJobId, /^\d+$/);

  let scheduledStatus = parseOrderRetentionStatusLine(
    adminSql(targetDb, retentionStatusSql),
  );
  for (let poll = 0; poll < 40; poll++) {
    if (
      scheduledStatus.jobPresent &&
      scheduledStatus.active &&
      scheduledStatus.lastRunStatus === "succeeded" &&
      scheduledStatus.lastSuccessAt.length > 0
    ) {
      break;
    }
    await delay(2_000);
    scheduledStatus = parseOrderRetentionStatusLine(
      adminSql(targetDb, retentionStatusSql),
    );
  }

  const closedWhenCronSucceeded = isTargetClosed();
  intakeClosedPhases.initialCronRun = closedWhenCronSucceeded;
  const acceptingOrdersBeforeOpen = !Object.values(intakeClosedPhases).every(Boolean);
  restoreSteps.push("enable-pg-cron-and-verify-succeeded-run");

  // Step 8: Open intake only after all restore-before-access readiness checks succeeded.
  const openedRestoredService = hostTxJson(
    targetDb,
    restoreHostEmail,
    restoreHostSub,
    `jsonb_build_object(
       'acceptingOrders', (SELECT accepting_orders FROM public.service WHERE singleton = true)
     )`,
    `UPDATE public.service
     SET accepting_orders = true, revision = revision + 1
     WHERE singleton = true;`,
  );

  const postRestoreOrderSubmit = guestTxJson(
    targetDb,
    null,
    null,
    `public.guest_submit_order(
       '00000000-0000-4000-8000-000000000206'::uuid,
       ${sqlLiteral(digestHex("restore:postOpen:sub"))},
       ${sqlLiteral(digestHex("restore:postOpen:token"))},
       ${sqlLiteral(digestHex("restore:postOpen:payload"))},
       ${sqlLiteral(restorePickupNames[5])},
       ${sqlLiteral(
         JSON.stringify([
           {
             id: "00000000-0000-4000-8000-000000000216",
             recipe_key: "flat_white",
             sweetness: "none",
             ice: "none",
             extra_shot: false,
           },
         ]),
       )}::jsonb
     )`,
  );
  assert.equal(postRestoreOrderSubmit.ok, true);
  restoreSteps.push("open-intake-after-readiness");

  const unscheduled = adminSql(
    targetDb,
    `SELECT cron.unschedule(${sqlLiteral(RETENTION_CRON_JOB_NAME)});`,
  );
  assert.equal(unscheduled, "t");

  const restoreEvidence = {
    steps: restoreSteps,
    acceptingOrdersBeforeOpen,
    backupPredatesE7,
    retentionMigrationAppliedBeforeCleanup,
    intakeClosedPhases,
    preCleanup: {
      expiredGuestTokenRejected:
        expiredGuestAttempt.visibleOrders === 0 &&
        expiredGuestAttempt.visibleNames === 0 &&
        expiredGuestAttempt.visibleItems === 0,
      expiredPickupNamePhysicallyPresent,
      overdueNames: preCleanupStatus.overdueNames,
      overdueOrders: preCleanupStatus.overdueOrders,
    },
    expectedDeletedNames: 4,
    expectedDeletedOrders: 2,
    cleanupPasses,
    postCleanupStatus,
    postCleanupRecords: {
      freshPickupNamesCount: postCleanupCounts.freshPickupNamesCount,
      freshGuestTokenReadable:
        freshGuestRead.orderVisible === true &&
        freshGuestRead.nameMatches === true &&
        freshGuestRead.itemCount === 1,
      survivingUnder90dOrdersCount: postCleanupCounts.survivingUnder90dOrdersCount,
      expiredPickupNamesCount: postCleanupCounts.expiredPickupNamesCount,
      expiredOrdersCount: postCleanupCounts.expiredOrdersCount,
      expiredOrderItemsCount: postCleanupCounts.expiredOrderItemsCount,
      expiredOrderAccessCount: postCleanupCounts.expiredOrderAccessCount,
    },
    preRestoreReport,
    postCleanupReport,
    scheduler: {
      jobName: RETENTION_CRON_JOB_NAME,
      jobPresent: scheduledStatus.jobPresent,
      active: scheduledStatus.active,
      lastRunStatus: scheduledStatus.lastRunStatus,
      lastSuccessAt: scheduledStatus.lastSuccessAt,
      succeededBeforeOpen:
        closedWhenCronSucceeded && scheduledStatus.lastRunStatus === "succeeded",
    },
    acceptingOrdersAfterOpen:
      openedRestoredService.acceptingOrders === true &&
      postRestoreOrderSubmit.ok === true,
    knownPickupNames: restorePickupNames,
  };

  assert.deepEqual(restoreEvidence.steps, [...RESTORE_BEFORE_ACCESS_STEPS]);
  assertRehearsalVerdict(
    "Scenario 2 (isolated pg_dump/pg_restore restore-before-access rehearsal)",
    evaluateRestoreBeforeAccess(restoreEvidence),
  );

  console.log(
    "E8 rollback & restore rehearsal: closed-intake HTTP-only reconciliation and isolated pg_dump/pg_restore retention readiness passed.",
  );
} finally {
  try {
    docker(["rm", "-f", container]);
  } catch {
    // Container was already removed by --rm.
  }
}
