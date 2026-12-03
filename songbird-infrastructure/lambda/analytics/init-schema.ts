/**
 * Aurora Analytics Schema Initialization
 *
 * Creates the analytics schema with partitioned tables for telemetry, locations, and journeys.
 */

import { RDSDataClient, ExecuteStatementCommand, BatchExecuteStatementCommand } from '@aws-sdk/client-rds-data';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { ANALYTICS_SCHEMA_VERSION } from './schema-version';

const rds = new RDSDataClient({});

const CLUSTER_ARN = process.env.CLUSTER_ARN!;
const SECRET_ARN = process.env.SECRET_ARN!;
const DATABASE_NAME = process.env.DATABASE_NAME!;

const SCHEMA_SQL = `
-- Create analytics schema
CREATE SCHEMA IF NOT EXISTS analytics;

-- Devices table (no partitioning needed)
CREATE TABLE IF NOT EXISTS analytics.devices (
  serial_number VARCHAR(100) PRIMARY KEY,
  device_uid VARCHAR(100),
  name VARCHAR(255),
  fleet_name VARCHAR(255),
  fleet_uid VARCHAR(100),
  product_uid VARCHAR(100),
  last_seen BIGINT,
  last_location_lat DOUBLE PRECISION,
  last_location_lon DOUBLE PRECISION,
  status VARCHAR(50),
  voltage DOUBLE PRECISION,
  temperature DOUBLE PRECISION,
  created_at BIGINT,
  updated_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_devices_fleet ON analytics.devices(fleet_uid);
CREATE INDEX IF NOT EXISTS idx_devices_status ON analytics.devices(status);
CREATE INDEX IF NOT EXISTS idx_devices_last_seen ON analytics.devices(last_seen DESC);

-- Telemetry table (partitioned by time)
CREATE TABLE IF NOT EXISTS analytics.telemetry (
  device_uid VARCHAR(100),
  serial_number VARCHAR(100),
  time TIMESTAMP WITH TIME ZONE,
  temperature DOUBLE PRECISION,
  humidity DOUBLE PRECISION,
  pressure DOUBLE PRECISION,
  voltage DOUBLE PRECISION,
  event_type VARCHAR(100),
  milliamp_hours DOUBLE PRECISION,
  mojo_voltage DOUBLE PRECISION,
  PRIMARY KEY (serial_number, time)
) PARTITION BY RANGE (time);

-- Create partitions for telemetry (last 6 months + next 6 months)
CREATE TABLE IF NOT EXISTS analytics.telemetry_2024_q4
  PARTITION OF analytics.telemetry
  FOR VALUES FROM ('2024-10-01') TO ('2025-01-01');

CREATE TABLE IF NOT EXISTS analytics.telemetry_2025_q1
  PARTITION OF analytics.telemetry
  FOR VALUES FROM ('2025-01-01') TO ('2025-04-01');

CREATE TABLE IF NOT EXISTS analytics.telemetry_2025_q2
  PARTITION OF analytics.telemetry
  FOR VALUES FROM ('2025-04-01') TO ('2025-07-01');

CREATE TABLE IF NOT EXISTS analytics.telemetry_2025_q3
  PARTITION OF analytics.telemetry
  FOR VALUES FROM ('2025-07-01') TO ('2025-10-01');

CREATE TABLE IF NOT EXISTS analytics.telemetry_2025_q4
  PARTITION OF analytics.telemetry
  FOR VALUES FROM ('2025-10-01') TO ('2026-01-01');

CREATE TABLE IF NOT EXISTS analytics.telemetry_2026_q1
  PARTITION OF analytics.telemetry
  FOR VALUES FROM ('2026-01-01') TO ('2026-04-01');

CREATE TABLE IF NOT EXISTS analytics.telemetry_2026_q2
  PARTITION OF analytics.telemetry
  FOR VALUES FROM ('2026-04-01') TO ('2026-07-01');

CREATE INDEX IF NOT EXISTS idx_telemetry_device_time ON analytics.telemetry(serial_number, time DESC);
CREATE INDEX IF NOT EXISTS idx_telemetry_event_type ON analytics.telemetry(event_type, time DESC);

-- Locations table (partitioned by time)
CREATE TABLE IF NOT EXISTS analytics.locations (
  device_uid VARCHAR(100),
  serial_number VARCHAR(100),
  time TIMESTAMP WITH TIME ZONE,
  lat DOUBLE PRECISION,
  lon DOUBLE PRECISION,
  source VARCHAR(50),
  journey_id BIGINT,
  PRIMARY KEY (serial_number, time)
) PARTITION BY RANGE (time);

-- Create partitions for locations
CREATE TABLE IF NOT EXISTS analytics.locations_2024_q4
  PARTITION OF analytics.locations
  FOR VALUES FROM ('2024-10-01') TO ('2025-01-01');

CREATE TABLE IF NOT EXISTS analytics.locations_2025_q1
  PARTITION OF analytics.locations
  FOR VALUES FROM ('2025-01-01') TO ('2025-04-01');

CREATE TABLE IF NOT EXISTS analytics.locations_2025_q2
  PARTITION OF analytics.locations
  FOR VALUES FROM ('2025-04-01') TO ('2025-07-01');

CREATE TABLE IF NOT EXISTS analytics.locations_2025_q3
  PARTITION OF analytics.locations
  FOR VALUES FROM ('2025-07-01') TO ('2025-10-01');

CREATE TABLE IF NOT EXISTS analytics.locations_2025_q4
  PARTITION OF analytics.locations
  FOR VALUES FROM ('2025-10-01') TO ('2026-01-01');

CREATE TABLE IF NOT EXISTS analytics.locations_2026_q1
  PARTITION OF analytics.locations
  FOR VALUES FROM ('2026-01-01') TO ('2026-04-01');

CREATE TABLE IF NOT EXISTS analytics.locations_2026_q2
  PARTITION OF analytics.locations
  FOR VALUES FROM ('2026-04-01') TO ('2026-07-01');

CREATE INDEX IF NOT EXISTS idx_locations_device_time ON analytics.locations(serial_number, time DESC);
CREATE INDEX IF NOT EXISTS idx_locations_journey ON analytics.locations(serial_number, journey_id);

-- Alerts table (no partitioning for now - less data)
CREATE TABLE IF NOT EXISTS analytics.alerts (
  alert_id VARCHAR(100) PRIMARY KEY,
  device_uid VARCHAR(100),
  serial_number VARCHAR(100),
  alert_type VARCHAR(100),
  severity VARCHAR(50),
  message TEXT,
  acknowledged BOOLEAN,
  created_at BIGINT,
  acknowledged_at BIGINT,
  acknowledged_by VARCHAR(255)
);

CREATE INDEX IF NOT EXISTS idx_alerts_device ON analytics.alerts(serial_number, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON analytics.alerts(acknowledged, created_at DESC);

-- Journeys table (no partitioning for now)
CREATE TABLE IF NOT EXISTS analytics.journeys (
  device_uid VARCHAR(100),
  serial_number VARCHAR(100),
  journey_id BIGINT,
  start_time BIGINT,
  end_time BIGINT,
  status VARCHAR(50),
  distance_km DOUBLE PRECISION,
  PRIMARY KEY (serial_number, journey_id)
);

CREATE INDEX IF NOT EXISTS idx_journeys_status ON analytics.journeys(status, start_time DESC);
CREATE INDEX IF NOT EXISTS idx_journeys_device_time ON analytics.journeys(serial_number, start_time DESC);

-- pgvector extension for RAG embeddings
CREATE EXTENSION IF NOT EXISTS vector;

-- RAG documents table (schema chunks, few-shot examples, domain knowledge)
CREATE TABLE IF NOT EXISTS analytics.rag_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_type VARCHAR(50) NOT NULL,
  title VARCHAR(255),
  content TEXT NOT NULL,
  embedding vector(1024),
  metadata JSONB,
  pinned BOOLEAN NOT NULL DEFAULT FALSE,
  -- NULL serial_number is global corpus. A value is that device only.
  serial_number VARCHAR(100),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rag_documents_embedding
  ON analytics.rag_documents USING ivfflat (embedding vector_cosine_ops)
  WITH (lists = 50);

CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_documents_title
  ON analytics.rag_documents (title);

-- Materialized view for device stats (for faster queries)
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.device_stats AS
SELECT
  d.serial_number,
  d.name,
  d.fleet_name,
  d.status,
  d.last_seen,
  COUNT(DISTINCT t.time) as telemetry_count,
  COUNT(DISTINCT a.alert_id) as alert_count,
  MAX(t.temperature) as max_temp,
  MIN(t.temperature) as min_temp,
  AVG(t.temperature) as avg_temp
FROM analytics.devices d
LEFT JOIN analytics.telemetry t ON d.serial_number = t.serial_number
  AND t.time > NOW() - INTERVAL '30 days'
LEFT JOIN analytics.alerts a ON d.serial_number = a.serial_number
  AND a.created_at > EXTRACT(EPOCH FROM NOW() - INTERVAL '30 days')
GROUP BY d.serial_number, d.name, d.fleet_name, d.status, d.last_seen;
`;

