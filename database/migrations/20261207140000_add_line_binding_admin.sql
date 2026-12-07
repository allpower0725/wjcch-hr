SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- System administrators review LINE bindings and revoke them from the web page. Every binding, revocation,
-- failed employee match and lockout is kept in an append-only event log. The log never stores the ID number
-- or birth date that was entered: a failed match keeps only the reason and, when the ID number belongs to an
-- employee, that employee.
ALTER TABLE hr.employee_line_binding
  ADD COLUMN revoke_reason text,
  ADD COLUMN revoke_note text,
  ADD CONSTRAINT employee_line_binding_revoke_reason_check
    CHECK (revoke_reason IN ('device_change', 'wrong_person', 'resigned', 'other')),
  ADD CONSTRAINT employee_line_binding_revoke_note_check CHECK (char_length(revoke_note) BETWEEN 1 AND 200),
  ADD CONSTRAINT employee_line_binding_revoke_detail_check
    CHECK (revoked_at IS NOT NULL OR (revoke_reason IS NULL AND revoke_note IS NULL));

CREATE TABLE hr.line_binding_event (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  event_type text NOT NULL CHECK (event_type IN ('bound', 'revoked', 'match_failed', 'locked')),
  reason text,
  employee_id integer REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  binding_id uuid REFERENCES hr.employee_line_binding(binding_id) ON DELETE RESTRICT,
  provider_id text NOT NULL,
  line_user_id text NOT NULL,
  actor_employee_id integer REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  note text CHECK (char_length(note) BETWEEN 1 AND 200),
  CONSTRAINT line_binding_event_shape_check CHECK (CASE event_type
    WHEN 'bound' THEN employee_id IS NOT NULL AND binding_id IS NOT NULL
      AND reason IS NULL AND actor_employee_id IS NULL AND note IS NULL
    WHEN 'revoked' THEN employee_id IS NOT NULL AND binding_id IS NOT NULL AND actor_employee_id IS NOT NULL
      AND (reason IS NULL OR reason IN ('device_change', 'wrong_person', 'resigned', 'other'))
    WHEN 'match_failed' THEN binding_id IS NULL AND actor_employee_id IS NULL AND note IS NULL
      AND reason IN ('unknown_id', 'birth_date_mismatch', 'birth_date_missing', 'ineligible')
    ELSE binding_id IS NULL AND actor_employee_id IS NULL AND note IS NULL AND reason IS NULL
  END)
);
CREATE INDEX ix_line_binding_event_time ON hr.line_binding_event(occurred_at DESC, event_id DESC);
CREATE INDEX ix_line_binding_event_employee ON hr.line_binding_event(employee_id, occurred_at DESC, event_id DESC)
  WHERE employee_id IS NOT NULL;
ALTER TABLE hr.line_binding_event ENABLE ROW LEVEL SECURITY;

-- Existing bindings get their history from the binding rows; a revocation made before this version has no reason.
INSERT INTO hr.line_binding_event(occurred_at, event_type, employee_id, binding_id, provider_id, line_user_id,
  actor_employee_id)
SELECT history.occurred_at, history.event_type, history.employee_id, history.binding_id, history.provider_id,
  history.line_user_id, history.actor_employee_id
FROM (
  SELECT b.bound_at AS occurred_at, 'bound' AS event_type, 1 AS step, b.employee_id, b.binding_id, b.provider_id,
    b.line_user_id, NULL::integer AS actor_employee_id
  FROM hr.employee_line_binding AS b
  UNION ALL
  SELECT b.revoked_at, 'revoked', 2, b.employee_id, b.binding_id, b.provider_id, b.line_user_id, b.revoked_by_employee_id
  FROM hr.employee_line_binding AS b WHERE b.revoked_at IS NOT NULL
) AS history
ORDER BY history.occurred_at, history.step, history.binding_id;

CREATE FUNCTION hr.line_binding_record_event()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO hr.line_binding_event(occurred_at, event_type, employee_id, binding_id, provider_id, line_user_id)
    VALUES (NEW.bound_at, 'bound', NEW.employee_id, NEW.binding_id, NEW.provider_id, NEW.line_user_id);
  END IF;
  IF NEW.revoked_at IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.revoked_at IS NULL) THEN
    INSERT INTO hr.line_binding_event(occurred_at, event_type, reason, employee_id, binding_id, provider_id,
      line_user_id, actor_employee_id, note)
    VALUES (NEW.revoked_at, 'revoked', NEW.revoke_reason, NEW.employee_id, NEW.binding_id, NEW.provider_id,
      NEW.line_user_id, NEW.revoked_by_employee_id, NEW.revoke_note);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER line_binding_record_event
AFTER INSERT OR UPDATE OF revoked_at ON hr.employee_line_binding
FOR EACH ROW EXECUTE FUNCTION hr.line_binding_record_event();

