-- Compensating script for 20261208120000_add_employee_maintenance_details.
-- Run as the database owner in one transaction (psql -1) after switching the web back to a deployment that does not
-- show these details. It puts back the record function of 20261208110000 and removes the journal row; no data is
-- changed.
SET LOCAL ROLE hr;
SET LOCAL lock_timeout = '10s';

-- One employee's whole record, or NULL. The unit path leaves out the hospital unless the employee belongs to it.
CREATE OR REPLACE FUNCTION hr.employee_maintenance_record(p_employee integer)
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

RESET ROLE;
DELETE FROM db_migrations.hr WHERE version = '20261208120000_add_employee_maintenance_details';
