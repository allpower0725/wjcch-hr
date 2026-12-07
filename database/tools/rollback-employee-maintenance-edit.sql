-- Compensating script for 20261208130000_add_employee_maintenance_edit.
-- Run as the database owner in one transaction (psql -1) after switching the web back to a deployment without employee
-- editing. It removes the save entry point, the history trigger and its helpers, puts back the list of 20261208110000
-- and the record of 20261208120000, and removes the journal row. Dropping hr.employee_change_event deletes the change
-- history with it: export the table first if it should be kept. Employees created or changed through the page stay.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

DROP FUNCTION hr.employee_maintenance_save(bytea, jsonb);
DROP TRIGGER trg_employee_record_change ON hr.employee;
DROP FUNCTION hr.employee_record_change(), hr.employee_change_value(text, jsonb), hr.employee_national_id_valid(text);

-- Units are listed in tree order when someone, current or former, belongs to them or to a unit below them.
CREATE OR REPLACE FUNCTION hr.employee_maintenance_overview(p_operator integer)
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


-- One employee's whole record, or NULL. A unit path leaves out the hospital unless the unit is the hospital itself.
CREATE OR REPLACE FUNCTION hr.employee_maintenance_record(p_employee integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH RECURSIVE origin AS (
    SELECT e.department_id FROM hr.employee AS e WHERE e.employee_id = p_employee
    UNION
    SELECT m.department_id FROM hr.department_manager AS m WHERE m.employee_id = p_employee AND m.end_date IS NULL
  ), lineage AS (
    SELECT o.department_id AS origin_id, d.parent_id, d.name, 0 AS up
    FROM origin AS o JOIN hr.department AS d ON d.department_id = o.department_id
    UNION ALL
    SELECT l.origin_id, d.parent_id, d.name, l.up + 1
    FROM hr.department AS d JOIN lineage AS l ON d.department_id = l.parent_id
  ), paths AS (
    SELECT l.origin_id,
      coalesce(string_agg(l.name, '／' ORDER BY l.up DESC) FILTER (WHERE l.parent_id IS NOT NULL),
        string_agg(l.name, '／')) AS path
    FROM lineage AS l GROUP BY l.origin_id
  )
  SELECT jsonb_build_object(
    'employeeId', e.employee_id, 'employeeNo', e.employee_no, 'name', e.name, 'gender', e.gender,
    'birthDate', e.birth_date, 'nationalId', e.national_id,
    'unitId', e.department_id,
    'unitPath', (SELECT p.path FROM paths AS p WHERE p.origin_id = e.department_id),
    'jobTitle', jt.name, 'jobDuty', jd.name, 'employmentType', et.name, 'employment', e.employment_status,
    'hireDate', e.hire_date, 'resignDate', e.resign_date,
    'mobilePhone', e.mobile_phone, 'phoneArea', e.phone_area, 'phoneNumber', e.phone_number, 'phoneExt', e.phone_ext,
    'email', e.email, 'addressCity', e.address_city, 'addressDistrict', e.address_district,
    'addressDetail', e.address_detail,
    'attendanceRequired', e.attendance_required, 'attendanceExceptionReason', e.attendance_exception_reason,
    'note', e.note, 'avatarUrl', b.picture_url, 'lineBoundAt', b.bound_at,
    'createdAt', e.created_at, 'updatedAt', e.updated_at,
    'managerRoles', coalesce((
      SELECT jsonb_agg(jsonb_build_object('unitId', m.department_id, 'unitPath', p.path, 'role', m.role)
        ORDER BY p.path, m.department_id)
      FROM hr.department_manager AS m JOIN paths AS p ON p.origin_id = m.department_id
      WHERE m.employee_id = e.employee_id AND m.end_date IS NULL
    ), '[]'::jsonb),
    'education', coalesce((
      SELECT jsonb_agg(jsonb_build_object('school', ed.school_name, 'major', ed.major_name, 'highest', ed.is_highest)
        ORDER BY ed.is_highest DESC, ed.school_name, ed.major_name NULLS FIRST, ed.employee_education_id)
      FROM hr.employee_education AS ed WHERE ed.employee_id = e.employee_id
    ), '[]'::jsonb),
    'licenses', coalesce((
      SELECT jsonb_agg(jsonb_build_object('name', l.license_name, 'certificateNo', l.certificate_no,
          'validFrom', l.valid_from, 'validTo', l.valid_to, 'noExpiry', l.has_no_expiry, 'status', l.validity_status)
        ORDER BY l.license_name, l.valid_from NULLS FIRST, l.employee_license_id)
      FROM hr.v_employee_license AS l WHERE l.employee_id = e.employee_id
    ), '[]'::jsonb),
    'punchAccounts', coalesce((
      SELECT jsonb_agg(jsonb_build_object('device', pd.name, 'deviceUserNo', dm.device_user_no, 'active', pd.is_active)
        ORDER BY pd.punch_device_id, dm.device_user_no)
      FROM hr.employee_device_mapping AS dm JOIN hr.punch_device AS pd ON pd.punch_device_id = dm.punch_device_id
      WHERE dm.employee_id = e.employee_id
    ), '[]'::jsonb),
    'zkUserId', e.zk_user_id
  )
  FROM hr.employee AS e
  LEFT JOIN hr.job_title AS jt ON jt.job_title_id = e.job_title_id
  LEFT JOIN hr.job_duty AS jd ON jd.job_duty_id = e.job_duty_id
  LEFT JOIN hr.employment_type AS et ON et.employment_type_id = e.employment_type_id
  LEFT JOIN hr.employee_line_binding AS b ON b.employee_id = e.employee_id AND b.revoked_at IS NULL
  WHERE e.employee_id = p_employee
$$;


DROP TABLE hr.employee_change_event;

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261208130000_add_employee_maintenance_edit';
