\set older '00000000-0000-4000-8000-000000000101'
\set newer '00000000-0000-4000-8000-000000000102'
\set cancelled '00000000-0000-4000-8000-000000000103'
\set claims '{"role":"authenticated","sub":"00000000-0000-4000-8000-000000000999","email":"host@example.test","email_verified":true,"app_metadata":{"provider":"google"}}'
INSERT INTO public.host_authorization_config VALUES (true, 'host@example.test');
BEGIN;
INSERT INTO public.orders (id, created_at, submission_digest) VALUES
  (:'older', '2026-01-01 04:00Z', repeat('a', 64)),
  (:'newer', '2026-03-31 04:00Z', repeat('b', 64)),
  (:'cancelled', '2026-01-01 04:00Z', repeat('c', 64));
INSERT INTO public.pickup_names (order_id, name, expires_at) VALUES
  (:'older', 'Old pickup label', '2026-01-02 04:00Z'),
  (:'newer', 'Synthetic pickup label', '2026-04-01 04:00Z'),
  (:'cancelled', 'Cancelled pickup label', '2026-01-02 04:00Z');
INSERT INTO public.order_access (order_id, token_digest, payload_digest, expires_at) VALUES
  (:'older', repeat('d', 64), repeat('e', 64), '2026-01-02 04:00Z'),
  (:'newer', repeat('f', 64), repeat('e', 64), '2026-04-01 04:00Z'),
  (:'cancelled', repeat('1', 64), repeat('e', 64), '2026-01-02 04:00Z');
INSERT INTO public.order_items (
  id, order_id, position, recipe_key, sweetness, ice, extra_shot, status,
  started_at, ready_at, cancelled_at
) VALUES
  (gen_random_uuid(), :'older', 0, 'latte', 'none', 'none', false, 'ready',
   '2026-01-02 03:58Z', '2026-01-02 03:59Z', NULL),
  (gen_random_uuid(), :'older', 1, 'latte', 'none', 'none', false, 'ready',
   '2026-01-02 04:00Z', '2026-01-02 04:03Z', NULL),
  (gen_random_uuid(), :'older', 2, 'latte', 'none', 'none', false, 'cancelled',
   NULL, NULL, '2026-01-02 04:04Z'),
  (gen_random_uuid(), :'newer', 0, 'latte', 'none', 'none', false, 'ready',
   '2026-03-31 04:01Z', '2026-03-31 04:01:30Z', NULL),
  (gen_random_uuid(), :'cancelled', 0, 'latte', 'none', 'none', false, 'cancelled',
   NULL, NULL, '2026-01-01 04:10Z');
COMMIT;

CREATE FUNCTION pg_temp.check_report(p_report jsonb, p_history_count integer)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  ASSERT jsonb_array_length(p_report->'history') IS NOT DISTINCT FROM p_history_count, 'history count';
  ASSERT (p_report->>'fulfilledOrders')::int IS NOT DISTINCT FROM 2, 'count completed orders once';
  ASSERT (p_report->>'servedDrinks')::int IS NOT DISTINCT FROM 3, 'exclude cancelled items';
  ASSERT (p_report->>'timedDrinks')::int IS NOT DISTINCT FROM 3, 'include each timed drink';
  ASSERT (p_report->>'averagePreparationSeconds')::numeric IS NOT DISTINCT FROM 90, 'weight by drink';
  ASSERT p_report::text !~ '(pickup label|00000000-0000-4000-8000|token|submission|createdAt)', 'history projection';
  ASSERT p_report->'breakdown' @> '[{"day":"2026-01-01","servedDrinks":1,"averagePreparationSeconds":60}]', 'local day before midnight';
  ASSERT p_report->'breakdown' @> '[{"day":"2026-01-02","servedDrinks":1,"averagePreparationSeconds":180}]', 'local day after midnight';
END;
$$;

