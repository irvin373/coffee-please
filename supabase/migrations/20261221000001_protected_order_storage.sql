-- Epic E3: Protected order storage
-- PostgreSQL schema, constraints, non-bypass roles, explicit grants,
-- forced row-level security policies, and atomic checkout/access functions.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'coffee_owner') THEN
    CREATE ROLE coffee_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'coffee_guest_app') THEN
    CREATE ROLE coffee_guest_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'coffee_admin_app') THEN
    CREATE ROLE coffee_admin_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app;
GRANT USAGE ON SCHEMA public TO coffee_owner, anon, authenticated, coffee_guest_app, coffee_admin_app;

-- Only the database migration principal inherits application ownership. Supabase's
-- CLI runs as postgres, even when the connection uses a temporary login role.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user)
     AND NOT (pg_catalog.pg_has_role(current_user, 'coffee_owner', 'SET')
              AND pg_catalog.pg_has_role(current_user, 'coffee_owner', 'USAGE')) THEN
    GRANT coffee_owner TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
  END IF;
END
$$;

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

-- Protected internal configuration tables (zero grants to runtime roles)
CREATE TABLE public.clock_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton = true),
  test_clock_override timestamptz NULL
);

INSERT INTO public.clock_config (singleton, test_clock_override)
VALUES (true, NULL);

CREATE TABLE public.host_authorization_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton = true),
  authorized_email text NOT NULL CHECK (btrim(authorized_email) <> '')
);

-- Public menu & service availability tables
CREATE TABLE public.service (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton = true),
  accepting_orders boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1)
);

INSERT INTO public.service (singleton, accepting_orders, revision)
VALUES (true, false, 1);

CREATE TABLE public.drinks (
  recipe_key text PRIMARY KEY CHECK (
    recipe_key IN (
      'latte',
      'espresso',
      'americano',
      'capuchino',
      'flat_white',
      'cold_brew',
      'dalgona',
      'frappe_pequeno',
      'milk_brew',
      'cold_brew_agua_con_gas',
      'cold_brew_soda_pomelo',
      'cold_brew_jugo_naranja'
    )
  ),
  available boolean NOT NULL DEFAULT true
);

INSERT INTO public.drinks (recipe_key, available)
VALUES
  ('latte', true),
  ('espresso', true),
  ('americano', true),
  ('capuchino', true),
  ('flat_white', true),
  ('cold_brew', true),
  ('dalgona', true),
  ('frappe_pequeno', true),
  ('milk_brew', true),
  ('cold_brew_agua_con_gas', true),
  ('cold_brew_soda_pomelo', true),
  ('cold_brew_jugo_naranja', true);

-- Protected order aggregate tables
CREATE TABLE public.orders (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  submission_digest text UNIQUE CHECK (
    submission_digest IS NULL OR submission_digest ~ '^[0-9a-f]{64}$'
  )
);

CREATE TABLE public.pickup_names (
  order_id uuid PRIMARY KEY REFERENCES public.orders(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (
    btrim(name) <> ''
    AND name = btrim(name)
    AND char_length(name) <= 80
    AND name !~ '[\x00-\x1F\x7F]'
  ),
  expires_at timestamptz NOT NULL
);

CREATE TABLE public.order_access (
  order_id uuid PRIMARY KEY REFERENCES public.orders(id) ON DELETE CASCADE,
  token_digest text NOT NULL UNIQUE CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz NULL
);

CREATE TABLE public.order_items (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 0),
  recipe_key text NOT NULL REFERENCES public.drinks(recipe_key) ON UPDATE RESTRICT ON DELETE RESTRICT,
  sweetness text NOT NULL CHECK (sweetness IN ('none', 'low', 'medium', 'high')),
  ice text NOT NULL CHECK (ice IN ('none', 'low', 'normal', 'extra')),
  extra_shot boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('received', 'preparing', 'ready', 'cancelled')),
  started_at timestamptz NULL,
  ready_at timestamptz NULL,
  cancelled_at timestamptz NULL,
  UNIQUE (order_id, position),
  CONSTRAINT order_items_recipe_options_check CHECK (
    (
      recipe_key IN ('latte', 'espresso', 'americano', 'capuchino', 'flat_white')
      AND ice = 'none'
    )
    OR (
      recipe_key IN (
        'cold_brew',
        'dalgona',
        'frappe_pequeno',
        'milk_brew',
        'cold_brew_agua_con_gas',
        'cold_brew_soda_pomelo',
        'cold_brew_jugo_naranja'
      )
      AND extra_shot = false
    )
  ),
  CONSTRAINT order_items_status_timestamps_check CHECK (
    (
      status = 'received'
      AND started_at IS NULL
      AND ready_at IS NULL
      AND cancelled_at IS NULL
    )
    OR (
      status = 'preparing'
      AND started_at IS NOT NULL
      AND ready_at IS NULL
      AND cancelled_at IS NULL
    )
    OR (
      status = 'ready'
      AND started_at IS NOT NULL
      AND ready_at IS NOT NULL
      AND ready_at >= started_at
      AND cancelled_at IS NULL
    )
    OR (
      status = 'cancelled'
      AND cancelled_at IS NOT NULL
      AND ready_at IS NULL
      AND (started_at IS NULL OR cancelled_at >= started_at)
    )
  )
);

