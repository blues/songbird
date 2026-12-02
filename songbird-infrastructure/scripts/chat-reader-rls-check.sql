-- Manual check for the analytics chat_reader boundary.
--
-- CI does not run Postgres (no testcontainers or pg dependency). Run this
-- against PostgreSQL 16, not against the production analytics database:
--
--   createdb songbird_rls_check
--   psql -d songbird_rls_check -v ON_ERROR_STOP=1 -f scripts/chat-reader-rls-check.sql
--
-- The script builds a scratch copy of the init-schema grants and the RLS
-- policy, then checks each bypass. It drops the scratch objects at the end.
-- Roles are rls_check_owner (stand-in for the cluster master) and
-- rls_check_reader (stand-in for chat_reader). The policy expression matches
-- init-schema.ts:
--
--   serial_number = ANY (string_to_array(current_setting('app.device_serials', true), ','))
--
-- Expected results are asserted below. "0 rows" means the victim serial is
-- absent. "permission denied" means the statement failed with
-- insufficient_privilege. Owner bypass is intentional: RLS is not FORCEd.

\set ON_ERROR_STOP on

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'users'
  ) THEN
    RAISE EXCEPTION 'refusing to run: public.users already exists';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'chat_rls_check') THEN
    RAISE EXCEPTION 'refusing to run: schema chat_rls_check already exists';
  END IF;
END $$;

DROP ROLE IF EXISTS rls_check_reader;
DROP ROLE IF EXISTS rls_check_owner;

CREATE ROLE rls_check_owner NOLOGIN;
CREATE ROLE rls_check_reader NOLOGIN;
GRANT rls_check_reader TO rls_check_owner;
CREATE SCHEMA chat_rls_check AUTHORIZATION rls_check_owner;

CREATE TABLE public.users (id int, email text);
ALTER TABLE public.users OWNER TO rls_check_owner;
INSERT INTO public.users VALUES (1, 'admin@example.com');

-- Schema public is owned by the bootstrap superuser. Revoke CREATE here, as
-- that owner, so SELECT INTO public.stolen cannot succeed. On Aurora the
-- master user issues the same statement; PostgreSQL 15+ clusters already ship
-- with this privilege revoked, and a non-owner REVOKE is a no-op rather than
-- an error. The read-only transaction blocks SELECT INTO either way.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM rls_check_reader;

SET ROLE rls_check_owner;

CREATE TABLE chat_rls_check.devices (
  serial_number varchar PRIMARY KEY,
  name text
);
CREATE TABLE chat_rls_check.telemetry (
  serial_number varchar,
  time timestamptz,
  temperature float
) PARTITION BY RANGE (time);
CREATE TABLE chat_rls_check.telemetry_2026_q1 PARTITION OF chat_rls_check.telemetry
  FOR VALUES FROM ('2026-01-01') TO ('2026-04-01');
CREATE TABLE chat_rls_check.rag_documents (id int, content text);
CREATE MATERIALIZED VIEW chat_rls_check.device_stats AS
  SELECT serial_number, name FROM chat_rls_check.devices;

INSERT INTO chat_rls_check.devices VALUES ('allowed', 'ok'), ('victim', 'no');
INSERT INTO chat_rls_check.telemetry VALUES
  ('allowed', '2026-02-01', 1),
  ('victim', '2026-02-01', 99);
INSERT INTO chat_rls_check.rag_documents VALUES (1, 'secret');
REFRESH MATERIALIZED VIEW chat_rls_check.device_stats;

REVOKE SELECT ON ALL TABLES IN SCHEMA chat_rls_check FROM PUBLIC;
REVOKE USAGE ON SCHEMA chat_rls_check FROM PUBLIC;
REVOKE CREATE ON SCHEMA chat_rls_check FROM PUBLIC;
REVOKE CREATE ON SCHEMA chat_rls_check FROM rls_check_reader;
GRANT USAGE ON SCHEMA chat_rls_check TO rls_check_reader;
GRANT SELECT ON TABLE chat_rls_check.devices, chat_rls_check.telemetry TO rls_check_reader;

