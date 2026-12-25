-- Compensating script for 20261231090000_add_login_idle_timeout.
-- Run as the database owner in one transaction (psql -1), after the web version without 閒置登出 is deployed: the newer one
-- calls the functions removed here. It restores hr.line_login_identity from 20261123055114 and removes the column, the two
-- functions and the journal row. Sign-ins that were idle count again until their 4-hour limit.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION hr.line_login_identity(p_token_hash bytea)
RETURNS TABLE (employee_id integer, employee_no varchar(10))
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT e.employee_id, e.employee_no
  FROM hr.line_login_session AS s
  JOIN hr.employee_line_binding AS b USING (binding_id)
  JOIN hr.employee AS e USING (employee_id)
  WHERE s.token_hash = p_token_hash AND s.expires_at > statement_timestamp()
    AND b.revoked_at IS NULL AND e.employment_status IN ('active', 'on_leave');
$$;

DROP FUNCTION hr.login_contact(bytea), hr.login_time_left(bytea);
ALTER TABLE hr.line_login_session DROP COLUMN last_contact_at;

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261231090000_add_login_idle_timeout';
