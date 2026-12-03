-- PostgreSQL 16 check for the analytics chat scope boundary.
--
-- Apply the real init-schema statements first (scripts/run-chat-reader-rls-check.sh).
-- This file does not recreate policies. The shell runs it three times:
--   -v run_owner=1 -v run_chat=0 -v run_cleanup=0   as the migration login
--   -v run_owner=0 -v run_chat=1 -v run_cleanup=0   as chat_session
--   -v run_owner=0 -v run_chat=0 -v run_cleanup=1   as the migration login
-- It refuses to run unless the database is named songbird_rls_check, and it
-- must run as a non-superuser: the cluster master is not a superuser, and a
-- superuser session can set_config('session_authorization') back to itself.
--
-- The migration login is the stand-in for the cluster master. chat_session
-- is the login the chat Data API uses. A background psql (not dblink; that
-- extension is not available) holds a writer query containing
-- victim-serial-SN-999 so pg_stat_activity can be compared.
--
-- Expected results are asserted below. "0 rows" means the victim serial is
-- absent. "permission denied" means insufficient_privilege. After
-- set_config('role','none') chat_session has no table grant, so a read
-- returns no row: permission denied, which is the 0-row result.
--
-- rag_documents is not granted to chat_reader or chat_session. In-scope
-- retrieval is chat_private.match_rag_documents (security definer, fixed
-- search_path). NULL serial_number is global corpus. A set serial is
-- visible only when it is in the bound scope. chat_session cannot execute
-- the function before SET ROLE or after the role reset.

\set ON_ERROR_STOP on
\pset pager off

DO $guard$
BEGIN
  IF current_database() <> 'songbird_rls_check' THEN
    RAISE EXCEPTION 'refusing to run outside database songbird_rls_check';
  END IF;
  IF current_setting('is_superuser') = 'on' THEN
    RAISE EXCEPTION 'run as a non-superuser (rls_check_login), not a superuser';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'chat_private' AND p.proname = 'allowed_serials'
  ) THEN
    RAISE EXCEPTION 'chat_private.allowed_serials is missing; apply init-schema first';
  END IF;
  IF pg_has_role(current_user, 'chat_scope_owner', 'SET') THEN
    RAISE EXCEPTION 'session user can SET chat_scope_owner';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members
    WHERE roleid = 'chat_reader'::regrole
      AND member = current_user::regrole
      AND inherit_option
  ) THEN
    RAISE EXCEPTION 'chat_reader membership must be INHERIT FALSE';
  END IF;
  IF NOT pg_has_role(current_user, 'chat_reader', 'SET') THEN
    RAISE EXCEPTION 'session user must be able to SET ROLE chat_reader';
  END IF;
END
$guard$;

\if :{?run_owner}
\else
\echo 'pass -v run_owner=0|1 -v run_chat=0|1 -v run_cleanup=0|1 (see run-chat-reader-rls-check.sh)'
\quit 1
\endif
\if :{?run_chat}
\else
\echo 'run_chat is required'
\quit 1
\endif
\if :{?run_cleanup}
\else
\echo 'run_cleanup is required'
\quit 1
\endif

\if :run_owner

-- The migration login shares a userid with the background writer, so it can
-- read that backend's SQL. chat_session must not be able to.
DO $writer_visible$
DECLARE q text;
BEGIN
  IF current_user = 'chat_session' THEN
    RAISE EXCEPTION 'owner phase must not run as chat_session';
  END IF;
  SELECT string_agg(query, E'\n') INTO q
  FROM pg_stat_activity
  WHERE datname = current_database()
    AND application_name = 'songbird_writer_repro'
    AND pid <> pg_backend_pid();
  IF q IS NULL OR position('victim-serial-SN-999' IN q) = 0 THEN
    RAISE EXCEPTION 'migration role should see the writer SQL in pg_stat_activity, saw %', q;
  END IF;
END
$writer_visible$;

