-- Compensating script for 20261207140000_add_line_binding_admin.
-- Run as the database owner in one transaction (psql -1). It removes the LINE binding management functions,
-- the binding event trigger, the event log and the revoke reason/note columns, restores hr.verify_line_employee
-- from 20261207100000 and removes the journal row.
-- The event log and the recorded revoke reasons and notes are deleted with it. Export them first if they must be
-- kept. Bindings, revocations and sign-ins themselves are not changed.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DROP FUNCTION hr.admin_line_binding_revoke(bytea, jsonb), hr.admin_line_binding_events(bytea, jsonb),
  hr.admin_line_bindings(bytea), hr.admin_line_binding_overview(integer);
DROP TRIGGER line_binding_record_event ON hr.employee_line_binding;
DROP FUNCTION hr.line_binding_record_event();

CREATE OR REPLACE FUNCTION hr.verify_line_employee(p_token_hash bytea, p_national_id text, p_birth_date date)
RETURNS TABLE (outcome text, deadline timestamptz, attempts_remaining integer)
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v_session hr.line_login_session%ROWTYPE;
  v_window hr.line_binding_window%ROWTYPE;
  v_employee_id integer;
  v_birth_date_missing boolean;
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

  v_birth_date_missing := EXISTS (
    SELECT 1 FROM hr.employee AS e
    WHERE e.national_id = upper(btrim(p_national_id)) AND e.birth_date IS NULL
      AND e.employment_status IN ('active', 'on_leave')
  );

  UPDATE hr.line_binding_window AS w SET failure_count = w.failure_count + 1
  WHERE w.provider_id = v_window.provider_id AND w.line_user_id = v_window.line_user_id
  RETURNING w.failure_count INTO v_window.failure_count;
  RETURN QUERY SELECT (CASE
      WHEN v_window.failure_count = 5 THEN 'locked'
      WHEN v_birth_date_missing THEN 'birth_date_missing'
      ELSE 'mismatch'
    END)::text,
    v_window.expires_at, 5 - v_window.failure_count;
END;
$$;

DROP TABLE hr.line_binding_event;
ALTER TABLE hr.employee_line_binding
  DROP CONSTRAINT employee_line_binding_revoke_detail_check,
  DROP COLUMN revoke_note,
  DROP COLUMN revoke_reason;

RESET ROLE;
SET LOCAL ROLE db_owner;
DELETE FROM db_migrations.hr WHERE version = '20261207140000_add_line_binding_admin';
RESET ROLE;
