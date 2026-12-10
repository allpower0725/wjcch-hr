SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- 我的資料, step one: the signed-in employee reads their own record. One new entry point and nothing else: no table,
-- column, index, constraint or trigger changes, and no rows are written. It follows the actual sign-in, never an
-- administrator's identity switch.

-- { today, profile } for the person signed in, on leave included; 401 without a valid sign-in. The profile is the
-- record 員工資料維護 shows, trimmed to what the person may see of themselves: no employee, unit or job ids, note,
-- change history or punch accounts, and the national ID with only its first three and last two characters (the table
-- allows only ten-character IDs).
CREATE FUNCTION hr.my_profile(p_login bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  viewer integer;
  detail jsonb;
BEGIN
  SELECT i.employee_id INTO viewer FROM hr.line_login_identity(p_login) AS i;
  IF viewer IS NULL THEN
    RETURN jsonb_build_object('status', 401, 'error', '請重新登入。');
  END IF;

  detail := hr.employee_maintenance_record(viewer);
  RETURN jsonb_build_object(
    'today', (statement_timestamp() AT TIME ZONE 'Asia/Taipei')::date,
    'profile', jsonb_build_object(
      'employeeNo', detail -> 'employeeNo', 'name', detail -> 'name', 'gender', detail -> 'gender',
      'birthDate', detail -> 'birthDate',
      'nationalId', to_jsonb(left(detail ->> 'nationalId', 3) || '*****' || right(detail ->> 'nationalId', 2)),
      'unitPath', detail -> 'unitPath', 'jobTitle', detail -> 'jobTitle', 'jobDuty', detail -> 'jobDuty',
      'employmentType', detail -> 'employmentType', 'employment', detail -> 'employment',
      'hireDate', detail -> 'hireDate',
      'mobilePhone', detail -> 'mobilePhone', 'phoneArea', detail -> 'phoneArea',
      'phoneNumber', detail -> 'phoneNumber', 'phoneExt', detail -> 'phoneExt', 'email', detail -> 'email',
      'addressCity', detail -> 'addressCity', 'addressDistrict', detail -> 'addressDistrict',
      'addressDetail', detail -> 'addressDetail', 'avatarUrl', detail -> 'avatarUrl',
      'managerRoles', coalesce((
        SELECT jsonb_agg(jsonb_build_object('unitPath', m -> 'unitPath', 'role', m -> 'role', 'start', m -> 'start',
            'end', m -> 'end') ORDER BY n)
        FROM jsonb_array_elements(detail -> 'managerRoles') WITH ORDINALITY AS r(m, n)
      ), '[]'::jsonb),
      'education', detail -> 'education',
      'licenses', detail -> 'licenses'));
END;
$$;

REVOKE ALL ON FUNCTION hr.my_profile(bytea) FROM PUBLIC;
DO $$
DECLARE principal name;
BEGIN
  FOR principal IN SELECT rolname FROM pg_roles WHERE rolname IN
    ('anon', 'authenticated', 'service_role', 'hr_collector', 'hr_line_web_test', 'hr_line_web_tunnel', 'hr_web_pilot')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION hr.my_profile(bytea) FROM %I', principal);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hr_web_pilot') THEN
    GRANT EXECUTE ON FUNCTION hr.my_profile(bytea) TO hr_web_pilot;
  END IF;
END;
$$;

RESET ROLE;
