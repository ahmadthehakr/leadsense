#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v crm_role="$CRM_DB_ROLE" -v crm_password="$CRM_DB_PASSWORD" <<'SQL'
CREATE ROLE :"crm_role" LOGIN PASSWORD :'crm_password';
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), :'crm_role') \gexec
SQL
