-- Compensating script for 20261207100000_report_missing_line_birth_date.
-- Run as the database owner in one transaction (psql -1). It restores the earlier hr.verify_line_employee,
-- which reports a record without a birth date as an ordinary mismatch, and removes the journal row.
-- Grants are kept by CREATE OR REPLACE. No table data is touched.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION hr.verify_line_employee(p_token_hash bytea, p_national_id text, p_birth_date date)
 RETURNS TABLE(outcome text, deadline timestamp with time zone, attempts_remaining integer)
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_session hr.line_login_session%ROWTYPE;
  v_window hr.line_binding_window%ROWTYPE;
  v_employee_id integer;
BEGIN
  SELECT s.* INTO v_session FROM hr.line_login_session AS s
  WHERE s.token_hash = p_token_hash AND s.binding_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'expired'::text, NULL::timestamptz, NULL::integer;
    RETURN;
  END IF;

  SELECT w.* INTO v_window FROM hr.line_binding_window AS w
  WHERE w.provider_id = v_session.pending_provider_id AND w.line_user_id = v_session.pending_line_user_id
    AND w.started_at = v_session.pending_window_started_at FOR UPDATE;
  IF NOT FOUND OR v_window.expires_at <= clock_timestamp() THEN
    RETURN QUERY SELECT 'expired'::text, v_session.expires_at, NULL::integer;
    RETURN;
  END IF;
  IF v_window.failure_count = 5 THEN
    RETURN QUERY SELECT 'locked'::text, v_window.expires_at, 0;
    RETURN;
  END IF;

  SELECT e.employee_id INTO v_employee_id
  FROM hr.employee AS e
  WHERE e.national_id = upper(btrim(p_national_id)) AND e.birth_date = p_birth_date
    AND e.employment_status IN ('active', 'on_leave');

  UPDATE hr.line_login_session SET matched_employee_id = v_employee_id WHERE token_hash = p_token_hash;
  IF v_employee_id IS NOT NULL THEN
    RETURN QUERY SELECT 'matched'::text, v_window.expires_at, 5 - v_window.failure_count;
    RETURN;
  END IF;

  UPDATE hr.line_binding_window AS w SET failure_count = w.failure_count + 1
  WHERE w.provider_id = v_window.provider_id AND w.line_user_id = v_window.line_user_id
  RETURNING w.failure_count INTO v_window.failure_count;
  RETURN QUERY SELECT (CASE WHEN v_window.failure_count = 5 THEN 'locked' ELSE 'mismatch' END)::text,
    v_window.expires_at, 5 - v_window.failure_count;
END;
$function$;

RESET ROLE;
SET LOCAL ROLE db_owner;
DELETE FROM db_migrations.hr WHERE version = '20261207100000_report_missing_line_birth_date';
RESET ROLE;
