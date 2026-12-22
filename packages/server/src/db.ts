import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import type { DrinkKey } from "@coffee-please/domain";
import { assertServerOnly } from "./boundary.js";

export type PostgresRuntimeRole =
  | "anon"
  | "authenticated"
  | "coffee_guest_app"
  | "coffee_admin_app"
  | "coffee_realtime";

export interface SqlQueryResult<TRow = Record<string, unknown>> {
  readonly rows: readonly TRow[];
  readonly rowCount: number;
}

export interface SqlQueryExecutor {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<TRow>>;
}

export interface SqlSessionContext {
  readonly role?: PostgresRuntimeRole;
  readonly settings?: Readonly<Record<string, string>>;
}

export interface SqlDatabase {
  withTransaction<TResult>(
    context: SqlSessionContext,
    fn: (tx: SqlQueryExecutor) => Promise<TResult>,
  ): Promise<TResult>;
  close(): Promise<void>;
}

export interface DrinkAvailabilityRecord {
  readonly recipeKey: DrinkKey;
  readonly available: boolean;
}

export interface PublicMenuAvailability {
  readonly acceptingOrders: boolean;
  readonly serviceRevision: number;
  readonly drinks: readonly DrinkAvailabilityRecord[];
}

export interface MigrationFile {
  readonly filename: string;
  readonly sql: string;
}

const VALID_ROLES = new Set<PostgresRuntimeRole>([
  "anon",
  "authenticated",
  "coffee_guest_app",
  "coffee_admin_app",
  "coffee_realtime",
]);

const VALID_SETTING_NAME = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_.]*$/;

export function resolveMigrationsDirectory(): string {
  assertServerOnly();
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../supabase/migrations");
}

export function loadMigrationSqlFiles(
  migrationsDir: string = resolveMigrationsDirectory(),
): readonly MigrationFile[] {
  assertServerOnly();
  const filenames = readdirSync(migrationsDir)
    .filter((entry) => entry.endsWith(".sql"))
    .sort();

  return filenames.map((filename) => ({
    filename,
    sql: readFileSync(path.join(migrationsDir, filename), "utf8"),
  }));
}

export async function applySessionContext(
  tx: SqlQueryExecutor,
  context: SqlSessionContext,
): Promise<void> {
  if (context.settings) {
    for (const [key, value] of Object.entries(context.settings)) {
      if (!VALID_SETTING_NAME.test(key)) {
        throw new Error(`Invalid PostgreSQL session setting name: ${key}`);
      }
      await tx.query("SELECT pg_catalog.set_config($1, $2, true)", [
        key,
        value,
      ]);
    }
  }

  if (context.role !== undefined) {
    if (!VALID_ROLES.has(context.role)) {
      throw new Error(`Invalid PostgreSQL runtime role: ${context.role}`);
    }
    await tx.query(`SET LOCAL ROLE ${context.role}`);
  }
}

export function createPgPoolDatabase(
  connectionString: string,
  defaultRole?: PostgresRuntimeRole,
): SqlDatabase {
  assertServerOnly();
  const pool = new Pool({ connectionString });

  return {
    async withTransaction<TResult>(
      context: SqlSessionContext,
      fn: (tx: SqlQueryExecutor) => Promise<TResult>,
    ): Promise<TResult> {
      const client = await pool.connect();
      const executor: SqlQueryExecutor = {
        async query<TRow = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = [],
        ): Promise<SqlQueryResult<TRow>> {
          const result = await client.query(sql, [...params]);
          return {
            rows: result.rows as TRow[],
            rowCount: result.rowCount ?? result.rows.length,
          };
        },
      };

      try {
        await client.query("BEGIN");
        await applySessionContext(executor, {
          role: context.role ?? defaultRole,
          settings: context.settings,
        });
        const output = await fn(executor);
        await client.query("COMMIT");
        return output;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };
}

export async function getPublicMenuAvailability(
  db: SqlDatabase,
  role: "anon" | "coffee_guest_app" | "coffee_admin_app" = "anon",
): Promise<PublicMenuAvailability> {
  assertServerOnly();
  return db.withTransaction({ role }, async (tx) => {
    const serviceResult = await tx.query<{
      accepting_orders: boolean;
      revision: number;
    }>(
      `SELECT accepting_orders, revision
       FROM public.service
       WHERE singleton = true`,
    );

    const serviceRow = serviceResult.rows[0];
    if (!serviceRow) {
      throw new Error("Service availability singleton row is missing.");
    }

    const drinksResult = await tx.query<{
      recipe_key: DrinkKey;
      available: boolean;
    }>(
      `SELECT recipe_key, available
       FROM public.drinks
       ORDER BY recipe_key ASC`,
    );

    return {
      acceptingOrders: Boolean(serviceRow.accepting_orders),
      serviceRevision: Number(serviceRow.revision),
      drinks: drinksResult.rows.map((row) => ({
        recipeKey: row.recipe_key,
        available: Boolean(row.available),
      })),
    };
  });
}
