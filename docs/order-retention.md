# Order retention runbook

E7 enforces read deadlines independently of the cleanup job. The job deletes pickup labels at 24 hours and archives aggregate totals before deleting individual orders at 90 days. A failed transaction leaves the selected source rows and aggregate tables unchanged; the next run retries against what remains.

## Enable and monitor

1. In the separately authorized destination, apply the E7 migration and confirm that `pg_cron` is available, running, and recording job outcomes. Ensure the scheduler session is authorized to run the retention function and read the aggregate status query; never use an app or guest role for cleanup.
2. Apply [install-order-retention.sql](../supabase/ops/install-order-retention.sql) as that role. It registers one job per minute. Repeat only as that same role and database; another role would create a separate job. Confirm a successful run before relying on it.
3. Run [order-retention-status.sql](../supabase/ops/order-retention-status.sql) under the same role. Alert on a missing or inactive job, a failed latest run, no success in five minutes, or an overdue label or order more than five minutes past its deadline. Export only the returned counts and job metadata. Never log names or order rows.
4. On failure, keep access controls in place, fix the cause, and confirm the next run succeeded and backlog decreased. A run archives at most 1,000 orders. Do not delete source orders manually or truncate aggregate tables. To pause scheduling, run `SELECT cron.unschedule('coffee-order-retention');` as the same role; reinstate once fixed.

## Restore without serving expired data

1. Keep restored intake and app/API access closed. Confirm the restored copy and aggregate tables are from the same database snapshot. Install the E7 migration if that snapshot predates it, then run `SELECT public.cleanup_order_retention();` as the authorized maintenance role.
2. Repeat in separate transactions until both deletion counts are zero. Check the backlog is zero and compare a known report calculated from the same snapshot before and after cleanup. A failed or interrupted run does not justify opening access.
3. Re-enable the schedule, verify one success and open access only after the normal readiness checks. Rehearse this against a disposable restore, not a shared database.

Live deletion does not erase older backup snapshots. Verify backup retention, access, and eventual expiration separately before production; do not report a hosted backup or restore check as passed based on local fixtures.
