-- Epic E6: Live pickup private Broadcast authorization, signals, and role hardening
-- Compatible with both disposable PostgreSQL/PGlite and Supabase Realtime tenant schema.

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

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'coffee_realtime') THEN
    CREATE ROLE coffee_realtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

-- Bootstrap minimal Supabase Realtime schema primitives only when absent (PGlite / plain Postgres).
-- On real Supabase Postgres / supabase/realtime, native partitioned tables and functions are preserved.
CREATE SCHEMA IF NOT EXISTS realtime;

DO $$
BEGIN
  IF pg_catalog.to_regclass('realtime.messages') IS NULL THEN
    CREATE TABLE realtime.messages (
      topic text NOT NULL,
      extension text NOT NULL,
      payload jsonb NULL,
      event text NULL,
      private boolean NOT NULL DEFAULT false,
      updated_at timestamp without time zone NOT NULL DEFAULT pg_catalog.timezone('utc'::text, pg_catalog.clock_timestamp()),
      inserted_at timestamp without time zone NOT NULL DEFAULT pg_catalog.timezone('utc'::text, pg_catalog.clock_timestamp()),
      id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
      PRIMARY KEY (id, inserted_at)
    );
  END IF;
END
$$;

DO $$
BEGIN
  IF pg_catalog.to_regprocedure('realtime.topic()') IS NULL THEN
    CREATE FUNCTION realtime.topic()
    RETURNS text
    LANGUAGE sql
    STABLE
    AS $fn$
      SELECT NULLIF(pg_catalog.current_setting('realtime.topic', true), '')::text;
    $fn$;
  END IF;
END
$$;

DO $$
BEGIN
  IF pg_catalog.to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NULL THEN
    CREATE FUNCTION realtime.send(
      payload jsonb,
      event text,
      topic text,
      private boolean DEFAULT true
    )
    RETURNS void
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_id uuid;
      v_final_payload jsonb;
    BEGIN
      v_id := pg_catalog.gen_random_uuid();
      IF payload ? 'id' THEN
        v_final_payload := payload;
      ELSE
        v_final_payload := pg_catalog.jsonb_set(COALESCE(payload, '{}'::jsonb), '{id}', pg_catalog.to_jsonb(v_id));
      END IF;
      PERFORM pg_catalog.set_config('realtime.topic', topic, true);
      INSERT INTO realtime.messages (id, payload, event, topic, private, extension)
      VALUES (v_id, v_final_payload, event, topic, private, 'broadcast');
    END;
    $fn$;
  END IF;
END
$$;

-- Hosted Supabase delegates policy DDL, not table ownership. Managed tables
-- already have RLS enabled, and managed function ACLs may not be changeable.
DO $$
BEGIN
  IF (SELECT pg_catalog.pg_has_role(current_user, relowner, 'USAGE')
      FROM pg_catalog.pg_class WHERE oid = 'realtime.messages'::regclass) THEN
    -- Do not FORCE RLS: the Realtime owner inserts authorization probe rows.
    ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE realtime.messages
      FROM PUBLIC, anon, authenticated, coffee_realtime, coffee_guest_app, coffee_admin_app;
    REVOKE SELECT ON TABLE realtime.messages
      FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app;
    GRANT EXECUTE ON FUNCTION realtime.topic() TO coffee_realtime, coffee_owner;
    REVOKE EXECUTE ON FUNCTION realtime.send(jsonb, text, text, boolean)
      FROM PUBLIC, anon, authenticated, coffee_realtime, coffee_guest_app, coffee_admin_app;
    GRANT EXECUTE ON FUNCTION realtime.send(jsonb, text, text, boolean) TO coffee_owner;
  END IF;

  IF NOT (SELECT relrowsecurity AND NOT relforcerowsecurity
          FROM pg_catalog.pg_class WHERE oid = 'realtime.messages'::regclass)
     OR (SELECT prosecdef FROM pg_catalog.pg_proc
         WHERE oid = 'realtime.send(jsonb,text,text,boolean)'::regprocedure) THEN
    RAISE EXCEPTION 'Realtime requires active non-forced RLS and a SECURITY INVOKER send function';
  END IF;
END
$$;

-- Grant narrow schema and table privileges for scoped receive and trigger sends.
GRANT USAGE ON SCHEMA public TO coffee_realtime;
GRANT USAGE ON SCHEMA realtime TO coffee_realtime, coffee_owner;
GRANT SELECT ON TABLE realtime.messages TO coffee_realtime;
GRANT INSERT, SELECT ON TABLE realtime.messages TO coffee_owner;