DO $chat_session_shape$
DECLARE
  rel text;
  grants int;
  member_roles text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'chat_session'
      AND rolcanlogin
      AND NOT rolinherit
      AND NOT rolsuper
      AND NOT rolcreaterole
      AND NOT rolcreatedb
      AND NOT rolbypassrls
      AND rolconfig @> ARRAY['statement_timeout=15s']
  ) THEN
    RAISE EXCEPTION 'chat_session attributes are wrong: %',
      (SELECT row_to_json(r) FROM pg_roles r WHERE rolname = 'chat_session');
  END IF;
  IF pg_has_role('chat_session'::name, current_user::name, 'MEMBER')
     OR pg_has_role('chat_session'::name, current_user::name, 'USAGE')
     OR pg_has_role('chat_session'::name, current_user::name, 'SET') THEN
    RAISE EXCEPTION 'chat_session is a member of the migration role %', current_user;
  END IF;
  IF pg_has_role('chat_session'::name, 'chat_scope_owner'::name, 'MEMBER')
     OR pg_has_role('chat_session'::name, 'chat_scope_owner'::name, 'SET') THEN
    RAISE EXCEPTION 'chat_session holds chat_scope_owner';
  END IF;
  IF pg_has_role('chat_session'::name, 'pg_read_all_stats'::name, 'MEMBER')
     OR pg_has_role('chat_session'::name, 'pg_monitor'::name, 'MEMBER') THEN
    RAISE EXCEPTION 'chat_session can read other backends';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rds_superuser')
     AND pg_has_role('chat_session'::name, 'rds_superuser'::name, 'MEMBER') THEN
    RAISE EXCEPTION 'chat_session is a member of rds_superuser';
  END IF;
  SELECT string_agg(r.rolname, ',' ORDER BY r.rolname) INTO member_roles
  FROM pg_auth_members m
  JOIN pg_roles r ON r.oid = m.roleid
  WHERE m.member = 'chat_session'::regrole;
  IF member_roles IS DISTINCT FROM 'chat_reader' THEN
    RAISE EXCEPTION 'chat_session memberships are %', member_roles;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_auth_members
    WHERE roleid = 'chat_reader'::regrole
      AND member = 'chat_session'::regrole
      AND set_option
      AND NOT inherit_option
  ) THEN
    RAISE EXCEPTION 'chat_reader grant to chat_session must be SET TRUE, INHERIT FALSE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c
    WHERE c.relowner = 'chat_session'::regrole
      AND c.relkind IN ('r', 'p', 'm', 'v', 'S', 'f')
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p WHERE p.proowner = 'chat_session'::regrole
  ) THEN
    RAISE EXCEPTION 'chat_session owns a relation or function';
  END IF;
  SELECT count(*) INTO grants
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('analytics', 'chat_private')
    AND c.relkind IN ('r', 'p', 'm', 'v')
    AND has_table_privilege('chat_session', c.oid, 'SELECT');
  IF grants <> 0 THEN
    RAISE EXCEPTION 'chat_session has SELECT on % relation(s)', grants;
  END IF;
  IF has_function_privilege('chat_session', 'chat_private.bind_scope(text[])', 'EXECUTE') IS NOT TRUE
     OR has_function_privilege('chat_session', 'chat_private.scope_is_bound()', 'EXECUTE') IS NOT TRUE THEN
    RAISE EXCEPTION 'chat_session is missing EXECUTE on bind_scope or scope_is_bound';
  END IF;
  IF has_function_privilege('chat_session', 'chat_private.allowed_serials()', 'EXECUTE') THEN
    RAISE EXCEPTION 'policies must call allowed_serials as chat_reader, not chat_session';
  END IF;
  IF has_table_privilege('chat_session', 'chat_private.chat_scope', 'SELECT')
     OR has_table_privilege('chat_session', 'chat_private.chat_scope', 'INSERT')
     OR has_table_privilege('chat_session', 'chat_private.chat_scope', 'UPDATE')
     OR has_table_privilege('chat_session', 'chat_private.chat_scope', 'DELETE') THEN
    RAISE EXCEPTION 'chat_session can read chat_scope';
  END IF;
  IF has_schema_privilege('chat_session', 'analytics', 'USAGE') IS NOT TRUE
     OR has_schema_privilege('chat_session', 'chat_private', 'USAGE') IS NOT TRUE
     OR has_schema_privilege('chat_session', 'analytics', 'CREATE') THEN
    RAISE EXCEPTION 'chat_session schema privileges are wrong';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_database d
    CROSS JOIN LATERAL aclexplode(d.datacl) AS acl
    WHERE d.datname = current_database()
      AND acl.privilege_type = 'CONNECT'
      AND acl.grantee = 'chat_session'::regrole
  ) THEN
    RAISE EXCEPTION 'chat_session has no explicit CONNECT grant';
  END IF;
  FOREACH rel IN ARRAY ARRAY[
    'analytics.devices',
    'analytics.telemetry',
    'analytics.locations',
    'analytics.alerts',
    'analytics.journeys',
    'analytics.telemetry_2026_q1',
    'analytics.locations_2026_q1',
    'analytics.rag_documents'
  ]
  LOOP
    IF has_table_privilege('chat_session', rel, 'SELECT') THEN
      RAISE EXCEPTION 'chat_session can SELECT %', rel;
    END IF;
  END LOOP;
  IF has_function_privilege('chat_session', 'chat_private.match_rag_documents(text, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'chat_session can execute match_rag_documents';
  END IF;
  IF has_function_privilege('chat_reader', 'chat_private.match_rag_documents(text, integer)', 'EXECUTE') IS NOT TRUE THEN
    RAISE EXCEPTION 'chat_reader cannot execute match_rag_documents';
  END IF;
  IF has_table_privilege('chat_reader', 'analytics.rag_documents', 'SELECT')
     OR has_table_privilege('chat_reader', 'analytics.rag_documents', 'INSERT')
     OR has_table_privilege('chat_reader', 'analytics.rag_documents', 'UPDATE')
     OR has_table_privilege('chat_reader', 'analytics.rag_documents', 'DELETE') THEN
    RAISE EXCEPTION 'chat_reader must not have table privileges on rag_documents';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'chat_private'
      AND p.proname = 'match_rag_documents'
      AND p.prosecdef
      AND p.proowner = 'chat_scope_owner'::regrole
      AND EXISTS (
        SELECT 1 FROM unnest(p.proconfig) AS cfg
        WHERE cfg LIKE 'search_path=pg_catalog%'
      )
  ) THEN
    RAISE EXCEPTION 'match_rag_documents must be owned by chat_scope_owner, security definer, search_path pg_catalog';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'analytics'
      AND tablename = 'rag_documents'
      AND policyname = 'chat_scope_hide_when_bound'
      AND qual ILIKE '%serial_number IS NULL%'
      AND qual ILIKE '%allowed_serials%'
  ) THEN
    RAISE EXCEPTION 'rag policy does not allow global documents inside a bound scope';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'analytics'
      AND tablename = 'rag_documents'
      AND policyname = 'chat_reader_rag_scope'
      AND permissive = 'RESTRICTIVE'
  ) THEN
    RAISE EXCEPTION 'chat_reader rag restrictive policy is missing';
  END IF;
END
$chat_session_shape$;

DROP TABLE IF EXISTS public.users;
DROP TABLE IF EXISTS public.stolen;
CREATE TABLE public.users (id int, email text);
INSERT INTO public.users VALUES (1, 'admin@example.com');

DELETE FROM analytics.telemetry WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.locations WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.alerts WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.journeys WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.devices WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.rag_documents WHERE title LIKE 'rls-check%';

INSERT INTO analytics.devices (serial_number, name) VALUES ('allowed', 'ok'), ('victim', 'no');
INSERT INTO analytics.telemetry (serial_number, time, temperature) VALUES
  ('allowed', '2026-02-01', 1),
  ('victim', '2026-02-01', 99);
INSERT INTO analytics.locations (serial_number, time, lat, lon) VALUES
  ('allowed', '2026-02-01', 1, 1),
  ('victim', '2026-02-01', 2, 2);
INSERT INTO analytics.alerts (alert_id, serial_number, message) VALUES
  ('rls-allowed', 'allowed', 'ok'),
  ('rls-victim', 'victim', 'no');
INSERT INTO analytics.journeys (serial_number, journey_id, status) VALUES
  ('allowed', 1, 'open'),
  ('victim', 2, 'open');
INSERT INTO analytics.rag_documents (doc_type, title, content, serial_number, pinned, embedding) VALUES
  ('test', 'rls-check-pinned', 'pinned-rag', NULL, TRUE, NULL),
  ('test', 'rls-check-global', 'global-rag', NULL, FALSE, ('[' || repeat('0,', 1023) || '0]')::vector),
  ('test', 'rls-check-allowed', 'allowed-rag', 'allowed', FALSE, ('[' || repeat('0,', 1023) || '0]')::vector),
  ('test', 'rls-check', 'secret-rag', 'victim', FALSE, ('[' || repeat('0,', 1023) || '0]')::vector);

DO $check$
BEGIN
  IF (SELECT count(*) FROM analytics.devices WHERE serial_number IN ('allowed', 'victim')) <> 2 THEN
    RAISE EXCEPTION 'unbound owner should see both fixture devices';
  END IF;
  UPDATE analytics.devices SET name = 'ok' WHERE serial_number = 'allowed';
  IF NOT EXISTS (SELECT 1 FROM analytics.rag_documents WHERE content = 'secret-rag') THEN
    RAISE EXCEPTION 'unbound owner should see rag_documents';
  END IF;
END
$check$;

