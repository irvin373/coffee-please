// Run after building @coffee-please/server, with Node's react-server condition.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  cancelGuestOrderItem,
  createPgPoolDatabase,
  getGuestOrder,
  getHostOrder,
  listHostOrders,
  loadMigrationSqlFiles,
  setServiceAcceptingOrders,
  submitGuestOrder,
  transitionHostOrderItem,
} from "../packages/server/dist/index.js";

const password = "e3_disposable_only";
const docker = (args, input) =>
  execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
    input,
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
const container = docker([
  "run", "--pull=never", "--rm", "-d", "-p", "127.0.0.1::5432",
  "-e", `POSTGRES_PASSWORD=${password}`, "postgres:17-alpine",
]);
const databases = [];

try {
  for (let attempt = 0; ; attempt++) {
    try {
      docker(["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]);
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await delay(1_000);
    }
  }

  const sql = (input) =>
    docker(["exec", "-i", container, "psql", "-U", "postgres", "-q", "-v", "ON_ERROR_STOP=1"], input);
  for (const migration of loadMigrationSqlFiles()) sql(migration.sql);
  sql(`
    INSERT INTO public.host_authorization_config VALUES (true, 'host@example.test');
    ALTER ROLE coffee_guest_app PASSWORD '${password}';
    ALTER ROLE coffee_admin_app PASSWORD '${password}';
  `);

  const port = docker(["port", container, "5432/tcp"]).match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  assert.ok(port, "Expected a loopback-only PostgreSQL port");
  const [owner, guest, admin] = ["postgres", "coffee_guest_app", "coffee_admin_app"].map((role) => {
    const db = createPgPoolDatabase(
      `postgresql://${role}:${password}@127.0.0.1:${port}/postgres?application_name=${role}&statement_timeout=10000`,
    );
    databases.push(db);
    return db;
  });

  const hostConfig = { authorizedHostEmail: "host@example.test" };
  const host = {
    role: "authenticated", email: hostConfig.authorizedHostEmail,
    emailVerified: true, provider: "google", subject: "00000000-0000-4000-8000-000000000999",
  };
  const guestConfig = { orderTokenSecret: "e3-synthetic-test-token-secret-long-enough" };
  const setOpen = (session) =>
    setServiceAcceptingOrders(admin, hostConfig, session, { acceptingOrders: true });
  assert.equal((await setOpen({ ...host, email: "wrong@example.test" })).ok, false);
  assert.equal((await setOpen(host)).ok, true);

  for (const flavor of ["chocolate", "vanilla"]) {
    const submissionKey = `viennese_${flavor}_submission_key`;
    const input = {
      pickupName: "Viennese guest", submissionKey,
      items: [{ recipeKey: "viennese_coffee", customization: {
        sweetness: "low", ice: "normal", extraShot: false, iceCream: flavor,
      } }],
    };
    const created = await submitGuestOrder(guest, guestConfig, input);
    assert.ok(created.ok, JSON.stringify(created));
    assert.equal(created.order.items[0].customization.iceCream, flavor);
    const retry = await submitGuestOrder(guest, guestConfig, input);
    assert.ok(retry.ok);
    assert.equal(retry.created, false);
    assert.equal(retry.order.items[0].customization.iceCream, flavor);
    const persisted = await getGuestOrder(guest, guestConfig, {
      orderId: created.order.id, orderToken: created.orderToken,
    });
    assert.ok(persisted.ok);
    assert.equal(persisted.order.items[0].customization.iceCream, flavor);
    const hostOrder = await getHostOrder(admin, hostConfig, host, { orderId: created.order.id });
    assert.ok(hostOrder.ok);
    assert.equal(hostOrder.order.items[0].customization.iceCream, flavor);
    const hostOrders = await listHostOrders(admin, hostConfig, host);
    assert.ok(hostOrders.ok);
    assert.equal(hostOrders.orders.find((o) => o.id === created.order.id).items[0].customization.iceCream, flavor);
    const changed = await submitGuestOrder(guest, guestConfig, {
      ...input, items: [{ ...input.items[0], customization: { ...input.items[0].customization,
        iceCream: flavor === "chocolate" ? "vanilla" : "chocolate" } }],
    });
    assert.equal(changed.ok, false);
    assert.equal(changed.code, "SUBMISSION_PAYLOAD_CONFLICT");
  }

  const submit = (submissionKey) => submitGuestOrder(guest, guestConfig, {
    pickupName: "Same name", submissionKey,
    items: [{ recipeKey: "latte", customization: { sweetness: "none", ice: "none", extraShot: false } }],
  });
  const [first, retry] = await Promise.all([
    submit("disposable_retry_same_key_0001"), submit("disposable_retry_same_key_0001"),
  ]);
  assert.ok(first.ok && retry.ok);
  assert.equal(first.order.id, retry.order.id);
  assert.notEqual(first.created, retry.created);

  const other = await submit("disposable_other_same_name_0002");
  assert.ok(other.ok);
  const wrongOrder = { orderId: other.order.id, orderToken: first.orderToken };
  assert.equal((await getGuestOrder(guest, guestConfig, wrongOrder)).ok, false);
  assert.equal((await cancelGuestOrderItem(guest, guestConfig, {
    ...wrongOrder, itemId: other.order.items[0].id,
  })).ok, false);

  const item = { orderId: first.order.id, itemId: first.order.items[0].id };
  let race;
  try {
    await owner.withTransaction({}, async (tx) => {
      await tx.query("SELECT id FROM public.orders WHERE id = $1 FOR UPDATE", [item.orderId]);
      race = Promise.all([
        transitionHostOrderItem(admin, hostConfig, host, {
          ...item, expectedFromStatus: "received", toStatus: "preparing",
        }),
        cancelGuestOrderItem(guest, guestConfig, { ...item, orderToken: first.orderToken }),
      ]);
      // Keep the lock until both sessions have reached the database and are waiting.
      void race.catch(() => {});
      for (let attempt = 0; attempt < 80; attempt++) {
        await tx.query("SELECT pg_catalog.pg_stat_clear_snapshot()");
        const { rows } = await tx.query(`
          SELECT count(*)::int AS waiting FROM pg_catalog.pg_stat_activity
          WHERE application_name IN ('coffee_guest_app', 'coffee_admin_app')
            AND wait_event_type = 'Lock'
        `);
        if (rows[0].waiting === 2) return;
        await delay(25);
      }
      assert.fail("Both PostgreSQL sessions must contend for the order lock");
    });
  } finally {
    // The holding transaction has released its lock even if the barrier failed.
    if (race) await race.catch(() => {});
  }

  const results = await race;
  const [winner] = results.filter((result) => result.ok);
  const [loser] = results.filter((result) => !result.ok);
  assert.ok(winner && loser, "Exactly one transition must win");
  assert.equal(winner.order.revision, 2);
  assert.equal(loser.code, "STATE_TRANSITION_CONFLICT");
  assert.equal(loser.currentStatus, winner.order.items[0].status);
  const persisted = await getGuestOrder(guest, guestConfig, {
    orderId: item.orderId, orderToken: first.orderToken,
  });
  assert.ok(persisted.ok);
  assert.equal(persisted.order.revision, 2);
  const [stored] = persisted.order.items;
  assert.equal(stored.status, loser.currentStatus);
  assert.equal(stored.startedAt === null, stored.status !== "preparing");
  assert.equal(stored.cancelledAt === null, stored.status !== "cancelled");
  console.log("PostgreSQL 17: authorization, isolation, duplicate retry, and contested transitions passed.");
} finally {
  try {
    await Promise.all(databases.map((db) => db.close()));
  } finally {
    docker(["stop", container]);
  }
}