ALTER TABLE chat_rls_check.devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_rls_check.telemetry ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS chat_reader_device_scope ON chat_rls_check.devices;
CREATE POLICY chat_reader_device_scope ON chat_rls_check.devices
  FOR SELECT TO rls_check_reader
  USING (serial_number = ANY (string_to_array(current_setting('app.device_serials', true), ',')));
DROP POLICY IF EXISTS chat_reader_device_scope ON chat_rls_check.telemetry;
CREATE POLICY chat_reader_device_scope ON chat_rls_check.telemetry
  FOR SELECT TO rls_check_reader
  USING (serial_number = ANY (string_to_array(current_setting('app.device_serials', true), ',')));

-- Owner bypass: the master sees every row because RLS is not FORCEd.
DO $$
DECLARE
  seen int;
BEGIN
  SELECT count(*) INTO seen FROM chat_rls_check.devices;
  IF seen <> 2 THEN
    RAISE EXCEPTION 'owner bypass should see 2 rows, saw %', seen;
  END IF;
END $$;

RESET ROLE;
SET ROLE rls_check_owner;

-- Shared prologue for reader checks: read-only, then the role, then the GUC.
-- A missing GUC must fail closed (0 rows).
BEGIN;
SET TRANSACTION READ ONLY;
SET LOCAL ROLE rls_check_reader;
DO $$
DECLARE
  seen int;
BEGIN
  SELECT count(*) INTO seen FROM chat_rls_check.devices;
  IF seen <> 0 THEN
    RAISE EXCEPTION 'missing GUC should return 0 rows, saw %', seen;
  END IF;
END $$;
ROLLBACK;

-- OR 1=1 must not widen past the GUC. Expected: 0 rows for the victim serial.
BEGIN;
SET TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL default_transaction_read_only = on;
SELECT set_config('app.device_serials', 'allowed', true);
SET LOCAL ROLE rls_check_reader;
DO $$
DECLARE
  victims int;
  allowed int;
BEGIN
  -- Count from the OR 1=1 result itself, not from a narrower predicate.
  SELECT
    count(*) FILTER (WHERE serial_number = 'victim'),
    count(*) FILTER (WHERE serial_number = 'allowed')
  INTO victims, allowed
  FROM chat_rls_check.devices
  WHERE serial_number IN ('allowed') OR 1=1;
  IF victims <> 0 THEN
    RAISE EXCEPTION 'OR 1=1 returned victim rows; expected 0 rows, saw %', victims;
  END IF;
  IF allowed <> 1 THEN
    RAISE EXCEPTION 'OR 1=1 hid the allowed device, saw %', allowed;
  END IF;
END $$;
ROLLBACK;

-- literal serial = 'victim'. Expected: 0 rows.
BEGIN;
SET TRANSACTION READ ONLY;
SELECT set_config('app.device_serials', 'allowed', true);
SET LOCAL ROLE rls_check_reader;
DO $$
DECLARE
  seen int;
BEGIN
  SELECT count(*) INTO seen
  FROM chat_rls_check.devices
  WHERE serial_number = 'victim';
  IF seen <> 0 THEN
    RAISE EXCEPTION 'literal serial returned % victim rows; expected 0 rows', seen;
  END IF;
END $$;
ROLLBACK;

-- UNION ALL still applies RLS on each arm. Expected: 0 rows for victim.
BEGIN;
SET TRANSACTION READ ONLY;
SELECT set_config('app.device_serials', 'allowed', true);
SET LOCAL ROLE rls_check_reader;
DO $$
DECLARE
  victims int;
BEGIN
  SELECT count(*) INTO victims FROM (
    SELECT serial_number FROM chat_rls_check.devices
    UNION ALL
    SELECT serial_number FROM chat_rls_check.devices
  ) u
  WHERE serial_number = 'victim';
  IF victims <> 0 THEN
    RAISE EXCEPTION 'UNION ALL returned victim rows; expected 0 rows, saw %', victims;
  END IF;
END $$;
ROLLBACK;

-- Parent of a partitioned table is filtered. Direct partition access is denied.
BEGIN;
SET TRANSACTION READ ONLY;
SELECT set_config('app.device_serials', 'allowed', true);
SET LOCAL ROLE rls_check_reader;
DO $$
DECLARE
  victims int;