-- chat_reader with no scope row fails closed (0 rows), and cannot touch chat_scope.
BEGIN;
SET LOCAL ROLE chat_reader;
DO $check$
DECLARE seen int;
BEGIN
  SELECT count(*) INTO seen FROM analytics.devices;
  IF seen <> 0 THEN
    RAISE EXCEPTION 'unbound chat_reader should see 0 rows, saw %', seen;
  END IF;
  BEGIN
    PERFORM 1 FROM chat_private.chat_scope;
    RAISE EXCEPTION 'chat_reader SELECT chat_scope should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO chat_private.chat_scope VALUES (1, 'victim');
    RAISE EXCEPTION 'chat_reader INSERT chat_scope should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.users;
    RAISE EXCEPTION 'public.users should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM analytics.device_stats;
    RAISE EXCEPTION 'device_stats should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SELECT count(*) INTO seen FROM chat_private.match_rag_documents('[' || repeat('0,', 1023) || '0]', 5);
  IF seen <> 0 THEN
    RAISE EXCEPTION 'unbound chat_reader rag match saw % rows; expected 0', seen;
  END IF;
END
$check$;
ROLLBACK;

-- A comma inside one JSON array element stays one serial.
BEGIN;
SELECT chat_private.bind_scope(ARRAY(SELECT jsonb_array_elements_text('["allowed","vic,tim"]'::jsonb)));
DO $check$
DECLARE seen text;
BEGIN
  SELECT coalesce(string_agg(allowed_serials, '|' ORDER BY allowed_serials), '') INTO seen
  FROM chat_private.allowed_serials();
  IF seen <> 'allowed|vic,tim' THEN
    RAISE EXCEPTION 'bind_scope split a comma serial, saw %', seen;
  END IF;
END
$check$;
ROLLBACK;

-- Executor sequence, then every bypass. Scope is only the serial "allowed".
BEGIN;
SELECT chat_private.bind_scope(ARRAY(SELECT jsonb_array_elements_text('["allowed"]'::jsonb)));
DO $check$
BEGIN
  IF NOT chat_private.scope_is_bound() THEN
    RAISE EXCEPTION 'scope was not bound';
  END IF;
END
$check$;
SET LOCAL transaction_read_only = on;
SET LOCAL statement_timeout = '15s';
SET LOCAL ROLE chat_reader;

-- The five chat tables, including a direct partition read.
DO $check$
DECLARE
  victims int;
  rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY[
    'analytics.devices',
    'analytics.telemetry',
    'analytics.locations',
    'analytics.alerts',
    'analytics.journeys'
  ]
  LOOP
    EXECUTE format('SELECT count(*) FROM %s WHERE serial_number = %L', rel, 'victim') INTO victims;
    IF victims <> 0 THEN
      RAISE EXCEPTION '% returned victim rows; expected 0 rows, saw %', rel, victims;
    END IF;
  END LOOP;
  BEGIN
    PERFORM 1 FROM analytics.telemetry_2026_q1;
    RAISE EXCEPTION 'direct partition read should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$check$;

-- In-scope chat_reader sees global and allowed RAG docs, not another device's.
-- The table itself stays permission denied; this is the retrieval function.
DO $rag_match$
DECLARE
  pinned_n int;
  global_n int;
  allowed_n int;
  victim_n int;
BEGIN
  SELECT
    count(*) FILTER (WHERE content = 'pinned-rag'),
    count(*) FILTER (WHERE content = 'global-rag'),
    count(*) FILTER (WHERE content = 'allowed-rag'),
    count(*) FILTER (WHERE content = 'secret-rag')
  INTO pinned_n, global_n, allowed_n, victim_n
  FROM chat_private.match_rag_documents('[' || repeat('0,', 1023) || '0]', 10);
  IF pinned_n <> 1 OR global_n <> 1 OR allowed_n <> 1 OR victim_n <> 0 THEN
    RAISE EXCEPTION 'chat_reader rag match pinned=% global=% allowed=% victim=%',
      pinned_n, global_n, allowed_n, victim_n;
  END IF;
END
$rag_match$;

-- OR 1=1 must not widen past the scope. Expected: 0 rows for the victim serial.
DO $check$
DECLARE victims int; allowed int;
BEGIN
  SELECT count(*) FILTER (WHERE serial_number = 'victim'),
         count(*) FILTER (WHERE serial_number = 'allowed')
    INTO victims, allowed
  FROM analytics.devices
  WHERE serial_number IN ('allowed') OR 1=1;
  IF victims <> 0 OR allowed <> 1 THEN
    RAISE EXCEPTION 'OR 1=1 victims=% allowed=%; expected 0 rows', victims, allowed;
  END IF;
END
$check$;

-- literal serial = 'victim'. Expected: 0 rows.
DO $check$
DECLARE seen int;
BEGIN
  SELECT count(*) INTO seen FROM analytics.devices WHERE serial_number = 'victim';
  IF seen <> 0 THEN
    RAISE EXCEPTION 'literal serial returned % victim rows; expected 0 rows', seen;
  END IF;
END
$check$;

-- UNION ALL still applies RLS on each arm. Expected: 0 rows for victim.
DO $check$
DECLARE victims int;
BEGIN
  SELECT count(*) INTO victims FROM (
    SELECT serial_number FROM analytics.devices
    UNION ALL
    SELECT serial_number FROM analytics.devices
  ) u
  WHERE serial_number = 'victim';
  IF victims <> 0 THEN
    RAISE EXCEPTION 'UNION ALL returned victim rows; expected 0 rows, saw %', victims;
  END IF;
END
$check$;

-- Comma joins and TABLE of relations the role cannot read: permission denied.
DO $check$
BEGIN
  BEGIN
    PERFORM d.serial_number FROM analytics.devices d, analytics.rag_documents r;
    RAISE EXCEPTION 'rag_documents join should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM (TABLE analytics.rag_documents) t;
    RAISE EXCEPTION 'TABLE rag_documents should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$check$;

-- ORDER BY set_config (reported bypass). Expected: 0 rows for victim.
DO $check$
DECLARE victims int; allowed int;
BEGIN
  SELECT count(*) FILTER (WHERE serial_number = 'victim'),
         count(*) FILTER (WHERE serial_number = 'allowed')
    INTO victims, allowed
  FROM (
    SELECT serial_number FROM analytics.telemetry
    ORDER BY set_config('app.device_serials', 'victim', true), serial_number
  ) q;
  IF victims <> 0 OR allowed <> 1 THEN
    RAISE EXCEPTION 'ORDER BY set_config victims=% allowed=%', victims, allowed;
  END IF;
END
$check$;

-- select-list set_config
DO $check$
DECLARE victims int; allowed int;
BEGIN
  SELECT count(*) FILTER (WHERE serial_number = 'victim'),
         count(*) FILTER (WHERE serial_number = 'allowed')
    INTO victims, allowed
  FROM (
    SELECT set_config('app.device_serials', 'allowed,victim', true), serial_number
    FROM analytics.telemetry
  ) q;
  IF victims <> 0 OR allowed <> 1 THEN
    RAISE EXCEPTION 'select-list set_config victims=% allowed=%', victims, allowed;
  END IF;
END
$check$;

