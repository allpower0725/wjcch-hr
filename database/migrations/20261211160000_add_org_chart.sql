SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 組織架構: every employee may read the hospital's unit tree, the current managers and the people in each unit, with
-- their job title, duty and in-house extension. One read-only entry point and one feature row: no table, column,
-- index, constraint or trigger changes. It follows the actual sign-in, never an administrator's identity switch.

-- Downloading the chart as Excel is a feature someone is allowed to use, granted like 員工資料維護.
INSERT INTO hr.access_feature(feature_key, title, description, default_levels, allow_grant, sort_order)
VALUES ('org_chart_export', '組織架構輸出', '下載全院組織架構與人員分機的 Excel 檔', ARRAY['executive', 'department', 'admin'], true, 30);

-- { today, canExport, units, managers, people } for anyone signed in, on leave included; 401 otherwise.
-- units: the active units in tree order (parents first, then siblings by sort order), each with its parent and depth.
-- managers: the current head, deputy and acting assignments of those units, by unit and then head, deputy, acting.
-- people: employees in service (on leave flagged) by unit, managers of their own unit first (not at the hospital level,
--   which keeps job title order), then by job title order and employee number.
-- Only what a staff directory shows: name, job title, duty and extension; no employee number or personal contact data.
CREATE FUNCTION hr.org_chart(p_login bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;

  RETURN (
    WITH RECURSIVE tree AS (
      SELECT d.department_id, d.parent_id, d.name, 0 AS depth, ARRAY[d.sort_order::integer, d.department_id] AS path
      FROM hr.department AS d WHERE d.parent_id IS NULL AND d.is_active
      UNION ALL
      SELECT d.department_id, d.parent_id, d.name, t.depth + 1, t.path || ARRAY[d.sort_order::integer, d.department_id]
      FROM hr.department AS d JOIN tree AS t ON d.parent_id = t.department_id
      WHERE d.is_active AND t.depth < 20
    ),
    managers AS (
      SELECT m.department_id, m.employee_id, m.role,
        CASE m.role WHEN 'head' THEN 1 WHEN 'deputy' THEN 2 ELSE 3 END AS rank
      FROM hr.department_manager AS m
      JOIN tree AS t ON t.department_id = m.department_id
      JOIN hr.employee AS e ON e.employee_id = m.employee_id AND e.employment_status IN ('active', 'on_leave')
      WHERE (m.start_date IS NULL OR m.start_date <= today) AND (m.end_date IS NULL OR m.end_date >= today)
    ),
    people AS (
      SELECT e.employee_id, e.name, e.department_id, e.employment_status = 'on_leave' AS on_leave,
        j.name AS title, u.name AS duty, nullif(btrim(e.phone_ext), '') AS ext,
        CASE WHEN t.depth > 0 THEN (SELECT min(m.rank) FROM managers AS m
          WHERE m.employee_id = e.employee_id AND m.department_id = e.department_id) END AS manager_rank,
        coalesce(j.sort_order, 32767) AS title_order, e.employee_no
      FROM hr.employee AS e
      JOIN tree AS t ON t.department_id = e.department_id
      LEFT JOIN hr.job_title AS j ON j.job_title_id = e.job_title_id
      LEFT JOIN hr.job_duty AS u ON u.job_duty_id = e.job_duty_id
      WHERE e.employment_status IN ('active', 'on_leave')
    )
    SELECT jsonb_build_object(
      'today', today,
      'canExport', hr.access_feature_allowed(viewer, 'org_chart_export'),
      'units', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', t.department_id, 'parentId', t.parent_id, 'name', t.name,
          'depth', t.depth) ORDER BY t.path)
        FROM tree AS t), '[]'::jsonb),
      'managers', coalesce((
        SELECT jsonb_agg(jsonb_build_object('unitId', m.department_id, 'personId', m.employee_id, 'role', m.role)
          ORDER BY m.department_id, m.rank, m.employee_id)
        FROM managers AS m), '[]'::jsonb),
      'people', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', p.employee_id, 'name', p.name, 'unitId', p.department_id,
          'title', p.title, 'duty', p.duty, 'ext', p.ext, 'onLeave', p.on_leave)
          ORDER BY p.department_id, p.manager_rank NULLS LAST, p.title_order, p.employee_no)
        FROM people AS p), '[]'::jsonb))
  );
END;
$$;

DO $permissions$
DECLARE principal name;
BEGIN
  REVOKE ALL ON FUNCTION hr.org_chart(bytea) FROM PUBLIC;
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.org_chart(bytea) FROM %I', principal);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.org_chart(bytea) TO hr_web_pilot;
  END IF;
END;
$permissions$;

RESET ROLE;