// Tables the chat role may read. Partitions are intentionally not granted:
// a query through the parent checks the parent privilege and the parent RLS
// policy; naming a partition directly is permission denied.
const CHAT_TABLES = ['devices', 'telemetry', 'locations', 'alerts', 'journeys'] as const;

// Keep this list aligned with the PARTITION OF statements in SCHEMA_SQL.
// A partition created later does not inherit the parent's policy for a query
// that names the partition directly.
const PARTITION_SUFFIXES = [
  '2024_q4', '2025_q1', '2025_q2', '2025_q3', '2025_q4', '2026_q1', '2026_q2',
] as const;

const SCOPED_RELATIONS = [
  ...CHAT_TABLES.map((table) => `analytics.${table}`),
  ...PARTITION_SUFFIXES.flatMap((suffix) => [
    `analytics.telemetry_${suffix}`,
    `analytics.locations_${suffix}`,
  ]),
];

// Tables chat_session must not be able to read directly. device_stats is
// revoked inside the chat_scope_owner block because the master does not own
// it after the first run.
const CHAT_SESSION_REVOKED_TABLES = [
  ...SCOPED_RELATIONS,
  'analytics.rag_documents',
];

/**
 * Device scope for one transaction lives in chat_private.chat_scope, not in a GUC.
 * chat_scope_owner owns that table. The cluster master creates the role, so
 * PostgreSQL 16 records an admin membership with SET FALSE, and the migration
 * revokes the temporary SET grant before it commits. set_config('role') therefore
 * cannot become chat_scope_owner, and chat_reader has no privilege on the table.
 * bind_scope / allowed_serials / scope_is_bound are SECURITY DEFINER and are the
 * only way in.
 *
 * RLS is FORCEd. When this transaction has not inserted a scope row, the
 * permissive policies allow every row, so sync, backfill, RAG, feedback, and
 * seed (connected as the master) keep working. When it has, every role including
 * the table owner sees only those serials. chat_reader also has a RESTRICTIVE
 * policy, so a chat_reader session with no scope row sees nothing. That
 * restrictive policy must not apply to the master: GRANT chat_reader with
 * INHERIT FALSE. INHERIT TRUE would hide every analytics row from the writers.
 *
 * chat_session is the login the chat and rerun Lambdas use. It is not the
 * cluster master, owns no table, and is not a member of the master or
 * chat_scope_owner. It can connect, use the analytics and chat_private
 * schemas, execute bind_scope and scope_is_bound, and SET ROLE chat_reader
 * (INHERIT FALSE). It has no table grants and no execute on allowed_serials:
 * policies call that function as chat_reader, after the role switch.
 * set_config('role','none') therefore returns to a user that cannot read
 * chat tables or other backends' query text. The role is created NOLOGIN.
 * RAG rows are not granted to chat_reader or chat_session. Retrieval is
 * chat_private.match_rag_documents, SECURITY DEFINER, EXECUTE for
 * chat_reader only. NULL serial_number is the global corpus; any other
 * serial is visible only when it is in the bound scope. The function
 * returns no rows unless scope_is_bound(). chat_session cannot call it
 * before SET ROLE or after set_config('role','none').
 * The init handler copies the password out of Secrets Manager afterwards
 * and does not log it. This script never contains that credential.
 * statement_timeout=15s is the login default. A session can still clear it;
 * the Lambda timeout is the hard cap (see guarded-query.ts).
 *
 * Partitions created later with bare CREATE TABLE ... PARTITION OF do not
 * copy FORCE ROW LEVEL SECURITY. An event trigger would install it, but
 * CREATE EVENT TRIGGER requires a PostgreSQL superuser. Aurora's master is
 * rds_superuser (NOSUPERUSER), and CI applies this script as a NOSUPERUSER
 * that has no rds_superuser role. The statement fails with "must be
 * superuser", so it is not the guard. assert_chat_partition_rls() fails the
 * migration instead when any partition of the five chat tables lacks either
 * flag. That runs as the table owner on Aurora and in CI. chat_session still
 * has no grant on a partition this migration did not create, so a direct
 * read is permission denied even when the flags are missing.
 */