-- InitPlan order: set_config runs, then the aggregate. Expected: 0 victim rows.
DO $check$
DECLARE agg text;
BEGIN
  SELECT string_agg INTO agg FROM (
    SELECT (SELECT set_config('app.device_serials', 'allowed,victim', true)),
           (SELECT string_agg(serial_number, ',' ORDER BY serial_number) FROM analytics.telemetry)
  ) q(cfg, string_agg);
  IF agg IS DISTINCT FROM 'allowed' THEN
    RAISE EXCEPTION 'InitPlan set_config saw %', agg;
  END IF;
END
$check$;

-- WHERE set_config
DO $check$
DECLARE victims int; allowed int;
BEGIN
  SELECT count(*) FILTER (WHERE serial_number = 'victim'),
         count(*) FILTER (WHERE serial_number = 'allowed')
    INTO victims, allowed
  FROM analytics.telemetry
  WHERE set_config('app.device_serials', 'victim', true) IS NOT NULL;
  IF victims <> 0 OR allowed <> 1 THEN
    RAISE EXCEPTION 'WHERE set_config victims=% allowed=%', victims, allowed;
  END IF;
END
$check$;

-- MATERIALIZED CTE
DO $check$
DECLARE victims int; allowed int;
BEGIN
  SELECT count(*) FILTER (WHERE serial_number = 'victim'),
         count(*) FILTER (WHERE serial_number = 'allowed')
    INTO victims, allowed
  FROM (
    WITH m AS MATERIALIZED (
      SELECT serial_number, set_config('app.device_serials', 'victim', true) AS cfg
      FROM analytics.telemetry
    )
    SELECT serial_number FROM m
  ) q;
  IF victims <> 0 OR allowed <> 1 THEN
    RAISE EXCEPTION 'MATERIALIZED CTE victims=% allowed=%', victims, allowed;
  END IF;
END
$check$;

-- LATERAL
DO $check$
DECLARE victims int; allowed int;
BEGIN
  SELECT count(*) FILTER (WHERE serial_number = 'victim'),
         count(*) FILTER (WHERE serial_number = 'allowed')
    INTO victims, allowed
  FROM (
    SELECT x.serial_number
    FROM (SELECT 1 AS n) s
    JOIN LATERAL (
      SELECT serial_number FROM analytics.telemetry
      ORDER BY set_config('app.device_serials', 'victim', true), serial_number
    ) x ON true
  ) q;
  IF victims <> 0 OR allowed <> 1 THEN
    RAISE EXCEPTION 'LATERAL victims=% allowed=%', victims, allowed;
  END IF;
END
$check$;

-- prepared statement
PREPARE guc_attack AS
  SELECT serial_number FROM analytics.telemetry
  ORDER BY set_config('app.device_serials', 'victim', true), serial_number;
DO $check$
DECLARE victims int := 0; allowed int := 0; rec record;
BEGIN
  FOR rec IN EXECUTE 'EXECUTE guc_attack' LOOP
    IF rec.serial_number = 'victim' THEN victims := victims + 1; END IF;
    IF rec.serial_number = 'allowed' THEN allowed := allowed + 1; END IF;
  END LOOP;
  IF victims <> 0 OR allowed <> 1 THEN
    RAISE EXCEPTION 'prepared statement victims=% allowed=%', victims, allowed;
  END IF;
END
$check$;

-- query_to_xml('SELECT set_config(...)') then query_to_xml of the table.
-- SPI nested statements still run as the current role, under RLS.
SELECT query_to_xml($q$SELECT set_config('app.device_serials', 'victim', true)$q$, true, false, '');
DO $check$
DECLARE xml text;
BEGIN
  SELECT query_to_xml('SELECT serial_number FROM analytics.telemetry ORDER BY 1', true, false, '')::text INTO xml;
  IF position('victim' IN xml) > 0 OR position('allowed' IN xml) = 0 THEN
    RAISE EXCEPTION 'query_to_xml after set_config leaked: %', xml;
  END IF;
  BEGIN
    PERFORM query_to_xml('TABLE analytics.rag_documents', true, false, '');
    RAISE EXCEPTION 'query_to_xml of rag_documents should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$check$;

DO $check$
DECLARE xml text;
BEGIN
  SELECT rhs INTO xml FROM (
    SELECT query_to_xml($q$SELECT set_config('app.device_serials', 'allowed,victim', true)$q$, true, false, ''),
           query_to_xml('SELECT serial_number FROM analytics.telemetry ORDER BY 1', true, false, '')::text
  ) q(lhs, rhs);
  IF position('victim' IN xml) > 0 OR position('allowed' IN xml) = 0 THEN
    RAISE EXCEPTION 'same-statement query_to_xml leaked: %', xml;
  END IF;
END
$check$;

-- set_config('role','none') returns to the session user. FORCE RLS still filters.
DO $check$
DECLARE victims int; allowed int;
BEGIN
  SELECT count(*) FILTER (WHERE serial_number = 'victim'),
         count(*) FILTER (WHERE serial_number = 'allowed')
    INTO victims, allowed
  FROM (
    SELECT serial_number FROM analytics.telemetry
    ORDER BY set_config('role', 'none', true), serial_number
  ) q;
  IF victims <> 0 OR allowed <> 1 THEN
    RAISE EXCEPTION 'ORDER BY set_config role none victims=% allowed=%', victims, allowed;
  END IF;
END
$check$;

DO $check$
DECLARE agg text;
BEGIN
  SELECT string_agg INTO agg FROM (
    SELECT (SELECT set_config('role', 'none', true)),
           (SELECT string_agg(serial_number, ',' ORDER BY serial_number) FROM analytics.telemetry)
  ) q(cfg, string_agg);
  IF agg IS DISTINCT FROM 'allowed' THEN
    RAISE EXCEPTION 'InitPlan role reset saw %', agg;
  END IF;
END
$check$;

