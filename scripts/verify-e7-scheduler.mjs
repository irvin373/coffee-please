// Uses only the cached Supabase PostgreSQL image and synthetic local rows.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const docker = (args, input) =>
  execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
    input, encoding: "utf8", timeout: 30_000,
  }).trim();
const container = docker([
  "run", "--pull=never", "--rm", "-d",
  "-e", "POSTGRES_PASSWORD=e7_scheduler_disposable_only",
  "public.ecr.aws/supabase/postgres:17.11.0.004",
]);

try {
  for (let attempt = 0; ; attempt++) {
    try {
      docker(["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "supabase_admin"]);
      break;
    } catch (error) {
      if (attempt === 44) throw error;
      await delay(1_000);
    }
  }
  const sql = (input) => docker([
    "exec", "-i", container, "psql", "-U", "supabase_admin", "-d", "postgres",
    "-X", "-qAt", "-v", "ON_ERROR_STOP=1",
  ], input);
  const directory = new URL("../supabase/migrations/", import.meta.url);
  for (const file of readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) {
    sql(readFileSync(new URL(file, directory), "utf8"));
  }
  sql("CREATE EXTENSION IF NOT EXISTS pg_cron;");

  const install = readFileSync(new URL("../supabase/ops/install-order-retention.sql", import.meta.url), "utf8");
  const status = readFileSync(new URL("../supabase/ops/order-retention-status.sql", import.meta.url), "utf8");
  assert.deepEqual(sql(status).split("|"), ["0", "0", "0", "0", "", "", "", ""]);
  const [first, repeated] = sql(`
    BEGIN;
    ${install}
    ${install}
    SELECT cron.alter_job(jobid, active => false) FROM cron.job
    WHERE jobname = 'coffee-order-retention' AND username = current_user;
    COMMIT;
  `).split("\n");
  assert.match(first, /^\d+$/);
  assert.equal(repeated, first, "Reinstalling must update the same named job");
  assert.equal(sql("SELECT schedule FROM cron.job WHERE jobname = 'coffee-order-retention';"), "* * * * *");
  const inactive = sql(status).split("|");
  assert.equal(inactive[4], "f");
  assert.equal(inactive[7], "", "A job has no success before it first runs");

  sql(`
    BEGIN;
    INSERT INTO public.orders (id, created_at)
      VALUES ('00000000-0000-4000-8000-000000000107', now() - interval '25 hours');
    INSERT INTO public.order_items (id, order_id, position, recipe_key, sweetness, ice, extra_shot, status)
      VALUES (gen_random_uuid(), '00000000-0000-4000-8000-000000000107', 0, 'latte', 'none', 'none', false, 'received');
    INSERT INTO public.order_access (order_id, token_digest, payload_digest, expires_at)
      SELECT id, repeat('a', 64), repeat('b', 64), created_at + interval '24 hours' FROM public.orders;
    INSERT INTO public.pickup_names (order_id, name, expires_at)
      SELECT id, 'Synthetic', created_at + interval '24 hours' FROM public.orders;
    CREATE FUNCTION public.test_reject_name_delete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Synthetic cleanup failure'; END;
    $$;
    CREATE TRIGGER test_reject_name_delete BEFORE DELETE ON public.pickup_names
      FOR EACH STATEMENT EXECUTE FUNCTION public.test_reject_name_delete();
    -- Accelerate the exact same command only inside the disposable fixture.
    SELECT cron.alter_job(${first}, schedule => '1 seconds', active => true);
    COMMIT;
  `);

  async function waitForJobStatus(expected) {
    for (let retry = 0; retry < 40; retry++) {
      const seen = sql(`SELECT exists (SELECT 1 FROM cron.job_run_details
          WHERE jobid = ${first} AND status = '${expected}');`);
      if (seen === "t") return;
      await delay(500);
    }
    assert.fail(`The scheduled job never reported ${expected}`);
  }

  await waitForJobStatus("failed");
  assert.deepEqual(sql(status).split("|").slice(0, 2), ["1", "0"], "Overdue name visible in monitoring");
  sql("DROP TRIGGER test_reject_name_delete ON public.pickup_names;");
  await waitForJobStatus("succeeded");
  assert.deepEqual(sql(status).split("|").slice(0, 2), ["0", "0"], "Next scheduled run cleared backlog");
  assert.equal(sql("SELECT count(*) FROM public.orders;"), "1", "Name cleanup did not delete the recent order");
  assert.equal(sql("SELECT cron.unschedule('coffee-order-retention');"), "t");
  assert.deepEqual(sql(status).split("|").slice(4), ["", "", "", ""], "Unscheduling removes job metadata");
  console.log("E7 scheduler: stable job identity, monitored failure, and next-run retry passed.");
} finally {
  docker(["stop", container]);
}
