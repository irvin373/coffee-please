-- E7: archive only aggregate facts; keep live and archived facts disjoint.
-- PostgreSQL 17 requires the new owner to have CREATE on the containing schema.
-- Keep only pre-existing CREATE privileges after this migration.
DO $$
DECLARE
  needs_create boolean := NOT pg_catalog.has_schema_privilege('coffee_owner', 'public', 'CREATE')
    AND NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user);
BEGIN
  IF needs_create THEN
    GRANT CREATE ON SCHEMA public TO coffee_owner;
    IF NOT pg_catalog.has_schema_privilege('coffee_owner', 'public', 'CREATE') THEN
      RAISE EXCEPTION 'Migration role cannot grant CREATE on public to coffee_owner';
    END IF;
  END IF;
  PERFORM pg_catalog.set_config('coffee_migration.granted_owner_create', needs_create::text, false);
END
$$;

CREATE FUNCTION public.reporting_drink_totals(p_orders uuid[])
RETURNS TABLE (
  day date, recipe_key text, sweetness text, ice text, extra_shot boolean,
  served_count integer, duration_sum interval, timed_count integer
)
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT (i.ready_at AT TIME ZONE 'America/La_Paz')::date,
         i.recipe_key, i.sweetness, i.ice, i.extra_shot,
         count(*)::integer, sum(i.ready_at - i.started_at), count(i.started_at)::integer
  FROM public.order_items i
  WHERE i.status = 'ready' AND (p_orders IS NULL OR i.order_id = ANY(p_orders))
  GROUP BY 1, 2, 3, 4, 5;
$$;
ALTER FUNCTION public.reporting_drink_totals(uuid[]) OWNER TO coffee_owner;

CREATE FUNCTION public.reporting_order_totals(p_orders uuid[])
RETURNS TABLE (day date, fulfilled_order_count integer)
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT completed.day, count(*)::integer
  FROM (
    SELECT (max(coalesce(i.ready_at, i.cancelled_at)) AT TIME ZONE 'America/La_Paz')::date AS day
    FROM public.order_items i
    WHERE p_orders IS NULL OR i.order_id = ANY(p_orders)
    GROUP BY i.order_id
    HAVING bool_and(i.status IN ('ready', 'cancelled')) AND bool_or(i.status = 'ready')
  ) completed
  GROUP BY completed.day;
$$;
ALTER FUNCTION public.reporting_order_totals(uuid[]) OWNER TO coffee_owner;

CREATE FUNCTION public.cleanup_order_retention()
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := public.effective_now();
  v_expired_orders uuid[];
  v_names integer;
  v_orders integer;
BEGIN
  -- Serialize cleanup workers. Both rollups and deletion commit together.
  PERFORM pg_advisory_xact_lock(20261221, 7);
  DELETE FROM public.pickup_names pn
  WHERE pn.expires_at <= v_now;
  GET DIAGNOSTICS v_names = ROW_COUNT;

  SELECT ARRAY(
    SELECT o.id FROM public.orders o
    WHERE o.created_at <= v_now - interval '2160 hours'
    ORDER BY o.created_at, o.id
    LIMIT 1000
  ) INTO v_expired_orders;

  -- State transitions lock the item before incrementing the parent revision.
  -- Use the same order; capture facts only after concurrent transitions finish.
  PERFORM i.id FROM public.order_items i
  WHERE i.order_id = ANY(v_expired_orders)
  ORDER BY i.order_id, i.position
  FOR UPDATE;

  INSERT INTO public.daily_orders AS archived (day, fulfilled_order_count)
  SELECT * FROM public.reporting_order_totals(v_expired_orders)
  ON CONFLICT (day) DO UPDATE
  SET fulfilled_order_count = archived.fulfilled_order_count + excluded.fulfilled_order_count;

  INSERT INTO public.daily_metrics AS archived (
    day, recipe_key, sweetness, ice, extra_shot, served_count, duration_sum, timed_count
  )
  SELECT * FROM public.reporting_drink_totals(v_expired_orders)
  ON CONFLICT (day, recipe_key, sweetness, ice, extra_shot) DO UPDATE
  SET served_count = archived.served_count + excluded.served_count,
      duration_sum = archived.duration_sum + excluded.duration_sum,
      timed_count = archived.timed_count + excluded.timed_count;

  DELETE FROM public.orders o WHERE o.id = ANY(v_expired_orders);
  GET DIAGNOSTICS v_orders = ROW_COUNT;
  IF v_orders <> cardinality(v_expired_orders) THEN
    RAISE EXCEPTION 'Retention batch changed before deletion';
  END IF;

  RETURN jsonb_build_object('deletedNames', v_names, 'deletedOrders', v_orders);
