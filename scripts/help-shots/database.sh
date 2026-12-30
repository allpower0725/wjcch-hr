#!/usr/bin/env bash
# Swaps wjcch_db_test for a copy holding the made-up units of the help pictures, and back. The original is only renamed.
set -euo pipefail
cd "$(dirname "$0")/../.."
db() { docker exec -i wjcch sh -c "psql -X -q -At -v ON_ERROR_STOP=1 -U \${POSTGRES_USER:-postgres} -d $1"; }
exists() { [ "$(echo "SELECT 1 FROM pg_database WHERE datname = '$1'" | db postgres)" = 1 ]; }
idle() { echo "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$1' AND usename = 'hr_line_web_test' AND pid <> pg_backend_pid()" | db postgres >/dev/null; }

seed() {
  idle wjcch_db_test_keep
  db postgres <<'SQL'
CREATE DATABASE wjcch_db_test TEMPLATE wjcch_db_test_keep;
GRANT CONNECT ON DATABASE wjcch_db_test TO healthcare, hr, hr_collector, hr_line_web_test, hr_line_web_tunnel;
REVOKE ALL ON DATABASE wjcch_db_test FROM PUBLIC;
ALTER DATABASE wjcch_db_test SET search_path = pg_catalog, heal_care;
SQL
  # Anyone made up may sign in to the copy, not only the two sign-in fixtures.
  db wjcch_db_test <<'SQL'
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
    python -B /workspace/scripts/help-shots/seed.py
}

case "${1:-}" in
  use)
    exists wjcch_db_test_keep && { echo "已在使用說明的資料庫"; exit 1; }
    idle wjcch_db_test
    echo "ALTER DATABASE wjcch_db_test RENAME TO wjcch_db_test_keep" | db postgres
    seed ;;
  reset)
    exists wjcch_db_test_keep || { echo "請先執行 use"; exit 1; }
    idle wjcch_db_test
    echo "DROP DATABASE IF EXISTS wjcch_db_test" | db postgres
    seed ;;
  back)
    exists wjcch_db_test_keep || { echo "原本的測試資料庫已在使用中"; exit 1; }
    idle wjcch_db_test
    echo "DROP DATABASE IF EXISTS wjcch_db_test" | db postgres
    echo "ALTER DATABASE wjcch_db_test_keep RENAME TO wjcch_db_test" | db postgres ;;
  *) echo "用法：database.sh use | reset | back"; exit 1 ;;
esac