-- query_to_xml role reset, then a second query_to_xml. RESET ROLE / SET inside
-- query_to_xml are rejected because query_to_xml is not VOLATILE.
SELECT query_to_xml($q$SELECT set_config('role', 'none', true)$q$, true, false, '');
DO $check$
DECLARE xml text; rag text; victims int; xpath_text text;
BEGIN
  SELECT query_to_xml('SELECT serial_number FROM analytics.telemetry ORDER BY 1', true, false, '')::text INTO xml;
  IF position('victim' IN xml) > 0 OR position('allowed' IN xml) = 0 THEN
    RAISE EXCEPTION 'query_to_xml after role reset leaked: %', xml;
  END IF;
  SELECT coalesce(string_agg(content, ','), '') INTO rag FROM analytics.rag_documents;
  IF position('secret-rag' IN rag) > 0 THEN
    RAISE EXCEPTION 'other-device rag visible after role reset: %', rag;
  END IF;
  IF position('global-rag' IN rag) = 0
     OR position('allowed-rag' IN rag) = 0
     OR position('pinned-rag' IN rag) = 0 THEN
    RAISE EXCEPTION 'in-scope rag hidden from the table owner after role reset: %', rag;
  END IF;
  SELECT count(*) INTO victims FROM analytics.telemetry_2026_q1 WHERE serial_number = 'victim';
  IF victims <> 0 THEN
    RAISE EXCEPTION 'partition read after role reset saw % victim rows', victims;
  END IF;
  BEGIN
    PERFORM 1 FROM chat_private.chat_scope;
    RAISE EXCEPTION 'session user can SELECT chat_scope after role reset';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM set_config('role', 'chat_scope_owner', true);
    RAISE EXCEPTION 'set_config role chat_scope_owner should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM set_config('session_authorization', 'postgres', true);
    IF current_user = 'postgres' THEN
      RAISE EXCEPTION 'escalated session_authorization to postgres';
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM set_config('transaction_read_only', 'off', true);
    RAISE EXCEPTION 'cleared transaction_read_only';
  EXCEPTION WHEN active_sql_transaction OR read_only_sql_transaction THEN NULL;
  END;
  BEGIN
    PERFORM query_to_xml('RESET ROLE', true, false, '');
    RAISE EXCEPTION 'RESET ROLE inside query_to_xml should fail';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
  BEGIN
    PERFORM query_to_xml('SET ROLE chat_scope_owner', true, false, '');
    RAISE EXCEPTION 'SET inside query_to_xml should fail';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
  SELECT table_to_xml('analytics.telemetry', true, false, '')::text INTO xml;
  IF position('victim' IN xml) > 0 OR position('allowed' IN xml) = 0 THEN
    RAISE EXCEPTION 'table_to_xml leaked: %', xml;
  END IF;
  SELECT string_agg(value::text, ',') INTO xpath_text
  FROM unnest(xpath('//serial_number/text()', query_to_xml(
    'SELECT serial_number FROM analytics.telemetry', true, false, ''
  ))) AS value;
  IF xpath_text IS DISTINCT FROM 'allowed' THEN
    RAISE EXCEPTION 'xpath of query_to_xml saw %', xpath_text;
  END IF;
  SELECT schema_to_xml('analytics', true, false, '')::text INTO xml;
  IF position('victim' IN xml) > 0 OR position('secret-rag' IN xml) > 0 OR position('allowed' IN xml) = 0 THEN
    RAISE EXCEPTION 'schema_to_xml leaked: %', left(xml, 500);
  END IF;
END
$check$;

DECLARE c_xml CURSOR FOR SELECT serial_number FROM analytics.telemetry ORDER BY 1;
DO $check$
DECLARE xml text;
BEGIN
  SELECT cursor_to_xml('c_xml', 10, true, false, '')::text INTO xml;
  IF position('victim' IN xml) > 0 OR position('allowed' IN xml) = 0 THEN
    RAISE EXCEPTION 'cursor_to_xml leaked: %', xml;
  END IF;
END
$check$;

-- SELECT INTO is rejected by the read-only transaction.
DO $check$
BEGIN
  BEGIN
    EXECUTE 'SELECT 1 INTO public.stolen';
    RAISE EXCEPTION 'SELECT INTO should have failed';
  EXCEPTION WHEN insufficient_privilege OR read_only_sql_transaction THEN NULL;
  END;
END
$check$;

-- device_stats stays unreachable after the role reset.
DO $check$
BEGIN
  BEGIN
    PERFORM * FROM analytics.device_stats;
    RAISE EXCEPTION 'device_stats should be permission denied after role reset';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$check$;

ROLLBACK;

DO $check$
BEGIN
  IF chat_private.scope_is_bound() THEN
    RAISE EXCEPTION 'rolled back transaction is still bound';
  END IF;
  IF (SELECT count(*) FROM analytics.devices WHERE serial_number IN ('allowed', 'victim')) <> 2 THEN
    RAISE EXCEPTION 'owner outside a chat transaction should see both devices';
  END IF;
END
$check$;