END;
$$;
ALTER FUNCTION public.cleanup_order_retention() OWNER TO coffee_owner;

CREATE FUNCTION public.read_host_reporting(p_from date, p_through date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT public.is_authorized_host() OR p_from IS NULL OR p_through IS NULL
     OR NOT isfinite(p_from) OR NOT isfinite(p_through)
     OR p_from > p_through THEN
    RETURN NULL;
  END IF;
  IF p_through - p_from > 89 THEN
    RETURN NULL;
  END IF;

  -- One MVCC snapshot: cleanup cannot make a report omit or double-count a batch.
  RETURN (
    WITH drink_sources AS (
      SELECT * FROM public.daily_metrics archived
      WHERE archived.day BETWEEN p_from AND p_through
      UNION ALL
      SELECT * FROM public.reporting_drink_totals(NULL) live
      WHERE live.day BETWEEN p_from AND p_through
    ), daily_drinks AS (
      SELECT day, recipe_key, sweetness, ice, extra_shot,
             sum(served_count) AS served, sum(duration_sum) AS duration, sum(timed_count) AS timed
      FROM drink_sources
      GROUP BY day, recipe_key, sweetness, ice, extra_shot
    ), order_sources AS (
      SELECT * FROM public.daily_orders archived
      WHERE archived.day BETWEEN p_from AND p_through
      UNION ALL
      SELECT * FROM public.reporting_order_totals(NULL) live
      WHERE live.day BETWEEN p_from AND p_through
    ), detail AS (
      -- Use the opaque order id only to group its items, never in the JSON projection.
      SELECT o.id, (o.created_at AT TIME ZONE 'America/La_Paz')::date AS day,
             jsonb_agg(jsonb_build_object(
               'recipeKey', i.recipe_key, 'sweetness', i.sweetness,
               'ice', i.ice, 'extraShot', i.extra_shot, 'status', i.status
             ) ORDER BY i.position) AS items
      FROM public.orders o
      JOIN public.order_items i ON i.order_id = o.id
      WHERE o.created_at > public.effective_now() - interval '2160 hours'
        AND o.created_at >= (p_from::timestamp AT TIME ZONE 'America/La_Paz')
        AND o.created_at < ((p_through + 1)::timestamp AT TIME ZONE 'America/La_Paz')
      GROUP BY o.id
    )
    SELECT jsonb_build_object(
      'fulfilledOrders', coalesce((SELECT sum(fulfilled_order_count) FROM order_sources), 0),
      'servedDrinks', coalesce(sum(served), 0),
      'timedDrinks', coalesce(sum(timed), 0),
      'averagePreparationSeconds', extract(epoch FROM sum(duration)) / nullif(sum(timed), 0),
      'breakdown', coalesce(jsonb_agg(jsonb_build_object(
        'day', day, 'recipeKey', recipe_key, 'sweetness', sweetness, 'ice', ice,
        'extraShot', extra_shot, 'servedDrinks', served, 'timedDrinks', timed,
        'averagePreparationSeconds', extract(epoch FROM duration) / nullif(timed, 0)
      ) ORDER BY day, recipe_key, sweetness, ice, extra_shot), '[]'::jsonb),
      'history', (SELECT coalesce(jsonb_agg(jsonb_build_object('day', day, 'items', items)
                                         ORDER BY day DESC, id), '[]'::jsonb) FROM detail)
    )
    FROM daily_drinks
  );
END;
$$;
ALTER FUNCTION public.read_host_reporting(date, date) OWNER TO coffee_owner;

REVOKE ALL ON FUNCTION public.reporting_drink_totals(uuid[]),
  public.reporting_order_totals(uuid[]), public.cleanup_order_retention(),
  public.read_host_reporting(date, date)
  FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app;
GRANT EXECUTE ON FUNCTION public.read_host_reporting(date, date) TO coffee_admin_app;

-- Remove only the schema privilege this migration granted.
DO $$
BEGIN
  IF pg_catalog.current_setting('coffee_migration.granted_owner_create', true) = 'true' THEN
    REVOKE CREATE ON SCHEMA public FROM coffee_owner;
  END IF;
  RESET coffee_migration.granted_owner_create;
END
$$;
