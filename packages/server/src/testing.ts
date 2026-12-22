import { generateKeyPairSync, randomUUID, type JsonWebKey } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { assertServerOnly } from "./boundary.js";
import {
  applySessionContext,
  loadMigrationSqlFiles,
  type PostgresRuntimeRole,
  type SqlDatabase,
  type SqlQueryExecutor,
  type SqlQueryResult,
  type SqlSessionContext,
} from "./db.js";

export interface DisposableRealtimeKeyPair {
  readonly privateKeyJwkJson: string;
  readonly publicJwk: JsonWebKey & { readonly kid: string; readonly alg: "ES256"; readonly use: "sig" };
  readonly jwksJson: string;
}

export function generateDisposableRealtimeKeyPair(
  kid = `local-e6-${randomUUID()}`,
): DisposableRealtimeKeyPair {
  assertServerOnly();
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const privateJwk = { ...privateKey.export({ format: "jwk" }), kid, alg: "ES256" as const, use: "sig" as const };
  const publicJwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "ES256" as const, use: "sig" as const };
  return {
    privateKeyJwkJson: JSON.stringify(privateJwk),
    publicJwk,
    jwksJson: JSON.stringify({ keys: [publicJwk] }),
  };
}

export interface DisposablePostgresOptions {
  readonly authorizedHostEmail?: string;
  readonly initialClock?: Date;
}

export interface DisposablePostgresDatabase {
  readonly anonDb: SqlDatabase;
  readonly guestDb: SqlDatabase;
  readonly adminDb: SqlDatabase;
  setClock(instant: Date | null): Promise<void>;
  advanceClockMs(deltaMs: number): Promise<Date>;
  configureAuthorizedHostEmail(email: string | null): Promise<void>;
  queryAsRole<TRow = Record<string, unknown>>(
    role: PostgresRuntimeRole,
    sql: string,
    params?: readonly unknown[],
    settings?: Readonly<Record<string, string>>,
  ): Promise<SqlQueryResult<TRow>>;
  ownerQuery<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<TRow>>;
  close(): Promise<void>;
}

function createRoleScopedPgliteDatabase(
  pg: PGlite,
  runExclusive: <T>(work: () => Promise<T>) => Promise<T>,
  defaultRole: PostgresRuntimeRole,
): SqlDatabase {
  const executor: SqlQueryExecutor = {
    async query<TRow = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<SqlQueryResult<TRow>> {
      const result = await pg.query<TRow>(sql, [...params]);
      return {
        rows: result.rows,
        rowCount: result.affectedRows ?? result.rows.length,
      };
    },
  };

  return {
    async withTransaction<TResult>(
      context: SqlSessionContext,
      fn: (tx: SqlQueryExecutor) => Promise<TResult>,
    ): Promise<TResult> {
      return runExclusive(async () => {
        await pg.exec("BEGIN");
        try {
          await applySessionContext(executor, {
            role: context.role ?? defaultRole,
            settings: context.settings,
          });
          const value = await fn(executor);
          await pg.exec("COMMIT");
          return value;
        } catch (error) {
          await pg.exec("ROLLBACK").catch(() => undefined);
          throw error;
        }
      });
    },
    async close(): Promise<void> {
      // Lifecycle owned by DisposablePostgresDatabase.close()
    },
  };
}

export async function createDisposablePostgresDatabase(
  options: DisposablePostgresOptions = {},
): Promise<DisposablePostgresDatabase> {
  assertServerOnly();
  const pg = await PGlite.create();

  // Serialize transaction blocks cleanly over the single in-memory PostgreSQL backend
  let queue: Promise<unknown> = Promise.resolve();
  const runExclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  for (const migration of loadMigrationSqlFiles()) {
    await pg.exec(migration.sql);
  }

  let currentClock: Date | null = options.initialClock
    ? new Date(options.initialClock.getTime())
    : null;

  const setClock = async (instant: Date | null): Promise<void> => {
    currentClock = instant ? new Date(instant.getTime()) : null;
    await runExclusive(async () => {
      await pg.query(
        `UPDATE public.clock_config
         SET test_clock_override = $1
         WHERE singleton = true`,
        [currentClock ? currentClock.toISOString() : null],
      );
    });
  };

  const advanceClockMs = async (deltaMs: number): Promise<Date> => {
    const base = currentClock ?? new Date();
    const next = new Date(base.getTime() + deltaMs);
    await setClock(next);
    return next;
  };

  const configureAuthorizedHostEmail = async (
    email: string | null,
  ): Promise<void> => {
    await runExclusive(async () => {
      if (email === null) {
        await pg.exec("DELETE FROM public.host_authorization_config");
      } else {
        await pg.query(
          `INSERT INTO public.host_authorization_config (singleton, authorized_email)
           VALUES (true, $1)
           ON CONFLICT (singleton)
           DO UPDATE SET authorized_email = EXCLUDED.authorized_email`,
          [email.trim()],
        );
      }
    });
  };

  if (options.initialClock) {
    await setClock(options.initialClock);
  }
  if (options.authorizedHostEmail) {
    await configureAuthorizedHostEmail(options.authorizedHostEmail);
  }

  const anonDb = createRoleScopedPgliteDatabase(pg, runExclusive, "anon");
  const guestDb = createRoleScopedPgliteDatabase(
    pg,
    runExclusive,
    "coffee_guest_app",
  );
  const adminDb = createRoleScopedPgliteDatabase(
    pg,
    runExclusive,
    "coffee_admin_app",
  );

  return {
    anonDb,
    guestDb,
    adminDb,
    setClock,
    advanceClockMs,
    configureAuthorizedHostEmail,
    async queryAsRole<TRow = Record<string, unknown>>(
      role: PostgresRuntimeRole,
      sql: string,
      params: readonly unknown[] = [],
      settings?: Readonly<Record<string, string>>,
    ): Promise<SqlQueryResult<TRow>> {
      const scopedDb = createRoleScopedPgliteDatabase(pg, runExclusive, role);
      return scopedDb.withTransaction({ role, settings }, (tx) =>
        tx.query<TRow>(sql, params),
      );
    },
    async ownerQuery<TRow = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<SqlQueryResult<TRow>> {
      return runExclusive(async () => {
        if (params.length === 0 && sql.includes(";")) {
          const results = await pg.exec(sql);
          const last = results[results.length - 1];
          const rows = (last?.rows ?? []) as TRow[];
          return {
            rows,
            rowCount: last?.affectedRows ?? rows.length,
          };
        }
        const result = await pg.query<TRow>(sql, [...params]);
        return {
          rows: result.rows,
          rowCount: result.affectedRows ?? result.rows.length,
        };
      });
    },
    async close(): Promise<void> {
      await runExclusive(async () => {
        await pg.close();
      });
    },
  };
}
