-- PostgreSQL 16 check for the analytics chat scope boundary.
--
-- Apply the real init-schema statements first (scripts/run-chat-reader-rls-check.sh).
-- This file does not recreate policies. It inserts fixture rows, runs the
-- bypasses, and deletes the fixtures. It refuses to run unless the database
-- is named songbird_rls_check, and it must run as a non-superuser: the
-- cluster master is not a superuser, and a superuser session can
-- set_config('session_authorization') back to itself.
--
--   psql -d songbird_rls_check -v ON_ERROR_STOP=1 -f scripts/chat-reader-rls-check.sql
--
-- Expected results are asserted below. "0 rows" means the victim serial is
-- absent. "permission denied" means insufficient_privilege.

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

DROP TABLE IF EXISTS public.users;
DROP TABLE IF EXISTS public.stolen;
CREATE TABLE public.users (id int, email text);
INSERT INTO public.users VALUES (1, 'admin@example.com');

DELETE FROM analytics.telemetry WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.locations WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.alerts WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.journeys WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.devices WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.rag_documents WHERE title = 'rls-check';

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
INSERT INTO analytics.rag_documents (doc_type, title, content) VALUES
  ('test', 'rls-check', 'secret-rag');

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
    RAISE EXCEPTION 'rag_documents visible after role reset';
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

DELETE FROM analytics.telemetry WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.locations WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.alerts WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.journeys WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.devices WHERE serial_number IN ('allowed', 'victim');
DELETE FROM analytics.rag_documents WHERE title = 'rls-check';
DROP TABLE IF EXISTS public.users;
DROP TABLE IF EXISTS public.stolen;

DO $check$
BEGIN
  IF pg_has_role(current_user, 'chat_scope_owner', 'SET') THEN
    RAISE EXCEPTION 'plant helper left SET on chat_scope_owner';
  END IF;
END
$check$;