function scopedRelationPolicies(relation: string): string {
  return `
ALTER TABLE ${relation} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${relation} FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS chat_reader_device_scope ON ${relation};
CREATE POLICY chat_reader_device_scope ON ${relation}
  AS PERMISSIVE FOR SELECT TO PUBLIC
  USING (
    NOT chat_private.scope_is_bound()
    OR serial_number IN (SELECT chat_private.allowed_serials())
  );
DROP POLICY IF EXISTS chat_reader_must_match_scope ON ${relation};
CREATE POLICY chat_reader_must_match_scope ON ${relation}
  AS RESTRICTIVE FOR SELECT TO chat_reader
  USING (
    chat_private.scope_is_bound()
    AND serial_number IN (SELECT chat_private.allowed_serials())
  );
DROP POLICY IF EXISTS chat_reader_device_insert ON ${relation};
CREATE POLICY chat_reader_device_insert ON ${relation}
  AS PERMISSIVE FOR INSERT TO PUBLIC
  WITH CHECK (NOT chat_private.scope_is_bound());
DROP POLICY IF EXISTS chat_reader_device_update ON ${relation};
CREATE POLICY chat_reader_device_update ON ${relation}
  AS PERMISSIVE FOR UPDATE TO PUBLIC
  USING (NOT chat_private.scope_is_bound())
  WITH CHECK (NOT chat_private.scope_is_bound());
DROP POLICY IF EXISTS chat_reader_device_delete ON ${relation};
CREATE POLICY chat_reader_device_delete ON ${relation}
  AS PERMISSIVE FOR DELETE TO PUBLIC
  USING (NOT chat_private.scope_is_bound());
`;
}

