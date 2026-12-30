#!/usr/bin/env bash
# Makes wjcch_db_help, a copy of the local test database holding the made-up units of the help pictures, and drops it again.
# The test database is only read: other programs may be using it.
set -euo pipefail
cd "$(dirname "$0")/../.."
source_db="${HELP_SOURCE:-wjcch_db_test}"
inside() { docker exec -i -e SOURCE="$source_db" wjcch sh -c "$1"; }
db() { inside "psql -X -q -At -v ON_ERROR_STOP=1 -U \${POSTGRES_USER:-postgres} -d $1"; }

drop() {
  # Only the local site for the pictures signs in here.
  echo "DROP DATABASE IF EXISTS wjcch_db_help WITH (FORCE)" | db postgres
}

make() {
  drop
  db postgres <<'SQL'
CREATE DATABASE wjcch_db_help TEMPLATE template0;
GRANT CONNECT ON DATABASE wjcch_db_help TO hr, hr_line_web_test;
REVOKE ALL ON DATABASE wjcch_db_help FROM PUBLIC;
SQL
  inside 'pg_dump -U ${POSTGRES_USER:-postgres} -d "$SOURCE" | psql -X -q -v ON_ERROR_STOP=1 -U ${POSTGRES_USER:-postgres} -d wjcch_db_help >/dev/null'
  # Anyone made up may sign in to the copy, not only the two sign-in fixtures.
  db wjcch_db_help <<'SQL'
CREATE OR REPLACE FUNCTION hr.line_web_test_identity(p_hash bytea)
 RETURNS TABLE(employee_no text, employee_name text, department text)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog'
AS $$ SELECT e.employee_no::text, e.name::text, d.name::text
  FROM hr.line_login_identity(p_hash) AS i JOIN hr.employee AS e USING (employee_id) JOIN hr.department AS d USING (department_id) $$;
CREATE OR REPLACE FUNCTION hr.line_web_test_fixtures(p_tunnel boolean)
 RETURNS TABLE(employee_no text, name text, national_id text, birth_date date, status text)
 LANGUAGE sql STABLE SET search_path TO 'pg_catalog'
AS $$ SELECT e.employee_no::text, e.name::text, e.national_id::text, e.birth_date, e.employment_status::text
  FROM hr.employee AS e WHERE e.employee_no LIKE 'DEMO%' AND NOT p_tunnel $$;
SQL
  MSYS_NO_PATHCONV=1 docker run --pull never --rm --network wjcch_default --mount "type=bind,source=$(pwd -W),target=/workspace" \
    -e HR_INTEGRATION=1 -e HR_WORKSPACE=/workspace -w /workspace/database/tests wjcch-collector-test:hr-modes \
    python -B "/workspace/scripts/help-shots/$1"
}

case "${1:-} ${2:-}" in
  "make ") make seed.py ;;
  "make requests") make seed_requests.py ;;
  "drop ") drop ;;
  *) echo "用法：database.sh make [requests] | drop"; exit 1 ;;
esac
