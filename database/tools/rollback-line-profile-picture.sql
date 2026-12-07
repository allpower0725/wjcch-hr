-- Compensating script for 20261208100000_add_line_profile_picture.
-- Run as the database owner in one transaction (psql -1) after switching the web back to a deployment that does
-- not record LINE pictures, and after rollback-employee-maintenance-read.sql if that migration was applied.
-- It restores hr.confirm_line_binding from 20261123055114, removes the picture functions, trigger and columns, and
-- removes the journal row. Recorded picture URLs are deleted; they return at each employee's next LINE sign-in once
-- the migration is applied again.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION hr.confirm_line_binding(p_pending_hash bytea, p_login_hash bytea)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v_session hr.line_login_session%ROWTYPE;
  v_window hr.line_binding_window%ROWTYPE;
  v_binding_id uuid;
  v_employment_status text;
  v_now timestamptz;
BEGIN
  SELECT s.* INTO v_session FROM hr.line_login_session AS s
  WHERE s.token_hash = p_pending_hash AND s.binding_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'expired';
  END IF;

  SELECT w.* INTO v_window FROM hr.line_binding_window AS w
  WHERE w.provider_id = v_session.pending_provider_id AND w.line_user_id = v_session.pending_line_user_id
    AND w.started_at = v_session.pending_window_started_at FOR UPDATE;
  IF NOT FOUND OR v_window.expires_at <= clock_timestamp() THEN
    RETURN 'expired';
  END IF;
  IF v_window.failure_count = 5 THEN
    RETURN 'locked';
  END IF;
  IF v_session.matched_employee_id IS NULL THEN
    RETURN 'match_required';
  END IF;

  -- Serialize competing confirmations for the same employee and recheck current employment.
  SELECT e.employment_status INTO STRICT v_employment_status FROM hr.employee AS e
  WHERE e.employee_id = v_session.matched_employee_id FOR NO KEY UPDATE;
  v_now := clock_timestamp();
  IF v_window.expires_at <= v_now THEN
    RETURN 'expired';
  END IF;
  IF v_employment_status NOT IN ('active', 'on_leave') THEN
    RETURN 'ineligible';
  END IF;

  INSERT INTO hr.employee_line_binding(employee_id, provider_id, line_user_id, bound_at)
  VALUES (v_session.matched_employee_id, v_window.provider_id, v_window.line_user_id, v_now)
  ON CONFLICT DO NOTHING RETURNING binding_id INTO v_binding_id;
  IF v_binding_id IS NULL THEN
    RETURN 'binding_conflict';
  END IF;

  -- Insert before deleting the pending row so a distinct token hash is required.
  INSERT INTO hr.line_login_session(token_hash, created_at, expires_at, binding_id)
  VALUES (p_login_hash, v_now, v_now + interval '4 hours', v_binding_id);
  DELETE FROM hr.line_login_session WHERE token_hash = p_pending_hash;
  RETURN 'authenticated';
END;
$$;

DROP TRIGGER trg_employee_line_binding_clear_picture ON hr.employee_line_binding;
DROP FUNCTION hr.line_binding_clear_picture(), hr.line_web_pilot_picture(bytea, text), hr.record_line_picture(bytea, text);
DROP FUNCTION IF EXISTS hr.line_web_test_picture(bytea, text);
ALTER TABLE hr.line_login_session DROP COLUMN picture_url;
ALTER TABLE hr.employee_line_binding DROP COLUMN picture_url, DROP COLUMN picture_checked_at;

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261208100000_add_line_profile_picture';