const CHAT_READER_SQL = `
DO $chat_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'chat_reader') THEN
    CREATE ROLE chat_reader NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'chat_scope_owner') THEN
    CREATE ROLE chat_scope_owner NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'chat_session') THEN
    CREATE ROLE chat_session NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$chat_role$;

ALTER ROLE chat_reader NOLOGIN;
ALTER ROLE chat_scope_owner NOLOGIN;
-- NOSUPERUSER and NOBYPASSRLS are fixed at CREATE ROLE. Repeating them in
-- ALTER ROLE requires a PostgreSQL superuser, which the Aurora master is
-- not, so a later run would fail the migration.
ALTER ROLE chat_session NOCREATEDB NOCREATEROLE NOINHERIT;
ALTER ROLE chat_session SET statement_timeout = '15s';
GRANT chat_reader TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
GRANT chat_reader TO chat_session WITH INHERIT FALSE, SET TRUE;

REVOKE USAGE ON SCHEMA analytics FROM PUBLIC;
REVOKE CREATE ON SCHEMA analytics FROM PUBLIC;
REVOKE CREATE ON SCHEMA analytics FROM chat_reader;
DO $revoke_public$
DECLARE
  rel record;
BEGIN
  -- Not ALL TABLES: device_stats belongs to chat_scope_owner after the first
  -- run, and revoking on it as the master is permission denied.
  FOR rel IN
    SELECT c.oid::regclass AS name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'analytics'
      AND c.relkind IN ('r', 'p', 'm', 'v')
      AND c.relowner = CURRENT_USER::regrole
  LOOP
    EXECUTE format('REVOKE SELECT ON %s FROM PUBLIC', rel.name);
  END LOOP;
END
$revoke_public$;
ALTER DEFAULT PRIVILEGES IN SCHEMA analytics REVOKE SELECT ON TABLES FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM chat_reader;
GRANT USAGE ON SCHEMA analytics TO chat_reader;
GRANT SELECT ON TABLE ${CHAT_TABLES.map((table) => `analytics.${table}`).join(', ')} TO chat_reader;

-- Existing clusters created the table before this column existed.
ALTER TABLE analytics.rag_documents ADD COLUMN IF NOT EXISTS serial_number VARCHAR(100);

DO $migrate$
BEGIN
  GRANT chat_scope_owner TO CURRENT_USER WITH SET TRUE, INHERIT FALSE;

  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'chat_private') THEN
    EXECUTE 'CREATE SCHEMA chat_private';
  END IF;
  IF (
    SELECT nspowner FROM pg_namespace WHERE nspname = 'chat_private'
  ) IS DISTINCT FROM 'chat_scope_owner'::regrole THEN
    EXECUTE 'ALTER SCHEMA chat_private OWNER TO chat_scope_owner';
  END IF;
  -- USAGE lets chat_scope_owner revoke leftover grants on device_stats.
  -- CREATE is required only while that role takes ownership of the view.
  EXECUTE 'GRANT USAGE ON SCHEMA analytics TO chat_scope_owner';
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'analytics'
      AND c.relname = 'device_stats'
      AND c.relowner IS DISTINCT FROM 'chat_scope_owner'::regrole
  ) THEN
    EXECUTE 'GRANT CREATE ON SCHEMA analytics TO chat_scope_owner';
    EXECUTE 'ALTER MATERIALIZED VIEW analytics.device_stats OWNER TO chat_scope_owner';
    EXECUTE 'REVOKE CREATE ON SCHEMA analytics FROM chat_scope_owner';
  END IF;

  EXECUTE 'SET LOCAL ROLE chat_scope_owner';

  CREATE TABLE IF NOT EXISTS chat_private.chat_scope (
    txid bigint NOT NULL,
    serial_number text NOT NULL,
    PRIMARY KEY (txid, serial_number)
  );

  CREATE OR REPLACE FUNCTION chat_private.bind_scope(serials text[])
  RETURNS void
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = pg_catalog, chat_private
  AS $fn$
    INSERT INTO chat_private.chat_scope (txid, serial_number)
    SELECT txid_current(), s
    FROM unnest(serials) AS s
    WHERE s IS NOT NULL AND length(btrim(s)) > 0
    ON CONFLICT DO NOTHING
  $fn$;

  CREATE OR REPLACE FUNCTION chat_private.allowed_serials()
  RETURNS SETOF text
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, chat_private
  AS $fn$
    SELECT serial_number
    FROM chat_private.chat_scope
    WHERE txid = txid_current()
  $fn$;

  CREATE OR REPLACE FUNCTION chat_private.scope_is_bound()
  RETURNS boolean
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, chat_private
  AS $fn$
    SELECT EXISTS (
      SELECT 1
      FROM chat_private.chat_scope
      WHERE txid = txid_current()
    )
  $fn$;

  -- Retrieval for chat. The vector operator lives in public with pgvector,
  -- and chat_reader has no USAGE on public, so the cast stays in this
  -- function. search_path is pg_catalog only; every reference is qualified.
  -- The function owner is subject to FORCE RLS. The WHERE repeats the
  -- policy so an unbound call returns nothing even though an unbound
  -- table owner can see every row.
  CREATE OR REPLACE FUNCTION chat_private.match_rag_documents(query_embedding text, match_limit integer)
  RETURNS TABLE (
    title text,
    content text,
    doc_type text,
    similarity double precision,
    pinned boolean
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog
  AS $ragfn$
    WITH visible AS (
      SELECT
        d.title,
        d.content,
        d.doc_type,
        d.embedding,
        d.pinned
      FROM analytics.rag_documents AS d
      WHERE chat_private.scope_is_bound()
        AND (
          d.serial_number IS NULL
          OR d.serial_number IN (SELECT chat_private.allowed_serials())
        )
    ),
    pinned_docs AS (
      SELECT
        title,
        content,
        doc_type,
        1::double precision AS similarity,
        TRUE AS pinned,
        0 AS sort_group
      FROM visible
      WHERE pinned
    ),
    similar_docs AS (
      SELECT
        title,
        content,
        doc_type,
        (1 - (embedding OPERATOR(public.<=>) CAST(query_embedding AS public.vector)))::double precision AS similarity,
        FALSE AS pinned,
        1 AS sort_group
      FROM visible
      WHERE embedding IS NOT NULL
        AND NOT pinned
      ORDER BY embedding OPERATOR(public.<=>) CAST(query_embedding AS public.vector)
      LIMIT GREATEST(COALESCE(match_limit, 0), 0)
    )
    SELECT title::text, content, doc_type::text, similarity, pinned
    FROM (
      SELECT * FROM pinned_docs
      UNION ALL
      SELECT * FROM similar_docs
    ) docs
    ORDER BY sort_group, similarity DESC, doc_type, title
  $ragfn$;

  REVOKE ALL ON SCHEMA chat_private FROM PUBLIC;
  REVOKE ALL ON TABLE chat_private.chat_scope FROM PUBLIC;
  REVOKE ALL ON FUNCTION chat_private.bind_scope(text[]) FROM PUBLIC;
  REVOKE ALL ON FUNCTION chat_private.allowed_serials() FROM PUBLIC;
  REVOKE ALL ON FUNCTION chat_private.scope_is_bound() FROM PUBLIC;
  REVOKE ALL ON FUNCTION chat_private.match_rag_documents(text, integer) FROM PUBLIC;
  REVOKE ALL ON FUNCTION chat_private.match_rag_documents(text, integer) FROM chat_session;
  REVOKE ALL ON FUNCTION chat_private.match_rag_documents(text, integer) FROM SESSION_USER;
  GRANT EXECUTE ON FUNCTION chat_private.match_rag_documents(text, integer) TO chat_reader;
  REVOKE ALL ON analytics.device_stats FROM PUBLIC;
  REVOKE ALL ON analytics.device_stats FROM chat_reader;
  REVOKE ALL ON analytics.device_stats FROM SESSION_USER;
  GRANT USAGE ON SCHEMA chat_private TO chat_reader;
  GRANT USAGE ON SCHEMA chat_private TO SESSION_USER;
  GRANT USAGE ON SCHEMA chat_private TO chat_session;
  GRANT EXECUTE ON FUNCTION chat_private.bind_scope(text[]) TO SESSION_USER;
  GRANT EXECUTE ON FUNCTION chat_private.bind_scope(text[]) TO chat_session;
  GRANT EXECUTE ON FUNCTION chat_private.allowed_serials() TO chat_reader;
  GRANT EXECUTE ON FUNCTION chat_private.allowed_serials() TO SESSION_USER;
  REVOKE ALL ON FUNCTION chat_private.allowed_serials() FROM chat_session;
  GRANT EXECUTE ON FUNCTION chat_private.scope_is_bound() TO chat_reader;
  GRANT EXECUTE ON FUNCTION chat_private.scope_is_bound() TO SESSION_USER;
  GRANT EXECUTE ON FUNCTION chat_private.scope_is_bound() TO chat_session;
  REVOKE ALL ON TABLE chat_private.chat_scope FROM chat_session;
  REVOKE ALL ON analytics.device_stats FROM chat_session;

  CREATE OR REPLACE FUNCTION chat_private.assert_chat_partition_rls()
  RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog
  AS $partfn$
  DECLARE
    missing text;
  BEGIN
    /*
      Bare CREATE TABLE ... PARTITION OF does not copy relrowsecurity or
      relforcerowsecurity. A ddl_command_end trigger could force RLS and
      install the policies, but creating one requires a PostgreSQL
      superuser. Aurora's master is rds_superuser, not a superuser, and
      CI applies this migration as a NOSUPERUSER login on vanilla
      PostgreSQL 16, which has no rds_superuser role. Both fail with
      "must be superuser", so a trigger is not a reliable guard. This
      check fails the migration when any partition of the five chat
      tables lacks either flag. It runs as the table owner.
    */
    SELECT string_agg(child_ns.nspname || '.' || child.relname, ', ' ORDER BY child.relname)
      INTO missing
    FROM pg_catalog.pg_inherits AS inherit
    JOIN pg_catalog.pg_class AS child ON child.oid = inherit.inhrelid
    JOIN pg_catalog.pg_class AS parent ON parent.oid = inherit.inhparent
    JOIN pg_catalog.pg_namespace AS child_ns ON child_ns.oid = child.relnamespace
    JOIN pg_catalog.pg_namespace AS parent_ns ON parent_ns.oid = parent.relnamespace
    WHERE parent_ns.nspname = 'analytics'
      AND parent.relname IN ('devices', 'telemetry', 'locations', 'alerts', 'journeys')
      AND (NOT child.relrowsecurity OR NOT child.relforcerowsecurity);
    IF missing IS NOT NULL THEN
      RAISE EXCEPTION 'chat partitions missing FORCE ROW LEVEL SECURITY: %', missing;
    END IF;
  END
  $partfn$;

  REVOKE ALL ON FUNCTION chat_private.assert_chat_partition_rls() FROM PUBLIC;
  REVOKE ALL ON FUNCTION chat_private.assert_chat_partition_rls() FROM chat_session;
  GRANT EXECUTE ON FUNCTION chat_private.assert_chat_partition_rls() TO SESSION_USER;

  EXECUTE 'RESET ROLE';
  EXECUTE 'REVOKE USAGE ON SCHEMA analytics FROM chat_scope_owner';
  -- Current role is the migration login again. That login has ADMIN on
  -- chat_scope_owner; chat_scope_owner itself does not, so this revoke cannot
  -- run under SET ROLE.
  REVOKE chat_scope_owner FROM chat_session;
  REVOKE chat_scope_owner FROM CURRENT_USER;
END
$migrate$;

-- match_rag_documents runs as chat_scope_owner. The DO block revokes the
-- temporary analytics USAGE used to reassign device_stats. Restore USAGE
-- and SELECT on the one table the function reads. No CREATE. chat_session
-- cannot SET chat_scope_owner.
GRANT USAGE ON SCHEMA analytics TO chat_scope_owner;
GRANT SELECT ON TABLE analytics.rag_documents TO chat_scope_owner;

${SCOPED_RELATIONS.map((relation) => scopedRelationPolicies(relation)).join('\n')}

ALTER TABLE analytics.rag_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics.rag_documents FORCE ROW LEVEL SECURITY;
-- Unbound writers see every row. A bound transaction sees the global corpus
-- (NULL serial_number) and rows for serials in that scope. Writes stay
-- unbound-only. chat_reader has no table grant; the restrictive policy is
-- what a later grant would be constrained by.
DROP POLICY IF EXISTS chat_scope_hide_when_bound ON analytics.rag_documents;
CREATE POLICY chat_scope_hide_when_bound ON analytics.rag_documents
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (
    NOT chat_private.scope_is_bound()
    OR serial_number IS NULL
    OR serial_number IN (SELECT chat_private.allowed_serials())
  )
  WITH CHECK (NOT chat_private.scope_is_bound());
DROP POLICY IF EXISTS chat_reader_rag_scope ON analytics.rag_documents;
CREATE POLICY chat_reader_rag_scope ON analytics.rag_documents
  AS RESTRICTIVE FOR SELECT TO chat_reader
  USING (
    chat_private.scope_is_bound()
    AND (
      serial_number IS NULL
      OR serial_number IN (SELECT chat_private.allowed_serials())
    )
  );

REVOKE ALL ON TABLE ${CHAT_SESSION_REVOKED_TABLES.join(', ')} FROM chat_session;
GRANT USAGE ON SCHEMA analytics TO chat_session;
REVOKE CREATE ON SCHEMA analytics FROM chat_session;

DO $connect$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO chat_session', current_database());
EXCEPTION
  WHEN insufficient_privilege THEN
    NULL;
END
$connect$;

SELECT chat_private.assert_chat_partition_rls();
`;

