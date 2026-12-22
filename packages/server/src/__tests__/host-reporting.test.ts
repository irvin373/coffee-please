import { expect, it, vi } from "vitest";
import type { SqlDatabase, SqlQueryExecutor, SqlSessionContext } from "../db.js";
import { readHostReporting, type HostAuthSession } from "../host-orders.js";

const host: HostAuthSession = {
  role: "authenticated", email: "host@example.test", emailVerified: true, provider: "google",
};
const config = { authorizedHostEmail: "host@example.test" };
const range = { from: "2026-01-01", through: "2026-03-31" };
const empty = {
  fulfilledOrders: 0, servedDrinks: 0, timedDrinks: 0,
  averagePreparationSeconds: null, breakdown: [], history: [],
};

function fixture(report: typeof empty | null = empty) {
  const query = vi.fn().mockResolvedValue({ rows: [{ report }], rowCount: 1 });
  const context = vi.fn<(value: SqlSessionContext) => void>();
  const db: SqlDatabase = {
    withTransaction(settings, execute) {
      context(settings);
      return execute({ query } satisfies SqlQueryExecutor);
    },
    async close() {},
  };
  return { db, context, query };
}

it("does not open a reporting transaction for an unauthorized host", async () => {
  const { db, context } = fixture();
  for (const session of [
    null, { ...host, role: "anon" as const }, { ...host, emailVerified: false },
    { ...host, email: "other@example.test" }, { ...host, provider: "email" },
  ]) {
    expect(await readHostReporting(db, config, session, range)).toMatchObject({
      ok: false, code: "HOST_UNAUTHORIZED",
    });
  }
  expect(context).not.toHaveBeenCalled();
});

it("rejects invalid calendar dates, reversed dates and oversized ranges before SQL", async () => {
  const { db, context } = fixture();
  for (const [from, through] of [
    ["2026-02-29", "2026-03-01"], ["2026-01-01", "2026-04-01"],
    ["2026-01-02", "2026-01-01"], ["0000-01-01", "0000-01-01"],
  ]) {
    expect(await readHostReporting(db, config, host, { from, through })).toEqual({
      ok: false, code: "INVALID_REPORT_RANGE",
    });
  }
  expect(context).not.toHaveBeenCalled();
});

it("reads an inclusive 90-day range under the admin role and preserves the anonymous result", async () => {
  const { db, context, query } = fixture();
  expect(await readHostReporting(db, config, host, range)).toEqual({ ok: true, report: empty });
  expect(context).toHaveBeenCalledWith(expect.objectContaining({ role: "coffee_admin_app" }));
  expect(query).toHaveBeenCalledExactlyOnceWith(
    "SELECT public.read_host_reporting($1::date, $2::date) AS report", [range.from, range.through],
  );
  const denied = fixture(null);
  expect(await readHostReporting(denied.db, config, host, range)).toMatchObject({
    ok: false, code: "HOST_UNAUTHORIZED",
  });
});
