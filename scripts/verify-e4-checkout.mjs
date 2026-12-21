// Run pnpm build first. Use only a fresh local container and the cached image.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const run = (args, input) =>
  execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
    input,
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
const label = randomUUID();
const password = "e4_disposable_only";
const container = run([
  "run", "--pull=never", "--rm", "-d", "--label", `coffee-please.e4=${label}`,
  "-p", "127.0.0.1::5432", "-e", `POSTGRES_PASSWORD=${password}`, "postgres:17-alpine",
]);

try {
  for (let attempt = 0; ; attempt++) {
    try {
      run(["exec", container, "pg_isready", "-U", "postgres", "-h", "127.0.0.1"]);
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await delay(1_000);
    }
  }
  const migrations = new URL("../supabase/migrations/", import.meta.url);
  const sql = (text) =>
    run(["exec", "-i", container, "psql", "-U", "postgres", "-q", "-v", "ON_ERROR_STOP=1"], text);
  for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
    sql(readFileSync(new URL(file, migrations), "utf8"));
  }
  sql(`
    ALTER ROLE coffee_guest_app PASSWORD '${password}';
    UPDATE public.service SET accepting_orders = true;
  `);
  const port = run(["port", container, "5432/tcp"]).match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  assert.ok(port, "Expected disposable PostgreSQL on a loopback-only port");
  execFileSync("pnpm", ["exec", "playwright", "test", "e2e/e4-checkout.spec.ts"], {
    env: {
      ...process.env,
      GUEST_APP_ORIGIN: "http://localhost:3100",
      GUEST_DATABASE_URL: `postgresql://coffee_guest_app:${password}@127.0.0.1:${port}/postgres`,
      GUEST_ORDER_TOKEN_SECRET: "synthetic-e4-checkout-token-no-production-use",
      E4_DISPOSABLE_CONTAINER: container,
      E4_DISPOSABLE_LABEL: label,
    },
    stdio: "inherit",
  });
} finally {
  run(["stop", container]);
}
