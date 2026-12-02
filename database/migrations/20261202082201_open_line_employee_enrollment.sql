SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION hr.line_web_pilot_begin(p_subject text, p_hash bytea)
RETURNS TABLE(outcome text, deadline timestamptz, attempts_remaining integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH verified_subject AS MATERIALIZED (
    SELECT p_subject AS subject WHERE p_subject ~ '^U[0-9A-Fa-f]{32}$'
  )
  SELECT opened.*
  FROM verified_subject AS v
  CROSS JOIN LATERAL hr.begin_line_login('2005826039', v.subject, p_hash) AS opened;
$$;

CREATE OR REPLACE FUNCTION hr.line_web_pilot_match(p_hash bytea, p_document_no text, p_birth_date date)
RETURNS TABLE(outcome text, deadline timestamptz, attempts_remaining integer,
  employee_no text, employee_name text, department text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  checked record;
BEGIN
  PERFORM 1 FROM hr.line_login_session AS s
  WHERE s.token_hash = p_hash AND s.pending_provider_id = '2005826039' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'expired'::text, NULL::timestamptz, NULL::integer, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT r.* INTO STRICT checked FROM hr.verify_line_employee(p_hash, p_document_no, p_birth_date) AS r;

  RETURN QUERY
  SELECT checked.outcome, checked.deadline, checked.attempts_remaining,
    e.employee_no::text, e.name::text, d.name::text
  FROM hr.line_login_session AS s
  LEFT JOIN hr.employee AS e ON checked.outcome = 'matched' AND e.employee_id = s.matched_employee_id
  LEFT JOIN hr.department AS d ON d.department_id = e.department_id
  WHERE s.token_hash = p_hash;
END;
$$;

CREATE OR REPLACE FUNCTION hr.line_web_pilot_confirm(p_pending_hash bytea, p_login_hash bytea)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT hr.confirm_line_binding(s.token_hash, p_login_hash)
  FROM hr.line_login_session AS s
  WHERE s.token_hash = p_pending_hash AND s.pending_provider_id = '2005826039';
$$;

CREATE OR REPLACE FUNCTION hr.line_web_pilot_identity(p_hash bytea)
RETURNS TABLE(employee_id integer, employee_no text, employee_name text, department text, is_admin boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT e.employee_id, e.employee_no::text, e.name::text, d.name::text, hr.has_system_admin_grant(e.employee_id)
  FROM hr.line_login_identity(p_hash) AS identity
  JOIN hr.employee AS e USING (employee_id)
  JOIN hr.department AS d USING (department_id)
  JOIN hr.line_login_session AS s ON s.token_hash = p_hash
  JOIN hr.employee_line_binding AS b ON b.binding_id = s.binding_id
  WHERE b.provider_id = '2005826039';
$$;

CREATE FUNCTION hr.line_web_pilot_staff_role(p_hash bytea)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN bool_or(a.department_id = 1) THEN 'executive'
    WHEN count(a.manager_id) > 0 THEN 'department'
    ELSE 'employee'
  END
  FROM hr.line_web_pilot_identity(p_hash) AS i
  LEFT JOIN hr.approval_active_assignments() AS a USING (employee_id)
  GROUP BY i.employee_id;
$$;

CREATE OR REPLACE FUNCTION hr.line_web_pilot_end(p_hash bytea)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  DELETE FROM hr.line_login_session AS s
  WHERE s.token_hash = p_hash AND (
    s.pending_provider_id = '2005826039' OR EXISTS (
      SELECT 1 FROM hr.employee_line_binding AS b
      WHERE b.binding_id = s.binding_id AND b.provider_id = '2005826039'
    )
  );
$$;

CREATE OR REPLACE FUNCTION hr.roster_web_pilot_workspace(p_hash bytea, p_unit_id integer)
RETURNS TABLE("viewerId" integer, units jsonb, "selectedUnitId" integer, people jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH RECURSIVE viewer AS (
    SELECT e.employee_id, e.department_id, e.employment_status, i.is_admin
    FROM hr.line_web_pilot_identity(p_hash) AS i
    JOIN hr.employee AS e USING (employee_id)
  ), organization AS (
    SELECT d.department_id, d.name, ARRAY[d.department_id] AS path_ids,
      ARRAY[d.name::text] AS path_names,
      ARRAY[d.sort_order::integer, d.department_id] AS path_order
    FROM hr.department AS d
    WHERE d.department_id = 1 AND d.parent_id IS NULL AND d.is_active

    UNION ALL

    SELECT d.department_id, d.name, o.path_ids || d.department_id,
      o.path_names || d.name::text, o.path_order || ARRAY[d.sort_order::integer, d.department_id]
    FROM organization AS o
    JOIN hr.department AS d ON d.parent_id = o.department_id
    WHERE d.is_active
  ), management_roots AS (
    SELECT a.department_id FROM hr.approval_active_assignments() AS a
    JOIN viewer AS v USING (employee_id)
  ), scoped AS (
    SELECT o.*, v.department_id AS home_department_id,
      v.employment_status = 'active' AND o.department_id = v.department_id AS is_own_unit,
      v.is_admin OR EXISTS (
        SELECT 1 FROM management_roots AS m WHERE m.department_id = ANY(o.path_ids)
      ) AS manages_unit
    FROM organization AS o CROSS JOIN viewer AS v
  ), allowed_units AS (
    SELECT s.* FROM scoped AS s
    WHERE (s.manages_unit OR s.is_own_unit)
      AND EXISTS (
        SELECT 1 FROM hr.employee AS e WHERE e.department_id = s.department_id AND e.employment_status = 'active'
      )
  ), selected AS (
    SELECT u.* FROM allowed_units AS u
    WHERE p_unit_id IS NULL OR u.department_id = p_unit_id
    ORDER BY (u.department_id = u.home_department_id) DESC, u.path_order
    LIMIT 1
  )
  SELECT v.employee_id, COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', u.department_id, 'name', u.name,
        'label', COALESCE(NULLIF(array_to_string(u.path_names[2:], '／'), ''), u.name)) ORDER BY u.path_order)
      FROM allowed_units AS u
    ), '[]'::jsonb),
    (SELECT s.department_id FROM selected AS s),
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name, 'jobTitle', title.name
      ) ORDER BY e.employee_no)
      FROM selected AS s
      JOIN hr.employee AS e ON e.department_id = s.department_id
      LEFT JOIN hr.job_title AS title USING (job_title_id)
      WHERE e.employment_status = 'active'
        AND (s.manages_unit OR e.employee_id = v.employee_id)
    ), '[]'::jsonb)
  FROM viewer AS v;
$$;

DO $permissions$
DECLARE
  functions constant text := 'hr.line_web_pilot_begin(text,bytea), hr.line_web_pilot_match(bytea,text,date), '
    'hr.line_web_pilot_confirm(bytea,bytea), hr.line_web_pilot_identity(bytea), hr.line_web_pilot_staff_role(bytea), '
    'hr.line_web_pilot_end(bytea), hr.roster_web_pilot_workspace(bytea,integer)';
  principals text := 'PUBLIC';
  principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles
    WHERE rolname IN ('hr_collector', 'anon', 'authenticated', 'service_role')
  LOOP
    principals := principals || ', ' || quote_ident(principal);
  END LOOP;
  EXECUTE 'REVOKE ALL ON FUNCTION ' || functions || ' FROM ' || principals;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || functions || ' TO hr_web_pilot';
  END IF;
END;
$permissions$;

RESET ROLE;