-- Anonymous aggregate reporting tables (populated in E7)
CREATE TABLE public.daily_orders (
  day date PRIMARY KEY,
  fulfilled_order_count integer NOT NULL DEFAULT 0 CHECK (fulfilled_order_count >= 0)
);

CREATE TABLE public.daily_metrics (
  day date NOT NULL,
  recipe_key text NOT NULL REFERENCES public.drinks(recipe_key) ON UPDATE RESTRICT ON DELETE RESTRICT,
  sweetness text NOT NULL CHECK (sweetness IN ('none', 'low', 'medium', 'high')),
  ice text NOT NULL CHECK (ice IN ('none', 'low', 'normal', 'extra')),
  extra_shot boolean NOT NULL,
  served_count integer NOT NULL DEFAULT 0 CHECK (served_count >= 0),
  duration_sum interval NOT NULL DEFAULT interval '0 seconds' CHECK (duration_sum >= interval '0 seconds'),
  timed_count integer NOT NULL DEFAULT 0 CHECK (timed_count >= 0 AND timed_count <= served_count),
  PRIMARY KEY (day, recipe_key, sweetness, ice, extra_shot)
);

-- Required indexes per docs/data-model.md
CREATE INDEX idx_orders_created_at
  ON public.orders (created_at);

CREATE INDEX idx_pickup_names_expires_at
  ON public.pickup_names (expires_at);

CREATE INDEX idx_order_access_expires_at
  ON public.order_access (expires_at);

CREATE INDEX idx_order_items_active_status_order
  ON public.order_items (status, order_id)
  WHERE status IN ('received', 'preparing');

CREATE INDEX idx_order_items_order_position
  ON public.order_items (order_id, position);

-- Assign non-superuser table ownership
ALTER TABLE public.clock_config OWNER TO coffee_owner;
ALTER TABLE public.host_authorization_config OWNER TO coffee_owner;
ALTER TABLE public.service OWNER TO coffee_owner;
ALTER TABLE public.drinks OWNER TO coffee_owner;
ALTER TABLE public.orders OWNER TO coffee_owner;
ALTER TABLE public.pickup_names OWNER TO coffee_owner;
ALTER TABLE public.order_access OWNER TO coffee_owner;
ALTER TABLE public.order_items OWNER TO coffee_owner;
ALTER TABLE public.daily_orders OWNER TO coffee_owner;
ALTER TABLE public.daily_metrics OWNER TO coffee_owner;

-- Controlled UTC clock helper (reads protected clock_config, never session GUCs)
CREATE OR REPLACE FUNCTION public.effective_now()
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(
    (SELECT c.test_clock_override FROM public.clock_config c WHERE c.singleton = true),
    pg_catalog.now()
  );
$$;

ALTER FUNCTION public.effective_now() OWNER TO coffee_owner;

-- Host identity verifier: checks Google-authenticated JWT email against protected owner config
CREATE OR REPLACE FUNCTION public.is_authorized_host()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_raw_claims text;
  v_claims jsonb;
  v_configured_email text;
  v_session_expected_email text;
  v_claim_email text;
  v_claim_role text;
  v_email_verified boolean;
  v_provider_is_google boolean;