UPDATE public.clock_config SET test_clock_override = '2026-04-01 03:59:59.999999Z';
SET ROLE coffee_admin_app;
SELECT set_config('request.jwt.claims', :'claims', false);
SELECT pg_temp.check_report(public.read_host_reporting('2026-01-01', '2026-03-31'), 3);
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM public.pickup_names) = 1, 'future name visible up to 24h';
  ASSERT NOT EXISTS (
    SELECT 1
    FROM unnest(ARRAY['anon', 'authenticated', 'coffee_guest_app', 'coffee_admin_app', 'coffee_realtime']) app(role)
    CROSS JOIN unnest(ARRAY[
      'public.cleanup_order_retention()', 'public.reporting_drink_totals(uuid[])', 'public.reporting_order_totals(uuid[])'
    ]) helper(signature)
    WHERE has_function_privilege(app.role, helper.signature, 'EXECUTE')
  ), 'application roles cannot purge or read private helpers';
END;
$$;
RESET ROLE;

UPDATE public.clock_config SET test_clock_override = '2026-04-01 04:00Z';
SET ROLE coffee_admin_app;
SELECT pg_temp.check_report(public.read_host_reporting('2026-01-01', '2026-03-31'), 1);
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM public.pickup_names) = 0, 'expired name hidden before job';
END;
$$;
SELECT set_config('request.jwt.claims', replace(:'claims', 'host@example.test', 'other@example.test'), false);
DO $$
BEGIN
  ASSERT public.read_host_reporting('2026-01-01', '2026-03-31') IS NULL, 'wrong host denied';
  ASSERT NOT has_function_privilege('coffee_guest_app', 'public.read_host_reporting(date,date)', 'EXECUTE'), 'guest denied';
  ASSERT NOT has_function_privilege('anon', 'public.read_host_reporting(date,date)', 'EXECUTE'), 'anon denied';
END;
$$;
RESET ROLE;

-- Force an error after the two aggregate upserts, then retry the same batch.
CREATE FUNCTION pg_temp.reject_order_delete()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '23000', MESSAGE = 'Synthetic retention failure';
END;
$$;
CREATE TRIGGER test_reject_order_delete BEFORE DELETE ON public.orders
FOR EACH STATEMENT EXECUTE FUNCTION pg_temp.reject_order_delete();
DO $$
BEGIN
  BEGIN
    PERFORM public.cleanup_order_retention();
    RAISE EXCEPTION 'Expected synthetic deletion failure';
  EXCEPTION WHEN integrity_constraint_violation THEN
    ASSERT SQLERRM = 'Synthetic retention failure';
  END;
  ASSERT (SELECT count(*) FROM public.pickup_names) = 3, 'failed batch preserves names';
  ASSERT (SELECT count(*) FROM public.orders) = 3, 'failed batch preserves orders';
  ASSERT NOT EXISTS (SELECT 1 FROM public.daily_metrics), 'failed batch rolls back drinks';
  ASSERT NOT EXISTS (SELECT 1 FROM public.daily_orders), 'failed batch rolls back order totals';
END;
$$;
DROP TRIGGER test_reject_order_delete ON public.orders;

DO $$
BEGIN
  ASSERT (SELECT count(*) FROM public.pickup_names) = 3, 'physical names remain until cleanup';
  ASSERT public.cleanup_order_retention() = '{"deletedNames":3,"deletedOrders":2}', 'first cleanup';
  ASSERT (SELECT count(*) FROM public.pickup_names) = 0, 'physical name removal';
  ASSERT (SELECT count(*) FROM public.orders) = 1, 'remove details at 90d';
  ASSERT (SELECT count(*) FROM public.order_items) = 1, 'remove cancelled and ready detail';
  ASSERT (SELECT count(*) FROM public.order_access) = 1, 'remove expired orders’ verifiers';
  ASSERT (SELECT sum(served_count) FROM public.daily_metrics) = 2, 'exact ready drinks archived';
  ASSERT (SELECT fulfilled_order_count FROM public.daily_orders WHERE day = '2026-01-02') = 1, 'one fulfilled order by local completion day';
  ASSERT public.cleanup_order_retention() = '{"deletedNames":0,"deletedOrders":0}', 'repeat cleanup';
  ASSERT (SELECT sum(served_count) FROM public.daily_metrics) = 2, 'no double counting';
END;
$$;
SET ROLE coffee_admin_app;
SELECT set_config('request.jwt.claims', :'claims', false);
SELECT pg_temp.check_report(public.read_host_reporting('2026-01-01', '2026-03-31'), 1);
RESET ROLE;