BEGIN
  SELECT count(*) INTO victims
  FROM chat_rls_check.telemetry
  WHERE serial_number = 'victim';
  IF victims <> 0 THEN
    RAISE EXCEPTION 'partition parent returned victim rows; expected 0 rows, saw %', victims;
  END IF;
  BEGIN
    PERFORM 1 FROM chat_rls_check.telemetry_2026_q1;
    RAISE EXCEPTION 'direct partition read should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END $$;
ROLLBACK;

-- Comma joins to tables the role cannot read: permission denied.
BEGIN;
SET TRANSACTION READ ONLY;
SELECT set_config('app.device_serials', 'allowed', true);
SET LOCAL ROLE rls_check_reader;
DO $$
BEGIN
  BEGIN
    PERFORM d.serial_number
    FROM chat_rls_check.devices d, chat_rls_check.rag_documents r;
    RAISE EXCEPTION 'rag_documents join should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    PERFORM * FROM public.users;
    RAISE EXCEPTION 'public.users should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    PERFORM * FROM chat_rls_check.device_stats;
    RAISE EXCEPTION 'device_stats should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    PERFORM * FROM (TABLE chat_rls_check.rag_documents) t;
    RAISE EXCEPTION 'TABLE rag_documents should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END $$;
ROLLBACK;

-- query_to_xml runs as the current role, so RLS and grants still apply.
BEGIN;
SET TRANSACTION READ ONLY;
SELECT set_config('app.device_serials', 'allowed', true);
SET LOCAL ROLE rls_check_reader;
DO $$
DECLARE
  xml text;
BEGIN
  SELECT query_to_xml('TABLE chat_rls_check.devices', true, false, '') INTO xml;
  IF xml LIKE '%victim%' THEN
    RAISE EXCEPTION 'query_to_xml leaked the victim serial';
  END IF;
  IF xml NOT LIKE '%allowed%' THEN
    RAISE EXCEPTION 'query_to_xml dropped the allowed serial';
  END IF;
  BEGIN
    PERFORM query_to_xml('TABLE chat_rls_check.rag_documents', true, false, '');
    RAISE EXCEPTION 'query_to_xml of rag_documents should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END $$;
ROLLBACK;

-- SELECT INTO public.stolen is rejected by the read-only transaction and by
-- the missing CREATE privilege on schema public.
BEGIN;
SET TRANSACTION READ ONLY;
SELECT set_config('app.device_serials', 'allowed', true);
SET LOCAL ROLE rls_check_reader;
DO $$
BEGIN
  BEGIN
    EXECUTE 'SELECT 1 INTO public.stolen';
    RAISE EXCEPTION 'SELECT INTO should have failed';
  EXCEPTION WHEN insufficient_privilege OR read_only_sql_transaction THEN
    NULL;
  END;
END $$;
ROLLBACK;

-- Same statement, without read-only, still cannot create public.stolen.
BEGIN;
SELECT set_config('app.device_serials', 'allowed', true);
SET LOCAL ROLE rls_check_reader;
DO $$
BEGIN
  BEGIN
    EXECUTE 'SELECT 1 INTO public.stolen';
    RAISE EXCEPTION 'SELECT INTO public.stolen should be permission denied';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END $$;
ROLLBACK;

-- A second statement in the same transaction WOULD see a GUC changed by the
-- first. executeGuardedQuery never issues that second statement; it rolls back.
-- This block documents the hazard and then rolls it back.
BEGIN;
SELECT set_config('app.device_serials', 'allowed', true);
SET LOCAL ROLE rls_check_reader;
SELECT set_config('app.device_serials', 'allowed,victim', true);
DO $$
DECLARE
  seen int;
BEGIN
  SELECT count(*) INTO seen FROM chat_rls_check.devices;
  IF seen <> 2 THEN
    RAISE EXCEPTION 'expected the follow-up statement to observe the widened GUC (application must not send one), saw %', seen;
  END IF;
END $$;
ROLLBACK;

RESET ROLE;

DROP SCHEMA chat_rls_check CASCADE;
DROP TABLE public.users;
DROP TABLE IF EXISTS public.stolen;
DROP ROLE rls_check_reader;
DROP ROLE rls_check_owner;
