SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Feature access: each feature lists the staff levels that may use it by default, and system administrators can
-- grant it to individual employees. Levels come only from current manager assignments and administrator grants,
-- never from fields the employee maintenance page edits (job title, department), so nobody can raise their own
-- access by editing an employee record. Grants are never deleted: revoking one records who, when and why.
CREATE TABLE hr.access_feature (
  feature_key text PRIMARY KEY CHECK (feature_key ~ '^[a-z][a-z0-9_]{2,39}$'),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 40),
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 200),
  default_levels text[] NOT NULL CHECK (default_levels <@ ARRAY['executive', 'department', 'admin']::text[]),
  allow_grant boolean NOT NULL DEFAULT true,
  sort_order smallint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE hr.access_feature_grant (
  grant_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  feature_key text NOT NULL REFERENCES hr.access_feature(feature_key) ON DELETE RESTRICT,
  employee_id integer NOT NULL REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  granted_by_employee_id integer NOT NULL REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  grant_note text NOT NULL CHECK (char_length(grant_note) BETWEEN 1 AND 200),
  revoked_at timestamptz,
  revoked_by_employee_id integer REFERENCES hr.employee(employee_id) ON DELETE RESTRICT,
  revoke_note text CHECK (char_length(revoke_note) BETWEEN 1 AND 200),
  CONSTRAINT access_feature_grant_revoke_check CHECK (
    (revoked_at IS NULL) = (revoked_by_employee_id IS NULL) AND (revoked_at IS NULL) = (revoke_note IS NULL)
  ),
  CONSTRAINT access_feature_grant_order_check CHECK (revoked_at >= granted_at)
);
CREATE UNIQUE INDEX uq_access_feature_grant_active
  ON hr.access_feature_grant(feature_key, employee_id) WHERE revoked_at IS NULL;
CREATE INDEX ix_access_feature_grant_employee ON hr.access_feature_grant(employee_id);
CREATE INDEX ix_access_feature_grant_history ON hr.access_feature_grant(feature_key, granted_at DESC);

ALTER TABLE hr.access_feature ENABLE ROW LEVEL SECURITY;
ALTER TABLE hr.access_feature_grant ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE hr.access_feature IS '需要使用授權的功能；預設層級隨功能定義設定';
COMMENT ON COLUMN hr.access_feature.default_levels IS '依職務可使用的層級：executive 院級、department 部級、admin 系統管理者';
COMMENT ON COLUMN hr.access_feature.allow_grant IS '系統管理者可否個別指定人員';
COMMENT ON TABLE hr.access_feature_grant IS '功能的個別指定；移除時保留紀錄';

INSERT INTO hr.access_feature(feature_key, title, description, default_levels, allow_grant, sort_order)
VALUES ('employee_maintenance', '員工資料維護', '新增與編輯全院員工的資料', ARRAY['executive', 'department', 'admin'], true, 10);

-- executive: a current hospital-level assignment (head or deputy). department: a current head or acting head of a
-- first-level department under the hospital. unit: any other current assignment, used only for labels. Employees
-- who are not active hold no level.
CREATE FUNCTION hr.access_levels(p_employee integer)
RETURNS text[] LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(array_agg(held.level ORDER BY held.rank), '{}'::text[])
  FROM hr.employee AS e
  CROSS JOIN LATERAL (
    SELECT 'admin'::text AS level, 1 AS rank WHERE hr.has_system_admin_grant(e.employee_id)
    UNION
    SELECT CASE WHEN a.department_id = 1 THEN 'executive' WHEN d.parent_id = 1 THEN 'department' ELSE 'unit' END,
      CASE WHEN a.department_id = 1 THEN 2 WHEN d.parent_id = 1 THEN 3 ELSE 4 END
    FROM hr.approval_active_assignments() AS a
    JOIN hr.department AS d ON d.department_id = a.department_id
    WHERE a.employee_id = e.employee_id
  ) AS held
  WHERE e.employee_id = p_employee AND e.employment_status = 'active'