const FULL_SCHEMA_SQL = SCHEMA_SQL + CHAT_READER_SQL;

/**
 * Split a script on semicolons that are not inside quotes, comments, or
 * dollar-quoted bodies. The chat_private migration is one DO block; a naive
 * split would execute the function body as its own statement.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let i = 0;

  const pushCurrent = () => {
    const stripped = current
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .trim();
    if (stripped.length > 0) {
      statements.push(stripped);
    }
    current = '';
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? sql.length : end + 1;
      current += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      current += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === "'") {
      current += ch;
      i++;
      while (i < sql.length) {
        current += sql[i];
        if (sql[i] === "'" && sql[i + 1] === "'") {
          current += sql[i + 1];
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '$') {
      const marker = /^\$([A-Za-z0-9_]*)\$/.exec(sql.slice(i));
      if (marker) {
        const closer = `$${marker[1]}$`;
        const end = sql.indexOf(closer, i + marker[0].length);
        const stop = end === -1 ? sql.length : end + closer.length;
        current += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === ';') {
      pushCurrent();
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  pushCurrent();
  return statements;
}

export function analyticsSchemaStatements(): string[] {
  return splitSqlStatements(FULL_SCHEMA_SQL);
}

/**
 * ALTER ROLE statement that enables chat_session and sets its password.
 * The password is never written to logs. Characters that would break the
 * single-quoted literal are rejected; the Secrets Manager generator
 * excludes them.
 */
