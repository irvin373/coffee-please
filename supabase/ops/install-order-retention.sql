-- Run explicitly as the authorized scheduler role, after the E7 migration.
-- Re-run as the same role: pg_cron updates that role's existing named job.
SELECT cron.schedule(
  'coffee-order-retention',
  '* * * * *',
  'SELECT public.cleanup_order_retention()'
);