$$;

-- Each feature's database functions call this with the employee from a validated sign-in.
CREATE FUNCTION hr.access_feature_allowed(p_employee integer, p_feature text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM hr.access_feature AS f
    JOIN hr.employee AS e ON e.employee_id = p_employee AND e.employment_status = 'active'
    WHERE f.feature_key = p_feature AND (
      f.default_levels && hr.access_levels(e.employee_id)
      OR (f.allow_grant AND EXISTS (
        SELECT 1 FROM hr.access_feature_grant AS g
        WHERE g.feature_key = f.feature_key AND g.employee_id = e.employee_id AND g.revoked_at IS NULL
      ))
    )
  )
$$;

CREATE FUNCTION hr.login_access_features(p_login bytea)
RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT coalesce(array_agg(f.feature_key ORDER BY f.sort_order, f.feature_key), '{}'::text[])
  FROM hr.line_login_identity(p_login) AS i
  JOIN hr.access_feature AS f ON hr.access_feature_allowed(i.employee_id, f.feature_key)
$$;

-- Every feature with its members by level, current grants and the latest 200 grant changes, plus the active
-- employees an administrator can pick from.
CREATE FUNCTION hr.admin_access_overview(p_operator integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH staff AS MATERIALIZED (
    SELECT e.employee_id, e.employee_no, e.name, d.name AS unit, t.name AS job_title,
      hr.access_levels(e.employee_id) AS levels
    FROM hr.employee AS e
    JOIN hr.department AS d ON d.department_id = e.department_id
    LEFT JOIN hr.job_title AS t ON t.job_title_id = e.job_title_id
    WHERE e.employment_status = 'active'
  )
  SELECT jsonb_build_object('viewerId', p_operator,
    'features', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
          'key', f.feature_key, 'title', f.title, 'description', f.description,
          'defaultLevels', to_jsonb(f.default_levels), 'allowGrant', f.allow_grant,
          'members', coalesce((
            SELECT jsonb_agg(jsonb_build_object('employeeId', s.employee_id, 'employeeNo', s.employee_no,
                'name', s.name, 'unit', s.unit,
                'levels', to_jsonb(ARRAY(SELECT held FROM unnest(s.levels) AS held WHERE held = ANY(f.default_levels))))
              ORDER BY s.employee_no)
            FROM staff AS s WHERE s.levels && f.default_levels
          ), '[]'::jsonb),
          'grants', coalesce((
            SELECT jsonb_agg(jsonb_build_object('grantId', g.grant_id, 'grantedAt', g.granted_at, 'note', g.grant_note,
                'employee', jsonb_build_object('employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name,
                  'unit', d.name, 'employment', e.employment_status),
                'grantedBy', jsonb_build_object('employeeId', a.employee_id, 'employeeNo', a.employee_no, 'name', a.name))
              ORDER BY g.granted_at DESC, g.grant_id DESC)
            FROM hr.access_feature_grant AS g
            JOIN hr.employee AS e ON e.employee_id = g.employee_id
            JOIN hr.department AS d ON d.department_id = e.department_id
            JOIN hr.employee AS a ON a.employee_id = g.granted_by_employee_id
            WHERE g.feature_key = f.feature_key AND g.revoked_at IS NULL
          ), '[]'::jsonb),
          'history', coalesce((
            SELECT jsonb_agg(h.item ORDER BY h.at DESC, h.grant_id DESC, h.step DESC)
            FROM (
              SELECT ev.at, g.grant_id, ev.step, jsonb_build_object('id', ev.kind || '-' || g.grant_id, 'type', ev.kind,
                  'at', ev.at, 'note', ev.note,
                  'employee', jsonb_build_object('employeeId', e.employee_id, 'employeeNo', e.employee_no,
                    'name', e.name, 'unit', d.name),
                  'actor', jsonb_build_object('employeeId', a.employee_id, 'employeeNo', a.employee_no, 'name', a.name)
                ) AS item
              FROM hr.access_feature_grant AS g
              CROSS JOIN LATERAL (VALUES
                ('granted', 1, g.granted_at, g.granted_by_employee_id, g.grant_note),
                ('revoked', 2, g.revoked_at, g.revoked_by_employee_id, g.revoke_note)
              ) AS ev(kind, step, at, actor_id, note)
              JOIN hr.employee AS e ON e.employee_id = g.employee_id
              JOIN hr.department AS d ON d.department_id = e.department_id
              JOIN hr.employee AS a ON a.employee_id = ev.actor_id
              WHERE g.feature_key = f.feature_key AND ev.at IS NOT NULL
              ORDER BY ev.at DESC, g.grant_id DESC, ev.step DESC
              LIMIT 200
            ) AS h
          ), '[]'::jsonb)
        ) ORDER BY f.sort_order, f.feature_key)
      FROM hr.access_feature AS f
    ), '[]'::jsonb),
    'employees', coalesce((
      SELECT jsonb_agg(jsonb_build_object('employeeId', s.employee_id, 'employeeNo', s.employee_no, 'name', s.name,
          'unit', s.unit, 'jobTitle', s.job_title, 'levels', to_jsonb(s.levels))
        ORDER BY s.employee_no)
      FROM staff AS s
    ), '[]'::jsonb))
