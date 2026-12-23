-- Add the cold Viennese recipe and an optional, immutable ice cream selection.
-- Existing orders and historical canonical payloads remain unchanged.
ALTER TABLE public.drinks DROP CONSTRAINT drinks_recipe_key_check;
ALTER TABLE public.drinks ADD CONSTRAINT drinks_recipe_key_check CHECK (
  recipe_key IN ('latte', 'espresso', 'americano', 'capuchino', 'flat_white',
    'cold_brew', 'dalgona', 'frappe_pequeno', 'milk_brew',
    'cold_brew_agua_con_gas', 'cold_brew_soda_pomelo',
    'cold_brew_jugo_naranja', 'viennese_coffee')
);
INSERT INTO public.drinks (recipe_key, available) VALUES ('viennese_coffee', true);
ALTER TABLE public.order_items DROP CONSTRAINT order_items_recipe_options_check;
ALTER TABLE public.order_items ADD CONSTRAINT order_items_recipe_options_check CHECK (
  (recipe_key IN ('latte', 'espresso', 'americano', 'capuchino', 'flat_white') AND ice = 'none')
  OR
  (recipe_key IN ('cold_brew', 'dalgona', 'frappe_pequeno', 'milk_brew',
    'cold_brew_agua_con_gas', 'cold_brew_soda_pomelo', 'cold_brew_jugo_naranja',
    'viennese_coffee') AND extra_shot = false)
);
ALTER TABLE public.order_items ADD COLUMN ice_cream text;
ALTER TABLE public.order_items ADD CONSTRAINT order_items_ice_cream_check CHECK (
  ice_cream IS NULL OR (recipe_key = 'viennese_coffee' AND ice_cream IN ('chocolate', 'vanilla'))
);
GRANT SELECT (ice_cream) ON public.order_items TO coffee_guest_app, coffee_admin_app, authenticated;

CREATE OR REPLACE FUNCTION public.enforce_order_item_transition()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id <> OLD.id
     OR NEW.order_id <> OLD.order_id
     OR NEW.position <> OLD.position
     OR NEW.recipe_key <> OLD.recipe_key
     OR NEW.sweetness <> OLD.sweetness
     OR NEW.ice <> OLD.ice
     OR NEW.extra_shot <> OLD.extra_shot
     OR NEW.ice_cream IS DISTINCT FROM OLD.ice_cream THEN
    RAISE EXCEPTION 'Order item recipe and customization fields are immutable';
  END IF;

  IF OLD.status IN ('ready', 'cancelled') THEN
    RAISE EXCEPTION 'Order item in terminal status % cannot transition to %', OLD.status, NEW.status;
  END IF;

  IF CURRENT_USER = 'coffee_guest_app' THEN
    IF NOT (OLD.status = 'received' AND NEW.status = 'cancelled') THEN
      RAISE EXCEPTION 'Guest may only transition order items from received to cancelled';
    END IF;
    IF NEW.started_at IS NOT NULL OR NEW.ready_at IS NOT NULL OR NEW.cancelled_at IS NULL THEN
      RAISE EXCEPTION 'Invalid timestamps for guest cancellation';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'received' AND NEW.status = 'preparing' THEN
    IF NEW.started_at IS NULL OR NEW.ready_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL THEN
      RAISE EXCEPTION 'Transition received -> preparing requires started_at only';
    END IF;
    RETURN NEW;
  ELSIF OLD.status = 'received' AND NEW.status = 'cancelled' THEN
    IF NEW.started_at IS NOT NULL OR NEW.ready_at IS NOT NULL OR NEW.cancelled_at IS NULL THEN
      RAISE EXCEPTION 'Transition received -> cancelled requires cancelled_at only';
    END IF;
    RETURN NEW;
  ELSIF OLD.status = 'preparing' AND NEW.status = 'ready' THEN
    IF NEW.started_at IS DISTINCT FROM OLD.started_at OR NEW.ready_at IS NULL OR NEW.cancelled_at IS NOT NULL THEN
      RAISE EXCEPTION 'Transition preparing -> ready preserves started_at and sets ready_at';
    END IF;
    RETURN NEW;
  ELSIF OLD.status = 'preparing' AND NEW.status = 'cancelled' THEN
    IF NEW.started_at IS DISTINCT FROM OLD.started_at OR NEW.cancelled_at IS NULL OR NEW.ready_at IS NOT NULL THEN
      RAISE EXCEPTION 'Transition preparing -> cancelled preserves started_at and sets cancelled_at';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Disallowed order item status transition: % -> %', OLD.status, NEW.status;