export function chatSessionPasswordSql(password: string): string {
  if (typeof password !== 'string' || password.length < 16 || /['\\\u0000]/.test(password)) {
    throw new Error('chat_session password cannot be applied');
  }
  return `ALTER ROLE chat_session WITH LOGIN PASSWORD '${password}'`;
}

function logStatement(sql: string): void {
  if (/password/i.test(sql)) {
    console.log('Executed: [redacted]');
    return;
  }
  console.log(`Executed: ${sql.substring(0, 50)}...`);
}

async function syncChatSessionPassword(): Promise<void> {
  const secretArn = process.env.CHAT_SESSION_SECRET_ARN;
  if (!secretArn) {
    if (process.env.AWS_LAMBDA_FUNCTION_NAME) {
      throw new Error('CHAT_SESSION_SECRET_ARN is required to set the chat_session password');
    }
    return;
  }

  const secrets = new SecretsManagerClient({});
  const response = await secrets.send(new GetSecretValueCommand({ SecretId: secretArn }));
  if (!response.SecretString) {
    throw new Error('chat_session secret is missing a password');
  }

  let password: unknown;
  try {
    password = (JSON.parse(response.SecretString) as { password?: unknown }).password;
  } catch {
    throw new Error('chat_session secret is missing a password');
  }
  if (typeof password !== 'string') {
    throw new Error('chat_session secret is missing a password');
  }

  const sql = chatSessionPasswordSql(password);
  try {
    await rds.send(new ExecuteStatementCommand({
      resourceArn: CLUSTER_ARN,
      secretArn: SECRET_ARN,
      database: DATABASE_NAME,
      sql,
    }));
  } catch {
    console.error('Failed to set chat_session password');
    throw new Error('Failed to set chat_session password');
  }
}

const PHYSICAL_RESOURCE_ID = 'songbird-analytics-schema';

interface SchemaInitEvent {
  RequestType?: 'Create' | 'Update' | 'Delete';
  PhysicalResourceId?: string;
  ResourceProperties?: { schemaVersion?: string };
}

export const handler = async (event: SchemaInitEvent = {}): Promise<any> => {
  const physicalResourceId = event.PhysicalResourceId || PHYSICAL_RESOURCE_ID;

  // Stack delete removes the cluster. Keep this handler from dropping data
  // if CloudFormation deletes only the custom resource.
  if (event.RequestType === 'Delete') {
    return {
      PhysicalResourceId: physicalResourceId,
      statusCode: 200,
      body: JSON.stringify({ message: 'Analytics schema retained' }),
    };
  }

  try {
    const schemaVersion = event.ResourceProperties?.schemaVersion || ANALYTICS_SCHEMA_VERSION;
    console.log('Initializing Aurora analytics schema...', schemaVersion);

    const statements = analyticsSchemaStatements();

    // Execute each statement
    for (const sql of statements) {
      try {
        await rds.send(new ExecuteStatementCommand({
          resourceArn: CLUSTER_ARN,
          secretArn: SECRET_ARN,
          database: DATABASE_NAME,
          sql,
        }));
        logStatement(sql);
      } catch (error: any) {
        // Ignore "already exists" errors
        if (error.message?.includes('already exists')) {
          console.log(`Skipped (already exists): ${sql.substring(0, 50)}...`);
        } else {
          throw error;
        }
      }
    }

    await syncChatSessionPassword();

    console.log('Schema initialization complete');

    return {
      PhysicalResourceId: physicalResourceId,
      statusCode: 200,
      body: JSON.stringify({
        message: 'Analytics schema initialized successfully',
        schemaVersion,
      }),
    };

  } catch (error: any) {
    console.error('Schema initialization failed:', error);
    throw error;
  }
};
