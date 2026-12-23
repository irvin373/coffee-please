import { afterEach, describe, expect, it } from "vitest";
import { DRINK_KEYS } from "@coffee-please/domain";
import { getPublicMenuAvailability } from "../index.js";
import {
  createDisposablePostgresDatabase,
  type DisposablePostgresDatabase,
} from "../testing.js";

describe("E3 database migrations, least-privilege roles, grants & RLS", () => {
  let disposableDb: DisposablePostgresDatabase | null = null;

  afterEach(async () => {
    if (disposableDb) {
      await disposableDb.close();
      disposableDb = null;
    }
  });

  it.each(["coffee_guest_app", "coffee_admin_app"] as const)(
    "reads the public menu as %s without switching to anon",
    async (role) => {
      disposableDb = await createDisposablePostgresDatabase();
      const db = role === "coffee_admin_app" ? disposableDb.adminDb : disposableDb.guestDb;
      const result = await getPublicMenuAvailability({
        close: () => db.close(),
        withTransaction: (context, operation) => {
          expect(context.role).toBe(role);
          return db.withTransaction(context, operation);
        },
      }, role);
      expect(result.acceptingOrders).toBe(false);
      expect(result.drinks).toHaveLength(DRINK_KEYS.length);
    },
  );

  it("uses the database's current instant regardless of the session time zone", async () => {
    disposableDb = await createDisposablePostgresDatabase();
    for (const zone of ["UTC", "America/La_Paz"] as const) {
      await disposableDb.ownerQuery(`SET TIME ZONE '${zone}'`);
      const { rows } = await disposableDb.ownerQuery<{ same_instant: boolean }>(
        "SELECT public.effective_now() = pg_catalog.now() AS same_instant",
      );
      expect(rows[0]?.same_instant, zone).toBe(true);
    }
  });

  it("applies migrations cleanly, seeds closed service + 12 fixed recipes, and enforces non-bypass RLS on all tables", async () => {
    disposableDb = await createDisposablePostgresDatabase({
      authorizedHostEmail: "barista.host@sundaycafe.test",
    });

    const menu = await getPublicMenuAvailability(disposableDb.anonDb);
    expect(menu.acceptingOrders).toBe(false);
    expect(menu.serviceRevision).toBe(1);
    expect(menu.drinks).toHaveLength(13);
    expect(menu.drinks.map((drink) => drink.recipeKey)).toEqual(
      [...DRINK_KEYS].sort(),
    );
    expect(menu.drinks.every((drink) => drink.available)).toBe(true);

    const roleRows = await disposableDb.ownerQuery<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT rolname, rolsuper, rolbypassrls
       FROM pg_roles
       WHERE rolname IN ('anon', 'authenticated', 'coffee_guest_app', 'coffee_admin_app', 'coffee_owner')
       ORDER BY rolname ASC`,
    );

    expect(roleRows.rows).toEqual([
      { rolname: "anon", rolsuper: false, rolbypassrls: false },
      { rolname: "authenticated", rolsuper: false, rolbypassrls: false },
      { rolname: "coffee_admin_app", rolsuper: false, rolbypassrls: false },
      { rolname: "coffee_guest_app", rolsuper: false, rolbypassrls: false },
      { rolname: "coffee_owner", rolsuper: false, rolbypassrls: false },
    ]);

    const rlsRows = await disposableDb.ownerQuery<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relkind = 'r'
         AND c.relname IN (
           'service',
           'drinks',
           'orders',
           'pickup_names',
           'order_access',
           'order_items',
           'daily_orders',
           'daily_metrics',
           'host_authorization_config',
           'clock_config'
         )
       ORDER BY c.relname ASC`,
    );

    expect(rlsRows.rows).toHaveLength(10);
    for (const table of rlsRows.rows) {
      expect(table.relrowsecurity).toBe(true);
      expect(table.relforcerowsecurity).toBe(true);
    }

    const indexRows = await disposableDb.ownerQuery<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname IN (
           'idx_orders_created_at',
           'idx_pickup_names_expires_at',
           'idx_order_access_expires_at',
           'idx_order_items_active_status_order'
         )
       ORDER BY indexname ASC`,
    );

    expect(indexRows.rows.map((row) => row.indexname)).toEqual([
      "idx_order_access_expires_at",
      "idx_order_items_active_status_order",
      "idx_orders_created_at",
      "idx_pickup_names_expires_at",
    ]);
  });

  it("denies direct anon and guest role access to private tables, verifier digests, and service/recipe mutations", async () => {
    disposableDb = await createDisposablePostgresDatabase({
      authorizedHostEmail: "barista.host@sundaycafe.test",
    });

    for (const privateTable of [
      "orders",
      "pickup_names",
      "order_access",
      "order_items",
      "daily_orders",
      "daily_metrics",
      "host_authorization_config",
      "clock_config",
    ]) {
      await expect(
        disposableDb.queryAsRole(
          "anon",
          `SELECT * FROM public.${privateTable}`,
        ),
      ).rejects.toThrow(/permission denied/i);
    }

    await expect(
      disposableDb.queryAsRole(
        "anon",
        `UPDATE public.service SET accepting_orders = true`,
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      disposableDb.queryAsRole(
        "coffee_guest_app",
        `SELECT * FROM public.order_access`,
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      disposableDb.queryAsRole(
        "coffee_guest_app",
        `SELECT submission_digest FROM public.orders`,
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      disposableDb.queryAsRole(
        "coffee_guest_app",
        `UPDATE public.drinks SET available = false WHERE recipe_key = 'latte'`,
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      disposableDb.queryAsRole(
        "coffee_admin_app",
        `INSERT INTO public.drinks (recipe_key, available) VALUES ('mocha', true)`,
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it("enforces database CHECK constraints on recipe options and item timestamps", async () => {
    disposableDb = await createDisposablePostgresDatabase({
      authorizedHostEmail: "barista.host@sundaycafe.test",
    });

    await expect(
      disposableDb.ownerQuery(
        `BEGIN;
         INSERT INTO public.orders (id, created_at, revision, submission_digest)
         VALUES ('00000000-0000-4000-8000-000000000001', '2026-12-21T15:00:00Z', 1, repeat('a', 64));
         INSERT INTO public.pickup_names (order_id, name, expires_at)
         VALUES ('00000000-0000-4000-8000-000000000001', 'Ana', '2026-12-22T15:00:00Z');
         INSERT INTO public.order_access (order_id, token_digest, payload_digest, expires_at)
         VALUES ('00000000-0000-4000-8000-000000000001', repeat('b', 64), repeat('c', 64), '2026-12-22T15:00:00Z');
         INSERT INTO public.order_items (
           id, order_id, position, recipe_key, sweetness, ice, extra_shot, status
         ) VALUES (
           '00000000-0000-4000-8000-000000000011',
           '00000000-0000-4000-8000-000000000001',
           0,
           'latte',
           'low',
           'normal',
           false,
           'received'
         );
         COMMIT;`,
      ),
    ).rejects.toThrow(/check constraint/i);
    await disposableDb.ownerQuery("ROLLBACK").catch(() => undefined);

    await expect(
      disposableDb.ownerQuery(
        `BEGIN;
         INSERT INTO public.orders (id, created_at, revision, submission_digest)
         VALUES ('00000000-0000-4000-8000-000000000002', '2026-12-21T15:00:00Z', 1, repeat('d', 64));
         INSERT INTO public.pickup_names (order_id, name, expires_at)
         VALUES ('00000000-0000-4000-8000-000000000002', 'Ana', '2026-12-22T15:00:00Z');
         INSERT INTO public.order_access (order_id, token_digest, payload_digest, expires_at)
         VALUES ('00000000-0000-4000-8000-000000000002', repeat('e', 64), repeat('f', 64), '2026-12-22T15:00:00Z');
         INSERT INTO public.order_items (
           id, order_id, position, recipe_key, sweetness, ice, extra_shot, status
         ) VALUES (
           '00000000-0000-4000-8000-000000000012',
           '00000000-0000-4000-8000-000000000002',
           0,
           'cold_brew',
           'low',
           'normal',
           true,
           'received'
         );
         COMMIT;`,
      ),
    ).rejects.toThrow(/check constraint/i);
    await disposableDb.ownerQuery("ROLLBACK").catch(() => undefined);

    await expect(
      disposableDb.ownerQuery(
        `BEGIN;
         INSERT INTO public.orders (id, created_at, revision, submission_digest)
         VALUES ('00000000-0000-4000-8000-000000000003', '2026-12-21T15:00:00Z', 1, repeat('1', 64));
         INSERT INTO public.pickup_names (order_id, name, expires_at)
         VALUES ('00000000-0000-4000-8000-000000000003', 'Ana', '2026-12-22T15:00:00Z');
         INSERT INTO public.order_access (order_id, token_digest, payload_digest, expires_at)
         VALUES ('00000000-0000-4000-8000-000000000003', repeat('2', 64), repeat('3', 64), '2026-12-22T15:00:00Z');
         INSERT INTO public.order_items (
           id, order_id, position, recipe_key, sweetness, ice, extra_shot, status, started_at
         ) VALUES (
           '00000000-0000-4000-8000-000000000013',
           '00000000-0000-4000-8000-000000000003',
           0,
           'latte',
           'low',
           'none',
           false,
           'preparing',
           NULL
         );
         COMMIT;`,
      ),
    ).rejects.toThrow(/check constraint/i);
    await disposableDb.ownerQuery("ROLLBACK").catch(() => undefined);
  });
});