END;
$$;


CREATE OR REPLACE FUNCTION public.guest_submit_order(
  p_order_id uuid,
  p_submission_digest text,
  p_token_digest text,
  p_payload_digest text,
  p_pickup_name text,
  p_items jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_now timestamptz := public.effective_now();
  v_expires_at timestamptz;
  v_trimmed_name text;
  v_existing record;
  v_accepting_orders boolean;
  v_requested_keys text[];
  v_locked_count integer;
  v_unavailable_keys text[];
  v_item jsonb;
  v_position integer := 0;
  v_existing_name text;
  v_items_json jsonb;
BEGIN
  IF p_order_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_ORDER_ID');
  END IF;

  IF p_submission_digest IS NULL OR p_submission_digest !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_SUBMISSION_KEY');
  END IF;

  IF p_token_digest IS NULL OR p_token_digest !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_TOKEN_DIGEST');
  END IF;

  IF p_payload_digest IS NULL OR p_payload_digest !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_PAYLOAD_DIGEST');
  END IF;

  v_trimmed_name := pg_catalog.btrim(COALESCE(p_pickup_name, ''));
  IF v_trimmed_name = ''
     OR pg_catalog.char_length(v_trimmed_name) > 80
     OR v_trimmed_name ~ '[\x00-\x1F\x7F]' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_PICKUP_NAME');
  END IF;

  IF p_items IS NULL
     OR pg_catalog.jsonb_typeof(p_items) <> 'array'
     OR pg_catalog.jsonb_array_length(p_items) < 1 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'EMPTY_ORDER');
  END IF;

  IF pg_catalog.jsonb_array_length(p_items) > 24 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'TOO_MANY_ITEMS');
  END IF;

  -- Serialize concurrent duplicate retries for the same private submission digest
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_submission_digest, 0)
  );

  SELECT
    o.id,
    o.created_at,
    o.revision,
    oa.payload_digest,
    oa.expires_at,
    oa.revoked_at
  INTO v_existing
  FROM public.orders o
  JOIN public.order_access oa ON oa.order_id = o.id
  WHERE o.submission_digest = p_submission_digest;

  IF FOUND THEN
    IF v_existing.payload_digest <> p_payload_digest THEN
      RETURN jsonb_build_object('ok', false, 'code', 'SUBMISSION_PAYLOAD_CONFLICT');
    END IF;

    IF v_existing.revoked_at IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'ORDER_ACCESS_REVOKED');
    END IF;

    IF v_now >= v_existing.expires_at THEN
      RETURN jsonb_build_object('ok', false, 'code', 'ORDER_ACCESS_EXPIRED');
    END IF;

    SELECT pn.name
    INTO v_existing_name
    FROM public.pickup_names pn
    WHERE pn.order_id = v_existing.id
      AND v_now < pn.expires_at;

    SELECT pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', oi.id,
        'order_id', oi.order_id,
        'position', oi.position,
        'recipe_key', oi.recipe_key,
        'sweetness', oi.sweetness,
        'ice', oi.ice,
        'extra_shot', oi.extra_shot,
        'ice_cream', oi.ice_cream,
        'status', oi.status,
        'started_at', oi.started_at,
        'ready_at', oi.ready_at,
        'cancelled_at', oi.cancelled_at
      )
      ORDER BY oi.position ASC
    )
    INTO v_items_json
    FROM public.order_items oi
    WHERE oi.order_id = v_existing.id;

    RETURN jsonb_build_object(
      'ok', true,
      'created', false,
      'order_id', v_existing.id,
      'created_at', v_existing.created_at,
      'expires_at', v_existing.expires_at,
      'revision', v_existing.revision,
      'pickup_name', v_existing_name,
      'items', COALESCE(v_items_json, '[]'::jsonb)
    );
  END IF;

  -- Lock service row first to serialize against service open/close toggles
  SELECT s.accepting_orders
  INTO v_accepting_orders
  FROM public.service s
  WHERE s.singleton = true
  FOR UPDATE;

  IF NOT COALESCE(v_accepting_orders, false) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'SERVICE_CLOSED');
  END IF;

  -- Extract distinct requested recipe keys in stable ascending order and lock drinks rows
  SELECT pg_catalog.array_agg(distinct_keys.recipe_key ORDER BY distinct_keys.recipe_key ASC)
  INTO v_requested_keys
  FROM (
    SELECT DISTINCT (elem ->> 'recipe_key') AS recipe_key
    FROM pg_catalog.jsonb_array_elements(p_items) AS elem
  ) AS distinct_keys;

  IF v_requested_keys IS NULL OR pg_catalog.array_position(v_requested_keys, NULL) IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNKNOWN_RECIPE');
  END IF;

  SELECT pg_catalog.count(*)
  INTO v_locked_count
  FROM (
    SELECT d.recipe_key
    FROM public.drinks d
    WHERE d.recipe_key = ANY(v_requested_keys)
    ORDER BY d.recipe_key ASC
    FOR UPDATE
  ) AS locked_drinks;

  IF v_locked_count <> pg_catalog.cardinality(v_requested_keys) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNKNOWN_RECIPE');
  END IF;

  SELECT pg_catalog.array_agg(d.recipe_key ORDER BY d.recipe_key ASC)
  INTO v_unavailable_keys
  FROM public.drinks d
  WHERE d.recipe_key = ANY(v_requested_keys)
    AND NOT d.available;

  IF v_unavailable_keys IS NOT NULL AND pg_catalog.cardinality(v_unavailable_keys) > 0 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'DRINKS_UNAVAILABLE',
      'unavailable_recipe_keys', pg_catalog.to_jsonb(v_unavailable_keys)
    );
  END IF;

  v_expires_at := v_now + interval '24 hours';

  INSERT INTO public.orders (id, created_at, revision, submission_digest)
  VALUES (p_order_id, v_now, 1, p_submission_digest);

  INSERT INTO public.pickup_names (order_id, name, expires_at)
  VALUES (p_order_id, v_trimmed_name, v_expires_at);

  INSERT INTO public.order_access (order_id, token_digest, payload_digest, expires_at, revoked_at)
  VALUES (p_order_id, p_token_digest, p_payload_digest, v_expires_at, NULL);

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_items)
  LOOP
    INSERT INTO public.order_items (
      id,
      order_id,
      position,
      recipe_key,
      sweetness,
      ice,
      extra_shot,
      ice_cream,
      status,
      started_at,
      ready_at,
      cancelled_at
    )
    VALUES (
      (v_item ->> 'id')::uuid,
      p_order_id,
      v_position,
      v_item ->> 'recipe_key',
      v_item ->> 'sweetness',
      v_item ->> 'ice',
      (v_item ->> 'extra_shot')::boolean,
      v_item ->> 'ice_cream',
      'received',
      NULL,
      NULL,
      NULL
    );
    v_position := v_position + 1;
  END LOOP;

  SELECT pg_catalog.jsonb_agg(
    pg_catalog.jsonb_build_object(
      'id', oi.id,
      'order_id', oi.order_id,
      'position', oi.position,
      'recipe_key', oi.recipe_key,
      'sweetness', oi.sweetness,
      'ice', oi.ice,
      'extra_shot', oi.extra_shot,
        'ice_cream', oi.ice_cream,
      'status', oi.status,
      'started_at', oi.started_at,
      'ready_at', oi.ready_at,
      'cancelled_at', oi.cancelled_at
    )
    ORDER BY oi.position ASC
  )
  INTO v_items_json
  FROM public.order_items oi
  WHERE oi.order_id = p_order_id;

  RETURN jsonb_build_object(
    'ok', true,
    'created', true,
    'order_id', p_order_id,
    'created_at', v_now,
    'expires_at', v_expires_at,
    'revision', 1,
    'pickup_name', v_trimmed_name,
    'items', COALESCE(v_items_json, '[]'::jsonb)
  );
END;
$$;