$$;

CREATE FUNCTION hr.admin_access_features(p_login bytea)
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
  RETURN hr.admin_access_overview(operator_id);
END;
$$;

-- { action: "grant", feature, employeeId, note } or { action: "revoke", grantId, note }. Notes are trimmed and
-- hold 1–200 characters. Grants for the same employee are serialized on the employee row, so two administrators
-- granting the same person at once end with one grant and one 409.
CREATE FUNCTION hr.admin_access_feature_change(p_login bytea, p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog SET lock_timeout = '3s' AS $$
DECLARE
  operator_id integer;
  request_action text := p_request->>'action';
  request_note text;
  target_id bigint;
  feature_row hr.access_feature%ROWTYPE;
  target_status text;
  grant_row hr.access_feature_grant%ROWTYPE;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.has_system_admin_grant(operator_id) THEN
    RETURN jsonb_build_object('status', 403, 'error', '此功能限系統管理者使用。');
  ELSIF jsonb_typeof(p_request) IS DISTINCT FROM 'object' OR jsonb_typeof(p_request->'action') IS DISTINCT FROM 'string'
    OR request_action NOT IN ('grant', 'revoke') THEN
    RETURN jsonb_build_object('status', 422, 'error', '無法辨識授權的變更內容，請重新載入。');
  END IF;

  IF jsonb_typeof(p_request->'note') = 'string' THEN
    request_note := regexp_replace(p_request->>'note', '^[\s　]+|[\s　]+$', '', 'g');
  END IF;
  IF request_note IS NULL OR char_length(request_note) NOT BETWEEN 1 AND 200 THEN
    RETURN jsonb_build_object('status', 422, 'field', 'note', 'error',
      CASE request_action WHEN 'grant' THEN '請填寫備註，最多 200 字。' ELSE '請填寫移除原因，最多 200 字。' END);
  END IF;

  IF request_action = 'revoke' THEN
    target_id := hr.admin_json_integer(p_request->'grantId');
    IF target_id IS NULL OR target_id <= 0 THEN
      RETURN jsonb_build_object('status', 422, 'error', '無法辨識要移除的指定，請重新載入。');
    END IF;
    SELECT g.* INTO grant_row FROM hr.access_feature_grant AS g WHERE g.grant_id = target_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('status', 404, 'error', '找不到這筆指定，請重新載入。');
    ELSIF grant_row.revoked_at IS NOT NULL THEN
      RETURN jsonb_build_object('status', 409, 'error', '這筆指定已被移除，請重新載入。');
    END IF;
    UPDATE hr.access_feature_grant
    SET revoked_at = clock_timestamp(), revoked_by_employee_id = operator_id, revoke_note = request_note
    WHERE grant_id = grant_row.grant_id;
    RETURN hr.admin_access_overview(operator_id);
  END IF;

  target_id := hr.admin_json_integer(p_request->'employeeId');
  IF jsonb_typeof(p_request->'feature') IS DISTINCT FROM 'string' OR target_id IS NULL OR target_id <= 0
    OR target_id > 2147483647 THEN
    RETURN jsonb_build_object('status', 422, 'error', '無法辨識要指定的功能或員工，請重新載入。');
  END IF;
  SELECT f.* INTO feature_row FROM hr.access_feature AS f WHERE f.feature_key = p_request->>'feature';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 404, 'error', '找不到這個功能，請重新載入。');
  ELSIF NOT feature_row.allow_grant THEN
    RETURN jsonb_build_object('status', 422, 'error', '這個功能不開放個別指定。');
  END IF;

  SELECT e.employment_status INTO target_status FROM hr.employee AS e
  WHERE e.employee_id = target_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 404, 'error', '找不到這位員工，請重新載入。');
  ELSIF EXISTS (
    SELECT 1 FROM hr.access_feature_grant AS g
    WHERE g.feature_key = feature_row.feature_key AND g.employee_id = target_id AND g.revoked_at IS NULL
  ) THEN
    RETURN jsonb_build_object('status', 409, 'error', '這位員工已被指定，請重新載入。');
  ELSIF target_status <> 'active' THEN
    RETURN jsonb_build_object('status', 422, 'field', 'employee', 'error', '只能指定在職員工。');
  ELSIF feature_row.default_levels && hr.access_levels(target_id::integer) THEN
    RETURN jsonb_build_object('status', 422, 'field', 'employee', 'error', '這位員工已依職務可使用，不需個別指定。');
  END IF;

  INSERT INTO hr.access_feature_grant(feature_key, employee_id, granted_by_employee_id, grant_note)
  VALUES (feature_row.feature_key, target_id, operator_id, request_note);
  RETURN hr.admin_access_overview(operator_id);
