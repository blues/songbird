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

export PGHOST PGPORT PGDATABASE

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

if [[ ! -f dist/lambda/analytics/init-schema.js ]]; then
  echo "dist/lambda/analytics/init-schema.js is missing; run npm run build first" >&2
  exit 1
fi

super_psql -v ON_ERROR_STOP=1 <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_check_login') THEN
    CREATE ROLE rls_check_login LOGIN PASSWORD '${LOGIN_PASSWORD}' NOSUPERUSER NOBYPASSRLS CREATEROLE;
  END IF;
END
\$\$;
ALTER ROLE rls_check_login LOGIN PASSWORD '${LOGIN_PASSWORD}' NOSUPERUSER NOBYPASSRLS CREATEROLE;
GRANT CREATE ON DATABASE ${PGDATABASE} TO rls_check_login;
CREATE EXTENSION IF NOT EXISTS vector;
SQL

statement_file="$(mktemp)"
trap 'rm -f "$statement_file"' EXIT
node -e 'const {analyticsSchemaStatements}=require("./dist/lambda/analytics/init-schema.js"); process.stdout.write(analyticsSchemaStatements().join(";\n")+";\n");' > "$statement_file"

login_psql -v ON_ERROR_STOP=1 -f "$statement_file"
login_psql -v ON_ERROR_STOP=1 -f "$statement_file"
# init-schema revokes CREATE on schema public from PUBLIC. The fixture table
# public.users is created by the non-owner login role, which needs its own grant.
super_psql -v ON_ERROR_STOP=1 -c "GRANT CREATE ON SCHEMA public TO rls_check_login;"
login_psql -v ON_ERROR_STOP=1 -f scripts/chat-reader-rls-check.sql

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
