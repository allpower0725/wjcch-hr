SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- Employee maintenance, read only: people who may use the "employee_maintenance" feature list every employee and
-- open one record at a time. The list carries only whether the ID number and birth date are filled in; the values,
-- with contact details and the address, are read one employee at a time. Access always follows the actual sign-in.

-- Units are listed in tree order when someone, current or former, belongs to them or to a unit below them.
CREATE FUNCTION hr.employee_maintenance_overview(p_operator integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE tree AS (
    SELECT d.department_id, 0 AS depth, ARRAY[d.sort_order::integer, d.department_id] AS path_order,
      ARRAY[d.department_id] AS lineage
    FROM hr.department AS d WHERE d.parent_id IS NULL
    UNION ALL
    SELECT d.department_id, t.depth + 1, t.path_order || ARRAY[d.sort_order::integer, d.department_id],
      t.lineage || d.department_id
    FROM hr.department AS d JOIN tree AS t ON d.parent_id = t.department_id
  ), used AS (
    SELECT DISTINCT unnest(t.lineage) AS department_id
    FROM tree AS t
    WHERE EXISTS (SELECT 1 FROM hr.employee AS e WHERE e.department_id = t.department_id)
  )
  SELECT jsonb_build_object(
    'viewerId', p_operator,
    'units', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', d.department_id, 'name', d.name, 'parentId', d.parent_id,
          'depth', t.depth) ORDER BY t.path_order)
      FROM used AS u JOIN tree AS t USING (department_id) JOIN hr.department AS d USING (department_id)
    ), '[]'::jsonb),
    'employees', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
          'employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name,
          'unitId', e.department_id, 'unit', d.name, 'jobTitle', jt.name, 'jobDuty', jd.name,
          'employmentType', et.name, 'employment', e.employment_status,
          'hireDate', e.hire_date, 'resignDate', e.resign_date,
          'hasNationalId', e.national_id IS NOT NULL, 'hasBirthDate', e.birth_date IS NOT NULL,
          'avatarUrl', b.picture_url
        ) ORDER BY e.employee_no)
      FROM hr.employee AS e
      LEFT JOIN hr.department AS d ON d.department_id = e.department_id
      LEFT JOIN hr.job_title AS jt ON jt.job_title_id = e.job_title_id
      LEFT JOIN hr.job_duty AS jd ON jd.job_duty_id = e.job_duty_id
      LEFT JOIN hr.employment_type AS et ON et.employment_type_id = e.employment_type_id
      LEFT JOIN hr.employee_line_binding AS b ON b.employee_id = e.employee_id AND b.revoked_at IS NULL
    ), '[]'::jsonb)
  )
$$;

-- One employee's whole record, or NULL. The unit path leaves out the hospital unless the employee belongs to it.
CREATE FUNCTION hr.employee_maintenance_record(p_employee integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE lineage AS (
    SELECT d.department_id, d.parent_id, d.name, 0 AS up
    FROM hr.employee AS e JOIN hr.department AS d ON d.department_id = e.department_id
    WHERE e.employee_id = p_employee
    UNION ALL
    SELECT d.department_id, d.parent_id, d.name, l.up + 1
    FROM hr.department AS d JOIN lineage AS l ON d.department_id = l.parent_id
  )
  SELECT jsonb_build_object(
    'employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name, 'gender', e.gender,
    'birthDate', e.birth_date, 'nationalId', e.national_id,
    'unitId', e.department_id,
    'unitPath', (
      SELECT coalesce(string_agg(l.name, '／' ORDER BY l.up DESC) FILTER (WHERE l.parent_id IS NOT NULL),
        string_agg(l.name, '／'))
      FROM lineage AS l
    ),
    'jobTitle', jt.name, 'jobDuty', jd.name, 'employmentType', et.name, 'employment', e.employment_status,
    'hireDate', e.hire_date, 'resignDate', e.resign_date,
    'mobilePhone', e.mobile_phone, 'phoneArea', e.phone_area, 'phoneNumber', e.phone_number, 'phoneExt', e.phone_ext,
    'email', e.email, 'addressCity', e.address_city, 'addressDistrict', e.address_district,
    'addressDetail', e.address_detail,
    'attendanceRequired', e.attendance_required, 'attendanceExceptionReason', e.attendance_exception_reason,
    'note', e.note, 'avatarUrl', b.picture_url, 'lineBoundAt', b.bound_at,
    'createdAt', e.created_at, 'updatedAt', e.updated_at
  )
  FROM hr.employee AS e
  LEFT JOIN hr.job_title AS jt ON jt.job_title_id = e.job_title_id
  LEFT JOIN hr.job_duty AS jd ON jd.job_duty_id = e.job_duty_id
  LEFT JOIN hr.employment_type AS et ON et.employment_type_id = e.employment_type_id
  LEFT JOIN hr.employee_line_binding AS b ON b.employee_id = e.employee_id AND b.revoked_at IS NULL
  WHERE e.employee_id = p_employee
$$;

CREATE FUNCTION hr.employee_maintenance_list(p_login bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.access_feature_allowed(operator_id, 'employee_maintenance') THEN
    RETURN jsonb_build_object('status', 403, 'error', '沒有使用「員工資料維護」的權限。');
  END IF;
  RETURN hr.employee_maintenance_overview(operator_id);
END;
$$;

CREATE FUNCTION hr.employee_maintenance_detail(p_login bytea, p_employee integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  operator_id integer;
  found_record jsonb;
BEGIN
  SELECT i.employee_id INTO operator_id FROM hr.line_login_identity(p_login) AS i;
  IF operator_id IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  ELSIF NOT hr.access_feature_allowed(operator_id, 'employee_maintenance') THEN
    RETURN jsonb_build_object('status', 403, 'error', '沒有使用「員工資料維護」的權限。');
  END IF;

  found_record := hr.employee_maintenance_record(p_employee);
  IF found_record IS NULL THEN
    RETURN jsonb_build_object('status', 404, 'error', '找不到這位員工，請重新載入。');
  END IF;
  RETURN jsonb_build_object('employee', found_record);
END;
$$;

REVOKE ALL ON FUNCTION hr.employee_maintenance_overview(integer), hr.employee_maintenance_record(integer),
  hr.employee_maintenance_list(bytea), hr.employee_maintenance_detail(bytea, integer)
FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.employee_maintenance_overview(integer), '
      'hr.employee_maintenance_record(integer), hr.employee_maintenance_list(bytea), '
      'hr.employee_maintenance_detail(bytea, integer) FROM %I', principal);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.employee_maintenance_list(bytea), hr.employee_maintenance_detail(bytea, integer)
      TO hr_web_pilot;
  END IF;
END;
$$;

RESET ROLE;