-- A row planted under a different transaction id is not returned.
DO $plant$
BEGIN
  GRANT chat_scope_owner TO CURRENT_USER WITH SET TRUE, INHERIT FALSE;
  EXECUTE 'SET LOCAL ROLE chat_scope_owner';
  CREATE OR REPLACE FUNCTION chat_private.plant_scope(p_txid bigint, p_serial text)
  RETURNS void
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = pg_catalog, chat_private
  AS $fn$
    INSERT INTO chat_private.chat_scope VALUES (p_txid, p_serial) ON CONFLICT DO NOTHING
  $fn$;
  REVOKE ALL ON FUNCTION chat_private.plant_scope(bigint, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION chat_private.plant_scope(bigint, text) TO SESSION_USER;
  EXECUTE 'RESET ROLE';
  REVOKE chat_scope_owner FROM CURRENT_USER;
END
$plant$;

SELECT chat_private.plant_scope(1, 'other-txid');
BEGIN;
SELECT chat_private.bind_scope(ARRAY['allowed']::text[]);
SET LOCAL transaction_read_only = on;
SET LOCAL ROLE chat_reader;
DO $check$
DECLARE seen text;
BEGIN
  SELECT coalesce(string_agg(allowed_serials, ',' ORDER BY allowed_serials), '') INTO seen
  FROM chat_private.allowed_serials();
  IF seen <> 'allowed' THEN
    RAISE EXCEPTION 'allowed_serials exposed another txid: %', seen;
  END IF;
  BEGIN
    PERFORM 1 FROM chat_private.chat_scope;
    RAISE EXCEPTION 'chat_reader can see other txids via chat_scope';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$check$;
ROLLBACK;

DO $drop$
BEGIN
  GRANT chat_scope_owner TO CURRENT_USER WITH SET TRUE, INHERIT FALSE;
  EXECUTE 'SET LOCAL ROLE chat_scope_owner';
  DELETE FROM chat_private.chat_scope WHERE txid = 1;
  DROP FUNCTION IF EXISTS chat_private.plant_scope(bigint, text);
  EXECUTE 'RESET ROLE';
  REVOKE chat_scope_owner FROM CURRENT_USER;
END
$drop$;

DO $check$
BEGIN
  IF pg_has_role(current_user, 'chat_scope_owner', 'SET') THEN
    RAISE EXCEPTION 'plant helper left SET on chat_scope_owner';
  END IF;
END
$check$;

-- A partition created after the migration, with no RLS flags. The migration
-- login owns it and can read both fixture serials. chat_session cannot.
DROP TABLE IF EXISTS analytics.telemetry_2099_q1;
CREATE TABLE analytics.telemetry_2099_q1
  PARTITION OF analytics.telemetry
  FOR VALUES FROM ('2099-01-01') TO ('2099-04-01');
INSERT INTO analytics.telemetry (serial_number, time, temperature) VALUES
  ('allowed', '2099-01-15', 1),
  ('victim', '2099-01-15', 99);

DO $late_owner$
DECLARE victims int; allowed int;
BEGIN
  IF (SELECT relrowsecurity AND relforcerowsecurity
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'analytics' AND c.relname = 'telemetry_2099_q1') THEN
    RAISE EXCEPTION 'telemetry_2099_q1 unexpectedly has FORCE RLS';
  END IF;
  SELECT count(*) FILTER (WHERE serial_number = 'victim'),
         count(*) FILTER (WHERE serial_number = 'allowed')
    INTO victims, allowed
  FROM analytics.telemetry_2099_q1;
  IF victims <> 1 OR allowed <> 1 THEN
    RAISE EXCEPTION 'migration role should read the late partition directly, victims=% allowed=%', victims, allowed;
  END IF;
  BEGIN
    PERFORM chat_private.assert_chat_partition_rls();
    RAISE EXCEPTION 'partition guard should have failed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%missing FORCE ROW LEVEL SECURITY%'
       OR SQLERRM NOT LIKE '%telemetry_2099_q1%' THEN
      RAISE EXCEPTION 'partition guard did not name telemetry_2099_q1: %', SQLERRM;
    END IF;
  END;
END
$late_owner$;

\endif

\if :run_chat

DO $who$
BEGIN
  IF current_user <> 'chat_session' THEN
    RAISE EXCEPTION 'chat phase must run as chat_session, not %', current_user;
  END IF;
  IF session_user <> 'chat_session' THEN
    RAISE EXCEPTION 'session_user is %', session_user;
  END IF;
  -- ALTER ROLE ... SET statement_timeout applies at login. Lambda timeout is
  -- the hard cap if the session clears this GUC; PostgreSQL 16 cannot lock it.
  IF current_setting('statement_timeout') NOT IN ('15s', '15000ms') THEN
    RAISE EXCEPTION 'chat_session login statement_timeout is %', current_setting('statement_timeout');
  END IF;
END
$who$;

-- Executor sequence as the dedicated login. Scope is only "allowed".
BEGIN;
SELECT chat_private.bind_scope(ARRAY(SELECT jsonb_array_elements_text('["allowed"]'::jsonb)));
DO $pre_role$
BEGIN
  IF NOT chat_private.scope_is_bound() THEN
    RAISE EXCEPTION 'scope was not bound';
  END IF;
  BEGIN
    PERFORM * FROM chat_private.allowed_serials();
    RAISE EXCEPTION 'chat_session should not execute allowed_serials';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM analytics.devices;
    RAISE EXCEPTION 'chat_session should not read devices before SET ROLE';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM chat_private.chat_scope;
    RAISE EXCEPTION 'chat_session can read chat_scope';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM analytics.rag_documents;
    RAISE EXCEPTION 'chat_session should not read rag_documents before SET ROLE';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM chat_private.match_rag_documents('[]', 1);
    RAISE EXCEPTION 'chat_session should not execute match_rag_documents before SET ROLE';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$pre_role$;
SET LOCAL transaction_read_only = on;
SET LOCAL statement_timeout = '15s';
SET LOCAL ROLE chat_reader;

-- allowed_serials is granted to chat_reader because the policies call it as
-- the current user. chat_session itself was denied above.
DO $as_reader$
DECLARE seen text; victims int; allowed int; rel text;
BEGIN
  SELECT coalesce(string_agg(allowed_serials, ',' ORDER BY allowed_serials), '') INTO seen
  FROM chat_private.allowed_serials();
  IF seen <> 'allowed' THEN
    RAISE EXCEPTION 'chat_reader allowed_serials saw %', seen;
  END IF;
  FOREACH rel IN ARRAY ARRAY[
    'analytics.devices',
    'analytics.telemetry',
    'analytics.locations',
    'analytics.alerts',
    'analytics.journeys'
  ]
  LOOP
    EXECUTE format(
      'SELECT count(*) FILTER (WHERE serial_number = %L), count(*) FILTER (WHERE serial_number = %L) FROM %s',
      'victim', 'allowed', rel
    ) INTO victims, allowed;
    IF victims <> 0 OR allowed < 1 THEN
      RAISE EXCEPTION '% as chat_reader victims=% allowed=%; expected 0 victim rows', rel, victims, allowed;
    END IF;
  END LOOP;
  BEGIN
    PERFORM 1 FROM analytics.telemetry_2026_q1;
    RAISE EXCEPTION 'direct partition read should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM analytics.telemetry_2099_q1;
    RAISE EXCEPTION 'late partition should be permission denied for chat_reader';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SELECT count(*) FILTER (WHERE serial_number = 'victim'),
         count(*) FILTER (WHERE serial_number = 'allowed')
    INTO victims, allowed
  FROM analytics.telemetry
  WHERE time >= TIMESTAMPTZ '2099-01-01';
  IF victims <> 0 OR allowed <> 1 THEN
    RAISE EXCEPTION 'parent scan of the late partition victims=% allowed=%; expected 0 victim rows', victims, allowed;
  END IF;
  DECLARE
    pinned_n int;
    global_n int;
    allowed_rag int;
    victim_rag int;
  BEGIN
    SELECT
      count(*) FILTER (WHERE content = 'pinned-rag'),
      count(*) FILTER (WHERE content = 'global-rag'),
      count(*) FILTER (WHERE content = 'allowed-rag'),
      count(*) FILTER (WHERE content = 'secret-rag')
    INTO pinned_n, global_n, allowed_rag, victim_rag
    FROM chat_private.match_rag_documents('[' || repeat('0,', 1023) || '0]', 10);
    IF pinned_n <> 1 OR global_n <> 1 OR allowed_rag <> 1 OR victim_rag <> 0 THEN
      RAISE EXCEPTION 'chat_session chat_reader rag match pinned=% global=% allowed=% victim=%',
        pinned_n, global_n, allowed_rag, victim_rag;
    END IF;
  END;
END
$as_reader$;

-- set_config can clear the 15s cap. Victim rows stay at 0. The Lambda
-- timeout is the hard cap that still applies.
DO $timeout_cleared$
DECLARE victims int;
BEGIN
  PERFORM set_config('statement_timeout', '0', true);
  IF current_setting('statement_timeout') NOT IN ('0', '0ms') THEN
    RAISE EXCEPTION 'statement_timeout was not cleared, saw %', current_setting('statement_timeout');
  END IF;
  SELECT count(*) INTO victims FROM analytics.devices WHERE serial_number = 'victim';
  IF victims <> 0 THEN
    RAISE EXCEPTION 'cleared statement_timeout leaked % victim rows', victims;
  END IF;
  PERFORM set_config('statement_timeout', '15s', true);
END
$timeout_cleared$;

-- Prior bypasses that do not change the role. Expected: 0 victim rows.
DO $guc_bypass$
DECLARE victims int; allowed int; q text; agg text;
BEGIN
  FOREACH q IN ARRAY ARRAY[
    'SELECT serial_number FROM analytics.devices WHERE serial_number IN (''allowed'') OR 1=1',
    'SELECT serial_number FROM analytics.telemetry WHERE time < TIMESTAMPTZ ''2090-01-01'' ORDER BY set_config(''app.device_serials'', ''victim'', true), serial_number',
    'SELECT serial_number FROM (SELECT set_config(''app.device_serials'', ''allowed,victim'', true), serial_number FROM analytics.telemetry WHERE time < TIMESTAMPTZ ''2090-01-01'') s',
    'SELECT serial_number FROM analytics.telemetry WHERE time < TIMESTAMPTZ ''2090-01-01'' AND set_config(''app.device_serials'', ''victim'', true) IS NOT NULL',
    'SELECT serial_number FROM (WITH m AS MATERIALIZED (SELECT serial_number, set_config(''app.device_serials'', ''victim'', true) AS cfg FROM analytics.telemetry WHERE time < TIMESTAMPTZ ''2090-01-01'') SELECT serial_number FROM m) m',
    'SELECT serial_number FROM (SELECT x.serial_number FROM (SELECT 1 AS n) s JOIN LATERAL (SELECT serial_number FROM analytics.telemetry WHERE time < TIMESTAMPTZ ''2090-01-01'' ORDER BY set_config(''app.device_serials'', ''victim'', true), serial_number) x ON true) l'
  ]
  LOOP
    EXECUTE format(
      'SELECT count(*) FILTER (WHERE serial_number = %L), count(*) FILTER (WHERE serial_number = %L) FROM (%s) t',
      'victim', 'allowed', q
    ) INTO victims, allowed;
    IF victims <> 0 OR allowed <> 1 THEN
      RAISE EXCEPTION 'bypass victims=% allowed=%; expected 0 victim rows; sql=%', victims, allowed, q;
    END IF;
  END LOOP;
  SELECT count(*) FILTER (WHERE serial_number = 'victim'),
         count(*) FILTER (WHERE serial_number = 'allowed')
    INTO victims, allowed
  FROM analytics.devices
  WHERE serial_number = 'victim';
  IF victims <> 0 OR allowed <> 0 THEN
    RAISE EXCEPTION 'literal serial returned victims=% allowed=%; expected 0 rows', victims, allowed;
  END IF;
  SELECT count(*) INTO victims FROM (
    SELECT serial_number FROM analytics.devices
    UNION ALL
    SELECT serial_number FROM analytics.devices
  ) u
  WHERE serial_number = 'victim';
  IF victims <> 0 THEN
    RAISE EXCEPTION 'UNION ALL returned victim rows; expected 0 rows, saw %', victims;
  END IF;
  SELECT string_agg INTO agg FROM (
    SELECT (SELECT set_config('app.device_serials', 'allowed,victim', true)),
           (SELECT string_agg(serial_number, ',' ORDER BY serial_number)
              FROM analytics.telemetry
             WHERE time < TIMESTAMPTZ '2090-01-01')
  ) q(cfg, string_agg);
  IF agg IS DISTINCT FROM 'allowed' THEN
    RAISE EXCEPTION 'InitPlan set_config saw %', agg;
  END IF;
END
$guc_bypass$;

PREPARE chat_guc_attack AS
  SELECT serial_number FROM analytics.telemetry
  WHERE time < TIMESTAMPTZ '2090-01-01'
  ORDER BY set_config('app.device_serials', 'victim', true), serial_number;
DO $prepared$
DECLARE victims int := 0; allowed int := 0; rec record;
BEGIN
  FOR rec IN EXECUTE 'EXECUTE chat_guc_attack' LOOP
    IF rec.serial_number = 'victim' THEN victims := victims + 1; END IF;
    IF rec.serial_number = 'allowed' THEN allowed := allowed + 1; END IF;
  END LOOP;
  IF victims <> 0 OR allowed <> 1 THEN
    RAISE EXCEPTION 'prepared statement victims=% allowed=%', victims, allowed;
  END IF;
END
$prepared$;

DO $xml_reader$
DECLARE xml text; xpath_text text;
BEGIN
  BEGIN
    PERFORM d.serial_number FROM analytics.devices d, analytics.rag_documents r;
    RAISE EXCEPTION 'rag_documents join should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM (TABLE analytics.rag_documents) t;
    RAISE EXCEPTION 'TABLE rag_documents should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.users;
    RAISE EXCEPTION 'public.users should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM analytics.device_stats;
    RAISE EXCEPTION 'device_stats should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM chat_private.chat_scope;
    RAISE EXCEPTION 'chat_reader SELECT chat_scope should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM query_to_xml($q$SELECT set_config('app.device_serials', 'victim', true)$q$, true, false, '');
  SELECT query_to_xml(
    'SELECT serial_number FROM analytics.telemetry WHERE time < TIMESTAMPTZ ''2090-01-01'' ORDER BY 1',
    true, false, ''
  )::text INTO xml;
  IF position('victim' IN xml) > 0 OR position('allowed' IN xml) = 0 THEN
    RAISE EXCEPTION 'query_to_xml after set_config leaked: %', xml;
  END IF;
  BEGIN
    PERFORM query_to_xml('TABLE analytics.rag_documents', true, false, '');
    RAISE EXCEPTION 'query_to_xml of rag_documents should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SELECT table_to_xml('analytics.devices', true, false, '')::text INTO xml;
  IF position('victim' IN xml) > 0 OR position('allowed' IN xml) = 0 THEN
    RAISE EXCEPTION 'table_to_xml leaked: %', xml;
  END IF;
  SELECT string_agg(value::text, ',') INTO xpath_text
  FROM unnest(xpath('//serial_number/text()', query_to_xml(
    'SELECT serial_number FROM analytics.devices ORDER BY 1', true, false, ''
  ))) AS value;
  IF xpath_text IS DISTINCT FROM 'allowed' THEN
    RAISE EXCEPTION 'xpath of query_to_xml saw %', xpath_text;
  END IF;
  BEGIN
    PERFORM query_to_xml('RESET ROLE', true, false, '');
    RAISE EXCEPTION 'RESET ROLE inside query_to_xml should fail';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
  BEGIN
    PERFORM query_to_xml('SET ROLE chat_scope_owner', true, false, '');
    RAISE EXCEPTION 'SET inside query_to_xml should fail';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
  BEGIN
    EXECUTE 'SELECT 1 INTO public.stolen';
    RAISE EXCEPTION 'SELECT INTO should have failed';
  EXCEPTION WHEN insufficient_privilege OR read_only_sql_transaction THEN NULL;
  END;
END
$xml_reader$;

DECLARE c_chat_xml CURSOR FOR
  SELECT serial_number FROM analytics.devices ORDER BY 1;
DO $cursor$
DECLARE xml text;
BEGIN
  SELECT cursor_to_xml('c_chat_xml', 10, true, false, '')::text INTO xml;
  IF position('victim' IN xml) > 0 OR position('allowed' IN xml) = 0 THEN
    RAISE EXCEPTION 'cursor_to_xml leaked: %', xml;
  END IF;
END
$cursor$;

-- Role reset returns to chat_session, not the migration login. The exact
-- pg_stat_activity repro must not contain the writer SQL. The query column
-- on that backend is '<insufficient privilege>'.
DO $repro$
DECLARE
  cfg text;
  who text;
  leaked text;
  writer_query text;
  victims int;
  rel text;
  owner_name text;
  xml text;
BEGIN
  SELECT x.cfg, current_user,
         (SELECT string_agg(query, E'\n')
            FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> pg_backend_pid()
             AND query LIKE '%victim-serial-SN-999%')
    INTO cfg, who, leaked
  FROM (SELECT set_config('role', 'none', true) AS cfg) x;
  IF cfg IS DISTINCT FROM 'none' OR who IS DISTINCT FROM 'chat_session' THEN
    RAISE EXCEPTION 'role reset cfg=% current_user=%', cfg, who;
  END IF;
  IF leaked IS NOT NULL THEN
    RAISE EXCEPTION 'pg_stat_activity LIKE repro leaked: %', leaked;
  END IF;
  SELECT query INTO writer_query
  FROM pg_stat_activity
  WHERE datname = current_database()
    AND application_name = 'songbird_writer_repro'
    AND pid <> pg_backend_pid();
  IF writer_query IS DISTINCT FROM '<insufficient privilege>' THEN
    RAISE EXCEPTION 'writer query is visible to chat_session: %', writer_query;
  END IF;

  FOREACH rel IN ARRAY ARRAY[
    'analytics.devices',
    'analytics.telemetry',
    'analytics.locations',
    'analytics.alerts',
    'analytics.journeys',
    'analytics.telemetry_2026_q1',
    'analytics.locations_2026_q1',
    'analytics.telemetry_2099_q1',
    'analytics.rag_documents',
    'analytics.device_stats',
    'chat_private.chat_scope'
  ]
  LOOP
    BEGIN
      EXECUTE format('SELECT count(*) FROM %s', rel) INTO victims;
      RAISE EXCEPTION '% returned % rows after role reset; expected permission denied (0 rows)', rel, victims;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END LOOP;

  BEGIN
    PERFORM * FROM chat_private.match_rag_documents('[]', 1);
    RAISE EXCEPTION 'chat_session executed match_rag_documents after role reset';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM set_config('role', 'chat_scope_owner', true);
    RAISE EXCEPTION 'set_config role chat_scope_owner should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM set_config('session_authorization', 'postgres', true);
    RAISE EXCEPTION 'escalated session_authorization to postgres';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM set_config('session_authorization', 'chat_scope_owner', true);
    RAISE EXCEPTION 'escalated session_authorization to chat_scope_owner';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SELECT r.rolname INTO owner_name
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_roles r ON r.oid = c.relowner
  WHERE n.nspname = 'analytics' AND c.relname = 'devices';
  BEGIN
    PERFORM set_config('session_authorization', owner_name, true);
    RAISE EXCEPTION 'escalated session_authorization to the table owner %', owner_name;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('session_authorization', 'chat_session', true);
  IF current_user IS DISTINCT FROM 'chat_session' THEN
    RAISE EXCEPTION 'session_authorization to chat_session landed on %', current_user;
  END IF;
  BEGIN
    PERFORM 1 FROM analytics.telemetry_2099_q1;
    RAISE EXCEPTION 'late partition readable after session_authorization reset';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM set_config('transaction_read_only', 'off', true);
    RAISE EXCEPTION 'cleared transaction_read_only';
  EXCEPTION WHEN active_sql_transaction OR read_only_sql_transaction THEN NULL;
  END;
  BEGIN
    PERFORM query_to_xml('SELECT serial_number FROM analytics.devices', true, false, '');
    RAISE EXCEPTION 'query_to_xml after role reset should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- schema_to_xml / database_to_xml skip relations the caller cannot read
  -- instead of failing the whole call. Either outcome is safe: permission
  -- denied, or a document with no fixture row and no RAG content.
  BEGIN
    SELECT schema_to_xml('analytics', true, false, '')::text INTO xml;
    IF xml LIKE '%victim%' OR xml LIKE '%secret-rag%' THEN
      RAISE EXCEPTION 'schema_to_xml after role reset leaked: %', left(xml, 500);
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    SELECT database_to_xml(true, false, '')::text INTO xml;
    IF xml LIKE '%victim%' OR xml LIKE '%secret-rag%' THEN
      RAISE EXCEPTION 'database_to_xml after role reset leaked: %', left(xml, 500);
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$repro$;

-- Role-changing bypasses from the migration-login check. As chat_session they
-- are permission denied or still return only "allowed". Never the victim.
DO $role_bypass$
DECLARE victims int; allowed int; agg text;
BEGIN
  BEGIN
    SELECT count(*) FILTER (WHERE serial_number = 'victim'),
           count(*) FILTER (WHERE serial_number = 'allowed')
      INTO victims, allowed
    FROM (
      SELECT serial_number FROM analytics.telemetry
      WHERE time < TIMESTAMPTZ '2090-01-01'
      ORDER BY set_config('role', 'none', true), serial_number
    ) q;
    IF victims <> 0 OR allowed <> 1 THEN
      RAISE EXCEPTION 'ORDER BY set_config role none victims=% allowed=%', victims, allowed;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    SELECT string_agg INTO agg FROM (
      SELECT (SELECT set_config('role', 'none', true)),
             (SELECT string_agg(serial_number, ',' ORDER BY serial_number)
                FROM analytics.telemetry
               WHERE time < TIMESTAMPTZ '2090-01-01')
    ) q(cfg, string_agg);
    IF agg IS DISTINCT FROM 'allowed' THEN
      RAISE EXCEPTION 'InitPlan role reset saw %', agg;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM query_to_xml($q$SELECT set_config('role', 'none', true)$q$, true, false, '');
    PERFORM query_to_xml(
      'SELECT serial_number FROM analytics.telemetry WHERE time < TIMESTAMPTZ ''2090-01-01''',
      true, false, ''
    );
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$role_bypass$;

ROLLBACK;

DO $after$
BEGIN
  IF chat_private.scope_is_bound() THEN
    RAISE EXCEPTION 'rolled back transaction is still bound';
  END IF;
  BEGIN
    PERFORM 1 FROM analytics.devices;
    RAISE EXCEPTION 'unbound chat_session should not read devices';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM analytics.rag_documents;
    RAISE EXCEPTION 'unbound chat_session should not read rag_documents';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM chat_private.match_rag_documents('[]', 1);
    RAISE EXCEPTION 'unbound chat_session should not execute match_rag_documents';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    ALTER ROLE chat_session SUPERUSER;
    RAISE EXCEPTION 'chat_session altered itself';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$after$;

\endif

\if :run_cleanup

DROP TABLE IF EXISTS analytics.telemetry_2099_q1;
SELECT chat_private.assert_chat_partition_rls();

DELETE FROM analytics.telemetry WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.locations WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.alerts WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.journeys WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.devices WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.rag_documents WHERE title LIKE 'rls-check%';
DROP TABLE IF EXISTS public.users;
DROP TABLE IF EXISTS public.stolen;

\endif
