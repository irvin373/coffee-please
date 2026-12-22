-- Run as the same authorized role that installed the job. Exports counts and
-- operational metadata only; never exports names, orders, or job log messages.
WITH boundary AS (
  SELECT now() AS current_time, now() - interval '2160 hours' AS detail_cutoff
), names AS (
  SELECT count(pn.order_id) AS overdue_names,
         coalesce(extract(epoch FROM b.current_time - min(pn.expires_at)), 0) AS oldest_name_seconds
  FROM boundary b
  LEFT JOIN public.pickup_names pn ON pn.expires_at <= b.current_time
  GROUP BY b.current_time
), orders AS (
  SELECT count(o.id) AS overdue_orders,
         coalesce(extract(epoch FROM b.detail_cutoff - min(o.created_at)), 0) AS oldest_order_seconds
  FROM boundary b
  LEFT JOIN public.orders o ON o.created_at <= b.detail_cutoff
  GROUP BY b.detail_cutoff
), job AS (
  SELECT j.active, latest.status, latest.end_time, success.last_success_at
  FROM cron.job j
  LEFT JOIN LATERAL (
    SELECT r.status, r.end_time FROM cron.job_run_details r
    WHERE r.jobid = j.jobid AND r.end_time IS NOT NULL
    ORDER BY r.runid DESC LIMIT 1
  ) latest ON true
  LEFT JOIN LATERAL (
    SELECT max(r.end_time) AS last_success_at FROM cron.job_run_details r
    WHERE r.jobid = j.jobid AND r.status = 'succeeded'
  ) success ON true
  WHERE j.jobname = 'coffee-order-retention' AND j.username = current_user
)
SELECT n.overdue_names, o.overdue_orders, n.oldest_name_seconds, o.oldest_order_seconds,
       job.active, job.status AS last_finished_status, job.end_time AS last_finished_at, job.last_success_at
FROM names n CROSS JOIN orders o LEFT JOIN job ON true;