-- Outcomes, arguments, result columns and grants stay as in 20261207100000. Each failed match now leaves an
-- event, and the fifth failure also leaves a lockout event. A window that is already locked or expired adds none.
CREATE OR REPLACE FUNCTION hr.verify_line_employee(p_token_hash bytea, p_national_id text, p_birth_date date)
RETURNS TABLE (outcome text, deadline timestamptz, attempts_remaining integer)
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  v_session hr.line_login_session%ROWTYPE;
  v_window hr.line_binding_window%ROWTYPE;
  v_employee_id integer;
  v_holder_id integer;
  v_holder_status text;
  v_holder_has_birth_date boolean;
  v_reason text;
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

  SELECT e.employee_id, e.employment_status, e.birth_date IS NOT NULL
  INTO v_holder_id, v_holder_status, v_holder_has_birth_date
  FROM hr.employee AS e
  WHERE e.national_id = upper(btrim(p_national_id));
  v_reason := CASE
    WHEN v_holder_id IS NULL THEN 'unknown_id'
    WHEN v_holder_status NOT IN ('active', 'on_leave') THEN 'ineligible'
    WHEN NOT v_holder_has_birth_date THEN 'birth_date_missing'
    ELSE 'birth_date_mismatch'
  END;

  UPDATE hr.line_binding_window AS w SET failure_count = w.failure_count + 1
  WHERE w.provider_id = v_window.provider_id AND w.line_user_id = v_window.line_user_id
  RETURNING w.failure_count INTO v_window.failure_count;

  INSERT INTO hr.line_binding_event(event_type, reason, employee_id, provider_id, line_user_id)
  VALUES ('match_failed', v_reason, v_holder_id, v_window.provider_id, v_window.line_user_id);
  IF v_window.failure_count = 5 THEN
    INSERT INTO hr.line_binding_event(event_type, employee_id, provider_id, line_user_id)
    VALUES ('locked', v_holder_id, v_window.provider_id, v_window.line_user_id);
  END IF;

  RETURN QUERY SELECT (CASE
      WHEN v_window.failure_count = 5 THEN 'locked'
      WHEN v_reason = 'birth_date_missing' THEN 'birth_date_missing'
      ELSE 'mismatch'
    END)::text,
    v_window.expires_at, 5 - v_window.failure_count;
END;
$$;

