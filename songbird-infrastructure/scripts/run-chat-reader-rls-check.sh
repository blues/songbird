#!/usr/bin/env bash
# Apply the real init-schema statements twice (idempotence), then run
# scripts/chat-reader-rls-check.sql as a non-superuser on PostgreSQL 16.
#
# CI sets PGHOST, PGPORT, PGUSER, PGPASSWORD, and PGDATABASE.
# Locally, with peer auth for the postgres OS user:
#   PG_SUPER_MODE=peer bash scripts/run-chat-reader-rls-check.sh
set -euo pipefail

cd "$(dirname "$0")/.."

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"
PGUSER="${PGUSER:-postgres}"
PGPASSWORD="${PGPASSWORD:-}"
PGDATABASE="${PGDATABASE:-songbird_rls_check}"
PG_SUPER_MODE="${PG_SUPER_MODE:-tcp}"
LOGIN_PASSWORD="${LOGIN_PASSWORD:-rls_check}"
CHAT_SESSION_PASSWORD="${CHAT_SESSION_PASSWORD:-rls_check_chat_pw}"

export PGHOST PGPORT PGDATABASE

if [[ "$CHAT_SESSION_PASSWORD" == *"'"* ]]; then
  echo "CHAT_SESSION_PASSWORD cannot contain a single quote" >&2
  exit 1
fi

super_psql() {
  if [[ "$PG_SUPER_MODE" == "peer" ]]; then
    sudo -u postgres psql -d "$PGDATABASE" "$@"
  else
    PGPASSWORD="$PGPASSWORD" psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" "$@"
  fi
}

login_psql() {
  PGPASSWORD="$LOGIN_PASSWORD" psql -h "$PGHOST" -p "$PGPORT" -U rls_check_login -d "$PGDATABASE" "$@"
}

chat_psql() {
  PGPASSWORD="$CHAT_SESSION_PASSWORD" psql -h "$PGHOST" -p "$PGPORT" -U chat_session -d "$PGDATABASE" "$@"
}

if [[ ! -f dist/lambda/analytics/init-schema.js ]]; then
  echo "dist/lambda/analytics/init-schema.js is missing; run npm run build first" >&2
  exit 1
fi

super_psql -v ON_ERROR_STOP=1 <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_check_login') THEN
    CREATE ROLE rls_check_login LOGIN PASSWORD '${LOGIN_PASSWORD}' NOSUPERUSER NOBYPASSRLS CREATEROLE CREATEDB;
  END IF;
END
\$\$;
-- CREATEDB matches the Aurora master. Without it, ALTER ROLE ... NOCREATEDB
-- on chat_session fails, and that attribute is what keeps the chat login
-- from creating databases.
ALTER ROLE rls_check_login LOGIN PASSWORD '${LOGIN_PASSWORD}' NOSUPERUSER NOBYPASSRLS CREATEROLE CREATEDB;
GRANT CREATE ON DATABASE ${PGDATABASE} TO rls_check_login;
CREATE EXTENSION IF NOT EXISTS vector;
SQL

statement_file="$(mktemp)"
writer_log="$(mktemp)"
writer_pid=""
cleanup() {
  if [[ -n "${writer_pid}" ]]; then
    kill "$writer_pid" 2>/dev/null || true
    wait "$writer_pid" 2>/dev/null || true
  fi
  rm -f "$statement_file" "$writer_log"
}
trap cleanup EXIT
node -e 'const {analyticsSchemaStatements}=require("./dist/lambda/analytics/init-schema.js"); process.stdout.write(analyticsSchemaStatements().join(";\n")+";\n");' > "$statement_file"

# A previous run may have left the late partition. The migration refuses to
# finish while that partition lacks FORCE RLS.
super_psql -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'analytics') THEN
    EXECUTE 'DROP TABLE IF EXISTS analytics.telemetry_2099_q1';
  END IF;
END $$;
SQL

login_psql -v ON_ERROR_STOP=1 -f "$statement_file"
login_psql -v ON_ERROR_STOP=1 -f "$statement_file"
# The migration login does not own the database, so its CONNECT grant is a
# no-op there. The cluster master does own it, and this superuser grant is
# what CI uses. init-schema also revokes CREATE on schema public from PUBLIC.
super_psql -v ON_ERROR_STOP=1 -c "GRANT CONNECT ON DATABASE ${PGDATABASE} TO chat_session; GRANT CREATE ON SCHEMA public TO rls_check_login;"
login_psql -v ON_ERROR_STOP=1 -c "ALTER ROLE chat_session WITH LOGIN PASSWORD '${CHAT_SESSION_PASSWORD}';"

# dblink is not installed and the master cannot create it. A second psql
# session is the concurrent writer the pg_stat_activity repro reads.
login_psql -v ON_ERROR_STOP=1 \
  -c "SET application_name = 'songbird_writer_repro'; SELECT 'victim-serial-SN-999 temperature=99 secret-alert', pg_sleep(300);" \
  >"$writer_log" 2>&1 &
writer_pid=$!

ready=""
for _ in $(seq 1 50); do
  ready="$(super_psql -tAc "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'songbird_writer_repro' AND state = 'active'")"
  ready="${ready//[[:space:]]/}"
  if [[ "$ready" == "1" ]]; then
    break
  fi
  sleep 0.2
done
if [[ "$ready" != "1" ]]; then
  echo "writer repro session did not become active (count=${ready})" >&2
  cat "$writer_log" >&2 || true
  exit 1
fi

login_psql -v ON_ERROR_STOP=1 -v run_owner=1 -v run_chat=0 -v run_cleanup=0 -f scripts/chat-reader-rls-check.sql
chat_psql -v ON_ERROR_STOP=1 -v run_owner=0 -v run_chat=1 -v run_cleanup=0 -f scripts/chat-reader-rls-check.sql
login_psql -v ON_ERROR_STOP=1 -v run_owner=0 -v run_chat=0 -v run_cleanup=1 -f scripts/chat-reader-rls-check.sql

super_psql -v ON_ERROR_STOP=1 <<'SQL'
DO $$
DECLARE leftover bigint;
BEGIN
  SELECT count(*) INTO leftover FROM chat_private.chat_scope;
  IF leftover <> 0 THEN
    RAISE EXCEPTION 'chat_scope still has % row(s) after rollback', leftover;
  END IF;
END $$;
SQL

echo "chat_reader RLS check passed on $(super_psql -tAc 'SELECT version();')"