END;
$$;

-- The header label follows the same levels: other managers are now "unit" instead of "department".
-- Roster scope does not use this function and is unchanged.
CREATE OR REPLACE FUNCTION hr.line_web_pilot_staff_role(p_hash bytea)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN 'executive' = ANY(held.levels) THEN 'executive'
    WHEN 'department' = ANY(held.levels) THEN 'department'
    WHEN 'unit' = ANY(held.levels) THEN 'unit'
    ELSE 'employee'
  END
  FROM hr.line_web_pilot_identity(p_hash) AS i
  CROSS JOIN LATERAL (SELECT hr.access_levels(i.employee_id) AS levels) AS held;
$$;

REVOKE ALL ON TABLE hr.access_feature, hr.access_feature_grant FROM PUBLIC;
REVOKE ALL ON SEQUENCE hr.access_feature_grant_grant_id_seq FROM PUBLIC;
REVOKE ALL ON FUNCTION hr.access_levels(integer), hr.access_feature_allowed(integer, text),
  hr.login_access_features(bytea), hr.admin_access_overview(integer), hr.admin_access_features(bytea),
  hr.admin_access_feature_change(bytea, jsonb)
FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE hr.access_feature, hr.access_feature_grant FROM %I', principal);
    EXECUTE format('REVOKE ALL ON SEQUENCE hr.access_feature_grant_grant_id_seq FROM %I', principal);
    EXECUTE format('REVOKE ALL ON FUNCTION hr.access_levels(integer), hr.access_feature_allowed(integer, text), '
      'hr.login_access_features(bytea), hr.admin_access_overview(integer), hr.admin_access_features(bytea), '
      'hr.admin_access_feature_change(bytea, jsonb) FROM %I', principal);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.login_access_features(bytea), hr.admin_access_features(bytea),
      hr.admin_access_feature_change(bytea, jsonb) TO hr_web_pilot;
  END IF;
END;
$$;

RESET ROLE;