-- Employees who can sign in, plus anyone who left while still bound. Only whether the ID number and birth date
-- exist is reported, never their values.
CREATE FUNCTION hr.admin_line_binding_overview(p_operator integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('viewerId', p_operator, 'employees', coalesce(jsonb_agg(jsonb_build_object(
      'employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name, 'unit', d.name,
      'employment', e.employment_status,
      'hasNationalId', e.national_id IS NOT NULL, 'hasBirthDate', e.birth_date IS NOT NULL,
      'binding', CASE WHEN b.binding_id IS NOT NULL THEN jsonb_build_object(
        'id', b.binding_id, 'boundAt', b.bound_at, 'lineTail', right(b.line_user_id, 6)) END
    ) ORDER BY e.employee_no), '[]'::jsonb))
  FROM hr.employee AS e
  JOIN hr.department AS d ON d.department_id = e.department_id
  LEFT JOIN hr.employee_line_binding AS b ON b.employee_id = e.employee_id AND b.revoked_at IS NULL
  WHERE e.employment_status IN ('active', 'on_leave') OR b.binding_id IS NOT NULL
$$;

CREATE FUNCTION hr.admin_line_bindings(p_login bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  END IF;
  RETURN hr.admin_line_binding_overview(operator_id);
END;
$$;

-- Newest first, 50 per page. "before" is the last event of the previous page.
CREATE FUNCTION hr.admin_line_binding_events(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
  page_size constant integer := 50;
  event_kind text := p_request->>'type';
  employee bigint := hr.admin_json_integer(p_request->'employeeId');
  before_id bigint := hr.admin_json_integer(p_request->'before');
  before_time timestamptz;
  items jsonb;
  more boolean;
  last_id bigint;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  ELSIF jsonb_typeof(p_request) IS DISTINCT FROM 'object'
    OR coalesce(jsonb_typeof(p_request->'type'), 'null') NOT IN ('null', 'string')
    OR (event_kind IS NOT NULL AND event_kind NOT IN ('bound', 'revoked', 'match_failed', 'locked'))
    OR (coalesce(jsonb_typeof(p_request->'employeeId'), 'null') <> 'null' AND employee IS NULL)
    OR (coalesce(jsonb_typeof(p_request->'before'), 'null') <> 'null' AND before_id IS NULL) THEN
    RETURN jsonb_build_object('status', 422, 'error', '無法辨識紀錄的篩選條件。');
  END IF;

  IF before_id IS NOT NULL THEN
    SELECT ev.occurred_at INTO before_time FROM hr.line_binding_event AS ev WHERE ev.event_id = before_id;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 422, 'error', '無法辨識紀錄的篩選條件。');
    END IF;
  END IF;

  SELECT coalesce(jsonb_agg(page.item ORDER BY page.position) FILTER (WHERE page.position <= page_size), '[]'::jsonb),
    coalesce(max(page.position) > page_size, false),
    max(page.event_id) FILTER (WHERE page.position = page_size)
  INTO items, more, last_id
  FROM (
    SELECT row_number() OVER (ORDER BY ev.occurred_at DESC, ev.event_id DESC) AS position, ev.event_id,
      jsonb_build_object('id', ev.event_id, 'occurredAt', ev.occurred_at, 'type', ev.event_type,
        'reason', ev.reason, 'note', ev.note, 'lineTail', right(ev.line_user_id, 6),
        'employee', CASE WHEN e.employee_id IS NOT NULL THEN jsonb_build_object(
          'id', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name, 'unit', d.name) END,
        'actor', CASE WHEN a.employee_id IS NOT NULL THEN jsonb_build_object(
          'id', a.employee_id, 'employeeNo', a.employee_no, 'name', a.name) END) AS item
    FROM (
      SELECT ev.* FROM hr.line_binding_event AS ev
      WHERE (event_kind IS NULL OR ev.event_type = event_kind)
        AND (employee IS NULL OR ev.employee_id = employee)
        AND (before_id IS NULL OR (ev.occurred_at, ev.event_id) < (before_time, before_id))
      ORDER BY ev.occurred_at DESC, ev.event_id DESC
      LIMIT page_size + 1
    ) AS ev
    LEFT JOIN hr.employee AS e ON e.employee_id = ev.employee_id
    LEFT JOIN hr.department AS d ON d.department_id = e.department_id
    LEFT JOIN hr.employee AS a ON a.employee_id = ev.actor_employee_id
  ) AS page;

  RETURN jsonb_build_object('events', items, 'nextCursor', CASE WHEN more THEN last_id END);
END;
$$;

-- Revoking also ends every sign-in made through that binding. An administrator cannot revoke their own binding.
CREATE FUNCTION hr.admin_line_binding_revoke(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog SET lock_timeout = '3s' AS $$
DECLARE
  operator_id integer;
  binding_text text := lower(p_request->>'bindingId');
  revoke_code text := p_request->>'reason';
  revoke_text text := nullif(btrim(p_request->>'note'), '');
  target hr.employee_line_binding%ROWTYPE;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  ELSIF jsonb_typeof(p_request) IS DISTINCT FROM 'object'
    OR jsonb_typeof(p_request->'bindingId') IS DISTINCT FROM 'string'
    OR binding_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN jsonb_build_object('status', 422, 'error', '無法辨識要解除的 LINE 綁定，請重新載入。');
  ELSIF jsonb_typeof(p_request->'reason') IS DISTINCT FROM 'string'
    OR revoke_code NOT IN ('device_change', 'wrong_person', 'resigned', 'other') THEN
    RETURN jsonb_build_object('status', 422, 'error', '請選擇解除原因。', 'field', 'reason');
  ELSIF coalesce(jsonb_typeof(p_request->'note'), 'null') NOT IN ('null', 'string')
    OR char_length(revoke_text) > 200 THEN
    RETURN jsonb_build_object('status', 422, 'error', '備註最多 200 字。', 'field', 'note');
  END IF;

  SELECT b.* INTO target FROM hr.employee_line_binding AS b WHERE b.binding_id = binding_text::uuid FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 404, 'error', '找不到這筆 LINE 綁定，請重新載入。');
  ELSIF target.employee_id = operator_id THEN
    RETURN jsonb_build_object('status', 422, 'error', '不能解除自己的 LINE 綁定，請由另一位系統管理者處理。');
  ELSIF target.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 409, 'error', '這筆 LINE 綁定已被解除，請重新載入。');
  END IF;

  UPDATE hr.employee_line_binding
  SET revoked_at = clock_timestamp(), revoked_by_employee_id = operator_id,
    revoke_reason = revoke_code, revoke_note = revoke_text
  WHERE binding_id = target.binding_id;
  DELETE FROM hr.line_login_session WHERE binding_id = target.binding_id;
  RETURN hr.admin_line_binding_overview(operator_id);
END;
$$;

REVOKE ALL ON TABLE hr.line_binding_event FROM PUBLIC;
REVOKE ALL ON SEQUENCE hr.line_binding_event_event_id_seq FROM PUBLIC;
REVOKE ALL ON FUNCTION hr.line_binding_record_event(), hr.admin_line_binding_overview(integer),
  hr.admin_line_bindings(bytea), hr.admin_line_binding_events(bytea,jsonb), hr.admin_line_binding_revoke(bytea,jsonb)
FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon','authenticated','service_role','hr_collector','hr_line_web_test','hr_line_web_tunnel','hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE hr.line_binding_event FROM %I', principal);
    EXECUTE format('REVOKE ALL ON SEQUENCE hr.line_binding_event_event_id_seq FROM %I', principal);
    EXECUTE format('REVOKE ALL ON FUNCTION hr.line_binding_record_event(),hr.admin_line_binding_overview(integer),'
      'hr.admin_line_bindings(bytea),hr.admin_line_binding_events(bytea,jsonb),'
      'hr.admin_line_binding_revoke(bytea,jsonb) FROM %I', principal);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.admin_line_bindings(bytea), hr.admin_line_binding_events(bytea,jsonb),
      hr.admin_line_binding_revoke(bytea,jsonb) TO hr_web_pilot;
  END IF;
END;
$$;

RESET ROLE;