DO $$
BEGIN
  IF NOT pg_catalog.has_schema_privilege('coffee_owner', 'realtime', 'USAGE')
     OR NOT pg_catalog.has_schema_privilege('coffee_realtime', 'realtime', 'USAGE')
     OR NOT pg_catalog.has_table_privilege('coffee_owner', 'realtime.messages', 'INSERT')
     OR NOT pg_catalog.has_table_privilege('coffee_owner', 'realtime.messages', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('coffee_realtime', 'realtime.messages', 'SELECT')
     OR NOT pg_catalog.has_function_privilege('coffee_owner', 'realtime.send(jsonb,text,text,boolean)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('coffee_realtime', 'realtime.topic()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Required Realtime send or receive privileges were not granted';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'coffee_realtime', 'coffee_guest_app', 'coffee_admin_app')
      AND (rolbypassrls OR rolsuper
           OR pg_catalog.has_table_privilege(oid, 'realtime.messages', 'TRUNCATE'))
  ) THEN
    RAISE EXCEPTION 'A Realtime client role has privileges that bypass row-level security';
  END IF;
END
$$;

-- Verify a canonical lowercase UUID order topic refers to an unrevoked, unexpired order.
CREATE OR REPLACE FUNCTION public.is_active_realtime_order_topic(p_topic text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_order_id uuid;
BEGIN
  IF p_topic IS NULL OR p_topic !~ '^coffee:order:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN false;
  END IF;

  v_order_id := pg_catalog.substr(p_topic, 14)::uuid;

  RETURN EXISTS (
    SELECT 1
    FROM public.order_access oa
    WHERE oa.order_id = v_order_id
      AND oa.revoked_at IS NULL
      AND public.effective_now() < oa.expires_at
  );
END;
$$;

ALTER FUNCTION public.is_active_realtime_order_topic(text) OWNER TO coffee_owner;

-- Enforce exact topic-scoped, receive-only, unexpired JWT authorization.
CREATE OR REPLACE FUNCTION public.can_receive_realtime_topic(p_topic text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_session_topic text;
  v_raw_claims text;
  v_claims jsonb;
  v_claim_exp numeric;
BEGIN
  v_session_topic := realtime.topic();
  IF p_topic IS NULL OR v_session_topic IS NULL OR p_topic <> v_session_topic THEN
    RETURN false;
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

  IF pg_catalog.jsonb_typeof(v_claims) IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;

  IF COALESCE(v_claims ->> 'role', '') <> 'coffee_realtime' THEN
    RETURN false;
  END IF;

  IF COALESCE(v_claims ->> 'coffee_scope', '') <> 'receive' THEN
    RETURN false;
  END IF;

  IF COALESCE(v_claims ->> 'coffee_topic', '') <> p_topic THEN
    RETURN false;
  END IF;

  IF pg_catalog.jsonb_typeof(v_claims -> 'exp') IS DISTINCT FROM 'number' THEN
    RETURN false;
  END IF;

  BEGIN
    v_claim_exp := (v_claims ->> 'exp')::numeric;
    IF v_claim_exp IS NULL OR pg_catalog.to_timestamp(v_claim_exp) <= public.effective_now() THEN
      RETURN false;
    END IF;
  EXCEPTION
    WHEN OTHERS THEN
      RETURN false;
  END;

  IF p_topic = 'coffee:menu' OR p_topic = 'coffee:host' THEN
    RETURN true;
  END IF;

  RETURN public.is_active_realtime_order_topic(p_topic);
END;
$$;

ALTER FUNCTION public.can_receive_realtime_topic(text) OWNER TO coffee_owner;

-- Emit an empty private change hint via Supabase realtime.send (adds only message id).
CREATE OR REPLACE FUNCTION public.emit_private_change_signal(p_topic text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, realtime
AS $$
DECLARE
  v_prev_topic text := pg_catalog.current_setting('realtime.topic', true);
BEGIN
  PERFORM realtime.send('{}'::jsonb, 'changed', p_topic, true);
  PERFORM pg_catalog.set_config('realtime.topic', COALESCE(v_prev_topic, ''), true);
END;
$$;

ALTER FUNCTION public.emit_private_change_signal(text) OWNER TO coffee_owner;

REVOKE ALL ON FUNCTION public.is_active_realtime_order_topic(text)
  FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app, coffee_realtime;
REVOKE ALL ON FUNCTION public.can_receive_realtime_topic(text)
  FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app, coffee_realtime;
REVOKE ALL ON FUNCTION public.emit_private_change_signal(text)
  FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app, coffee_realtime;

GRANT EXECUTE ON FUNCTION public.is_active_realtime_order_topic(text) TO coffee_owner;
GRANT EXECUTE ON FUNCTION public.can_receive_realtime_topic(text) TO coffee_realtime, coffee_owner;
GRANT EXECUTE ON FUNCTION public.emit_private_change_signal(text) TO coffee_owner;

-- RLS policies on realtime.messages:
-- Enforce the browser/app boundary even when hosted default ACLs cannot be
-- revoked. Restrictive policies deny direct access despite permissive policies.
CREATE POLICY realtime_messages_no_direct_client_access
  ON realtime.messages AS RESTRICTIVE
  FOR ALL TO anon, authenticated, coffee_guest_app, coffee_admin_app
  USING (false) WITH CHECK (false);

CREATE POLICY realtime_messages_receive_only_insert
  ON realtime.messages AS RESTRICTIVE
  FOR INSERT TO coffee_realtime WITH CHECK (false);

-- Note: SELECT omits `private IS TRUE` so Supabase realtime.authorize probe rows
-- (inserted with default `private = false`) pass for authorized receive-only tokens.
DROP POLICY IF EXISTS realtime_messages_coffee_owner_insert ON realtime.messages;
CREATE POLICY realtime_messages_coffee_owner_insert
  ON realtime.messages
  FOR INSERT
  TO coffee_owner
  WITH CHECK (
    extension = 'broadcast'
    AND private IS TRUE
    AND event = 'changed'
    AND (
      topic IN ('coffee:menu', 'coffee:host')
      OR topic ~ '^coffee:order:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
  );

DROP POLICY IF EXISTS realtime_messages_scoped_receive ON realtime.messages;
CREATE POLICY realtime_messages_scoped_receive
  ON realtime.messages
  FOR SELECT
  TO coffee_realtime
  USING (
    extension = 'broadcast'
    AND public.can_receive_realtime_topic(topic)
  );

-- Triggers for committed availability, order creation, and item transitions.
CREATE OR REPLACE FUNCTION public.notify_menu_and_host_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM public.emit_private_change_signal('coffee:menu');
  PERFORM public.emit_private_change_signal('coffee:host');
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.notify_menu_and_host_change() OWNER TO coffee_owner;
REVOKE ALL ON FUNCTION public.notify_menu_and_host_change()
  FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app, coffee_realtime;

CREATE OR REPLACE FUNCTION public.notify_order_created()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_topic text := 'coffee:order:' || NEW.order_id::text;
BEGIN
  PERFORM public.emit_private_change_signal('coffee:host');
  IF public.is_active_realtime_order_topic(v_topic) THEN
    PERFORM public.emit_private_change_signal(v_topic);
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.notify_order_created() OWNER TO coffee_owner;
REVOKE ALL ON FUNCTION public.notify_order_created()
  FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app, coffee_realtime;

CREATE OR REPLACE FUNCTION public.notify_order_item_status_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_topic text := 'coffee:order:' || NEW.order_id::text;
BEGIN
  PERFORM public.emit_private_change_signal('coffee:host');
  IF public.is_active_realtime_order_topic(v_topic) THEN
    PERFORM public.emit_private_change_signal(v_topic);
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.notify_order_item_status_change() OWNER TO coffee_owner;
REVOKE ALL ON FUNCTION public.notify_order_item_status_change()
  FROM PUBLIC, anon, authenticated, coffee_guest_app, coffee_admin_app, coffee_realtime;

CREATE TRIGGER trg_service_notify_realtime
  AFTER UPDATE OF accepting_orders ON public.service
  FOR EACH ROW
  WHEN (OLD.accepting_orders IS DISTINCT FROM NEW.accepting_orders)
  EXECUTE FUNCTION public.notify_menu_and_host_change();

CREATE TRIGGER trg_drinks_notify_realtime
  AFTER UPDATE OF available ON public.drinks
  FOR EACH ROW
  WHEN (OLD.available IS DISTINCT FROM NEW.available)
  EXECUTE FUNCTION public.notify_menu_and_host_change();

-- Trigger on order_access ensures exactly one signal per new order (after order_items exist on commit,
-- and never duplicated per drink or on idempotent retry).
CREATE TRIGGER trg_order_access_notify_realtime
  AFTER INSERT ON public.order_access
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_order_created();

CREATE TRIGGER trg_order_items_notify_realtime
  AFTER UPDATE OF status ON public.order_items
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.notify_order_item_status_change();

-- Remove only the schema privilege this migration granted.
DO $$
BEGIN
  IF pg_catalog.current_setting('coffee_migration.granted_owner_create', true) = 'true' THEN
    REVOKE CREATE ON SCHEMA public FROM coffee_owner;
  END IF;
  RESET coffee_migration.granted_owner_create;
END
$$;