BEGIN
  SELECT h.authorized_email
  INTO v_configured_email
  FROM public.host_authorization_config h
  WHERE h.singleton = true;

  IF v_configured_email IS NULL OR pg_catalog.btrim(v_configured_email) = '' THEN
    RETURN false;
  END IF;

  v_session_expected_email := pg_catalog.current_setting('app.authorized_host_email', true);
  IF v_session_expected_email IS NOT NULL AND pg_catalog.btrim(v_session_expected_email) <> '' THEN
    IF pg_catalog.lower(pg_catalog.btrim(v_session_expected_email))
       <> pg_catalog.lower(pg_catalog.btrim(v_configured_email)) THEN
      RETURN false;
    END IF;
  END IF;

  v_raw_claims := pg_catalog.current_setting('request.jwt.claims', true);
  IF v_raw_claims IS NULL OR pg_catalog.btrim(v_raw_claims) = '' THEN
    RETURN false;
  END IF;

  BEGIN
    v_claims := v_raw_claims::jsonb;
  EXCEPTION
    WHEN OTHERS THEN
      RETURN false;
  END;

  v_claim_role := COALESCE(v_claims ->> 'role', '');
  IF v_claim_role <> 'authenticated' THEN
    RETURN false;
  END IF;

  v_claim_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_claims ->> 'email', '')));
  IF v_claim_email = '' THEN
    RETURN false;
  END IF;

  v_email_verified := CASE
    WHEN pg_catalog.jsonb_typeof(v_claims -> 'email_verified') = 'boolean'
      THEN (v_claims ->> 'email_verified')::boolean
    WHEN pg_catalog.jsonb_typeof(v_claims #> '{user_metadata,email_verified}') = 'boolean'
      THEN (v_claims #>> '{user_metadata,email_verified}')::boolean
    ELSE false
  END;

  IF NOT v_email_verified THEN
    RETURN false;
  END IF;

  v_provider_is_google := (
    COALESCE(v_claims #>> '{app_metadata,provider}', '') = 'google'
    OR (
      pg_catalog.jsonb_typeof(v_claims #> '{app_metadata,providers}') = 'array'
      AND (v_claims #> '{app_metadata,providers}') ? 'google'
    )
  );

  IF NOT v_provider_is_google THEN
    RETURN false;
  END IF;

  RETURN v_claim_email = pg_catalog.lower(pg_catalog.btrim(v_configured_email));
END;
$$;

ALTER FUNCTION public.is_authorized_host() OWNER TO coffee_owner;

-- Guest capability token verifier: matches both order_id and unrevoked, unexpired token_digest
CREATE OR REPLACE FUNCTION public.has_valid_guest_token(p_order_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_session_order_raw text;
  v_session_order_id uuid;
  v_session_digest text;
  v_stored_digest text;
  v_expires_at timestamptz;
  v_revoked_at timestamptz;
  v_diff integer := 0;
  v_idx integer;
BEGIN
  IF p_order_id IS NULL THEN
    RETURN false;
  END IF;

  v_session_order_raw := pg_catalog.current_setting('app.guest_order_id', true);
  v_session_digest := pg_catalog.current_setting('app.guest_token_digest', true);

  IF v_session_order_raw IS NULL OR v_session_digest IS NULL THEN
    RETURN false;
  END IF;

  IF v_session_digest !~ '^[0-9a-f]{64}$' THEN
    RETURN false;
  END IF;

  BEGIN
    v_session_order_id := v_session_order_raw::uuid;
  EXCEPTION
    WHEN OTHERS THEN
      RETURN false;
  END;

  IF v_session_order_id <> p_order_id THEN
    RETURN false;
  END IF;

  SELECT oa.token_digest, oa.expires_at, oa.revoked_at
  INTO v_stored_digest, v_expires_at, v_revoked_at
  FROM public.order_access oa
  WHERE oa.order_id = p_order_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_revoked_at IS NOT NULL OR public.effective_now() >= v_expires_at THEN
    RETURN false;
  END IF;

  IF pg_catalog.char_length(v_stored_digest) <> 64 THEN
    RETURN false;
  END IF;

  -- Fixed-length 64-char hex accumulator comparison
  FOR v_idx IN 1..64 LOOP
    v_diff := v_diff | (
      pg_catalog.ascii(pg_catalog.substr(v_stored_digest, v_idx, 1))
      # pg_catalog.ascii(pg_catalog.substr(v_session_digest, v_idx, 1))
    );
  END LOOP;

  RETURN v_diff = 0;
END;
$$;

ALTER FUNCTION public.has_valid_guest_token(uuid) OWNER TO coffee_owner;

-- Exact 24-hour expiry invariant triggers (never extended by edits or retries)
CREATE OR REPLACE FUNCTION public.enforce_pickup_names_expiry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_created_at timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.order_id <> OLD.order_id OR NEW.expires_at <> OLD.expires_at THEN
      RAISE EXCEPTION 'Retention deadline expires_at cannot be modified or extended';
    END IF;
    IF NEW.name <> OLD.name THEN
      RAISE EXCEPTION 'Pickup name cannot be modified after checkout';
    END IF;
    RETURN NEW;
  END IF;

  SELECT o.created_at INTO v_created_at
  FROM public.orders o
  WHERE o.id = NEW.order_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent order % does not exist', NEW.order_id;
  END IF;

  IF NEW.expires_at <> (v_created_at + interval '24 hours') THEN
    RAISE EXCEPTION 'expires_at must equal orders.created_at + 24 hours';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_pickup_names_expiry() OWNER TO coffee_owner;

CREATE OR REPLACE FUNCTION public.enforce_order_access_expiry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_created_at timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.order_id <> OLD.order_id OR NEW.expires_at <> OLD.expires_at THEN
      RAISE EXCEPTION 'Retention deadline expires_at cannot be modified or extended';
    END IF;
    IF NEW.token_digest <> OLD.token_digest OR NEW.payload_digest <> OLD.payload_digest THEN
      RAISE EXCEPTION 'Order access verifier digests are immutable';
    END IF;
    IF OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS NULL OR NEW.revoked_at <> OLD.revoked_at) THEN
      RAISE EXCEPTION 'Revoked order access cannot be unrevoked';
    END IF;
    RETURN NEW;
  END IF;

  SELECT o.created_at INTO v_created_at
  FROM public.orders o
  WHERE o.id = NEW.order_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent order % does not exist', NEW.order_id;
  END IF;

  IF NEW.expires_at <> (v_created_at + interval '24 hours') THEN
    RAISE EXCEPTION 'expires_at must equal orders.created_at + 24 hours';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_order_access_expiry() OWNER TO coffee_owner;

CREATE TRIGGER trg_pickup_names_exact_expiry
  BEFORE INSERT OR UPDATE ON public.pickup_names
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_pickup_names_expiry();

CREATE TRIGGER trg_order_access_exact_expiry
  BEFORE INSERT OR UPDATE ON public.order_access
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_order_access_expiry();

-- Deferred aggregate completeness check: every committed order must have >= 1 item and access/name records
CREATE OR REPLACE FUNCTION public.enforce_complete_order_aggregate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.order_items oi WHERE oi.order_id = NEW.id) THEN
    RAISE EXCEPTION 'Committed order % must contain at least one order_item', NEW.id;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.order_access oa WHERE oa.order_id = NEW.id) THEN
    RAISE EXCEPTION 'Committed order % must have an order_access record', NEW.id;
  END IF;
  RETURN NULL;
END;
$$;

ALTER FUNCTION public.enforce_complete_order_aggregate() OWNER TO coffee_owner;

CREATE CONSTRAINT TRIGGER trg_orders_complete_aggregate
  AFTER INSERT ON public.orders
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_complete_order_aggregate();

-- State machine transition enforcement on order_items (SECURITY INVOKER preserves active role)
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
     OR NEW.extra_shot <> OLD.extra_shot THEN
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

ALTER FUNCTION public.enforce_order_item_transition() OWNER TO coffee_owner;

CREATE TRIGGER trg_order_items_enforce_transition
  BEFORE UPDATE ON public.order_items
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_order_item_transition();

-- Automatically increment parent orders.revision once per committed item status transition
CREATE OR REPLACE FUNCTION public.increment_order_revision_on_item_transition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  UPDATE public.orders
  SET revision = revision + 1
  WHERE id = NEW.order_id;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.increment_order_revision_on_item_transition() OWNER TO coffee_owner;

CREATE TRIGGER trg_order_items_increment_order_revision
  AFTER UPDATE OF status ON public.order_items
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.increment_order_revision_on_item_transition();

-- Atomic guest checkout & idempotent retry RPC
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

ALTER FUNCTION public.guest_submit_order(uuid, text, text, text, text, jsonb) OWNER TO coffee_owner;

-- Enable and FORCE Row-Level Security on every table (no table-owner bypass)
ALTER TABLE public.clock_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.clock_config FORCE ROW LEVEL SECURITY;

ALTER TABLE public.host_authorization_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.host_authorization_config FORCE ROW LEVEL SECURITY;

ALTER TABLE public.service ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service FORCE ROW LEVEL SECURITY;

ALTER TABLE public.drinks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drinks FORCE ROW LEVEL SECURITY;

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;

ALTER TABLE public.pickup_names ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pickup_names FORCE ROW LEVEL SECURITY;

ALTER TABLE public.order_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_access FORCE ROW LEVEL SECURITY;

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;

ALTER TABLE public.daily_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_orders FORCE ROW LEVEL SECURITY;

ALTER TABLE public.daily_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_metrics FORCE ROW LEVEL SECURITY;

-- Row-Level Security Policies
CREATE POLICY clock_config_owner_all
  ON public.clock_config
  FOR ALL
  TO coffee_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY host_auth_config_owner_all
  ON public.host_authorization_config
  FOR ALL
  TO coffee_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY service_public_select
  ON public.service
  FOR SELECT
  TO anon, authenticated, coffee_guest_app, coffee_admin_app, coffee_owner
  USING (true);

CREATE POLICY service_host_update
  ON public.service
  FOR UPDATE
  TO authenticated, coffee_admin_app
  USING (public.is_authorized_host())
  WITH CHECK (public.is_authorized_host());

CREATE POLICY service_owner_all
  ON public.service
  FOR ALL
  TO coffee_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY drinks_public_select
  ON public.drinks
  FOR SELECT
  TO anon, authenticated, coffee_guest_app, coffee_admin_app, coffee_owner
  USING (true);

CREATE POLICY drinks_host_update
  ON public.drinks
  FOR UPDATE
  TO authenticated, coffee_admin_app
  USING (public.is_authorized_host())
  WITH CHECK (public.is_authorized_host());

CREATE POLICY drinks_owner_all
  ON public.drinks
  FOR ALL
  TO coffee_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY orders_owner_all
  ON public.orders
  FOR ALL
  TO coffee_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY orders_guest_select
  ON public.orders
  FOR SELECT
  TO coffee_guest_app
  USING (public.has_valid_guest_token(id));

CREATE POLICY orders_host_select
  ON public.orders
  FOR SELECT
  TO authenticated, coffee_admin_app
  USING (public.is_authorized_host());

CREATE POLICY pickup_names_owner_all
  ON public.pickup_names
  FOR ALL
  TO coffee_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY pickup_names_guest_select
  ON public.pickup_names
  FOR SELECT
  TO coffee_guest_app
  USING (
    public.has_valid_guest_token(order_id)
    AND public.effective_now() < expires_at
  );

CREATE POLICY pickup_names_host_select
  ON public.pickup_names
  FOR SELECT
  TO authenticated, coffee_admin_app
  USING (
    public.is_authorized_host()
    AND public.effective_now() < expires_at
  );

CREATE POLICY order_access_owner_all
  ON public.order_access
  FOR ALL
  TO coffee_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY order_items_owner_all
  ON public.order_items
  FOR ALL
  TO coffee_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY order_items_guest_select
  ON public.order_items
  FOR SELECT
  TO coffee_guest_app
  USING (public.has_valid_guest_token(order_id));

CREATE POLICY order_items_guest_cancel
  ON public.order_items
  FOR UPDATE
  TO coffee_guest_app
  USING (public.has_valid_guest_token(order_id))
  WITH CHECK (
    public.has_valid_guest_token(order_id)
    AND status = 'cancelled'
    AND cancelled_at IS NOT NULL
    AND ready_at IS NULL
  );

CREATE POLICY order_items_host_select
  ON public.order_items
  FOR SELECT
  TO authenticated, coffee_admin_app
  USING (public.is_authorized_host());

CREATE POLICY order_items_host_transition
  ON public.order_items
  FOR UPDATE
  TO authenticated, coffee_admin_app
  USING (public.is_authorized_host())
  WITH CHECK (
    public.is_authorized_host()
    AND status IN ('preparing', 'ready', 'cancelled')
  );

CREATE POLICY daily_orders_owner_all
  ON public.daily_orders
  FOR ALL
  TO coffee_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY daily_orders_host_select
  ON public.daily_orders
  FOR SELECT
  TO authenticated, coffee_admin_app
  USING (public.is_authorized_host());

CREATE POLICY daily_metrics_owner_all
  ON public.daily_metrics
  FOR ALL
  TO coffee_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY daily_metrics_host_select
  ON public.daily_metrics
  FOR SELECT
  TO authenticated, coffee_admin_app
  USING (public.is_authorized_host());

-- Do not alter privileges on unrelated objects in a hosted public schema.
REVOKE ALL ON TABLE public.clock_config, public.host_authorization_config,
  public.service, public.drinks, public.orders, public.pickup_names,
  public.order_access, public.order_items, public.daily_orders, public.daily_metrics
  FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app;
REVOKE ALL ON FUNCTION public.effective_now(), public.is_authorized_host(),
  public.has_valid_guest_token(uuid), public.enforce_pickup_names_expiry(),
  public.enforce_order_access_expiry(), public.enforce_complete_order_aggregate(),
  public.enforce_order_item_transition(), public.increment_order_revision_on_item_transition(),
  public.guest_submit_order(uuid, text, text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app;

-- Public read projection: service and drinks only
GRANT SELECT (singleton, accepting_orders, revision)
  ON public.service
  TO anon, authenticated, coffee_guest_app, coffee_admin_app;

GRANT SELECT (recipe_key, available)
  ON public.drinks
  TO anon, authenticated, coffee_guest_app, coffee_admin_app;

-- Host service & drink availability updates (guarded by service_host_update / drinks_host_update RLS)
GRANT UPDATE (accepting_orders, revision)
  ON public.service
  TO authenticated, coffee_admin_app;

GRANT UPDATE (available)
  ON public.drinks
  TO authenticated, coffee_admin_app;

-- Guest & host column-scoped reads on orders (submission_digest is never granted)
GRANT SELECT (id, created_at, revision)
  ON public.orders
  TO coffee_guest_app, coffee_admin_app, authenticated;

GRANT SELECT (order_id, name, expires_at)
  ON public.pickup_names
  TO coffee_guest_app, coffee_admin_app, authenticated;

GRANT SELECT (
  id,
  order_id,
  position,
  recipe_key,
  sweetness,
  ice,
  extra_shot,
  status,
  started_at,
  ready_at,
  cancelled_at
)
  ON public.order_items
  TO coffee_guest_app, coffee_admin_app, authenticated;

-- Guest may only update status and cancelled_at on order_items
GRANT UPDATE (status, cancelled_at)
  ON public.order_items
  TO coffee_guest_app;

-- Host may only update lifecycle status and timestamps on order_items
GRANT UPDATE (status, started_at, ready_at, cancelled_at)
  ON public.order_items
  TO coffee_admin_app, authenticated;

-- Reporting read grants (host only, guarded by RLS)
GRANT SELECT ON public.daily_orders, public.daily_metrics
  TO coffee_admin_app, authenticated;

-- Narrow function execute grants
GRANT EXECUTE ON FUNCTION public.effective_now()
  TO anon, authenticated, coffee_guest_app, coffee_admin_app, coffee_owner;

GRANT EXECUTE ON FUNCTION public.has_valid_guest_token(uuid)
  TO coffee_guest_app, coffee_owner;

GRANT EXECUTE ON FUNCTION public.is_authorized_host()
  TO authenticated, coffee_admin_app, coffee_owner;

GRANT EXECUTE ON FUNCTION public.guest_submit_order(uuid, text, text, text, text, jsonb)
  TO coffee_guest_app, coffee_owner;

-- Remove only the schema privilege this migration granted.
DO $$
BEGIN
  IF pg_catalog.current_setting('coffee_migration.granted_owner_create', true) = 'true' THEN
    REVOKE CREATE ON SCHEMA public FROM coffee_owner;
  END IF;
  RESET coffee_migration.granted_owner_create;
END
$$;
